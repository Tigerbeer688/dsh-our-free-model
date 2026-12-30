// Failure-triggered roster healer: pure-function assertions (run: node scripts/combo-heal-test.mjs)
import { healComboRoster } from '../src/combos.js'

let pass = 0, fail = 0
const t = (name, cond) => { if (cond) { pass++; console.log('PASS', name) } else { fail++; console.log('FAIL', name) } }

// dead lane member is dropped even when it is currently stored
const r1 = healComboRoster({
  rows: [{ id: 'a-live' }, { id: 'b-dead' }],
  perf: { 'a-live': { calls: 50, ok: 20 }, 'b-dead': { calls: 40, ok: 0 } },
  availability: {}, existing: ['b-dead', 'a-live'],
})
t('drops dead members', r1.includes('a-live') && !r1.includes('b-dead'))

// roster cap is honoured
const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`m${i}`, { calls: 30, ok: 10 }]))
const r2 = healComboRoster({ rows: Object.keys(many).map(id => ({ id })), perf: many, availability: {}, existing: [] })
t('caps at 16', r2.length === 16)

// non-chat artifacts never join
const r3 = healComboRoster({
  rows: [{ id: 'ofm-translate-4b-instruct-v2' }, { id: 'account:loomy/seedance-2-0-fast' }, { id: 'kilo-auto/free' }],
  perf: { 'ofm-translate-4b-instruct-v2': { calls: 10, ok: 9 }, 'account:loomy/seedance-2-0-fast': { calls: 10, ok: 9 }, 'kilo-auto/free': { calls: 10, ok: 5 } },
  availability: {}, existing: [],
})
t('excludes non-chat models', !r3.some(x => /translate|seedance/.test(x)) && r3.includes('kilo-auto/free'))

// an exhausted pool rebuilds to nothing rather than emptying the chain
const r4 = healComboRoster({
  rows: [{ id: 'x' }], perf: { x: { calls: 40, ok: 0 } },
  availability: { x: { state: 'region-blocked' } }, existing: ['x'],
})
t('returns null when nothing is healthy', r4 === null)

// a freshly logged-in lane enters on the account prior alone
const r5 = healComboRoster({
  rows: [{ id: 'account:loomy/GLM-5.3-Flash', accountProvider: 'loomy' }, { id: 'idle-free' }],
  perf: {}, availability: {}, existing: [],
})
t('logged-in lanes get the prior', r5.includes('account:loomy/GLM-5.3-Flash'))

// one upstream with many aliases still cannot fill the whole chain
const aliases = Array.from({ length: 12 }, (_, i) => ({ id: `account:qodercn/m${i}`, accountProvider: 'qodercn' }))
const others = [{ id: 'kilo-auto/free' }, { id: 'openrouter/free' }]
const perf = {}
for (const r of [...aliases, ...others]) perf[r.id] = { calls: 30, ok: 10 }
const r6 = healComboRoster({ rows: [...aliases, ...others], perf, availability: {}, existing: [] })
const qoder = r6.filter(id => id.includes('qodercn')).length
t('caps one lane at 4 members', qoder === 4 && r6.includes('kilo-auto/free') && r6.includes('openrouter/free'))

// quality veto: HTTP-200-but-garbage models never return after healing
const r7 = healComboRoster({
  rows: [{ id: '~recursive/flint-latest:free' }, { id: 'liquid/lfm-3-1.7b:free' }, { id: 'account:loomy/qwen3.8-flash', accountProvider: 'loomy' }],
  perf: { '~recursive/flint-latest:free': { calls: 183, ok: 145 }, 'liquid/lfm-3-1.7b:free': { calls: 8, ok: 2 }, 'account:loomy/qwen3.8-flash': { calls: 10, ok: 6 } },
  availability: {},
  existing: ['~recursive/flint-latest:free', 'account:loomy/qwen3.8-flash'],
})
t('quality veto blocks flint/lfm', !r7.some(id => /flint-latest|lfm-3-1\.7b/.test(id)) && r7.includes('account:loomy/qwen3.8-flash'))

console.log(fail === 0 ? `ALL PASS (${pass})` : `FAILURES (${fail})`)
process.exit(fail ? 1 : 0)
