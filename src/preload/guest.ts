import { contextBridge, ipcRenderer, webFrame } from 'electron/renderer'
import { installDocumentSpoofing } from '../shared/spoofing'
import { PERMISSION_STATE_EVENT_PREFIX, installPermissionStateBridge } from '../shared/permission-prompt-state'
import { GUEST_DOCUMENT_START_CHANNEL, type GuestDocumentStartRequest, type GuestDocumentStartResponse } from '../shared/guest-document-start'
import { installPasswordForms } from './password-forms'
import { CAPTURE_STOP_EVENT, allCaptureStateEventNames, installCaptureTracker, parseCaptureStateEvent } from '../shared/capture-tracker'

// One synchronous round trip before page scripts run (it used to be three).
// Rules were matched while the main-frame request was held, before this preload;
// they are only consumed for an http(s) main-frame document.
const documentStartRequest: GuestDocumentStartRequest = {
  url: location.href,
  documentRules: process.isMainFrame && /^https?:$/.test(location.protocol)
}
const documentStart = (ipcRenderer.sendSync(GUEST_DOCUMENT_START_CHANNEL, documentStartRequest) ?? {}) as Partial<GuestDocumentStartResponse>

if (process.isMainFrame && location.href !== 'about:blank') {
  let reported = false
  let framePaintFallback: number | undefined
  const reportPageReady = (): void => {
    reported = true
    window.clearTimeout(framePaintFallback)
    paintObserver.disconnect()
    ipcRenderer.sendToHost('vast:page-ready-to-show')
  }
  const paintObserver = new PerformanceObserver((list) => {
    if (list.getEntries().some((entry) => entry.name === 'first-contentful-paint')) reportPageReady()
  })
  paintObserver.observe({ type: 'paint', buffered: true })
  window.addEventListener('DOMContentLoaded', () => {
    // Embedded frames can paint without producing a timing entry in this document.
    if (!reported && window.frames.length > 0) framePaintFallback = window.setTimeout(reportPageReady, 1200)
  }, { once: true })
}

if (documentStart.spoofing && typeof documentStart.spoofing === 'object') {
  try {
    contextBridge.executeInMainWorld({ func: installDocumentSpoofing, args: [documentStart.spoofing] })
  } catch {
    // Network headers remain coherent if Chromium locks down one JS surface.
  }
}

// Pages read the permission state Vast enforces, as in Chrome: Ask is
// "prompt", and decisions or resets update live status objects with a
// `change` event. Nothing is granted by this.
if (documentStart.permissionStates && typeof documentStart.permissionStates === 'object' && Object.keys(documentStart.permissionStates).length > 0) {
  try {
    contextBridge.executeInMainWorld({ func: installPermissionStateBridge, args: [documentStart.permissionStates] })
  } catch {
    // Pages keep the native reading.
  }
}

if (typeof documentStart.privacyScript === 'string' && documentStart.privacyScript) {
  void webFrame.executeJavaScript(documentStart.privacyScript).catch(() => undefined)
}

// A decision, reset or expiry in Vast: the page's status objects follow it.
ipcRenderer.on('vast:permission-state', (_event, states: unknown) => {
  if (!states || typeof states !== 'object') return
  for (const [name, state] of Object.entries(states as Record<string, unknown>)) {
    if (/^[a-z-]{1,40}$/.test(name) && (state === 'granted' || state === 'denied' || state === 'prompt')) {
      window.dispatchEvent(new Event(`${PERMISSION_STATE_EVENT_PREFIX}${name}:${state}`))
    }
  }
})

// Capture indicators and Stop: the main world reports live capture tracks;
// main shows them on the tab and can ask this document to stop them.
if (process.isMainFrame && /^https?:$/.test(location.protocol)) {
  try {
    contextBridge.executeInMainWorld({ func: installCaptureTracker, args: [] })
    for (const name of allCaptureStateEventNames()) {
      const state = parseCaptureStateEvent(name)
      if (state) window.addEventListener(name, () => ipcRenderer.send('vast:guest:capture-state', state))
    }
    ipcRenderer.on('vast:capture:stop', () => window.dispatchEvent(new Event(CAPTURE_STOP_EVENT)))
  } catch {
    // The tab stays marked from the grant until it navigates.
  }
}

// Keys a page may claim (see PAGE_FIRST_SHORTCUTS): once the event finished
// dispatching, tell main when the page prevented it, so Vast does not also act.
window.addEventListener('keydown', (event) => {
  if (!event.isTrusted || !(event.ctrlKey || event.metaKey || /^F\d{1,2}$/.test(event.key))) return
  setTimeout(() => {
    if (event.defaultPrevented) ipcRenderer.send('vast:guest:key-prevented')
  }, 0)
}, true)

