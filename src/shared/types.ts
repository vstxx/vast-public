import type { RelayActionResult, RelayClientSnapshot } from './relay-types'
import type { BrowsingDataKind, BrowsingDataRequest } from './browsing-data'
import type { AgentUiRequest, AgentUiSession } from './agent-protocol'
import type { VastExtensionKind, VastNativeRuntimeState, VastNativePermission, VastPermissionMetadata, VastExtensionContributionSnapshot, VastContributionDispatchOutcome, VastUiBrokerRequest, VastUiBrokerResponse } from './extension-native-api'
import type { ExtensionInstallSource, ExtensionPackagePreview, ExtensionTrustLevel, ExtensionUpdateState, VastHubCatalogResult, VastHubExtensionDetails } from './extension-marketplace'
import type { OnboardingState } from './onboarding'
import type { VisualProfileValues } from './visual-profile'
import type { BrowserImportCatalog, BrowserImportCommitReceipt, BrowserImportCommitRequest, BrowserImportExtensionConfirmRequest, BrowserImportExtensionPreparation, BrowserImportExtensionReceipt, BrowserImportPrepareRequest, BrowserImportPreview, BrowserImportRequest, BrowserImportRunResult, BrowserImportStatus } from './browser-import'

import type {
  ClientCertificateRequest,
  HttpAuthRequest,
  PasswordManagerState
} from './passwords/types'

import type { CustomSearchEngine } from './custom-search-engines'
import type { TabHistorySnapshot } from './tab-history'

export type ID = string

export type ThemePreference = 'dark' | 'dim' | 'light' | 'system'
export type SidebarDensity = 'comfortable' | 'compact'
/** Interface motion when animations are on; Off is `animations: false`. */
export type MotionPreference = 'standard' | 'enhanced'
export type StartupBehavior = 'restore' | 'new-tab' | 'home'
export type NewTabBehavior = 'vast' | 'search' | 'blank'
export type LayoutMode = 'vertical' | 'horizontal' | 'purist'
export type TabStatus = 'idle' | 'loading' | 'error'
export type TabLifecycle = 'active' | 'sleeping' | 'discarded' | 'crashed'
export type SidePanelView = 'notes' | 'bookmarks' | 'history' | 'downloads' | 'reading-list'
export type MacroTriggerType = 'manual' | 'command-palette' | 'startup' | 'workspace-opened' | 'new-tab-opened' | 'time'
export type NetworkDeviceSource = 'mdns' | 'ssdp' | 'probe' | 'arp' | 'manual' | 'mock'
export type NetworkDeviceCategory = 'audio' | 'tv' | 'cast' | 'computer' | 'phone' | 'printer' | 'router' | 'nas' | 'smart-home' | 'unknown'
export type MacroActionType =
  | 'open-url-current'
  | 'open-url-new-tab'
  | 'open-multiple-urls'
  | 'open-internal-page'
  | 'switch-workspace'
  | 'create-workspace'
  | 'create-note'
  | 'append-note'
  | 'open-side-panel'
  | 'save-reading-list'
  | 'save-session-snapshot'
  | 'close-duplicate-tabs'
  | 'hibernate-inactive-tabs'
  | 'toggle-focus-mode'
  | 'run-command'

export interface SearchEngine {
  id: string
  name: string
  shortcut: string
  searchUrl: string
  homeUrl: string
}

export interface TabGroup {
  id: ID
  workspaceId: ID
  name: string
  color: string
  collapsed: boolean
  order: number
}

export interface Tab {
  id: ID
  workspaceId: ID
  /** Optional workspace whose isolated browser identity this tab borrows. */
  identityWorkspaceId?: ID
  groupId?: ID
  title: string
  url: string
  displayUrl?: string
  favicon?: string
  pinned: boolean
  muted?: boolean
  status: TabStatus
  lifecycle: TabLifecycle
  progress: number
  canGoBack: boolean
  canGoForward: boolean
  error?: {
    code: number
    description: string
    validatedUrl: string
  }
  zoom: number
  /** Connection security of the committed main-frame document (main-process derived). */
  security?: ConnectionSecurityLevel
  /** Live camera, microphone or screen capture (main-process derived, never restored). */
  capture?: { webContentsId: number; camera: boolean; microphone: boolean; screen: boolean; unknown: boolean }
  /** Back/forward entries, restored when the tab loads again after a restart or discard. */
  history?: TabHistorySnapshot
  lastAccessedAt: number
  createdAt: number
}

/** Chrome's address-bar states, from the committed navigation, never from URL text. */
export type ConnectionSecurityLevel = 'secure' | 'not-secure' | 'neutral' | 'error'

export interface SiteCertificateInformation {
  hostname: string
  subject: string
  issuer: string
  validFrom: number
  validTo: number
  serialNumber: string
  fingerprintSha256?: string
  subjectAltNames: string[]
  /** Chromium's verdict, e.g. "net::OK". */
  verificationResult: string
  chain: Array<{ subject: string; issuer: string }>
}

export interface DetachedTabPayload {
  url: string
  title?: string
  favicon?: string
  muted?: boolean
  zoom?: number
  sourceTabId?: ID
  sourceWorkspaceId?: ID
  sourceGroupId?: ID
}

/**
 * Main-process-authoritative request to add a URL to a Vast renderer's tab
 * model. The source guest id lets the renderer preserve workspace, group, and
 * private-session ownership without trusting renderer-supplied routing data.
 */
export interface TabOpenPostDataEntry {
  type: 'rawData' | 'file'
  bytes?: Uint8Array
  filePath?: string
  offset?: number
  length?: number
}

/**
 * Ephemeral navigation metadata captured from Electron's window-open handler so
 * a Vast-tab initial navigation matches what Chromium would have requested:
 * same URL, same referrer, same POST body. Never persisted to storage.
 */
export interface TabOpenNavigationMetadata {
  referrer?: { url: string; policy: string }
  postBody?: {
    contentType: string
    boundary?: string
    data: TabOpenPostDataEntry[]
  }
}

export interface BrowserTabOpenRequest {
  url: string
  sourceWebContentsId?: number
  disposition: string
  activate: boolean
  navigation?: TabOpenNavigationMetadata
  compatibilityRequestId?: string
}

export interface ExtensionCompatibilityTabCommand {
  action: 'select' | 'remove'
  webContentsId: number
}

export interface ExternalProtocolRequest {
  id: ID
  scheme: string
  sourceOrigin?: string
}

export interface HtmlFullscreenState {
  webContentsId: number
  active: boolean
}

/** Chrome's "Press Esc to …" bubble after a tab takes the screen, keyboard or mouse. */
export interface ExclusiveAccessNotice {
  webContentsId: number
  kind: 'fullscreen' | 'keyboard-lock' | 'pointer-lock'
  /** The tab's host, shown in the bubble; empty for non-web pages. */
  origin: string
}

export interface MediaCaptureState {
  webContentsId: number
  active: boolean
  /** Another tab is screen-sharing this tab: keep it painting while in the background. */
  shared?: boolean
  /** Live capture the page reported. Absent while active: a grant whose use is unknown (shown as camera/microphone). */
  capturing?: { camera: boolean; microphone: boolean; screen: boolean }
}

/** Pushed by the main process so the chrome never has to ask a guest synchronously. */
export interface GuestNavigationState {
  webContentsId: number
  reason: 'navigate' | 'stop' | 'ready'
  url: string
  title: string
  canGoBack: boolean
  canGoForward: boolean
  /** Set when a same-document navigation replaced an entry that itself came from one (see replacedEntryUrl). */
  replacedUrl?: string
  security: ConnectionSecurityLevel
  /** On navigate/stop: the tab's restorable back/forward entries (absent when there are none). */
  history?: TabHistorySnapshot
}

