/**
 * The origin a site sign-in belongs to (scheme, host and non-default port),
 * or nothing for anything Vast never saves for (file:, data:, internal pages…).
 */
export function signonOrigin(rawUrl: string): string | undefined {
  try {
    const url = new URL(rawUrl)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    if (!url.hostname) return undefined
    return url.origin
  } catch {
    return undefined
  }
}
