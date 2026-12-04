// One definition of "browsing data" for Delete browsing data, Clear on exit
// and the storage-backup scrub, so the three can never disagree about what a
// category removes.
import type { PersistedData } from './types'

export type BrowsingDataKind =
  | 'history'
  | 'downloads'
  | 'siteMemory'
  | 'snapshots'
  | 'recentlyClosed'
  | 'cookies'
  | 'siteStorage'
  | 'cache'
  | 'permissions'

export type BrowsingDataRange = 'hour' | 'day' | 'week' | 'month' | 'all'

export interface BrowsingDataRequest {
  kinds: BrowsingDataKind[]
  range: BrowsingDataRange
}

export interface BrowsingDataKindInfo {
  kind: BrowsingDataKind
  label: string
  help: string
  /** Stored by Vast with dates, so a time range applies. */
  ranged: boolean
  /** Offered for Clear on exit. */
  onExit: boolean
}

export const BROWSING_DATA_KINDS: readonly BrowsingDataKindInfo[] = [
  { kind: 'history', label: 'Browsing history', help: 'Visited pages, their visit counts and icons.', ranged: true, onExit: true },
  { kind: 'downloads', label: 'Download history', help: 'The list of downloads. Downloaded files stay on disk; active downloads are kept.', ranged: true, onExit: true },
  { kind: 'siteMemory', label: 'Site Memory', help: 'Zoom, mute and side panel choices Vast remembers per site.', ranged: true, onExit: true },
  { kind: 'snapshots', label: 'Session snapshots', help: 'Saved workspace snapshots in the session timeline.', ranged: true, onExit: true },
  { kind: 'recentlyClosed', label: 'Recently closed tabs', help: 'Tabs you can reopen with Ctrl+Shift+T.', ranged: true, onExit: true },
  { kind: 'cookies', label: 'Cookies', help: 'Signs you out of most sites.', ranged: false, onExit: true },
  { kind: 'siteStorage', label: 'Site storage', help: 'Local storage, IndexedDB, service workers and file systems of websites. Extension data is kept.', ranged: false, onExit: true },
  { kind: 'cache', label: 'Cached files', help: 'Images, scripts and compiled code kept to load pages faster.', ranged: false, onExit: true },
  { kind: 'permissions', label: 'Site permissions', help: 'Per-site Allow and Block decisions return to Ask.', ranged: false, onExit: false }
]

export const BROWSING_DATA_RANGES: ReadonlyArray<{ value: BrowsingDataRange; label: string }> = [
  { value: 'hour', label: 'Last hour' },
  { value: 'day', label: 'Last 24 hours' },
  { value: 'week', label: 'Last 7 days' },
  { value: 'month', label: 'Last 4 weeks' },
  { value: 'all', label: 'All time' }
]

const KIND_SET = new Set<string>(BROWSING_DATA_KINDS.map((info) => info.kind))
const EXIT_KIND_SET = new Set<string>(BROWSING_DATA_KINDS.filter((info) => info.onExit).map((info) => info.kind))
const RANGE_MS: Record<Exclude<BrowsingDataRange, 'all'>, number> = {
  hour: 60 * 60_000,
  day: 24 * 60 * 60_000,
  week: 7 * 24 * 60 * 60_000,
  month: 28 * 24 * 60 * 60_000
}

/** What Clear on exit removed before 1.2.0 ("Clear cookies/site data on exit"). */
export const LEGACY_CLEAR_ON_EXIT_KINDS: readonly BrowsingDataKind[] = ['cookies', 'siteStorage', 'cache']

export const PROFILE_BROWSING_DATA_KINDS: readonly BrowsingDataKind[] = ['history', 'downloads', 'siteMemory', 'snapshots', 'recentlyClosed']
export const SITE_BROWSING_DATA_KINDS: readonly BrowsingDataKind[] = ['cookies', 'siteStorage', 'cache']

export function isBrowsingDataRange(value: unknown): value is BrowsingDataRange {
  return value === 'hour' || value === 'day' || value === 'week' || value === 'month' || value === 'all'
}

