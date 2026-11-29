import { app, ipcMain, webContents, type BrowserWindow, type IpcMainEvent, type WebContents } from 'electron/main'
import { randomUUID } from 'node:crypto'
import {
  applyCredentialEvidence,
  initialCredentialAssessment,
  type CredentialAttemptAssessment,
  type CredentialEvidenceKind
} from '../../shared/passwords/credential-capture-state'
import { generatePassword } from '../../shared/passwords/password-generator'
import type {
  ClientCertificateRequest,
  HttpAuthRequest,
  PasswordFieldFocus,
  PasswordFieldRole,
  PasswordOfferAction,
  PasswordSaveOffer,
  PasswordSuggestionsPayload,
  SavedPasswordKind
} from '../../shared/passwords/types'
import { isRegisteredBrowserTab } from '../screen-share-sources'
import { windowRegistry } from '../windows/WindowRegistry'
import { displayHost, matchOrigins, signonOrigin } from './password-origin'
import { getDomain } from '../tldts-runtime'
import { isDurableSession, onPrivateSessionEnded } from '../session-persistence'
import type { PasswordStore } from './password-store'

// Vast's password manager, as Chrome's: it offers to save logins after they
// work, fills saved ones when the person picks an account under a login
// field, suggests strong passwords on sign-up forms, and handles HTTP
// authentication and client certificates. Pages never see saved accounts;
// the account list is drawn by the browser chrome over the tab.

const USERNAME_MEMORY_MS = 5 * 60_000
const HTTP_AUTH_FAILURE_WINDOW_MS = 4_000
const EVIDENCE_EVENTS = new Set<CredentialEvidenceKind>([
  'form-disappeared', 'password-fields-disappeared', 'validation-error', 'password-refocused', 'form-still-visible'
])

export interface PasswordManagerPolicy {
  /** Saving offered (Vast setting, and no extension turned the manager off). */
  offerToSave(contents: WebContents): Promise<boolean>
  /** Saved accounts offered under login fields. */
  autofill(contents: WebContents): Promise<boolean>
}

interface SuggestionSession {
  id: string
  contentsId: number
  fieldToken: string
  origin: string
  role: PasswordFieldRole
  accountIds: Set<string>
  generated?: string
}

interface Attempt {
  id: string
  contentsId: number
  origin: string
  pageUrl: string
  kind: 'login' | 'signup' | 'change-password'
  username: string
  password: string
  currentPassword?: string
  generated: boolean
  assessment: CredentialAttemptAssessment
  navigatedFrom?: string
  createdAt: number
}

interface Offer {
  offer: PasswordSaveOffer
  origin: string
  kind: SavedPasswordKind
  realm?: string
  password: string
  currentPassword?: string
}

interface HttpAuthPending {
  request: HttpAuthRequest
  contentsId: number
  origin: string
  realm?: string
  /** The saved login the dialog was filled from. */
  savedId?: string
  callbacks: Array<(username?: string, password?: string) => void>
}

interface HttpAuthSubmitted {
  contentsId: number
  origin: string
  realm?: string
  username: string
  password: string
  /** The person ticked "Remember password" in the sign-in dialog. */
  remember: boolean
  /** The answering tab's session is on disk; only then may "Remember" save. */
  durable: boolean
  at: number
  timer?: NodeJS.Timeout
}

export class PasswordService {
  private readonly sessions = new Map<number, SuggestionSession>()
  private readonly attempts = new Map<number, Attempt>()
  private readonly offers = new Map<string, Offer>()
  private readonly offerByContents = new Map<number, string>()
  private readonly rememberedUsernames = new Map<number, { origin: string; username: string; at: number }>()
  private readonly httpAuth = new Map<string, HttpAuthPending>()
  private readonly httpAuthSubmitted = new Map<number, HttpAuthSubmitted>()
  private readonly certificateRequests = new Map<string, { contentsId: number; host: string; targetSession: Electron.Session; certificates: Electron.Certificate[]; callback: (certificate?: Electron.Certificate) => void }>()
  // Keyed by the Session object itself: private sessions have no storage
  // path, and two of them must never share a remembered choice.
  private readonly rememberedCertificates = new WeakMap<Electron.Session, Map<string, string>>()
  private readonly installedContents = new Set<number>()

