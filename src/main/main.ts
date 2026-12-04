import { initializeDownloads, configureDownloadsForSession } from './downloads'
import { applySpellcheckSettings } from './spellcheck'
import { hostResolverConfiguration } from '../shared/secure-dns'
import { localOpenTargetForPath } from './ipc/local-files'
import { LOCAL_FILE_SCHEME_PRIVILEGES } from './local-files'
import { BrowserWindow, app, dialog, ipcMain, nativeTheme, protocol, session, webContents } from 'electron/main'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createMainWindow } from './window'
import { applySpoofingToAllWebContents, checkpointBrowserSessionData, dispatchExtensionCompatibilityTabOpen, holdTabRequestsUntil, prepareBrowserSessionSecurity, setupTrackerBlocking, setupUserAgent } from './sessions'
import { closeProfileStorage, loadData } from './storage'
import { clearBrowsingDataOnExit, clearProfileBrowsingDataOnExit, clearWebsiteBrowsingDataOnExit, configureBrowsingData } from './browsing-data'
import type { BrowsingDataKind } from '../shared/browsing-data'
import { DEFAULT_DATA, DEFAULT_SETTINGS } from '../shared/constants'
import { matchesExtensionMatchPattern } from '../shared/extension-match-pattern'
import { isOpeningAnimationEnabled } from '../shared/opening-startup'
import { OPENING_PRESENTATION } from '../shared/opening-sequence'
import { createOpeningSplashWindow, type OpeningSplashController } from './opening-splash'
import { testWindowsInBackground } from './test-window-mode'
import { createPasswordManager } from './passwords/password-manager'
import type { BrowserSettings, DetachedTabPayload } from '../shared/types'
import { assertPublicDistributionGuards, getBuildMetadata } from './build-info'
import { setAppUserModelId, watchWindowShortcuts } from './electron-runtime'
import { configureVastCrashDumpPath, configureVastUserDataPath } from './data-path'
import { setupIpc } from './ipc'
import { ExternalNavigationRouter } from './windows/ExternalNavigationRouter'
import { windowRegistry } from './windows/WindowRegistry'
import { windowCloseCoordinator } from './windows/WindowCloseCoordinator'
import { cancelWindowsUpdateRestart, canUseWindowsUpdates, deferWindowsUpdateLaunch, prepareWindowsUpdateOnQuit, windowsUpdateRestartArguments } from './updater-startup'
import { recordDiagnosticsEvent } from './diagnostics-events'
import { flushPerformanceReport, markPerformance, registerPerformanceProbeIpc } from './performance-probe'
import { completeLegacyDefaultSessionMigration, prepareLegacyDefaultSessionMigration, type LegacySessionMigrationPlan } from './session-continuity'
import { settingsAllowedByRuntimeFeaturePolicy } from './runtime-feature-policy'
import { createVastRelayService } from './relay/runtime'
import type { ExtensionManager } from './extensions/extension-manager'
import { VAST_EXTENSION_SCHEME } from './extensions/extension-resource-protocol'
import { setupExtensionNetworkBridge } from './extensions/extension-network-bridge'
import { disposePdfResources } from './pdf-resources'
import { createAgentLifecycle } from './agent/lifecycle'
import { StartupHealthTracker, type StartupRecoveryInfo } from './startup-health'
import { cleanupStaleSnapshots } from './import/sqlite-snapshot'
import { configureChromeWebStoreNavigation } from '../shared/top-level-navigation-policy'
import { cwsNavigationGate, executableSha256 } from './cws-navigation-runtime'
import cwsNavigationApproval from '../../patches/cws-navigation-approval.json'

declare const __VAST_INCLUDE_INTERNAL_TEST_HARNESS__: boolean

// Set the stable product identity before resolving userData/sessionData.
app.setName('Vast')
configureVastUserDataPath()
configureVastCrashDumpPath()
protocol.registerSchemesAsPrivileged([
  { scheme: VAST_EXTENSION_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false, allowServiceWorkers: false } },
  { ...LOCAL_FILE_SCHEME_PRIVILEGES, privileges: { ...LOCAL_FILE_SCHEME_PRIVILEGES.privileges } }
])
markPerformance('main-module-ready')
registerPerformanceProbeIpc()