export interface RecentlyClosedTab {
  id: ID
  workspaceId: ID
  title: string
  url: string
  favicon?: string
  closedAt: number
}

export interface Workspace {
  id: ID
  name: string
  icon: string
  color: string
  order: number
  activeTabId?: ID
  isPrivate?: boolean
  identity?: WorkspaceIdentitySettings
  historyPolicy?: import('./history-policy').WorkspaceHistoryPolicy
  createdAt: number
  updatedAt: number
}

export type WorkspaceSessionMode = 'isolated' | 'shared' | 'ephemeral'
export type WorkspaceProxyMode = 'system' | 'direct' | 'fixed'

export interface WorkspaceIdentitySettings {
  sessionMode: WorkspaceSessionMode
  proxyMode: WorkspaceProxyMode
  proxyServer: string
  proxyBypassRules: string
}

export interface BookmarkFolder {
  id: ID
  name: string
  parentId?: ID
  order: number
  createdAt: number
  updatedAt?: number
  /** Optional source identity for migration-safe browser imports. */
  importSource?: { browser: 'chrome' | 'edge' | 'firefox'; profileId: string; root: 'bar' | 'other' | 'mobile' | 'menu' | 'unfiled'; itemId: string }
}

export interface Bookmark {
  id: ID
  title: string
  url: string
  favicon?: string
  folderId?: ID
  workspaceId?: ID
  createdAt: number
  updatedAt: number
  /** Optional source identity; URL is deliberately not an identity key. */
  importSource?: { browser: 'chrome' | 'edge' | 'firefox'; profileId: string; itemId: string }
}

export interface HistoryEntry {
  id: ID
  title: string
  url: string
  favicon?: string
  visitCount: number
  lastVisitedAt: number
  workspaceId?: ID
}

export interface DownloadItem {
  /** Original Chromium partition; absent on legacy history. Never persisted for private sessions. */
  sourcePartition?: string
  id: ID
  filename: string
  url: string
  mimeType?: string
  savePath?: string
  sha256?: string
  receivedBytes: number
  totalBytes: number
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted'
  paused?: boolean
  /**
   * An interrupted transfer Chromium can continue from its partial file. Its
   * byte-range request is validated against the server (ETag/Last-Modified);
   * if the server cannot continue, Chromium restarts the file from zero.
   */
  canResume?: boolean
  bytesPerSecond?: number
  dangerType?: string
  scanStatus?: 'pending' | 'scanning' | 'clean' | 'suspicious' | 'dangerous' | 'scan-unavailable' | 'scan-failed'
  scanFindings?: string[]
  scannedSha256?: string
  scanCompletedAt?: number
  startedAt: number
  updatedAt: number
}

export type PermissionSetting = 'ask' | 'allow' | 'block'
export type SitePermissionKind =
  | 'camera'
  | 'microphone'
  | 'media'
  | 'geolocation'
  | 'notifications'
  | 'clipboard'
  | 'fullscreen'
  /** Pointer Lock API: hide the cursor and read raw mouse movement. */
  | 'pointer-lock'
  /** Keyboard Lock API: receive system keys (Alt+Tab, Win, Esc) in fullscreen. */
  | 'keyboard-lock'
  /** Window Management API: see every display and place windows on them. */
  | 'window-management'
  /** Local Network Access: a public page reaching devices on the local network. */
  | 'local-network'
  /** Loopback Network Access: a page reaching services on this computer. */
  | 'loopback-network'
  /** Screen Wake Lock API: keep the display on while the page is visible. */
  | 'screen-wake-lock'
  /** Storage Access API: an embedded site using its own cookies (keyed with the top-level site). */
  | 'storage-access'
  /** Choosing an audio output device with selectAudioOutput(). */
  | 'speaker-selection'
  /** File System Access: editing (or re-opening) files and folders the person chose. */
  | 'file-editing'
  /** WebUSB, WebHID, Web Serial and Web Bluetooth device access. */
  | 'usb'
  | 'hid'
  | 'serial'
  | 'bluetooth'
export interface SitePermissionOverride {
  origin: string
  workspaceId?: ID
  permission: SitePermissionKind
  setting: Exclude<PermissionSetting, 'ask'>
  updatedAt: number
  /** Storage Access only: the top-level site the embedded origin was allowed on. */
  embeddingOrigin?: string
}

export interface SiteInformation {
  kind: 'web' | 'internal'
  url: string
  origin?: string
  hostname?: string
  secure: boolean
  /** "verified" only when Chromium verified the certificate of the committed page. */
  certificateStatus: 'verified' | 'not-applicable' | 'not-secure' | 'error'
  security: ConnectionSecurityLevel
  certificate?: SiteCertificateInformation
  certificateError?: string
  /** This private workspace's own decisions (never stored on disk). */
  privatePermissions?: SitePermissionOverride[]
  /** Allowed this time only, for the current visit. */
  visitPermissions?: SitePermissionKind[]
  fileAccess?: { editable: string[]; readRevoked: boolean }
  privateSession?: boolean
  cookieCount: number
  serviceWorkerCount: number
  storage: {
    cookies: number
    localStorageEntries: number
    indexedDBDatabases: number
    serviceWorkers: number
  }
  permissions: SitePermissionOverride[]
  blocked: { trackers: number }
  interventionsDisabled: boolean
}
export type FingerprintingProtectionMode = 'standard' | 'strict' | 'maximum'
export type WebRtcPolicy = 'public-interface-only' | 'default' | 'disabled'

export type SpoofingBrowserProfile = 'chrome-windows' | 'chrome-macos' | 'firefox-windows' | 'safari-macos' | 'custom'
export type SpoofingLocationMode = 'off' | 'fixed'

export interface BrowserSpoofingSettings {
  enabled: boolean
  browserProfile: SpoofingBrowserProfile
  customUserAgent: string
  languages: string[]
  timezone: string
  doNotTrack: boolean
  hardwareConcurrency: number
  deviceMemory: number
  maxTouchPoints: number
  webglVendor: string
  webglRenderer: string
  location: {
    mode: SpoofingLocationMode
    latitude: number
    longitude: number
    accuracy: number
  }
}

export type NewTabBackground =
  | 'space-black'
  | 'accent-gradient'
  | 'carbon-black'
  | 'depth'
  | 'adaptive'
  | 'custom'

