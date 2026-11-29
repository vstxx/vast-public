import { copyText } from '../../lib/clipboard'
import {
  CircleAlert,
  ChevronDown,
  Folder,
  LoaderCircle,
  MoreHorizontal,
  Moon,
  Pin,
  Plus,
  Search,
  Trash2,
  Volume2,
  X
} from 'lucide-react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { calculateVisibleBookmarkCount } from '../../../shared/bookmarks-bar-layout'
import { INTERNAL_NEW_TAB_URL } from '../../../shared/constants'
import type { Bookmark as BookmarkModel, BookmarkFolder, Tab, TabGroup, Workspace } from '../../../shared/types'
import { useBrowserRuntime } from '../../app/browser-runtime'
import { useExternalTabDrop } from '../../lib/use-external-tab-drop'
import { openTabContextMenu } from '../../lib/context-menu'
import { displayUrl, isInternalUrl } from '../../lib/url'
import { usePresence } from '../../lib/motion'
import { useTabMotion } from '../../lib/tab-motion'
import { useDismiss } from '../../lib/use-dismiss'
import { beginTabDrag, consumeTabDrop } from '../../lib/tab-drag-session'
import { useTabReorderDrop } from '../../lib/use-tab-reorder-drop'
import { selectActiveTab, selectActiveWorkspace, useBrowserStore } from '../../store/browser-store'
import { isTabAsleep, tabLifecycleLabel } from '../../store/tab-lifecycle'
import { AddressBar } from '../browser/AddressBar'
import { Favicon, getInternalTabMeta } from '../ui/Favicon'
import { IconButton } from '../ui/IconButton'
import { WorkspaceIcon } from '../workspaces/WorkspaceIcon'
import { WindowControls } from '../window/WindowControls'
import { CaptureIndicator } from '../ui/CaptureIndicator'

const TAB_TEAR_OUT_MARGIN = 18
type ChromeVariant = 'horizontal' | 'purist'

function shouldDetachHorizontalTab(event: DragEvent<HTMLElement>, strip: HTMLElement | null): boolean {
  const { clientX, clientY } = event
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return false
  if (clientX <= 0 || clientY <= 0 || clientX >= window.innerWidth - 1 || clientY >= window.innerHeight - 1) {
    return true
  }
  if (!strip) return false
  const rect = strip.getBoundingClientRect()
  return (
    clientX < rect.left - TAB_TEAR_OUT_MARGIN ||
    clientX > rect.right + TAB_TEAR_OUT_MARGIN ||
    clientY < rect.top - TAB_TEAR_OUT_MARGIN ||
    clientY > rect.bottom + TAB_TEAR_OUT_MARGIN
  )
}

export function HorizontalChrome(): JSX.Element {
  const workspace = useBrowserStore(selectActiveWorkspace)
  const [workspaceOpen, setWorkspaceOpen] = useState(false)

  return (
    <header className="horizontal-chrome drag relative z-30 shrink-0 border-b border-white/8 bg-[#080808]/92 text-white">
      <div className="horizontal-titlebar-row flex h-10 min-w-0 items-center gap-2 px-3">
        <WorkspacePopover
          workspace={workspace}
          open={workspaceOpen}
          onToggle={() => setWorkspaceOpen((value) => !value)}
          onClose={() => setWorkspaceOpen(false)}
        />

        <HorizontalTabBar />
        <WindowControls />
      </div>
      <AddressBar compact />
      <BookmarksBar />
    </header>
  )
}

