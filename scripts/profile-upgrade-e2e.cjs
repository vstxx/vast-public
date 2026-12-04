// Profile upgrade check: an older Vast writes a profile, the newer Vast opens it.
//
// The older version seeds a disposable profile with browser state (tabs,
// workspaces, bookmarks, history with visit counts, notes, Site Memory,
// settings), a cookie and site storage set by a real page, an installed
// extension and, where the old version still has website passwords, one saved
// password. It then closes normally. The newer version opens the same profile
// and must find all of it unchanged; it is then closed and opened once more to
// check that what the newer version wrote on its first start reads back too.
//
// Both runs use VAST_TEST_WINDOW_MODE=background, so the builds under test must
// include the internal test harness (VAST_INCLUDE_INTERNAL_TEST_HARNESS=1).
//
// Usage:
//   node scripts/profile-upgrade-e2e.cjs --from-app <dir> --from-electron <exe>
//                                        [--to-app <dir>] --to-electron <exe>
// Omit an --*-app option when its --*-electron is a packaged Vast executable.
const { spawn, execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const root = path.resolve(__dirname, '..')
const args = new Map()
for (let index = 2; index < process.argv.length; index += 2) args.set(process.argv[index].replace(/^--/, ''), process.argv[index + 1])
const from = { label: 'from', app: args.get('from-app') && path.resolve(args.get('from-app')), electron: args.get('from-electron') && path.resolve(args.get('from-electron')) }
const to = { label: 'to', app: args.has('to-app') ? path.resolve(args.get('to-app')) : (args.has('to-electron') ? undefined : root), electron: args.get('to-electron') && path.resolve(args.get('to-electron')) }
for (const side of [from, to]) {
  if (!side.electron || !fs.existsSync(side.electron)) throw new Error(`--${side.label}-electron must name an Electron or Vast executable`)
  if (side.app && !fs.existsSync(path.join(side.app, JSON.parse(fs.readFileSync(path.join(side.app, 'package.json'), 'utf8')).main))) throw new Error(`${side.app} has no build; run npm run build with VAST_INCLUDE_INTERNAL_TEST_HARNESS=1`)
}
const templateRoot = args.get('template-root') ? path.resolve(args.get('template-root')) : from.app
if (!templateRoot) throw new Error('A packaged --from-electron needs --template-root <source checkout of that version> for its default profile')

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vast-profile-upgrade-e2e-'))
const fixtureId = 'ighghepofocdonohadbmkbgmphppdagk'
const fixturePath = path.join(userDataDir, 'extension-fixture')
const cookieValue = `c${Date.now().toString(36)}`
const storageValue = `s${Date.now().toString(36)}`
const passwordInput = { url: 'https://accounts.upgrade.test/login', username: 'upgrade-check', password: 'Upgrade-check-password-1', note: 'profile upgrade e2e' }
const requests = []

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
const sha256 = (file) => fs.existsSync(file) ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null
const plain = (value) => JSON.parse(JSON.stringify(value))
// Every value the older version stored must read back the same; fields the
// newer version adds (new settings) are allowed. A value may only disappear
// when the newer version retired that setting (it is not in its defaults);
// those are reported by name.
const retired = []
function keeps(actual, expected, label, defaults) {
  if (actual === undefined && defaults === undefined) {
    retired.push(label)
    return
  }
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    assert(actual && typeof actual === 'object', `${label} is missing after the upgrade`)
    for (const [key, value] of Object.entries(expected)) keeps(actual[key], value, `${label}.${key}`, defaults?.[key])
    return
  }
  sameJson(actual, expected, label)
}
function firstDifference(actual, expected, at = '') {
  if (JSON.stringify(actual) === JSON.stringify(expected)) return null
  if (actual && expected && typeof actual === 'object' && typeof expected === 'object') {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      const found = firstDifference(actual[key], expected[key], `${at}${Array.isArray(expected) ? `[${key}]` : `.${key}`}`)
      if (found) return found
    }
  }
  return { at: at || '(value)', before: String(JSON.stringify(expected)).slice(0, 600), after: String(JSON.stringify(actual)).slice(0, 600) }
}
function sameJson(actual, expected, label) {
  const difference = firstDifference(actual, expected)
  assert(!difference, difference && `${label} changed after the upgrade at ${difference.at}\nbefore: ${difference.before}\nafter:  ${difference.after}`)
}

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

