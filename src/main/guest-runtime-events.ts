import { ipcMain, screen, type BrowserWindow, type WebContents } from 'electron/main'
import { tabHistorySnapshot } from '../shared/tab-history'
import type { ExclusiveAccessNotice, GuestNavigationState, HtmlFullscreenState, MediaCaptureState } from '../shared/types'
import type { CaptureKinds } from '../shared/capture-tracker'
import { type CommittedEntry, replacedEntryUrl } from './guest-navigation-entries'
import { windowRegistry } from './windows/WindowRegistry'
import { securityLevelFor, trackConnectionSecurity } from './connection-security'

interface FullscreenSession {
  guestWebContentsId: number
  window: BrowserWindow
  restoreWindowed: boolean
  /** Puts the window back where it was before full screen moved it to another display. */
  restorePlacement?: () => void
}

// Keyboard Lock granted to a tab (navigator.keyboard.lock()). Chromium only
// applies it while the tab is focused and in HTML full screen; it ends when
// the tab navigates to another document.
const keyboardLockGranted = new Set<number>()
// The display a page asked to fill with Element.requestFullscreen({ screen }),
// reported by the patched runtime just before the tab enters full screen.
const requestedFullscreenDisplay = new Map<number, number>()

const protectedCaptureContents = new Set<number>()
const fullscreenByWindow = new Map<number, FullscreenSession>()
const installedContents = new Set<number>()
const committedEntries = new Map<number, CommittedEntry>()
const availabilityObservers = new WeakMap<WebContents, () => void>()

export function watchGuestAvailability(contents: WebContents, unavailable: () => void): () => void {
  availabilityObservers.set(contents, unavailable)
  return () => {
    if (availabilityObservers.get(contents) === unavailable) availabilityObservers.delete(contents)
  }
}

function isGuestContents(contents: WebContents): boolean {
  return Boolean((contents as WebContents & { hostWebContents?: WebContents }).hostWebContents)
}

const capturedContents = new Map<number, NodeJS.Timeout>()
const previewedContents = new Set<number>()
const reportedCaptureState = new Map<number, string>()
const CAPTURE_POLL_MS = 2_000
// A tab picked in the screen-sharing picker starts being captured shortly
// after the site receives the stream; give it this many polls to begin.
const CAPTURE_START_POLLS = 5

// Windows kept drawing because a tab in them is shared or previewed.
const sharedGuestWindows = new Map<number, BrowserWindow>()

function refreshWindowRendering(window: BrowserWindow): void {
  if (window.isDestroyed() || window.webContents.isDestroyed()) return
  const needed = [...sharedGuestWindows.values()].includes(window)
  window.webContents.setBackgroundThrottling(needed ? false : process.env.VAST_DISABLE_BACKGROUND_THROTTLING !== '1')
}

/**
 * A covered or occluded window stops drawing, and a shared tab inside it
 * would stop sending frames (or never paint its first one). Chrome keeps
 * captured tabs rendering; Electron does that for a whole window while one of
 * its webContents has background throttling disabled.
 */
function keepWindowRenderingFor(contents: WebContents, shared: boolean): void {
  const previous = sharedGuestWindows.get(contents.id)
  if (shared) {
    if (previous || contents.isDestroyed()) return
    const owner = windowRegistry.vastWindowForWebContents(contents)
    if (!owner || owner.isDestroyed()) return
    sharedGuestWindows.set(contents.id, owner)
    refreshWindowRendering(owner)
    return
  }
  if (!previous) return
  sharedGuestWindows.delete(contents.id)
  refreshWindowRendering(previous)
}

// What the page's capture tracker last reported (live tracks by kind).
const pageCapture = new Map<number, CaptureKinds>()
let captureIpcInstalled = false

function installCaptureStateIpc(): void {
  if (captureIpcInstalled) return
  captureIpcInstalled = true
  ipcMain.on('vast:guest:capture-state', (event, report: unknown) => {
    const contents = event.sender
    if (!installedContents.has(contents.id) || !isGuestContents(contents) || event.senderFrame !== contents.mainFrame) return
    if (!report || typeof report !== 'object') return
    const { camera, microphone, screen } = report as Record<string, unknown>
    const kinds: CaptureKinds = { camera: camera === true, microphone: microphone === true, screen: screen === true }
    if (kinds.camera || kinds.microphone || kinds.screen) {
      pageCapture.set(contents.id, kinds)
      protectedCaptureContents.add(contents.id)
    } else {
      // Every track ended: the capture (and the grant's protection) is over.
      pageCapture.delete(contents.id)
      protectedCaptureContents.delete(contents.id)
    }
    sendMediaCaptureState(contents)
  })
}

