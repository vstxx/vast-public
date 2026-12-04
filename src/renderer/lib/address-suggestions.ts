// Ranking for the address bar's bookmark and history suggestions. Match
// quality comes from the command palette's engine; visit frequency and
// recency (including counts and dates imported from another browser) decide
// between comparable matches, as in Chrome's history quick provider.
import { normalizeSearchText, preparePaletteItem, scorePaletteItem, type PreparedPaletteItem } from './palette-search.ts'

export interface RankedAddressMatch {
  type: 'Bookmark' | 'History'
  title: string
  url: string
  favicon?: string
}

interface BookmarkLike { title: string; url: string; favicon?: string }
interface HistoryLike extends BookmarkLike { visitCount: number; lastVisitedAt: number }

const DAY_MS = 86_400_000
// Frequency and recency are worth more here than in the palette: the address
// bar is where people return to the sites they use most.
const ADDRESS_FRECENCY_WEIGHT = 2.5
// Keeps telling sites apart up to about 100 visits instead of 15.
const ADDRESS_FREQUENCY_CAP = 40
const BOOKMARK_BOOST = 20
// Typing the start of a host name is as strong as typing the start of a title
// (the palette engine ranks it lower because titles matter more there).
const HOST_PREFIX_BONUS = 45

// Bookmark and history entries are immutable store objects, so their search
// text is prepared once instead of on every keystroke (1,300 entries cost
// about 6 ms per keystroke without this).
interface SearchText { haystack: string; prepared?: PreparedPaletteItem }
const searchTextCache = new WeakMap<BookmarkLike, SearchText>()

function searchText(item: BookmarkLike): SearchText {
  let text = searchTextCache.get(item)
  if (!text) {
    text = { haystack: `${item.title} ${item.url}`.toLowerCase() }
    searchTextCache.set(item, text)
  }
  return text
}

function prepared(item: BookmarkLike): PreparedPaletteItem {
  const text = searchText(item)
  text.prepared ??= preparePaletteItem({ title: item.title, url: item.url })
  return text.prepared
}

/**
 * Log-scaled visit count (capped at `frequencyCap`, 24 ≈ 15 visits) plus a
 * bonus of 10 for the last day or 5 for the last week.
 */
export function historyFrecencyBoost(visitCount: number, lastVisitedAt: number, now: number, frequencyCap = 24): number {
  const visits = Number.isFinite(visitCount) && visitCount > 0 ? visitCount : 0
  const age = Number.isFinite(lastVisitedAt) ? now - lastVisitedAt : Number.POSITIVE_INFINITY
  const recency = age < DAY_MS ? 10 : age < 7 * DAY_MS ? 5 : 0
  return Math.min(frequencyCap, Math.log2(visits + 1) * 6) + recency
}

/**
 * Returns up to `limit` bookmark/history matches for `query`, best first.
 * One row per address; a bookmark keeps its type but also earns the visits
 * recorded for the same address. `exclude` lists addresses already shown.
 */
export function rankAddressMatches(
  query: string,
  bookmarks: readonly BookmarkLike[],
  history: readonly HistoryLike[],
  now: number,
  exclude: ReadonlySet<string>,
  limit: number
): RankedAddressMatch[] {
  const needle = query.toLowerCase().trim()
  if (!needle || limit <= 0) return []
  const matches = (item: BookmarkLike): boolean => searchText(item).haystack.includes(needle)
  const candidates = new Map<string, { source: BookmarkLike; match: RankedAddressMatch; boost: number; order: number }>()
  let order = 0
  for (const bookmark of bookmarks) {
    if (exclude.has(bookmark.url) || candidates.has(bookmark.url) || !matches(bookmark)) continue
    candidates.set(bookmark.url, { source: bookmark, match: { type: 'Bookmark', title: bookmark.title, url: bookmark.url, favicon: bookmark.favicon }, boost: BOOKMARK_BOOST, order: order++ })
  }
  for (const entry of history) {
    if (exclude.has(entry.url) || !matches(entry)) continue
    const boost = ADDRESS_FRECENCY_WEIGHT * historyFrecencyBoost(entry.visitCount, entry.lastVisitedAt, now, ADDRESS_FREQUENCY_CAP)
    const existing = candidates.get(entry.url)
    if (existing) {
      // History keeps one row per URL; take the best signal if a bookmark shares it.
      existing.boost = Math.max(existing.boost, (existing.match.type === 'Bookmark' ? BOOKMARK_BOOST : 0) + boost)
      continue
    }
    candidates.set(entry.url, { source: entry, match: { type: 'History', title: entry.title, url: entry.url, favicon: entry.favicon }, boost, order: order++ })
  }
  const tokens = normalizeSearchText(needle).split(/\s+/).filter(Boolean)
  return [...candidates.values()]
    .map((candidate) => {
      const item = prepared(candidate.source)
      // Substring matches the token engine does not credit still rank above zero.
      const textScore = Math.max(1, scorePaletteItem(item, tokens))
      const hostBonus = tokens.length > 0 && item.host.startsWith(tokens[0]) ? HOST_PREFIX_BONUS : 0
      return { ...candidate, score: textScore + hostBonus + candidate.boost }
    })
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, limit)
    .map((candidate) => candidate.match)
}
