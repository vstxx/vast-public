import { randomUUID } from 'node:crypto'
import type { WebContents, WebContentsDidStartNavigationEventParams, Event } from 'electron/main'
import { AgentError, webOrigin, type AgentArgs, type AgentCommand } from '../../shared/agent-protocol'
import { watchGuestAvailability } from '../guest-runtime-events'
import { operateOnDocument } from './observation'

interface Frame {
  id: string
  url: string
  securityOrigin?: string
  parentId?: string
}
interface FrameTree { frame: Frame; childFrames?: FrameTree[] }
interface FrameTarget {
  id: string
  origin: string
  main: boolean
  session?: string
}
interface World {
  key: string
  frame: FrameTarget
  contextId: number
}
interface NodeEntry { ref: string; [key: string]: unknown }

export function scopedOrigin(url: string, origins: ReadonlySet<string> | null): string | undefined {
  try {
    const origin = webOrigin(url)
    if (origins === null || origins.has(origin)) return origin
  } catch { /* Internal and opaque URLs are outside every web grant. */ }
}

export function assertScope(url: string, origins: ReadonlySet<string> | null): string {
  const origin = scopedOrigin(url, origins)
  if (!origin) throw new AgentError('ORIGIN_DENIED', 'The page is outside the approved origins.', 'Return to an approved origin or request a new session.')
  return origin
}

export async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return await new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function documentError(error: string): never {
  const messages: Record<string, string> = {
    SCOPE_CHANGED: 'The frame navigated or its origin changed.',
    STALE_ELEMENT: 'The referenced element no longer exists.',
    ELEMENT_UNAVAILABLE: 'The element is hidden, disabled or unavailable.',
    NOT_EDITABLE: 'The referenced element does not accept this kind of edit.',
    OPTION_UNAVAILABLE: 'At least one option is missing or disabled.',
    USE_UPLOAD: 'Use page.upload to select files in Vast.'
  }
  throw new AgentError(error, messages[error] ?? 'The page could not complete the command.', 'Run page.snapshot again and use a current element reference.')
}

export class ControlledPage {
  private readonly contents: WebContents
  private readonly origins: ReadonlySet<string> | null
  private readonly changed: (event: string) => void
  private readonly stopWatching: () => void
  private readonly frameSessions = new Map<string, string>()
  private readonly worlds = new Map<string, World>()
  private readonly revisions = new Map<string, Map<string, NodeEntry>>()
  private epoch = 0
  private ownsDebugger = false
  private disposed = false

  constructor(contents: WebContents, origins: ReadonlySet<string> | null, changed: (event: string) => void) {
    this.contents = contents
    this.origins = origins
    this.changed = changed
    contents.on('did-start-navigation', this.onNavigation)
    contents.on('did-stop-loading', this.onLoaded)
    this.stopWatching = watchGuestAvailability(contents, () => {
      this.changed('tab.unavailable')
      this.dispose()
    })
  }

  private readonly onNavigation = (event: Event<WebContentsDidStartNavigationEventParams>) => {
    if (!event.isSameDocument) this.invalidate()
    if (event.isMainFrame) this.changed('tab.navigation')
  }
  private readonly onLoaded = () => this.changed('tab.ready')
  private readonly onDetach = () => {
    this.ownsDebugger = false
    this.frameSessions.clear()
    this.invalidate()
  }
  private readonly onMessage = (_event: unknown, method: string, params: any, sessionId?: string) => {
    if (method === 'Target.attachedToTarget' && params.targetInfo?.type === 'iframe') {
      this.frameSessions.set(params.targetInfo.targetId, params.sessionId)
      // Future nested out-of-process frames get their own scoped sessions too.
      void this.contents.debugger.sendCommand('Target.setAutoAttach', {
        autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
        filter: [{ type: 'iframe', exclude: false }]
      }, params.sessionId).catch(() => undefined)
    } else if (method === 'Target.detachedFromTarget') {
      for (const [frame, session] of this.frameSessions) {
        if (session === params.sessionId) this.frameSessions.delete(frame)
      }
      this.invalidate()
    } else if (method === 'Runtime.executionContextsCleared' && sessionId) {
      this.invalidate()
    }
  }

  private invalidate(): void {
    this.epoch++
    this.worlds.clear()
    this.revisions.clear()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopWatching()
    this.invalidate()
    if (this.contents.isDestroyed()) return
    this.contents.removeListener('did-start-navigation', this.onNavigation)
    this.contents.removeListener('did-stop-loading', this.onLoaded)
    this.contents.debugger.removeListener('message', this.onMessage)
    this.contents.debugger.removeListener('detach', this.onDetach)
    if (this.ownsDebugger && this.contents.debugger.isAttached()) this.contents.debugger.detach()
  }

