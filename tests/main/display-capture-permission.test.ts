import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const sessions = readFileSync(new URL('../../src/main/sessions.ts', import.meta.url), 'utf8')
const controller = readFileSync(new URL('../../src/main/permissions/site-permissions.ts', import.meta.url), 'utf8')
const between = (start: string, end: string): string => sessions.slice(sessions.indexOf(start), sessions.indexOf(end, sessions.indexOf(start)))

// Electron 45 reports getDisplayMedia to the permission handlers as
// `display-capture`; Electron 42-44 sent an empty `media` request instead.
test('screen capture permission is gated like the Electron 44 empty media request', () => {
  // The gate grants no source by itself; the WebRTC block still applies
  // (forcedDecision answers false for camera when WebRTC is disabled).
  assert.match(controller, /if \(\(permission === 'media' && mediaTypes\.length === 0\) \|\| permission === 'display-capture'\) \{\s+answer\(deps\(\)\.forcedDecision\(topOrigin, 'camera', settings\) !== false\)/)
  assert.match(sessions, /webRtcBlockedFor\(origin, settings\)/)
})

test('permission checks let display-capture reach the source picker unless WebRTC is blocked', () => {
  assert.match(controller, /if \(permission === 'display-capture'\) return deps\(\)\.forcedDecision\(topOrigin, 'camera', settings\) !== false/)
})

test('the display media handler still requires a user gesture and a picked source', () => {
  const displayHandler = between('targetSession.setDisplayMediaRequestHandler(', 'const requestId = randomUUID()')
  assert.match(displayHandler, /!request\.userGesture/)
  assert.match(sessions, /title: 'Choose what to share'/)
})

const shareSources = readFileSync(new URL('../../src/main/screen-share-sources.ts', import.meta.url), 'utf8')
const picker = readFileSync(new URL('../../src/renderer/components/ui/ScreenSharePicker.tsx', import.meta.url), 'utf8')
const guestEvents = readFileSync(new URL('../../src/main/guest-runtime-events.ts', import.meta.url), 'utf8')

test('only browser tabs, never extension surfaces, are offered for tab sharing', () => {
  const attach = between("mainWindow.webContents.on('did-attach-webview'", 'const guardMainChromeNavigation')
  const surfaceReturn = attach.indexOf('bindPreparedSurface(guestContents, token)) return')
  const register = attach.indexOf('registerBrowserTabGuest(guestContents)')
  assert.ok(surfaceReturn > -1 && register > surfaceReturn, 'extension surfaces return before tab registration')
})

test('a site is offered only other tabs from its own browsing session', () => {
  const list = shareSources.slice(shareSources.indexOf('export function shareableTabsFor('), shareSources.indexOf('function thumbnailDataUrl('))
  assert.match(list, /contents !== requesting/)
  assert.match(list, /contents\.session === requesting\.session/)
  assert.match(list, /!contents\.isCrashed\(\)/)
})

test('a picked tab is re-validated and shared with audio only when the switch is on', () => {
  const handler = between('targetSession.setDisplayMediaRequestHandler(', "}, { useSystemPicker: process.platform === 'darwin' })")
  assert.match(handler, /shareableTabsFor\(requestingContents\)\.find\(\(candidate\) => candidate\.contents\.id === selected\.tabContentsId\)/)
  assert.match(handler, /video: tab\.mainFrame/)
  assert.match(handler, /selected\.includeAudio \? \{ audio: tab\.mainFrame, enableLocalEcho: true \} : \{\}/)
  assert.match(handler, /trackCapturedGuest\(tab\)/)
  assert.match(handler, /audio: selected\.includeAudio \? 'loopback' : undefined/)
  assert.match(handler, /const systemAudio = request\.audioRequested && process\.platform === 'win32'/)
  assert.doesNotMatch(handler, /sources\[0\]/, 'the handler never shares a source the person did not pick')
})

test('the picker offers Tab, Window and Entire screen with an audio switch', () => {
  assert.match(picker, /const KINDS: ScreenShareSourceKind\[\] = \['tab', 'window', 'screen'\]/)
  assert.match(picker, /role="switch"/)
  assert.match(picker, /useState<Record<ScreenShareSourceKind, boolean>>\(\{ tab: true, window: false, screen: false \}\)/, 'tab audio defaults on, system audio is opt-in')
  assert.match(picker, /disabled=\{!selected\}/, 'nothing is shared until a source is chosen')
})

test('a shared tab stays protected until Chromium stops capturing it', () => {
  const tracker = guestEvents.slice(guestEvents.indexOf('export function trackCapturedGuest('), guestEvents.indexOf('// Main-side reads are local'))
  assert.match(tracker, /contents\.isBeingCaptured\(\)/)
  assert.match(tracker, /stopTrackingCapturedGuest\(contents\)/)
})
