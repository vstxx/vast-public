import assert from 'node:assert/strict'
import test from 'node:test'
import type { Tab } from '../../src/shared/types.ts'
import { resolveTabDropSlot, type TabDropItem } from '../../src/renderer/lib/tab-drop-slot.ts'
import { abandonTabDrag, activeTabDragId, beginTabDrag, consumeTabDrop, isTabDragActive } from '../../src/renderer/lib/tab-drag-session.ts'
import {
  RECENT_TAB_GRACE_MS,
  isTabAsleep,
  planRetainedTabIds,
  tabLifecycleLabel,
  type RetentionPlanInput
} from '../../src/renderer/store/tab-lifecycle.ts'

const MINUTE = 60_000

test('a hidden tab with a live page is never shown as asleep', () => {
  assert.equal(isTabAsleep({ lifecycle: 'sleeping', status: 'idle' }, false), false)
  assert.equal(isTabAsleep({ lifecycle: 'active', status: 'idle' }, false), false)
  assert.equal(isTabAsleep({ lifecycle: 'discarded', status: 'idle' }, false), true)
  // Internal pages render instantly; a failed load shows its own error state.
  assert.equal(isTabAsleep({ lifecycle: 'discarded', status: 'idle' }, true), false)
  assert.equal(isTabAsleep({ lifecycle: 'discarded', status: 'error' }, false), false)
  assert.equal(tabLifecycleLabel({ lifecycle: 'sleeping', status: 'idle' }, false, false), 'Ready')
  assert.equal(tabLifecycleLabel({ lifecycle: 'discarded', status: 'idle' }, false, false), 'Asleep · reloads when opened')
  assert.equal(tabLifecycleLabel({ lifecycle: 'discarded', status: 'idle' }, true, false), 'Active')
})

type RetentionTab = Pick<Tab, 'id' | 'pinned' | 'status' | 'lifecycle' | 'lastAccessedAt'>

function plan(tabs: RetentionTab[], overrides: Partial<RetentionPlanInput> = {}): Set<string> {
  const now = 1_000 * MINUTE
  return planRetainedTabIds({
    tabs,
    visibleIds: ['visible'],
    protectedIds: new Set(),
    keepPinnedTabsAwake: false,
    now,
    recency: (tab) => tab.lastAccessedAt,
    hibernateAfterMs: 10 * MINUTE,
    discardAfterMs: 120 * MINUTE,
    maxAwakeWebviews: 3,
    memoryPressureSlots: 0,
    ...overrides
  })
}

function webTab(id: string, idleMinutes: number, extra: Partial<RetentionTab> = {}): RetentionTab {
  return { id, pinned: false, status: 'idle', lifecycle: 'sleeping', lastAccessedAt: 1_000 * MINUTE - idleMinutes * MINUTE, ...extra }
}

test('memory pressure never unloads the tabs someone just left', () => {
  const tabs = [webTab('visible', 0, { lifecycle: 'active' }), webTab('just-left', 0.2), webTab('before-that', 1), webTab('older', 4)]
  const retained = plan(tabs, { memoryPressureSlots: 10 })
  assert.deepEqual([...retained].sort(), ['before-that', 'just-left', 'visible'])
})

test('a tab read for a long time counts as recent from the moment it was left', () => {
  const now = 1_000 * MINUTE
  const tabs = [webTab('visible', 0, { lifecycle: 'active' }), webTab('long-read', 45), webTab('other', 3)]
  const releasedAt = new Map([['long-read', now - 1_000]])
  const retained = plan(tabs, {
    maxAwakeWebviews: 2,
    memoryPressureSlots: 5,
    recency: (tab) => Math.max(tab.lastAccessedAt, releasedAt.get(tab.id) ?? 0)
  })
  assert.ok(retained.has('long-read'))
  // Without the release time the same tab would be the first to go.
  assert.equal(plan(tabs, { maxAwakeWebviews: 2, memoryPressureSlots: 5 }).has('long-read'), false)
})

