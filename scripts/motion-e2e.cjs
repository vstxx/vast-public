// End-to-end checks for the motion system in the built app (out/), driven
// over CDP with isolated, seeded profiles: enter/exit lifecycle, interruption,
// notification stacks, focus and Escape, dropdown and context-menu placement,
// fast typing, tab FLIP and close withdrawal, sidebar/side panel page-resize
// discipline, Horizontal/Purist workspace menus, Off/Standard/Enhanced,
// reduced motion, legacy settings, and cleanup.
//
// Usage: npm run build, then node scripts/motion-e2e.cjs
const { spawn, execFileSync } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const root = path.resolve(__dirname, '..')
const electron = require('electron')
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const results = []
const assert = (condition, message) => { if (!condition) throw new Error(message) }
const pass = (name, detail = '') => { results.push(name); console.log(`PASS ${name}${detail ? `: ${detail}` : ''}`) }
const serverPort = 9970 + Math.floor(Math.random() * 20)

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.id = 1
    this.pending = new Map()
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      const entry = message.id && this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      if (message.error) entry.reject(new Error(message.error.message))
      else entry.resolve(message.result)
    })
  }

  static async connect(url) {
    const ws = new WebSocket(url)
    await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }) })
    const session = new Cdp(ws)
    await session.send('Runtime.enable')
    return session
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.id++
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => { if (this.pending.delete(id)) reject(new Error(`${method} timed out`)) }, 30_000)
    })
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    return result.result.value
  }

  async key(key, code, keyCode, modifiers = 0) {
    for (const type of ['rawKeyDown', 'keyUp']) await this.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers })
  }

  async click(expression, button = 'left', offset) {
    const point = await this.evaluate(`(() => { const e=${expression}; if(!e) throw new Error('Missing click target: ' + ${JSON.stringify(expression)}); e.scrollIntoView({ block: 'nearest' }); const r=e.getBoundingClientRect(); return ${offset ? `{x:r.x+${offset.x},y:r.y+${offset.y}}` : '{x:r.x+r.width/2,y:r.y+r.height/2}'} })()`)
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button, clickCount: 1 })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button, clickCount: 1 })
  }
}

const CTRL = 2
const palette = (cdp) => cdp.key('k', 'KeyK', 75, CTRL)
const escape = (cdp) => cdp.key('Escape', 'Escape', 27)

async function until(cdp, expression, label = expression, timeout = 10_000) {
  const end = Date.now() + timeout
  let last
  while (Date.now() < end) {
    // Elements are reported as true: CDP cannot return DOM nodes by value.
    try { last = await cdp.evaluate(`(() => { const value = (${expression}); return value instanceof Node ? true : value })()`); if (last) return last } catch (error) { last = error.message }
    await wait(25)
  }
  throw new Error(`Timed out: ${label} (${JSON.stringify(last)})`)
}

// Running motion and leftovers anywhere in the renderer.
const RUNNING = `document.getAnimations().filter((a) => a.playState === 'running').length`
const LEFTOVERS = `({ animations: document.getAnimations().length, exiting: document.querySelectorAll('[data-motion-exiting]').length, ghosts: document.querySelectorAll('[data-tab-ghost]').length })`
async function settled(cdp, label) {
  await until(cdp, `(() => { const l = ${LEFTOVERS}; return l.animations === 0 && l.exiting === 0 && l.ghosts === 0 })()`, `${label}: motion settles with no leftovers`, 3000)
}

async function compactPuristViewport(cdp) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 620, height: 420, deviceScaleFactor: 1, mobile: false })
  await until(cdp, `innerWidth === 620 && innerHeight === 420`, 'compact viewport')
}

