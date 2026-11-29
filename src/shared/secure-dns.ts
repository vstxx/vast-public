// Secure DNS (DNS over HTTPS), Chrome's "Use secure DNS" setting, applied
// with Electron's app.configureHostResolver.

export type SecureDnsSetting = 'automatic' | 'off' | 'cloudflare' | 'google' | 'quad9' | 'custom'

export const SECURE_DNS_PROVIDERS: Record<Exclude<SecureDnsSetting, 'automatic' | 'off' | 'custom'>, { label: string; template: string }> = {
  cloudflare: { label: 'Cloudflare (1.1.1.1)', template: 'https://chrome.cloudflare-dns.com/dns-query' },
  google: { label: 'Google (Public DNS)', template: 'https://dns.google/dns-query{?dns}' },
  quad9: { label: 'Quad9 (9.9.9.9)', template: 'https://dns.quad9.net/dns-query' }
}

/** An RFC 8484 template: https, a host, no credentials or fragment. */
export function isValidDohTemplate(template: string): boolean {
  const value = template.trim()
  if (!value || value.length > 2_048 || /\s/.test(value)) return false
  try {
    // "{?dns}" is a URI template variable, not part of the URL.
    const parsed = new URL(value.replace('{?dns}', ''))
    return parsed.protocol === 'https:' && Boolean(parsed.hostname) && !parsed.username && !parsed.password && !parsed.hash
  } catch {
    return false
  }
}

export interface HostResolverConfiguration {
  secureDnsMode: 'off' | 'automatic' | 'secure'
  secureDnsServers: string[]
}

/**
 * automatic: Chromium upgrades to DoH when the system's resolver offers it
 * and falls back to ordinary DNS. A provider: only DoH, through that server.
 * An invalid custom template keeps automatic (Settings refuses to save one).
 */
export function hostResolverConfiguration(setting: SecureDnsSetting, customTemplate: string): HostResolverConfiguration {
  if (setting === 'off') return { secureDnsMode: 'off', secureDnsServers: [] }
  if (setting === 'custom') {
    return isValidDohTemplate(customTemplate)
      ? { secureDnsMode: 'secure', secureDnsServers: [customTemplate.trim()] }
      : { secureDnsMode: 'automatic', secureDnsServers: [] }
  }
  if (setting === 'automatic') return { secureDnsMode: 'automatic', secureDnsServers: [] }
  const provider = SECURE_DNS_PROVIDERS[setting]
  return provider ? { secureDnsMode: 'secure', secureDnsServers: [provider.template] } : { secureDnsMode: 'automatic', secureDnsServers: [] }
}