if (process.platform === 'win32' && getBuildMetadata().distributionChannel === 'direct') {
  // Groups windows under the Vast identity in the Windows taskbar.
  app.setAppUserModelId('app.vast.browser')
}

assertPublicDistributionGuards()

const launchDeferredForUpdate = deferWindowsUpdateLaunch(process.argv.slice(1))
const hasSingleInstanceLock = !launchDeferredForUpdate && app.requestSingleInstanceLock()
const startupHealth = new StartupHealthTracker(app.getPath('userData'))
configureBrowsingData({
  installedExtensionIds: () => extensionManager?.chromeExtensionIds() ?? [],
  recoveryRoot: startupHealth.recoveryRoot
})
const startupHealthBeginning: Promise<StartupRecoveryInfo> = hasSingleInstanceLock
  ? startupHealth.begin().catch((error) => {
      console.warn('[startup-health] Could not write the startup marker:', error)
      return { safeStartup: false, consecutiveFailedStartups: 0 }
    })
  : Promise.resolve({ safeStartup: false, consecutiveFailedStartups: 0 })
const pendingExternalArguments: string[][] = []
const pendingExternalUrls: string[] = []
const pendingExternalFiles: string[] = []
const launchesDuringShutdown: string[][] = []
let externalNavigationRouter: ExternalNavigationRouter | undefined
let legacySessionMigration: LegacySessionMigrationPlan | undefined
// Set once startup has revealed the browser. Opening Vast again then brings
// its window forward, even one a hidden launch left invisible.
let revealExistingWindow: (() => void) | undefined

windowCloseCoordinator.onCancelled = cancelWindowsUpdateRestart

if (launchDeferredForUpdate) {
  app.exit(0)
} else if (!hasSingleInstanceLock) {
  app.quit()
} else {
  try {
    legacySessionMigration = prepareLegacyDefaultSessionMigration()
  } catch (error) {
    console.warn('[session-continuity] Could not stage legacy browser session migration:', error)
  }
  app.on('second-instance', (_event, commandLine) => {
    revealExistingWindow?.()
    if (shutdownCleanupStarted && windowRegistry.vastWindows().length === 0 && canUseWindowsUpdates()) {
      launchesDuringShutdown.push(commandLine.slice(1))
      return
    }
    if (externalNavigationRouter) externalNavigationRouter.acceptArguments(commandLine)
    else pendingExternalArguments.push([...commandLine])
  })
  app.on('open-url', (event, url) => {
    event.preventDefault()
    if (externalNavigationRouter) externalNavigationRouter.acceptUrl(url)
    else pendingExternalUrls.push(url)
  })
  app.on('open-file', (event, path) => {
    event.preventDefault()
    if (externalNavigationRouter) externalNavigationRouter.acceptFile(path)
    else pendingExternalFiles.push(path)
  })
}

/** Secure DNS through Chromium's built-in resolver (Chrome's "Use secure DNS"). */
function applySecureDns(settings: typeof currentSettings): void {
  try {
    app.configureHostResolver(hostResolverConfiguration(settings.security.secureDns, settings.security.secureDnsCustomTemplate))
  } catch (error) {
    console.warn('[secure-dns] Could not configure the host resolver:', error instanceof Error ? error.message : String(error))
  }
}

const buildMetadata = getBuildMetadata()
// Test windows that run off-screen must keep rendering: Windows would report
// them as occluded and Chromium would stop drawing.
if (testWindowsInBackground()) app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
if (buildMetadata.performanceGpu && !buildMetadata.safeGpu) {
  app.commandLine.appendSwitch('ignore-gpu-blocklist')
  app.commandLine.appendSwitch('enable-gpu-rasterization')
  app.commandLine.appendSwitch('enable-zero-copy')
  app.commandLine.appendSwitch('enable-features', 'CanvasOopRasterization')
}

