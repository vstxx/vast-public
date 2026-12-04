import { configureDownloadsForSession } from './downloads'
import { PAGE_FIRST_SHORTCUTS, PAGE_FIRST_SHORTCUT_WAIT_MS } from '../shared/shortcuts'
import { extensionNetworkDecision } from './extensions/extension-network-bridge'
import { BrowserWindow, app, ipcMain, session, webContents, type BrowserWindowConstructorOptions, type Session } from 'electron/main'
import { appendFile, mkdir } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isTrackerUrl } from '../shared/tracker-policy'
import {
  AUTH_COMPATIBILITY_MODEL,
  AUTH_IDENTITY_PROFILE,
  isAuthSensitiveUrl,
  isGoogleIdentityProviderUrl,
  shouldBypassVastInterference
} from '../shared/auth-compatibility-policy'
import { BLOCKED_INTERNAL_PROTOCOLS, DEFAULT_SETTINGS } from '../shared/constants'
import { normalizeShortcutKey, parseShortcut } from '../shared/shortcuts'
import { isBrowserFullscreenInput } from '../shared/browser-fullscreen-shortcut'
import { buildSpoofingHeaders, documentSpoofingConfig, resolveSpoofingProfile, spoofingFromSettings, type DocumentSpoofingConfig } from '../shared/spoofing'
import {
  VAST_DEFAULT_WEBVIEW_PARTITION,
  buildDefaultChromiumIdentity,
  buildDefaultChromiumRequestHeaders,
  redactOAuthUrl,
  type ChromiumIdentity
} from '../shared/oauth'
import type { BrowserSettings, BrowserTabOpenRequest, PersistedData, SiteInformation, UiScreenShareSource, Workspace, WorkspaceIdentitySettings } from '../shared/types'
import { SITE_BROWSING_DATA_KINDS, type BrowsingDataKind } from '../shared/browsing-data'
import { partitionForWorkspace } from '../shared/workspace-identity'
import { routeWebviewWindowOpen } from '../shared/window-open-policy'
import { cancelRendererPrompt, requestRendererPrompt, requestRendererPromptValue, showRendererNotification } from './ui-bridge'
import { installPageDialogs } from './page-dialogs'
import { configureUnloadGuard, installUnloadGuard } from './unload-guard'
import { registerLocalFileProtocol } from './local-files'
import { configureSpellcheck, registerSpellcheckSession } from './spellcheck'
import { clearHttpsUpgradeExemptions, isHostExemptFromHttpsUpgrade, recordHttpsUpgrade } from './https-upgrades'
import { onPrivateSessionEnded } from './session-persistence'
import { isLocalFileTabUrl, isViewSourceWebUrl } from '../shared/local-files.ts'
import { appChromeCsp } from './csp'
import { originFromPermissionUrl } from './permission-policy'
import { configureSitePermissions, deviceKindAllowed, installSitePermissionHandlers, permissionStatesForWebContents, storageAccessGrantedFor } from './permissions/site-permissions'
import { installBluetoothChooser, installDeviceChoosers, type DeviceChooserDependencies } from './device-chooser'
import { recordCertificatesForSession } from './connection-security'
import { vastDataPath } from './data-path'
import { isTrustedRendererUrl } from './ipc-security'
import { windowRegistry } from './windows/WindowRegistry'
import { shouldLoadPopupInitialUrl } from './windows/popup-initial-navigation'
import { tabOpenNavigationMetadata } from './windows/tab-open-metadata'
import { chromeWebContentsFor as selectChromeWebContents } from './windows/web-contents-routing'
import { recordDiagnosticsEvent } from './diagnostics-events'
import { mutateSitePermissions } from './storage'
import { avidaeAuthorizationHeader } from './avidae-auth'
import { clearExternalProtocolRequestsForContents, requestExternalProtocolOpen } from './external-protocol'
import {
  installGuestRuntimeEventHandling,
  isGuestKeyboardLockActive,
  noteGuestExclusiveAccessGranted,
  protectGuestMediaCapture,
  trackCapturedGuest
} from './guest-runtime-events'
import {
  closePickerPreviews,
  desktopShareSources,
  desktopSourcesNeedSystemPicker,
  isRegisteredBrowserTab,
  openPickerPreviews,
  registerBrowserTabGuest,
  shareableTabsFor,
  systemAudioUnavailableReason,
  systemPickedSource,
  waitForTabFrame
} from './screen-share-sources'
import { cleanTrackingUrl, hostMatchesList } from '../shared/url-cleaning'
import { shouldBlockThirdPartyCookieHeaders } from '../shared/cookie-policy'
import { buildFingerprintingProtectionScript } from '../shared/fingerprinting'
import { checkpointPersistentBrowserSessions, persistentBrowserSessions } from './session-continuity'
import { classifyPdfNavigationResponse, pdfAttachmentHeaders } from '../shared/pdf-navigation-policy'
import { registerPdfNavigationResponse } from './pdf-resources'
import { blockedTopLevelNavigationReplacement, isAllowedChromeExtensionSubframeRedirect } from '../shared/top-level-navigation-policy'

const diagnosticLogChains = new Map<string, Promise<void>>()

function appendDiagnosticLog(filename: string, message: string): void {
  const root = join(vastDataPath(), 'Logs')
  const previous = diagnosticLogChains.get(filename) ?? Promise.resolve()
  const next = previous
    .then(async () => {
      await mkdir(root, { recursive: true })
      await appendFile(join(root, filename), `[${new Date().toISOString()}] ${message}\n`, 'utf8')
    })
    .catch(() => undefined)
  diagnosticLogChains.set(filename, next)
  void next.finally(() => {
    if (diagnosticLogChains.get(filename) === next) diagnosticLogChains.delete(filename)
  })
}

function logOAuthPopupFlow(message: string): void {
  appendDiagnosticLog('google-auth.log', message)
}

function logScreenShareFlow(message: string): void {
  appendDiagnosticLog('screen-share.log', message)
}

function writeSpoofingDebug(message: string): void {
  appendDiagnosticLog('spoofing.log', message)
}

function protocolOf(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).protocol
  } catch {
    return null
  }
}

export function isSafeWebUrl(rawUrl: string): boolean {
  if (blockedTopLevelNavigationReplacement(rawUrl)) return false
  const protocol = protocolOf(rawUrl)
  if (!protocol) return false
  if (BLOCKED_INTERNAL_PROTOCOLS.includes(protocol)) return false
  return protocol === 'http:' || protocol === 'https:'
}

function redactedUrlForLog(rawUrl: string | undefined): string {
  if (!rawUrl) return 'about:blank'
  if (rawUrl === 'about:blank') return rawUrl
  return redactOAuthUrl(rawUrl)
}

function sessionScopeForLog(targetSession: Session | undefined): string {
  if (!targetSession) return 'session=unknown'
  try {
    if (targetSession === session.defaultSession) return 'partition=default persistent=true'
    return `partition=inherited persistent=${typeof targetSession.isPersistent === 'function' ? targetSession.isPersistent() : 'unknown'}`
  } catch {
    return 'session=unknown'
  }
}

const configuredTrackerSessions = new Set<Session>()
const configuredSpoofingSessions = new Set<Session>()
const vastSpoofingDebuggerTargets = new WeakSet<Electron.WebContents>()
const configuredPermissionSessions = new Set<Session>()
const configuredDisplayMediaSessions = new Set<Session>()
const configuredHeaderSessions = new Set<Session>()
const sessionIdentityScopes = new WeakMap<Session, string>()
const configuredIdentityProxies = new WeakMap<Session, string>()
const trustedInternalNavigationWebContents = new Set<number>()
const trustedOAuthPopupWebContents = new Set<number>()
const guardedPopupWebContents = new Set<number>()
const authCompatibilityWebContents = new Map<number, OAuthPopupWindowContext>()
const directAuthOpeners = new Set<number>()
let securitySettings: (() => BrowserSettings) | undefined
let securityDataSaved: ((data: PersistedData) => void) | undefined
let sessionSecurityListenersRegistered = false
let sessionConfigurationListenerRegistered = false
let cleanDefaultUserAgent = ''
let nativeDefaultUserAgent = ''
let constructingAuthWindowContext: OAuthPopupWindowContext | undefined
let lastGoogleAuthStatus = 'not-started'
let lastGoogleAuthPartition = 'default'
let defaultChromiumIdentity: ChromiumIdentity = buildDefaultChromiumIdentity({
  chromeVersion: process.versions.chrome,
  platform: process.platform
})

function currentSecurityWindow(): BrowserWindow | undefined {
  return windowRegistry.focusedVastWindow()
}

function ownerWindowForWebContents(contents?: Electron.WebContents): BrowserWindow | undefined {
  return windowRegistry.vastWindowForWebContents(contents)
}

function chromeWebContentsFor(opener: Electron.WebContents): Electron.WebContents | undefined {
  return selectChromeWebContents(
    opener as Electron.WebContents & { hostWebContents?: Electron.WebContents },
    () => ownerWindowForWebContents(opener)?.webContents
  ) as Electron.WebContents | undefined
}

function dispatchBrowserTabOpenRequest(
  opener: Electron.WebContents,
  request: BrowserTabOpenRequest,
  source: 'guest' | 'popup' | 'renderer'
): boolean {
  const receiver = chromeWebContentsFor(opener)
  const metadataSummary = `referrer=${request.navigation?.referrer ? 'present' : 'absent'} post=${request.navigation?.postBody ? 'present' : 'absent'}`
  if (receiver) {
    receiver.send('vast:browser:open-tab', request)
    logOAuthPopupFlow(
      `tab route delivered source=${source} opener=${opener.id} receiver=${receiver.id} disposition=${request.disposition} ${metadataSummary} url=${redactedUrlForLog(request.url)}`
    )
    return true
  }

  logOAuthPopupFlow(
    `tab route undeliverable source=${source} opener=${opener.id} disposition=${request.disposition} ${metadataSummary} url=${redactedUrlForLog(request.url)}`
  )
  void recordDiagnosticsEvent(source === 'renderer' ? 'window' : 'guest', 'tab-open-undeliverable', {
    openerWebContentsId: opener.id,
    disposition: request.disposition,
    url: redactedUrlForLog(request.url)
  })
  return false
}

