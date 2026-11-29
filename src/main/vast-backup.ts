import type { Dirent } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { runBackupHelper, type ArchiveOptions } from './backup-helper.ts'
import { isNativeProfileArtifact } from '../shared/profile-files.ts'

export const VAST_BACKUP_FORMAT_VERSION = 1
const maxEntryBytes = 256 * 1024 * 1024
const retryBackoffMs = [50, 150, 350, 750]
const retryableFileErrorCodes = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOENT'])
const criticalVastDataUnavailableMessage = 'Could not export Vast profile data because vast-data.json is locked or unavailable.'
const retiredProductFiles = new Set(['license-cache.json', 'license-device.json', 'password-vault.json'])
const volatileDirectoryNames = new Set([
  'cache',
  'cachestorage',
  'code cache',
  'blob_storage',
  'gpucache',
  'dawncache',
  'dawngraphitecache',
  'dawnwebgpucache',
  'grshadercache',
  'media cache',
  'scriptcache',
  'shadercache',
  'crashpad',
  'crash reports',
  'logs',
  'updaterdownloads',
  'updaterlogs',
  'temp',
  'tmp'
])

export interface VastBackupChecksum {
  sha256: string
  sizeBytes: number
}

export interface VastBackupSkippedFile {
  path: string
  reason: string
}

export interface VastBackupManifest {
  product: 'Vast'
  appId: string
  exportFormatVersion: number
  appVersion: string
  platform: string
  createdAt: string
  sourceDataPath?: string
  includedSections: string[]
  excludedSections: string[]
  includedFileCount: number
  skippedFileCount: number
  skippedFiles: VastBackupSkippedFile[]
  vastDataIncluded: boolean
  checksums: Record<string, VastBackupChecksum>
  warnings: string[]
}

export interface VastBackupFileOperationHooksForTests {
  beforeCopy?: (relativePath: string, attempt: number) => void | Promise<void>
  beforeRead?: (relativePath: string, attempt: number) => void | Promise<void>
}

export interface CreateVastBackupOptions extends ArchiveOptions {
  dataRoot: string
  destinationPath: string
  appVersion: string
  appId: string
  platform: string
  fileOperationHooksForTests?: VastBackupFileOperationHooksForTests
}

export interface ExtractVastBackupOptions extends ArchiveOptions {
  beforeActivateForTests?: () => void | Promise<void>
}

export interface CreateVastBackupReport {
  ok: true
  path: string
  includedFiles: string[]
  skippedFiles: string[]
  includedFileCount: number
  skippedFileCount: number
  skippedFileDetails: VastBackupSkippedFile[]
  vastDataIncluded: boolean
  manifest: VastBackupManifest
}

function normalizeArchivePath(pathname: string): string {
  return pathname.split(sep).join('/')
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function fileErrorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
}

function fileErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function fileFailureReason(action: string, error: unknown): string {
  const code = fileErrorCode(error)
  const message = fileErrorMessage(error)
  return code ? `${action} failed with ${code}: ${message}` : `${action} failed: ${message}`
}

function isRetryableFileError(error: unknown): boolean {
  const code = fileErrorCode(error)
  return Boolean(code && retryableFileErrorCodes.has(code))
}

async function withFileRetries<T>(
  operation: () => Promise<T>,
  beforeAttempt?: (attempt: number) => void | Promise<void>
): Promise<T> {
  let lastError: unknown
  for (let index = 0; index <= retryBackoffMs.length; index += 1) {
    try {
      await beforeAttempt?.(index + 1)
      return await operation()
    } catch (error) {
      lastError = error
      if (!isRetryableFileError(error) || index === retryBackoffMs.length) throw error
      await delay(retryBackoffMs[index])
    }
  }
  throw lastError
}

function addSkippedFile(skippedFiles: VastBackupSkippedFile[], relativePath: string, reason: string): void {
  const normalized = normalizeArchivePath(relativePath || '.')
  skippedFiles.push({ path: normalized, reason })
}

function sortedSkippedFiles(skippedFiles: VastBackupSkippedFile[]): VastBackupSkippedFile[] {
  return [...skippedFiles].sort((left, right) => left.path.localeCompare(right.path) || left.reason.localeCompare(right.reason))
}

function skippedFilePaths(skippedFiles: VastBackupSkippedFile[]): string[] {
  return [...new Set(skippedFiles.map((item) => item.path))].sort()
}

