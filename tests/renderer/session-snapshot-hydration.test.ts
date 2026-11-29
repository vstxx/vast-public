import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeDeferredSessionSnapshots } from '../../src/shared/session-snapshot-list.ts'
import type { SessionSnapshot } from '../../src/shared/types.ts'

const previous: SessionSnapshot = {
  id: 'saved-startup', title: 'Workspace session', workspaceId: 'work', activeUrl: 'https://example.test/',
  tabIds: ['tab'], trigger: 'startup', createdAt: 1_000_000,
  tabs: [{ title: 'Example', url: 'https://example.test/', pinned: false, lastAccessedAt: 1_000_000 }]
}

test('deferred hydration retains all 80 snapshots after an identical quick restart', () => {
  const saved = [previous, ...Array.from({ length: 79 }, (_, i) => ({ ...previous, id: `older-${i}` }))]
  const startup = { ...previous, id: 'new-startup', createdAt: previous.createdAt + 10_000 }
  assert.deepEqual(mergeDeferredSessionSnapshots([startup], saved), saved)
})

test('deferred hydration keeps distinct startup states and entries created while loading', () => {
  const startup = { ...previous, id: 'changed-startup', activeUrl: 'https://example.test/other', createdAt: previous.createdAt + 10_000 }
  const manual = { ...startup, trigger: 'manual' as const, id: 'manual', createdAt: startup.createdAt + 500 }
  assert.deepEqual(mergeDeferredSessionSnapshots([manual, startup], [previous]), [manual, startup, previous])
})
