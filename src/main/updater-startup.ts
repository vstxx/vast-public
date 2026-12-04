import { app } from 'electron/main'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { assertUpdateProfileOutsideInstall, findPreparedUpdate, pendingUpdatePath, stagePendingUpdate, updateCacheKey } from './updater-pending'
import { getBuildMetadata } from './build-info'
import { envFlag } from '../shared/build-metadata'
import { updaterDisabledReason } from '../shared/updater-policy'

let restartRequested = false
export function requestWindowsUpdateRestart(): void { restartRequested = true }
export function cancelWindowsUpdateRestart(): void { restartRequested = false }

export function canUseWindowsUpdates(): boolean {
  return process.platform === 'win32' && !updaterDisabledReason(app.isPackaged, getBuildMetadata()) &&
    !process.env.PORTABLE_EXECUTABLE_DIR && !process.env.PORTABLE_EXECUTABLE_FILE &&
    basename(app.getPath('exe')).toLowerCase() === 'vast.exe'
}

function cacheRoot(): string {
  return process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
}

function installLockPath(executable: string): string {
  return join(cacheRoot(), 'Vast', 'UpdateHandoff', updateCacheKey(executable, ''), 'install.lock')
}

function isInstalling(lockPath: string): boolean {
  try { readFileSync(lockPath); return false } catch (error) {
    // Sharing violation from the worker's FileShare.None handle.
    return (error as NodeJS.ErrnoException).code === 'EBUSY'
  }
}

function updaterHelper(): string {
  return join(process.resourcesPath, 'vast-updater', 'vast-updater.exe')
}

/**
 * Decodes the files a downloaded update changes into the installation's
 * staging folder at background priority, so installing on quit only swaps
 * files. Installing never depends on it: the helper prepares on demand.
 */
export function prepareWindowsUpdateInBackground(): void {
  if (!canUseWindowsUpdates()) return
  const executable = app.getPath('exe')
  const helper = updaterHelper()
  const lockPath = installLockPath(executable)
  if (!existsSync(helper) || !existsSync(join(dirname(executable), 'Uninstall Vast.exe')) || isInstalling(lockPath)) return
  try {
    mkdirSync(dirname(lockPath), { recursive: true })
    const child = spawn(helper, [
      'prepare', '--record', pendingUpdatePath(executable, app.getPath('userData')), '--install-dir', dirname(executable),
      '--log', join(dirname(lockPath), 'update.log')
    ], { windowsHide: true, detached: true, stdio: 'ignore', cwd: dirname(lockPath) })
    child.once('error', error => console.warn('[updater] Could not prepare the update in the background:', error))
    child.unref()
  } catch (error) {
    console.warn('[updater] Could not prepare the update in the background:', error)
  }
}

/** Leave the old executable promptly so it cannot block its own replacement. */
export function deferWindowsUpdateLaunch(args: readonly string[], cwd = process.cwd()): boolean {
  if (!canUseWindowsUpdates()) return false
  const lockPath = installLockPath(app.getPath('exe'))
  if (!isInstalling(lockPath)) return false
  const request = join(dirname(lockPath), 'launch-' + randomUUID() + '.json')
  try {
    writeFileSync(request + '.tmp', JSON.stringify({ args, cwd }), { flag: 'wx' })
    renameSync(request + '.tmp', request)
    if (!isInstalling(lockPath)) {
      // The worker has just unlocked. Whoever removes the request owns this launch.
      try { unlinkSync(request); return false } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
        throw error
      }
    }
    return true
  } catch (error) {
    console.warn('[updater] Could not queue launch during installation:', error)
    return false
  }
}

export async function readPreparedWindowsUpdate() {
  return findPreparedUpdate({
    executable: app.getPath('exe'), profile: app.getPath('userData'), cacheRoot: cacheRoot(), currentVersion: app.getVersion()
  })
}

export function windowsUpdateRestartArguments(): string[] {
  // Restore the saved session without replaying the URL/file that first opened it.
  return process.argv.slice(1).filter(arg => arg.startsWith('--') && arg !== '--vast-after-update')
}

/** Called after the renderer, Chromium and profile storage have closed cleanly. */
export async function prepareWindowsUpdateOnQuit(): Promise<{ accepted: boolean; restart: boolean }> {
  const restart = restartRequested
  restartRequested = false
  const unavailable = { accepted: false, restart }
  if (!canUseWindowsUpdates()) return unavailable
  const executable = app.getPath('exe')
  const profile = app.getPath('userData')
  const file = pendingUpdatePath(executable, profile)
  if (!existsSync(file) || !existsSync(join(dirname(executable), 'Uninstall Vast.exe'))) return unavailable
  let argsFile: string | undefined
  try {
    const record = await readPreparedWindowsUpdate()
    if (!record || !existsSync(record.installer)) return unavailable
    if (!restart && (!record.automatic || record.attempts >= 3 || !envFlag(process.env, 'VAST_UPDATE_AUTO_INSTALL', true))) return unavailable
    await assertUpdateProfileOutsideInstall(executable, profile)
    if (restart && record.attempts >= 3) await stagePendingUpdate(record, profile, true)
    const lockPath = installLockPath(executable)
    // The installed helper is replaced by the update, so run a copy.
    const helper = join(dirname(lockPath), 'vast-updater.exe')
    argsFile = join(dirname(lockPath), 'restart-' + randomUUID() + '.json')
    await mkdir(dirname(lockPath), { recursive: true })
    if (isInstalling(lockPath)) return unavailable
    await copyFile(updaterHelper(), helper)
    await writeFile(argsFile, JSON.stringify(windowsUpdateRestartArguments()), 'utf8')
    const processRef = spawn(helper, [
      'handoff', '--record', file, '--launch', executable, '--arguments', argsFile, '--lock', lockPath,
      '--parent', String(process.pid), ...(restart ? ['--restart'] : [])
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], cwd: dirname(lockPath) })
    await new Promise<void>((resolve, reject) => {
      let output = ''
      const finish = (error?: Error) => {
        clearTimeout(timeout)
        processRef.removeListener('error', onError)
        processRef.removeListener('exit', onExit)
        processRef.stdout.removeListener('data', onData)
        if (error) { processRef.kill(); reject(error) } else resolve()
      }
      const onError = (error: Error) => finish(error)
      const onExit = () => finish(new Error('The update helper exited before accepting the handoff.'))
      const onData = (chunk: Buffer) => {
        output = (output + chunk.toString('utf8')).slice(-1024)
        if (output.includes('VAST_UPDATE_READY')) finish()
      }
      const timeout = setTimeout(() => finish(new Error('The update helper did not accept the handoff in time.')), 10_000)
      processRef.once('error', onError)
      processRef.once('exit', onExit)
      processRef.stdout.on('data', onData)
    })
    processRef.stdout.destroy()
    processRef.unref()
    return { accepted: true, restart }
  } catch (error) {
    if (argsFile) await rm(argsFile, { force: true }).catch(() => undefined)
    console.warn('[updater] Prepared update could not be handed off:', error)
    return unavailable
  }
}
