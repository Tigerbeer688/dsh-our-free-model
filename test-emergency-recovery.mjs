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

  // Scenario 1: streaming request on fully dead chain -> in-place recovery
  mode = 'chain-dead'
  upstreamHits.length = 0
  const t0 = Date.now()
  const chatRes = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'combo:auto-free', stream: true, messages: [{ role: 'user', content: 'Hello' }], max_tokens: 32 }),
  })
  const rawText = await chatRes.text()
  const elapsed = Date.now() - t0
  const bodyEvents = rawText.split('\n').filter(l => l.startsWith('data: ') && l !== 'data: [DONE]').map(l => JSON.parse(l.slice(6)))
  const textOut = bodyEvents.map(e => e?.choices?.[0]?.delta?.content ?? '').join('')
  const errorEvents = bodyEvents.filter(e => e?.error)
  const afterChain = await getAutoCombo()
  record('S1 流式链耗尽原地恢复（200 + 无半截残留 + 链换成链外活口）',
    chatRes.status === 200 && errorEvents.length === 0 && textOut.startsWith('ANSWER_FROM_') && !deadSet.has(textOut.replace('ANSWER_FROM_', '')) && !afterChain.models.some(m => deadSet.has(m)),
    `status=${chatRes.status}, 耗时=${Math.round(elapsed / 1000)}s, 正文="${textOut}", 新链(${afterChain.models.length})=${afterChain.models.join(', ')}`)

  // Scenario 2: non-streaming again with dead chain
  await saveChain(deadModels)
  upstreamHits.length = 0
  const t1 = Date.now()
  const chatRes2 = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'combo:auto-free', stream: false, messages: [{ role: 'user', content: 'Hi' }], max_tokens: 32 }),
  })
  const json2 = await chatRes2.json()
  const elapsed2 = Date.now() - t1
  const after2 = await getAutoCombo()
  record('S2 非流式链耗尽原地恢复',
    chatRes2.status === 200 && String(json2?.choices?.[0]?.message?.content ?? '').startsWith('ANSWER_FROM_') && !deadSet.has(String(json2?.choices?.[0]?.message?.content ?? '').replace('ANSWER_FROM_', '')),
    `status=${chatRes2.status}, 耗时=${Math.round(elapsed2 / 1000)}s, content="${json2?.choices?.[0]?.message?.content ?? JSON.stringify(json2)}", 当前链=${after2.models.length}个`)

  // Scenario 3: all models fail -> clean retryable error without retry-after
  mode = 'all-fail'
  upstreamHits.length = 0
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