/** Vast's Stop button: the page ends every capture it holds. */
export function stopGuestCapture(contents: WebContents): void {
  if (contents.isDestroyed() || !isGuestContents(contents)) return
  contents.send('vast:capture:stop')
}

function sendMediaCaptureState(contents: WebContents): void {
  const shared = capturedContents.has(contents.id) || previewedContents.has(contents.id)
  keepWindowRenderingFor(contents, shared)
  const active = protectedCaptureContents.has(contents.id) || shared
  const kinds = pageCapture.get(contents.id)
  const state = `${active}:${shared}:${kinds ? `${kinds.camera}${kinds.microphone}${kinds.screen}` : '-'}`
  if ((reportedCaptureState.get(contents.id) ?? 'false:false') === state) return
  if (active) reportedCaptureState.set(contents.id, state)
  else reportedCaptureState.delete(contents.id)
  if (contents.isDestroyed()) return
  const owner = windowRegistry.vastWindowForWebContents(contents)
  if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) return
  const payload: MediaCaptureState = { webContentsId: contents.id, active, shared, ...(active && kinds ? { capturing: kinds } : {}) }
  owner.webContents.send('vast:browser:media-capture-state', payload)
}

export function protectGuestMediaCapture(contents: WebContents): void {
  if (!isGuestContents(contents) || contents.isDestroyed() || protectedCaptureContents.has(contents.id)) return
  protectedCaptureContents.add(contents.id)
  sendMediaCaptureState(contents)
}

export function clearGuestMediaCapture(contents: WebContents): void {
  const hadKinds = pageCapture.delete(contents.id)
  if (!protectedCaptureContents.delete(contents.id) && !hadKinds) return
  sendMediaCaptureState(contents)
}

/** Paint a background tab while the screen-sharing picker previews it. */
export function setGuestPreviewPainted(contents: WebContents, painted: boolean): void {
  if (painted && (!isGuestContents(contents) || contents.isDestroyed())) return
  if (painted) previewedContents.add(contents.id)
  else if (!previewedContents.delete(contents.id)) return
  sendMediaCaptureState(contents)
}

function stopTrackingCapturedGuest(contents: WebContents): void {
  const timer = capturedContents.get(contents.id)
  if (!timer) return
  clearInterval(timer)
  capturedContents.delete(contents.id)
  sendMediaCaptureState(contents)
}

/**
 * Keeps a tab that another tab is screen-sharing protected (not discarded or
 * frozen) for as long as Chromium is capturing it. Tab capture follows the
 * tab across navigations, so unlike the capturing side this is not cleared
 * when the shared tab navigates; it ends when the capture stops.
 */
export function trackCapturedGuest(contents: WebContents): void {
  if (!isGuestContents(contents) || contents.isDestroyed()) return
  const previous = capturedContents.get(contents.id)
  if (previous) clearInterval(previous)
  let sawCapture = false
  let polls = 0
  const timer = setInterval(() => {
    if (contents.isDestroyed()) {
      clearInterval(timer)
      capturedContents.delete(contents.id)
      reportedCaptureState.delete(contents.id)
      keepWindowRenderingFor(contents, false)
      return
    }
    polls += 1
    const capturing = contents.isBeingCaptured()
    if (capturing) sawCapture = true
    if (!capturing && (sawCapture || polls >= CAPTURE_START_POLLS)) stopTrackingCapturedGuest(contents)
  }, CAPTURE_POLL_MS)
  timer.unref?.()
  capturedContents.set(contents.id, timer)
  sendMediaCaptureState(contents)
}

