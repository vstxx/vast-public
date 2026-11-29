// Back/forward history saved with a tab, so a restored or reloaded-from-
// discard tab keeps its Back and Forward lists (Chrome's session restore).
// Only web pages are kept: internal pages, local files and data/blob URLs
// are dropped, and private workspaces are never persisted at all.

export const MAX_TAB_HISTORY_ENTRIES = 50

export interface TabHistoryEntry {
  url: string
  title: string
}

export interface TabHistorySnapshot {
  entries: TabHistoryEntry[]
  index: number
}

export function isRestorableHistoryUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length > 8_192) return false
  try {
    const parsed = new URL(url)
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

/**
 * The window of restorable entries around the active one, or undefined when
 * the active entry itself is not restorable or there is nothing to go back
 * or forward to.
 */
export function tabHistorySnapshot(entries: readonly { url: string; title?: string }[], activeIndex: number): TabHistorySnapshot | undefined {
  if (!Number.isInteger(activeIndex) || activeIndex < 0 || activeIndex >= entries.length) return undefined
  if (!isRestorableHistoryUrl(entries[activeIndex].url)) return undefined
  const kept: TabHistoryEntry[] = []
  let index = -1
  entries.forEach((entry, position) => {
    if (!isRestorableHistoryUrl(entry.url)) return
    if (position === activeIndex) index = kept.length
    kept.push({ url: entry.url, title: typeof entry.title === 'string' ? entry.title.slice(0, 512) : '' })
  })
  if (kept.length < 2 || index < 0) return undefined
  // Keep the entries nearest the active one, as many back as forward when both run long.
  const half = Math.floor(MAX_TAB_HISTORY_ENTRIES / 2)
  const start = Math.max(0, Math.min(index - half, kept.length - MAX_TAB_HISTORY_ENTRIES))
  const window = kept.slice(start, start + MAX_TAB_HISTORY_ENTRIES)
  return { entries: window, index: index - start }
}

export function sanitizeTabHistory(input: unknown): TabHistorySnapshot | undefined {
  if (!input || typeof input !== 'object') return undefined
  const { entries, index } = input as { entries?: unknown; index?: unknown }
  if (!Array.isArray(entries) || entries.length < 2 || entries.length > MAX_TAB_HISTORY_ENTRIES) return undefined
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= entries.length) return undefined
  const clean: TabHistoryEntry[] = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') return undefined
    const { url, title } = entry as { url?: unknown; title?: unknown }
    if (!isRestorableHistoryUrl(url) || (title !== undefined && typeof title !== 'string')) return undefined
    clean.push({ url, title: typeof title === 'string' ? title.slice(0, 512) : '' })
  }
  return { entries: clean, index }
}

export function sameTabHistory(a: TabHistorySnapshot | undefined, b: TabHistorySnapshot | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.index !== b.index || a.entries.length !== b.entries.length) return false
  return a.entries.every((entry, position) => entry.url === b.entries[position].url)
}
