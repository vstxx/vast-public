const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { CdpSession, connectRenderer, waitFor, stopRun } = require('./performance-suite.cjs')

const root = path.resolve(__dirname, '..')
const dist = process.env.VAST_PATCHED_ELECTRON_DIST
if (!dist) throw new Error('Set VAST_PATCHED_ELECTRON_DIST to the verified Electron distribution.')
const executable = path.join(path.resolve(dist), process.platform === 'win32' ? 'electron.exe' : 'electron')
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vast-fullscreen-appearance-'))
const artifacts = path.join(root, '.vast-test-artifacts', 'fullscreen-appearance')
const server = http.createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html')
  response.end('<!doctype html><title>Fullscreen fixture</title><h1>Fullscreen fixture</h1>')
})
let child
let renderer

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function key(session, code, keyValue, windowsVirtualKeyCode, modifiers = 0) {
  for (const type of ['keyDown', 'keyUp']) {
    await session.send('Input.dispatchKeyEvent', { type, code, key: keyValue, windowsVirtualKeyCode, modifiers })
  }
}

async function screenshot(name) {
  const result = await renderer.send('Page.captureScreenshot', { format: 'png', fromSurface: true })
  fs.mkdirSync(artifacts, { recursive: true })
  fs.writeFileSync(path.join(artifacts, name), Buffer.from(result.data, 'base64'))
}

async function openPalette() {
  await key(renderer, 'KeyK', 'k', 75, 2)
  await waitFor(renderer, `document.querySelector('.command-palette-panel')`, 10000)
}

async function openSettings() {
  await openPalette()
  await renderer.evaluate(`(() => {
    const button = [...document.querySelectorAll('.command-palette-item')].find((item) => item.textContent.includes('Open settings'));
    if (!button) throw new Error('Open settings command is missing');
    button.click();
  })()`)
  await waitFor(renderer, `document.querySelector('.settings-modal-shell')`, 10000)
}

async function chooseTheme(theme) {
  await renderer.evaluate(`(() => {
    const button = document.querySelector('[role="group"][aria-label="Theme"] button[aria-label=${JSON.stringify(theme)}]');
    if (!button) throw new Error('Theme control is missing');
    button.click();
  })()`)
  await waitFor(renderer, `document.querySelector('.app-shell.${theme.toLowerCase()}-theme')`, 10000)
}

// Appearance > Transparency and Background blur (src/renderer/app/appearance-style.ts).
const appearanceControls = {
  Transparency: { variable: '--vast-float-opacity', value: (setting) => `${(100 - setting * 0.7).toFixed(1)}%` },
  'Background blur': { variable: '--vast-dialog-backdrop-blur', value: (setting) => `${Math.round(setting * 0.12)}px` }
}

async function setAppearance(label, value) {
  const control = appearanceControls[label]
  await renderer.evaluate(`(() => {
    const row = [...document.querySelectorAll('.settings-row')].find((item) => item.querySelector('.settings-row-label')?.textContent.trim() === ${JSON.stringify(label)});
    const input = row?.querySelector('input[type="range"]');
    if (!input) throw new Error(${JSON.stringify(`${label} control is missing`)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(String(value))});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`)
  await waitFor(renderer, `document.querySelector('.app-shell').style.getPropertyValue(${JSON.stringify(control.variable)}) === ${JSON.stringify(control.value(value))}`, 10000)
}