  constructor(private readonly store: PasswordStore, private readonly policy: PasswordManagerPolicy) {}

  install(): void {
    onPrivateSessionEnded((target) => this.rememberedCertificates.delete(target))
    ipcMain.on('vast:passwords:field', (event, report: unknown) => void this.onField(event, report))
    ipcMain.on('vast:passwords:field-blur', (event) => this.withGuest(event, (contents) => this.hideSuggestions(contents)))
    ipcMain.on('vast:passwords:popup-key', (event, key: unknown) => this.withGuest(event, (contents) => {
      if (typeof key !== 'string' || !['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(key)) return
      this.sendToOwner(contents, 'vast:passwords:popup-key', { webContentsId: contents.id, key })
    }))
    ipcMain.on('vast:passwords:submitted', (event, submission: unknown) => void this.onSubmitted(event, submission))
    ipcMain.on('vast:passwords:username', (event, value: unknown) => this.withGuest(event, (contents, origin) => {
      const username = (value as { username?: unknown } | undefined)?.username
      if (typeof username === 'string' && username.length <= 1_024) this.rememberedUsernames.set(contents.id, { origin, username, at: Date.now() })
    }))
    ipcMain.on('vast:passwords:evidence', (event, evidence: unknown) => this.withGuest(event, (contents) => {
      const { attemptId, kind } = (evidence ?? {}) as { attemptId?: unknown; kind?: unknown }
      const attempt = this.attempts.get(contents.id)
      if (!attempt || attempt.id !== attemptId || typeof kind !== 'string' || !EVIDENCE_EVENTS.has(kind as CredentialEvidenceKind)) return
      this.applyEvidence(contents, attempt, kind as CredentialEvidenceKind)
    }))
    ipcMain.on('vast:passwords:page', (event, state: unknown) => this.withGuest(event, (contents, origin) => {
      const { hasLoginForm } = (state ?? {}) as { hasLoginForm?: unknown }
      this.onPageState(contents, origin, hasLoginForm === true)
    }))

    app.on('login', (event, contents, details, authInfo, callback) => {
      if (!contents || contents.isDestroyed() || !isRegisteredBrowserTab(contents)) return
      event.preventDefault()
      void this.onHttpAuth(contents, details, authInfo, callback)
    })
    app.on('select-client-certificate', (event, contents, url, certificates, callback) => {
      if (!contents || contents.isDestroyed() || certificates.length === 0) return
      event.preventDefault()
      this.onClientCertificate(contents, url, certificates, callback)
    })
  }

  /** Called for every browser tab once it exists. */
  attach(contents: WebContents): void {
    if (this.installedContents.has(contents.id)) return
    this.installedContents.add(contents.id)
    const id = contents.id
    contents.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
      if (!isMainFrame) return
      this.hideSuggestions(contents)
      const attempt = this.attempts.get(id)
      if (attempt && !attempt.navigatedFrom) {
        if (isInPlace) this.applyEvidence(contents, attempt, 'spa-navigation-away')
        else {
          attempt.navigatedFrom = attempt.pageUrl
          attempt.assessment = applyCredentialEvidence(attempt.assessment, 'navigation-away')
        }
      }
      // An offer the person did not answer stays on the key icon until the
      // tab goes somewhere else on its own.
      const offerId = this.offerByContents.get(id)
      if (offerId && !isInPlace && !this.attempts.has(id)) {
        const offer = this.offers.get(offerId)
        if (offer && signonOrigin(url) !== offer.origin) this.dropOffer(contents, offerId)
      }
    })
    contents.once('destroyed', () => {
      this.installedContents.delete(id)
      this.sessions.delete(id)
      this.attempts.delete(id)
      this.rememberedUsernames.delete(id)
      const offerId = this.offerByContents.get(id)
      if (offerId) this.offers.delete(offerId)
      this.offerByContents.delete(id)
      // The tab went away before the failure window ended with no new challenge: a ticked
      // "Remember" still saves the sign-in.
      const submitted = this.httpAuthSubmitted.get(id)
      if (submitted?.timer) clearTimeout(submitted.timer)
      if (submitted?.remember) void this.httpAuthSucceeded(id, submitted)
      else this.httpAuthSubmitted.delete(id)
    })
  }