export function WorkspacePopover({
  workspace,
  open,
  onToggle,
  onClose,
  variant = 'horizontal'
}: {
  workspace?: Workspace
  open: boolean
  onToggle: () => void
  onClose: () => void
  variant?: ChromeVariant
}): JSX.Element {
  const workspaces = useBrowserStore((state) => state.workspaces)
  const setActiveWorkspace = useBrowserStore((state) => state.setActiveWorkspace)
  const createWorkspace = useBrowserStore((state) => state.createWorkspace)
  const deleteWorkspace = useBrowserStore((state) => state.deleteWorkspace)
  const accentColor = useBrowserStore((state) => state.settings.accentColor)
  const privateWorkspaceDefault = useBrowserStore((state) => state.settings.privacy.privateWorkspaceDefault)
  const openPromptDialog = useBrowserStore((state) => state.openPromptDialog)

  const purist = variant === 'purist'
  const presence = usePresence(open)
  const rootRef = useRef<HTMLDivElement | null>(null)
  useDismiss(open, rootRef, onClose)

  return (
    <div ref={rootRef} className={`no-drag relative h-10 w-fit shrink-0 ${purist ? 'purist-workspace-popover' : ''}`}>
      <button
        type="button"
        onClick={onToggle}
        aria-label={`Switch workspace. Current: ${workspace?.name ?? 'Workspace'}`}
        className={purist
          ? 'purist-workspace-button mt-1 grid h-8 w-8 place-items-center rounded-control text-vast-soft transition'
          : 'mt-2 flex h-8 max-w-52 items-center justify-between gap-2 rounded-control border border-white/10 bg-white/5.5 pl-2 pr-2.5 text-xs font-semibold text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] transition hover:border-white/16 hover:bg-white/8.5'}
        title="Switch workspace"
      >
        <span className={`flex min-w-0 items-center ${purist ? 'justify-center' : 'flex-1 gap-2'}`}>
          <span
            className={`grid h-5 w-5 shrink-0 place-items-center ${purist ? 'rounded-control' : 'rounded-checkbox'}`}
            style={{ backgroundColor: `${workspace?.color ?? '#74e7ff'}22`, color: workspace?.color ?? '#74e7ff' }}
          >
            <WorkspaceIcon name={workspace?.icon ?? 'Sparkles'} className="h-3 w-3" />
          </span>
          {!purist && <span className="min-w-0 truncate leading-none">{workspace?.name ?? 'Workspace'}</span>}
          {!purist && workspace?.isPrivate && (
            <span className="shrink-0 rounded-checkbox border border-vast-cyan/25 bg-vast-cyan/10 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-vast-cyan">
              Isolated
            </span>
          )}
        </span>
        {!purist && <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-vast-soft transition ${open ? 'rotate-180' : ''}`} />}
      </button>

      {presence.mounted && (
        <div ref={presence.ref('menu')} className="workspace-menu absolute left-0 top-10 z-50 w-80 origin-top-left overflow-hidden vast-float vast-menu-surface border border-white/10 shadow-glass" data-testid="workspace-popover">
          <div className="px-3 pb-3 pt-2">
            <h2 className="text-2xl font-semibold leading-tight tracking-tight text-white" data-testid="workspace-popover-heading">Workspaces</h2>
          </div>
          <div className="max-h-80 space-y-1 overflow-y-auto">
            {workspaces
              .slice()
              .sort((a, b) => a.order - b.order)
              .map((item) => (
                <div
                  key={item.id}
                  className={`vast-menu-row workspace-menu-row relative flex w-full items-center px-2 py-1.5 transition ${
                    item.id === workspace?.id
                      ? 'bg-white/11 text-white'
                      : 'text-vast-soft hover:bg-white/[0.07] hover:text-white'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setActiveWorkspace(item.id)
                      onClose()
                    }}
                    className="workspace-menu-select flex min-w-0 flex-1 items-center gap-3 rounded-control px-1 py-0.5 text-left"
                  >
                    <span
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-control"
                      style={{ backgroundColor: `${item.color}22`, color: item.color }}
                    >
                      <WorkspaceIcon name={item.icon} className="h-4 w-4" />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">{item.name}</span>
                    {item.isPrivate && <span className="shrink-0 text-[11px] text-vast-cyan">Isolated</span>}
                  </button>
                  <button
                    type="button"
                    title="Delete workspace"
                    disabled={workspaces.length <= 1}
                    onClick={(event) => {
                      event.stopPropagation()
                      if (workspaces.length <= 1) return
                      openPromptDialog({
                        title: `Delete "${item.name}" workspace?`,
                        description: 'Tabs, groups, notes, and reading-list items in this workspace will be removed.',
                        label: '', hideInput: true, allowEmpty: true, confirmLabel: 'Delete workspace',
                        onConfirm: () => deleteWorkspace(item.id)
                      })
                    }}
                    className="workspace-menu-delete absolute end-2 grid h-8 w-8 place-items-center rounded-control text-vast-soft hover:bg-red-400/10 hover:text-red-300 disabled:cursor-not-allowed"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
          </div>
          <button
            type="button"
            onClick={() => {
              onClose()
              openPromptDialog({
                title: 'New workspace',
                label: 'Workspace name',
                placeholder: 'Research, Travel, Side project',
                confirmLabel: 'Create workspace',
                onConfirm: (name) => createWorkspace(name, accentColor, privateWorkspaceDefault)
              })
            }}
            className="mt-2 flex h-10 w-full items-center justify-center gap-2 rounded-control border border-dashed border-white/12 text-sm font-medium text-vast-soft hover:border-white/20 hover:bg-white/6 hover:text-white"
          >
            <Plus className="h-4 w-4" />
            New workspace
          </button>
        </div>
      )}
    </div>
  )
}