function isCriticalVastData(relativePath: string): boolean {
  return normalizeArchivePath(relativePath).toLowerCase() === 'vast-data.json'
}

function shouldSkipDataFile(relativePath: string): boolean {
  const normalized = normalizeArchivePath(relativePath)
  const parts = normalized.split('/').filter(Boolean)
  return parts.some((part) => volatileDirectoryNames.has(part.toLowerCase()))
}

function isRetiredProductFilePath(relativePath: string): boolean {
  const normalized = normalizeArchivePath(relativePath).toLowerCase()
  return retiredProductFiles.has(normalized) || [...retiredProductFiles].some((name) => normalized === `data/${name}`)
}

function isUpdaterProfileBackup(relativePath: string): boolean {
  const normalized = normalizeArchivePath(relativePath)
  return normalized.split('/').filter(Boolean)[0]?.toLowerCase() === 'backups'
}

function sectionForPath(pathname: string): string {
  const lower = pathname.toLowerCase()
  if (lower === 'vast-data.json') return 'Vast profile JSON'
  if (lower.startsWith('storage-backups/')) return 'Storage backups'
  if (lower === 'vast-network-devices.json') return 'Network Devices'
  if (lower.startsWith('avidae/')) return 'Video & Audio data'
  if (lower.includes('local storage') || lower.includes('indexeddb') || lower.includes('session')) return 'Browser profile state'
  return 'Other Vast data'
}

interface StagedDataRootReport {
  skippedFileDetails: VastBackupSkippedFile[]
}

async function copyLiveFileToStaging(input: {
  sourceRoot: string
  stagingRoot: string
  relativePath: string
  skippedFileDetails: VastBackupSkippedFile[]
  hooks?: VastBackupFileOperationHooksForTests
  signal?: AbortSignal
}): Promise<void> {
  const normalized = normalizeArchivePath(input.relativePath)
  const source = join(input.sourceRoot, input.relativePath)
  const destination = join(input.stagingRoot, input.relativePath)
  input.signal?.throwIfAborted()
  try {
    await mkdir(dirname(destination), { recursive: true })
    await withFileRetries(
      async () => {
        input.signal?.throwIfAborted()
        // Recheck the file type after retries and before following the path.
        if (!(await lstat(source)).isFile()) throw new Error('Not a regular file')
        await copyFile(source, destination)
      },
      (attempt) => input.hooks?.beforeCopy?.(normalized, attempt)
    )
  } catch (error) {
    input.signal?.throwIfAborted()
    if (isCriticalVastData(normalized)) throw new Error(criticalVastDataUnavailableMessage)
    await rm(destination, { force: true })
    addSkippedFile(input.skippedFileDetails, normalized, fileFailureReason('Copy', error))
  }
}

async function collectSkippedLivePath(
  root: string,
  relativePath: string,
  skippedFileDetails: VastBackupSkippedFile[],
  reason: string,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted()
  const absolute = join(root, relativePath)
  const normalized = normalizeArchivePath(relativePath)
  let info: Awaited<ReturnType<typeof lstat>>
  try {
    info = await withFileRetries(() => lstat(absolute))
  } catch (error) {
    addSkippedFile(skippedFileDetails, normalized, `${reason} ${fileFailureReason('Inspect', error)}`)
    return
  }
  if (!info.isDirectory()) {
    addSkippedFile(skippedFileDetails, normalized, reason)
    return
  }
  let entries: string[]
  try {
    entries = await withFileRetries(() => readdir(absolute))
  } catch (error) {
    addSkippedFile(skippedFileDetails, normalized, `${reason} ${fileFailureReason('Read directory', error)}`)
    return
  }
  if (entries.length === 0) addSkippedFile(skippedFileDetails, normalized, reason)
  for (const entry of entries) await collectSkippedLivePath(root, join(relativePath, entry), skippedFileDetails, reason, signal)
}