  // --- Suggestions and filling -----------------------------------------

  /** Only a browser tab's main frame, on an http(s) page, may talk to the manager. */
  private guestOrigin(event: IpcMainEvent): string | undefined {
    const contents = event.sender
    if (contents.isDestroyed() || !isRegisteredBrowserTab(contents)) return undefined
    if (!event.senderFrame || event.senderFrame !== contents.mainFrame) return undefined
    const origin = signonOrigin(event.senderFrame.url)
    if (origin) this.attach(contents)
    return origin
  }

  private withGuest(event: IpcMainEvent, run: (contents: WebContents, origin: string) => void): void {
    const origin = this.guestOrigin(event)
    if (origin) run(event.sender, origin)
  }

  private ownerOf(contents: WebContents): BrowserWindow | undefined {
    const owner = windowRegistry.vastWindowForWebContents(contents)
    return owner && !owner.isDestroyed() && !owner.webContents.isDestroyed() ? owner : undefined
  }

  private sendToOwner(contents: WebContents, channel: string, payload: unknown): void {
    this.ownerOf(contents)?.webContents.send(channel, payload)
  }

  private hideSuggestions(contents: WebContents): void {
    this.sendToOwner(contents, 'vast:passwords:hide-suggestions', { webContentsId: contents.id })
  }

  private async onField(event: IpcMainEvent, raw: unknown): Promise<void> {
    const report = raw as Partial<PasswordFieldFocus> | undefined
    const contents = event.sender
    if (!report || typeof report.fieldToken !== 'string' || !/^[a-f0-9]{24}$/.test(report.fieldToken)) return
    if (report.role !== 'username' && report.role !== 'password' && report.role !== 'new-password') return
    const rect = report.rect
    if (!rect || ![rect.x, rect.y, rect.width, rect.height].every((value) => typeof value === 'number' && Number.isFinite(value))) return
    const origin = this.guestOrigin(event)
    if (!origin || !this.store.status().available) return
    const typed = typeof report.typed === 'string' ? report.typed.slice(0, 256) : ''
    const session: SuggestionSession = { id: randomUUID(), contentsId: contents.id, fieldToken: report.fieldToken, origin, role: report.role, accountIds: new Set() }
    const payload: PasswordSuggestionsPayload = {
      sessionId: session.id,
      webContentsId: contents.id,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      host: displayHost(origin),
      role: report.role,
      suggestions: [],
      filter: typed
    }
    if (report.role === 'new-password') {
      if (!await this.policy.offerToSave(contents)) return
      const previous = this.sessions.get(contents.id)
      session.generated = previous?.fieldToken === report.fieldToken && previous.generated
        ? previous.generated
        : generatePassword({ maxLength: report.maxLength, minLength: report.minLength })
      payload.generated = session.generated
    } else {
      if (!await this.policy.autofill(contents)) return
      const matches = await this.store.matching(contents.getURL())
      const filter = report.role === 'username' ? typed.trim().toLowerCase() : ''
      const visible = matches.filter((match) => !filter || match.username.toLowerCase().startsWith(filter)).slice(0, 12)
      if (visible.length === 0) {
        this.hideSuggestions(contents)
        return
      }
      for (const match of visible) session.accountIds.add(match.id)
      payload.suggestions = visible.map((match) => ({
        id: match.id,
        username: match.username,
        ...(match.match === 'related' ? { fromOrigin: displayHost(match.origin) } : {})
      }))
    }
    if (contents.isDestroyed() || signonOrigin(contents.getURL()) !== origin) return
    this.sessions.set(contents.id, session)
    this.sendToOwner(contents, 'vast:passwords:suggestions', payload)
  }