export interface BrowserSettings {
  downloads: {
    /** Empty uses the operating system's Downloads folder. */
    directory: string
    askWhereToSave: boolean
  }
  theme: ThemePreference
  accentColor: string
  appearance: {
    secondaryAccentColor: string
    backgroundTintColor: string
    surfaceTintColor: string
    cornerRadius: number
    glassIntensity: number
    blurIntensity: number
    glowIntensity: number
    borderIntensity: number
    shadowIntensity: number
    gradientIntensity: number
    panelOpacity: number
    chromeOpacity: number
    transparency: number
    saturation: number
    forceDarkModeWebsites: boolean
    cleanToolbarIcons: boolean
  }
  sidebarDensity: SidebarDensity
  layoutMode: LayoutMode
  tabLayout: 'vertical' | 'compact'
  sidePanel: {
    mode: 'auto' | 'docked' | 'overlay'
    width: number
    showLabels: boolean
    positionX: number
    positionY: number
  }
  extensionMenu: {
    width: number
    height: number
  }
  bookmarksBarVisible: boolean
  bookmarksBarOnlyOnNewTab: boolean
  hibernateInactiveTabs: boolean
  defaultSearchEngine: string
  startupBehavior: StartupBehavior
  newTabBehavior: NewTabBehavior
  newTab: {
    background: NewTabBackground
    compactCards: boolean
    showQuickLinks: boolean
    showRecentPages: boolean
    showBookmarks: boolean
    showTodos: boolean
    showNotes: boolean
    showRecentlyClosed: boolean
    showWorkspaceSummary: boolean
    showSessionTimeline: boolean
  }
  commandPalette: {
    favoriteCommandIds: string[]
  }
  restorePreviousSession: boolean
  animations: boolean
  /** How much interface motion plays while `animations` is on. */
  motionLevel: MotionPreference
  openingAnimation: boolean
  openingAnimationSoundVolume: number
  privacy: {
    blockTrackers: boolean
    stripTrackingParameters: boolean
    stripAffiliateParameters: boolean
    blockThirdPartyCookies: boolean
    cookieExceptions: string[]
    clearSiteDataOnClose: string[]
    fingerprintingProtection: FingerprintingProtectionMode
    fingerprintingExceptions: string[]
    webRtcPolicy: WebRtcPolicy
    webRtcExceptions: string[]
    /** Legacy profile migration input. Use Workspace.historyPolicy for new settings. */
    fakeHistoryEnabled: boolean
    /** Kept equal to clearOnExit.includes('cookies') so 1.1.x still reads it after a downgrade. */
    clearCookiesOnExit: boolean
    /** Browsing data removed whenever Vast closes (or at the next start after a crash). */
    clearOnExit: BrowsingDataKind[]
    privateWorkspaceDefault: boolean
    disableHistory: boolean
    disableRecentlyClosedTabs: boolean
    disablePageTextCapture: boolean
    disableFavicons: boolean
    siteInterventionsDisabled: string[]
  }
  spoofing: BrowserSpoofingSettings
  /** Site search: "keyword query" in the omnibox (Chrome's search engine list). */
  customSearchEngines: CustomSearchEngine[]
  advanced: {
    ramLimitMb: number
    hibernateAfterMinutes: number
    discardAfterMinutes: number
    keepPinnedTabsAwake: boolean
    confirmBeforeClosingManyTabs: boolean
    confirmBeforeDeletingWorkspace: boolean
    showAdvancedBrowserActions: boolean
    showInternalPagesInCommandPalette: boolean
    experimentalFeatures: boolean
    developerMode: boolean
    /** Underline misspelled words in text fields (Chrome's spell check). */
    spellcheck: boolean
    /** Dictionaries on Windows and Linux; empty uses the app language. macOS follows the system. */
    spellcheckLanguages: string[]
  }
  security: {
    httpsOnlyMode: boolean
    confirmExternalLinks: boolean
    warnDangerousDownloads: boolean
    /** DNS over HTTPS: automatic (upgrade when the system resolver supports it), off, or a provider. */
    secureDns: 'automatic' | 'off' | 'cloudflare' | 'google' | 'quad9' | 'custom'
    secureDnsCustomTemplate: string
    permissionCamera: PermissionSetting
    permissionMicrophone: PermissionSetting
    permissionLocation: PermissionSetting
    permissionNotifications: PermissionSetting
    permissionClipboard: PermissionSetting
    permissionFullscreen: PermissionSetting
    permissionPointerLock: PermissionSetting
    permissionKeyboardLock: PermissionSetting
    permissionWindowManagement: PermissionSetting
    /** Local network and loopback access from websites. */
    permissionLocalNetwork: PermissionSetting
    /** Editing files and folders a site opened through the File System Access API. */
    permissionFileEditing: PermissionSetting
    /** USB, HID, serial and Bluetooth devices. */
    permissionDevices: PermissionSetting
    sitePermissions: SitePermissionOverride[]
  }
  passwords: {
    /**
     * Save and fill sign-ins typed into Vast's own sign-in dialog, shown when a
     * site asks for a username and password natively (HTTP Basic or Digest).
     * Website login forms are never saved; that is left to extensions.
     */
    siteSignIns: boolean
  }
  network: {
    enabled: boolean
    allowScans: boolean
    passiveDiscovery: boolean
    activeProbing: boolean
    rememberDevices: boolean
    showRawMetadata: boolean
    probeTimeoutMs: number
    probeConcurrency: number
    includeVpnAdapters: boolean
  }
  labs: {
    enabled: boolean
    avidae: boolean
    networkDevices: boolean
    automation: boolean
    advancedDiagnostics: boolean
    spoofing: boolean
    agenticUse: boolean
  }
  keyboardShortcuts: Record<string, string>
}

export type PermissionSettingKey = keyof Pick<
  BrowserSettings['security'],
  | 'permissionCamera'
  | 'permissionMicrophone'
  | 'permissionLocation'
  | 'permissionNotifications'
  | 'permissionClipboard'
  | 'permissionFullscreen'
  | 'permissionPointerLock'
  | 'permissionKeyboardLock'
  | 'permissionWindowManagement'
  | 'permissionLocalNetwork'
  | 'permissionFileEditing'
  | 'permissionDevices'
>

export interface UiNotificationPayload {
  id: ID
  tone: 'info' | 'success' | 'warning' | 'error'
  title: string
  message: string
  detail?: string
  durationMs?: number
  actions?: Array<{ label: string; action: () => void }>
}

export type ExtensionCompatibility = 'compatible' | 'partial' | 'unsupported'
export type ExtensionRuntimeState = 'loaded' | 'disabled' | 'error'
export type { VastExtensionKind, VastNativeRuntimeState, VastNativePermission, VastPermissionMetadata, VastExtensionContributionSnapshot, VastUiBrokerRequest, VastUiBrokerResponse } from './extension-native-api'
export type { BrowserImportCatalog, BrowserImportRequest, BrowserImportRunResult } from './browser-import'

export interface VastExtensionInfo {
  id: string
  name: string
  version: string
  description?: string
  path: string
  enabled: boolean
  source: ExtensionInstallSource
  cwsListingUrl?: string
  trust: ExtensionTrustLevel
  publisherId?: string
  publisherName?: string
  category?: string
  firstParty: boolean
  removable: boolean
  update: {
    state: ExtensionUpdateState
    availableVersion?: string
    previousVersion?: string
    lastCheckedAt?: number
    error?: string
  }
  runtime: 'chrome' | 'vast' | 'hybrid'
  kind: VastExtensionKind
  manifestVersion: 2 | 3
  compatibility: ExtensionCompatibility
  compatibilitySummary: string
  compatibilityWarnings: string[]
  permissions: string[]
  hostPermissions: string[]
  runtimeState: ExtensionRuntimeState
  loadedSessionCount: number
  eligibleSessionCount: number
  chrome: { state: ExtensionRuntimeState; loadedSessionCount: number; eligibleSessionCount: number; error?: string }
  native: {
    state: VastNativeRuntimeState
    apiVersion?: number
    requestedPermissions: VastNativePermission[]
    grantedPermissions: VastNativePermission[]
    permissionDetails: VastPermissionMetadata[]
    error?: string
  }
  ui: {
    popup: boolean
    options: boolean
  }
  error?: string
  iconDataUrl?: string
  installedAt: number
  updatedAt: number
}

