import assert from 'node:assert/strict'
import test from 'node:test'
import { generateCoverHistory } from '../../src/shared/cover-history.ts'
import { limitRecordedHistory, type CoverHistorySettings } from '../../src/shared/history-policy.ts'

test('cover history generates local, repeatable sessions with independent seeds and bounds', () => {
  const anchorAt = Date.UTC(2026, 11, 3, 18)
  const settings: CoverHistorySettings = { routine: 'learning', language: 'pl', days: 7, generation: { seed: 'test', anchorAt } }
  const rows = generateCoverHistory('work', settings)
  assert.deepEqual(rows, generateCoverHistory('work', structuredClone(settings)))
  assert.notDeepEqual(rows, generateCoverHistory('home', settings))
  assert.notDeepEqual(rows, generateCoverHistory('work', { ...settings, generation: { seed: 'different', anchorAt } }))
  assert.ok(rows.some(({ title }) => title.endsWith('wyszukiwanie')))
  assert.ok(rows.some(({ visitCount }) => visitCount > 1))
  assert.ok(rows.every(({ favicon, workspaceId, lastVisitedAt }) =>
    !favicon && workspaceId === 'work' && lastVisitedAt <= anchorAt && lastVisitedAt > anchorAt - 7 * 86_400_000))
  assert.equal(new Set(rows.map(({ id }) => id)).size, rows.length)
  assert.deepEqual(generateCoverHistory('work', { ...settings, generation: null }), [])
})

test('a full paused workspace keeps its entries when another workspace records a visit', () => {
  const paused = Array.from({ length: 1000 }, (_, index) => ({
    id: `paused-${index}`, workspaceId: 'paused', url: `https://example.test/${index}`, title: 'Saved', lastVisitedAt: 1000 - index, visitCount: 1
  }))
  const newVisit = { ...paused[0], id: 'new', workspaceId: 'recording', lastVisitedAt: 1001 }
  const history = [newVisit, ...paused]
  assert.deepEqual(limitRecordedHistory(history, new Set(['paused'])), history)
})
