const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { createHash } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { CdpSession, connectRenderer, waitFor, stopRun } = require('./performance-suite.cjs')

// Screenshots of Vast's own surfaces for a visual review: every internal page,
// each Settings section, notifications in every tone, prompts (generic, a real
// permission request, the sharing picker) and menus. Runs off-screen.
// Output: .vast-test-artifacts/visual-tour/<name>.png
const root = path.resolve(__dirname, '..')
const dist = process.env.VAST_PATCHED_ELECTRON_DIST
if (!dist) throw new Error('Set VAST_PATCHED_ELECTRON_DIST to the verified Electron distribution.')
const executable = path.join(path.resolve(dist), process.platform === 'win32' ? 'electron.exe' : 'electron')
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vast-visual-tour-'))
const artifacts = path.join(root, '.vast-test-artifacts', 'visual-tour')
const only = process.env.VAST_TOUR_ONLY ? new Set(process.env.VAST_TOUR_ONLY.split(',')) : undefined
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const server = http.createServer((request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  response.end('<!doctype html><title>Example page</title><body style="font:16px sans-serif;padding:40px;background:#fff;color:#111"><h1>Example page</h1><p>A page for prompts.</p></body>')
})

let renderer
let mainProcess
let child
let port

async function shot(name) {
  await wait(450)
  const result = await renderer.send('Page.captureScreenshot', { format: 'png', fromSurface: true })
  fs.writeFileSync(path.join(artifacts, `${name}.png`), Buffer.from(result.data, 'base64'))
  console.log(`shot ${name}`)
}

async function step(name, run) {
  if (only && !only.has(name.split('-')[0])) return
  try { await run() } catch (error) { console.log(`FAIL ${name}: ${error instanceof Error ? error.message : error}`) }
}

