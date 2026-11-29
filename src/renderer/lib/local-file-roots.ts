// The folder behind each vast-file:// grant, so local tabs show the file://
// URL a person expects. Filled from the main process at startup and as
// folders are granted; purely for display.

import { displayFileUrl, localFileToken } from '../../shared/local-files.ts'

const roots = new Map<string, string>()

export function rememberLocalFileRoots(entries: Record<string, string>): void {
  for (const [token, rootFileUrl] of Object.entries(entries)) {
    if (/^[a-f0-9]{32}$/.test(token) && /^file:\/\//.test(rootFileUrl)) roots.set(token, rootFileUrl)
  }
}

/** file:// URL for a local tab, or undefined when the folder is not known yet. */
export function localFileDisplayUrl(url: string): string | undefined {
  const token = localFileToken(url)
  const root = token ? roots.get(token) : undefined
  return root ? displayFileUrl(url, root) : undefined
}

/** Readable path ("C:\Docs\a.html" or "/home/a.html") for titles and suggestions. */
export function localFileDisplayPath(url: string): string | undefined {
  const fileUrl = localFileDisplayUrl(url)
  if (!fileUrl) return undefined
  try {
    const parsed = new URL(fileUrl)
    const path = decodeURIComponent(parsed.pathname)
    return /^\/[a-z]:\//i.test(path) ? path.slice(1).replace(/\//g, '\\') : path
  } catch {
    return undefined
  }
}