async function addressSuggestionsSuite(cdp, layout, theme, appearanceCases, verifyBackdrop = false) {
  if (layout === 'purist' && await cdp.evaluate(`Boolean(document.querySelector('.topbar-island.is-collapsed'))`)) {
    await cdp.click(`document.querySelector('.topbar-island-compact')`)
  } else {
    await cdp.click(`document.querySelector('.address-bar-input')`)
  }
  await until(cdp, `document.activeElement?.matches('.address-bar-input')`, `${layout}: address is focused`)
  const addressSettled = `[...document.querySelectorAll('.topbar-island, .address-bar-form, .vast-top-address, [data-address-suggestions]')].every(element => element.getAnimations().length === 0)`
  await until(cdp, addressSettled, `${layout}: address focus settles`)
  const geometry = `(() => {
    const input = document.querySelector('.address-bar-input');
    const bar = input.closest('.vast-top-address');
    const menu = document.querySelector('[data-address-suggestions]');
    const field = input.getBoundingClientRect();
    const edge = bar.getBoundingClientRect();
    const results = menu?.getBoundingClientRect();
    return {
      input: [field.x, field.y, field.height],
      toolbar: bar.closest('.address-bar-row').getBoundingClientRect().height,
      edge: [edge.left, edge.top, edge.right, edge.bottom],
      radius: parseFloat(getComputedStyle(bar).borderTopLeftRadius),
      results: results ? [results.left, results.top, results.right, results.bottom] : null,
      hasHistory: Boolean(menu?.textContent.includes('History')),
      hitTest: results ? menu.contains(document.elementFromPoint(results.left + 20, results.bottom - 12)) : false,
    };
  })()`
  const closed = await cdp.evaluate(geometry)
  await cdp.send('Input.insertText', { text: 'motion history' })
  await until(cdp, `document.querySelector('[data-address-suggestions]')`, `${layout}: suggestions open`)
  await until(cdp, addressSettled, `${layout}: suggestions settle`)
  const open = await cdp.evaluate(geometry)
  assert(open.hasHistory, `${layout}: history is shown`)
  assert(Math.abs(open.results[1] - closed.edge[3]) <= 1, `${layout}: suggestions attach to the address field (${JSON.stringify({ closed, open })})`)
  assert(open.edge[3] - open.results[3] === 1 && open.results[0] - open.edge[0] === 1 && open.edge[2] - open.results[2] === 1, `${layout}: one border encloses the suggestions`)
  assert(JSON.stringify(open.input) === JSON.stringify(closed.input) && open.toolbar === closed.toolbar, `${layout}: expanding suggestions keeps the input and toolbar stationary`)
  assert(open.hitTest, `${layout}: visible suggestions receive pointer input`)
  assert(open.radius === closed.radius && open.radius <= (closed.edge[3] - closed.edge[1]) / 2, `${layout}: opening results keeps the address field's corner shape`)

  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] })
  await until(cdp, addressSettled, `${layout}: reduced-transparency paint settles`)
  const reduced = await cdp.evaluate(`(() => {
    const style = getComputedStyle(document.querySelector('.vast-top-address'));
    const canvas = document.createElement('canvas').getContext('2d');
    canvas.fillStyle = style.backgroundColor;
    canvas.fillRect(0, 0, 1, 1);
    return { reduced: matchMedia('(prefers-reduced-transparency: reduce)').matches, alpha: canvas.getImageData(0, 0, 1, 1).data[3], filter: style.backdropFilter };
  })()`)
  assert(reduced.reduced && reduced.alpha === 255 && reduced.filter === 'none', `${layout}: reduced transparency makes the surface solid and disables Frost (${JSON.stringify(reduced)})`)
  await cdp.send('Emulation.setEmulatedMedia', { features: [] })
  await until(cdp, addressSettled, `${layout}: default transparency settles`)
  const paint = await cdp.evaluate(`(() => {
    const shell = document.querySelector('.app-shell');
    const bar = document.querySelector('.vast-top-address');
    const menu = bar.querySelector('[data-address-suggestions]');
    const row = menu.lastElementChild;
    const originalStyle = shell.getAttribute('style');
    const canvas = document.createElement('canvas').getContext('2d');
    const sample = () => {
      const style = getComputedStyle(bar);
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = style.backgroundColor;
      canvas.fillRect(0, 0, 1, 1);
      return { color: [...canvas.getImageData(0, 0, 1, 1).data], filter: style.backdropFilter };
    };
    bar.style.transition = 'none';
    const samples = { defaults: sample() };
    for (const [key, variables] of Object.entries(${JSON.stringify(appearanceCases)})) {
      for (const [name, value] of Object.entries(variables)) shell.style.setProperty(name, value);
      samples[key] = sample();
      shell.setAttribute('style', originalStyle);
    }
    for (const [name, value] of Object.entries(${JSON.stringify(appearanceCases.frosted)})) shell.style.setProperty(name, value);
    const wasLowEffects = shell.classList.contains('low-effects');
    shell.classList.add('low-effects');
    samples.lowEffects = sample();
    shell.classList.toggle('low-effects', wasLowEffects);
    shell.setAttribute('style', originalStyle);
    const radii = [6, 26, 36].map(value => {
      shell.style.setProperty('--vast-radius-base', value + 'px');
      const outer = parseFloat(getComputedStyle(bar).borderBottomLeftRadius);
      const inner = parseFloat(getComputedStyle(row).borderBottomLeftRadius);
      const menuStyle = getComputedStyle(menu);
      const inset = parseFloat(menuStyle.paddingLeft) + parseFloat(getComputedStyle(bar).borderLeftWidth);
      return { outer, inner, inset, bottom: parseFloat(menuStyle.paddingBottom) };
    });
    shell.setAttribute('style', originalStyle);
    bar.style.removeProperty('transition');
    return { samples, radii };
  })()`)
  const { defaults, opaque, tinted, clear, frosted, backgroundBlur, lowEffects } = paint.samples
  const neutral = { dark: [11, 11, 11, 255], dim: [36, 36, 36, 255], light: [248, 250, 252, 255] }[theme]
  assert(defaults.color[3] === 228, `${layout}: the default Transparency reaches the open surface (${JSON.stringify(defaults)})`)
  assert(opaque.color.every((channel, index) => channel === neutral[index]) && opaque.filter === 'none', `${theme}: Transparency 0 keeps the themed surface opaque and skips Frost (${JSON.stringify(opaque)})`)
  assert(tinted.color[2] - tinted.color[0] > 10 && tinted.color[3] === 255, `${theme}: the blue surface tint still applies`)
  assert(clear.color[3] === 77 && clear.filter === 'none', `${layout}: Transparency 100 and Frost 0 produce a clear surface (${JSON.stringify(clear)})`)
  assert(frosted.color[3] === clear.color[3] && frosted.filter === 'blur(20px) saturate(1.45)', `${layout}: Frost and Saturation reach the translucent surface (${JSON.stringify(frosted)})`)
  assert(backgroundBlur.filter === frosted.filter, `${layout}: Background blur stays independent of Frost`)
  assert(lowEffects.color[3] === clear.color[3] && lowEffects.filter === 'none', `${layout}: low effects retain Transparency and skip Frost (${JSON.stringify(lowEffects)})`)
  assert(paint.radii[0].outer < paint.radii[1].outer && paint.radii[1].outer <= paint.radii[2].outer, `${layout}: the panel responds to Corner radius`)
  for (const { outer, inner, inset, bottom } of paint.radii) {
    assert(inner > 0 && Math.abs(outer - inner - inset) < 0.1 && Math.abs(bottom - inset + 1) < 0.1, `${layout}: the last row follows the panel corners at every radius (${JSON.stringify(paint.radii)})`)
  }
  if (verifyBackdrop) await addressBackdropSuite(cdp, layout, appearanceCases)
  if (layout === 'purist') {
    const colors = await cdp.evaluate(`(() => {
      const title = document.querySelector('[data-address-suggestions] button .truncate');
      const style = getComputedStyle(title);
      const expected = document.createElement('span');
      expected.style.color = style.getPropertyValue('--vast-text');
      return [style.color, expected.style.color];
    })()`)
    assert(colors[0] === colors[1], 'suggestion titles use the active light theme foreground')
    await cdp.key('ArrowUp', 'ArrowUp', 38)
    await until(cdp, `(() => {
      const menu = document.querySelector('[data-address-suggestions]');
      const last = menu.lastElementChild;
      return menu.scrollTop > 0 && last.getBoundingClientRect().bottom <= menu.getBoundingClientRect().bottom;
    })()`, 'the keyboard selection brings the last result into view')
    await cdp.send('Input.insertText', { text: ' ' })
    await until(cdp, `document.querySelector('[data-address-suggestions]')?.scrollTop === 0`, 'editing returns to the first result')
  }
  await escape(cdp)
  await until(cdp, `!document.querySelector('[data-address-suggestions]')`, `${layout}: Escape closes suggestions`)
  pass(`${layout} address suggestions`, `${theme} surface follows Transparency, Frost, Saturation, tint and radius; results stay attached`)
}

async function addressBackdropSuite(cdp, layout, appearanceCases) {
  // Sample over the real guest page, below the toolbar and away from result text.
  const strip = await cdp.evaluate(`(() => {
    const list = document.querySelector('[data-address-suggestions]').getBoundingClientRect();
    const guest = document.querySelector('webview.browser-webview').getBoundingClientRect();
    const island = document.querySelector('.topbar-island')?.getBoundingClientRect();
    const y = Math.round(Math.max(list.top, guest.top, island?.bottom ?? 0) + 55);
    return { x: Math.round(list.left + list.width / 2), y, width: 64 };
  })()`)
  const originalStyle = await cdp.evaluate(`document.querySelector('.app-shell').getAttribute('style')`)
  const contrast = async (variables) => {
    await cdp.evaluate(`(() => {
      const shell = document.querySelector('.app-shell');
      for (const [name, value] of Object.entries(${JSON.stringify(variables)})) shell.style.setProperty(name, value);
    })()`)
    await until(cdp, `document.querySelector('.vast-top-address').getAnimations().length === 0`, 'address backdrop settles')
    const capture = await cdp.send('Page.captureScreenshot')
    return cdp.evaluate(`(async () => {
      const image = new Image();
      image.src = 'data:image/png;base64,${capture.data}';
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const scale = image.width / innerWidth;
      const rgba = context.getImageData(Math.round(${strip.x} * scale), Math.round(${strip.y} * scale), Math.round(${strip.width} * scale), 1).data;
      const brightness = Array.from(rgba).filter((_, i) => i % 4 === 0);
      return Math.max(...brightness) - Math.min(...brightness);
    })()`)
  }
  const opaque = await contrast(appearanceCases.opaque)
  const clear = await contrast(appearanceCases.clear)
  const frosted = await contrast(appearanceCases.frosted)
  await cdp.evaluate(`document.querySelector('.app-shell').setAttribute('style', ${JSON.stringify(originalStyle)})`)
  assert(clear > opaque + 35 && frosted < clear / 2, `${layout}: rendered page stripes show through and soften with Frost (${JSON.stringify({ opaque, clear, frosted })})`)
}

