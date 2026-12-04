import { randomBytes, randomUUID } from 'node:crypto'
import { BrowserWindow, dialog, webContents, type Session, type WebContents } from 'electron/main'
import {
  AGENT_COMMANDS, AGENT_PROTOCOL_VERSION, AgentError, parseAgentRequest, webOrigin,
  type AgentArgs, type AgentCommand, type AgentRequest, type AgentTab, type AgentUiRequest, type AgentUiSession, type AgentWorkspace
} from '../../shared/agent-protocol'
import type { BrowserSettings, UiPromptPayload } from '../../shared/types'
import { cancelDownload, listCurrentDownloads, pauseDownload, resumeDownload } from '../downloads'
import { recordDiagnosticsEvent } from '../diagnostics-events'
import { cancelRendererPrompt, replaySharedRendererPrompts, requestRendererPrompt, requestSharedRendererPrompt } from '../ui-bridge'
import { windowRegistry } from '../windows/WindowRegistry'
import { abortable, assertScope, ControlledPage, scopedOrigin } from './page'
import { agentError, AgentTransport } from './transport'

interface TabGrant {
  owner: BrowserWindow
  id: string
  workspace: string
  created: boolean
  partition?: Session
  guest?: WebContents
  page?: ControlledPage
}
interface AuditEntry { at: string; command: AgentCommand; outcome: string; tab?: string }
type JobStatus = 'running' | 'completed' | 'failed' | 'cancelled'
interface Job {
  controller: AbortController
  state: JobStatus
  result?: unknown
  error?: ReturnType<typeof agentError>
}
interface Grant {
  id: string
  token: string
  label: string
  owner: BrowserWindow
  owners: Set<BrowserWindow>
  origins: Set<string> | null
  interact: boolean
  browser: boolean
  background: boolean
  mode: 'browser' | 'existing' | 'isolated'
  tabs: Map<string, TabGrant>
  workspaces: Map<string, BrowserWindow>
  windows: Map<number, BrowserWindow>
  ports: Set<(event: unknown) => void>
  jobs: Map<string, Job>
  audit: AuditEntry[]
  controller: AbortController
  paused: boolean
  expires: number
  timer: NodeJS.Timeout
  sequence: number
}
interface PendingUi {
  senderId: number
  finish: (value: unknown, error?: string) => void
}
interface Services {
  settings: () => BrowserSettings
  openWindow: () => BrowserWindow
}
const SESSION_MS = 60 * 60 * 1000
const SESSION_LIMIT = 4
const TAB_LIMIT = 8
const denied = () => new AgentError('DENIED', 'The request was declined or expired.')
const revoked = () => new AgentError('REVOKED', 'The Vast session was revoked.', 'Request a new session.')
const interrupted = () => new AgentError('PAUSED', 'The person in Vast paused agent access.', 'Wait for them to resume the session.')
const missingTab = () => new AgentError('TAB_DENIED', 'The tab is unavailable or outside this session.', 'Run tab.list for authorized tabs.')

export class AgentRuntime {
  private readonly services: Services
  private readonly transport = new AgentTransport()
  private readonly sessions = new Map<string, Grant>()
  private readonly pendingUi = new Map<string, PendingUi>()
  private readonly readyUi = new WeakSet<BrowserWindow>()
  private readonly uiWaiters = new WeakMap<BrowserWindow, Set<() => void>>()
  private readonly tabQueues = new Map<string, Promise<unknown>>()
  private readonly lifetime = new AbortController()
  private approvalPending = false
  private lastApproval = 0

  constructor(services: Services) {
    this.services = services
  }

  async start(): Promise<void> {
    await this.transport.listen((request, emit, signal) => this.execute(request, emit, signal))
  }

  stop(): void {
    this.lifetime.abort(revoked())
    for (const grant of this.sessions.values()) this.revoke(grant, 'disabled')
    this.transport.close()
  }

  status(window: BrowserWindow): AgentUiSession[] {
    return [...this.sessions.values()].flatMap((grant) => {
      const tabs = [...grant.tabs.values()].filter((tab) => tab.owner === window).map((tab) => tab.id)
      return grant.mode === 'browser' || grant.owner === window || tabs.length ? [{
        id: grant.id, label: grant.label, paused: grant.paused, tabs, background: grant.background && !grant.paused
      }] : []
    })
  }

  intervene(window: BrowserWindow, id: string, action: unknown): void {
    const grant = this.sessions.get(id)
    if (!grant || !this.status(window).some((item) => item.id === grant.id)) return
    if (action === 'stop') this.revoke(grant, 'human')
    if (action === 'pause' && !grant.paused) {
      grant.paused = true
      grant.controller.abort(interrupted())
      for (const tab of grant.tabs.values()) this.releasePage(tab)
      this.emit(grant, 'session.paused')
      this.publish()
    }
    if (action === 'resume' && grant.paused) {
      grant.controller = new AbortController()
      grant.paused = false
      this.emit(grant, 'session.resumed')
      this.publish()
    }
  }

  reply(sender: WebContents, id: string, value: unknown, error?: string): void {
    const pending = this.pendingUi.get(id)
    if (pending?.senderId === sender.id) pending.finish(value, error)
  }

  markUiReady(window: BrowserWindow): void {
    this.readyUi.add(window)
    if (windowRegistry.vastWindows().includes(window)) replaySharedRendererPrompts(window)
    this.uiWaiters.get(window)?.forEach((ready) => ready())
  }

