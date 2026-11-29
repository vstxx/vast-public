import { sameTabHistory } from '../../shared/tab-history.ts'
import type { Tab, Workspace } from '../../shared/types'

type PersistedChangeState = {
  schemaVersion: number
  activeWorkspaceId: string
  activeSidePanel: unknown
  sidePanelOpen: boolean
  sidebarCollapsed: boolean
  focusMode: boolean
  splitView: unknown
  workspaces: Workspace[]
  tabGroups: unknown[]
  tabs: Tab[]
  recentlyClosedTabs: unknown[]
  bookmarks: unknown[]
  bookmarkFolders: unknown[]
  history: unknown[]
  downloads: unknown[]
  notes: unknown[]
  readingList: unknown[]
  macros: unknown[]
  macroLogs: unknown[]
  sessionSnapshots: unknown[]
  quickLinks: unknown[]
  siteMemory: unknown[]
  todos: unknown[]
  recentCommandIds: unknown[]
  settings: unknown
  onboarding?: unknown
  importState?: unknown
}

const emptyPrivateIds: ReadonlySet<string> = new Set()
const privateIdCache = new WeakMap<Workspace[], ReadonlySet<string>>()

export function privateWorkspaceIds(workspaces: Workspace[]): ReadonlySet<string> {
  const cached = privateIdCache.get(workspaces)
  if (cached) return cached
  const ids = new Set(workspaces.filter((workspace) => workspace.isPrivate || workspace.identity?.sessionMode === 'ephemeral').map(({ id }) => id))
  const result = ids.size ? ids : emptyPrivateIds
  privateIdCache.set(workspaces, result)
  return result
}

export function isPrivateTab(tab: Tab, privateIds: ReadonlySet<string>): boolean {
  return privateIds.has(tab.workspaceId) || Boolean(tab.identityWorkspaceId && privateIds.has(tab.identityWorkspaceId))
}

function persistedTabSignature(tabs: Tab[], workspaces: Workspace[]): string {
  const privateIds = privateWorkspaceIds(workspaces)
  return tabs
    .filter((tab) => !isPrivateTab(tab, privateIds))
    .map((tab) => [
      tab.id,
      tab.workspaceId,
      tab.identityWorkspaceId ?? '',
      tab.groupId ?? '',
      tab.url,
      tab.pinned ? 1 : 0,
      tab.muted ? 1 : 0,
      tab.zoom,
      tab.createdAt,
      tab.lastAccessedAt,
      tab.history ? `${tab.history.index}/${tab.history.entries.length}` : ''
    ].join('\u001f'))
    .join('\u001e')
}

function samePersistedTabs(current: Tab[], previous: Tab[], workspaces: Workspace[]): boolean {
  const privateIds = privateWorkspaceIds(workspaces)
  let currentIndex = 0
  let previousIndex = 0
  while (true) {
    while (currentIndex < current.length && isPrivateTab(current[currentIndex], privateIds)) currentIndex++
    while (previousIndex < previous.length && isPrivateTab(previous[previousIndex], privateIds)) previousIndex++
    const currentTab = current[currentIndex++]
    const previousTab = previous[previousIndex++]
    if (!currentTab || !previousTab) return currentTab === previousTab
    if (currentTab === previousTab) continue
    if (
      currentTab.id !== previousTab.id ||
      currentTab.workspaceId !== previousTab.workspaceId ||
      currentTab.identityWorkspaceId !== previousTab.identityWorkspaceId ||
      (currentTab.groupId ?? '') !== (previousTab.groupId ?? '') ||
      currentTab.url !== previousTab.url ||
      currentTab.pinned !== previousTab.pinned ||
      Boolean(currentTab.muted) !== Boolean(previousTab.muted) ||
      currentTab.zoom !== previousTab.zoom ||
      currentTab.createdAt !== previousTab.createdAt ||
      currentTab.lastAccessedAt !== previousTab.lastAccessedAt ||
      !sameTabHistory(currentTab.history, previousTab.history)
    ) return false
  }
}

const referenceIds = new WeakMap<object, number>()
let nextReferenceId = 1

function referenceId(value: unknown): number {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return 0
  const object = value as object
  let id = referenceIds.get(object)
  if (!id) {
    id = nextReferenceId++
    referenceIds.set(object, id)
  }
  return id
}

/** Compact durable-state token; it does not serialize record bodies on webview churn. */
export function persistedStateChangeToken(state: PersistedChangeState): string {
  const references: Array<keyof PersistedChangeState> = [
    'workspaces', 'tabGroups', 'recentlyClosedTabs', 'bookmarks', 'bookmarkFolders', 'history', 'notes',
    'readingList', 'macros', 'macroLogs', 'sessionSnapshots', 'quickLinks', 'siteMemory', 'todos', 'recentCommandIds', 'settings', 'onboarding', 'importState'
  ]
  return [
    state.schemaVersion,
    state.activeWorkspaceId,
    String(state.activeSidePanel),
    state.sidePanelOpen ? 1 : 0,
    state.sidebarCollapsed ? 1 : 0,
    state.focusMode ? 1 : 0,
    referenceId(state.splitView),
    ...references.map((key) => referenceId(state[key])),
    persistedTabSignature(state.tabs, state.workspaces)
  ].join('|')
}

/** Ignores progress, loading, title, favicon, media, and crash-only tab updates. */
export function hasPersistedStateChanged(current: PersistedChangeState, previous: PersistedChangeState): boolean {
  if (
    current.schemaVersion !== previous.schemaVersion ||
    current.activeWorkspaceId !== previous.activeWorkspaceId ||
    current.activeSidePanel !== previous.activeSidePanel ||
    current.sidePanelOpen !== previous.sidePanelOpen ||
    current.sidebarCollapsed !== previous.sidebarCollapsed ||
    current.focusMode !== previous.focusMode ||
    current.splitView !== previous.splitView ||
    current.settings !== previous.settings ||
    current.onboarding !== previous.onboarding ||
    current.importState !== previous.importState
  ) return true

  const referenceCollections: Array<keyof PersistedChangeState> = [
    'workspaces', 'tabGroups', 'recentlyClosedTabs', 'bookmarks', 'bookmarkFolders', 'history', 'notes',
    'readingList', 'macros', 'macroLogs', 'sessionSnapshots', 'quickLinks', 'siteMemory', 'todos', 'recentCommandIds'
  ]
  if (referenceCollections.some((key) => current[key] !== previous[key])) return true
  if (current.tabs === previous.tabs) return false
  return !samePersistedTabs(current.tabs, previous.tabs, current.workspaces)
}
