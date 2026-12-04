const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { connectRenderer, stopRun, waitFor } = require('./performance-suite.cjs')

const root = path.resolve(__dirname, '..')
const executable = path.resolve(process.env.VAST_E2E_EXECUTABLE || path.join(root, 'release/win-unpacked/Vast.exe'))
const requests = new Map()
const server = http.createServer((request, response) => {
  const { pathname } = new URL(request.url, 'http://127.0.0.1')
  requests.set(pathname, (requests.get(pathname) || 0) + 1)
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  if (pathname === '/pending') {
    // Keep the first document from reaching dom-ready until a newer URL wins.
    response.write('<!doctype html><title>Pending</title>')
    return
  }
  const redirect = { '/bookmark': '/feed', '/replacement': '/replacement-feed' }[pathname]
  response.end(redirect
    ? `<!doctype html><script>location.replace(${JSON.stringify(redirect)})</script>`
    : `<!doctype html><title>Feed ready</title><main>Feed ready</main>`)
})

const activeGuest = `[...document.querySelectorAll('webview.browser-webview')].find(view => view.getClientRects().length)`

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server.address().port
}

async function selectAddress(renderer, url) {
  const input = 'document.querySelector(\'input[placeholder="Search or enter address"]\')'
  await renderer.evaluate(`(() => {
    const input = ${input};
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(url)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await renderer.evaluate(`${input}.form.requestSubmit()`)
}

async function assertFeed(renderer, origin, entry, feed) {
  const url = origin + feed
  await waitFor(renderer, `(() => {
    const view = ${activeGuest};
    return view?.getURL() === ${JSON.stringify(url)} && !view.isLoading();
  })()`)
  assert.equal(await renderer.evaluate(`(${activeGuest}).executeJavaScript('document.querySelector("main").textContent')`), 'Feed ready')
  const navigations = await renderer.evaluate('window.bookmarkNavigations')
  assert.equal(navigations.filter(url => url === origin + entry).length, 1, `Navigation started again for ${entry}`)
  assert.equal(requests.get(entry), 1, `Requested ${entry} again after its replacement committed`)
  assert.equal(requests.get(feed), 1, `Requested ${feed} more than once`)
}

async function main() {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'vast-bookmark-navigation-'))
  let child
  let renderer
  let launchError
  try {
    const origin = `http://127.0.0.1:${await listen(server)}`
    const debugReservation = net.createServer()
    const port = await listen(debugReservation)
    await new Promise(resolve => debugReservation.close(resolve))

    const { DEFAULT_DATA } = await import(pathToFileURL(path.join(root, 'src/shared/constants.ts')).href)
    const data = structuredClone(DEFAULT_DATA)
    data.onboarding.completed = true
    data.settings.openingAnimation = false
    data.settings.layoutMode = 'horizontal'
    data.settings.bookmarksBarVisible = true
    data.settings.bookmarksBarOnlyOnNewTab = false
    data.bookmarks = ['/bookmark', '/pending'].map((entry, order) => ({
      id: entry, url: origin + entry, title: entry, order, createdAt: Date.now(), updatedAt: Date.now()
    }))
    await fs.writeFile(path.join(profile, 'vast-data.json'), JSON.stringify(data))
    const env = {
      ...process.env,
      VAST_TEST_USER_DATA_DIR: profile,
      VAST_TEST_WINDOW_MODE: 'background',
      VAST_UPDATE_ENABLED: '0',
      VAST_RELAY_ENABLED: '0'
    }
    delete env.ELECTRON_RUN_AS_NODE
    const args = [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1']
    if (path.basename(executable).replace(/\.exe$/i, '') === 'electron') args.push(root)
    child = spawn(executable, args, { cwd: root, env, windowsHide: true, stdio: 'ignore' })
    child.on('error', error => { launchError = error })
    renderer = await connectRenderer(port)

    const bookmark = entry => `document.querySelector('button[data-bookmark-item][title="${origin + entry}"]')`
    await waitFor(renderer, bookmark('/bookmark'))
    await renderer.evaluate(`(() => {
      window.bookmarkNavigations = [];
      const observed = new WeakSet();
      new MutationObserver(() => {
        for (const view of document.querySelectorAll('webview.browser-webview')) {
          if (observed.has(view)) continue;
          observed.add(view);
          view.addEventListener('did-start-navigation', event => {
            if (event.isMainFrame && !event.isInPlace) window.bookmarkNavigations.push(event.url);
          });
        }
      }).observe(document.body, { childList: true, subtree: true });
    })()`)

    await renderer.evaluate(`${bookmark('/bookmark')}.click()`)
    await assertFeed(renderer, origin, '/bookmark', '/feed')
    console.log('PASS bookmark navigation preserves an early site redirect without replaying the bookmark')

    await renderer.evaluate(`${bookmark('/pending')}.click()`)
    await waitFor(renderer, `window.bookmarkNavigations.includes(${JSON.stringify(origin + '/pending')})`)
    await selectAddress(renderer, origin + '/replacement')
    await assertFeed(renderer, origin, '/replacement', '/replacement-feed')
    console.log('PASS an address entered before dom-ready replaces the provisional load and preserves its own redirect')
  } catch (error) {
    throw launchError || error
  } finally {
    server.closeAllConnections()
    server.close()
    if (child?.pid) {
      if (renderer) await stopRun(child, renderer)
      else if (child.exitCode === null) child.kill()
    }
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
