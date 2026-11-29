import { ChevronsLeft, ChevronsRight, Plus, Search } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { playEnter } from '../../lib/motion'
import { useBrowserStore, selectActiveWorkspace } from '../../store/browser-store'
import { IconButton } from '../ui/IconButton'
import { WorkspaceSwitcher } from '../workspaces/WorkspaceSwitcher'
import { TabRow } from './TabRow'
import { useExternalTabDrop } from '../../lib/use-external-tab-drop'
import { useTabReorderDrop } from '../../lib/use-tab-reorder-drop'

// One outlined field surface shared by the command search and its collapse button.
const SIDEBAR_FIELD = 'h-9 rounded-control border border-white/8 bg-white/[0.035] text-vast-soft shadow-[inset_0_1px_0_rgba(255,255,255,0.025)] transition hover:border-white/14 hover:bg-white/6.5 hover:text-white focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-white/40'

export function Sidebar({ forcedCollapsed = false, onManualExpand }: { forcedCollapsed?: boolean; onManualExpand?: () => void }): JSX.Element {
  const externalDrop = useExternalTabDrop<HTMLElement>()
  const workspace = useBrowserStore(selectActiveWorkspace)
  const tabs = useBrowserStore((state) => state.tabs)
  const sidebarDensity = useBrowserStore((state) => state.settings.sidebarDensity)
  const savedSidebarCollapsed = useBrowserStore((state) => state.sidebarCollapsed)
  const sidebarCollapsed = forcedCollapsed || savedSidebarCollapsed
  const setSidebarCollapsed = useBrowserStore((state) => state.setSidebarCollapsed)
  const setCommandPaletteOpen = useBrowserStore((state) => state.setCommandPaletteOpen)
  const createTab = useBrowserStore((state) => state.createTab)

  const tabLayout = useMemo(() => {
    const workspaceTabs = workspace ? tabs.filter((tab) => tab.workspaceId === workspace.id) : []
    return {
      pinnedTabs: workspaceTabs.filter((tab) => tab.pinned),
      regularTabs: workspaceTabs.filter((tab) => !tab.pinned)
    }
  }, [tabs, workspace])
  const { pinnedTabs, regularTabs } = tabLayout
  const compactDensity = sidebarDensity === 'compact'
  const asideRef = useRef<HTMLElement | null>(null)
  const tabsListRef = useRef<HTMLDivElement | null>(null)
  const reorderDrop = useTabReorderDrop(tabsListRef, 'y')
  const [compactContents, setCompactContents] = useState(sidebarCollapsed)
  const showCompactContents = sidebarCollapsed || compactContents
  const tabLayoutKey = useMemo(
    () => `${[...pinnedTabs, ...regularTabs].map((tab) => tab.id).join('|')}:${pinnedTabs.length}:${showCompactContents ? 1 : 0}:${compactDensity ? 1 : 0}`,
    [pinnedTabs, regularTabs, showCompactContents, compactDensity]
  )

  // Expanded labels appear once the width transition has ended (event-driven:
  // nothing is measured per frame), then fade in. Collapsing switches to the
  // compact contents at once, before the width shrinks.
  useEffect(() => {
    if (sidebarCollapsed) {
      setCompactContents(true)
      return undefined
    }
    if (!compactContents) return undefined
    const aside = asideRef.current
    if (!aside) return undefined
    const reveal = (): void => setCompactContents(false)
    const onTransitionEnd = (event: TransitionEvent): void => {
      if (event.target === aside && event.propertyName === 'width') reveal()
    }
    aside.addEventListener('transitionend', onTransitionEnd)
    // No transition runs when the width is already final or motion is off.
    const settled = Math.abs(aside.getBoundingClientRect().width - (compactDensity ? 220 : 248)) < 1
    const fallback = window.setTimeout(reveal, settled ? 0 : 400)
    return () => {
      aside.removeEventListener('transitionend', onTransitionEnd)
      window.clearTimeout(fallback)
    }
  }, [sidebarCollapsed, compactContents, compactDensity])

  // The expanded contents fade in as one block, once, after the width settles.
  const revealedRef = useRef(showCompactContents)
  useLayoutEffect(() => {
    const wasCompact = revealedRef.current
    revealedRef.current = showCompactContents
    const aside = asideRef.current
    if (!wasCompact || showCompactContents || !aside) return
    for (const part of aside.querySelectorAll<HTMLElement>(':scope > [data-sidebar-part]')) playEnter(part, 'fade')
  }, [showCompactContents])

  // While the width animates, pin the page area at its final size so the web
  // page is resized once instead of on every frame of the transition.
  const firstWidthRef = useRef(true)
  useLayoutEffect(() => {
    if (firstWidthRef.current) {
      firstWidthRef.current = false
      return undefined
    }
    const aside = asideRef.current
    const shell = aside?.closest<HTMLElement>('.app-shell')
    const stage = shell?.querySelector<HTMLElement>('.browser-stage-shell')
    if (!aside || !shell || !stage) return undefined
    const targetWidth = sidebarCollapsed ? 64 : compactDensity ? 220 : 248
    const startWidth = aside.getBoundingClientRect().width
    if (Math.abs(startWidth - targetWidth) < 1) return undefined
    shell.style.setProperty('--vast-stage-final-width', `${stage.getBoundingClientRect().width + startWidth - targetWidth}px`)
    shell.classList.add('is-sidebar-resizing')
    const release = (): void => {
      shell.classList.remove('is-sidebar-resizing')
      shell.style.removeProperty('--vast-stage-final-width')
    }
    const onTransitionEnd = (event: TransitionEvent): void => {
      if (event.target === aside && event.propertyName === 'width') release()
    }
    aside.addEventListener('transitionend', onTransitionEnd)
    const fallback = window.setTimeout(release, 400)
    return () => {
      aside.removeEventListener('transitionend', onTransitionEnd)
      window.clearTimeout(fallback)
      release()
    }
  }, [sidebarCollapsed, compactDensity])

  return (
    <aside
      ref={asideRef}
      data-tab-sidebar
      {...externalDrop}
      className={`drag relative flex min-h-0 shrink-0 flex-col border-r border-white/8 bg-[#090909]/88 text-white backdrop-blur-2xl transition-[width] duration-(--vast-motion-sidebar) ease-smooth ${
        sidebarCollapsed ? 'w-16' : compactDensity ? 'w-[220px]' : 'w-[248px]'
      }`}
      data-sidebar-content={showCompactContents ? 'compact' : 'expanded'}
    >
      {/* No brand row: the command search opens the sidebar, with a small collapse button beside it. */}
      {showCompactContents ? (
        <div data-sidebar-part className="vertical-sidebar-top no-drag flex w-16 shrink-0 justify-center pb-2 pt-4">
          <IconButton className="sidebar-tile" tooltip="Expand sidebar" onClick={() => { onManualExpand?.(); setSidebarCollapsed(false) }}>
            <ChevronsRight className="h-4 w-4" />
          </IconButton>
        </div>
      ) : (
        <div data-sidebar-part className={`vertical-sidebar-top no-drag flex items-center gap-2 px-4 pt-4 ${compactDensity ? 'pb-2' : 'pb-3'}`}>
          <button
            type="button"
            onClick={() => setCommandPaletteOpen(true)}
            className={`${SIDEBAR_FIELD} flex min-w-0 flex-1 items-center gap-2 px-3 text-left text-[12px]`}
          >
            <Search className="h-3.5 w-3.5" />
            <span className="min-w-0 flex-1 truncate">Command...</span>
            <kbd className="rounded-control border border-white/6 bg-black/20 px-1.5 py-0.5 text-[10px] text-vast-soft">⌘K</kbd>
          </button>
          <button
            type="button"
            title="Collapse sidebar"
            aria-label="Collapse sidebar"
            onClick={() => setSidebarCollapsed(true)}
            className={`${SIDEBAR_FIELD} grid w-9 shrink-0 place-items-center`}
          >
            <ChevronsLeft className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div data-sidebar-part className={`no-drag ${showCompactContents ? 'w-16 shrink-0 px-2' : 'px-4'} ${compactDensity ? 'pb-2' : 'pb-4'}`}>
        <WorkspaceSwitcher compact={showCompactContents} followRef={tabsListRef} />
      </div>

      {/* The 10px scrollbar gutter is reserved inside the right padding, so tab
          rows are exactly as wide as the workspace rows above. */}
      <div data-sidebar-part className={`no-drag min-h-0 flex-1 overflow-y-auto ${showCompactContents ? 'vertical-tabs-scroll-compact w-16 shrink-0 px-2' : 'pl-4 pr-1.5'} pb-4`}>
        <div
          ref={tabsListRef}
          onDragOver={reorderDrop.onDragOver}
          onDragLeave={reorderDrop.onDragLeave}
          onDrop={reorderDrop.onDrop}
          className="relative space-y-1"
          data-testid="vertical-tabs-list"
        >
          {/* First child: space-y spacing only applies between later siblings. */}
          <div ref={reorderDrop.indicatorRef} aria-hidden="true" className="tab-drop-indicator" data-axis="y" />
          {pinnedTabs.map((tab) => (
            <TabRow key={tab.id} tab={tab} active={tab.id === workspace?.activeTabId} compact={showCompactContents} layoutKey={tabLayoutKey} />
          ))}
          {pinnedTabs.length > 0 && regularTabs.length > 0 && <div className="mx-2 my-2 h-px bg-white/[0.07]" />}
          {regularTabs.map((tab) => (
            <TabRow key={tab.id} tab={tab} active={tab.id === workspace?.activeTabId} compact={showCompactContents} layoutKey={tabLayoutKey} />
          ))}
        </div>
      </div>

      <div data-sidebar-part className={`no-drag border-t border-white/[0.07] ${showCompactContents ? 'grid w-16 shrink-0 place-items-center p-2' : 'p-3'}`}>
        {showCompactContents ? (
          <IconButton className="sidebar-tile" tooltip="New tab" data-testid="vertical-new-tab" onClick={() => createTab({ activate: true })}>
            <Plus className="h-4 w-4" />
          </IconButton>
        ) : (
          <button
            type="button"
            title="New tab"
            onClick={() => createTab({ activate: true })}
            data-testid="vertical-new-tab"
            className="flex h-10 w-full items-center gap-2.5 rounded-control border border-white/8 bg-white/4.5 px-3 text-left text-[13px] font-semibold text-white/85 shadow-[inset_0_1px_0_rgba(255,255,255,0.025)] transition hover:border-white/[0.14] hover:bg-white/7.5 hover:text-white"
          >
            <span className="grid h-6 w-6 place-items-center rounded-control bg-vast-cyan/9 text-vast-cyan"><Plus className="h-3.5 w-3.5" /></span>
            <span className="min-w-0 flex-1">New tab</span>
            <kbd className="text-[10px] font-medium text-white/30">Ctrl T</kbd>
          </button>
        )}
      </div>
    </aside>
  )
}