  tabsClosed(window: BrowserWindow, tabs: unknown): void {
    if (!Array.isArray(tabs)) return
    for (const grant of this.sessions.values()) {
      for (const id of tabs) {
        const tab = typeof id === 'string' ? grant.tabs.get(id) : undefined
        if (tab?.owner !== window) continue
        this.releasePage(tab)
        grant.tabs.delete(tab.id)
        this.emit(grant, 'tab.closed', { tab: tab.id })
      }
    }
    this.publish()
  }

  private watchWindow(grant: Grant, window: BrowserWindow): void {
    if (grant.owners.has(window)) return
    grant.owners.add(window)
    window.once('closed', this.ownerClosed)
  }

  private async waitForUi(window: BrowserWindow, signal: AbortSignal): Promise<void> {
    if (this.readyUi.has(window)) return
    const listeners = this.uiWaiters.get(window) ?? new Set()
    this.uiWaiters.set(window, listeners)
    const waiting = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    let ready: () => void
    let closed: () => void
    try {
      await abortable(new Promise<void>((resolve, reject) => {
        ready = resolve
        closed = () => reject(new AgentError('WINDOW_UNAVAILABLE', 'The Vast window closed.'))
        listeners.add(ready)
        window.once('closed', closed)
      }), waiting)
    } finally {
      listeners.delete(ready!)
      window.removeListener('closed', closed!)
    }
  }

  private publish(): void {
    for (const window of windowRegistry.vastWindows()) {
      if (!window.webContents.isDestroyed()) window.webContents.send('vast:agent:status-changed', this.status(window))
    }
  }

  private emit(grant: Grant, type: string, detail: Record<string, unknown> = {}): void {
    const event = { type, sequence: ++grant.sequence, at: new Date().toISOString(), ...detail }
    for (const port of grant.ports) port(event)
  }

  private releasePage(tab: TabGrant): void {
    tab.page?.dispose()
    tab.page = undefined
    tab.guest = undefined
  }

  private revoke(grant: Grant, reason: string): void {
    if (!this.sessions.delete(grant.id)) return
    this.emit(grant, 'session.revoked', { reason })
    grant.controller.abort(revoked())
    for (const job of grant.jobs.values()) job.controller.abort(revoked())
    clearTimeout(grant.timer)
    for (const tab of grant.tabs.values()) this.releasePage(tab)
    for (const owner of grant.owners) owner.removeListener('closed', this.ownerClosed)
    for (const [workspace, owner] of grant.workspaces) {
      if (!owner.isDestroyed()) owner.webContents.send('vast:agent:request', {
        id: '', operation: 'workspace.cleanup', args: { workspace }
      } satisfies AgentUiRequest)
    }
    grant.ports.clear()
    this.publish()
    void recordDiagnosticsEvent('window', 'agent-session-ended', {
      session: grant.id, reason, operations: grant.audit.length,
      recent: grant.audit.slice(-12).map((entry) => `${entry.command}=${entry.outcome}`).join(', ')
    })
  }

  private readonly ownerClosed = () => {
    for (const grant of this.sessions.values()) {
      if (grant.owner.isDestroyed()) {
        const replacement = grant.mode === 'browser' ? windowRegistry.focusedVastWindow() : undefined
        if (!replacement) {
          this.revoke(grant, 'window-closed')
          continue
        }
        grant.owner = replacement
        this.watchWindow(grant, replacement)
      }
      let changed = false
      for (const owner of grant.owners) if (owner.isDestroyed()) grant.owners.delete(owner)
      for (const [id, window] of grant.windows) if (window.isDestroyed()) grant.windows.delete(id)
      for (const [id, window] of grant.workspaces) if (window.isDestroyed()) grant.workspaces.delete(id)
      for (const tab of grant.tabs.values()) {
        if (tab.owner.isDestroyed()) {
          this.releasePage(tab)
          grant.tabs.delete(tab.id)
          changed = true
        }
      }
      if (changed) this.publish()
    }
  }

  private async ui<T>(owner: BrowserWindow, operation: string, args: Record<string, unknown>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted()
    if (owner.isDestroyed()) throw new AgentError('WINDOW_UNAVAILABLE', 'The Vast window is closed.')
    await this.waitForUi(owner, signal)
    signal.throwIfAborted()
    if (owner.isDestroyed()) throw new AgentError('WINDOW_UNAVAILABLE', 'The Vast window is closed.')
    const id = randomUUID()
    return await new Promise<T>((resolve, reject) => {
      const finish = (value: unknown, error?: string) => {
        this.pendingUi.delete(id)
        clearTimeout(timeout)
        owner.removeListener('closed', closed)
        signal.removeEventListener('abort', abort)
        if (error) reject(new AgentError('BROWSER_ACTION_FAILED', error))
        else resolve(value as T)
      }
      const closed = () => finish(undefined, 'The browser window closed.')
      const abort = () => {
        if (!owner.isDestroyed()) owner.webContents.send('vast:agent:request', { id, operation: 'cancel', args: {} } satisfies AgentUiRequest)
        reject(signal.reason)
        finish(undefined)
      }
      const timeout = setTimeout(() => {
        if (!owner.isDestroyed()) owner.webContents.send('vast:agent:request', { id, operation: 'cancel', args: {} } satisfies AgentUiRequest)
        finish(undefined, 'The browser did not respond. Open a Vast window and try again.')
      }, operation === 'automation.run' ? 35_000 : 7500)
      signal.addEventListener('abort', abort, { once: true })
      owner.once('closed', closed)
      this.pendingUi.set(id, { senderId: owner.webContents.id, finish })
      owner.webContents.send('vast:agent:request', { id, operation, args } satisfies AgentUiRequest)
    }).then((result) => {
      signal.throwIfAborted()
      return result
    })
  }

