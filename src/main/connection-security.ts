// Connection security for the address bar and Site information, derived from
// what the tab actually committed rather than from the URL text.
//
// - A main-frame navigation that commits over https was accepted by
//   Chromium's certificate verifier (Vast never overrides certificate errors,
//   HSTS or the network stack). One that fails, including every certificate
//   error, leaves the tab on an error state that is never shown as secure.
// - Certificate details come from Chromium's own verification of each host:
//   the session's verify procedure only records the result and returns
//   Chromium's verdict unchanged (-3), so validation is never weakened.

import { X509Certificate } from 'node:crypto'
import type { Session, WebContents } from 'electron/main'
import type { ConnectionSecurityLevel, SiteCertificateInformation } from '../shared/types'

interface CommittedState {
  url: string
  /** Net error code of the last failed main-frame load after the commit. */
  failedCode?: number
  failedUrl?: string
  certificateError?: string
}

interface CertificateRecord {
  certificate: Electron.Certificate
  /** Chromium's own verdict: "net::OK" or a net error name. */
  verificationResult: string
  errorCode: number
  verifiedAt: number
}

const MAX_RECORDED_HOSTS = 256
const committed = new Map<number, CommittedState>()
const trackedContents = new Set<number>()
const recordingSessions = new WeakSet<Session>()
const certificatesBySession = new WeakMap<Session, Map<string, CertificateRecord>>()

function protocolOf(url: string): string | undefined {
  try {
    return new URL(url).protocol
  } catch {
    return undefined
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

/** The security level for a committed URL (no failure). */
export function securityLevelForUrl(url: string): ConnectionSecurityLevel {
  // View Source reflects the connection its page came over.
  if (/^view-source:/i.test(url)) return securityLevelForUrl(url.slice('view-source:'.length))
  const protocol = protocolOf(url)
  if (protocol === 'https:' || protocol === 'wss:') return 'secure'
  if (protocol === 'http:') {
    try {
      // Chrome shows loopback http as a neutral page, not "Not secure".
      return isLoopbackHost(new URL(url).hostname) ? 'neutral' : 'not-secure'
    } catch {
      return 'not-secure'
    }
  }
  if (protocol === 'file:' || protocol === 'vast-file:' || protocol === 'vast:' || protocol === 'about:' || protocol === 'data:' || protocol === 'blob:') return 'neutral'
  return 'not-secure'
}

export function securityLevelFor(contents: WebContents): ConnectionSecurityLevel {
  if (contents.isDestroyed()) return 'neutral'
  const state = committed.get(contents.id)
  if (state?.failedCode !== undefined) return 'error'
  return securityLevelForUrl(state?.url ?? contents.getURL())
}

/** Net errors -200..-299 are certificate errors (net/base/net_error_list.h). */
export function isCertificateErrorCode(code: number): boolean {
  return code <= -200 && code > -300
}

export function trackConnectionSecurity(contents: WebContents): void {
  if (trackedContents.has(contents.id)) return
  trackedContents.add(contents.id)
  const id = contents.id
  contents.on('did-navigate', (_event, url) => {
    committed.set(id, { url })
  })
  contents.on('did-fail-load', (_event, errorCode, _description, validatedURL, isMainFrame) => {
    // -3 is an aborted load (a newer navigation or a download): not a failure.
    if (!isMainFrame || errorCode === -3 || errorCode === 0) return
    const previous = committed.get(id)
    committed.set(id, { url: previous?.url ?? validatedURL, failedCode: errorCode, failedUrl: validatedURL, certificateError: previous?.certificateError })
  })
  contents.on('certificate-error', (event, url, error, _certificate, callback, isMainFrame) => {
    // Vast never bypasses certificate errors; record what happened for the
    // error page and Site information, and keep Chromium's rejection.
    event.preventDefault()
    if (isMainFrame) {
      const previous = committed.get(id)
      committed.set(id, { url: previous?.url ?? url, failedCode: previous?.failedCode, failedUrl: url, certificateError: error })
    }
    callback(false)
  })
  contents.once('destroyed', () => {
    committed.delete(id)
    trackedContents.delete(id)
  })
}

export function lastCertificateErrorFor(contents: WebContents): string | undefined {
  return committed.get(contents.id)?.certificateError
}

/** Records Chromium's certificate verdicts for a session, unchanged. */
export function recordCertificatesForSession(target: Session): void {
  if (recordingSessions.has(target)) return
  recordingSessions.add(target)
  const records = new Map<string, CertificateRecord>()
  certificatesBySession.set(target, records)
  target.setCertificateVerifyProc((request, callback) => {
    // Answer first: -3 means "use Chromium's own result". Recording happens
    // after, so the handshake never waits on it.
    callback(-3)
    try {
      const hostname = request.hostname.toLowerCase()
      records.delete(hostname)
      records.set(hostname, { certificate: request.certificate, verificationResult: request.verificationResult, errorCode: request.errorCode, verifiedAt: Date.now() })
      if (records.size > MAX_RECORDED_HOSTS) records.delete(records.keys().next().value as string)
    } catch {
      // Recording is best effort; verification already completed.
    }
  })
}

function fingerprintOf(certificate: Electron.Certificate): string | undefined {
  try {
    return new X509Certificate(certificate.data).fingerprint256
  } catch {
    return undefined
  }
}

function subjectAltNames(certificate: Electron.Certificate): string[] {
  try {
    const raw = new X509Certificate(certificate.data).subjectAltName ?? ''
    return raw.split(/,\s*/).map((entry) => entry.replace(/^DNS:|^IP Address:/, '')).filter(Boolean).slice(0, 50)
  } catch {
    return []
  }
}

/** Certificate details for the tab's committed https origin, if Chromium verified one. */
export function certificateInformationFor(contents: WebContents): SiteCertificateInformation | undefined {
  if (contents.isDestroyed()) return undefined
  const state = committed.get(contents.id)
  const url = state?.url ?? contents.getURL()
  let hostname: string
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return undefined
    hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  } catch {
    return undefined
  }
  const record = certificatesBySession.get(contents.session)?.get(hostname)
  if (!record) return undefined
  const chain: SiteCertificateInformation['chain'] = []
  let cursor: Electron.Certificate | undefined = record.certificate
  while (cursor && chain.length < 6) {
    chain.push({ subject: cursor.subjectName, issuer: cursor.issuerName })
    cursor = cursor.issuerCert && cursor.issuerCert !== cursor && cursor.issuerCert.fingerprint !== cursor.fingerprint ? cursor.issuerCert : undefined
  }
  return {
    hostname,
    subject: record.certificate.subjectName,
    issuer: record.certificate.issuerName,
    validFrom: record.certificate.validStart * 1000,
    validTo: record.certificate.validExpiry * 1000,
    serialNumber: record.certificate.serialNumber,
    fingerprintSha256: fingerprintOf(record.certificate),
    subjectAltNames: subjectAltNames(record.certificate),
    verificationResult: record.verificationResult,
    chain
  }
}
