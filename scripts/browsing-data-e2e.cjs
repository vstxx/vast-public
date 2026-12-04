// Delete browsing data and Clear when Vast closes, on the real runtime.
//
// A site stores a cookie, localStorage and IndexedDB. An MV3 extension keeps a
// "vault" in its own IndexedDB and chrome.storage.local, as password managers
// do. Then:
//   1. Delete browsing data (cookies, site storage, cache) removes the site's
//      data, and the extension's vault and service worker survive.
//   2. Clear when Vast closes, normal exit: after a restart the site sends no
//      cookie and the seeded history is gone; the extension vault survives.
//   3. Clear when Vast closes, killed process: the next start clears before
//      the restored tab may load, so the site never sees the old cookie.
//
// Runs off-screen (VAST_TEST_WINDOW_MODE=background) and needs a build with
// the internal test harness and either VAST_E2E_EXECUTABLE (packaged) or
// VAST_PATCHED_ELECTRON_DIST.
const { spawn, execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const root = path.resolve(__dirname, '..')
const packagedExecutable = process.env.VAST_E2E_EXECUTABLE ? path.resolve(process.env.VAST_E2E_EXECUTABLE) : undefined
const patchedDist = process.env.VAST_PATCHED_ELECTRON_DIST ? path.resolve(process.env.VAST_PATCHED_ELECTRON_DIST) : undefined
const executable = packagedExecutable ?? (patchedDist && path.join(patchedDist, 'electron.exe'))
if (!executable || !fs.existsSync(executable)) throw new Error('Set VAST_E2E_EXECUTABLE or VAST_PATCHED_ELECTRON_DIST.')

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vast-browsing-data-e2e-'))
const fixturePath = path.join(userDataDir, 'vault-extension')
const requests = []
let cookieValue = ''

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))
function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function extensionId(extensionPath) {
  const input = Buffer.from(process.platform === 'win32' ? extensionPath.toLowerCase() : extensionPath)
  return [...createHash('sha256').update(input).digest().subarray(0, 16)].map((byte) => `${String.fromCharCode(97 + (byte >> 4))}${String.fromCharCode(97 + (byte & 15))}`).join('')
}
const fixtureId = extensionId(fixturePath)

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    this.pending = new Map()
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      const pending = message.id && this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) pending.reject(new Error(message.error.message))
      else pending.resolve(message.result)
    })
  }
  static async connect(url) {
    const socket = new WebSocket(url)
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', reject, { once: true })
    })
    return new Cdp(socket)
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify({ id, method, params }))
      setTimeout(() => { if (this.pending.delete(id)) reject(new Error(`${method} timed out`)) }, 30_000)
    })
  }
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    return result.result?.value
  }
  close() {
    try { this.socket.close() } catch {}
  }
}