  private async confirm(
    owner: BrowserWindow, title: string, message: string, signal: AbortSignal, detail?: string,
    sessionApproval?: 'single-window' | 'shared'
  ): Promise<void> {
    signal.throwIfAborted()
    if (this.approvalPending) throw new AgentError('APPROVAL_BUSY', 'Another Vast Agent approval is pending.')
    this.approvalPending = true
    const id = randomUUID()
    const cancel = () => cancelRendererPrompt(id)
    const flashing = Boolean(sessionApproval) && !owner.isDestroyed() && !owner.isFocused()
    signal.addEventListener('abort', cancel, { once: true })
    owner.once('closed', cancel)
    try {
      if (owner.isDestroyed()) throw denied()
      const prompt: UiPromptPayload = {
        id, tone: sessionApproval === 'single-window' ? 'danger' : 'warning', title, message, detail,
        requiresExplicitAction: true,
        actions: [{ id: 'allow', label: 'Allow', tone: 'primary' }, { id: 'deny', label: 'Deny' }]
      }
      if (flashing) owner.flashFrame(true)
      const result = sessionApproval
        ? await requestSharedRendererPrompt(owner, prompt, sessionApproval === 'single-window')
        : await requestRendererPrompt(owner, prompt)
      signal.throwIfAborted()
      if (result !== 'allow') {
        if (sessionApproval && result === 'deny') throw new AgentError('DENIED', 'The request was declined.')
        if (sessionApproval && owner.isDestroyed()) throw new AgentError('WINDOW_UNAVAILABLE', 'The requesting Vast window closed.')
        throw denied()
      }
    } finally {
      this.approvalPending = false
      if (flashing && !owner.isDestroyed()) owner.flashFrame(false)
      signal.removeEventListener('abort', cancel)
      owner.removeListener('closed', cancel)
    }
  }

  private addTab(grant: Grant, owner: BrowserWindow, tab: AgentTab, created: boolean): TabGrant {
    if (grant.mode !== 'browser' && grant.tabs.size >= TAB_LIMIT) throw new AgentError('TAB_LIMIT', 'This session has reached its tab limit.')
    if ([...this.sessions.values()].some((other) => other !== grant && other.tabs.get(tab.id)?.owner === owner)) {
      throw new AgentError('TAB_BUSY', 'This tab belongs to another active agent session.')
    }
    const result = { owner, id: tab.id, workspace: tab.workspace, created }
    this.watchWindow(grant, owner)
    grant.tabs.set(tab.id, result)
    this.emit(grant, 'tab.shared', { tab: tab.id })
    this.publish()
    return result
  }

  private async startSession(args: AgentArgs, incoming: AbortSignal): Promise<unknown> {
    if (this.approvalPending || Date.now() - this.lastApproval < 1500) {
      throw new AgentError('APPROVAL_BUSY', 'An Agentic Use approval is pending or just finished.')
    }
    if (this.sessions.size >= SESSION_LIMIT) throw new AgentError('SESSION_LIMIT', 'Close a session before starting another.')
    const mode = args.mode as Grant['mode']
    const browserWide = mode === 'browser'
    const origins = browserWide ? null : new Set((args.origins as string[]).map(webOrigin))
    const owner = windowRegistry.focusedVastWindow()
    if (!owner || !windowRegistry.isRendererReady(owner)) throw new AgentError('NO_WINDOW', 'Open a Vast window and finish setup first.')
    const signal = AbortSignal.any([incoming, this.lifetime.signal])
    const interact = args.access === undefined ? browserWide : args.access === 'interact'
    const browser = args.browser === undefined ? browserWide : args.browser === true
    const background = args.background === undefined ? browserWide : args.background === true
    const label = String(args.label ?? 'Local agent').replace(/[\p{C}]/gu, '').trim() || 'Local agent'
    const existing = mode === 'existing' ? await this.ui<AgentTab | null>(owner, 'tab.active', {}, signal) : null
    if (mode === 'existing' && !existing) throw new AgentError('NO_TAB', 'Focus a web tab you want to share before requesting access.')
    if (existing) {
      const guest = this.findGuest(owner, existing)
      assertScope(guest.getURL(), origins)
      existing.url = guest.getURL()
      existing.title = guest.getTitle()
    }
    const selectedUrl = existing ? new URL(existing.url) : undefined
    const access = interact ? 'read and interaction' : 'read-only'
    const scope = browserWide ? 'web tabs across all Vast workspaces and windows' : existing ? 'the selected signed-in tab' : 'a new temporary workspace'
    this.lastApproval = Date.now()
    await this.confirm(owner, browserWide ? 'Allow this agent to control Vast?' : 'Allow an agent to use Vast?', [
      `${label} requests ${access} access to ${scope} for up to one hour.`,
      ...(existing && interact ? ['It can open additional tabs on approved origins in this workspace using your existing sign-ins.'] : []),
      browserWide
        ? 'This includes existing sign-ins and sensitive pages. The agent may share what it reads with its provider.'
        : 'An agent can read sensitive website content within these origins and may share it with its provider.',
      ...(browserWide && interact ? ['It can open, navigate, and close tabs, run page scripts, and submit forms without another Vast approval. Use Pause or Stop agent at any time.'] : []),
      ...(browser ? ['Also allow native Vast commands for bookmarks, history, downloads, Automations and appearance.'] : []),
      ...(background ? ['Keep controlled tabs running in the background.'] : [])
    ].join('\n\n'), signal, [
      ...(selectedUrl && existing ? [`Selected tab · ${existing.title.replace(/[\p{C}]/gu, '').slice(0, 100)}\n${selectedUrl.origin}${selectedUrl.pathname.slice(0, 180)}`, ''] : []),
      ...(origins ?? [])
    ].join('\n'), browserWide ? 'single-window' : 'shared')
    signal.throwIfAborted()
    const id = randomUUID()
    const grant: Grant = {
      id, token: randomBytes(32).toString('hex'), label, owner, owners: new Set(), origins, interact, browser, background, mode,
      tabs: new Map(), workspaces: new Map(), windows: new Map(), ports: new Set(), jobs: new Map(), audit: [],
      controller: new AbortController(), paused: false, expires: Date.now() + SESSION_MS, sequence: 0,
      timer: setTimeout(() => this.revoke(grant, 'expired'), SESSION_MS)
    }
    grant.timer.unref()
    this.watchWindow(grant, owner)
    this.sessions.set(id, grant)
    try {
      if (existing) {
        const current = await this.ui<AgentTab | null>(owner, 'tab.active', {}, signal)
        if (!current || current.id !== existing.id || current.guest !== existing.guest || this.findGuest(owner, current).getURL() !== existing.url) {
          throw new AgentError('TAB_CHANGED', 'The selected tab changed during approval.', 'Focus the tab and request access again.')
        }
        const tab = this.addTab(grant, owner, current, false)
        this.ownedGuest(current, tab, grant)
      } else if (origins) {
        await this.openWorkspace(grant, owner, 'Agent workspace', [...origins][0]!, signal)
      } else {
        this.publish()
      }
      void recordDiagnosticsEvent('window', 'agent-session-granted', { session: id, mode, interact, browser, background, origins: origins?.size ?? 'all-web' })
      return { ...this.describe(grant), token: grant.token }
    } catch (error) {
      this.revoke(grant, 'setup-failed')
      throw error
    }
  }

