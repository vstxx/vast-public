import { copyText } from '../lib/clipboard'
import { lazy, startTransition, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { INTERNAL_AUTOMATION_URL, INTERNAL_NEW_TAB_URL } from '../../shared/constants'
import { findOwnTabBookmark } from '../../shared/bookmark-identity'
import { getFeatureState, VastFeatures } from '../../shared/feature-gates'
import { electronFindOptions } from '../../shared/find-in-page'
import { resolveLayoutMode } from '../../shared/layout-mode'
import { mouseNavigationActionForButton, shouldTriggerMouseNavigation } from '../../shared/mouse-navigation'
import { normalizeShortcutKey, parseShortcut } from '../../shared/shortcuts'
import { shouldAutoDismissNotification } from '../../shared/notification-lifetime'
import { isSensitiveAutomationUrl, macroActionUrl, macroContainsSensitiveTarget } from '../../shared/automation-policy'
import { configureChromeWebStoreNavigation, routeTopLevelNavigationUrl } from '../../shared/top-level-navigation-policy'
import type {
  DetachedTabPayload,
  DownloadItem,
  ID,
  MacroAction,
  LocalOpenResult,
  PersistedData,
  UiNotificationPayload,
  UiPromptPayload
} from '../../shared/types'
import { AddressBar } from '../components/browser/AddressBar'
// Static on purpose: lazy() put the stage behind a Suspense fallback, and React 19
// holds back a fallback's reveal for up to 300 ms, delaying the first page load.
import { BrowserStage, type BrowserStageHandle } from '../components/browser/BrowserStage'
import { FindBar } from '../components/browser/FindBar'
import { HorizontalChrome } from '../components/horizontal/HorizontalChrome'
import { Sidebar } from '../components/tabs/Sidebar'
import { ContextMenu } from '../components/ui/ContextMenu'
import { ActionPromptModal, NotificationsOverlay } from '../components/ui/NotificationsOverlay'
import { ExclusiveAccessBubble } from '../components/browser/ExclusiveAccessBubble'
import { PasswordDialogs } from '../components/passwords/PasswordDialogs'
import { LocalErrorBoundary } from '../components/ui/LocalErrorBoundary'
import { PromptDialog } from '../components/ui/PromptDialog'
import { WindowControls } from '../components/window/WindowControls'
import { BrowserRuntimeContext, type BrowserRuntime } from './browser-runtime'
import { appearanceStyle } from './appearance-style'
import { clamp } from '../lib/format'
import { preloadable } from '../lib/preloadable'
import { handleBrowserTabOpenRequest } from '../lib/browser-tab-open'
import {
  createPdfViewerUrl,
  displayUrl,
  getEffectiveTabUrl,
  getPdfViewerReturnTo,
  getPdfViewerSource,
  isInternalUrl,
  isPdfViewerUrl,
  isSafeLoadUrl,
  getPdfViewerResourceId,
  resolveAddressInput,
  setCustomSearchEngines,
  titleFromUrl,
  webOriginFor
} from '../lib/url'
import { selectActiveTab, selectActiveWorkspace, useBrowserStore } from '../store/browser-store'
import { hasPersistedStateChanged } from '../store/persisted-change'
import { flushProfile, loadDeferredProfile, loadProfile } from '../store/profile-persistence'
import { isInactiveTabUnloadCandidate } from '../store/tab-lifecycle'
import { noteUnloadIntent, takeUnloadIntent } from '../lib/unload-intents'
import { rememberLocalFileRoots } from '../lib/local-file-roots'
import { viewSourceUrlFor } from '../../shared/local-files.ts'
import { resolveWorkspaceIdentity } from '../../shared/workspace-identity'
import { ExtensionRuntimeController, useExtensionContributions } from '../extensions/extension-runtime'
import { PresenceContext, resolveMotionLevel, setMotionLevel, usePresence } from '../lib/motion'

const CommandPalette = lazy(() => import('../components/command-palette/CommandPalette').then((module) => ({ default: module.CommandPalette })))
const loadPuristChrome = () => import('../components/purist/PuristChrome').then((module) => ({ default: module.PuristChrome }))
const PuristChrome = lazy(loadPuristChrome)
// Preloaded while idle after startup so the first open renders without a
// Suspense fallback (React 19 holds a fallback's reveal for up to 300 ms).
const settingsModal = preloadable(() => import('../components/settings/SettingsModal').then((module) => ({ default: module.SettingsModal })))
const AgentControls = lazy(() => import('./AgentControls').then((module) => ({ default: module.AgentControls })))
const sidePanel = preloadable(() => import('../components/side-panel/SidePanel').then((module) => ({ default: module.SidePanel })))
const SettingsModal = settingsModal.Component
const SidePanel = sidePanel.Component
// Loaded the first time a save offer opens: it is not needed to start Vast.
const SmartUnloadPanel = lazy(() => import('../components/browser/SmartUnloadPanel').then((module) => ({ default: module.SmartUnloadPanel })))
const RelayNoticeOverlay = lazy(() => import('../components/relay/RelayNoticeOverlay').then((module) => ({ default: module.RelayNoticeOverlay })))

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false
    return window.matchMedia(query).matches
  })

  useEffect(() => {
    const media = window.matchMedia(query)
    const onChange = (): void => setMatches(media.matches)
    onChange()
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [query])

  return matches
}

function getActiveTabSnapshot() {
  return selectActiveTab(useBrowserStore.getState())
}

function dispatchPdfCommand(type: string, tabId?: ID): boolean {
  const active = getActiveTabSnapshot()
  if (!active || !isPdfViewerUrl(active.url)) return false
  if (tabId && active.id !== tabId) return false
  window.dispatchEvent(new CustomEvent('vast-pdf-command', { detail: { type } }))
  return true
}

function matchesShortcut(event: KeyboardEvent, shortcut: string): boolean {
  const parts = parseShortcut(shortcut)
  if (!parts) return false
  if (parts.ctrlOrMeta !== (event.ctrlKey || event.metaKey)) return false
  if (parts.shift !== event.shiftKey && !(parts.key === '+' && !parts.shift && event.shiftKey)) return false
  if (parts.alt !== event.altKey) return false
  const eventKey = normalizeShortcutKey(event.key)
  return parts.key === eventKey || (parts.key === '+' && (eventKey === '=' || eventKey === '+'))
}

function normalizeDetachedTabPayload(input: unknown): DetachedTabPayload | null {
  if (!input || typeof input !== 'object') return null
  const payload = input as Partial<DetachedTabPayload>
  if (typeof payload.url !== 'string' || !isSafeLoadUrl(payload.url)) return null
  return {
    url: payload.url,
    title: typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : undefined,
    favicon: typeof payload.favicon === 'string' && payload.favicon.trim() ? payload.favicon.trim() : undefined,
    muted: typeof payload.muted === 'boolean' ? payload.muted : undefined,
    zoom: typeof payload.zoom === 'number' && Number.isFinite(payload.zoom)
      ? Math.min(5, Math.max(0.25, payload.zoom))
      : undefined,
    sourceTabId: typeof payload.sourceTabId === 'string' && payload.sourceTabId.trim() ? payload.sourceTabId.trim() : undefined,
    sourceWorkspaceId: typeof payload.sourceWorkspaceId === 'string' && payload.sourceWorkspaceId.trim() ? payload.sourceWorkspaceId.trim() : undefined,
    sourceGroupId: typeof payload.sourceGroupId === 'string' && payload.sourceGroupId.trim() ? payload.sourceGroupId.trim() : undefined
  }
}

function parseDetachedStartupTab(search: string): DetachedTabPayload | null {
  const raw = new URLSearchParams(search).get('vastDetachedTab')
  if (!raw) return null
  try {
    return normalizeDetachedTabPayload(JSON.parse(raw))
  } catch {
    return null
  }
}

function buildDetachedTabData(data: PersistedData, detachedTab: DetachedTabPayload): PersistedData {
  const now = Date.now()
  const workspaceId = 'workspace-detached'
  const groupId = 'group-detached'
  const tabId = 'tab-detached'
  const isInternal = isInternalUrl(detachedTab.url)

  return {
    ...data,
    activeWorkspaceId: workspaceId,
    activeSidePanel: data.activeSidePanel,
    sidePanelOpen: false,
    focusMode: false,
    splitView: { enabled: false },
    workspaces: [
      {
        id: workspaceId,
        name: 'Detached',
        icon: 'Sparkles',
        color: data.settings.accentColor,
        order: 0,
        activeTabId: tabId,
        historyPolicy: { mode: 'off' },
        createdAt: now,
        updatedAt: now
      }
    ],
    tabGroups: [
      {
        id: groupId,
        workspaceId,
        name: 'Window',
        color: data.settings.accentColor,
        collapsed: false,
        order: 0
      }
    ],
    tabs: [
      {
        id: tabId,
        workspaceId,
        groupId,
        title: detachedTab.title || titleFromUrl(detachedTab.url),
        url: detachedTab.url,
        displayUrl: displayUrl(detachedTab.url),
        favicon: detachedTab.favicon,
        pinned: false,
        muted: detachedTab.muted,
        status: isInternal ? 'idle' : 'loading',
        lifecycle: 'active',
        progress: isInternal ? 0 : 0.12,
        canGoBack: false,
        canGoForward: false,
        zoom: detachedTab.zoom ?? 1,
        lastAccessedAt: now,
        createdAt: now
      }
    ],
    history: [],
    recentlyClosedTabs: [],
    sessionSnapshots: [],
    settings: {
      ...data.settings,
      startupBehavior: 'restore',
      restorePreviousSession: true
    }
  }
}