  /** The person picked an account (or the suggested password) in the dropdown. */
  async accept(host: WebContents, sessionId: string, choice: string): Promise<void> {
    const session = [...this.sessions.values()].find((candidate) => candidate.id === sessionId)
    if (!session) throw new Error('These suggestions are no longer current.')
    const contents = webContents.fromId(session.contentsId)
    if (!contents || contents.isDestroyed() || this.ownerOf(contents)?.webContents !== host) throw new Error('The tab is gone.')
    // The page must still be on the origin the suggestions were made for.
    if (signonOrigin(contents.getURL()) !== session.origin) throw new Error('The page changed.')
    this.sessions.delete(contents.id)
    if (choice === 'generated') {
      if (!session.generated) throw new Error('No password was suggested.')
      contents.send('vast:passwords:fill', { fieldToken: session.fieldToken, password: session.generated, generated: true })
      return
    }
    if (!session.accountIds.has(choice)) throw new Error('That account was not offered here.')
    const entry = await this.store.entry(choice)
    const password = await this.store.password(choice)
    if (!entry || !password || !matchOrigins(entry.origin, session.origin, getDomain)) throw new Error('That password is not for this site.')
    contents.send('vast:passwords:fill', { fieldToken: session.fieldToken, username: entry.username, password })
    // Usage metadata is a durable write; a private session leaves no trace.
    if (isDurableSession(contents.session)) void this.store.markUsed(choice).catch(() => undefined)
  }

  setPopupState(host: WebContents, webContentsId: number, open: boolean, highlighted: boolean): void {
    const contents = webContents.fromId(webContentsId)
    if (!contents || contents.isDestroyed() || this.ownerOf(contents)?.webContents !== host) return
    contents.send('vast:passwords:popup', { open, highlighted })
  }

  // --- Capturing submitted logins -----------------------------------------

  private async onSubmitted(event: IpcMainEvent, raw: unknown): Promise<void> {
    const origin = this.guestOrigin(event)
    const contents = event.sender
    if (!origin) return
    const submission = (raw ?? {}) as Record<string, unknown>
    const kind = submission.kind
    if (kind !== 'login' && kind !== 'signup' && kind !== 'change-password') return
    if (typeof submission.attemptId !== 'string' || typeof submission.password !== 'string' || !submission.password || submission.password.length > 4_096) return
    let username = typeof submission.username === 'string' ? submission.username.slice(0, 1_024) : ''
    const remembered = this.rememberedUsernames.get(contents.id)
    if (!username && remembered && remembered.origin === origin && Date.now() - remembered.at < USERNAME_MEMORY_MS) username = remembered.username
    const attempt: Attempt = {
      id: submission.attemptId,
      contentsId: contents.id,
      origin,
      pageUrl: contents.getURL(),
      kind,
      username,
      password: submission.password,
      currentPassword: typeof submission.currentPassword === 'string' ? submission.currentPassword : undefined,
      generated: submission.generated === true,
      assessment: initialCredentialAssessment(),
      createdAt: Date.now()
    }
    this.attempts.set(contents.id, attempt)
    if (attempt.generated && await this.policy.offerToSave(contents)) {
      // A password Vast generated is saved as soon as the form is sent, so it
      // is never lost (Chrome does the same), and the person is told.
      this.attempts.delete(contents.id)
      try {
        const result = await this.store.save({ origin, username, password: attempt.password }, attempt.currentPassword)
        if (result.action === 'saved' || result.action === 'updated') {
          this.presentOffer(contents, { origin, kind: 'form', username, password: attempt.password, mode: result.action === 'saved' ? 'save' : 'update', saved: true })
        }
      } catch {
        // Saving failed (no encryption); nothing to show.
      }
    }
  }

  private applyEvidence(contents: WebContents, attempt: Attempt, kind: CredentialEvidenceKind): void {
    attempt.assessment = applyCredentialEvidence(attempt.assessment, kind)
    if (attempt.assessment.state === 'failed') this.attempts.delete(contents.id)
    else if (attempt.assessment.state === 'succeeded') void this.attemptSucceeded(contents, attempt)
  }