export function dispatchExtensionCompatibilityTabOpen(
  targetWindow: BrowserWindow,
  request: BrowserTabOpenRequest
): boolean {
  if (targetWindow.isDestroyed() || targetWindow.webContents.isDestroyed()) return false
  return dispatchBrowserTabOpenRequest(targetWindow.webContents, request, 'renderer')
}

function replaceBlockedTopLevelNavigation(contents: Electron.WebContents, attemptedUrl: string): boolean {
  const replacement = blockedTopLevelNavigationReplacement(attemptedUrl)
  if (!replacement) return false
  const isGuest = Boolean((contents as Electron.WebContents & { hostWebContents?: Electron.WebContents }).hostWebContents)
  dispatchBrowserTabOpenRequest(contents, {
    url: replacement,
    ...(isGuest ? { sourceWebContentsId: contents.id } : {}),
    disposition: isGuest ? 'current-tab' : 'foreground-tab',
    activate: true
  }, isGuest ? 'guest' : 'popup')
  return true
}

function currentSecuritySettings(): BrowserSettings {
  return (securitySettings ?? (() => DEFAULT_SETTINGS))()
}

function isLocalHttpHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
}

const blockedRequestCounts = new Map<number, { trackers: number }>()

// Real popup windows keep native browsing-context semantics, so a misbehaving
// page could otherwise spawn them without bound. Chromium's popup blocker is
// stricter than this; Vast keeps a per-opener quota instead.
const MAX_POPUP_WINDOWS_PER_OPENER = 4
const popupWindowsByOpener = new Map<number, Set<number>>()

function popupQuotaAvailable(openerId: number): boolean {
  const open = popupWindowsByOpener.get(openerId)
  return !open || open.size < MAX_POPUP_WINDOWS_PER_OPENER
}

function registerPopupWindow(openerId: number | undefined, windowId: number): void {
  if (!openerId) return
  const open = popupWindowsByOpener.get(openerId) ?? new Set<number>()
  open.add(windowId)
  popupWindowsByOpener.set(openerId, open)
}

function unregisterPopupWindow(openerId: number | undefined, windowId: number): void {
  if (!openerId) return
  const open = popupWindowsByOpener.get(openerId)
  if (!open) return
  open.delete(windowId)
  if (open.size === 0) popupWindowsByOpener.delete(openerId)
}

function requestTopLevelUrl(details: { url: string; resourceType: string; webContentsId?: number }): string | undefined {
  return details.resourceType === 'mainFrame'
    ? details.url
    : typeof details.webContentsId === 'number'
      ? webContents.fromId(details.webContentsId)?.getURL()
      : undefined
}

function requestTopLevelOrigin(details: { url: string; resourceType: string; webContentsId?: number }): string | undefined {
  const candidate = requestTopLevelUrl(details)
  if (!candidate) return undefined
  try {
    const parsed = new URL(candidate)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined
  } catch {
    return undefined
  }
}

function siteInterventionsDisabled(details: { url: string; resourceType: string; webContentsId?: number }, disabledOrigins: readonly string[]): boolean {
  const origin = requestTopLevelOrigin(details)
  return Boolean(origin && disabledOrigins.includes(origin))
}

function httpsUpgradeUrl(rawUrl: string, targetSession?: Session): string | undefined {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' || isLocalHttpHost(parsed.hostname)) return undefined
    // The person chose "Continue to HTTP site" for this host in this session.
    if (isHostExemptFromHttpsUpgrade(targetSession, parsed.hostname)) return undefined
    parsed.protocol = 'https:'
    const upgraded = parsed.toString()
    recordHttpsUpgrade(rawUrl, upgraded)
    return upgraded
  } catch {
    return undefined
  }
}

function isSafeOAuthPopupNavigationUrl(url: string): boolean {
  if (url === 'about:blank') return true
  const protocol = protocolOf(url)
  if (protocol === 'file:' || protocol === 'javascript:' || protocol === 'data:' || protocol === 'blob:' || protocol === 'chrome:' || protocol === 'devtools:') {
    return false
  }
  return isSafeWebUrl(url)
}

// The window opens while extensions are still being restored. Web requests
// from tabs wait until that finishes (capped), so no page loads without its
// extensions: ad blocking, password managers, content scripts.
let tabRequestHold: Promise<void> | null = null

export function holdTabRequestsUntil(ready: Promise<unknown>, maxMs = 15_000): void {
  const settled = Promise.race([
    ready.then(() => undefined, () => undefined),
    new Promise<void>((resolve) => { setTimeout(resolve, maxMs).unref() })
  ])
  const hold: Promise<void> = settled.then(() => {
    if (tabRequestHold === hold) tabRequestHold = null
  })
  tabRequestHold = hold
}

function heldUntilExtensionsReady(details: Electron.OnBeforeRequestListenerDetails): boolean {
  if (!tabRequestHold || typeof details.webContentsId !== 'number' || !/^(?:https?|wss?):/i.test(details.url)) return false
  return webContents.fromId(details.webContentsId)?.getType() === 'webview'
}

function configureTrackerBlocking(targetSession: Session, getSettings: () => BrowserSettings): void {
  if (configuredTrackerSessions.has(targetSession)) return
  configuredTrackerSessions.add(targetSession)
  const isTemporarySession = typeof targetSession.isPersistent === 'function' && !targetSession.isPersistent()
  let cachedSettings: BrowserSettings | undefined
  let requestPolicy: {
    httpsOnlyMode: boolean
    trackerBlocking: boolean
    disabledOrigins: readonly string[]
    settings: BrowserSettings
  }
  const currentPolicy = (): typeof requestPolicy => {
    const settings = getSettings()
    if (settings !== cachedSettings) {
      cachedSettings = settings
      requestPolicy = {
        httpsOnlyMode: settings.security.httpsOnlyMode,
        trackerBlocking: isTemporarySession || settings.privacy.blockTrackers,
        disabledOrigins: settings.privacy.siteInterventionsDisabled,
        settings
      }
    }
    return requestPolicy
  }
  targetSession.webRequest.onBeforeRequest(function onBeforeRequest(details, callback) {
    if (heldUntilExtensionsReady(details)) {
      void tabRequestHold!.then(() => onBeforeRequest(details, callback))
      return
    }
    if (details.resourceType === 'mainFrame') {
      const replacement = blockedTopLevelNavigationReplacement(details.url)
      if (replacement) {
        const contents = typeof details.webContentsId === 'number' ? webContents.fromId(details.webContentsId) : undefined
        if (contents) replaceBlockedTopLevelNavigation(contents, details.url)
        callback({ cancel: true })
        return
      }
    }
    const authWindow = typeof details.webContentsId === 'number' && authCompatibilityWebContents.has(details.webContentsId)
    const topLevelUrl = requestTopLevelUrl(details)
    if (shouldBypassVastInterference({ url: details.url, topLevelUrl, authWindow })) {
      callback({})
      return
    }
    const policy = currentPolicy()
    if (typeof details.webContentsId === 'number' && details.resourceType === 'mainFrame') {
      blockedRequestCounts.set(details.webContentsId, { trackers: 0 })
    }
    if (siteInterventionsDisabled(details, policy.disabledOrigins)) {
      callback({})
      return
    }
    if (policy.settings.privacy.stripTrackingParameters && details.resourceType === 'mainFrame') {
      const cleaned = cleanTrackingUrl(details.url, policy.settings.privacy.stripAffiliateParameters)
      if (cleaned.changed) {
        callback({ redirectURL: cleaned.url })
        return
      }
    }
    if (policy.httpsOnlyMode && details.resourceType === 'mainFrame') {
      const redirectURL = httpsUpgradeUrl(details.url, targetSession)
      if (redirectURL) {
        callback({ redirectURL })
        return
      }
    }
    const trackerBlocked = policy.trackerBlocking && isTrackerUrl(details.url)
    if (trackerBlocked) {
      if (typeof details.webContentsId === 'number' && details.webContentsId > 0) {
        const counts = blockedRequestCounts.get(details.webContentsId) ?? { trackers: 0 }
        blockedRequestCounts.set(details.webContentsId, {
          trackers: counts.trackers + Number(trackerBlocked)
        })
      }
      callback({ cancel: true })
      return
    }
    void extensionNetworkDecision(targetSession, details, topLevelUrl || details.referrer).then(callback, () => callback({}))
  })
}

function configureSpoofingForSession(targetSession: Session, getSettings: () => BrowserSettings): void {
  if (configuredSpoofingSessions.has(targetSession)) return
  configuredSpoofingSessions.add(targetSession)
  let cachedSettings: BrowserSettings | undefined
  let cachedSpoofing: ReturnType<typeof spoofingFromSettings>
  targetSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const authWindow = typeof details.webContentsId === 'number' && authCompatibilityWebContents.has(details.webContentsId)
    const topLevelUrl = requestTopLevelUrl(details)
    if (shouldBypassVastInterference({ url: details.url, topLevelUrl, authWindow })) {
      callback({ requestHeaders: details.requestHeaders })
      return
    }
    const settings = getSettings()
    if (siteInterventionsDisabled(details, settings.privacy.siteInterventionsDisabled)) {
      callback({ requestHeaders: details.requestHeaders })
      return
    }
    if (settings !== cachedSettings) {
      cachedSettings = settings
      cachedSpoofing = spoofingFromSettings(settings)
    }
    const spoofing = cachedSpoofing
    const requestHeaders = spoofing.enabled
      ? buildSpoofingHeaders(spoofing, details.requestHeaders, process.versions.chrome)
      : buildDefaultChromiumRequestHeaders(defaultChromiumIdentity, details.requestHeaders)
    const thirdPartyCookiesBlocked = settings.privacy.blockThirdPartyCookies
    if (shouldBlockThirdPartyCookieHeaders({
      requestUrl: details.url,
      topLevelUrl,
      resourceType: details.resourceType,
      enabled: thirdPartyCookiesBlocked,
      exceptions: settings.privacy.cookieExceptions,
      authWindow
    }) && !storageAccessGrantedFor(targetSession, details.url, topLevelUrl ?? '')) {
      for (const name of Object.keys(requestHeaders)) {
        if (name.toLowerCase() === 'cookie') delete requestHeaders[name]
      }
    }
    const avidaeAuthorization = avidaeAuthorizationHeader(details.url, details.webContentsId)
    if (avidaeAuthorization) requestHeaders.Authorization = avidaeAuthorization
    callback({ requestHeaders })
  })
}

