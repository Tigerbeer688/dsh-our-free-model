// Cooling members must not eat the bounded attempt budget before healthy ones.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FreeModelAdapter } from './src/adapter.js'

const members = ['cool-a', 'cool-b', 'ok-c'].map(id => ({ id, vision: true }))
const chain = { id: 'combo:cool-test', name: 'cool-test', combo: members.map(r => r.id), strategy: 'fallback', stickyLimit: 1 }

async function attempted(health) {
  const tried = []
  const adapter = new FreeModelAdapter({ recordTurn() {}, warn() {} })
  adapter.runSingle = async function * (_options, row) {
    tried.push(row.id)
    yield { type: 'text-delta', text: 'OK' }
    return { ok: true }
  }
  const snapshot = { settings: {}, catalog: members, membership: {}, routing: { health } }
  const chunks = []
  for await (const chunk of adapter.runCombo(
    { provider: 'main', model: chain.id, maxTokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    chain,
    snapshot,
  )) chunks.push(chunk)
  return { tried, chunks }
}

test('cooling candidates are skipped before healthy candidates are attempted', async () => {
  const now = Date.now()
  const { tried } = await attempted({
    'cool-a': { blockedUntil: now + 60_000, penalty: 0 },
    'cool-b': { blockedUntil: now + 60_000, penalty: 0 },
  })
  assert.deepEqual(tried, ['ok-c'])
})

test('when all candidates are cooling, the original list is still attempted', async () => {
  const now = Date.now()
  const { tried } = await attempted({
    'cool-a': { blockedUntil: now + 60_000, penalty: 0 },
    'cool-b': { blockedUntil: now + 60_000, penalty: 0 },
    'ok-c': { blockedUntil: now + 60_000, penalty: 0 },
  })
  assert.equal(tried[0], 'cool-a')
})