function HorizontalTabBar(): JSX.Element {
  const workspace = useBrowserStore(selectActiveWorkspace)
  const tabs = useBrowserStore((state) => state.tabs)
  const groups = useBrowserStore((state) => state.tabGroups)
  const activateTab = useBrowserStore((state) => state.activateTab)
  const closeTab = useBrowserStore((state) => state.closeTab)
  const createTab = useBrowserStore((state) => state.createTab)
  const [overflowOpen, setOverflowOpen] = useState(false)
  const [overflowQuery, setOverflowQuery] = useState('')
  const [stripWidth, setStripWidth] = useState(900)
  const [scrollEdges, setScrollEdges] = useState({ left: false, right: false })
  const animations = useBrowserStore((state) => state.settings.animations)
  // The bar measures the room for tabs; the strip is the scrolling viewport.
  const barRef = useRef<HTMLDivElement | null>(null)
  const stripRef = useRef<HTMLDivElement | null>(null)
  const externalDrop = useExternalTabDrop<HTMLDivElement>()
  const reorderDrop = useTabReorderDrop(stripRef, 'x')
  const scrollTargetRef = useRef<number | null>(null)
  // Set while a reveal of the active tab is in flight; any wheel input clears it.
  const revealPendingRef = useRef(false)
  const overflowRef = useRef<HTMLDivElement | null>(null)
  const overflowMenuRef = useRef<HTMLDivElement | null>(null)
  const [overflowPosition, setOverflowPosition] = useState({ left: 8, top: 48, maxHeight: 440 })

  useLayoutEffect(() => {
    if (!overflowOpen) return
    const position = (): void => {
      const rect = overflowRef.current?.getBoundingClientRect()
      if (!rect) return
      const top = Math.min(rect.bottom + 8, Math.max(8, window.innerHeight - 160))
      setOverflowPosition({ left: Math.max(8, Math.min(rect.right - 320, window.innerWidth - 328)), top, maxHeight: Math.max(100, window.innerHeight - top - 8) })
    }
    position()
    window.addEventListener('resize', position)
    return () => window.removeEventListener('resize', position)
  }, [overflowOpen])

  // The query is cleared when the list opens, not when it closes, so the list
  // does not change under its own exit motion.
  const closeOverflow = (): void => setOverflowOpen(false)
  const overflowPresence = usePresence(overflowOpen)
  const overflowMotionRef = overflowPresence.ref('menu')
  const setOverflowMenu = useCallback((element: HTMLDivElement | null) => {
    overflowMenuRef.current = element
    overflowMotionRef(element)
  }, [overflowMotionRef])

  useEffect(() => {
    closeOverflow()
  }, [workspace?.id])

  useEffect(() => {
    if (!overflowOpen) return
    const onPointerDown = (event: Event): void => {
      if (event.target instanceof Node && !overflowRef.current?.contains(event.target) && !overflowMenuRef.current?.contains(event.target)) closeOverflow()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeOverflow()
        overflowRef.current?.querySelector('button')?.focus()
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', closeOverflow)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('blur', closeOverflow)
    }
  }, [overflowOpen])

  const workspaceGroups = useMemo(
    () => groups.filter((group) => group.workspaceId === workspace?.id).sort((a, b) => a.order - b.order),
    [groups, workspace?.id]
  )

  const workspaceTabs = useMemo(() => {
    const scoped = tabs.filter((tab) => tab.workspaceId === workspace?.id)
    return [...scoped.filter((tab) => tab.pinned), ...scoped.filter((tab) => !tab.pinned)]
  }, [tabs, workspace?.id])

  // Which tabs show, in order: changes to it slide the tabs. Width changes are
  // left to the CSS width transition.
  const tabMotionKey = useMemo(() => workspaceTabs.map((tab) => `${tab.id}${tab.pinned ? '*' : ''}`).join('|'), [workspaceTabs])
  // New tab sits right after the last tab, so it slides with them instead of jumping.
  const newTabMotionRef = useTabMotion<HTMLButtonElement>('vast-horizontal-new-tab', tabMotionKey, { enter: false })

  // Closing tabs with the mouse keeps the others at their width, so the next
  // close button lands under the pointer; they widen once it leaves the strip.
  const [frozenTabWidth, setFrozenTabWidth] = useState<number | null>(null)
  const previousTabCount = useRef(workspaceTabs.length)
  useEffect(() => {
    if (workspaceTabs.length > previousTabCount.current) setFrozenTabWidth(null)
    previousTabCount.current = workspaceTabs.length
  }, [workspaceTabs.length])
  useEffect(() => setFrozenTabWidth(null), [workspace?.id])
  // A fast move straight into the page skips the bar's pointerleave (the page
  // is another process), so any move elsewhere or leaving the window releases too.
  useEffect(() => {
    if (frozenTabWidth === null) return undefined
    const release = (): void => setFrozenTabWidth(null)
    // Last resort when the pointer left without any event reaching this page.
    let idle = window.setTimeout(release, 2_500)
    const onPointerMove = (event: PointerEvent): void => {
      if (!(event.target instanceof Node) || !barRef.current?.contains(event.target)) return release()
      window.clearTimeout(idle)
      idle = window.setTimeout(release, 2_500)
    }
    document.addEventListener('pointermove', onPointerMove, { passive: true })
    document.addEventListener('pointerleave', release)
    window.addEventListener('blur', release)
    return () => {
      window.clearTimeout(idle)
      document.removeEventListener('pointermove', onPointerMove)
      document.removeEventListener('pointerleave', release)
      window.removeEventListener('blur', release)
    }
  }, [frozenTabWidth])

  useEffect(() => {
    const node = barRef.current
    if (!node) return
    const update = (): void => setStripWidth(node.getBoundingClientRect().width)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  // Tabs shrink to fit down to a minimum width; past that the strip scrolls.
  const minimumTabWidth = 108
  const maximumTabWidth = 188
  const tabGap = 4
  const newTabButtonWidth = 36
  const allTabsButtonWidth = 56
  const visiblePinnedCount = workspaceTabs.filter((tab) => tab.pinned).length
  const separatorWidth = visiblePinnedCount > 0 && visiblePinnedCount < workspaceTabs.length ? 10 : 0
  const tabCount = Math.max(workspaceTabs.length, 1)
  const overflowing = tabCount * (minimumTabWidth + tabGap) + separatorWidth > stripWidth - newTabButtonWidth
  const availableForTabs = stripWidth - newTabButtonWidth - separatorWidth - (overflowing ? allTabsButtonWidth : 0)
  const fittedTabWidth = overflowing
    ? minimumTabWidth
    : Math.floor(Math.min(maximumTabWidth, Math.max(minimumTabWidth, availableForTabs / tabCount - tabGap)))
  const tabWidth = frozenTabWidth !== null && !overflowing ? Math.min(frozenTabWidth, fittedTabWidth) : fittedTabWidth
  // Read by memoized tabs' close handlers, which do not re-render for this.
  const stripSizing = useRef({ overflowing, tabWidth })
  stripSizing.current = { overflowing, tabWidth }
  const tabLayoutKey = `${workspaceTabs.map((tab) => tab.id).join('|')}:${visiblePinnedCount}:${tabWidth}`
  const smoothScroll = animations && !window.matchMedia('(prefers-reduced-motion: reduce)').matches

  const updateScrollEdges = useCallback((): void => {
    const strip = stripRef.current
    if (!strip) return
    const left = strip.scrollLeft > 1
    const right = strip.scrollLeft < strip.scrollWidth - strip.clientWidth - 1
    setScrollEdges((current) => (current.left === left && current.right === right ? current : { left, right }))
  }, [])

  // Scrolls to a target, retargeting smoothly while a scroll is still running
  // so quick wheel notches add up instead of restarting from a midpoint.
  const scrollStripTo = useCallback((target: number, smooth: boolean): void => {
    const strip = stripRef.current
    if (!strip) return
    const max = Math.max(0, strip.scrollWidth - strip.clientWidth)
    const left = Math.min(max, Math.max(0, Math.round(target)))
    scrollTargetRef.current = smooth ? left : null
    strip.scrollTo({ left, behavior: smooth ? 'smooth' : 'auto' })
  }, [])

  // Scrolls the active tab fully into view with a little breathing room.
  const revealActiveTab = useCallback((smooth: boolean): void => {
    const strip = stripRef.current
    const activeId = useBrowserStore.getState().workspaces.find((item) => item.id === useBrowserStore.getState().activeWorkspaceId)?.activeTabId
    if (!strip || !activeId) return
    const tabElement = strip.querySelector<HTMLElement>(`[data-tab-motion-id="${CSS.escape(activeId)}"]`)
    if (!tabElement) return
    const margin = 32
    const left = tabElement.offsetLeft
    const right = left + tabElement.offsetWidth
    const viewStart = scrollTargetRef.current ?? strip.scrollLeft
    const target = left - margin < viewStart
      ? left - margin
      : right + margin > viewStart + strip.clientWidth
        ? right + margin - strip.clientWidth
        : null
    if (target === null) return
    revealPendingRef.current = smooth
    scrollStripTo(target, smooth)
  }, [scrollStripTo])

  useEffect(() => {
    const strip = stripRef.current
    if (!strip) return undefined
    const onScrollEnd = (): void => {
      scrollTargetRef.current = null
      updateScrollEdges()
      // A tab's entrance animation briefly shifts it, which can clamp the
      // reveal a few pixels short; finish the last bit once the glide ends.
      if (revealPendingRef.current) {
        revealPendingRef.current = false
        revealActiveTab(true)
        revealPendingRef.current = false
      }
    }
    // Passive: vertical wheel over the strip has nothing else to scroll, so
    // Chromium never has to wait for this listener. Horizontal gestures
    // (touchpads) stay native.
    const onWheel = (event: WheelEvent): void => {
      revealPendingRef.current = false
      if (event.ctrlKey || event.metaKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return
      if (strip.scrollWidth <= strip.clientWidth) return
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1
      const delta = event.deltaY * unit
      // Mouse-wheel notches glide; precise touchpad deltas track the finger 1:1.
      const notch = event.deltaMode !== 0 || Math.abs(event.deltaY) >= 50
      const from = scrollTargetRef.current ?? strip.scrollLeft
      scrollStripTo(from + delta, notch && smoothScroll)
    }
    strip.addEventListener('scroll', updateScrollEdges, { passive: true })
    strip.addEventListener('scrollend', onScrollEnd, { passive: true })
    strip.addEventListener('wheel', onWheel, { passive: true })
    return () => {
      strip.removeEventListener('scroll', updateScrollEdges)
      strip.removeEventListener('scrollend', onScrollEnd)
      strip.removeEventListener('wheel', onWheel)
    }
  }, [revealActiveTab, scrollStripTo, smoothScroll, updateScrollEdges])

  useLayoutEffect(updateScrollEdges, [stripWidth, tabLayoutKey, updateScrollEdges])

  // Keep the active tab in view: new tabs, keyboard switching, and the
  // All tabs list glide it in. The first placement in a workspace is instant.
  const placedWorkspaceRef = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    if (!workspace?.activeTabId) return
    const firstPlacement = placedWorkspaceRef.current !== workspace.id
    placedWorkspaceRef.current = workspace.id
    revealActiveTab(!firstPlacement && smoothScroll)
  }, [revealActiveTab, smoothScroll, tabLayoutKey, workspace?.activeTabId, workspace?.id])

  const onTabDragEnd = (event: DragEvent<HTMLButtonElement>, tab: Tab): void => {
    if (consumeTabDrop(tab.id)) return
    if (!shouldDetachHorizontalTab(event, stripRef.current)) return
    event.preventDefault()
    const payload = {
      url: tab.url,
      title: tab.title,
      favicon: tab.favicon,
      muted: tab.muted,
      zoom: tab.zoom,
      sourceTabId: tab.id,
      sourceWorkspaceId: tab.workspaceId,
      sourceGroupId: tab.groupId
    }
    if (new URLSearchParams(window.location.search).has('vastDetachedTab')) {
      void window.vast.browser.reattachDetachedTab(payload).then((result) => {
        if (!result.ok) console.warn('[tabs] Failed to reattach detached tab:', result.error)
      })
      return
    }
    void window.vast.browser.detachTab(payload).then((result) => {
      if (result.ok) closeTab(tab.id)
      else console.warn('[tabs] Failed to detach tab:', result.error)
    })
  }

  const renderTab = (tab: Tab): JSX.Element => (
    <HorizontalTab
      key={tab.id}
      tab={tab}
      active={tab.id === workspace?.activeTabId}
      onActivate={() => activateTab(tab.id)}
      onClose={() => {
        if (!stripSizing.current.overflowing) setFrozenTabWidth(stripSizing.current.tabWidth)
        closeTab(tab.id)
      }}
      onDragEnd={(event) => onTabDragEnd(event, tab)}
      group={workspaceGroups.find((group) => group.id === tab.groupId)}
      width={tabWidth}
      layoutKey={tabMotionKey}
    />
  )

  const normalizedOverflowQuery = overflowQuery.trim().toLowerCase()
  const searchableTabs = workspaceTabs.filter((tab) => {
    if (!normalizedOverflowQuery) return true
    return `${tab.title} ${tab.url}`.toLowerCase().includes(normalizedOverflowQuery)
  })

  return (
    <div ref={barRef} className="drag flex min-w-0 flex-1 items-center gap-1" onPointerLeave={() => setFrozenTabWidth(null)}>
      {/* Shrinks to its tabs while they fit (New tab follows the last tab);
          once they no longer fit it takes the room and scrolls. */}
      <div
        ref={stripRef}
        onDragOver={(event) => {
          reorderDrop.onDragOver(event)
          externalDrop.onDragOver(event)
        }}
        onDragLeave={reorderDrop.onDragLeave}
        onDrop={(event) => {
          reorderDrop.onDrop(event)
          externalDrop.onDrop(event)
        }}
        data-overflowing={overflowing || undefined}
        data-scroll-left={scrollEdges.left || undefined}
        data-scroll-right={scrollEdges.right || undefined}
        className="horizontal-tab-strip no-drag relative flex min-w-0 items-center gap-1 overflow-x-auto overflow-y-hidden py-1"
      >
        <div ref={reorderDrop.indicatorRef} aria-hidden="true" className="tab-drop-indicator" data-axis="x" />
        {workspaceTabs.map((tab, index) => (
          <div key={tab.id} className="contents">
            {index === visiblePinnedCount && visiblePinnedCount > 0 && (
              <span aria-hidden="true" className="mx-0.5 h-5 w-px shrink-0 bg-white/13" />
            )}
            {renderTab(tab)}
          </div>
        ))}
      </div>
      <button
        ref={newTabMotionRef}
        type="button"
        title="New tab"
        onClick={() => createTab({ workspaceId: workspace?.id, activate: true })}
        className="no-drag grid h-8 w-8 shrink-0 translate-y-1 place-items-center self-center rounded-control bg-transparent text-vast-soft/75 transition hover:bg-white/4.5 hover:text-white/90"
      >
        <Plus className="h-4 w-4" strokeWidth={1.8} />
      </button>

      {overflowing && (
        <div ref={overflowRef} className="no-drag relative shrink-0 translate-y-1 self-center">
          <button
            type="button"
            onClick={() => {
              if (overflowOpen) closeOverflow()
              else {
                setOverflowQuery('')
                setOverflowOpen(true)
              }
            }}
            aria-label={`All ${workspaceTabs.length} tabs`}
            aria-haspopup="dialog"
            aria-expanded={overflowOpen}
            className="flex h-8 items-center gap-1 rounded-control border border-white/8 bg-white/4.5 px-2 text-xs text-vast-soft hover:border-white/[0.14] hover:bg-white/8 hover:text-white"
            title="All tabs"
          >
            <MoreHorizontal className="h-4 w-4" />
            {workspaceTabs.length}
          </button>
          {overflowPresence.mounted && createPortal(
            <div ref={setOverflowMenu} role="dialog" aria-label={`Tabs in ${workspace?.name ?? 'workspace'}`} style={overflowPosition} className="no-drag fixed z-100 tab-overflow-menu flex w-80 max-w-[calc(100vw-16px)] origin-top-right flex-col overflow-hidden vast-float vast-menu-surface border border-white/10 shadow-glass">
              <div className="flex items-center justify-between px-3 py-2">
                <span className="text-[13px] font-semibold text-white">Tabs in {workspace?.name ?? 'workspace'}</span>
                <span className="text-[13px] text-vast-soft">{workspaceTabs.length}</span>
              </div>
              <label className="relative mb-2 block">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-vast-soft" />
                <input
                  autoFocus
                  value={overflowQuery}
                  onChange={(event) => setOverflowQuery(event.target.value)}
                  placeholder="Search title or address"
                  className="vast-control vast-menu-row h-10 w-full pl-9 pr-3"
                />
              </label>
              <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">
                {searchableTabs.map((tab) => {
                  const active = tab.id === workspace?.activeTabId
                  const state = overflowTabState(tab, active)
                  const group = workspaceGroups.find((item) => item.id === tab.groupId)
                  return (
                    <div
                      key={tab.id}
                      data-overflow-tab-id={tab.id}
                      className={`vast-menu-row group/overflow-tab relative flex min-w-0 items-center transition-colors ${active ? 'bg-white/8.5' : 'hover:bg-white/5.5'}`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          activateTab(tab.id)
                          closeOverflow()
                        }}
                        className="flex min-w-0 flex-1 items-center gap-3 py-2 pl-3 pr-1 text-left"
                      >
                        <Favicon url={tab.url} favicon={tab.favicon} title={tab.title} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-white">{tab.title}</span>
                          <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-vast-soft">
                            <span className="min-w-0 truncate">{tabDisplayHost(tab.url)}</span>
                            <span aria-hidden="true" className="shrink-0 text-white/20">·</span>
                            <span className={`inline-flex shrink-0 items-center gap-1 ${state.tone}`} title={tab.error?.description}>
                              <span className={`h-1.5 w-1.5 vast-geometry-circle ${state.dot}`} />
                              {state.label}
                            </span>
                            {group && <span className="max-w-20 shrink truncate text-white/35">{group.name}</span>}
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1 text-vast-soft">
                          {tab.pinned && <Pin className="h-3.5 w-3.5" aria-label="Pinned" />}
                          <CaptureIndicator capture={tab.capture} compact />
                          {tab.muted && <Volume2 className="h-3.5 w-3.5" aria-label="Muted" />}
                        </span>
                      </button>
                      <button
                        type="button"
                        title={`Close ${tab.title}`}
                        aria-label={`Close ${tab.title}`}
                        onClick={() => {
                          closeTab(tab.id)
                        }}
                        className="mr-1 grid h-8 w-8 shrink-0 place-items-center rounded-control text-white/40 transition-colors hover:bg-white/9 hover:text-white focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-white/50"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                      {tab.status === 'loading' && (
                        <span aria-hidden="true" className="pointer-events-none absolute inset-x-2 bottom-0 h-px overflow-hidden rounded-control bg-white/5">
                          <span className="block h-full bg-vast-cyan/70" style={{ width: `${Math.min(100, Math.max(8, Math.round(tab.progress * 100)))}%` }} />
                        </span>
                      )}
                    </div>
                  )
                })}
                {searchableTabs.length === 0 && (
                  <div className="px-3 py-8 text-center text-[13px] text-vast-soft">No tabs match this search.</div>
                )}
              </div>
            </div>, document.body
          )}
        </div>
      )}
    </div>
  )
}