async function stageDataRootForBackup(
  dataRoot: string,
  stagingRoot: string,
  hooks?: VastBackupFileOperationHooksForTests,
  signal?: AbortSignal
): Promise<StagedDataRootReport> {
  const sourceRoot = resolve(dataRoot)
  const skippedFileDetails: VastBackupSkippedFile[] = []

  await copyLiveFileToStaging({
    sourceRoot,
    stagingRoot,
    relativePath: 'vast-data.json',
    skippedFileDetails,
    hooks,
    signal
  })

  async function visit(relativeRoot = ''): Promise<void> {
    signal?.throwIfAborted()
    const directory = relativeRoot ? join(sourceRoot, relativeRoot) : sourceRoot
    let entries: string[]
    try {
      entries = await withFileRetries(() => readdir(directory))
    } catch (error) {
      addSkippedFile(skippedFileDetails, normalizeArchivePath(relativeRoot || '.'), fileFailureReason('Read directory', error))
      return
    }

    for (const entry of entries) {
      signal?.throwIfAborted()
      const relativePath = relativeRoot ? join(relativeRoot, entry) : entry
      const normalized = normalizeArchivePath(relativePath)
      const lower = normalized.toLowerCase()
      if (lower === 'vast-data.json') continue
      if (isNativeProfileArtifact(normalized)) continue
      if (isRetiredProductFilePath(normalized)) continue
      if (isUpdaterProfileBackup(relativePath)) {
        addSkippedFile(
          skippedFileDetails,
          normalized,
          'Updater profile backups are skipped to avoid including redundant copies of the Vast profile.'
        )
        continue
      }
      if (shouldSkipDataFile(relativePath) || lower.endsWith('.vastbackup')) {
        await collectSkippedLivePath(
          sourceRoot,
          relativePath,
          skippedFileDetails,
          shouldSkipDataFile(relativePath) ? 'Volatile browser/cache data is skipped.' : 'Existing backup archives are skipped.',
          signal
        )
        continue
      }

      const absolute = join(sourceRoot, relativePath)
      let info: Awaited<ReturnType<typeof lstat>>
      try {
        info = await withFileRetries(() => lstat(absolute))
      } catch (error) {
        addSkippedFile(skippedFileDetails, normalized, fileFailureReason('Inspect', error))
        continue
      }
      if (info.isSymbolicLink()) {
        addSkippedFile(skippedFileDetails, normalized, 'Symbolic links are not included in Vast backups.')
        continue
      }
      if (info.isDirectory()) {
        await visit(relativePath)
        continue
      }
      if (!info.isFile()) continue
      if (info.size > maxEntryBytes) {
        addSkippedFile(skippedFileDetails, normalized, `File is larger than the ${maxEntryBytes} byte backup entry limit.`)
        continue
      }
      await copyLiveFileToStaging({
        sourceRoot,
        stagingRoot,
        relativePath,
        skippedFileDetails,
        hooks,
        signal
      })
    }
  }

  await visit()
  return { skippedFileDetails }
}

async function collectStagedDataFiles(
  stagingRoot: string,
  skippedFileDetails: VastBackupSkippedFile[],
  hooks?: VastBackupFileOperationHooksForTests,
  signal?: AbortSignal
): Promise<string[]> {
  const includedFiles: string[] = []

  async function visit(relativeRoot = ''): Promise<void> {
    signal?.throwIfAborted()
    const directory = join(stagingRoot, relativeRoot)
    let entries: Dirent[]
    try {
      entries = await withFileRetries(() => readdir(directory, { withFileTypes: true }))
    } catch (error) {
      addSkippedFile(skippedFileDetails, relativeRoot, fileFailureReason('Read staged directory', error))
      return
    }
    for (const entry of entries) {
      signal?.throwIfAborted()
      const relativePath = join(relativeRoot, entry.name)
      if (entry.isDirectory()) {
        await visit(relativePath)
        continue
      }
      if (!entry.isFile()) continue
      const normalized = normalizeArchivePath(relativePath)
      try {
        const absolute = join(stagingRoot, relativePath)
        await withFileRetries(async () => {
          signal?.throwIfAborted()
          const file = await open(absolute, 'r')
          try {
            if ((await file.stat()).size > maxEntryBytes) throw new Error('File is larger than the backup entry limit.')
          } finally {
            await file.close()
          }
        }, (attempt) => hooks?.beforeRead?.(normalized, attempt))
        includedFiles.push(normalized)
      } catch (error) {
        signal?.throwIfAborted()
        if (isCriticalVastData(normalized)) throw new Error(criticalVastDataUnavailableMessage)
        addSkippedFile(skippedFileDetails, normalized, fileFailureReason('Read staged file', error))
      }
    }
  }

  await visit()
  return includedFiles.sort()
}

