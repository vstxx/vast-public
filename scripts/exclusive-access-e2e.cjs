const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { CdpSession, connectRenderer, waitFor, stopRun } = require('./performance-suite.cjs')

// Mouse lock, keyboard lock and multi-display permissions in real Vast tabs:
// prompts, Chrome's "Press Esc" bubbles, Esc behaviour, Vast's shortcuts
// stepping aside for a keyboard-locked tab, and prompts over full screen.
// Keyboard Lock inside a tab needs the patched runtime (vast-r2 or later).
const root = path.resolve(__dirname, '..')
// Locks need a focused, on-screen window and full screen covers the display,
// so this suite never runs in the background test mode.
if (process.env.VAST_TEST_WINDOW_MODE !== 'foreground') {
  console.log('SKIPPED: the lock suite needs the foreground (it takes focus and goes full screen). Run it with VAST_TEST_WINDOW_MODE=foreground when the screen is free.')
  process.exit(0)
}
const dist = process.env.VAST_PATCHED_ELECTRON_DIST
if (!dist) throw new Error('Set VAST_PATCHED_ELECTRON_DIST to the verified Electron distribution.')
const executable = path.join(path.resolve(dist), process.platform === 'win32' ? 'electron.exe' : 'electron')
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vast-exclusive-access-'))
const artifacts = path.join(root, '.vast-test-artifacts', 'exclusive-access')

const page = `<!doctype html><title>Lock fixture</title>
<body style="margin:0;height:100vh;background:#1d2b3a;color:#fff;font:16px sans-serif"><h1>Lock fixture</h1>
<script>
window.keys = []
window.events = []
document.addEventListener('keydown', (event) => keys.push((event.ctrlKey ? 'Ctrl+' : '') + event.code))
document.addEventListener('pointerlockchange', () => events.push('pointer:' + Boolean(document.pointerLockElement)))
document.addEventListener('pointerlockerror', () => events.push('pointer:error'))
document.addEventListener('fullscreenchange', () => events.push('fullscreen:' + Boolean(document.fullscreenElement)))
window.settle = (promise) => promise.then(() => 'resolved', (error) => 'rejected:' + error.name)
</script></body>`
const server = http.createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html')
  response.end(page)
})
let child
let renderer

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function screenshot(name) {
  const result = await renderer.send('Page.captureScreenshot', { format: 'png', fromSurface: true })
  fs.mkdirSync(artifacts, { recursive: true })
  fs.writeFileSync(path.join(artifacts, name), Buffer.from(result.data, 'base64'))
}

async function key(session, code, keyValue, windowsVirtualKeyCode, modifiers = 0) {
  for (const type of ['rawKeyDown', 'keyUp']) {
    await session.send('Input.dispatchKeyEvent', { type, code, key: keyValue, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode, modifiers })
  }
  await wait(250)
}

const promptText = `(document.querySelector('[role="dialog"]')?.textContent ?? '')`
async function answerPrompt(label) {
  await renderer.evaluate(`(() => {
    const button = [...document.querySelectorAll('[role="dialog"] button')].find((item) => item.textContent.trim() === ${JSON.stringify(label)})
    if (!button) throw new Error('Prompt button missing: ${label}')
    button.click()
  })()`)
}

// Click inside a tab, as a person would, so the page has keyboard focus.
async function clickInto(session) {
  // A person clicking into Vast activates its window; locks need that.
  await renderer.send('Page.bringToFront')
  for (const type of ['mousePressed', 'mouseReleased']) {
    await session.send('Input.dispatchMouseEvent', { type, x: 200, y: 200, button: 'left', clickCount: 1 })
  }
  await wait(200)
}

async function bubble() {
  return renderer.evaluate(`(() => { const node = document.querySelector('[data-testid="exclusive-access-bubble"]'); return node ? { kind: node.dataset.kind, text: node.textContent } : null })()`)
}

