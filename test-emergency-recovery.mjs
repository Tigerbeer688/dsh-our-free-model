process.env.OFM_COMBO_RECOVERY_WINDOW_MS = '25000'
process.env.OUR_FREE_MODEL_BUN = 'C:\\node24\\node_modules\\bun\\bin\\bun.exe'

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

let mode = 'chain-dead'
let deadSet = new Set()
const upstreamHits = []
const fakeUpstream = http.createServer((req, res) => {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    let payload = {}
    try { payload = JSON.parse(body || '{}') } catch {}
    const model = String(payload.model ?? '')
    upstreamHits.push({ model, at: Date.now(), stream: payload.stream === true, maxTokens: payload.max_tokens })

    if (req.url === '/models' || req.url.startsWith('/models?')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'dead-model-1', object: 'model' },
          { id: 'dead-model-2', object: 'model' },
          { id: 'live-model-a', object: 'model' },
          { id: 'live-model-b', object: 'model' },
          { id: 'live-model-c', object: 'model' },
          { id: 'live-model-d', object: 'model' },
          { id: 'live-model-e', object: 'model' },
        ],
      }))
      return
    }

    const fail = mode === 'all-fail' || deadSet.has(model)
    if (fail) {
      const status = mode === 'all-fail' ? 429 : 503
      res.writeHead(status, {
        'content-type': 'application/json',
        ...(mode === 'all-fail' ? { 'retry-after': '120' } : {}),
      })
      res.end(JSON.stringify({
        error: {
          message: mode === 'all-fail' ? 'rate limit exceeded' : `model ${model} temporarily unavailable`,
          type: status === 429 ? 'rate_limit_error' : 'server_error',
        },
      }))
      return
    }

    const answer = `ANSWER_FROM_${model}`
    if (payload.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-fake', object: 'chat.completion', created: 1, model,
        choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }))
      return
    }

    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    const chunk = (delta, finish_reason = null) => ({
      id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta, finish_reason }],
    })
    send(chunk({ role: 'assistant', content: '' }))
    setTimeout(() => {
      if (res.destroyed) return
      send(chunk({ content: answer }))
      send({ ...chunk({}, 'stop'), usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
      res.write('data: [DONE]\n\n')
      res.end()
    }, 250)
  })
})

await new Promise(resolve => fakeUpstream.listen(0, '127.0.0.1', resolve))
const fakePort = fakeUpstream.address().port
process.env.OUR_FREE_MODEL_BASE = `http://127.0.0.1:${fakePort}`

const { startStandalone } = await import('./packages/standalone/service.mjs')

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-emergency-test-'))
let service
let exitCode = 0