  private onPageState(contents: WebContents, origin: string, hasLoginForm: boolean): void {
    const attempt = this.attempts.get(contents.id)
    if (attempt?.navigatedFrom) {
      // A new document after the submission: the login form coming back on
      // the same page means the login failed.
      const samePage = (() => {
        try {
          const before = new URL(attempt.navigatedFrom)
          const after = new URL(contents.getURL())
          return before.origin === after.origin && before.pathname === after.pathname
        } catch {
          return false
        }
      })()
      if (hasLoginForm && samePage) this.applyEvidence(contents, attempt, 'login-form-reappeared')
      else this.applyEvidence(contents, attempt, 'form-disappeared')
    }
    void this.publishPageState(contents, origin)
  }

  private async publishPageState(contents: WebContents, origin: string): Promise<void> {
    const matches = this.store.status().available ? await this.store.matching(origin) : []
    if (contents.isDestroyed()) return
    this.sendToOwner(contents, 'vast:passwords:page-state', {
      webContentsId: contents.id,
      host: displayHost(origin),
      savedCount: matches.filter((match) => match.match === 'exact').length
    })
  }

  private async attemptSucceeded(contents: WebContents, attempt: Attempt): Promise<void> {
    if (this.attempts.get(contents.id) !== attempt) return
    this.attempts.delete(contents.id)
    if (!this.store.status().available || !await this.policy.offerToSave(contents)) return
    if (await this.store.isNeverSaved(attempt.origin)) return
    let plan
    try {
      plan = await this.store.plan({ origin: attempt.origin, username: attempt.username, password: attempt.password }, attempt.kind === 'change-password' ? attempt.currentPassword : undefined)
    } catch {
      return
    }
    if (plan.action === 'ignored') return
    if (plan.action === 'unchanged') {
      if (isDurableSession(contents.session)) void this.store.markUsed(plan.id).catch(() => undefined)
      return
    }
    this.presentOffer(contents, {
      origin: attempt.origin,
      kind: 'form',
      username: attempt.username,
      password: attempt.password,
      currentPassword: attempt.kind === 'change-password' ? attempt.currentPassword : undefined,
      mode: plan.action === 'saved' ? 'save' : 'update'
    })
  }

  // --- Save and update offers -----------------------------------------------

  private presentOffer(contents: WebContents, input: { origin: string; kind: SavedPasswordKind; realm?: string; username: string; password: string; currentPassword?: string; mode: 'save' | 'update'; saved?: boolean }): void {
    const previous = this.offerByContents.get(contents.id)
    if (previous) this.offers.delete(previous)
    const offer: PasswordSaveOffer = {
      offerId: randomUUID(),
      webContentsId: contents.id,
      host: displayHost(input.origin),
      mode: input.mode,
      kind: input.kind,
      username: input.username,
      passwordLength: input.password.length,
      ...(input.saved ? { saved: true } : {})
    }
    this.offers.set(offer.offerId, { offer, origin: input.origin, kind: input.kind, realm: input.realm, password: input.password, currentPassword: input.currentPassword })
    this.offerByContents.set(contents.id, offer.offerId)
    this.sendToOwner(contents, 'vast:passwords:offer', offer)
  }

  private dropOffer(contents: WebContents, offerId: string): void {
    this.offers.delete(offerId)
    if (this.offerByContents.get(contents.id) === offerId) this.offerByContents.delete(contents.id)
    this.sendToOwner(contents, 'vast:passwords:offer-closed', { webContentsId: contents.id, offerId })
  }

  private offerFor(host: WebContents, offerId: string): { offer: Offer; contents: WebContents } {
    const offer = this.offers.get(offerId)
    if (!offer) throw new Error('This offer is no longer available.')
    const contents = webContents.fromId(offer.offer.webContentsId)
    if (!contents || contents.isDestroyed() || this.ownerOf(contents)?.webContents !== host) throw new Error('The tab is gone.')
    return { offer, contents }
  }

  /** The bubble's eye button: the password the person just typed. */
  offerPassword(host: WebContents, offerId: string): string {
    return this.offerFor(host, offerId).offer.password
  }

