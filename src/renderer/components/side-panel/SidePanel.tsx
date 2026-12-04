import { copyText } from '../../lib/clipboard'
import {
  Bookmark,
  Check,
  Clock3,
  Copy,
  Download,
  Edit3,
  Folder,
  GripHorizontal,
  History,
  ListChecks,
  NotebookPen,
  Pause,
  Play,
  Pin,
  PinOff,
  Plus,
  Puzzle,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  Trash2,
  X
} from 'lucide-react'
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { playMove, PresenceContext, useMotionRef } from '../../lib/motion'
import { INTERNAL_NEW_TAB_URL } from '../../../shared/constants'
import { generateCoverHistory } from '../../../shared/cover-history'
import { DEFAULT_COVER_HISTORY, workspaceHistoryMode, type CoverHistorySettings } from '../../../shared/history-policy'
import type { BookmarkFolder, SidePanelView } from '../../../shared/types'
import { useBrowserRuntime } from '../../app/browser-runtime'
import { formatBytes, formatRelativeTime } from '../../lib/format'
import { useBrowserStore, selectActiveTab, selectActiveWorkspace, selectVisibleRecordedHistory } from '../../store/browser-store'
import { HISTORY_RANGES, historyHost, historyMatchesQuery } from '../../lib/history-deletion'
import { confirmClearAllHistory, deleteHistory, newCoverGeneration, saveWorkspaceHistoryPolicy } from '../../lib/history-actions'
import { Favicon } from '../ui/Favicon'
import { IconButton } from '../ui/IconButton'
import { VastButton } from '../ui/VastButton'
import { useVastConfirm } from '../ui/useVastConfirm'
import { VastSelect } from '../ui/VastSelect'
import { VirtualRows } from '../ui/VirtualRows'
import { useExtensionContributions } from '../../extensions/extension-runtime'
import googleFavicon from '../../../../assets/logos/onboarding/google.png'

const views: Array<{ id: SidePanelView; title: string; icon: typeof NotebookPen }> = [
  { id: 'notes', title: 'Notes', icon: NotebookPen },
  { id: 'bookmarks', title: 'Bookmarks', icon: Bookmark },
  { id: 'history', title: 'History', icon: History },
  { id: 'downloads', title: 'Downloads', icon: Download },
  { id: 'reading-list', title: 'Reading', icon: ListChecks }
]

const PANEL_EDGE_GAP = 12

interface PanelPosition {
  x: number
  y: number
}

function minimumPanelTopInset(): number {
  return window.vast.app.platform === 'win32' ? 60 : PANEL_EDGE_GAP
}

function measurePanelTopInset(): number {
  const browserStage = document.querySelector<HTMLElement>('.browser-stage-shell')
  if (!browserStage) return minimumPanelTopInset()
  return Math.max(minimumPanelTopInset(), Math.round(browserStage.getBoundingClientRect().top) + PANEL_EDGE_GAP)
}

function panelHeightFor(viewportHeight: number, topInset: number): number {
  const availableHeight = Math.max(240, viewportHeight - topInset - PANEL_EDGE_GAP)
  const movementReserve = Math.min(96, Math.max(32, Math.round(availableHeight * 0.14)))
  return Math.max(240, Math.min(720, availableHeight - movementReserve))
}

function clampPanelPosition(
  position: PanelPosition,
  width: number,
  viewport: { width: number; height: number },
  topInset: number
): PanelPosition {
  const height = panelHeightFor(viewport.height, topInset)
  const maxX = Math.max(PANEL_EDGE_GAP, viewport.width - width - PANEL_EDGE_GAP)
  const maxY = Math.max(topInset, viewport.height - height - PANEL_EDGE_GAP)
  return {
    x: position.x < 0 ? maxX : Math.min(maxX, Math.max(PANEL_EDGE_GAP, position.x)),
    y: Math.min(maxY, Math.max(topInset, position.y))
  }
}

