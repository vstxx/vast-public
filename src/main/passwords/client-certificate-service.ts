import { app, webContents, type WebContents } from 'electron/main'
import { randomUUID } from 'node:crypto'
import type { ClientCertificateRequest } from '../../shared/passwords/types'
import { isRegisteredBrowserTab } from '../screen-share-sources'
import { onPrivateSessionEnded } from '../session-persistence'
import { ownerWindowOf } from './site-sign-in-service'

// The client certificate chooser, instead of Electron silently sending the
// first certificate. A choice is remembered per session and site until the
// session ends, as in Chrome.

interface CertificateRequest {
  contentsId: number
  host: string
  targetSession: Electron.Session
  certificates: Electron.Certificate[]
  callback: (certificate?: Electron.Certificate) => void
}

export class ClientCertificateService {
  private readonly requests = new Map<string, CertificateRequest>()
  // Keyed by the Session object itself: private sessions have no storage
  // path, and two of them must never share a remembered choice.
  private readonly remembered = new WeakMap<Electron.Session, Map<string, string>>()

  install(): void {
    onPrivateSessionEnded((target) => this.remembered.delete(target))
    app.on('select-client-certificate', (event, contents, url, certificates, callback) => {
      if (!contents || contents.isDestroyed() || certificates.length === 0) return
      event.preventDefault()
      this.onClientCertificate(contents, url, certificates, callback)
    })
  }

  private onClientCertificate(contents: WebContents, url: string, certificates: Electron.Certificate[], callback: (certificate?: Electron.Certificate) => void): void {
    let host: string
    try {
      host = new URL(url).host
    } catch {
      callback()
      return
    }
    // Ownership first: only a live tab in a Vast window may reuse or be asked
    // about a certificate.
    const owner = ownerWindowOf(contents)
    if (!owner || !isRegisteredBrowserTab(contents)) {
      callback()
      return
    }
    const remembered = this.remembered.get(contents.session)?.get(host)
    const known = remembered ? certificates.find((certificate) => certificate.fingerprint === remembered) : undefined
    if (known) {
      callback(known)
      return
    }
    const request: ClientCertificateRequest = {
      id: randomUUID(),
      host,
      certificates: certificates.slice(0, 50).map((certificate) => ({
        id: certificate.fingerprint,
        subject: certificate.subjectName,
        issuer: certificate.issuerName,
        validTo: certificate.validExpiry * 1000,
        serialNumber: certificate.serialNumber
      }))
    }
    // A tab that closes or crashes while the chooser is open cancels the
    // handshake instead of leaving it to a later, unrelated answer.
    let settled = false
    const abandon = (): void => {
      if (settled || !this.requests.delete(request.id)) return
      settled = true
      try { callback() } catch { /* The handshake is already gone. */ }
      if (!owner.isDestroyed() && !owner.webContents.isDestroyed()) owner.webContents.send('vast:passwords:client-certificate-closed', { requestId: request.id })
    }
    contents.once('destroyed', abandon)
    contents.once('render-process-gone', abandon)
    this.requests.set(request.id, {
      contentsId: contents.id,
      host,
      targetSession: contents.session,
      certificates,
      callback: (certificate) => {
        if (settled) return
        settled = true
        if (!contents.isDestroyed()) {
          contents.removeListener('destroyed', abandon)
          contents.removeListener('render-process-gone', abandon)
        }
        callback(certificate)
      }
    })
    owner.webContents.send('vast:passwords:client-certificate', request)
  }

  resolve(host: WebContents, requestId: string, fingerprint: string | null): void {
    const pending = this.requests.get(requestId)
    if (!pending) return
    this.requests.delete(requestId)
    const contents = webContents.fromId(pending.contentsId)
    if (!contents || contents.isDestroyed() || ownerWindowOf(contents)?.webContents !== host) {
      pending.callback()
      return
    }
    if (contents.session !== pending.targetSession) {
      pending.callback()
      return
    }
    const certificate = fingerprint ? pending.certificates.find((candidate) => candidate.fingerprint === fingerprint) : undefined
    // Chrome remembers the choice for the site until the browser restarts;
    // here it belongs to this session alone and ends with it.
    if (certificate) {
      const bySession = this.remembered.get(pending.targetSession) ?? new Map<string, string>()
      bySession.set(pending.host, certificate.fingerprint)
      this.remembered.set(pending.targetSession, bySession)
    }
    pending.callback(certificate)
  }
}