/** Camera/microphone (`media`) or screen capture (`display-capture`, Electron 45+). */
function webRtcBlockedFor(origin: string, settings: BrowserSettings): boolean {
  return settings.privacy.webRtcPolicy === 'disabled' && !hostMatchesList(origin, settings.privacy.webRtcExceptions)
}

// Site permission prompts and decisions live in ./permissions/site-permissions;
// this wires them to Vast's windows, prompts and storage.
configureSitePermissions({
  settings: () => currentSecuritySettings(),
  workspaceScope: (target) => sessionIdentityScopes.get(target),
  ownerWindow: (contents) => ownerWindowForWebContents(contents ?? undefined),
  requestPrompt: (window, prompt, timeoutMs) => requestRendererPrompt(window, prompt, timeoutMs),
  cancelPrompt: (id) => { cancelRendererPrompt(id) },
  mutateDurable: async (mutate) => {
    const next = await mutateSitePermissions(mutate)
    securityDataSaved?.(next)
    windowRegistry.broadcast('vast:settings-saved')
    windowRegistry.broadcast('vast:site-permissions-changed', next.settings.security.sitePermissions)
    return next.settings.security.sitePermissions
  },
  forcedDecision: (origin, kind, settings) => {
    if ((kind === 'camera' || kind === 'microphone') && webRtcBlockedFor(origin, settings)) return false
    if (kind === 'geolocation') {
      const spoofing = spoofingFromSettings(settings)
      if (spoofing.enabled && spoofing.location.mode === 'fixed') return true
    }
    return undefined
  },
  onMediaGranted: (contents) => protectGuestMediaCapture(contents),
  onExclusiveAccessGranted: (contents, kind) => noteGuestExclusiveAccessGranted(contents, kind),
  notify: (window, message) => showRendererNotification(window, message)
})

function configurePermissionsForSession(targetSession: Session): void {
  if (configuredPermissionSessions.has(targetSession)) return
  configuredPermissionSessions.add(targetSession)
  installSitePermissionHandlers(targetSession)
  recordCertificatesForSession(targetSession)
  installDeviceChoosers(targetSession, deviceChooserDependencies)
  registerLocalFileProtocol(targetSession)
  registerSpellcheckSession(targetSession)
}

const deviceChooserDependencies: DeviceChooserDependencies = {
  ownerWindow: (contents) => ownerWindowForWebContents(contents),
  focusedWindow: () => windowRegistry.focusedVastWindow(),
  requestPrompt: (window, prompt, timeoutMs) => requestRendererPromptValue(window, prompt, timeoutMs),
  kindAllowed: (contents, origin, kind) => deviceKindAllowed(contents, origin, kind)
}

type ScreenShareTarget =
  | { kind: 'tab'; tabContentsId: number }
  | { kind: 'window' | 'screen'; desktopSource?: Electron.DesktopCapturerSource; systemPicker?: true }
type ScreenShareSelection = ScreenShareTarget & { includeAudio: boolean }

function configureDisplayMediaForSession(targetSession: Session): void {
  if (configuredDisplayMediaSessions.has(targetSession)) return
  configuredDisplayMediaSessions.add(targetSession)

  targetSession.setDisplayMediaRequestHandler((request, callback) => {
    let completed = false
    const finish = (streams: Electron.Streams): void => {
      if (completed) return
      completed = true
      callback(streams)
    }

    const frame = request.frame
    const origin = originFromPermissionUrl(request.securityOrigin)
    const requestingContents = frame ? webContents.fromFrame(frame) : undefined
    const window = ownerWindowForWebContents(requestingContents)
    if (
      !frame ||
      frame.detached ||
      !origin ||
      originFromPermissionUrl(frame.origin) !== origin ||
      !requestingContents ||
      requestingContents.isDestroyed() ||
      !window ||
      !request.videoRequested ||
      !request.userGesture
    ) {
      logScreenShareFlow(`request denied origin=${origin ?? 'invalid'} reason=invalid-context-or-missing-user-gesture`)
      try {
        finish({})
      } catch {
        // Electron also throws locally while rejecting getDisplayMedia.
      }
      return
    }

    const requestId = randomUUID()
    const selectionById = new Map<string, ScreenShareSelection>()
    const invalidate = (): void => {
      cancelRendererPrompt(requestId)
      closePickerPreviews(requestId)
      logScreenShareFlow(`request cancelled origin=${origin} reason=context-invalidated`)
      try {
        finish({})
      } catch {
        // The website receives a rejected getDisplayMedia promise.
      }
    }
    const onNavigation = (_event: Electron.Event, _url: string, _isInPlace: boolean, isMainFrame: boolean): void => {
      if (isMainFrame) invalidate()
    }
    requestingContents.on('did-start-navigation', onNavigation)
    requestingContents.once('destroyed', invalidate)
    requestingContents.once('render-process-gone', invalidate)
    window.once('closed', invalidate)

    // Every source gets unguessable action ids: one to share it without audio
    // and, when it can carry audio, one to share it with audio. The picker's
    // audio switch only decides which of the two ids it answers with.
    const offer = (selection: ScreenShareTarget, withAudio: boolean): { id: string; audioId?: string } => {
      const id = randomUUID()
      selectionById.set(id, { ...selection, includeAudio: false })
      if (!withAudio) return { id }
      const audioId = randomUUID()
      selectionById.set(audioId, { ...selection, includeAudio: true })
      return { id, audioId }
    }
    const systemAudio = request.audioRequested && process.platform === 'win32'
    const systemPicker = desktopSourcesNeedSystemPicker()

    logScreenShareFlow(`request opened origin=${origin} contents=${requestingContents.id} audioRequested=${request.audioRequested} systemPicker=${systemPicker}`)
    const tabs = shareableTabsFor(requestingContents)
    void (systemPicker ? Promise.resolve([]) : desktopShareSources())
      .then(async (desktopSources) => {
        if (completed) return undefined
        // Tab previews are fetched live for the selected tab only (see
        // previewPickerTab): a background tab has no frame to show until
        // it is painted.
        const tabBySourceId = new Map<string, number>()
        const sources: UiScreenShareSource[] = tabs.map((tab) => {
          const ids = offer({ kind: 'tab', tabContentsId: tab.contents.id }, request.audioRequested)
          tabBySourceId.set(ids.id, tab.contents.id)
          return {
            kind: 'tab' as const,
            ...ids,
            label: tab.title,
            detail: tab.detail,
            iconUrl: tab.faviconUrl
          }
        })
        openPickerPreviews(requestId, window.webContents.id, requestingContents, tabBySourceId)
        if (systemPicker) {
          for (const kind of ['window', 'screen'] as const) {
            sources.push({
              kind,
              ...offer({ kind, systemPicker: true }, false),
              label: kind === 'window' ? 'Choose a window' : 'Choose a screen',
              detail: 'Opens your desktop\'s sharing dialog',
              systemPicker: true
            })
          }
        } else {
          for (const desktop of desktopSources) {
            sources.push({
              kind: desktop.kind,
              ...offer({ kind: desktop.kind, desktopSource: desktop.source }, systemAudio),
              label: desktop.source.name || (desktop.kind === 'screen' ? 'Entire screen' : 'Unnamed window'),
              iconUrl: desktop.iconUrl,
              thumbnailDataUrl: desktop.thumbnailDataUrl
            })
          }
        }

        if (sources.length === 0) {
          logScreenShareFlow(`request denied origin=${origin} reason=no-sources`)
          return undefined
        }

        return await requestRendererPrompt(window, {
          id: requestId,
          tone: 'question',
          title: 'Choose what to share',
          message: 'The site will see the contents of what you share.',
          screenShare: {
            origin,
            sources,
            audioRequested: request.audioRequested,
            systemAudioUnavailableReason: systemAudioUnavailableReason()
          },
          actions: [{ id: 'cancel', label: 'Cancel', tone: 'default' }]
        }, 300_000)
      })
      .then(async (choice) => {
        if (completed || !choice || choice === 'cancel') {
          if (!completed) {
            logScreenShareFlow(`request cancelled origin=${origin} reason=user-or-timeout`)
            try {
              finish({})
            } catch {
              // The website receives a rejected getDisplayMedia promise.
            }
          }
          return
        }
        const selected = selectionById.get(choice)
        const contextIsValid = (): boolean =>
          !completed &&
          !frame.detached &&
          !requestingContents.isDestroyed() &&
          !window.isDestroyed() &&
          ownerWindowForWebContents(requestingContents) === window &&
          originFromPermissionUrl(frame.origin) === origin
        const deny = (reason: string): void => {
          logScreenShareFlow(`request denied origin=${origin} reason=${reason}`)
          try {
            finish({})
          } catch {
            // The website receives a rejected getDisplayMedia promise.
          }
        }
        if (!selected || !contextIsValid()) {
          deny('stale-or-invalid-selection')
          return
        }

        if (selected.kind === 'tab') {
          // Re-check the tab at the moment of sharing: it may have closed,
          // crashed or left the session while the picker was open.
          const tab = shareableTabsFor(requestingContents).find((candidate) => candidate.contents.id === selected.tabContentsId)?.contents
          if (!tab || !isRegisteredBrowserTab(tab)) {
            deny('tab-gone')
            return
          }
          // Mark the tab shared before the picker's preview releases it, so it
          // keeps painting without a hide/show flicker that stalls capture,
          // and hand it over only once it has a frame to send.
          trackCapturedGuest(tab)
          closePickerPreviews(requestId)
          const painted = await waitForTabFrame(tab)
          if (!contextIsValid() || !isRegisteredBrowserTab(tab)) {
            deny('stale-or-invalid-selection')
            return
          }
          logScreenShareFlow(`request granted origin=${origin} sourceType=tab audio=${selected.includeAudio} painted=${painted}`)
          protectGuestMediaCapture(requestingContents)
          finish({
            video: tab.mainFrame,
            // Tab audio keeps playing locally, as in Chrome; Electron would
            // otherwise mute the shared tab for the person sharing it.
            ...(selected.includeAudio ? { audio: tab.mainFrame, enableLocalEcho: true } : {})
          })
          return
        }

        closePickerPreviews(requestId)
        const source = selected.systemPicker ? await systemPickedSource(selected.kind) : selected.desktopSource
        if (!source || !contextIsValid()) {
          deny(source ? 'stale-or-invalid-selection' : 'system-picker-cancelled')
          return
        }
        logScreenShareFlow(`request granted origin=${origin} sourceType=${selected.kind} audio=${selected.includeAudio}`)
        protectGuestMediaCapture(requestingContents)
        finish({
          video: source,
          audio: selected.includeAudio ? 'loopback' : undefined
        })
      })
      .catch((error: unknown) => {
        if (completed) return
        const errorDetail = error instanceof Error
          ? `${error.name}:${error.message.replace(/[\r\n]+/g, ' ').slice(0, 240)}`
          : 'unknown'
        logScreenShareFlow(`request failed origin=${origin} error=${errorDetail}`)
        try {
          finish({})
        } catch {
          // Electron rejects navigator.getDisplayMedia when an empty stream is
          // returned; some runtime versions surface that rejection here too.
        }
      })
      .finally(() => {
        closePickerPreviews(requestId)
        requestingContents.removeListener('did-start-navigation', onNavigation)
        requestingContents.removeListener('destroyed', invalidate)
        requestingContents.removeListener('render-process-gone', invalidate)
        window.removeListener('closed', invalidate)
      })
  }, { useSystemPicker: process.platform === 'darwin' })
}

