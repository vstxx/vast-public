const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { CdpSession, connectRenderer, waitFor, stopRun } = require('./performance-suite.cjs')

// Vast's small password manager in real tabs against a local server. It only
// remembers what is typed into Vast's own sign-in dialog when a site asks for
// a username and password natively (HTTP Basic), and never touches website
// login forms: those are left to password-manager extensions.
const root = path.resolve(__dirname, '..')
const dist = process.env.VAST_PATCHED_ELECTRON_DIST
if (!dist) throw new Error('Set VAST_PATCHED_ELECTRON_DIST to the verified Electron distribution.')
const executable = path.join(path.resolve(dist), process.platform === 'win32' ? 'electron.exe' : 'electron')
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vast-passwords-'))
const artifacts = path.join(root, '.vast-test-artifacts', 'passwords')

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:16px sans-serif;background:#f6f6f6;color:#111;padding:40px} input{display:block;margin:8px 0 16px;font-size:16px;padding:6px;width:280px} button{font-size:16px;padding:6px 14px}</style></head><body>${body}</body></html>`

const loginForm = (error = '') => page('Sign in', `<h1>Sign in</h1>${error ? `<p role="alert">${error}</p>` : ''}
<form method="post" action="/login"><label>Email <input id="user" name="email" type="email" autocomplete="username"></label>
<label>Password <input id="pass" name="password" type="password" autocomplete="current-password"></label><button id="go" type="submit">Sign in</button></form>`)

function readBody(request) {
  return new Promise((resolve) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => resolve(body))
  })
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://local')
  const send = (status, html, headers = {}) => { response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers }); response.end(html) }
  if (url.pathname === '/login' && request.method === 'POST') {
    const form = new URLSearchParams(await readBody(request))
    if ((form.get('password') ?? '').startsWith('correct')) return send(303, '', { Location: '/home' })
    return send(200, loginForm('Wrong email or password'))
  }
  if (url.pathname === '/login') return send(200, loginForm())
  if (url.pathname === '/home') return send(200, page('Home', '<h1>Welcome</h1>'))
  if (url.pathname === '/basic') {
    const expected = `Basic ${Buffer.from('alice:basic-secret').toString('base64')}`
    if (request.headers.authorization !== expected) return send(401, 'Sign in required', { 'WWW-Authenticate': 'Basic realm="Vast test"' })
    return send(200, page('Basic', '<h1>Basic OK</h1>'))
  }
  // Always asks again, so the dialog opens filled from the saved sign-in.
  if (url.pathname === '/recheck') return send(401, 'Sign in required', { 'WWW-Authenticate': 'Basic realm="Vast test"' })
  send(404, 'Not found')
})

let child
let renderer
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function screenshot(name) {
  const result = await renderer.send('Page.captureScreenshot', { format: 'png', fromSurface: true })
  fs.mkdirSync(artifacts, { recursive: true })
  fs.writeFileSync(path.join(artifacts, name), Buffer.from(result.data, 'base64'))
}

let port
async function guestFor(origin) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const target = targets.find((item) => item.type === 'webview' && item.url.startsWith(origin)) ?? targets.find((item) => item.url.startsWith(origin))
  assert.ok(target, `guest target for ${origin} not found`)
  const session = await CdpSession.connect(target.webSocketDebuggerUrl)
  // Test windows run in the background; let the page behave as focused.
  await session.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  return session
}

async function navigate(guest, url) {
  await guest.evaluate(`location.href = ${JSON.stringify(url)}; true`).catch(() => undefined)
  await waitFor(guest, `location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`, 15000)
  await wait(700)
}

async function clickIn(guest, selector) {
  const box = await guest.evaluate(`(() => { const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 } })()`)
  for (const type of ['mousePressed', 'mouseReleased']) await guest.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 })
  await wait(250)
}

async function type(guest, selector, text) {
  await clickIn(guest, selector)
  await guest.send('Input.insertText', { text })
  await wait(150)
}

const state = () => renderer.evaluate(`window.vast.passwords.state().then((result) => result.state)`)
// Saving completes a moment after the dialog closes. (waitFor would test the
// promise itself, which is always truthy, so this polls the resolved state.)
async function stateWhere(predicate, timeoutMs = 8000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await renderer.evaluate(`window.vast.passwords.state().then((result) => Boolean((${predicate})(result.state)))`).catch(() => false)) return
    await wait(100)
  }
  throw new Error(`Timed out waiting for password state: ${predicate}`)
}

