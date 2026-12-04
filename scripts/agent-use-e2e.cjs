const assert = require('node:assert/strict')
const { execFile, spawn, spawnSync } = require('node:child_process')
const { once } = require('node:events')
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const http = require('node:http')
const { tmpdir } = require('node:os')
const { dirname, join, resolve } = require('node:path')
const { createInterface } = require('node:readline')
const { pathToFileURL } = require('node:url')
const { promisify } = require('node:util')

const execute = promisify(execFile)
const browser = resolve(process.argv[2] || '.vast-build/agent-alpha/win-unpacked/Vast.exe')
const agent = join(dirname(browser), 'resources', 'vast-agent', 'vast-agent.exe')
const profile = mkdtempSync(join(tmpdir(), 'vast-agent-e2e-'))
const downloads = join(profile, 'Downloads')
mkdirSync(downloads)
const wait = (ms) => new Promise((done) => setTimeout(done, ms))
const seen = []
let origin
let cross
let application
let ws
let testServer
let eventsProcess
let shuttingDown = false

function listen(handler) {
  const server = http.createServer(handler)
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done(server)))
}

async function eventually(fn, label, timeout = 20_000) {
  const until = Date.now() + timeout
  for (;;) {
    const result = await fn().catch(() => undefined)
    if (result) return result
    if (Date.now() > until) throw new Error('Timed out waiting for ' + label)
    await wait(100)
  }
}

async function browserTargets(debugPort) {
  const pages = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
  return pages.filter((item) => item.type === 'page' && item.url.includes('index.html'))
}

async function renderer(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await once(socket, 'open')
  let next = 0
  const pending = new Map()
  socket.addEventListener('message', (message) => {
    const result = JSON.parse(message.data)
    pending.get(result.id)?.(result)
  })
  const send = async (method, params) => await new Promise((done, reject) => {
    const id = ++next
    const timeout = setTimeout(() => {
      pending.delete(id)
      reject(new Error('The renderer did not respond'))
    }, 7500)
    pending.set(id, (reply) => {
      clearTimeout(timeout)
      pending.delete(id)
      if (reply.error || reply.result.exceptionDetails) reject(new Error(reply.error?.message || reply.result.exceptionDetails.text))
      else done(reply.result)
    })
    socket.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true })).result.value
  return { evaluate, send, socket }
}

async function cli(command, args = {}, token) {
  const env = { ...process.env }
  delete env.VAST_AGENT_TOKEN
  if (token) env.VAST_AGENT_TOKEN = token
  let stdout
  try {
    ({ stdout } = await execute(agent, ['--instance', String(application.pid), command, '--args', JSON.stringify(args)], {
      env, windowsHide: true, timeout: 75_000, maxBuffer: 8 * 1024 * 1024
    }))
  } catch (error) {
    if (!error.stdout) throw error
    stdout = error.stdout
  }
  return JSON.parse(stdout)
}

function ok(reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply.error))
  return reply.result
}

function code(reply, expected) {
  assert.equal(reply.ok, false, 'The operation unexpectedly succeeded')
  assert.equal(reply.error.code, expected)
}

async function requestSession(args) {
  const until = Date.now() + 3000
  for (;;) {
    const reply = await cli('session.start', args)
    if (reply.error?.code !== 'APPROVAL_BUSY' || Date.now() >= until) return reply
    await wait(100)
  }
}