  private assertAvailable(signal: AbortSignal): void {
    signal.throwIfAborted()
    if (this.disposed || this.contents.isDestroyed()) throw new AgentError('TAB_UNAVAILABLE', 'The tab is no longer available.')
    assertScope(this.contents.getURL(), this.origins)
  }

  private async send<T>(method: string, params: Record<string, unknown>, signal: AbortSignal, target?: string): Promise<T> {
    this.assertAvailable(signal)
    const result = await abortable(this.contents.debugger.sendCommand(method, params, target), signal)
    this.assertAvailable(signal)
    return result as T
  }

  private async connect(signal: AbortSignal): Promise<void> {
    this.assertAvailable(signal)
    if (this.ownsDebugger) return
    if (this.contents.debugger.isAttached() || this.contents.isDevToolsOpened()) {
      throw new AgentError('DEVTOOLS_BUSY', 'DevTools is using the tab.', 'Close DevTools before running page commands.')
    }
    this.contents.debugger.attach()
    this.ownsDebugger = true
    this.contents.debugger.on('message', this.onMessage)
    this.contents.debugger.once('detach', this.onDetach)
    try {
      await this.send('Target.setAutoAttach', {
        autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
        filter: [{ type: 'iframe', exclude: false }]
      }, signal)
    } catch (error) {
      if (this.ownsDebugger && !this.contents.isDestroyed()) this.contents.debugger.detach()
      throw error
    }
  }

  private async frames(signal: AbortSignal): Promise<{ allowed: FrameTarget[]; excluded: number }> {
    await this.connect(signal)
    const allowed = new Map<string, FrameTarget>()
    const excluded = new Set<string>()
    const collect = (tree: FrameTree, main: boolean, session?: string) => {
      const { id, url, securityOrigin } = tree.frame
      const origin = scopedOrigin(url, this.origins)
      if (origin && (!securityOrigin || securityOrigin === origin)) {
        allowed.set(id, { id, origin, main, session })
      } else excluded.add(id)
      tree.childFrames?.forEach((frame) => collect(frame, false, session))
    }
    const root = await this.send<{ frameTree: FrameTree }>('Page.getFrameTree', {}, signal)
    collect(root.frameTree, true)
    const sessions = [...this.frameSessions].slice(0, 64)
    await Promise.all(sessions.map(async ([id, session]) => {
      try {
        const { frameTree } = await this.send<{ frameTree: FrameTree }>('Page.getFrameTree', {}, signal, session)
        collect(frameTree, false, session)
      } catch {
        // A missing frame is treated as unobservable, including for screenshots.
        if (!allowed.has(id)) excluded.add(id)
      }
    }))
    this.assertAvailable(signal)
    const electronFrameCount = this.contents.mainFrame.framesInSubtree.length
    return {
      allowed: [...allowed.values()],
      excluded: Math.max(excluded.size, electronFrameCount - allowed.size, this.frameSessions.size - sessions.length)
    }
  }

  private async world(frame: FrameTarget, signal: AbortSignal): Promise<World> {
    const existing = this.worlds.get(frame.id)
    if (existing?.frame.origin === frame.origin && existing.frame.session === frame.session) return existing
    const epoch = this.epoch
    const key = randomUUID().slice(0, 13)
    const { executionContextId } = await this.send<{ executionContextId: number }>('Page.createIsolatedWorld', {
      frameId: frame.id, worldName: `Vast Agent ${key}`
    }, signal, frame.session)
    if (epoch !== this.epoch) documentError('SCOPE_CHANGED')
    const world = { key, frame, contextId: executionContextId }
    await this.evaluate(`Object.defineProperty(globalThis, "vastAgentOperate", { value: ${operateOnDocument.toString()} }); true`, world, signal)
    this.worlds.set(frame.id, world)
    return world
  }

  private async evaluate<T>(expression: string, world: World, signal: AbortSignal, byValue = true): Promise<T> {
    const epoch = this.epoch
    let response: { result: { value?: T; objectId?: string; subtype?: string }; exceptionDetails?: unknown }
    try {
      response = await this.send('Runtime.evaluate', {
        expression, contextId: world.contextId, returnByValue: byValue,
        awaitPromise: byValue, timeout: 3000, allowUnsafeEvalBlockedByCSP: false, disableBreaks: true
      }, signal, world.frame.session)
    } catch {
      signal.throwIfAborted()
      throw new AgentError('DOCUMENT_UNAVAILABLE', 'Chromium could not run the operation in this frame.', 'Wait for navigation to finish and take a new snapshot.')
    }
    if (this.epoch !== epoch) documentError('SCOPE_CHANGED')
    if (response.exceptionDetails) throw new AgentError('PAGE_ERROR', 'The page operation failed.', 'Check the selector, expression or current document.')
    if (!byValue) return response.result.objectId as T
    const result = response.result.value
    if (result && typeof result === 'object' && 'error' in result && typeof result.error === 'string') documentError(result.error)
    return result as T
  }