function seed(template, { layout = 'vertical', theme = 'dark', animations = true, motionLevel, tabs = 12, sidePanelMode = 'docked', isolatedWorkspace = false } = {}) {
  const data = structuredClone(template)
  const workspace = data.workspaces.find((item) => !item.isPrivate) || data.workspaces[0]
  const now = Date.now()
  data.onboarding = { completed: true, revision: 1 }
  data.settings.openingAnimation = false
  data.settings.hibernateInactiveTabs = true
  data.settings.advanced.confirmBeforeClosingManyTabs = false
  data.settings.advanced.experimentalFeatures = layout === 'purist'
  data.settings.layoutMode = layout
  data.settings.theme = theme
  data.settings.animations = animations
  data.settings.sidePanel.mode = sidePanelMode
  if (motionLevel) data.settings.motionLevel = motionLevel
  else delete data.settings.motionLevel
  data.tabGroups = [{ id: 'g1', workspaceId: workspace.id, name: 'Research', color: '#74e7ff', collapsed: false, order: 0 }]
  data.tabs = Array.from({ length: tabs }, (_, index) => ({
    id: `t${index}`, workspaceId: workspace.id, title: `Motion Tab ${index}`,
    url: `http://127.0.0.1:${serverPort}/page/${index}`, displayUrl: `127.0.0.1:${serverPort}/page/${index}`,
    pinned: false, groupId: index >= 6 && index < 9 ? 'g1' : undefined, status: 'idle', lifecycle: index === 0 ? 'active' : 'sleeping',
    progress: 0, canGoBack: false, canGoForward: false, zoom: 1, createdAt: now - tabs + index, lastAccessedAt: index === 0 ? now : now - index * 1000
  }))
  workspace.activeTabId = 't0'
  data.activeWorkspaceId = workspace.id
  if (isolatedWorkspace) {
    data.workspaces.push({
      id: 'workspace-incognito', name: 'Incognito', color: '#999999', icon: 'Shield', order: 1,
      isPrivate: true, createdAt: now, updatedAt: now
    })
  }
  data.history = Array.from({ length: 60 }, (_, index) => ({ id: `h${index}`, title: `Motion history ${index}`, url: `http://127.0.0.1:${serverPort}/history/${index}`, visitCount: 1, lastVisitedAt: now - index * 60_000 }))
  return data
}

async function withApp(template, options, body) {
  const profile = fs.mkdtempSync(path.join(tmpdir(), 'vast-motion-e2e-'))
  fs.writeFileSync(path.join(profile, 'vast-data.json'), JSON.stringify(seed(template, options)))
  const port = 9300 + Math.floor(Math.random() * 400)
  const env = { ...process.env, VAST_TEST_USER_DATA_DIR: profile, VAST_RELAY_TEST_OFFLINE: '1', VAST_UPDATE_ENABLED: '0' }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(electron, [root, `--remote-debugging-port=${port}`, '--window-size=1500,950'], { env, stdio: 'ignore' })
  let cdp
  try {
    for (let attempt = 0; attempt < 400 && !cdp; attempt += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
        const target = list.find((item) => item.type === 'page' && item.url.includes('index.html'))
        if (target) cdp = await Cdp.connect(target.webSocketDebuggerUrl)
      } catch {}
      if (!cdp) await wait(50)
    }
    assert(cdp, 'renderer did not start')
    if (options.reducedMotion) await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await until(cdp, `Boolean(document.querySelector('.app-shell') && document.querySelector('[data-tab-motion-id]'))`, 'app shell', 30_000)
    await until(cdp, `[...document.querySelectorAll('webview')].some((v) => v.getBoundingClientRect().width > 0 && !v.isLoading())`, 'active page', 30_000)
    await wait(600)
    await body(cdp)
  } finally {
    if (cdp) await cdp.evaluate('window.vast.app.window.close()').catch(() => undefined)
    await new Promise((resolve) => { const timer = setTimeout(resolve, 8000); child.once('exit', () => { clearTimeout(timer); resolve() }) })
    try { execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' }) } catch {}
    await wait(800)
    fs.rmSync(profile, { recursive: true, force: true })
  }
}

// Counts guest page resizes (one per layout change is the budget).
const WATCH_RESIZES = `(() => { const v = [...document.querySelectorAll('webview')].find((x) => x.getBoundingClientRect().width > 0); window.__resizes = 0; let last = v.clientWidth + 'x' + v.clientHeight; window.__resizeObserver?.disconnect(); window.__resizeObserver = new ResizeObserver(() => { const now = v.clientWidth + 'x' + v.clientHeight; if (now !== last) { last = now; window.__resizes += 1 } }); window.__resizeObserver.observe(v) })()`

