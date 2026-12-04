import { app } from 'electron/main'
import { AppImageUpdater, autoUpdater as platformUpdater, NsisUpdater, type AppUpdater } from 'electron-updater'
import type { InstallOptions } from 'electron-updater/out/BaseUpdater'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { envFlag } from '../shared/build-metadata'
import { updaterDisabledReason } from '../shared/updater-policy'
import type { UpdaterDiagnostics, UpdaterEvent } from '../shared/types'
import { getBuildMetadata } from './build-info'
import { createUpdaterStateMachine, redactUpdaterError } from './updater-state'
import { windowRegistry } from './windows/WindowRegistry'
import { assertUpdateProfileOutsideInstall, pendingUpdatePath, stagePendingUpdate, updateCacheKey } from './updater-pending'
import { prepareWindowsUpdateInBackground, readPreparedWindowsUpdate, requestWindowsUpdateRestart } from './updater-startup'
import { appImageUpdateBlocker, replaceAppImageInPlace } from './appimage-update'

const updaterState = createUpdaterStateMachine()
let updater: AppUpdater | undefined
let initialized = false
let stopped = false
let timer: ReturnType<typeof setTimeout> | undefined
let checkPromise: Promise<void> | undefined
let failures = 0
let manualQuitHandlerAdded = false
let stagePromise: Promise<void> = Promise.resolve()
let diagnostics: UpdaterDiagnostics = {
  enabled: false,
  reason: 'Updater has not been initialized.',
  state: 'disabled',
  channel: getBuildMetadata().channel,
  autoDownload: false,
  autoInstallOnQuit: false
}

function emit(payload: UpdaterEvent): void {
  diagnostics = { ...diagnostics, lastEvent: payload }
  windowRegistry.broadcast('vast:updater', payload)
}

function scheduleCheck(delay: number): void {
  if (timer) clearTimeout(timer)
  if (stopped) return
  timer = setTimeout(() => { timer = undefined; void checkForUpdates() }, delay)
  timer.unref()
}

function failed(error: unknown): void {
  // An installer error must not leave the UI promising an update on next launch.
  const message = redactUpdaterError(error)
  if (updaterState.snapshot().state === 'error' && updaterState.snapshot().lastError === message) return
  updaterState.transition('error', { error: message })
  emit({ event: 'error', message })
  console.warn('[updater]', message)
}

// Use the public config-path API so each profile/install has its own native
// download cache, without replacing the library's transport or verification.
async function createWindowsUpdater(): Promise<NsisUpdater> {
  const installDirectory = dirname(app.getPath('exe'))
  await assertUpdateProfileOutsideInstall(app.getPath('exe'), app.getPath('userData'))
  const key = updateCacheKey(app.getPath('exe'), app.getPath('userData'))
  const source = await readFile(join(process.resourcesPath, 'app-update.yml'), 'utf8')
  const cacheName = 'vast-update-' + key
  const config = /^updaterCacheDirName:.*$/m.test(source)
    ? source.replace(/^updaterCacheDirName:.*$/m, 'updaterCacheDirName: ' + cacheName)
    : source.trimEnd() + '\nupdaterCacheDirName: ' + cacheName + '\n'
  const root = join(app.getPath('userData'), 'UpdateCache')
  const configPath = join(root, 'app-update-' + key + '.yml')
  await mkdir(root, { recursive: true })
  if (await readFile(configPath, 'utf8').catch(() => '') !== config) {
    await writeFile(configPath + '.tmp', config, 'utf8')
    await rename(configPath + '.tmp', configPath)
  }
  const result = new NsisUpdater()
  result.updateConfigPath = configPath
  result.installDirectory = installDirectory
  // Public 0.4.2 has a broken next-start installer handoff. Keep its latest.yml
  // feed frozen while fixed direct installs follow the separate stable-v2.yml.
  if (getBuildMetadata().channel === 'stable') result.channel = 'stable-v2'
  return result
}