function overflowTabState(tab: Tab, active: boolean): { label: string; tone: string; dot: string } {
  if (tab.lifecycle === 'crashed') return { label: 'Crashed', tone: 'text-red-300', dot: 'bg-red-300' }
  if (tab.status === 'error') return { label: 'Load failed', tone: 'text-red-300', dot: 'bg-red-300' }
  if (tab.status === 'loading') {
    return {
      label: `Loading ${Math.max(1, Math.min(100, Math.round(tab.progress * 100)))}%`,
      tone: 'text-vast-cyan',
      dot: 'bg-vast-cyan'
    }
  }
  if (active) return { label: 'Active', tone: 'text-vast-lilac', dot: 'bg-vast-lilac' }
  if (isTabAsleep(tab, isInternalUrl(tab.url))) return { label: 'Asleep', tone: 'text-vast-soft', dot: 'bg-white/25' }
  return { label: 'Ready', tone: 'text-vast-soft', dot: 'bg-emerald-300/70' }
}

function HorizontalTabComponent({
  tab,
  active,
  onActivate,
  onClose,
  onDragEnd,
  group,
  width,
  layoutKey
}: {
  tab: Tab
  active: boolean
  onActivate: () => void
  onClose: () => void
  onDragEnd: (event: DragEvent<HTMLButtonElement>) => void
  group?: TabGroup
  width: number
  layoutKey: string
}): JSX.Element {
  const motionRef = useTabMotion(tab.id, layoutKey)
  const showGroupLabel = group && group.name.toLowerCase() !== 'today'
  const isPlainNewTab = tab.url === INTERNAL_NEW_TAB_URL
  const internalMeta = isPlainNewTab ? null : getInternalTabMeta(tab.url)
  const internal = isInternalUrl(tab.url)
  const tabTone = internalMeta
    ? active
      ? internalMeta.activeTabClassName
      : internalMeta.tabClassName
    : active
      ? 'bg-white/8 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.04),0_10px_28px_rgba(0,0,0,0.16)]'
      : 'border-white/[0.035] bg-white/[0.022] text-vast-soft hover:border-white/10 hover:bg-white/6 hover:text-white'

  return (
    <button
      ref={motionRef}
      data-tab-motion-id={tab.id}
      data-tab-pinned={tab.pinned}
      type="button"
      draggable
      title={`${tab.title}\n${tabDisplayHost(tab.url)}\n${tab.pinned ? 'Pinned · ' : ''}${tabLifecycleLabel(tab, active, internal)}`}
      onDragStart={(event) => {
        beginTabDrag(tab.id, event.dataTransfer, event.currentTarget)
      }}
      onDragEnd={onDragEnd}
      onContextMenu={(event) => {
        event.preventDefault()
        openTabContextMenu(tab, event.clientX, event.clientY)
      }}
      onClick={onActivate}
      style={{ width, contentVisibility: 'auto', containIntrinsicSize: `${width}px 40px` }}
      className={`horizontal-tab no-drag relative h-10 min-w-0 shrink-0 text-left ${active ? 'is-active' : ''}`}
    >
      <div
        data-tab-surface
        className={`horizontal-tab-surface absolute inset-x-0 bottom-0 flex h-8 min-w-0 items-center gap-2 overflow-hidden rounded-control border px-2 ${tabTone} ${active ? 'vast-tab-active' : ''}`}
      >
        {isPlainNewTab ? (
          <span className="grid h-4 w-4 shrink-0 place-items-center rounded-micro bg-white/10 text-[9px] font-semibold text-white/70">
            N
          </span>
        ) : (
          <Favicon url={tab.url} favicon={tab.favicon} title={tab.title} />
        )}
        <span className={`min-w-0 flex-1 truncate text-xs font-medium ${internalMeta ? internalMeta.labelClassName : ''}`}>{tab.title}</span>
        {tab.status === 'loading' && <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin text-vast-cyan" aria-label="Loading" />}
        {tab.status === 'error' && <CircleAlert className="h-3.5 w-3.5 shrink-0 text-red-300" aria-label="Load failed" />}
        <CaptureIndicator capture={tab.capture} />
        {tab.muted && <Volume2 className="h-3.5 w-3.5 shrink-0 text-vast-soft" aria-label="Muted" />}
        {showGroupLabel && (
          <span
            className="hidden max-w-16 items-center rounded-control border border-white/6 bg-white/[0.035] px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.08em] text-vast-soft xl:flex"
            title={group.name}
          >
            <span className="truncate">{group.name}</span>
          </span>
        )}
        {!active && isTabAsleep(tab, internal) && <Moon className="h-3.5 w-3.5 shrink-0 text-vast-soft" aria-label="Asleep, reloads when opened" />}
        <span
          role="button"
          tabIndex={0}
          title="Close tab"
          onClick={(event) => {
            event.stopPropagation()
            onClose()
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            event.stopPropagation()
            onClose()
          }}
          className="horizontal-tab-close absolute end-2 grid h-5 w-5 place-items-center rounded-checkbox text-white/45 hover:bg-white/10 hover:text-white"
        >
          <X className="h-3.5 w-3.5" />
        </span>
      </div>
    </button>
  )
}

const HorizontalTab = memo(HorizontalTabComponent, (previous, next) =>
  previous.tab === next.tab &&
  previous.active === next.active &&
  previous.group === next.group &&
  previous.width === next.width &&
  previous.layoutKey === next.layoutKey
)

function tabDisplayHost(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.hostname : parsed.protocol.replace(':', '')
  } catch {
    return url
  }
}