async function standardSuite(cdp) {
  assert(await cdp.evaluate(`document.documentElement.dataset.vastMotion`) === 'standard', 'legacy settings without motionLevel resolve to Standard')
  pass('legacy settings', 'a profile saved before motionLevel existed runs Standard motion')

  // Enter/exit lifecycle: logical close is immediate, the DOM leaves after its exit.
  await palette(cdp)
  await until(cdp, `document.activeElement?.closest('.command-palette-shell')`, 'palette input focused on open')
  const entering = await cdp.evaluate(`document.querySelector('.command-palette-panel').getAnimations().length`)
  assert(entering === 1, `palette panel has exactly one entrance animation (${entering})`)
  await settled(cdp, 'palette open')
  await escape(cdp)
  const exiting = await cdp.evaluate(`({ attr: document.querySelector('.command-palette-panel')?.hasAttribute('data-motion-exiting'), inert: document.querySelector('.command-palette-panel')?.inert, focusInside: Boolean(document.activeElement?.closest('.command-palette-shell')) })`)
  assert(exiting.attr && exiting.inert && !exiting.focusInside, `exiting palette is inert and holds no focus ${JSON.stringify(exiting)}`)
  await until(cdp, `!document.querySelector('.command-palette-shell')`, 'palette removed after exit', 1000)
  await settled(cdp, 'palette closed')
  pass('enter/exit lifecycle', 'focus on first frame, inert during exit, removed after, no leftovers')

  // Rapid alternating input resolves to the latest request.
  for (let index = 0; index < 11; index += 1) { await palette(cdp); await wait(15) }
  await wait(600)
  const rapid = await cdp.evaluate(`({ shells: document.querySelectorAll('.command-palette-shell').length, exiting: document.querySelectorAll('.command-palette-shell [data-motion-exiting], .command-palette-shell[data-motion-exiting]').length, running: ${RUNNING} })`)
  assert(rapid.shells === 1 && rapid.exiting === 0 && rapid.running === 0, `11 toggles end open and settled ${JSON.stringify(rapid)}`)
  // Reopened mid-exit, the palette must still own the keyboard: Escape closes it.
  assert(await cdp.evaluate(`Boolean(document.activeElement?.closest('.command-palette-shell'))`), 'reopened palette has focus')
  await escape(cdp)
  await until(cdp, `!document.querySelector('.command-palette-shell')`, 'Escape closes the reopened palette', 1000)
  await palette(cdp)
  await until(cdp, `document.activeElement?.closest('.command-palette-shell')`, 'palette reopened')
  for (let index = 0; index < 6; index += 1) { await palette(cdp); await wait(10) }
  await wait(600)
  assert(await cdp.evaluate(`document.querySelectorAll('.command-palette-shell').length`) === 1, '6 more toggles (even) keep it open')
  await palette(cdp)
  await until(cdp, `!document.querySelector('.command-palette-shell')`, 'final toggle closes', 1500)
  await settled(cdp, 'rapid toggling')
  pass('rapid interruption', '17 alternating toggles always end in the last requested state, no stacked animations')

  // Multiple notifications: enter, withdraw in place, the rest reposition.
  await cdp.evaluate(`for (const id of ['n1', 'n2', 'n3']) window.dispatchEvent(new CustomEvent('vast:toast', { detail: { id, title: 'Motion ' + id, message: 'Stack check', tone: 'info' } }))`)
  await until(cdp, `document.querySelectorAll('.vast-toast').length === 3`, 'three toasts')
  const toastsEntering = await cdp.evaluate(`[...document.querySelectorAll('.vast-toast')].filter((e) => e.getAnimations().length > 0).length`)
  await settled(cdp, 'toasts entered')
  await cdp.click(`[...document.querySelectorAll('.vast-toast')][0].querySelector('button[aria-label="Dismiss notification"]')`)
  await until(cdp, `document.querySelectorAll('.vast-toast:not([data-motion-exiting])').length === 2`, 'dismissed toast is exiting')
  await until(cdp, `document.querySelectorAll('.vast-toast').length === 2 && [...document.querySelectorAll('.vast-toast')].some((e) => e.getAnimations().length > 0)`, 'remaining toasts slide up', 1500)
  await cdp.evaluate(`window.dispatchEvent(new CustomEvent('vast:toast', { detail: { id: 'n-error', title: 'Security', message: 'Shown at once', tone: 'error' } }))`)
  await until(cdp, `[...document.querySelectorAll('.vast-toast')].some((e) => e.textContent.includes('Security'))`, 'error toast')
  const errorAnimated = await cdp.evaluate(`[...document.querySelectorAll('.vast-toast')].find((e) => e.textContent.includes('Security')).getAnimations().length`)
  assert(toastsEntering === 3 && errorAnimated === 0, `info toasts enter (${toastsEntering}); critical toast appears immediately (${errorAnimated})`)
  const toastHeights = await cdp.evaluate(`[...document.querySelectorAll('.vast-toast:not([data-motion-exiting])')].map((e) => Math.round(e.getBoundingClientRect().height))`)
  assert(toastHeights.every((height) => height <= 60), `title + one-line notifications stay compact (${toastHeights.join(', ')}px)`)
  // Clicking the card itself, not the X, dismisses it.
  await settled(cdp, 'stack repositioned')
  await cdp.click(`[...document.querySelectorAll('.vast-toast')].find((e) => e.textContent.includes('Security')).querySelector('.vast-notification-title')`)
  await until(cdp, `![...document.querySelectorAll('.vast-toast:not([data-motion-exiting])')].some((e) => e.textContent.includes('Security'))`, 'clicked toast dismisses')
  await cdp.evaluate(`for (const button of document.querySelectorAll('.vast-toast:not([data-motion-exiting]) button[aria-label="Dismiss notification"]')) button.click()`)
  await until(cdp, `!document.querySelector('.vast-notification-stack')`, 'stack empties', 2000)
  await settled(cdp, 'notifications')
  pass('notification stack', 'compact cards; three enter, one withdraws, the rest reposition, critical appears immediately, a click on the card dismisses it')

  // Focus restoration and Escape for a modal.
  await cdp.evaluate(`document.querySelector('button[title="New workspace"]').focus()`)
  await cdp.click(`document.querySelector('button[title="New workspace"]')`)
  await until(cdp, `document.activeElement?.closest('[role="dialog"]')`, 'prompt focused')
  await escape(cdp)
  await until(cdp, `document.activeElement?.title === 'New workspace'`, 'focus returns to the trigger as the exit starts', 300)
  await until(cdp, `!document.querySelector('[role="dialog"]')`, 'dialog gone')
  await settled(cdp, 'prompt dialog')
  pass('focus and Escape', 'Escape closes, focus returns to the trigger immediately (not after the exit)')

  // Address suggestions while typing quickly: container reveals once, rows never animate.
  await cdp.key('l', 'KeyL', 76, CTRL)
  await until(cdp, `document.activeElement?.classList.contains('address-bar-input')`, 'address focused')
  for (const char of 'motion history') { await cdp.send('Input.insertText', { text: char }); await wait(8) }
  await until(cdp, `document.querySelector('[data-address-suggestions]')`, 'suggestions')
  const typing = await cdp.evaluate(`({ value: document.activeElement.value, containers: document.querySelectorAll('[data-address-suggestions]').length, rowAnimations: [...document.querySelectorAll('[data-address-suggestions] button')].reduce((n, b) => n + b.getAnimations().length, 0), containerAnimations: document.querySelector('[data-address-suggestions]').getAnimations().length })`)
  assert(typing.value === 'motion history' && typing.containers === 1 && typing.rowAnimations === 0 && typing.containerAnimations <= 1, `fast typing ${JSON.stringify(typing)}`)
  await escape(cdp)
  await until(cdp, `!document.querySelector('[data-address-suggestions]')`, 'suggestions close', 1500)
  await settled(cdp, 'suggestions')
  pass('address suggestions', 'no dropped characters, one container reveal, rows never animate')

  // Context menu at the bottom-right edge: clamped, grows from the pointer corner.
  await cdp.evaluate(`(() => { const v = [...document.querySelectorAll('webview')].find((x) => x.getBoundingClientRect().width > 0); const r = v.getBoundingClientRect(); const e = new Event('context-menu'); e.params = { x: r.width - 4, y: r.height - 4 }; v.dispatchEvent(e) })()`)
  await until(cdp, `document.querySelector('[role="menu"]')`, 'edge menu')
  const edge = await cdp.evaluate(`(() => { const m = document.querySelector('[role="menu"]'); const r = m.getBoundingClientRect(); return { inside: r.right <= innerWidth && r.bottom <= innerHeight && r.left >= 0 && r.top >= 0, origin: m.style.transformOrigin, side: m.dataset.motionSide } })()`)
  assert(edge.inside && edge.origin === 'right bottom' && edge.side === 'above', `edge context menu ${JSON.stringify(edge)}`)
  await escape(cdp)
  await until(cdp, `!document.querySelector('[role="menu"]')`, 'menu logically closed at once', 200)
  await cdp.click(`document.querySelector('[data-tab-motion-id="t2"]')`, 'right', { x: 10, y: 8 })
  await until(cdp, `document.querySelector('[role="menu"]')`, 'tab menu')
  const normal = await cdp.evaluate(`({ origin: document.querySelector('[role="menu"]').style.transformOrigin, side: document.querySelector('[role="menu"]').dataset.motionSide })`)
  assert(normal.origin === 'left top' && normal.side === 'below', `normal context menu ${JSON.stringify(normal)}`)
  await escape(cdp)
  await settled(cdp, 'context menus')
  pass('context menu placement', 'clamped at the viewport edge with a flipped origin; normal menus grow from the pointer')

  // Dropdown above and below its trigger.
  await cdp.click(`document.querySelector('button[title="More browser tools"]')`)
  await until(cdp, `document.querySelector('.browser-tools-menu:not([data-motion-exiting])')`, 'More menu')
  await cdp.click(`[...document.querySelectorAll('.browser-tools-menu [role="menuitem"]')].find((e) => e.textContent.trim() === 'Settings')`)
  await until(cdp, `document.querySelector('.settings-modal-overlay [role="dialog"]')`, 'settings')
  await until(cdp, `!document.querySelector('.browser-tools-menu')`, 'More menu closes behind Settings')
  await wait(350)
  const select = `document.querySelector('[data-settings-select="Motion"] button')`
  await cdp.click(`[...document.querySelectorAll('.settings-modal-overlay button')].find((e) => e.textContent.trim() === 'Appearance')`)
  await until(cdp, select, 'Motion select')
  await wait(400)
  for (const [block, placement, side] of [['start', 'bottom', 'below'], ['end', 'top', 'above']]) {
    await cdp.evaluate(`(() => { const b = ${select}; b.scrollIntoView({ block: '${block}' }); let s = b.parentElement; while (s && !['auto', 'scroll'].includes(getComputedStyle(s).overflowY)) s = s.parentElement; if (s && '${block}' === 'end') s.scrollTop -= 4 })()`)
    await wait(80)
    await cdp.click(select)
    await until(cdp, `document.querySelector('[role="listbox"]')`, 'listbox')
    const placed = await cdp.evaluate(`({ placement: document.querySelector('[role="listbox"]').dataset.placement, side: document.querySelector('[role="listbox"]').dataset.motionSide, animations: document.querySelector('[role="listbox"]').getAnimations().length })`)
    assert(placed.placement === placement && placed.side === side && placed.animations === 1, `${block}: ${JSON.stringify(placed)}`)
    await escape(cdp)
    await until(cdp, `!document.querySelector('[role="listbox"]')`, 'listbox closes')
    await settled(cdp, 'dropdown')
  }
  pass('dropdown placement', 'opens below with room, above near the bottom; one reveal each, no restart on re-placement')

  // Settings motion level switch applies live.
  await cdp.click(select)
  await until(cdp, `document.querySelector('[role="listbox"]')`, 'listbox')
  await cdp.click(`document.querySelector('[role="option"][data-value="enhanced"]')`)
  await until(cdp, `document.documentElement.dataset.vastMotion === 'enhanced'`, 'Enhanced applies')
  await escape(cdp)
  await until(cdp, `!document.querySelector('.settings-modal-overlay')`, 'settings closes')
  await palette(cdp)
  await until(cdp, `document.querySelector('.command-palette-panel')?.getAnimations()[0]`, 'enhanced entrance')
  const enhancedDuration = await cdp.evaluate(`document.querySelector('.command-palette-panel').getAnimations()[0].effect.getTiming().duration`)
  assert(enhancedDuration === 280, `Enhanced dialog timing ${enhancedDuration}`)
  await escape(cdp)
  await settled(cdp, 'enhanced')
  pass('motion level setting', 'Off/Standard/Enhanced select applies live; Enhanced uses its own timing')

  // Tabs: a closed tab folds away under its neighbours while they slide; pin repositions; group change moves.
  await cdp.evaluate(WATCH_RESIZES)
  // Each frame of the close: the folding tab stays under and behind the tab
  // that slides in after it (no overlap, no gap growing), and only shrinks.
  await cdp.evaluate(`(() => {
    const frames = [];
    window.__foldFrames = frames;
    const sample = () => {
      const ghost = document.querySelector('[data-tab-ghost]');
      const next = document.querySelector('[data-tab-motion-id="t4"]');
      if (ghost && next) {
        const g = ghost.getBoundingClientRect();
        const n = next.getBoundingClientRect();
        frames.push(next.closest('[data-tab-sidebar]') ? { end: g.bottom, start: n.top, size: g.height } : { end: g.right, start: n.left, size: g.width });
      }
      if (frames.length < 40 && performance.now() < start + 3000) requestAnimationFrame(sample);
    };
    const start = performance.now();
    requestAnimationFrame(sample);
  })()`)
  await cdp.click(`document.querySelector('[data-tab-motion-id="t3"]')`, 'right', { x: 10, y: 8 })
  await until(cdp, `document.querySelector('[role="menu"]')`, 'tab menu')
  await cdp.click(`[...document.querySelectorAll('[role="menuitem"]')].find((e) => e.querySelector('.block.truncate')?.textContent.trim() === 'Close tab')`)
  await until(cdp, `!document.querySelector('[data-tab-motion-id="t3"]')`, 't3 closed')
  const closing = await cdp.evaluate(`({ ghosts: document.querySelectorAll('[data-tab-ghost]').length, moving: ['t4','t5'].filter((id) => document.querySelector('[data-tab-motion-id="' + id + '"]').getAnimations().some((a) => a.id === 'vast-tab-motion')).length })`)
  // The tabs after it follow the shrinking slot through layout, not a transform.
  assert(closing.ghosts === 1 && closing.moving === 0, `close: ${JSON.stringify(closing)}`)
  await settled(cdp, 'tab close')
  const fold = await cdp.evaluate('window.__foldFrames')
  assert(fold.length >= 3, `fold sampled ${fold.length} frames`)
  assert(fold.every((frame) => frame.end <= frame.start + 1), `folding tab never overlaps its neighbour: ${JSON.stringify(fold)}`)
  assert(fold.every((frame, index) => index === 0 || frame.size <= fold[index - 1].size + 0.5), `folding tab only shrinks: ${JSON.stringify(fold)}`)
  assert(fold.at(-1).start < fold[0].start - 8, `the next tab closes the gap: ${JSON.stringify(fold)}`)
  await cdp.click(`document.querySelector('[data-tab-motion-id="t5"]')`, 'right', { x: 10, y: 8 })
  await until(cdp, `document.querySelector('[role="menu"]')`, 'tab menu')
  await cdp.click(`[...document.querySelectorAll('[role="menuitem"]')].find((e) => e.querySelector('.block.truncate')?.textContent.trim() === 'Pin tab')`)
  await until(cdp, `document.querySelector('[data-tab-motion-id="t5"]').getAnimations().some((a) => a.id === 'vast-tab-motion')`, 'pinned tab slides', 1000)
  const scale = await cdp.evaluate(`document.querySelector('[data-tab-motion-id="t5"]').getAnimations().find((a) => a.id === 'vast-tab-motion').effect.getKeyframes().map((k) => k.transform).join(' ')`)
  assert(!/scale/.test(scale), `reposition never scales: ${scale}`)
  await settled(cdp, 'pin')
  assert(await cdp.evaluate('window.__resizes') === 0, 'tab motion never resizes the page')
  pass('tab FLIP', 'closed tab folds away while neighbours slide; pinning repositions by translation only; no page resize')

  // Sidebar collapse/expand: one page resize per toggle, labels fade back once.
  const sidebarState = `(() => { const a = document.querySelector('[data-tab-sidebar]'); return { width: Math.round(a.getBoundingClientRect().width), content: a.dataset.sidebarContent } })()`
  const initial = await cdp.evaluate(sidebarState)
  for (let index = 0; index < 2; index += 1) {
    await cdp.evaluate(WATCH_RESIZES)
    await cdp.key('b', 'KeyB', 66, CTRL)
    await wait(500)
    const resizes = await cdp.evaluate('window.__resizes')
    const state = await cdp.evaluate(sidebarState)
    // Expanded labels return after the width settles; compact contents switch at once.
    assert(resizes === 1 && (state.width > 200 ? state.content === 'expanded' : state.content === 'compact'), `sidebar toggle ${index}: ${resizes} page resizes, ${JSON.stringify(state)}`)
  }
  assert(JSON.stringify(await cdp.evaluate(sidebarState)) === JSON.stringify(initial), 'two toggles return to the starting state')
  await settled(cdp, 'sidebar')
  pass('sidebar', 'page resized at most once per toggle (event-driven reveal, no per-frame layout)')

  // Docked side panel: one resize to open, one to close; contents ease in.
  await cdp.evaluate(WATCH_RESIZES)
  await cdp.click(`document.querySelector('button[title="Show side panel"]')`)
  await until(cdp, `document.querySelector('.side-panel')`, 'side panel')
  const panelAnimating = await cdp.evaluate(`document.querySelector('.side-panel').getAnimations().length`)
  await wait(400)
  const openResizes = await cdp.evaluate('window.__resizes')
  await cdp.click(`document.querySelector('button[title="Hide side panel"]')`)
  await until(cdp, `!document.querySelector('.side-panel')`, 'side panel removed', 1500)
  await wait(300)
  const totalResizes = await cdp.evaluate('window.__resizes')
  assert(panelAnimating === 1 && openResizes === 1 && totalResizes === 2, `docked panel: animating ${panelAnimating}, resizes ${openResizes}/${totalResizes}`)
  await settled(cdp, 'side panel')
  pass('docked side panel', 'contents ease in and out; the page resizes exactly once each way')

  // Find bar: compact reveal, immediate focus, faster exit.
  await cdp.key('f', 'KeyF', 70, CTRL)
  await until(cdp, `document.activeElement?.placeholder === 'Find in page'`, 'find focused immediately', 300)
  const findTiming = await cdp.evaluate(`document.activeElement.parentElement.getAnimations()[0]?.effect.getTiming().duration`)
  await escape(cdp)
  await until(cdp, `!document.querySelector('input[placeholder="Find in page"]')`, 'find closes', 1000)
  const level = await cdp.evaluate(`document.documentElement.dataset.vastMotion`)
  assert(findTiming === (level === 'enhanced' ? 190 : 150), `find reveal ${findTiming} at ${level}`)
  await settled(cdp, 'find')
  pass('find in page', 'focused before the reveal ends; exit is shorter than entry')
}

