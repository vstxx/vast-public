import { copyFile, mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { applyRendererProfileMutation, diffNativeProfile, hasNativeProfileMutation, sameProfileValue } from '../shared/profile-mutations'
import { NativeProfileBackend, NativeProfileError } from './profile-backend'
import { profileDatabaseDirectory } from '../shared/profile-files'
import { sanitizeTabHistory } from '../shared/tab-history'
import { sanitizeCustomSearchEngines } from '../shared/custom-search-engines'
import { performance } from 'node:perf_hooks'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { DEFAULT_DATA, FAKE_HISTORY_SEEDS, SEARCH_ENGINES, STORAGE_SCHEMA_VERSION } from '../shared/constants'
import { DEFAULT_COVER_HISTORY, MAX_STORED_HISTORY, historyEntryIsPaused, isTemporaryWorkspace, limitRecordedHistory, normalizeWorkspaceHistoryPolicy, pausedHistoryWorkspaceIds, type WorkspaceHistoryPolicy } from '../shared/history-policy'
import { ONBOARDING_STATE_REVISION, profileShowsEstablishedUse } from '../shared/onboarding'
import { migrateLegacyInternalTab, migrateLegacySessionSnapshot, stripRetiredReaderState } from '../shared/legacy-internal-url-migration'
import { resolveLayoutMode } from '../shared/layout-mode'
import { mergePersistedDataForMigration } from '../shared/storage-schema-migration'
import { preserveExistingProfileFeatureDefaults } from '../shared/existing-profile-defaults'
import { sanitizeStoredExtensionMenuSize } from '../shared/extension-menu-sizing'
import type { BrowserSettings, DownloadItem, HistoryEntry, PersistedData, SitePermissionOverride, StorageBackupInfo, StorageRecoveryState } from '../shared/types'
import type { BrowserImportCommitReceipt, BrowserImportExtensionReceipt } from '../shared/browser-import'
import { dataFilePath, vastDataPath } from './data-path'
import { recordStorageWrite } from './performance-probe'
import { SerializedTaskQueue } from './serialized-task-queue'
import { hasProfileBrowsingData, LEGACY_CLEAR_ON_EXIT_KINDS, normalizeBrowsingDataKinds, pruneBrowsingData, type BrowsingDataKind, type BrowsingDataLists } from '../shared/browsing-data'
import { isTransientStorageReadError, readTextWithRetry } from './storage-read-retry'

const storageFileName = 'vast-data.json'
const storageBackupFolderName = 'storage-backups'
const maxStorageBytes = 8 * 1024 * 1024
const maxRollingBackups = 12
const rollingBackupIntervalMs = 60_000
const maxManualBackups = 24
const arrayLimits = {
  workspaces: 100,
  tabGroups: 300,
  tabs: 1200,
  recentlyClosedTabs: 80,
  bookmarks: 5000,
  bookmarkFolders: 1000,
  history: MAX_STORED_HISTORY,
  downloads: 250,
  notes: 1000,
  readingList: 1200,
  quickLinks: 24,
  siteMemory: 300,
  todos: 300,
  macros: 200,
  macroLogs: 250,
  sessionSnapshots: 100,
  recentCommandIds: 32
} as const
let cachedData: PersistedData | null = null
let startupLoad: Promise<PersistedData> | undefined
let nativeBackend: NativeProfileBackend | undefined
let nativeRevision = 0
let lastCompatibilityRevision = 0

function backend(): NativeProfileBackend {
  return nativeBackend ??= new NativeProfileBackend(vastDataPath())
}
let lastRollingBackupAt = 0
let lastRecoveryState: StorageRecoveryState = { active: false }

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function storagePath(): string {
  return dataFilePath(storageFileName)
}

function storageBackupDir(): string {
  return join(vastDataPath(), storageBackupFolderName)
}

function backupId(kind: StorageBackupInfo['kind'], createdAt = Date.now()): string {
  return `${kind}-${createdAt}.json`
}

function backupKindFromId(id: string): StorageBackupInfo['kind'] {
  if (id.startsWith('manual-')) return 'manual'
  if (id.startsWith('invalid-')) return 'invalid'
  if (id.startsWith('pre-import-')) return 'pre-import'
  if (id.startsWith('pre-restore-')) return 'pre-restore'
  return 'rolling'
}

function backupCreatedAtFromId(id: string): number {
  const match = id.match(/(\d{11,})/)
  return match ? Number(match[1]) : 0
}

function assertBackupId(id: string): void {
  if (!/^(rolling|manual|invalid|pre-import|pre-restore)-\d{11,}\.json$/.test(id)) {
    throw new Error('Invalid backup id.')
  }
}

function backupPathForId(id: string): string {
  assertBackupId(id)
  const baseDir = resolve(storageBackupDir())
  const file = resolve(join(baseDir, basename(id)))
  const rel = relative(baseDir, file)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('Invalid backup path.')
  return file
}

function cloneDefaultData(): PersistedData {
  const data = JSON.parse(JSON.stringify(DEFAULT_DATA)) as PersistedData
  const now = Date.now()
  data.workspaces = data.workspaces.map((workspace) => ({
    ...workspace,
    createdAt: now,
    updatedAt: now
  }))
  data.tabs = data.tabs.map((tab) => ({
    ...tab,
    createdAt: now,
    lastAccessedAt: now
  }))
  return data
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function hasSettingsShape(value: unknown): boolean {
  if (!isRecord(value)) return false
  const sections = ['appearance', 'privacy', 'advanced', 'security', 'network']
  return sections.every((key) => value[key] === undefined || isRecord(value[key]))
}

export function assertStorageTextSize(raw: string): void {
  if (Buffer.byteLength(raw, 'utf8') > maxStorageBytes) {
    throw new Error('Vast data file is too large to import safely.')
  }
}

function parseProfileJson(raw: string): unknown {
  assertStorageTextSize(raw)
  return JSON.parse(raw.replace(/^\uFEFF/, '')) as unknown
}

async function safeBackupInfo(id: string): Promise<StorageBackupInfo | null> {
  try {
    assertBackupId(id)
    const file = backupPathForId(id)
    const info = await stat(file)
    return {
      id,
      path: file,
      createdAt: backupCreatedAtFromId(id) || info.mtimeMs,
      sizeBytes: info.size,
      kind: backupKindFromId(id)
    }
  } catch {
    return null
  }
}

async function trimBackups(kind: StorageBackupInfo['kind'], keep: number): Promise<void> {
  try {
    const backups = (await listStorageBackups())
      .filter((backup) => backup.kind === kind)
      .sort((a, b) => b.createdAt - a.createdAt)
    await Promise.all(backups.slice(keep).map((backup) => rm(backup.path, { force: true })))
  } catch (error) {
    console.warn('[storage] Could not trim backups:', error)
  }
}

async function copyActiveStorageToBackup(kind: StorageBackupInfo['kind']): Promise<StorageBackupInfo | null> {
  if (!cachedData) return null
  const directory = storageBackupDir()
  const id = backupId(kind)
  const target = join(directory, id)
  await writeNativeSnapshot(target)
  if (kind === 'rolling') await trimBackups('rolling', maxRollingBackups)
  if (kind === 'manual') await trimBackups('manual', maxManualBackups)
  return safeBackupInfo(id)
}

export async function createStorageBackup(kind: StorageBackupInfo['kind'] = 'manual'): Promise<StorageBackupInfo | null> {
  if (!['rolling', 'manual', 'invalid', 'pre-import', 'pre-restore'].includes(kind)) {
    throw new Error('Invalid backup kind.')
  }
  await loadData()
  return durableSaveQueue.run(() => copyActiveStorageToBackup(kind))
}

export async function listStorageBackups(): Promise<StorageBackupInfo[]> {
  try {
    const entries = await readdir(storageBackupDir())
    const backups = await Promise.all(entries.map((entry) => safeBackupInfo(entry)))
    return backups
      .filter((backup): backup is StorageBackupInfo => Boolean(backup))
      .sort((a, b) => b.createdAt - a.createdAt)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export function getStorageRecoveryState(): StorageRecoveryState {
  return lastRecoveryState
}

function arrayWithinLimit(value: unknown, key: keyof typeof arrayLimits, required = true): boolean {
  if (value === undefined) return !required
  return Array.isArray(value) && value.length <= arrayLimits[key] * 2
}

function boundedArray<T>(
  value: unknown,
  fallback: T[],
  key: keyof typeof arrayLimits,
  maxItemBytes = 128 * 1024,
  guard: (item: unknown) => item is T = (_item): _item is T => true,
  previous?: T[]
): T[] {
  if (value === previous && previous) return previous
  if (!Array.isArray(value)) return fallback
  const trusted = previous && new Set(previous)
  const next: T[] = []
  for (const item of value.slice(0, arrayLimits[key])) {
    try {
      if (trusted?.has(item)) { next.push(item); continue }
      if (!guard(item)) continue
      const serialized = JSON.stringify(item)
      if (serialized.length <= maxItemBytes) next.push(JSON.parse(serialized) as T)
    } catch {
      // Drop malformed or non-serializable imported records.
    }
  }
  return next
}

function finiteNumber(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

function safeString(value: unknown, maxLength = 64 * 1024, allowEmpty = true): value is string {
  return typeof value === 'string' && value.length <= maxLength && (allowEmpty || value.trim().length > 0)
}

function safeId(value: unknown): value is string {
  return safeString(value, 256, false)
}

function optionalString(value: unknown, maxLength = 64 * 1024): boolean {
  return value === undefined || safeString(value, maxLength)
}

function optionalId(value: unknown): boolean {
  return value === undefined || safeId(value)
}

function optionalBookmarkSource(value: unknown, folder: boolean): boolean {
  if (value === undefined) return true
  if (!isRecord(value)) return false
  if (!['chrome', 'edge', 'firefox'].includes(String(value.browser))) return false
  if (!safeId(value.profileId) || !safeId(value.itemId)) return false
  return !folder || ['bar', 'other', 'mobile', 'menu', 'unfiled'].includes(String(value.root))
}

function validImportState(value: unknown): boolean {
  if (value === undefined) return true
  if (!isRecord(value) || !finiteNumber(value.generation, 0, 1_000_000_000) || !Number.isSafeInteger(value.generation) ||
      !['idle', 'extensions-pending', 'completed'].includes(String(value.phase))) return false
  if (value.pendingExtensionIds !== undefined && (!Array.isArray(value.pendingExtensionIds) ||
      value.pendingExtensionIds.length > 100 || !value.pendingExtensionIds.every(safeId))) return false
  if (value.extensionReceipts !== undefined && (!Array.isArray(value.extensionReceipts) ||
      value.extensionReceipts.length > 100 || value.extensionReceipts.some((receipt: unknown) =>
        !isRecord(receipt) || !safeId(receipt.id) ||
        !['installed', 'partial compatibility', 'unsupported', 'failed', 'already installed', 'declined'].includes(String(receipt.status)) ||
        !finiteNumber(receipt.recordedAt) ||
        (receipt.message !== undefined && (typeof receipt.message !== 'string' || receipt.message.length > 512))))) return false
  if (value.receipt === undefined) return true
  const receipt = value.receipt
  if (!isRecord(receipt) || !safeId(receipt.operationId) || !['chrome', 'edge', 'firefox'].includes(String(receipt.sourceId)) ||
      !safeId(receipt.profileId) || !finiteNumber(receipt.committedAt)) return false
  const counts = receipt.counts
  if (!isRecord(counts)) return false
  for (const kind of ['bookmarks', 'history']) {
    const count = counts[kind]
    if (!isRecord(count)) return false
    for (const key of ['added', 'updated', 'skipped', 'failed', 'evicted']) {
      if (!finiteNumber(count[key], 0, 1_000_000) || !Number.isSafeInteger(count[key])) return false
    }
  }
  return true
}

function storedUrl(value: unknown, allowInternal = true): value is string {
  if (!safeString(value, 128 * 1024, false)) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || (allowInternal && parsed.protocol === 'vast:')
  } catch {
    return false
  }
}

function optionalFavicon(value: unknown): boolean {
  if (value === undefined) return true
  if (!safeString(value, 256 * 1024)) return false
  if (value.startsWith('data:image/')) return true
  return storedUrl(value, false)
}

const entityGuards = {
  workspace(item: unknown): item is PersistedData['workspaces'][number] {
    return isRecord(item) && safeId(item.id) && safeString(item.name, 512, false) && safeString(item.icon, 128) && safeString(item.color, 128) &&
      finiteNumber(item.order, -10_000, 10_000) && optionalId(item.activeTabId) && (item.isPrivate === undefined || typeof item.isPrivate === 'boolean') &&
      (item.identity === undefined || isRecord(item.identity) &&
        ['isolated', 'shared', 'ephemeral'].includes(String(item.identity.sessionMode)) &&
        ['system', 'direct', 'fixed'].includes(String(item.identity.proxyMode)) &&
        safeString(item.identity.proxyServer, 2_048) && safeString(item.identity.proxyBypassRules, 2_048)) &&
      finiteNumber(item.createdAt) && finiteNumber(item.updatedAt)
  },
  tabGroup(item: unknown): item is PersistedData['tabGroups'][number] {
    return isRecord(item) && safeId(item.id) && safeId(item.workspaceId) && safeString(item.name, 512, false) && safeString(item.color, 128) &&
      typeof item.collapsed === 'boolean' && finiteNumber(item.order, -10_000, 10_000)
  },
  tab(item: unknown): item is PersistedData['tabs'][number] {
    return isRecord(item) && safeId(item.id) && safeId(item.workspaceId) && optionalId(item.identityWorkspaceId) && optionalId(item.groupId) && safeString(item.title, 4_096) && storedUrl(item.url) &&
      optionalString(item.displayUrl, 128 * 1024) && optionalFavicon(item.favicon) && typeof item.pinned === 'boolean' &&
      (item.muted === undefined || typeof item.muted === 'boolean') &&
      ['idle', 'loading', 'error'].includes(String(item.status)) && ['active', 'sleeping', 'discarded', 'crashed'].includes(String(item.lifecycle)) &&
      finiteNumber(item.progress, 0, 1) && typeof item.canGoBack === 'boolean' && typeof item.canGoForward === 'boolean' && finiteNumber(item.zoom, 0.25, 5) &&
      (item.history === undefined || sanitizeTabHistory(item.history) !== undefined) &&
      finiteNumber(item.lastAccessedAt) && finiteNumber(item.createdAt)
  },
  recentlyClosed(item: unknown): item is PersistedData['recentlyClosedTabs'][number] {
    return isRecord(item) && safeId(item.id) && safeId(item.workspaceId) && safeString(item.title, 4_096) && storedUrl(item.url) && optionalFavicon(item.favicon) && finiteNumber(item.closedAt)
  },
  bookmark(item: unknown): item is PersistedData['bookmarks'][number] {
    return isRecord(item) && safeId(item.id) && safeString(item.title, 4_096) && storedUrl(item.url) && optionalFavicon(item.favicon) && optionalId(item.folderId) && optionalId(item.workspaceId) && finiteNumber(item.createdAt) && finiteNumber(item.updatedAt) && optionalBookmarkSource(item.importSource, false)
  },
  bookmarkFolder(item: unknown): item is PersistedData['bookmarkFolders'][number] {
    return isRecord(item) && safeId(item.id) && safeString(item.name, 1_024, false) && optionalId(item.parentId) && finiteNumber(item.order, -10_000, 10_000) && finiteNumber(item.createdAt) && (item.updatedAt === undefined || finiteNumber(item.updatedAt)) && optionalBookmarkSource(item.importSource, true)
  },
  history(item: unknown): item is PersistedData['history'][number] {
    return isRecord(item) && safeId(item.id) && safeString(item.title, 4_096) && storedUrl(item.url) && optionalFavicon(item.favicon) && finiteNumber(item.visitCount, 0, 1_000_000) && finiteNumber(item.lastVisitedAt) && optionalId(item.workspaceId)
  },
  download(item: unknown): item is PersistedData['downloads'][number] {
    return isRecord(item) && safeId(item.id) && safeString(item.filename, 4_096, false) && storedUrl(item.url, false) && optionalString(item.mimeType, 512) && optionalString(item.savePath, 32_768) && optionalString(item.sha256, 128) && optionalString(item.sourcePartition, 512) &&
      finiteNumber(item.receivedBytes) && finiteNumber(item.totalBytes) && ['progressing', 'completed', 'cancelled', 'interrupted'].includes(String(item.state)) &&
      (item.paused === undefined || typeof item.paused === 'boolean') && (item.bytesPerSecond === undefined || finiteNumber(item.bytesPerSecond, 0, 1_000_000_000_000)) && optionalString(item.dangerType, 512) &&
      (item.scanStatus === undefined || ['pending', 'scanning', 'clean', 'suspicious', 'dangerous', 'scan-unavailable', 'scan-failed'].includes(String(item.scanStatus))) &&
      (item.scanFindings === undefined || Array.isArray(item.scanFindings) && item.scanFindings.length <= 100 && item.scanFindings.every((finding) => safeString(finding, 8_192))) &&
      optionalString(item.scannedSha256, 128) && (item.scanCompletedAt === undefined || finiteNumber(item.scanCompletedAt)) && finiteNumber(item.startedAt) && finiteNumber(item.updatedAt)
  },
  note(item: unknown): item is PersistedData['notes'][number] {
    return isRecord(item) && safeId(item.id) && safeString(item.title, 8_192) && safeString(item.body, 256 * 1024) &&
      (item.tags === undefined || Array.isArray(item.tags) && item.tags.length <= 100 && item.tags.every((tag) => safeString(tag, 256, false))) &&
      (item.url === undefined || storedUrl(item.url)) && optionalId(item.workspaceId) && optionalId(item.linkedTabId) && finiteNumber(item.createdAt) && finiteNumber(item.updatedAt)
  },
  readingList(item: unknown): item is PersistedData['readingList'][number] {
    return isRecord(item) && safeId(item.id) && safeString(item.title, 4_096) && storedUrl(item.url) && optionalFavicon(item.favicon) && optionalId(item.workspaceId) && optionalString(item.excerpt, 32_768) && typeof item.read === 'boolean' && finiteNumber(item.createdAt) && finiteNumber(item.updatedAt)
  },
  quickLink(item: unknown): item is PersistedData['quickLinks'][number] {
    return isRecord(item) && safeId(item.id) && safeString(item.title, 1_024) && storedUrl(item.url) && safeString(item.color, 128)
  },
  siteMemory(item: unknown): item is PersistedData['siteMemory'][number] {
    return isRecord(item) && safeString(item.origin, 4_096, false) && safeString(item.hostname, 1_024, false) && optionalString(item.title, 4_096) && optionalFavicon(item.favicon) &&
      (item.lastUrl === undefined || storedUrl(item.lastUrl)) && (item.zoom === undefined || finiteNumber(item.zoom, 0.25, 5)) && finiteNumber(item.visitCount, 0, 1_000_000) && finiteNumber(item.lastUsedAt) && finiteNumber(item.updatedAt)
  },
  todo(item: unknown): item is PersistedData['todos'][number] {
    return isRecord(item) && safeId(item.id) && optionalId(item.workspaceId) && safeString(item.title, 8_192, false) && typeof item.completed === 'boolean' && finiteNumber(item.createdAt) && finiteNumber(item.updatedAt)
  },
  macro(item: unknown): item is PersistedData['macros'][number] {
    return isRecord(item) && safeId(item.id) && safeString(item.name, 1_024, false) && safeString(item.description, 8_192) && safeString(item.icon, 128) && safeString(item.color, 128) && safeString(item.trigger, 128, false) &&
      Array.isArray(item.actions) && item.actions.length <= 100 && item.actions.every((action) => isRecord(action) && safeId(action.id) && safeString(action.type, 128, false)) &&
      typeof item.enabled === 'boolean' && finiteNumber(item.createdAt) && finiteNumber(item.updatedAt) && (item.lastRunAt === undefined || finiteNumber(item.lastRunAt))
  },
  macroLog(item: unknown): item is PersistedData['macroLogs'][number] {
    return isRecord(item) && safeId(item.id) && safeId(item.macroId) && safeString(item.macroName, 1_024) && (item.status === 'success' || item.status === 'error') && safeString(item.message, 16_384) && finiteNumber(item.ranAt)
  },
  sessionSnapshot(item: unknown): item is PersistedData['sessionSnapshots'][number] {
    return isRecord(item) && safeId(item.id) && safeString(item.title, 4_096) && optionalId(item.workspaceId) && Array.isArray(item.tabIds) && item.tabIds.length <= arrayLimits.tabs && item.tabIds.every(safeId) &&
      (item.tabs === undefined || Array.isArray(item.tabs) && item.tabs.length <= arrayLimits.tabs && item.tabs.every((tab) => isRecord(tab) && safeString(tab.title, 4_096) && storedUrl(tab.url) && typeof tab.pinned === 'boolean' && finiteNumber(tab.lastAccessedAt))) && finiteNumber(item.createdAt)
  }
}

const enumSettings = new Map<string, ReadonlySet<string>>([
  ['theme', new Set(['dark', 'dim', 'light', 'system'])],
  ['sidebarDensity', new Set(['comfortable', 'compact'])],
  ['motionLevel', new Set(['standard', 'enhanced'])],
  ['layoutMode', new Set(['vertical', 'horizontal', 'purist'])],
  ['tabLayout', new Set(['vertical', 'compact'])],
  ['sidePanel.mode', new Set(['auto', 'docked', 'overlay'])],
  ['startupBehavior', new Set(['restore', 'new-tab', 'home'])],
  ['newTabBehavior', new Set(['vast', 'search', 'blank'])],
  ['newTab.background', new Set(['space-black', 'accent-gradient', 'carbon-black', 'depth', 'adaptive', 'custom'])],
  ['privacy.fingerprintingProtection', new Set(['standard', 'strict', 'maximum'])],
  ['privacy.webRtcPolicy', new Set(['public-interface-only', 'default', 'disabled'])],
  ['spoofing.browserProfile', new Set(['chrome-windows', 'chrome-macos', 'firefox-windows', 'safari-macos', 'custom'])],
  ['spoofing.location.mode', new Set(['off', 'fixed'])],
  ['security.secureDns', new Set(['automatic', 'off', 'cloudflare', 'google', 'quad9', 'custom'])],
  ...[
    'permissionCamera',
    'permissionMicrophone',
    'permissionLocation',
    'permissionNotifications',
    'permissionClipboard',
    'permissionFullscreen',
    'permissionPointerLock',
    'permissionKeyboardLock',
    'permissionWindowManagement'
  ].map((key) => [`security.${key}`, new Set(['allow', 'ask', 'block'])] as const)
])

function sanitizeSettingsNode(input: unknown, fallback: unknown, path = ''): unknown {
  if (typeof fallback === 'boolean') return typeof input === 'boolean' ? input : fallback
  if (typeof fallback === 'number') return finiteNumber(input, -1_000_000, 1_000_000) ? input : fallback
  if (typeof fallback === 'string') {
    const allowed = enumSettings.get(path)
    return safeString(input, 64 * 1024) && (!allowed || allowed.has(input)) ? input : fallback
  }
  if (Array.isArray(fallback)) {
    return Array.isArray(input) && input.length <= 100 && input.every((item) => safeString(item, 1_024)) ? [...input] : [...fallback]
  }
  if (!isRecord(fallback)) return fallback
  const source = isRecord(input) ? input : {}
  const next: Record<string, unknown> = {}
  for (const [key, defaultValue] of Object.entries(fallback)) {
    const childPath = path ? `${path}.${key}` : key
    next[key] = sanitizeSettingsNode(source[key], defaultValue, childPath)
  }
  return next
}

function sanitizeBrowserSettings(value: unknown): BrowserSettings {
  const next = sanitizeSettingsNode(value, DEFAULT_DATA.settings) as BrowserSettings
  const source = isRecord(value) ? value : {}
  const security = isRecord(source.security) ? source.security : {}
  const downloads = isRecord(source.downloads) ? source.downloads : {}
  // Saved profiles with no download preference used Electron's save dialog.
  if (typeof downloads.askWhereToSave !== 'boolean') next.downloads.askWhereToSave = true
  if (!isAbsolute(next.downloads.directory) || next.downloads.directory.includes('\0')) next.downloads.directory = ''
  next.security.sitePermissions = sanitizeSitePermissions(security.sitePermissions)
  next.customSearchEngines = sanitizeCustomSearchEngines(source.customSearchEngines, new Set(SEARCH_ENGINES.map((engine) => engine.shortcut)))
  next.advanced.ramLimitMb = sanitizeRamLimitMb(next.advanced.ramLimitMb)
  next.layoutMode = resolveLayoutMode(next.layoutMode, next.advanced.experimentalFeatures)
  next.sidePanel.width = Math.min(520, Math.max(304, Math.round(next.sidePanel.width)))
  next.extensionMenu = sanitizeStoredExtensionMenuSize(next.extensionMenu)
  // 1.1.x only had "Clear cookies/site data on exit"; it removed cookies, site
  // storage and the cache. Keep the old flag in step for downgrades.
  const privacy = isRecord(source.privacy) ? source.privacy : {}
  next.privacy.clearOnExit = Array.isArray(privacy.clearOnExit)
    ? normalizeBrowsingDataKinds(privacy.clearOnExit, { onExit: true })
    : privacy.clearCookiesOnExit === true ? [...LEGACY_CLEAR_ON_EXIT_KINDS] : []
  next.privacy.clearCookiesOnExit = next.privacy.clearOnExit.includes('cookies')
  return next
}

function sanitizeRamLimitMb(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return DEFAULT_DATA.settings.advanced.ramLimitMb
  return Math.min(32_768, Math.max(1_024, Math.round(parsed / 256) * 256))
}

function deriveLegacyRamLimitMb(advanced: Record<string, unknown> | undefined): number {
  if (!advanced) return DEFAULT_DATA.settings.advanced.ramLimitMb

  const mode = advanced.ramManagementMode
  const maxActiveRaw = advanced.maxActiveWebviews
  const modeBudget =
    mode === 'saver'
      ? 1_536
      : mode === 'performance'
        ? 4_608
        : 3_072
  const maxActive = typeof maxActiveRaw === 'number' && Number.isFinite(maxActiveRaw) ? Math.min(16, Math.max(1, Math.round(maxActiveRaw))) : 4
  const webviewBudget = 896 + maxActive * 384
  return sanitizeRamLimitMb(Math.max(modeBudget, webviewBudget))
}

function sanitizeSitePermissions(value: unknown): SitePermissionOverride[] {
  if (!Array.isArray(value)) return []
  const knownPermissions = new Set(['camera', 'microphone', 'media', 'geolocation', 'notifications', 'clipboard', 'fullscreen', 'pointer-lock', 'keyboard-lock', 'window-management', 'local-network', 'loopback-network', 'screen-wake-lock', 'storage-access', 'speaker-selection', 'file-editing', 'usb', 'hid', 'serial', 'bluetooth'])
  const next: SitePermissionOverride[] = []
  for (const item of value.slice(0, 500)) {
    if (!isRecord(item)) continue
    const { origin, workspaceId, permission, setting, updatedAt, embeddingOrigin } = item
    if (typeof origin !== 'string' || !origin.startsWith('https://') && !origin.startsWith('http://')) continue
    if (typeof permission !== 'string' || !knownPermissions.has(permission)) continue
    if (setting !== 'allow' && setting !== 'block') continue
    next.push({
      origin,
      workspaceId: optionalId(workspaceId) ? workspaceId as string | undefined : undefined,
      permission: permission as SitePermissionOverride['permission'],
      setting,
      updatedAt: typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : Date.now(),
      ...(permission === 'storage-access' && typeof embeddingOrigin === 'string' && /^https?:\/\/[^/\s]{1,253}$/.test(embeddingOrigin) ? { embeddingOrigin } : {})
    })
  }
  return next
}

export function isPersistedData(value: unknown): value is PersistedData {
  if (!isRecord(value)) return false
  return (
    typeof value.schemaVersion === 'number' &&
    typeof value.activeWorkspaceId === 'string' &&
    arrayWithinLimit(value.workspaces, 'workspaces') &&
    arrayWithinLimit(value.tabGroups, 'tabGroups') &&
    arrayWithinLimit(value.tabs, 'tabs') &&
    arrayWithinLimit(value.recentlyClosedTabs, 'recentlyClosedTabs', false) &&
    arrayWithinLimit(value.bookmarks, 'bookmarks') &&
    arrayWithinLimit(value.bookmarkFolders, 'bookmarkFolders') &&
    arrayWithinLimit(value.history, 'history') &&
    arrayWithinLimit(value.downloads, 'downloads') &&
    arrayWithinLimit(value.notes, 'notes') &&
    arrayWithinLimit(value.readingList, 'readingList') &&
    arrayWithinLimit(value.quickLinks, 'quickLinks') &&
    arrayWithinLimit(value.siteMemory, 'siteMemory', false) &&
    arrayWithinLimit(value.todos, 'todos', false) &&
    arrayWithinLimit(value.macros, 'macros', false) &&
    arrayWithinLimit(value.macroLogs, 'macroLogs', false) &&
    arrayWithinLimit(value.sessionSnapshots, 'sessionSnapshots', false) &&
    arrayWithinLimit(value.recentCommandIds, 'recentCommandIds', false) &&
    hasSettingsShape(value.settings) &&
    validImportState(value.importState)
  )
}

function settingsForMigration(data: PersistedData): BrowserSettings {
  const legacyAdvanced = isRecord(data.settings?.advanced) ? data.settings.advanced : undefined
  const nextRamLimitMb =
    legacyAdvanced && 'ramLimitMb' in legacyAdvanced
      ? sanitizeRamLimitMb(legacyAdvanced.ramLimitMb)
      : deriveLegacyRamLimitMb(legacyAdvanced)
  let settingsInput = JSON.parse(JSON.stringify(data.settings ?? {})) as Record<string, unknown>
  const legacyAppearance = isRecord(settingsInput.appearance) ? settingsInput.appearance : {}
  // Defaults changed for new 0.4 profiles. A saved profile that predates a
  // setting keeps its previous effective value instead of silently opting in.
  const existingProfile = data.onboarding?.completed === true || data.onboarding === undefined
  if (existingProfile) settingsInput = preserveExistingProfileFeatureDefaults(settingsInput)
  const newTabInput = isRecord(settingsInput.newTab) ? { ...settingsInput.newTab } : {}
  if (typeof newTabInput.background !== 'string' && typeof legacyAppearance.backgroundStyle === 'string') {
    const legacyBackgrounds: Record<string, BrowserSettings['newTab']['background']> = {
      graphite: 'depth',
      midnight: 'accent-gradient',
      aurora: 'accent-gradient',
      violet: 'accent-gradient',
      carbon: 'space-black',
      frost: 'adaptive'
    }
    newTabInput.background = legacyBackgrounds[legacyAppearance.backgroundStyle] ?? DEFAULT_DATA.settings.newTab.background
    settingsInput.newTab = newTabInput
  }
  const settings = sanitizeBrowserSettings(settingsInput)
  settings.advanced.ramLimitMb = nextRamLimitMb
  return settings
}

export function migrateData(data: PersistedData, previous?: PersistedData): PersistedData {
  const fallback = previous ? DEFAULT_DATA : cloneDefaultData()
  let sanitizedSettings = previous?.settings === data.settings ? previous.settings : settingsForMigration(data)
  const legacyCoverEnabled = sanitizedSettings.privacy.fakeHistoryEnabled
  if (legacyCoverEnabled) {
    sanitizedSettings = { ...sanitizedSettings, privacy: { ...sanitizedSettings.privacy, fakeHistoryEnabled: false } }
  }
  // Profiles stored before onboarding existed have no record and count as
  // completed; fresh profiles keep DEFAULT_DATA's `completed: false`. Records
  // written by older builds (no revision) that are still incomplete on an
  // established profile are repaired once, see profileShowsEstablishedUse.
  const storedOnboarding = isRecord(data.onboarding) ? data.onboarding : undefined
  const onboarding: PersistedData['onboarding'] = {
    completed: storedOnboarding
      ? storedOnboarding.completed === true ||
        (storedOnboarding.revision === undefined && profileShowsEstablishedUse(data as Parameters<typeof profileShowsEstablishedUse>[0]))
      : true,
    revision: ONBOARDING_STATE_REVISION
  }
  const merged: PersistedData = {
    ...mergePersistedDataForMigration(fallback, data, STORAGE_SCHEMA_VERSION),
    onboarding,
    activeSidePanel: ['notes', 'bookmarks', 'history', 'downloads', 'reading-list'].includes(String(data.activeSidePanel))
      ? data.activeSidePanel
      : fallback.activeSidePanel,
    sidePanelOpen: typeof data.sidePanelOpen === 'boolean' ? data.sidePanelOpen : fallback.sidePanelOpen,
    sidebarCollapsed: typeof data.sidebarCollapsed === 'boolean' ? data.sidebarCollapsed : fallback.sidebarCollapsed,
    focusMode: typeof data.focusMode === 'boolean' ? data.focusMode : fallback.focusMode,
    settings: sanitizedSettings,
    splitView: {
      enabled: typeof data.splitView?.enabled === 'boolean' ? data.splitView.enabled : fallback.splitView.enabled,
      primaryTabId: optionalId(data.splitView?.primaryTabId) ? data.splitView?.primaryTabId : undefined,
      secondaryTabId: optionalId(data.splitView?.secondaryTabId) ? data.splitView?.secondaryTabId : undefined,
      ratio: typeof data.splitView?.ratio === 'number' && Number.isFinite(data.splitView.ratio)
        ? Math.min(72, Math.max(28, data.splitView.ratio))
        : 50
    },
    todos: Array.isArray(data.todos) ? data.todos : fallback.todos,
    macros: Array.isArray(data.macros) ? data.macros : fallback.macros,
    macroLogs: Array.isArray(data.macroLogs) ? data.macroLogs : fallback.macroLogs,
    sessionSnapshots: Array.isArray(data.sessionSnapshots) ? data.sessionSnapshots : fallback.sessionSnapshots,
    siteMemory: Array.isArray(data.siteMemory) ? data.siteMemory : fallback.siteMemory,
    recentCommandIds: Array.isArray(data.recentCommandIds) ? data.recentCommandIds : fallback.recentCommandIds
  }

  if (!merged.workspaces.some((workspace) => workspace.id === merged.activeWorkspaceId)) {
    merged.activeWorkspaceId = merged.workspaces[0]?.id ?? fallback.activeWorkspaceId
  }

  merged.workspaces = boundedArray(merged.workspaces, fallback.workspaces, 'workspaces', 24 * 1024, entityGuards.workspace, previous?.workspaces)
    .map((workspace) => {
      const identity = workspace.identity ?? {
        sessionMode: workspace.isPrivate ? 'ephemeral' : 'isolated',
        proxyMode: 'system',
        proxyServer: '',
        proxyBypassRules: '<local>'
      } as const
      let historyPolicy = normalizeWorkspaceHistoryPolicy(workspace.historyPolicy)
      if (!historyPolicy && legacyCoverEnabled && !sanitizedSettings.privacy.disableHistory && !isTemporaryWorkspace(workspace)) {
        historyPolicy = { mode: 'cover', cover: { ...DEFAULT_COVER_HISTORY, generation: { seed: randomUUID(), anchorAt: Date.now() } } }
      }
      return sameProfileValue(historyPolicy, workspace.historyPolicy) && identity === workspace.identity
        ? workspace : { ...workspace, identity, historyPolicy }
    })
  if (merged.workspaces.length === 0) merged.workspaces = fallback.workspaces
  const workspaceIds = new Set(merged.workspaces.map((item) => item.id))
  merged.tabGroups = boundedArray(merged.tabGroups, fallback.tabGroups, 'tabGroups', 16 * 1024, entityGuards.tabGroup, previous?.tabGroups)
    .filter((group) => workspaceIds.has(group.workspaceId))
  const groupIds = new Set(merged.tabGroups.map((item) => item.id))
  merged.tabs = boundedArray(merged.tabs, fallback.tabs, 'tabs', 32 * 1024, entityGuards.tab, previous?.tabs)
    .filter((tab) => workspaceIds.has(tab.workspaceId) && (!tab.identityWorkspaceId || workspaceIds.has(tab.identityWorkspaceId)) && (!tab.groupId || groupIds.has(tab.groupId)))
    .map(migrateLegacyInternalTab)
  merged.recentlyClosedTabs = boundedArray(merged.recentlyClosedTabs, fallback.recentlyClosedTabs, 'recentlyClosedTabs', 16 * 1024, entityGuards.recentlyClosed, previous?.recentlyClosedTabs)
    .filter((tab) => workspaceIds.has(tab.workspaceId))
    .map(migrateLegacyInternalTab)
  merged.bookmarks = boundedArray(merged.bookmarks, fallback.bookmarks, 'bookmarks', 16 * 1024, entityGuards.bookmark, previous?.bookmarks)
  merged.bookmarkFolders = boundedArray(merged.bookmarkFolders, fallback.bookmarkFolders, 'bookmarkFolders', 8 * 1024, entityGuards.bookmarkFolder, previous?.bookmarkFolders)
  merged.history = boundedArray(merged.history, fallback.history, 'history', 16 * 1024, entityGuards.history, previous?.history)
  if (!previous || previous.history !== merged.history) {
    // Older versions left their decoys behind even after the setting was disabled.
    // Require the old generator's URL, title, icon and id shape together.
    merged.history = merged.history.filter((entry) => !isLegacyCoverVisit(entry))
  }
  merged.downloads = boundedArray(merged.downloads, fallback.downloads, 'downloads', 16 * 1024, entityGuards.download, previous?.downloads)
  merged.notes = boundedArray(merged.notes, fallback.notes, 'notes', 256 * 1024, entityGuards.note, previous?.notes)
  merged.readingList = boundedArray(merged.readingList, fallback.readingList, 'readingList', 24 * 1024, entityGuards.readingList, previous?.readingList)
  merged.quickLinks = boundedArray(merged.quickLinks, fallback.quickLinks, 'quickLinks', 8 * 1024, entityGuards.quickLink, previous?.quickLinks)
  merged.siteMemory = boundedArray(merged.siteMemory, fallback.siteMemory, 'siteMemory', 24 * 1024, entityGuards.siteMemory, previous?.siteMemory)
    .map(stripRetiredReaderState)
  merged.todos = boundedArray(merged.todos, fallback.todos, 'todos', 8 * 1024, entityGuards.todo, previous?.todos)
  merged.macros = boundedArray(merged.macros, fallback.macros, 'macros', 64 * 1024, entityGuards.macro, previous?.macros)
  merged.macroLogs = boundedArray(merged.macroLogs, fallback.macroLogs, 'macroLogs', 16 * 1024, entityGuards.macroLog, previous?.macroLogs)
  merged.sessionSnapshots = boundedArray(merged.sessionSnapshots, fallback.sessionSnapshots, 'sessionSnapshots', 128 * 1024, entityGuards.sessionSnapshot, previous?.sessionSnapshots)
    .map(migrateLegacySessionSnapshot)
  merged.recentCommandIds = boundedArray(merged.recentCommandIds, fallback.recentCommandIds, 'recentCommandIds', 1024, safeId, previous?.recentCommandIds)

  const activeWorkspace = merged.workspaces.find((workspace) => workspace.id === merged.activeWorkspaceId)
  const primaryTabId = merged.splitView.primaryTabId ?? activeWorkspace?.activeTabId
  const primaryTab = merged.tabs.find((tab) => tab.id === primaryTabId)
  const secondaryTab = merged.tabs.find((tab) => tab.id === merged.splitView.secondaryTabId)
  if (
    !merged.splitView.enabled ||
    !primaryTab ||
    !secondaryTab ||
    primaryTab.id === secondaryTab.id ||
    primaryTab.workspaceId !== activeWorkspace?.id ||
    secondaryTab.workspaceId !== activeWorkspace.id
  ) {
    merged.splitView = { enabled: false, ratio: 50 }
  } else {
    merged.splitView = {
      enabled: true,
      primaryTabId: primaryTab.id,
      secondaryTabId: secondaryTab.id,
      ratio: merged.splitView.ratio ?? 50
    }
  }

  if (!merged.workspaces.some((workspace) => workspace.id === merged.activeWorkspaceId)) {
    merged.activeWorkspaceId = merged.workspaces[0]?.id ?? fallback.activeWorkspaceId
  }
  const privateIds = new Set(merged.workspaces.filter((workspace) => workspace.isPrivate || workspace.identity?.sessionMode === 'ephemeral').map((workspace) => workspace.id))
  if (privateIds.size) {
    merged.tabs = merged.tabs.filter((tab) => !privateIds.has(tab.workspaceId) && (!tab.identityWorkspaceId || !privateIds.has(tab.identityWorkspaceId)))
    merged.recentlyClosedTabs = merged.recentlyClosedTabs.filter((tab) => !privateIds.has(tab.workspaceId))
    merged.history = merged.history.filter((entry) => !entry.workspaceId || !privateIds.has(entry.workspaceId))
    merged.sessionSnapshots = merged.sessionSnapshots.filter((entry) => !entry.workspaceId || !privateIds.has(entry.workspaceId))
  }
  // Keep unchanged collections available by identity for the next mutation.
  if (previous) {
    for (const name of Object.keys(arrayLimits) as Array<keyof typeof arrayLimits>) {
      if (sameProfileValue(merged[name], previous[name])) Object.assign(merged, { [name]: previous[name] })
    }
  }
  delete merged.startupRecovery
  return merged
}

const legacyCoverPages = new Map(FAKE_HISTORY_SEEDS.map(({ url, title }) => [url, title]))

function isLegacyCoverVisit(entry: HistoryEntry): boolean {
  return /^history-[a-z0-9]+-[a-z0-9]{0,8}$/.test(entry.id) && legacyCoverPages.get(entry.url) === entry.title &&
    entry.favicon === `https://www.google.com/s2/favicons?domain_url=${encodeURIComponent(entry.url)}&sz=32`
}

export function normalizePersistedData(value: unknown, previous?: PersistedData): PersistedData {
  if (!isPersistedData(value)) throw new StorageSchemaError('Stored data does not match the Vast storage schema.')
  return migrateData(value, previous)
}

class StorageSchemaError extends Error {
  override name = 'StorageSchemaError'
}

function isStorageCorruptionError(error: unknown): boolean {
  return error instanceof SyntaxError || error instanceof StorageSchemaError
}

async function findLatestValidStorageBackup(): Promise<{ backup: StorageBackupInfo; data: PersistedData } | null> {
  const backups = (await listStorageBackups()).filter((backup) => backup.kind !== 'invalid')
  for (const backup of backups) {
    try {
      const raw = await readTextWithRetry(backup.path)
      return { backup, data: normalizePersistedData(parseProfileJson(raw)) }
    } catch (error) {
      console.warn(`[storage] Skipping invalid recovery backup ${backup.id}:`, error)
    }
  }
  return null
}

async function recoverCorruptStorage(file: string, raw: string, error: unknown): Promise<PersistedData> {
  const restored = await findLatestValidStorageBackup()
  const rejected = await backupRejectedStorageFile(file, raw)
  if (!rejected) {
    throw new Error('Vast data is corrupt, but a verified safety copy could not be created. The source file was not modified.', {
      cause: error
    })
  }

  const next = restored?.data ?? cloneDefaultData()
  lastRecoveryState = {
    active: true,
    reason: error instanceof Error ? error.message : String(error),
    rejectedPath: file,
    backupPath: rejected.path,
    occurredAt: Date.now()
  }
  console.warn(restored
    ? `[storage] Restored data from ${restored.backup.id} after detecting corrupt active storage.`
    : '[storage] No valid recovery backup was available; initialized default data after preserving corrupt storage.')
  return next
}

export async function loadData(): Promise<PersistedData> {
  if (cachedData) return cachedData
  startupLoad ??= initializeProfile().catch((error) => {
    startupLoad = undefined
    throw error
  })
  return startupLoad
}

async function initializeProfile(): Promise<PersistedData> {
  let snapshot
  try {
    snapshot = await backend().read()
    if (snapshot.data) {
      const normalized = normalizePersistedData(snapshot.data)
      const repair = diffNativeProfile(snapshot.data, normalized)
      nativeRevision = hasNativeProfileMutation(repair)
        ? (await backend().commit(snapshot.revision, repair)).revision : snapshot.revision
      cachedData = normalized
      return normalized
    }
  } catch (error) {
    if (!(error instanceof NativeProfileError && error.code === 'corrupt') && !(error instanceof StorageSchemaError)) throw error
    await backend().stop()
    const active = join(vastDataPath(), profileDatabaseDirectory)
    const rejected = active + '.invalid-' + randomUUID()
    await rename(active, rejected)
    // Quarantine the complete database and WAL together before recovery.
    lastRecoveryState = { active: true, reason: String(error), rejectedPath: active, backupPath: rejected, occurredAt: Date.now() }
    const restored = await findLatestValidStorageBackup()
    snapshot = await backend().read()
    const compatibilityTimestamp = await stat(storagePath()).then((info) => info.mtimeMs, () => 0)
    if (restored && restored.backup.createdAt > compatibilityTimestamp) {
      return initializeSnapshot(restored.data, snapshot.revision)
    }
  }

  const file = storagePath()
  let next: PersistedData
  try {
    const raw = await readTextWithRetry(file)
    try {
      next = normalizePersistedData(parseProfileJson(raw))
    } catch (error) {
      if (!isStorageCorruptionError(error)) throw error
      next = await recoverCorruptStorage(file, raw, error)
    }
  } catch (error) {
    if (fileErrorCode(error) !== 'ENOENT') throw error
    next = cloneDefaultData()
  }
  return initializeSnapshot(next, snapshot.revision)
}

function fileErrorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

async function initializeSnapshot(data: PersistedData, revision: number): Promise<PersistedData> {
  nativeRevision = (await backend().commit(revision, diffNativeProfile(null, data))).revision
  try {
    await writeNativeSnapshot(storagePath())
    lastCompatibilityRevision = nativeRevision
  } catch (error) { console.warn('[storage] Could not refresh the compatibility snapshot:', error) }
  cachedData = data
  return data
}

async function writeNativeSnapshot(file: string): Promise<void> {
  const temp = file + '.' + randomUUID() + '.tmp'
  await mkdir(dirname(file), { recursive: true })
  try {
    await backend().snapshot(temp)
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temp, file)
        break
      } catch (error) {
        if (attempt >= 4 || !isTransientStorageReadError(error)) throw error
        await delay(35 * (attempt + 1))
      }
    }
  } finally {
    await unlink(temp).catch(() => undefined)
  }
}

/** JSON is the portable backup and downgrade format. SQLite owns live writes. */
export async function checkpointProfileCompatibility(destination?: string): Promise<void> {
  await loadData()
  await durableSaveQueue.run(async () => {
    if (destination || lastCompatibilityRevision !== nativeRevision) {
      await writeNativeSnapshot(destination ?? storagePath())
      if (!destination) lastCompatibilityRevision = nativeRevision
    }
  })
}

export async function closeProfileStorage(): Promise<void> {
  const active = nativeBackend
  if (!active) return
  try {
    if (cachedData) await checkpointProfileCompatibility()
    await durableSaveQueue.run(() => backend().checkpoint())
  } finally {
    await active.stop()
    if (nativeBackend === active) nativeBackend = undefined
  }
}

async function verifiedProfile(): Promise<PersistedData> {
  const snapshot = await backend().read()
  if (snapshot.revision !== nativeRevision || !snapshot.data) throw new Error('Profile storage readback revision did not match.')
  return normalizePersistedData(snapshot.data)
}

async function backupRejectedStorageFile(file: string, expectedRaw: string): Promise<StorageBackupInfo | null> {
  try {
    const directory = storageBackupDir()
    const id = backupId('invalid')
    const backupPath = join(directory, id)
    await mkdir(directory, { recursive: true })
    await copyFile(file, backupPath)
    const copiedRaw = await readTextWithRetry(backupPath)
    if (copiedRaw !== expectedRaw) throw new Error('Rejected storage backup verification failed.')
    return await safeBackupInfo(id)
  } catch (backupError) {
    console.warn('[storage] Could not back up rejected data file:', backupError)
    return null
  }
}

export async function saveRendererData(data: PersistedData, prepare?: (current: PersistedData, incoming: PersistedData) => PersistedData): Promise<PersistedData> {
  await loadData()
  return durableSaveQueue.run(async () => {
    const current = cachedData!
    if (JSON.stringify(data.importState ?? null) !== JSON.stringify(current.importState ?? null)) {
      throw new Error('Stale or modified storage import state or generation; reload the latest Vast data before saving.')
    }
    // Site permission decisions are main-owned (prompts, Site information and
    // Settings all change them through main). A renderer autosave carries a
    // copy that may predate the latest decision; keep the stored list so a
    // concurrent prompt answer is never lost.
    const merged = {
      ...data,
      downloads: current.downloads,
      settings: { ...data.settings, security: { ...data.settings.security, sitePermissions: current.settings.security.sitePermissions } }
    }
    const guarded = preserveWorkspaceHistory(current, merged)
    await writeData(prepare?.(current, guarded) ?? guarded)
    return cachedData!
  })
}

export async function commitRendererProfileMutation(
  change: unknown,
  prepare?: (current: PersistedData, incoming: PersistedData) => PersistedData,
  onHistoryCorrection?: (history: HistoryEntry[]) => void
): Promise<PersistedData> {
  await loadData()
  return durableSaveQueue.run(async () => {
    const current = cachedData!
    const merged = applyRendererProfileMutation(current, change)
    const guarded = preserveWorkspaceHistory(current, merged)
    await writeData(prepare?.(current, guarded) ?? guarded)
    if (guarded.history !== merged.history && !sameProfileValue(merged.history, cachedData!.history)) {
      onHistoryCorrection?.(cachedData!.history)
    }
    return cachedData!
  })
}

function preserveWorkspaceHistory(current: PersistedData, next: PersistedData): PersistedData {
  let workspaces = next.workspaces
  if (current.workspaces !== workspaces && Array.isArray(workspaces)) {
    const policies = new Map(current.workspaces.map(({ id, historyPolicy }) => [id, historyPolicy]))
    workspaces = workspaces.map((workspace) => {
      if (!isRecord(workspace)) return workspace
      const historyPolicy = policies.get(workspace.id)
      return sameProfileValue(historyPolicy, workspace.historyPolicy) ? workspace : { ...workspace, historyPolicy }
    })
  }
  if (current.history === next.history || !Array.isArray(next.history) || !Array.isArray(workspaces)) {
    return { ...next, workspaces }
  }
  const disableHistory = current.settings.privacy.disableHistory
  const paused = pausedHistoryWorkspaceIds(workspaces.filter(isRecord), disableHistory)
  for (const id of pausedHistoryWorkspaceIds(current.workspaces, disableHistory)) paused.add(id)
  if (!paused.size) return { ...next, workspaces }
  const previous = new Map(current.history.map((entry) => [entry.id, entry]))
  const rejected = new Set<HistoryEntry>()
  for (const entry of next.history) {
    if (!isRecord(entry)) continue
    const stored = previous.get(entry.id)
    if ((historyEntryIsPaused(entry, paused) || (stored && historyEntryIsPaused(stored, paused))) && !sameProfileValue(stored, entry)) {
      rejected.add(entry)
    }
  }
  if (!rejected.size) return { ...next, workspaces }
  // A stale visit may have displaced a row at the renderer's history limit.
  // Recover those removals along with any rows edited by the rejected visit.
  const accepted = next.history.filter((entry) => !rejected.has(entry))
  const ids = new Set(accepted.map((entry) => entry?.id))
  const history = [...accepted, ...current.history.filter(({ id }) => !ids.has(id))]
  history.sort((a, b) => (b?.lastVisitedAt ?? 0) - (a?.lastVisitedAt ?? 0))
  return { ...next, workspaces, history: limitRecordedHistory(history, paused) }
}

export async function setWorkspaceHistoryPolicy(workspaceId: string, value: unknown, generation?: number): Promise<WorkspaceHistoryPolicy> {
  const policy = normalizeWorkspaceHistoryPolicy(value)
  if (!safeId(workspaceId) || !policy) throw new Error('Invalid workspace history setting.')
  await mutateProfileData((current) => {
    if (generation !== undefined && generation !== importGeneration(current)) {
      throw new Error('This profile changed before the workspace history setting was saved.')
    }
    const workspace = current.workspaces.find(({ id }) => id === workspaceId)
    if (!workspace || isTemporaryWorkspace(workspace)) throw new Error('This workspace cannot change its history setting.')
    if (sameProfileValue(workspace.historyPolicy, policy)) return current
    return { ...current, workspaces: current.workspaces.map((item) => item === workspace ? { ...item, historyPolicy: policy } : item) }
  })
  return policy
}

/**
 * The only writer of durable site permission decisions. Runs inside the same
 * serialized queue as every other save, against the latest stored data, so
 * concurrent prompt answers and Settings edits cannot overwrite each other.
 */
export async function mutateSitePermissions(
  mutate: (current: readonly SitePermissionOverride[]) => SitePermissionOverride[]
): Promise<PersistedData> {
  await loadData()
  return durableSaveQueue.run(async () => {
    const current = cachedData!
    const sitePermissions = sanitizeSitePermissions(mutate(current.settings.security.sitePermissions))
    const next: PersistedData = {
      ...current,
      settings: { ...current.settings, security: { ...current.settings.security, sitePermissions } }
    }
    await writeData(next)
    return cachedData!
  })
}

function importGeneration(data: PersistedData | null): number {
  return data?.importState?.generation ?? 0
}

async function writeData(data: PersistedData, allowGenerationAdvance = false): Promise<void> {
  const started = performance.now()
  const expectedGeneration = importGeneration(cachedData)
  if (importGeneration(data) !== expectedGeneration + (allowGenerationAdvance ? 1 : 0)) {
    throw new Error('Stale or invalid storage import generation; reload the latest Vast data before saving.')
  }
  const next = normalizePersistedData(data, cachedData ?? undefined)
  const change = diffNativeProfile(cachedData, next)
  if (!hasNativeProfileMutation(change)) return
  let rollingBackupCreated = false
  if (Date.now() - lastRollingBackupAt >= rollingBackupIntervalMs) {
    await copyActiveStorageToBackup('rolling').then((backup) => {
      rollingBackupCreated = Boolean(backup)
      if (backup) lastRollingBackupAt = Date.now()
    }).catch((error) => console.warn('[storage] Could not create rolling backup before save:', error))
  }
  nativeRevision = (await backend().commit(nativeRevision, change)).revision
  cachedData = next
  recordStorageWrite(Buffer.byteLength(JSON.stringify(change)), performance.now() - started, rollingBackupCreated)
}

const durableSaveQueue = new SerializedTaskQueue()

export async function saveData(data: PersistedData): Promise<void> {
  await loadData()
  await durableSaveQueue.run(() => writeData(data))
}

export async function mutateProfileData(change: (current: PersistedData) => PersistedData): Promise<PersistedData> {
  await loadData()
  return durableSaveQueue.run(async () => {
    const current = cachedData!
    const next = change(current)
    if (next !== current) await writeData(next)
    return cachedData!
  })
}

export async function commitImportData(
  operationId: string,
  merge: (current: PersistedData) => { data: PersistedData; receipt: BrowserImportCommitReceipt }
): Promise<{ data: PersistedData; receipt: BrowserImportCommitReceipt; generation: number }> {
  if (!safeId(operationId)) throw new Error('Invalid import operation ID.')
  await loadData()
  return durableSaveQueue.run(async () => {
    const current = cachedData!
    const prior = current.importState?.receipt
    if (prior?.operationId === operationId) {
      const disk = await verifiedProfile()
      if (disk.importState?.receipt?.operationId !== operationId ||
          disk.importState.generation !== current.importState?.generation) {
        throw new Error('Import receipt readback does not match current storage.')
      }
      return { data: disk, receipt: prior, generation: disk.importState.generation }
    }
    const result = merge(current)
    if (result.receipt.operationId !== operationId || !validImportState({
      generation: importGeneration(current) + 1, phase: 'extensions-pending', receipt: result.receipt
    })) throw new Error('Invalid import receipt.')
    if (result.data.importState?.generation !== undefined && result.data.importState.generation !== importGeneration(current)) {
      throw new Error('Import merge returned a stale or forged generation.')
    }
    const generation = importGeneration(current) + 1
    const candidate: PersistedData = {
      ...result.data,
      importState: {
        generation, phase: 'extensions-pending', receipt: result.receipt,
        pendingExtensionIds: result.data.importState?.pendingExtensionIds ?? []
      }
    }
    await writeData(candidate, true)
    const disk = await verifiedProfile()
    if (disk.importState?.receipt?.operationId !== operationId || disk.importState.generation !== generation ||
        !sameProfileValue(disk, cachedData)) {
      throw new Error('Import write readback did not match the committed candidate.')
    }
    return { data: disk, receipt: result.receipt, generation }
  })
}

export async function recordImportExtensionResult(operationId: string, result: BrowserImportExtensionReceipt): Promise<BrowserImportExtensionReceipt> {
  if (!safeId(operationId) || !safeId(result.id) || !validImportState({ generation: 0, phase: 'extensions-pending', extensionReceipts: [result] })) {
    throw new Error('Invalid extension import result.')
  }
  await loadData()
  return durableSaveQueue.run(async () => {
    const current = cachedData!
    const importState = current.importState
    if (importState?.receipt?.operationId !== operationId) throw new Error('Import operation no longer matches the current profile.')
    const prior = importState.extensionReceipts?.find((entry) => entry.id === result.id)
    if (prior && prior.status !== 'failed') return prior
    if (!importState.pendingExtensionIds?.includes(result.id)) throw new Error('Extension was not selected for this import.')
    const final = result.status !== 'failed'
    const pendingExtensionIds = final ? importState.pendingExtensionIds.filter((id) => id !== result.id) : importState.pendingExtensionIds
    const candidate: PersistedData = {
      ...current,
      importState: {
        ...importState,
        phase: pendingExtensionIds.length ? 'extensions-pending' : 'completed',
        pendingExtensionIds,
        extensionReceipts: [...(importState.extensionReceipts ?? []).filter((entry) => entry.id !== result.id), result]
      }
    }
    await writeData(candidate)
    const disk = await verifiedProfile()
    if (!sameProfileValue(disk.importState, candidate.importState)) throw new Error('Extension import result readback failed.')
    return result
  })
}

/**
 * Removes browsing history from the automatic and manual storage backups after
 * the user clears all history. Saves first copy the previous file into a
 * rolling backup, so this must run after the cleared data has been written.
 * Files that cannot be parsed are left untouched and reported.
 */
export async function scrubHistoryFromStorageBackups(): Promise<{ scrubbed: number; skipped: number }> {
  return scrubBrowsingDataFromStorageBackups(['history'], 0)
}

/**
 * Applies a Delete browsing data request to every storage backup and to the
 * JSON compatibility snapshot, after the live profile has been saved without
 * that data. SQLite runs with secure_delete and is checkpointed first, so
 * removed rows do not linger in the WAL either.
 */
export async function scrubBrowsingDataFromStorageBackups(kinds: readonly BrowsingDataKind[], since: number): Promise<{ scrubbed: number; skipped: number }> {
  await loadData()
  return durableSaveQueue.run(() => scrubStoredBrowsingData(kinds, since))
}

async function scrubStoredBrowsingData(kinds: readonly BrowsingDataKind[], since: number): Promise<{ scrubbed: number; skipped: number }> {
  await backend().checkpoint()
  await writeNativeSnapshot(storagePath())
  lastCompatibilityRevision = nativeRevision
  let scrubbed = 0
  let skipped = 0
  if (!hasProfileBrowsingData(kinds)) return { scrubbed, skipped }
  for (const backup of await listStorageBackups()) {
    try {
      const raw = await readFile(backup.path, 'utf8')
      const parsed = parseProfileJson(raw)
      if (!isRecord(parsed)) {
        skipped += 1
        continue
      }
      const { data, removed } = pruneBrowsingData(parsed as Partial<BrowsingDataLists>, kinds, since)
      if (removed === 0) continue
      const tmp = `${backup.path}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmp, `${JSON.stringify(data)}
`, { encoding: 'utf8', flush: true })
      await rename(tmp, backup.path)
      scrubbed += 1
    } catch {
      skipped += 1
    }
  }
  return { scrubbed, skipped }
}

export async function clearHistory(): Promise<{ scrubbed: number; skipped: number }> {
  await loadData()
  return durableSaveQueue.run(async () => {
    await writeData({ ...cachedData!, history: [] })
    return scrubStoredBrowsingData(['history'], 0)
  })
}

/** Clear on exit: prunes the live profile itself, then its backups. */
export async function deleteStoredBrowsingData(kinds: readonly BrowsingDataKind[], since: number): Promise<{ removed: number; scrubbed: number; skipped: number }> {
  await loadData()
  return durableSaveQueue.run(async () => {
    const { data, removed } = pruneBrowsingData(cachedData!, kinds, since)
    if (removed > 0) await writeData(data)
    return { removed, ...(await scrubStoredBrowsingData(kinds, since)) }
  })
}

export async function upsertDownload(download: DownloadItem): Promise<void> {
  await loadData()
  await durableSaveQueue.run(async () => {
    const data = cachedData!
    const downloads = data.downloads.filter((item) => item.id !== download.id)
    downloads.unshift(download)
    await writeData({ ...data, downloads: downloads.slice(0, 200) })
  })
}

export async function clearCompletedDownloads(): Promise<void> {
  await loadData()
  await durableSaveQueue.run(async () => {
    const data = cachedData!
    const downloads = data.downloads.filter((item) => item.state !== 'completed' && item.state !== 'cancelled')
    await writeData({ ...data, downloads })
  })
}

export async function replaceDataFromImport(data: PersistedData): Promise<PersistedData> {
  const replacement = migrateData(data)
  await loadData()
  return durableSaveQueue.run(async () => {
    await copyActiveStorageToBackup('pre-import')
    const next: PersistedData = {
      ...replacement,
      importState: { generation: importGeneration(cachedData) + 1, phase: 'idle' }
    }
    await writeData(next, true)
    return cachedData!
  })
}

export async function restoreStorageBackup(id: string): Promise<PersistedData> {
  const file = backupPathForId(id)
  const raw = await readFile(file, 'utf8')
  const parsed = parseProfileJson(raw)
  if (!isPersistedData(parsed)) throw new Error('Selected backup is not valid Vast data.')
  const restored = migrateData(parsed)
  await loadData()
  return durableSaveQueue.run(async () => {
    await copyActiveStorageToBackup('pre-restore')
    const next: PersistedData = {
      ...restored,
      importState: { generation: importGeneration(cachedData) + 1, phase: 'idle' }
    }
    await writeData(next, true)
    return cachedData!
  })
}