function configureSecurityHeaders(targetSession: Session): void {
  if (configuredHeaderSessions.has(targetSession)) return
  configuredHeaderSessions.add(targetSession)

  targetSession.webRequest.onHeadersReceived((details, callback) => {
    let responseHeaders = details.responseHeaders ?? {}
    // App chrome headers must never be injected into a website merely because
    // it is hosted on loopback. Vast supports local web apps and control panels;
    // their CSP belongs to the site. Trust only the exact packaged renderer file
    // or the configured Vite renderer origin in development.
    const isInternalResponse = isTrustedRendererUrl(details.url, {
      isPackaged: app.isPackaged,
      rendererUrl: process.env.ELECTRON_RENDERER_URL,
      packagedRendererPath: join(__dirname, '../renderer/index.html')
    })

    const settings = currentSecuritySettings()
    const authWindow = typeof details.webContentsId === 'number' && authCompatibilityWebContents.has(details.webContentsId)
    const topLevelUrl = requestTopLevelUrl(details)
    const thirdPartyCookiesBlocked = settings.privacy.blockThirdPartyCookies
    if (shouldBlockThirdPartyCookieHeaders({
      requestUrl: details.url,
      topLevelUrl,
      resourceType: details.resourceType,
      enabled: thirdPartyCookiesBlocked,
      exceptions: settings.privacy.cookieExceptions,
      authWindow
    }) && !storageAccessGrantedFor(targetSession, details.url, topLevelUrl ?? '')) {
      for (const name of Object.keys(responseHeaders)) {
        if (name.toLowerCase() === 'set-cookie') delete responseHeaders[name]
      }
    }

    if (isInternalResponse && details.resourceType === 'mainFrame') {
      responseHeaders['X-Content-Type-Options'] = ['nosniff']
      responseHeaders['X-Frame-Options'] = ['DENY']
      responseHeaders['Content-Security-Policy'] = [appChromeCsp(app.isPackaged)]
    }

    const pdf = classifyPdfNavigationResponse(details)
    const requestingContents = details.webContents ?? (
      typeof details.webContentsId === 'number' ? webContents.fromId(details.webContentsId) : undefined
    )
    if (pdf.capture && requestingContents?.hostWebContents && windowRegistry.vastWindowForWebContents(requestingContents)) {
      registerPdfNavigationResponse({
        requestId: details.id,
        guestWebContentsId: requestingContents.id,
        sourceUrl: details.url,
        filename: pdf.filename,
        mimeType: pdf.mimeType,
        contentLength: pdf.contentLength
      })
      responseHeaders = pdfAttachmentHeaders(responseHeaders, pdf.filename)
    }

    if (!shouldBypassVastInterference({ url: details.url, topLevelUrl, authWindow }) && !siteInterventionsDisabled(details, settings.privacy.siteInterventionsDisabled) && (details.resourceType === 'mainFrame' || details.resourceType === 'subFrame')) {
      void extensionNetworkDecision(targetSession, details, details.resourceType === 'mainFrame' ? details.url : topLevelUrl || details.referrer, 'headers').then(result => {
        if (result.csp) { const key = Object.keys(responseHeaders).find(key => key.toLowerCase() === 'content-security-policy') ?? 'Content-Security-Policy'; responseHeaders[key] = [...(responseHeaders[key] ?? []), result.csp] }
        callback({ responseHeaders })
      }, () => callback({ responseHeaders }))
      return
    }
    callback({ responseHeaders })
  })
}

export function allowInternalNavigationForWebContents(contents: Electron.WebContents): () => void {
  trustedInternalNavigationWebContents.add(contents.id)
  return () => trustedInternalNavigationWebContents.delete(contents.id)
}

export function setupTrackerBlocking(getSettings: () => BrowserSettings): void {
  for (const targetSession of persistentBrowserSessions()) {
    configureTrackerBlocking(targetSession, getSettings)
    configureSpoofingForSession(targetSession, getSettings)
  }
  app.on('session-created', (targetSession) => {
    configureTrackerBlocking(targetSession, getSettings)
    configureSpoofingForSession(targetSession, getSettings)
  })
}

/**
 * Strips the Electron identifier from all session user-agents so that services
 * like Google Accounts do not reject requests from Electron-based browsers.
 * This fixes blank/black pages on Gmail and other Google services that
 * redirect through accounts.google.com when they detect an Electron UA.
 */
export function setupUserAgent(getSettings?: () => BrowserSettings): void {
  nativeDefaultUserAgent ||= session.defaultSession.getUserAgent()
  defaultChromiumIdentity = buildDefaultChromiumIdentity({
    chromeVersion: process.versions.chrome,
    platform: process.platform
  })
  cleanDefaultUserAgent = defaultChromiumIdentity.userAgent
  const getUserAgent = (): string => {
    const settings = getSettings?.()
    if (!settings) return cleanDefaultUserAgent
    const spoofing = spoofingFromSettings(settings)
    return spoofing.enabled ? resolveSpoofingProfile(spoofing, process.versions.chrome).userAgent : cleanDefaultUserAgent
  }

  for (const targetSession of persistentBrowserSessions()) targetSession.setUserAgent(getUserAgent())
  app.on('session-created', (targetSession) => {
    targetSession.setUserAgent(getUserAgent())
  })
}

function userAgentForSettings(settings: BrowserSettings): string {
  const spoofing = spoofingFromSettings(settings)
  return spoofing.enabled ? resolveSpoofingProfile(spoofing, process.versions.chrome).userAgent : cleanDefaultUserAgent || session.defaultSession.getUserAgent()
}

const pendingPageFirstShortcuts = new Map<number, { timer: NodeJS.Timeout; shortcut: string }>()
let pageFirstIpcInstalled = false

function deferPageFirstShortcut(contents: Electron.WebContents, window: BrowserWindow, shortcut: string): void {
  if (!pageFirstIpcInstalled) {
    pageFirstIpcInstalled = true
    ipcMain.on('vast:guest:key-prevented', (event) => {
      const pending = pendingPageFirstShortcuts.get(event.sender.id)
      if (!pending) return
      clearTimeout(pending.timer)
      pendingPageFirstShortcuts.delete(event.sender.id)
    })
  }
  const previous = pendingPageFirstShortcuts.get(contents.id)
  if (previous) clearTimeout(previous.timer)
  const id = contents.id
  const timer = setTimeout(() => {
    pendingPageFirstShortcuts.delete(id)
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('vast:shortcut', shortcut)
  }, PAGE_FIRST_SHORTCUT_WAIT_MS)
  pendingPageFirstShortcuts.set(id, { timer, shortcut })
}

function matchesInputShortcut(input: Electron.Input, shortcut: string): boolean {
  const parts = parseShortcut(shortcut)
  if (!parts) return false
  if (parts.ctrlOrMeta !== (input.control || input.meta)) return false
  if (parts.shift !== input.shift && !(parts.key === '+' && !parts.shift && input.shift)) return false
  if (parts.alt !== input.alt) return false
  const key = normalizeShortcutKey(input.key)
  return parts.key === key || (parts.key === '+' && (key === '=' || key === '+'))
}

interface OAuthPopupWindowContext {
  opener?: Electron.WebContents
  initialUrl?: string
  disposition?: string
  frameName?: string
  directNavigation?: boolean
}