export interface VastExtensionListResult {
  ok: boolean
  extensions?: VastExtensionInfo[]
  privateWorkspacesDisabled?: true
  error?: string
}

export interface VastExtensionMutationResult {
  ok: boolean
  extension?: VastExtensionInfo
  removedId?: string
  canceled?: boolean
  error?: string
}

export interface VastExtensionPrepareResult {
  ok: boolean
  preview?: ExtensionPackagePreview
  canceled?: boolean
  error?: string
}

export type VastExtensionSurfaceKind = 'popup' | 'options'

export interface VastExtensionSurface {
  src: string
  partition: string
  kind: VastExtensionSurfaceKind
  runtime: 'chrome' | 'native'
}

export interface VastExtensionSurfaceResult {
  ok: boolean
  surface?: VastExtensionSurface
  unavailable?: true
  error?: string
}

export interface UiPromptAction {
  id: string
  label: string
  tone?: 'default' | 'primary' | 'success' | 'danger'
}

export interface WindowFrameState {
  maximized: boolean
  fullscreen: boolean
}

export interface UiPromptChoice {
  id: string
  label: string
  detail?: string
  thumbnailDataUrl?: string
  alternateAction?: UiPromptAction
}

export type ScreenShareSourceKind = 'tab' | 'window' | 'screen'

export interface UiScreenShareSource {
  kind: ScreenShareSourceKind
  /** Prompt action that shares this source without audio. */
  id: string
  /** Prompt action that shares this source with audio, when it can carry audio. */
  audioId?: string
  label: string
  detail?: string
  /** A tab favicon (https or data URL) or an application icon. */
  iconUrl?: string
  thumbnailDataUrl?: string
  /** Picking this entry opens the desktop's own sharing dialog (Wayland). */
  systemPicker?: boolean
}

export interface UiScreenSharePicker {
  /** The requesting site, e.g. https://meet.google.com. */
  origin: string
  sources: UiScreenShareSource[]
  /** The site asked for audio (getDisplayMedia({ audio: true })). */
  audioRequested: boolean
  /** Why system audio is unavailable on this platform, if it is. */
  systemAudioUnavailableReason?: string
}

export interface UiPromptPayload {
  id: ID
  tone: 'question' | 'warning' | 'danger'
  title: string
  message: string
  detail?: string
  actions: UiPromptAction[]
  /** Require a prompt action instead of dismissing by backdrop or Escape. */
  requiresExplicitAction?: boolean
  choices?: UiPromptChoice[]
  /** "list": compact rows (device choosers) instead of thumbnail cards. */
  choiceStyle?: 'grid' | 'list'
  /** Renders the screen-sharing picker instead of the generic prompt. */
  screenShare?: UiScreenSharePicker
  persistSettingKeys?: PermissionSettingKey[]
  /** The tab that asked; the prompt waits until that tab is the visible one. */
  sourceWebContentsId?: number
  /** A text field (window.prompt()); its value is returned with the first action. */
  input?: { defaultValue: string; maxLength?: number; label?: string }
  permissionRequest?: {
    origin: string
    workspaceId?: ID
    permission: SitePermissionKind
  }
}

export interface NetworkDeviceService {
  name: string
  type: string
  protocol?: string
  port?: number
  hostname?: string
  addresses?: string[]
  txt?: Record<string, string>
}

export interface NetworkDevice {
  id: ID
  source: NetworkDeviceSource
  sources: NetworkDeviceSource[]
  name: string
  alias?: string
  hostname?: string
  addresses: string[]
  primaryIp?: string
  macAddress?: string
  manufacturer?: string
  model?: string
  deviceType?: string
  category: NetworkDeviceCategory
  services: NetworkDeviceService[]
  ports: number[]
  webUrls: string[]
  presentationUrl?: string
  iconUrl?: string
  firstSeenAt: number
  lastSeenAt: number
  online: boolean
  favorite?: boolean
  pinned?: boolean
  notes?: string
  raw?: Record<string, unknown>
}

export interface NetworkScanOptions {
  mdns?: boolean
  ssdp?: boolean
  probe?: boolean
  arp?: boolean
  mock?: boolean
  confirmed?: boolean
}

export interface NetworkDevicePatch {
  alias?: string
  favorite?: boolean
  pinned?: boolean
  notes?: string
}

export interface NetworkScanResult {
  devices: NetworkDevice[]
  logs: string[]
  startedAt?: number
  finishedAt?: number
  scanning: boolean
}

export interface NoteQuote {
  id: ID
  text: string
  sourceUrl: string
  sourceTitle: string
  createdAt: number
}

export interface Note {
  id: ID
  title: string
  body: string
  tags?: string[]
  url?: string
  workspaceId?: ID
  linkedTabId?: ID
  pinned?: boolean
  archived?: boolean
  favorite?: boolean
  quotes?: NoteQuote[]
  createdAt: number
  updatedAt: number
}

export interface ReadingListItem {
  id: ID
  title: string
  url: string
  favicon?: string
  workspaceId?: ID
  excerpt?: string
  read: boolean
  createdAt: number
  updatedAt: number
}

export interface QuickLink {
  id: ID
  title: string
  url: string
  color: string
}

export interface SiteMemoryEntry {
  origin: string
  hostname: string
  title?: string
  favicon?: string
  lastUrl?: string
  zoom?: number
  muted?: boolean
  sidePanelOpen?: boolean
  sidePanelView?: SidePanelView
  visitCount: number
  lastUsedAt: number
  updatedAt: number
}

export interface TodoItem {
  id: ID
  workspaceId?: ID
  title: string
  completed: boolean
  createdAt: number
  updatedAt: number
}

export type SessionSnapshotTrigger = 'manual' | 'workspace-switch' | 'startup' | 'restore'

export interface SessionSnapshotTab {
  title: string
  url: string
  favicon?: string
  pinned: boolean
  groupId?: ID
  groupName?: string
  muted?: boolean
  lastAccessedAt: number
}

export interface SessionSnapshot {
  id: ID
  title: string
  workspaceId?: ID
  workspaceName?: string
  workspaceColor?: string
  tabIds: ID[]
  tabs?: SessionSnapshotTab[]
  activeUrl?: string
  trigger?: SessionSnapshotTrigger
  counts?: {
    tabs: number
    pinned: number
    internal: number
  }
  createdAt: number
}

export interface MacroAction {
  id: ID
  type: MacroActionType
  label?: string
  url?: string
  urls?: string[]
  internalUrl?: string
  workspaceId?: ID
  workspaceName?: string
  noteTitle?: string
  noteBody?: string
  noteId?: ID
  sidePanelView?: SidePanelView
  commandId?: string
}

export interface Macro {
  id: ID
  name: string
  description: string
  icon: string
  color: string
  trigger: MacroTriggerType
  actions: MacroAction[]
  enabled: boolean
  createdAt: number
  updatedAt: number
  lastRunAt?: number
}

export interface MacroRunLog {
  id: ID
  macroId: ID
  macroName: string
  status: 'success' | 'error'
  message: string
  ranAt: number
}

export interface Command {
  id: string
  title: string
  subtitle?: string
  url?: string
  favicon?: string
  keywords?: string[]
  section: 'Tabs' | 'Navigation' | 'Workspaces' | 'Bookmarks' | 'History' | 'Notes' | 'Actions' | 'Settings' | 'Search'
  shortcut?: string
  perform: () => void | Promise<void>
}