// Main-side reads are local; the chrome previously fetched these with one
// synchronous IPC round trip each, several times per page load.
function sendNavigationState(contents: WebContents, reason: GuestNavigationState['reason'], sameDocument = false): void {
  if (contents.isDestroyed() || !isGuestContents(contents)) return
  const owner = windowRegistry.vastWindowForWebContents(contents)
  if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) return
  const url = contents.getURL()
  let replacedUrl: string | undefined
  if (reason === 'navigate') {
    const entry = { url, length: contents.navigationHistory.length(), index: contents.navigationHistory.getActiveIndex() }
    const previous = committedEntries.get(contents.id)
    if (sameDocument) replacedUrl = replacedEntryUrl(previous, entry)
    committedEntries.set(contents.id, { ...entry, documentUrl: sameDocument && previous ? previous.documentUrl : url })
  }
  const payload: GuestNavigationState = {
    webContentsId: contents.id,
    reason,
    url,
    title: contents.getTitle(),
    canGoBack: contents.navigationHistory.canGoBack(),
    canGoForward: contents.navigationHistory.canGoForward(),
    security: securityLevelFor(contents),
    ...(replacedUrl ? { replacedUrl } : {})
  }
  if (reason === 'navigate' || reason === 'stop') {
    const history = tabHistorySnapshot(contents.navigationHistory.getAllEntries(), contents.navigationHistory.getActiveIndex())
    if (history) payload.history = history
  }
  owner.webContents.send('vast:browser:guest-navigation-state', payload)
}

function originOf(contents: WebContents): string {
  try {
    const { protocol, host } = new URL(contents.getURL())
    return protocol === 'http:' || protocol === 'https:' ? host : ''
  } catch {
    return ''
  }
}

/** Chrome's exclusive-access bubble: tells the person how to get out again. */
function sendExclusiveAccessNotice(contents: WebContents, kind: ExclusiveAccessNotice['kind']): void {
  if (contents.isDestroyed()) return
  const owner = windowRegistry.vastWindowForWebContents(contents)
  if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) return
  const payload: ExclusiveAccessNotice = { webContentsId: contents.id, kind, origin: originOf(contents) }
  owner.webContents.send('vast:browser:exclusive-access', payload)
}

function isGuestHtmlFullscreen(contents: WebContents): boolean {
  const owner = windowRegistry.vastWindowForWebContents(contents)
  return Boolean(owner && fullscreenByWindow.get(owner.id)?.guestWebContentsId === contents.id)
}

/** Called when a tab is granted the mouse or keyboard lock. */
export function noteGuestExclusiveAccessGranted(contents: WebContents, kind: 'pointer-lock' | 'keyboard-lock'): void {
  if (!isGuestContents(contents) || contents.isDestroyed()) return
  if (kind === 'pointer-lock') {
    sendExclusiveAccessNotice(contents, 'pointer-lock')
    return
  }
  const wasGranted = keyboardLockGranted.has(contents.id)
  keyboardLockGranted.add(contents.id)
  if (!wasGranted && isGuestHtmlFullscreen(contents)) sendExclusiveAccessNotice(contents, 'keyboard-lock')
}

/**
 * True while the tab holds Keyboard Lock in HTML full screen. Its keys,
 * including Vast's own shortcuts and F11, then belong to the page, as in
 * Chrome; holding Esc still exits full screen.
 */
export function isGuestKeyboardLockActive(contents: WebContents): boolean {
  return keyboardLockGranted.has(contents.id) && isGuestHtmlFullscreen(contents)
}

/**
 * Moves the window to the display a page asked to fill, keeping its size
 * where it fits. Returns how to put it back, or nothing when no move was needed.
 */
function moveWindowToDisplay(owner: BrowserWindow, displayId: number): (() => void) | undefined {
  const target = screen.getAllDisplays().find((display) => display.id === displayId)
  if (!target || owner.isDestroyed()) return undefined
  if (screen.getDisplayMatching(owner.getBounds()).id === target.id) return undefined
  const wasFullscreen = owner.isFullScreen()
  const wasMaximized = owner.isMaximized()
  const normalBounds = owner.getNormalBounds()
  if (wasFullscreen) owner.setFullScreen(false)
  if (wasMaximized) owner.unmaximize()
  const area = target.workArea
  const width = Math.min(normalBounds.width, area.width)
  const height = Math.min(normalBounds.height, area.height)
  owner.setBounds({
    x: area.x + Math.round((area.width - width) / 2),
    y: area.y + Math.round((area.height - height) / 2),
    width,
    height
  })
  return () => {
    if (owner.isDestroyed()) return
    if (owner.isFullScreen()) owner.setFullScreen(false)
    owner.setBounds(normalBounds)
    if (wasMaximized) owner.maximize()
    if (wasFullscreen) owner.setFullScreen(true)
  }
}

