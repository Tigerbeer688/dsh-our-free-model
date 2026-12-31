// Integration test for the quality gate in probeModel (fake upstream, no network).
// Run: node test-probe-quality.mjs
// Needs OUR_FREE_MODEL_BASE to point at the fake server BEFORE src/upstream.js loads.
import http from 'node:http'

let mode = 'empty' // 'empty' | 'chinese' | 'ascii'
const srv = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => { body += c })
  req.on('end', () => {
    const isStream = body.includes('"stream":true')
    if (isStream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"pong"}}]}\n\n')
      res.end('data: [DONE]\n\n')
      return
    }
    // non-stream quality probe
    let content = ''
    if (mode === 'chinese') content = '1. 高开高走 2. 冲高回落 3. 低开震荡。'
    else if (mode === 'ascii') content = 'OK OK OK'
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }))
  })
})
await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
const port = srv.address().port
process.env.OUR_FREE_MODEL_BASE = `http://127.0.0.1:${port}`

const { probeModel } = await import('./src/probe.js')
const model = { id: 'fake/model', channel: 'anonymous', providerId: 'fake' }

let pass = 0, fail = 0
const t = (name, cond) => { if (cond) { pass++; console.log('PASS', name) } else { fail++; console.log('FAIL', name) } }

mode = 'empty'
const r1 = await probeModel(model)
t('empty content rejected by quality gate', r1.state !== 'available' && /empty/i.test(r1.detail || ''))

mode = 'ascii'
const r2 = await probeModel(model)
t('non-Chinese reply rejected', r2.state !== 'available' && /Chinese/i.test(r2.detail || ''))

mode = 'chinese'
const r3 = await probeModel(model)
t('Chinese reply accepted', r3.state === 'available')

console.log(`\n${pass} passed, ${fail} failed`)
srv.close()
process.exit(fail ? 1 : 0)
