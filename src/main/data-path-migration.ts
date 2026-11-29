import { app, dialog, type BrowserWindow } from 'electron/main'
import { join } from 'node:path'
import { lstat } from 'node:fs/promises'
import type { BackupOperationProgress, MigrationReport } from '../shared/types'
import type { ArchiveOptions } from './backup-helper'
import { getDataPathInfo, stableDataPathConfigRoot, vastDataPath } from './data-path'
import { copyDataRootForMigration, validateDataRootCandidate, writeConfiguredDataRoot } from './data-path-utils'
import { createVastBackupArchive, extractVastBackupArchive } from './vast-backup'
import { checkpointProfileCompatibility } from './storage'
import { profileDatabaseDirectory } from '../shared/profile-files'

function releaseAppVersion(): string {
  try {
    return app.getVersion()
  } catch {
    return 'unknown'
  }
}

function timestampSlug(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

interface BackupOperation {
  archive(phase: 'exporting' | 'restoring', finalStep?: boolean): ArchiveOptions
  finalizing(): void
}

let activeBackup: { owner: Electron.WebContents; cancel: () => boolean } | undefined

export function cancelFullBackup(window: BrowserWindow): boolean {
  return activeBackup?.owner === window.webContents && activeBackup.cancel()
}

async function withBackupOperation(
  window: BrowserWindow,
  run: (operation: BackupOperation) => Promise<MigrationReport>
): Promise<MigrationReport> {
  if (activeBackup) return { ok: false, error: 'Another Vast backup or data migration is in progress.' }
  const owner = window.webContents
  const controller = new AbortController()
  let cancellable = true
  const cancel = (): boolean => {
    if (!cancellable || controller.signal.aborted) return false
    controller.abort(new Error('Backup operation cancelled.'))
    return true
  }
  const send = (progress: BackupOperationProgress): void => {
    if (!owner.isDestroyed()) owner.send('vast:storage:backup-progress', progress)
  }
  const finalizing = (): void => {
    controller.signal.throwIfAborted()
    cancellable = false
    send({ phase: 'finalizing', processedBytes: 0, totalBytes: 0 })
  }
  activeBackup = { owner, cancel }
  owner.once('destroyed', cancel)
  try {
    return await run({
      archive: (phase, finalStep = false) => {
        controller.signal.throwIfAborted()
        send({ phase: 'preparing', processedBytes: 0, totalBytes: 0 })
        return {
          signal: controller.signal,
          helperDirectory: app.isPackaged
            ? join(process.resourcesPath, 'vast-backup')
            : join(app.getAppPath(), '.vast-build', 'vast-backup', process.platform + '-' + process.arch),
          onProgress: (progress) => send({ phase, ...progress }),
          onCommit: finalStep ? finalizing : undefined
        }
      },
      finalizing
    })
  } finally {
    owner.removeListener('destroyed', cancel)
    activeBackup = undefined
  }
}

async function createMigrationBackup(kind: 'pre-import' | 'pre-data-dir-change', operation: BackupOperation): Promise<string> {
  const options = operation.archive('exporting')
  await checkpointProfileCompatibility()
  const destination = join(stableDataPathConfigRoot(), 'migration-backups', `${kind}-${timestampSlug()}.vastbackup`)
  await createVastBackupArchive({
    dataRoot: vastDataPath(),
    destinationPath: destination,
    appVersion: releaseAppVersion(),
    appId: 'app.vast.browser',
    platform: process.platform,
    ...options
  })
  return destination
}

function relaunchWithNewDataPath(): void {
  app.relaunch()
  app.quit()
}

export async function chooseAndMigrateDataDirectory(mainWindow: BrowserWindow): Promise<MigrationReport> {
  return withBackupOperation(mainWindow, (operation) => migrateDataDirectory(mainWindow, operation))
}

async function migrateDataDirectory(mainWindow: BrowserWindow, operation: BackupOperation): Promise<MigrationReport> {
  const choice = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose Vast data directory',
    properties: ['openDirectory', 'createDirectory']
  })
  if (choice.canceled || !choice.filePaths[0]) return { ok: false, error: 'Data directory change cancelled.' }

  const info = await getDataPathInfo()
  const validation = await validateDataRootCandidate(choice.filePaths[0], {
    currentDataRoot: info.currentDataPath,
    defaultDataRoot: info.defaultDataPath,
    installRoot: info.appInstallPath
  })
  if (!validation.ok) return { ok: false, error: validation.error }
  const hasProfile = await lstat(join(validation.path, profileDatabaseDirectory)).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false
    throw error
  })
  if (hasProfile) return { ok: false, error: 'This directory already contains a Vast profile database. Choose a different directory.' }

  const confirmed = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Change Vast data directory',
    message: 'Move Vast data to the selected directory and restart?',
    detail: 'Vast will create a full backup first, copy the current profile, then switch to the new directory. The old data folder is left untouched.',
    buttons: ['Move data and restart', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  })
  if (confirmed.response !== 0) return { ok: false, error: 'Data directory change cancelled.' }

  const backupPath = await createMigrationBackup('pre-data-dir-change', operation)
  operation.finalizing()
  const copyReport = await copyDataRootForMigration(info.currentDataPath, validation.path)
  await checkpointProfileCompatibility(join(validation.path, 'vast-data.json'))
  await writeConfiguredDataRoot(stableDataPathConfigRoot(), validation.path)
  setTimeout(relaunchWithNewDataPath, 250)
  return {
    ok: true,
    dataPath: validation.path,
    backupPath,
    copiedFiles: copyReport.copiedFiles,
    skippedFiles: copyReport.skippedFiles,
    restartRequired: true,
    warnings: ['Vast is restarting into the selected data directory. The previous data folder was not deleted.']
  }
}