function enterHtmlFullscreen(contents: WebContents): void {
  if (!isGuestContents(contents)) return
  const requestedDisplay = requestedFullscreenDisplay.get(contents.id)
  requestedFullscreenDisplay.delete(contents.id)
  const owner = windowRegistry.vastWindowForWebContents(contents)
  if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) return
  const previous = fullscreenByWindow.get(owner.id)
  if (previous && previous.guestWebContentsId !== contents.id) {
    const leavePayload: HtmlFullscreenState = { webContentsId: previous.guestWebContentsId, active: false }
    owner.webContents.send('vast:browser:html-fullscreen-state', leavePayload)
  }
  const restoreWindowed = previous?.restoreWindowed ?? !owner.isFullScreen()
  // Blink names a display only when the page holds the Window Management
  // permission; Vast then fills that display, as Chrome does.
  const restorePlacement = previous?.restorePlacement ??
    (requestedDisplay === undefined ? undefined : moveWindowToDisplay(owner, requestedDisplay))
  fullscreenByWindow.set(owner.id, { guestWebContentsId: contents.id, window: owner, restoreWindowed, restorePlacement })
  const payload: HtmlFullscreenState = { webContentsId: contents.id, active: true }
  owner.webContents.send('vast:browser:html-fullscreen-state', payload)
  if (!owner.isFullScreen()) owner.setFullScreen(true)
  sendExclusiveAccessNotice(contents, keyboardLockGranted.has(contents.id) ? 'keyboard-lock' : 'fullscreen')
}

function leaveHtmlFullscreen(contents: WebContents): void {
  const owner = windowRegistry.vastWindowForWebContents(contents)
  const entry = owner
    ? ([owner.id, fullscreenByWindow.get(owner.id)] as const)
    : [...fullscreenByWindow.entries()].find(([, session]) => session.guestWebContentsId === contents.id)
  const session = entry?.[1]
  if (!entry || !session || session.guestWebContentsId !== contents.id) return
  fullscreenByWindow.delete(entry[0])
  const sessionWindow = session.window
  if (!sessionWindow.isDestroyed() && !sessionWindow.webContents.isDestroyed()) {
    const payload: HtmlFullscreenState = { webContentsId: contents.id, active: false }
    sessionWindow.webContents.send('vast:browser:html-fullscreen-state', payload)
  }
  if (!sessionWindow.isDestroyed() && session.restoreWindowed && sessionWindow.isFullScreen()) {
    sessionWindow.setFullScreen(false)
  }
  session.restorePlacement?.()
}

export function installGuestRuntimeEventHandling(contents: WebContents): void {
  if (installedContents.has(contents.id)) return
  installedContents.add(contents.id)
  installCaptureStateIpc()
  // Before the navigation-state listeners so they read the committed state.
  trackConnectionSecurity(contents)
  contents.on('enter-html-full-screen', () => enterHtmlFullscreen(contents))
  contents.on('leave-html-full-screen', () => leaveHtmlFullscreen(contents))
  contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    // A new document ends its captures; a same-document navigation (an
    // in-app route change during a call) does not.
    if (!isMainFrame || isInPlace) return
    clearGuestMediaCapture(contents)
    // Chromium releases Keyboard Lock when the document goes away.
    keyboardLockGranted.delete(contents.id)
  })
  // Patched runtime only: Element.requestFullscreen({ screen }).
  ;(contents as unknown as NodeJS.EventEmitter).on('html-fullscreen-display', (_event: unknown, displayId: unknown) => {
    if (typeof displayId === 'number' && Number.isFinite(displayId)) requestedFullscreenDisplay.set(contents.id, displayId)
  })
  contents.on('did-navigate', () => sendNavigationState(contents, 'navigate'))
  contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
    // Pages usually set document.title right after pushState; report on the
    // next tick so that title update has been processed.
    if (isMainFrame) setImmediate(() => sendNavigationState(contents, 'navigate', true))
  })
  contents.on('did-stop-loading', () => sendNavigationState(contents, 'stop'))
  contents.on('dom-ready', () => sendNavigationState(contents, 'ready'))
  const cleanup = (): void => {
    availabilityObservers.get(contents)?.()
    leaveHtmlFullscreen(contents)
    clearGuestMediaCapture(contents)
    stopTrackingCapturedGuest(contents)
    previewedContents.delete(contents.id)
    reportedCaptureState.delete(contents.id)
    keepWindowRenderingFor(contents, false)
    keyboardLockGranted.delete(contents.id)
    requestedFullscreenDisplay.delete(contents.id)
    installedContents.delete(contents.id)
    committedEntries.delete(contents.id)
  }
  contents.once('destroyed', cleanup)
  contents.once('render-process-gone', cleanup)
}