async function overlayPanelSuite(cdp) {
  await cdp.evaluate(WATCH_RESIZES)
  await cdp.click(`document.querySelector('button[title="Show side panel"]')`)
  await until(cdp, `document.querySelector('.side-panel')`, 'floating side panel')
  const frames = await cdp.evaluate(`document.querySelector('.side-panel').getAnimations()[0].effect.getKeyframes().map((k) => k.transform)`)
  await wait(400)
  // Unpin (dock) from the header button: the panel moves, never jumps.
  const before = await cdp.evaluate(`document.querySelector('.side-panel').getBoundingClientRect().top`)
  await cdp.click(`document.querySelector('.side-panel-pin-button')`)
  await until(cdp, `document.querySelector('.side-panel-slot.is-docked')`, 'docked')
  const moving = await cdp.evaluate(`document.querySelector('.side-panel').getAnimations().filter((x) => !(x instanceof CSSTransition)).length`)
  await settled(cdp, 'pin move')
  assert(/translate3d\(12px, 0px, 0(px)?\)/.test(frames[0]) && moving === 1 && before > 0, `floating panel ${JSON.stringify({ frames, moving })}`)
  pass('floating side panel', 'slides in from its edge; docking it moves it from where it was')
}

async function workspaceMenuSuite(cdp, layout) {
  // Purist keeps the workspace button in its island, which collapses when idle.
  const reveal = async () => {
    if (layout !== 'purist' || await cdp.evaluate(`document.querySelector('.purist-chrome-surface')?.classList.contains('is-expanded')`)) return
    await cdp.click(`document.querySelector('.topbar-island-compact')`)
    await until(cdp, `document.querySelector('.purist-chrome-surface')?.classList.contains('is-expanded')`, 'island')
    await wait(400)
  }
  const button = `document.querySelector('button[aria-label^="Switch workspace"]')`
  await reveal()
  await cdp.click(button)
  await until(cdp, `document.querySelector('[data-testid="workspace-popover"]')`, 'workspace menu')
  const opened = await cdp.evaluate(`(() => { const m = document.querySelector('[data-testid="workspace-popover"]'); return { origin: getComputedStyle(m).transformOrigin, animations: m.getAnimations().length } })()`)
  await escape(cdp)
  await until(cdp, `!document.querySelector('[data-testid="workspace-popover"]:not([data-motion-exiting])')`, 'Escape closes the workspace menu', 300)
  await settled(cdp, `${layout} workspace menu`)
  // Outside click closes; rapid open/close/open ends open.
  await reveal()
  await cdp.click(button)
  await until(cdp, `document.querySelector('[data-testid="workspace-popover"]:not([data-motion-exiting])')`, 'reopen')
  if (layout === 'purist') await cdp.click(`document.querySelector('.purist-titlebar-row')`, 'left', { x: 400, y: 20 })
  else await cdp.click(`document.querySelector('.address-bar-input')`)
  await until(cdp, `!document.querySelector('[data-testid="workspace-popover"]:not([data-motion-exiting])')`, 'outside click closes', 500)
  await reveal()
  for (let index = 0; index < 3; index += 1) { await cdp.click(button); await wait(20) }
  await wait(400)
  const rapid = await cdp.evaluate(`({ open: document.querySelectorAll('[data-testid="workspace-popover"]').length, running: ${RUNNING} })`)
  assert(opened.origin.startsWith('0px 0px') && opened.animations === 1 && rapid.open === 1, `${layout}: ${JSON.stringify({ opened, rapid })}`)
  await escape(cdp)
  await settled(cdp, `${layout} rapid`)
  pass(`${layout} workspace menu`, 'anchored to its button, Escape and outside click close, rapid input ends in the last state')
}

