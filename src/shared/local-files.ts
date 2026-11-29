// Local files in browser tabs (Chrome's file:// tabs).
//
// Vast never loads real file:// URLs in tabs: its packaged renderer needs
// Electron's GrantFileProtocolExtraPrivileges fuse, which gives every file://
// document universal access to other files and origins. Local files are
// served instead from vast-file://<token>/<path>, where the token is an
// unguessable grant for one folder the person opened. The main process serves
// them inside a CSP sandbox, so a local page gets an opaque origin, as file://
// does in Chrome: its images, scripts and styles load, but it cannot read
// other files, and web pages cannot reach local files at all.

export const LOCAL_FILE_SCHEME = 'vast-file'
export const LOCAL_FILE_PROTOCOL = `${LOCAL_FILE_SCHEME}:`

/** File types Vast opens from the OS (Open with, double-click, drop). */
export const LOCAL_VIEWABLE_EXTENSIONS = new Set([
  '.html', '.htm', '.xhtml', '.shtml', '.xht', '.mht', '.mhtml', '.svg', '.xml', '.txt', '.text', '.log', '.md', '.json', '.csv',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.ico',
  '.mp4', '.webm', '.ogv', '.mov', '.m4v', '.mp3', '.m4a', '.ogg', '.oga', '.opus', '.wav', '.flac', '.aac',
  '.pdf'
])

export function isLocalFileTabUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === LOCAL_FILE_PROTOCOL && /^[a-f0-9]{32}$/.test(parsed.hostname)
  } catch {
    return false
  }
}

export function localFileToken(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    return parsed.protocol === LOCAL_FILE_PROTOCOL && /^[a-f0-9]{32}$/.test(parsed.hostname) ? parsed.hostname : undefined
  } catch {
    return undefined
  }
}

/**
 * The file:// URL a person sees for a local tab, given its folder's file://
 * URL (always ending in "/"). Query and fragment are kept.
 */
export function displayFileUrl(localUrl: string, rootFileUrl: string): string | undefined {
  try {
    const parsed = new URL(localUrl)
    if (parsed.protocol !== LOCAL_FILE_PROTOCOL) return undefined
    const root = rootFileUrl.endsWith('/') ? rootFileUrl : `${rootFileUrl}/`
    if (parsed.search === LOCAL_VIEW_SOURCE_QUERY) return `view-source:${root}${parsed.pathname.replace(/^\/+/, '')}`
    return `${root}${parsed.pathname.replace(/^\/+/, '')}${parsed.search}${parsed.hash}`
  } catch {
    return undefined
  }
}

/** Query that asks the local handler for a file's source as plain text. */
export const LOCAL_VIEW_SOURCE_QUERY = '?vast-view-source=1'

/** view-source: of an http(s) page; Chromium shows it as inert text. */
export function isViewSourceWebUrl(url: string): boolean {
  if (!/^view-source:/i.test(url)) return false
  try {
    const inner = new URL(url.slice('view-source:'.length))
    return (inner.protocol === 'http:' || inner.protocol === 'https:') && !inner.username && !inner.password
  } catch {
    return false
  }
}

/** The View Source URL for a page, or undefined where there is no source to show. */
export function viewSourceUrlFor(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      parsed.hash = ''
      return `view-source:${parsed.toString()}`
    }
    if (isLocalFileTabUrl(url)) {
      parsed.hash = ''
      parsed.search = LOCAL_VIEW_SOURCE_QUERY
      return parsed.toString()
    }
  } catch {
    // No source view.
  }
  return undefined
}

/** True for explicit local input in the omnibox: file:// URLs and absolute paths. */
export function looksLikeLocalPath(input: string, platform: string): boolean {
  const value = input.trim()
  if (!value || value.length > 32_768 || value.includes('\0')) return false
  if (/^file:\/\//i.test(value)) return true
  if (platform === 'win32') return /^[a-z]:[\\/]/i.test(value)
  // A leading slash followed by a path, not "//host" (protocol-relative).
  return /^\/(?!\/)\S/.test(value) || /^~\//.test(value)
}
