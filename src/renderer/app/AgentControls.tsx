import { useEffect, useRef, useState, type RefObject } from 'react'
import { Bot, Pause, Play, Square } from 'lucide-react'
import { webOrigin, type AgentTab, type AgentUiRequest, type AgentUiSession } from '../../shared/agent-protocol'
import type { Tab, ThemePreference } from '../../shared/types'
import type { BrowserStageHandle } from '../components/browser/BrowserStage'
import { selectActiveTab, selectVisibleRecordedHistory, useBrowserStore } from '../store/browser-store'
import { useBrowserRuntime } from './browser-runtime'

function scopedAutomation(id: string) {
  const state = useBrowserStore.getState()
  const macro = state.settings.labs.automation && state.macros.find((item) => item.id === id && item.enabled)
  if (!macro || macro.actions.length === 0 || macro.actions.length > 25) return null
  const steps = macro.actions.map(({ type, url }) => ({ type, ...(type === 'open-url-current' ? { url } : {}) }))
  const compatible = steps.every(({ type, url }) => type === 'open-url-current' ? Boolean(url)
    : ['create-note', 'open-side-panel', 'save-reading-list', 'toggle-focus-mode'].includes(type))
  return compatible ? { name: macro.name, revision: JSON.stringify(macro.actions), steps } : null
}

function tabRecord(tab: Tab, stage: BrowserStageHandle | null): AgentTab {
  let guest: number | undefined
  const view = stage?.getWebview(tab.id)
  try { guest = view?.getWebContentsId() } catch { /* The guest has not mounted yet. */ }
  return { id: tab.id, workspace: tab.workspaceId, window: 0, url: tab.url, title: tab.title, guest }
}

function waitForGuest(id: string, stage: RefObject<BrowserStageHandle | null>, signal: AbortSignal): Promise<AgentTab | null> {
  return new Promise((resolve) => {
    let view: Electron.WebviewTag | undefined
    const observed = ['dom-ready', 'did-finish-load', 'did-fail-load', 'did-stop-loading'] as const
    const finish = (record: AgentTab | null) => {
      observer.disconnect()
      unsubscribe()
      for (const event of observed) view?.removeEventListener(event, check)
      signal.removeEventListener('abort', abort)
      resolve(record)
    }
    const abort = () => finish(null)
    const check = () => {
      const current = useBrowserStore.getState().tabs.find((item) => item.id === id)
      if (!current || signal.aborted) {
        finish(null)
        return
      }
      const nextView = stage.current?.getWebview(id)
      if (nextView !== view) {
        for (const event of observed) view?.removeEventListener(event, check)
        view = nextView
        for (const event of observed) view?.addEventListener(event, check)
      }
      const record = tabRecord(current, stage.current)
      try {
        if (record.guest && view?.getURL() && view.getURL() !== 'about:blank' && !view.isLoadingMainFrame()) finish(record)
      } catch {
        // The guest is not ready to accept main-process commands.
      }
    }
    const observer = new MutationObserver(check)
    const unsubscribe = useBrowserStore.subscribe(check)
    observer.observe(document.querySelector('[data-testid="browser-stage"]') ?? document.body, { childList: true, subtree: true })
    signal.addEventListener('abort', abort, { once: true })
    check()
  })
}

