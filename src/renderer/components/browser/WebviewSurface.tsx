import { copyText } from '../../lib/clipboard'
import { sameTabHistory } from '../../../shared/tab-history'
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { mouseNavigationActionForButton, shouldTriggerMouseNavigation } from '../../../shared/mouse-navigation'
import type { GuestNavigationState, ID, PdfCaptureEvent, Tab, WorkspaceIdentitySettings } from '../../../shared/types'
import { GuestNavigationUrlQueue, shouldAcceptWebviewNavigationEvent, webviewNavigationUrl } from '../../../shared/webview-navigation'
import { isLikelyCallUrl } from '../../../shared/call-protection'
import { cleanTrackingUrl, hostMatchesList, siteDomain } from '../../../shared/url-cleaning'
import { resolveWorkspaceIdentity } from '../../../shared/workspace-identity'
import { useBrowserStore, type ContextMenuItem } from '../../store/browser-store'
import { createPdfViewerUrl, displayUrl, getSearchEngine, isInternalUrl, isSafeLoadUrl, webOriginFor } from '../../lib/url'
import { isLocalFileTabUrl, viewSourceUrlFor } from '../../../shared/local-files.ts'
import { openLinkInPrivateWorkspace, runMediaElementAction, textFragmentLinkForSelection, type MediaElementAction } from '../../lib/page-context-actions'
import { takePendingInitialNavigation } from '../../lib/pending-initial-navigation.ts'
import { useBrowserRuntime } from '../../app/browser-runtime'
import { getExtensionContributions } from '../../extensions/extension-runtime'
import { contextMenuApplies } from '../../../shared/extension-native-contributions'
import { completePendingExtensionCompatibilityTab, pendingExtensionCompatibilityTab } from '../../lib/extension-compatibility-tabs'
import { noteUnloadIntent } from '../../lib/unload-intents'

interface WebviewSurfaceProps {
  tab: Tab
  visible: boolean
  selected: boolean
  isPrivate: boolean
  identity: WorkspaceIdentitySettings
  partition: string
  identitySeed: string
  register: (tabId: ID, webview?: Electron.WebviewTag) => void
  setMediaActive: (tabId: ID, active: boolean) => void
  onFocused: (tabId: ID) => void
  puristSafeSpace: boolean
  /** Keep painting while hidden: another tab is screen-sharing this one. */
  keepPainted?: boolean
}

type MediaAwareWebviewTag = Electron.WebviewTag & {
  isCurrentlyAudible?: () => boolean
}


function contextSeparator(id: string): ContextMenuItem {
  return { id, label: '', separator: true }
}

interface BrowserStageProps {
  htmlFullscreenTabId?: ID
  puristChromeVisible?: boolean
}


function pushContextItem(items: ContextMenuItem[], item: ContextMenuItem | undefined): void {
  if (item) items.push(item)
}

function pushContextSeparator(items: ContextMenuItem[], id: string): void {
  if (items.length === 0 || items[items.length - 1]?.separator) return
  items.push(contextSeparator(id))
}

function fallbackDownloadName(sourceUrl: string, suggestedFilename?: string, mediaType?: string): string {
  if (suggestedFilename) return suggestedFilename
  if (!sourceUrl.startsWith('blob:') && !sourceUrl.startsWith('data:')) {
    try {
      const candidate = new URL(sourceUrl).pathname.split('/').filter(Boolean).pop()
      if (candidate) return decodeURIComponent(candidate)
    } catch {
      // Fall through to generic naming.
    }
  }

  if (mediaType === 'image') return 'image.png'
  if (mediaType === 'video') return 'video.mp4'
  if (mediaType === 'audio') return 'audio.mp3'
  return 'download.bin'
}




