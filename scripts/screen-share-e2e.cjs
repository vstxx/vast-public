const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { CdpSession, connectRenderer, waitFor, stopRun } = require('./performance-suite.cjs')

// Drives the real screen-sharing picker: a calling tab asks for
// getDisplayMedia, the picker offers the other open tabs, windows and screens,
// and the caller checks what it actually received (surface type, audio track,
// and the shared tab's pixels).
const root = path.resolve(__dirname, '..')
const dist = process.env.VAST_PATCHED_ELECTRON_DIST
if (!dist) throw new Error('Set VAST_PATCHED_ELECTRON_DIST to the verified Electron distribution.')
const executable = path.join(path.resolve(dist), process.platform === 'win32' ? 'electron.exe' : 'electron')
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vast-screen-share-'))
const artifacts = path.join(root, '.vast-test-artifacts', 'screen-share')
const SHARED_COLOR = [255, 0, 128]

const callerPage = `<!doctype html><title>Caller fixture</title>
<body style="background:#123;color:#fff;font:16px sans-serif"><h1>Caller fixture</h1>
<script>
window.__share = null
window.startShare = (audio) => {
  window.__share = navigator.mediaDevices.getDisplayMedia({ video: true, audio }).then(async (stream) => {
    window.__stream = stream
    const video = document.createElement('video')
    video.muted = true
    video.srcObject = stream
    await video.play()
    await new Promise((resolve) => setTimeout(resolve, 1200))
    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    const context = canvas.getContext('2d')
    context.drawImage(video, 0, 0)
    const pixel = context.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data
    const [videoTrack] = stream.getVideoTracks()
    return {
      ok: true,
      displaySurface: videoTrack.getSettings().displaySurface,
      label: videoTrack.label,
      videoTracks: stream.getVideoTracks().length,
      audioTracks: stream.getAudioTracks().length,
      audioLive: stream.getAudioTracks().every((track) => track.readyState === 'live'),
      width: canvas.width,
      height: canvas.height,
      rgb: [pixel[0], pixel[1], pixel[2]]
    }
  }, (error) => ({ ok: false, name: error.name, message: error.message }))
  return true
}
window.stopShare = () => { window.__stream?.getTracks().forEach((track) => track.stop()); window.__stream = null; return true }
</script></body>`
const sharedPage = `<!doctype html><title>Shared fixture</title><body style="margin:0;background:rgb(${SHARED_COLOR.join(',')});height:100vh"></body>`

const server = http.createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html')
  response.end(request.url.startsWith('/shared') ? sharedPage : callerPage)
})
let child
let renderer

async function screenshot(name) {
  const result = await renderer.send('Page.captureScreenshot', { format: 'png', fromSurface: true })
  fs.mkdirSync(artifacts, { recursive: true })
  fs.writeFileSync(path.join(artifacts, name), Buffer.from(result.data, 'base64'))
}

const pickerOpen = `document.querySelector('[data-testid="screen-share-picker"]')`
const pickerClosed = `!document.querySelector('[data-testid="screen-share-picker"]')`

async function openPicker(caller, audio) {
  await caller.evaluate(`window.startShare(${audio})`)
  await waitFor(renderer, pickerOpen, 20000)
}

async function result(caller) {
  return caller.evaluate('window.__share')
}

async function sources(kind) {
  await renderer.evaluate(`document.querySelector('[data-testid="screen-share-kind-${kind}"]').click()`)
  await waitFor(renderer, `document.querySelector('[data-testid="screen-share-kind-${kind}"]').getAttribute('aria-selected') === 'true'`, 5000)
  return renderer.evaluate(`[...document.querySelectorAll('[data-testid="screen-share-source"]')].map((node) => ({ kind: node.dataset.kind, text: node.textContent, selected: node.getAttribute('aria-selected') === 'true' }))`)
}

async function pick(text) {
  await renderer.evaluate(`(() => {
    const option = [...document.querySelectorAll('[data-testid="screen-share-source"]')].find((node) => node.textContent.includes(${JSON.stringify(text)}))
    if (!option) throw new Error('Source missing: ${text}')
    option.click()
  })()`)
}

async function audioSwitch() {
  return renderer.evaluate(`(() => { const input = document.querySelector('[data-testid="screen-share-audio-switch"]'); return input ? input.checked : null })()`)
}

async function confirmLabel() {
  return renderer.evaluate(`document.querySelector('[data-testid="screen-share-confirm"]').textContent`)
}