export function AgentControls({ stage }: { stage: RefObject<BrowserStageHandle | null> }): JSX.Element | null {
  const runtime = useBrowserRuntime()
  const currentRuntime = useRef(runtime)
  currentRuntime.current = runtime
  const [sessions, setSessions] = useState<AgentUiSession[]>([])
  useEffect(() => {
    let active = true
    let tracked = new Set<string>()
    const pending = new Map<string, AbortController>()
    const updateStatus = (next: AgentUiSession[]) => {
      if (!active) return
      setSessions(next)
      tracked = new Set(next.flatMap((session) => session.tabs))
      useBrowserStore.setState({
        agentAwakeTabIds: [...new Set(next.filter((session) => session.background).flatMap((session) => session.tabs))]
      })
    }
    const execute = async ({ operation, args }: AgentUiRequest, signal: AbortSignal): Promise<unknown> => {
      const state = useBrowserStore.getState()
      const tab = state.tabs.find((item) => item.id === args.tab)
      const workspace = typeof args.workspace === 'string' ? args.workspace : state.activeWorkspaceId
      const persist = () => window.dispatchEvent(new Event('vast:persist-navigation'))
      const scope = (url: string) => {
        try {
          const origin = webOrigin(url)
          return args.origins === null || (args.origins as string[]).includes(origin)
        } catch { return false }
      }
      const list = <T extends { url: string; title?: string }>(items: readonly T[]) => {
        const query = String(args.query ?? '').toLowerCase()
        return items.filter((item) => scope(item.url) && (!query || `${item.title ?? ''} ${item.url}`.toLowerCase().includes(query)))
          .slice(0, Number(args.limit ?? 30))
      }
      switch (operation) {
        case 'tab.active': {
          const current = selectActiveTab(state)
          return current && tabRecord(current, stage.current)
        }
        case 'tab.list': return state.tabs.filter((item) => scope(item.url)).map((item) => tabRecord(item, stage.current))
        case 'tab.get': return tab ? tabRecord(tab, stage.current) : null
        case 'tab.guest': return tab ? await waitForGuest(tab.id, stage, signal) : null
        case 'tab.open': {
          if (!state.workspaces.some((item) => item.id === workspace)) throw new Error('The workspace is unavailable.')
          const created = state.createTab({ workspaceId: workspace, url: String(args.url), activate: args.activate !== false })
          persist()
          return tabRecord(created, stage.current)
        }
        case 'tab.focus':
        case 'tab.close':
        case 'tab.move':
        case 'tab.navigate': {
          if (!tab || (args.workspace && tab.workspaceId !== args.workspace)) throw new Error('The tab was closed or moved.')
          if (args.origin && args.origin !== webOrigin(tab.url)) throw new Error('The tab navigated away before the action.')
          if (operation === 'tab.focus') state.activateTab(tab.id)
          if (operation === 'tab.close') state.closeTab(tab.id)
          if (operation === 'tab.move') {
            const target = state.tabs.find((item) => item.id === args.target)
            if (!target || target.workspaceId !== tab.workspaceId) throw new Error('The target tab was closed or moved.')
            state.moveTab(tab.id, target.id, args.placement as 'before' | 'after')
          }
          if (operation === 'tab.navigate') state.navigateTab(tab.id, String(args.url))
          persist()
          return { requested: true }
        }
        case 'workspace.create': {
          const created = state.createWorkspace(String(args.name), state.settings.accentColor, true, workspace)
          const initial = selectActiveTab(useBrowserStore.getState())
          if (!initial || initial.workspaceId !== created.id) throw new Error('The temporary workspace could not be created.')
          state.navigateTab(initial.id, String(args.url))
          return tabRecord({ ...initial, url: String(args.url) }, stage.current)
        }
        case 'workspace.list':
          return state.workspaces.filter((item) => args.ids === undefined || (args.ids as string[]).includes(item.id))
            .map(({ id, name, isPrivate }) => ({ id, name, temporary: Boolean(isPrivate), active: id === state.activeWorkspaceId }))
        case 'workspace.switch':
          if (!state.workspaces.some((item) => item.id === workspace)) throw new Error('The workspace is unavailable.')
          state.setActiveWorkspace(workspace)
          return { switched: true }
        case 'workspace.rename':
          if (!state.workspaces.some((item) => item.id === workspace && (args.allowExisting === true || item.isPrivate))) {
            throw new Error('The workspace is unavailable.')
          }
          state.renameWorkspace(workspace, String(args.name))
          persist()
          return { renamed: true }
        case 'workspace.close':
        case 'workspace.cleanup':
          if (state.workspaces.some((item) => item.id === workspace && item.isPrivate)) state.deleteWorkspace(workspace)
          return { closed: true }
        case 'bookmark.list': return list(state.bookmarks).map(({ id, title, url }) => ({ id, title, url }))
        case 'bookmark.add':
          state.addBookmark({ title: String(args.title), url: String(args.url), workspaceId: workspace })
          persist()
          return { saved: true }
        case 'bookmark.remove': {
          const item = state.bookmarks.find((entry) => entry.id === args.id && scope(entry.url))
          if (!item) throw new Error('The bookmark is outside the grant or was removed.')
          state.removeBookmark(item.id)
          persist()
          return { removed: true }
        }
        case 'history.list': return list(selectVisibleRecordedHistory(state)).map(({ id, title, url, lastVisitedAt }) => ({ id, title, url, lastVisitedAt }))
        case 'download.list': return list(state.downloads).map(({ id, url, filename, state, paused, totalBytes, receivedBytes }) =>
          ({ id, url, filename, state, paused, totalBytes, receivedBytes }))
        case 'automation.list': return state.settings.labs.automation
          ? state.macros.filter((item) => item.enabled).slice(0, 100).map(({ id, name, actions }) => ({
            id, name, steps: actions.length, compatible: Boolean(scopedAutomation(id))
          }))
          : []
        case 'automation.describe': return scopedAutomation(String(args.id))
        case 'automation.run': {
          const id = String(args.id)
          const browser = currentRuntime.current
          const stop = () => browser.stopMacro(id)
          signal.addEventListener('abort', stop, { once: true })
          const beforeStep = () => {
            signal.throwIfAborted()
            const active = selectActiveTab(useBrowserStore.getState())
            const record = active && tabRecord(active, stage.current)
            const activeView = active && stage.current?.getWebview(active.id)
            if (!record || record.id !== args.tab || record.workspace !== args.workspace ||
              !record.guest || record.guest !== args.guest || !activeView || !scope(activeView.getURL()) ||
              scopedAutomation(id)?.revision !== args.revision) {
              throw new Error('The active tab, origin, or approved Automation changed.')
            }
          }
          try {
            beforeStep()
            return await browser.runMacro(id, { beforeStep })
          } finally {
            signal.removeEventListener('abort', stop)
          }
        }
        case 'settings.get':
          return { theme: state.settings.theme, animations: state.settings.animations, bookmarksBarVisible: state.settings.bookmarksBarVisible }
        case 'settings.update':
          state.updateSettings({
            ...(typeof args.theme === 'string' ? { theme: args.theme as ThemePreference } : {}),
            ...(typeof args.animations === 'boolean' ? { animations: args.animations } : {}),
            ...(typeof args.bookmarksBarVisible === 'boolean' ? { bookmarksBarVisible: args.bookmarksBarVisible } : {})
          })
          persist()
          return { saved: true }
        default: throw new Error('Unsupported browser operation.')
      }
    }
    const offRequest = window.vast.agent.onRequest((request) => {
      if (request.operation === 'cancel') {
        pending.get(request.id)?.abort()
        return
      }
      const controller = new AbortController()
      if (request.id) pending.set(request.id, controller)
      void execute(request, controller.signal).then(
        (value) => request.id && !controller.signal.aborted ? window.vast.agent.reply(request.id, value) : undefined,
        (error) => request.id && !controller.signal.aborted
          ? window.vast.agent.reply(request.id, undefined, error instanceof Error ? error.message : 'Browser action failed.')
          : undefined
      ).catch(() => undefined).finally(() => pending.delete(request.id))
    })
    const offStatus = window.vast.agent.onStatus(updateStatus)
    const offTabs = useBrowserStore.subscribe((state, previous) => {
      if (!tracked.size || state.tabs === previous.tabs) return
      const current = new Set(state.tabs.map(({ id }) => id))
      const closed = previous.tabs.filter(({ id }) => tracked.has(id) && !current.has(id)).map(({ id }) => id)
      if (closed.length) void window.vast.agent.tabsClosed(closed)
    })
    void window.vast.agent.ready()
    void window.vast.agent.status().then(updateStatus)
    return () => {
      active = false
      offRequest()
      offStatus()
      offTabs()
      for (const controller of pending.values()) controller.abort()
      useBrowserStore.setState({ agentAwakeTabIds: [] })
      setSessions([])
    }
  }, [stage])

  if (!sessions.length) return null
  return (
    <div role="region" aria-label="Agentic Use sessions" className="flex shrink-0 flex-wrap gap-x-4 border-b border-vast-line bg-vast-panel px-3 text-xs">
      {sessions.map(({ id, label, paused }) => (
        <div key={id} className="flex min-w-0 items-center gap-2 py-1">
          <Bot aria-hidden="true" size={14} className="shrink-0 text-vast-cyan" />
          <span className="max-w-40 truncate" title={label}>{label} {paused ? 'paused' : 'active'}</span>
          <button type="button" className="vast-button vast-button--secondary vast-button--sm" onClick={() => void window.vast.agent.intervene(id, paused ? 'resume' : 'pause')}>
            {paused ? <Play aria-hidden="true" size={12} /> : <Pause aria-hidden="true" size={12} />}
            {paused ? 'Resume' : 'Pause'}
          </button>
          <button type="button" className="vast-button vast-button--secondary vast-button--sm" onClick={() => void window.vast.agent.intervene(id, 'stop')}>
            <Square aria-hidden="true" size={12} /> Stop agent
          </button>
        </div>
      ))}
    </div>
  )
}
