import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { permissionKindsFromElectronPermission, permissionOriginFromFrame, resolveStoredPermissionPolicy, upsertOriginPermissionOverride } from '../../src/main/permission-policy.ts'
import {
  DISMISSAL_EMBARGO_LIMIT,
  DismissalEmbargo,
  KIND_POLICIES,
  VisitGrants,
  answerEffect,
  effectivePermissionState,
  promptActionsFor,
  removeOverrides,
  storedPolicy,
  upsertOverride
} from '../../src/main/permissions/permission-model.ts'
import type { BrowserSettings, SitePermissionOverride } from '../../src/shared/types.ts'
import { DEFAULT_SETTINGS } from '../../src/shared/constants.ts'

const controllerSource = readFileSync(new URL('../../src/main/permissions/site-permissions.ts', import.meta.url), 'utf8')
const sessionsSource = readFileSync(new URL('../../src/main/sessions.ts', import.meta.url), 'utf8')
const storageSource = readFileSync(new URL('../../src/main/storage.ts', import.meta.url), 'utf8')
const screenShareSource = readFileSync(new URL('../../src/main/screen-share-sources.ts', import.meta.url), 'utf8')
const uiBridgeSource = readFileSync(new URL('../../src/main/ui-bridge.ts', import.meta.url), 'utf8')
const rendererSource = readFileSync(new URL('../../src/renderer/app/App.tsx', import.meta.url), 'utf8')
const preloadSource = readFileSync(new URL('../../src/preload/index.ts', import.meta.url), 'utf8')
const privacyIpcSource = readFileSync(new URL('../../src/main/ipc/privacy.ts', import.meta.url), 'utf8')

function settings(): BrowserSettings {
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as BrowserSettings
}

function withOverrides(overrides: SitePermissionOverride[]): BrowserSettings {
  const current = settings()
  current.security.sitePermissions = overrides
  return current
}

// --- Stored decisions -------------------------------------------------------

test('allow once does not persist an origin override', () => {
  assert.equal(resolveStoredPermissionPolicy(settings(), 'https://example.com', 'geolocation'), 'ask')
  assert.deepEqual(answerEffect('allow-once', 'visit-or-always'), { granted: true, visit: true, dismissed: false })
})

test('always allow and block persist only for that origin', () => {
  let current = settings()
  current = upsertOriginPermissionOverride(current, 'https://example.com', 'geolocation', 'allow')
  current = upsertOriginPermissionOverride(current, 'https://blocked.example', 'geolocation', 'block')
  assert.equal(resolveStoredPermissionPolicy(current, 'https://example.com', 'geolocation'), 'allow')
  assert.equal(resolveStoredPermissionPolicy(current, 'https://blocked.example', 'geolocation'), 'block')
  assert.equal(resolveStoredPermissionPolicy(current, 'https://other.example', 'geolocation'), 'ask')
  // Another workspace does not inherit it.
  assert.equal(resolveStoredPermissionPolicy(current, 'https://example.com', 'geolocation', 'work'), 'ask')
})

test('upserting replaces the earlier decision instead of adding a duplicate', () => {
  let overrides = upsertOverride([], { origin: 'https://a.example', kind: 'camera' }, 'allow', 1)
  overrides = upsertOverride(overrides, { origin: 'https://a.example/path', kind: 'camera' }, 'block', 2)
  assert.equal(overrides.length, 1)
  assert.equal(overrides[0]!.setting, 'block')
  assert.equal(overrides[0]!.origin, 'https://a.example')
  assert.deepEqual(upsertOverride([], { origin: 'file:///etc/passwd', kind: 'camera' }, 'allow'), [], 'only web origins are stored')
})

test('reset removes one permission or every permission of a site', () => {
  const overrides = [
    { origin: 'https://a.example', permission: 'camera', setting: 'allow', updatedAt: 1 },
    { origin: 'https://a.example', permission: 'microphone', setting: 'block', updatedAt: 1 },
    { origin: 'https://b.example', permission: 'camera', setting: 'allow', updatedAt: 1 }
  ] as SitePermissionOverride[]
  assert.deepEqual(removeOverrides(overrides, { origin: 'https://a.example', kind: 'camera' }).map((item) => `${item.origin} ${item.permission}`), ['https://a.example microphone', 'https://b.example camera'])
  assert.deepEqual(removeOverrides(overrides, { origin: 'https://a.example' }).map((item) => item.origin), ['https://b.example'])
})