  async resolveOffer(host: WebContents, offerId: string, action: PasswordOfferAction, editedUsername?: string): Promise<void> {
    const { offer, contents } = this.offerFor(host, offerId)
    if (action === 'dismiss') return
    this.dropOffer(contents, offerId)
    if (offer.offer.saved) return
    if (action === 'never') {
      await this.store.setNeverSaved(offer.origin, true)
      return
    }
    const username = typeof editedUsername === 'string' && editedUsername.length <= 1_024 ? editedUsername : offer.offer.username
    await this.store.save({ origin: offer.origin, kind: offer.kind, realm: offer.realm, username, password: offer.password }, offer.currentPassword)
    void this.publishPageState(contents, offer.origin)
  }

  currentOffer(host: WebContents, webContentsId: number): PasswordSaveOffer | undefined {
    const offerId = this.offerByContents.get(webContentsId)
    if (!offerId) return undefined
    try {
      return this.offerFor(host, offerId).offer.offer
    } catch {
      return undefined
    }
  }

  // --- HTTP authentication ---------------------------------------------------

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
    const realm = authInfo.realm || undefined
    const key = `${contents.id}|${origin}|${realm ?? ''}|${authInfo.isProxy}`
    // Several requests may ask at once (page and its resources): one dialog answers all.
    const pending = this.httpAuth.get(key)
    if (pending) {
      pending.callbacks.push(callback)
      return
    }
    // Asked again right after an answer: the credentials were wrong.
    const submitted = this.httpAuthSubmitted.get(contents.id)
    const failedBefore = Boolean(submitted && submitted.origin === origin && (submitted.realm ?? '') === (realm ?? '') && Date.now() - submitted.at < HTTP_AUTH_FAILURE_WINDOW_MS)
    if (submitted?.timer) clearTimeout(submitted.timer)
    if (failedBefore) this.httpAuthSubmitted.delete(contents.id)