function WebviewSurfaceComponent({ tab, visible, selected, isPrivate, identity, partition, identitySeed, register, setMediaActive, onFocused, puristSafeSpace, keepPainted = false }: WebviewSurfaceProps): JSX.Element {
  const ref = useRef<Electron.WebviewTag | null>(null)
  const visibleRef = useRef(visible)
  const puristSafeSpaceRef = useRef(puristSafeSpace)
  const [puristSafeSpaceVisible, setPuristSafeSpaceVisible] = useState(false)
  const [awaitingPagePaint, setAwaitingPagePaint] = useState(true)
  const initialUrlRef = useRef(tab.url)
  const previousTabUrlRef = useRef(tab.url)
  const pendingInitialNavigationRef = useRef(takePendingInitialNavigation(tab.id))
  const initialReplayPendingRef = useRef(false)
  // Saved Back/Forward entries, used only when they lead to this tab's page.
  const initialHistoryRef = useRef(
    tab.history && tab.history.entries[tab.history.index]?.url === tab.url ? tab.history : undefined
  )
  const mountWebview = useCallback((webview: Electron.WebviewTag | null): void => {
    ref.current = webview
    if (!webview) return

    // React does not reliably serialize Electron's custom boolean
    // `allowpopups` attribute. Set it before src so the guest is attached with
    // native window-open support from its first navigation.
    webview.setAttribute('allowpopups', '')
    const navigation = pendingInitialNavigationRef.current
    const savedHistory = initialHistoryRef.current
    if (!navigation && savedHistory) {
      // A restored tab: start blank, then rebuild Back/Forward around the
      // saved page so it loads once, with its history (Chrome session restore).
      webview.setAttribute('src', 'about:blank')
      initialReplayPendingRef.current = true
      const restoreOnDomReady = (): void => {
        webview.removeEventListener('dom-ready', restoreOnDomReady)
        const fallback = (): void => { void webview.loadURL(initialUrlRef.current).catch(() => undefined) }
        let id: number
        try {
          id = webview.getWebContentsId()
        } catch {
          fallback()
          return
        }
        void window.vast.browser.restoreHistory(id, savedHistory).then((result) => { if (!result.ok) fallback() }, fallback)
      }
      webview.addEventListener('dom-ready', restoreOnDomReady)
      return
    }
    if (!navigation) {
      webview.setAttribute('src', initialUrlRef.current)
      return
    }
    // A pending window.open navigation replays referrer and POST data through
    // loadURL; mounting straight at the URL would flatten the request to a
    // plain GET. Subscribe synchronously at insertion — about:blank's
    // dom-ready can fire before a post-mount effect would attach.
    webview.setAttribute('src', 'about:blank')
    initialReplayPendingRef.current = true
    const uploadData = navigation.postBody?.data.map((entry) => (
      entry.type === 'rawData'
        ? { type: 'rawData', bytes: entry.bytes ?? new Uint8Array() }
        : { type: 'file', filePath: entry.filePath ?? '', offset: entry.offset, length: entry.length }
    ))
    // The structures mirror Electron's native Referrer/UploadData exactly —
    // they were captured from its window-open handler. The sandboxed
    // renderer has no Buffer global, so plain objects are forwarded as-is.
    const options = {
      httpReferrer: navigation.referrer,
      postData: uploadData
    } as unknown as Electron.LoadURLOptions
    pendingInitialNavigationRef.current = undefined
    const replayOnDomReady = (): void => {
      webview.removeEventListener('dom-ready', replayOnDomReady)
      void webview.loadURL(initialUrlRef.current, options).catch((error) => {
        // Downloads abort the underlying navigation by design; only unexpected
        // failures are worth surfacing.
        if (!/ERR_ABORTED|ERR_FAILED/.test(String(error))) {
          console.warn('[webview] Failed to replay window.open navigation:', error)
        }
      })
    }
    webview.addEventListener('dom-ready', replayOnDomReady)
  }, [])
  const latestTabRef = useRef(tab)
  const identityRef = useRef(identity)
  const identitySeedRef = useRef(identitySeed)
  const domReadyRef = useRef(false)
  const pendingUrlRef = useRef<string | null>(null)
  const lastKnownUrlRef = useRef(tab.url)
  const guestNavigationUrlsRef = useRef(new GuestNavigationUrlQueue())
  const webContentsIdRef = useRef<number | undefined>(undefined)
  const routedPdfCaptureIdsRef = useRef(new Set<string>())
  const wheelZoomAccumulatorRef = useRef(0)
  const lastWheelZoomRef = useRef(0)
  const lastMouseNavigationRef = useRef({ action: '', at: 0 })
  const compatibilityConfirmationRef = useRef<string | undefined>(undefined)
  const updateTab = useBrowserStore((state) => state.updateTab)
  const privacySettings = useBrowserStore((state) => state.settings.privacy)
  const upsertSiteMemory = useBrowserStore((state) => state.upsertSiteMemory)
  const addNote = useBrowserStore((state) => state.addNote)
  const addHistoryEntry = useBrowserStore((state) => state.addHistoryEntry)
  const createTab = useBrowserStore((state) => state.createTab)
  const setFindResult = useBrowserStore((state) => state.setFindResult)
  const setFindOpen = useBrowserStore((state) => state.setFindOpen)
  const openContextMenu = useBrowserStore((state) => state.openContextMenu)
  const runtime = useBrowserRuntime()

  useLayoutEffect(() => {
    const webview = ref.current
    if (!webview) return

    let committedFrame: [number, number] | undefined
    let stagingBlank = false
    let revealFrame = 0
    const reveal = (): void => {
      if (stagingBlank || revealFrame) return
      revealFrame = requestAnimationFrame(() => {
        revealFrame = 0
        committedFrame = undefined
        setAwaitingPagePaint(false)
      })
    }
    const onNavigationStart = (event: Electron.DidStartNavigationEvent): void => {
      if (!event.isMainFrame || event.isInPlace) return
      cancelAnimationFrame(revealFrame)
      revealFrame = 0
      committedFrame = undefined
      stagingBlank = event.url === 'about:blank' && initialReplayPendingRef.current
    }
    const onNavigationCommit = (event: Electron.DidFrameNavigateEvent): void => {
      if (!event.isMainFrame || stagingBlank) return
      committedFrame = [event.frameProcessId, event.frameRoutingId]
      // Keep the previous page visible while the new document is still provisional.
      setAwaitingPagePaint(true)
    }
    const onGuestReady = (event: Electron.IpcMessageEvent): void => {
      if (event.channel !== 'vast:page-ready-to-show' || !committedFrame) return
      if (event.frameId[0] === committedFrame[0] && event.frameId[1] === committedFrame[1]) reveal()
    }

    webview.addEventListener('did-start-navigation', onNavigationStart)
    webview.addEventListener('did-frame-navigate', onNavigationCommit)
    webview.addEventListener('ipc-message', onGuestReady)
    // Cancellations, downloads, and empty documents can stop without painting.
    webview.addEventListener('did-stop-loading', reveal)
    webview.addEventListener('render-process-gone', reveal)
    return () => {
      cancelAnimationFrame(revealFrame)
      webview.removeEventListener('did-start-navigation', onNavigationStart)
      webview.removeEventListener('did-frame-navigate', onNavigationCommit)
      webview.removeEventListener('ipc-message', onGuestReady)
      webview.removeEventListener('did-stop-loading', reveal)
      webview.removeEventListener('render-process-gone', reveal)
    }
  }, [])

  useEffect(() => {
    latestTabRef.current = tab
  }, [tab])

  useEffect(() => {
    visibleRef.current = visible
    if (!visible) setPuristSafeSpaceVisible(false)
  }, [visible])

  useEffect(() => {
    if (!selected) return
    const webview = ref.current
    if (!webview) return
    try {
      void window.vast.browser.selectExtensionCompatibilityTab(webview.getWebContentsId()).catch(() => undefined)
    } catch {
      // The guest id is assigned after attachment; dom-ready reports it below.
    }
  }, [selected])

  useEffect(() => {
    puristSafeSpaceRef.current = puristSafeSpace
    if (!puristSafeSpace) setPuristSafeSpaceVisible(false)
  }, [puristSafeSpace])

  useEffect(() => {
    identityRef.current = identity
    identitySeedRef.current = identitySeed
  }, [identity, identitySeed])

  useEffect(() => {
    const webview = ref.current
    if (!webview) return
    register(tab.id, webview)
    try {
      webContentsIdRef.current = webview.getWebContentsId()
    } catch {
      webContentsIdRef.current = undefined
    }

    const confirmCompatibilityTab = (): void => {
      const requestId = pendingExtensionCompatibilityTab(tab.id)
      const webContentsId = webContentsIdRef.current
      if (!requestId || !webContentsId || compatibilityConfirmationRef.current === requestId) return
      compatibilityConfirmationRef.current = requestId
      void window.vast.browser.confirmExtensionCompatibilityTab(requestId, webContentsId).then((result) => {
        if (result.ok) completePendingExtensionCompatibilityTab(tab.id, requestId)
        else compatibilityConfirmationRef.current = undefined
      }).catch(() => { compatibilityConfirmationRef.current = undefined })
    }
    confirmCompatibilityTab()

    const loadRequestedUrl = (url: string): void => {
      try {
        if (webview.getURL() !== url) {
          noteUnloadIntent(webview, () => void webview.loadURL(url).catch(() => undefined))
          void webview.loadURL(url).catch((error) => {
            console.warn('[webview] Failed to navigate:', error)
          })
        }
      } catch {
        pendingUrlRef.current = url
      }
    }

    // URL and title come from the main process's navigation state or from
    // state the chrome already holds; asking the <webview> for them is a
    // synchronous IPC round trip that blocks the browser UI.
    const rememberCurrentSite = ({ url, title, visited = false }: { url?: string; title?: string; visited?: boolean } = {}): void => {
      if (isPrivate) return
      const latestTab = latestTabRef.current
      const currentUrl = url || lastKnownUrlRef.current || latestTab.url
      const site = webOriginFor(currentUrl)
      if (!site) return
      upsertSiteMemory(site.origin, {
        hostname: site.hostname,
        title: title || latestTab.title,
        favicon: latestTab.favicon,
        lastUrl: currentUrl,
        zoom: latestTab.zoom,
        muted: latestTab.muted,
        visited
      })
    }

    const onDomReady = (): void => {
      domReadyRef.current = true
      register(tab.id, webview)
      const currentUrl = lastKnownUrlRef.current || latestTabRef.current.url
      webContentsIdRef.current = webview.getWebContentsId()
      for (const state of unmatchedNavigationStates.splice(0)) onNavigationState(state)
      confirmCompatibilityTab()
      if (visibleRef.current) void window.vast.browser.selectExtensionCompatibilityTab(webContentsIdRef.current).catch(() => undefined)
      void window.vast.privacy.configureIdentity(webContentsIdRef.current, identityRef.current, currentUrl, identitySeedRef.current).catch(() => undefined)
      const latestTab = latestTabRef.current
      // Guests start unmuted; only a muted tab needs the (synchronous) call.
      if (latestTab.muted) (webview as Electron.WebviewTag & { setAudioMuted?: (muted: boolean) => void }).setAudioMuted?.(true)
      const pendingUrl = pendingUrlRef.current
      if (pendingUrl) {
        pendingUrlRef.current = null
        loadRequestedUrl(pendingUrl)
      }
    }

    const onStart = (): void => {
      setPuristSafeSpaceVisible(false)
      updateTab(tab.id, {
        status: 'loading',
        progress: 0.18,
        error: undefined
      })
    }

    const onStop = (): void => {
      // Back/forward state and the visit are recorded from the main process's
      // navigation state for this stop.
      updateTab(tab.id, { status: 'idle', progress: 1 })
      window.setTimeout(() => updateTab(tab.id, { progress: 0 }), 300)
    }

    const onNavigate = (event: Event): void => {
      // The event carries the URL; the last committed top-level URL stands in
      // for the live webview URL in the iframe guard.
      const currentWebviewUrl = lastKnownUrlRef.current
      if (!shouldAcceptWebviewNavigationEvent(event as unknown as Parameters<typeof shouldAcceptWebviewNavigationEvent>[0], currentWebviewUrl)) {
        return
      }
      const url = webviewNavigationUrl(event as unknown as Parameters<typeof webviewNavigationUrl>[0], currentWebviewUrl)
      lastKnownUrlRef.current = url
      guestNavigationUrlsRef.current.remember(url)
      updateTab(tab.id, { url, displayUrl: url, error: undefined })
      window.dispatchEvent(new Event('vast:persist-navigation'))
      // History and site memory follow in onNavigationState with the title.
    }

    // A new guest's first navigation can be reported before its id is known
    // (the id is readable from dom-ready); hold those briefly and replay.
    const unmatchedNavigationStates: GuestNavigationState[] = []
    const onNavigationState = (state: GuestNavigationState): void => {
      if (webContentsIdRef.current === undefined) {
        unmatchedNavigationStates.push(state)
        if (unmatchedNavigationStates.length > 16) unmatchedNavigationStates.shift()
        return
      }
      if (state.webContentsId !== webContentsIdRef.current) return
      // The blank placeholder before a replay or restore says nothing about the tab.
      if (state.url === 'about:blank' && initialReplayPendingRef.current) return
      const historyPatch = state.reason === 'navigate' || state.reason === 'stop'
        ? (sameTabHistory(latestTabRef.current.history, state.history) ? {} : { history: state.history })
        : {}
      updateTab(tab.id, { canGoBack: state.canGoBack, canGoForward: state.canGoForward, security: state.security, ...historyPatch })
      if (state.reason === 'navigate') {
        const latestTab = latestTabRef.current
        if (!isPrivate) addHistoryEntry({
          tabId: latestTab.id,
          title: state.title || latestTab.title,
          url: state.url,
          favicon: latestTab.favicon,
          replacesUrl: state.replacedUrl
        })
        rememberCurrentSite({ url: state.url, title: state.title })
      } else if (state.reason === 'stop') {
        rememberCurrentSite({ url: state.url, title: state.title, visited: true })
      }
    }

    const onTitle = (event: Event): void => {
      const title = (event as unknown as { title?: string }).title
      // Site memory records the title on navigation and when loading stops.
      // Live title churn (unread counters, timers) is tab state only; writing
      // it to site memory rewrote the entire stored profile on every change.
      if (title) updateTab(tab.id, { title })
    }

    const onFavicon = (event: Event): void => {
      const favicons = (event as unknown as { favicons?: string[] }).favicons
      if (favicons?.[0]) {
        updateTab(tab.id, { favicon: favicons[0] })
        rememberCurrentSite()
      }
    }

    const onFail = (event: Event): void => {
      const detail = event as unknown as {
        errorCode?: number
        errorDescription?: string
        validatedURL?: string
        isMainFrame?: boolean
      }
      if (detail.errorCode === -3 || detail.isMainFrame === false) return
      updateTab(tab.id, {
        status: 'error',
        progress: 0,
        error: {
          code: detail.errorCode ?? 0,
          description: detail.errorDescription ?? 'Load failed',
          validatedUrl: detail.validatedURL ?? tab.url
        }
      })
    }

    let mediaPauseTimer: number | undefined
    const syncMediaActivity = (): void => {
      const audible = Boolean((webview as MediaAwareWebviewTag).isCurrentlyAudible?.())
      setMediaActive(tab.id, audible)
    }
    const onMediaStarted = (): void => {
      window.clearTimeout(mediaPauseTimer)
      mediaPauseTimer = undefined
      setMediaActive(tab.id, true)
    }
    const onMediaPaused = (): void => {
      window.clearTimeout(mediaPauseTimer)
      mediaPauseTimer = window.setTimeout(() => {
        mediaPauseTimer = undefined
        syncMediaActivity()
      }, 1200)
    }

    const onFoundInPage = (event: Event): void => {
      const result = event as unknown as { result?: { activeMatchOrdinal?: number; matches?: number } }
      setFindResult({
        activeMatchOrdinal: result.result?.activeMatchOrdinal ?? 0,
        matches: result.result?.matches ?? 0
      })
    }

    const onGuestCrash = (event: Event): void => {
      const detail = event as unknown as { reason?: string; exitCode?: number }
      updateTab(tab.id, {
        status: 'error',
        lifecycle: 'crashed',
        progress: 0,
        error: {
          code: detail.exitCode ?? -1,
          description: `Web page process stopped${detail.reason ? ` (${detail.reason})` : ''}.`,
          validatedUrl: latestTabRef.current.url
        }
      })
      setMediaActive(tab.id, false)
    }

    const onGuestDestroyed = (event: Event): void => {
      if ((webview as HTMLElement).isConnected && useBrowserStore.getState().tabs.some((item) => item.id === tab.id)) {
        onGuestCrash(event)
      }
    }

    const onGuestIpcMessage = (event: Event): void => {
      const message = event as unknown as { channel?: string; args?: unknown[] }
      if (message.channel === 'vast:wheel-zoom') {
        const deltaY = message.args?.[0]
        if (typeof deltaY !== 'number' || !Number.isFinite(deltaY) || deltaY === 0) return
        const now = performance.now()
        if (now - lastWheelZoomRef.current > 180 || Math.sign(wheelZoomAccumulatorRef.current) !== Math.sign(deltaY)) {
          wheelZoomAccumulatorRef.current = 0
        }
        wheelZoomAccumulatorRef.current += Math.max(-120, Math.min(120, deltaY))
        lastWheelZoomRef.current = now
        if (Math.abs(wheelZoomAccumulatorRef.current) < 35) return
        runtime.adjustZoom(wheelZoomAccumulatorRef.current < 0 ? 1 : -1, tab.id)
        wheelZoomAccumulatorRef.current = 0
        return
      }
      if (message.channel === 'vast:scroll-boundary') {
        const atTop = message.args?.[0]
        if (typeof atTop !== 'boolean') return
        if (!atTop) {
          setPuristSafeSpaceVisible(false)
          if (visibleRef.current) window.dispatchEvent(new Event('vast-purist-page-scroll'))
        }
        return
      }
      if (message.channel === 'vast:purist-top-overscroll') {
        const action = message.args?.[0]
        if (action !== 'show' && action !== 'hide') return
        setPuristSafeSpaceVisible(action === 'show' && puristSafeSpaceRef.current && visibleRef.current)
        return
      }
      return
    }

    const onMouseNavigation = (event: MouseEvent): void => {
      if (!visibleRef.current) return
      if (event.type === 'mousedown' && event.button === 0) onFocused(tab.id)
      const action = mouseNavigationActionForButton(event.button)
      if (!action) return
      event.preventDefault()
      event.stopPropagation()
      if (!shouldTriggerMouseNavigation(event.type)) return

      // Side-button navigation must target the pane where the gesture happened,
      // not whichever pane happened to be active before the event.
      onFocused(tab.id)

      const now = performance.now()
      if (lastMouseNavigationRef.current.action === action && now - lastMouseNavigationRef.current.at < 180) return
      lastMouseNavigationRef.current = { action, at: now }

      if (action === 'back') runtime.goBack()
      else runtime.goForward()
    }

    const onFocusedSurface = (): void => {
      if (visibleRef.current) onFocused(tab.id)
    }

    const onContextMenu = (event: Event): void => {
      if (!visibleRef.current) return
      onFocused(tab.id)
      const params = (event as unknown as {
        params?: {
          x?: number
          y?: number
          linkURL?: string
          srcURL?: string
          mediaType?: string
          hasImageContents?: boolean
          suggestedFilename?: string
          pageURL?: string
          selectionText?: string
          isEditable?: boolean
          editFlags?: { canUndo?: boolean; canRedo?: boolean; canCut?: boolean; canCopy?: boolean; canPaste?: boolean; canSelectAll?: boolean; canEditRichly?: boolean }
          linkText?: string
          misspelledWord?: string
          dictionarySuggestions?: string[]
          inputFieldType?: string
          formControlType?: string
          mediaFlags?: { isPaused?: boolean; isMuted?: boolean; isLooping?: boolean; isControlsVisible?: boolean; canToggleControls?: boolean; canSave?: boolean; hasAudio?: boolean; canShowPictureInPicture?: boolean; inError?: boolean }
        }
      }).params
      const rect = webview.getBoundingClientRect()
      const x = rect.left + (params?.x ?? 12)
      const y = rect.top + (params?.y ?? 12)
      const linkUrl = params?.linkURL?.trim()
      const sourceUrl = params?.srcURL?.trim()
      const mediaType = params?.mediaType ?? 'none'
      const hasImageContents = Boolean(params?.hasImageContents)
      const suggestedFilename = params?.suggestedFilename?.trim()
      const selectionText = params?.selectionText?.trim()
      const latestTab = latestTabRef.current
      const stripAffiliateParameters = useBrowserStore.getState().settings.privacy.stripAffiliateParameters
      const cleanLink = linkUrl ? cleanTrackingUrl(linkUrl, stripAffiliateParameters) : undefined
      const cleanPage = cleanTrackingUrl(latestTab.url, stripAffiliateParameters)

      const isImage = mediaType === 'image' && Boolean(sourceUrl)
      // Only a local page's own links lead to local files, as in Chrome.
      const pageIsLocal = isLocalFileTabUrl(latestTab.url)
      const canOpenLink = Boolean(linkUrl && isSafeLoadUrl(linkUrl) && (pageIsLocal || !isLocalFileTabUrl(linkUrl)))
      const canOpenSource = Boolean(sourceUrl && isSafeLoadUrl(sourceUrl) && (pageIsLocal || !isLocalFileTabUrl(sourceUrl)))
      const canSaveSource = Boolean(sourceUrl)
      const canCopyImage = isImage && hasImageContents
      // Kept current by the main process; no synchronous round trip on right-click.
      const { canGoBack, canGoForward } = latestTab
      const sourceKindLabel = isImage ? 'image' : mediaType === 'video' ? 'video' : mediaType === 'audio' ? 'audio' : 'media'
      const sourceDetail = sourceUrl
        ? suggestedFilename ??
          (sourceUrl.startsWith('data:')
            ? 'Embedded image'
            : sourceUrl.startsWith('blob:')
              ? 'Page-generated resource'
              : displayUrl(sourceUrl))
        : undefined

      const saveSourceToFiles = async (): Promise<void> => {
        if (!sourceUrl) return
        if (sourceUrl.startsWith('blob:') || sourceUrl.startsWith('data:')) {
          await webview.executeJavaScript(
            `(() => {
              const anchor = document.createElement('a')
              anchor.href = ${JSON.stringify(sourceUrl)}
              anchor.download = ${JSON.stringify(fallbackDownloadName(sourceUrl, suggestedFilename, mediaType))}
              anchor.style.display = 'none'
              ;(document.body ?? document.documentElement).appendChild(anchor)
              anchor.click()
              anchor.remove()
              return true
            })()`,
            true
          )
          return
        }

        const result = await window.vast.browser.downloadUrl(webview.getWebContentsId(), sourceUrl)
        if (!result.ok) {
          throw new Error(result.error || 'Could not save this resource.')
        }
      }

      const items: ContextMenuItem[] = []

      const misspelled = params?.isEditable ? params.misspelledWord?.trim() : undefined
      if (misspelled) {
        const suggestions = (params?.dictionarySuggestions ?? []).filter((item) => typeof item === 'string' && item.trim()).slice(0, 5)
        for (const suggestion of suggestions) {
          items.push({ id: `spell-${suggestion}`, label: suggestion, action: () => { webview.focus(); webview.replaceMisspelling(suggestion) } })
        }
        if (suggestions.length === 0) items.push({ id: 'spell-none', label: 'No spelling suggestions', disabled: true })
        items.push({
          id: 'spell-add',
          label: 'Add to dictionary',
          action: async () => {
            const result = await window.vast.browser.addToDictionary(webview.getWebContentsId(), misspelled)
            if (!result.ok) throw new Error(result.error || 'Could not add this word.')
          }
        })
        pushContextSeparator(items, 'spelling-separator')
      }

      // Password fields never offer copy or cut, as in Chrome.
      const passwordField = params?.inputFieldType === 'password' || params?.formControlType === 'input-password'
      if (params?.isEditable) {
        for (const [id, label, enabled] of [
          ['undo', 'Undo', params.editFlags?.canUndo],
          ['redo', 'Redo', params.editFlags?.canRedo],
          ['cut', 'Cut', params.editFlags?.canCut],
          ['copy', 'Copy', params.editFlags?.canCopy],
          ['paste', 'Paste', params.editFlags?.canPaste],
          ['selectAll', 'Select all', params.editFlags?.canSelectAll]
        ] as const) {
          if (passwordField && (id === 'cut' || id === 'copy')) continue
          items.push({ id: `edit-${id}`, label, disabled: enabled === false, action: () => { webview.focus(); webview[id]() } })
          if (id === 'paste' && params.editFlags?.canEditRichly) {
            items.push({ id: 'edit-paste-plain', label: 'Paste as plain text', shortcut: 'Ctrl/Cmd+Shift+V', disabled: enabled === false, action: () => { webview.focus(); webview.pasteAndMatchStyle() } })
          }
        }
        pushContextSeparator(items, 'edit-separator')
      }

      if (linkUrl) {
        pushContextItem(
          items,
          canOpenLink
            ? {
                id: 'open-link',
                label: 'Open link in new tab',
                detail: displayUrl(linkUrl),
                action: () => {
                  void createTab({ url: linkUrl, title: linkUrl, workspaceId: latestTab.workspaceId, groupId: latestTab.groupId, activate: false })
                }
              }
            : undefined
        )
        if (canOpenLink && !isLocalFileTabUrl(linkUrl)) {
          pushContextItem(items, {
            id: 'open-link-window',
            label: 'Open link in new window',
            action: async () => {
              const result = await window.vast.browser.detachTab({ url: linkUrl, title: linkUrl, sourceWorkspaceId: latestTab.workspaceId })
              if (!result.ok) throw new Error(result.error || 'Could not open a new window.')
            }
          })
          if (!isPrivate) {
            pushContextItem(items, {
              id: 'open-link-private',
              label: 'Open link in private workspace',
              action: () => openLinkInPrivateWorkspace(linkUrl)
            })
          }
          pushContextItem(items, {
            id: 'save-link',
            label: 'Save link as…',
            action: async () => {
              const result = await window.vast.browser.downloadUrl(webview.getWebContentsId(), linkUrl)
              if (!result.ok) throw new Error(result.error || 'Could not save this link.')
            }
          })
        }
        pushContextItem(items, {
          id: 'copy-link',
          label: 'Copy link address',
          detail: canOpenLink ? undefined : displayUrl(linkUrl),
          action: () => copyText(linkUrl)
        })
        const linkText = params?.linkText?.trim()
        if (linkText && linkText !== linkUrl && !isImage) {
          pushContextItem(items, {
            id: 'copy-link-text',
            label: 'Copy link text',
            action: () => copyText(linkText)
          })
        }
        if (cleanLink?.changed) {
          pushContextItem(items, {
            id: 'copy-clean-link',
            label: 'Copy clean link',
            detail: `Removed: ${cleanLink.removedParameters.join(', ')}`,
            action: () => copyText(cleanLink.url)
          })
        }
        if (canOpenLink) {
          pushContextSeparator(items, 'identity-link-separator')
          for (const workspace of useBrowserStore.getState().workspaces) {
            pushContextItem(items, {
              id: `open-link-identity-${workspace.id}`,
              label: `Open in ${workspace.name} identity`,
              detail: resolveWorkspaceIdentity(workspace).sessionMode,
              action: () => {
                void createTab({
                  url: linkUrl,
                  title: linkUrl,
                  workspaceId: latestTab.workspaceId,
                  identityWorkspaceId: workspace.id,
                  groupId: latestTab.groupId,
                  activate: true
                })
              }
            })
          }
        }
      }

      if (sourceUrl) {
        pushContextSeparator(items, 'media-separator')
        if (canCopyImage) {
          pushContextItem(items, {
            id: 'copy-image',
            label: 'Copy image',
            action: async () => {
              const result = await window.vast.browser.copyImageAt(webview.getWebContentsId(), params?.x ?? 0, params?.y ?? 0)
              if (!result.ok) {
                throw new Error(result.error || 'Could not copy this image.')
              }
            }
          })
        }
        if (isImage && canSaveSource) {
          pushContextItem(items, {
            id: 'save-image',
            label: 'Save image to files',
            detail: sourceDetail,
            action: saveSourceToFiles
          })
        }
        const mediaFlags = params?.mediaFlags
        if ((mediaType === 'video' || mediaType === 'audio') && mediaFlags && !mediaFlags.inError) {
          const mediaAction = (action: MediaElementAction): Promise<void> => runMediaElementAction(webview, params?.x ?? 0, params?.y ?? 0, action)
          pushContextItem(items, { id: 'media-play', label: mediaFlags.isPaused ? 'Play' : 'Pause', action: () => mediaAction(mediaFlags.isPaused ? 'play' : 'pause') })
          if (mediaFlags.hasAudio !== false) pushContextItem(items, { id: 'media-mute', label: mediaFlags.isMuted ? 'Unmute' : 'Mute', action: () => mediaAction(mediaFlags.isMuted ? 'unmute' : 'mute') })
          pushContextItem(items, { id: 'media-loop', label: mediaFlags.isLooping ? 'Stop looping' : 'Loop', action: () => mediaAction(mediaFlags.isLooping ? 'unloop' : 'loop') })
          if (mediaFlags.canToggleControls) pushContextItem(items, { id: 'media-controls', label: mediaFlags.isControlsVisible ? 'Hide controls' : 'Show controls', action: () => mediaAction(mediaFlags.isControlsVisible ? 'hide-controls' : 'show-controls') })
          if (mediaType === 'video' && mediaFlags.canShowPictureInPicture) pushContextItem(items, { id: 'media-pip', label: 'Picture in picture', action: () => mediaAction('picture-in-picture') })
          // Streams and DRM have no single file to save; Chromium says which can be.
          if (mediaFlags.canSave && /^https?:/i.test(sourceUrl)) {
            pushContextItem(items, { id: 'media-save', label: `Download ${sourceKindLabel}`, detail: sourceDetail, action: saveSourceToFiles })
          }
        }
        if (/^https?:/i.test(sourceUrl)) {
          pushContextItem(items, {
            id: 'copy-source-address',
            label: `Copy ${sourceKindLabel} address`,
            action: () => copyText(sourceUrl)
          })
        }
        if (canOpenSource) {
          pushContextItem(items, {
            id: 'open-source',
            label: `Open ${sourceKindLabel} in new tab`,
            detail: isImage ? undefined : sourceDetail,
            action: () => {
              void createTab({ url: sourceUrl, title: sourceUrl, workspaceId: latestTab.workspaceId, groupId: latestTab.groupId, activate: true })
            }
          })
        }
      }

      if (selectionText) {
        pushContextSeparator(items, 'selection-separator')
        pushContextItem(items, {
          id: 'copy-selection',
          label: 'Copy selection',
          action: () => copyText(selectionText)
        })
        if (!params?.isEditable) {
          const engine = getSearchEngine(useBrowserStore.getState().settings.defaultSearchEngine)
          const shortSelection = selectionText.length > 40 ? `${selectionText.slice(0, 40).trimEnd()}…` : selectionText
          pushContextItem(items, {
            id: 'search-selection',
            label: `Search ${engine.name} for “${shortSelection.replace(/\s+/g, ' ')}”`,
            action: () => runtime.openUrlInNewTab(engine.searchUrl.replace('%s', encodeURIComponent(selectionText.slice(0, 2_000))))
          })
          if (/^https?:/i.test(latestTab.url)) {
            pushContextItem(items, {
              id: 'copy-link-to-highlight',
              label: 'Copy link to highlight',
              action: async () => {
                const link = await textFragmentLinkForSelection(webview, latestTab.url)
                if (!link) throw new Error('Vast could not make a link to this text.')
                await copyText(link)
              }
            })
          }
        }
      }

      pushContextSeparator(items, 'navigation-separator')
      pushContextItem(
        items,
        canGoBack
          ? {
              id: 'back',
              label: 'Back',
              action: () => {
                noteUnloadIntent(webview, () => webview.goBack())
                webview.goBack()
              }
            }
          : undefined
      )
      pushContextItem(
        items,
        canGoForward
          ? {
              id: 'forward',
              label: 'Forward',
              action: () => {
                noteUnloadIntent(webview, () => webview.goForward())
                webview.goForward()
              }
            }
          : undefined
      )
      pushContextItem(items, {
        id: 'reload',
        label: 'Reload',
        shortcut: 'Ctrl/Cmd+R',
        action: () => {
          noteUnloadIntent(webview, () => webview.reload())
          webview.reload()
        }
      })
      pushContextItem(items, {
        id: 'find',
        label: 'Find in page',
        shortcut: 'Ctrl/Cmd+F',
        action: runtime.openFindUi
      })

      pushContextSeparator(items, 'page-actions-separator')
      pushContextItem(items, {
        id: 'copy-page-url',
        label: 'Copy page URL',
        action: () => copyText(latestTab.url)
      })
      if (cleanPage.changed) {
        pushContextItem(items, {
          id: 'copy-clean-page-url',
          label: 'Copy clean page URL',
          detail: `Removed: ${cleanPage.removedParameters.join(', ')}`,
          action: () => copyText(cleanPage.url)
        })
      }
      pushContextItem(items, {
        id: 'bookmark',
        label: 'Toggle bookmark',
        action: runtime.addCurrentBookmark
      })
      pushContextItem(items, {
        id: 'reading-list',
        label: 'Reading list',
        action: runtime.saveCurrentToReadingList
      })
      pushContextItem(items, {
        id: 'note-page',
        label: 'Create note',
        action: () => runtime.createNoteForActive()
      })
      if (selectionText) {
        pushContextItem(items, {
          id: 'quote-note',
          label: 'Save quote',
          action: () => {
            addNote({
              title: `Quote from ${latestTab.title}`,
              body: `> ${selectionText.replace(/\n/g, '\n> ')}\n\nSource: ${latestTab.url}`,
              url: latestTab.url,
              workspaceId: latestTab.workspaceId
            })
            useBrowserStore.getState().setActiveSidePanel('notes')
          }
        })
      }

      pushContextSeparator(items, 'secondary-actions-separator')
      if (/^https?:/i.test(latestTab.url) || isLocalFileTabUrl(latestTab.url)) {
        pushContextItem(items, {
          id: 'save-page',
          label: 'Save page as…',
          shortcut: 'Ctrl/Cmd+S',
          action: runtime.savePage
        })
      }
      pushContextItem(items, {
        id: 'print',
        label: 'Print page',
        shortcut: 'Ctrl/Cmd+P',
        action: runtime.printActive
      })
      if (viewSourceUrlFor(latestTab.url)) {
        pushContextItem(items, {
          id: 'view-source',
          label: 'View page source',
          shortcut: 'Ctrl/Cmd+U',
          action: runtime.viewSource
        })
      }

      pushContextSeparator(items, 'advanced-separator')
      pushContextItem(items, {
        id: 'mute-site',
        label: latestTab.muted ? 'Unmute this site' : 'Mute this site',
        action: runtime.toggleMuteActive
      })
      pushContextItem(items, {
        id: 'inspect',
        label: 'Inspect element',
        disabled: !useBrowserStore.getState().settings.advanced.developerMode,
        detail: useBrowserStore.getState().settings.advanced.developerMode ? undefined : 'Enable Developer Mode in Advanced settings',
        action: () => {
          if (typeof webview.inspectElement === 'function') {
            webview.inspectElement(params?.x ?? 0, params?.y ?? 0)
          } else {
            runtime.toggleDevTools()
          }
        }
      })

      if (!isPrivate) {
        const click = { selection: Boolean(selectionText), link: Boolean(linkUrl) }
        const extensionItems = getExtensionContributions().contextMenus.filter((item) => item.available && contextMenuApplies(item.contexts, click))
        if (extensionItems.length > 0) pushContextSeparator(items, 'extension-actions-separator')
        for (const item of extensionItems) pushContextItem(items, {
          id: `extension-${item.key}`,
          label: item.title,
          detail: item.extensionName,
          action: async () => { await window.vast.extensions.dispatchContribution(item.key, {
            tabId: latestTab.id,
            pageUrl: /^https?:\/\//i.test(latestTab.url) ? latestTab.url : undefined,
            linkUrl: linkUrl && /^https?:\/\//i.test(linkUrl) ? linkUrl.slice(0, 4_096) : undefined,
            selectionText: selectionText?.slice(0, 2_048)
          }) }
        })
      }

      const showMenu = (): void => {
        while (items[items.length - 1]?.separator) items.pop()

        openContextMenu({
          x,
          y,
          title: latestTab.title,
          items: items.map(item => item.action ? {
            ...item,
            action: () => {
              if (!(webview as HTMLElement).isConnected || !useBrowserStore.getState().tabs.some(candidate => candidate.id === latestTab.id)) {
                throw new Error('This tab is no longer available.')
              }
              // Resolve commands against the pane that opened the menu, including
              // split view and a tab switch while an asynchronous menu is visible.
              onFocused(latestTab.id)
              return item.action!()
            }
          } : item)
        })
      }

      // chrome.contextMenus entries of Chromium extensions in this tab's
      // workspace session; private workspaces load no extensions.
      let guestId: number | undefined
      try { guestId = isPrivate ? undefined : webview.getWebContentsId() } catch { guestId = undefined }
      if (guestId === undefined) { showMenu(); return }
      const ownerGuestId = guestId
      void window.vast.extensions.chromeContextMenu(ownerGuestId).then((result) => {
        const entries = result.ok ? result.items ?? [] : []
        if (entries.length > 0) pushContextSeparator(items, 'chrome-extension-actions-separator')
        for (const entry of entries) pushContextItem(items, {
          id: `chrome-extension-${entry.token}`,
          label: entry.label,
          detail: entry.group,
          disabled: !entry.enabled,
          action: async () => {
            const clicked = await window.vast.extensions.clickChromeContextMenu(ownerGuestId, entry.token)
            if (!clicked.ok) throw new Error(clicked.error ?? 'This extension menu action is no longer available.')
          }
        })
      }, () => undefined).finally(showMenu)
    }

    webview.addEventListener('did-start-loading', onStart)
    webview.addEventListener('did-stop-loading', onStop)
    webview.addEventListener('did-navigate', onNavigate)
    webview.addEventListener('did-navigate-in-page', onNavigate)
    webview.addEventListener('page-title-updated', onTitle)
    webview.addEventListener('page-favicon-updated', onFavicon)
    webview.addEventListener('did-fail-load', onFail)
    webview.addEventListener('render-process-gone', onGuestCrash)
    webview.addEventListener('destroyed', onGuestDestroyed)
    webview.addEventListener('dom-ready', onDomReady)
    webview.addEventListener('found-in-page', onFoundInPage)
    webview.addEventListener('ipc-message', onGuestIpcMessage)
    webview.addEventListener('media-started-playing', onMediaStarted)
    webview.addEventListener('media-paused', onMediaPaused)
    ;(webview as HTMLElement).addEventListener('mousedown', onMouseNavigation, true)
    ;(webview as HTMLElement).addEventListener('mouseup', onMouseNavigation, true)
    ;(webview as HTMLElement).addEventListener('auxclick', onMouseNavigation, true)
    ;(webview as HTMLElement).addEventListener('focus', onFocusedSurface)
    webview.addEventListener('context-menu', onContextMenu)
    const handlePdfCapture = (capture: PdfCaptureEvent): void => {
      let currentGuestId = webContentsIdRef.current
      if (!currentGuestId) {
        try {
          currentGuestId = webview.getWebContentsId()
          webContentsIdRef.current = currentGuestId
        } catch {
          return
        }
      }
      if (capture.guestWebContentsId !== currentGuestId) return
      const progress = capture.totalBytes > 0
        ? Math.max(0.12, Math.min(0.88, capture.receivedBytes / capture.totalBytes))
        : 0.2
      if (routedPdfCaptureIdsRef.current.has(capture.id)) {
        updateTab(tab.id, {
          status: capture.state === 'failed' ? 'error' : capture.state === 'ready' ? 'idle' : 'loading',
          progress: capture.state === 'failed' || capture.state === 'ready' ? 0 : progress,
          error: capture.state === 'failed'
            ? { code: 0, description: capture.error || 'PDF download failed.', validatedUrl: capture.sourceUrl }
            : undefined
        })
        return
      }
      routedPdfCaptureIdsRef.current.add(capture.id)
      const latestTab = latestTabRef.current
      const returnTo = latestTab.url && latestTab.url !== capture.sourceUrl ? latestTab.url : undefined
      updateTab(tab.id, {
        url: createPdfViewerUrl(capture.sourceUrl, { returnTo, resourceId: capture.id }),
        displayUrl: capture.sourceUrl,
        title: capture.filename || latestTab.title,
        status: capture.state === 'failed' ? 'error' : 'loading',
        progress: capture.state === 'failed' ? 0 : progress,
        canGoBack: Boolean(returnTo),
        canGoForward: false,
        error: capture.state === 'failed'
          ? { code: 0, description: capture.error || 'PDF download failed.', validatedUrl: capture.sourceUrl }
          : undefined
      })
      if (capture.state !== 'failed' && !isPrivate) {
        addHistoryEntry({
          tabId: latestTab.id,
          title: capture.filename || latestTab.title,
          url: capture.sourceUrl,
          favicon: latestTab.favicon
        })
      }
    }
    const unsubscribePdfCapture = window.vast.pdf.onCapture(handlePdfCapture)
    const unsubscribeNavigationState = window.vast.browser.onGuestNavigationState(onNavigationState)
    if (webContentsIdRef.current) {
      void window.vast.pdf.captures(webContentsIdRef.current).then((result) => {
        result.captures?.forEach(handlePdfCapture)
      }).catch(() => undefined)
    }

    return () => {
      // React may run passive cleanup after Electron has already detached the
      // custom element. Calling getURL/getWebContentsId at that point throws,
      // so cleanup only consumes values captured while the guest was alive.
      const currentUrl = lastKnownUrlRef.current || latestTabRef.current.url
      const currentState = useBrowserStore.getState()
      const tabWasClosed = !currentState.tabs.some((item) => item.id === tab.id)
      const clearSelected = hostMatchesList(currentUrl, currentState.settings.privacy.clearSiteDataOnClose)
      const currentSite = siteDomain(currentUrl)
      const anotherSiteTabIsOpen = currentState.tabs.some((item) => item.id !== tab.id && siteDomain(item.url) === currentSite)
      if (tabWasClosed && clearSelected && !anotherSiteTabIsOpen) {
        const origin = webOriginFor(currentUrl)?.origin
        if (origin) void window.vast.privacy.clearSiteData(origin, webContentsIdRef.current).catch(() => undefined)
      }
      webview.removeEventListener('did-start-loading', onStart)
      webview.removeEventListener('did-stop-loading', onStop)
      webview.removeEventListener('did-navigate', onNavigate)
      webview.removeEventListener('did-navigate-in-page', onNavigate)
      webview.removeEventListener('page-title-updated', onTitle)
      webview.removeEventListener('page-favicon-updated', onFavicon)
      webview.removeEventListener('did-fail-load', onFail)
      webview.removeEventListener('render-process-gone', onGuestCrash)
      webview.removeEventListener('destroyed', onGuestDestroyed)
      webview.removeEventListener('dom-ready', onDomReady)
      webview.removeEventListener('found-in-page', onFoundInPage)
      webview.removeEventListener('ipc-message', onGuestIpcMessage)
      webview.removeEventListener('media-started-playing', onMediaStarted)
      webview.removeEventListener('media-paused', onMediaPaused)
      ;(webview as HTMLElement).removeEventListener('mousedown', onMouseNavigation, true)
      ;(webview as HTMLElement).removeEventListener('mouseup', onMouseNavigation, true)
      ;(webview as HTMLElement).removeEventListener('auxclick', onMouseNavigation, true)
      ;(webview as HTMLElement).removeEventListener('focus', onFocusedSurface)
      webview.removeEventListener('context-menu', onContextMenu)
      unsubscribePdfCapture()
      unsubscribeNavigationState()
      window.clearTimeout(mediaPauseTimer)
      domReadyRef.current = false
      register(tab.id, undefined)
      setMediaActive(tab.id, false)
    }
  }, [addHistoryEntry, addNote, createTab, isPrivate, onFocused, openContextMenu, register, runtime, setFindOpen, setFindResult, setMediaActive, tab.groupId, tab.id, tab.workspaceId, updateTab, upsertSiteMemory])


  useEffect(() => {
    const webview = ref.current
    if (!webview || !domReadyRef.current) return
    const currentUrl = lastKnownUrlRef.current || tab.url
    void window.vast.privacy.configureIdentity(webview.getWebContentsId(), identity, currentUrl, identitySeed).catch(() => undefined)
  }, [identity, identitySeed, privacySettings.webRtcExceptions, privacySettings.webRtcPolicy, tab.url])

  useEffect(() => {
    const webview = ref.current
    if (!webview || isInternalUrl(tab.url)) return
    const previousUrl = previousTabUrlRef.current
    previousTabUrlRef.current = tab.url
    // While the mount-time replay of a window.open navigation owns this exact
    // URL, the plain load path must not race it with a metadata-free request.
    // Any different URL takes over through the normal path immediately.
    if (initialReplayPendingRef.current && tab.url === initialUrlRef.current) return
    initialReplayPendingRef.current = false
    if (guestNavigationUrlsRef.current.consume(tab.url)) return
    // The guest already received its initial URL at mount. Replaying it at
    // dom-ready would undo any redirect that committed during the first load.
    if (tab.url === previousUrl) return
    pendingUrlRef.current = null
    if (!domReadyRef.current) {
      // A first navigation that becomes a download never reaches dom-ready.
      // Start a replacement as soon as the guest accepts calls. Defer only
      // when the guest is not attached yet. Electron reports started loads
      // that fail or abort through its navigation events.
      try {
        void webview.loadURL(tab.url).catch(() => undefined)
      } catch {
        pendingUrlRef.current = tab.url
      }
      return
    }
    try {
      const currentUrl = webview.getURL()
      // Chromium clears a guest's committed URL when a navigation becomes a
      // download. An empty URL must not strand that tab: the next omnibar
      // navigation still needs an explicit loadURL call.
      if (currentUrl === tab.url) return
      void webview.loadURL(tab.url).catch((error) => {
        console.warn('[webview] Failed to navigate:', error)
      })
    } catch {
      pendingUrlRef.current = tab.url
    }
  }, [tab.url])

  useEffect(() => {
    const webview = ref.current
    if (!webview) return
    try {
      webview.setZoomFactor(tab.zoom)
    } catch (error) {
      console.warn('[webview] Failed to set zoom:', error)
    }
  }, [tab.zoom])

  useEffect(() => {
    const webview = ref.current as (Electron.WebviewTag & { setAudioMuted?: (muted: boolean) => void }) | null
    try {
      webview?.setAudioMuted?.(Boolean(tab.muted))
    } catch {
      // dom-ready will apply the stored muted state.
    }
  }, [tab.muted])

  return (
    <div
      className={`browser-webview-frame ${puristSafeSpace && puristSafeSpaceVisible ? 'is-purist-safe-space-visible' : ''}`}
      data-awaiting-page-paint={awaitingPagePaint || undefined}
      style={{
        display: visible || keepPainted ? 'grid' : 'none',
        width: '100%',
        height: '100%'
      }}
    >
      <div className="purist-scroll-safe-space" aria-hidden="true" />
      <webview
        ref={mountWebview}
        data-tab-id={tab.id}
        preload={window.vast.app.guestPreloadUrl}
        partition={partition}
        webpreferences="transparent=no"
        className="browser-webview"
        style={{ width: '100%', height: '100%' }}
      />
    </div>
  )
}

export const WebviewSurface = memo(WebviewSurfaceComponent)