test('Storage Access is keyed by the embedded site and the top-level site together', () => {
  const overrides = upsertOverride([], { origin: 'https://sso.example', kind: 'storage-access', embeddingOrigin: 'https://app.example' }, 'allow')
  const current = withOverrides(overrides)
  assert.equal(storedPolicy(current, undefined, { origin: 'https://sso.example', kind: 'storage-access', embeddingOrigin: 'https://app.example' }, true), 'allow')
  assert.equal(storedPolicy(current, undefined, { origin: 'https://sso.example', kind: 'storage-access', embeddingOrigin: 'https://tracker.example' }, true), 'ask')
})

// --- Private sessions -------------------------------------------------------

test('a private session keeps its own decisions and inherits only durable blocks', () => {
  const durable = withOverrides([
    { origin: 'https://allowed.example', permission: 'camera', setting: 'allow', updatedAt: 1 },
    { origin: 'https://blocked.example', permission: 'camera', setting: 'block', updatedAt: 1 }
  ] as SitePermissionOverride[])
  assert.equal(storedPolicy(durable, [], { origin: 'https://allowed.example', kind: 'camera' }, false), 'ask', 'a durable allow never leaks into private browsing')
  assert.equal(storedPolicy(durable, [], { origin: 'https://blocked.example', kind: 'camera' }, false), 'block', 'a durable block still applies')
  const privateOnly = upsertOverride([], { origin: 'https://site.example', kind: 'camera' }, 'allow')
  assert.equal(storedPolicy(durable, privateOnly, { origin: 'https://site.example', kind: 'camera' }, false), 'allow')
  assert.equal(storedPolicy(durable, privateOnly, { origin: 'https://site.example', kind: 'camera' }, true), 'ask', 'a private decision is invisible to the durable session')
})

test('private decisions are never written to disk and durable writes are serialized in main', () => {
  assert.match(controllerSource, /if \(privateSession && !isDurableSession\(privateSession\)\)/)
  assert.match(storageSource, /export async function mutateSitePermissions/)
  assert.match(storageSource, /sitePermissions: current\.settings\.security\.sitePermissions/, 'the renderer copy is ignored on save')
  assert.match(controllerSource, /onPrivateSessionEnded\(forgetPrivateSession\)/)
})

// --- Prompts, visits and embargo -------------------------------------------

test('each kind is asked in the shape Chrome uses', () => {
  assert.deepEqual(promptActionsFor(KIND_POLICIES.camera.shape).map((action) => action.id), ['allow-once', 'allow-always', 'block'])
  assert.deepEqual(promptActionsFor(KIND_POLICIES.notifications.shape).map((action) => action.id), ['allow-always', 'block'])
  assert.deepEqual(promptActionsFor(KIND_POLICIES['file-editing'].shape).map((action) => action.id), ['allow-once', 'deny-once'])
})

test('an answer the prompt did not offer counts as a dismissal, never a grant', () => {
  assert.deepEqual(answerEffect(undefined, 'allow-or-block'), { granted: false, visit: false, dismissed: true })
  assert.deepEqual(answerEffect('allow-once', 'allow-or-block'), { granted: false, visit: false, dismissed: true })
  assert.deepEqual(answerEffect('deny-once', 'visit-only'), { granted: false, visit: false, dismissed: false })
  assert.deepEqual(answerEffect('block', 'visit-or-always'), { granted: false, store: 'block', visit: false, dismissed: false })
})