async function waitFor(label, probe, timeout = 30_000) {
  const started = Date.now()
  let lastError
  while (Date.now() - started < timeout) {
    try {
      const value = await probe()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await wait(250)
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`)
}

const targets = async (port) => (await fetch(`http://127.0.0.1:${port}/json/list`)).json()

function writeFixture() {
  fs.mkdirSync(fixturePath, { recursive: true })
  fs.writeFileSync(path.join(fixturePath, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'Vast Vault Fixture',
    version: '1.0.0',
    permissions: ['storage'],
    host_permissions: ['http://127.0.0.1/*'],
    background: { service_worker: 'worker.js' },
    content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['content.js'], run_at: 'document_start' }]
  }, null, 2))
  // The page asks for the vault; the content script wakes the worker, like a
  // password manager filling a form.
  fs.writeFileSync(path.join(fixturePath, 'content.js'), "window.addEventListener('vast-read-vault', () => { chrome.runtime.sendMessage('read-vault', (value) => { document.documentElement.dataset.vault = JSON.stringify(value ?? { error: chrome.runtime.lastError?.message ?? 'no answer' }) }) })\n")
  // The vault is written once, on install, and only read afterwards.
  fs.writeFileSync(path.join(fixturePath, 'worker.js'), `
const openVault = () => new Promise((resolve, reject) => {
  const request = indexedDB.open('vault', 1)
  request.onupgradeneeded = () => request.result.createObjectStore('items')
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})
chrome.runtime.onInstalled.addListener(async () => {
  const db = await openVault()
  await new Promise((resolve) => { const tx = db.transaction('items', 'readwrite'); tx.objectStore('items').put('vault-secret', 'entry'); tx.oncomplete = resolve })
  await chrome.storage.local.set({ signedIn: 'yes' })
})
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message !== 'read-vault') return false
  self.readVault().then(respond, (error) => respond({ error: String(error) }))
  return true
})
self.readVault = async () => {
  const names = (await indexedDB.databases()).map((item) => item.name)
  if (!names.includes('vault')) return { idb: null, storage: (await chrome.storage.local.get('signedIn')).signedIn ?? null }
  const db = await openVault()
  const idb = await new Promise((resolve) => { const request = db.transaction('items').objectStore('items').get('entry'); request.onsuccess = () => resolve(request.result ?? null) })
  return { idb, storage: (await chrome.storage.local.get('signedIn')).signedIn ?? null }
}
`)
  const registry = path.join(userDataDir, 'Extensions')
  fs.mkdirSync(registry, { recursive: true })
  const now = Date.now()
  fs.writeFileSync(path.join(registry, 'registry.json'), `${JSON.stringify({
    schemaVersion: 1,
    extensions: [{ id: fixtureId, name: 'Vast Vault Fixture', version: '1.0.0', description: 'Browsing data e2e fixture.', path: fixturePath, enabled: true, source: 'unpacked', runtime: 'chrome', manifestVersion: 3, installedAt: now, updatedAt: now, allowFileAccess: false }]
  }, null, 2)}\n`)
}

function startServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    requests.push({ path: url.pathname, cookie: request.headers.cookie || '' })
    const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
    if (url.pathname === '/set') headers['Set-Cookie'] = `vast_bd=${cookieValue}; Max-Age=604800; Path=/; SameSite=Lax`
    response.writeHead(200, headers)
    const script = url.pathname === '/set'
      ? `localStorage.setItem('vast-bd', 'site-value'); const r = indexedDB.open('site-db', 1); r.onupgradeneeded = () => r.result.createObjectStore('s'); r.onsuccess = () => { const tx = r.result.transaction('s', 'readwrite'); tx.objectStore('s').put('site-idb', 'k'); tx.oncomplete = () => { document.title = 'stored' } }`
      : ''
    response.end(`<!doctype html><title>${url.pathname}</title><script>${script}</script><main>${url.pathname}</main>`)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

function seedProfile(template, origin) {
  const data = structuredClone(template)
  const now = Date.now()
  const workspace = data.workspaces.find((item) => !item.isPrivate) || data.workspaces[0]
  data.tabs = [{ id: 'bd-tab', workspaceId: workspace.id, title: 'Site', url: `${origin}/set`, displayUrl: '127.0.0.1/set', pinned: false, status: 'idle', lifecycle: 'active', progress: 0, canGoBack: false, canGoForward: false, zoom: 1, createdAt: now, lastAccessedAt: now }]
  workspace.activeTabId = 'bd-tab'
  data.activeWorkspaceId = workspace.id
  data.onboarding = { ...(data.onboarding || {}), completed: true }
  // Clear when Vast closes is on from the start; Delete browsing data (step 1) is independent of it.
  data.settings.privacy.clearOnExit = ['history', 'cookies', 'siteStorage', 'cache']
  data.history = [{ id: 'bd-history', title: 'Seeded', url: 'https://seeded.example/', visitCount: 4, lastVisitedAt: now - 60_000 }]
  fs.writeFileSync(path.join(userDataDir, 'vast-data.json'), JSON.stringify(data))
}

