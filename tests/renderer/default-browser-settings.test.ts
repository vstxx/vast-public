import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const settingsSource = readFileSync(new URL('../../src/renderer/components/settings/SettingsModal.tsx', import.meta.url), 'utf8')
const preloadSource = readFileSync(new URL('../../src/preload/index.ts', import.meta.url), 'utf8')
const ipcSource = readFileSync(new URL('../../src/main/ipc.ts', import.meta.url), 'utf8')

test('default browser is an ordinary settings row with a Title-case action', () => {
  // A regular ActionRow in the section's rows, not a separate card with a centered note.
  assert.doesNotMatch(settingsSource, /settings-default-browser-panel|settings-default-browser-note/)
  assert.match(settingsSource, /<ActionRow\s+label="Default browser"/)
  assert.match(settingsSource, /disabled=\{settingDefaultBrowser[^\n]+\n[\s\S]{0,220}?MonitorCheck/)
  assert.match(settingsSource, /'Set as default'/)
  assert.doesNotMatch(settingsSource, /set browser as default/)
})

test('default browser action uses preload IPC and reports Windows follow-up', () => {
  assert.match(settingsSource, /openDefaultBrowserSettings/)
  assert.match(settingsSource, /Select Vast for HTTP and HTTPS to finish/)
  assert.match(preloadSource, /vast:app:default-browser-status/)
  assert.match(preloadSource, /vast:app:open-default-browser-settings/)
  assert.match(ipcSource, /openDefaultBrowserSettings/)
})