test('one-time grants last for the tab visit and end on a cross-origin navigation', () => {
  const grants = new VisitGrants()
  grants.grant(7, 's', 'https://a.example', ['camera'])
  assert.equal(grants.has(7, 's', 'https://a.example', 'camera'), true)
  assert.equal(grants.has(8, 's', 'https://a.example', 'camera'), false, 'another tab is asked again')
  assert.equal(grants.has(7, 'other', 'https://a.example', 'camera'), false, 'another session is asked again')
  grants.navigated(7, 'https://a.example')
  assert.equal(grants.has(7, 's', 'https://a.example', 'camera'), true, 'a same-origin navigation keeps the grant')
  grants.navigated(7, 'https://b.example')
  assert.equal(grants.has(7, 's', 'https://a.example', 'camera'), false)
  grants.grant(9, 's', 'https://a.example', ['camera', 'microphone'])
  grants.revoke('s', 'https://a.example', ['camera'])
  assert.deepEqual(grants.kindsFor(9)?.kinds, ['microphone'])
})

test('repeated dismissals embargo the site; a decision or reset ends it', () => {
  const embargo = new DismissalEmbargo()
  for (let index = 0; index < DISMISSAL_EMBARGO_LIMIT - 1; index++) embargo.dismissed('s', 'https://a.example', ['notifications'])
  assert.equal(embargo.isEmbargoed('s', 'https://a.example', 'notifications'), false)
  embargo.dismissed('s', 'https://a.example', ['notifications'])
  assert.equal(embargo.isEmbargoed('s', 'https://a.example', 'notifications'), true)
  assert.equal(embargo.isEmbargoed('s', 'https://a.example', 'camera'), false)
  assert.equal(embargo.isEmbargoed('t', 'https://a.example', 'notifications'), false)
  embargo.clear('s', 'https://a.example')
  assert.equal(embargo.isEmbargoed('s', 'https://a.example', 'notifications'), false)
  for (let index = 0; index < DISMISSAL_EMBARGO_LIMIT; index++) embargo.dismissed('p', 'https://a.example', ['camera'])
  embargo.clearScope('p')
  assert.equal(embargo.isEmbargoed('p', 'https://a.example', 'camera'), false)
})

test('pages read prompt, granted or denied exactly as the handlers decide', () => {
  assert.equal(effectivePermissionState({ stored: 'ask', visitGranted: false, embargoed: false }), 'prompt')
  assert.equal(effectivePermissionState({ stored: 'ask', visitGranted: true, embargoed: false }), 'granted')
  assert.equal(effectivePermissionState({ stored: 'block', visitGranted: true, embargoed: false }), 'denied', 'a block wins over a visit grant')
  assert.equal(effectivePermissionState({ stored: 'ask', visitGranted: false, embargoed: true }), 'denied')
  assert.equal(effectivePermissionState({ stored: 'allow', visitGranted: false, embargoed: false, forced: 'denied' }), 'denied')
})

// --- Attribution and fail-closed behavior ----------------------------------

test('permission origins belong to the requesting frame and fail closed on missing or conflicting evidence', () => {
  assert.equal(permissionOriginFromFrame('https://iframe.example/path', 'https://iframe.example'), 'https://iframe.example')
  assert.equal(permissionOriginFromFrame('https://iframe.example/path', 'https://parent.example'), undefined)
  assert.equal(permissionOriginFromFrame('https://iframe.example/path', undefined, 'https://parent.example'), undefined)
  assert.equal(permissionOriginFromFrame('about:blank', 'https://parent.example'), undefined)
  assert.equal(permissionOriginFromFrame('', 'https://parent.example'), undefined)
  // Checks and requests verify session, owning window, frame and top-level origin.
  assert.match(controllerSource, /requestingContents\.session !== target \|\| !deps\(\)\.ownerWindow\(requestingContents\)/)
  assert.match(controllerSource, /if \(details\.isMainFrame && frameOrigin !== topOrigin\) return false/)
  assert.match(controllerSource, /if \(details\.embeddingOrigin && originFromPermissionUrl\(details\.embeddingOrigin\) !== topOrigin\) return false/)
})

test('workers only read a durable allow for a worker-visible permission in a first-party context', () => {
  assert.equal(KIND_POLICIES.notifications.workerCheckable, true)
  assert.equal(KIND_POLICIES.camera.workerCheckable, undefined)
  assert.match(controllerSource, /if \(kinds\.length !== 1 \|\| !kind \|\| !KIND_POLICIES\[kind\]\?\.workerCheckable\) return false/)
  assert.match(controllerSource, /if \(!origin \|\| embedding !== origin\) return false/)
})