  private describe(grant: Grant) {
    return {
      id: grant.id, mode: grant.mode, origins: grant.origins ? [...grant.origins] : null, expires: new Date(grant.expires).toISOString(),
      paused: grant.paused, access: grant.interact ? 'interact' : 'observe', browser: grant.browser,
      background: grant.background, tabs: [...grant.tabs.keys()]
    }
  }

  private authorize(request: AgentRequest): Grant {
    const grant = request.token && [...this.sessions.values()].find((candidate) => candidate.token === request.token)
    if (!grant) throw new AgentError('AUTH_REQUIRED', 'A current session token is required.', 'Run session.start and pass its token in VAST_AGENT_TOKEN.')
    if (grant.expires <= Date.now()) {
      this.revoke(grant, 'expired')
      throw revoked()
    }
    return grant
  }

  private permission(grant: Grant, command: AgentCommand): void {
    const scope = AGENT_COMMANDS[command].scope
    if ((scope === 'interact' && !grant.interact) || (scope === 'browser' && !grant.browser)) {
      throw new AgentError('CAPABILITY_DENIED', 'This grant does not include that capability.')
    }
    if (scope === 'browser' && !grant.interact && !command.endsWith('.list') && command !== 'settings.get') {
      throw new AgentError('CAPABILITY_DENIED', 'This grant permits observation only.')
    }
  }