function authCompatibilityUserAgent(): string {
  // The sterile production path keeps Chromium/Electron's native identity.
  // Client Hints remain engine-owned; Vast does not rewrite them or inject a
  // JavaScript identity shim anywhere in the auth chain.
  return nativeDefaultUserAgent || cleanDefaultUserAgent || defaultChromiumIdentity.userAgent
}

function isAuthCompatibilityPopup(context: OAuthPopupWindowContext): boolean {
  return context.initialUrl === 'about:blank' || Boolean(context.initialUrl && isAuthSensitiveUrl(context.initialUrl))
}

function registerAuthCompatibilityContents(
  contents: Electron.WebContents,
  context: OAuthPopupWindowContext
): void {
  authCompatibilityWebContents.set(contents.id, context)
  contents.setUserAgent(authCompatibilityUserAgent())
  if (contents.debugger.isAttached()) {
    try {
      contents.debugger.detach()
    } catch {
      // The auth page must proceed without CDP even if a previous spoofing
      // update raced with popup registration.
    }
  }
}

export function getGoogleAuthDiagnostics(): {
  model: string
  partition: string
  chrome: string
  electron: string
  identityProfile: string
  lastStatus: string
  logPath: string
} {
  return {
    model: AUTH_COMPATIBILITY_MODEL,
    partition: lastGoogleAuthPartition,
    chrome: process.versions.chrome ?? '',
    electron: process.versions.electron ?? '',
    identityProfile: AUTH_IDENTITY_PROFILE,
    lastStatus: lastGoogleAuthStatus,
    logPath: join(vastDataPath(), 'Logs', 'google-auth.log')
  }
}

function createOAuthPopupWindow(options: BrowserWindowConstructorOptions, context: OAuthPopupWindowContext = {}): Electron.WebContents {
  const providedWebContents = (options as BrowserWindowConstructorOptions & {
    webContents?: Electron.WebContents
  }).webContents
  const hasProvidedWebContents = Boolean(providedWebContents)
  const authCompatibilityPopup = isAuthCompatibilityPopup(context)
  const parent = ownerWindowForWebContents(context.opener)
  const openerSession = context.opener && !context.opener.isDestroyed() ? context.opener.session : undefined
  const webPreferences: NonNullable<BrowserWindowConstructorOptions['webPreferences']> = {
    ...(options.webPreferences ?? {}),
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false
  }
  delete webPreferences.preload
  delete webPreferences.additionalArguments
  webPreferences.webviewTag = false
  if (openerSession) {
    webPreferences.session = openerSession
    delete (webPreferences as { partition?: string }).partition
  } else if (!webPreferences.session && !webPreferences.partition) {
    webPreferences.partition = VAST_DEFAULT_WEBVIEW_PARTITION
  }

  if (authCompatibilityPopup && providedWebContents) {
    registerAuthCompatibilityContents(providedWebContents, context)
  }

  const previousConstructionContext = constructingAuthWindowContext
  if (authCompatibilityPopup) constructingAuthWindowContext = context
  let popup: BrowserWindow
  try {
    popup = new BrowserWindow({
      ...options,
      parent,
      width: Math.max(420, Math.min(options.width ?? 520, 760)),
      height: Math.max(520, Math.min(options.height ?? 680, 860)),
      show: true,
      autoHideMenuBar: true,
      backgroundColor: '#111111',
      title: options.title || 'Sign in',
      webPreferences
    })
  } finally {
    constructingAuthWindowContext = previousConstructionContext
  }

  if (authCompatibilityPopup) {
    registerAuthCompatibilityContents(popup.webContents, context)
    lastGoogleAuthPartition = openerSession === session.defaultSession
      ? 'default'
      : openerSession?.isPersistent()
        ? 'persistent-inherited'
        : 'temporary-inherited'
    lastGoogleAuthStatus = 'popup-created'
  }

  const popupContentsId = popup.webContents.id
  windowRegistry.register(popup, 'popup')
  let lastMainFrameUrl = context.initialUrl || popup.webContents.getURL() || 'about:blank'

  guardedPopupWebContents.add(popupContentsId)
  trustedOAuthPopupWebContents.add(popupContentsId)
  logOAuthPopupFlow(
    `created popup id=${popupContentsId} auth=${authCompatibilityPopup} identity=${authCompatibilityPopup ? AUTH_IDENTITY_PROFILE : 'session-default'} debugger=${popup.webContents.debugger.isAttached()} opener=${context.opener?.id ?? 'none'} ${sessionScopeForLog(openerSession ?? popup.webContents.session)} disposition=${context.disposition ?? ''} frameName=${context.frameName ?? ''} initialUrl=${redactedUrlForLog(lastMainFrameUrl)}`
  )
  popup.once('ready-to-show', () => {
    popup.show()
    popup.focus()
  })
  registerPopupWindow(context.opener?.id, popup.id)
  popup.webContents.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
    if (!isMainFrame) return
    lastMainFrameUrl = url
    if (authCompatibilityPopup) lastGoogleAuthStatus = 'navigating'
    logOAuthPopupFlow(`popup navigate id=${popupContentsId} url=${redactedUrlForLog(url)} inPlace=${isInPlace}`)
  })
  popup.webContents.on('did-fail-load', (_event, errorCode, _errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return
    lastMainFrameUrl = validatedURL || lastMainFrameUrl
    if (authCompatibilityPopup) lastGoogleAuthStatus = `load-failed-${errorCode}`
    logOAuthPopupFlow(`popup fail id=${popupContentsId} code=${errorCode} url=${redactedUrlForLog(validatedURL)}`)
  })
  popup.webContents.on('did-finish-load', () => {
    const currentUrl = popup.webContents.getURL() || lastMainFrameUrl
    lastMainFrameUrl = currentUrl
    if (authCompatibilityPopup) lastGoogleAuthStatus = 'loaded'
    logOAuthPopupFlow(`popup loaded id=${popupContentsId} url=${redactedUrlForLog(currentUrl)}`)
  })
  popup.webContents.on('did-navigate', (_event, url) => {
    if (!context.directNavigation || !context.opener || context.opener.isDestroyed()) return
    if (!isSafeWebUrl(url) || isGoogleIdentityProviderUrl(url)) return
    lastGoogleAuthStatus = 'returning-to-opener'
    logOAuthPopupFlow(`direct auth return id=${popupContentsId} opener=${context.opener.id} url=${redactedUrlForLog(url)}`)
    void context.opener.loadURL(url)
      .then(() => {
        lastGoogleAuthStatus = 'completed-in-opener'
        if (!popup.isDestroyed()) popup.close()
      })
      .catch((error) => {
        lastGoogleAuthStatus = 'opener-return-failed'
        logOAuthPopupFlow(`direct auth return failed id=${popupContentsId} error=${error instanceof Error ? error.name : 'unknown'}`)
      })
  })
  popup.on('closed', () => {
    unregisterPopupWindow(context.opener?.id, popup.id)
    guardedPopupWebContents.delete(popupContentsId)
    trustedOAuthPopupWebContents.delete(popupContentsId)
    authCompatibilityWebContents.delete(popupContentsId)
    if (context.directNavigation && context.opener) directAuthOpeners.delete(context.opener.id)
    if (authCompatibilityPopup && lastGoogleAuthStatus !== 'completed-in-opener') {
      lastGoogleAuthStatus = 'closed'
    }
    logOAuthPopupFlow(`closed popup id=${popupContentsId} lastUrl=${redactedUrlForLog(lastMainFrameUrl)}`)
  })
  setTimeout(() => {
    if (!popup.isDestroyed()) {
      popup.show()
      popup.focus()
    }
  }, 80)

  if (shouldLoadPopupInitialUrl(context.initialUrl, hasProvidedWebContents, isSafeWebUrl)) {
    const initialUrl = context.initialUrl
    void popup.loadURL(initialUrl).catch((error) => {
      logOAuthPopupFlow(
        `popup initial load failed id=${popupContentsId} url=${redactedUrlForLog(initialUrl)} error=${error instanceof Error ? error.message : String(error)}`
      )
    })
  }

  return popup.webContents
}

export function createInternalGoogleAuthTestWindow(): Electron.WebContents {
  return createOAuthPopupWindow(
    {
      width: 520,
      height: 680,
      webPreferences: {
        session: session.defaultSession,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false
      }
    },
    {
      initialUrl: 'https://accounts.google.com/ServiceLogin?hl=en',
      disposition: 'internal-email-only-check',
      frameName: 'vast-google-auth'
    }
  )
}