async function main() {
  testServer = await listen((request, response) => {
    const pathname = new URL(request.url, 'http://fixture').pathname
    const signedIn = request.headers.cookie?.includes('vastFixture=authenticated') || pathname === '/signin'
    seen.push({ pathname, signedIn })
    if (pathname === '/signin') response.setHeader('Set-Cookie', 'vastFixture=authenticated; HttpOnly; SameSite=Lax; Path=/')
    if (pathname === '/frame') {
      response.setHeader('Content-Type', 'text/html')
      return response.end('<button id="frame-action" onclick="this.textContent=\'Frame clicked\'">Frame action</button>')
    }
    if (pathname === '/file') {
      response.setHeader('Content-Type', 'text/plain')
      response.setHeader('Content-Disposition', 'attachment; filename="vast-agent-fixture.txt"')
      return response.end('Vast Agent test file')
    }
    response.setHeader('Content-Type', 'text/html')
    response.end(`<!doctype html><meta charset="utf-8"><title>Vault fixture</title><h1>${signedIn ? 'Signed in to fixture' : 'Guest fixture'}</h1>
      <label>Project name <input id="project" autocomplete="off"></label>
      <button id="apply">Apply name</button><p id="result">No changes</p>
      <button id="replace">Replace action</button><button id="later">Add delayed item</button><div id="shadow"></div>
      <iframe src="${cross}/frame" title="Nested fixture"></iframe>
      <script>
        const shadow = document.querySelector('#shadow').attachShadow({mode:'open'});
        shadow.innerHTML = '<button id="shadow-button">Shadow action</button>';
        shadow.querySelector('button').onclick = () => { shadow.querySelector('button').textContent = 'Shadow clicked' };
        document.querySelector('#apply').onclick = () => {
          document.querySelector('#result').textContent = document.querySelector('#project').value;
          history.pushState({}, '', '/spa');
        };
        document.querySelector('#replace').onclick = () => {
          const button = document.querySelector('#apply');
          button.replaceWith(button.cloneNode(true));
        };
        document.querySelector('#later').onclick = () => setTimeout(() => {
          const item = document.createElement('p');
          item.id = 'delayed';
          item.textContent = 'Delayed item';
          document.body.append(item);
        }, 300);
      </script>`)
  })
  const port = testServer.address().port
  origin = `http://127.0.0.1:${port}`
  cross = `http://localhost:${port}`
  const { DEFAULT_DATA } = await import(pathToFileURL(resolve(__dirname, '../src/shared/constants.ts')).href)
  const seed = structuredClone(DEFAULT_DATA)
  seed.macros = [
    { id: 'fixture-macro', name: 'Navigate to fixture', url: origin + '/macro' },
    { id: 'outside-macro', name: 'Outside grant', url: 'https://example.invalid' }
  ].map(({ id, name, url }) => ({
    id, name, icon: 'Play', color: '#74e7ff', description: '', trigger: 'manual', enabled: true,
    createdAt: Date.now(), updatedAt: Date.now(), actions: [{ id: id + '-step', type: 'open-url-current', url }]
  }))
  writeFileSync(join(profile, 'vast-data.json'), JSON.stringify(seed))
  const debugReservation = await listen(() => {})
  const debugPort = debugReservation.address().port
  await new Promise((done) => debugReservation.close(done))
  const browserEnv = { ...process.env, VAST_TEST_USER_DATA_DIR: profile, VAST_TEST_DOWNLOAD_DIR: downloads, VAST_TEST_WINDOW_MODE: 'background', VAST_RELAY_TEST_OFFLINE: '1' }
  application = spawn(browser, [`--remote-debugging-port=${debugPort}`, '--remote-debugging-address=127.0.0.1', `--vast-performance-report=${join(profile, 'performance.json')}`], {
    env: browserEnv,
    stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true
  })
  let browserErrors = ''
  application.stderr.on('data', (data) => { browserErrors = (browserErrors + data).slice(-6000) })
  application.on('exit', (value) => { if (value && !shuttingDown) console.error('Early browser exit', value, browserErrors) })
  const primaryTarget = await eventually(async () => (await browserTargets(debugPort))[0], 'Vast renderer')
  const { evaluate, send, socket } = await renderer(primaryTarget)
  ws = socket
  const click = async (label, selector = 'button') => {
    const expression = `(() => {
      const target = [...document.querySelectorAll(${JSON.stringify(selector)})].find((item) =>
        item.getClientRects().length && (item.textContent.trim() === ${JSON.stringify(label)} || item.getAttribute('aria-label') === ${JSON.stringify(label)} || item.getAttribute('title') === ${JSON.stringify(label)}));
      if (!target) return false;
      target.click();
      return true;
    })()`
    await eventually(() => evaluate(expression), label)
  }
  const approve = async (title) => await eventually(() => evaluate(`(() => {
    const overlay = [...document.querySelectorAll('.vast-action-prompt-overlay')].find((item) => item.textContent.includes(${JSON.stringify(title)}));
    const button = overlay && [...overlay.querySelectorAll('button')].find((item) => item.textContent.trim() === 'Allow');
    if (!button) return false;
    button.click();
    return true;
  })()`), title)
  const guestReady = (url) => evaluate(`[...document.querySelectorAll('webview')].some((view) => {
    try { return view.getClientRects().length && view.getURL() === ${JSON.stringify(url)} && !view.isLoadingMainFrame() }
    catch { return false }
  })`)
  const navigate = async (url) => {
    await execute(browser, [url], { env: browserEnv, windowsHide: true, timeout: 10_000 })
    try {
      await eventually(() => guestReady(url), 'fixture page')
    } catch (error) {
      console.error('Fixture navigation state', await evaluate(`({
        text: document.body.innerText.slice(0, 900),
        views: [...document.querySelectorAll('webview')].map((view) => ({
          src: view.getAttribute('src'), width: view.getBoundingClientRect().width
        }))
      })`), seen)
      throw error
    }
  }
  const controls = 'button'
  assert.equal(ok(await cli('doctor')).available, false)
  await click('Use defaults')
  await click('Enter Vast')
  const openLabs = async () => {
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, code: 'KeyK', key: 'k', windowsVirtualKeyCode: 75, modifiers: 2 })
    }
    await eventually(() => evaluate(`(() => {
      const command = [...document.querySelectorAll('.command-palette-item')].find((item) => item.textContent.includes('Open settings'));
      if (!command) return false;
      command.click();
      return true;
    })()`), 'Open settings command')
    await click('Labs')
  }
  await openLabs()
  await click('Agentic Use', 'label.settings-feature')
  await eventually(() => evaluate("document.body.innerText.includes('including signed-in pages')"), 'activation disclaimer')
  await click('Cancel', '.vast-action-prompt-overlay button')
  await eventually(() => evaluate("!document.body.innerText.includes('including signed-in pages')"), 'dismissed activation disclaimer')
  assert.equal(ok(await cli('doctor')).available, false)
  await click('Agentic Use', 'label.settings-feature')
  await click('Enable Agentic Use', '.vast-action-prompt-overlay button')
  try {
    await eventually(async () => ok(await cli('doctor')).available, 'CLI discovery')
  } catch (error) {
    console.error('Activation state', await evaluate(`(async () => ({
      persisted: (await window.vast.storage.load()).settings.labs.agenticUse,
      prompt: document.querySelector('.vast-action-prompt-overlay')?.textContent,
      checkbox: [...document.querySelectorAll('label.settings-feature')].find((item) => item.textContent.trim() === 'Agentic Use')?.querySelector('input')?.checked
    }))()`), await cli('doctor'), browserErrors)
    throw error
  }
  await evaluate(`(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.getAttribute('aria-label') === 'Close settings');
    button?.click();
  })()`)
  code(await cli('tab.list'), 'AUTH_REQUIRED')

  const broadTitle = 'Allow this agent to control Vast?'
  const requesting = requestSession()
  await eventually(() => evaluate(`document.querySelector('dialog:modal')?.textContent.includes(${JSON.stringify(broadTitle)})`), broadTitle)
  assert.equal(await evaluate('document.activeElement?.textContent.trim()'), 'Deny')
  const approvalScreenshotPath = process.env.VAST_AGENT_APPROVAL_CAPTURE
  if (approvalScreenshotPath) {
    const screenshot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true })
    writeFileSync(approvalScreenshotPath, Buffer.from(screenshot.data, 'base64'))
  }
  await approve(broadTitle)
  const broad = ok(await requesting)
  const control = (name, args = {}) => cli(name, args, broad.token)
  let secondRenderer
  try {
    assert.equal(broad.mode, 'browser')
    assert.equal(broad.access, 'interact')
    assert.equal(broad.browser, true)
    assert.equal(broad.background, true)
    assert.equal(broad.origins, null)
    assert.deepEqual(ok(await control('tab.list')), [], 'The grant can start before any web tab is open')
    const currentWorkspace = ok(await control('workspace.list')).find(({ active }) => active)
    assert(currentWorkspace, 'The current workspace must be available with no web tabs')
    const firstTab = ok(await control('tab.open', { url: origin + '/signin' }))
    assert.equal(firstTab.workspace, currentWorkspace.id)
    ok(await control('page.wait', { tab: firstTab.id, selector: '#apply' }))
    assert.equal(ok(await control('page.evaluate', { tab: firstTab.id, expression: 'document.title' })).value, 'Vault fixture')
    ok(await control('tab.navigate', { tab: firstTab.id, url: cross + '/other-origin' }))
    ok(await control('page.wait', { tab: firstTab.id, selector: '#apply' }))
    assert(ok(await control('tab.list')).some(({ id, url }) => id === firstTab.id && url === cross + '/other-origin'))
    code(await control('tab.open', { url: 'file:///C:/test' }), 'ORIGIN_DENIED')
    const otherWorkspace = ok(await control('workspace.create', { name: 'Browser control test', url: origin + '/different-workspace' }))
    assert.notEqual(otherWorkspace.workspace, currentWorkspace.id)
    await eventually(async () => ok(await control('workspace.list')).some(({ id, active }) => id === otherWorkspace.workspace && active), 'second workspace is active')
    ok(await control('page.wait', { tab: otherWorkspace.id, selector: '#apply' }))
    ok(await control('page.wait', { tab: firstTab.id, selector: '#apply' }))
    ok(await control('workspace.switch', { workspace: currentWorkspace.id, window: currentWorkspace.window }))

    const otherWindow = ok(await control('window.open', { url: origin + '/different-window' }))
    ok(await control('page.wait', { tab: otherWindow.tab.id, selector: '#apply' }))
    const otherTarget = await eventually(async () =>
      (await browserTargets(debugPort)).find((target) => target.id !== primaryTarget.id), 'browser-wide second window')
    secondRenderer = await renderer(otherTarget)
    const anotherTab = ok(await control('tab.open', { window: otherWindow.window, url: origin + '/window-tab' }))
    assert.equal(anotherTab.window, otherWindow.window)
    ok(await control('page.wait', { tab: anotherTab.id, selector: '#apply' }))
    ok(await control('settings.update', { bookmarksBarVisible: true }))
    assert.equal(ok(await control('settings.get')).bookmarksBarVisible, true)
    ok(await control('settings.update', { bookmarksBarVisible: false }))
    assert.equal(await evaluate("Boolean(document.querySelector('dialog:modal .vast-action-prompt-overlay'))"), false)
    assert.equal(await secondRenderer.evaluate("Boolean(document.querySelector('dialog:modal .vast-action-prompt-overlay'))"), false)
    assert(ok(await control('tab.list')).some(({ window, id }) => window === otherWindow.window && id === anotherTab.id))
    const denyRequest = requestSession({ label: 'Second request test' })
    const broadPrompt = `Boolean(document.querySelector('dialog:modal .vast-action-prompt-overlay')?.textContent.includes(${JSON.stringify(broadTitle)}))`
    await eventually(async () => await evaluate(broadPrompt) || await secondRenderer.evaluate(broadPrompt), 'browser-wide approval with two windows open')
    const [inFirstWindow, inSecondWindow] = await Promise.all([evaluate(broadPrompt), secondRenderer.evaluate(broadPrompt)])
    assert.notEqual(inFirstWindow, inSecondWindow, 'Only one window displays the browser-wide approval')
    const denyInWindow = inFirstWindow ? evaluate : secondRenderer.evaluate
    await denyInWindow(`[...document.querySelectorAll('dialog:modal .vast-action-prompt-overlay button')]
      .find((button) => button.textContent.trim() === 'Deny').click()`)
    code(await denyRequest, 'DENIED')
    ok(await control('tab.close', { tab: firstTab.id }))
    ok(await control('window.close', { window: otherWindow.window }))
    await eventually(async () => !ok(await control('window.list')).some(({ id }) => id === otherWindow.window), 'second window closed with no second approval')
  } finally {
    secondRenderer?.socket.close()
    ok(await control('session.stop'))
  }
  code(await control('tab.list'), 'AUTH_REQUIRED')
  console.log('PASS default browser-wide approval from an empty workspace, cross-origin navigation, two windows, native settings and revocation')
  if (process.env.VAST_AGENT_BROWSER_WIDE_TEST_ONLY === '1') return

  await navigate(origin + '/signin')
  const request = { origins: [origin, cross], mode: 'existing', access: 'interact', browser: true, background: true, label: 'Vast CLI fixture' }
  const approvalDialog = "document.querySelector('dialog:modal .vast-action-prompt-overlay')"
  const approvalVisible = (evaluateInWindow = evaluate) =>
    evaluateInWindow(`Boolean(${approvalDialog}?.textContent.includes('Allow an agent to use Vast?'))`)
  const approvalAttempt = requestSession(request)
  await eventually(() => approvalVisible(), 'agent approval before dismissal attempts')
  const clickedBackdrop = await evaluate(`(() => {
    const overlay = ${approvalDialog};
    const rect = overlay.getBoundingClientRect();
    const target = document.elementFromPoint(rect.left + 10, rect.top + rect.height / 2);
    if (!overlay.contains(target) || target.closest('.vast-modal-surface')) return false;
    target.click();
    return true;
  })()`)
  assert.equal(clickedBackdrop, true, 'Expected to click outside the approval panel')
  assert.equal(await approvalVisible(), true, 'Clicking outside must leave the approval open')
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape', bubbles: true, cancelable: true
  }))`)
  assert.equal(await approvalVisible(), true, 'Escape must leave the approval open')
  if (process.env.VAST_AGENT_APPROVAL_WAIT_TEST === '1') {
    await wait(61_000)
    assert.equal(await approvalVisible(), true, 'The approval must remain open after the former timeout')
    code(await cli('session.start', request), 'APPROVAL_BUSY')
    console.log('PASS agent approval still pending after the former 60-second timeout')
  }
  await click('Allow', 'dialog:modal .vast-action-prompt-overlay button')
  const grant = ok(await approvalAttempt)
  console.log('PASS agent approval requires an explicit response')

  if (process.env.VAST_AGENT_UI_CAPTURE) {
    await eventually(() => evaluate(`document.querySelector('[aria-label="Agentic Use sessions"]') && !document.querySelector('.vast-action-prompt-overlay')`), 'session controls')
    const screenshot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true })
    writeFileSync(process.env.VAST_AGENT_UI_CAPTURE, Buffer.from(screenshot.data, 'base64'))
  }
  const command = (name, args = {}) => cli(name, args, grant.token)
  const tab = grant.tabs[0]
  const snapshot = ok(await command('page.snapshot', { tab }))
  assert(snapshot.entries.some((entry) => entry.name === 'Signed in to fixture'), 'The shared tab must keep its authenticated session')
  const byName = (name) => {
    const entry = snapshot.entries.find((node) => node.name === name)
    assert(entry, `Missing semantic entry ${name}: ${JSON.stringify(snapshot.entries)}`)
    return entry.ref
  }
  const first = byName('Apply name')
  assert.equal(ok(await command('page.ax', { tab })).source, 'untrusted-web')
  const screenshot = ok(await command('page.screenshot', { tab }))
  assert.equal(screenshot.mime, 'image/png')
  assert.equal(Buffer.from(screenshot.data, 'base64').subarray(1, 4).toString('ascii'), 'PNG')
  const script = command('page.evaluate', { tab, expression: 'document.title' })
  await approve('Run JavaScript in this frame?')
  assert.equal(ok(await script).value, 'Vault fixture')
  const batch = ok(await command('batch', { actions: [
    { command: 'page.fill', args: { tab, ref: byName('Project name'), text: 'Name from CLI' } },
    { command: 'page.click', args: { tab, ref: first } },
    { command: 'page.click', args: { tab, ref: byName('Shadow action') } },
    { command: 'page.click', args: { tab, ref: byName('Frame action') } }
  ] }))
  assert.equal(batch.completed, true, JSON.stringify(batch.failure))
  const delta = ok(await command('page.snapshot', { tab, since: snapshot.revision }))
  assert.equal(delta.full, false)
  for (const name of ['Name from CLI', 'Shadow clicked', 'Frame clicked']) assert(delta.entries.some((item) => item.name === name), name)
  ok(await command('page.click', { tab, ref: byName('Replace action') }))
  code(await command('page.click', { tab, ref: first }), 'STALE_ELEMENT')
  code(await command('tab.navigate', { tab, url: 'https://example.invalid' }), 'ORIGIN_DENIED')
  code(await command('page.snapshot', { tab: 'unshared-tab' }), 'TAB_DENIED')
  console.log('PASS packaged CLI, explicit activation, signed-in session, AX, SPA, iframe, shadow DOM, deltas and scope checks')

  const background = ok(await command('tab.open', { url: origin + '/background', activate: false })).id
  const events = []
  eventsProcess = spawn(agent, ['--instance', String(application.pid), 'events'], {
    env: { ...process.env, VAST_AGENT_TOKEN: grant.token }, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
  })
  const stream = createInterface({ input: eventsProcess.stdout })
  stream.on('line', (line) => events.push(JSON.parse(line)))
  await eventually(async () => events.some((item) => item.event?.type === 'session.status'), 'initial session event')
  const backgroundSnapshot = ok(await command('page.snapshot', { tab: background }))
  const delayButton = backgroundSnapshot.entries.find((item) => item.name === 'Add delayed item')
  assert(delayButton)
  const job = ok(await command('job.start', { actions: [
    { command: 'page.click', args: { tab: background, ref: delayButton.ref } },
    { command: 'page.wait', args: { tab: background, selector: '#delayed' } },
    { command: 'page.extract', args: { tab: background, kind: 'text', selector: 'h1' } }
  ] }))
  await eventually(async () => events.some((item) => item.event?.type === 'job.finished' && item.event.job === job.job), 'background job event')
  const finished = ok(await command('job.get', job))
  assert.equal(finished.state, 'completed', JSON.stringify(finished.result ?? finished.error))
  assert.equal(finished.result.results[2].value, 'Signed in to fixture')
  const cancelled = ok(await command('job.start', { actions: [{ command: 'page.wait', args: { tab, selector: '#never', timeout: 5000 } }] }))
  ok(await command('job.cancel', cancelled))
  await eventually(async () => events.some((item) => item.event?.type === 'job.finished' && item.event.job === cancelled.job), 'cancelled job event')
  assert.equal(ok(await command('job.get', cancelled)).state, 'cancelled')
  ok(await command('bookmark.add', { title: 'Vast Agent fixture', url: origin + '/bookmark' }))
  assert.equal(ok(await command('bookmark.list', { query: 'Vast Agent fixture' }))[0].url, origin + '/bookmark')
  assert(ok(await command('history.list')).some((item) => item.url.startsWith(origin)))
  assert.equal(typeof ok(await command('settings.get')).theme, 'string')
  const macros = ok(await command('automation.list'))
  assert(macros.some((macro) => macro.id === 'fixture-macro' && macro.compatible))
  code(await command('automation.run', { id: 'outside-macro', tab }), 'ORIGIN_DENIED')
  const downloading = command('page.download', { tab, url: origin + '/file' })
  await approve('Download a file?')
  ok(await downloading)
  await eventually(async () => ok(await command('download.list')).some((item) => item.filename === 'vast-agent-fixture.txt'), 'managed download')
  const macro = command('automation.run', { id: 'fixture-macro', tab })
  await approve('Run a Vast Automation?')
  ok(await macro)
  await eventually(() => guestReady(origin + '/macro'), 'Automation navigation')
  console.log('PASS hidden authenticated tab, jobs and events, bookmarks, history, downloads, scoped Automation and settings')

  const secondWindow = ok(await command('window.open', { url: origin + '/other-window' }))
  assert(ok(await command('window.list')).some((item) => item.id === secondWindow.window))
  const secondTab = secondWindow.tab.id
  const secondWorkspace = secondWindow.tab.workspace
  ok(await command('workspace.rename', { workspace: secondWorkspace, name: 'CLI temporary workspace' }))
  assert(ok(await command('workspace.list')).some((item) => item.id === secondWorkspace && item.name === 'CLI temporary workspace' && item.temporary))
  const secondPage = ok(await command('page.dom', { tab: secondTab, selector: 'h1' }))
  assert(secondPage.nodes.some((item) => item.name === 'Guest fixture'))
  ok(await command('tab.navigate', { tab: secondTab, url: origin + '/navigation' }))
  ok(await command('page.wait', { tab: secondTab, selector: '#apply' }))
  ok(await command('tab.back', { tab: secondTab }))
  await eventually(async () => ok(await command('tab.list')).some((item) => item.id === secondTab && item.url.endsWith('/other-window')), 'native back navigation')
  ok(await command('tab.close', { tab: background }))
  await eventually(async () => !ok(await command('tab.list')).some((item) => item.id === background), 'released closed tab')
  assert(ok(await command('audit.list')).some((item) => item.command === 'tab.back' && item.outcome === 'ok'))
  console.log('PASS second window, ephemeral workspace, tab lifecycle, native navigation and activity audit')

  await click('Pause', controls)
  code(await command('page.snapshot', { tab }), 'PAUSED')
  code(await command('job.get', job), 'PAUSED')
  await click('Resume', controls)
  ok(await command('page.snapshot', { tab }))
  await click('Stop agent', controls)
  code(await command('page.snapshot', { tab }), 'AUTH_REQUIRED')
  assert(events.some((item) => item.event?.type === 'session.revoked'))
  const otherTarget = await eventually(async () =>
    (await browserTargets(debugPort)).find((target) => target.id !== primaryTarget.id), 'second Vast renderer')
  const other = await renderer(otherTarget)
  let fresh
  try {
    const requestInBothWindows = async (action) => {
      const approval = requestSession({ ...request, mode: 'isolated', access: 'observe', browser: false })
      await eventually(async () => await approvalVisible() && await approvalVisible(other.evaluate), 'approval in both Vast windows')
      assert.equal(await other.evaluate(`(() => {
        const button = [...${approvalDialog}.querySelectorAll('button')]
          .find((item) => item.textContent.trim() === ${JSON.stringify(action)});
        button?.click();
        return Boolean(button);
      })()`), true)
      const result = await approval
      await eventually(async () => !(await approvalVisible()) && !(await approvalVisible(other.evaluate)), 'answered approval cleared from both windows')
      return result
    }
    code(await requestInBothWindows('Deny'), 'DENIED')
    fresh = ok(await requestInBothWindows('Allow'))
  } finally {
    other.socket.close()
  }
  console.log('PASS either Vast window can answer a pending approval')
  const freshTab = fresh.tabs[0]
  const freshSnapshot = ok(await cli('page.snapshot', { tab: freshTab }, fresh.token))
  assert(freshSnapshot.entries.some((item) => item.name === 'Guest fixture'))
  code(await cli('history.list', {}, fresh.token), 'CAPABILITY_DENIED')
  code(await cli('tab.navigate', { tab: freshTab, url: origin + '/outside-capability' }, fresh.token), 'CAPABILITY_DENIED')
  ok(await cli('session.stop', {}, fresh.token))
  await openLabs()
  await click('Agentic Use', 'label.settings-feature')
  await eventually(async () => !ok(await cli('doctor')).available, 'disabled transport')
  console.log('PASS pause, resume, human revocation, isolated workspace and native capability denial')
  assert(seen.some((item) => item.pathname === '/background' && item.signedIn))
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
}).finally(() => {
  shuttingDown = true
  ws?.close()
  eventsProcess?.kill()
  if (application?.pid && application.exitCode === null) {
    spawnSync('taskkill', ['/pid', String(application.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
  }
  testServer?.close()
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }) } catch { /* Windows may still be releasing file handles. */ }
})
