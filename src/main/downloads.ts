import { shell } from 'electron/common'
import { BrowserWindow, app, dialog, session } from 'electron/main'
import type { DownloadItem as ElectronDownloadItem, Session } from 'electron/main'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { DEFAULT_SETTINGS } from '../shared/constants'
import type { BrowserSettings, DownloadItem } from '../shared/types'
import { alertScanResult, scanDownloadedFile } from './scanner'
import { performanceProbeEnabled, recordDownloadDurableWrite, recordDownloadProgressEvent } from './performance-probe'
import { clearCompletedDownloads, loadData, upsertDownload } from './storage'
import { windowRegistry } from './windows/WindowRegistry'
import { claimPdfDownload } from './pdf-resources'

const executableExtensions = new Set([
  '.app',
  '.appimage',
  '.bat',
  '.cmd',
  '.com',
  '.deb',
  '.dll',
  '.dmg',
  '.exe',
  '.jar',
  '.js',
  '.lnk',
  '.msi',
  '.pkg',
  '.ps1',
  '.reg',
  '.rpm',
  '.scr',
  '.sh',
  '.vbs',
  '.wsf'
])

function normalizeDownload(item: ElectronDownloadItem, id: string, state: DownloadItem['state'], sha256?: string): DownloadItem {
  const now = Date.now()
  return {
    id,
    filename: item.getFilename(),
    url: item.getURL(),
    mimeType: item.getMimeType(),
    savePath: item.getSavePath(),
    sha256,
    receivedBytes: item.getReceivedBytes(),
    totalBytes: item.getTotalBytes(),
    state,
    paused: item.isPaused(),
    canResume: state === 'interrupted' && typeof item.canResume === 'function' ? item.canResume() : undefined,
    dangerType:
      typeof (item as ElectronDownloadItem & { getDangerType?: () => string }).getDangerType === 'function'
        ? (item as ElectronDownloadItem & { getDangerType: () => string }).getDangerType()
        : undefined,
    scanStatus: state === 'progressing' ? 'pending' : undefined,
    startedAt: now,
    updatedAt: now
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', resolvePromise)
  })
  return hash.digest('hex')
}

const downloadSessions = new Map<string, Session>()
const sessionPartitions = new WeakMap<Session, string>()
const runtimeDownloads = new Map<string, DownloadItem>()
const activeDownloadItems = new Map<string, ElectronDownloadItem>()
const downloadSpeedSamples = new Map<string, { at: number; bytes: number; bytesPerSecond: number }>()
const durableCheckpointTimers = new Map<string, NodeJS.Timeout>()
const durableCheckpointIntervalMs = 30_000

function addProgressMetrics(download: DownloadItem): DownloadItem {
  const now = Date.now()
  const previous = downloadSpeedSamples.get(download.id)
  let bytesPerSecond = previous?.bytesPerSecond ?? 0
  if (previous && now > previous.at && download.receivedBytes >= previous.bytes) {
    const instant = ((download.receivedBytes - previous.bytes) * 1000) / (now - previous.at)
    bytesPerSecond = previous.bytesPerSecond > 0 ? previous.bytesPerSecond * 0.72 + instant * 0.28 : instant
  }
  downloadSpeedSamples.set(download.id, { at: now, bytes: download.receivedBytes, bytesPerSecond })
  return { ...download, bytesPerSecond: download.paused ? 0 : Math.max(0, Math.round(bytesPerSecond)) }
}

async function persistDownloadCheckpoint(download: DownloadItem): Promise<void> {
  recordDownloadDurableWrite()
  await upsertDownload(download)
}

function cancelDurableCheckpoint(id: string): void {
  const timer = durableCheckpointTimers.get(id)
  if (timer) clearTimeout(timer)
  durableCheckpointTimers.delete(id)
}

function scheduleDurableCheckpoint(download: DownloadItem, persist: boolean): void {
  if (!persist || durableCheckpointTimers.has(download.id)) return
  const timer = setTimeout(() => {
    durableCheckpointTimers.delete(download.id)
    const latest = runtimeDownloads.get(download.id)
    if (!latest || latest.state !== 'progressing') return
    void persistDownloadCheckpoint(latest).catch((error) => {
      console.warn('[downloads] Failed to persist download checkpoint:', error)
    })
  }, durableCheckpointIntervalMs)
  durableCheckpointTimers.set(download.id, timer)
}