export function applySpoofingToWebContents(
  contents: Electron.WebContents,
  settings: BrowserSettings = currentSecuritySettings(),
  navigationUrl = contents.getURL()
): void {
  if (contents.isDestroyed()) return
  if (authCompatibilityWebContents.has(contents.id)) {
    contents.setUserAgent(authCompatibilityUserAgent())
    if (vastSpoofingDebuggerTargets.has(contents) && contents.debugger.isAttached()) {
      try {
        contents.debugger.detach()
        vastSpoofingDebuggerTargets.delete(contents)
      } catch {
        // Auth compatibility windows never retain a CDP attachment.
      }
    }
    return
  }
  const spoofing = spoofingFromSettings(settings)
  const eligibleTarget = contents.getType() === 'webview' && /^https?:/i.test(navigationUrl)
  try {
    if (!spoofing.enabled || !eligibleTarget) {
      if (vastSpoofingDebuggerTargets.has(contents) && contents.debugger.isAttached()) {
        contents.debugger.detach()
        vastSpoofingDebuggerTargets.delete(contents)
      }
      return
    }

    if (!contents.debugger.isAttached()) {
      contents.debugger.attach('1.3')
      vastSpoofingDebuggerTargets.add(contents)
    } else if (!vastSpoofingDebuggerTargets.has(contents)) {
      // Never take over or detach a debugger owned by DevTools/another feature.
      writeSpoofingDebug(`native emulation skipped for contents=${contents.id}: debugger already attached`)
      return
    }
    const config = documentSpoofingConfig(spoofing, process.versions.chrome)
    if (!config) return
    const commands: Array<Promise<unknown>> = [
      contents.debugger.sendCommand('Emulation.setUserAgentOverride', {
        userAgent: config.profile.userAgent,
        acceptLanguage: config.languages.join(','),
        platform: config.profile.platform,
        ...(config.profile.brands.length > 0 ? {
          userAgentMetadata: {
            brands: config.profile.brands,
            fullVersionList: config.fullVersionList,
            fullVersion: config.fullVersion,
            platform: config.profile.secChUaPlatform,
            platformVersion: config.profile.secChUaPlatform === 'Windows' ? '15.0.0' : '14.0.0',
            architecture: 'x86',
            model: '',
            mobile: config.profile.mobile,
            bitness: '64',
            wow64: false
          }
        } : {})
      }),
      contents.debugger.sendCommand('Emulation.setLocaleOverride', { locale: config.languages[0] }),
      contents.debugger.sendCommand('Emulation.setTimezoneOverride', { timezoneId: config.timezone }),
      contents.debugger.sendCommand('Emulation.setHardwareConcurrencyOverride', { hardwareConcurrency: config.hardwareConcurrency }),
      config.location.mode === 'fixed'
        ? contents.debugger.sendCommand('Emulation.setGeolocationOverride', {
            latitude: config.location.latitude,
            longitude: config.location.longitude,
            accuracy: config.location.accuracy
          })
        : contents.debugger.sendCommand('Emulation.clearGeolocationOverride')
    ]
    void Promise.allSettled(commands).then((results) => {
      const failures = results.filter((result) => result.status === 'rejected')
      if (failures.length > 0) writeSpoofingDebug(`native emulation partially failed for contents=${contents.id}: ${failures.length}/${results.length} commands rejected`)
    })
  } catch (error) {
    writeSpoofingDebug(`native emulation failed for contents=${contents.id}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function applySpoofingToAllWebContents(settings: BrowserSettings = currentSecuritySettings(), reloadDocuments = false): void {
  const userAgent = userAgentForSettings(settings)
  session.defaultSession.setUserAgent(userAgent)
  for (const contents of webContents.getAllWebContents()) {
    if (authCompatibilityWebContents.has(contents.id)) {
      contents.setUserAgent(authCompatibilityUserAgent())
      applySpoofingToWebContents(contents, settings)
      continue
    }
    try {
      contents.session.setUserAgent(userAgent)
    } catch {
      // Some destroyed/internal contents can reject session updates.
    }
    applySpoofingToWebContents(contents, settings)
    if (reloadDocuments && contents.getType() === 'webview' && /^https?:/i.test(contents.getURL())) {
      try {
        contents.reload()
      } catch {
        // A guest can disappear while settings are being persisted.
      }
    }
  }
}

function installWindowOpenRouting(contents: Electron.WebContents): void {
  contents.setWindowOpenHandler((details) => {
    const { url, disposition, frameName, features, referrer, postBody } = details
    const isWebviewGuest = Boolean(
      (contents as Electron.WebContents & { hostWebContents?: Electron.WebContents }).hostWebContents
    )
    const isRealPopup = trustedOAuthPopupWebContents.has(contents.id)
    const bypassVastInterference = shouldBypassVastInterference({
      url,
      authWindow: authCompatibilityWebContents.has(contents.id)
    })
    logOAuthPopupFlow(
      `window-open received contents=${contents.id} guest=${isWebviewGuest} popup=${isRealPopup} disposition=${disposition} frameName=${frameName || ''} referrer=${referrer?.url ? 'present' : 'absent'} post=${postBody ? 'present' : 'absent'} url=${redactedUrlForLog(url)}`
    )

    if (replaceBlockedTopLevelNavigation(contents, url)) return { action: 'deny' }

    if (isWebviewGuest || isRealPopup) {
      if (requestExternalProtocolOpen(contents, url)) return { action: 'deny' }
      const settings = currentSecuritySettings()

      const route = routeWebviewWindowOpen({
        url,
        disposition,
        frameName,
        features
      })
      logOAuthPopupFlow(
        `webview window.open route=${route} opener=${contents.id} ${sessionScopeForLog(contents.session)} disposition=${disposition} frameName=${frameName || ''} url=${redactedUrlForLog(url)} features=${features || ''}`
      )
      if (route === 'popup-window') {
        if (!popupQuotaAvailable(contents.id)) {
          logOAuthPopupFlow(`popup quota exceeded opener=${contents.id} disposition=${disposition} url=${redactedUrlForLog(url)}`)
          return { action: 'deny' }
        }
        return {
          action: 'allow',
          createWindow: (popupOptions) =>
            createOAuthPopupWindow(popupOptions, {
              opener: contents,
              initialUrl: url,
              disposition,
              frameName
            }),
          overrideBrowserWindowOptions: {
            width: 520,
            height: 640,
            autoHideMenuBar: true,
            webPreferences: {
              partition: VAST_DEFAULT_WEBVIEW_PARTITION,
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
              webSecurity: true,
              allowRunningInsecureContent: false
            }
          }
        }
      }

      if (route === 'deny') return { action: 'deny' }

      if (route === 'vast-tab' && isSafeWebUrl(url)) {
        const nextUrl = settings.security.httpsOnlyMode ? httpsUpgradeUrl(url, contents.session) ?? url : url
        dispatchBrowserTabOpenRequest(contents, {
          url: nextUrl,
          sourceWebContentsId: isWebviewGuest ? contents.id : undefined,
          disposition,
          activate: disposition !== 'background-tab',
          navigation: tabOpenNavigationMetadata({ referrer, postBody })
        }, isWebviewGuest ? 'guest' : 'popup')
      }

      return { action: 'deny' }
    }

    if (isSafeWebUrl(url)) {
      const nextUrl = currentSecuritySettings().security.httpsOnlyMode ? httpsUpgradeUrl(url, contents.session) ?? url : url
      dispatchBrowserTabOpenRequest(contents, {
        url: nextUrl,
        disposition,
        activate: disposition !== 'background-tab'
      }, 'renderer')
    }
    return { action: 'deny' }
  })
}

export function setupWindowSecurity(
  mainWindow: BrowserWindow,
  getSettings: () => BrowserSettings,
  onDataSaved?: (data: PersistedData) => void,
  extensionManager?: Pick<import('./extensions/extension-manager').ExtensionManager, 'ensureForPartition' | 'authorizeSurfaceAttachment' | 'bindPreparedSurface' | 'isAllowedSurfaceNavigation' | 'attachCompatibilityTab'>
): void {
  securitySettings = getSettings
  securityDataSaved = onDataSaved
  prepareBrowserSessionSecurity(getSettings)
  const pendingExtensionSurfaces: Array<{ partition: string; token: string }> = []

  mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    const src = typeof params.src === 'string' ? params.src : ''
    const partition = typeof params.partition === 'string' ? params.partition : ''
    const extensionSurfaceCandidate = src.startsWith('vast-extension://') || src.startsWith('chrome-extension://')
    const extensionSurface = extensionSurfaceCandidate && partition ? extensionManager?.authorizeSurfaceAttachment(src, partition) : undefined
    // about:blank is allowed as an inert initial mount: tabs replaying a
    // window.open navigation start there before loadURL commits the real
    // http(s) target, and every later navigation still passes the guards below.
    // vast-file:// is a restored or reopened local tab; its handler serves only granted folders.
    // view-source: of a web page is Chromium's inert source view (View Source, Ctrl/Cmd+U).
    if (src && src !== 'about:blank' && !isSafeWebUrl(src) && !isLocalFileTabUrl(src) && !isViewSourceWebUrl(src) && !extensionSurface) {
      event.preventDefault()
      return
    }

    configureDownloadsForSession(partition ? session.fromPartition(partition) : session.defaultSession, partition)

    if (partition && extensionManager && !extensionSurface) {
      void extensionManager.ensureForPartition(partition).catch((error) => {
        console.warn(`[extensions] Could not prepare a workspace session: ${error instanceof Error ? error.message : String(error)}`)
      })
    }

    // Replace any renderer-supplied preload with Vast's narrowly scoped guest
    // bridge. It exposes no Node or main-renderer API.
    if (extensionSurface) {
      if (extensionSurface.preload) webPreferences.preload = extensionSurface.preload
      else delete webPreferences.preload
      webPreferences.additionalArguments = [`--vast-extension-surface-token=${extensionSurface.token}`]
      pendingExtensionSurfaces.push({ partition, token: extensionSurface.token })
    }
    else webPreferences.preload = join(__dirname, '../preload/guest.js')
    webPreferences.nodeIntegration = false
    webPreferences.contextIsolation = true
    webPreferences.sandbox = true
    webPreferences.webSecurity = true
    webPreferences.allowRunningInsecureContent = false
    webPreferences.transparent = false
  })
  mainWindow.webContents.on('did-attach-webview', (_event, guestContents) => {
    configureDownloadsForSession(guestContents.session)
    const preferences = (guestContents as Electron.WebContents & { getLastWebPreferences(): Electron.WebPreferences }).getLastWebPreferences()
    const tokenArgument = preferences.additionalArguments?.find((value: string) => value.startsWith('--vast-extension-surface-token='))
    const pendingIndex = pendingExtensionSurfaces.findIndex((pending) => guestContents.session === session.fromPartition(pending.partition))
    const queuedToken = pendingIndex >= 0 ? pendingExtensionSurfaces.splice(pendingIndex, 1)[0]?.token : undefined
    const token = tokenArgument?.slice('--vast-extension-surface-token='.length) ?? queuedToken
    if (token && extensionManager?.bindPreparedSurface(guestContents, token)) return
    extensionManager?.attachCompatibilityTab(guestContents, mainWindow)
    registerBrowserTabGuest(guestContents)
    installWindowOpenRouting(guestContents)
  })

  const guardMainChromeNavigation = (event: Electron.Event, url: string): void => {
    const trusted = isTrustedRendererUrl(url, {
      isPackaged: app.isPackaged,
      rendererUrl: process.env.ELECTRON_RENDERER_URL,
      packagedRendererPath: join(__dirname, '../renderer/index.html')
    })
    if (!trusted) event.preventDefault()
  }
  mainWindow.webContents.on('will-navigate', guardMainChromeNavigation)
  mainWindow.webContents.on('will-redirect', guardMainChromeNavigation)
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  if (sessionSecurityListenersRegistered) return
  sessionSecurityListenersRegistered = true

  app.on('web-contents-created', (_event, contents) => {
    installGuestRuntimeEventHandling(contents)
    if (contents.getType() === 'webview') {
      // Tab-modal alert/confirm/prompt and "Leave site?" for browser tabs.
      contents.once('did-attach' as never, () => {
        if (contents.isDestroyed() || !ownerWindowForWebContents(contents)) return
        installPageDialogs(contents, {
          ownerWindow: (target) => ownerWindowForWebContents(target),
          requestPrompt: (window, prompt, timeoutMs) => requestRendererPromptValue(window, prompt, timeoutMs),
          cancelPrompt: (id) => { cancelRendererPrompt(id) }
        })
        installUnloadGuard(contents)
        installBluetoothChooser(contents, deviceChooserDependencies)
      })
    }
    contents.once('destroyed', () => clearExternalProtocolRequestsForContents(contents.id))
    if (constructingAuthWindowContext) {
      registerAuthCompatibilityContents(contents, constructingAuthWindowContext)
    }
    applySpoofingToWebContents(contents)
    contents.on('render-process-gone', (_goneEvent, details) => {
      const guest = Boolean((contents as Electron.WebContents & { hostWebContents?: unknown }).hostWebContents)
      void recordDiagnosticsEvent(guest ? 'guest' : 'renderer', 'render-process-gone', {
        webContentsId: contents.id,
        reason: details.reason,
        exitCode: details.exitCode
      })
    })
    contents.on('unresponsive', () => {
      void recordDiagnosticsEvent(
        (contents as Electron.WebContents & { hostWebContents?: unknown }).hostWebContents ? 'guest' : 'renderer',
        'unresponsive',
        { webContentsId: contents.id }
      )
    })
    contents.on('responsive', () => {
      void recordDiagnosticsEvent(
        (contents as Electron.WebContents & { hostWebContents?: unknown }).hostWebContents ? 'guest' : 'renderer',
        'responsive',
        { webContentsId: contents.id }
      )
    })
    contents.on('did-start-navigation', (_navigationEvent, url, _isInPlace, isMainFrame) => {
      if (isMainFrame) applySpoofingToWebContents(contents, currentSecuritySettings(), url)
    })

    ;(contents as unknown as {
      on: (channel: 'app-command', listener: (event: { preventDefault: () => void }, command: string) => void) => void
    }).on('app-command', (event, command) => {
      if (command !== 'browser-backward' && command !== 'browser-forward') return
      const window = ownerWindowForWebContents(contents)
      if (!window) return
      event.preventDefault()
      window.webContents.send('vast:shortcut', command === 'browser-backward' ? 'back' : 'forward')
    })

    contents.on('before-input-event', (event, input) => {
      // A tab holding Keyboard Lock in full screen receives every key, Vast's
      // shortcuts and F11 included; press and hold Esc exits (handled natively).
      if (isGuestKeyboardLockActive(contents)) return
      if (isBrowserFullscreenInput(input)) {
        const window = ownerWindowForWebContents(contents)
        if (!window) return
        event.preventDefault()
        window.setFullScreen(!window.isFullScreen())
        return
      }
      if (input.type !== 'keyDown') return

      const key = input.key.toLowerCase()
      const meta = input.control || input.meta
      let shortcut: string | undefined

      const shortcuts = currentSecuritySettings().keyboardShortcuts
      for (const [name, value] of Object.entries(shortcuts)) {
        if (matchesInputShortcut(input, value)) {
          shortcut = name
          break
        }
      }
      if (!shortcut && meta && !input.shift && !input.alt && /^[1-9]$/.test(key)) shortcut = `tab:${key}`

      if (shortcut) {
        const window = ownerWindowForWebContents(contents)
        if (!window) return
        if (PAGE_FIRST_SHORTCUTS.has(shortcut)) {
          // As in Chrome, the page may claim these keys (an editor's Ctrl+S
          // or Ctrl+U): Vast acts only when the page did not prevent them.
          deferPageFirstShortcut(contents, window, shortcut)
          return
        }
        event.preventDefault()
        window.webContents.send('vast:shortcut', shortcut)
      }
    })

    installWindowOpenRouting(contents)

    const guardWebNavigation = (event: Electron.Event, url: string, _isInPlace?: boolean, isMainFrame = true): void => {
      if (replaceBlockedTopLevelNavigation(contents, url)) {
        event.preventDefault()
        return
      }
      if (extensionManager?.isAllowedSurfaceNavigation(contents, url)) return
      // Chromium has already applied ExtensionNavigationThrottle, including
      // web_accessible_resources checks, before Electron emits will-redirect.
      // Do not reinterpret its internal dynamic-ID redirect as a top-level
      // navigation into an unsafe application protocol.
      if (isAllowedChromeExtensionSubframeRedirect(url, isMainFrame)) return
      const isWebviewGuest = !!(contents as Electron.WebContents & { hostWebContents?: unknown }).hostWebContents
      if (trustedInternalNavigationWebContents.has(contents.id)) {
        const protocol = protocolOf(url)
        if (protocol === 'file:' || protocol === 'data:' || isSafeWebUrl(url)) return
        event.preventDefault()
        return
      }

      if (isWebviewGuest && isGoogleIdentityProviderUrl(url)) {
        event.preventDefault()
        if (directAuthOpeners.has(contents.id)) return
        directAuthOpeners.add(contents.id)
        lastGoogleAuthStatus = 'opening-direct-auth-window'
        logOAuthPopupFlow(`direct Google auth window requested opener=${contents.id} url=${redactedUrlForLog(url)}`)
        try {
          createOAuthPopupWindow(
            {
              width: 520,
              height: 680,
              webPreferences: {
                session: contents.session,
                nodeIntegration: false,
                contextIsolation: true,
                sandbox: true,
                webSecurity: true,
                allowRunningInsecureContent: false
              }
            },
            {
              opener: contents,
              initialUrl: url,
              disposition: 'current-tab-auth-handoff',
              frameName: 'vast-google-auth',
              directNavigation: true
            }
          )
        } catch (error) {
          directAuthOpeners.delete(contents.id)
          lastGoogleAuthStatus = 'auth-window-create-failed'
          logOAuthPopupFlow(`direct Google auth window failed opener=${contents.id} error=${error instanceof Error ? error.name : 'unknown'}`)
        }
        return
      }

      if (
        (isWebviewGuest || trustedOAuthPopupWebContents.has(contents.id)) &&
        requestExternalProtocolOpen(contents, url)
      ) {
        event.preventDefault()
        return
      }

      if (trustedOAuthPopupWebContents.has(contents.id)) {
        if (isSafeOAuthPopupNavigationUrl(url)) return
        event.preventDefault()
        return
      }

      const window = ownerWindowForWebContents(contents)
      const isGuardedPopup = guardedPopupWebContents.has(contents.id)
      if (isGuardedPopup && requestExternalProtocolOpen(contents, url)) {
        event.preventDefault()
        return
      }

      // A local page's own links stay local (Chrome's file-to-file links).
      // Nothing else navigates into a local file: web pages, redirects and
      // popups are refused, as Chrome refuses web-to-file navigation.
      if (isLocalFileTabUrl(url)) {
        if (!(isWebviewGuest && isMainFrame && isLocalFileTabUrl(contents.getURL()))) event.preventDefault()
        return
      }

      if (window && contents === window.webContents) {
        const trusted = isTrustedRendererUrl(url, {
          isPackaged: app.isPackaged,
          rendererUrl: process.env.ELECTRON_RENDERER_URL,
          packagedRendererPath: join(__dirname, '../renderer/index.html')
        })
        if (!trusted) event.preventDefault()
        return
      }

      if (!isSafeWebUrl(url)) {
        event.preventDefault()
      }
    }
    contents.on('will-navigate', guardWebNavigation)
    contents.on('will-redirect', guardWebNavigation)
  })

}

export function prepareBrowserSessionSecurity(getSettings: () => BrowserSettings): void {
  securitySettings = getSettings
  onPrivateSessionEnded(clearHttpsUpgradeExemptions)
  configureSpellcheck(getSettings)
  configureUnloadGuard({
    ownerWindow: (contents) => ownerWindowForWebContents(contents),
    requestPrompt: (window, prompt, timeoutMs) => requestRendererPrompt(window, prompt, timeoutMs)
  })
  for (const targetSession of persistentBrowserSessions()) {
    configurePermissionsForSession(targetSession)
    configureDisplayMediaForSession(targetSession)
    configureSecurityHeaders(targetSession)
  }
  if (sessionConfigurationListenerRegistered) return
  sessionConfigurationListenerRegistered = true
  app.on('session-created', (targetSession) => {
    configurePermissionsForSession(targetSession)
    configureDisplayMediaForSession(targetSession)
    configureSecurityHeaders(targetSession)
  })
}

export async function clearSiteData(origin?: string, webContentsId?: number): Promise<void> {
  const requestedContents = webContentsId ? webContents.fromId(webContentsId) : undefined
  if (webContentsId && (!requestedContents || requestedContents.isDestroyed() || !ownerWindowForWebContents(requestedContents))) {
    throw new Error('The active page is no longer available.')
  }
  const sessions = requestedContents
    ? [requestedContents.session]
    : configuredTrackerSessions.size > 0 ? [...configuredTrackerSessions] : [session.defaultSession]
  const normalizedOrigin = origin && /^https?:\/\//.test(origin) ? new URL(origin).origin : undefined
  if (!normalizedOrigin) {
    await clearWebsiteDataInSessions(sessions, SITE_BROWSING_DATA_KINDS, [])
    return
  }
  await Promise.all(
    sessions.map(async (targetSession) => {
      await targetSession.clearData({
        origins: [normalizedOrigin],
        originMatchingMode: 'origin-in-all-contexts',
        dataTypes: ['cache', 'cookies', 'fileSystems', 'indexedDB', 'localStorage', 'serviceWorkers', 'webSQL']
      })
    })
  )
}

const CHROME_EXTENSION_ID = /^[a-p]{32}$/

const WEBSITE_DATA_TYPES: Record<'cookies' | 'siteStorage' | 'cache', NonNullable<Electron.ClearDataOptions['dataTypes']>> = {
  cookies: ['cookies'],
  siteStorage: ['backgroundFetch', 'fileSystems', 'indexedDB', 'localStorage', 'serviceWorkers', 'webSQL'],
  cache: ['cache']
}

/**
 * Every website session Delete browsing data covers: the shared session, each
 * persisted workspace identity (opened or not this run) and in-memory ones in
 * use now. Vast's own service sessions (notices, relay, modules) are not
 * browsing data.
 */
export function browsingDataSessions(workspaces: ReadonlyArray<Pick<Workspace, 'id' | 'isPrivate' | 'identity'>>): Session[] {
  const sessions = new Set<Session>([...persistentBrowserSessions(), ...configuredTrackerSessions])
  for (const workspace of workspaces) {
    const partition = partitionForWorkspace(workspace)
    if (partition.startsWith('persist:')) sessions.add(session.fromPartition(partition))
  }
  return [...sessions]
}

/**
 * Removes website cookies, storage and caches for all time. Extension origins
 * are excluded: wiping a chrome-extension:// origin unregisters an MV3
 * service worker and drops a password manager's IndexedDB vault.
 */
export async function clearWebsiteDataInSessions(
  sessions: readonly Session[],
  kinds: readonly BrowsingDataKind[],
  installedExtensionIds: readonly string[]
): Promise<void> {
  const dataTypes = [...new Set(SITE_BROWSING_DATA_KINDS.filter((kind) => kinds.includes(kind)).flatMap((kind) => WEBSITE_DATA_TYPES[kind as keyof typeof WEBSITE_DATA_TYPES]))]
  if (dataTypes.length === 0) return
  await Promise.all(sessions.map(async (targetSession) => {
    const loaded = typeof targetSession.extensions?.getAllExtensions === 'function'
      ? targetSession.extensions.getAllExtensions().map((extension) => extension.id)
      : []
    const excludeOrigins = [...new Set([...installedExtensionIds, ...loaded])]
      .filter((id) => CHROME_EXTENSION_ID.test(id))
      .map((id) => `chrome-extension://${id}`)
    await targetSession.clearData(excludeOrigins.length > 0 ? { dataTypes, excludeOrigins } : { dataTypes })
    if (kinds.includes('cache')) {
      await targetSession.clearCodeCaches({}).catch(() => undefined)
      await targetSession.clearHostResolverCache().catch(() => undefined)
    }
  }))
}