export function SidePanel({ pinned = false }: { pinned?: boolean }): JSX.Element | null {
  const open = useBrowserStore((state) => state.sidePanelOpen)
  const overlayPresence = useContext(PresenceContext)
  const activeView = useBrowserStore((state) => state.activeSidePanel)
  // A boolean, not the workspace object: activating any tab replaces that object.
  const hideExtensionPanels = useBrowserStore((state) => {
    const workspace = selectActiveWorkspace(state)
    return Boolean(workspace?.isPrivate || workspace?.identity?.sessionMode === 'ephemeral')
  })
  const extensionContributions = useExtensionContributions()
  const extensionPanels = hideExtensionPanels ? [] : extensionContributions.sidebar
  const [activeExtensionKey, setActiveExtensionKey] = useState<string | null>(null)
  const [extensionSurface, setExtensionSurface] = useState<{ src: string; partition: string } | null>(null)
  const setActiveView = useBrowserStore((state) => state.setActiveSidePanel)
  const sidePanelSettings = useBrowserStore((state) => state.settings.sidePanel)
  const updateSettings = useBrowserStore((state) => state.updateSettings)
  const runtime = useBrowserRuntime()
  const panelRef = useRef<HTMLElement | null>(null)
  // Floating panels slide in from the edge; a docked panel only eases its
  // contents in, since its slot resizes the page exactly once either way.
  const [motionKind] = useState(() => pinned ? 'panel' as const : 'docked' as const)
  const motionRef = useMotionRef(motionKind)
  const setPanel = useCallback((element: HTMLElement | null) => {
    panelRef.current = element
    motionRef(element)
  }, [motionRef])
  // Where the panel was when the pin button was pressed, for a FLIP move to
  // its pinned or docked place. Mode changes from window width just snap.
  const pinOriginRef = useRef<DOMRect | null>(null)
  const [width, setWidth] = useState(() => Math.max(304, Math.min(520, sidePanelSettings.width)))
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }))
  const [topInset, setTopInset] = useState(measurePanelTopInset)
  const [position, setPosition] = useState(() => clampPanelPosition(
    { x: sidePanelSettings.positionX, y: sidePanelSettings.positionY },
    Math.max(304, Math.min(520, sidePanelSettings.width)),
    { width: window.innerWidth, height: window.innerHeight },
    topInset
  ))

  useLayoutEffect(() => {
    const browserStage = document.querySelector<HTMLElement>('.browser-stage-shell')
    const updateTopInset = (): void => setTopInset(measurePanelTopInset())
    updateTopInset()
    const observer = browserStage ? new ResizeObserver(updateTopInset) : null
    if (browserStage) observer?.observe(browserStage)
    window.addEventListener('resize', updateTopInset)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', updateTopInset)
    }
  }, [])

  useEffect(() => {
    const nextWidth = Math.max(304, Math.min(520, sidePanelSettings.width))
    setWidth(nextWidth)
    setPosition((current) => clampPanelPosition(current, nextWidth, viewport, topInset))
  }, [sidePanelSettings.width, topInset, viewport])

  useEffect(() => {
    const onResize = (): void => {
      const nextViewport = { width: window.innerWidth, height: window.innerHeight }
      setViewport(nextViewport)
      setPosition((current) => clampPanelPosition(current, width, nextViewport, topInset))
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [topInset, width])

  const activeExtension = extensionPanels.find((panel) => panel.key === activeExtensionKey)
  const activeTitle = activeExtension?.title ?? views.find((view) => view.id === activeView)?.title ?? 'Notes'

  useEffect(() => {
    if (activeExtensionKey && !extensionPanels.some((panel) => panel.key === activeExtensionKey)) { setActiveExtensionKey(null); setExtensionSurface(null) }
  }, [activeExtensionKey, extensionPanels])

  useLayoutEffect(() => {
    const origin = pinOriginRef.current
    pinOriginRef.current = null
    const panel = panelRef.current
    if (!origin || !panel) return
    const rect = panel.getBoundingClientRect()
    playMove(panel, origin.left - rect.left, origin.top - rect.top)
  }, [pinned])

  // Inside an App overlay presence the parent unmounts this after its exit motion.
  if (!open && !overlayPresence) return null

  const openExtensionPanel = (key: string): void => {
    setActiveExtensionKey(key)
    setExtensionSurface(null)
    void window.vast.extensions.prepareSidebar(key).then((result) => {
      if (result.ok && result.surface) setExtensionSurface(result.surface)
      else setActiveExtensionKey(null)
    })
  }
  const startResize = (event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = width
    const fixedRight = position.x + width
    const onMove = (moveEvent: MouseEvent): void => {
      const nextWidth = Math.max(304, Math.min(520, startWidth - (moveEvent.clientX - startX)))
      setWidth(nextWidth)
      if (pinned) {
        setPosition((current) => clampPanelPosition({ x: fixedRight - nextWidth, y: current.y }, nextWidth, viewport, topInset))
      }
    }
    const onUp = (): void => {
      const finalWidth = Math.max(304, Math.min(520, startWidth - (lastPointerX - startX)))
      if (pinned) {
        const finalPosition = clampPanelPosition({ x: fixedRight - finalWidth, y: position.y }, finalWidth, viewport, topInset)
        setPosition(finalPosition)
        updateSettings({ sidePanel: { width: finalWidth, positionX: finalPosition.x, positionY: finalPosition.y } })
      } else {
        updateSettings({ sidePanel: { width: finalWidth } })
      }
      window.removeEventListener('mousemove', trackMove)
      window.removeEventListener('mouseup', onUp)
    }
    let lastPointerX = startX
    const trackMove = (moveEvent: MouseEvent): void => {
      lastPointerX = moveEvent.clientX
      onMove(moveEvent)
    }
    window.addEventListener('mousemove', trackMove)
    window.addEventListener('mouseup', onUp)
  }

  const startMove = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (!pinned || event.button !== 0 || (event.target as HTMLElement).closest('button, input, textarea, select, a')) return
    event.preventDefault()
    const startPointer = { x: event.clientX, y: event.clientY }
    const startPosition = position
    let lastPosition = position
    // Move the panel directly once per frame; React state is committed on release.
    let frame = 0
    const placePanel = (): void => {
      frame = 0
      const panel = panelRef.current
      if (!panel) return
      panel.style.left = `${lastPosition.x}px`
      panel.style.top = `${lastPosition.y}px`
    }
    const onMove = (moveEvent: MouseEvent): void => {
      lastPosition = clampPanelPosition(
        {
          x: startPosition.x + moveEvent.clientX - startPointer.x,
          y: startPosition.y + moveEvent.clientY - startPointer.y
        },
        width,
        viewport,
        topInset
      )
      if (!frame) frame = window.requestAnimationFrame(placePanel)
    }
    const onUp = (): void => {
      window.cancelAnimationFrame(frame)
      setPosition(lastPosition)
      updateSettings({ sidePanel: { positionX: lastPosition.x, positionY: lastPosition.y } })
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const panelHeight = panelHeightFor(viewport.height, topInset)
  const panelStyle: CSSProperties = pinned
    ? { position: 'absolute', width, height: panelHeight, left: position.x, top: position.y }
    : { position: 'relative', width: '100%', height: '100%' }

  return (
    <div
      className={`side-panel-slot no-drag ${pinned ? 'is-pinned' : 'is-docked'} ${open ? 'is-open' : 'is-closed'}`}
      data-pinned={pinned ? 'true' : 'false'}
      style={pinned ? undefined : { width }}
    >
    <aside
      className={`side-panel no-drag z-60 flex min-h-0 shrink-0 flex-col overflow-hidden border border-white/10 bg-[#090909]/96 backdrop-blur-2xl ${
        pinned ? 'rounded-panel shadow-[0_18px_54px_rgba(0,0,0,0.34)]' : 'border-b-0 border-r-0 border-t-0 shadow-none'
      }`}
      ref={setPanel}
      style={panelStyle}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        onMouseDown={startResize}
        className="absolute bottom-4 left-0 top-4 w-1 cursor-col-resize rounded-control bg-transparent hover:bg-vast-cyan/40"
      />
      <div
        className={`side-panel-header flex h-[72px] select-none items-center gap-3 border-b border-white/8 px-4 ${pinned ? 'cursor-move' : 'cursor-default'}`}
        data-testid="sidebar-drag-handle"
        title={pinned ? 'Drag side panel' : undefined}
        onMouseDown={pinned ? startMove : undefined}
      >
        <IconButton
          tooltip={pinned ? 'Unpin side panel' : 'Pin side panel over page'}
          aria-label={pinned ? 'Unpin side panel' : 'Pin side panel over page'}
          aria-pressed={pinned}
          active={pinned}
          className="side-panel-pin-button"
          onClick={() => {
            pinOriginRef.current = panelRef.current?.getBoundingClientRect() ?? null
            updateSettings({ sidePanel: { mode: pinned ? 'docked' : 'overlay' } })
          }}
        >
          {pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
        </IconButton>
        <div className="min-w-0 truncate text-left text-xl font-semibold text-white">{activeTitle}</div>
        {pinned && <GripHorizontal className="ml-auto h-4 w-4 text-white/25" aria-hidden="true" />}
      </div>
      <div role="tablist" aria-label="Side panel sections" className="flex gap-1 overflow-x-auto border-b border-white/8 p-2">
        {views.map((view) => {
          const Icon = view.icon
          return (
            <button
              key={view.id}
              type="button"
              title={view.title}
              role="tab"
              aria-selected={activeView === view.id}
              onClick={() => { setActiveExtensionKey(null); setExtensionSurface(null); setActiveView(view.id) }}
              className={`flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-control px-1 transition ${
                activeView === view.id ? 'bg-white/11 text-vast-cyan' : 'text-vast-soft hover:bg-white/6 hover:text-white'
              }`}
            >
              <Icon className="h-4 w-4" />
              {sidePanelSettings.showLabels && width >= 440 && <span className="truncate text-[11px] font-medium">{view.title}</span>}
            </button>
          )
        })}
        {extensionPanels.map((panel) => (
          <button key={panel.key} type="button" title={`${panel.title} — ${panel.extensionName}`} role="tab" aria-selected={activeExtensionKey === panel.key} onClick={() => openExtensionPanel(panel.key)} className={`flex min-h-10 min-w-10 flex-1 items-center justify-center gap-1.5 rounded-control px-1 transition ${activeExtensionKey === panel.key ? 'bg-white/11 text-vast-cyan' : 'text-vast-soft hover:bg-white/6 hover:text-white'}`}>
            <Puzzle className="h-4 w-4" />
            {sidePanelSettings.showLabels && width >= 440 && <span className="truncate text-[11px] font-medium">{panel.title}</span>}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain p-4 pb-6">
        {activeExtensionKey ? (extensionSurface ? <webview key={`${activeExtensionKey}-${extensionSurface.src}`} src={extensionSurface.src} partition={extensionSurface.partition} className="h-full min-h-[360px] w-full rounded-control bg-transparent" /> : <div className="grid h-full min-h-[240px] place-items-center text-sm text-vast-soft">Loading extension panel…</div>) : <>
          {activeView === 'notes' && <NotesPanel />}
          {activeView === 'bookmarks' && <BookmarksPanel />}
          {activeView === 'history' && <HistoryPanel />}
          {activeView === 'downloads' && <DownloadsPanel />}
          {activeView === 'reading-list' && <ReadingListPanel />}
        </>}
      </div>
    </aside>
    </div>
  )
}

function PanelSearch({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder: string }): JSX.Element {
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-vast-soft" />
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className="h-10 w-full rounded-card border border-white/10 bg-black/20 pl-9 pr-3 text-sm text-white outline-hidden placeholder:text-vast-soft"
      />
    </div>
  )
}

function NotesPanel(): JSX.Element {
  // Narrow selectors: title, progress and favicon updates of the active tab
  // must not re-render the panel; only its URL and the workspace matter here.
  const activeTabUrl = useBrowserStore((state) => selectActiveTab(state)?.url)
  const workspaceId = useBrowserStore((state) => selectActiveWorkspace(state)?.id)
  const notes = useBrowserStore((state) => state.notes)
  const addNote = useBrowserStore((state) => state.addNote)
  const updateNote = useBrowserStore((state) => state.updateNote)
  const deleteNote = useBrowserStore((state) => state.deleteNote)
  const confirm = useVastConfirm()
  const [query, setQuery] = useState('')
  const queryText = query.toLowerCase().trim()
  const workspaceNotes = notes
    .filter((note) => note.workspaceId === workspaceId || note.url === activeTabUrl)
    .filter((note) => !queryText || `${note.title} ${note.body} ${note.url ?? ''}`.toLowerCase().includes(queryText))

  return (
    <div className="space-y-3">
      <PanelSearch value={query} onChange={setQuery} placeholder="Search notes" />
      <VastButton
        size="sm"
        className="vast-button--block"
        icon={<Plus className="h-4 w-4 text-vast-cyan" />}
        onClick={() => {
          const state = useBrowserStore.getState()
          const activeTab = selectActiveTab(state)
          addNote({
            title: activeTab ? activeTab.title : 'New note',
            body: '',
            url: activeTab?.url,
            workspaceId: selectActiveWorkspace(state)?.id
          })
        }}
      >
        New URL/workspace note
      </VastButton>
      {workspaceNotes.map((note) => (
        <div key={note.id} className="rounded-card border border-white/10 bg-white/4.5 p-3">
          <input
            value={note.title}
            onChange={(event) => updateNote(note.id, { title: event.target.value })}
            className="w-full bg-transparent text-sm font-semibold text-white outline-hidden"
          />
          <textarea
            value={note.body}
            onChange={(event) => updateNote(note.id, { body: event.target.value })}
            placeholder="Write locally..."
            rows={5}
            className="mt-2 w-full resize-none rounded-control border border-white/8 bg-black/20 p-3 text-sm leading-6 text-vast-soft outline-hidden placeholder:text-vast-soft/60 focus:border-vast-cyan/30"
          />
          <div className="mt-2 flex items-center justify-between text-[11px] text-vast-soft">
            <span>{note.url ? 'URL note' : 'Workspace note'}</span>
            <button type="button" onClick={async () => { if (await confirm(`Delete “${note.title || 'Untitled note'}”?`, 'This note will be deleted.', 'Delete', { danger: true })) deleteNote(note.id) }} className="text-[11px] text-vast-soft transition hover:text-white">
              Delete
            </button>
          </div>
        </div>
      ))}
      {workspaceNotes.length === 0 && <EmptyPanel icon={NotebookPen} text={queryText ? 'No notes match this search.' : 'Notes you attach to this workspace or URL will appear here.'} />}
    </div>
  )
}

type BookmarkModel = ReturnType<typeof useBrowserStore.getState>['bookmarks'][number]

// One row per virtualized line. Folder cards are split into a header row and
// item rows whose borders, padding and spacing reproduce the original card.
type BookmarkRow =
  | { kind: 'folder'; key: string; folder: BookmarkFolder; empty: boolean }
  | { kind: 'folder-item'; key: string; bookmark: BookmarkModel; last: boolean }
  | { kind: 'loose'; key: string; bookmark: BookmarkModel }

// The list ends without a trailing group gap, like the original stack.
type PlacedBookmarkRow = BookmarkRow & { final?: boolean }

const GROUP_GAP = 16
const bookmarkRowKey = (row: PlacedBookmarkRow): string => row.key
const bookmarkRowGap = (row: PlacedBookmarkRow): number =>
  !row.final && ((row.kind === 'folder' && row.empty) || (row.kind === 'folder-item' && row.last) || row.kind === 'loose') ? GROUP_GAP : 0
const bookmarkRowEstimate = (row: PlacedBookmarkRow): number =>
  row.kind === 'folder' ? (row.empty ? 60 : 52) + bookmarkRowGap(row) : row.kind === 'folder-item' ? (row.last ? 52 : 48) + bookmarkRowGap(row) : 44 + GROUP_GAP

function BookmarksPanel(): JSX.Element {
  const runtime = useBrowserRuntime()
  const bookmarks = useBrowserStore((state) => state.bookmarks)
  const folders = useBrowserStore((state) => state.bookmarkFolders)
  const createFolder = useBrowserStore((state) => state.createBookmarkFolder)
  const updateBookmark = useBrowserStore((state) => state.updateBookmark)
  const removeBookmark = useBrowserStore((state) => state.removeBookmark)
  const updateFolder = useBrowserStore((state) => state.updateBookmarkFolder)
  const deleteFolder = useBrowserStore((state) => state.deleteBookmarkFolder)
  const openPromptDialog = useBrowserStore((state) => state.openPromptDialog)
  const [query, setQuery] = useState('')
  const [editingBookmarkId, setEditingBookmarkId] = useState<string | null>(null)
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null)
  const queryText = query.toLowerCase().trim()
  const openBookmark = (url: string): void => {
    // Read at click time; subscribing re-rendered every bookmark on each tab update.
    if (selectActiveTab(useBrowserStore.getState())?.url === INTERNAL_NEW_TAB_URL) runtime.navigateActive(url)
    else runtime.openUrlInNewTab(url)
  }

  const rows = useMemo(() => {
    const matches = (bookmark: BookmarkModel): boolean =>
      !queryText || `${bookmark.title} ${bookmark.url}`.toLowerCase().includes(queryText)
    // Group once instead of filtering every bookmark for every folder.
    const byFolder = new Map<string, BookmarkModel[]>()
    const loose: BookmarkModel[] = []
    for (const bookmark of bookmarks) {
      if (!matches(bookmark)) continue
      if (!bookmark.folderId) loose.push(bookmark)
      else {
        const items = byFolder.get(bookmark.folderId)
        if (items) items.push(bookmark)
        else byFolder.set(bookmark.folderId, [bookmark])
      }
    }
    const next: PlacedBookmarkRow[] = []
    for (const folder of folders) {
      const items = byFolder.get(folder.id) ?? []
      if (queryText && items.length === 0 && !folder.name.toLowerCase().includes(queryText)) continue
      next.push({ kind: 'folder', key: `folder:${folder.id}`, folder, empty: items.length === 0 })
      items.forEach((bookmark, index) => next.push({ kind: 'folder-item', key: `folder-item:${bookmark.id}`, bookmark, last: index === items.length - 1 }))
    }
    for (const bookmark of loose) next.push({ kind: 'loose', key: `loose:${bookmark.id}`, bookmark })
    if (next.length) next[next.length - 1] = { ...next[next.length - 1], final: true }
    return next
  }, [bookmarks, folders, queryText])

  const renderBookmark = (bookmarkItem: BookmarkModel, inFolder: boolean): JSX.Element => (
    <div className={inFolder ? 'group rounded-control px-2 py-2 hover:bg-white/6' : 'rounded-control px-2 py-2 hover:bg-white/6'}>
      <div className={inFolder ? 'flex items-center gap-2' : 'group flex items-center gap-2'}>
        <button
          type="button"
          onClick={() => openBookmark(bookmarkItem.url)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <Favicon url={bookmarkItem.url} favicon={bookmarkItem.favicon} title={bookmarkItem.title} />
          <span className="min-w-0 flex-1 truncate text-sm text-white">{bookmarkItem.title}</span>
        </button>
        <button
          type="button"
          onClick={() => setEditingBookmarkId((id) => (id === bookmarkItem.id ? null : bookmarkItem.id))}
          className="vast-icon-button vast-icon-button--quiet grid place-items-center h-7 w-7 rounded-control opacity-0 transition group-hover:opacity-100"
        >
          <Edit3 className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={() => removeBookmark(bookmarkItem.id)}
          className="vast-icon-button vast-icon-button--quiet grid place-items-center h-7 w-7 rounded-control opacity-0 transition group-hover:opacity-100"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
      {editingBookmarkId === bookmarkItem.id && <div className="mt-2 grid min-w-0 max-w-full gap-2 overflow-hidden pl-6">
        <input
          value={bookmarkItem.title}
          onChange={(event) => updateBookmark(bookmarkItem.id, { title: event.target.value })}
          className="h-8 w-full min-w-0 max-w-full rounded-control border border-white/8 bg-black/20 px-2 text-xs text-white outline-hidden focus:border-vast-cyan/30"
        />
        <div className="grid min-w-0 max-w-full grid-cols-[minmax(0,1fr)_minmax(5.5rem,7.5rem)] gap-2">
          <input
            value={bookmarkItem.url}
            onChange={(event) => updateBookmark(bookmarkItem.id, { url: event.target.value })}
            className="h-8 min-w-0 flex-1 rounded-control border border-white/8 bg-black/20 px-2 text-xs text-vast-soft outline-hidden focus:border-vast-cyan/30"
          />
          <VastSelect
            value={bookmarkItem.folderId ?? ''}
            options={[
              { value: '', label: 'Bar' },
              ...folders.map((targetFolder) => ({ value: targetFolder.id, label: targetFolder.name }))
            ]}
            onChange={(folderId) => updateBookmark(bookmarkItem.id, { folderId: folderId || undefined })}
            ariaLabel={`Folder for ${bookmarkItem.title || 'bookmark'}`}
            className="w-full min-w-0 max-w-30"
            buttonClassName="h-8 min-h-8 rounded-control px-2 text-xs"
          />
        </div>
      </div>}
    </div>
  )

  const renderRow = (row: PlacedBookmarkRow): JSX.Element => {
    if (row.kind === 'loose') return renderBookmark(row.bookmark, false)
    if (row.kind === 'folder-item') {
      return (
        <div className={`min-w-0 overflow-hidden border-x border-white/8 bg-white/2.5 px-2 ${row.last ? 'bookmark-folder-end border-b pb-2' : 'pb-1'}`}>
          {renderBookmark(row.bookmark, true)}
        </div>
      )
    }
    const { folder } = row
    return (
      <section className={`min-w-0 overflow-hidden rounded-card border border-white/8 bg-white/2.5 px-2 pt-2 ${row.empty ? 'pb-2' : 'bookmark-folder-head border-b-0'}`}>
        <div className="mb-2 flex items-center gap-2 px-1">
          <Folder className="h-3.5 w-3.5 text-vast-cyan" />
          {editingFolderId === folder.id ? (
            <FolderNameEditor
              folder={folder}
              onCommit={(name) => updateFolder(folder.id, { name })}
              onDone={() => setEditingFolderId(null)}
            />
          ) : (
            <button
              type="button"
              onClick={() => setEditingFolderId(folder.id)}
              className="min-w-0 flex-1 truncate text-left text-[11px] font-semibold uppercase tracking-[0.12em] text-vast-soft hover:text-white"
            >
              {folder.name}
            </button>
          )}
          <button
            type="button"
            title="Rename folder"
            onClick={() => setEditingFolderId(folder.id)}
            className="vast-icon-button vast-icon-button--quiet grid place-items-center h-7 w-7 rounded-control"
          >
            <Edit3 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Delete folder"
            onClick={() => deleteFolder(folder.id)}
            className="vast-icon-button vast-icon-button--quiet grid place-items-center h-7 w-7 rounded-control"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </section>
    )
  }

  return (
    <div className="space-y-3">
      <PanelSearch value={query} onChange={setQuery} placeholder="Search bookmarks" />
      <VastButton
        size="sm"
        className="vast-button--block"
        icon={<Plus className="h-4 w-4 text-vast-cyan" />}
        onClick={() =>
          openPromptDialog({
            title: 'New bookmark folder',
            label: 'Folder name',
            placeholder: 'Design, Hotels, Research',
            confirmLabel: 'Create folder',
            onConfirm: (name) => createFolder(name)
          })
        }
      >
        New folder
      </VastButton>
      {rows.length > 0 && (
        <VirtualRows items={rows} getKey={bookmarkRowKey} estimateHeight={bookmarkRowEstimate} rowGap={bookmarkRowGap} renderRow={renderRow} />
      )}
      {folders.length === 0 && rows.length === 0 && (
        <EmptyPanel icon={Bookmark} text={queryText ? 'No bookmarks match this search.' : 'Bookmarks and folders will appear here.'} />
      )}
    </div>
  )
}

function FolderNameEditor({
  folder,
  onCommit,
  onDone
}: {
  folder: BookmarkFolder
  onCommit: (name: string) => void
  onDone: () => void
}): JSX.Element {
  const [draft, setDraft] = useState(folder.name)
  const cancelledRef = useRef(false)
  const finish = (): void => {
    if (cancelledRef.current) return
    const name = draft.trim()
    if (name && name !== folder.name) onCommit(name)
    onDone()
  }

  return (
    <input
      autoFocus
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={finish}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.key === 'Enter') event.currentTarget.blur()
        if (event.key === 'Escape') {
          cancelledRef.current = true
          onDone()
        }
      }}
      className="min-w-0 flex-1 rounded-control border border-white/10 bg-black/20 px-2 py-1 text-xs font-semibold text-white outline-hidden focus:border-vast-cyan/30"
    />
  )
}

type HistoryEntryModel = ReturnType<typeof useBrowserStore.getState>['history'][number]
const historyKey = (entry: HistoryEntryModel): string => entry.id
const historyEstimate = (): number => 52 + 12
const historyGap = (): number => 12

const coverFavicons = import.meta.glob<string>('../../../../assets/cover-favicons/*.png', {
  eager: true,
  import: 'default',
  query: '?no-inline'
})
const coverFaviconAliases = new Map([
  ['pl.wikipedia.org', 'en.wikipedia.org'],
  ['pl.khanacademy.org', 'khanacademy.org'],
  ['pythontutor.com', 'docs.python.org']
])

function coverFavicon(url: string): string | undefined {
  const host = historyHost(url)
  if (host === 'google.com') return googleFavicon
  const iconHost = coverFaviconAliases.get(host) ?? host
  return coverFavicons[`../../../../assets/cover-favicons/${iconHost}.png`]
}

function HistoryPanel(): JSX.Element {
  const [workspaceId, mode, cover] = useBrowserStore(useShallow((state) => {
    const workspace = selectActiveWorkspace(state)
    return [workspace?.id, workspaceHistoryMode(workspace, state.settings.privacy.disableHistory), workspace?.historyPolicy?.cover] as const
  }))
  const preview = useBrowserStore((state) => state.coverHistoryPreview)
  if (workspaceId && preview?.workspaceId === workspaceId) {
    return <CoverHistoryPanel key={workspaceId + '-preview'} workspaceId={workspaceId} settings={preview.settings} preview />
  }
  if (workspaceId && mode === 'cover') {
    return <CoverHistoryPanel key={workspaceId} workspaceId={workspaceId} settings={cover ?? DEFAULT_COVER_HISTORY} />
  }
  if (mode === 'off') return <EmptyPanel icon={History} text="History recording is off in this workspace." />
  return <RecordedHistoryPanel />
}

function CoverHistoryPanel({ workspaceId, settings, preview = false }: {
  workspaceId: string
  settings: CoverHistorySettings
  preview?: boolean
}): JSX.Element {
  const runtime = useBrowserRuntime()
  const disableFavicons = useBrowserStore((state) => state.settings.privacy.disableFavicons)
  const [query, setQuery] = useState('')
  const [saving, setSaving] = useState(false)
  const history = useMemo(() => generateCoverHistory(workspaceId, settings), [workspaceId, settings])
  const visible = useMemo(() => history.filter((entry) => historyMatchesQuery(entry, query)), [history, query])
  const save = async (generation: CoverHistorySettings['generation']): Promise<void> => {
    setSaving(true)
    try { await saveWorkspaceHistoryPolicy(workspaceId, { mode: 'cover', cover: { ...settings, generation } }) } finally { setSaving(false) }
  }

  const rowContent = (entry: HistoryEntryModel): JSX.Element => (
    <>
      <Favicon url={entry.url} favicon={disableFavicons ? undefined : coverFavicon(entry.url)} title={entry.title} className="shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm text-white">{entry.title}</div>
        <div className="truncate text-xs text-vast-soft">{entry.url}</div>
      </div>
      <time className="text-[11px] text-vast-soft" title={new Date(entry.lastVisitedAt).toLocaleString()}>{formatRelativeTime(entry.lastVisitedAt)}</time>
    </>
  )

  return (
    <div className="space-y-3">
      <h3 className="text-sm font-semibold text-white">{preview ? 'Cover history preview' : 'Cover history'}</h3>
      <div className="flex flex-wrap gap-2">
        {preview ? (
          <>
            <VastButton size="sm" disabled={saving} onClick={() => void save(settings.generation)}>Use cover history</VastButton>
            <VastButton size="sm" variant="quiet" disabled={saving} onClick={() => useBrowserStore.setState({ coverHistoryPreview: undefined })}>Close preview</VastButton>
          </>
        ) : (
          <>
            <VastButton size="sm" disabled={saving} onClick={() => { setQuery(''); void save(newCoverGeneration()) }}>{settings.generation ? 'Regenerate' : 'Generate'}</VastButton>
            {settings.generation && <VastButton size="sm" variant="quiet" disabled={saving} onClick={() => { setQuery(''); void save(null) }}>Clear cover</VastButton>}
          </>
        )}
      </div>
      {history.length > 0 && <PanelSearch value={query} onChange={setQuery} placeholder="Search cover history" />}
      {visible.length === 0 ? (
        <EmptyPanel icon={History} text={history.length ? 'No history matches this search.' : 'Cover history is empty.'} />
      ) : (
        <VirtualRows items={visible} getKey={historyKey} estimateHeight={historyEstimate} rowGap={historyGap} renderRow={(entry) => preview ? (
          <div className="flex w-full items-center gap-3 px-2 py-2">{rowContent(entry)}</div>
        ) : (
          <button type="button" className="flex w-full items-center gap-3 rounded-control px-2 py-2 text-left hover:bg-white/6" onClick={() => runtime.openUrlInNewTab(entry.url)}>
            {rowContent(entry)}
          </button>
        )} />
      )}
    </div>
  )
}

function RecordedHistoryPanel(): JSX.Element {
  const runtime = useBrowserRuntime()
  const history = useBrowserStore(selectVisibleRecordedHistory)
  const workspaceCount = useBrowserStore((state) => state.workspaces.length)
  const activeWorkspaceId = useBrowserStore((state) => state.activeWorkspaceId)
  const openContextMenu = useBrowserStore((state) => state.openContextMenu)
  const confirm = useVastConfirm()
  const [query, setQuery] = useState('')
  const queryText = query.trim()
  const filteredHistory = useMemo(
    () => history.filter((entry) => historyMatchesQuery(entry, queryText)),
    [history, queryText]
  )

  const clearAll = (workspaceOnly: boolean): Promise<void> => confirmClearAllHistory(confirm, workspaceOnly ? activeWorkspaceId : undefined)

  const openClearMenu = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect()
    openContextMenu({
      x: rect.left,
      y: rect.bottom + 6,
      title: 'Delete history from',
      items: [
        ...HISTORY_RANGES.filter((range) => range.id !== 'all').map((range) => ({
          id: `history-range-${range.id}`,
          label: range.label,
          action: () => void deleteHistory({ range: range.id })
        })),
        { id: 'history-range-separator', label: '', separator: true },
        ...(workspaceCount > 1 ? [{ id: 'history-range-workspace', label: 'This workspace, all time', action: () => clearAll(true) }] : []),
        { id: 'history-range-all', label: 'All time', danger: true, action: () => clearAll(false) }
      ]
    })
  }

  const openRowMenu = (event: ReactMouseEvent<HTMLElement>, entry: HistoryEntryModel): void => {
    event.preventDefault()
    const host = historyHost(entry.url)
    openContextMenu({
      x: event.clientX,
      y: event.clientY,
      items: [
        { id: 'history-open', label: 'Open in new tab', action: () => runtime.openUrlInNewTab(entry.url) },
        { id: 'history-copy', label: 'Copy link', action: () => copyText(entry.url) },
        { id: 'history-separator', label: '', separator: true },
        { id: 'history-remove', label: 'Remove from history', danger: true, action: () => void deleteHistory({ ids: [entry.id] }) },
        ...(host ? [{ id: 'history-remove-site', label: `Remove all from ${host}`, danger: true, action: () => void deleteHistory({ host }) }] : [])
      ]
    })
  }

  return (
    <div className="space-y-3">
      <PanelSearch value={query} onChange={setQuery} placeholder="Search history" />
      {queryText ? (
        <button
          type="button"
          disabled={filteredHistory.length === 0}
          onClick={() => void deleteHistory({ query: queryText })}
          className="vast-button vast-button--secondary vast-button--sm vast-button--block"
        >
          <Trash2 className="h-4 w-4 text-vast-amber" />
          {filteredHistory.length === 1 ? 'Delete 1 matching page' : `Delete ${filteredHistory.length} matching pages`}
        </button>
      ) : (
        <button
          type="button"
          disabled={history.length === 0}
          onClick={openClearMenu}
          aria-haspopup="menu"
          className="vast-button vast-button--secondary vast-button--sm vast-button--block"
        >
          <Trash2 className="h-4 w-4 text-vast-amber" />
          Clear history…
        </button>
      )}
      {filteredHistory.length > 0 && <VirtualRows items={filteredHistory} getKey={historyKey} estimateHeight={historyEstimate} rowGap={historyGap} renderRow={(entry) => (
        <div
          className="group relative flex w-full items-center rounded-control hover:bg-white/6"
          onContextMenu={(event) => openRowMenu(event, entry)}
        >
          <button
            type="button"
            onClick={() => runtime.openUrlInNewTab(entry.url)}
            className="flex min-w-0 flex-1 items-center gap-3 px-2 py-2 text-left"
          >
            <Favicon url={entry.url} favicon={entry.favicon} title={entry.title} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm text-white">{entry.title}</div>
              <div className="truncate text-xs text-vast-soft">{entry.url}</div>
            </div>
            <span className="text-[11px] text-vast-soft group-hover:hidden group-focus-within:hidden">{formatRelativeTime(entry.lastVisitedAt)}</span>
          </button>
          <button
            type="button"
            aria-label={`Remove ${entry.title} from history`}
            title="Remove from history"
            onClick={() => void deleteHistory({ ids: [entry.id] })}
            className="vast-icon-button vast-icon-button--quiet mr-1 hidden h-7 w-7 shrink-0 place-items-center rounded-control group-hover:grid group-focus-within:grid"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )} />}
      {filteredHistory.length === 0 && <EmptyPanel icon={History} text={queryText ? 'No history matches this search.' : 'Pages you visit will appear here.'} />}
    </div>
  )
}

function DownloadsPanel(): JSX.Element {
  const downloads = useBrowserStore((state) => state.downloads)
  const clearCompletedDownloads = useBrowserStore((state) => state.clearCompletedDownloads)
  const [filter, setFilter] = useState<'all' | 'active' | 'finished'>('all')
  const visibleDownloads = downloads.filter((item) => filter === 'all' || (filter === 'active' ? item.state === 'progressing' : item.state !== 'progressing'))

  const clearCompleted = async (): Promise<void> => {
    const result = await window.vast.downloads.clearCompleted()
    if (result.ok) clearCompletedDownloads()
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-1.5">
        {(['all', 'active', 'finished'] as const).map((value) => (
          <button key={value} type="button" onClick={() => setFilter(value)} className={`vast-button ${filter === value ? 'vast-button--selected' : 'vast-button--ghost'} vast-button--xs text-[13px] capitalize`}>
            {value}
          </button>
        ))}
        {downloads.some((item) => item.state === 'completed' || item.state === 'cancelled') && (
          <button type="button" onClick={() => void clearCompleted()} className="vast-button vast-button--ghost vast-button--xs ml-auto text-[13px]">Clear completed</button>
        )}
      </div>
      {visibleDownloads.length === 0 && <EmptyPanel icon={Download} text={downloads.length === 0 ? 'Downloads will appear here.' : 'No downloads match this filter.'} />}
      {visibleDownloads.map((item) => {
        const progress = item.totalBytes > 0 ? item.receivedBytes / item.totalBytes : 0
        const remainingBytes = Math.max(0, item.totalBytes - item.receivedBytes)
        const etaSeconds = item.bytesPerSecond && item.bytesPerSecond > 0 ? Math.ceil(remainingBytes / item.bytesPerSecond) : undefined
        const scanReady = item.scanStatus && !['pending', 'scanning'].includes(item.scanStatus)
        const ScanIcon = item.scanStatus === 'clean' ? ShieldCheck : item.scanStatus === 'dangerous' || item.scanStatus === 'suspicious' ? ShieldAlert : ShieldQuestion
        return (
          <div key={item.id} className="rounded-card border border-white/10 bg-white/4.5 p-3">
            <div className="flex items-center gap-3">
              <Download className="h-4 w-4 text-vast-cyan" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium text-white">{item.filename}</div>
                <div className="mt-1 text-xs text-vast-soft">
                  {formatBytes(item.receivedBytes)} / {formatBytes(item.totalBytes)}
                </div>
                {item.state === 'progressing' && (
                  <div className="mt-1 text-[13px] text-vast-soft">
                    {item.paused ? 'Paused' : item.bytesPerSecond ? `${formatBytes(item.bytesPerSecond)}/s${etaSeconds !== undefined ? ` · ${formatEta(etaSeconds)} left` : ''}` : 'Starting…'}
                  </div>
                )}
              </div>
              {item.state === 'completed' && <Check className="h-4 w-4 text-emerald-300" />}
            </div>
            {item.state === 'progressing' && (
              <>
                <div className="mt-3 h-1.5 overflow-hidden rounded-control bg-white/8">
                  <div className="h-full origin-left rounded-control bg-vast-cyan" style={{ transform: `scaleX(${progress})` }} />
                </div>
                <div className="mt-3 flex gap-2">
                  <button type="button" onClick={() => void (item.paused ? window.vast.downloads.resume(item.id) : window.vast.downloads.pause(item.id))} className="vast-button vast-button--secondary vast-button--sm h-8 px-2.5">
                    {item.paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}{item.paused ? 'Resume' : 'Pause'}
                  </button>
                  <button type="button" onClick={() => void window.vast.downloads.cancel(item.id)} className="vast-button vast-button--danger vast-button--sm h-8 px-2.5"><X className="h-3.5 w-3.5" />Cancel</button>
                </div>
              </>
            )}
            {item.state === 'interrupted' && item.canResume && (
              <div className="mt-3 flex gap-2">
                <button type="button" onClick={() => void window.vast.downloads.resume(item.id)} className="vast-button vast-button--secondary vast-button--sm h-8 px-2.5"><Play className="h-3.5 w-3.5" />Resume</button>
                <button type="button" onClick={() => void window.vast.downloads.cancel(item.id)} className="vast-button vast-button--danger vast-button--sm h-8 px-2.5"><X className="h-3.5 w-3.5" />Cancel</button>
              </div>
            )}
            {item.state !== 'progressing' && item.state !== 'completed' && !(item.state === 'interrupted' && item.canResume) && (
              <button type="button" onClick={() => void window.vast.downloads.retry(item.id)} title="Starts the download over" className="vast-button vast-button--secondary vast-button--sm mt-3 h-8 px-2.5"><RotateCcw className="h-3.5 w-3.5" />Download again</button>
            )}
            {item.state === 'completed' && (
              <div className="mt-3 rounded-control border border-white/[0.07] bg-black/15 p-2.5">
                <div className="flex items-center gap-2 text-[13px] text-vast-soft"><ScanIcon className="h-4 w-4" /><span>{downloadScanLabel(item.scanStatus)}</span></div>
                {item.scanFindings?.slice(0, 3).map((finding) => <div key={finding} className="mt-1 text-[12px] leading-5 text-vast-soft">{finding}</div>)}
              </div>
            )}
            {item.savePath && (
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={!scanReady}
                  onClick={() => void window.vast.downloads.openFile(item.savePath!)}
                  className="vast-button vast-button--secondary vast-button--xs px-2 py-1 text-xs"
                >
                  Open
                </button>
                <button
                  type="button"
                  onClick={() => void window.vast.downloads.showInFolder(item.savePath!)}
                  className="vast-button vast-button--secondary vast-button--xs px-2 py-1 text-xs"
                >
                  Show
                </button>
                <button type="button" onClick={() => void copyText(item.url)} className="vast-button vast-button--secondary vast-button--xs px-2 py-1 text-xs"><Copy className="mr-1 inline h-3.5 w-3.5" />Copy link</button>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function formatEta(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

function downloadScanLabel(status: import('../../../shared/types').DownloadItem['scanStatus']): string {
  if (status === 'clean') return 'Security scan passed'
  if (status === 'scanning' || status === 'pending' || !status) return 'Security scan in progress'
  if (status === 'dangerous') return 'Security scan marked this file as dangerous'
  if (status === 'suspicious') return 'Security scan found suspicious characteristics'
  if (status === 'scan-unavailable') return 'Operating-system scanner unavailable'
  return 'Security scan failed'
}

function ReadingListPanel(): JSX.Element {
  const runtime = useBrowserRuntime()
  const readingList = useBrowserStore((state) => state.readingList)
  const update = useBrowserStore((state) => state.updateReadingListItem)
  const remove = useBrowserStore((state) => state.removeReadingListItem)

  return (
    <div className="space-y-2">
      {readingList.length === 0 && <EmptyPanel icon={ListChecks} text="Saved pages will appear here." />}
      {readingList.map((item) => (
        <div key={item.id} className="group flex items-center gap-2 rounded-control px-2 py-2 hover:bg-white/6">
          <button type="button" onClick={() => runtime.openUrlInNewTab(item.url)} className="min-w-0 flex-1 text-left">
            <div className={`truncate text-sm ${item.read ? 'text-vast-soft line-through' : 'text-white'}`}>{item.title}</div>
            <div className="truncate text-xs text-vast-soft">{item.url}</div>
          </button>
          <button
            type="button"
            onClick={() => update(item.id, { read: !item.read })}
            className="vast-icon-button vast-icon-button--quiet grid place-items-center h-7 w-7 rounded-control"
          >
            <Check className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => remove(item.id)}
            className="vast-icon-button vast-icon-button--quiet grid place-items-center h-7 w-7 rounded-control"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
    </div>
  )
}

function EmptyPanel({ icon: Icon, text }: { icon: typeof Clock3; text: string }): JSX.Element {
  return (
    <div className="grid place-items-center rounded-card border border-dashed border-white/10 p-8 text-center text-sm text-vast-soft">
      <Icon className="mb-3 h-5 w-5 text-white/35" />
      {text}
    </div>
  )
}
