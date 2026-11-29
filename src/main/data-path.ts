import { shell } from 'electron/common'
import { app } from 'electron/main'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { DataPathInfo } from '../shared/types'
import {
  dataPathConfigFile,
  portableDataRootFromEnv,
  readConfiguredDataRoot,
  stableConfigRootFromEnv,
  storeDataRoot
} from './data-path-utils'
import { getBuildMetadata } from './build-info'

const productDataDirName = 'Vast'
const devDataDirName = 'Vast Dev'

function configuredRootSync(configRoot: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(dataPathConfigFile(configRoot), 'utf8')) as { customDataRoot?: unknown }
    return typeof parsed.customDataRoot === 'string' && parsed.customDataRoot.trim()
      ? resolve(parsed.customDataRoot)
      : undefined
  } catch {
    return undefined
  }
}

export function defaultVastDataRoot(): string {
  if (!app.isPackaged) {
    return process.env.VAST_TEST_USER_DATA_DIR || process.env.VAST_DEV_USER_DATA_DIR || join(app.getPath('appData'), devDataDirName)
  }
  const portableRoot = portableDataRootFromEnv()
  if (portableRoot) return portableRoot
  const metadata = getBuildMetadata()
  if (metadata.distributionChannel === 'microsoft-store') {
    return storeDataRoot(app.getPath('appData'), metadata.privateBuild)
  }
  return join(app.getPath('appData'), productDataDirName)
}

export function stableDataPathConfigRoot(): string {
  const portableRoot = portableDataRootFromEnv()
  if (portableRoot) return portableRoot
  const metadata = getBuildMetadata()
  if (app.isPackaged && metadata.distributionChannel === 'microsoft-store') {
    return storeDataRoot(app.getPath('appData'), metadata.privateBuild)
  }
  return stableConfigRootFromEnv()
}

function setVastProfileRoot(root: string): void {
  mkdirSync(root, { recursive: true })
  app.setPath('userData', root)
  // Keep Chromium cookies/storage pinned to the same stable root even if
  // Electron changes how sessionData follows a userData override.
  app.setPath('sessionData', root)
}

export function configureVastUserDataPath(): void {
  const envOverride = process.env.VAST_TEST_USER_DATA_DIR || process.env.VAST_DEV_USER_DATA_DIR
  if (envOverride) {
    setVastProfileRoot(envOverride)
    return
  }
  if (!app.isPackaged) {
    setVastProfileRoot(defaultVastDataRoot())
    return
  }
  const portableRoot = portableDataRootFromEnv()
  if (portableRoot) {
    setVastProfileRoot(portableRoot)
    return
  }
  const customRoot = configuredRootSync(stableDataPathConfigRoot())
  if (!customRoot) {
    setVastProfileRoot(defaultVastDataRoot())
    return
  }
  try {
    setVastProfileRoot(customRoot)
  } catch (error) {
    console.warn('[data-path] Ignoring configured custom data directory:', error)
    setVastProfileRoot(defaultVastDataRoot())
  }
}

export function configureVastCrashDumpPath(): string {
  const crashDumpPath = join(app.getPath('userData'), 'CrashDumps')
  mkdirSync(crashDumpPath, { recursive: true })
  app.setPath('crashDumps', crashDumpPath)
  return crashDumpPath
}

export function vastDataPath(): string {
  return app.getPath('userData')
}

export function dataFilePath(fileName: string): string {
  return join(vastDataPath(), fileName)
}

export async function getDataPathInfo(): Promise<DataPathInfo> {
  const configured = await readConfiguredDataRoot(stableDataPathConfigRoot())
  const current = vastDataPath()
  return {
    currentDataPath: current,
    defaultDataPath: defaultVastDataRoot(),
    stableConfigPath: dataPathConfigFile(stableDataPathConfigRoot()),
    customDataPathActive: Boolean(configured && resolve(configured) === resolve(current)),
    configuredCustomDataPath: configured,
    appInstallPath: app.isPackaged ? dirname(process.execPath) : process.cwd()
  }
}

export async function openCurrentDataFolder(): Promise<void> {
  const error = await shell.openPath(vastDataPath())
  if (error) throw new Error(error)
}