async function trailingActionsSuite(cdp, reducedMotion) {
  const tab = `document.querySelector('.horizontal-tab[data-tab-motion-id="t1"]')`
  const row = `[...document.querySelectorAll('[data-testid="workspace-popover"] .vast-menu-row')].find(row => row.textContent.includes('Isolated'))`
  await palette(cdp)
  await until(cdp, `document.activeElement?.closest('.command-palette-shell')`, 'palette input focused')
  await cdp.send('Input.insertText', { text: 'Smart unload' })
  const smartUnload = `[...document.querySelectorAll('.command-palette-item')].find(button => button.textContent.includes('Open Smart Unload'))`
  await until(cdp, smartUnload, 'Smart Unload command')
  await cdp.evaluate(`(${smartUnload}).click()`)
  await until(cdp, `document.querySelector('.smart-unload-panel')`, 'Smart Unload panel')
  await settled(cdp, 'Smart Unload panel open')
  await cdp.click(`[...document.querySelectorAll('.smart-unload-panel button')].find(button => button.textContent.includes('Deep discard inactive tabs'))`)
  await cdp.click(`document.querySelector('.smart-unload-close')`)
  await settled(cdp, 'Smart Unload panel closed')
  await until(cdp, `${tab}?.querySelector('[aria-label^="Asleep"]')`, 'sleeping tab icon')
  const movePointer = async (target) => {
    const point = await cdp.evaluate(`(() => { const { left, top, height } = (${target}).getBoundingClientRect(); return { x: left + 16, y: top + height / 2 }; })()`)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
  }
  const check = async (target, actionTitle, indicator, restingGap) => {
    const measure = `(() => {
      const row = ${target};
      const action = row.querySelector('[title="${actionTitle}"]');
      const indicator = ${indicator};
      const { right, width } = row.getBoundingClientRect();
      const actionBounds = action.getBoundingClientRect();
      const style = getComputedStyle(action);
      return {
        gap: right - indicator.getBoundingClientRect().right,
        actionX: actionBounds.left,
        width,
        opacity: Number(style.opacity),
        pointerEvents: style.pointerEvents,
        hovered: row.matches(':hover'),
        focused: row.matches(':focus-within'),
        animating: row.getAnimations({ subtree: true }).some(animation => animation.transitionProperty === 'padding-inline-end' || animation.transitionProperty === 'padding-right')
      };
    })()`
    const idle = await cdp.evaluate(measure)
    assert(Math.abs(idle.gap - restingGap) < 1 && idle.opacity === 0 && idle.pointerEvents === 'none', `${actionTitle}: indicator reaches the row edge at rest (${JSON.stringify(idle)})`)
    await movePointer(target)
    const entering = await cdp.evaluate(measure)
    assert(entering.animating === !reducedMotion, `${actionTitle}: slide follows reduced-motion preference (${JSON.stringify(entering)})`)
    const hovered = await until(cdp, `(() => { const state = ${measure}; return state.opacity === 1 && !state.animating && state; })()`, `${actionTitle} revealed`)
    assert(hovered.gap - idle.gap >= 20 && hovered.actionX === idle.actionX && hovered.width === idle.width && hovered.pointerEvents === 'auto', `${actionTitle}: the indicator clears the button while the row and action stay put (${JSON.stringify({ idle, hovered })})`)
    const away = await cdp.evaluate(`({ x: innerWidth - 40, y: 100 })`)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...away })
    await until(cdp, `(() => { const state = ${measure}; return state.opacity === 0 && !state.animating && Math.abs(state.gap - ${idle.gap}) < 1; })()`, `${actionTitle} returns to its resting position`, 2000).catch(async (error) => {
      throw new Error(`${error.message}: ${JSON.stringify(await cdp.evaluate(measure))}`)
    })
    await cdp.evaluate(`(${target}).querySelector('[title="${actionTitle}"]').focus()`)
    await until(cdp, `(() => { const state = ${measure}; return state.opacity === 1 && !state.animating && Math.abs(state.gap - ${hovered.gap}) < 1; })()`, `${actionTitle} revealed with keyboard focus`)
    await cdp.evaluate('document.activeElement.blur()')
  }
  await check(tab, 'Close tab', `row.querySelector('[aria-label^="Asleep"]')`, 9)
  await cdp.click(`document.querySelector('button[title="Switch workspace"]')`)
  await until(cdp, row, 'isolated workspace row')
  await settled(cdp, 'workspace menu open')
  await check(row, 'Delete workspace', `[...row.querySelectorAll('span')].find(span => span.textContent === 'Isolated')`, 12)
  pass(reducedMotion ? 'trailing actions with reduced motion' : 'trailing actions', 'indicators use the full row and make room for hover and keyboard actions')
}