// Installation lifecycle of the downloadable Video & Audio module. It is kept
// separate from the backend process state in AvidaeStatus.state.
export type AvidaeModuleState =
  | 'not-installed'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'ready'
  | 'repair-required'
  | 'update-required'
  | 'incompatible'
  | 'unavailable'
  | 'failed'
  | 'cancelled'

export type AvidaeModuleErrorCode =
  | 'offline'
  | 'not-published'
  | 'disk-space'
  | 'signature'
  | 'integrity'
  | 'archive'
  | 'incompatible'
  | 'busy'
  | 'unknown'

export interface AvidaeModuleStatus {
  state: AvidaeModuleState
  // True for development source checkouts that run the Python service directly.
  development?: boolean
  installedVersion?: string
  availableVersion?: string
  updateAvailable?: boolean
  downloadSize?: number
  installedSize?: number
  transferredBytes?: number
  totalBytes?: number
  error?: string
  errorCode?: AvidaeModuleErrorCode
  canCancel: boolean
}

export interface AvidaeStatus {
  state: 'stopped' | 'starting' | 'running' | 'installing' | 'error'
  url?: string
  port?: number
  python?: string
  error?: string
  logs: string[]
  sourcePath: string
  dataPath: string
  module: AvidaeModuleStatus
}

export type VastNoticeSeverity = 'info' | 'important' | 'security'

export interface VastNotice {
  id: string
  title: string
  message: string
  severity: VastNoticeSeverity
  publishedAt: string
  expiresAt?: string
}

export interface VastNoticesTrustConfig {
  enabled: boolean
  feedUrl: string
  keyId: string
  publicKeySpkiBase64: string
}

export interface VastNoticesResult {
  enabled: boolean
  notices: VastNotice[]
  generatedAt?: string
  expiresAt?: string
  reason?: string
}

export interface PersistedData {
  schemaVersion: number
  activeWorkspaceId: ID
  activeSidePanel: SidePanelView
  sidePanelOpen: boolean
  sidebarCollapsed: boolean
  focusMode: boolean
  splitView: {
    enabled: boolean
    primaryTabId?: ID
    secondaryTabId?: ID
    ratio?: number
  }
  workspaces: Workspace[]
  tabGroups: TabGroup[]
  tabs: Tab[]
  recentlyClosedTabs: RecentlyClosedTab[]
  bookmarks: Bookmark[]
  bookmarkFolders: BookmarkFolder[]
  history: HistoryEntry[]
  downloads: DownloadItem[]
  notes: Note[]
  readingList: ReadingListItem[]
  quickLinks: QuickLink[]
  siteMemory: SiteMemoryEntry[]
  todos: TodoItem[]
  macros: Macro[]
  macroLogs: MacroRunLog[]
  sessionSnapshots: SessionSnapshot[]
  recentCommandIds: string[]
  settings: BrowserSettings
  onboarding?: OnboardingState
  importState?: {
    generation: number
    phase: 'idle' | 'extensions-pending' | 'completed'
    receipt?: BrowserImportCommitReceipt
    pendingExtensionIds?: string[]
    extensionReceipts?: BrowserImportExtensionReceipt[]
  }
  startupRecovery?: {
    safeStartup: boolean
    consecutiveFailedStartups: number
    recoverySnapshotPath?: string
  }
}

export interface StorageBackupInfo {
  id: string
  path: string
  createdAt: number
  sizeBytes: number
  kind: 'rolling' | 'manual' | 'invalid' | 'pre-import' | 'pre-restore'
}

export interface StorageRecoveryState {
  active: boolean
  reason?: string
  rejectedPath?: string
  backupPath?: string
  occurredAt?: number
}

export interface StorageImportPreview {
  workspaces: number
  tabs: number
  bookmarks: number
  notes: number
  history: number
}

export interface VisualProfileSummary {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  values: VisualProfileValues
  /** Carries its own New Tab image (Custom background). */
  hasImage: boolean
}

export interface VisualProfileListing {
  profiles: VisualProfileSummary[]
  /** Profile last applied or saved, used to show Applied or Modified. */
  appliedId: string | null
}

export type VisualProfileResult = ({ ok: true } & VisualProfileListing) | { ok: false; error: string }

export interface DataPathInfo {
  currentDataPath: string
  defaultDataPath: string
  stableConfigPath: string
  customDataPathActive: boolean
  configuredCustomDataPath?: string
  appInstallPath: string
}

export interface DataOperationSkippedFile {
  path: string
  reason: string
}

export interface BackupOperationProgress {
  phase: 'preparing' | 'exporting' | 'restoring' | 'finalizing'
  processedBytes: number
  totalBytes: number
}

export interface MigrationReport {
  ok: boolean
  path?: string
  dataPath?: string
  backupPath?: string
  restartRequired?: boolean
  includedSections?: string[]
  importedSections?: string[]
  includedFileCount?: number
  skippedFileCount?: number
  copiedFiles?: string[]
  skippedFiles?: string[]
  skippedFileDetails?: DataOperationSkippedFile[]
  vastDataIncluded?: boolean
  warnings?: string[]
  error?: string
}

export interface PdfCaptureEvent {
  id: string
  guestWebContentsId: number
  state: 'started' | 'progress' | 'ready' | 'failed'
  sourceUrl: string
  filename: string
  mimeType: string
  receivedBytes: number
  totalBytes: number
  error?: string
}

export interface PdfResourceInfo {
  sourceUrl: string
  filename: string
  mimeType: string
  sizeBytes: number
  state: 'downloading' | 'ready' | 'failed'
  receivedBytes: number
  totalBytes: number
  error?: string
}

/** Result of an action that needs the person confirmed (Windows Hello). */
export type PasswordReauthResult = { ok: boolean; error?: string; reauth?: 'cancelled' | 'unavailable' }

export interface NavigationEntrySummary {
  index: number
  url: string
  title: string
}

/** Where a browser-owned local open lands: a vast-file:// tab or the PDF viewer. */
export interface LocalOpenTarget {
  url: string
  kind: 'file' | 'directory' | 'pdf'
  token?: string
  rootFileUrl?: string
}

export interface LocalOpenResult {
  ok: boolean
  targets: LocalOpenTarget[]
  canceled?: boolean
  error?: string
}