let currentSettings = DEFAULT_SETTINGS
let relayService: ReturnType<typeof createVastRelayService> | undefined
let extensionManager: ExtensionManager | undefined
let extensionUpdateStartupTimer: NodeJS.Timeout | undefined
let extensionUpdateInterval: NodeJS.Timeout | undefined
const EXTENSION_UPDATE_INTERVAL_MS = 18 * 60 * 60_000
const EXTENSION_UPDATE_RETRY_MS = 3 * 60 * 60_000
let startupStableTimer: NodeJS.Timeout | undefined
// Set when the previous run ended without Clear on exit (crash, kill).
let clearOnExitAfterCrash: readonly BrowsingDataKind[] | undefined
const gpuCrashTimes: number[] = []
let shutdownCleanupStarted = false
let shutdownCleanupComplete = false

app.on('will-quit', disposePdfResources)

app.on('child-process-gone', (_event, details) => {
  const now = Date.now()
  if (details.type === 'GPU') {
    gpuCrashTimes.push(now)
    while (gpuCrashTimes[0] && gpuCrashTimes[0] < now - 5 * 60_000) gpuCrashTimes.shift()
  }
  void recordDiagnosticsEvent(details.type === 'GPU' ? 'gpu' : 'child', 'child-process-gone', {
    type: details.type,
    reason: details.reason,
    exitCode: details.exitCode,
    serviceName: details.serviceName ?? '',
    repeatedGpuCrashes: details.type === 'GPU' ? gpuCrashTimes.length : 0
  })
  if (details.type === 'GPU' && gpuCrashTimes.length >= 3) {
    for (const window of windowRegistry.vastWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send('vast:runtime-warning', {
          kind: 'gpu-crashes',
          message: 'Vast detected repeated graphics-process crashes. Restart with Safe GPU mode if rendering remains unstable.'
        })
      }
    }
  }
})

function nativeThemeSource(settings: BrowserSettings): 'dark' | 'light' | 'system' {
  if (settings.theme === 'system') return 'system'
  return settings.theme === 'light' ? 'light' : 'dark'
}

function websiteDarkModeEnabled(settings: BrowserSettings): boolean {
  return settings.appearance.forceDarkModeWebsites === true
}

function titleBarUsesDark(settings: BrowserSettings): boolean {
  if (settings.theme === 'system') return nativeTheme.shouldUseDarkColors
  return settings.theme !== 'light'
}

function runtimeSettings(settings: BrowserSettings): BrowserSettings {
  return settingsAllowedByRuntimeFeaturePolicy(settings)
}

function syncTitleBarOverlay(): void {
  if (process.platform !== 'linux') return
  const dark = titleBarUsesDark(currentSettings)
  for (const window of BrowserWindow.getAllWindows()) {
    try {
      window.setTitleBarOverlay({
        color: '#00000000',
        symbolColor: dark ? '#f3f5f8' : '#111827',
        height: 48
      })
    } catch {
      // Splash and auxiliary windows may not opt into titlebar overlays.
    }
  }
}