async function openAddress(text) {
  await renderer.evaluate(`(() => {
    const input = document.querySelector('.address-bar-input')
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(text)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await wait(200)
  await renderer.evaluate(`document.querySelector('.address-bar-input').form.requestSubmit()`)
  await wait(1400)
}

const escape = () => renderer.evaluate(`document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)

async function clickRenderer(selector) {
  const box = await renderer.evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) return null; const box = node.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 } })()`)
  if (!box) throw new Error(`${selector} not found`)
  for (const type of ['mousePressed', 'mouseReleased']) await renderer.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 })
  await wait(400)
}

// Sends a UI event from the main process, as Vast itself does.
const sendToRenderer = (channel, payload) => mainProcess.evaluate(`process.mainModule.require('electron').BrowserWindow.getAllWindows().find((window) => !window.isDestroyed() && window.webContents.getURL().includes('index.html')).webContents.send(${JSON.stringify(channel)}, ${JSON.stringify(payload)})`)

async function guestFor(origin) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const target = targets.find((item) => item.type === 'webview' && item.url.startsWith(origin))
  if (!target) throw new Error(`guest ${origin} not found`)
  const session = await CdpSession.connect(target.webSocketDebuggerUrl)
  await session.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  return session
}

async function main() {
  if (!only) fs.rmSync(artifacts, { recursive: true, force: true })
  fs.mkdirSync(artifacts, { recursive: true })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const site = `http://127.0.0.1:${server.address().port}`
  const data = structuredClone((await import(pathToFileURL(path.join(root, 'src/shared/constants.ts')).href)).DEFAULT_DATA)
  data.settings.layoutMode = process.env.VAST_TOUR_LAYOUT || 'horizontal'
  data.settings.openingAnimation = false
  data.onboarding.completed = true
  const workspace = data.workspaces[0]
  workspace.activeTabId = 'tab'
  data.activeWorkspaceId = workspace.id
  data.tabs = [{ id: 'tab', workspaceId: workspace.id, title: 'Example page', url: `${site}/`, pinned: false, status: 'idle', lifecycle: 'active', progress: 0, canGoBack: false, canGoForward: false, zoom: 1, createdAt: Date.now(), lastAccessedAt: Date.now() }]
  // Sleeping tabs and macros so Session Timeline and Automation show real content.
  const sleeping = [
    ['Inbox (12) - Mail', 'https://mail.example.com/inbox'], ['Draft essay - Docs', 'https://docs.example.org/d/essay'],
    ['Account home | Cloud', 'https://dash.example.net/home'], ['Revision summary', 'https://notes.example.io/c/revision'],
    ['Order status', 'https://www.shop.example/orders/18429']
  ]
  for (const [index, [title, url]] of sleeping.entries()) {
    data.tabs.push({ id: `sleep-${index}`, workspaceId: workspace.id, title, url, pinned: index === 0, status: 'idle', lifecycle: 'sleeping', progress: 0, canGoBack: false, canGoForward: false, zoom: 1, createdAt: Date.now(), lastAccessedAt: Date.now() - (index + 1) * 60_000 })
  }
  const now = Date.now()
  data.macros = [
    { id: 'macro-research', name: 'Start Research Session', description: 'Switch into research mode, open notes, reading list, and a focused search tab.', icon: 'Sparkles', color: '#8fa1ff', trigger: 'manual', enabled: true, createdAt: now, updatedAt: now, actions: [
      { id: 'a1', type: 'switch-workspace', workspaceId: workspace.id }, { id: 'a2', type: 'open-side-panel', sidePanelView: 'notes' }, { id: 'a3', type: 'open-url-new-tab', url: 'https://search.example.com' }, { id: 'a4', type: 'create-note', noteTitle: 'Research', noteBody: 'Questions' }
    ] },
    { id: 'macro-clean', name: 'Clean Workspace', description: 'Close duplicates and put idle tabs to sleep.', icon: 'Sparkles', color: '#74e7ff', trigger: 'command-palette', enabled: false, createdAt: now, updatedAt: now, actions: [
      { id: 'b1', type: 'close-duplicate-tabs' }, { id: 'b2', type: 'hibernate-inactive-tabs' }, { id: 'b3', type: 'save-session-snapshot' }
    ] }
  ]
  fs.writeFileSync(path.join(profile, 'vast-data.json'), JSON.stringify(data))

  // One unpacked extension so the Installed list has a row to show.
  const fixture = path.join(profile, 'extension-fixture')
  fs.cpSync(path.join(root, 'tests/fixtures/extensions/content-script-basic'), fixture, { recursive: true })
  const digest = createHash('sha256').update(Buffer.from(process.platform === 'win32' ? fixture.toLowerCase() : fixture)).digest().subarray(0, 16)
  const fixtureId = [...digest].map((byte) => `${String.fromCharCode(97 + (byte >> 4))}${String.fromCharCode(97 + (byte & 15))}`).join('')
  fs.mkdirSync(path.join(profile, 'Extensions'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'Extensions', 'registry.json'), JSON.stringify({ schemaVersion: 1, extensions: [{ id: fixtureId, name: 'Reader Tools', version: '2.4.1', description: 'Clean up articles, adjust fonts and save pages to read later.', path: fixture, enabled: true, source: 'unpacked', runtime: 'chrome', manifestVersion: 3, installedAt: Date.now(), updatedAt: Date.now(), allowFileAccess: false }] }))

  port = 12500 + Math.floor(Math.random() * 200)
  const inspectPort = port + 300
  const env = { ...process.env, VAST_TEST_USER_DATA_DIR: profile, VAST_UPDATE_ENABLED: '0', VAST_RELAY_ENABLED: '0', VAST_TEST_WINDOW_MODE: process.env.VAST_TEST_WINDOW_MODE || 'background' }
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(executable, [`--inspect=${inspectPort}`, `--remote-debugging-port=${port}`, root], { cwd: root, env, stdio: 'ignore', windowsHide: true })
  renderer = await connectRenderer(port)
  await renderer.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await renderer.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => undefined)
  for (let attempt = 0; attempt < 100 && !mainProcess; attempt += 1) {
    const targets = await fetch(`http://127.0.0.1:${inspectPort}/json/list`).then((response) => response.json()).catch(() => [])
    // The Node inspector has no Performance domain, so connect without CdpSession.connect.
    if (targets[0]) {
      const socket = new WebSocket(targets[0].webSocketDebuggerUrl)
      await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }) }).catch(() => undefined)
      if (socket.readyState === WebSocket.OPEN) mainProcess = new CdpSession(socket)
    } else await wait(100)
  }
  await waitFor(renderer, `[...document.querySelectorAll('webview.browser-webview')].some((view) => view.getURL().startsWith(${JSON.stringify(site)}))`, 30000)
  await wait(1500)

  try {
    await step('browser', () => shot('browser'))

    await step('menu', async () => {
      await clickRenderer('button[title="More browser tools"]')
      await shot('menu-tools')
      await escape()
      await clickRenderer('button[title="More browser tools"]').catch(() => undefined)
      await wait(300)
    })

    await step('notifications', async () => {
      const tones = [
        ['info', 'Download saved', 'report.pdf is in Downloads.'],
        ['success', 'Extension installed', 'uBlock Origin is now active.'],
        ['warning', 'Vast could not finish saving', 'Vast could not confirm that the latest window state was saved.'],
        ['error', 'Could not load extension', 'The manifest is missing a version.']
      ]
      for (const [tone, title, message] of tones) {
        await sendToRenderer('vast:ui:notification', { id: `tour-${tone}`, tone, title, message, durationMs: 60000 })
        await wait(150)
      }
      await shot('notifications')
    })

    await step('prompt', async () => {
      await sendToRenderer('vast:ui:prompt', {
        id: 'tour-prompt', tone: 'question', title: 'Open external link', message: 'Open example.com in your system browser?',
        detail: 'The link leaves Vast and opens in your default browser.',
        actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'open', label: 'Open', tone: 'primary' }]
      })
      await shot('prompt-question')
      await sendToRenderer('vast:ui:prompt', {
        id: 'tour-danger', tone: 'danger', title: 'Potentially dangerous download', message: 'Open setup.exe?',
        detail: 'This file may run code on your computer. Only open it if you trust the source and expected this download.',
        actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'open', label: 'Open anyway', tone: 'danger' }]
      })
      await shot('prompt-danger')
    })

    // Fresh window state for real prompts: reload the browser UI.
    await renderer.evaluate('location.reload()').catch(() => undefined)
    await wait(3500)
    await renderer.send('Emulation.setFocusEmulationEnabled', { enabled: true })

    await step('permission', async () => {
      const guest = await guestFor(site)
      guest.evaluate(`window.getScreenDetails().catch(() => undefined)`).catch(() => undefined)
      await waitFor(renderer, `document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]')`, 8000)
      await shot('permission-prompt')
      await escape()
      await wait(600)
      guest.close()
    })

    await step('share', async () => {
      const guest = await guestFor(site)
      guest.evaluate(`navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }).catch(() => undefined)`).catch(() => undefined)
      await waitFor(renderer, `document.querySelector('[data-testid="screen-share-picker"], .screen-share-picker')`, 10000).catch(() => wait(2500))
      await shot('share-picker')
      await escape()
      await wait(600)
      guest.close()
    })

    const pages = ['newtab', 'passwords', 'extensions', 'notes', 'site-data', 'diagnostics', 'network', 'session-timeline', 'automation', 'avidae', 'onboarding']
    for (const name of pages) {
      await step(`page-${name}`, async () => {
        await openAddress(`vast://${name}`)
        await wait(800)
        await shot(`page-${name}`)
        const scrollable = await renderer.evaluate(`(() => { const nodes = [...document.querySelectorAll('*')].filter((node) => node.scrollHeight > node.clientHeight + 200 && /(auto|scroll)/.test(getComputedStyle(node).overflowY) && node.clientHeight > 300); const node = nodes.sort((a, b) => b.clientHeight - a.clientHeight)[0]; if (!node) return false; node.scrollTop = node.clientHeight * 0.9; return true })()`)
        if (scrollable) await shot(`page-${name}-2`)
      })
    }

    await step('settings', async () => {
      await clickRenderer('button[title="More browser tools"]')
      await renderer.evaluate(`[...document.querySelectorAll('[role="menu"] button, [role="menu"] [role="menuitem"]')].find((node) => node.textContent.trim() === 'Settings').click()`)
      await waitFor(renderer, `document.querySelector('.settings-nav-item')`, 8000)
      const sections = await renderer.evaluate(`[...document.querySelectorAll('.settings-nav-item')].map((node) => node.textContent.trim())`)
      for (let index = 0; index < sections.length; index += 1) {
        await renderer.evaluate(`document.querySelectorAll('.settings-nav-item')[${index}].click()`)
        await shot(`settings-${String(index + 1).padStart(2, '0')}-${sections[index].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`)
      }
    })
  } finally {
    await stopRun(child, renderer).catch(() => undefined)
    mainProcess?.close()
    server.close()
    await wait(1000)
    try { fs.rmSync(profile, { recursive: true, force: true }) } catch {}
  }
  console.log(`Screenshots: ${artifacts}`)
}

main().catch((error) => {
  console.error(error)
  try { child?.kill() } catch {}
  process.exit(1)
})