async function targets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`)
  return response.json()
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

function startServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    requests.push({ path: url.pathname, cookie: request.headers.cookie || '' })
    const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
    if (url.pathname === '/set') headers['Set-Cookie'] = `vast_upgrade=${cookieValue}; Max-Age=604800; Path=/; SameSite=Lax`
    response.writeHead(200, headers)
    const script = url.pathname === '/set' ? `localStorage.setItem('vast-upgrade', ${JSON.stringify(storageValue)})` : ''
    response.end(`<!doctype html><title>Upgrade ${url.pathname}</title><script>${script}</script><main>${url.pathname}</main>`)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

function launch(side, port) {
  const env = {
    ...process.env,
    VAST_TEST_USER_DATA_DIR: userDataDir,
    VAST_TEST_WINDOW_MODE: 'background',
    VAST_RELAY_ENABLED: '0',
    VAST_RELAY_TEST_OFFLINE: '1',
    VAST_UPDATE_ENABLED: '0',
    NODE_OPTIONS: '--trace-warnings',
    // Unpackaged builds load Chrome extensions only on a declared patched runtime.
    ...(side.app ? { VAST_EXTENSION_COMPATIBILITY: '1', VAST_PATCHED_ELECTRON_COMPAT: '1', VAST_PATCHED_ELECTRON_DIST: path.dirname(side.electron) } : {})
  }
  delete env.ELECTRON_RUN_AS_NODE
  const launchArgs = [`--remote-debugging-port=${port}`, ...(side.app ? [side.app] : [])]
  const child = spawn(side.electron, launchArgs, { cwd: side.app || path.dirname(side.electron), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const output = []
  child.stdout.on('data', (chunk) => output.push(String(chunk)))
  child.stderr.on('data', (chunk) => output.push(String(chunk)))
  return { child, output, port }
}

// Process warnings (with their stacks) from one run, for the summary.
function warnings(run) {
  const lines = run.output.join('').split(/\r?\n/)
  const found = []
  lines.forEach((line, index) => {
    if (/Warning:/.test(line)) found.push([line.trim(), ...lines.slice(index + 1, index + 14).filter((next) => /^\s+at /.test(next)).map((next) => next.trim())].join(' | '))
  })
  return found
}

async function connectShell(port) {
  const target = await waitFor('the Vast window', async () => (await targets(port)).find((item) => item.type === 'page' && /index\.html/.test(item.url)), 60_000)
  const shell = await Cdp.connect(target.webSocketDebuggerUrl)
  await waitFor('the window API', () => shell.evaluate('Boolean(window.vast?.storage?.load)'))
  return shell
}

async function guest(port, pathname) {
  const target = await waitFor(`a tab showing ${pathname}`, async () => (await targets(port)).find((item) => item.url.endsWith(pathname) && item.webSocketDebuggerUrl), 45_000)
  return Cdp.connect(target.webSocketDebuggerUrl)
}

async function closeGracefully(run, shell) {
  const exited = new Promise((resolve) => run.child.once('exit', (code) => resolve({ code })))
  await shell.evaluate('window.vast.app.window.close()').catch(() => undefined)
  shell.close()
  const outcome = await Promise.race([exited, wait(30_000).then(() => null)])
  if (outcome) return outcome
  try { execFileSync('taskkill', ['/pid', String(run.child.pid), '/t', '/f'], { stdio: 'ignore' }) } catch {}
  throw new Error(`Vast did not close within 30 s.\n${run.output.join('').slice(-2000)}`)
}

function seedProfile(template, origin) {
  const data = structuredClone(template)
  const now = Date.now()
  const workspace = data.workspaces.find((item) => !item.isPrivate) || data.workspaces[0]
  data.workspaces.push({ ...structuredClone(workspace), id: 'upgrade-ws-2', name: 'Upgrade Research', order: (workspace.order ?? 0) + 1, activeTabId: 'upgrade-tab-3', createdAt: now - 50_000, updatedAt: now - 50_000 })
  const tab = (id, workspaceId, url, active, pinned = false) => ({ id, workspaceId, title: `Upgrade ${id}`, url, displayUrl: url.replace(/^https?:\/\//, ''), pinned, status: 'idle', lifecycle: active ? 'active' : 'sleeping', progress: 0, canGoBack: false, canGoForward: false, zoom: 1, createdAt: now - 60_000, lastAccessedAt: active ? now : now - 30_000 })
  data.tabs = [
    tab('upgrade-tab-1', workspace.id, `${origin}/set`, true),
    tab('upgrade-tab-2', workspace.id, 'https://example.com/pinned', false, true),
    tab('upgrade-tab-3', 'upgrade-ws-2', 'https://example.org/research', false)
  ]
  workspace.activeTabId = 'upgrade-tab-1'
  data.activeWorkspaceId = workspace.id
  data.onboarding = { ...(data.onboarding || {}), completed: true, revision: data.onboarding?.revision ?? 1 }
  data.bookmarkFolders = [{ id: 'upgrade-folder', name: 'Upgrade folder', order: 0, createdAt: now - 90_000, updatedAt: now - 90_000 }]
  data.bookmarks = [
    { id: 'upgrade-bm-1', title: 'Example docs', url: 'https://example.com/docs', folderId: 'upgrade-folder', createdAt: now - 80_000, updatedAt: now - 80_000 },
    { id: 'upgrade-bm-2', title: 'Imported bookmark', url: 'https://example.net/', createdAt: now - 70_000, updatedAt: now - 70_000, importSource: { browser: 'chrome', profileId: 'Default', itemId: '42' } }
  ]
  data.history = [
    { id: 'upgrade-h-1', title: 'Frequent', url: 'https://frequent.example/', visitCount: 57, lastVisitedAt: now - 3_600_000 },
    { id: 'upgrade-h-2', title: 'Old import', url: 'https://old.example/', visitCount: 3, lastVisitedAt: now - 40 * 86_400_000 },
    { id: 'upgrade-h-3', title: 'Workspace page', url: 'https://example.org/research', visitCount: 9, lastVisitedAt: now - 120_000, workspaceId: 'upgrade-ws-2' }
  ]
  data.notes = [{ id: 'upgrade-note', title: 'Upgrade note', body: 'Kept across versions.', tags: ['upgrade'], url: 'https://example.com/docs', pinned: true, createdAt: now - 100_000, updatedAt: now - 100_000 }]
  data.siteMemory = [{ origin: 'https://example.com', hostname: 'example.com', title: 'Example', lastUrl: 'https://example.com/docs', zoom: 1.25, visitCount: 12, lastUsedAt: now - 5_000, updatedAt: now - 5_000 }]
  data.settings = { ...data.settings, openingAnimation: false, hibernateInactiveTabs: true }
  fs.writeFileSync(path.join(userDataDir, 'vast-data.json'), JSON.stringify(data))
}

function seedExtension() {
  fs.cpSync(path.join(root, 'tests/fixtures/extensions/content-script-basic'), fixturePath, { recursive: true })
  const directory = path.join(userDataDir, 'Extensions')
  const now = Date.now()
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, 'registry.json'), `${JSON.stringify({
    schemaVersion: 1,
    extensions: [{ id: fixtureId, name: 'Adblocker for Vast', version: '1.1.0', description: 'Profile upgrade fixture.', path: fixturePath, enabled: true, source: 'unpacked', runtime: 'chrome', manifestVersion: 2, installedAt: now, updatedAt: now, allowFileAccess: false }]
  }, null, 2)}\n`)
}

// What must survive: everything the person made or chose. Runtime fields that
// the browser rewrites on every start (tab status, lastAccessedAt) are left out.
function durable(data, testOrigin) {
  // Pages from the local test server are visited again on every start, which
  // is real browsing and adds history; only the seeded entries must be equal.
  const seeded = (entry) => !entry.url.startsWith(testOrigin)
  return plain({
    activeWorkspaceId: data.activeWorkspaceId,
    workspaces: data.workspaces.map(({ id, name, order, isPrivate, activeTabId }) => ({ id, name, order, isPrivate, activeTabId })),
    tabs: data.tabs.map(({ id, workspaceId, url, pinned, title }) => ({ id, workspaceId, url, pinned, title })),
    bookmarkFolders: data.bookmarkFolders,
    bookmarks: data.bookmarks,
    history: data.history.filter(seeded).map(({ id, url, title, visitCount, lastVisitedAt, workspaceId }) => ({ id, url, title, visitCount, lastVisitedAt, workspaceId })),
    notes: data.notes.map(({ id, title, body, tags, url, pinned, createdAt }) => ({ id, title, body, tags, url, pinned, createdAt })),
    siteMemory: data.siteMemory.filter((entry) => !testOrigin.startsWith(entry.origin)).map(({ origin, hostname, title, lastUrl, zoom, visitCount }) => ({ origin, hostname, title, lastUrl, zoom, visitCount })),
    onboarding: data.onboarding
  })
}

async function phaseFrom(origin, port) {
  const run = launch(from, port)
  try {
    const shell = await connectShell(port)
    const page = await guest(port, '/set')
    await waitFor('the page cookie and site storage', () => page.evaluate(`document.cookie.includes(${JSON.stringify(`vast_upgrade=${cookieValue}`)}) && localStorage.getItem('vast-upgrade') === ${JSON.stringify(storageValue)}`))
    // Leave the tab on a page that sets nothing, so the next version reads, not writes.
    await page.evaluate(`location.href = ${JSON.stringify(`${origin}/read`)}`).catch(() => undefined)
    page.close()
    await waitFor('the tab to save its new address', () => shell.evaluate(`window.vast.storage.load().then((data) => data.tabs.some((tab) => tab.url.endsWith('/read')))`))
    const extensions = await shell.evaluate('window.vast.extensions.list()')
    assert(extensions.extensions.some((item) => item.id === fixtureId), `The ${from.label} version did not load the extension fixture`)
    const hasWebsitePasswords = await shell.evaluate('typeof window.vast.passwords.add === "function"')
    if (hasWebsitePasswords) {
      const added = await shell.evaluate(`window.vast.passwords.add(${JSON.stringify(passwordInput)})`)
      assert(added?.ok, `Saving a website password in the ${from.label} version failed: ${JSON.stringify(added)}`)
    }
    const data = await shell.evaluate('window.vast.storage.load()')
    const exit = await closeGracefully(run, shell)
    return { data, extensionIds: extensions.extensions.map((item) => item.id).sort(), hasWebsitePasswords, exit, warnings: warnings(run), passwordsSha: sha256(path.join(userDataDir, 'passwords.json')) }
  } catch (error) {
    try { execFileSync('taskkill', ['/pid', String(run.child.pid), '/t', '/f'], { stdio: 'ignore' }) } catch {}
    error.message += `\n--- ${from.label} output ---\n${run.output.join('').slice(-3000)}`
    throw error
  }
}

async function phaseTo(before, origin, port, pass) {
  const run = launch(to, port)
  const firstRequest = requests.length
  try {
    const shell = await connectShell(port)
    const data = await waitFor('the profile', () => shell.evaluate('window.vast.storage.load()'))
    sameJson(durable(data, origin), durable(before.data, origin), `Browser state (start ${pass})`)
    const settingsAfter = plain(data.settings)
    keeps(settingsAfter, plain(before.data.settings), 'settings', before.newDefaults.settings)
    const clearOnExit = settingsAfter.privacy?.clearOnExit
    assert(Array.isArray(clearOnExit) && clearOnExit.length === 0, `Clear when Vast closes must start empty for a profile that never cleared on exit: ${JSON.stringify(clearOnExit)}`)

    const page = await guest(port, '/read')
    const site = await waitFor('the restored cookie and site storage', () => page.evaluate(`({ cookie: document.cookie, storage: localStorage.getItem('vast-upgrade') })`).then((value) => value.cookie ? value : null))
    page.close()
    assert(site.cookie.includes(`vast_upgrade=${cookieValue}`), `The cookie did not survive the upgrade: ${site.cookie}`)
    assert(site.storage === storageValue, `Site storage did not survive the upgrade: ${site.storage}`)
    const readRequest = requests.slice(firstRequest).find((item) => item.path === '/read')
    assert(readRequest?.cookie.includes(`vast_upgrade=${cookieValue}`), 'The restored tab did not send the saved cookie to the site')
    assert(!requests.slice(firstRequest).some((item) => item.path === '/set'), 'The restored tab reloaded the page that sets data, so the check would prove nothing')

    const extensions = await shell.evaluate('window.vast.extensions.list()')
    const record = extensions.extensions.find((item) => item.id === fixtureId)
    assert(record, 'The installed extension is missing after the upgrade')
    assert(record.enabled !== false, 'The installed extension was disabled by the upgrade')

    const passwords = await shell.evaluate('window.vast.passwords.state()')
    const legacy = passwords?.state?.legacyWebsitePasswords
    if (before.hasWebsitePasswords) {
      assert(legacy === 1, `The website password saved before the upgrade is not listed: ${JSON.stringify(passwords)}`)
      assert(sha256(path.join(userDataDir, 'passwords.json')) === before.passwordsSha, 'passwords.json was rewritten by the upgrade')
    }
    const exit = await closeGracefully(run, shell)
    return { exit, warnings: warnings(run), legacyWebsitePasswords: legacy }
  } catch (error) {
    try { execFileSync('taskkill', ['/pid', String(run.child.pid), '/t', '/f'], { stdio: 'ignore' }) } catch {}
    error.message += `\n--- ${to.label} output (start ${pass}) ---\n${run.output.join('').slice(-3000)}`
    throw error
  }
}

async function main() {
  const server = await startServer()
  const origin = `http://127.0.0.1:${server.address().port}`
  const port = 9400 + Math.floor(Math.random() * 400)
  try {
    const template = (await import(pathToFileURL(path.join(templateRoot, 'src/shared/constants.ts')).href)).DEFAULT_DATA
    seedProfile(template, origin)
    seedExtension()
    const before = await phaseFrom(origin, port)
    before.newDefaults = plain((await import(pathToFileURL(path.join(args.get('to-template-root') ? path.resolve(args.get('to-template-root')) : (to.app || root), 'src/shared/constants.ts')).href)).DEFAULT_DATA)
    const first = await phaseTo(before, origin, port + 1, 1)
    const second = await phaseTo(before, origin, port + 2, 2)
    console.log(JSON.stringify({
      ok: true,
      from: from.app || from.electron,
      to: to.app || to.electron,
      websitePasswordSaved: before.hasWebsitePasswords,
      retiredSettings: [...new Set(retired)],
      legacyWebsitePasswordsListed: first.legacyWebsitePasswords,
      exits: [before.exit, first.exit, second.exit],
      warnings: { from: before.warnings, toFirstStart: first.warnings, toSecondStart: second.warnings },
      checked: ['workspaces', 'tabs', 'bookmarks', 'bookmark folders', 'history visit counts and recency', 'notes', 'Site Memory', 'onboarding', 'every stored setting', 'clearOnExit default', 'cookie', 'localStorage', 'extension', 'website password file']
    }, null, 2))
    fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5 })
  } finally {
    server.close()
  }
}

main().catch((error) => {
  console.error(`Profile upgrade e2e failed: ${error.stack || error.message}\nProfile kept at ${userDataDir}`)
  process.exitCode = 1
})
