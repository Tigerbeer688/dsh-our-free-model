import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recentUsageHealth } from './src/health-stats.js'
import { comboChain, resetRotation } from './src/combos.js'

const now = Date.now()
const rows = ['a', 'b', 'c'].map(id => ({ id, contextWindow: 128000 }))
const sample = (model, ok, extra = {}) => ({ model, ok, at: now, ttftMs: ok ? 500 : null, ...extra })

test('recent real-traffic success marks a model live; repeated failure demotes it', () => {
  const stats = { samples: [
    sample('a', true),
    sample('b', false), sample('b', false), sample('b', false), sample('b', false), sample('b', true),
  ] }
  const recent = recentUsageHealth(stats, rows, now)
  assert.ok(recent.live.has('a'))
  assert.ok(!recent.live.has('b'))
  assert.equal(recent.health.b.penalty, 2)
})

test('stale samples and slow first-token models are handled', () => {
  const stale = { samples: [{ model: 'a', ok: true, at: now - 16 * 60_000, ttftMs: 100 }] }
  assert.equal(recentUsageHealth(stale, rows, now).live.size, 0)
  const slow = { samples: Array.from({ length: 6 }, () => sample('c', true, { ttftMs: 5000 })) }
  assert.equal(recentUsageHealth(slow, rows, now).health.c.penalty, 1)
})

test('smart comboChain promotes a recently successful model ahead of roster order', () => {
  resetRotation()
  const entry = { id: 'combo:t', combo: ['a', 'b', 'c'], strategy: 'smart', stickyLimit: 1 }
  const stats = { samples: Array.from({ length: 5 }, () => sample('c', true)) }
  const recent = recentUsageHealth(stats, rows, now)
  const chain = comboChain(entry, rows, { now, live: recent.live, health: recent.health }).map(row => row.id)
  assert.equal(chain[0], 'c')
})

test('a recently failing model is pushed behind healthy ones', () => {
  resetRotation()
  const entry = { id: 'combo:t2', combo: ['a', 'b', 'c'], strategy: 'smart', stickyLimit: 1 }
  const stats = { samples: [
    sample('a', false), sample('a', false), sample('a', false), sample('a', false), sample('a', false), sample('a', true),
    sample('b', true),
  ] }
  const recent = recentUsageHealth(stats, rows, now)
  const chain = comboChain(entry, rows, { now, live: recent.live, health: recent.health }).map(row => row.id)
  assert.notEqual(chain[0], 'a')
  assert.ok(chain.indexOf('b') < chain.indexOf('a'))
})