export async function checkpointBrowserSessionData(): Promise<number> {
  return checkpointPersistentBrowserSessions(configuredTrackerSessions)
}

export async function configureWebContentsIdentity(
  webContentsId: number,
  identity: WorkspaceIdentitySettings,
  requestedUrl: string,
  identityId: string
): Promise<void> {
  if (!Number.isInteger(webContentsId) || webContentsId <= 0) throw new Error('Invalid web contents identifier.')
  const contents = webContents.fromId(webContentsId)
  if (!contents || contents.isDestroyed() || !ownerWindowForWebContents(contents)) throw new Error('The active page is no longer available.')
  if (!['isolated', 'shared', 'ephemeral'].includes(identity.sessionMode)) throw new Error('Invalid workspace session mode.')
  if (!/^[a-zA-Z0-9_-]{1,256}$/.test(identityId)) throw new Error('Invalid workspace identity.')
  if (!['system', 'direct', 'fixed'].includes(identity.proxyMode)) throw new Error('Invalid workspace proxy mode.')
  if (identity.proxyServer.length > 2_048 || identity.proxyBypassRules.length > 2_048) throw new Error('Proxy configuration is too long.')

  const proxySignature = `${identity.proxyMode}\u0000${identity.proxyServer.trim()}\u0000${identity.proxyBypassRules.trim()}`
  if (configuredIdentityProxies.get(contents.session) !== proxySignature) {
    configuredIdentityProxies.set(contents.session, proxySignature)
    try {
      if (identity.proxyMode === 'fixed') {
        if (!/^(?:https?|socks[45]?):\/\/[^\s]+$/i.test(identity.proxyServer.trim())) throw new Error('Enter a valid HTTP(S) or SOCKS proxy URL.')
        await contents.session.setProxy({
          mode: 'fixed_servers',
          proxyRules: identity.proxyServer.trim(),
          proxyBypassRules: identity.proxyBypassRules.trim()
        })
      } else {
        await contents.session.setProxy({ mode: identity.proxyMode })
      }
    } catch (error) {
      configuredIdentityProxies.delete(contents.session)
      throw error
    }
  }
  if (identity.sessionMode === 'shared') sessionIdentityScopes.delete(contents.session)
  else sessionIdentityScopes.set(contents.session, identityId)

  const settings = currentSecuritySettings()
  const exception = hostMatchesList(requestedUrl, settings.privacy.webRtcExceptions)
  const policy = exception || settings.privacy.webRtcPolicy === 'default'
    ? 'default'
    : settings.privacy.webRtcPolicy === 'disabled'
      ? 'disable_non_proxied_udp'
      : 'default_public_interface_only'
  contents.setWebRTCIPHandlingPolicy(policy)
}