function bookmarkBarItemKey(item: { type: 'folder'; folder: BookmarkFolder } | { type: 'bookmark'; bookmark: BookmarkModel }): string {
  return item.type === 'folder' ? `folder:${item.folder.id}` : `bookmark:${item.bookmark.id}`
}

export function BookmarksBar({ variant = 'horizontal' }: { variant?: ChromeVariant }): JSX.Element | null {
  const runtime = useBrowserRuntime()
  const visible = useBrowserStore((state) => state.settings.bookmarksBarVisible)
  const onlyOnNewTab = useBrowserStore((state) => state.settings.bookmarksBarOnlyOnNewTab)
  const activeTabUrl = useBrowserStore((state) => selectActiveTab(state)?.url ?? '')
  const bookmarks = useBrowserStore((state) => state.bookmarks)
  const folders = useBrowserStore((state) => state.bookmarkFolders)
  const [openMenuId, setOpenMenuId] = useState<string | null>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const itemWidthCacheRef = useRef(new Map<string, number>())
  const replacedNewTabRef = useRef(false)
  const [visibleCount, setVisibleCount] = useState(Infinity)
  const openBookmark = (url: string): void => {
    if (activeTabUrl === INTERNAL_NEW_TAB_URL && !replacedNewTabRef.current) {
      replacedNewTabRef.current = true
      runtime.navigateActive(url)
    }
    else runtime.openUrlInNewTab(url)
  }

  useEffect(() => {
    replacedNewTabRef.current = false
  }, [activeTabUrl])

  // Rebuilt only when bookmarks or folders change, not on every navigation.
  const { orderedItems, orderedItemKeys, orderedItemSignature } = useMemo(() => {
    const items: Array<{ type: 'folder'; folder: BookmarkFolder } | { type: 'bookmark'; bookmark: BookmarkModel }> = [
      ...folders.map((folder) => ({ type: 'folder' as const, folder })),
      ...bookmarks.filter((bookmark) => !bookmark.folderId).map((bookmark) => ({ type: 'bookmark' as const, bookmark }))
    ]
    return {
      orderedItems: items,
      orderedItemKeys: items.map(bookmarkBarItemKey),
      orderedItemSignature: items
        .map((item) => (item.type === 'folder' ? `folder:${item.folder.id}:${item.folder.name}` : `bookmark:${item.bookmark.id}:${item.bookmark.title}:${item.bookmark.url}`))
        .join('|')
    }
  }, [bookmarks, folders])
  const hiddenOnThisPage = onlyOnNewTab && activeTabUrl !== INTERNAL_NEW_TAB_URL

  useLayoutEffect(() => {
    itemWidthCacheRef.current.clear()
    setVisibleCount(Infinity)
  }, [orderedItemSignature])

  useLayoutEffect(() => {
    const bar = barRef.current
    if (!visible || hiddenOnThisPage) {
      setVisibleCount(Infinity)
      return
    }
    if (!bar) return

    const compute = (): void => {
      const barWidth = bar.clientWidth
      const items = Array.from(bar.querySelectorAll<HTMLElement>('[data-bookmark-item]'))
      for (const item of items) {
        const key = item.dataset.bookmarkKey
        if (key && item.offsetWidth > 0) {
          itemWidthCacheRef.current.set(key, item.offsetWidth)
        }
      }
      const itemWidths = orderedItemKeys.map((key) => itemWidthCacheRef.current.get(key) ?? 0)
      const nextVisibleCount = calculateVisibleBookmarkCount({ barWidth, itemWidths })
      if (nextVisibleCount === null) {
        return
      }
      if (nextVisibleCount === 0 && orderedItemKeys.length === 0) {
        setVisibleCount(Infinity)
        return
      }
      setVisibleCount(nextVisibleCount)
    }

    const ro = new ResizeObserver(compute)
    ro.observe(bar)
    compute()
    const frame = window.requestAnimationFrame(compute)
    return () => {
      window.cancelAnimationFrame(frame)
      ro.disconnect()
    }
  // Re-measure when the items or the bar's visibility change; a navigation
  // that keeps the bar visible no longer forces a synchronous layout here.
  }, [orderedItemKeys, visible, hiddenOnThisPage])

  if (!visible || hiddenOnThisPage) return null

  const visCount = visibleCount === Infinity ? orderedItems.length : visibleCount
  const visibleItems = orderedItems.slice(0, visCount)
  const overflowItems = orderedItems.slice(visCount)

  if (variant === 'purist' && orderedItems.length === 0) return null

  return (
    <div
      ref={barRef}
      className={`horizontal-bookmarks-bar no-drag flex h-9 items-center gap-1 text-xs text-vast-soft ${variant === 'purist' ? 'purist-bookmarks-bar' : 'px-3'}`}
    >
      {visibleItems.map((item) =>
        item.type === 'folder' ? (
          <FolderButton
            key={item.folder.id}
            itemKey={bookmarkBarItemKey(item)}
            folder={item.folder}
            open={openMenuId === item.folder.id}
            onToggle={() => setOpenMenuId((id) => (id === item.folder.id ? null : item.folder.id))}
            onOpen={(url) => {
              openBookmark(url)
              setOpenMenuId(null)
            }}
          />
        ) : (
          <BookmarkButton
            key={item.bookmark.id}
            itemKey={bookmarkBarItemKey(item)}
            bookmark={item.bookmark}
            onOpen={openBookmark}
          />
        )
      )}

      {overflowItems.length > 0 && (
        <div className="relative">
          <button
            type="button"
            onClick={() => setOpenMenuId((id) => (id === 'bookmark-overflow' ? null : 'bookmark-overflow'))}
            className="chrome-bookmark-overflow flex h-7 items-center gap-1 rounded-control px-2 hover:bg-white/[0.07] hover:text-white"
            title="More bookmarks"
          >
            <MoreHorizontal className="h-4 w-4" />
            {variant !== 'purist' && 'More'}
          </button>
          {openMenuId === 'bookmark-overflow' && (
            <BookmarkOverflowMenu
              items={overflowItems}
              allBookmarks={bookmarks}
              onOpen={(url) => {
                openBookmark(url)
                setOpenMenuId(null)
              }}
            />
          )}
        </div>
      )}
    </div>
  )
}