  private async operation<T>(command: string, args: Record<string, unknown>, world: World, signal: AbortSignal, byValue = true): Promise<T> {
    return await this.evaluate<T>(
      `vastAgentOperate(${JSON.stringify(command)},${JSON.stringify(args)},${JSON.stringify(world.frame.origin)})`,
      world, signal, byValue
    )
  }

  async run(
    command: AgentCommand,
    args: AgentArgs,
    signal: AbortSignal,
    confirm: (title: string, detail: string) => Promise<void>,
    chooseFiles: (detail: string) => Promise<string[]>,
    textCaptureAllowed: boolean
  ): Promise<unknown> {
    const { allowed, excluded } = await this.frames(signal)
    if (command === 'page.frames') return { frames: allowed.map(({ id, origin, main }) => ({ id, origin, main })), excluded }
    if (!textCaptureAllowed && !['page.scroll', 'page.click', 'page.fill', 'page.type', 'page.select', 'page.hover', 'page.drag', 'page.key', 'page.upload'].includes(command)) {
      throw new AgentError('CAPTURE_DISABLED', 'Vast’s privacy settings disable page capture.')
    }
    if (command === 'page.screenshot') {
      if (excluded) throw new AgentError('FRAME_DENIED', 'The viewport contains frames outside the approved origins.')
      const epoch = this.epoch
      const image = await abortable(this.contents.capturePage(undefined, { stayHidden: true }), signal)
      this.assertAvailable(signal)
      if (this.epoch !== epoch) documentError('SCOPE_CHANGED')
      if (image.isEmpty()) throw new AgentError('NO_FRAME', 'There is no painted viewport.', 'Focus the tab and try again.')
      const size = image.getSize()
      const scale = Math.min(1, 1280 / Math.max(size.width, size.height))
      const bounded = scale < 1 ? image.resize({ width: Math.max(1, Math.round(size.width * scale)) }) : image
      return { mime: 'image/png', ...bounded.getSize(), data: bounded.toPNG().toString('base64') }
    }
    if (command === 'page.snapshot') {
      const epoch = this.epoch
      const current = new Map<string, NodeEntry>()
      const limit = Number(args.limit ?? 180)
      for (const frame of allowed.slice(0, 16)) {
        const room = limit - current.size
        if (room <= 0) break
        const world = await this.world(frame, signal)
        const values = await this.operation<NodeEntry[]>(command, { limit: room }, world, signal)
        for (const entry of values) {
          const ref = `${world.key}:${entry.ref}`
          current.set(ref, { ...entry, ref, ...(frame.main ? {} : { frame: frame.id }) })
        }
      }
      if (this.epoch !== epoch) documentError('SCOPE_CHANGED')
      const previous = typeof args.since === 'string' ? this.revisions.get(args.since) : undefined
      const revision = randomUUID()
      this.revisions.set(revision, current)
      if (this.revisions.size > 4) this.revisions.delete(this.revisions.keys().next().value!)
      const entries = [...current.values()].filter((entry) => !previous || JSON.stringify(previous.get(entry.ref)) !== JSON.stringify(entry))
      return {
        revision, full: !previous, source: 'untrusted-web', entries,
        ...(previous ? { removed: [...previous.keys()].filter((key) => !current.has(key)) } : {}),
        truncated: current.size === limit || allowed.length > 16, excludedFrames: excluded
      }
    }
    const [key, ref] = typeof args.ref === 'string' ? args.ref.split(':') : []
    const cached = key ? [...this.worlds.values()].find((world) => world.key === key) : undefined
    if (key && !cached) documentError('STALE_ELEMENT')
    const frame = allowed.find((frame) => cached ? frame.id === cached.frame.id : args.frame ? frame.id === args.frame : frame.main)
    if (!frame) throw new AgentError('FRAME_DENIED', 'The requested frame is unavailable or outside the grant.')
    const world = await this.world(frame, signal)
    if (key && world.key !== key) documentError('STALE_ELEMENT')
    if (command === 'page.ax') {
      const epoch = this.epoch
      const { nodes } = await this.send<{ nodes: any[] }>('Accessibility.getFullAXTree', { frameId: frame.id, depth: 20 }, signal, frame.session)
      if (epoch !== this.epoch) documentError('SCOPE_CHANGED')
      return { source: 'untrusted-web', nodes: nodes.filter((node) => !node.ignored).slice(0, Number(args.limit ?? 30))
        .map((node) => ({ id: node.nodeId, role: node.role?.value, name: String(node.name?.value ?? '').slice(0, 200), parent: node.parentId })) }
    }
    if (command === 'page.evaluate') {
      const epoch = this.epoch
      await confirm('Run JavaScript in this frame?', `${world.frame.origin}\n\n${args.expression}`)
      if (epoch !== this.epoch) documentError('SCOPE_CHANGED')
      const { executionContextId } = await this.send<{ executionContextId: number }>('Page.createIsolatedWorld', {
        frameId: frame.id, worldName: 'Vast Agent approved script'
      }, signal, frame.session)
      if (epoch !== this.epoch) documentError('SCOPE_CHANGED')
      const scriptWorld = { ...world, contextId: executionContextId }
      if (await this.evaluate('self.origin', scriptWorld, signal) !== frame.origin) documentError('SCOPE_CHANGED')
      return {
        source: 'untrusted-web',
        value: await this.evaluate(`(${args.expression})`, scriptWorld, signal)
      }
    }
    if (command === 'page.upload') {
      const target = await this.operation<{ file: boolean; name: string; form?: string }>('page.target', { ref }, world, signal)
      if (!target.file) documentError('USE_UPLOAD')
      if (target.form) assertScope(target.form, this.origins)
      const files = await chooseFiles([
        world.frame.origin,
        target.name,
        ...(target.form ? [`Form destination · ${webOrigin(target.form)}`] : [])
      ].filter(Boolean).join('\n'))
      if (!files.length) throw new AgentError('DENIED', 'No files were selected.')
      const objectId = await this.operation<string | undefined>('page.upload-node', { ref, expected: target }, world, signal, false)
      if (!objectId) documentError('USE_UPLOAD')
      try {
        await this.send('DOM.setFileInputFiles', { objectId, files }, signal, frame.session)
      } finally {
        void this.contents.debugger.sendCommand('Runtime.releaseObject', { objectId }, frame.session).catch(() => undefined)
      }
      return { filesSelected: files.length }
    }
    if (command === 'page.wait') {
      const id = randomUUID()
      const cancel = () => {
        if (this.contents.isDestroyed() || !this.ownsDebugger) return
        void this.contents.debugger.sendCommand('Runtime.evaluate', {
          expression: `vastAgentOperate("page.cancel-wait", {id:${JSON.stringify(id)}}, ${JSON.stringify(frame.origin)})`,
          contextId: world.contextId
        }, frame.session).catch(() => undefined)
      }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        const result = await this.operation<{ matched: boolean }>(command, { ...args, id, timeout: args.timeout ?? 10_000 }, world, signal)
        if (!result.matched) throw new AgentError('WAIT_TIMEOUT', 'The requested element state did not occur before the deadline.')
        return result
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    }
    let expected: { name: string; href?: string; form?: string; submit: boolean; sensitive: boolean; file: boolean } | undefined
    if (ref && ['page.click', 'page.fill', 'page.type', 'page.key'].includes(command)) {
      const target = await this.operation<NonNullable<typeof expected>>('page.target', { ref }, world, signal)
      expected = target
      if (target.href) assertScope(target.href, this.origins)
      if (target.form && (target.submit || command === 'page.key' && args.key === 'Enter')) assertScope(target.form, this.origins)
      if (target.sensitive || target.submit || (command === 'page.key' && args.key === 'Enter') ||
        /\b(pay|purchase|buy|delete|send|publish|transfer|sign in|place order)\b/i.test(target.name)) {
        await confirm('Allow this page action?', `${command} · ${world.frame.origin}\n${target.name}`)
      }
    }
    const target = typeof args.target === 'string' && args.target.startsWith(`${world.key}:`) ? args.target.split(':')[1] : undefined
    if (command === 'page.drag' && !target) documentError('STALE_ELEMENT')
    if (command === 'page.hover' && frame.main) {
      const point = await this.operation<{ x: number; y: number }>('page.point', { ref }, world, signal)
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, signal)
      return { done: true }
    }
    const result = await this.operation(command, { ...args, ref, target, expected, limit: args.limit ?? 30 }, world, signal)
    if (command === 'page.dom') {
      const nodes = result as NodeEntry[]
      return { source: 'untrusted-web', nodes: nodes.map((entry) => ({ ...entry, ref: `${world.key}:${entry.ref}` })) }
    }
    if (command === 'page.extract' || command === 'page.selection') return { source: 'untrusted-web', value: result }
    return result
  }
}