// electron-updater's AppImage install deletes the running file and, when the
// file name carries a version, moves the update to a new name, which breaks
// desktop entries. Replace the file atomically at the same path instead, and
// do not run the new image: the next launch starts the new version.
function createLinuxUpdater(): AppImageUpdater {
  class VastAppImageUpdater extends AppImageUpdater {
    protected override doInstall(_options: InstallOptions): boolean {
      const installer = this.installerPath
      try {
        if (!process.env.APPIMAGE || !installer) throw new Error('The downloaded AppImage update is unavailable.')
        replaceAppImageInPlace(process.env.APPIMAGE, installer)
        return true
      } catch (error) {
        this.dispatchError(error instanceof Error ? error : new Error(String(error)))
        return false
      }
    }
  }
  return new VastAppImageUpdater()
}

export async function setupAutoUpdater(): Promise<void> {
  if (initialized) return
  initialized = true
  const metadata = getBuildMetadata()
  let reason = updaterDisabledReason(app.isPackaged, metadata)
  if (!reason && process.platform === 'win32') {
    if (process.env.PORTABLE_EXECUTABLE_DIR || process.env.PORTABLE_EXECUTABLE_FILE) {
      reason = 'Portable Vast must be updated with the portable release; an installed-browser update would change its installation and profile.'
    } else if (basename(app.getPath('exe')).toLowerCase() !== 'vast.exe') {
      reason = 'This executable was renamed. Use the standalone updater with an explicit installation path.'
    } else if (!existsSync(join(dirname(app.getPath('exe')), 'Uninstall Vast.exe'))) {
      reason = 'This is an unpacked Vast copy. Use the standalone updater with its explicit installation path.'
    }
  }
  if (!reason && process.platform === 'linux') reason = appImageUpdateBlocker(process.env.APPIMAGE)
  const windows = process.platform === 'win32'
  const autoDownload = envFlag(process.env, 'VAST_UPDATE_AUTO_DOWNLOAD', true)
  const autoInstallOnQuit = envFlag(process.env, 'VAST_UPDATE_AUTO_INSTALL', true)
  diagnostics = {
    enabled: !reason, reason: reason ?? 'Updates download in the background.',
    state: reason ? 'disabled' : 'checking', channel: metadata.channel, autoDownload,
    autoInstallOnQuit
  }
  if (reason) {
    updaterState.transition('disabled')
    emit({ event: 'disabled', message: reason })
    return
  }

  try {
    updater = process.platform === 'win32' ? await createWindowsUpdater() : process.platform === 'linux' ? createLinuxUpdater() : platformUpdater
  } catch (error) {
    diagnostics.enabled = false
    diagnostics.reason = 'Could not prepare the update cache.'
    failed(error)
    return
  }
  updater.autoDownload = autoDownload
  updater.autoInstallOnAppQuit = !windows && autoInstallOnQuit
  updater.autoRunAppAfterInstall = false
  updater.disableWebInstaller = true
  updater.allowPrerelease = metadata.channel !== 'stable'
  updater.allowDowngrade = false
  updaterState.transition('checking')

  updater.on('checking-for-update', () => {
    updaterState.transition('checking')
    emit({ event: 'checking' })
  })
  updater.on('update-available', (info) => {
    updaterState.transition('available', { version: info.version })
    emit({ event: 'update-available', version: info.version, autoDownload, autoInstallOnQuit })
  })
  updater.on('update-not-available', (info) => {
    updaterState.transition('up-to-date', { version: info.version })
    emit({ event: 'up-to-date', version: info.version })
  })
  updater.on('download-progress', (progress) => {
    updaterState.transition('downloading')
    const percent = Math.max(0, Math.min(100, Math.floor(progress.percent)))
    if (diagnostics.lastEvent?.event === 'downloading' && diagnostics.lastEvent.percent === percent) return
    emit({ event: 'downloading', percent })
  })
  const publishReady = (version: string, installOnQuit: boolean, message?: string): void => {
    diagnostics.autoInstallOnQuit = installOnQuit
    updaterState.transition('ready', { version })
    if (timer) clearTimeout(timer)
    timer = undefined
    emit({ event: 'ready', version, autoInstallOnQuit: installOnQuit, restartOnInstall: windows, message })
  }
  updater.on('update-downloaded', (info) => {
    if (stopped) return
    stagePromise = (async () => {
      let installOnQuit = autoInstallOnQuit
      if (windows) {
        const file = info.files.find(file => new URL(file.url, 'https://update.invalid/').pathname.endsWith('.exe'))
        if (!file?.sha512 || !info.downloadedFile) throw new Error('The update has no verified installer metadata.')
        const record = { version: info.version, executable: app.getPath('exe'), installer: info.downloadedFile, sha512: file.sha512, automatic: autoInstallOnQuit }
        const attempts = await stagePendingUpdate(record, app.getPath('userData'))
        installOnQuit = autoInstallOnQuit && attempts < 3
        if (attempts < 3) prepareWindowsUpdateInBackground()
      }
      publishReady(info.version, installOnQuit)
    })()
    void stagePromise.catch(failed)
  })
  updater.on('error', failed)
  updater.on('update-cancelled', () => {
    if (!stopped) failed(new Error('Update download was interrupted. Vast will retry automatically.'))
  })
  const stopChecking = (): void => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
  if (windows) app.once('will-quit', stopChecking)
  else app.once('quit', stopChecking)
  if (windows) {
    try {
      const prepared = await readPreparedWindowsUpdate()
      if (prepared && existsSync(prepared.installer)) {
        const file = pendingUpdatePath(app.getPath('exe'), app.getPath('userData'))
        const [previousError, deferred] = await Promise.all([
          readFile(file + '.error', 'utf8').catch(() => ''),
          readFile(file + '.deferred', 'utf8').catch(() => '')
        ])
        if (!previousError.trim()) {
          // Out of the startup path; a finished preparation is reused at once.
          if (prepared.attempts < 3) setTimeout(prepareWindowsUpdateInBackground, 20_000).unref()
          publishReady(prepared.version, autoInstallOnQuit && prepared.automatic && prepared.attempts < 3,
            deferred.trim() ? 'Installation was deferred. The downloaded update is ready to retry.' : undefined)
          return
        }
        failed(new Error('The previous update did not finish: ' + previousError.trim()))
      }
    } catch (error) {
      failed(error)
    }
  }
  // Main loads this module after 2 seconds; check after another 8, outside startup.
  scheduleCheck(8_000)
}

