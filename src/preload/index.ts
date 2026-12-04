import { contextBridge, ipcRenderer, webUtils } from 'electron/renderer'
import {
  parseOpeningHandledStartupFlag,
  parseOpeningHandledStartupSearch,
  parseOpeningStartupFlag,
  parseOpeningStartupSearch,
  parseOpeningStartupVolumeFlag,
  parseOpeningStartupVolumeSearch
} from '../shared/opening-startup'
import { DEFAULT_SETTINGS } from '../shared/constants'
import type { BrowserTabOpenRequest, DetachedTabPayload, DownloadItem, ExtensionCompatibilityTabCommand, PersistedData, VastApi } from '../shared/types'
import { TabOpenRequestBuffer } from './tab-open-request-buffer'

const openingAnimationEnabled = parseOpeningStartupSearch(window.location.search) || parseOpeningStartupFlag(process.argv)
const openingAnimationSoundVolume = parseOpeningStartupVolumeSearch(
  window.location.search,
  parseOpeningStartupVolumeFlag(process.argv, DEFAULT_SETTINGS.openingAnimationSoundVolume)
)
const openingAnimationHandledBySplash =
  parseOpeningHandledStartupSearch(window.location.search) || parseOpeningHandledStartupFlag(process.argv)
const guestPreloadUrl = process.argv.find((value) => value.startsWith('--vast-guest-preload='))?.slice('--vast-guest-preload='.length) ?? ''
const startupRadius = Number(process.argv.find((value) => value.startsWith('--vast-radius='))?.slice('--vast-radius='.length))
window.addEventListener('DOMContentLoaded', () => {
  const radius = Number.isFinite(startupRadius) ? Math.min(36, Math.max(6, startupRadius)) : DEFAULT_SETTINGS.appearance.cornerRadius
  document.documentElement.style.setProperty('--vast-radius-base', `${radius}px`)
}, { once: true })

const performanceProbeEnabled = process.argv.includes('--vast-performance-probe=1')

if (performanceProbeEnabled) {
  window.addEventListener('DOMContentLoaded', () => {
    ipcRenderer.send('vast:performance:mark', 'renderer-dom-ready')
    let shellMarked = false
    let pageProbeBound = false
    const observeShell = new MutationObserver(() => {
      if (!shellMarked && document.querySelector('.app-shell')) {
        shellMarked = true
        ipcRenderer.send('vast:performance:mark', 'browser-shell-interactive')
      }
      const webview = document.querySelector('webview')
      if (!pageProbeBound && webview) {
        pageProbeBound = true
        webview.addEventListener('did-start-loading', () => {
          ipcRenderer.send('vast:performance:mark', 'first-active-page-load-start')
        }, { once: true })
      }
      if (shellMarked && pageProbeBound) observeShell.disconnect()
    })
    observeShell.observe(document.documentElement, { childList: true, subtree: true })
  }, { once: true })
}

// Register before React or the context bridge initializes. Main can dispatch a
// target=_blank request as soon as a guest exists, so delaying this listener
// until onOpenTabRequest() would create a lossy startup race.
const tabOpenRequests = new TabOpenRequestBuffer(100)
ipcRenderer.on('vast:browser:open-tab', (_event, request: BrowserTabOpenRequest) => {
  tabOpenRequests.receive(request)
})