function BookmarkButton({ itemKey, bookmark, onOpen }: { itemKey: string; bookmark: BookmarkModel; onOpen: (url: string) => void }): JSX.Element {
  const openBookmarkContextMenu = useBookmarkContextMenu(bookmark, onOpen)

  return (
    <button
      type="button"
      data-bookmark-item
      data-bookmark-key={itemKey}
      onClick={() => onOpen(bookmark.url)}
      onContextMenu={openBookmarkContextMenu}
      className={`chrome-bookmark-item flex h-7 items-center rounded-control px-2 hover:bg-white/[0.07] hover:text-white${bookmark.title ? ' max-w-40 gap-2' : ''}`}
      title={bookmark.url}
    >
      <Favicon url={bookmark.url} favicon={bookmark.favicon} title={bookmark.title} />
      {bookmark.title && <span className="truncate">{bookmark.title}</span>}
    </button>
  )
}

function FolderButton({
  itemKey,
  folder,
  open,
  onToggle,
  onOpen
}: {
  itemKey: string
  folder: BookmarkFolder
  open: boolean
  onToggle: () => void
  onOpen: (url: string) => void
}): JSX.Element {
  const allBookmarks = useBrowserStore((state) => state.bookmarks)
  const bookmarks = useMemo(() => allBookmarks.filter((bookmark) => bookmark.folderId === folder.id), [allBookmarks, folder.id])
  const openFolderContextMenu = useBookmarkFolderContextMenu(folder, bookmarks, onOpen)

  return (
    <div className="relative" data-bookmark-item data-bookmark-key={itemKey}>
      <button
        type="button"
        onClick={onToggle}
        onContextMenu={openFolderContextMenu}
        className="chrome-bookmark-folder flex h-7 max-w-44 items-center gap-2 rounded-control px-2 hover:bg-white/[0.07] hover:text-white"
      >
        <Folder className="h-3.5 w-3.5 text-vast-cyan" />
        <span className="truncate">{folder.name}</span>
        <ChevronDown className="h-3 w-3" />
      </button>
      {open && <BookmarkMenu bookmarks={bookmarks} onOpen={onOpen} />}
    </div>
  )
}

