const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { CdpSession, connectRenderer, waitFor, stopRun } = require('./performance-suite.cjs')

// Vast's password manager in real tabs against local login pages: offers to
// save after a login works (and not after it fails), filling from the account
// dropdown (mouse and keyboard), updating a changed password, SPA logins,
// "Never", generated passwords on sign-up, HTTP Basic sign-in, and the
// manager page.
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

const spaLogin = page('App sign in', `<h1>App</h1><div id="box"><label>Username <input id="user" name="username" autocomplete="username"></label>
<label>Password <input id="pass" type="password"></label><button id="go" type="button">Log in</button></div><p id="msg"></p>
<script>
document.getElementById('go').addEventListener('click', async () => {
  const response = await fetch('/api/login', { method: 'POST', body: JSON.stringify({ u: user.value, p: pass.value }) })
  if (response.ok) { document.getElementById('box').remove(); msg.textContent = 'Signed in' }
  else { msg.setAttribute('role', 'alert'); msg.textContent = 'Wrong password' }
})
</script>`)

const signupForm = page('Create account', `<h1>Create account</h1><form method="post" action="/signup">
<label>Email <input id="user" name="email" type="email" autocomplete="username"></label>
<label>New password <input id="pass" name="password" type="password" autocomplete="new-password" maxlength="20"></label>
<label>Confirm <input id="pass2" name="confirm" type="password" autocomplete="new-password"></label><button id="go" type="submit">Create</button></form>`)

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
  if (url.pathname === '/spa') return send(200, spaLogin)
  if (url.pathname === '/api/login') {
    const body = JSON.parse(await readBody(request) || '{}')
    response.writeHead(String(body.p).startsWith('spa') ? 200 : 401)
    return response.end()
  }
  if (url.pathname === '/signup' && request.method === 'POST') return send(303, '', { Location: '/home' })
  if (url.pathname === '/signup') return send(200, signupForm)
  if (url.pathname === '/basic') {
    const expected = `Basic ${Buffer.from('alice:basic-secret').toString('base64')}`
    if (request.headers.authorization !== expected) return send(401, 'Sign in required', { 'WWW-Authenticate': 'Basic realm="Vast test"' })
    return send(200, page('Basic', '<h1>Basic OK</h1>'))
  }
  // Always asks again, so the dialog opens filled from the saved login.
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

async function key(guest, name, code, keyCode) {
  for (const kind of ['rawKeyDown', 'keyUp']) await guest.send('Input.dispatchKeyEvent', { type: kind, key: name, code, windowsVirtualKeyCode: keyCode })
  await wait(250)
}

