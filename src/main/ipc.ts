import { app, BrowserWindow, clipboard, dialog, ipcMain, screen, webContents, type IpcMainInvokeEvent } from 'electron/main'
import { closeGuestWithUnload } from './unload-guard'
import { stopGuestCapture } from './guest-runtime-events'
import { writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  BrowserSettings,
  DetachedTabPayload,
  PersistedData,
  Tab
} from '../shared/types'
import { getDefaultBrowserStatus, openDefaultBrowserSettings } from './default-browser'
import type { ImportCoordinator } from './import/import-coordinator'
import { clearHistory, commitImportData, commitRendererProfileMutation, mutateProfileData, recordImportExtensionResult, setWorkspaceHistoryPolicy } from './storage'
import { profileGeneration } from '../shared/profile-mutations'
import type { BrowserImportCommitRequest, BrowserImportExtensionConfirmRequest, BrowserImportPrepareRequest } from '../shared/browser-import'
import { takeExtensionDocumentRules } from './extensions/extension-network-bridge'
import { guestDocumentStartResponse } from './guest-document-start'
import { GUEST_DOCUMENT_START_CHANNEL } from '../shared/guest-document-start'
import {
  getGoogleAuthDiagnostics,
  extensionDocumentRulesAllowed,
  isSafeWebUrl,
  openExternalUrl,
  privacyDocumentScriptForWebContents,
  permissionStatesForGuest,
  spoofingDocumentConfigForWebContents,
  requestOAuthExternalFallback
} from './sessions'
import {
  assertStorageTextSize,
  getStorageRecoveryState,
  isPersistedData,
  listStorageBackups,
  loadData,
  replaceDataFromImport,
  saveRendererData,
  scrubHistoryFromStorageBackups,
  storagePath
} from './storage'
import { resolveRendererPrompt, showRendererNotification } from './ui-bridge'
import { previewPickerTab } from './screen-share-sources'
import { registerPasswordsIpc } from './ipc/passwords'
import type { PasswordManager } from './passwords/password-manager'
import { redactedBuildDiagnostics } from './build-info'
import type { VastRelayService } from './relay/service'
import { isSafeDownloadUrl, isTrustedRendererUrl as rendererUrlIsTrusted } from './ipc-security'
import {
  getDataPathInfo,
  openCurrentDataFolder,
  vastDataPath
} from './data-path'
import { windowRegistry } from './windows/WindowRegistry'
import { windowCloseCoordinator } from './windows/WindowCloseCoordinator'
import { recentDiagnosticsEvents } from './diagnostics-events'
import { resolveExternalProtocolOpen } from './external-protocol'
import {
  assertIpcFeatureAllowed,
  assertSensitiveIpcRegistrationComplete,
  requiredFeatureForIpcChannel
} from './ipc-feature-policy'
import { registerAvidaeIpc } from './ipc/avidae'
import { registerDownloadsIpc } from './ipc/downloads'
import { registerExtensionsIpc } from './ipc/extensions'
import { registerNetworkIpc } from './ipc/network'
import { registerNewTabBackgroundIpc } from './ipc/new-tab-background'
import { registerVisualProfilesIpc } from './ipc/visual-profiles'
import { registerNoticesIpc } from './ipc/notices'
import { registerPdfIpc } from './ipc/pdf'
import { registerLocalFilesIpc } from './ipc/local-files'
import { registerPageCommandsIpc } from './ipc/page-commands'
import { registerPrivacyIpc } from './ipc/privacy'
import { isChromeWebStoreNavigationEnabled } from '../shared/top-level-navigation-policy'
import { assertGuestOwnedBySender } from './ipc/guest-ownership'
import { fail, ok } from './ipc/registration'
import type { ExtensionManager } from './extensions/extension-manager'

function isTrustedRendererUrl(rawUrl: string): boolean {
  return rendererUrlIsTrusted(rawUrl, {
    isPackaged: app.isPackaged,
    rendererUrl: process.env.ELECTRON_RENDERER_URL,
    packagedRendererPath: join(__dirname, '../renderer/index.html')
  })
}

