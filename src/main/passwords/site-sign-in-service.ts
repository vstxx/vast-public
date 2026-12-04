import { app, webContents, type BrowserWindow, type WebContents } from 'electron/main'
import { randomUUID } from 'node:crypto'
import type { HttpAuthRequest } from '../../shared/passwords/types'
import { isRegisteredBrowserTab } from '../screen-share-sources'
import { windowRegistry } from '../windows/WindowRegistry'
import { isDurableSession } from '../session-persistence'
import { signonOrigin } from './password-origin'
import type { PasswordStore } from './password-store'

// Vast's sign-in dialog for sites that ask for a username and password
// natively (HTTP Basic or Digest authentication, and proxies). The dialog is
// browser chrome, never the page. "Remember" saves the sign-in once it worked;
// the next time the same site and realm ask, the dialog is filled from it.
//
// This is the whole password manager: Vast never watches, fills or saves
// website login forms.

const HTTP_AUTH_FAILURE_WINDOW_MS = 4_000

export interface SiteSignInPolicy {
  /** The "Save and fill site sign-ins" setting. */
  enabled(): boolean
}

interface HttpAuthPending {
  request: HttpAuthRequest
  contentsId: number
  origin: string
  realm?: string
  /** The saved sign-in the dialog was filled from. */
  savedId?: string
  callbacks: Array<(username?: string, password?: string) => void>
}

interface HttpAuthSubmitted {
  contentsId: number
  origin: string
  realm?: string
  username: string
  password: string
  /** The person ticked "Remember" in the sign-in dialog. */
  remember: boolean
  /** The answering tab's session is on disk; only then may "Remember" save. */
  durable: boolean
  at: number
  timer?: NodeJS.Timeout
}

export function ownerWindowOf(contents: WebContents): BrowserWindow | undefined {
  const owner = windowRegistry.vastWindowForWebContents(contents)
  return owner && !owner.isDestroyed() && !owner.webContents.isDestroyed() ? owner : undefined
}

export class SiteSignInService {
  private readonly pending = new Map<string, HttpAuthPending>()
  private readonly submitted = new Map<number, HttpAuthSubmitted>()
  private readonly watchedContents = new Set<number>()

  constructor(private readonly store: PasswordStore, private readonly policy: SiteSignInPolicy) {}

  install(): void {
    app.on('login', (event, contents, details, authInfo, callback) => {
      if (!contents || contents.isDestroyed() || !isRegisteredBrowserTab(contents)) return
      event.preventDefault()
      void this.onHttpAuth(contents, details, authInfo, callback)
    })
  }

  /** A tab that closes inside the failure window still saves a ticked "Remember". */
  private watch(contents: WebContents): void {
    if (this.watchedContents.has(contents.id)) return
    this.watchedContents.add(contents.id)
    const id = contents.id
    contents.once('destroyed', () => {
      this.watchedContents.delete(id)
      const submitted = this.submitted.get(id)
      if (submitted?.timer) clearTimeout(submitted.timer)
      if (submitted?.remember) void this.succeeded(id, submitted)
      else this.submitted.delete(id)
    })
  }

