import type { Tab } from '../../shared/types'

export function restoredTabLifecycle(priority: boolean): Tab['lifecycle'] {
  return priority ? 'active' : 'discarded'
}

export function isInactiveTabEligibleForRetention(tab: Pick<Tab, 'lifecycle' | 'status'>): boolean {
  return tab.status !== 'error' && tab.lifecycle !== 'discarded'
}

export function isTabRetainedWithoutAutomaticHibernation(
  tab: Pick<Tab, 'id' | 'lifecycle'>,
  visibleIds: ReadonlySet<string>
): boolean {
  return tab.lifecycle !== 'discarded' || visibleIds.has(tab.id)
}

export function sameTabRetentionInputs(current: readonly Tab[], previous: readonly Tab[]): boolean {
  if (current === previous) return true
  return current.length === previous.length && current.every((tab, index) => {
    const prior = previous[index]
    return tab.id === prior.id && tab.url === prior.url && tab.status === prior.status &&
      tab.lifecycle === prior.lifecycle && tab.pinned === prior.pinned &&
      tab.lastAccessedAt === prior.lastAccessedAt
  })
}

export function hasInactiveRetentionCandidates(
  tabs: readonly Pick<Tab, 'id' | 'url' | 'lifecycle' | 'status'>[],
  visibleIds: ReadonlySet<string>,
  isInternalUrl: (url: string) => boolean
): boolean {
  return tabs.some((tab) => !visibleIds.has(tab.id) && !isInternalUrl(tab.url) &&
    tab.lifecycle !== 'discarded' && tab.status !== 'error')
}

/**
 * A tab is asleep only when its page is really unloaded, so opening it loads
 * the page again. A hidden tab whose page is still live ('sleeping' in the
 * lifecycle model) is just in the background and is never marked asleep.
 */
export function isTabAsleep(tab: Pick<Tab, 'lifecycle' | 'status'>, internal: boolean): boolean {
  return tab.lifecycle === 'discarded' && tab.status !== 'error' && !internal
}

/** Short state shown in tab tooltips and the All tabs list. */
export function tabLifecycleLabel(tab: Pick<Tab, 'lifecycle' | 'status'>, active: boolean, internal: boolean): string {
  if (tab.lifecycle === 'crashed') return 'Crashed'
  if (active) return 'Active'
  if (isTabAsleep(tab, internal)) return 'Asleep · reloads when opened'
  return 'Ready'
}

/** Hidden tabs used this recently are kept loaded, even under memory pressure. */
export const RECENT_TAB_GRACE_MS = 5 * 60_000
/** At most this many recently used hidden tabs are protected that way. */
export const RECENT_TAB_FLOOR = 2

type RetentionTab = Pick<Tab, 'id' | 'pinned' | 'status' | 'lifecycle' | 'lastAccessedAt'>

export interface RetentionPlanInput {
  /** Web tabs only (internal pages never hold a webview slot). */
  tabs: readonly RetentionTab[]
  visibleIds: readonly string[]
  protectedIds: ReadonlySet<string>
  keepPinnedTabsAwake: boolean
  now: number
  /** When each tab was last in use. Covers tabs that were visible until just now. */
  recency: (tab: RetentionTab) => number
  hibernateAfterMs: number
  discardAfterMs: number
  maxAwakeWebviews: number
  memoryPressureSlots: number
}

/**
 * Which web tabs keep a live page while automatic hibernation is on. Visible,
 * call, and (optionally) pinned tabs always stay. The last couple of tabs
 * someone just left also stay, so switching back and forth never reloads a
 * page. The remaining awake slots go to the most recently used tabs.
 */
export function planRetainedTabIds(input: RetentionPlanInput): Set<string> {
  const retained = new Set<string>(input.visibleIds)
  for (const tab of input.tabs) {
    if (input.protectedIds.has(tab.id)) retained.add(tab.id)
    else if (input.keepPinnedTabsAwake && tab.pinned && tab.status !== 'error') retained.add(tab.id)
  }
  const rest = input.tabs
    .filter((tab) => !retained.has(tab.id) && isInactiveTabEligibleForRetention(tab))
    .map((tab) => ({ tab, idleMs: input.now - input.recency(tab) }))
    .sort((a, b) => a.idleMs - b.idleMs)

  const recentWindow = Math.min(RECENT_TAB_GRACE_MS, input.hibernateAfterMs)
  for (const entry of rest.slice(0, RECENT_TAB_FLOOR)) {
    if (entry.idleMs <= recentWindow) retained.add(entry.tab.id)
  }

  const pinnedFirst = (entries: typeof rest): typeof rest => input.keepPinnedTabsAwake
    ? [...entries.filter((entry) => entry.tab.pinned), ...entries.filter((entry) => !entry.tab.pinned)]
    : entries
  // Within the hibernate window a hidden tab keeps its page. Past the discard
  // deadline it is always unloaded; between the two it only stays while
  // awake slots remain.
  const hibernating = pinnedFirst(rest.filter((entry) => entry.idleMs <= input.hibernateAfterMs))
  const idleFill = pinnedFirst(rest.filter((entry) => entry.idleMs > input.hibernateAfterMs && entry.idleMs <= input.discardAfterMs))
  const limit = Math.max(retained.size, input.maxAwakeWebviews - input.memoryPressureSlots)
  for (const entry of [...hibernating, ...idleFill]) {
    if (retained.size >= limit) break
    retained.add(entry.tab.id)
  }
  return retained
}

export function isInactiveTabUnloadCandidate(
  tab: Pick<Tab, 'id' | 'pinned'>,
  context: {
    activeTabId?: string
    splitTabIds?: readonly string[]
    keepAwakeTabIds: readonly string[]
    keepPinnedTabsAwake: boolean
    internal: boolean
  }
): boolean {
  if (tab.id === context.activeTabId || context.splitTabIds?.includes(tab.id)) return false
  if (context.internal || context.keepAwakeTabIds.includes(tab.id)) return false
  if (tab.pinned && context.keepPinnedTabsAwake) return false
  return true
}