async function connectGuest(port, origin) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const target = targets.find((item) => item.url.startsWith(origin))
  assert.ok(target, `guest target for ${origin} not found`)
  return CdpSession.connect(target.webSocketDebuggerUrl)
}

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const first = `http://127.0.0.1:${port}`
  const second = `http://localhost:${port}`
  const data = structuredClone((await import(pathToFileURL(path.join(root, 'src/shared/constants.ts')).href)).DEFAULT_DATA)
  data.settings.layoutMode = 'horizontal'
  data.settings.openingAnimation = false
  data.onboarding.completed = true
  // Ask, so the prompt and its choices are exercised; the shipped default is Allow.
  data.settings.security.permissionPointerLock = 'ask'
  const workspace = data.workspaces[0]
  workspace.activeTabId = 'first'
  data.activeWorkspaceId = workspace.id
  const tab = (id, url) => ({ id, workspaceId: workspace.id, title: 'Lock fixture', url, pinned: false, status: 'idle', lifecycle: 'active', progress: 0, canGoBack: false, canGoForward: false, zoom: 1, createdAt: Date.now(), lastAccessedAt: Date.now() })
  data.tabs = [tab('first', `${first}/`), tab('second', `${second}/`)]
  fs.writeFileSync(path.join(profile, 'vast-data.json'), JSON.stringify(data))

  const debugPort = 12100 + Math.floor(Math.random() * 200)
  const env = { ...process.env, VAST_TEST_USER_DATA_DIR: profile, VAST_UPDATE_ENABLED: '0', VAST_RELAY_ENABLED: '0' }
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(executable, [`--remote-debugging-port=${debugPort}`, root], { cwd: root, env, stdio: 'ignore', windowsHide: true })
  renderer = await connectRenderer(debugPort)
  await waitFor(renderer, `[...document.querySelectorAll('webview.browser-webview')].some((view) => view.getURL().startsWith(${JSON.stringify(first)}))`, 30000)
  await wait(800)
  const guest = await connectGuest(debugPort, first)
  try {
    // Pages ask for the locks from a click inside them; click in first.
    await clickInto(guest)
    assert.equal(await guest.evaluate('document.hasFocus()'), true, 'the tab has focus after a click')

    // 1. Mouse pointer lock, setting Ask: prompt, Allow, bubble, Esc. Lock
    //    prompts offer Allow and Block, and both are saved for the site.
    assert.equal(await guest.evaluate(`navigator.permissions.query({ name: 'pointer-lock' }).then((status) => status.state)`), 'prompt', 'an undecided lock reads as prompt, as in Chrome')
    await guest.evaluate(`window.pending = settle(document.body.requestPointerLock()); true`)
    await waitFor(renderer, `${promptText}.includes('hide and lock your mouse pointer')`, 10000)
    await screenshot('pointer-lock-prompt.png')
    await answerPrompt('Allow')
    assert.equal(await guest.evaluate('window.pending'), 'resolved')
    await waitFor(guest, 'Boolean(document.pointerLockElement)', 5000)
    await waitFor(renderer, `document.querySelector('[data-testid="exclusive-access-bubble"][data-kind="pointer-lock"]')`, 5000)
    assert.match((await bubble()).text, /Press\s*Esc\s*to show your cursor/)
    await screenshot('pointer-lock-bubble.png')
    await key(guest, 'Escape', 'Escape', 27)
    await waitFor(guest, '!document.pointerLockElement', 5000)
    console.log('PASS mouse lock: Ask prompt, Allow, "Press Esc to show your cursor", Esc releases it.')
    await waitFor(renderer, `!document.querySelector('[role="dialog"]')`, 3000)
    await wait(1200)
    assert.equal(await guest.evaluate(`settle(document.body.requestPointerLock())`), 'resolved', 'Allow is remembered for the site')
    assert.equal(await renderer.evaluate(`Boolean(document.querySelector('[role="dialog"]'))`), false, 'an allowed site is not asked again')
    assert.equal(await guest.evaluate(`navigator.permissions.query({ name: 'pointer-lock' }).then((status) => status.state)`), 'granted')
    await guest.evaluate('document.exitPointerLock(); true')
    console.log('PASS mouse lock: Allow is remembered for the site and reads as granted.')

    // 2. Block on another origin: rejected now, and later without a prompt.
    await renderer.evaluate(`document.querySelector('[data-tab-motion-id="second"]').click()`)
    await waitFor(renderer, `[...document.querySelectorAll('webview.browser-webview')].some((view) => view.getURL().startsWith(${JSON.stringify(second)}))`, 10000)
    await wait(600)
    const blocked = await connectGuest(debugPort, second)
    try {
      await clickInto(blocked)
      await blocked.evaluate(`window.pending = settle(document.body.requestPointerLock()); true`)
      await waitFor(renderer, `${promptText}.includes('hide and lock your mouse pointer')`, 10000)
      await answerPrompt('Block')
      assert.match(await blocked.evaluate('window.pending'), /^rejected/)
      await waitFor(renderer, `!document.querySelector('[role="dialog"]')`, 3000)
      assert.match(await blocked.evaluate(`settle(document.body.requestPointerLock())`), /^rejected/)
      await wait(400)
      assert.equal(await renderer.evaluate(`Boolean(document.querySelector('[role="dialog"]'))`), false, 'a blocked site is not asked again')
      assert.equal(await blocked.evaluate(`navigator.permissions.query({ name: 'pointer-lock' }).then((status) => status.state)`), 'denied')
      console.log('PASS mouse lock: Block is remembered for the site and reads as denied.')
    } finally {
      blocked.close()
    }
    await renderer.evaluate(`document.querySelector('[data-tab-motion-id="first"]').click()`)
    await wait(600)
    await clickInto(guest)
    assert.equal(await guest.evaluate('document.hasFocus()'), true, 'the tab has focus after a click')

    // 3. Keyboard lock in HTML full screen (default Allow).
    assert.equal(await guest.evaluate(`settle(document.documentElement.requestFullscreen())`), 'resolved')
    await waitFor(renderer, `document.querySelector('.app-shell.is-html-fullscreen')`, 5000)
    await waitFor(renderer, `document.querySelector('[data-testid="exclusive-access-bubble"][data-kind="fullscreen"]')`, 5000)
    assert.match((await bubble()).text, /Press\s*Esc\s*to exit full screen/)
    const lock = await guest.evaluate(`settle(navigator.keyboard.lock())`)
    assert.equal(lock, 'resolved', 'Keyboard Lock is available in a tab (needs the patched runtime)')
    await waitFor(renderer, `document.querySelector('[data-testid="exclusive-access-bubble"][data-kind="keyboard-lock"]')`, 5000)
    assert.match((await bubble()).text, /Press and hold\s*Esc\s*to exit full screen/)
    assert.equal(await renderer.evaluate(`document.querySelector('[data-testid="exclusive-access-bubble"]').matches(':popover-open')`), true, 'the bubble is in the top layer, above the full-screen tab')
    await screenshot('keyboard-lock-bubble.png')
    const tabsBefore = await renderer.evaluate(`document.querySelectorAll('[data-tab-motion-id]').length`)
    await guest.evaluate('window.keys.length = 0; true')
    await key(guest, 'F11', 'F11', 122)
    await key(guest, 'KeyT', 't', 84, 2)
    await key(guest, 'Escape', 'Escape', 27)
    const keys = await guest.evaluate('window.keys')
    assert.ok(keys.includes('F11'), `F11 reaches the page: ${JSON.stringify(keys)}`)
    assert.ok(keys.includes('Ctrl+KeyT'), `Ctrl+T reaches the page: ${JSON.stringify(keys)}`)
    assert.ok(keys.includes('Escape'), `a short Esc reaches the page: ${JSON.stringify(keys)}`)
    assert.equal(await guest.evaluate('Boolean(document.fullscreenElement)'), true, 'a short Esc does not exit')
    assert.equal(await renderer.evaluate(`document.querySelectorAll('[data-tab-motion-id]').length`), tabsBefore, 'Vast did not open a tab for Ctrl+T')
    console.log('PASS keyboard lock: "Press and hold Esc" bubble; F11, Ctrl+T and Esc go to the page; full screen stays.')

    // 4. Window management: prompt shown over the full-screen tab.
    assert.equal(await guest.evaluate(`navigator.permissions.query({ name: 'window-management' }).then((status) => status.state)`), 'prompt')
    await guest.evaluate(`window.screens = window.getScreenDetails().then((details) => 'screens:' + details.screens.length, (error) => 'rejected:' + error.name); true`)
    await waitFor(renderer, `${promptText}.includes('manage windows on all your displays')`, 10000)
    // The full-screen <webview> is in the top layer; the prompt must be above
    // it, and usable: a real click on Allow answers it. Hit-test once the
    // dialog's entrance motion (no pointer events) ends.
    await wait(600)
    const promptOnTop = await renderer.evaluate(`(() => {
      const panel = document.querySelector('.vast-action-prompt-overlay .vast-modal-surface')
      const box = panel.getBoundingClientRect()
      return panel.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
    })()`)
    assert.equal(promptOnTop, true, 'the prompt is visible above the full-screen tab')
    await screenshot('window-management-prompt-fullscreen.png')
    const allowPoint = await renderer.evaluate(`(() => { const button = [...document.querySelectorAll('[role="dialog"] button')].find((item) => item.textContent.trim() === 'Allow'); const box = button.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 } })()`)
    for (const type of ['mousePressed', 'mouseReleased']) await renderer.send('Input.dispatchMouseEvent', { type, x: allowPoint.x, y: allowPoint.y, button: 'left', clickCount: 1 })
    assert.match(await guest.evaluate('window.screens'), /^screens:[1-9]/)
    console.log('PASS window management: prompt over full screen, Allow, getScreenDetails() works.')
    await guest.evaluate(`navigator.keyboard.unlock(); document.exitFullscreen().then(() => true, () => true)`)
    await waitFor(renderer, `!document.querySelector('.app-shell.is-html-fullscreen')`, 5000)

    // 5. Full screen on a chosen display (the only one here: no move).
    assert.equal(await guest.evaluate(`window.getScreenDetails().then((details) => settle(document.documentElement.requestFullscreen({ screen: details.screens[0] })))`), 'resolved')
    await waitFor(renderer, `document.querySelector('.app-shell.is-html-fullscreen')`, 5000)
    await guest.evaluate(`document.exitFullscreen().then(() => true, () => true)`)
    await waitFor(renderer, `!document.querySelector('.app-shell.is-html-fullscreen')`, 5000)
    console.log('PASS requestFullscreen({ screen }) enters and leaves full screen.')
  } finally {
    guest.close()
  }
  console.log(`Screenshots: ${artifacts}`)
}

main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(async () => {
  if (renderer && child) await stopRun(child, renderer)
  await new Promise((resolve) => server.close(resolve))
  console.log(`Isolated profile: ${profile}`)
})