function BookmarkOverflowMenu({
  items,
  allBookmarks,
  onOpen
}: {
  items: Array<{ type: 'folder'; folder: BookmarkFolder } | { type: 'bookmark'; bookmark: BookmarkModel }>
  allBookmarks: BookmarkModel[]
  onOpen: (url: string) => void
}): JSX.Element {
  return (
    <div className="bookmark-menu absolute left-0 top-9 z-50 w-80 vast-float vast-menu-surface border border-white/10 shadow-glass">
      {items.map((item) => {
        if (item.type === 'bookmark') {
          return <BookmarkMenuItem key={item.bookmark.id} bookmark={item.bookmark} onOpen={onOpen} />
        }
        const folderBookmarks = allBookmarks.filter((bookmark) => bookmark.folderId === item.folder.id)
        return (
          <div key={item.folder.id} className="rounded-control px-2 py-2">
            <div className="mb-1 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-vast-soft">
              <Folder className="h-3.5 w-3.5 text-vast-cyan" />
              {item.folder.name}
            </div>
            {folderBookmarks.length === 0 ? (
              <div className="px-2 py-1 text-xs text-vast-soft">No bookmarks</div>
            ) : (
              folderBookmarks.map((bookmark) => <BookmarkMenuItem key={bookmark.id} bookmark={bookmark} onOpen={onOpen} compact />)
            )}
          </div>
        )
      })}
    </div>
  )
}