const bubble = `document.querySelector('[data-testid="password-save-bubble"]')`
const state = () => renderer.evaluate(`window.vast.passwords.state().then((result) => result.state)`)
// The bubble closes first; the save completes a moment later. (waitFor would test the
// promise itself, which is always truthy, so this polls the resolved state.)
async function stateWhere(predicate, timeoutMs = 8000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await renderer.evaluate(`window.vast.passwords.state().then((result) => Boolean((${predicate})(result.state)))`).catch(() => false)) return
    await wait(100)
  }
  throw new Error(`Timed out waiting for password state: ${predicate}`)
}

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const httpPort = server.address().port
  const site = `http://127.0.0.1:${httpPort}`
  const other = `http://localhost:${httpPort}`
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
    VAST_TEST_WINDOW_MODE: process.env.VAST_TEST_WINDOW_MODE || 'background',
    VAST_TEST_PASSWORD_REAUTH: 'verified'
  }
  delete env.ELECTRON_RUN_AS_NODE
  child = spawn(executable, [`--remote-debugging-port=${port}`, root], { cwd: root, env, stdio: 'ignore', windowsHide: true })
  renderer = await connectRenderer(port)
  await renderer.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await waitFor(renderer, `[...document.querySelectorAll('webview.browser-webview')].some((view) => view.getURL().startsWith(${JSON.stringify(site)}))`, 30000)
  await wait(800)
  let guest = await guestFor(site)
  try {
    assert.equal((await state()).available, true, 'the operating system can encrypt passwords')

    // 1. A failed login is not offered for saving.
    await type(guest, '#user', 'alice@example.com')
    await type(guest, '#pass', 'wrong-password')
    await clickIn(guest, '#go')
    await waitFor(guest, `document.querySelector('[role="alert"]')`, 10000)
    await wait(3500)
    assert.equal(await renderer.evaluate(`Boolean(${bubble})`), false, 'no offer after a failed login')
    console.log('PASS a failed login is not offered for saving.')

    // 2. A login that works: "Save password?" -> Save.
    await type(guest, '#user', 'alice@example.com')
    await type(guest, '#pass', 'correct-horse')
    await clickIn(guest, '#go')
    await waitFor(renderer, bubble, 15000)
    assert.match(await renderer.evaluate(`${bubble}.textContent`), /Save password\?/)
    assert.equal(await renderer.evaluate(`document.querySelector('[data-testid="password-offer-username"]').value`), 'alice@example.com')
    await screenshot('save-offer.png')
    await renderer.evaluate(`document.querySelector('[data-testid="password-offer-save"]').click()`)
    await waitFor(renderer, `!${bubble}`, 5000)
    await stateWhere('(state) => state.items.length === 1')
    let saved = await state()
    assert.equal(saved.items.length, 1)
    assert.equal(saved.items[0].username, 'alice@example.com')
    console.log('PASS a working login is offered and saved.')

    // 3. Filling from the dropdown: mouse, then keyboard.
    await navigate(guest, `${site}/login`)
    await clickIn(guest, '#user')
    await waitFor(renderer, `document.querySelector('[data-testid="password-suggestions"]')`, 8000)
    assert.match(await renderer.evaluate(`document.querySelector('[data-testid="password-suggestions"]').textContent`), /alice@example\.com/)
    assert.equal(await guest.evaluate(`document.querySelector('#pass').value`), '', 'nothing is filled before an account is picked')
    await screenshot('suggestions.png')
    await renderer.evaluate(`document.querySelector('[data-testid="password-suggestion"]').click()`)
    await waitFor(guest, `document.querySelector('#pass').value === 'correct-horse' && document.querySelector('#user').value === 'alice@example.com'`, 5000)
    console.log('PASS picking the account fills username and password.')
    await navigate(guest, `${site}/login`)
    await clickIn(guest, '#pass')
    await waitFor(renderer, `document.querySelector('[data-testid="password-suggestions"]')`, 8000)
    await key(guest, 'ArrowDown', 'ArrowDown', 40)
    await waitFor(renderer, `document.querySelector('[data-testid="password-suggestion"][aria-selected="true"]')`, 3000)
    await key(guest, 'Enter', 'Enter', 13)
    await waitFor(guest, `document.querySelector('#pass').value === 'correct-horse'`, 5000)
    assert.equal(await guest.evaluate('location.pathname'), '/login', 'Enter picked the account instead of submitting the form')
    console.log('PASS ArrowDown + Enter in the field picks the account.')
    // Submitting the filled login changes nothing: no offer.
    await clickIn(guest, '#go')
    await waitFor(guest, `location.pathname === '/home'`, 10000)
    await wait(3000)
    assert.equal(await renderer.evaluate(`Boolean(${bubble})`), false, 'the same login is not offered again')
    console.log('PASS signing in with the saved login does not ask again.')

    // 4. A new password for the same account: "Update password?".
    await navigate(guest, `${site}/login`)
    await type(guest, '#user', 'alice@example.com')
    await type(guest, '#pass', 'correct-horse-2')
    await clickIn(guest, '#go')
    await waitFor(renderer, bubble, 15000)
    assert.match(await renderer.evaluate(`${bubble}.textContent`), /Update password\?/)
    await renderer.evaluate(`document.querySelector('[data-testid="password-offer-save"]').click()`)
    await waitFor(renderer, `!${bubble}`, 5000)
    await stateWhere('(state) => state.items.length === 1 && state.items[0].updatedAt > state.items[0].createdAt')
    saved = await state()
    assert.equal(saved.items.length, 1)
    assert.equal(await renderer.evaluate(`window.vast.passwords.reveal(${JSON.stringify(saved.items[0].id)}).then((result) => result.password)`), 'correct-horse-2')
    console.log('PASS a changed password updates the saved login.')

    // 5. A single-page-app login without navigation.
    await navigate(guest, `${site}/spa`)
    await type(guest, '#user', 'bob')
    await type(guest, '#pass', 'spa-secret')
    await clickIn(guest, '#go')
    await waitFor(renderer, bubble, 15000)
    await renderer.evaluate(`document.querySelector('[data-testid="password-offer-save"]').click()`)
    await waitFor(renderer, `!${bubble}`, 5000)
    await stateWhere(`(state) => state.items.some((item) => item.username === 'bob')`)
    console.log('PASS a login that only updates the page is offered and saved.')

    // 6. "Never" for a site.
    await navigate(guest, `${other}/login`)
    guest.close()
    guest = await guestFor(other)
    await type(guest, '#user', 'carol@example.com')
    await type(guest, '#pass', 'correct-carol')
    await clickIn(guest, '#go')
    await waitFor(renderer, bubble, 15000)
    await renderer.evaluate(`document.querySelector('[data-testid="password-offer-never"]').click()`)
    await waitFor(renderer, `!${bubble}`, 5000)
    await stateWhere('(state) => state.neverSaved.length === 1')
    assert.deepEqual((await state()).neverSaved, [other])
    await navigate(guest, `${other}/login`)
    await type(guest, '#user', 'carol@example.com')
    await type(guest, '#pass', 'correct-carol')
    await clickIn(guest, '#go')
    await waitFor(guest, `location.pathname === '/home'`, 10000)
    await wait(3000)
    assert.equal(await renderer.evaluate(`Boolean(${bubble})`), false)
    console.log('PASS "Never" stops offers for that site.')

    // 7. Sign-up: the suggested password is filled into both fields and saved.
    await navigate(guest, `${site}/signup`)
    guest.close()
    guest = await guestFor(site)
    await type(guest, '#user', 'dave@example.com')
    await clickIn(guest, '#pass')
    await waitFor(renderer, `document.querySelector('[data-testid="password-suggestions"]')?.textContent.includes('Use suggested password')`, 8000)
    await screenshot('generated.png')
    await renderer.evaluate(`document.querySelector('[data-testid="password-suggestion"]').click()`)
    await waitFor(guest, `document.querySelector('#pass').value.length >= 15 || (document.querySelector('#pass').value.length === 20)`, 5000)
    const generated = await guest.evaluate(`({ first: document.querySelector('#pass').value, second: document.querySelector('#pass2').value })`)
    assert.equal(generated.first, generated.second, 'the confirmation field gets the same password')
    assert.ok(generated.first.length >= 15 && generated.first.length <= 20, `generated length respects maxlength: ${generated.first.length}`)
    assert.match(generated.first, /[a-z]/)
    assert.match(generated.first, /[A-Z]/)
    assert.match(generated.first, /\d/)
    await clickIn(guest, '#go')
    await waitFor(renderer, `${bubble}?.textContent.includes('Password saved')`, 15000)
    const dave = (await state()).items.find((item) => item.username === 'dave@example.com')
    assert.ok(dave, 'the generated password was saved')
    assert.equal(await renderer.evaluate(`window.vast.passwords.reveal(${JSON.stringify(dave.id)}).then((result) => result.password)`), generated.first)
    await renderer.evaluate(`[...${bubble}.querySelectorAll('button')].find((button) => button.textContent === 'Done').click()`)
    console.log('PASS sign-up gets a strong suggested password, saved automatically.')

    // 8. HTTP Basic sign-in through Vast's dialog; "Remember" saves it, with no bubble afterwards.
    await guest.evaluate(`location.href = ${JSON.stringify(`${site}/basic`)}; true`).catch(() => undefined)
    await waitFor(renderer, `document.querySelector('[data-testid="http-auth-dialog"]')`, 10000)
    assert.match(await renderer.evaluate(`document.querySelector('[data-testid="http-auth-dialog"]').textContent`), /Vast test/)
    assert.equal(await renderer.evaluate(`document.querySelector('[data-testid="http-auth-remember"]').checked`), false, 'a new sign-in is not remembered unless asked')
    assert.equal(await renderer.evaluate(`Boolean(document.querySelector('[data-testid="http-auth-forget"]'))`), false, 'nothing to forget yet')
    await renderer.evaluate(`(() => {
      const set = (selector, value) => { const input = document.querySelector(selector); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) }
      set('[data-testid="http-auth-username"]', 'alice')
      set('[data-testid="http-auth-password"]', 'basic-secret')
      document.querySelector('[data-testid="http-auth-remember"]').click()
    })()`)
    await screenshot('http-auth.png')
    await renderer.evaluate(`document.querySelector('[data-testid="http-auth-submit"]').click()`)
    await waitFor(guest, `document.body && document.body.textContent.includes('Basic OK')`, 10000).catch(async () => {
      guest.close()
      guest = await guestFor(`${site}/basic`)
      await waitFor(guest, `document.body.textContent.includes('Basic OK')`, 10000)
    })
    await stateWhere(`(state) => state.items.some((item) => item.kind === 'http-auth' && item.username === 'alice' && item.realm === 'Vast test')`)
    assert.equal(await renderer.evaluate(`Boolean(${bubble})`), false, 'the choice was made in the dialog: no bubble')
    console.log('PASS HTTP Basic sign-in uses Vast\'s dialog and "Remember" saves the login.')

    // 9. The manager page: list, search, reveal, delete.
    await renderer.evaluate(`(() => {
      const input = document.querySelector('.address-bar-input')
      input.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'passwords')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await wait(200)
    await renderer.evaluate(`document.querySelector('.address-bar-input').form.requestSubmit()`)
    await waitFor(renderer, `document.querySelector('[data-testid="passwords-page"]')`, 10000)
    await waitFor(renderer, `document.querySelectorAll('[data-testid="password-row"]').length === 4`, 5000)
    await screenshot('manager.png')
    await renderer.evaluate(`document.querySelector('[data-testid="password-reveal"]').click()`)
    await waitFor(renderer, `[...document.querySelectorAll('[data-testid="password-value"]')].some((node) => !node.textContent.includes('•'))`, 5000)
    await renderer.evaluate(`(() => { const input = document.querySelector('[data-testid="passwords-search"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'bob'); input.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await waitFor(renderer, `document.querySelectorAll('[data-testid="password-row"]').length === 1`, 5000)
    await renderer.evaluate(`document.querySelector('[data-testid="password-delete"]').click()`)
    await waitFor(renderer, `[...document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')].some((button) => button.textContent.trim() === 'Delete')`, 5000)
    await renderer.evaluate(`[...document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')].find((button) => button.textContent.trim() === 'Delete').click()`)
    await waitFor(renderer, `document.querySelectorAll('[data-testid="password-row"]').length === 0`, 5000)
    assert.equal((await state()).items.length, 3)
    console.log('PASS the manager page lists, searches, reveals and deletes passwords.')

    // The file on disk holds no readable passwords or usernames.
    const raw = fs.readFileSync(path.join(profile, 'passwords.json'), 'utf8')
    for (const secret of ['correct-horse-2', 'alice@example.com', 'basic-secret', generated.first]) assert.ok(!raw.includes(secret), `stored in clear: ${secret}`)
    console.log('PASS passwords and usernames are encrypted on disk.')

    // 10. Asked again, the dialog is filled from the saved login and "Forget" deletes it.
    await renderer.evaluate(`(() => {
      const input = document.querySelector('.address-bar-input')
      input.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(`${site}/recheck`)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await wait(200)
    await renderer.evaluate(`document.querySelector('.address-bar-input').form.requestSubmit()`)
    await waitFor(renderer, `document.querySelector('[data-testid="http-auth-username"]')?.value === 'alice'`, 15000)
    assert.equal(await renderer.evaluate(`document.querySelector('[data-testid="http-auth-remember"]').checked`), true, 'a saved sign-in stays remembered')
    await screenshot('http-auth-saved.png')
    await renderer.evaluate(`document.querySelector('[data-testid="http-auth-forget"]').click()`)
    await stateWhere(`(state) => !state.items.some((item) => item.kind === 'http-auth')`)
    assert.equal(await renderer.evaluate(`document.querySelector('[data-testid="http-auth-password"]').value`), '', 'the forgotten password leaves the dialog')
    assert.equal(await renderer.evaluate(`Boolean(document.querySelector('[data-testid="http-auth-forget"]'))`), false)
    await renderer.evaluate(`[...document.querySelectorAll('[data-testid="http-auth-dialog"] button')].find((button) => button.textContent.trim() === 'Cancel').click()`)
    assert.equal((await state()).items.length, 2, 'only the sign-in login was deleted')
    console.log('PASS "Forget" in the sign-in dialog deletes the saved login.')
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
