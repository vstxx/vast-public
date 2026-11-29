// Site search and custom search engines (Chrome's "Manage search engines and
// site search"): a name, a keyword typed before the query in the omnibox, and
// an https:// URL with %s where the query goes.

import type { SearchEngine } from './types'

export const MAX_CUSTOM_SEARCH_ENGINES = 50

export interface CustomSearchEngine {
  id: string
  name: string
  shortcut: string
  searchUrl: string
}

export function isValidSearchKeyword(keyword: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,23}$/i.test(keyword.trim())
}

/** https:// (or http://localhost) with exactly where the query goes: %s. */
export function isValidSearchTemplate(template: string): boolean {
  const value = template.trim()
  if (!value.includes('%s') || value.length > 2_048 || /\s/.test(value)) return false
  try {
    const parsed = new URL(value.replace(/%s/g, 'query'))
    const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
    return (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && local)) && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

export function customSearchEngineId(keyword: string): string {
  return `custom-${keyword.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
}

export function sanitizeCustomSearchEngines(input: unknown, reservedKeywords: ReadonlySet<string> = new Set()): CustomSearchEngine[] {
  if (!Array.isArray(input)) return []
  const result: CustomSearchEngine[] = []
  const keywords = new Set<string>()
  for (const item of input.slice(0, MAX_CUSTOM_SEARCH_ENGINES)) {
    if (!item || typeof item !== 'object') continue
    const { name, shortcut, searchUrl } = item as Record<string, unknown>
    if (typeof name !== 'string' || typeof shortcut !== 'string' || typeof searchUrl !== 'string') continue
    const keyword = shortcut.trim().toLowerCase()
    const label = name.trim().slice(0, 80)
    if (!label || !isValidSearchKeyword(keyword) || reservedKeywords.has(keyword) || keywords.has(keyword) || !isValidSearchTemplate(searchUrl)) continue
    keywords.add(keyword)
    result.push({ id: customSearchEngineId(keyword), name: label, shortcut: keyword, searchUrl: searchUrl.trim() })
  }
  return result
}

export function customEngineAsSearchEngine(engine: CustomSearchEngine): SearchEngine {
  let homeUrl = engine.searchUrl
  try {
    homeUrl = new URL(engine.searchUrl.replace(/%s/g, '')).origin
  } catch {
    // Keep the template.
  }
  return { id: engine.id, name: engine.name, shortcut: engine.shortcut, searchUrl: engine.searchUrl, homeUrl }
}
