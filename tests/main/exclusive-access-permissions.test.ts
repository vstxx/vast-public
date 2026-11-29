import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { permissionKindsFromElectronPermission, resolveStoredPermissionPolicy, upsertOriginPermissionOverride } from '../../src/main/permission-policy.ts'
import { DEFAULT_SETTINGS } from '../../src/shared/constants.ts'
import { KIND_POLICIES } from '../../src/main/permissions/permission-model.ts'
import { sitePermissionLabel } from '../../src/shared/permission-labels.ts'
import type { BrowserSettings } from '../../src/shared/types.ts'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')
const sessions = read('../../src/main/sessions.ts')
const controller = read('../../src/main/permissions/site-permissions.ts')
const guestEvents = read('../../src/main/guest-runtime-events.ts')
const storage = read('../../src/main/storage.ts')
const app = read('../../src/renderer/app/App.tsx')
const modalShell = read('../../src/renderer/components/ui/ModalShell.tsx')
const topLayer = read('../../src/renderer/lib/top-layer.ts')
const guestPreload = read('../../src/preload/guest.ts')

function settings(): BrowserSettings {
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as BrowserSettings
}

test('mouse lock, keyboard lock and window management map to their own site permissions', () => {
  assert.deepEqual(permissionKindsFromElectronPermission('pointerLock'), ['pointer-lock'])
  assert.deepEqual(permissionKindsFromElectronPermission('keyboardLock'), ['keyboard-lock'])
  assert.deepEqual(permissionKindsFromElectronPermission('window-management'), ['window-management'])
  for (const kind of ['pointer-lock', 'keyboard-lock', 'window-management']) {
    assert.ok(KIND_POLICIES[kind as keyof typeof KIND_POLICIES].queryNames.includes(kind), `${kind} is reported to navigator.permissions`)
    assert.notEqual(sitePermissionLabel(kind), kind, `${kind} has a readable label`)
    assert.match(storage, new RegExp(`'${kind}'`), `${kind} overrides survive a restart`)
  }
})

test('defaults follow Chrome: the locks are allowed, seeing every display is asked', () => {
  const current = settings()
  assert.equal(current.security.permissionPointerLock, 'allow')
  assert.equal(current.security.permissionKeyboardLock, 'allow')
  assert.equal(current.security.permissionWindowManagement, 'ask')
  assert.equal(resolveStoredPermissionPolicy(current, 'https://game.example', 'pointer-lock'), 'allow')
  assert.equal(resolveStoredPermissionPolicy(current, 'https://slides.example', 'window-management'), 'ask')
  const blocked = upsertOriginPermissionOverride(current, 'https://game.example', 'pointer-lock', 'block')
  assert.equal(resolveStoredPermissionPolicy(blocked, 'https://game.example', 'pointer-lock'), 'block')
  assert.equal(resolveStoredPermissionPolicy(blocked, 'https://other.example', 'pointer-lock'), 'allow')
})

test('stored permission defaults are validated as allow, ask or block', () => {
  for (const key of ['permissionPointerLock', 'permissionKeyboardLock', 'permissionWindowManagement', 'permissionCamera']) {
    assert.match(storage, new RegExp(`'${key}'`))
  }
  assert.match(storage, /\[`security\.\$\{key\}`, new Set\(\['allow', 'ask', 'block'\]\)\]/)
})

test('a granted lock shows the Esc bubble, and a prompted grant waits for focus to settle', () => {
  assert.match(sessions, /onExclusiveAccessGranted: \(contents, kind\) => noteGuestExclusiveAccessGranted\(contents, kind\)/)
  assert.match(controller, /const kind = permission === 'pointerLock' \? 'pointer-lock' : 'keyboard-lock'/)
  assert.match(controller, /if \(!prompted\) \{\s+lock\(\)/)
  assert.match(controller, /contents\.focus\(\)\s+setTimeout\(\(\) => \(requestIsCurrent\(\) \? lock\(\) : answer\(false\)\), EXCLUSIVE_ACCESS_FOCUS_SETTLE_MS\)/)
})

test('a keyboard-locked full-screen tab receives Vast shortcuts and F11', () => {
  const input = sessions.slice(sessions.indexOf("contents.on('before-input-event'"), sessions.indexOf('installWindowOpenRouting(contents)', sessions.indexOf("contents.on('before-input-event'")))
  const bypass = input.indexOf('if (isGuestKeyboardLockActive(contents)) return')
  assert.ok(bypass > -1 && bypass < input.indexOf('isBrowserFullscreenInput(input)'), 'the lock is checked before F11 and shortcuts')
  assert.match(guestEvents, /return keyboardLockGranted\.has\(contents\.id\) && isGuestHtmlFullscreen\(contents\)/)
  assert.match(guestEvents, /if \(!isMainFrame \|\| isInPlace\) return\s+clearGuestMediaCapture\(contents\)\s+\/\/ Chromium releases Keyboard Lock when the document goes away\.\s+keyboardLockGranted\.delete\(contents\.id\)/, 'a new document drops the lock')
})

test('full screen on a chosen display moves the window there and back', () => {
  assert.match(guestEvents, /'html-fullscreen-display'/)
  assert.match(guestEvents, /moveWindowToDisplay\(owner, requestedDisplay\)/)
  assert.match(guestEvents, /session\.restorePlacement\?\.\(\)/)
})

test('site requests stay answerable over a full-screen tab', () => {
  assert.doesNotMatch(app, /!htmlFullscreenSession && <ActionPromptModal/)
  assert.match(app, /<ExclusiveAccessBubble \/>/)
  assert.match(modalShell, /<dialog ref=\{setTopLayerDialog\}/)
  assert.match(topLayer, /element\.showModal\(\)/)
  assert.match(topLayer, /document\.addEventListener\('fullscreenchange', raise\)/)
})

test('an answered prompt stops blocking the page as soon as it starts to leave', () => {
  // A modal dialog keeps the page inert; during the exit it is reopened
  // non-modal and click-through, and a full-screen change keeps it that way.
  assert.match(modalShell, /if \(exiting && dialogRef\.current\) releaseModalTopLayer\(dialogRef\.current\)/)
  assert.match(topLayer, /element\.style\.pointerEvents = 'none'/)
  assert.match(topLayer, /if \(element\.hasAttribute\(RELEASED_ATTRIBUTE\)\) element\.show\(\)/)
})

test('a decision in the prompt updates the page permission state without a reload', () => {
  assert.match(controller, /contents\.send\('vast:permission-state', states\)/)
  assert.match(guestPreload, /window\.dispatchEvent\(new Event\(`\$\{PERMISSION_STATE_EVENT_PREFIX\}\$\{name\}:\$\{state\}`\)\)/)
})