async function publishDownload(mainWindow: BrowserWindow | undefined, download: DownloadItem, persist: boolean): Promise<void> {
  runtimeDownloads.set(download.id, download)
  if (runtimeDownloads.size > 200) {
    for (const [id, candidate] of runtimeDownloads) {
      if (candidate.state === 'progressing' || candidate.scanStatus === 'scanning') continue
      runtimeDownloads.delete(id)
      downloadSessions.delete(id)
      if (runtimeDownloads.size <= 200) break
    }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('vast:download-changed', download)
  }
  if (!persist) return
  try {
    await persistDownloadCheckpoint(download)
  } catch (error) {
    console.warn('[downloads] Failed to persist download state:', error)
  }
}

const configuredDownloadSessions = new WeakSet<Session>()
let downloadSettings: (() => BrowserSettings) | undefined
let sessionListenerRegistered = false

function currentDownloadWindow(): BrowserWindow | undefined {
  return BrowserWindow.getAllWindows().find((window) => !window.isDestroyed())
}

function ownerWindowForDownload(item: ElectronDownloadItem): BrowserWindow | undefined {
  const contents = (item as ElectronDownloadItem & { getWebContents?: () => Electron.WebContents }).getWebContents?.()
  return windowRegistry.vastWindowForWebContents(contents) ?? currentDownloadWindow()
}

function currentDownloadSettings(): BrowserSettings {
  return (downloadSettings ?? (() => DEFAULT_SETTINGS))()
}

function dangerType(item: ElectronDownloadItem): string | undefined {
  return typeof (item as ElectronDownloadItem & { getDangerType?: () => string }).getDangerType === 'function'
    ? (item as ElectronDownloadItem & { getDangerType: () => string }).getDangerType()
    : undefined
}

function downloadLooksDangerous(item: ElectronDownloadItem): boolean {
  const currentDangerType = dangerType(item)
  if (currentDangerType && currentDangerType !== 'notDangerous') return true
  const extension = extname(item.getFilename()).toLowerCase()
  if (executableExtensions.has(extension)) return true
  const mimeType = item.getMimeType().toLowerCase()
  return mimeType.includes('application/x-msdownload') || mimeType.includes('application/x-msdos-program')
}

