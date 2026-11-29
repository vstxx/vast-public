// Pure helpers for Save Page As and the Back/Forward menus.

import { extname } from 'node:path'
import { isLocalFileTabUrl } from '../../shared/local-files.ts'
import type { NavigationEntrySummary } from '../../shared/types'

const MAX_HISTORY_MENU_ENTRIES = 15

/** A file name for Save Page As, from the page title (Chrome uses the title). */
export function savePageFilename(title: string, url: string): string {
  let base = title.trim()
  if (!base) {
    try {
      const parsed = new URL(url)
      base = parsed.pathname.split('/').filter(Boolean).pop()?.replace(/\.[a-z0-9]{1,8}$/i, '') || parsed.hostname
    } catch {
      base = ''
    }
  }
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 150)
  // Windows reserves device names even with an extension.
  const safe = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned) ? `${cleaned}_` : cleaned
  return `${safe || 'page'}.html`
}

export function saveTypeForPath(path: string): 'MHTML' | 'HTMLComplete' {
  return /^\.mht(?:ml)?$/i.test(extname(path)) ? 'MHTML' : 'HTMLComplete'
}

export function savable(url: string): boolean {
  try {
    const protocol = new URL(url).protocol
    return protocol === 'http:' || protocol === 'https:' || isLocalFileTabUrl(url)
  } catch {
    return false
  }
}

/** Back (newest first) and forward entries around the current one, as Chrome's menus list them. */
export function historyMenuEntries(entries: readonly { url: string; title: string }[], activeIndex: number, direction: 'back' | 'forward'): NavigationEntrySummary[] {
  const result: NavigationEntrySummary[] = []
  if (direction === 'back') {
    for (let index = activeIndex - 1; index >= 0 && result.length < MAX_HISTORY_MENU_ENTRIES; index--) {
      result.push({ index, url: entries[index].url, title: entries[index].title })
    }
  } else {
    for (let index = activeIndex + 1; index < entries.length && result.length < MAX_HISTORY_MENU_ENTRIES; index++) {
      result.push({ index, url: entries[index].url, title: entries[index].title })
    }
  }
  return result
}