function assertTrustedIpcSender(event: IpcMainInvokeEvent): void {
  const senderWindow = windowRegistry.vastWindowForWebContents(event.sender)
  if (!senderWindow || senderWindow.isDestroyed()) {
    throw new Error('Rejected IPC call from untrusted webContents.')
  }
  if (event.senderFrame !== event.sender.mainFrame) {
    throw new Error('Rejected IPC call from a non-main renderer frame.')
  }
  if (!isTrustedRendererUrl(event.senderFrame.url)) {
    throw new Error('Rejected IPC call from untrusted renderer URL.')
  }
}

function senderWindowFor(event: IpcMainInvokeEvent): BrowserWindow {
  const senderWindow = windowRegistry.vastWindowForWebContents(event.sender)
  if (!senderWindow || senderWindow.isDestroyed()) throw new Error('The requesting Vast window is unavailable.')
  return senderWindow
}

function resolveTrustedGuestWebContents(hostContents: Electron.WebContents, guestId: number): Electron.WebContents {
  if (!Number.isInteger(guestId) || guestId <= 0) throw new Error('Invalid webContents id.')
  const target = webContents.fromId(guestId)
  assertGuestOwnedBySender(hostContents.id, target)
  return target
}

function limitedOptionalString(value: unknown, max: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error('Invalid detached tab payload.')
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, max) : undefined
}

function isSafeDetachedTabUrl(url: string): boolean {
  return isSafeWebUrl(url) || url.startsWith('vast://')
}

function detachedTabPayload(input: unknown): DetachedTabPayload {
  if (!input || typeof input !== 'object') throw new Error('Invalid detached tab payload.')
  const payload = input as Partial<DetachedTabPayload>
  const url = limitedOptionalString(payload.url, 4096)
  if (!url || !isSafeDetachedTabUrl(url)) throw new Error('Invalid detached tab URL.')
  const zoom = typeof payload.zoom === 'number' && Number.isFinite(payload.zoom)
    ? Math.min(5, Math.max(0.25, payload.zoom))
    : undefined

  return {
    url,
    title: limitedOptionalString(payload.title, 512),
    favicon: limitedOptionalString(payload.favicon, 4096),
    muted: typeof payload.muted === 'boolean' ? payload.muted : undefined,
    zoom,
    sourceTabId: limitedOptionalString(payload.sourceTabId, 128),
    sourceWorkspaceId: limitedOptionalString(payload.sourceWorkspaceId, 128),
    sourceGroupId: limitedOptionalString(payload.sourceGroupId, 128)
  }
}

export interface IpcServices {
  registerAgentIpc?: (handle: TrustedIpcHandlerRegistrar, senderWindow: typeof senderWindowFor) => void
  onDataSaved?: (data: PersistedData) => void
  onDetachTab?: (tab: DetachedTabPayload) => void | Promise<void>
  featureRegistrars?: IpcFeatureRegistrar[]
  relayService?: VastRelayService
  extensionManager?: ExtensionManager
  storageDataForRenderer?: (data: PersistedData) => PersistedData
  prepareStorageSave?: (current: PersistedData, incoming: PersistedData) => PersistedData
  passwordManager?: PasswordManager
}

export type TrustedIpcHandlerRegistrar = <TArgs extends unknown[]>(
  channel: string,
  listener: (event: IpcMainInvokeEvent, ...args: TArgs) => unknown
) => void

export type IpcFeatureRegistrar = (handle: TrustedIpcHandlerRegistrar) => void

let ipcRegistered = false