// Unsaved work, for beforeunload and Smart Unload: whether the person
// interacted with the page (Chrome only shows "Leave site?" after that) and
// whether they typed into a form since it loaded (such tabs are not
// discarded). Main frame only; reported once per change.
if (process.isMainFrame) {
  let activated = false
  let edited = false
  const report = (): void => ipcRenderer.send('vast:guest:unsaved-state', { activated, edited })
  const onActivation = (event: Event): void => {
    if (activated || !event.isTrusted) return
    activated = true
    report()
  }
  for (const type of ['keydown', 'mousedown', 'pointerdown', 'touchend']) window.addEventListener(type, onActivation, { capture: true, passive: true })
  window.addEventListener('input', (event) => {
    if (edited || !event.isTrusted) return
    const target = event.target
    const editable = target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement ||
      (target instanceof HTMLInputElement && !['button', 'submit', 'reset', 'image', 'hidden', 'search', 'range', 'color'].includes(target.type)) ||
      (target instanceof HTMLElement && target.isContentEditable)
    if (!editable) return
    edited = true
    report()
  }, { capture: true, passive: true })
  // A submitted form has been handed to the site.
  window.addEventListener('submit', (event) => {
    if (!edited || !event.isTrusted) return
    edited = false
    report()
  }, { capture: true, passive: true })
}

// No extension execution API is exposed to the page or to content scripts.
if (Array.isArray(documentStart.documentRules)) for (const script of documentStart.documentRules) {
  if (typeof script === 'string') void webFrame.executeJavaScript(script).catch(() => undefined)
}

let scrollBoundaryFrame = 0
let pendingScrollTarget: EventTarget | null = null
let lastScrollAtTop: boolean | undefined
let topOverscrollDistance = 0
let topOverscrollVisible = false

function scrollTopFor(target: EventTarget | null): number {
  // Wheel input may bubble from an inner list to a scrollable ancestor. Read
  // current offsets first; scrollHeight/clientHeight can force layout here.
  for (let element = target instanceof Element ? target : null; element; element = element.parentElement) {
    if (element.scrollTop > 1) return element.scrollTop
  }
  const scrollingElement = document.scrollingElement
  return Math.max(window.scrollY, scrollingElement?.scrollTop ?? 0)
}

function publishScrollBoundary(target: EventTarget | null = null): void {
  const atTop = scrollTopFor(target) <= 1
  if (!atTop && topOverscrollVisible) {
    topOverscrollVisible = false
    topOverscrollDistance = 0
    ipcRenderer.sendToHost('vast:purist-top-overscroll', 'hide')
  }
  if (atTop === lastScrollAtTop) return
  lastScrollAtTop = atTop
  ipcRenderer.sendToHost('vast:scroll-boundary', atTop)
}

function onTopOverscrollWheel(event: WheelEvent): void {
  if (!Number.isFinite(event.deltaY) || event.deltaY === 0) return
  const pixelScale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1
  if (event.deltaY < 0 && scrollTopFor(event.target) <= 1) {
    topOverscrollDistance = Math.min(48, topOverscrollDistance + Math.abs(event.deltaY * pixelScale))
    if (!topOverscrollVisible && topOverscrollDistance >= 18) {
      topOverscrollVisible = true
      ipcRenderer.sendToHost('vast:purist-top-overscroll', 'show')
    }
    return
  }
  topOverscrollDistance = 0
  if (!topOverscrollVisible) return
  topOverscrollVisible = false
  ipcRenderer.sendToHost('vast:purist-top-overscroll', 'hide')
}

function queueScrollBoundary(event?: Event): void {
  pendingScrollTarget = event?.target ?? pendingScrollTarget
  if (scrollBoundaryFrame) return
  scrollBoundaryFrame = window.requestAnimationFrame(() => {
    scrollBoundaryFrame = 0
    const target = pendingScrollTarget
    pendingScrollTarget = null
    publishScrollBoundary(target)
  })
}

document.addEventListener('scroll', queueScrollBoundary, { capture: true, passive: true })
document.addEventListener('wheel', onTopOverscrollWheel, { capture: true, passive: true })
window.addEventListener('pageshow', () => queueScrollBoundary())
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => queueScrollBoundary(), { once: true })
} else {
  queueScrollBoundary()
}

// Saved passwords: login fields, filling and offers to save (main frame only).
if (process.isMainFrame) installPasswordForms()