function launch(port) {
  const env = {
    ...process.env,
    VAST_TEST_USER_DATA_DIR: userDataDir,
    VAST_TEST_WINDOW_MODE: 'background',
    VAST_RELAY_ENABLED: '0',
    VAST_RELAY_TEST_OFFLINE: '1',
    VAST_UPDATE_ENABLED: '0',
    ...(packagedExecutable ? {} : { VAST_EXTENSION_COMPATIBILITY: '1', VAST_PATCHED_ELECTRON_COMPAT: '1', VAST_PATCHED_ELECTRON_DIST: patchedDist })
  }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(executable, [`--remote-debugging-port=${port}`, ...(packagedExecutable ? [] : [root])], { cwd: packagedExecutable ? path.dirname(executable) : root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const output = []
  child.stdout.on('data', (chunk) => output.push(String(chunk)))
  child.stderr.on('data', (chunk) => output.push(String(chunk)))
  return { child, output, port }
}

async function shellOf(run) {
  const target = await waitFor('the Vast window', async () => (await targets(run.port)).find((item) => item.type === 'page' && /index\.html/.test(item.url)), 60_000)
  const shell = await Cdp.connect(target.webSocketDebuggerUrl)
  await waitFor('the window API', () => shell.evaluate('Boolean(window.vast?.privacy?.deleteBrowsingData)'))
  return shell
}

async function guest(run, pathname) {
  // pathname: an exact path ('/set'), or an origin to match whatever page the tab shows.
  const matches = (url) => pathname.startsWith('http') ? url.startsWith(pathname) : url.endsWith(pathname)
  const target = await waitFor(`the tab at ${pathname}`, async () => (await targets(run.port)).find((item) => matches(item.url) && item.webSocketDebuggerUrl), 45_000)
  return Cdp.connect(target.webSocketDebuggerUrl)
}

async function vault(run) {
  const page = await guest(run, 'http://127.0.0.1:')
  try {
    return await waitFor('the extension vault', async () => {
      const value = await page.evaluate(`(async () => { delete document.documentElement.dataset.vault; window.dispatchEvent(new Event('vast-read-vault')); for (let i = 0; i < 40 && !document.documentElement.dataset.vault; i += 1) await new Promise((r) => setTimeout(r, 100)); return document.documentElement.dataset.vault ? JSON.parse(document.documentElement.dataset.vault) : null })()`)
      return value && !value.error ? value : null
    }, 20_000)
  } finally {
    page.close()
  }
}

async function siteState(page) {
  return page.evaluate(`(async () => ({ cookie: document.cookie, storage: localStorage.getItem('vast-bd'), idb: (await indexedDB.databases()).map((db) => db.name).includes('site-db') }))()`)
}

async function stop(run, shell, gracefully) {
  const exited = new Promise((resolve) => run.child.once('exit', (code) => resolve(code)))
  if (gracefully) await shell.evaluate('window.vast.app.window.close()').catch(() => undefined)
  shell.close()
  if (!gracefully) {
    try { execFileSync('taskkill', ['/pid', String(run.child.pid), '/t', '/f'], { stdio: 'ignore' }) } catch {}
  }
  const code = await Promise.race([exited, wait(30_000).then(() => 'timeout')])
  assert(code !== 'timeout', 'Vast did not exit')
  return code
}

async function storeSiteData(run, origin) {
  cookieValue = `v${Date.now().toString(36)}`
  const page = await guest(run, origin)
  await page.evaluate(`location.href = ${JSON.stringify(`${origin}/set?${cookieValue}`)}`).catch(() => undefined)
  page.close()
  const fresh = await guest(run, `/set?${cookieValue}`)
  await waitFor('the site data to be stored', async () => {
    const state = await siteState(fresh)
    return state.cookie.includes(`vast_bd=${cookieValue}`) && state.storage === 'site-value' && state.idb
  })
  fresh.close()
}

async function main() {
  const server = await startServer()
  const origin = `http://127.0.0.1:${server.address().port}`
  const port = 9300 + Math.floor(Math.random() * 400)
  const results = {}
  let run
  try {
    const template = (await import(pathToFileURL(path.join(root, 'src/shared/constants.ts')).href)).DEFAULT_DATA
    seedProfile(template, origin)
    writeFixture()

    // 1. Delete browsing data keeps extension data.
    run = launch(port)
    let shell = await shellOf(run)
    await storeSiteData(run, origin)
    const vaultBefore = await vault(run)
    assert(vaultBefore.idb === 'vault-secret' && vaultBefore.storage === 'yes', `The extension did not store its vault: ${JSON.stringify(vaultBefore)}`)
    const deletion = await shell.evaluate(`window.vast.privacy.deleteBrowsingData({ range: 'all', kinds: ['cookies', 'siteStorage', 'cache'] })`)
    assert(deletion?.ok, `Delete browsing data failed: ${JSON.stringify(deletion)}`)
    const page = await guest(run, origin)
    await page.evaluate(`location.href = ${JSON.stringify(`${origin}/read`)}`).catch(() => undefined)
    page.close()
    const reader = await guest(run, '/read')
    const afterDelete = await waitFor('the page after deletion', () => siteState(reader))
    reader.close()
    assert(afterDelete.cookie === '' && afterDelete.storage === null && afterDelete.idb === false, `Site data survived Delete browsing data: ${JSON.stringify(afterDelete)}`)
    assert(requests.filter((item) => item.path === '/read').at(-1).cookie === '', 'The site still received its cookie after Delete browsing data')
    const vaultAfterDelete = await vault(run)
    assert(vaultAfterDelete.idb === 'vault-secret' && vaultAfterDelete.storage === 'yes', `Delete browsing data removed extension data: ${JSON.stringify(vaultAfterDelete)}`)
    results.deleteBrowsingData = { site: afterDelete, extension: vaultAfterDelete }

    // 2. Clear when Vast closes (seeded on), normal exit.
    await storeSiteData(run, origin)
    const firstRequest = requests.length
    results.normalExitCode = await stop(run, shell, true)
    run = launch(port + 1)
    shell = await shellOf(run)
    const restored = await guest(run, origin)
    const afterExit = await siteState(restored)
    restored.close()
    const restartRequest = requests.slice(firstRequest).find((item) => item.path === '/set')
    assert(restartRequest && !restartRequest.cookie.includes('vast_bd='), `The site received its cookie after Clear when Vast closes: ${JSON.stringify(restartRequest)}`)
    const history = await shell.evaluate(`window.vast.storage.load().then((data) => data.history.map((entry) => entry.url))`)
    assert(!history.includes('https://seeded.example/'), `History survived Clear when Vast closes: ${JSON.stringify(history)}`)
    const vaultAfterExit = await vault(run)
    assert(vaultAfterExit.idb === 'vault-secret' && vaultAfterExit.storage === 'yes', `Clear when Vast closes removed extension data: ${JSON.stringify(vaultAfterExit)}`)
    results.clearOnExit = { firstRequestCookie: restartRequest.cookie, history, extension: vaultAfterExit, pageAfterRestart: afterExit }

    // 3. Killed process: the next start clears before the tab loads.
    await storeSiteData(run, origin)
    const killRequest = requests.length
    await stop(run, shell, false)
    run = launch(port + 2)
    shell = await shellOf(run)
    const reloaded = await guest(run, origin)
    reloaded.close()
    const crashRequest = requests.slice(killRequest).find((item) => item.path === '/set')
    assert(crashRequest && !crashRequest.cookie.includes('vast_bd='), `After a killed process the site received its cookie before clearing: ${JSON.stringify(crashRequest)}`)
    const vaultAfterCrash = await vault(run)
    assert(vaultAfterCrash.idb === 'vault-secret' && vaultAfterCrash.storage === 'yes', `Clearing after a crash removed extension data: ${JSON.stringify(vaultAfterCrash)}`)
    results.afterKill = { firstRequestCookie: crashRequest.cookie, extension: vaultAfterCrash }
    await stop(run, shell, true)
    run = undefined
    console.log(JSON.stringify({ ok: true, executable, ...results }, null, 2))
    fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5 })
  } catch (error) {
    if (run) {
      error.message += `\n--- output ---\n${run.output.join('').slice(-3000)}`
      try { execFileSync('taskkill', ['/pid', String(run.child.pid), '/t', '/f'], { stdio: 'ignore' }) } catch {}
    }
    throw error
  } finally {
    server.close()
  }
}

main().catch((error) => {
  console.error(`Browsing data e2e failed: ${error.stack || error.message}\nProfile kept at ${userDataDir}`)
  process.exitCode = 1
})