export function extensionDocumentRulesAllowed(contents: Electron.WebContents, requestedUrl: string): boolean {
  return !contents.isDestroyed() && Boolean(ownerWindowForWebContents(contents)) &&
    !shouldBypassVastInterference({ url: requestedUrl, authWindow: authCompatibilityWebContents.has(contents.id) }) &&
    !siteInterventionsDisabled({ url: requestedUrl, resourceType: 'mainFrame', webContentsId: contents.id }, currentSecuritySettings().privacy.siteInterventionsDisabled)
}

/** The permission states a document should read, mirroring the real handlers. */
export function permissionStatesForGuest(contents: Electron.WebContents, requestedUrl: string): Record<string, 'granted' | 'denied' | 'prompt'> {
  return permissionStatesForWebContents(contents, requestedUrl)
}

export function privacyDocumentScriptForWebContents(contents: Electron.WebContents, requestedUrl: string): string {
  if (contents.isDestroyed() || !ownerWindowForWebContents(contents)) return ''
  const actualUrl = contents.getURL()
  try {
    if (actualUrl && new URL(requestedUrl).origin !== new URL(actualUrl).origin) return ''
  } catch {
    return ''
  }
  if (shouldBypassVastInterference({ url: requestedUrl, authWindow: authCompatibilityWebContents.has(contents.id) })) return ''
  const settings = currentSecuritySettings()
  if (spoofingFromSettings(settings).enabled || hostMatchesList(requestedUrl, settings.privacy.fingerprintingExceptions)) return ''
  const sessionSeed = createHash('sha256')
    .update(contents.session.storagePath ?? `temporary:${contents.id}`)
    .digest('hex')
    .slice(0, 16)
  const disableWebRtc = settings.privacy.webRtcPolicy === 'disabled' && !hostMatchesList(requestedUrl, settings.privacy.webRtcExceptions)
  return buildFingerprintingProtectionScript(settings.privacy.fingerprintingProtection, sessionSeed, disableWebRtc)
}

export function spoofingDocumentConfigForWebContents(contents: Electron.WebContents, requestedUrl: string): DocumentSpoofingConfig | null {
  if (contents.isDestroyed() || !ownerWindowForWebContents(contents)) return null
  const actualUrl = contents.getURL()
  try {
    if (actualUrl && new URL(requestedUrl).origin !== new URL(actualUrl).origin) return null
  } catch {
    return null
  }
  if (shouldBypassVastInterference({ url: requestedUrl, authWindow: authCompatibilityWebContents.has(contents.id) })) return null
  const settings = currentSecuritySettings()
  if (siteInterventionsDisabled({ url: requestedUrl, resourceType: 'mainFrame', webContentsId: contents.id }, settings.privacy.siteInterventionsDisabled)) return null
  return documentSpoofingConfig(spoofingFromSettings(settings), process.versions.chrome)
}

export async function getSiteInformation(webContentsId: number, requestedUrl: string): Promise<SiteInformation> {
  const { inspectSiteInformation } = await import('./sessions/site-information')
  return inspectSiteInformation(webContentsId, requestedUrl, {
    blockedCountsFor: (id) => blockedRequestCounts.get(id) ?? { trackers: 0 },
    currentSettings: currentSecuritySettings,
    identityScopeFor: (targetSession) => sessionIdentityScopes.get(targetSession),
    ownsWebContents: (contents) => Boolean(ownerWindowForWebContents(contents))
  })
}

export async function requestOAuthExternalFallback(input: unknown, mainWindow: BrowserWindow | undefined = currentSecurityWindow()): Promise<void> {
  const { requestOAuthFallback } = await import('./sessions/external-navigation')
  await requestOAuthFallback(input, mainWindow, {
    isSafeWebUrl,
    logOAuthPopupFlow,
    redactUrl: redactedUrlForLog
  })
}

export async function openExternalUrl(
  url: string,
  mainWindow?: BrowserWindow,
  settings?: BrowserSettings
): Promise<void> {
  const { openExternalWebUrl } = await import('./sessions/external-navigation')
  await openExternalWebUrl(url, mainWindow, settings, isSafeWebUrl)
}