function BookmarkMenu({
  bookmarks,
  onOpen
}: {
  bookmarks: BookmarkModel[]
  onOpen: (url: string) => void
}): JSX.Element {
  return (
    <div className="bookmark-menu absolute left-0 top-9 z-50 w-72 vast-float vast-menu-surface border border-white/10 shadow-glass">
      {bookmarks.length === 0 && <div className="px-3 py-3 text-sm text-vast-soft">No bookmarks in this folder.</div>}
      {bookmarks.map((bookmark) => (
        <BookmarkMenuItem key={bookmark.id} bookmark={bookmark} onOpen={onOpen} />
      ))}
    </div>
  )
}

function BookmarkMenuItem({
  bookmark,
  onOpen,
  compact = false
}: {
  bookmark: BookmarkModel
  onOpen: (url: string) => void
  compact?: boolean
}): JSX.Element {
  const openBookmarkContextMenu = useBookmarkContextMenu(bookmark, onOpen)

  return (
    <button
      type="button"
      onClick={() => onOpen(bookmark.url)}
      onContextMenu={openBookmarkContextMenu}
      className={`vast-menu-row flex w-full items-center gap-3 text-left hover:bg-white/[0.07] ${
        compact ? 'is-nested px-2 py-1.5' : 'px-3 py-2'
      }`}
    >
      <Favicon url={bookmark.url} favicon={bookmark.favicon} title={bookmark.title} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium text-white">{bookmark.title}</div>
        <div className="truncate text-xs text-vast-soft">{displayUrl(bookmark.url)}</div>
      </div>
    </button>
  )
}

function useBookmarkContextMenu(bookmark: BookmarkModel, onOpen: (url: string) => void): (event: MouseEvent<HTMLElement>) => void {
  const openContextMenu = useBrowserStore((state) => state.openContextMenu)
  const openPromptDialog = useBrowserStore((state) => state.openPromptDialog)
  const folders = useBrowserStore((state) => state.bookmarkFolders)
  const createBookmarkFolder = useBrowserStore((state) => state.createBookmarkFolder)
  const updateBookmark = useBrowserStore((state) => state.updateBookmark)
  const removeBookmark = useBrowserStore((state) => state.removeBookmark)

  return (event) => {
    event.preventDefault()
    event.stopPropagation()
    openContextMenu({
      x: event.clientX,
      y: event.clientY,
      title: bookmark.title,
      items: [
        {
          id: 'open',
          label: 'Open bookmark',
          action: () => onOpen(bookmark.url)
        },
        {
          id: 'copy-url',
          label: 'Copy URL',
          action: () => copyText(bookmark.url)
        },
        { id: 'separator-1', label: '', separator: true },
        {
          id: 'edit-title',
          label: 'Edit title',
          action: () =>
            openPromptDialog({
              title: 'Edit bookmark title',
              label: 'Title',
              placeholder: bookmark.title,
              defaultValue: bookmark.title,
              confirmLabel: 'Save title',
              allowEmpty: true,
              onConfirm: (title) => updateBookmark(bookmark.id, { title })
            })
        },
        {
          id: 'edit-url',
          label: 'Edit URL',
          action: () =>
            openPromptDialog({
              title: 'Edit bookmark URL',
              label: 'URL',
              placeholder: bookmark.url,
              confirmLabel: 'Save URL',
              onConfirm: (url) => updateBookmark(bookmark.id, { url })
            })
        },
        {
          id: 'move-folder',
          label: 'Move to folder',
          detail: bookmark.folderId ? folders.find((folder) => folder.id === bookmark.folderId)?.name : 'Currently in bookmarks bar',
          action: () =>
            openPromptDialog({
              title: 'Move bookmark',
              label: 'Folder name',
              placeholder: 'Leave blank for bookmarks bar',
              confirmLabel: 'Move bookmark',
              onConfirm: (folderName) => {
                const name = folderName.trim()
                if (!name) {
                  updateBookmark(bookmark.id, { folderId: undefined })
                  return
                }
                const existing = folders.find((folder) => folder.name.toLowerCase() === name.toLowerCase())
                const folder = existing ?? createBookmarkFolder(name)
                updateBookmark(bookmark.id, { folderId: folder.id })
              }
            })
        },
        { id: 'separator-2', label: '', separator: true },
        {
          id: 'remove',
          label: 'Remove bookmark',
          danger: true,
          action: () => removeBookmark(bookmark.id)
        }
      ]
    })
  }
}

function useBookmarkFolderContextMenu(
  folder: BookmarkFolder,
  bookmarks: BookmarkModel[],
  onOpen: (url: string) => void
): (event: MouseEvent<HTMLElement>) => void {
  const openContextMenu = useBrowserStore((state) => state.openContextMenu)
  const openPromptDialog = useBrowserStore((state) => state.openPromptDialog)
  const updateBookmarkFolder = useBrowserStore((state) => state.updateBookmarkFolder)
  const deleteBookmarkFolder = useBrowserStore((state) => state.deleteBookmarkFolder)

  return (event) => {
    event.preventDefault()
    event.stopPropagation()
    openContextMenu({
      x: event.clientX,
      y: event.clientY,
      title: folder.name,
      items: [
        {
          id: 'open-all',
          label: 'Open all bookmarks',
          disabled: bookmarks.length === 0,
          action: () => {
            for (const bookmark of bookmarks) onOpen(bookmark.url)
          }
        },
        {
          id: 'rename',
          label: 'Rename folder',
          action: () =>
            openPromptDialog({
              title: 'Rename bookmark folder',
              label: 'Folder name',
              placeholder: folder.name,
              confirmLabel: 'Rename folder',
              onConfirm: (name) => updateBookmarkFolder(folder.id, { name })
            })
        },
        { id: 'separator', label: '', separator: true },
        {
          id: 'delete',
          label: 'Delete folder',
          detail: 'Bookmarks move back to the bookmarks bar.',
          danger: true,
          action: () => deleteBookmarkFolder(folder.id)
        }
      ]
    })
  }
}