test('the recent-tab floor is bounded and respects the configured hibernate window', () => {
  const tabs = [webTab('visible', 0, { lifecycle: 'active' }), webTab('a', 0.1), webTab('b', 0.2), webTab('c', 0.3)]
  assert.equal(plan(tabs, { memoryPressureSlots: 10 }).size, 3)
  // A one-minute hibernate setting narrows the window below the default grace.
  const shortWindow = plan([webTab('visible', 0, { lifecycle: 'active' }), webTab('a', 2)], { hibernateAfterMs: MINUTE, memoryPressureSlots: 10 })
  assert.equal(shortWindow.has('a'), false)
  assert.ok(RECENT_TAB_GRACE_MS >= MINUTE)
})

test('call, media and pinned protection survive any memory pressure', () => {
  const tabs = [webTab('visible', 0, { lifecycle: 'active' }), webTab('call', 300), webTab('pinned', 300, { pinned: true }), webTab('plain', 300)]
  const retained = plan(tabs, { protectedIds: new Set(['call']), keepPinnedTabsAwake: true, memoryPressureSlots: 50 })
  assert.deepEqual([...retained].sort(), ['call', 'pinned', 'visible'])
})

test('unloaded and failed tabs are never brought back by the planner', () => {
  const tabs = [webTab('visible', 0, { lifecycle: 'active' }), webTab('gone', 0.1, { lifecycle: 'discarded' }), webTab('broken', 0.1, { status: 'error' })]
  assert.deepEqual([...plan(tabs)], ['visible'])
})

test('without pressure the awake budget still goes to the most recent tabs', () => {
  const tabs = [webTab('visible', 0, { lifecycle: 'active' }), webTab('stale', 60), webTab('fresh', 2), webTab('expired', 500)]
  assert.deepEqual([...plan(tabs)].sort(), ['fresh', 'stale', 'visible'])
})

const strip: TabDropItem[] = [
  { id: 'p1', pinned: true, start: 0, end: 34 },
  { id: 'a', pinned: false, start: 48, end: 148 },
  { id: 'b', pinned: false, start: 152, end: 252 },
  { id: 'c', pinned: false, start: 256, end: 356 }
]

test('a dragged tab lands in the gap nearest the pointer, never on a tab', () => {
  // c spans 256-356: left of its middle is the gap before it, right is after it.
  assert.deepEqual(resolveTabDropSlot(strip, 'a', 280), { targetId: 'c', placement: 'before', index: 2, at: 254 })
  assert.deepEqual(resolveTabDropSlot(strip, 'a', 340), { targetId: 'c', placement: 'after', index: 3, at: 358 })
  assert.deepEqual(resolveTabDropSlot(strip, 'c', 60), { targetId: 'a', placement: 'before', index: 0, at: 46 })
})

test('gaps that would not move the tab show no indicator', () => {
  assert.equal(resolveTabDropSlot(strip, 'b', 160), null)
  assert.equal(resolveTabDropSlot(strip, 'b', 250), null)
  assert.equal(resolveTabDropSlot(strip, 'missing', 100), null)
})

test('a tab stays inside its pinned or unpinned section', () => {
  assert.deepEqual(resolveTabDropSlot(strip, 'c', 5), { targetId: 'a', placement: 'before', index: 0, at: 46 })
  assert.equal(resolveTabDropSlot(strip, 'p1', 300), null)
})

test('the drag session exposes the dragged tab and clears abandoned drags', () => {
  const values = new Map<string, string>()
  const transfer = { effectAllowed: 'none', setData: (type: string, value: string) => { values.set(type, value) } } as unknown as DataTransfer
  beginTabDrag('tab-x', transfer)
  assert.equal(activeTabDragId(), 'tab-x')
  abandonTabDrag()
  assert.equal(isTabDragActive(), false)
  assert.equal(consumeTabDrop('tab-x'), false)
})