function assertSharedPixels(share) {
  const [r, g, b] = share.rgb
  assert.ok(Math.abs(r - SHARED_COLOR[0]) < 40 && Math.abs(g - SHARED_COLOR[1]) < 40 && Math.abs(b - SHARED_COLOR[2]) < 40, `captured frame is not the shared tab: ${JSON.stringify(share)}`)
}

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const data = structuredClone((await import(pathToFileURL(path.join(root, 'src/shared/constants.ts')).href)).DEFAULT_DATA)
  data.settings.layoutMode = 'horizontal'
  data.settings.openingAnimation = false
  data.onboarding.completed = true
  const workspace = data.workspaces[0]
  workspace.activeTabId = 'caller'
  data.activeWorkspaceId = workspace.id
  const tab = (id, title, url, lastAccessedAt) => ({ id, workspaceId: workspace.id, title, url, pinned: false, status: 'idle', lifecycle: 'active', progress: 0, canGoBack: false, canGoForward: false, zoom: 1, createdAt: Date.now(), lastAccessedAt })
  data.tabs = [tab('caller', 'Caller fixture', `${origin}/caller`, Date.now()), tab('shared', 'Shared fixture', `${origin}/shared`, Date.now() - 1000)]
  fs.writeFileSync(path.join(profile, 'vast-data.json'), JSON.stringify(data))

  const port = 11900 + Math.floor(Math.random() * 200)
  const env = { ...process.env, VAST_TEST_USER_DATA_DIR: profile, VAST_UPDATE_ENABLED: '0', VAST_RELAY_ENABLED: '0', VAST_TEST_WINDOW_MODE: process.env.VAST_TEST_WINDOW_MODE || 'background' }
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(executable, [`--remote-debugging-port=${port}`, root], { cwd: root, env, stdio: 'ignore', windowsHide: true })
  renderer = await connectRenderer(port)
  await waitFor(renderer, `[...document.querySelectorAll('webview.browser-webview')].some((view) => view.getURL().startsWith(${JSON.stringify(`${origin}/caller`)}))`, 30000)

  // The background tab is mounted lazily; open it once so it exists, then return.
  const activate = async (id) => renderer.evaluate(`document.querySelector('[data-tab-motion-id="${id}"]').click()`)
  await activate('shared')
  await waitFor(renderer, `[...document.querySelectorAll('webview.browser-webview')].some((view) => view.getURL().startsWith(${JSON.stringify(`${origin}/shared`)}))`, 20000)
  await activate('caller')
  await new Promise((resolve) => setTimeout(resolve, 800))

  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const callerTarget = targets.find((target) => target.url.startsWith(`${origin}/caller`))
  assert.ok(callerTarget, 'caller guest CDP target was not found')
  const caller = await CdpSession.connect(callerTarget.webSocketDebuggerUrl)
  try {
    // 1. Tab with audio (the default for tabs).
    await openPicker(caller, true)
    await waitFor(renderer, `document.activeElement?.dataset?.testid === 'screen-share-source'`, 5000)
    assert.equal(await renderer.evaluate(`document.activeElement.getAttribute('aria-selected')`), 'false', 'focus starts in the list without picking anything')
    const tabSources = await sources('tab')
    assert.ok(tabSources.some((source) => source.text.includes('Shared fixture')), `the other tab is offered: ${JSON.stringify(tabSources)}`)
    assert.ok(!tabSources.some((source) => source.text.includes('Caller fixture')), 'the requesting tab never offers itself')
    assert.equal(await renderer.evaluate(`document.querySelector('[data-testid="screen-share-confirm"]').disabled`), true, 'Share is disabled until a source is picked')
    await pick('Shared fixture')
    await waitFor(renderer, `document.querySelector('[data-testid="screen-share-preview-image"]')`, 10000)
    assert.equal(await renderer.evaluate(`Boolean(document.querySelector('[data-shared-in-background="true"]'))`), true, 'the previewed background tab is painted behind the visible tab')
    console.log('PASS the selected background tab shows a live preview.')
    assert.equal(await audioSwitch(), true, 'tab audio defaults on')
    assert.equal(await confirmLabel(), 'Share with audio')
    await screenshot('picker-tab-selected.png')
    const windowSources = await sources('window')
    const screenSources = await sources('screen')
    assert.ok(screenSources.length > 0, 'at least one screen is offered')
    if (process.platform === 'win32') assert.equal(await audioSwitch(), false, 'system audio is opt-in')
    await screenshot('picker-screen.png')
    console.log(`PASS picker lists ${tabSources.length} tab(s), ${windowSources.length} window(s), ${screenSources.length} screen(s); the caller is excluded.`)
    await sources('tab')
    assert.ok((await sources('tab')).some((source) => source.selected && source.text.includes('Shared fixture')), 'the tab selection survives switching panes')
    await renderer.evaluate(`document.querySelector('[data-testid="screen-share-confirm"]').click()`)
    await waitFor(renderer, pickerClosed, 5000)
    const withAudio = await result(caller)
    assert.equal(withAudio.ok, true, JSON.stringify(withAudio))
    assert.equal(withAudio.displaySurface, 'browser')
    assert.equal(withAudio.videoTracks, 1)
    assert.equal(withAudio.audioTracks, 1, 'tab audio is shared')
    assert.equal(withAudio.audioLive, true)
    assertSharedPixels(withAudio)
    console.log(`PASS background tab shared with audio: ${withAudio.width}x${withAudio.height} rgb(${withAudio.rgb.join(',')}).`)
    assert.equal(await renderer.evaluate(`Boolean(document.querySelector('[data-shared-in-background="true"]'))`), true, 'the shared tab keeps painting while shared')
    await caller.evaluate('window.stopShare()')
    await waitFor(renderer, `!document.querySelector('[data-shared-in-background]')`, 15000)
    console.log('PASS the shared tab stops painting in the background once sharing ends.')

    // 2. Tab without audio: the switch is honoured.
    await openPicker(caller, true)
    await pick('Shared fixture')
    await renderer.evaluate(`document.querySelector('[data-testid="screen-share-audio-switch"]').click()`)
    assert.equal(await audioSwitch(), false)
    assert.equal(await confirmLabel(), 'Share')
    await renderer.evaluate(`document.querySelector('[data-testid="screen-share-confirm"]').click()`)
    const withoutAudio = await result(caller)
    assert.equal(withoutAudio.ok, true, JSON.stringify(withoutAudio))
    assert.equal(withoutAudio.audioTracks, 0, 'no audio track when the switch is off')
    assertSharedPixels(withoutAudio)
    console.log('PASS tab shared without audio when the switch is off.')
    await caller.evaluate('window.stopShare()')

    // 3. The site did not ask for audio: no switch, video only.
    await openPicker(caller, false)
    assert.equal(await renderer.evaluate(`Boolean(document.querySelector('[data-testid="screen-share-audio"]'))`), false, 'no audio row when audio was not requested')
    // Keyboard: Enter picks the focused tab and a second Enter shares it.
    await renderer.evaluate(`document.querySelector('[data-testid="screen-share-source"]').focus()`)
    assert.equal(await renderer.evaluate(`document.querySelector('[data-testid="screen-share-confirm"]').disabled`), true, 'focus alone picks nothing')
    const enter = async () => {
      await renderer.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
      await renderer.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    }
    await enter()
    await waitFor(renderer, `!document.querySelector('[data-testid="screen-share-confirm"]').disabled`, 5000)
    await enter()
    await waitFor(renderer, pickerClosed, 5000)
    const keyboard = await result(caller)
    assert.equal(keyboard.ok, true, JSON.stringify(keyboard))
    assert.equal(keyboard.audioTracks, 0)
    console.log('PASS keyboard selection shares a tab; no audio row when audio was not requested.')
    await caller.evaluate('window.stopShare()')

    // 4. Cancel rejects getDisplayMedia.
    await openPicker(caller, true)
    await renderer.evaluate(`[...document.querySelectorAll('[data-testid="screen-share-picker"] button')].find((button) => button.textContent === 'Cancel').click()`)
    const cancelled = await result(caller)
    assert.equal(cancelled.ok, false)
    // Chrome rejects a cancelled picker with NotAllowedError; Electron 45's
    // native handler reports AbortError for any empty answer.
    assert.ok(['NotAllowedError', 'AbortError'].includes(cancelled.name), JSON.stringify(cancelled))
    console.log(`PASS Cancel rejects getDisplayMedia (${cancelled.name}).`)

    // 5. An entire screen still works.
    await openPicker(caller, false)
    await sources('screen')
    await renderer.evaluate(`document.querySelector('[data-testid="screen-share-source"]').click()`)
    await renderer.evaluate(`document.querySelector('[data-testid="screen-share-confirm"]').click()`)
    const screen = await result(caller)
    assert.equal(screen.ok, true, JSON.stringify(screen))
    assert.equal(screen.displaySurface, 'monitor')
    console.log(`PASS entire screen shared (${screen.width}x${screen.height}).`)
    await caller.evaluate('window.stopShare()')
  } finally {
    caller.close()
  }
  console.log(`Screenshots: ${artifacts}`)
}

main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(async () => {
  if (renderer && child) await stopRun(child, renderer)
  await new Promise((resolve) => server.close(resolve))
  console.log(`Isolated profile: ${profile}`)
})
