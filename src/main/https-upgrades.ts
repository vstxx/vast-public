// HTTPS-only mode with Chrome's HTTPS-First fallback: Vast upgrades http://
// navigations to https://, and when the upgraded load fails, the error page
// offers to continue to the HTTP site. Choosing that exempts the host for the
// rest of this session (until Vast quits, or the private workspace ends).

import type { Session } from 'electron/main'

const MAX_RECORDED_UPGRADES = 200
const upgrades = new Map<string, string>()
const exemptHosts = new WeakMap<Session, Set<string>>()

function withoutHash(url: string): string {
  const index = url.indexOf('#')
  return index === -1 ? url : url.slice(0, index)
}

/** Remembers that Vast, not the site, turned httpUrl into httpsUrl. */
export function recordHttpsUpgrade(httpUrl: string, httpsUrl: string): void {
  const key = withoutHash(httpsUrl)
  upgrades.delete(key)
  upgrades.set(key, httpUrl)
  while (upgrades.size > MAX_RECORDED_UPGRADES) upgrades.delete(upgrades.keys().next().value as string)
}

/** The http:// URL to offer when this https:// URL was Vast's upgrade. */
export function httpFallbackFor(failedUrl: string): string | undefined {
  const fallback = upgrades.get(withoutHash(failedUrl))
  if (!fallback) return undefined
  try {
    return new URL(fallback).protocol === 'http:' ? fallback : undefined
  } catch {
    return undefined
  }
}

export function exemptHostFromHttpsUpgrade(target: Session, host: string): void {
  const hosts = exemptHosts.get(target) ?? new Set<string>()
  hosts.add(host.toLowerCase())
  exemptHosts.set(target, hosts)
}

export function isHostExemptFromHttpsUpgrade(target: Session | undefined, host: string): boolean {
  return Boolean(target && exemptHosts.get(target)?.has(host.toLowerCase()))
}

export function clearHttpsUpgradeExemptions(target: Session): void {
  exemptHosts.delete(target)
}