/** Known kinds only, without duplicates, in display order. */
export function normalizeBrowsingDataKinds(value: unknown, { onExit = false } = {}): BrowsingDataKind[] {
  if (!Array.isArray(value)) return []
  const allowed = onExit ? EXIT_KIND_SET : KIND_SET
  const requested = new Set(value.filter((item): item is string => typeof item === 'string' && allowed.has(item)))
  return BROWSING_DATA_KINDS.map((info) => info.kind).filter((kind) => requested.has(kind))
}

/** Throws on anything but a well-formed request (IPC boundary). */
export function parseBrowsingDataRequest(value: unknown): BrowsingDataRequest {
  if (!value || typeof value !== 'object') throw new Error('Invalid browsing data request.')
  const input = value as { kinds?: unknown; range?: unknown }
  if (!Array.isArray(input.kinds) || input.kinds.length > BROWSING_DATA_KINDS.length * 2) throw new Error('Invalid browsing data categories.')
  if (input.kinds.some((kind) => typeof kind !== 'string' || !KIND_SET.has(kind))) throw new Error('Unknown browsing data category.')
  if (!isBrowsingDataRange(input.range)) throw new Error('Invalid time range.')
  const kinds = normalizeBrowsingDataKinds(input.kinds)
  if (kinds.length === 0) throw new Error('Choose at least one kind of data.')
  return { kinds, range: input.range }
}

/** First timestamp the range covers; 0 for all time. */
export function browsingDataRangeStart(range: BrowsingDataRange, now: number): number {
  return range === 'all' ? 0 : Math.max(0, now - RANGE_MS[range])
}

export function hasSiteBrowsingData(kinds: readonly BrowsingDataKind[]): boolean {
  return kinds.some((kind) => SITE_BROWSING_DATA_KINDS.includes(kind))
}

export function hasProfileBrowsingData(kinds: readonly BrowsingDataKind[]): boolean {
  return kinds.some((kind) => PROFILE_BROWSING_DATA_KINDS.includes(kind))
}

export type BrowsingDataLists = Pick<PersistedData, 'history' | 'downloads' | 'siteMemory' | 'sessionSnapshots' | 'recentlyClosedTabs'>

export interface BrowsingDataPruneResult<T extends Partial<BrowsingDataLists>> {
  data: T
  removed: number
}

// A timestamp that is missing or not a number cannot be placed in a range, so
// only "All time" removes it.
function inRange(timestamp: unknown, since: number): boolean {
  if (since <= 0) return true
  return typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp >= since
}

/**
 * Removes the requested Vast-managed lists, limited to entries last used at
 * or after `since`. History keeps one aggregated entry per address, so an
 * address visited in the range is removed with its whole visit count. Active
 * downloads are never removed. Lists that are absent stay absent, so the same
 * function prunes live data, storage backups and recovery snapshots.
 */
export function pruneBrowsingData<T extends Partial<BrowsingDataLists>>(
  data: T,
  kinds: readonly BrowsingDataKind[],
  since: number
): BrowsingDataPruneResult<T> {
  const next: T = { ...data }
  let removed = 0
  const prune = <K extends keyof BrowsingDataLists>(key: K, remove: (item: BrowsingDataLists[K][number]) => boolean): void => {
    const list = data[key] as BrowsingDataLists[K] | undefined
    if (!Array.isArray(list)) return
    const kept = (list as Array<BrowsingDataLists[K][number]>).filter((item) => !remove(item))
    if (kept.length === list.length) return
    removed += list.length - kept.length
    ;(next as Partial<BrowsingDataLists>)[key] = kept as BrowsingDataLists[K]
  }
  if (kinds.includes('history')) prune('history', (entry) => inRange(entry?.lastVisitedAt, since))
  if (kinds.includes('downloads')) prune('downloads', (item) => item?.state !== 'progressing' && inRange(item?.startedAt, since))
  if (kinds.includes('siteMemory')) prune('siteMemory', (entry) => inRange(entry?.lastUsedAt, since))
  if (kinds.includes('snapshots')) prune('sessionSnapshots', (snapshot) => inRange(snapshot?.createdAt, since))
  if (kinds.includes('recentlyClosed')) prune('recentlyClosedTabs', (tab) => inRange(tab?.closedAt, since))
  return { data: next, removed }
}