function backupReadme(manifest: VastBackupManifest): string {
  return [
    'Vast Backup',
    '',
    `Created: ${manifest.createdAt}`,
    `App version: ${manifest.appVersion}`,
    `Included files: ${manifest.includedFileCount}`,
    `Skipped files: ${manifest.skippedFileCount}`,
    `vast-data.json included: ${manifest.vastDataIncluded ? 'yes' : 'no'}`,
    '',
    'This archive contains Vast-owned local profile data. Website session data can be machine-bound by the operating system and may not transfer to another computer or OS account.',
    '',
    'Included sections:',
    ...manifest.includedSections.map((section) => `- ${section}`),
    '',
    'Skipped files:',
    ...(manifest.skippedFiles.length > 0
      ? manifest.skippedFiles.map((item) => `- ${item.path}: ${item.reason}`)
      : ['- None']),
    '',
    'Warnings:',
    ...manifest.warnings.map((warning) => `- ${warning}`),
    ''
  ].join('\n')
}

function shouldWarnForSkippedFile(item: VastBackupSkippedFile): boolean {
  return !item.reason.startsWith('Volatile browser/cache data is skipped.')
    && !item.reason.startsWith('Existing backup archives are skipped.')
    && !item.reason.startsWith('Updater profile backups are skipped')
}

function defaultWarnings(skippedFiles: VastBackupSkippedFile[]): string[] {
  const warnings = [
    'Website cookies and Chromium session storage may not transfer perfectly across computers or OS accounts.'
  ]
  const actionableSkipped = skippedFiles.filter(shouldWarnForSkippedFile)
  if (actionableSkipped.length > 0) {
    warnings.push(`${actionableSkipped.length} non-critical profile file${actionableSkipped.length === 1 ? '' : 's'} were skipped because they were locked, unavailable, or not safe to export.`)
  }
  return warnings
}

export function validateBackupManifest(manifest: unknown): { ok: true } | { ok: false; error: string } {
  if (!manifest || typeof manifest !== 'object') return { ok: false, error: 'Backup manifest is missing.' }
  const value = manifest as Partial<VastBackupManifest>
  if (value.product !== 'Vast') return { ok: false, error: 'Backup is not a Vast backup.' }
  if (value.exportFormatVersion !== VAST_BACKUP_FORMAT_VERSION) return { ok: false, error: 'Unsupported Vast backup format.' }
  if (!Array.isArray(value.includedSections) || !value.checksums || typeof value.checksums !== 'object') {
    return { ok: false, error: 'Backup manifest is incomplete.' }
  }
  const checksums = value.checksums as Record<string, VastBackupChecksum>
  const paths = Object.keys(checksums)
  if (!Number.isInteger(value.includedFileCount) || value.includedFileCount !== paths.length) {
    return { ok: false, error: 'Backup manifest file count does not match its checksums.' }
  }
  if (value.vastDataIncluded !== true || !checksums['data/vast-data.json']) {
    return { ok: false, error: 'Backup does not contain the required Vast data file.' }
  }
  for (const [path, checksum] of Object.entries(checksums)) {
    if (!path.startsWith('data/') || path === 'data/' || !checksum || typeof checksum !== 'object') {
      return { ok: false, error: `Backup manifest has an invalid checksum path: ${path}` }
    }
    if (!/^[a-f0-9]{64}$/i.test(checksum.sha256) || !Number.isInteger(checksum.sizeBytes) || checksum.sizeBytes < 0 || checksum.sizeBytes > maxEntryBytes) {
      return { ok: false, error: `Backup manifest has an invalid checksum: ${path}` }
    }
  }
  return { ok: true }
}

// The staging directory is an owned sibling of its destination. Promotion then
// works when the profile or export is on a different volume from the temp folder.
async function siblingStaging(destination: string): Promise<string> {
  const parent = dirname(resolve(destination))
  await mkdir(parent, { recursive: true })
  return mkdtemp(join(parent, '.vast-backup-'))
}