export function setupIpc(services: IpcServices = {}): void {
  if (ipcRegistered) throw new Error('Vast IPC handlers must be registered exactly once.')
  ipcRegistered = true
  const { onDataSaved, onDetachTab, featureRegistrars = [], relayService, extensionManager, storageDataForRenderer, prepareStorageSave, passwordManager } = services
  let importCoordinatorPromise: Promise<ImportCoordinator> | undefined
  const importCoordinator = (): Promise<ImportCoordinator> => {
    importCoordinatorPromise ??= Promise.all([
      import('./import/import-coordinator'),
      import('./import/profile-discovery'),
      import('./import/worker-client')
    ]).then(([{ ImportCoordinator }, { resolveImportProfile }, { readBrowserSource }]) => new ImportCoordinator({
      resolveProfile: resolveImportProfile,
      readSource: readBrowserSource,
      loadData,
      commitData: commitImportData,
      ...(extensionManager ? { extensionManager } : {}),
      recordExtensionResult: recordImportExtensionResult
    })).catch((error) => {
      importCoordinatorPromise = undefined
      throw error
    })
    return importCoordinatorPromise
  }
  // The guest preload's only synchronous request: spoofing config, privacy
  // script and extension document rules in one round trip at document start.
  ipcMain.on(GUEST_DOCUMENT_START_CHANNEL, (event, request: unknown) => {
    // Electron sends the synchronous reply when this setter is called.
    event.returnValue = guestDocumentStartResponse(event.sender, event.senderFrame, request, {
      trustedHost: (contents) => {
        const host = contents.hostWebContents
        const trustedHost = host && windowRegistry.vastWindowForWebContents(host)
        return Boolean(trustedHost && !trustedHost.isDestroyed())
      },
      spoofingConfig: spoofingDocumentConfigForWebContents,
      privacyScript: privacyDocumentScriptForWebContents,
      permissionStates: permissionStatesForGuest,
      documentRulesAllowed: extensionDocumentRulesAllowed,
      takeDocumentRules: takeExtensionDocumentRules
    })
  })
  const registeredChannels = new Set<string>()
  const handle = <TArgs extends unknown[]>(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: TArgs) => unknown
  ): void => {
    const requiredFeature = requiredFeatureForIpcChannel(channel)
    registeredChannels.add(channel)
    ipcMain.handle(channel, async (event, ...args) => {
      assertTrustedIpcSender(event)
      try {
        if (requiredFeature) {
          const data = await loadData()
          assertIpcFeatureAllowed(channel, data.settings)
        }
      } catch (error) {
        return fail(error)
      }
      return listener(event, ...(args as TArgs))
    })
  }

  const requireProfileWindow = (event: IpcMainInvokeEvent): void => {
    if (windowRegistry.kindOf(senderWindowFor(event)) === 'detached') {
      throw new Error('Profile changes must be saved from a main Vast window.')
    }
  }
  const persistRendererData = async (event: IpcMainInvokeEvent, data: PersistedData): Promise<{ ok: true } | { ok: false; error: string }> => {
    try {
      requireProfileWindow(event)
      if (!isPersistedData(data)) throw new Error('Invalid storage payload.')
      const saved = await saveRendererData(data, prepareStorageSave)
      onDataSaved?.(saved)
      return ok()
    } catch (error) {
      return fail(error)
    }
  }

  handle('vast:storage:load', async () => {
    const data = await loadData()
    return storageDataForRenderer?.(data) ?? data
  })
  handle('vast:storage:startup', async () => {
    const profile = await loadData()
    const data = { ...profile, notes: [], macroLogs: [], sessionSnapshots: [] }
    return storageDataForRenderer?.(data) ?? data
  })
  handle('vast:storage:deferred', async () => {
    const profile = await loadData()
    const { notes, macroLogs, sessionSnapshots } = profile
    return { generation: profileGeneration(profile), data: { notes, macroLogs, sessionSnapshots } }
  })
  handle('vast:storage:commit', async (event, change: unknown) => {
    try {
      requireProfileWindow(event)
      let correctedHistory: PersistedData['history'] | undefined
      const saved = await commitRendererProfileMutation(change, prepareStorageSave, (history) => { correctedHistory = history })
      onDataSaved?.(saved)
      return correctedHistory ? { ...ok(), correctedHistory } : ok()
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:app:cws-navigation-status', () => ({ enabled: isChromeWebStoreNavigationEnabled() }))
  for (const registerFeature of featureRegistrars) registerFeature(handle)
  services.registerAgentIpc?.(handle, senderWindowFor)

  handle('vast:storage:save', persistRendererData)

  handle('vast:storage:flush', persistRendererData)

  handle('vast:storage:set-workspace-history-policy', async (event, workspaceId: string, generation: number, value: unknown) => {
    try {
      requireProfileWindow(event)
      if (!Number.isSafeInteger(generation) || generation < 0) throw new Error('Invalid profile generation.')
      const policy = await setWorkspaceHistoryPolicy(workspaceId, value, generation)
      windowRegistry.broadcast('vast:workspace-history-policy-changed', workspaceId, policy)
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:storage:scrub-history-backups', async () => {
    try {
      return { ok: true as const, ...(await scrubHistoryFromStorageBackups()) }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:storage:clear-history', async () => {
    try {
      return { ok: true as const, ...(await clearHistory()) }
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:window:close-ready', async (event, requestId: string, result: { ok?: unknown; error?: unknown }) => {
    if (typeof requestId !== 'string' || !requestId || !result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
      throw new Error('Invalid close persistence response.')
    }
    const accepted = windowCloseCoordinator.resolve(event.sender, requestId, {
      ok: result.ok,
      error: typeof result.error === 'string' ? result.error.slice(0, 1_000) : undefined
    })
    if (!accepted) throw new Error('Close persistence response does not belong to this window.')
    return ok()
  })

  handle('vast:window:state', async (event) => {
    const window = senderWindowFor(event)
    return { maximized: window.isMaximized(), fullscreen: window.isFullScreen() }
  })

  handle('vast:window:minimize', async (event) => {
    try {
      senderWindowFor(event).minimize()
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:window:toggle-maximize', async (event) => {
    try {
      const window = senderWindowFor(event)
      if (window.isFullScreen()) window.setFullScreen(false)
      else if (window.isMaximized()) window.unmaximize()
      else window.maximize()
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:window:close', async (event) => {
    try {
      const window = senderWindowFor(event)
      setImmediate(() => {
        if (!window.isDestroyed()) window.close()
      })
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:data-path:info', async () => getDataPathInfo())

  handle('vast:data-path:open', async () => {
    try {
      await openCurrentDataFolder()
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:data-path:change', async (event) => {
    try {
      return await (await import('./data-path-migration')).chooseAndMigrateDataDirectory(senderWindowFor(event))
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:importer:discover', async () => (await import('./import/profile-discovery')).discoverImportSources())

  handle('vast:importer:prepare', async (_event, request: unknown) =>
    (await importCoordinator()).prepare(request as BrowserImportPrepareRequest))
  handle('vast:importer:preview', async (_event, token: unknown) =>
    (await importCoordinator()).preview(token as string))
  handle('vast:importer:commit', async (_event, request: unknown) =>
    (await importCoordinator()).commit(request as BrowserImportCommitRequest))
  handle('vast:importer:status', async () => (await importCoordinator()).status())
  handle('vast:importer:extension-prepare', async (_event, operationId: unknown, extensionId: unknown) =>
    (await importCoordinator()).prepareSelectedExtension(operationId as string, extensionId as string))
  handle('vast:importer:extension-confirm', async (_event, request: unknown) =>
    (await importCoordinator()).confirmSelectedExtension(request as BrowserImportExtensionConfirmRequest))
  handle('vast:importer:extension-decline', async (_event, operationId: unknown, extensionId: unknown) =>
    (await importCoordinator()).declineSelectedExtension(operationId as string, extensionId as string))
  handle('vast:importer:discard', async (_event, token: unknown) =>
    (await importCoordinator()).discard(token as string))

  registerAvidaeIpc(handle)
  registerDownloadsIpc(handle, senderWindowFor)
  if (extensionManager) registerExtensionsIpc(handle, senderWindowFor, extensionManager, resolveTrustedGuestWebContents)
  registerNetworkIpc(handle, senderWindowFor)
  registerNewTabBackgroundIpc(handle, senderWindowFor)
  registerVisualProfilesIpc(handle, senderWindowFor)
  registerNoticesIpc(handle)
  handle('vast:relay:state', (event) => {
    const snapshot = relayService?.snapshot() ?? {
      enabled: false as const,
      environment: 'staging' as const,
      current: null,
      pendingCount: 0
    }
    const target = windowRegistry.focusedVastWindow()
    return target && senderWindowFor(event) === target ? snapshot : { ...snapshot, current: null, pendingCount: 0 }
  })
  handle('vast:relay:dismiss', async (_event, presentationId: unknown) => {
    if (!relayService || typeof presentationId !== 'string' || presentationId.length > 128) return fail('Invalid Relay presentation.')
    return relayService.dismiss(presentationId)
  })
  handle('vast:relay:action', async (_event, presentationId: unknown) => {
    if (!relayService || typeof presentationId !== 'string' || presentationId.length > 128) return fail('Invalid Relay presentation.')
    return relayService.performAction(presentationId)
  })
  registerPdfIpc(handle, senderWindowFor, resolveTrustedGuestWebContents, showRendererNotification)
  registerLocalFilesIpc(handle, senderWindowFor)
  registerPageCommandsIpc(handle, senderWindowFor, resolveTrustedGuestWebContents, showRendererNotification)
  registerPrivacyIpc(handle, resolveTrustedGuestWebContents)
  if (passwordManager) registerPasswordsIpc(handle, senderWindowFor, passwordManager)

  handle('vast:updater:install', async () => {
    try {
      const { applyUpdateNow } = await import('./updater')
      await applyUpdateNow()
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:updater:status', async () => (await import('./updater')).getUpdaterDiagnostics())

  handle('vast:app:default-browser-status', async () => getDefaultBrowserStatus())

  handle('vast:app:open-default-browser-settings', async () => {
    try {
      return { ok: true, status: await openDefaultBrowserSettings() }
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:notes:export-markdown', async (event, title: string, body: string) => {
    try {
      if (typeof title !== 'string' || typeof body !== 'string' || title.length > 8_192 || body.length > 256 * 1024) throw new Error('Invalid note export payload.')
      const safeName = (title.trim() || 'Vast note').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120)
      const result = await dialog.showSaveDialog(senderWindowFor(event), {
        title: 'Export Markdown note',
        defaultPath: `${safeName}.md`,
        filters: [{ name: 'Markdown', extensions: ['md'] }, { name: 'Text', extensions: ['txt'] }]
      })
      if (result.canceled || !result.filePath) return { ok: true }
      await writeFile(result.filePath, body, 'utf8')
      return { ok: true, path: result.filePath }
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:browser:detach-tab', async (_event, input: unknown) => {
    try {
      if (!onDetachTab) throw new Error('Detached windows are unavailable.')
      await onDetachTab(detachedTabPayload(input))
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:browser:reattach-detached-tab', async (event, input: unknown) => {
    try {
      const sourceWindow = senderWindowFor(event)
      if (windowRegistry.kindOf(sourceWindow) !== 'detached') throw new Error('Only a detached tab window can be reattached.')
      const payload = detachedTabPayload(input)
      const targetWindow = windowRegistry.reattachTargetAt(screen.getCursorScreenPoint(), sourceWindow)
      if (!targetWindow || !windowRegistry.isRendererReady(targetWindow)) return { ok: true, attached: false }

      targetWindow.webContents.send('vast:browser:reattach-detached-tab', payload)
      setImmediate(() => {
        if (!sourceWindow.isDestroyed()) sourceWindow.destroy()
      })
      return { ok: true, attached: true }
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:browser:sync-detached-tab', async (_event, input: unknown) => {
    try {
      const payload = detachedTabPayload(input)
      if (!payload.sourceTabId || !payload.sourceWorkspaceId) {
        throw new Error('Detached tab is missing source identifiers.')
      }

      const { sourceTabId, sourceWorkspaceId } = payload
      const next = await mutateProfileData((data) => {
        const workspace = data.workspaces.find((item) => item.id === sourceWorkspaceId)
        if (!workspace || workspace.isPrivate || workspace.identity?.sessionMode === 'ephemeral') {
          // Detached tabs from deleted or private workspaces are intentionally not persisted.
          return data
        }

        const now = Date.now()
        const existing = data.tabs.find((tab) => tab.id === sourceTabId)
        const groupId = payload.sourceGroupId &&
          data.tabGroups.some((group) => group.id === payload.sourceGroupId && group.workspaceId === workspace.id)
          ? payload.sourceGroupId
          : undefined
        const tab: Tab = {
          id: sourceTabId,
          workspaceId: workspace.id,
          groupId,
          title: payload.title || existing?.title || payload.url,
          url: payload.url,
          displayUrl: payload.url,
          favicon: payload.favicon,
          pinned: existing?.pinned ?? false,
          muted: payload.muted,
          status: 'idle',
          lifecycle: 'active',
          progress: 0,
          canGoBack: false,
          canGoForward: false,
          zoom: payload.zoom ?? existing?.zoom ?? 1,
          lastAccessedAt: now,
          createdAt: existing?.createdAt ?? now
        }
        return {
          ...data,
          workspaces: data.workspaces.map((item) =>
            item.id === workspace.id ? { ...item, activeTabId: tab.id, updatedAt: now } : item
          ),
          tabs: [...data.tabs.filter((item) => item.id !== tab.id), tab],
          recentlyClosedTabs: data.recentlyClosedTabs.filter((item) => item.id !== tab.id)
        }
      })
      onDataSaved?.(next)
      windowRegistry.broadcast('vast:settings-saved')
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  // Only Vast's own window reaches this (pages have no route to it); the
  // omnibox asks when the person right-clicks it.
  handle('vast:browser:read-clipboard-text', async (event) => {
    try {
      senderWindowFor(event)
      return { ok: true, text: (await clipboard.readText()).slice(0, 2 * 1024 * 1024) }
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:browser:write-clipboard-text', async (_event, text: string) => {
    if (typeof text !== 'string' || text.length > 2 * 1024 * 1024) throw new Error('Invalid clipboard text.')
    clipboard.writeText(text)
    return ok()
  })

  handle('vast:extension-compat:confirm-tab', async (event, requestId: string, webContentsId: number) => {
    try {
      if (!extensionManager || typeof requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(requestId)) {
        throw new Error('Invalid extension compatibility tab request.')
      }
      const target = resolveTrustedGuestWebContents(event.sender, webContentsId)
      if (!extensionManager.confirmCompatibilityTab(requestId, target, senderWindowFor(event))) {
        throw new Error('Extension compatibility tab request is unavailable.')
      }
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:extension-compat:select-tab', async (event, webContentsId: number) => {
    try {
      if (!extensionManager) throw new Error('Extension manager is unavailable.')
      extensionManager.selectCompatibilityTab(resolveTrustedGuestWebContents(event.sender, webContentsId))
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:browser:copy-image-at', async (event, webContentsId: number, x: number, y: number) => {
    try {
      const target = resolveTrustedGuestWebContents(event.sender, webContentsId)
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Invalid image coordinates.')
      target.copyImageAt(Math.round(x), Math.round(y))
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:browser:download-url', async (event, webContentsId: number, url: string) => {
    try {
      const target = resolveTrustedGuestWebContents(event.sender, webContentsId)
      if (typeof url !== 'string' || !url.trim()) throw new Error('Invalid download URL.')
      const trimmedUrl = url.trim()
      if (!isSafeDownloadUrl(trimmedUrl)) throw new Error('Only HTTP(S) downloads can be started from this IPC handler.')
      target.downloadURL(trimmedUrl)
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:ui:resolve-prompt', async (event, promptId: string, actionId: string, value?: unknown) => {
    try {
      if (typeof promptId !== 'string' || !promptId) throw new Error('Invalid prompt id.')
      if (typeof actionId !== 'string' || !actionId) throw new Error('Invalid prompt action.')
      if (value !== undefined && (typeof value !== 'string' || value.length > 100_000)) throw new Error('Invalid prompt value.')
      if (!resolveRendererPrompt(event.sender, promptId, actionId, value as string | undefined)) throw new Error('Prompt is no longer active for this window.')
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:ui:screen-share-preview', async (event, promptId: string, sourceId: string) => {
    try {
      if (typeof promptId !== 'string' || !promptId) throw new Error('Invalid prompt id.')
      if (typeof sourceId !== 'string') throw new Error('Invalid screen-share source.')
      return { ok: true, dataUrl: await previewPickerTab(event.sender, promptId, sourceId) }
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:browser:resolve-external-protocol', async (event, requestId: string, allow: boolean) => {
    try {
      if (typeof requestId !== 'string' || !requestId) throw new Error('Invalid external app request id.')
      if (typeof allow !== 'boolean') throw new Error('Invalid external app decision.')
      await resolveExternalProtocolOpen(event.sender, requestId, allow)
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  // Closing a tab runs the page's beforeunload first, as in Chrome.
  handle('vast:browser:close-guest', async (event, webContentsId: number) => {
    try {
      const target = resolveTrustedGuestWebContents(event.sender, webContentsId)
      return { ok: true, closed: await closeGuestWithUnload(target) }
    } catch (error) {
      // A guest that is already gone closes.
      return { ...fail(error), closed: true }
    }
  })

  // The tab's capture indicator: end the page's camera, microphone and screen capture.
  handle('vast:browser:stop-capture', async (event, webContentsId: number) => {
    try {
      stopGuestCapture(resolveTrustedGuestWebContents(event.sender, webContentsId))
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:browser:set-keep-awake', async (event, webContentsId: number, keepAwake: boolean) => {
    try {
      if (typeof keepAwake !== 'boolean') throw new Error('Invalid keep-awake state.')
      const target = resolveTrustedGuestWebContents(event.sender, webContentsId)
      target.setBackgroundThrottling(!keepAwake)
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:shell:open-external', async (event, url: string) => {
    try {
      if (typeof url !== 'string') throw new Error('Invalid URL.')
      const data = await loadData()
      await openExternalUrl(url, senderWindowFor(event), data.settings)
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:oauth:fallback', async (event, input: unknown) => {
    try {
      await requestOAuthExternalFallback(input, senderWindowFor(event))
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:storage:export', async (event) => {
    try {
      const data = await loadData()
      const result = await dialog.showSaveDialog(senderWindowFor(event), {
        title: 'Export Vast data',
        defaultPath: 'vast-export.json',
        filters: [{ name: 'JSON', extensions: ['json'] }]
      })
      if (result.canceled || !result.filePath) return { ok: false, error: 'Export cancelled.' }
      await writeFile(result.filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
      return { ok: true, path: result.filePath }
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:storage:import', async (event) => {
    try {
      const result = await dialog.showOpenDialog(senderWindowFor(event), {
        title: 'Import Vast data',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }]
      })
      if (result.canceled || !result.filePaths[0]) return { ok: false, error: 'Import cancelled.' }
      const raw = await readFile(result.filePaths[0], 'utf8')
      assertStorageTextSize(raw)
      const parsed = JSON.parse(raw) as unknown
      if (!isPersistedData(parsed)) throw new Error('Selected file is not a valid Vast export.')
      const data = await replaceDataFromImport(parsed)
      onDataSaved?.(data)
      windowRegistry.broadcast('vast:settings-saved')
      return { ok: true, data }
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:storage:export-full', async (event) => {
    try {
      return await (await import('./data-path-migration')).exportFullVastData(senderWindowFor(event))
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:storage:import-full', async (event) => {
    try {
      return await (await import('./data-path-migration')).importFullVastData(senderWindowFor(event))
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:storage:cancel-full-backup', async (event) => (await import('./data-path-migration')).cancelFullBackup(senderWindowFor(event)))

  handle('vast:app:diagnostics', async () => {
    const includePaths = !app.isPackaged || process.env.VAST_DIAGNOSTICS_INCLUDE_PATHS === '1'
    const [backups, data, recentEvents] = await Promise.all([
      listStorageBackups().catch(() => []),
      loadData().catch(() => null),
      recentDiagnosticsEvents().catch(() => [])
    ])
    const updater = (await import('./updater')).getUpdaterDiagnostics()
    const dataPath = await getDataPathInfo()
    return {
      appVersion: app.getVersion(),
      platform: process.platform,
      userDataPath: includePaths ? vastDataPath() : '[redacted]',
      storagePath: includePaths ? storagePath() : '[redacted]',
      dataPath: includePaths
        ? dataPath
        : {
            ...dataPath,
            currentDataPath: '[redacted]',
            defaultDataPath: '[redacted]',
            stableConfigPath: '[redacted]',
            configuredCustomDataPath: dataPath.configuredCustomDataPath ? '[redacted]' : undefined,
            appInstallPath: '[redacted]'
          },
      backupCount: backups.length,
      recovery: getStorageRecoveryState(),
      electron: process.versions.electron ?? '',
      chrome: process.versions.chrome ?? '',
      node: process.versions.node ?? '',
      googleAuth: getGoogleAuthDiagnostics(),
      ...redactedBuildDiagnostics(),
      updaterEnabled: updater.enabled,
      updaterReason: updater.reason,
      labsEnabled: data?.settings.labs?.enabled ?? false,
      recentEvents
    }
  })

  handle('vast:app:process-metrics', async () => {
    const processes = app.getAppMetrics().map((metric) => ({
      type: metric.type,
      workingSetMb: Math.max(0, metric.memory.workingSetSize / 1024)
    }))
    return {
      totalWorkingSetMb: processes.reduce((sum, process) => sum + process.workingSetMb, 0),
      processes
    }
  })

  assertSensitiveIpcRegistrationComplete(registeredChannels)
}