export function App(): JSX.Element {
  const stageRef = useRef<BrowserStageHandle | null>(null)
  const automationRunRef = useRef<{ macroId: ID; cancelled: boolean; startedAt: number } | null>(null)
  const shellRef = useRef<HTMLDivElement | null>(null)
  const detachedStartupTab = useMemo(() => parseDetachedStartupTab(window.location.search), [])
  const detachedWindow = Boolean(detachedStartupTab)
  const wheelZoomAccumulatorRef = useRef(0)
  const lastWheelZoomRef = useRef(0)
  const applyingSiteMemoryRef = useRef(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [sidebarManualOverride, setSidebarManualOverride] = useState(false)
  const [htmlFullscreenSession, setHtmlFullscreenSession] = useState<{ tabId: ID; webContentsId: number } | null>(null)
  const [windowFullscreen, setWindowFullscreen] = useState(false)
  const hydrated = useBrowserStore((state) => state.hydrated)
  const agenticUse = useBrowserStore((state) => state.agentRuntimeEnabled ?? state.settings.labs.agenticUse)
  useEffect(() => window.vast.agent.onEnabled((enabled) => useBrowserStore.setState({ agentRuntimeEnabled: enabled })), [])
  const focusMode = useBrowserStore((state) => state.focusMode)
  const accentColor = useBrowserStore((state) => state.settings.accentColor)
  const animations = useBrowserStore((state) => state.settings.animations)
  const motionPreference = useBrowserStore((state) => state.settings.motionLevel)
  const appearance = useBrowserStore((state) => state.settings.appearance)
  const extensionContributions = useExtensionContributions()
  const experimentalFeatures = useBrowserStore((state) => state.settings.advanced.experimentalFeatures)
  const requestedSettingLayoutMode = useBrowserStore((state) => state.settings.layoutMode)
  const sidePanelMode = useBrowserStore((state) => state.settings.sidePanel.mode)
  const tabLayout = useBrowserStore((state) => state.settings.tabLayout)
  const theme = useBrowserStore((state) => state.settings.theme)
  const activeTabUrl = useBrowserStore((state) => selectActiveTab(state)?.url ?? '')
  const activeTabId = useBrowserStore((state) => selectActiveTab(state)?.id)
  const sidePanelOpen = useBrowserStore((state) => state.sidePanelOpen)
  const commandPaletteOpen = useBrowserStore((state) => state.commandPaletteOpen)
  const smartUnloadOpen = useBrowserStore((state) => state.smartUnloadOpen)
  const settingsOpen = useBrowserStore((state) => state.settingsOpen)
  const requestedLayoutMode = requestedSettingLayoutMode ?? (tabLayout === 'compact' ? 'horizontal' : 'vertical')
  const layoutMode = resolveLayoutMode(requestedLayoutMode, experimentalFeatures)
  const systemPrefersLight = useMediaQuery('(prefers-color-scheme: light)')
  const systemPrefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)')
  const narrowSidePanel = useMediaQuery('(max-width: 1300px)')
  const autoCollapseSidebar = useMediaQuery('(max-width: 1150px)')
  useEffect(() => {
    if (!autoCollapseSidebar) setSidebarManualOverride(false)
  }, [autoCollapseSidebar])
  const constrainedGraphics = useMemo(() => {
    const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
    return navigator.hardwareConcurrency <= 4 || (typeof memory === 'number' && memory <= 4)
  }, [])
  const motionLevel = resolveMotionLevel({ animations, preference: motionPreference, reducedMotion: systemPrefersReducedMotion, constrainedGraphics })
  // Set while rendering so every surface's layout effects in this commit
  // already see the level; the attribute drives the CSS motion tokens,
  // including for menus portaled outside .app-shell.
  setMotionLevel(motionLevel)
  useLayoutEffect(() => {
    document.documentElement.dataset.vastMotion = motionLevel
  }, [motionLevel])
  const resolvedTheme = theme === 'system' ? (systemPrefersLight ? 'light' : 'dark') : theme
  const sidebarPinned = sidePanelMode === 'overlay' || (sidePanelMode === 'auto' && narrowSidePanel)
  const browserChromeHidden = windowFullscreen || Boolean(htmlFullscreenSession)
  const showSidebar = !focusMode && !browserChromeHidden && layoutMode === 'vertical'
  const showHorizontalChrome = !focusMode && !browserChromeHidden && layoutMode === 'horizontal'
  const showPuristChrome = !focusMode && !browserChromeHidden && layoutMode === 'purist'
  // Overlays stay mounted, inert, only while their exit motion plays.
  const sidePanelPresence = usePresence(!focusMode && !browserChromeHidden && sidePanelOpen)
  const commandPalettePresence = usePresence(!htmlFullscreenSession && commandPaletteOpen)
  const smartUnloadPresence = usePresence(!htmlFullscreenSession && smartUnloadOpen)
  const settingsPresence = usePresence(!htmlFullscreenSession && settingsOpen)
  const activeTabIsNewTab = activeTabUrl === INTERNAL_NEW_TAB_URL
  const visualStyle = useMemo(() => {
    const tokens = extensionContributions.theme?.tokens
    const { accentColor: extensionAccent, ...appearanceOverlay } = tokens ?? {}
    return appearanceStyle({ appearance: { ...appearance, ...appearanceOverlay, cornerRadius: appearance.cornerRadius }, accentColor: extensionAccent ?? accentColor })
  }, [accentColor, appearance, extensionContributions.theme])
  const visualRadius = String(visualStyle['--vast-radius-base' as keyof CSSProperties])
  const visualAccent = String(visualStyle['--vast-accent' as keyof CSSProperties])
  useEffect(() => {
    let active = true
    void window.vast.app.window.state().then((state) => {
      if (active) setWindowFullscreen(state.fullscreen)
    }).catch(() => undefined)
    const unsubscribe = window.vast.app.window.onStateChanged((state) => setWindowFullscreen(state.fullscreen))
    return () => {
      active = false
      unsubscribe()
    }
  }, [])
  useEffect(() => {
    if (!hydrated) return
    document.documentElement.style.setProperty('--vast-radius-base', visualRadius)
    // Portaled menus and popovers render outside .app-shell.
    document.documentElement.style.setProperty('--vast-accent', visualAccent)
  }, [visualRadius, visualAccent, hydrated])
  // Floating surfaces portaled to <body> need the theme and Transparency/Frost too.
  const floatOpacity = String(visualStyle['--vast-float-opacity' as keyof CSSProperties])
  const floatAlpha = String(visualStyle['--vast-float-alpha' as keyof CSSProperties])
  const floatFilter = String(visualStyle['--vast-float-filter' as keyof CSSProperties])
  useEffect(() => {
    if (!hydrated) return
    const root = document.documentElement
    root.dataset.vastTheme = resolvedTheme
    root.style.setProperty('--vast-float-opacity', floatOpacity)
    root.style.setProperty('--vast-float-alpha', floatAlpha)
    root.style.setProperty('--vast-float-filter', floatFilter)
    if (constrainedGraphics) root.dataset.vastLowEffects = ''
    else delete root.dataset.vastLowEffects
  }, [constrainedGraphics, floatAlpha, floatFilter, floatOpacity, hydrated, resolvedTheme])
  useEffect(() => {
    if (!hydrated) return undefined
    const handle = window.requestIdleCallback(() => {
      // A failed preload is retried by the regular lazy load on first open.
      void settingsModal.preload().catch(() => undefined)
      void sidePanel.preload().catch(() => undefined)
    }, { timeout: 4_000 })
    return () => window.cancelIdleCallback(handle)
  }, [hydrated])
  const [toasts, setToasts] = useState<Array<UiNotificationPayload & { createdAt: number }>>([])
  const [uiPromptQueue, setUiPromptQueue] = useState<UiPromptPayload[]>([])
  const toastTimersRef = useRef<Record<string, number>>({})
  const downloadStateRef = useRef(new Map<string, DownloadItem['state']>())
  const autosaveTimerRef = useRef<number | undefined>(undefined)
  const pushToastRef = useRef<(notification: Omit<UiNotificationPayload, 'id'> & { id?: string }) => void>(() => undefined)

  pushToastRef.current = (notification): void => {
    const id = notification.id ?? crypto.randomUUID()
    const durationMs =
      notification.durationMs ??
      (notification.tone === 'error' ? 12_000 : notification.tone === 'warning' ? 9_000 : 4_800)

    window.clearTimeout(toastTimersRef.current[id])
    delete toastTimersRef.current[id]
    if (shouldAutoDismissNotification(durationMs)) {
      toastTimersRef.current[id] = window.setTimeout(() => {
        window.clearTimeout(toastTimersRef.current[id])
        delete toastTimersRef.current[id]
        startTransition(() => setToasts((current) => current.filter((toast) => toast.id !== id)))
      }, durationMs)
    }

    startTransition(() =>
      setToasts((current) => [
        {
          ...notification,
          id,
          durationMs,
          createdAt: Date.now()
        },
        ...current.filter((toast) => toast.id !== id)
      ].slice(0, 6))
    )
  }

  // Stable, and a no-op when the toast is not shown: every successful save
  // dismisses the autosave-failure toast, and the save callbacks below depend
  // on this. A new identity per render re-ran the autosave effect, whose
  // cleanup saves, which re-rendered: a save/render loop at idle (1.1.0).
  const dismissToast = useCallback((id: string): void => {
    window.clearTimeout(toastTimersRef.current[id])
    delete toastTimersRef.current[id]
    startTransition(() => setToasts((current) => current.some((toast) => toast.id === id) ? current.filter((toast) => toast.id !== id) : current))
  }, [])
  const dismissToastRef = useRef(dismissToast)
  dismissToastRef.current = dismissToast

  // Toasts requested by feature code (see lib/history-actions). Their actions
  // close the toast once they run.
  useEffect(() => {
    const onToast = (event: Event): void => {
      const request = (event as CustomEvent<Omit<UiNotificationPayload, 'id'> & { id?: string }>).detail
      if (!request) return
      const id = request.id ?? crypto.randomUUID()
      pushToastRef.current({
        ...request,
        id,
        actions: request.actions?.map((item) => ({
          label: item.label,
          action: () => {
            dismissToastRef.current(id)
            item.action()
          }
        }))
      })
    }
    window.addEventListener('vast:toast', onToast)
    return () => window.removeEventListener('vast:toast', onToast)
  }, [])

  // Site search keywords from Settings, for the omnibox resolver.
  const customSearchEngines = useBrowserStore((state) => state.settings.customSearchEngines)
  useEffect(() => setCustomSearchEngines(customSearchEngines ?? []), [customSearchEngines])

  // Folders behind local tabs, so they show their file:// URL.
  useEffect(() => {
    void window.vast.files.roots().then((result) => {
      if (result.ok) rememberLocalFileRoots(result.roots)
    }).catch(() => undefined)
    return window.vast.files.onRootGranted(({ token, rootFileUrl }) => rememberLocalFileRoots({ [token]: rootFileUrl }))
  }, [])

  const persistProfile = useCallback((reason: string): void => {
    const failureToastId = 'storage-autosave-failed'
    void flushProfile().then((result) => {
      if (!result.ok) throw new Error(result.error ?? 'Storage save failed.')
      dismissToast(failureToastId)
    }).catch((error) => {
      console.error('[storage] Save failed during ' + reason + ':', error)
      pushToastRef.current({
        id: failureToastId,
        tone: 'error',
        title: 'Vast could not save changes',
        message: 'Your latest browser changes are still in memory. Retry the save before closing Vast.',
        detail: error instanceof Error ? error.message : String(error),
        durationMs: 0,
        actions: [{
          label: 'Retry',
          action: () => { dismissToast(failureToastId); persistProfile('retry') }
        }]
      })
    })
  }, [dismissToast])

  const flushPendingSave = useCallback((reason = 'debounce'): void => {
    if (detachedWindow || !useBrowserStore.getState().hydrated) return
    window.clearTimeout(autosaveTimerRef.current)
    autosaveTimerRef.current = undefined
    persistProfile(reason)
  }, [detachedWindow, persistProfile])

  const syncDetachedFinalTab = useCallback(
    (reason = 'beforeunload'): void => {
      if (!detachedWindow || !detachedStartupTab?.sourceTabId || !detachedStartupTab.sourceWorkspaceId) return
      const active = selectActiveTab(useBrowserStore.getState())
      if (!active) return
      void window.vast.browser.syncDetachedTab({
        url: active.url,
        title: active.title,
        favicon: active.favicon,
        muted: active.muted,
        zoom: active.zoom,
        sourceTabId: detachedStartupTab.sourceTabId,
        sourceWorkspaceId: detachedStartupTab.sourceWorkspaceId,
        sourceGroupId: detachedStartupTab.sourceGroupId
      }).catch((error) => console.warn(`[storage] Detached tab sync failed during ${reason}:`, error))
    },
    [detachedStartupTab, detachedWindow]
  )

  useEffect(() =>
    window.vast.browser.onPrepareClose(async (requestId) => {
      try {
        window.clearTimeout(autosaveTimerRef.current)
        autosaveTimerRef.current = undefined

        if (detachedWindow) {
          const active = selectActiveTab(useBrowserStore.getState())
          if (active && detachedStartupTab?.sourceTabId && detachedStartupTab.sourceWorkspaceId) {
            const result = await window.vast.browser.syncDetachedTab({
              url: active.url,
              title: active.title,
              favicon: active.favicon,
              muted: active.muted,
              zoom: active.zoom,
              sourceTabId: detachedStartupTab.sourceTabId,
              sourceWorkspaceId: detachedStartupTab.sourceWorkspaceId,
              sourceGroupId: detachedStartupTab.sourceGroupId
            })
            if (!result.ok) throw new Error(result.error ?? 'Detached tab synchronization failed.')
          }
        } else {
          const state = useBrowserStore.getState()
          if (state.hydrated) {
            const result = await flushProfile()
            if (!result.ok) throw new Error(result.error ?? 'Final storage flush failed.')
          }
        }
        void window.vast.browser.closeReady(requestId, { ok: true }).catch(() => undefined)
      } catch (error) {
        void window.vast.browser.closeReady(requestId, {
          ok: false,
          error: error instanceof Error ? error.message : String(error)
        }).catch(() => undefined)
      }
    }),
    [detachedStartupTab, detachedWindow]
  )

  const resolveUiPrompt = (prompt: UiPromptPayload, actionId: string, value?: string): void => {
    startTransition(() => setUiPromptQueue((queue) => queue.filter((item) => item.id !== prompt.id)))
    void window.vast.ui.resolvePrompt(prompt.id, actionId, value).catch((error) => {
      console.warn('[ui] Failed to resolve prompt:', error)
    })
  }


  useEffect(
    () => () => {
      for (const timer of Object.values(toastTimersRef.current)) {
        window.clearTimeout(timer)
      }
      toastTimersRef.current = {}
    },
    []
  )

  useEffect(
    () => window.vast.browser.onExtensionCompatibilityTabCommand((command) => {
      const tabId = stageRef.current?.getTabIdForWebContents(command.webContentsId)
      if (!tabId) return
      const state = useBrowserStore.getState()
      if (command.action === 'select') state.activateTab(tabId)
      else state.closeTab(tabId)
    }),
    []
  )

  useEffect(
    () =>
      window.vast.browser.onDetachedTabReattach((input) => {
        const payload = normalizeDetachedTabPayload(input)
        if (!payload) return
        const state = useBrowserStore.getState()
        const sourceWorkspace = payload.sourceWorkspaceId
          ? state.workspaces.find((workspace) => workspace.id === payload.sourceWorkspaceId && !workspace.isPrivate)
          : undefined
        const workspaceId = sourceWorkspace?.id ?? state.activeWorkspaceId
        const groupId = payload.sourceGroupId && state.tabGroups.some((group) => group.id === payload.sourceGroupId && group.workspaceId === workspaceId)
          ? payload.sourceGroupId
          : undefined
        const routedUrl = payload.url
        const tab = state.createTab({
          url: routedUrl,
          title: payload.title || titleFromUrl(routedUrl),
          workspaceId,
          groupId,
          activate: true
        })
        state.updateTab(tab.id, {
          favicon: payload.favicon,
          muted: payload.muted,
          zoom: payload.zoom ?? tab.zoom
        })
      }),
    []
  )

  useEffect(() => {
    let cancelled = false
    let deferredFrame = 0
    // Both requests leave together; the status is only needed once data arrives.
    const cwsNavigationStatus = window.vast.app.cwsNavigationStatus().catch(() => ({ enabled: false }))
    const startupProfile = detachedWindow ? loadProfile(true, true) : loadProfile(true)
    void startupProfile.then(async (data) => {
        if (cancelled) return
        const cwsNavigation = await cwsNavigationStatus
        if (cancelled) return
        configureChromeWebStoreNavigation(cwsNavigation.enabled)
        const startupData = detachedStartupTab ? buildDetachedTabData(data, detachedStartupTab) : data
        const startupLayout = resolveLayoutMode(
          startupData.settings.layoutMode ?? (startupData.settings.tabLayout === 'compact' ? 'horizontal' : 'vertical'),
          startupData.settings.advanced.experimentalFeatures
        )
        if (startupLayout === 'purist') await loadPuristChrome()
        if (cancelled) return
        useBrowserStore.getState().hydrate(startupData)
        deferredFrame = window.requestAnimationFrame(() => {
          deferredFrame = window.requestAnimationFrame(() => {
            if (!cancelled) void loadDeferredProfile().catch((error) => console.warn('[storage] Deferred profile load failed:', error))
          })
        })
      })
      .catch((error) => setLoadError(error instanceof Error ? error.message : String(error)))
    return () => {
      cancelled = true
      window.cancelAnimationFrame(deferredFrame)
    }
  }, [detachedStartupTab, detachedWindow])
  // The main process holds the primary window hidden until the renderer reports a
  // hydrated, painted browser UI (or the storage error screen) via this signal.
  const uiReadySentRef = useRef(false)
  useEffect(() => {
    if (uiReadySentRef.current) return
    if (!hydrated && !loadError) return
    uiReadySentRef.current = true
    const frame = window.requestAnimationFrame(() => window.vast.app.uiReady())
    return () => window.cancelAnimationFrame(frame)
  }, [hydrated, loadError])

  useEffect(() => {
    if (detachedWindow) return undefined
    const unsubscribe = useBrowserStore.subscribe((state, previous) => {
      if (!state.hydrated) return
      if (!hasPersistedStateChanged(state, previous)) return
      if (autosaveTimerRef.current !== undefined) return
      autosaveTimerRef.current = window.setTimeout(() => flushPendingSave('debounce'), 900)
    })

    const pagehide = (): void => flushPendingSave('pagehide')
    const visibilitychange = (): void => {
      if (document.visibilityState === 'hidden') flushPendingSave('visibilitychange')
    }
    const persistNavigation = (): void => {
      if (autosaveTimerRef.current !== undefined) return
      autosaveTimerRef.current = window.setTimeout(() => flushPendingSave('navigation'), 900)
    }

    window.addEventListener('pagehide', pagehide)
    window.addEventListener('vast:persist-navigation', persistNavigation)
    document.addEventListener('visibilitychange', visibilitychange)

    return () => {
      window.clearTimeout(autosaveTimerRef.current)
      flushPendingSave('effect-cleanup')
      window.removeEventListener('pagehide', pagehide)
      window.removeEventListener('vast:persist-navigation', persistNavigation)
      document.removeEventListener('visibilitychange', visibilitychange)
      unsubscribe()
    }
  }, [detachedWindow, flushPendingSave])

  useEffect(() => {
    if (!detachedWindow) return undefined

    const pagehide = (): void => syncDetachedFinalTab('pagehide')
    const visibilitychange = (): void => {
      if (document.visibilityState === 'hidden') syncDetachedFinalTab('visibilitychange')
    }

    window.addEventListener('pagehide', pagehide)
    document.addEventListener('visibilitychange', visibilitychange)

    return () => {
      syncDetachedFinalTab('effect-cleanup')
      window.removeEventListener('pagehide', pagehide)
      document.removeEventListener('visibilitychange', visibilitychange)
    }
  }, [detachedWindow, syncDetachedFinalTab])

  useEffect(() => {
    if (!hydrated) return
    let disposed = false
    // Subscribe before requesting a snapshot; newer live events win during recovery.
    const changed = new Set<string>()
    const unsubscribe = window.vast.downloads.onChanged((item) => changed.add(item.id))
    void window.vast.downloads.listCurrent().then((items) => {
      if (disposed) return
      for (const item of items) {
        if (changed.has(item.id)) continue
        downloadStateRef.current.set(item.id, item.state)
        useBrowserStore.getState().updateDownload(item)
      }
    }).catch((error) => console.warn('[downloads] Could not recover downloads:', error))
      .finally(() => { unsubscribe(); changed.clear() })
    return () => { disposed = true; unsubscribe() }
  }, [hydrated])

  useEffect(() => {
    const unsubscribeDownloads = window.vast.downloads.onChanged((item) => {
      useBrowserStore.getState().updateDownload(item)
      const previousState = downloadStateRef.current.get(item.id)
      downloadStateRef.current.set(item.id, item.state)

      if (!previousState) {
        if (item.state === 'completed') {
          pushToastRef.current({
            id: `download-complete-${item.id}`,
            tone: 'success',
            title: 'Download completed',
            message: item.filename,
            durationMs: 5_800
          })
        } else if (item.state === 'interrupted') {
          pushToastRef.current({
            id: `download-interrupted-${item.id}`,
            tone: 'error',
            title: 'Download interrupted',
            message: item.filename
          })
        } else if (item.state === 'cancelled') {
          pushToastRef.current({
            id: `download-cancelled-${item.id}`,
            tone: 'warning',
            title: 'Download cancelled',
            message: item.filename
          })
        }
        return
      }

      if (previousState === item.state) return
      if (item.state === 'completed') {
        pushToastRef.current({
          id: `download-complete-${item.id}`,
          tone: 'success',
          title: 'Download completed',
          message: item.filename,
          durationMs: 5_800
        })
      } else if (item.state === 'interrupted') {
        pushToastRef.current({
          id: `download-interrupted-${item.id}`,
          tone: 'error',
          title: 'Download interrupted',
          message: item.filename
        })
      } else if (item.state === 'cancelled') {
        pushToastRef.current({
          id: `download-cancelled-${item.id}`,
          tone: 'warning',
          title: 'Download cancelled',
          message: item.filename
        })
      }
    })

    const unsubscribeNotifications = window.vast.ui.onNotification((notification) => {
      pushToastRef.current(notification)
    })

    const unsubscribePrompts = window.vast.ui.onPrompt((prompt) => {
      const enqueue = () => setUiPromptQueue((queue) =>
        queue.some((item) => item.id === prompt.id) ? queue : [...queue, prompt])
      if (prompt.requiresExplicitAction) enqueue()
      else startTransition(enqueue)
    })
    // "Leave site?" was answered for a tab: repeat what was held, or show the
    // page's real URL again after Stay.
    const unsubscribeUnloadDecisions = window.vast.browser.onUnloadDecision(({ webContentsId, leave, pendingUrl }) => {
      const webview = [...document.querySelectorAll('webview')].find((element) => {
        try {
          return (element as Electron.WebviewTag).getWebContentsId() === webContentsId
        } catch {
          return false
        }
      }) as Electron.WebviewTag | undefined
      const replay = takeUnloadIntent(webContentsId)
      if (!webview) return
      if (leave) {
        if (replay) replay()
        else if (pendingUrl) void webview.loadURL(pendingUrl).catch(() => undefined)
        return
      }
      const state = useBrowserStore.getState()
      const tab = state.tabs.find((item) => item.id === webview.dataset.tabId)
      try {
        const url = webview.getURL()
        if (tab && url && tab.url !== url) state.updateTab(tab.id, { url, displayUrl: url, status: 'idle', progress: 0 })
      } catch {
        // The guest is gone.
      }
    })
    // Main withdrew a prompt (the tab navigated or closed, or it timed out).
    const unsubscribePromptCancels = window.vast.ui.onPromptCancelled((promptId) => {
      startTransition(() => setUiPromptQueue((queue) => queue.filter((item) => item.id !== promptId)))
    })

    const unsubscribeSitePermissions = window.vast.storage.onSitePermissionsChanged((sitePermissions) => {
      useBrowserStore.getState().updateSettings({ security: { sitePermissions } })
    })
    const unsubscribeHistoryPolicy = window.vast.storage.onWorkspaceHistoryPolicyChanged((workspaceId, policy) => {
      useBrowserStore.getState().syncWorkspaceHistoryPolicy(workspaceId, policy)
    })

    const unsubscribeExternalProtocols = window.vast.browser.onExternalProtocolRequest((request) => {
      const toastId = `external-app-${request.id}`
      const source = request.sourceOrigin
        ? (() => {
            try {
              return new URL(request.sourceOrigin).hostname
            } catch {
              return request.sourceOrigin
            }
          })()
        : 'This page'
      const resolve = (allow: boolean): void => {
        dismissToast(toastId)
        void window.vast.browser.resolveExternalProtocolRequest(request.id, allow).then((result) => {
          if (!result.ok) {
            pushToastRef.current({
              tone: 'error',
              title: allow ? 'Could not open app' : 'Request expired',
              message: result.error ?? 'The external app request is no longer available.'
            })
          }
        })
      }
      pushToastRef.current({
        id: toastId,
        tone: 'info',
        title: `Open ${request.scheme} app?`,
        message: `${source} wants to open an application on this device.`,
        detail: 'Vast will open it only after this one-time approval.',
        durationMs: 0,
        actions: [
          { label: 'Open app', action: () => resolve(true) },
          { label: 'Block', action: () => resolve(false) }
        ]
      })
    })

    const unsubscribeHtmlFullscreen = window.vast.browser.onHtmlFullscreenState((state) => {
      if (!state.active) {
        setHtmlFullscreenSession((current) => current?.webContentsId === state.webContentsId ? null : current)
        return
      }
      const apply = (): void => {
        const tabId = stageRef.current?.getTabIdForWebContents(state.webContentsId)
        if (tabId) setHtmlFullscreenSession({ tabId, webContentsId: state.webContentsId })
      }
      apply()
      window.setTimeout(apply, 0)
    })

    let receivedUpdaterEvent = false
    const handleUpdaterEvent = (payload: import('../../shared/types').UpdaterEvent): void => {
      if (payload.event === 'ready') {
        pushToastRef.current({
          id: 'vast-update-ready',
          tone: 'success',
          title: `Vast v${payload.version ?? ''} ready to install`,
          message: payload.message ?? (payload.autoInstallOnQuit
            ? 'The update will install after Vast closes.'
            : 'The update has been downloaded and is ready to install.'),
          durationMs: 0,
          actions: [
            {
              label: payload.restartOnInstall ? 'Restart and update' : 'Close and update',
              action: () => {
                void window.vast.updater.install().then((result) => {
                  if (result.ok) return
                  pushToastRef.current({
                    id: 'vast-update-install-error',
                    tone: 'error',
                    title: 'Update could not start',
                    message: result.error ?? 'Vast could not safely checkpoint browser sessions before restarting.'
                  })
                })
              }
            }
          ]
        })
      } else if (payload.event === 'error') {
        pushToastRef.current({
          id: 'vast-update-error',
          tone: 'error',
          title: 'Update could not finish',
          message: payload.message ?? 'Vast will retry the background update.',
          durationMs: 8_000
        })
      } else if (payload.event === 'update-available') {
        pushToastRef.current({
          id: 'vast-update-available',
          tone: 'info',
          title: `Update available — v${payload.version ?? ''}`,
          message: payload.autoDownload ? 'Vast is downloading the new version in the background.' : 'Automatic downloads are disabled for this session.',
          durationMs: 8_000
        })
      }
    }
    const unsubscribeUpdater = window.vast.updater.onEvent((payload) => {
      receivedUpdaterEvent = true
      handleUpdaterEvent(payload)
    })
    let updaterMounted = true
    void window.vast.updater.status().then((status) => {
      if (updaterMounted && !receivedUpdaterEvent && status.lastEvent) handleUpdaterEvent(status.lastEvent)
    }).catch(() => undefined)

    return () => {
      unsubscribeDownloads()
      unsubscribeNotifications()
      unsubscribePrompts()
      unsubscribePromptCancels()
      unsubscribeUnloadDecisions()
      unsubscribeSitePermissions()
      unsubscribeHistoryPolicy()
      unsubscribeExternalProtocols()
      unsubscribeHtmlFullscreen()
      updaterMounted = false
      unsubscribeUpdater()
    }
  }, [])

  useEffect(() => {
    // The preload buffers external launches until hydration can no longer
    // overwrite the tabs they open, including links queued during an update.
    if (!hydrated) return
    return window.vast.browser.onOpenTabRequest((request) => {
      handleBrowserTabOpenRequest(request, {
        getTabIdForWebContents: (webContentsId) => stageRef.current?.getTabIdForWebContents(webContentsId),
        getTabModel: () => useBrowserStore.getState(),
        isSafeUrl: isSafeLoadUrl,
        routeUrl: routeTopLevelNavigationUrl,
        titleForUrl: titleFromUrl
      })
    })
  }, [hydrated])

  const runtime = useMemo<BrowserRuntime>(() => {
    const activeWebview = (): Electron.WebviewTag | undefined => {
      const active = getActiveTabSnapshot()
      return active ? stageRef.current?.getWebview(active.id) : undefined
    }

    const rememberTabSite = (
      tabId: ID,
      patch: Parameters<ReturnType<typeof useBrowserStore.getState>['upsertSiteMemory']>[1]
    ): void => {
      const state = useBrowserStore.getState()
      const tab = state.tabs.find((item) => item.id === tabId)
      const site = tab ? webOriginFor(tab.url) : undefined
      if (!site) return
      state.upsertSiteMemory(site.origin, { hostname: site.hostname, ...patch })
    }


    const effectiveActiveUrl = (tab: { url: string }): string => getEffectiveTabUrl(tab.url)

    // Local files open through main, which grants the folder (Chrome's file://).
    const localOpenPersistent = (): boolean => {
      const workspace = selectActiveWorkspace(useBrowserStore.getState())
      return !workspace || resolveWorkspaceIdentity(workspace).sessionMode !== 'ephemeral'
    }
    const openLocalTargets = (result: LocalOpenResult, currentTabId?: ID): void => {
      const state = useBrowserStore.getState()
      if (!result.ok && result.error) {
        pushToastRef.current({ tone: 'error', title: 'File could not be opened', message: result.error })
        return
      }
      const roots: Record<string, string> = {}
      for (const target of result.targets) if (target.token && target.rootFileUrl) roots[target.token] = target.rootFileUrl
      rememberLocalFileRoots(roots)
      const workspace = selectActiveWorkspace(state)
      result.targets.forEach((target, index) => {
        if (index === 0 && currentTabId) {
          state.navigateTab(currentTabId, target.url)
          window.dispatchEvent(new Event('vast:persist-navigation'))
        } else {
          state.createTab({ url: target.url, title: displayUrl(target.url), workspaceId: workspace?.id, activate: index === 0 })
        }
      })
    }
    const openLocalInputs = (inputs: string[], currentTabId?: ID): void => {
      void window.vast.files.open(inputs, localOpenPersistent()).then((result) => openLocalTargets(result, currentTabId))
    }

    const navigateTabTo = (tabId: ID, input: string): void => {
      const state = useBrowserStore.getState()
      const resolvedUrl = resolveAddressInput(input, state.settings.defaultSearchEngine)
      if (/^file:/i.test(resolvedUrl)) {
        openLocalInputs([resolvedUrl], tabId)
        return
      }
      if (!isSafeLoadUrl(resolvedUrl)) return
      state.navigateTab(tabId, resolvedUrl)
      window.dispatchEvent(new Event('vast:persist-navigation'))
    }

    const openUrlInNewTab = (input: string, activate = true): void => {
      const state = useBrowserStore.getState()
      const workspace = selectActiveWorkspace(state)
      const resolvedUrl = resolveAddressInput(input, state.settings.defaultSearchEngine)
      if (/^file:/i.test(resolvedUrl)) {
        openLocalInputs([resolvedUrl])
        return
      }
      if (!isSafeLoadUrl(resolvedUrl)) return
      state.createTab({
        url: resolvedUrl,
        title: isInternalUrl(resolvedUrl) ? titleFromUrl(resolvedUrl) : resolvedUrl,
        workspaceId: workspace?.id,
        activate
      })
    }

    const setTabZoom = (tabId: ID, zoom: number): void => {
      useBrowserStore.getState().updateTab(tabId, { zoom })
      try {
        stageRef.current?.getWebview(tabId)?.setZoomFactor(zoom)
      } catch (error) {
        console.warn('[webview] Zoom will apply after dom-ready:', error)
      }
      rememberTabSite(tabId, { zoom })
    }

    const adjustZoom = (direction: 1 | -1, tabId?: ID): void => {
      const state = useBrowserStore.getState()
      const tab = tabId ? state.tabs.find((item) => item.id === tabId) : selectActiveTab(state)
      if (!tab) return
      if (isPdfViewerUrl(tab.url) && dispatchPdfCommand(direction === 1 ? 'zoom-in' : 'zoom-out', tab.id)) return
      const zoom = clamp(Number((tab.zoom + direction * 0.1).toFixed(2)), 0.3, 3)
      setTabZoom(tab.id, zoom)
    }

    const createNoteForActive = (quote?: string): void => {
      const state = useBrowserStore.getState()
      const active = selectActiveTab(state)
      const workspace = selectActiveWorkspace(state)
      const title = quote ? `Quote from ${active?.title ?? 'page'}` : active ? `Note for ${active.title}` : 'New note'
      const activeUrl = active ? effectiveActiveUrl(active) : undefined
      state.addNote({
        title,
        body: quote ? `> ${quote.replace(/\n/g, '\n> ')}\n\nSource: ${activeUrl ?? 'Vast'}` : '',
        url: activeUrl && !isInternalUrl(activeUrl) ? activeUrl : undefined,
        workspaceId: workspace?.id
      })
      state.setActiveSidePanel('notes')
    }

    const executeMacroAction = async (action: MacroAction): Promise<void> => {
      const state = useBrowserStore.getState()
      if (action.type === 'open-url-current' && action.url) {
        const active = selectActiveTab(state)
        if (active) navigateTabTo(active.id, action.url)
        else openUrlInNewTab(action.url)
      } else if (action.type === 'open-url-new-tab' && action.url) {
        openUrlInNewTab(action.url)
      } else if (action.type === 'open-multiple-urls') {
        for (const url of action.urls ?? []) openUrlInNewTab(url, false)
      } else if (action.type === 'open-internal-page' && action.internalUrl) {
        openUrlInNewTab(action.internalUrl)
      } else if (action.type === 'switch-workspace' && action.workspaceId) {
        state.setActiveWorkspace(action.workspaceId)
      } else if (action.type === 'create-workspace') {
        state.createWorkspace(action.workspaceName || 'Automation workspace', state.settings.accentColor, false)
      } else if (action.type === 'create-note') {
        state.addNote({
          title: action.noteTitle || 'Automation note',
          body: action.noteBody || '',
          workspaceId: selectActiveWorkspace(state)?.id
        })
      } else if (action.type === 'append-note') {
        const note = state.notes.find((item) => item.id === action.noteId)
        if (note) state.updateNote(note.id, { body: `${note.body}${note.body ? '\n\n' : ''}${action.noteBody ?? ''}` })
      } else if (action.type === 'open-side-panel' && action.sidePanelView) {
        state.setActiveSidePanel(action.sidePanelView)
      } else if (action.type === 'save-reading-list') {
        const active = selectActiveTab(state)
        const activeUrl = active ? effectiveActiveUrl(active) : undefined
        if (active && activeUrl && !isInternalUrl(activeUrl)) {
          state.addReadingListItem({ title: active.title, url: activeUrl, favicon: active.favicon, workspaceId: active.workspaceId })
        }
      } else if (action.type === 'save-session-snapshot') {
        state.addSessionSnapshot()
      } else if (action.type === 'close-duplicate-tabs') {
        const seen = new Set<string>()
        const duplicates = state.tabs.filter((tab) => {
          if (seen.has(tab.url)) return true
          seen.add(tab.url)
          return false
        })
        if (duplicates.length > 0) state.openPromptDialog({
          title: 'Close duplicate tabs?',
          description: `${duplicates.length} duplicate tab${duplicates.length === 1 ? '' : 's'} will be closed.`,
          label: '',
          hideInput: true,
          allowEmpty: true,
          confirmLabel: 'Close duplicates',
          onConfirm: () => duplicates.forEach((tab) => useBrowserStore.getState().closeTab(tab.id))
        })
      } else if (action.type === 'hibernate-inactive-tabs') {
        const active = selectActiveTab(state)
        state.tabs.forEach((tab) => {
          if (isInactiveTabUnloadCandidate(tab, {
            activeTabId: active?.id,
            splitTabIds: state.splitView.enabled
              ? [state.splitView.primaryTabId, state.splitView.secondaryTabId].filter((id): id is ID => Boolean(id))
              : [],
            keepAwakeTabIds: state.keepAwakeTabIds,
            keepPinnedTabsAwake: state.settings.advanced.keepPinnedTabsAwake,
            internal: isInternalUrl(tab.url)
          })) {
            state.updateTab(tab.id, { lifecycle: 'sleeping' })
          }
        })
      } else if (action.type === 'toggle-focus-mode') {
        state.setFocusMode(!state.focusMode)
      } else if (action.type === 'run-command' && action.commandId === 'commandPalette') {
        state.setCommandPaletteOpen(true)
      }
    }

    return {
      focusAddress: () => window.dispatchEvent(new Event('vast-focus-address')),
      getActiveWebContentsId: () => {
        try {
          return activeWebview()?.getWebContentsId()
        } catch {
          return undefined
        }
      },
      navigateActive: (input) => {
        const state = useBrowserStore.getState()
        const active = selectActiveTab(state)
        if (!active) {
          openUrlInNewTab(input)
          return
        }
        navigateTabTo(active.id, input)
      },
      openUrlInNewTab,
      openIncognitoWindow: () => {
        const state = useBrowserStore.getState()
        const existing = state.workspaces.find((workspace) => workspace.isPrivate && workspace.name === 'Incognito')
        if (existing) {
          state.setActiveWorkspace(existing.id)
          state.createTab({ workspaceId: existing.id, url: INTERNAL_NEW_TAB_URL, activate: true })
          return
        }
        state.createWorkspace('Incognito', state.settings.accentColor, true)
      },
      goBack: () => {
        const active = getActiveTabSnapshot()
        const returnTo = active && isPdfViewerUrl(active.url) ? getPdfViewerReturnTo(active.url) : undefined
        if (active && returnTo) {
          useBrowserStore.getState().navigateTab(active.id, returnTo)
          return
        }
        const webview = activeWebview()
        if (webview?.canGoBack()) {
          noteUnloadIntent(webview, () => webview.goBack())
          webview.goBack()
        }
      },
      goForward: () => {
        const webview = activeWebview()
        if (webview?.canGoForward()) {
          noteUnloadIntent(webview, () => webview.goForward())
          webview.goForward()
        }
      },
      reload: () => {
        const active = getActiveTabSnapshot()
        if (!active) return
        if (isPdfViewerUrl(active.url)) {
          const sourceUrl = getPdfViewerSource(active.url)
          if (!sourceUrl) return
          useBrowserStore.getState().navigateTab(
            active.id,
            createPdfViewerUrl(sourceUrl, {
              returnTo: getPdfViewerReturnTo(active.url),
              reloadKey: String(Date.now()),
              resourceId: getPdfViewerResourceId(active.url)
            })
          )
          return
        }
        if (isInternalUrl(active.url)) {
          useBrowserStore.getState().updateTab(active.id, { status: 'idle', progress: 0, error: undefined })
          return
        }
        const webview = activeWebview()
        noteUnloadIntent(webview, () => webview?.reload())
        webview?.reload()
      },
      stop: () => activeWebview()?.stop(),
      // Ctrl/Cmd+Shift+R and Shift+F5: reload without the HTTP cache.
      hardReload: () => {
        const active = getActiveTabSnapshot()
        if (!active) return
        if (isPdfViewerUrl(active.url) || isInternalUrl(active.url)) {
          runtime.reload()
          return
        }
        const webview = activeWebview()
        noteUnloadIntent(webview, () => webview?.reloadIgnoringCache())
        webview?.reloadIgnoringCache()
      },
      openFileDialog: (mode) => {
        const active = getActiveTabSnapshot()
        // Chrome opens a picked file in the current tab when that tab is empty.
        const reuse = active && active.url === INTERNAL_NEW_TAB_URL ? active.id : undefined
        void window.vast.files.openDialog(mode, localOpenPersistent()).then((result) => {
          if (!result.canceled) openLocalTargets(result, reuse)
        })
      },
      openDroppedFiles: (files, currentTab) => {
        const active = getActiveTabSnapshot()
        void window.vast.files.openDropped(files, localOpenPersistent()).then((result) => openLocalTargets(result, currentTab ? active?.id : undefined))
      },
      // Ctrl/Cmd+U: the page's source in a new tab, as inert text.
      viewSource: () => {
        const active = getActiveTabSnapshot()
        const sourceUrl = active ? viewSourceUrlFor(active.url) : undefined
        if (!active || !sourceUrl) return
        const state = useBrowserStore.getState()
        state.createTab({ url: sourceUrl, title: `view-source:${displayUrl(active.url)}`, workspaceId: active.workspaceId, activate: true })
      },
      savePage: () => {
        const active = getActiveTabSnapshot()
        if (!active) return
        if (isPdfViewerUrl(active.url)) {
          dispatchPdfCommand('save', active.id)
          return
        }
        const webview = activeWebview()
        let webContentsId: number | undefined
        try {
          webContentsId = webview?.getWebContentsId()
        } catch {
          webContentsId = undefined
        }
        if (webContentsId) void window.vast.browser.savePage(webContentsId)
      },
      // F3 / Shift+F3: the next or previous match of the last search.
      findNext: (forward) => {
        const state = useBrowserStore.getState()
        if (dispatchPdfCommand(forward ? 'find-next' : 'find-previous')) return
        const query = state.activeFindQuery
        if (!query.trim()) {
          runtime.openFindUi()
          return
        }
        if (!state.findOpen) state.setFindOpen(true)
        activeWebview()?.findInPage(query, electronFindOptions({ forward, findNext: true }))
      },
      // Right-click or long-press on Back/Forward lists the tab's entries.
      showHistoryMenu: (direction, x, y) => {
        const webview = activeWebview()
        let webContentsId: number | undefined
        try {
          webContentsId = webview?.getWebContentsId()
        } catch {
          webContentsId = undefined
        }
        if (!webContentsId) return
        const guestId = webContentsId
        void window.vast.browser.navigationEntries(guestId, direction).then((result) => {
          if (!result.ok || result.entries.length === 0) return
          useBrowserStore.getState().openContextMenu({
            x,
            y,
            items: result.entries.map((entry) => ({
              id: `history-${entry.index}`,
              label: entry.title.trim() || displayUrl(entry.url),
              detail: entry.title.trim() ? displayUrl(entry.url) : undefined,
              action: () => {
                if (webview) noteUnloadIntent(webview, () => void window.vast.browser.goToEntry(guestId, entry.index))
                void window.vast.browser.goToEntry(guestId, entry.index)
              }
            }))
          })
        })
      },
      closeActiveTab: () => {
        const active = getActiveTabSnapshot()
        if (active) useBrowserStore.getState().closeTab(active.id)
      },
      duplicateActiveTab: () => {
        const active = getActiveTabSnapshot()
        if (active) useBrowserStore.getState().duplicateTab(active.id)
      },
      reopenClosedTab: () => useBrowserStore.getState().reopenClosedTab(),
      openFindUi: () => {
        const state = useBrowserStore.getState()
        if (dispatchPdfCommand('focus-search')) {
          state.setFindOpen(false)
          return
        }
        state.setFindOpen(true)
      },
      adjustZoom,
      zoomIn: () => adjustZoom(1),
      zoomOut: () => adjustZoom(-1),
      resetZoom: () => {
        const active = getActiveTabSnapshot()
        if (!active) return
        if (isPdfViewerUrl(active.url) && dispatchPdfCommand('reset-zoom', active.id)) return
        setTabZoom(active.id, 1)
      },
      toggleMuteActive: () => {
        const active = getActiveTabSnapshot()
        if (!active) return
        const nextMuted = !active.muted
        const webview = activeWebview() as (Electron.WebviewTag & { setAudioMuted?: (muted: boolean) => void }) | undefined
        try {
          webview?.setAudioMuted?.(nextMuted)
        } catch {
          // The stored muted state will be applied after dom-ready.
        }
        useBrowserStore.getState().updateTab(active.id, { muted: nextMuted })
        rememberTabSite(active.id, { muted: nextMuted })
      },
      printActive: async () => {
        const active = getActiveTabSnapshot()
        if (active && isPdfViewerUrl(active.url) && dispatchPdfCommand('print', active.id)) {
          return
        }
        const webview = activeWebview() as
          | (Electron.WebviewTag & {
              getWebContentsId?: () => number
              print?: (
                options?: { silent?: boolean; printBackground?: boolean },
                callback?: (success: boolean, failureReason?: string) => void
              ) => void
            })
          | undefined
        if (!active || isInternalUrl(active.url) || !webview) {
          window.print()
          return
        }
        const webContentsId = webview.getWebContentsId?.()
        if (Number.isInteger(webContentsId) && webContentsId > 0) {
          try {
            const result = await window.vast.browser.printWebContents(webContentsId)
            if (result.ok) return
            console.warn('[print] Main process print failed:', result.error)
          } catch (error) {
            console.warn('[print] Main process print IPC failed:', error)
          }
        }
        await new Promise<void>((resolve) => {
          try {
            if (!webview.print) {
              window.print()
              resolve()
              return
            }
            webview.print({ silent: false, printBackground: true }, (success, failureReason) => {
              if (!success && failureReason) console.warn('[print] Failed:', failureReason)
              resolve()
            })
          } catch (error) {
            console.warn('[print] Failed:', error)
            resolve()
          }
        })
      },
      toggleDevTools: () => {
        if (!useBrowserStore.getState().settings.advanced.developerMode) {
          pushToastRef.current({
            tone: 'warning',
            title: 'Developer Mode is off',
            message: 'Enable Developer Mode in Advanced settings before opening web content DevTools.'
          })
          return
        }
        const webview = activeWebview()
        if (!webview) return
        if (webview.isDevToolsOpened()) webview.closeDevTools()
        else webview.openDevTools()
      },
      findInPage: (query, options) => {
        const webview = activeWebview()
        if (!webview || !query.trim()) return
        webview.findInPage(query, electronFindOptions(options))
      },
      stopFindInPage: () => activeWebview()?.stopFindInPage('clearSelection'),
      copyCurrentUrl: async () => {
        const active = getActiveTabSnapshot()
        if (active) await copyText(effectiveActiveUrl(active))
      },
      copyCurrentTitle: async () => {
        const active = getActiveTabSnapshot()
        if (active) await copyText(active.title)
      },
      saveCurrentToReadingList: () => {
        const active = getActiveTabSnapshot()
        const activeUrl = active ? effectiveActiveUrl(active) : undefined
        if (!active || !activeUrl || isInternalUrl(activeUrl)) return
        useBrowserStore.getState().addReadingListItem({
          title: active.title,
          url: activeUrl,
          favicon: active.favicon,
          workspaceId: active.workspaceId
        })
        useBrowserStore.getState().setActiveSidePanel('reading-list')
      },
      addCurrentBookmark: () => {
        const state = useBrowserStore.getState()
        const active = selectActiveTab(state)
        if (!active) return
        const activeUrl = effectiveActiveUrl(active)
        if (isInternalUrl(activeUrl)) {
          state.toggleCurrentBookmark()
          window.dispatchEvent(new Event('vast:persist-navigation'))
          return
        }
        const existing = findOwnTabBookmark(state.bookmarks, activeUrl, active.workspaceId)
        if (existing) {
          state.removeBookmark(existing.id)
          window.dispatchEvent(new Event('vast:persist-navigation'))
          return
        }
        state.addBookmark({
          title: active.title,
          url: activeUrl,
          favicon: active.favicon,
          workspaceId: active.workspaceId
        })
        window.dispatchEvent(new Event('vast:persist-navigation'))
      },
      createNoteForActive,
      runMacro: async (macroId, options = {}) => {
        const state = useBrowserStore.getState()
        const macro = state.macros.find((item) => item.id === macroId)
        if (!macro || !macro.enabled) return { ok: false, message: 'Macro is missing or disabled.' }
        const automationState = getFeatureState(VastFeatures.Automation, { settings: state.settings })
        if (!automationState.available) {
          openUrlInNewTab(INTERNAL_AUTOMATION_URL)
          return { ok: false, message: 'Enable Automation in Vast Labs first.' }
        }
        if (automationRunRef.current) return { ok: false, message: 'Another macro is already running.' }
        if (macro.actions.length > 25) return { ok: false, message: 'Macro exceeds the 25-action safety limit.' }
        const active = selectActiveTab(state)
        const activeUrl = active ? effectiveActiveUrl(active) : ''
        const hasSensitiveContext = isSensitiveAutomationUrl(activeUrl) || macroContainsSensitiveTarget(macro.actions)
        if (hasSensitiveContext && !options.allowSensitive) {
          const message = 'Blocked on authentication, payment, or account content. Run it manually and approve the sensitive context.'
          useBrowserStore.getState().recordMacroRun({ macroId: macro.id, macroName: macro.name, status: 'error', message })
          return { ok: false, message }
        }
        if (options.dryRun) {
          const targets = macro.actions.map(macroActionUrl).filter((value): value is string => Boolean(value)).length
          const message = `Dry run passed: ${macro.actions.length} action${macro.actions.length === 1 ? '' : 's'}, ${targets} page target${targets === 1 ? '' : 's'}. No changes were made.`
          useBrowserStore.getState().recordMacroRun({ macroId: macro.id, macroName: macro.name, status: 'success', message })
          return { ok: true, message }
        }
        const runState = { macroId: macro.id, cancelled: false, startedAt: Date.now() }
        automationRunRef.current = runState
        try {
          for (let index = 0; index < macro.actions.length; index += 1) {
            await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
            if (runState.cancelled) throw new Error(`Stopped before step ${index + 1}.`)
            if (Date.now() - runState.startedAt > 30_000) throw new Error(`Timed out before step ${index + 1} (30 second limit).`)
            const action = macro.actions[index]
            try {
              options.beforeStep?.()
              await executeMacroAction(action)
            } catch (error) {
              throw new Error(`Step ${index + 1} (${action.type}) failed: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
          const message = `Ran ${macro.actions.length} action${macro.actions.length === 1 ? '' : 's'}.`
          useBrowserStore.getState().recordMacroRun({
            macroId: macro.id,
            macroName: macro.name,
            status: 'success',
            message
          })
          return { ok: true, message }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          useBrowserStore.getState().recordMacroRun({
            macroId: macro.id,
            macroName: macro.name,
            status: 'error',
            message
          })
          return { ok: false, message }
        } finally {
          if (automationRunRef.current === runState) automationRunRef.current = null
        }
      },
      stopMacro: (macroId) => {
        const activeRun = automationRunRef.current
        if (activeRun && (!macroId || activeRun.macroId === macroId)) activeRun.cancelled = true
      },
      toggleSplitView: () => {
        const state = useBrowserStore.getState()
        if (state.splitView.enabled) {
          state.setSplitView(false)
          return
        }
        const active = selectActiveTab(state)
        const workspace = selectActiveWorkspace(state)
        if (!active || !workspace) return
        let secondary = state.tabs
          .filter((tab) => tab.workspaceId === workspace.id && tab.id !== active.id)
          .sort((left, right) => right.lastAccessedAt - left.lastAccessedAt)[0]
        if (!secondary) secondary = state.createTab({ url: INTERNAL_NEW_TAB_URL, workspaceId: workspace.id, activate: false })
        state.setSplitView(true, secondary.id, active.id)
      },
      switchToTab: (tabId) => useBrowserStore.getState().activateTab(tabId),
      getActivePageText: async () => {
        if (useBrowserStore.getState().settings.privacy.disablePageTextCapture) return ''
        const webview = activeWebview()
        if (!webview) return ''
        return (await webview.executeJavaScript(
          'document.body ? document.body.innerText.slice(0, 20000) : ""',
          false
        )) as string
      }
    }
  }, [])

  // A site's prompt waits until its tab is the visible one, as Chrome's
  // permission bubbles do; browser prompts (no source tab) show at once.
  // activeTabId re-renders this when the person switches tabs.
  void activeTabId
  const visibleGuestId = runtime.getActiveWebContentsId()
  const activeUiPrompt = uiPromptQueue.find((item) => item.requiresExplicitAction)
    ?? uiPromptQueue.find((item) => item.sourceWebContentsId === undefined || item.sourceWebContentsId === visibleGuestId)
    ?? null

  useEffect(() => {
    let lastAppliedKey = ''
    let releaseTimer: number | undefined
    const applyActiveSiteMemory = (): void => {
      const state = useBrowserStore.getState()
      const active = selectActiveTab(state)
      const site = active ? webOriginFor(active.url) : undefined
      if (!active || !site) return
      const memory = state.siteMemory.find((entry) => entry.origin === site.origin)
      const key = `${active.id}|${site.origin}`
      if (!memory || key === lastAppliedKey) return
      lastAppliedKey = key

      applyingSiteMemoryRef.current = true
      window.clearTimeout(releaseTimer)
      const webview = stageRef.current?.getWebview(active.id) as
        | (Electron.WebviewTag & { setAudioMuted?: (muted: boolean) => void })
        | undefined

      if (typeof memory.zoom === 'number' && memory.zoom !== active.zoom) {
        state.updateTab(active.id, { zoom: memory.zoom })
        try {
          webview?.setZoomFactor(memory.zoom)
        } catch {
          // BrowserStage applies stored zoom once the webview is ready.
        }
      }
      if (typeof memory.muted === 'boolean' && memory.muted !== active.muted) {
        state.updateTab(active.id, { muted: memory.muted })
        try {
          webview?.setAudioMuted?.(memory.muted)
        } catch {
          // BrowserStage applies stored audio state once the webview is ready.
        }
      }
      if (memory.sidePanelOpen === true) {
        if (memory.sidePanelView) state.setActiveSidePanel(memory.sidePanelView)
        else state.setSidePanelOpen(true)
      } else if (memory.sidePanelOpen === false) {
        state.setSidePanelOpen(false)
      }

      releaseTimer = window.setTimeout(() => {
        applyingSiteMemoryRef.current = false
      }, 0)
    }

    applyActiveSiteMemory()
    const unsubscribe = useBrowserStore.subscribe(applyActiveSiteMemory)
    return () => {
      window.clearTimeout(releaseTimer)
      applyingSiteMemoryRef.current = false
      unsubscribe()
    }
  }, [])

  useEffect(() => {
    let lastSignature = ''
    const rememberSidePanelForSite = (): void => {
      if (applyingSiteMemoryRef.current) return
      const state = useBrowserStore.getState()
      const active = selectActiveTab(state)
      const site = active ? webOriginFor(active.url) : undefined
      if (!site) return
      const signature = `${site.origin}|${state.sidePanelOpen ? 1 : 0}|${state.activeSidePanel}`
      if (signature === lastSignature) return
      lastSignature = signature
      state.upsertSiteMemory(site.origin, {
        hostname: site.hostname,
        sidePanelOpen: state.sidePanelOpen,
        sidePanelView: state.activeSidePanel
      })
    }

    rememberSidePanelForSite()
    const unsubscribe = useBrowserStore.subscribe(rememberSidePanelForSite)
    return unsubscribe
  }, [])

  useEffect(() => {
    let lastHandledMouseNavigation = { action: '', at: 0 }
    const onMouseNavigation = (event: MouseEvent): void => {
      const action = mouseNavigationActionForButton(event.button)
      if (!action) return
      event.preventDefault()
      event.stopPropagation()
      if (!shouldTriggerMouseNavigation(event.type)) return

      const now = performance.now()
      if (lastHandledMouseNavigation.action === action && now - lastHandledMouseNavigation.at < 180) return
      lastHandledMouseNavigation = { action, at: now }

      if (action === 'back') runtime.goBack()
      else runtime.goForward()
    }

    window.addEventListener('mousedown', onMouseNavigation, true)
    window.addEventListener('mouseup', onMouseNavigation, true)
    window.addEventListener('auxclick', onMouseNavigation, true)
    return () => {
      window.removeEventListener('mousedown', onMouseNavigation, true)
      window.removeEventListener('mouseup', onMouseNavigation, true)
      window.removeEventListener('auxclick', onMouseNavigation, true)
    }
  }, [runtime])

  useEffect(() => {
    const runShortcut = (shortcut: string): void => {
      const store = useBrowserStore.getState()
      if (shortcut === 'commandPalette') store.setCommandPaletteOpen(!store.commandPaletteOpen)
      else if (shortcut === 'focusAddress') runtime.focusAddress()
      else if (shortcut === 'findInPage') runtime.openFindUi()
      else if (shortcut === 'reopenClosedTab') runtime.reopenClosedTab()
      else if (shortcut === 'newTab') runtime.openUrlInNewTab(INTERNAL_NEW_TAB_URL)
      else if (shortcut === 'closeTab') runtime.closeActiveTab()
      else if (shortcut === 'reload') runtime.reload()
      else if (shortcut === 'hardReload' || shortcut === 'hardReloadAlt') runtime.hardReload()
      else if (shortcut === 'focusAddressAlt') runtime.focusAddress()
      else if (shortcut === 'openFile') runtime.openFileDialog('file')
      else if (shortcut === 'savePage') runtime.savePage()
      else if (shortcut === 'viewSource') runtime.viewSource()
      else if (shortcut === 'findNext') runtime.findNext(true)
      else if (shortcut === 'findPrevious') runtime.findNext(false)
      else if (shortcut === 'toggleSidebar') {
        if (store.settings.layoutMode === 'vertical') {
          const visibleSidebarCollapsed = document.querySelector('[data-tab-sidebar]')?.classList.contains('w-16') ?? store.sidebarCollapsed
          store.setSidebarCollapsed(!visibleSidebarCollapsed)
          setSidebarManualOverride(true)
        } else store.setSidePanelOpen(!store.sidePanelOpen)
      }
      else if (shortcut === 'nextTab' || shortcut === 'previousTab') {
        const workspace = selectActiveWorkspace(store)
        const tabs = store.tabs.filter((item) => item.workspaceId === workspace?.id)
        const orderedTabs = [...tabs.filter((item) => item.pinned), ...tabs.filter((item) => !item.pinned)]
        const currentIndex = orderedTabs.findIndex((item) => item.id === workspace?.activeTabId)
        if (orderedTabs.length > 0) {
          const step = shortcut === 'nextTab' ? 1 : -1
          const nextIndex = currentIndex < 0
            ? step === 1 ? 0 : orderedTabs.length - 1
            : (currentIndex + step + orderedTabs.length) % orderedTabs.length
          store.activateTab(orderedTabs[nextIndex].id)
        }
      }
      else if (shortcut === 'back') runtime.goBack()
      else if (shortcut === 'forward') runtime.goForward()
      else if (shortcut === 'zoomIn') runtime.zoomIn()
      else if (shortcut === 'zoomOut') runtime.zoomOut()
      else if (shortcut === 'resetZoom') runtime.resetZoom()
      else if (shortcut === 'print') void runtime.printActive()

      else if (shortcut.startsWith('tab:')) {
        const workspace = selectActiveWorkspace(store)
        const index = Number(shortcut.slice(4)) - 1
        const tabs = store.tabs.filter((item) => item.workspaceId === workspace?.id)
        const orderedTabs = [...tabs.filter((item) => item.pinned), ...tabs.filter((item) => !item.pinned)]
        const tab = index === 8 ? orderedTabs.at(-1) : orderedTabs[index]
        if (tab) store.activateTab(tab.id)
      }
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      const meta = event.ctrlKey || event.metaKey

      const shortcuts = useBrowserStore.getState().settings.keyboardShortcuts
      for (const shortcutName of Object.keys(shortcuts)) {
        if (matchesShortcut(event, shortcuts[shortcutName])) {
          event.preventDefault()
          runShortcut(shortcutName)
          return
        }
      }

      if (meta && !event.shiftKey && !event.altKey && /^[1-9]$/.test(event.key)) {
        event.preventDefault()
        runShortcut(`tab:${event.key}`)
      }
    }

    window.addEventListener('keydown', onKeyDown)
    const unsubscribeShortcut = window.vast.browser.onShortcut(runShortcut)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      unsubscribeShortcut()
    }
  }, [runtime])

  useEffect(() => {
    const onWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return
      const eventPath = event.composedPath()
      if (eventPath.some((item) => item instanceof HTMLElement && item.tagName === 'WEBVIEW')) return
      event.preventDefault()
      event.stopPropagation()

      const now = performance.now()
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1
      const deltaY = event.deltaY * scale
      if (!Number.isFinite(deltaY) || deltaY === 0) return
      if (now - lastWheelZoomRef.current > 180 || Math.sign(wheelZoomAccumulatorRef.current) !== Math.sign(deltaY)) {
        wheelZoomAccumulatorRef.current = 0
      }
      wheelZoomAccumulatorRef.current += Math.max(-120, Math.min(120, deltaY))
      lastWheelZoomRef.current = now
      if (Math.abs(wheelZoomAccumulatorRef.current) < 35) return

      const pane = eventPath.find((item) => item instanceof HTMLElement && item.dataset.tabId) as HTMLElement | undefined
      runtime.adjustZoom(wheelZoomAccumulatorRef.current < 0 ? 1 : -1, pane?.dataset.tabId)
      wheelZoomAccumulatorRef.current = 0
    }

    // A non-passive wheel listener makes Chromium wait for this thread before
    // every scroll in the shell, so it is attached only while Ctrl/Cmd is held.
    let attached = false
    const attach = (): void => {
      if (attached) return
      attached = true
      window.addEventListener('wheel', onWheel, { capture: true, passive: false })
    }
    const detach = (): void => {
      if (!attached) return
      attached = false
      window.removeEventListener('wheel', onWheel, { capture: true })
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Control' || event.key === 'Meta' || event.ctrlKey || event.metaKey) attach()
    }
    const onKeyUp = (event: KeyboardEvent): void => {
      if (!event.ctrlKey && !event.metaKey) detach()
    }
    // Key events go to a focused page instead; the pointer still reports Ctrl.
    const onPointerMove = (event: MouseEvent): void => {
      if (event.ctrlKey || event.metaKey) attach()
      else detach()
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('mousemove', onPointerMove, { capture: true, passive: true })
    window.addEventListener('blur', detach)
    return () => {
      detach()
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('mousemove', onPointerMove, { capture: true })
      window.removeEventListener('blur', detach)
    }
  }, [runtime])

  if (loadError) {
    return (
      <div className="grid h-screen place-items-center bg-vast-black p-8 text-white">
        <div className="rounded-panel border border-white/10 bg-white/6 p-8 shadow-glass">
          <div className="text-xl font-semibold">Vast could not load storage.</div>
          <div className="mt-3 text-sm text-vast-soft">{loadError}</div>
        </div>
      </div>
    )
  }

  if (!hydrated) {
    return <div className="h-screen bg-vast-black" />
  }

  return (
    <BrowserRuntimeContext.Provider value={runtime}>
      <ExtensionRuntimeController />
      <div
        ref={shellRef}
        className={`app-shell layout-${layoutMode} platform-${window.vast.app.platform} flex h-screen overflow-hidden bg-vast-black font-sans text-vast-bright ${htmlFullscreenSession ? 'is-html-fullscreen' : ''} ${activeTabIsNewTab ? 'is-new-tab' : ''} ${animations && !systemPrefersReducedMotion ? '' : 'no-motion'} ${constrainedGraphics ? 'low-effects' : ''} ${appearance.cleanToolbarIcons ? 'clean-toolbar-icons' : ''} ${
          resolvedTheme === 'light' ? 'light-theme' : resolvedTheme === 'dim' ? 'dim-theme' : 'dark-theme'
        }`}
        style={visualStyle}
      >
        {showSidebar && <Sidebar forcedCollapsed={autoCollapseSidebar && !sidebarManualOverride} onManualExpand={() => setSidebarManualOverride(true)} />}
        <section className="app-main-surface relative flex min-w-0 flex-1 flex-col bg-[radial-gradient(circle_at_50%_-10%,color-mix(in_srgb,var(--vast-accent)_11%,transparent),transparent_28%),linear-gradient(180deg,#0a0a0a_0%,#050505_100%)]">
          {!browserChromeHidden && !showHorizontalChrome && !showPuristChrome && <WindowControls placement="overlay" />}
          {showHorizontalChrome && <HorizontalChrome />}
          {showPuristChrome && <Suspense fallback={null}><PuristChrome /></Suspense>}
          {!focusMode && !browserChromeHidden && layoutMode === 'vertical' && <AddressBar compact />}
          {agenticUse && <Suspense fallback={null}><AgentControls stage={stageRef} /></Suspense>}
          <div className={`browser-stage-shell relative flex min-h-0 flex-1 ${htmlFullscreenSession ? 'is-html-fullscreen' : ''}`}>
            {!htmlFullscreenSession && <FindBar />}
            <LocalErrorBoundary name="Browser content">
              <Suspense fallback={<div className="min-h-0 flex-1 bg-vast-black" />}>
                <BrowserStage
                  ref={stageRef}
                  htmlFullscreenTabId={htmlFullscreenSession?.tabId}
                  puristChromeVisible={showPuristChrome}
                />
              </Suspense>
            </LocalErrorBoundary>
          </div>
        </section>
        <Suspense fallback={null}>
          {sidePanelPresence.mounted && (
            <PresenceContext.Provider value={sidePanelPresence}>
              <LocalErrorBoundary name="Side panel" overlay onDismiss={() => useBrowserStore.getState().setSidePanelOpen(false)}>
                <SidePanel pinned={sidebarPinned} />
              </LocalErrorBoundary>
            </PresenceContext.Provider>
          )}
          {commandPalettePresence.mounted && (
            <PresenceContext.Provider value={commandPalettePresence}>
              <LocalErrorBoundary name="Command palette" overlay onDismiss={() => useBrowserStore.getState().setCommandPaletteOpen(false)}>
                <CommandPalette />
              </LocalErrorBoundary>
            </PresenceContext.Provider>
          )}
          {smartUnloadPresence.mounted && (
            <PresenceContext.Provider value={smartUnloadPresence}>
              <LocalErrorBoundary name="Tab unload panel" overlay onDismiss={() => useBrowserStore.getState().setSmartUnloadOpen(false)}>
                <SmartUnloadPanel />
              </LocalErrorBoundary>
            </PresenceContext.Provider>
          )}
          {settingsPresence.mounted && (
            <PresenceContext.Provider value={settingsPresence}>
              <LocalErrorBoundary name="Settings" overlay onDismiss={() => useBrowserStore.getState().setSettingsOpen(false)}>
                <SettingsModal detachedWindow={detachedWindow} />
              </LocalErrorBoundary>
            </PresenceContext.Provider>
          )}
        </Suspense>
        {!htmlFullscreenSession && <PromptDialog />}
        {!htmlFullscreenSession && <ContextMenu />}
        {!htmlFullscreenSession && <NotificationsOverlay toasts={toasts} onDismiss={dismissToast} />}
        {/* Decisions a site asks for (permissions, screen sharing) stay
            visible over a full-screen tab; hiding them would let the request
            time out unanswered. */}
        <ActionPromptModal prompt={activeUiPrompt} onResolve={(actionId, value) => activeUiPrompt && resolveUiPrompt(activeUiPrompt, actionId, value)} />
        <ExclusiveAccessBubble />
        <PasswordDialogs />
        {!htmlFullscreenSession && <Suspense fallback={null}><RelayNoticeOverlay /></Suspense>}
      </div>
    </BrowserRuntimeContext.Provider>
  )
}