function subscribe<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => callback(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api = {
  agent: {
    onEnabled: (callback: Parameters<VastApi['agent']['onEnabled']>[0]) => subscribe('vast:agent:enabled', callback),
    onRequest: (callback: Parameters<VastApi['agent']['onRequest']>[0]) => subscribe('vast:agent:request', callback),
    onStatus: (callback: Parameters<VastApi['agent']['onStatus']>[0]) => subscribe('vast:agent:status-changed', callback),
    status: () => ipcRenderer.invoke('vast:agent:status'),
    ready: () => ipcRenderer.invoke('vast:agent:ready'),
    tabsClosed: (tabs: string[]) => ipcRenderer.invoke('vast:agent:tabs-closed', tabs),
    reply: (id, value, error) => ipcRenderer.invoke('vast:agent:reply', id, value, error),
    intervene: (id, action) => ipcRenderer.invoke('vast:agent:intervene', id, action),
    setEnabled: (enabled) => ipcRenderer.invoke('vast:agent:set-enabled', enabled)
  },
  storage: {
    load: () => ipcRenderer.invoke('vast:storage:load') as Promise<PersistedData>,
    loadStartup: () => ipcRenderer.invoke('vast:storage:startup'),
    loadDeferred: () => ipcRenderer.invoke('vast:storage:deferred'),
    commit: (change) => ipcRenderer.invoke('vast:storage:commit', change),
    setWorkspaceHistoryPolicy: (workspaceId, generation, policy) => ipcRenderer.invoke('vast:storage:set-workspace-history-policy', workspaceId, generation, policy),
    onWorkspaceHistoryPolicyChanged: (callback) => {
      const channel = 'vast:workspace-history-policy-changed'
      const listener = (_event: Electron.IpcRendererEvent, ...args: Parameters<typeof callback>): void => callback(...args)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },
    clearHistory: () => ipcRenderer.invoke('vast:storage:clear-history'),
    save: (data) => ipcRenderer.invoke('vast:storage:save', data) as Promise<{ ok: boolean; error?: string }>,
    flush: (data) => ipcRenderer.invoke('vast:storage:flush', data) as Promise<{ ok: boolean; error?: string }>,
    scrubHistoryBackups: () =>
      ipcRenderer.invoke('vast:storage:scrub-history-backups') as Promise<{ ok: boolean; scrubbed?: number; skipped?: number; error?: string }>,
    exportData: () =>
      ipcRenderer.invoke('vast:storage:export') as Promise<{ ok: boolean; path?: string; error?: string }>,
    importData: () =>
      ipcRenderer.invoke('vast:storage:import') as Promise<{
        ok: boolean
        data?: PersistedData
        error?: string
      }>,
    exportFullBackup: () => ipcRenderer.invoke('vast:storage:export-full'),
    importFullBackup: () => ipcRenderer.invoke('vast:storage:import-full'),
    cancelFullBackup: () => ipcRenderer.invoke('vast:storage:cancel-full-backup'),
    onBackupProgress: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, progress: Parameters<typeof callback>[0]): void => callback(progress)
      ipcRenderer.on('vast:storage:backup-progress', listener)
      return () => ipcRenderer.removeListener('vast:storage:backup-progress', listener)
    },
    onSitePermissionsChanged: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, permissions: Parameters<typeof callback>[0]): void => callback(permissions)
      ipcRenderer.on('vast:site-permissions-changed', listener)
      return () => ipcRenderer.removeListener('vast:site-permissions-changed', listener)
    }
  },
  dataPath: {
    info: () => ipcRenderer.invoke('vast:data-path:info'),
    openDataFolder: () => ipcRenderer.invoke('vast:data-path:open'),
    changeDataDirectory: () => ipcRenderer.invoke('vast:data-path:change')
  },
  newTabBackground: {
    get: () => ipcRenderer.invoke('vast:new-tab-background:get'),
    choose: () => ipcRenderer.invoke('vast:new-tab-background:choose')
  },
  visualProfiles: {
    list: () => ipcRenderer.invoke('vast:visual-profiles:list'),
    save: (name, values) => ipcRenderer.invoke('vast:visual-profiles:save', name, values),
    update: (id, values) => ipcRenderer.invoke('vast:visual-profiles:update', id, values),
    rename: (id, name) => ipcRenderer.invoke('vast:visual-profiles:rename', id, name),
    remove: (id) => ipcRenderer.invoke('vast:visual-profiles:remove', id),
    setApplied: (id) => ipcRenderer.invoke('vast:visual-profiles:set-applied', id),
    applyImage: (id) => ipcRenderer.invoke('vast:visual-profiles:apply-image', id),
    restoreImage: () => ipcRenderer.invoke('vast:visual-profiles:restore-image'),
    exportProfile: (id) => ipcRenderer.invoke('vast:visual-profiles:export', id),
    importProfile: () => ipcRenderer.invoke('vast:visual-profiles:import')
  },
  importer: {
    discover: () => ipcRenderer.invoke('vast:importer:discover'),
    prepare: (request) => ipcRenderer.invoke('vast:importer:prepare', request),
    preview: (token) => ipcRenderer.invoke('vast:importer:preview', token),
    commit: (request) => ipcRenderer.invoke('vast:importer:commit', request),
    status: () => ipcRenderer.invoke('vast:importer:status'),
    prepareExtension: (operationId, extensionId) => ipcRenderer.invoke('vast:importer:extension-prepare', operationId, extensionId),
    confirmExtension: (request) => ipcRenderer.invoke('vast:importer:extension-confirm', request),
    declineExtension: (operationId, extensionId) => ipcRenderer.invoke('vast:importer:extension-decline', operationId, extensionId),
    discard: (token) => ipcRenderer.invoke('vast:importer:discard', token)
  },
  extensions: {
    list: () => ipcRenderer.invoke('vast:extensions:list'),
    loadUnpacked: () => ipcRenderer.invoke('vast:extensions:load-unpacked'),
    installPackage: () => ipcRenderer.invoke('vast:extensions:install-package'),
    prepareHubInstall: (id) => ipcRenderer.invoke('vast:extensions:prepare-hub-install', id),
    prepareCwsInstall: (listingUrl) => ipcRenderer.invoke('vast:extensions:prepare-cws-install', listingUrl),
    prepareCwsCurrentTab: (webContentsId) => ipcRenderer.invoke('vast:extensions:prepare-cws-current-tab', webContentsId),
    confirmInstall: (token) => ipcRenderer.invoke('vast:extensions:confirm-install', token),
    cancelInstall: (token) => ipcRenderer.invoke('vast:extensions:cancel-install', token),
    catalog: (input) => ipcRenderer.invoke('vast:extensions:catalog', input),
    catalogDetails: (id) => ipcRenderer.invoke('vast:extensions:catalog-details', id),
    checkForUpdates: (id) => ipcRenderer.invoke('vast:extensions:check-updates', id),
    approveUpdate: (id) => ipcRenderer.invoke('vast:extensions:approve-update', id),
    enable: (id) => ipcRenderer.invoke('vast:extensions:enable', id),
    disable: (id) => ipcRenderer.invoke('vast:extensions:disable', id),
    reload: (id) => ipcRenderer.invoke('vast:extensions:reload', id),
    remove: (id) => ipcRenderer.invoke('vast:extensions:remove', id),
    approvePermissions: (id, permissions) => ipcRenderer.invoke('vast:extensions:approve-permissions', id, permissions),
    setPermission: (id, permission, granted) => ipcRenderer.invoke('vast:extensions:set-permission', id, permission, granted),
    contributions: () => ipcRenderer.invoke('vast:extensions:contributions'),
    prepareSurface: (id, kind, partition) => ipcRenderer.invoke('vast:extensions:prepare-surface', id, kind, partition),
    prepareSidebar: (key) => ipcRenderer.invoke('vast:extensions:prepare-sidebar', key),
    dispatchContribution: (key, context) => ipcRenderer.invoke('vast:extensions:dispatch-contribution', key, context),
    chromeContextMenu: (guestId) => ipcRenderer.invoke('vast:extensions:chrome-context-menu', guestId),
    clickChromeContextMenu: (guestId, token) => ipcRenderer.invoke('vast:extensions:chrome-context-menu-click', guestId, token),
    respondToUiRequest: (response) => ipcRenderer.invoke('vast:extensions:ui-response', response),
    reportTabEvent: (name, payload) => ipcRenderer.invoke('vast:extensions:tab-event', name, payload),
    onChanged: (callback) => {
      const listener = (): void => callback()
      ipcRenderer.on('vast:extensions:changed', listener)
      return () => ipcRenderer.removeListener('vast:extensions:changed', listener)
    },
    onOpenPopup: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, extensionId: unknown): void => {
        if (typeof extensionId === 'string') callback(extensionId)
      }
      ipcRenderer.on('vast:extensions:open-popup', listener)
      return () => ipcRenderer.removeListener('vast:extensions:open-popup', listener)
    },
    onContributionsChanged: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, snapshot: Parameters<typeof callback>[0]): void => callback(snapshot)
      ipcRenderer.on('vast:extensions:contributions-changed', listener)
      return () => ipcRenderer.removeListener('vast:extensions:contributions-changed', listener)
    },
    onUiRequest: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, request: Parameters<typeof callback>[0]): void => callback(request)
      ipcRenderer.on('vast:extensions:ui-request', listener)
      return () => ipcRenderer.removeListener('vast:extensions:ui-request', listener)
    }
  },
  privacy: {
    clearSiteData: (origin, webContentsId) =>
      ipcRenderer.invoke('vast:privacy:clear-site-data', origin, webContentsId) as Promise<{ ok: boolean; error?: string }>,
    deleteBrowsingData: (request) => ipcRenderer.invoke('vast:privacy:delete-browsing-data', request),
    getSiteInformation: (webContentsId, url) => ipcRenderer.invoke('vast:privacy:site-information', webContentsId, url),
    changeSitePermission: (change) => ipcRenderer.invoke('vast:permissions:change', change),
    clearSitePermissions: () => ipcRenderer.invoke('vast:permissions:clear-all'),
    endPrivateWorkspace: (workspaceId) => ipcRenderer.invoke('vast:privacy:end-private-workspace', workspaceId),
    revokeFileAccess: (webContentsId, origin) => ipcRenderer.invoke('vast:permissions:revoke-file-access', webContentsId, origin),
    configureIdentity: (webContentsId, identity, url, identityId) => ipcRenderer.invoke('vast:privacy:configure-identity', webContentsId, identity, url, identityId)
  },
  avidae: {
    status: () => ipcRenderer.invoke('vast:avidae:status'),
    start: () => ipcRenderer.invoke('vast:avidae:start'),
    stop: () => ipcRenderer.invoke('vast:avidae:stop'),
    installDependencies: () => ipcRenderer.invoke('vast:avidae:install-dependencies'),
    // Installing downloads hundreds of megabytes; require a real click.
    installModule: () => navigator.userActivation?.isActive
      ? ipcRenderer.invoke('vast:avidae:install-module')
      : Promise.reject(new Error('Installing Video & Audio requires a user action.')),
    cancelModuleInstall: () => ipcRenderer.invoke('vast:avidae:cancel-module-install'),
    onModuleChanged: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, module: Parameters<typeof callback>[0]): void => callback(module)
      ipcRenderer.on('vast:avidae:module-changed', listener)
      return () => ipcRenderer.removeListener('vast:avidae:module-changed', listener)
    }
  },
  network: {
    getDevices: () => ipcRenderer.invoke('vast:network:get-devices'),
    scan: (options) => ipcRenderer.invoke('vast:network:scan', options),
    updateDevice: (id, patch) => ipcRenderer.invoke('vast:network:update-device', id, patch),
    forgetDevice: (id) => ipcRenderer.invoke('vast:network:forget-device', id),
    clearCache: () => ipcRenderer.invoke('vast:network:clear-cache'),
    exportInventory: () => ipcRenderer.invoke('vast:network:export-inventory')
  },
  notes: {
    exportMarkdown: (title, body) => ipcRenderer.invoke('vast:notes:export-markdown', title, body)
  },
  notices: {
    list: () => ipcRenderer.invoke('vast:notices:list')
  },
  relay: {
    state: () => ipcRenderer.invoke('vast:relay:state'),
    dismiss: (presentationId) => ipcRenderer.invoke('vast:relay:dismiss', presentationId),
    performAction: (presentationId) => ipcRenderer.invoke('vast:relay:action', presentationId),
    onStateChanged: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, state: Parameters<typeof callback>[0]): void => callback(state)
      ipcRenderer.on('vast:relay:state', listener)
      return () => ipcRenderer.removeListener('vast:relay:state', listener)
    }
  },
  downloads: {
    defaultDirectory: () => ipcRenderer.invoke('vast:downloads:default-directory'),
    chooseDirectory: () => ipcRenderer.invoke('vast:downloads:choose-directory'),
    listCurrent: () => ipcRenderer.invoke('vast:downloads:list-current') as Promise<DownloadItem[]>,
    onChanged: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, item: DownloadItem) => callback(item)
      ipcRenderer.on('vast:download-changed', listener)
      return () => ipcRenderer.removeListener('vast:download-changed', listener)
    },
    showInFolder: (path) =>
      ipcRenderer.invoke('vast:downloads:show-in-folder', path) as Promise<{ ok: boolean; error?: string }>,
    openFile: (path) =>
      ipcRenderer.invoke('vast:downloads:open-file', path) as Promise<{ ok: boolean; error?: string }>,
    pause: (id) => ipcRenderer.invoke('vast:downloads:pause', id) as Promise<{ ok: boolean; error?: string }>,
    resume: (id) => ipcRenderer.invoke('vast:downloads:resume', id) as Promise<{ ok: boolean; error?: string }>,
    cancel: (id) => ipcRenderer.invoke('vast:downloads:cancel', id) as Promise<{ ok: boolean; error?: string }>,
    retry: (id) => ipcRenderer.invoke('vast:downloads:retry', id) as Promise<{ ok: boolean; error?: string }>,
    clearCompleted: () => ipcRenderer.invoke('vast:downloads:clear-completed') as Promise<{ ok: boolean; error?: string }>
  },
  passwords: {
    state: () => ipcRenderer.invoke('vast:passwords:state'),
    resolveHttpAuth: (requestId, answer) => ipcRenderer.invoke('vast:passwords:resolve-http-auth', requestId, answer),
    forgetHttpAuth: (requestId) => ipcRenderer.invoke('vast:passwords:forget-http-auth', requestId),
    resolveClientCertificate: (requestId, fingerprint) => ipcRenderer.invoke('vast:passwords:resolve-client-certificate', requestId, fingerprint),
    remove: (id) => ipcRenderer.invoke('vast:passwords:remove', id),
    exportLegacy: (fallbackConfirmed) => ipcRenderer.invoke('vast:passwords:export-legacy', fallbackConfirmed),
    removeLegacy: () => ipcRenderer.invoke('vast:passwords:remove-legacy'),
    onHttpAuth: (callback) => subscribe('vast:passwords:http-auth', callback),
    onClientCertificate: (callback) => subscribe('vast:passwords:client-certificate', callback),
    onClientCertificateClosed: (callback) => subscribe('vast:passwords:client-certificate-closed', callback),
    onChanged: (callback) => {
      const listener = () => callback()
      ipcRenderer.on('vast:passwords:changed', listener)
      return () => ipcRenderer.removeListener('vast:passwords:changed', listener)
    }
  },
  ui: {
    onNotification: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, notification: Parameters<typeof callback>[0]) => callback(notification)
      ipcRenderer.on('vast:ui:notification', listener)
      return () => ipcRenderer.removeListener('vast:ui:notification', listener)
    },
    onPrompt: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, prompt: Parameters<typeof callback>[0]) => callback(prompt)
      ipcRenderer.on('vast:ui:prompt', listener)
      return () => ipcRenderer.removeListener('vast:ui:prompt', listener)
    },
    onPromptCancelled: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, promptId: string) => callback(promptId)
      ipcRenderer.on('vast:ui:prompt-cancelled', listener)
      return () => ipcRenderer.removeListener('vast:ui:prompt-cancelled', listener)
    },
    resolvePrompt: (id, actionId, value) =>
      ipcRenderer.invoke('vast:ui:resolve-prompt', id, actionId, value) as Promise<{ ok: boolean; error?: string }>,
    screenSharePreview: (promptId, sourceId) =>
      ipcRenderer.invoke('vast:ui:screen-share-preview', promptId, sourceId) as Promise<{ ok: boolean; dataUrl?: string; error?: string }>
  },
  shell: {
    openExternal: (url) =>
      ipcRenderer.invoke('vast:shell:open-external', url) as Promise<{ ok: boolean; error?: string }>
  },
  oauth: {
    requestFallback: (input) =>
      ipcRenderer.invoke('vast:oauth:fallback', input) as Promise<{ ok: boolean; error?: string }>
  },
  browser: {
    readClipboardText: () => ipcRenderer.invoke('vast:browser:read-clipboard-text'),
    writeClipboardText: (text) => ipcRenderer.invoke('vast:browser:write-clipboard-text', text),
    onOpenTabRequest: (callback) => tabOpenRequests.subscribe(callback),
    onExtensionCompatibilityTabCommand: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, command: ExtensionCompatibilityTabCommand): void => callback(command)
      ipcRenderer.on('vast:extension-compat:tab-command', listener)
      return () => ipcRenderer.removeListener('vast:extension-compat:tab-command', listener)
    },
    confirmExtensionCompatibilityTab: (requestId, webContentsId) =>
      ipcRenderer.invoke('vast:extension-compat:confirm-tab', requestId, webContentsId) as Promise<{ ok: boolean; error?: string }>,
    selectExtensionCompatibilityTab: (webContentsId) =>
      ipcRenderer.invoke('vast:extension-compat:select-tab', webContentsId) as Promise<{ ok: boolean; error?: string }>,
    onExternalProtocolRequest: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, request: Parameters<typeof callback>[0]) => callback(request)
      ipcRenderer.on('vast:browser:external-protocol-request', listener)
      return () => ipcRenderer.removeListener('vast:browser:external-protocol-request', listener)
    },
    resolveExternalProtocolRequest: (id, allow) =>
      ipcRenderer.invoke('vast:browser:resolve-external-protocol', id, allow) as Promise<{ ok: boolean; error?: string }>,
    onHtmlFullscreenState: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, state: Parameters<typeof callback>[0]) => callback(state)
      ipcRenderer.on('vast:browser:html-fullscreen-state', listener)
      return () => ipcRenderer.removeListener('vast:browser:html-fullscreen-state', listener)
    },
    onExclusiveAccess: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, notice: Parameters<typeof callback>[0]) => callback(notice)
      ipcRenderer.on('vast:browser:exclusive-access', listener)
      return () => ipcRenderer.removeListener('vast:browser:exclusive-access', listener)
    },
    onMediaCaptureState: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, state: Parameters<typeof callback>[0]) => callback(state)
      ipcRenderer.on('vast:browser:media-capture-state', listener)
      return () => ipcRenderer.removeListener('vast:browser:media-capture-state', listener)
    },
    onGuestNavigationState: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, state: Parameters<typeof callback>[0]) => callback(state)
      ipcRenderer.on('vast:browser:guest-navigation-state', listener)
      return () => ipcRenderer.removeListener('vast:browser:guest-navigation-state', listener)
    },
    stopCapture: (webContentsId) =>
      ipcRenderer.invoke('vast:browser:stop-capture', webContentsId) as Promise<{ ok: boolean; error?: string }>,
    closeGuest: (webContentsId) =>
      ipcRenderer.invoke('vast:browser:close-guest', webContentsId) as Promise<{ ok: boolean; closed: boolean; error?: string }>,
    onUnloadDecision: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, detail: Parameters<typeof callback>[0]) => callback(detail)
      ipcRenderer.on('vast:browser:unload-decision', listener)
      return () => ipcRenderer.removeListener('vast:browser:unload-decision', listener)
    },
    onUnloadProtection: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, detail: Parameters<typeof callback>[0]) => callback(detail)
      ipcRenderer.on('vast:browser:unload-protection', listener)
      return () => ipcRenderer.removeListener('vast:browser:unload-protection', listener)
    },
    setKeepAwake: (webContentsId, keepAwake) =>
      ipcRenderer.invoke('vast:browser:set-keep-awake', webContentsId, keepAwake) as Promise<{ ok: boolean; error?: string }>,
    onShortcut: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, shortcut: string) => callback(shortcut)
      ipcRenderer.on('vast:shortcut', listener)
      return () => ipcRenderer.removeListener('vast:shortcut', listener)
    },
    onPrepareClose: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, requestId: string) => { void callback(requestId) }
      ipcRenderer.on('vast:window:prepare-close', listener)
      return () => ipcRenderer.removeListener('vast:window:prepare-close', listener)
    },
    closeReady: (requestId, result) =>
      ipcRenderer.invoke('vast:window:close-ready', requestId, result) as Promise<{ ok: boolean; error?: string }>,
    detachTab: (tab) =>
      ipcRenderer.invoke('vast:browser:detach-tab', tab) as Promise<{ ok: boolean; error?: string }>,
    reattachDetachedTab: (tab) =>
      ipcRenderer.invoke('vast:browser:reattach-detached-tab', tab) as Promise<{ ok: boolean; attached?: boolean; error?: string }>,
    onDetachedTabReattach: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, tab: DetachedTabPayload) => callback(tab)
      ipcRenderer.on('vast:browser:reattach-detached-tab', listener)
      return () => ipcRenderer.removeListener('vast:browser:reattach-detached-tab', listener)
    },
    syncDetachedTab: (tab) =>
      ipcRenderer.invoke('vast:browser:sync-detached-tab', tab) as Promise<{ ok: boolean; error?: string }>,
    copyImageAt: (webContentsId, x, y) =>
      ipcRenderer.invoke('vast:browser:copy-image-at', webContentsId, x, y) as Promise<{ ok: boolean; error?: string }>,
    downloadUrl: (webContentsId, url) =>
      ipcRenderer.invoke('vast:browser:download-url', webContentsId, url) as Promise<{ ok: boolean; error?: string }>,
    printWebContents: (webContentsId) =>
      ipcRenderer.invoke('vast:browser:print-web-contents', webContentsId) as Promise<{ ok: boolean; error?: string }>,
    savePage: (webContentsId) => ipcRenderer.invoke('vast:browser:save-page', webContentsId),
    spellcheckInfo: () => ipcRenderer.invoke('vast:spellcheck:info'),
    removeDictionaryWord: (word) => ipcRenderer.invoke('vast:spellcheck:remove-word', word),
    restoreHistory: (webContentsId, history) => ipcRenderer.invoke('vast:browser:restore-history', webContentsId, history),
    navigationEntries: (webContentsId, direction) => ipcRenderer.invoke('vast:browser:navigation-entries', webContentsId, direction),
    goToEntry: (webContentsId, index) => ipcRenderer.invoke('vast:browser:go-to-entry', webContentsId, index),
    httpsFallback: (failedUrl) => ipcRenderer.invoke('vast:browser:https-fallback', failedUrl),
    allowHttp: (webContentsId, httpUrl) => ipcRenderer.invoke('vast:browser:allow-http', webContentsId, httpUrl),
    addToDictionary: (webContentsId, word) => ipcRenderer.invoke('vast:browser:add-to-dictionary', webContentsId, word)
  },
  files: {
    roots: () => ipcRenderer.invoke('vast:files:roots'),
    onRootGranted: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, detail: Parameters<typeof callback>[0]): void => callback(detail)
      ipcRenderer.on('vast:files:root-granted', listener)
      return () => ipcRenderer.removeListener('vast:files:root-granted', listener)
    },
    open: (inputs, persistent) => ipcRenderer.invoke('vast:files:open', inputs, persistent),
    openDropped: (files, persistent) => {
      const paths: string[] = []
      for (const file of files.slice(0, 32)) {
        try {
          const path = webUtils.getPathForFile(file)
          if (path) paths.push(path)
        } catch {
          // Not backed by a local file (for example, dragged from a page).
        }
      }
      if (paths.length === 0) return Promise.resolve({ ok: false, targets: [], error: 'The dropped items are not local files.' })
      return ipcRenderer.invoke('vast:files:open', paths, persistent)
    },
    openDialog: (mode, persistent) => ipcRenderer.invoke('vast:files:open-dialog', mode, persistent)
  },
  pdf: {
    onCapture: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, capture: Parameters<typeof callback>[0]): void => callback(capture)
      ipcRenderer.on('vast:pdf:capture', listener)
      return () => ipcRenderer.removeListener('vast:pdf:capture', listener)
    },
    captures: (guestWebContentsId) => ipcRenderer.invoke('vast:pdf:captures', guestWebContentsId),
    openLocalFile: (file) => {
      try {
        const path = webUtils.getPathForFile(file)
        if (!path) return Promise.resolve({ ok: false, error: 'The dropped item is not backed by a local file.' })
        return ipcRenderer.invoke('vast:pdf:open-local-file', path)
      } catch {
        return Promise.resolve({ ok: false, error: 'The dropped item is not a valid local file.' })
      }
    },
    info: (id) => ipcRenderer.invoke('vast:pdf:info', id),
    readRange: (id, begin, end) => ipcRenderer.invoke('vast:pdf:read-range', id, begin, end),
    save: (id, filename) => ipcRenderer.invoke('vast:pdf:save', id, filename),
    saveEdited: (id, filename, bytes) => ipcRenderer.invoke('vast:pdf:save-edited', id, filename, bytes),
    openExternal: (id) => ipcRenderer.invoke('vast:pdf:open-external-fallback', id),
    print: (id) => ipcRenderer.invoke('vast:pdf:print', id)
  },
  app: {
    platform: process.platform,
    guestPreloadUrl,
    window: {
      state: () => ipcRenderer.invoke('vast:window:state'),
      minimize: () => ipcRenderer.invoke('vast:window:minimize'),
      toggleMaximize: () => ipcRenderer.invoke('vast:window:toggle-maximize'),
      close: () => ipcRenderer.invoke('vast:window:close'),
      onStateChanged: (callback) => {
        const listener = (_event: Electron.IpcRendererEvent, state: Parameters<typeof callback>[0]): void => callback(state)
        ipcRenderer.on('vast:window:state-changed', listener)
        return () => ipcRenderer.removeListener('vast:window:state-changed', listener)
      }
    },
    startup: {
      openingAnimationEnabled,
      openingAnimationHandledBySplash,
      openingAnimationSoundVolume
    },
    uiReady: () => ipcRenderer.send('vast:renderer-ui-ready'),
    versions: {
      electron: process.versions.electron ?? '',
      chrome: process.versions.chrome ?? '',
      node: process.versions.node ?? ''
    },
    diagnostics: () => ipcRenderer.invoke('vast:app:diagnostics'),
    cwsNavigationStatus: () => ipcRenderer.invoke('vast:app:cws-navigation-status'),
    processMetrics: () => ipcRenderer.invoke('vast:app:process-metrics'),
    performanceCounters: () => ipcRenderer.invoke('vast:performance:counters'),
    getDefaultBrowserStatus: () => ipcRenderer.invoke('vast:app:default-browser-status'),
    openDefaultBrowserSettings: () => ipcRenderer.invoke('vast:app:open-default-browser-settings')
  },
  updater: {
    onEvent: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload)
      ipcRenderer.on('vast:updater', listener)
      return () => ipcRenderer.removeListener('vast:updater', listener)
    },
    status: () => ipcRenderer.invoke('vast:updater:status'),
    install: () => ipcRenderer.invoke('vast:updater:install') as Promise<{ ok: boolean; error?: string }>
  }
} as VastApi

contextBridge.exposeInMainWorld('vast', api)