export interface VastApi {
  agent: {
    onEnabled: (callback: (enabled: boolean) => void) => () => void
    onRequest: (callback: (request: AgentUiRequest) => void) => () => void
    onStatus: (callback: (sessions: AgentUiSession[]) => void) => () => void
    status: () => Promise<AgentUiSession[]>
    ready: () => Promise<void>
    tabsClosed: (tabs: string[]) => Promise<void>
    reply: (id: string, value: unknown, error?: string) => Promise<void>
    intervene: (id: string, action: 'pause' | 'resume' | 'stop') => Promise<void>
    setEnabled: (enabled: boolean) => Promise<boolean>
  }
  storage: {
    load: () => Promise<PersistedData>
    loadStartup: () => Promise<PersistedData>
    loadDeferred: () => Promise<{ generation: number; data: import('./profile-mutations').DeferredProfileData }>
    commit: (change: import('./profile-mutations').RendererProfileMutation) => Promise<{ ok: boolean; error?: string; correctedHistory?: HistoryEntry[] }>
    setWorkspaceHistoryPolicy: (workspaceId: ID, generation: number, policy: import('./history-policy').WorkspaceHistoryPolicy) => Promise<{ ok: boolean; error?: string }>
    onWorkspaceHistoryPolicyChanged: (callback: (workspaceId: ID, policy: import('./history-policy').WorkspaceHistoryPolicy) => void) => () => void
    clearHistory: () => Promise<{ ok: boolean; skipped?: number; error?: string }>
    save: (data: PersistedData) => Promise<{ ok: boolean; error?: string }>
    flush: (data: PersistedData) => Promise<{ ok: boolean; error?: string }>
    /** Clears history from storage backups; used after "Clear all history". */
    scrubHistoryBackups: () => Promise<{ ok: boolean; scrubbed?: number; skipped?: number; error?: string }>
    exportData: () => Promise<{ ok: boolean; path?: string; error?: string }>
    importData: () => Promise<{ ok: boolean; data?: PersistedData; error?: string }>
    exportFullBackup: () => Promise<MigrationReport>
    importFullBackup: () => Promise<MigrationReport>
    cancelFullBackup: () => Promise<boolean>
    onBackupProgress: (callback: (progress: BackupOperationProgress) => void) => () => void
    onSitePermissionsChanged: (callback: (permissions: SitePermissionOverride[]) => void) => () => void
  }
  dataPath: {
    info: () => Promise<DataPathInfo>
    openDataFolder: () => Promise<{ ok: boolean; error?: string }>
    changeDataDirectory: () => Promise<MigrationReport>
  }
  importer: {
    discover: () => Promise<BrowserImportCatalog>
    prepare: (request: BrowserImportPrepareRequest) => Promise<BrowserImportPreview>
    preview: (token: string) => Promise<BrowserImportPreview>
    commit: (request: BrowserImportCommitRequest) => Promise<BrowserImportCommitReceipt>
    status: () => Promise<BrowserImportStatus>
    prepareExtension: (operationId: string, extensionId: string) => Promise<BrowserImportExtensionPreparation>
    confirmExtension: (request: BrowserImportExtensionConfirmRequest) => Promise<BrowserImportExtensionReceipt>
    declineExtension: (operationId: string, extensionId: string) => Promise<BrowserImportExtensionReceipt>
    discard: (token: string) => Promise<void>
  }
  newTabBackground: {
    get: () => Promise<{ ok: boolean; dataUrl?: string; error?: string }>
    choose: () => Promise<{ ok: boolean; canceled?: boolean; dataUrl?: string; error?: string }>
  }
  visualProfiles: {
    list: () => Promise<VisualProfileResult>
    save: (name: string, values: VisualProfileValues) => Promise<VisualProfileResult & { id?: string }>
    update: (id: string, values: VisualProfileValues) => Promise<VisualProfileResult>
    rename: (id: string, name: string) => Promise<VisualProfileResult>
    remove: (id: string) => Promise<VisualProfileResult>
    setApplied: (id: string | null) => Promise<VisualProfileResult>
    applyImage: (id: string) => Promise<{ ok: true; dataUrl: string } | { ok: false; error: string }>
    restoreImage: () => Promise<{ ok: true; dataUrl?: string } | { ok: false; error: string }>
    exportProfile: (id: string) => Promise<{ ok: true; canceled: boolean } | { ok: false; error: string }>
    importProfile: () => Promise<(VisualProfileResult & { canceled?: boolean; id?: string })>
  }
  extensions: {
    list: () => Promise<VastExtensionListResult>
    loadUnpacked: () => Promise<VastExtensionMutationResult>
    installPackage: () => Promise<VastExtensionPrepareResult>
    prepareHubInstall: (id: string) => Promise<VastExtensionPrepareResult>
    prepareCwsInstall: (listingUrl: string) => Promise<VastExtensionPrepareResult>
    prepareCwsCurrentTab: (webContentsId: number) => Promise<VastExtensionPrepareResult>
    confirmInstall: (token: string) => Promise<VastExtensionMutationResult>
    cancelInstall: (token: string) => Promise<{ ok: boolean; error?: string }>
    catalog: (input: { query?: string; category?: string; page?: number; sort?: 'popular' | 'updated' }) => Promise<{ ok: boolean; catalog?: VastHubCatalogResult; error?: string }>
    catalogDetails: (id: string) => Promise<{ ok: boolean; extension?: VastHubExtensionDetails; error?: string }>
    checkForUpdates: (id?: string) => Promise<{ ok: boolean; extensions?: VastExtensionInfo[]; error?: string }>
    approveUpdate: (id: string) => Promise<VastExtensionMutationResult>
    enable: (id: string) => Promise<VastExtensionMutationResult>
    disable: (id: string) => Promise<VastExtensionMutationResult>
    reload: (id: string) => Promise<VastExtensionMutationResult>
    remove: (id: string) => Promise<VastExtensionMutationResult>
    approvePermissions: (id: string, permissions: VastNativePermission[]) => Promise<VastExtensionMutationResult>
    setPermission: (id: string, permission: VastNativePermission, granted: boolean) => Promise<VastExtensionMutationResult>
    contributions: () => Promise<{ ok: boolean; contributions?: VastExtensionContributionSnapshot; error?: string }>
    prepareSurface: (id: string, kind: VastExtensionSurfaceKind, partition: string) => Promise<VastExtensionSurfaceResult>
    prepareSidebar: (key: string) => Promise<{ ok: boolean; surface?: { src: string; partition: string }; error?: string }>
    dispatchContribution: (key: string, context?: Record<string, unknown>) => Promise<{ ok: boolean; outcome?: VastContributionDispatchOutcome; error?: string }>
    chromeContextMenu: (guestId: number) => Promise<{ ok: boolean; items?: Array<{ token: string; label: string; enabled: boolean; group?: string }>; error?: string }>
    clickChromeContextMenu: (guestId: number, token: string) => Promise<{ ok: boolean; error?: string }>
    respondToUiRequest: (response: VastUiBrokerResponse) => Promise<{ ok: boolean; error?: string }>
    reportTabEvent: (name: 'tabs.onActivated' | 'tabs.onCreated' | 'tabs.onUpdated' | 'tabs.onRemoved', payload: unknown) => Promise<{ ok: boolean; error?: string }>
    onContributionsChanged: (callback: (snapshot: VastExtensionContributionSnapshot) => void) => () => void
    onUiRequest: (callback: (request: VastUiBrokerRequest) => void) => () => void
    onChanged: (callback: () => void) => () => void
    onOpenPopup: (callback: (extensionId: string) => void) => () => void
  }
  privacy: {
    clearSiteData: (origin?: string, webContentsId?: number) => Promise<{ ok: boolean; error?: string }>
    /** Website data, site permissions and backup scrub; the caller saves its own profile lists first. */
    deleteBrowsingData: (request: BrowsingDataRequest) => Promise<{ ok: boolean; report?: { scrubbed: number; skipped: number }; error?: string }>
    getSiteInformation: (webContentsId: number, url: string) => Promise<{ ok: boolean; info?: SiteInformation; error?: string }>
    /** Main-owned. With webContentsId the change applies to that tab's session and workspace (private stays in memory). */
    changeSitePermission: (change: {
      webContentsId?: number
      origin: string
      workspaceId?: string
      kind?: SitePermissionKind
      embeddingOrigin?: string
      setting?: 'allow' | 'block'
    }) => Promise<{ ok: boolean; error?: string }>
    clearSitePermissions: () => Promise<{ ok: boolean; error?: string }>
    endPrivateWorkspace: (workspaceId: string) => Promise<{ ok: boolean; error?: string }>
    revokeFileAccess: (webContentsId: number, origin: string) => Promise<{ ok: boolean; error?: string }>
    configureIdentity: (webContentsId: number, identity: WorkspaceIdentitySettings, url: string, identityId: ID) => Promise<{ ok: boolean; error?: string }>
  }
  avidae: {
    status: () => Promise<AvidaeStatus>
    start: () => Promise<AvidaeStatus>
    stop: () => Promise<AvidaeStatus>
    installDependencies: () => Promise<AvidaeStatus>
    installModule: () => Promise<AvidaeStatus>
    cancelModuleInstall: () => Promise<AvidaeStatus>
    onModuleChanged: (callback: (module: AvidaeModuleStatus) => void) => () => void
  }
  notes: {
    exportMarkdown: (title: string, body: string) => Promise<{ ok: boolean; path?: string; error?: string }>
  }
  notices: {
    list: () => Promise<{ ok: boolean; result?: VastNoticesResult; error?: string }>
  }
  relay: {
    state: () => Promise<RelayClientSnapshot>
    dismiss: (presentationId: string) => Promise<{ ok: boolean; error?: string }>
    performAction: (presentationId: string) => Promise<RelayActionResult>
    onStateChanged: (callback: (state: RelayClientSnapshot) => void) => () => void
  }
  downloads: {
    defaultDirectory: () => Promise<string>
    chooseDirectory: () => Promise<{ ok: true; directory?: string } | { ok: false; error: string }>
    listCurrent: () => Promise<DownloadItem[]>
    onChanged: (callback: (item: DownloadItem) => void) => () => void
    showInFolder: (path: string) => Promise<{ ok: boolean; error?: string }>
    openFile: (path: string) => Promise<{ ok: boolean; error?: string }>
    pause: (id: ID) => Promise<{ ok: boolean; error?: string }>
    resume: (id: ID) => Promise<{ ok: boolean; error?: string }>
    cancel: (id: ID) => Promise<{ ok: boolean; error?: string }>
    retry: (id: ID) => Promise<{ ok: boolean; error?: string }>
    clearCompleted: () => Promise<{ ok: boolean; error?: string }>
  }
  passwords: {
    /** Saved site sign-ins and the website passwords Vast 1.1.0 left behind. */
    state: () => Promise<{ ok: boolean; state?: PasswordManagerState; error?: string }>
    resolveHttpAuth: (requestId: string, answer: { username: string; password: string; remember?: boolean } | null) => Promise<{ ok: boolean; error?: string }>
    /** Deletes the saved sign-in a sign-in dialog was filled from. */
    forgetHttpAuth: (requestId: string) => Promise<{ ok: boolean; error?: string }>
    resolveClientCertificate: (requestId: string, fingerprint: string | null) => Promise<{ ok: boolean; error?: string }>
    /** Deletes one saved site sign-in. */
    remove: (id: string) => Promise<{ ok: boolean; removed?: boolean; error?: string }>
    /** Exports the website passwords Vast 1.1.0 saved to a CSV file, after confirming the person. */
    exportLegacy: (fallbackConfirmed?: boolean) => Promise<PasswordReauthResult & { canceled?: boolean; count?: number }>
    /** Deletes the website passwords Vast 1.1.0 saved. */
    removeLegacy: () => Promise<{ ok: boolean; removed?: number; error?: string }>
    onHttpAuth: (callback: (request: HttpAuthRequest) => void) => () => void
    onClientCertificate: (callback: (request: ClientCertificateRequest) => void) => () => void
    /** The tab behind a pending certificate request closed or crashed. */
    onClientCertificateClosed: (callback: (payload: { requestId: string }) => void) => () => void
    onChanged: (callback: () => void) => () => void
  }
  ui: {
    onNotification: (callback: (notification: UiNotificationPayload) => void) => () => void
    onPrompt: (callback: (prompt: UiPromptPayload) => void) => () => void
    onPromptCancelled: (callback: (promptId: string) => void) => () => void
    resolvePrompt: (id: ID, actionId: string, value?: string) => Promise<{ ok: boolean; error?: string }>
    /** A live preview of a tab offered in the screen-sharing picker; '' ends the preview. */
    screenSharePreview: (promptId: ID, sourceId: string) => Promise<{ ok: boolean; dataUrl?: string; error?: string }>
  }
  shell: {
    openExternal: (url: string) => Promise<{ ok: boolean; error?: string }>
  }
  oauth: {
    requestFallback: (input: {
      url: string
      fallbackUrl?: string
      reason?: string
    }) => Promise<{ ok: boolean; error?: string }>
  }
  browser: {
    /** The clipboard's text, for the omnibox's Paste and go (read only on that right-click). */
    readClipboardText: () => Promise<{ ok: boolean; text?: string; error?: string }>
    writeClipboardText: (text: string) => Promise<{ ok: boolean; error?: string }>
    onOpenTabRequest: (callback: (request: BrowserTabOpenRequest) => void) => () => void
    onExtensionCompatibilityTabCommand: (callback: (command: ExtensionCompatibilityTabCommand) => void) => () => void
    confirmExtensionCompatibilityTab: (requestId: string, webContentsId: number) => Promise<{ ok: boolean; error?: string }>
    selectExtensionCompatibilityTab: (webContentsId: number) => Promise<{ ok: boolean; error?: string }>
    onExternalProtocolRequest: (callback: (request: ExternalProtocolRequest) => void) => () => void
    resolveExternalProtocolRequest: (id: ID, allow: boolean) => Promise<{ ok: boolean; error?: string }>
    onHtmlFullscreenState: (callback: (state: HtmlFullscreenState) => void) => () => void
    onMediaCaptureState: (callback: (state: MediaCaptureState) => void) => () => void
    onExclusiveAccess: (callback: (notice: ExclusiveAccessNotice) => void) => () => void
    onGuestNavigationState: (callback: (state: GuestNavigationState) => void) => () => void
    stopCapture: (webContentsId: number) => Promise<{ ok: boolean; error?: string }>
    /** Runs beforeunload; closed is false when the person chose to stay. */
    closeGuest: (webContentsId: number) => Promise<{ ok: boolean; closed: boolean; error?: string }>
    /** The person answered "Leave site?": on Leave repeat the held navigation, on Stay show the page's URL again. */
    onUnloadDecision: (callback: (detail: { webContentsId: number; leave: boolean; pendingUrl?: string }) => void) => () => void
    /** The page has unsaved form input; Smart Unload keeps the tab. */
    onUnloadProtection: (callback: (detail: { webContentsId: number; active: boolean }) => void) => () => void
    setKeepAwake: (webContentsId: number, keepAwake: boolean) => Promise<{ ok: boolean; error?: string }>
    onShortcut: (callback: (shortcut: string) => void) => () => void
    onPrepareClose: (callback: (requestId: string) => void | Promise<void>) => () => void
    closeReady: (requestId: string, result: { ok: boolean; error?: string }) => Promise<{ ok: boolean; error?: string }>
    detachTab: (tab: DetachedTabPayload) => Promise<{ ok: boolean; error?: string }>
    reattachDetachedTab: (tab: DetachedTabPayload) => Promise<{ ok: boolean; attached?: boolean; error?: string }>
    onDetachedTabReattach: (callback: (tab: DetachedTabPayload) => void) => () => void
    syncDetachedTab: (tab: DetachedTabPayload) => Promise<{ ok: boolean; error?: string }>
    copyImageAt: (webContentsId: number, x: number, y: number) => Promise<{ ok: boolean; error?: string }>
    downloadUrl: (webContentsId: number, url: string) => Promise<{ ok: boolean; error?: string }>
    printWebContents: (webContentsId: number) => Promise<{ ok: boolean; error?: string }>
    /** Save Page As; canceled when the person closed the dialog. */
    savePage: (webContentsId: number) => Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }>
    spellcheckInfo: () => Promise<{ ok: boolean; languages: string[]; words: string[]; platform: string }>
    removeDictionaryWord: (word: string) => Promise<{ ok: boolean; error?: string }>
    /** Rebuild a freshly created tab's back/forward list from its saved history. */
    restoreHistory: (webContentsId: number, history: TabHistorySnapshot) => Promise<{ ok: boolean; error?: string }>
    navigationEntries: (webContentsId: number, direction: 'back' | 'forward') => Promise<{ ok: boolean; entries: NavigationEntrySummary[]; error?: string }>
    goToEntry: (webContentsId: number, index: number) => Promise<{ ok: boolean; error?: string }>
    /** HTTPS-only mode: the http:// URL Vast upgraded, when an upgraded load failed. */
    httpsFallback: (failedUrl: string) => Promise<{ ok: boolean; httpUrl?: string; error?: string }>
    /** "Continue to HTTP site": exempts the host from upgrades in this tab's session. */
    allowHttp: (webContentsId: number, httpUrl: string) => Promise<{ ok: boolean; error?: string }>
    /** Spelling: adds a word to the tab's session dictionary. */
    addToDictionary: (webContentsId: number, word: string) => Promise<{ ok: boolean; error?: string }>
  }
  files: {
    /** token → folder file:// URL for every granted folder. */
    roots: () => Promise<{ ok: boolean; roots: Record<string, string> }>
    onRootGranted: (callback: (detail: { token: string; rootFileUrl: string }) => void) => () => void
    /** Omnibox paths and file:// URLs. persistent is false for private workspaces. */
    open: (inputs: string[], persistent: boolean) => Promise<LocalOpenResult>
    /** Files dropped on Vast's own chrome. */
    openDropped: (files: File[], persistent: boolean) => Promise<LocalOpenResult>
    openDialog: (mode: 'file' | 'folder', persistent: boolean) => Promise<LocalOpenResult>
  }
  pdf: {
    onCapture: (callback: (event: PdfCaptureEvent) => void) => () => void
    captures: (guestWebContentsId: number) => Promise<{ ok: boolean; captures?: PdfCaptureEvent[]; error?: string }>
    openLocalFile: (file: File) => Promise<{ ok: boolean; viewerUrl?: string; error?: string }>
    /** Saves the document with its filled-in form fields (PDF.js saveDocument bytes). */
    saveEdited: (id: string, filename: string, bytes: Uint8Array) => Promise<{ ok: boolean; canceled?: boolean; error?: string }>
    info: (id: string) => Promise<{ ok: boolean; resource?: PdfResourceInfo; error?: string }>
    readRange: (id: string, begin: number, end: number) => Promise<{ ok: boolean; data?: Uint8Array; error?: string }>
    save: (id: string, filename?: string) => Promise<{ ok: boolean; canceled?: boolean; error?: string }>
    openExternal: (id: string) => Promise<{ ok: boolean; error?: string }>
    print: (id: string) => Promise<{ ok: boolean; error?: string }>
  }
  app: {
    platform: string
    guestPreloadUrl: string
    window: {
      state: () => Promise<WindowFrameState>
      minimize: () => Promise<{ ok: boolean; error?: string }>
      toggleMaximize: () => Promise<{ ok: boolean; error?: string }>
      close: () => Promise<{ ok: boolean; error?: string }>
      onStateChanged: (callback: (state: WindowFrameState) => void) => () => void
    }
    startup: {
      openingAnimationEnabled: boolean
      openingAnimationHandledBySplash: boolean
      openingAnimationSoundVolume: number
    }
    uiReady: () => void
    cwsNavigationStatus: () => Promise<{ enabled: boolean }>
    versions: {
      electron: string
      chrome: string
      node: string
    }
    diagnostics: () => Promise<{
      appVersion: string
      platform: string
      userDataPath: string
      storagePath: string
      dataPath: DataPathInfo
      backupCount: number
      recovery: StorageRecoveryState
      electron: string
      chrome: string
      node: string
      googleAuth: {
        model: string
        partition: string
        chrome: string
        electron: string
        identityProfile: string
        lastStatus: string
        logPath: string
      }
      releaseChannel: string
      distributionChannel: string
      releaseRepo: string
      updaterEnabled: boolean
      updaterReason: string
      privateBuild: boolean
      packaged: boolean
      labsEnabled: boolean
      recentEvents: Array<{
        at: string
        category: 'renderer' | 'guest' | 'gpu' | 'child' | 'window'
        event: string
        details?: Record<string, string | number | boolean | null>
      }>
      }>
    processMetrics: () => Promise<{
      totalWorkingSetMb: number
      processes: Array<{ type: string; workingSetMb: number }>
    }>
    performanceCounters: () => Promise<{
      storageWrites: number
      storageBytes: number
      rollingBackups: number
      storageWriteDurationMs: number
      downloadProgressEvents: number
      downloadDurableWrites: number
      extensionTabEventIpc?: number
      nativeExtensionEvents?: number
      nativeHostsCreated?: number
      nativeHostsDestroyed?: number
      /** Since the previous read; present when the performance report is enabled. */
      eventLoopDelayP95Ms?: number
      eventLoopDelayP99Ms?: number
      eventLoopDelayMaxMs?: number
    }>
    getDefaultBrowserStatus: () => Promise<DefaultBrowserStatus>
    openDefaultBrowserSettings: () => Promise<{ ok: boolean; status?: DefaultBrowserStatus; error?: string }>
  }
  network: {
    getDevices: () => Promise<{ ok: boolean; devices?: NetworkDevice[]; logs?: string[]; scanning?: boolean; startedAt?: number; finishedAt?: number; error?: string }>
    scan: (options?: NetworkScanOptions) => Promise<{ ok: boolean; devices?: NetworkDevice[]; logs?: string[]; startedAt?: number; finishedAt?: number; error?: string }>
    updateDevice: (id: ID, patch: NetworkDevicePatch) => Promise<{ ok: boolean; device?: NetworkDevice; error?: string }>
    forgetDevice: (id: ID) => Promise<{ ok: boolean; error?: string }>
    clearCache: () => Promise<{ ok: boolean; error?: string }>
    exportInventory: () => Promise<{ ok: boolean; path?: string; error?: string }>
  }
  updater: {
    onEvent: (callback: (payload: UpdaterEvent) => void) => () => void
    status: () => Promise<UpdaterDiagnostics>
    install: () => Promise<{ ok: boolean; error?: string }>
  }
}

export type UpdaterEventType = 'disabled' | 'checking' | 'update-available' | 'downloading' | 'ready' | 'error' | 'up-to-date'

export interface UpdaterEvent {
  event: UpdaterEventType
  version?: string
  percent?: number
  message?: string
  autoDownload?: boolean
  autoInstallOnQuit?: boolean
  restartOnInstall?: boolean
}

export interface UpdaterDiagnostics {
  enabled: boolean
  reason: string
  state: 'disabled' | 'checking' | 'available' | 'downloading' | 'ready' | 'error' | 'up-to-date'
  channel: string
  autoDownload: boolean
  autoInstallOnQuit: boolean
  lastEvent?: UpdaterEvent
  lastCheckedAt?: number
  lastError?: string
}

export interface DefaultBrowserStatus {
  supported: boolean
  isDefault: boolean
  platform: string
  settingsUri?: string
  message: string
}
