// Bounded auto-free roster: dedupe, live-first, lane interleave, quality filter.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildAutoFreeRoster, interleaveByLane, AUTO_FREE_ROSTER_MAX } from './src/combos.js'
import { isQualityBlocked } from './src/model-quality.js'

test('dedupe + cap 32', () => {
  const ids = Array.from({ length: 80 }, (_, i) => `lane${i % 4}/m${i}`)
  const roster = buildAutoFreeRoster({ live: ids.slice(0, 4), previous: ids, standbys: [...ids, ...ids] })
  assert.ok(roster.length <= AUTO_FREE_ROSTER_MAX)
  assert.equal(new Set(roster).size, roster.length)
})

test('live tier comes first and lanes are interleaved', () => {
  const live = ['loomy/a1', 'loomy/a2', 'kilo-auto/b', 'nvidia/c']
  const previous = ['loomy/x1', 'loomy/x2', 'qwen/y']
  const roster = buildAutoFreeRoster({ live, previous })
  // every live model precedes every non-live model
  const firstNonLive = roster.findIndex(id => !live.includes(id))
  const lastLive = Math.max(...live.map(id => roster.indexOf(id)))
  assert.ok(firstNonLive === -1 || firstNonLive > lastLive)
  // top entries are not all from one lane
  assert.ok(new Set(roster.slice(0, 3).map(id => id.split('/')[0])).size >= 2)
})

test('quality-blocked models cannot come back through previous/standby tail', () => {
  const clean = id => !isQualityBlocked(id)
  const roster = buildAutoFreeRoster({
    live: ['kilo-auto/free', 'liquid/lfm-3-1.7b:free'],
    previous: ['liquid/lfm-3-1.7b:free', 'nvidia/nemotron-3.5-super-vl:free'],
    standbys: ['upstage/solar-mini-4-5-free', 'kilo-auto/free'],
    clean,
  })
  assert.ok(!roster.some(id => isQualityBlocked(id)))
  assert.ok(roster.includes('kilo-auto/free'))
})

test('interleaveByLane round-robins without dropping ids', () => {
  const ids = ['a/1', 'a/2', 'a/3', 'b/1', 'c/1']
  assert.deepEqual(interleaveByLane(ids), ['a/1', 'b/1', 'c/1', 'a/2', 'a/3'])
})