  private async execute(request: AgentRequest, emit: (event: unknown) => void, incoming: AbortSignal): Promise<unknown> {
    this.lifetime.signal.throwIfAborted()
    const { command, args } = request
    if (command === 'doctor') return {
      version: AGENT_PROTOCOL_VERSION, available: true, instance: process.pid, approval: 'required',
      commands: Object.keys(AGENT_COMMANDS), sessionModes: ['browser', 'existing', 'isolated'],
      pageData: 'untrusted-web', help: 'Run vast-agent session.start to request one approval for browser-wide access.'
    }
    if (command === 'session.start') return await this.startSession(args, incoming)
    const grant = this.authorize(request)
    if (command === 'session.status') return this.describe(grant)
    if (command === 'session.stop') {
      this.revoke(grant, 'cli')
      return { stopped: true }
    }
    if (command === 'events') {
      grant.ports.add(emit)
      const signal = AbortSignal.any([incoming, this.lifetime.signal])
      const eventEnd = new AbortController()
      const onEvent = (event: unknown) => {
        if ((event as { type: string }).type === 'session.revoked') eventEnd.abort()
      }
      grant.ports.add(onEvent)
      try {
        emit({ type: 'session.status', sequence: grant.sequence, ...this.describe(grant) })
        await new Promise<void>((resolve) => AbortSignal.any([signal, eventEnd.signal]).addEventListener('abort', () => resolve(), { once: true }))
        return { ended: true }
      } finally {
        grant.ports.delete(emit)
        grant.ports.delete(onEvent)
      }
    }
    if (command === 'job.get' || command === 'job.cancel') {
      const job = grant.jobs.get(String(args.job))
      if (!job) throw new AgentError('JOB_MISSING', 'No job with that ID belongs to this session.')
      if (command === 'job.cancel') {
        if (job.state === 'running') job.controller.abort(new AgentError('CANCELLED', 'The job was cancelled.'))
        return { state: job.state }
      }
      if (grant.paused) throw interrupted()
      return { state: job.state, result: job.result, error: job.error }
    }
    if (grant.paused) throw interrupted()
    if (command === 'audit.list') return grant.audit.slice(-Number(args.limit ?? 30))
    const signal = AbortSignal.any([incoming, grant.controller.signal, this.lifetime.signal, AbortSignal.timeout(90_000)])
    if (command === 'batch') return await this.batch(grant, this.steps(args), signal)
    if (command === 'job.start') {
      const steps = this.steps(args)
      for (const step of steps) this.permission(grant, step.command)
      if ([...grant.jobs.values()].filter((job) => job.state === 'running').length >= 3) {
        throw new AgentError('JOB_LIMIT', 'This session already has three running jobs.')
      }
      for (const [id, job] of grant.jobs) {
        if (grant.jobs.size < 8) break
        if (job.state !== 'running') grant.jobs.delete(id)
      }
      const id = randomUUID()
      const job: Job = { controller: new AbortController(), state: 'running' }
      grant.jobs.set(id, job)
      const background = AbortSignal.any([job.controller.signal, grant.controller.signal, this.lifetime.signal, AbortSignal.timeout(120_000)])
      void this.batch(grant, steps, background).then(
        (result) => { job.state = result.completed ? 'completed' : 'failed'; job.result = result },
        (error) => { job.state = background.aborted ? 'cancelled' : 'failed'; job.error = agentError(error) }
      ).finally(() => this.emit(grant, 'job.finished', { job: id, state: job.state }))
      this.emit(grant, 'job.started', { job: id })
      return { job: id }
    }
    return await this.dispatch(grant, request, signal)
  }

  private steps(args: AgentArgs): AgentRequest[] {
    const steps = (args.actions as object[]).map((step) => parseAgentRequest({ ...step, version: 1, token: undefined }))
    if (!steps.length || steps.some(({ command }) =>
      AGENT_COMMANDS[command].scope === 'public' || /^(session\.|job\.)/.test(command) || ['events', 'batch'].includes(command))) {
      throw new AgentError('INVALID_BATCH', 'Use at least one executable browser command. Batches cannot contain session, event or job commands.')
    }
    return steps
  }

  private async batch(grant: Grant, steps: AgentRequest[], signal: AbortSignal) {
    for (const step of steps) this.permission(grant, step.command)
    const results: unknown[] = []
    let bytes = 0
    for (const step of steps) {
      signal.throwIfAborted()
      try {
        const result = await this.dispatch(grant, step, signal)
        bytes += Buffer.byteLength(JSON.stringify(result ?? null))
        if (bytes > 4 * 1024 * 1024) throw new AgentError('BATCH_LIMIT', 'The batch reached its response limit.')
        results.push(result)
      } catch (error) {
        signal.throwIfAborted()
        return { completed: false, results, failure: { index: results.length, command: step.command, ...agentError(error) } }
      }
    }
    return { completed: true, results }
  }

  private async dispatch(grant: Grant, request: AgentRequest, signal: AbortSignal): Promise<unknown> {
    const { command, args } = request
    this.permission(grant, command)
    const tab = typeof args.tab === 'string' ? args.tab : undefined
    let outcome = 'ok'
    try {
      const key = tab ? `tab:${tab}` : `${grant.owner.id}:browser`
      const previous = this.tabQueues.get(key) ?? Promise.resolve()
      const next = previous.catch(() => undefined).then(async () => {
        if (tab && grant.mode === 'browser') await this.resolveBrowserTab(grant, tab, signal)
        return await this.operate(grant, command, args, signal)
      })
      this.tabQueues.set(key, next)
      return await next.finally(() => {
        if (this.tabQueues.get(key) === next) this.tabQueues.delete(key)
      })
    } catch (error) {
      outcome = agentError(error).code
      throw error
    } finally {
      grant.audit.push({ at: new Date().toISOString(), command, outcome, ...(tab ? { tab } : {}) })
      if (grant.audit.length > 200) grant.audit.shift()
    }
  }

  private async openWorkspace(grant: Grant, owner: BrowserWindow, name: string, url: string, signal: AbortSignal) {
    if (grant.mode !== 'browser' && grant.tabs.size >= TAB_LIMIT) throw new AgentError('TAB_LIMIT', 'This session has reached its tab limit.')
    const workspace = `workspace-agent-${randomUUID()}`
    grant.workspaces.set(workspace, owner)
    try {
      const tab = await this.ui<AgentTab>(owner, 'workspace.create', { name, url, workspace }, signal)
      this.addTab(grant, owner, tab, true)
      return this.publicTab({ ...tab, window: owner.id })
    } catch (error) {
      grant.workspaces.delete(workspace)
      if (!owner.isDestroyed()) owner.webContents.send('vast:agent:request', {
        id: '', operation: 'workspace.cleanup', args: { workspace }
      } satisfies AgentUiRequest)
      throw error
    }
  }

  private findGuest(owner: BrowserWindow, record: AgentTab): WebContents {
    const guest = record.guest && webContents.fromId(record.guest)
    if (!guest || guest.isDestroyed() || guest.getType() !== 'webview' ||
      guest.hostWebContents?.id !== owner.webContents.id) throw missingTab()
    return guest
  }