export async function createVastBackupArchive(options: CreateVastBackupOptions): Promise<CreateVastBackupReport> {
  const { signal } = options
  signal?.throwIfAborted()
  const stagingRoot = await mkdtemp(join(tmpdir(), 'vast-backup-stage-'))
  let outputRoot: string | undefined
  try {
    const { skippedFileDetails } = await stageDataRootForBackup(options.dataRoot, stagingRoot, options.fileOperationHooksForTests, signal)
    const includedFiles = await collectStagedDataFiles(stagingRoot, skippedFileDetails, options.fileOperationHooksForTests, signal)
    if (!includedFiles.includes('vast-data.json')) throw new Error(criticalVastDataUnavailableMessage)
    const sortedSkippedFileDetails = sortedSkippedFiles(skippedFileDetails)
    const skippedFiles = skippedFilePaths(sortedSkippedFileDetails)
    const excludedSections = [
      ...(sortedSkippedFileDetails.some((item) => item.reason.startsWith('Volatile browser/cache data is skipped.'))
        ? ['Volatile browser caches and updater scratch files'] : []),
      ...(sortedSkippedFileDetails.some((item) => item.reason.startsWith('Updater profile backups are skipped'))
        ? ['Redundant updater profile backups'] : []),
      ...(sortedSkippedFileDetails.some(shouldWarnForSkippedFile) ? ['Skipped locked, unavailable, or unsafe non-critical files'] : [])
    ]
    const manifest: VastBackupManifest = {
      product: 'Vast',
      appId: options.appId,
      exportFormatVersion: VAST_BACKUP_FORMAT_VERSION,
      appVersion: options.appVersion,
      platform: options.platform,
      createdAt: new Date().toISOString(),
      includedSections: [...new Set(includedFiles.map(sectionForPath))].sort(),
      excludedSections,
      includedFileCount: includedFiles.length,
      skippedFileCount: skippedFiles.length,
      skippedFiles: sortedSkippedFileDetails,
      vastDataIncluded: true,
      checksums: {},
      warnings: defaultWarnings(sortedSkippedFileDetails)
    }
    outputRoot = await siblingStaging(options.destinationPath)
    const archive = join(outputRoot, 'backup.vastbackup')
    await runBackupHelper({ action: 'pack', root: stagingRoot, archive, files: includedFiles }, options, (checksums) => {
      manifest.checksums = checksums as VastBackupManifest['checksums']
      const validation = validateBackupManifest(manifest)
      if (!validation.ok) throw new Error(validation.error)
      return { manifest: JSON.stringify(manifest, null, 2) + '\n', readme: backupReadme(manifest) }
    })
    signal?.throwIfAborted()
    options.onCommit?.()
    await rename(archive, options.destinationPath)
    return {
      ok: true,
      path: options.destinationPath,
      includedFiles,
      skippedFiles,
      includedFileCount: includedFiles.length,
      skippedFileCount: skippedFiles.length,
      skippedFileDetails: sortedSkippedFileDetails,
      vastDataIncluded: true,
      manifest
    }
  } finally {
    await Promise.all([cleanupStaging(stagingRoot), outputRoot && cleanupStaging(outputRoot)])
  }
}

async function cleanupStaging(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true, maxRetries: 3 }).catch((error) => {
    console.warn('[backup] Could not remove staging directory:', error)
  })
}

export async function listZipEntries(archivePath: string): Promise<string[]> {
  const result = await runBackupHelper<{ files: string[] }>({ action: 'list', archive: resolve(archivePath) }, {})
  return result.files.sort()
}

export async function extractVastBackupArchive(
  archivePath: string,
  destinationRoot: string,
  options: ExtractVastBackupOptions = {}
): Promise<{ manifest: VastBackupManifest; extractedFiles: string[] }> {
  options.signal?.throwIfAborted()
  const destination = resolve(destinationRoot)
  const operationRoot = await siblingStaging(destination)
  const staging = join(operationRoot, 'incoming')
  const previous = join(operationRoot, 'previous')
  let keepForRecovery = false
  try {
    await mkdir(staging)
    const extracted = await runBackupHelper<{ manifest: VastBackupManifest; extractedFiles: string[] }>(
      { action: 'extract', archive: resolve(archivePath), staging }, options
    )
    await options.beforeActivateForTests?.()
    options.signal?.throwIfAborted()
    options.onCommit?.()
    // Keep the prior tree until the replacement rename succeeds. Never remove
    // the prior tree if rollback itself fails.
    let movedPrevious = false
    try {
      await lstat(destination)
      await rename(destination, previous)
      movedPrevious = true
    } catch (error) {
      if (fileErrorCode(error) !== 'ENOENT') throw error
    }
    try {
      await rename(staging, destination)
    } catch (error) {
      if (movedPrevious) {
        try {
          await rename(previous, destination)
        } catch (rollbackError) {
          keepForRecovery = true
          throw new AggregateError([error, rollbackError], 'Could not activate the backup. Previous data is available at ' + previous)
        }
      }
      throw error
    }
    return { manifest: extracted.manifest, extractedFiles: extracted.extractedFiles.sort() }
  } finally {
    if (!keepForRecovery) await cleanupStaging(operationRoot)
  }
}
