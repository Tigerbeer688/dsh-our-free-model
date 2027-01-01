// Transient partial catalog must not collapse a multi-member combo to one candidate.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildComboCatalog, comboChain, normalizeCombos } from './src/combos.js'

const rows = ['rebuild-a', 'rebuild-b', 'rebuild-c'].map(id => ({ id, contextWindow: 128000 }))
const defs = normalizeCombos([{ id: 'combo:rebuild-test', name: 'rebuild-test', models: rows.map(r => r.id), strategy: 'smart', stickyLimit: 1 }])

test('a transient partial catalog keeps previously-known combo members', () => {
  const full = buildComboCatalog(defs, rows)
  assert.equal(full[0].combo.length, 3)
  // Simulate the catalog rebuild moment where only one member row is back.
  const partial = buildComboCatalog(defs, [rows[0]])
  assert.equal(partial[0].combo.length, 3, 'cached members fill the transient gap')
  const chain = comboChain(partial[0], [rows[0], ...partial], {})
  assert.ok(chain.length >= 2, 'chain is not collapsed to a single candidate')
  assert.deepEqual(chain.map(r => r.id).sort(), rows.map(r => r.id).sort())
})

test('a paused member is not resurrected from the cache', () => {
  buildComboCatalog(defs, rows)
  const paused = buildComboCatalog(defs, [rows[0]], new Set(['rebuild-b']))
  assert.ok(!paused[0].combo.includes('rebuild-b'))
})

test('unknown members still stay missing', () => {
  const defs2 = normalizeCombos([{ id: 'combo:missing-test', name: 'missing-test', models: ['rebuild-a', 'never-seen-model'], strategy: 'fallback' }])
  const out = buildComboCatalog(defs2, [rows[0]])
  assert.deepEqual(out[0].combo, ['rebuild-a'])
  assert.deepEqual(out[0].missingModels, ['never-seen-model'])
})