  private ownedGuest(record: AgentTab, tab: TabGrant, grant: Grant): WebContents {
    if (record.workspace !== tab.workspace) throw missingTab()
    const guest = this.findGuest(tab.owner, record)
    assertScope(guest.getURL(), grant.origins)
    if (tab.partition && tab.partition !== guest.session) {
      throw new AgentError('TAB_IDENTITY_CHANGED', 'The tab’s browser partition changed. Request a new grant.')
    }
    tab.partition = guest.session
    if (tab.guest !== guest) {
      this.releasePage(tab)
      tab.guest = guest
      tab.page = new ControlledPage(guest, grant.origins, (type) => this.emit(grant, type, { tab: tab.id }))
    }
    return guest
  }

  private publicTab(tab: AgentTab) {
    const { id, workspace, window, url, title } = tab
    return { id, workspace, window, url, title, source: 'untrusted-web' }
  }

  private browserWindows(preferred?: BrowserWindow): BrowserWindow[] {
    const windows = windowRegistry.vastWindows().filter((window) => this.readyUi.has(window))
    return preferred && windows.includes(preferred) ? [preferred, ...windows.filter((window) => window !== preferred)] : windows
  }

  private async resolveBrowserTab(grant: Grant, id: string, signal: AbortSignal): Promise<TabGrant> {
    for (const window of this.browserWindows(grant.tabs.get(id)?.owner)) {
      const record = await this.ui<AgentTab | null>(window, 'tab.get', { tab: id }, signal)
      if (!record || !scopedOrigin(record.url, null)) continue
      const current = grant.tabs.get(id)
      if (current?.owner === window && current.workspace === record.workspace) return current
      const updated = this.addTab(grant, window, record, current?.created ?? false)
      if (current) this.releasePage(current)
      return updated
    }
    const current = grant.tabs.get(id)
    if (current) {
      this.releasePage(current)
      grant.tabs.delete(id)
      this.publish()
    }
    throw missingTab()
  }

  private async browserWorkspace(id: unknown, windowId: unknown, signal: AbortSignal): Promise<{ owner: BrowserWindow; id: string }> {
    for (const owner of this.browserWindows(windowRegistry.focusedVastWindow())) {
      if (windowId !== undefined && owner.id !== windowId) continue
      const workspaces = await this.ui<AgentWorkspace[]>(owner, 'workspace.list', {}, signal)
      const match = workspaces.find((item) => id === undefined ? item.active : item.id === id)
      if (match) return { owner, id: match.id }
    }
    throw new AgentError('WORKSPACE_DENIED', 'The Vast workspace is no longer available.')
  }

