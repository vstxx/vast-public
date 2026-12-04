import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const appSource = readFileSync(new URL('../../src/renderer/app/App.tsx', import.meta.url), 'utf8')
const preloadSource = readFileSync(new URL('../../src/preload/index.ts', import.meta.url), 'utf8')
const persistenceSource = readFileSync(new URL('../../src/renderer/store/profile-persistence.ts', import.meta.url), 'utf8')

test('main-owned close handshake requests and awaits the final renderer flush', () => {
  assert.match(appSource, /flushPendingSave/)
  assert.match(appSource, /onPrepareClose/)
  assert.match(appSource, /await flushProfile\(\)[\s\S]*?closeReady\(requestId/)
  assert.match(appSource, /pagehide/)
  assert.match(appSource, /visibilitychange/)
  assert.match(persistenceSource, /await window\.vast\.storage\.commit\(/)
})

test('preload exposes storage flush through the same main-process save path', () => {
  assert.match(preloadSource, /flush:/)
  assert.match(preloadSource, /vast:storage:flush/)
})

// 1.1.0 regression: dismissToast had a new identity on every render, so the
// save callbacks did too, and the autosave effect re-ran on every render. Its
// cleanup saves, the save dismisses the failure toast, which re-rendered:
// about 1,000 save/render cycles per second at idle.
test('the autosave effect is stable across renders and dismissing an absent toast does not render', () => {
  assert.match(appSource, /const dismissToast = useCallback\(\(id: string\): void => \{[\s\S]*?current\.some\(\(toast\) => toast\.id === id\) \? current\.filter\(\(toast\) => toast\.id !== id\) : current[\s\S]*?\}, \[\]\)/)
  assert.match(appSource, /const persistProfile = useCallback\([\s\S]*?\}, \[dismissToast\]\)/)
  assert.match(appSource, /const flushPendingSave = useCallback\([\s\S]*?\}, \[detachedWindow, persistProfile\]\)/)
  assert.match(appSource, /flushPendingSave\('effect-cleanup'\)[\s\S]*?\}, \[detachedWindow, flushPendingSave\]\)/)
})
