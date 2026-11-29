/**
 * The origin a login belongs to (scheme, host and non-default port), or
 * nothing for pages Vast never saves for (file:, data:, internal pages…).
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

export type OriginMatch = 'exact' | 'related'

/** The registrable domain of a host ("example.co.uk"), from the Public Suffix List. */
export type RegistrableDomain = (host: string) => string | null | undefined

/**
 * Whether a login saved for `saved` may be offered on `page`, as Chrome does:
 * - exact: same origin, or the same host upgraded from http to https;
 * - related: another host of the same registrable domain (same scheme and
 *   port). Offered only as an explicit choice, never filled on its own.
 * A login saved on https is never offered on plain http.
 */
export function matchOrigins(saved: string, page: string, registrableDomain: RegistrableDomain): OriginMatch | undefined {
  let savedUrl: URL
  let pageUrl: URL
  try {
    savedUrl = new URL(saved)
    pageUrl = new URL(page)
  } catch {
    return undefined
  }
  if (savedUrl.origin === pageUrl.origin) return 'exact'
  if (savedUrl.protocol === 'http:' && pageUrl.protocol === 'https:' && savedUrl.hostname === pageUrl.hostname) {
    // The same host moved from http to https (default ports on both).
    if (savedUrl.port === '' && pageUrl.port === '') return 'exact'
  }
  if (savedUrl.protocol !== pageUrl.protocol || savedUrl.port !== pageUrl.port) return undefined
  if (isIpAddress(savedUrl.hostname) || isIpAddress(pageUrl.hostname)) return undefined
  const savedDomain = registrableDomain(savedUrl.hostname)
  const pageDomain = registrableDomain(pageUrl.hostname)
  if (!savedDomain || savedDomain !== pageDomain) return undefined
  return 'related'
}

function isIpAddress(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[')
}

/** The host as shown in prompts ("accounts.example.com"). */
export function displayHost(origin: string): string {
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}