test('combined media requests preserve separate camera and microphone decisions', () => {
  assert.deepEqual(permissionKindsFromElectronPermission('media', ['video', 'audio']), ['camera', 'microphone'])
  assert.deepEqual(permissionKindsFromElectronPermission('media', ['audio']), ['microphone'])
  assert.deepEqual(permissionKindsFromElectronPermission('media', ['video']), ['camera'])
})

test('newer Chromium permissions map to their own kinds; unknown ones fail closed', () => {
  assert.deepEqual(permissionKindsFromElectronPermission('local-network-access'), ['local-network'])
  assert.deepEqual(permissionKindsFromElectronPermission('loopback-network'), ['loopback-network'])
  assert.deepEqual(permissionKindsFromElectronPermission('top-level-storage-access'), ['storage-access'])
  assert.deepEqual(permissionKindsFromElectronPermission('fileSystem'), ['file-editing'])
  assert.deepEqual(permissionKindsFromElectronPermission('speaker-selection'), ['speaker-selection'])
  for (const permission of ['unknown-future-permission', 'idle-detection', 'local-fonts', 'openExternal']) {
    assert.deepEqual(permissionKindsFromElectronPermission(permission), [])
  }
  assert.match(controllerSource, /if \(kinds\.length === 0 \|\| kinds\.includes\('media'\)\) \{\s+answer\(false\)/)
})

test('prompts are owned by tab, window, document and request id, and withdrawn when stale', () => {
  assert.match(controllerSource, /const requestId = randomUUID\(\)/)
  assert.match(controllerSource, /sourceWebContentsId: contents\.id/)
  assert.match(controllerSource, /generationOf\(contents\) === generation/)
  assert.match(controllerSource, /contents\.once\('render-process-gone', invalidate\)/)
  assert.match(controllerSource, /window\.once\('closed', invalidate\)/)
  assert.match(controllerSource, /pendingPrompts\.get\(dedupeKey\)/, 'concurrent identical requests share one prompt')
  assert.match(uiBridgeSource, /entry\.recipients\.add\(window\.webContents\.id\)\s+window\.webContents\.send\('vast:ui:prompt', prompt\)/)
  assert.match(uiBridgeSource, /if \(!pending\?\.recipients\.has\(sender\.id\)\) return false/)
  assert.match(uiBridgeSource, /vast:ui:prompt-cancelled/)
  assert.match(rendererSource, /item\.sourceWebContentsId === undefined \|\| item\.sourceWebContentsId === visibleGuestId/)
})

test('site permission edits go through main and reach the renderer copy', () => {
  assert.match(sessionsSource, /vast:site-permissions-changed/)
  assert.match(preloadSource, /onSitePermissionsChanged/)
  assert.match(preloadSource, /vast:permissions:change/)
  assert.match(privacyIpcSource, /Object\.prototype\.hasOwnProperty\.call\(KIND_POLICIES, change\.kind\)/)
  assert.match(rendererSource, /onSitePermissionsChanged\(\(sitePermissions\)/)
  assert.doesNotMatch(rendererSource, /sitePermissions:\s*\[[\s\S]*prompt\.permissionRequest/)
})

test('display capture uses a gesture-gated fresh source picker without permanent grants', () => {
  assert.match(controllerSource, /if \(\(permission === 'media' && mediaTypes\.length === 0\) \|\| permission === 'display-capture'\)/)
  assert.match(sessionsSource, /setDisplayMediaRequestHandler/)
  assert.match(sessionsSource, /!request\.userGesture/)
  assert.match(sessionsSource, /desktopShareSources\(\)/)
  assert.match(screenShareSource, /desktopCapturer\.getSources/)
  assert.match(sessionsSource, /frame\.detached/)
  assert.doesNotMatch(sessionsSource, /setDisplayMediaRequestHandler[\s\S]{0,2500}sources\[0\]/)
})