async function surface(selector) {
  return renderer.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw new Error('Surface missing: ${selector}');
    const style = getComputedStyle(element);
    return { background: style.backgroundColor, blur: style.backdropFilter };
  })()`)
}


async function closeSettings() {
  await renderer.evaluate(`document.querySelector('button[aria-label="Close settings"]').click()`)
  await waitFor(renderer, `!document.querySelector('.settings-modal-shell')`, 10000)
}

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const data = structuredClone((await import(pathToFileURL(path.join(root, 'src/shared/constants.ts')).href)).DEFAULT_DATA)
  data.settings.layoutMode = 'horizontal'
  data.settings.advanced.experimentalFeatures = true
  data.settings.openingAnimation = false
  data.onboarding.completed = true
  const workspace = data.workspaces[0]
  workspace.activeTabId = 'fullscreen-fixture'
  data.activeWorkspaceId = workspace.id
  data.tabs = [{ id: 'fullscreen-fixture', workspaceId: workspace.id, title: 'Fullscreen fixture', url: origin, pinned: false, status: 'idle', lifecycle: 'active', progress: 0, canGoBack: false, canGoForward: false, zoom: 1, createdAt: Date.now(), lastAccessedAt: Date.now() }]
  fs.writeFileSync(path.join(profile, 'vast-data.json'), JSON.stringify(data))

  const port = 11700 + Math.floor(Math.random() * 200)
  const env = { ...process.env, VAST_TEST_USER_DATA_DIR: profile, VAST_UPDATE_ENABLED: '0', VAST_RELAY_ENABLED: '0' }
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(executable, [`--remote-debugging-port=${port}`, root], { cwd: root, env, stdio: 'ignore', windowsHide: true })
  renderer = await connectRenderer(port)
  await waitFor(renderer, `document.querySelector('.horizontal-chrome') && [...document.querySelectorAll('webview.browser-webview')].some((view) => view.getURL().startsWith(${JSON.stringify(origin)}))`, 20000)

  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const guestTarget = targets.find((target) => target.url.startsWith(origin))
  assert.ok(guestTarget, 'Active guest CDP target was not found')
  const guest = await CdpSession.connect(guestTarget.webSocketDebuggerUrl)
  try {
    await key(guest, 'F11', 'F11', 122)
    await waitFor(renderer, `window.vast.app.window.state().then((state) => state.fullscreen && !document.querySelector('.horizontal-chrome'))`, 10000)
    assert.equal(await renderer.evaluate(`Boolean(document.querySelector('.browser-stage'))`), true)
    await key(guest, 'F11', 'F11', 122)
    await waitFor(renderer, `window.vast.app.window.state().then((state) => !state.fullscreen && Boolean(document.querySelector('.horizontal-chrome')))`, 10000)
  } finally {
    guest.close()
  }
  await key(renderer, 'F11', 'F11', 122)
  await waitFor(renderer, `window.vast.app.window.state().then((state) => state.fullscreen && !document.querySelector('.horizontal-chrome'))`, 10000)
  await key(renderer, 'F11', 'F11', 122)
  await waitFor(renderer, `window.vast.app.window.state().then((state) => !state.fullscreen && Boolean(document.querySelector('.horizontal-chrome')))`, 10000)
  console.log('PASS F11 from guest and browser chrome hides tabs and restores them.')

  // Transparency changes how see-through Settings and the palette are, and
  // nothing else; Background blur changes only the backdrop behind them.
  for (const theme of ['Dark', 'Dim', 'Light']) {
    await openSettings()
    await chooseTheme(theme)
    await setAppearance('Background blur', 0)
    await setAppearance('Transparency', 0)
    const solidSettings = await surface('.settings-modal-shell')
    const solidSettingsOverlay = await surface('.settings-modal-overlay')
    await setAppearance('Transparency', 100)
    const clearSettings = await surface('.settings-modal-shell')
    const clearSettingsOverlay = await surface('.settings-modal-overlay')
    assert.notEqual(solidSettings.background, clearSettings.background, `${theme} Settings did not react to Transparency`)
    assert.equal(solidSettings.blur, clearSettings.blur, `${theme} Transparency changed the Settings blur`)
    assert.deepEqual(solidSettingsOverlay, clearSettingsOverlay, `${theme} Transparency changed the Settings backdrop`)
    await setAppearance('Background blur', 100)
    const blurredSettings = await surface('.settings-modal-shell')
    const blurredSettingsOverlay = await surface('.settings-modal-overlay')
    assert.equal(clearSettings.background, blurredSettings.background, `${theme} Background blur changed Settings transparency`)
    assert.equal(clearSettingsOverlay.background, blurredSettingsOverlay.background, `${theme} Background blur changed the backdrop color`)
    assert.notEqual(clearSettingsOverlay.blur, blurredSettingsOverlay.blur, `${theme} Background blur did not change the Settings backdrop`)
    await screenshot(`${theme.toLowerCase()}-settings-clear-blurred.png`)
    await closeSettings()

    await openPalette()
    const blurredPalette = await surface('.command-palette-panel')
    const blurredPaletteOverlay = await surface('.command-palette-shell')
    await screenshot(`${theme.toLowerCase()}-palette-clear-blurred.png`)
    await renderer.evaluate(`document.querySelector('button[aria-label="Close command palette"]').click()`)
    await waitFor(renderer, `!document.querySelector('.command-palette-panel')`, 10000)
    await openSettings()
    await setAppearance('Transparency', 0)
    await closeSettings()
    await openPalette()
    const solidPalette = await surface('.command-palette-panel')
    const solidPaletteOverlay = await surface('.command-palette-shell')
    assert.notEqual(solidPalette.background, blurredPalette.background, `${theme} palette did not react to Transparency`)
    assert.deepEqual(solidPaletteOverlay, blurredPaletteOverlay, `${theme} Transparency changed the palette backdrop`)
    await renderer.evaluate(`document.querySelector('button[aria-label="Close command palette"]').click()`)
    await waitFor(renderer, `!document.querySelector('.command-palette-panel')`, 10000)
    await openSettings()
    await setAppearance('Background blur', 0)
    await closeSettings()
    await openPalette()
    const sharpPaletteOverlay = await surface('.command-palette-shell')
    assert.equal(sharpPaletteOverlay.background, solidPaletteOverlay.background, `${theme} Background blur changed the palette backdrop color`)
    assert.notEqual(sharpPaletteOverlay.blur, solidPaletteOverlay.blur, `${theme} Background blur did not change the palette backdrop`)
    await renderer.evaluate(`document.querySelector('button[aria-label="Close command palette"]').click()`)
    await waitFor(renderer, `!document.querySelector('.command-palette-panel')`, 10000)
    console.log(`PASS ${theme}: Transparency changes Settings and palette surfaces; Background blur independently changes their backdrop.`)
  }
  await openSettings()
  await renderer.evaluate(`document.querySelector('[role="group"][aria-label="Layout"] button[aria-label="Vertical"]').click()`)
  await closeSettings()
  await waitFor(renderer, `document.querySelector('.app-shell.layout-vertical aside') && document.querySelector('.address-bar-row')`, 10000)
  await key(renderer, 'F11', 'F11', 122)
  await waitFor(renderer, `window.vast.app.window.state().then((state) => state.fullscreen && !document.querySelector('.app-shell.layout-vertical aside') && !document.querySelector('.address-bar-row'))`, 10000)
  await key(renderer, 'F11', 'F11', 122)
  await waitFor(renderer, `window.vast.app.window.state().then((state) => !state.fullscreen && Boolean(document.querySelector('.app-shell.layout-vertical aside')) && Boolean(document.querySelector('.address-bar-row')))`, 10000)
  console.log('PASS F11 hides and restores vertical tabs and address bar.')
  await openSettings()
  await renderer.evaluate(`document.querySelector('[role="group"][aria-label="Layout"] button[aria-label="Purist"]').click()`)
  await closeSettings()
  await waitFor(renderer, `document.querySelector('.app-shell.layout-purist .purist-tab-bar')`, 10000)
  await key(renderer, 'F11', 'F11', 122)
  await waitFor(renderer, `window.vast.app.window.state().then((state) => state.fullscreen && !document.querySelector('.purist-chrome'))`, 10000)
  await key(renderer, 'F11', 'F11', 122)
  await waitFor(renderer, `window.vast.app.window.state().then((state) => !state.fullscreen && Boolean(document.querySelector('.purist-tab-bar')))`, 10000)
  console.log('PASS F11 hides and restores Purist tabs.')
  console.log(`Screenshots: ${artifacts}`)
}

main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(async () => {
  if (renderer && child) await stopRun(child, renderer)
  await new Promise((resolve) => server.close(resolve))
  console.log(`Isolated profile: ${profile}`)
})