export function checkForUpdates(): Promise<void> {
  if (checkPromise) return checkPromise
  if (!updater || stopped || updaterState.snapshot().state === 'ready') return Promise.resolve()
  diagnostics = { ...diagnostics, lastCheckedAt: Date.now() }
  checkPromise = Promise.resolve().then(async () => {
    try {
      const result = await updater!.checkForUpdates()
      // checkForUpdates resolves before its background transfer; always observe both.
      await result?.downloadPromise
      await stagePromise
      failures = 0
    } catch (error) {
      failed(error)
      failures += 1
    } finally {
      checkPromise = undefined
      if (updaterState.snapshot().state !== 'ready') {
        // Retry offline/partial downloads without busy looping. Ready files stay cached.
        scheduleCheck(failures ? Math.min(60_000 * 2 ** Math.min(failures - 1, 4), 15 * 60_000) : 4 * 60 * 60_000)
      }
    }
  })
  return checkPromise
}

export async function applyUpdateNow(): Promise<void> {
  if (!diagnostics.enabled || !updater) throw new Error(diagnostics.reason)
  await stagePromise
  updaterState.assertInstallAllowed()
  if (process.platform === 'win32') {
    requestWindowsUpdateRestart()
    app.quit()
    return
  }
  // Do not launch an installer before WindowCloseCoordinator and main shutdown
  // have saved every window/session. The native updater installs on the quit event.
  // This also leaves cancel-close/retry-save in control of the user.
  updater.autoInstallOnAppQuit = true
  diagnostics = { ...diagnostics, autoInstallOnQuit: true }
  // If auto-install was opted out during download, its native quit hook is absent.
  // Register our own once-only hook in that case, after the normal shutdown barrier.
  if (!manualQuitHandlerAdded && !envFlag(process.env, 'VAST_UPDATE_AUTO_INSTALL', true)) {
    manualQuitHandlerAdded = true
    app.once('quit', () => updater?.quitAndInstall(true, false))
  }
  app.quit()
}

export function getUpdaterDiagnostics(): UpdaterDiagnostics {
  return { ...diagnostics, state: updaterState.snapshot().state, lastError: updaterState.snapshot().lastError }
}