  private async onHttpAuth(
    contents: WebContents,
    details: Electron.AuthenticationResponseDetails,
    authInfo: Electron.AuthInfo,
    callback: (username?: string, password?: string) => void
  ): Promise<void> {
    const scheme = authInfo.isProxy ? 'http' : (() => {
      try {
        return new URL(details.url).protocol.replace(':', '')
      } catch {
        return 'https'
      }
    })()
    const host = authInfo.port && !['80', '443'].includes(String(authInfo.port)) ? `${authInfo.host}:${authInfo.port}` : authInfo.host
    const origin = signonOrigin(`${scheme}://${host}`)
    if (!origin) {
      callback()
      return
    }
    this.watch(contents)
    const realm = authInfo.realm || undefined
    const key = `${contents.id}|${origin}|${realm ?? ''}|${authInfo.isProxy}`
    // Several requests may ask at once (page and its resources): one dialog answers all.
    const pending = this.pending.get(key)
    if (pending) {
      pending.callbacks.push(callback)
      return
    }
    // Asked again right after an answer: the credentials were wrong.
    const submitted = this.submitted.get(contents.id)
    const failedBefore = Boolean(submitted && submitted.origin === origin && (submitted.realm ?? '') === (realm ?? '') && Date.now() - submitted.at < HTTP_AUTH_FAILURE_WINDOW_MS)
    if (submitted?.timer) clearTimeout(submitted.timer)
    if (failedBefore) this.submitted.delete(contents.id)

    const usable = this.store.status().available && this.policy.enabled() && !authInfo.isProxy
    let saved: { id: string; username: string; password: string } | undefined
    if (usable && !failedBefore) saved = await this.store.find(origin, realm).catch(() => undefined)
    // Proxy sign-ins and private tabs are never saved; "Remember" shows only where saving can happen.
    const canRemember = usable && isDurableSession(contents.session)
    const request: HttpAuthRequest = {
      id: randomUUID(),
      host,
      realm,
      isProxy: authInfo.isProxy,
      scheme: authInfo.scheme,
      insecure: scheme === 'http',
      canRemember,
      ...(saved ? { username: saved.username, password: saved.password, saved: true } : {})
    }
    this.pending.set(key, { request, contentsId: contents.id, origin, realm, savedId: saved?.id, callbacks: [callback] })
    const owner = ownerWindowOf(contents)
    if (!owner || contents.isDestroyed()) {
      this.answer(key)
      return
    }
    owner.webContents.send('vast:passwords:http-auth', request)
  }

  private answer(key: string, username?: string, password?: string): void {
    const pending = this.pending.get(key)
    if (!pending) return
    this.pending.delete(key)
    for (const callback of pending.callbacks) {
      try {
        if (username !== undefined && password !== undefined) callback(username, password)
        else callback()
      } catch {
        // The request is already gone.
      }
    }
  }

  /** "Forget" in the sign-in dialog: deletes the saved sign-in it was filled from. */
  async forget(host: WebContents, requestId: string): Promise<boolean> {
    const pending = [...this.pending.values()].find((item) => item.request.id === requestId)
    if (!pending?.savedId) return false
    const contents = webContents.fromId(pending.contentsId)
    if (!contents || contents.isDestroyed() || ownerWindowOf(contents)?.webContents !== host) return false
    const entry = await this.store.entry(pending.savedId)
    // Only that site's sign-in, never another saved one.
    if (!entry || entry.origin !== pending.origin || (entry.realm ?? '') !== (pending.realm ?? '')) return false
    const removed = await this.store.remove(entry.id)
    if (removed) pending.savedId = undefined
    return removed
  }

  async resolve(host: WebContents, requestId: string, answer: { username: string; password: string; remember?: boolean } | null): Promise<void> {
    const entry = [...this.pending.entries()].find(([, pending]) => pending.request.id === requestId)
    if (!entry) return
    const [key, pending] = entry
    const contents = webContents.fromId(pending.contentsId)
    if (!contents || contents.isDestroyed() || ownerWindowOf(contents)?.webContents !== host) {
      this.answer(key)
      return
    }
    if (!answer || typeof answer.username !== 'string' || typeof answer.password !== 'string' || answer.username.length > 1_024 || answer.password.length > 4_096) {
      this.answer(key)
      return
    }
    this.answer(key, answer.username, answer.password)
    if (pending.request.isProxy) return
    // No new challenge within a moment means the credentials worked: save them if asked to.
    const submitted: HttpAuthSubmitted = {
      contentsId: contents.id,
      origin: pending.origin,
      realm: pending.realm,
      username: answer.username,
      password: answer.password,
      remember: answer.remember === true && pending.request.canRemember,
      durable: isDurableSession(contents.session),
      at: Date.now()
    }
    submitted.timer = setTimeout(() => void this.succeeded(contents.id, submitted), HTTP_AUTH_FAILURE_WINDOW_MS)
    this.submitted.set(contents.id, submitted)
  }

  private async succeeded(contentsId: number, submitted: HttpAuthSubmitted): Promise<void> {
    // A new challenge in the window replaced or cleared this entry: the credentials were wrong.
    if (this.submitted.get(contentsId) !== submitted) return
    this.submitted.delete(contentsId)
    // The session's durability was recorded when the answer was given; a private sign-in is never saved.
    if (!submitted.remember || !submitted.durable || !submitted.password || !this.store.status().available) return
    await this.store.remember({ origin: submitted.origin, realm: submitted.realm, username: submitted.username, password: submitted.password }).catch(() => undefined)
  }
}
