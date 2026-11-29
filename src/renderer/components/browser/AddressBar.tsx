import {
  KeyRound,
  ArrowLeft,
  ArrowRight,
  Bookmark,
  ChevronsUpDown,
  Database,
  Cookie,
  EyeOff,
  FileText,
  Gauge,
  History,
  Info,
  Lock,
  Minus,
  MoreHorizontal,
  PanelRightOpen,
  Plus,
  Printer,
  Puzzle,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Star,
  Wifi,
  X
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import {
  INTERNAL_AUTOMATION_URL,
  INTERNAL_AVIDAE_URL,
  INTERNAL_DIAGNOSTICS_URL,
  INTERNAL_EXTENSIONS_URL,
  INTERNAL_NEW_TAB_URL,
  INTERNAL_NOTES_URL,
  INTERNAL_NETWORK_URL,
  INTERNAL_SESSION_TIMELINE_URL,
  SEARCH_ENGINES
} from '../../../shared/constants'
import { getFeatureState, VastFeatures, type FeatureState } from '../../../shared/feature-gates'
import { findOwnTabBookmark } from '../../../shared/bookmark-identity'
import type { BrowserSettings, SiteInformation } from '../../../shared/types'
import { useBrowserRuntime } from '../../app/browser-runtime'
import { displayUrl, getEffectiveTabUrl, hostnameFor, isInternalUrl, isLikelySearch, resolveAddressInput, searchShortcutHint, tabSecurityLevel } from '../../lib/url'
import { useBrowserStore, selectActiveTab, selectActiveWorkspace } from '../../store/browser-store'
import { useExtensionContributions } from '../../extensions/extension-runtime'
import { parseChromeWebStoreListingUrl } from '../../../shared/chrome-web-store'
import { installDetail } from '../extensions/install-review'
import { useVastConfirm } from '../ui/useVastConfirm'
import { VideoAudioMark } from '../avidae/VideoAudioBrand'
import { Favicon } from '../ui/Favicon'
import { IconButton } from '../ui/IconButton'
import { openPasswordOffer, usePasswordUi } from '../../lib/password-ui'
import { INTERNAL_PASSWORDS_URL } from '../../../shared/constants'
import { VastButton } from '../ui/VastButton'
import { VastMenuItem } from '../ui/VastMenuItem'
import { ExtensionsToolbarMenu } from './ExtensionsToolbarMenu'
import { usePresence, useRetained } from '../../lib/motion'
import { useDismiss } from '../../lib/use-dismiss'
import { SitePermissionControls } from './SitePermissionControls'
import { CaptureChip } from '../ui/CaptureIndicator'

interface AddressSuggestion {
  type: 'Bookmark' | 'History' | 'Search' | 'Tab'
  title: string
  url: string
  favicon?: string
  /** For "Switch to tab": the open tab this suggestion activates. */
  tabId?: string
}

const MAX_TAB_SUGGESTIONS = 3

function addressValueForTab(url: string): string {
  if (url === INTERNAL_NEW_TAB_URL) return ''
  return getEffectiveTabUrl(url)
}

export function AddressBar({
  compact = false,
  variant = 'default',
  onFocusChange
}: {
  compact?: boolean
  showDeveloperTools?: boolean
  variant?: 'default' | 'purist'
  onFocusChange?: (focused: boolean) => void
}): JSX.Element {
  const runtime = useBrowserRuntime()
  const confirm = useVastConfirm()
  const activeTab = useBrowserStore(selectActiveTab)
  const activeWorkspace = useBrowserStore(selectActiveWorkspace)
  const extensionContributions = useExtensionContributions()
  const extensionToolbar = activeWorkspace?.isPrivate || activeWorkspace?.identity?.sessionMode === 'ephemeral' ? [] : extensionContributions.toolbar
  const history = useBrowserStore((state) => state.history)
  const bookmarks = useBrowserStore((state) => state.bookmarks)
  const defaultSearchEngine = useBrowserStore((state) => state.settings.defaultSearchEngine)
  const labs = useBrowserStore((state) => state.settings.labs)
  const featureContextSettings = useMemo(() => ({ labs }) as BrowserSettings, [labs])
  const privacySettings = useBrowserStore((state) => state.settings.privacy)
  const updateSettings = useBrowserStore((state) => state.updateSettings)
  const forgetSite = useBrowserStore((state) => state.forgetSite)
  const setActiveSidePanel = useBrowserStore((state) => state.setActiveSidePanel)
  const sidePanelOpen = useBrowserStore((state) => state.sidePanelOpen)
  const setSidePanelOpen = useBrowserStore((state) => state.setSidePanelOpen)
  const setSettingsOpen = useBrowserStore((state) => state.setSettingsOpen)
  const setSmartUnloadOpen = useBrowserStore((state) => state.setSmartUnloadOpen)
  const [value, setValue] = useState('')
  const [focused, setFocused] = useState(false)
  // Suggestions follow typing only: text the browser put in the field (the
  // page address after a tab switch) never opens them.
  const [edited, setEdited] = useState(false)
  const [selectedSuggestion, setSelectedSuggestion] = useState(-1)
  const [siteInfoOpen, setSiteInfoOpen] = useState(false)
  const [siteInfo, setSiteInfo] = useState<SiteInformation | null>(null)
  const [siteInfoRevision, setSiteInfoRevision] = useState(0)
  const [siteInfoError, setSiteInfoError] = useState<string | null>(null)
  const [overflowOpen, setOverflowOpen] = useState(false)
  const [extensionsOpen, setExtensionsOpen] = useState(false)
  const [pdfDropActive, setPdfDropActive] = useState(false)
  const [cwsInstallPending, setCwsInstallPending] = useState(false)
  const [cwsInstallError, setCwsInstallError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const suggestionListRef = useRef<HTMLDivElement | null>(null)
  const selectOnPointerClickRef = useRef(false)
  const blurTimerRef = useRef<number | undefined>(undefined)

  useLayoutEffect(() => {
    setValue(activeTab ? addressValueForTab(activeTab.url) : '')
    setEdited(false)
  }, [activeTab?.id, activeTab?.url])

  // Switching to a page hands focus to it, like Chrome; a New Tab page keeps
  // the address bar focused.
  useLayoutEffect(() => {
    if (activeTab && activeTab.url !== INTERNAL_NEW_TAB_URL && document.activeElement === inputRef.current) inputRef.current?.blur()
    if (activeTab?.url !== INTERNAL_NEW_TAB_URL) setFocused(false)
  }, [activeTab?.id])

  useEffect(() => {
    if (!siteInfoOpen || !activeTab) return
    const url = getEffectiveTabUrl(activeTab.url)
    if (isInternalUrl(activeTab.url)) {
      setSiteInfo({
        kind: 'internal', url: activeTab.url, secure: false, certificateStatus: 'not-applicable', security: 'neutral', cookieCount: 0,
        serviceWorkerCount: 0,
        storage: { cookies: 0, localStorageEntries: 0, indexedDBDatabases: 0, serviceWorkers: 0 },
        permissions: [], blocked: { trackers: 0 }, interventionsDisabled: false
      })
      setSiteInfoError(null)
      return
    }
    const webContentsId = runtime.getActiveWebContentsId()
    if (!webContentsId) {
      setSiteInfo(null)
      setSiteInfoError('Page details are unavailable while this tab is sleeping or loading.')
      return
    }
    let cancelled = false
    setSiteInfo(null)
    setSiteInfoError(null)
    void window.vast.privacy.getSiteInformation(webContentsId, url).then((result) => {
      if (cancelled) return
      if (result.ok && result.info) setSiteInfo(result.info)
      else setSiteInfoError(result.error ?? 'Could not read site information.')
    })
    return () => { cancelled = true }
  }, [activeTab, runtime, siteInfoOpen, siteInfoRevision])

  useEffect(() => {
    let frame: number | undefined
    const focus = (): void => {
      window.cancelAnimationFrame(frame ?? 0)
      const tabId = selectActiveTab(useBrowserStore.getState())?.id
      frame = window.requestAnimationFrame(() => {
        if (selectActiveTab(useBrowserStore.getState())?.id !== tabId) return
        inputRef.current?.focus()
        inputRef.current?.select()
      })
    }
    window.addEventListener('vast-focus-address', focus)
    return () => {
      window.cancelAnimationFrame(frame ?? 0)
      window.clearTimeout(blurTimerRef.current)
      window.removeEventListener('vast-focus-address', focus)
    }
  }, [])

  const suggestions = useMemo(() => {
    const query = value.toLowerCase().trim()
    if (!focused || !edited || query.length < 1) return []
    const shortcut = searchShortcutHint(value)
    // Open tabs first, as Chrome's "Switch to this tab". Read once per
    // keystroke, not subscribed: tab progress must not re-rank the list.
    const state = useBrowserStore.getState()
    const openTabs: AddressSuggestion[] = state.tabs
      .filter((tab) => tab.id !== activeTab?.id && tab.workspaceId === activeTab?.workspaceId && !isInternalUrl(tab.url))
      .map((tab): AddressSuggestion => ({ type: 'Tab', title: tab.title || displayUrl(tab.url), url: getEffectiveTabUrl(tab.url), favicon: tab.favicon, tabId: tab.id }))
      .filter((item) => `${item.title} ${item.url}`.toLowerCase().includes(query))
      .slice(0, MAX_TAB_SUGGESTIONS)
    const seen = new Set(openTabs.map((item) => item.url))
    const matchedItems: AddressSuggestion[] = [
      ...openTabs,
      ...[
        ...bookmarks.map((item): AddressSuggestion => ({ type: 'Bookmark', title: item.title, url: item.url, favicon: item.favicon })),
        ...history.map((item): AddressSuggestion => ({ type: 'History', title: item.title, url: item.url, favicon: item.favicon }))
      ]
        .filter((item) => `${item.title} ${item.url}`.toLowerCase().includes(query))
        .sort((a, b) => {
          const aExact = a.title.toLowerCase().startsWith(query) || a.url.toLowerCase().includes(query)
          const bExact = b.title.toLowerCase().startsWith(query) || b.url.toLowerCase().includes(query)
          return Number(bExact) - Number(aExact)
        })
        // One row per address: a bookmark wins over the same history entry.
        .filter((item) => {
          if (seen.has(item.url)) return false
          seen.add(item.url)
          return true
        })
        .slice(0, 6)
    ]

    if (isLikelySearch(value)) {
      const url = resolveAddressInput(value, defaultSearchEngine)
      matchedItems.unshift({
        type: 'Search',
        title: shortcut ? `Search ${shortcut.name}` : `Search ${SEARCH_ENGINES.find((engine) => engine.id === defaultSearchEngine)?.name ?? 'the web'}`,
        url
      })
    }
    return matchedItems
  }, [activeTab?.id, activeTab?.workspaceId, bookmarks, defaultSearchEngine, edited, focused, history, value])

  const chooseSuggestion = (item: AddressSuggestion): void => {
    if (item.type === 'Tab' && item.tabId) runtime.switchToTab(item.tabId)
    else runtime.navigateActive(item.url)
  }

  // Paste and go / Paste and search, as in Chrome's omnibox menu. The
  // clipboard is read only for this menu, from the person's right-click.
  const openAddressMenu = (event: ReactMouseEvent<HTMLInputElement>): void => {
    event.preventDefault()
    const input = event.currentTarget
    const x = event.clientX
    const y = event.clientY
    void window.vast.browser.readClipboardText().then((result) => {
      const text = result.ok ? (result.text ?? '').trim().slice(0, 32_768) : ''
      const pasteIsSearch = Boolean(text) && isLikelySearch(text)
      const hasSelection = input.selectionStart !== input.selectionEnd
      useBrowserStore.getState().openContextMenu({
        x,
        y,
        items: [
          { id: 'address-cut', label: 'Cut', disabled: !hasSelection, action: () => { input.focus(); document.execCommand('cut') } },
          { id: 'address-copy', label: 'Copy', disabled: !hasSelection, action: () => { input.focus(); document.execCommand('copy') } },
          { id: 'address-paste', label: 'Paste', disabled: !text, action: () => { input.focus(); document.execCommand('insertText', false, text) } },
          {
            id: 'address-paste-go',
            label: pasteIsSearch ? 'Paste and search' : 'Paste and go',
            disabled: !text,
            action: () => {
              runtime.navigateActive(text)
              input.blur()
            }
          },
          { id: 'address-separator', label: '', separator: true },
          { id: 'address-select-all', label: 'Select all', disabled: !value, action: () => { input.focus(); input.select() } }
        ]
      })
    })
  }
  // The list itself updates instantly per keystroke; only the container
  // reveals and withdraws, and while it withdraws it shows its last results.
  const suggestionsPresence = usePresence(suggestions.length > 0)
  const shownSuggestions = useRetained(suggestions.length > 0 ? suggestions : null, suggestionsPresence.mounted) ?? []
  const animateSuggestions = suggestionsPresence.ref('suggest')
  const attachSuggestionList = useCallback((list: HTMLDivElement | null) => {
    suggestionListRef.current = list
    animateSuggestions(list)
  }, [animateSuggestions])
  const siteInfoPresence = usePresence(siteInfoOpen && Boolean(activeTab))
  const overflowPresence = usePresence(overflowOpen)
  const overflowRef = useRef<HTMLDivElement | null>(null)
  useDismiss(overflowOpen, overflowRef, () => setOverflowOpen(false))

  useLayoutEffect(() => {
    setSelectedSuggestion(-1)
    const list = suggestionListRef.current
    if (list && !list.inert) list.scrollTop = 0
  }, [value])

  useLayoutEffect(() => {
    suggestionListRef.current?.children[selectedSuggestion]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selectedSuggestion])

  const effectiveActiveUrl = activeTab ? getEffectiveTabUrl(activeTab.url) : undefined
  const cwsListing = activeTab && activeTab.status !== 'loading' ? parseChromeWebStoreListingUrl(activeTab.url) : undefined
  const activeTabUsesExternalSource = Boolean(activeTab && effectiveActiveUrl && effectiveActiveUrl !== activeTab.url)

  const security = activeTab ? tabSecurityLevel(activeTab) : 'neutral'
  const isLoading = activeTab?.status === 'loading'
  const showLoadingProgress = Boolean(activeTab && (activeTab.status === 'loading' || activeTab.progress > 0))
  const loadingProgress = activeTab
    ? Math.min(1, Math.max(activeTab.status === 'loading' ? 0.08 : 0, activeTab.progress))
    : 0
  // Chrome's key icon: an offer to save waiting for an answer, or saved logins for the page.
  const passwordUi = usePasswordUi()
  const activeWebContentsId = runtime.getActiveWebContentsId()
  const passwordOffer = activeWebContentsId ? passwordUi.offers.get(activeWebContentsId) : undefined
  const passwordSaved = activeWebContentsId ? passwordUi.savedCounts.get(activeWebContentsId) : undefined
  const passwordKey = passwordOffer
    ? { offer: passwordOffer, host: passwordOffer.host }
    : passwordSaved && passwordSaved.count > 0 && activeTab && !isInternalUrl(activeTab.url) ? { offer: undefined, host: passwordSaved.host } : undefined
  const isBookmarked = Boolean(
    activeTab &&
      effectiveActiveUrl &&
      !isInternalUrl(effectiveActiveUrl) &&
      Boolean(findOwnTabBookmark(bookmarks, effectiveActiveUrl, activeTab.workspaceId))
  )
  const featureStates = useMemo(
    () => ({
      avidae: getFeatureState(VastFeatures.Avidae, { settings: featureContextSettings }),
      automation: getFeatureState(VastFeatures.Automation, { settings: featureContextSettings }),
      networkDevices: getFeatureState(VastFeatures.NetworkDevices, { settings: featureContextSettings }),
      advancedDiagnostics: getFeatureState(VastFeatures.AdvancedDiagnostics, { settings: featureContextSettings }),
      sessionTimeline: getFeatureState(VastFeatures.SessionTimeline, { settings: featureContextSettings })
    }),
    [featureContextSettings]
  )
  const featureBadge = (state: FeatureState): string | undefined => {
    // Turned off in Labs: shown grayed out, without a badge.
    if (state.state === 'ComingSoon') return 'Soon'
    return undefined
  }
  const activateFeatureAction = (state: FeatureState, action: () => void): void => {
    if (!state.available) {
      if (state.internalUrl) runtime.openUrlInNewTab(state.internalUrl)
      else setSettingsOpen(true)
      return
    }
    action()
  }

  // Right-click or press and hold Back/Forward for the tab's history (Chrome).
  const historyHoldRef = useRef<number | undefined>(undefined)
  const historyHoldOpenedRef = useRef(false)
  const historyMenuHandlers = (direction: 'back' | 'forward') => ({
    onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => {
      event.preventDefault()
      const rect = event.currentTarget.getBoundingClientRect()
      runtime.showHistoryMenu(direction, rect.left, rect.bottom + 4)
    },
    onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0) return
      historyHoldOpenedRef.current = false
      const rect = event.currentTarget.getBoundingClientRect()
      window.clearTimeout(historyHoldRef.current)
      historyHoldRef.current = window.setTimeout(() => {
        historyHoldOpenedRef.current = true
        runtime.showHistoryMenu(direction, rect.left, rect.bottom + 4)
      }, 500)
    },
    onPointerUp: () => window.clearTimeout(historyHoldRef.current),
    onPointerLeave: () => window.clearTimeout(historyHoldRef.current),
    onClickCapture: (event: ReactMouseEvent<HTMLButtonElement>) => {
      // A press that opened the menu does not also navigate.
      if (historyHoldOpenedRef.current) {
        event.preventDefault()
        event.stopPropagation()
        historyHoldOpenedRef.current = false
      }
    }
  })

  const dragContainsFiles = (event: ReactDragEvent<HTMLFormElement>): boolean =>
    Array.from(event.dataTransfer.types).includes('Files')
  // A link dragged from a page or another app navigates, as in Chrome.
  const dragContainsLink = (event: ReactDragEvent<HTMLFormElement>): boolean =>
    !dragContainsFiles(event) && Array.from(event.dataTransfer.types).includes('text/uri-list')

  const handleFileDragOver = (event: ReactDragEvent<HTMLFormElement>): void => {
    if (dragContainsLink(event)) {
      event.preventDefault()
      event.dataTransfer.dropEffect = 'link'
      return
    }
    if (!dragContainsFiles(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    setPdfDropActive(true)
  }

  const handleFileDrop = (event: ReactDragEvent<HTMLFormElement>): void => {
    if (dragContainsLink(event)) {
      event.preventDefault()
      const link = event.dataTransfer.getData('text/uri-list').split(/\r?\n/).find((line) => line.trim() && !line.startsWith('#'))?.trim()
      // Only web links: a dropped javascript: or data: URL never runs.
      if (link && /^https?:\/\//i.test(link)) {
        runtime.navigateActive(link)
        inputRef.current?.blur()
      }
      return
    }
    if (!dragContainsFiles(event)) return
    event.preventDefault()
    setPdfDropActive(false)
    const file = event.dataTransfer.files.item(0)
    if (!file) return
    // One file opens in this tab; more open in new tabs (Chrome's drop on the omnibox).
    if (event.dataTransfer.files.length !== 1 || !file.name.toLowerCase().endsWith('.pdf')) {
      runtime.openDroppedFiles(Array.from(event.dataTransfer.files), true)
      inputRef.current?.blur()
      return
    }
    void window.vast.pdf.openLocalFile(file).then((result) => {
      if (!result.ok || !result.viewerUrl) return
      runtime.navigateActive(result.viewerUrl)
      inputRef.current?.blur()
    })
  }

  const installFromCurrentStoreTab = async (): Promise<void> => {
    const guestId = runtime.getActiveWebContentsId()
    if (!guestId) return
    setCwsInstallPending(true)
    setCwsInstallError(null)
    try {
      const prepared = await window.vast.extensions.prepareCwsCurrentTab(guestId)
      if (!prepared.ok || !prepared.preview) throw new Error(prepared.error ?? 'Could not prepare this extension.')
      const preview = prepared.preview
      const approved = await confirm(`${preview.isUpdate ? 'Update' : 'Install'} ${preview.name}?`, installDetail(preview), preview.isUpdate ? 'Update' : 'Install')
      if (!approved) { await window.vast.extensions.cancelInstall(preview.token); return }
      const result = await window.vast.extensions.confirmInstall(preview.token)
      if (!result.ok) throw new Error(result.error ?? 'Could not install this extension.')
    } catch (error) {
      setCwsInstallError(error instanceof Error ? error.message : 'Could not install this extension.')
    } finally {
      setCwsInstallPending(false)
    }
  }

  return (
    <div className={`address-bar-row drag relative z-30 flex shrink-0 items-center px-4 ${variant === 'purist' ? 'address-bar-purist' : ''} ${compact ? 'h-[46px] gap-2' : 'h-[68px] gap-3'}`}>
      {compact && variant !== 'purist' && window.vast.app.platform === 'win32' && (
        <div className="vertical-window-controls-clearance no-drag absolute inset-y-0 right-0" aria-hidden="true" />
      )}
      <div className={`address-bar-controls no-drag flex items-center gap-1 ${compact ? 'is-compact' : ''}`}>
        {extensionToolbar.slice(0, 3).map((action) => (
          <IconButton key={action.key} tooltip={`${action.title} — ${action.extensionName}`} disabled={action.enabled === false || !action.available} onClick={() => { void window.vast.extensions.dispatchContribution(action.key) }}>
            {action.iconDataUrl ? <img src={action.iconDataUrl} alt="" draggable={false} className="h-4 w-4 object-contain" /> : <Puzzle className="h-4 w-4" />}
          </IconButton>
        ))}
        <IconButton
          tooltip="Back"
          disabled={!activeTab?.canGoBack}
          onClick={runtime.goBack}
          {...historyMenuHandlers('back')}
        >
          <ArrowLeft className="h-4 w-4" />
        </IconButton>
        <IconButton
          tooltip="Forward"
          disabled={!activeTab?.canGoForward}
          onClick={runtime.goForward}
          {...historyMenuHandlers('forward')}
        >
          <ArrowRight className="h-4 w-4" />
        </IconButton>
        <IconButton tooltip={isLoading ? 'Stop' : 'Reload'} onClick={isLoading ? runtime.stop : runtime.reload}>
          {isLoading ? <X className="h-4 w-4" /> : <RefreshCw className="h-4 w-4" />}
        </IconButton>
      </div>

      <form
        className={`address-bar-form no-drag relative min-w-0 flex-1 ${compact ? 'is-compact' : ''} ${pdfDropActive ? 'is-pdf-drop-target' : ''}`}
        onDragEnter={handleFileDragOver}
        onDragOver={handleFileDragOver}
        onDragLeave={(event) => {
          const nextTarget = event.relatedTarget
          if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) setPdfDropActive(false)
        }}
        onDrop={handleFileDrop}
        onSubmit={(event) => {
          event.preventDefault()
          const suggestion = selectedSuggestion >= 0 ? suggestions[selectedSuggestion] : undefined
          if (suggestion) chooseSuggestion(suggestion)
          else runtime.navigateActive(value)
          inputRef.current?.blur()
        }}
      >
        <div
          className={`vast-top-address absolute inset-x-0 top-0 transition-[background-color,border-color,box-shadow] duration-150 ${variant === 'purist' ? 'vast-top-address-purist' : ''} ${pdfDropActive ? 'ring-2 ring-vast-cyan/55 bg-vast-cyan/8' : ''} ${suggestionsPresence.mounted ? 'has-suggestions' : ''}`}
        >
          <div
            className="address-bar-field relative flex items-center gap-3"
            onClick={(event) => {
              if (event.target instanceof Element && event.target.closest('input, button')) return
              inputRef.current?.focus()
              inputRef.current?.select()
            }}
          >
            {activeTab && <Favicon url={activeTab.url} favicon={activeTab.favicon} title={activeTab.title} />}
            <button
              type="button"
              title="Site information"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setExtensionsOpen(false)
                setOverflowOpen(false)
                setSiteInfoOpen((value) => !value)
              }}
              className="grid h-6 w-6 place-items-center rounded-control text-vast-cyan transition hover:bg-white/10"
            >
              {security === 'secure' ? (
                <Lock className="h-3.5 w-3.5" aria-label="Connection is secure" />
              ) : security === 'neutral' ? (
                <Info className="h-3.5 w-3.5 text-vast-soft" aria-label="View site information" />
              ) : (
                <ShieldAlert className={`h-3.5 w-3.5 ${security === 'error' ? 'text-red-300' : 'text-vast-amber'}`} aria-label={security === 'error' ? 'This page could not load securely' : 'Not secure'} />
              )}
            </button>
            <input
              ref={inputRef}
              value={value}
              onContextMenu={openAddressMenu}
              onPointerDown={(event) => {
                selectOnPointerClickRef.current = event.button === 0 && document.activeElement !== event.currentTarget
              }}
              onClick={(event) => {
                if (!selectOnPointerClickRef.current) return
                selectOnPointerClickRef.current = false
                event.currentTarget.select()
              }}
              onFocus={(event) => {
                window.clearTimeout(blurTimerRef.current)
                setSelectedSuggestion(-1)
                setFocused(true)
                event.currentTarget.select()
                onFocusChange?.(true)
              }}
              onBlur={() => {
                selectOnPointerClickRef.current = false
                window.clearTimeout(blurTimerRef.current)
                blurTimerRef.current = window.setTimeout(() => {
                  setFocused(false)
                  onFocusChange?.(false)
                }, 120)
              }}
              onChange={(event) => {
                setValue(event.target.value)
                setEdited(true)
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown' && suggestions.length > 0) {
                  event.preventDefault()
                  setSelectedSuggestion((index) => index >= suggestions.length - 1 ? 0 : index + 1)
                } else if (event.key === 'ArrowUp' && suggestions.length > 0) {
                  event.preventDefault()
                  setSelectedSuggestion((index) => index <= 0 ? suggestions.length - 1 : index - 1)
                } else if (event.key === 'Enter' && event.altKey && value.trim()) {
                  // Alt+Enter opens the address in a new tab (Chrome).
                  event.preventDefault()
                  const suggestion = selectedSuggestion >= 0 ? suggestions[selectedSuggestion] : undefined
                  runtime.openUrlInNewTab(suggestion && suggestion.type !== 'Tab' ? suggestion.url : value)
                  inputRef.current?.blur()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  setSelectedSuggestion(-1)
                  setValue(activeTab ? addressValueForTab(activeTab.url) : '')
                  setEdited(false)
                  inputRef.current?.blur()
                }
              }}
              placeholder={pdfDropActive ? 'Drop PDF to open' : 'Search or enter address'}
              className={`address-bar-input min-w-0 flex-1 bg-transparent text-[14px] font-medium outline-hidden transition-colors duration-150 placeholder:text-vast-soft ${
                focused ? 'text-white' : 'text-white/45'
              }`}
            />
            <div className="flex items-center gap-2">
              {value && isLikelySearch(value) && (
                <span className="hidden rounded-control bg-vast-cyan/10 px-2 py-1 text-[11px] font-medium text-vast-cyan md:inline">
                  {searchShortcutHint(value)?.name ?? SEARCH_ENGINES.find((engine) => engine.id === defaultSearchEngine)?.name ?? 'Search'}
                </span>
              )}
              <ChevronsUpDown className="address-bar-disclosure h-3.5 w-3.5 text-white/30" />
            </div>
          </div>

          {suggestionsPresence.mounted && (
            <div ref={attachSuggestionList} data-address-suggestions="" className="address-suggestions overflow-y-auto overscroll-contain">
              {shownSuggestions.map((item, index) => (
                <button
                  type="button"
                  key={`${item.type}-${item.url}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    chooseSuggestion(item)
                    setSelectedSuggestion(-1)
                    setFocused(false)
                  }}
                  className={`address-suggestion flex w-full items-center gap-3 py-1.5 text-left ${
                    index === selectedSuggestion ? 'is-selected' : ''
                  }`}
                >
                  {item.type === 'Search' ? <Search className="address-suggestion-meta h-4 w-4 shrink-0" /> : <Favicon url={item.url} favicon={item.favicon} title={item.title} className="shrink-0" />}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm">{item.title}</div>
                    <div className="address-suggestion-meta truncate text-xs">{displayUrl(item.url)}</div>
                  </div>
                  <span className="address-suggestion-meta shrink-0 text-[11px]">{item.type === 'Tab' ? 'Switch to tab' : item.type}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        {siteInfoPresence.mounted && activeTab && (
          <div ref={siteInfoPresence.ref('menu')} className="site-info-panel absolute left-0 top-14 z-40 origin-top-left w-[min(24rem,calc(100vw-2rem))] overflow-hidden vast-float vast-menu-surface border border-white/10 text-sm text-white shadow-glass">
            <div className="flex items-start gap-3">
              <div className={`vast-menu-row grid h-9 w-9 place-items-center ${siteInfo?.secure ? 'bg-vast-cyan/10 text-vast-cyan' : siteInfo?.kind === 'internal' || siteInfo?.security === 'neutral' ? 'bg-white/[0.07] text-vast-soft' : 'bg-vast-amber/10 text-vast-amber'}`}>
                {siteInfo?.secure ? <Lock className="h-4 w-4" /> : siteInfo?.kind === 'internal' || siteInfo?.security === 'neutral' ? <Info className="h-4 w-4" /> : <ShieldAlert className="h-4 w-4" />}
              </div>
              <div className="min-w-0 flex-1">
                <div className="font-semibold">{siteInfo?.kind === 'internal' ? 'Vast internal page' : siteInfo?.security === 'secure' ? 'Connection is secure' : siteInfo?.security === 'error' ? 'This page could not load securely' : siteInfo?.security === 'neutral' ? 'Local page' : siteInfo ? 'Connection is not secure' : 'Loading site information…'}</div>
                <div className="mt-1 truncate text-[13px] text-vast-soft">{siteInfo?.origin ?? (activeTabUsesExternalSource ? hostnameFor(effectiveActiveUrl ?? '') : isInternalUrl(activeTab.url) ? activeTab.url : hostnameFor(activeTab.url))}</div>
              </div>
            </div>
            {siteInfoError && <div className="vast-menu-row mt-3 border border-vast-amber/20 bg-vast-amber/10 p-3 text-[13px] leading-5 text-vast-amber">{siteInfoError}</div>}
            {siteInfo && <div className="vast-menu-row mt-3 space-y-2 border border-white/8 bg-white/[0.035] p-3 text-[13px] leading-5 text-vast-soft">
              <div className="flex items-center justify-between gap-3"><span className="flex items-center gap-2"><ShieldCheck className="h-4 w-4" />Certificate</span><span className="text-right text-white">{siteInfo.certificateStatus === 'verified' ? 'Verified' : siteInfo.certificateStatus === 'error' ? (siteInfo.certificateError ?? 'Load failed') : siteInfo.certificateStatus === 'not-applicable' ? 'Not applicable' : 'None (not encrypted)'}</span></div>
              {siteInfo.certificate && <details className="pl-6">
                <summary className="cursor-pointer select-none text-vast-soft hover:text-white">Certificate details</summary>
                <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[12px]">
                  <dt>Issued to</dt><dd className="truncate text-white" title={siteInfo.certificate.subject}>{siteInfo.certificate.subject}</dd>
                  <dt>Issued by</dt><dd className="truncate text-white" title={siteInfo.certificate.issuer}>{siteInfo.certificate.issuer}</dd>
                  <dt>Valid</dt><dd className="text-white">{new Date(siteInfo.certificate.validFrom).toLocaleDateString()} – {new Date(siteInfo.certificate.validTo).toLocaleDateString()}</dd>
                  {siteInfo.certificate.subjectAltNames.length > 0 && <><dt>Names</dt><dd className="truncate text-white" title={siteInfo.certificate.subjectAltNames.join(', ')}>{siteInfo.certificate.subjectAltNames.join(', ')}</dd></>}
                  <dt>Serial</dt><dd className="truncate font-mono text-white">{siteInfo.certificate.serialNumber}</dd>
                  {siteInfo.certificate.fingerprintSha256 && <><dt>SHA-256</dt><dd className="break-all font-mono text-white">{siteInfo.certificate.fingerprintSha256}</dd></>}
                  {siteInfo.certificate.chain.length > 1 && <><dt>Chain</dt><dd className="text-white">{siteInfo.certificate.chain.map((entry) => entry.subject).join(' → ')}</dd></>}
                </dl>
              </details>}
              <div className="flex items-center justify-between gap-3"><span className="flex items-center gap-2"><Cookie className="h-4 w-4" />Cookies</span><span className="text-white">{siteInfo.cookieCount}</span></div>
              <div className="flex items-center justify-between gap-3"><span>localStorage entries</span><span className="text-white">{siteInfo.storage.localStorageEntries}</span></div>
              <div className="flex items-center justify-between gap-3"><span>IndexedDB databases</span><span className="text-white">{siteInfo.storage.indexedDBDatabases}</span></div>
              <div className="flex items-center justify-between gap-3"><span>Service workers</span><span className="text-white">{siteInfo.serviceWorkerCount}</span></div>
              {siteInfo.kind === 'web' && <div className="flex items-center justify-between gap-3"><span>Blocked requests</span><span className="text-white">{siteInfo.blocked.trackers} trackers</span></div>}
            </div>}
            {siteInfo?.kind === 'web' && activeWebContentsId && <div className="vast-menu-row mt-2 border border-white/8 bg-white/[0.035] p-3 text-[13px] leading-5 text-vast-soft">
              <div className="mb-1.5 font-medium text-white">Permissions</div>
              <SitePermissionControls info={siteInfo} webContentsId={activeWebContentsId} onChanged={() => setSiteInfoRevision((value) => value + 1)} />
            </div>}
            {siteInfo?.kind === 'web' && siteInfo.origin && <label className="vast-menu-row mt-2 flex min-h-10 items-center justify-between gap-3 border border-white/8 bg-white/[0.035] px-3 text-[13px] text-vast-soft">
              <span>Disable Vast interventions for this site</span>
              <input
                type="checkbox"
                checked={privacySettings.siteInterventionsDisabled.includes(siteInfo.origin)}
                onChange={(event) => updateSettings({ privacy: { siteInterventionsDisabled: event.target.checked ? [...privacySettings.siteInterventionsDisabled.filter((origin) => origin !== siteInfo.origin), siteInfo.origin!] : privacySettings.siteInterventionsDisabled.filter((origin) => origin !== siteInfo.origin) } })}
              />
            </label>}
            {siteInfo?.kind === 'web' && siteInfo.hostname && <label className="vast-menu-row mt-2 flex min-h-10 items-center justify-between gap-3 border border-white/8 bg-white/[0.035] px-3 text-[13px] text-vast-soft">
              <span>Clear data when its last tab closes</span>
              <input
                type="checkbox"
                checked={privacySettings.clearSiteDataOnClose.includes(siteInfo.hostname)}
                onChange={(event) => updateSettings({ privacy: { clearSiteDataOnClose: event.target.checked ? [...privacySettings.clearSiteDataOnClose.filter((host) => host !== siteInfo.hostname), siteInfo.hostname!] : privacySettings.clearSiteDataOnClose.filter((host) => host !== siteInfo.hostname) } })}
              />
            </label>}
            {siteInfo?.kind === 'web' && siteInfo.origin && (
              <VastButton
                variant="secondary"
                size="sm"
                className="vast-menu-row mt-2 w-full"
                onClick={() => {
                  setSiteInfoOpen(false)
                  void window.vast.privacy.clearSiteData(siteInfo.origin, runtime.getActiveWebContentsId())
                }}
              >
                Clear cookies and storage for this site
              </VastButton>
            )}
            {siteInfo?.kind === 'web' && siteInfo.origin && (
              <VastButton
                variant="danger"
                size="sm"
                className="vast-menu-row mt-2 w-full"
                onClick={() => {
                  setSiteInfoOpen(false)
                  void window.vast.privacy.clearSiteData(siteInfo.origin, runtime.getActiveWebContentsId()).finally(() => forgetSite(siteInfo.origin!))
                }}
              >
                Forget this site
              </VastButton>
            )}
          </div>
        )}
      </form>
      {cwsListing && <button type="button" data-testid="cws-install-in-vast" disabled={cwsInstallPending} onClick={() => { void installFromCurrentStoreTab() }} className="vast-button vast-button--secondary vast-button--sm no-drag shrink-0" title="Verify and install this Chrome Web Store extension through Vast">
        {cwsInstallPending ? 'Checking…' : 'Install in Vast'}
      </button>}
      {cwsInstallError && <div role="alert" className="no-drag absolute right-4 top-full z-50 max-w-sm rounded-control border border-red-400/25 bg-[#211014] p-3 text-xs text-red-100 shadow-lg">{cwsInstallError}<button type="button" className="ml-3 underline" onClick={() => setCwsInstallError(null)}>Dismiss</button></div>}

      <div className={`address-bar-controls no-drag flex items-center gap-1 ${compact ? 'is-compact' : ''}`}>
        <CaptureChip capture={activeTab?.capture} />
        {passwordKey && (
          <IconButton
            tooltip={passwordKey.offer ? (passwordKey.offer.mode === 'update' ? 'Update password' : 'Save password') : `Passwords for ${passwordKey.host}`}
            active={Boolean(passwordKey.offer)}
            onClick={() => passwordKey.offer ? openPasswordOffer(passwordKey.offer.offerId) : runtime.openUrlInNewTab(`${INTERNAL_PASSWORDS_URL}?site=${encodeURIComponent(passwordKey.host)}`)}
            data-testid="password-key-icon"
          >
            <KeyRound className="h-4 w-4" />
          </IconButton>
        )}
        <IconButton tooltip={isBookmarked ? 'Remove bookmark' : 'Bookmark page'} active={isBookmarked} onClick={runtime.addCurrentBookmark}>
          <Star className="h-4 w-4" fill={isBookmarked ? 'currentColor' : 'none'} />
        </IconButton>
        <ExtensionsToolbarMenu
          open={extensionsOpen}
          onOpenChange={(nextOpen) => {
            setExtensionsOpen(nextOpen)
            if (nextOpen) {
              setOverflowOpen(false)
              setSiteInfoOpen(false)
            }
          }}
        />
        <IconButton
          tooltip={sidePanelOpen ? 'Hide side panel' : 'Show side panel'}
          active={sidePanelOpen}
          onClick={() => {
            setExtensionsOpen(false)
            if (sidePanelOpen) setSidePanelOpen(false)
            else setActiveSidePanel('notes')
          }}
        >
          <PanelRightOpen className={`h-4 w-4 transition-transform duration-150 ${sidePanelOpen ? 'rotate-180' : ''}`} />
        </IconButton>
        <div ref={overflowRef} className="relative">
          <IconButton tooltip="More browser tools" active={overflowOpen} onClick={() => {
            setExtensionsOpen(false)
            setSiteInfoOpen(false)
            setOverflowOpen((value) => !value)
          }}>
            <MoreHorizontal className="h-4 w-4" />
          </IconButton>
          {overflowPresence.mounted && (
            <div ref={overflowPresence.ref('menu')} role="menu" aria-label="More browser tools" className="browser-tools-menu absolute right-0 top-11 z-40 origin-top-right max-h-[72vh] w-72 overflow-y-auto vast-float vast-menu-surface border border-white/10 shadow-glass">
              {extensionToolbar.slice(3).map((action) => <OverflowAction key={action.key} label={`${action.title} · ${action.extensionName}`} icon={Puzzle} disabled={action.enabled === false || !action.available} onClick={() => { void window.vast.extensions.dispatchContribution(action.key) }} onClose={() => setOverflowOpen(false)} />)}
              <OverflowAction label="Incognito window" icon={EyeOff} onClick={runtime.openIncognitoWindow} onClose={() => setOverflowOpen(false)} />
              <>
                <OverflowAction label="Video & Audio" icon={VideoAudioMark} badge={featureBadge(featureStates.avidae)} unavailable={!featureStates.avidae.available} onClick={() => runtime.openUrlInNewTab(INTERNAL_AVIDAE_URL)} onClose={() => setOverflowOpen(false)} />
                <OverflowAction label="Automation" icon={Sparkles} badge={featureBadge(featureStates.automation)} unavailable={!featureStates.automation.available} onClick={() => runtime.openUrlInNewTab(INTERNAL_AUTOMATION_URL)} onClose={() => setOverflowOpen(false)} />
                <OverflowAction label="Network Devices" icon={Wifi} badge={featureBadge(featureStates.networkDevices)} unavailable={!featureStates.networkDevices.available} onClick={() => runtime.openUrlInNewTab(INTERNAL_NETWORK_URL)} onClose={() => setOverflowOpen(false)} />
              </>
              <OverflowAction label="Notes" icon={FileText} onClick={() => runtime.openUrlInNewTab(INTERNAL_NOTES_URL)} onClose={() => setOverflowOpen(false)} />
              <>
                <OverflowAction label="Diagnostics & Site Data" icon={Database} badge={featureBadge(featureStates.advancedDiagnostics)} unavailable={!featureStates.advancedDiagnostics.available} onClick={() => runtime.openUrlInNewTab(INTERNAL_DIAGNOSTICS_URL)} onClose={() => setOverflowOpen(false)} />
              </>
              <OverflowAction label="Session Timeline" icon={History} badge={featureBadge(featureStates.sessionTimeline)} unavailable={!featureStates.sessionTimeline.available} onClick={() => runtime.openUrlInNewTab(INTERNAL_SESSION_TIMELINE_URL)} onClose={() => setOverflowOpen(false)} />
              <>
              </>
              <OverflowAction label="Find in page" icon={Search} onClick={runtime.openFindUi} onClose={() => setOverflowOpen(false)} />
              <OverflowAction label="Print page" icon={Printer} onClick={() => void runtime.printActive()} onClose={() => setOverflowOpen(false)} />
              <OverflowAction label="Smart unload" icon={Gauge} onClick={() => setSmartUnloadOpen(true)} onClose={() => setOverflowOpen(false)} />
              <OverflowAction label="Zoom out" icon={Minus} onClick={runtime.zoomOut} onClose={() => setOverflowOpen(false)} />
              <OverflowAction label="Zoom in" icon={Plus} onClick={runtime.zoomIn} onClose={() => setOverflowOpen(false)} />
              <OverflowAction label="Save to reading list" icon={Bookmark} onClick={runtime.saveCurrentToReadingList} onClose={() => setOverflowOpen(false)} />
              <OverflowAction label="Extensions" icon={Puzzle} onClick={() => runtime.openUrlInNewTab(INTERNAL_EXTENSIONS_URL)} onClose={() => setOverflowOpen(false)} />
              <OverflowAction label="Settings" icon={Settings} onClick={() => setSettingsOpen(true)} onClose={() => setOverflowOpen(false)} />
            </div>
          )}
        </div>
      </div>

      {showLoadingProgress && (
        <div
          className="address-loading-progress absolute bottom-0 left-0 right-0 h-px origin-left bg-vast-cyan/90 shadow-[0_0_10px_color-mix(in_srgb,var(--vast-accent)_55%,transparent)] transition-transform duration-200"
          style={{ transform: `scaleX(${loadingProgress})` }}
        />
      )}
    </div>
  )
}

function OverflowAction({
  label,
  icon: Icon,
  onClick,
  onClose,
  disabled = false,
  unavailable = false,
  badge
}: {
  label: string
  icon: ComponentType<{ className?: string }>
  onClick: () => void
  onClose: () => void
  disabled?: boolean
  unavailable?: boolean
  badge?: string
}): JSX.Element {
  return (
    <VastMenuItem
      disabled={disabled}
      className={`h-9 px-3! text-[14px]! ${unavailable ? 'is-unavailable text-vast-soft! opacity-60' : ''}`}
      onClick={() => {
        if (disabled) return
        onClick()
        onClose()
      }}
      icon={<span style={{ color: unavailable ? 'var(--vast-muted)' : 'var(--vast-accent)' }}><Icon className="h-4 w-4" /></span>}
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {badge && (
        <span className="rounded-checkbox border border-vast-cyan/20 bg-vast-cyan/10 px-1.5 py-0.5 text-[11px] font-semibold uppercase text-vast-cyan">
          {badge}
        </span>
      )}
    </VastMenuItem>
  )
}