async function offSuite(cdp, label) {
  assert(await cdp.evaluate(`document.documentElement.dataset.vastMotion`) === 'off', `${label}: motion is off`)
  await palette(cdp)
  await until(cdp, `document.activeElement?.closest('.command-palette-shell')`, 'palette')
  assert(await cdp.evaluate(RUNNING) === 0, `${label}: no entrance`)
  await escape(cdp)
  assert(await cdp.evaluate(`!document.querySelector('.command-palette-shell')`), `${label}: removed at once`)
  // Functionality without motion: a context-menu action, find, a tab close.
  await cdp.click(`document.querySelector('[data-tab-motion-id="t2"]')`, 'right', { x: 10, y: 8 })
  await until(cdp, `document.querySelector('[role="menu"]')`, 'menu')
  await cdp.click(`[...document.querySelectorAll('[role="menuitem"]')].find((e) => e.querySelector('.block.truncate')?.textContent.trim() === 'Close tab')`)
  await until(cdp, `!document.querySelector('[data-tab-motion-id="t2"]') && !document.querySelector('[role="menu"]')`, 'closed')
  await cdp.key('f', 'KeyF', 70, CTRL)
  await until(cdp, `document.activeElement?.placeholder === 'Find in page'`, 'find')
  await escape(cdp)
  const leftovers = await cdp.evaluate(LEFTOVERS)
  assert(leftovers.animations === 0 && leftovers.exiting === 0 && leftovers.ghosts === 0, `${label}: ${JSON.stringify(leftovers)}`)
  pass(label, 'no animations at all, surfaces close instantly, menus, find and tab close work')
}

