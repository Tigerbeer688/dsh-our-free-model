// Quality gate: pure-function assertions (run: node test-quality-gate.mjs)
import { isQualityBlocked, qualityReject, hasChinese, qualityGateEnabled } from './src/model-quality.js'
import { comboChain } from './src/combos.js'

let pass = 0; let fail = 0
const t = (name, cond) => { if (cond) { pass++; console.log('PASS', name) } else { fail++; console.log('FAIL', name) } }

// --- model-quality pure functions ---
t('gate enabled by default', qualityGateEnabled() === true)
t('blocks lfm-3-1.7b', isQualityBlocked('liquid/lfm-3-1.7b:free'))
t('blocks solar-mini', isQualityBlocked('upstage/solar-mini-4-5-free'))
t('blocks flint', isQualityBlocked('recursive/flint-v1.1:free') && isQualityBlocked('~recursive/flint-latest:free'))
t('blocks liquid/ prefix', isQualityBlocked('liquid/x'))
t('blocks stealth/', isQualityBlocked('stealth/glyph-cluster'))
t('allows big models', !isQualityBlocked('prime-intellect/intellect-4:free') && !isQualityBlocked('kilo-auto/free') && !isQualityBlocked('nvidia/nemotron-3.5-super-vl:free'))
t('detects Chinese', hasChinese('涨停后三种走势'))
t('rejects ASCII-only', !hasChinese('OK') && qualityReject('OK') === 'NO_ZH')
t('rejects empty', qualityReject('') === 'EMPTY')
t('rejects undefined', qualityReject(undefined) === 'EMPTY')
t('accepts Chinese answer', qualityReject('1. 高开高走 2. 冲高回落 3. 低开震荡') === null)

// --- comboChain must drop quality-blocked members even if stored ---
const catalog = [
  { id: 'liquid/lfm-3-1.7b:free' },
  { id: 'prime-intellect/intellect-4:free' },
  { id: 'kilo-auto/free' },
]
const entry = { id: 'combo:auto-free', name: 'auto-free', combo: catalog.map(r => r.id), strategy: 'smart', stickyLimit: 3 }
const chain = comboChain(entry, catalog, { live: new Set(catalog.map(r => r.id)), now: Date.now() })
const ids = chain.map(r => r.id)
t('chain drops lfm', !ids.includes('liquid/lfm-3-1.7b:free'))
t('chain keeps big models', ids.includes('prime-intellect/intellect-4:free') && ids.includes('kilo-auto/free'))
t('chain order intact', ids[0] === 'prime-intellect/intellect-4:free' || ids[0] === 'kilo-auto/free')

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