  private async operate(grant: Grant, command: AgentCommand, args: AgentArgs, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted()
    const owner = grant.owner
    const tab = typeof args.tab === 'string' ? grant.tabs.get(args.tab) : undefined
    if (typeof args.tab === 'string' && !tab) throw missingTab()
    const browserWide = grant.mode === 'browser'
    const origins = grant.origins ? [...grant.origins] : null
    const approve = async (title: string, detail: string, window = tab?.owner ?? owner) => {
      if (!browserWide) await this.confirm(window, title, 'This action was requested by a local agent.', signal, detail)
      signal.throwIfAborted()
    }
    if (typeof args.url === 'string') assertScope(args.url, grant.origins)
    if (command === 'session.share') {
      const window = windowRegistry.focusedVastWindow()
      if (!window || grant.mode === 'isolated') throw new AgentError('TAB_DENIED', 'Only sessions with access to existing tabs can share a tab.')
      const record = await this.ui<AgentTab | null>(window, 'tab.active', {}, signal)
      if (!record) throw missingTab()
      const guest = this.findGuest(window, record)
      const url = guest.getURL()
      const origin = assertScope(url, grant.origins)
      if (browserWide) return this.publicTab({ ...record, url, window: window.id })
      await approve('Share the active tab?', `${grant.label}\n${guest.getTitle().replace(/[\p{C}]/gu, '').slice(0, 100)}\n${origin}`, window)
      const current = await this.ui<AgentTab | null>(window, 'tab.active', {}, signal)
      if (!current || current.id !== record.id || current.guest !== record.guest || this.findGuest(window, current).getURL() !== url) throw missingTab()
      const target = grant.tabs.get(current.id) ?? this.addTab(grant, window, current, false)
      this.ownedGuest(current, target, grant)
      return this.publicTab({ ...current, window: window.id })
    }
    if (command === 'tab.list') {
      if (browserWide) {
        return (await Promise.all(this.browserWindows().map(async (window) => {
          const entries = await this.ui<AgentTab[]>(window, command, { origins }, signal)
          return entries.map((entry) => this.publicTab({ ...entry, window: window.id }))
        }))).flat()
      }
      return (await Promise.all([...grant.tabs.values()].map(async (item) => {
        if (item.owner.isDestroyed()) return null
        const entry = await this.ui<AgentTab | null>(item.owner, 'tab.get', { tab: item.id }, signal)
        if (!entry) {
          this.releasePage(item)
          grant.tabs.delete(item.id)
          this.publish()
          return null
        }
        return scopedOrigin(entry.url, grant.origins)
          ? this.publicTab({ ...entry, window: item.owner.id })
          : { id: entry.id, window: item.owner.id, workspace: entry.workspace, outsideScope: true }
      }))).filter(Boolean)
    }
    if (command === 'tab.open') {
      if (!browserWide && grant.tabs.size >= TAB_LIMIT) throw new AgentError('TAB_LIMIT', 'This session has reached its tab limit.')
      const workspace = browserWide
        ? await this.browserWorkspace(args.workspace, args.window, signal)
        : this.workspace(grant, args.workspace)
      if (args.window !== undefined && args.window !== workspace.owner.id) throw new AgentError('WINDOW_DENIED', 'The workspace belongs to a different Vast window.')
      const record = await this.ui<AgentTab>(workspace.owner, command, { ...args, workspace: workspace.id }, signal)
      this.addTab(grant, workspace.owner, record, true)
      return this.publicTab({ ...record, window: workspace.owner.id })
    }
    if (command === 'workspace.list') {
      if (browserWide) {
        return (await Promise.all(this.browserWindows().map(async (window) => {
          const entries = await this.ui<AgentWorkspace[]>(window, command, {}, signal)
          return entries.map((entry) => ({ ...entry, window: window.id }))
        }))).flat()
      }
      const windows = new Set([...grant.tabs.values()].map((item) => item.owner))
      return (await Promise.all([...windows].map((window) => this.ui<unknown[]>(window, command, {
        ids: [...grant.tabs.values()].filter((item) => item.owner === window).map((item) => item.workspace)
      }, signal)))).flat()
    }
    if (command === 'workspace.create') return await this.openWorkspace(grant, owner, String(args.name), String(args.url), signal)
    if (command === 'workspace.switch') {
      const workspace = browserWide
        ? await this.browserWorkspace(args.workspace, args.window, signal)
        : this.workspace(grant, args.workspace)
      if (args.window !== undefined && args.window !== workspace.owner.id) throw new AgentError('WINDOW_DENIED', 'The workspace belongs to a different Vast window.')
      return await this.ui(workspace.owner, command, { workspace: workspace.id }, signal)
    }
    if (command === 'workspace.close' || command === 'workspace.rename') {
      const id = String(args.workspace)
      if (browserWide && command === 'workspace.rename') {
        const workspace = await this.browserWorkspace(id, args.window, signal)
        return await this.ui(workspace.owner, command, { ...args, allowExisting: true }, signal)
      }
      const window = grant.workspaces.get(id)
      if (!window) throw new AgentError('WORKSPACE_DENIED', 'Only a session-created workspace can be changed.')
      if (command === 'workspace.rename') return await this.ui(window, command, args, signal)
      await approve('Close the temporary workspace?', grant.label, window)
      await this.ui(window, command, args, signal)
      grant.workspaces.delete(id)
      for (const item of grant.tabs.values()) if (item.workspace === id) {
        this.releasePage(item)
        grant.tabs.delete(item.id)
      }
      this.publish()
      return { closed: true }
    }
    if (command === 'window.list') {
      const windows = browserWide ? windowRegistry.vastWindows() : [...new Set([owner, ...[...grant.tabs.values()].map((item) => item.owner)])]
      return windows
        .filter((window) => !window.isDestroyed()).map((window) => ({ id: window.id, focused: window.isFocused() }))
    }
    if (command === 'window.open') {
      if (!browserWide && (grant.windows.size >= 2 || grant.tabs.size >= TAB_LIMIT)) throw new AgentError('WINDOW_LIMIT', 'This session has reached its window limit.')
      const window = this.services.openWindow()
      grant.windows.set(window.id, window)
      this.watchWindow(grant, window)
      try {
        if (browserWide) {
          const record = await this.ui<AgentTab>(window, 'tab.open', { url: args.url }, signal)
          this.addTab(grant, window, record, true)
          return { window: window.id, tab: this.publicTab({ ...record, window: window.id }) }
        }
        return { window: window.id, tab: await this.openWorkspace(grant, window, 'Agent workspace', String(args.url), signal) }
      } catch (error) {
        if (!window.isDestroyed()) window.close()
        grant.windows.delete(window.id)
        throw error
      }
    }
    if (command === 'window.focus' || command === 'window.close' || command === 'window.state') {
      const windows = browserWide ? windowRegistry.vastWindows() : [owner, ...[...grant.tabs.values()].map((item) => item.owner)]
      const window = windows.find((item) => !item.isDestroyed() && item.id === args.window)
      if (!window) throw new AgentError('WINDOW_DENIED', 'This window is outside the session.')
      if (command === 'window.focus') window.focus()
      else if (command === 'window.state') {
        if (args.state === 'minimized') window.minimize()
        else if (args.state === 'maximized') window.maximize()
        else {
          if (window.isMinimized()) window.restore()
          if (window.isMaximized()) window.unmaximize()
        }
      }
      else {
        if (!browserWide && !grant.windows.has(window.id)) throw new AgentError('WINDOW_DENIED', 'Only a session-created window can be closed.')
        await approve('Close the agent window?', grant.label, window)
        window.close()
      }
      return { done: true }
    }
    if (tab) {
      const boundArgs = { ...args, workspace: tab.workspace }
      if (command === 'tab.focus') return await this.ui(tab.owner, command, boundArgs, signal)
      if (command === 'tab.close') {
        const current = await this.ui<AgentTab | null>(tab.owner, 'tab.get', args, signal)
        if (!current) throw missingTab()
        assertScope(current.url, grant.origins)
        if (!tab.created) await approve('Close the shared tab?', grant.label, tab.owner)
        return await this.ui(tab.owner, command, { ...boundArgs, origin: webOrigin(current.url) }, signal)
      }
      if (command === 'tab.move') {
        const target = browserWide
          ? await this.resolveBrowserTab(grant, String(args.target), signal)
          : grant.tabs.get(String(args.target))
        if (!target || target.owner !== tab.owner || target.workspace !== tab.workspace) throw missingTab()
        return await this.ui(tab.owner, command, boundArgs, signal)
      }
      if (command === 'tab.navigate') {
        const current = await this.ui<AgentTab | null>(tab.owner, 'tab.get', args, signal)
        if (!current) throw missingTab()
        return await this.ui(tab.owner, command, { ...boundArgs, origin: assertScope(current.url, grant.origins) }, signal)
      }
      const record = await this.ui<AgentTab | null>(tab.owner, command === 'tab.stop' ? 'tab.get' : 'tab.guest', { tab: tab.id }, signal)
      if (!record) throw missingTab()
      const guest = this.ownedGuest(record, tab, grant)
      if (command === 'automation.run') {
        const macro = await this.ui<{ name: string; revision: string; steps: Array<{ type: string; url?: string }> } | null>(
          tab.owner, 'automation.describe', args, signal
        )
        if (!macro) throw new AgentError('AUTOMATION_UNAVAILABLE', 'Enable Automation and choose an enabled macro compatible with a scoped tab.')
        for (const step of macro.steps) if (step.url) assertScope(step.url, grant.origins)
        const steps = macro.steps.map((step) => step.url ? `${step.type} · ${webOrigin(step.url)}` : step.type)
        await approve('Run a Vast Automation?', [macro.name, webOrigin(guest.getURL()), ...steps].join('\n'), tab.owner)
        assertScope(guest.getURL(), grant.origins)
        const run = await this.ui<{ ok: boolean; message: string }>(tab.owner, command, {
          ...args, origins, revision: macro.revision, guest: guest.id, workspace: tab.workspace
        }, signal)
        if (!run.ok) throw new AgentError('AUTOMATION_FAILED', run.message)
        return run
      }
      if (command === 'tab.reload') {
        guest.reload()
        return { navigating: true }
      }
      if (command === 'tab.stop') {
        guest.stop()
        return { stopped: true }
      }
      if (command === 'tab.back' || command === 'tab.forward') {
        const history = guest.navigationHistory
        const offset = command === 'tab.back' ? -1 : 1
        const entry = history.getAllEntries()[history.getActiveIndex() + offset]
        if (!entry) throw new AgentError('NO_HISTORY_ENTRY', 'There is no history entry in that direction.')
        assertScope(entry.url, grant.origins)
        history.goToOffset(offset)
        return { navigating: true }
      }
      if (command === 'page.download') {
        await approve('Download a file?', webOrigin(String(args.url)))
        assertScope(guest.getURL(), grant.origins)
        guest.downloadURL(String(args.url))
        return { requested: true }
      }
      if (command.startsWith('page.')) {
        return await tab.page!.run(command, args, signal, approve, async (detail) => {
          await approve('Choose files to share?', detail)
          const result = await dialog.showOpenDialog(tab.owner, { title: 'Choose files to share with this website', properties: ['openFile', 'multiSelections'] })
          signal.throwIfAborted()
          return result.canceled ? [] : result.filePaths
        }, !this.services.settings().privacy.disablePageTextCapture)
      }
    }
    if (command === 'download.update') {
      const downloads = await abortable(listCurrentDownloads(), signal)
      const match = downloads.find((item) => item.id === args.id && scopedOrigin(item.url, grant.origins))
      if (!match) throw new AgentError('DOWNLOAD_DENIED', 'The transfer is outside the session or no longer active.')
      const operations = { pause: pauseDownload, resume: resumeDownload, cancel: cancelDownload }
      operations[args.action as keyof typeof operations](match.id)
      return { done: true }
    }
    if (command === 'settings.update') {
      if (!Object.keys(args).length) throw new AgentError('INVALID_ARGUMENT', 'Provide at least one appearance setting.')
      const changes = [
        ...(typeof args.theme === 'string' ? [`Theme · ${args.theme}`] : []),
        ...(typeof args.animations === 'boolean' ? [`Animations · ${args.animations ? 'on' : 'off'}`] : []),
        ...(typeof args.bookmarksBarVisible === 'boolean' ? [`Bookmarks bar · ${args.bookmarksBarVisible ? 'visible' : 'hidden'}`] : [])
      ]
      await approve('Change Vast appearance settings?', changes.join('\n'))
    }
    if (AGENT_COMMANDS[command].scope === 'browser') return await this.ui(owner, command, { ...args, origins }, signal)
    throw new AgentError('UNKNOWN_COMMAND', 'This command has no browser implementation.')
  }

  private workspace(grant: Grant, id: unknown): { owner: BrowserWindow; id: string } {
    const tab = [...grant.tabs.values()].find((item) => id === undefined ? item.owner === grant.owner : item.workspace === id)
    const workspace = typeof id === 'string' ? id : tab?.workspace
    const owner = workspace && (grant.workspaces.get(workspace) ?? tab?.owner)
    if (!workspace || !owner || owner.isDestroyed()) throw new AgentError('WORKSPACE_DENIED', 'This workspace is outside the session.')
    return { owner, id: workspace }
  }
}