if (hasSingleInstanceLock) void app.whenReady().then(async () => {
  initializeDownloads(() => currentSettings)
  const startupRecovery = await startupHealthBeginning
  await cleanupStaleSnapshots(join(app.getPath('userData'), 'ImportStaging')).catch((error) => {
    console.warn('[browser-import] Could not clean prior SQLite snapshots:', (error as NodeJS.ErrnoException).code ?? 'CLEANUP_FAILED')
  })
  markPerformance('app-ready')
  if (getBuildMetadata().distributionChannel === 'direct') setAppUserModelId('app.vast.browser')
  app.on('browser-window-created', (_, window) => {
    watchWindowShortcuts(window)
  })
  app.on('browser-window-focus', () => relayService?.refreshPresentationTarget())

  const [storageResult] = await Promise.allSettled([loadData()])
  let startupData = DEFAULT_DATA
  if (storageResult.status === 'fulfilled') {
    const data = storageResult.value
    startupData = data
    if (startupRecovery.safeStartup) {
      await startupHealth.preserveRecoverySnapshot(data).catch((error) => {
        console.warn('[startup-health] Could not preserve the recovery session snapshot:', error)
      })
    }
    // Clear on exit did not run if Vast crashed or was killed: do it now,
    // before any window can read the lists back.
    if (startupRecovery.previousExitClean === false && data.settings.privacy.clearOnExit.length > 0) {
      clearOnExitAfterCrash = data.settings.privacy.clearOnExit
      await clearProfileBrowsingDataOnExit(clearOnExitAfterCrash).then(async () => {
        startupData = await loadData()
      }).catch((error) => console.warn('[browsing-data] Could not clear browsing data left by an unclean exit:', error))
    }
    currentSettings = data.settings
    nativeTheme.themeSource = nativeThemeSource(data.settings)
    markPerformance('startup-storage-loaded')
  } else {
    console.warn('[main] Failed to load settings before startup:', storageResult.reason)
  }
  markPerformance('startup-settings-ready')

  applySecureDns(currentSettings)
  setupTrackerBlocking(() => currentSettings)
  setupUserAgent(() => runtimeSettings(currentSettings))
  prepareBrowserSessionSecurity(() => currentSettings)
  applySpoofingToAllWebContents(runtimeSettings(currentSettings))
  markPerformance('startup-session-security-ready')
  if (legacySessionMigration) {
    try {
      await completeLegacyDefaultSessionMigration(legacySessionMigration)
    } catch (error) {
      console.warn('[session-continuity] Could not complete legacy browser session migration:', error)
    }
  }
  const [{ ExtensionManager }, { ExtensionCompatibilityRuntime, extensionCompatibilityGate, readPackagedCompatibilityEvidence }, { default: compatibilityManifest }, { extensionHubOrigin }] = await Promise.all([
    import('./extensions/extension-manager'),
    import('./extensions/extension-compatibility-runtime'),
    import('../../patches/extension-compatibility-runtime.json'),
    import('./extensions/extension-hub-config')
  ])
  setupExtensionNetworkBridge()
  const extensionCompatibilityPartitions = new WeakMap<import('electron/main').Session, string>()
  const packagedCompatibilityEvidence = app.isPackaged
    ? readPackagedCompatibilityEvidence({ appPath: app.getAppPath(), executablePath: process.execPath })
    : {}
  if (packagedCompatibilityEvidence.error) {
    console.warn(`[extensions:compatibility] ${packagedCompatibilityEvidence.error}`)
  }
  const compatibilityGate = extensionCompatibilityGate({
    isPackaged: app.isPackaged,
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron,
    executablePath: process.execPath,
    env: process.env,
    approvedRuntime: compatibilityManifest,
    packagedEvidence: packagedCompatibilityEvidence.evidence
  })
  // Only a development run hashes its executable; see cwsNavigationGate.
  const cwsNavigationCandidate = compatibilityGate.enabled && !app.isPackaged
  const cwsNavigationEnabled = cwsNavigationGate({
    isPackaged: app.isPackaged,
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    executablePath: process.execPath,
    binarySha256: cwsNavigationCandidate ? await executableSha256(process.execPath).catch(() => '') : '',
    compatibilityEnabled: compatibilityGate.enabled,
    approvedRuntime: { ...compatibilityManifest, cws: cwsNavigationApproval },
    env: process.env
  })
  configureChromeWebStoreNavigation(cwsNavigationEnabled)
  console.info(`[cws:navigation] ${cwsNavigationEnabled ? 'enabled for verified runtime' : 'guarded'}`)
  const compatibilityRuntime = new ExtensionCompatibilityRuntime({
    gate: compatibilityGate,
    focusedWindow: () => windowRegistry.focusedVastWindow(),
    windowById: (id) => windowRegistry.vastWindows().find((window) => window.id === id),
    dispatchTabOpen: (window, request) => dispatchExtensionCompatibilityTabOpen(window, request),
    dispatchTabCommand: (window, command) => {
      if (!window.webContents.isDestroyed()) window.webContents.send('vast:extension-compat:tab-command', command)
    },
    dispatchPopupOpen: (window, extensionId) => {
      if (window.webContents.isDestroyed() || !windowRegistry.isRendererReady(window)) return false
      window.webContents.send('vast:extensions:open-popup', extensionId)
      return true
    },
    getGrantedPermissions: (extension) => extensionManager?.getChromePermissionGrants(extension) ?? { permissions: [], origins: [] },
    persistGrantedPermissions: (extension, permissions) => extensionManager?.addChromePermissionGrants(extension, permissions) ?? Promise.resolve(false),
    removeGrantedPermissions: (extension, permissions) => extensionManager?.removeChromePermissionGrants(extension, permissions) ?? Promise.resolve(false),
    privacyStatePathForSession: (targetSession) => {
      const partition = extensionCompatibilityPartitions.get(targetSession)
      if (!partition) throw new Error('Extension compatibility session partition is unavailable.')
      return join(
        app.getPath('userData'),
        'extension-compatibility',
        'privacy',
        `${createHash('sha256').update(partition).digest('hex')}.json`
      )
    },
    requestPermissionApproval: async (extension, request) => {
      const requested = [
        ...(request.permissions ?? []).map((permission) => `Chrome API: ${permission}`),
        ...(request.origins ?? []).map((origin) => `Website access: ${origin}`)
      ]
      if (requested.length === 0) return false
      const options = {
        type: 'question' as const,
        title: 'Extension permission request',
        message: `${extension.name} requests additional access`,
        detail: requested.join('\n'),
        buttons: ['Allow', 'Block'],
        defaultId: 1,
        cancelId: 1,
        noLink: true
      }
      const parent = windowRegistry.focusedVastWindow()
      const result = parent && !parent.isDestroyed()
        ? await dialog.showMessageBox(parent, options)
        : await dialog.showMessageBox(options)
      return result.response === 0
    },
    allowTestPermissionGrant: process.env.VAST_EXTENSION_COMPATIBILITY_AUTO_GRANT_PERMISSIONS === '1'
  })
  console.info(`[extensions:compatibility] ${compatibilityRuntime.enabled ? 'enabled' : 'disabled'}: ${compatibilityRuntime.reason}`)
  extensionManager = new ExtensionManager({
    userDataRoot: app.getPath('userData'),
    hubOrigin: extensionHubOrigin(app.isPackaged),
    appVersion: app.getVersion(),
    sessionProvider: (partition) => {
      const target = session.fromPartition(partition)
      extensionCompatibilityPartitions.set(target, partition)
      configureDownloadsForSession(target, partition)
      return target
    },
    nativeSurfacePreloadPath: join(app.getAppPath(), 'out', 'preload', 'extension-host.js'),
    compatibilityRuntime,
    reloadMatchingTabs: (patterns) => {
      for (const contents of webContents.getAllWebContents()) {
        if (contents.isDestroyed() || contents.getType() !== 'webview') continue
        const url = contents.getURL()
        if (patterns.some((pattern) => matchesExtensionMatchPattern(url, pattern))) contents.reload()
      }
    },
    onChanged: () => windowRegistry.broadcast('vast:extensions:changed'),
    onContributionsChanged: (snapshot) => windowRegistry.broadcast('vast:extensions:contributions-changed', snapshot)
  })
  // Restored in the background so the window opens right away; web requests
  // from tabs wait for it, so no page loads without its extensions. Extension
  // calls made meanwhile queue behind it in the manager.
  const extensionsRestored = extensionManager.initialize(startupData.workspaces)
    .catch((error) => console.warn('[extensions] Could not initialize the extension registry:', error))
    .finally(() => markPerformance('startup-extensions-initialized'))
  // After a crash, website data is cleared once extensions are known (their
  // storage is kept) and before any tab may load.
  const tabRequestsReady = clearOnExitAfterCrash
    ? extensionsRestored.then(() => clearWebsiteBrowsingDataOnExit(clearOnExitAfterCrash))
      .catch((error) => console.warn('[browsing-data] Could not clear website data left by an unclean exit:', error))
    : extensionsRestored
  holdTabRequestsUntil(tabRequestsReady)

  let persistedWorkspaces = startupData.workspaces
  let agentLifecycle: ReturnType<typeof createAgentLifecycle>
  const onDataSaved = (data: Awaited<ReturnType<typeof loadData>>): void => {
    const previousSettings = currentSettings
    currentSettings = data.settings
    if (previousSettings.labs.agenticUse && !currentSettings.labs.agenticUse) agentLifecycle.shutdown()
    if (previousSettings !== data.settings) nativeTheme.themeSource = nativeThemeSource(data.settings)
    if (previousSettings !== data.settings && JSON.stringify(runtimeSettings(previousSettings).spoofing) !== JSON.stringify(runtimeSettings(data.settings).spoofing)) {
      applySpoofingToAllWebContents(runtimeSettings(data.settings), true)
    }
    if (websiteDarkModeEnabled(previousSettings) !== websiteDarkModeEnabled(data.settings)) {
      windowRegistry.broadcast('vast:website-dark-mode-changed', websiteDarkModeEnabled(data.settings))
    }
    if (previousSettings.theme !== data.settings.theme) syncTitleBarOverlay()
    if (previousSettings.security.secureDns !== data.settings.security.secureDns || previousSettings.security.secureDnsCustomTemplate !== data.settings.security.secureDnsCustomTemplate) {
      applySecureDns(data.settings)
    }
    if (previousSettings.advanced.spellcheck !== data.settings.advanced.spellcheck || previousSettings.advanced.spellcheckLanguages.join(',') !== data.settings.advanced.spellcheckLanguages.join(',')) {
      applySpellcheckSettings(data.settings)
    }
    if (persistedWorkspaces !== data.workspaces) {
      persistedWorkspaces = data.workspaces
      void extensionManager?.syncWorkspaces(data.workspaces).catch((error) => {
        console.warn('[extensions] Could not synchronize workspace sessions:', error)
      })
    }
  }
  const openDetachedTabWindow = (detachedTab: DetachedTabPayload): void => {
    createMainWindow(onDataSaved, () => currentSettings, {
      kind: 'detached',
      detachedTab,
      extensionManager,
      onDetachTab: openDetachedTabWindow
    })
    syncTitleBarOverlay()
  }

  agentLifecycle = createAgentLifecycle(() => currentSettings, () =>
    watchExternalNavigation(createMainWindow(onDataSaved, () => currentSettings, {
      kind: 'normal', extensionManager, onDetachTab: openDetachedTabWindow
    })))
  app.once('before-quit', agentLifecycle.shutdown)
  relayService = createVastRelayService(() => currentSettings)
  const passwordManager = createPasswordManager({ settings: () => currentSettings })
  setupIpc({
    passwordManager,
    registerAgentIpc: agentLifecycle.register,
    onDataSaved,
    onDetachTab: openDetachedTabWindow,
    relayService,
    extensionManager,
    storageDataForRenderer: (data) => startupHealth.dataForRenderer(data),
    prepareStorageSave: (current, incoming) => startupHealth.preserveStoredSession(current, incoming)
  })
  markPerformance('startup-ipc-ready')

  const watchExternalNavigation = (window: BrowserWindow): BrowserWindow => {
    window.webContents.on('did-finish-load', () => externalNavigationRouter?.rendererReady(window))
    return window
  }
  agentLifecycle.initialize()
  externalNavigationRouter = new ExternalNavigationRouter(
    windowRegistry,
    () => watchExternalNavigation(
      createMainWindow(onDataSaved, () => currentSettings, {
        kind: 'normal',
        extensionManager,
        onDetachTab: openDetachedTabWindow
      })
    ),
    async (webContentsId, path) => (await localOpenTargetForPath(webContentsId, path)).url
  )
  const openingEnabled = isOpeningAnimationEnabled(currentSettings) && !testWindowsInBackground()
  // Parallel startup: the splash window appears immediately while the real primary
  // browser window is constructed hidden at its final bounds and initializes in the
  // background. The browser is revealed only when BOTH the opening animation has
  // finished AND the renderer reports a hydrated, usable UI (vast:renderer-ui-ready).
  let openingAnimationComplete = !openingEnabled
  let primaryBrowserReady = !openingEnabled
  let primaryRevealed = !openingEnabled
  let openingEmergencyTimer: NodeJS.Timeout | undefined
  let openingSplash: OpeningSplashController | undefined

  const revealPrimaryBrowser = (): void => {
    if (primaryRevealed || mainWindow.isDestroyed()) return
    if (!openingAnimationComplete || !primaryBrowserReady) return
    primaryRevealed = true
    if (openingEmergencyTimer) clearTimeout(openingEmergencyTimer)
    mainWindow.show()
    mainWindow.focus()
    markPerformance('primary-browser-revealed', { windowId: mainWindow.id })
    openingSplash?.beginExit(() => markPerformance('opening-splash-destroyed', { windowId: mainWindow.id }))
  }
  const markPrimaryBrowserReady = (): void => {
    if (primaryBrowserReady) return
    primaryBrowserReady = true
    markPerformance('primary-ui-ready')
    revealPrimaryBrowser()
  }
  const markOpeningAnimationComplete = (): void => {
    if (openingAnimationComplete) return
    openingAnimationComplete = true
    markPerformance('opening-animation-complete')
    revealPrimaryBrowser()
  }

  if (openingEnabled) {
    openingSplash = createOpeningSplashWindow({
      platform: process.platform,
      cornerRadius: currentSettings.appearance.cornerRadius,
      soundVolume: currentSettings.openingAnimationSoundVolume,
      onAnimationComplete: markOpeningAnimationComplete,
      onClosed: revealPrimaryBrowser
    })
    openingEmergencyTimer = setTimeout(() => {
      void recordDiagnosticsEvent('window', 'opening-splash-emergency-reveal', {})
      markOpeningAnimationComplete()
      primaryBrowserReady = true
      revealPrimaryBrowser()
    }, OPENING_PRESENTATION.fallbackTimeoutMs)
    openingEmergencyTimer.unref()
  }
  ipcMain.on('vast:renderer-ui-ready', (event) => {
    if (mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return
    markPrimaryBrowserReady()
  })
  const mainWindow = watchExternalNavigation(createMainWindow(onDataSaved, () => currentSettings, {
    kind: 'primary',
    openingHandledBySplash: openingEnabled,
    showInitially: !openingEnabled,
    extensionManager,
    onDetachTab: openDetachedTabWindow
  }))
  markPerformance('primary-window-created')
  revealExistingWindow = () => {
    if (!primaryRevealed) return
    const window = windowRegistry.focusedVastWindow()
    if (!window || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }
  externalNavigationRouter.acceptArguments(process.argv)
  for (const args of pendingExternalArguments.splice(0)) externalNavigationRouter.acceptArguments(args)
  for (const url of pendingExternalUrls.splice(0)) externalNavigationRouter.acceptUrl(url)
  for (const path of pendingExternalFiles.splice(0)) externalNavigationRouter.acceptFile(path)
  syncTitleBarOverlay()
  mainWindow.webContents.once('did-finish-load', () => {
    startupStableTimer = setTimeout(() => {
      void startupHealth.markStable().catch((error) => console.warn('[startup-health] Could not mark startup as stable:', error))
    }, 10_000)
    startupStableTimer.unref()
    // Relay is intentionally started only after the primary browser shell is usable.
    // The service itself delays its first request and never blocks window creation.
    void relayService?.start()
    if (__VAST_INCLUDE_INTERNAL_TEST_HARNESS__ && process.env.VAST_INTERNAL_GOOGLE_AUTH_EMAIL_CHECK === '1' && process.env.VAST_TEST_USER_DATA_DIR) {
      void import('./google-auth-test-harness').then(({ startInternalGoogleAuthEmailCheck }) => {
        if (startInternalGoogleAuthEmailCheck()) console.info('[google-auth] Started isolated internal email-only check.')
      }).catch((error) => console.warn('[google-auth] Could not start internal email-only check:', error))
    }
    // Keep updater module parsing and update-service initialization outside the
    // critical path to the first usable browser shell.
    const updaterTimer = setTimeout(() => {
      void import('./updater').then(({ setupAutoUpdater }) => setupAutoUpdater()).catch((error) => {
        console.warn('[main] Failed to initialize updater:', error)
      })
    }, 2_000)
    updaterTimer.unref()
    app.once('quit', () => clearTimeout(updaterTimer))
    // Extension updates are due by wall-clock time, so a computer that slept
    // through the interval checks within the hour after waking. A check that
    // could not finish is retried sooner than a successful one.
    let nextExtensionUpdateCheckAt = 0
    const checkExtensionUpdatesIfDue = (): void => {
      if (!extensionManager || Date.now() < nextExtensionUpdateCheckAt) return
      nextExtensionUpdateCheckAt = Number.POSITIVE_INFINITY
      void extensionManager.checkForUpdates().then((extensions) => {
        const retry = extensions.some((extension) => extension.update.state === 'failed')
        nextExtensionUpdateCheckAt = Date.now() + (retry ? EXTENSION_UPDATE_RETRY_MS : EXTENSION_UPDATE_INTERVAL_MS)
      }, (error) => {
        nextExtensionUpdateCheckAt = Date.now() + EXTENSION_UPDATE_RETRY_MS
        console.warn('[extensions:update] Background update check failed:', error)
      })
    }
    extensionUpdateStartupTimer = setTimeout(() => {
      checkExtensionUpdatesIfDue()
      extensionUpdateInterval = setInterval(checkExtensionUpdatesIfDue, 60 * 60_000)
      extensionUpdateInterval.unref()
    }, 30_000)
    extensionUpdateStartupTimer.unref()
  })

  nativeTheme.on('updated', syncTitleBarOverlay)

  app.on('activate', () => {
    if (windowRegistry.vastWindows().length === 0) {
      watchExternalNavigation(createMainWindow(onDataSaved, () => currentSettings, { kind: 'normal', extensionManager, onDetachTab: openDetachedTabWindow }))
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', (event) => {
  if (startupStableTimer) clearTimeout(startupStableTimer)
  if (extensionUpdateStartupTimer) clearTimeout(extensionUpdateStartupTimer)
  if (extensionUpdateInterval) clearInterval(extensionUpdateInterval)
  relayService?.stop()
  if (shutdownCleanupComplete) return
  event.preventDefault()
  if (shutdownCleanupStarted) return
  shutdownCleanupStarted = true
  void (async () => {
    try {
      await import('./avidae').then(({ stopAvidae }) => stopAvidae()).catch((error) => {
        console.warn('[main] Failed to stop Video & Audio during shutdown:', error)
      })
      await extensionManager?.shutdown()
      await extensionManager?.flush()
      // Clear on exit runs in will-quit, after every window has flushed.
      // Cookies are still checkpointed here so a crash before then cannot
      // lose the sites a user stays signed in to.
      await checkpointBrowserSessionData()
    } catch (error) {
      console.warn('[main] Failed during shutdown cleanup:', error)
    } finally {
      await startupHealth.markCleanExit().catch((error) => {
        console.warn('[startup-health] Could not write the clean-exit marker:', error)
      })
      shutdownCleanupComplete = true
      app.quit()
    }
  })()
})

const CLEAR_ON_EXIT_TIMEOUT_MS = 20_000

/** Clear on exit; a stuck session must not keep Vast from quitting. */
async function runClearOnExit(): Promise<void> {
  let kinds: readonly BrowsingDataKind[] = []
  try {
    kinds = (await loadData()).settings.privacy.clearOnExit
  } catch (error) {
    console.warn('[browsing-data] Could not read Clear on exit settings during shutdown:', error)
    return
  }
  if (kinds.length === 0) return
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      clearBrowsingDataOnExit(kinds),
      new Promise<void>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), CLEAR_ON_EXIT_TIMEOUT_MS) })
    ])
  } catch (error) {
    // The next start sees an unclean exit and clears again.
    await startupHealth.markUncleanExit().catch(() => undefined)
    console.warn('[browsing-data] Clear on exit did not finish:', error)
  } finally {
    clearTimeout(timer)
  }
}

let profileShutdown: Promise<void> | undefined
let profileShutdownComplete = false
app.on('will-quit', (event) => {
  if (profileShutdownComplete) {
    flushPerformanceReport()
    return
  }
  event.preventDefault()
  profileShutdown ??= runClearOnExit().then(() => closeProfileStorage()).then(async () => {
    if (!hasSingleInstanceLock || !canUseWindowsUpdates()) return
    const update = await prepareWindowsUpdateOnQuit()
    const remaining = launchesDuringShutdown.filter(args => !deferWindowsUpdateLaunch(args))
    if (remaining.length || (update.restart && !update.accepted)) {
      app.relaunch({ args: [...windowsUpdateRestartArguments(), ...remaining.flat()] })
    }
  }).catch((error) => {
    console.warn('[storage] Failed to finish profile shutdown:', error)
  }).finally(() => {
    profileShutdownComplete = true
    app.quit()
  })
})
