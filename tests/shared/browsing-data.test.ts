import assert from 'node:assert/strict'
import test from 'node:test'

import {
  BROWSING_DATA_KINDS,
  browsingDataRangeStart,
  normalizeBrowsingDataKinds,
  parseBrowsingDataRequest,
  pruneBrowsingData
} from '../../src/shared/browsing-data.ts'

const HOUR = 3_600_000
const now = Date.UTC(2026, 10, 30, 12)

const lists = () => ({
  history: [
    { id: 'h-new', url: 'https://new.test/', title: 'New', visitCount: 3, lastVisitedAt: now - 10 * 60_000 },
    { id: 'h-old', url: 'https://old.test/', title: 'Old', visitCount: 40, lastVisitedAt: now - 30 * 24 * HOUR },
    { id: 'h-bad', url: 'https://bad.test/', title: 'Bad', visitCount: 1, lastVisitedAt: Number.NaN }
  ],
  downloads: [
    { id: 'd-done', state: 'completed', startedAt: now - 5 * 60_000 },
    { id: 'd-active', state: 'progressing', startedAt: now - 60_000 },
    { id: 'd-old', state: 'completed', startedAt: now - 3 * 24 * HOUR }
  ],
  siteMemory: [{ origin: 'https://new.test', lastUsedAt: now - 60_000 }, { origin: 'https://old.test', lastUsedAt: now - 9 * 24 * HOUR }],
  sessionSnapshots: [{ id: 's1', createdAt: now - 20 * 60_000 }, { id: 's2', createdAt: now - 2 * 24 * HOUR }],
  recentlyClosedTabs: [{ id: 'r1', closedAt: now - 2 * 60_000 }, { id: 'r2', closedAt: now - 5 * HOUR }]
}) as any

test('a time range removes only entries last used inside it', () => {
  const since = browsingDataRangeStart('hour', now)
  const { data, removed } = pruneBrowsingData(lists(), ['history', 'downloads', 'siteMemory', 'snapshots', 'recentlyClosed'], since)
  assert.deepEqual(data.history.map((entry: any) => entry.id), ['h-old', 'h-bad'], 'an entry without a usable date is kept unless All time is chosen')
  assert.deepEqual(data.downloads.map((item: any) => item.id), ['d-active', 'd-old'], 'active downloads are never removed')
  assert.deepEqual(data.siteMemory.map((entry: any) => entry.origin), ['https://old.test'])
  assert.deepEqual(data.sessionSnapshots.map((snapshot: any) => snapshot.id), ['s2'])
  assert.deepEqual(data.recentlyClosedTabs.map((tab: any) => tab.id), ['r2'])
  assert.equal(removed, 5)
})

test('All time removes every entry, including undated ones, but still keeps active downloads', () => {
  const { data, removed } = pruneBrowsingData(lists(), ['history', 'downloads'], browsingDataRangeStart('all', now))
  assert.deepEqual(data.history, [])
  assert.deepEqual(data.downloads.map((item: any) => item.id), ['d-active'])
  assert.equal(removed, 5)
})

test('only the chosen lists change, and absent lists stay absent', () => {
  const input = lists()
  const { data, removed } = pruneBrowsingData({ history: input.history }, ['siteMemory', 'downloads'], 0)
  assert.equal(removed, 0)
  assert.equal(data.history, input.history)
  assert.equal('siteMemory' in data, false)
  assert.equal('downloads' in data, false)
  const untouched = lists()
  pruneBrowsingData(untouched, ['history'], 0)
  assert.equal(untouched.history.length, 3, 'the input is not mutated')
})

test('ranges are measured back from now and never go negative', () => {
  assert.equal(browsingDataRangeStart('day', now), now - 24 * HOUR)
  assert.equal(browsingDataRangeStart('month', now), now - 28 * 24 * HOUR)
  assert.equal(browsingDataRangeStart('week', 1_000), 0)
  assert.equal(browsingDataRangeStart('all', now), 0)
})

test('requests from the renderer are validated before anything is deleted', () => {
  assert.deepEqual(parseBrowsingDataRequest({ kinds: ['cache', 'history', 'history'], range: 'day' }), { kinds: ['history', 'cache'], range: 'day' })
  for (const bad of [
    null,
    'history',
    { kinds: 'history', range: 'all' },
    { kinds: [], range: 'all' },
    { kinds: ['history', 'passwords'], range: 'all' },
    { kinds: ['history', 7], range: 'all' },
    { kinds: ['history'], range: 'forever' },
    { kinds: Array.from({ length: 100 }, () => 'history'), range: 'all' }
  ]) {
    assert.throws(() => parseBrowsingDataRequest(bad), undefined, JSON.stringify(bad))
  }
})

test('Clear on exit accepts only the categories it offers', () => {
  assert.deepEqual(normalizeBrowsingDataKinds(['permissions', 'cookies', 'bogus', 'history']), ['history', 'cookies', 'permissions'])
  assert.deepEqual(normalizeBrowsingDataKinds(['permissions', 'cookies', 'history'], { onExit: true }), ['history', 'cookies'])
  assert.deepEqual(normalizeBrowsingDataKinds('cookies', { onExit: true }), [])
  assert.equal(BROWSING_DATA_KINDS.find((info) => info.kind === 'permissions')?.onExit, false)
})