export async function exportFullVastData(mainWindow: BrowserWindow): Promise<MigrationReport> {
  return withBackupOperation(mainWindow, (operation) => exportBackup(mainWindow, operation))
}

async function exportBackup(mainWindow: BrowserWindow, operation: BackupOperation): Promise<MigrationReport> {
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Export all Vast data',
    defaultPath: `Vast-backup-${timestampSlug().slice(0, 10)}.vastbackup`,
    filters: [{ name: 'Vast Backup', extensions: ['vastbackup'] }]
  })
  if (result.canceled || !result.filePath) return { ok: false, error: 'Export cancelled.' }
  const options = operation.archive('exporting', true)
  await checkpointProfileCompatibility()
  const report = await createVastBackupArchive({
    dataRoot: vastDataPath(),
    destinationPath: result.filePath,
    appVersion: releaseAppVersion(),
    appId: 'app.vast.browser',
    platform: process.platform,
    ...options
  })
  return {
    ok: true,
    path: report.path,
    includedSections: report.manifest.includedSections,
    includedFileCount: report.includedFileCount,
    skippedFileCount: report.skippedFileCount,
    skippedFiles: report.skippedFiles,
    skippedFileDetails: report.skippedFileDetails,
    vastDataIncluded: report.vastDataIncluded,
    warnings: report.manifest.warnings
  }
}

export async function importFullVastData(mainWindow: BrowserWindow): Promise<MigrationReport> {
  return withBackupOperation(mainWindow, (operation) => importBackup(mainWindow, operation))
}

async function importBackup(mainWindow: BrowserWindow, operation: BackupOperation): Promise<MigrationReport> {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Import Vast data',
    properties: ['openFile'],
    filters: [{ name: 'Vast Backup', extensions: ['vastbackup'] }]
  })
  if (result.canceled || !result.filePaths[0]) return { ok: false, error: 'Import cancelled.' }

  const confirmed = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Import Vast data',
    message: 'Import this Vast backup and restart?',
    detail: 'Vast will back up the current profile first, extract the backup into a new data directory, and restart into it. Current data is not deleted.',
    buttons: ['Import and restart', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  })
  if (confirmed.response !== 0) return { ok: false, error: 'Import cancelled.' }

  const backupPath = await createMigrationBackup('pre-import', operation)
  const importRoot = join(stableDataPathConfigRoot(), 'imports', `import-${timestampSlug()}`)
  const extracted = await extractVastBackupArchive(result.filePaths[0], importRoot, operation.archive('restoring', true))
  const importedDataPath = join(importRoot, 'data')
  await writeConfiguredDataRoot(stableDataPathConfigRoot(), importedDataPath)
  setTimeout(relaunchWithNewDataPath, 250)
  return {
    ok: true,
    path: result.filePaths[0],
    dataPath: importedDataPath,
    backupPath,
    importedSections: extracted.manifest.includedSections,
    warnings: extracted.manifest.warnings,
    restartRequired: true
  }
}