async function openAddress(value) {
  await renderer.evaluate(`(() => {
    const input = document.querySelector('.address-bar-input')
    input.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await wait(200)
  await renderer.evaluate(`document.querySelector('.address-bar-input').form.requestSubmit()`)
}

const dialog = `document.querySelector('[data-testid="http-auth-dialog"]')`

async function fillDialog(username, password, remember) {
  await renderer.evaluate(`(() => {
    const set = (selector, value) => { const input = document.querySelector(selector); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) }
    set('[data-testid="http-auth-username"]', ${JSON.stringify(username)})
    set('[data-testid="http-auth-password"]', ${JSON.stringify(password)})
    const box = document.querySelector('[data-testid="http-auth-remember"]')
    if (box && box.checked !== ${remember}) box.click()
  })()`)
}

// The confirmation opens over Settings, which is a dialog too and has its own
// "Delete" buttons: answer the topmost (last) dialog.
async function clickConfirm(label) {
  const dialogs = `[...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')]`
  const button = `[...(${dialogs}.at(-1)?.querySelectorAll('button') ?? [])].find((button) => button.textContent.trim() === ${JSON.stringify(label)})`
  await waitFor(renderer, `${dialogs}.length >= 2 && Boolean(${button})`, 5000)
  await renderer.evaluate(`${button}.click()`)
}

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const httpPort = server.address().port
  const site = `http://127.0.0.1:${httpPort}`
  const data = structuredClone((await import(pathToFileURL(path.join(root, 'src/shared/constants.ts')).href)).DEFAULT_DATA)
  data.settings.layoutMode = 'horizontal'
  data.settings.openingAnimation = false
  data.onboarding.completed = true
  const workspace = data.workspaces[0]
  workspace.activeTabId = 'tab'
  data.activeWorkspaceId = workspace.id
  data.tabs = [{ id: 'tab', workspaceId: workspace.id, title: 'Sign in', url: `${site}/login`, pinned: false, status: 'idle', lifecycle: 'active', progress: 0, canGoBack: false, canGoForward: false, zoom: 1, createdAt: Date.now(), lastAccessedAt: Date.now() }]
  fs.writeFileSync(path.join(profile, 'vast-data.json'), JSON.stringify(data))

  port = 12300 + Math.floor(Math.random() * 200)
  const env = {
    ...process.env,
    VAST_TEST_USER_DATA_DIR: profile,
    VAST_UPDATE_ENABLED: '0',
    VAST_RELAY_ENABLED: '0',
    VAST_TEST_WINDOW_MODE: process.env.VAST_TEST_WINDOW_MODE || 'background'
  }
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(executable, [`--remote-debugging-port=${port}`, root], { cwd: root, env, stdio: 'ignore', windowsHide: true })
  renderer = await connectRenderer(port)
  await renderer.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await waitFor(renderer, `[...document.querySelectorAll('webview.browser-webview')].some((view) => view.getURL().startsWith(${JSON.stringify(site)}))`, 30000)
  await wait(800)
  let guest = await guestFor(site)
  try {
    const initial = await state()
    assert.equal(initial.available, true, 'the operating system can encrypt passwords')
    assert.deepEqual(initial.items, [])
    assert.equal(initial.legacyWebsitePasswords, 0)

    // 1. A website login form is never saved, offered or filled.
    await type(guest, '#user', 'alice@example.com')
    await type(guest, '#pass', 'correct-horse')
    await clickIn(guest, '#go')
    await waitFor(guest, `location.pathname === '/home'`, 10000)
    await wait(4500)
    assert.equal((await state()).items.length, 0, 'nothing was saved from the web page')
    assert.equal(await renderer.evaluate(`Boolean(document.querySelector('[data-testid="password-save-bubble"], [data-testid="password-key-icon"], [data-testid="password-suggestions"]'))`), false, 'no save offer, key icon or account list')
    await navigate(guest, `${site}/login`)
    await clickIn(guest, '#user')
    await wait(800)
    assert.equal(await renderer.evaluate(`Boolean(document.querySelector('[data-testid="password-suggestions"]'))`), false, 'no account list under login fields')
    assert.equal(await guest.evaluate(`document.querySelector('#pass').value`), '', 'nothing is filled into the page')
    console.log('PASS website login forms are left alone.')

    // 2. A site sign-in with the wrong password is not saved, even with "Remember" ticked.
    await guest.evaluate(`location.href = ${JSON.stringify(`${site}/basic`)}; true`).catch(() => undefined)
    await waitFor(renderer, dialog, 10000)
    assert.match(await renderer.evaluate(`${dialog}.textContent`), /Vast test/)
    assert.equal(await renderer.evaluate(`document.querySelector('[data-testid="http-auth-remember"]')?.checked`), false, 'a new sign-in is not remembered unless asked')
    assert.equal(await renderer.evaluate(`Boolean(document.querySelector('[data-testid="http-auth-forget"]'))`), false, 'nothing to forget yet')
    await fillDialog('alice', 'wrong-secret', true)
    await renderer.evaluate(`document.querySelector('[data-testid="http-auth-submit"]').click()`)
    await waitFor(renderer, `${dialog} && document.querySelector('[data-testid="http-auth-username"]').value === ''`, 10000)
    await wait(4500)
    assert.equal((await state()).items.length, 0, 'a sign-in that failed is not saved')
    console.log('PASS a failed site sign-in is not saved.')

    // 3. The right password with "Remember" ticked is saved once it worked.
    await fillDialog('alice', 'basic-secret', true)
    await screenshot('http-auth.png')
    await renderer.evaluate(`document.querySelector('[data-testid="http-auth-submit"]').click()`)
    await waitFor(guest, `document.body && document.body.textContent.includes('Basic OK')`, 10000).catch(async () => {
      guest.close()
      guest = await guestFor(`${site}/basic`)
      await waitFor(guest, `document.body.textContent.includes('Basic OK')`, 10000)
    })
    await stateWhere(`(state) => state.items.length === 1 && state.items[0].username === 'alice' && state.items[0].realm === 'Vast test' && state.items[0].origin === ${JSON.stringify(site)}`)
    console.log('PASS "Remember" saves a site sign-in that worked.')

    // The file on disk holds no readable passwords or usernames.
    const raw = fs.readFileSync(path.join(profile, 'passwords.json'), 'utf8')
    for (const secret of ['basic-secret', 'alice']) assert.ok(!raw.includes(secret), `stored in clear: ${secret}`)
    console.log('PASS the sign-in is encrypted on disk.')

    // 4. Asked again, the dialog is filled from the saved sign-in and "Forget" deletes it.
    await openAddress(`${site}/recheck`)
    await waitFor(renderer, `document.querySelector('[data-testid="http-auth-username"]')?.value === 'alice'`, 15000)
    assert.equal(await renderer.evaluate(`document.querySelector('[data-testid="http-auth-password"]').value`), 'basic-secret')
    assert.equal(await renderer.evaluate(`document.querySelector('[data-testid="http-auth-remember"]').checked`), true, 'a saved sign-in stays remembered')
    await screenshot('http-auth-saved.png')
    await renderer.evaluate(`document.querySelector('[data-testid="http-auth-forget"]').click()`)
    await stateWhere('(state) => state.items.length === 0')
    assert.equal(await renderer.evaluate(`document.querySelector('[data-testid="http-auth-password"]').value`), '', 'the forgotten password leaves the dialog')
    assert.equal(await renderer.evaluate(`Boolean(document.querySelector('[data-testid="http-auth-forget"]'))`), false)
    await renderer.evaluate(`[...document.querySelectorAll('[data-testid="http-auth-dialog"] button')].find((button) => button.textContent.trim() === 'Cancel').click()`)
    console.log('PASS "Forget" in the sign-in dialog deletes the saved sign-in.')

    // 5. Settings > Security lists saved site sign-ins and deletes them.
    await openAddress(`${site}/basic`)
    await waitFor(renderer, `${dialog} && document.querySelector('[data-testid="http-auth-username"]').value === ''`, 15000)
    await fillDialog('alice', 'basic-secret', true)
    await renderer.evaluate(`document.querySelector('[data-testid="http-auth-submit"]').click()`)
    await stateWhere('(state) => state.items.length === 1', 12000)
    await renderer.evaluate(`document.querySelector('button[title="More browser tools"]').click()`)
    await waitFor(renderer, `[...document.querySelectorAll('[role="menu"] [role="menuitem"], [role="menu"] button')].some((item) => item.textContent.trim() === 'Settings')`, 5000)
    await renderer.evaluate(`[...document.querySelectorAll('[role="menu"] [role="menuitem"], [role="menu"] button')].find((item) => item.textContent.trim() === 'Settings').click()`)
    await waitFor(renderer, `document.querySelector('[data-testid="site-sign-ins"]')`, 10000)
    await renderer.evaluate(`document.querySelector('[data-testid="site-sign-ins"]').scrollIntoView({ block: 'center' })`)
    // The list starts collapsed behind a small "Show 1" link.
    const toggle = `document.querySelector('[data-testid="site-sign-ins"] .settings-disclosure-toggle')`
    const region = `document.getElementById(${toggle}.getAttribute('aria-controls'))`
    assert.deepEqual(await renderer.evaluate(`({ text: ${toggle}.textContent.trim(), expanded: ${toggle}.getAttribute('aria-expanded'), inert: ${region}.inert, height: Math.round(${region}.getBoundingClientRect().height) })`), { text: 'Show 1', expanded: 'false', inert: true, height: 0 })
    await screenshot('settings-site-sign-ins-collapsed.png')
    // Opening is one CSS transition: record frame gaps while it runs.
    const frames = await renderer.evaluate(`new Promise((resolve) => {
      const gaps = []
      let last = performance.now()
      const started = last
      const tick = (now) => { gaps.push(now - last); last = now; if (now - started < 450) requestAnimationFrame(tick); else resolve({ frames: gaps.length, worstGapMs: Math.round(Math.max(...gaps.slice(1))) }) }
      ${toggle}.click()
      requestAnimationFrame(tick)
    })`)
    console.log(`  expand: ${frames.frames} frames in 450 ms, worst gap ${frames.worstGapMs} ms`)
    await waitFor(renderer, `${toggle}.getAttribute('aria-expanded') === 'true' && !${region}.inert && ${region}.getBoundingClientRect().height > 30`, 3000)
    assert.equal(await renderer.evaluate(`${toggle}.textContent.trim()`), 'Hide')
    assert.match(await renderer.evaluate(`document.querySelector('[data-testid="site-sign-in"]').textContent`), /127\.0\.0\.1.*alice.*Vast test/s)
    await wait(350)
    await screenshot('settings-site-sign-ins.png')
    await renderer.evaluate(`document.querySelector('[data-testid="site-sign-in-delete"]').click()`)
    await clickConfirm('Delete')
    await stateWhere('(state) => state.items.length === 0')
    await waitFor(renderer, `!document.querySelector('[data-testid="site-sign-in"]')`, 5000)
    console.log('PASS Settings lists and deletes saved site sign-ins.')

    // 6. Per-site permissions in Settings also start collapsed behind "Show N".
    for (const kind of ['camera', 'microphone']) {
      assert.equal((await renderer.evaluate(`window.vast.privacy.changeSitePermission({ origin: ${JSON.stringify(site)}, kind: ${JSON.stringify(kind)}, setting: 'block' })`)).ok, true)
    }
    const permissionsCard = `[...document.querySelectorAll('.settings-card')].find((card) => card.querySelector('.settings-card-title')?.textContent === 'Per-site permissions')`
    const permissionsToggle = `${permissionsCard}?.querySelector('.settings-disclosure-toggle')`
    await waitFor(renderer, `${permissionsToggle}?.textContent.trim() === 'Show 2'`, 8000)
    await renderer.evaluate(`${permissionsCard}.scrollIntoView({ block: 'center' })`)
    assert.equal(await renderer.evaluate(`Math.round(document.getElementById(${permissionsToggle}.getAttribute('aria-controls')).getBoundingClientRect().height)`), 0, 'the list is collapsed')
    await screenshot('settings-site-permissions-collapsed.png')
    await renderer.evaluate(`${permissionsToggle}.click()`)
    await waitFor(renderer, `${permissionsToggle}.getAttribute('aria-expanded') === 'true' && ${permissionsCard}.querySelectorAll('.settings-disclosure .settings-row').length === 2`, 3000)
    await wait(350)
    await screenshot('settings-site-permissions.png')
    await renderer.evaluate(`window.vast.privacy.clearSitePermissions()`)
    await waitFor(renderer, `!${permissionsToggle}`, 8000)
    console.log('PASS Settings keeps per-site permissions collapsed until "Show" is clicked.')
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