async function activeTabCloseSuite(cdp, layout, keyboard) {
  const activeTab = layout === 'vertical'
    ? '.vast-tab-active'
    : layout === 'purist' ? '.purist-tab.is-active' : '.horizontal-tab.is-active'
  const address = `http://127.0.0.1:${serverPort}/page/0`
  await cdp.key('t', 'KeyT', 84, CTRL)
  await until(cdp, `document.querySelector('.address-bar-input') === document.activeElement && document.activeElement.value === '' && document.querySelector('${activeTab}')?.closest('[data-tab-motion-id]')?.dataset.tabMotionId !== 't0'`, 'focused New Tab')
  await cdp.evaluate(`(() => {
    const closedId = document.querySelector('${activeTab}').closest('[data-tab-motion-id]').dataset.tabMotionId;
    const frames = [];
    window.__newTabClose = { closedId, frames };
    const sample = () => {
      const outgoing = document.querySelector('[data-tab-motion-id="' + closedId + '"]');
      if (!outgoing) {
        const field = document.querySelector('.address-bar-input');
        frames.push({
          selected: [...document.querySelectorAll('${activeTab}')].map((tab) => tab.closest('[data-tab-motion-id]')?.dataset.tabMotionId ?? 'ghost'),
          address: field.value, focused: field === document.activeElement
        });
      }
      if (frames.length < 12) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  })()`)
  // Aim at the close button once the strip has settled: while the new tab
  // unfolds, the New tab button is still gliding past where it will be.
  await until(cdp, `!document.getAnimations().some((animation) => animation.id === 'vast-tab-motion' && animation.playState === 'running')`, 'tab strip settles')
  if (keyboard) await cdp.key('w', 'KeyW', 87, CTRL)
  else await cdp.click(`document.querySelector('[data-tab-motion-id="' + window.__newTabClose.closedId + '"] [title="Close tab"]')`)
  await until(cdp, `window.__newTabClose.frames.length >= 12`, 'tab-close paint frames')
  const frames = await cdp.evaluate('window.__newTabClose.frames')
  assert(frames.every((frame) => frame.selected.join() === 't0' && frame.address === address && !frame.focused),
    `${layout} ${keyboard ? 'Ctrl+W' : 'close button'}: ${JSON.stringify(frames)}`)
  pass(`${layout} active New Tab close`, 'each frame shows one selected tab and the matching URL without refocusing the address')
}

async function main() {
  assert(fs.existsSync(path.join(root, 'out', 'renderer', 'index.html')), 'Run npm run build first')
  const suggestionsOnly = process.argv.includes('--address-suggestions-only')
  const backdrop = suggestionsOnly ? '<style>html {background: repeating-linear-gradient(90deg,#101010 0 8px,#f0f0f0 8px 16px)}</style>' : ''
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end(`<!doctype html><title>Motion ${request.url}</title>${backdrop}<main style="height:3000px">${request.url}</main>`)
  })
  await new Promise((resolve) => server.listen(serverPort, '127.0.0.1', resolve))
  const template = (await import(pathToFileURL(path.join(root, 'src/shared/constants.ts')).href)).DEFAULT_DATA
  const { appearanceStyle } = await import(pathToFileURL(path.join(root, 'src/renderer/app/appearance-style.ts')).href)
  const styleWith = (appearance) => appearanceStyle({
    ...template.settings,
    appearance: { ...template.settings.appearance, ...appearance }
  })
  const frost = { transparency: 100, glassIntensity: 100, saturation: 145 }
  const appearanceCases = {
    opaque: styleWith({ transparency: 0, glassIntensity: 100 }),
    tinted: styleWith({ transparency: 0, surfaceTintColor: '#2a6bff' }),
    clear: styleWith({ transparency: 100, glassIntensity: 0 }),
    frosted: styleWith({ ...frost, blurIntensity: 0 }),
    backgroundBlur: styleWith({ ...frost, blurIntensity: 100 })
  }
  try {
    if (process.argv.includes('--active-tab-close-only')) {
      for (const [layout, theme, motionLevel, keyboard] of [
        ['horizontal', 'dark', 'standard', false], ['horizontal', 'light', 'enhanced', true],
        ['vertical', 'dim', 'standard', true], ['purist', 'light', 'enhanced', true]
      ]) {
        await withApp(template, { layout, theme, motionLevel, tabs: 1 }, (cdp) => activeTabCloseSuite(cdp, layout, keyboard))
      }
      return
    }
    if (process.argv.includes('--trailing-actions-only')) {
      for (const reducedMotion of [false, true]) {
        await withApp(template, { layout: 'horizontal', tabs: 3, isolatedWorkspace: true, reducedMotion }, (cdp) => trailingActionsSuite(cdp, reducedMotion))
      }
      return
    }
    if (suggestionsOnly) {
      for (const [layout, theme] of [['vertical', 'dark'], ['horizontal', 'dim'], ['purist', 'light']]) {
        await withApp(template, { layout, theme }, async (cdp) => {
          if (layout === 'purist') await compactPuristViewport(cdp)
          await addressSuggestionsSuite(cdp, layout, theme, appearanceCases, true)
        })
      }
      return
    }
    await withApp(template, {}, async (cdp) => {
      await addressSuggestionsSuite(cdp, 'vertical', 'dark', appearanceCases)
      await standardSuite(cdp)
    })
    await withApp(template, { sidePanelMode: 'overlay' }, overlayPanelSuite)
    for (const [layout, motionLevel] of [['horizontal', 'standard'], ['purist', 'enhanced']]) {
      const theme = layout === 'purist' ? 'light' : 'dim'
      await withApp(template, { layout, motionLevel, theme }, async (cdp) => {
        if (layout === 'purist') await compactPuristViewport(cdp)
        await addressSuggestionsSuite(cdp, layout, theme, appearanceCases)
        if (layout === 'purist') await cdp.send('Emulation.clearDeviceMetricsOverride')
        await workspaceMenuSuite(cdp, layout)
      })
    }
    await withApp(template, { animations: false, motionLevel: 'enhanced' }, (cdp) => offSuite(cdp, 'motion Off'))
    await withApp(template, { reducedMotion: true, motionLevel: 'enhanced' }, (cdp) => offSuite(cdp, 'prefers-reduced-motion'))
  } finally {
    server.close()
  }
  console.log(`Motion E2E: ${results.length} checks passed`)
}

main().catch((error) => { console.error(error); process.exit(1) })