    let username: string | undefined
    let password: string | undefined
    let savedId: string | undefined
    const available = this.store.status().available
    if (!failedBefore && available && await this.policy.autofill(contents)) {
      const saved = (await this.store.matching(origin, 'http-auth', realm))[0]
      if (saved) {
        savedId = saved.id
        username = saved.username
        password = await this.store.password(saved.id)
      }
    }
    // Proxy sign-ins are never saved; the dialog offers "Remember" only where saving can happen.
    const canRemember = available && !authInfo.isProxy && await this.policy.offerToSave(contents)
    const request: HttpAuthRequest = {
      id: randomUUID(),
      host,
      realm,
      isProxy: authInfo.isProxy,
      scheme: authInfo.scheme,
      insecure: scheme === 'http',
      canRemember,
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      ...(savedId ? { saved: true } : {})
    }
    this.httpAuth.set(key, { request, contentsId: contents.id, origin, realm, savedId, callbacks: [callback] })
    const owner = this.ownerOf(contents)
    if (!owner) {
      this.answerHttpAuth(key)
      return
    }
    owner.webContents.send('vast:passwords:http-auth', request)
  }

  private answerHttpAuth(key: string, username?: string, password?: string): void {
    const pending = this.httpAuth.get(key)
    if (!pending) return
    this.httpAuth.delete(key)
    for (const callback of pending.callbacks) {
      try {
        if (username !== undefined && password !== undefined) callback(username, password)
        else callback()
      } catch {
        // The request is already gone.
      }
    }
  }

  /** "Forget" in the sign-in dialog: deletes the saved login it was filled from. */
  async forgetHttpAuth(host: WebContents, requestId: string): Promise<boolean> {
    const pending = [...this.httpAuth.values()].find((item) => item.request.id === requestId)
    if (!pending?.savedId) return false
    const contents = webContents.fromId(pending.contentsId)
    if (!contents || contents.isDestroyed() || this.ownerOf(contents)?.webContents !== host) return false
    const entry = await this.store.entry(pending.savedId)
    // Only that site's sign-in login, never another saved password.
    if (!entry || entry.kind !== 'http-auth' || entry.origin !== pending.origin || (entry.realm ?? '') !== (pending.realm ?? '')) return false
    const removed = await this.store.remove(entry.id)
    if (removed) pending.savedId = undefined
    return removed
  }

  async resolveHttpAuth(host: WebContents, requestId: string, answer: { username: string; password: string; remember?: boolean } | null): Promise<void> {
    const entry = [...this.httpAuth.entries()].find(([, pending]) => pending.request.id === requestId)
    if (!entry) return
    const [key, pending] = entry
    const contents = webContents.fromId(pending.contentsId)
    if (!contents || contents.isDestroyed() || this.ownerOf(contents)?.webContents !== host) {
      this.answerHttpAuth(key)
      return
    }
    if (!answer || typeof answer.username !== 'string' || typeof answer.password !== 'string' || answer.username.length > 1_024 || answer.password.length > 4_096) {
      this.answerHttpAuth(key)
      return
    }
    this.answerHttpAuth(key, answer.username, answer.password)
    if (pending.request.isProxy) return
    // No new challenge within a moment means the credentials worked: save them if asked to.
    const submitted: HttpAuthSubmitted = { contentsId: contents.id, origin: pending.origin, realm: pending.realm, username: answer.username, password: answer.password, remember: answer.remember === true && pending.request.canRemember, durable: isDurableSession(contents.session), at: Date.now() }
    submitted.timer = setTimeout(() => void this.httpAuthSucceeded(contents.id, submitted), HTTP_AUTH_FAILURE_WINDOW_MS)
    this.httpAuthSubmitted.set(contents.id, submitted)
  }

  private async httpAuthSucceeded(contentsId: number, submitted: HttpAuthSubmitted): Promise<void> {
    // A new challenge in the window replaced or cleared this entry: the credentials were wrong.
    if (this.httpAuthSubmitted.get(contentsId) !== submitted) return
    this.httpAuthSubmitted.delete(contentsId)
    // The choice was made in the dialog ("Remember", offered only while saving is allowed), so no bubble follows.
    // The session's durability was recorded when the answer was given; a private sign-in never reaches the vault.
    if (!submitted.remember || !submitted.durable || !this.store.status().available) return
    const credential = { origin: submitted.origin, kind: 'http-auth' as const, realm: submitted.realm, username: submitted.username, password: submitted.password }
    const plan = await this.store.plan(credential).catch(() => undefined)
    if (!plan || plan.action === 'ignored') return
    if (plan.action === 'unchanged') {
      void this.store.markUsed(plan.id).catch(() => undefined)
      return
    }
    await this.store.save(credential).catch(() => undefined)
  }

  // --- Client certificates ---------------------------------------------------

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
    const owner = this.ownerOf(contents)
    if (!owner || !isRegisteredBrowserTab(contents)) {
      callback()
      return
    }
    const remembered = this.rememberedCertificates.get(contents.session)?.get(host)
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
      if (settled || !this.certificateRequests.delete(request.id)) return
      settled = true
      try { callback() } catch { /* The handshake is already gone. */ }
      if (!owner.isDestroyed() && !owner.webContents.isDestroyed()) owner.webContents.send('vast:passwords:client-certificate-closed', { requestId: request.id })
    }
    contents.once('destroyed', abandon)
    contents.once('render-process-gone', abandon)
    this.certificateRequests.set(request.id, {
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

  resolveClientCertificate(host: WebContents, requestId: string, fingerprint: string | null): void {
    const pending = this.certificateRequests.get(requestId)
    if (!pending) return
    this.certificateRequests.delete(requestId)
    const contents = webContents.fromId(pending.contentsId)
    if (!contents || contents.isDestroyed() || this.ownerOf(contents)?.webContents !== host) {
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
      const bySession = this.rememberedCertificates.get(pending.targetSession) ?? new Map<string, string>()
      bySession.set(pending.host, certificate.fingerprint)
      this.rememberedCertificates.set(pending.targetSession, bySession)
    }
    pending.callback(certificate)
  }
}