try {
  service = await startStandalone({
    port: 0,
    dataDir,
    refresh: false,
    nativeCandidate: null,
    backgroundLocalHub: false,
  })
  await service.ready.catch(() => {})

  const settingsJson = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'))
  const key = settingsJson.forwardKey
  const base = `http://127.0.0.1:${service.port}`

  await service.runtime.refreshCatalog({ probe: false }).catch(e => console.log('refreshCatalog err:', e.message))
  const catalogIds = service.runtime.state().catalog.map(r => r.id)
  console.log('catalog size:', catalogIds.length, 'sample:', catalogIds.slice(0, 10))

  const loginRes = await fetch(`${base}/api/management/session`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: settingsJson.managementKey }),
  })
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0]

  const liveIds = catalogIds.filter(id => !id.startsWith('combo:') && !id.startsWith('minimaxintl/') && !id.startsWith('loomy/seedance'))
  const deadModels = liveIds.slice(0, 3)
  deadSet = new Set(deadModels)
  console.log('dead models:', deadModels.join(', '))

  const importRes = await fetch(`${base}/api/management/routing/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ combos: [{ id: 'combo:auto-free', name: 'auto-free', models: deadModels, strategy: 'smart', stickyLimit: 3, enabled: true }] }),
  })
  if (!importRes.ok) throw new Error(`routing/import failed: ${importRes.status} ${await importRes.text()}`)

  const saveChain = async models => {
    const res = await fetch(`${base}/api/management/routing/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ combo: { id: 'combo:auto-free', name: 'auto-free', models, strategy: 'smart', stickyLimit: 3, enabled: true } }),
    })
    if (!res.ok) throw new Error(`routing/save failed: ${res.status} ${await res.text()}`)
  }
  const getAutoCombo = async () => (await (await fetch(`${base}/api/management/routing`, { headers: { cookie } })).json()).combos.find(c => c.id === 'combo:auto-free')

  await saveChain(deadModels)

  // The keeper keeps dead candidates in the chain tail as a fallback and only
  // promotes verified-live models to the head, so a dead-only chain is the
  // precondition for the exhaustion scenarios.
  const setChainToDead = async (timeoutMs = 15000) => {
    const t = Date.now()
    let chain = await getAutoCombo()
    while (Date.now() - t < timeoutMs) {
      await saveChain(deadModels)
      chain = await getAutoCombo()
      const models = chain?.models ?? []
      if (models.every(m => deadSet.has(m))) return chain
      await new Promise(r => setTimeout(r, 250))
    }
    return chain
  }

  // The host retries a retryable 429; the recovery contract is that some
  // request inside the window answers 200 with a live model.
  const waitChatOk = async (stream, timeoutMs = 45000) => {
    const t = Date.now()
    let last = { status: 0, text: '' }
    while (Date.now() - t < timeoutMs) {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'combo:auto-free', stream, messages: [{ role: 'user', content: 'Hello' }], max_tokens: 32 }),
      })
      const raw = await res.text()
      let text = ''
      if (stream) {
        text = raw.split('\n').filter(l => l.startsWith('data: ') && l !== 'data: [DONE]')
          .map(l => { try { return JSON.parse(l.slice(6)) } catch { return null } }).filter(Boolean)
          .map(e => e?.choices?.[0]?.delta?.content ?? '').join('')
      } else {
        let parsed = null
        try { parsed = JSON.parse(raw) } catch {}
        text = String(parsed?.choices?.[0]?.message?.content ?? '')
      }
      last = { status: res.status, text }
      if (res.status === 200 && text.startsWith('ANSWER_FROM_') && !deadSet.has(text.replace('ANSWER_FROM_', ''))) {
        return { ok: true, status: res.status, text, waited: Date.now() - t }
      }
      await new Promise(r => setTimeout(r, 1000))
    }
    return { ok: false, status: last.status, text: last.text, waited: Date.now() - t }
  }

  // Scenario 1: streaming request on fully dead chain -> fast retryable 429, background urgent sweep promotes live roster
  mode = 'chain-dead'
  upstreamHits.length = 0
  await setChainToDead()
  const t0 = Date.now()
  const chatRes = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'combo:auto-free', stream: true, messages: [{ role: 'user', content: 'Hello' }], max_tokens: 32 }),
  })
  const rawText = await chatRes.text()
  const elapsed = Date.now() - t0
  record('S1 流式链耗尽快速返回可重试429（不挂起）',
    (chatRes.status === 429 || rawText.includes('"code":"RATE_LIMIT"')) && !chatRes.headers.get('retry-after') && elapsed < 15000,
    `status=${chatRes.status}, 耗时=${Math.round(elapsed / 1000)}s, retry-after=${chatRes.headers.get('retry-after')}`)

  // After the emergency sweep the chain must serve a live model
  const ok1b = await waitChatOk(true)
  record('S1b 紧急恢复后请求成功（流式200+活模型正文）',
    ok1b.ok,
    `status=${ok1b.status}, 等待=${Math.round(ok1b.waited / 1000)}s, body="${ok1b.text.slice(0, 80)}"`)

  // Scenario 2: non-streaming dead chain -> bounded wait+retry (fast retryable 429 OR success, never hang), then succeeds after promotion
  await setChainToDead()
  upstreamHits.length = 0
  const t1 = Date.now()
  const chatRes2 = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'combo:auto-free', stream: false, messages: [{ role: 'user', content: 'Hi' }], max_tokens: 32 }),
  })
  const raw2 = await chatRes2.text()
  let json2 = null; try { json2 = JSON.parse(raw2) } catch {}
  const elapsed2 = Date.now() - t1
  const s2Retryable = (chatRes2.status === 429 || raw2.includes('"code":"RATE_LIMIT"')) && !chatRes2.headers.get('retry-after')
  const s2Succeeded = chatRes2.status === 200 && json2 && json2.choices && json2.choices.length > 0
  record('S2 非流式链耗尽有界等待不挂起（429可重试 或 200成功）',
    (s2Retryable || s2Succeeded) && elapsed2 < 60000,
    `status=${chatRes2.status}, 耗时=${Math.round(elapsed2 / 1000)}s, retry-after=${chatRes2.headers.get('retry-after')}, body="${raw2.slice(0, 120)}"`)

  const ok2b = await waitChatOk(false)
  record('S2b 紧急恢复后请求成功（非流式200+活模型正文）',
    ok2b.ok,
    `status=${ok2b.status}, 等待=${Math.round(ok2b.waited / 1000)}s, content="${ok2b.text.slice(0, 80)}"`)

  // Scenario 3: all models fail -> clean retryable error without retry-after
  mode = 'all-fail'
  upstreamHits.length = 0
  await setChainToDead()
  const t2 = Date.now()
  const chatRes3 = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'combo:auto-free', stream: true, messages: [{ role: 'user', content: 'Hi' }], max_tokens: 32 }),
  })
  const headers3 = Object.fromEntries(chatRes3.headers.entries())
  const raw3 = await chatRes3.text()
  const elapsed3 = Date.now() - t2
  record('S3 全池不可用返回可重试错误（无 retry-after）',
    (chatRes3.status === 429 || raw3.includes('rate_limit_error') || raw3.includes('"code":"RATE_LIMIT"')) && headers3['retry-after'] === undefined,
    `status=${chatRes3.status}, 耗时=${Math.round(elapsed3 / 1000)}s, retry-after=${headers3['retry-after']}, body尾部=${raw3.slice(-220).replace(/\n/g, ' ')}`)

} catch (error) {
  console.error('TEST SCRIPT ERROR:', error)
  exitCode = 1
} finally {
  try { if (service) await service.close() } catch (e) { console.error('close err:', e.message) }
  fakeUpstream.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
  const failed = results.filter(r => !r.ok).length
  console.log(`\nSUMMARY: ${results.length - failed}/${results.length} passed`)
  process.exit(exitCode || (failed ? 1 : 0))
}