function confirmDangerousDownload(mainWindow: BrowserWindow, item: ElectronDownloadItem): boolean {
  const result = dialog.showMessageBoxSync(mainWindow, {
    type: 'warning',
    title: 'Potentially dangerous download',
    message: `Download ${item.getFilename()}?`,
    detail:
      'This file type can run code on your computer. Only continue if you trust the site and expected this download.',
    buttons: ['Cancel', 'Download anyway'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  return result === 1
}

export function configureDownloadsForSession(targetSession: Session, partition?: string): void {
  if (partition !== undefined) sessionPartitions.set(targetSession, partition)
  if (configuredDownloadSessions.has(targetSession)) return
  configuredDownloadSessions.add(targetSession)

  targetSession.on('will-download', (event, item, initiatingContents) => {
    // A top-level PDF response is claimed before the ordinary downloads
    // pipeline. The DownloadItem is the original authenticated navigation,
    // so there is no second request and no save dialog until the viewer asks.
    if (claimPdfDownload(item, initiatingContents)) return
    const id = randomUUID()
    downloadSessions.set(id, targetSession)
    const sourcePartition = sessionPartitions.get(targetSession)
    const startedAt = Date.now()
    const normalize = (state: DownloadItem['state']): DownloadItem => ({
      ...normalizeDownload(item, id, state), startedAt, sourcePartition
    })
    const mainWindow = windowRegistry.vastWindowForWebContents(initiatingContents) ?? ownerWindowForDownload(item)
    const downloadOwner = (): BrowserWindow | undefined =>
      mainWindow && !mainWindow.isDestroyed() ? mainWindow : currentDownloadWindow()
    const persistDownload = typeof targetSession.isPersistent !== 'function' || targetSession.isPersistent()
    if (currentDownloadSettings().security.warnDangerousDownloads && downloadLooksDangerous(item) && mainWindow) {
      const allowed = confirmDangerousDownload(mainWindow, item)
      if (!allowed) {
        event.preventDefault()
        void publishDownload(mainWindow, normalize('cancelled'), persistDownload)
        return
      }
    }

    if ((!app.isPackaged || performanceProbeEnabled()) && process.env.VAST_TEST_DOWNLOAD_DIR) {
      item.setSavePath(join(process.env.VAST_TEST_DOWNLOAD_DIR, item.getFilename()))
    }

    activeDownloadItems.set(id, item)

    const initialDownload = addProgressMetrics(normalize('progressing'))
    void publishDownload(downloadOwner(), initialDownload, persistDownload)

    item.on('updated', (_event, state) => {
      recordDownloadProgressEvent()
      const download = addProgressMetrics(normalize(state === 'interrupted' ? 'interrupted' : 'progressing'))
      void publishDownload(downloadOwner(), download, state === 'interrupted' && persistDownload)
      scheduleDurableCheckpoint(download, persistDownload)
    })

    item.once('done', (_event, state) => {
      void (async () => {
        cancelDurableCheckpoint(id)
        activeDownloadItems.delete(id)
        downloadSpeedSamples.delete(id)
        const completed = state === 'completed'
        const download = normalize(completed ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted')
        if (completed && download.savePath) download.scanStatus = 'scanning'
        // Terminal transfer state is durable before hashing or scanning starts.
        await publishDownload(downloadOwner(), download, persistDownload)
        const sha256 = completed && download.savePath ? await sha256File(download.savePath).catch(() => undefined) : undefined
        download.sha256 = sha256

        if (download.state === 'completed' && download.savePath) {
          let result: Awaited<ReturnType<typeof scanDownloadedFile>> | undefined
          try {
            result = await scanDownloadedFile(download.savePath, download.filename, download.mimeType ?? item.getMimeType() ?? '')
          } catch (error) {
            console.warn('[downloads] Security scan failed:', error)
          }
          const scannedDownload: DownloadItem = result
            ? {
                ...download,
                scanStatus: result.status,
                scanFindings: [...result.threats, ...result.warnings],
                scannedSha256: sha256,
                scanCompletedAt: Date.now(),
                updatedAt: Date.now()
              }
            : {
                ...download,
                scanStatus: 'scan-failed',
                scanFindings: ['The security scan did not complete.'],
                scannedSha256: sha256,
                scanCompletedAt: Date.now(),
                updatedAt: Date.now()
              }
          const currentWindow = downloadOwner()
          await publishDownload(currentWindow, scannedDownload, persistDownload)
          if (currentWindow && result) await alertScanResult(currentWindow, download.filename, result)
        }
      })().catch((error) => {
        console.warn('[downloads] Failed to finalize download state:', error)
      })
    })
  })
}

/** Install immediately after app readiness, before any partition is created. */
export function initializeDownloads(getSettings: () => BrowserSettings): void {
  downloadSettings = getSettings
  if (sessionListenerRegistered) return
  sessionListenerRegistered = true
  app.on('session-created', (targetSession) => configureDownloadsForSession(targetSession))
  configureDownloadsForSession(session.defaultSession, '')
}

export async function listCurrentDownloads(): Promise<DownloadItem[]> {
  const stored = (await loadData()).downloads
  // A transfer from an earlier run has no live partial state to continue:
  // only "Download again" is offered for it.
  const items = new Map(stored.map((item) => [item.id, item.state === 'progressing'
    ? { ...item, state: 'interrupted' as const, paused: false, bytesPerSecond: 0, canResume: false }
    : item.canResume ? { ...item, canResume: false } : item]))
  for (const item of runtimeDownloads.values()) items.set(item.id, item)
  return [...items.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 200)
}

export async function clearCompletedDownloadHistory(): Promise<void> {
  await clearCompletedDownloads()
  for (const [key, item] of runtimeDownloads) {
    if (item.state !== 'completed' && item.state !== 'cancelled') continue
    runtimeDownloads.delete(key)
    downloadSessions.delete(item.id)
  }
}

async function trustedDownloadedItem(identifier: string): Promise<DownloadItem> {
  if (typeof identifier !== 'string' || !identifier) throw new Error('Invalid download identifier.')
  const target = resolve(identifier)
  const runtimeMatch = runtimeDownloads.get(identifier) ?? [...runtimeDownloads.values()].find((item) => item.savePath && resolve(item.savePath) === target)
  if (runtimeMatch?.savePath && runtimeMatch.state === 'completed') return runtimeMatch
  const data = await loadData()
  const match = data.downloads.find((item) => item.state === 'completed' && (item.id === identifier || (item.savePath && resolve(item.savePath) === target)))
  if (!match?.savePath) throw new Error('Only completed files downloaded by Vast can be opened from here.')
  return match
}

async function trustedDownloadedPath(identifier: string): Promise<string> {
  const path = (await trustedDownloadedItem(identifier)).savePath!
  const info = await stat(path).catch(() => undefined)
  if (!info?.isFile()) throw new Error('The downloaded file no longer exists.')
  return path
}

function downloadedItemLooksExecutable(item: DownloadItem): boolean {
  if (item.dangerType && item.dangerType !== 'notDangerous') return true
  return executableExtensions.has(extname(item.filename).toLowerCase())
}

async function confirmOpenDownload(item: DownloadItem): Promise<boolean> {
  if (item.scanStatus === 'pending' || item.scanStatus === 'scanning' || !item.scanStatus) {
    throw new Error('This download cannot be opened until security scanning finishes.')
  }
  const currentHash = await sha256File(item.savePath!)
  if (!item.scannedSha256 || currentHash !== item.scannedSha256) {
    throw new Error('The downloaded file changed after it was scanned and cannot be opened safely.')
  }
  const needsWarning = downloadedItemLooksExecutable(item) || item.scanStatus !== 'clean'
  if (!needsWarning) return true
  const window = currentDownloadWindow()
  if (!window) return false
  const scanWarning = item.scanStatus === 'scan-unavailable' || item.scanStatus === 'scan-failed'
    ? 'The operating-system scanner was unavailable or failed. '
    : item.scanStatus === 'dangerous'
      ? 'The security scan marked this file as dangerous. '
      : item.scanStatus === 'suspicious'
        ? 'The security scan found suspicious characteristics. '
        : ''
  const result = await dialog.showMessageBox(window, {
    type: item.scanStatus === 'dangerous' ? 'error' : 'warning',
    title: item.scanStatus === 'dangerous' ? 'Dangerous download' : 'Open executable or suspicious download?',
    message: `Open ${item.filename}?`,
    detail: `${scanWarning}This file may run code on your computer. Only open it if you trust the source and expected this download.`,
    buttons: ['Cancel', 'Open anyway'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  return result.response === 1
}

export async function showInFolder(path: string): Promise<void> {
  shell.showItemInFolder(await trustedDownloadedPath(path))
}

export async function openDownloadedFile(path: string): Promise<void> {
  const item = await trustedDownloadedItem(path)
  await trustedDownloadedPath(path)
  if (!await confirmOpenDownload(item)) throw new Error('Opening executable download was cancelled.')
  const error = await shell.openPath(item.savePath!)
  if (error) throw new Error(error)
}

function activeDownload(id: string): ElectronDownloadItem {
  if (typeof id !== 'string' || !id) throw new Error('Invalid download identifier.')
  const item = activeDownloadItems.get(id)
  if (!item) throw new Error('This download is no longer active.')
  return item
}

export function pauseDownload(id: string): void {
  const item = activeDownload(id)
  if (!item.isPaused()) item.pause()
}

export function resumeDownload(id: string): void {
  const item = activeDownload(id)
  if (item.getState() === 'interrupted') {
    // Chromium continues from the partial file only with a validated
    // byte-range response; otherwise it starts over. It never appends data
    // it could not match to the original response.
    if (!item.canResume()) throw new Error('This download cannot continue. Download it again.')
    item.resume()
    return
  }
  if (item.isPaused()) item.resume()
}

export function cancelDownload(id: string): void {
  activeDownload(id).cancel()
}

export async function retryDownload(id: string): Promise<void> {
  if (typeof id !== 'string' || !id) throw new Error('Invalid download identifier.')
  const runtime = runtimeDownloads.get(id)
  const stored = runtime ?? (await loadData()).downloads.find((item) => item.id === id)
  const live = activeDownloadItems.get(id)
  if (!stored || stored.state === 'completed' || (live && live.getState() !== 'interrupted')) throw new Error('Only interrupted or cancelled downloads can be retried.')
  // "Download again" starts a new transfer; a stalled partial one is dropped first.
  if (live) live.cancel()
  let url: URL
  try {
    url = new URL(stored.url)
  } catch {
    throw new Error('The original download URL is invalid.')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only HTTP(S) downloads can be retried.')
  let source = downloadSessions.get(id)
  if (!source && stored.sourcePartition !== undefined) {
    if (stored.sourcePartition && !stored.sourcePartition.startsWith('persist:')) throw new Error('The original private session is no longer available.')
    source = stored.sourcePartition ? session.fromPartition(stored.sourcePartition) : session.defaultSession
    configureDownloadsForSession(source, stored.sourcePartition)
  }
  if (!source) throw new Error('The original session is unknown for this older download. Download it again from its workspace.')
  source.downloadURL(url.toString())
}
