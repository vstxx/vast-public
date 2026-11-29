import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'

// Bundle the real store so this test exercises its Zustand notifications and
// manual unload action, including imports that Node's TS loader cannot resolve.
const require = createRequire(import.meta.url)
const Module = require('node:module')
const entry = fileURLToPath(new URL('../../src/renderer/store/browser-store.ts', import.meta.url))
const code = buildSync({
  entryPoints: [entry],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  write: false,
  logLevel: 'silent'
}).outputFiles[0].text
const compiled = new Module(entry)
compiled.filename = entry
compiled.paths = Module._nodeModulePaths(dirname(entry))
compiled._compile(code, entry)
const store = compiled.exports.useBrowserStore

test('unchanged tab and protection updates do not notify every store subscriber', () => {
  store.setState(store.getInitialState(), true)
  const tab = store.getState().tabs[0]
  let notifications = 0
  const unsubscribe = store.subscribe(() => { notifications++ })
  store.getState().setKeepAwakeTabIds([])
  store.getState().updateTab(tab.id, { progress: tab.progress })
  store.getState().updateTab('missing-tab', { progress: 0.5 })
  store.getState().updateTabLifecycles([{ id: tab.id, lifecycle: tab.lifecycle }])
  store.getState().swapSplitPanes()
  assert.equal(notifications, 0)
  store.getState().updateTab(tab.id, { progress: 0.5 })
  assert.equal(notifications, 1)
  unsubscribe()
})

test('manual sleep preserves disabled automatic hibernation and tab recency', () => {
  const initial = store.getInitialState()
  const lastAccessedAt = Date.now() - 60_000
  store.setState({
    ...initial,
    settings: { ...initial.settings, hibernateInactiveTabs: false },
    tabs: [
      initial.tabs[0],
      { ...initial.tabs[0], id: 'inactive-web', url: 'https://example.com/', lifecycle: 'active', lastAccessedAt }
    ]
  }, true)
  assert.equal(store.getState().unloadInactiveTabs('sleeping'), 1)
  assert.equal(store.getState().settings.hibernateInactiveTabs, false)
  assert.equal(store.getState().tabs[1].lifecycle, 'sleeping')
  assert.equal(store.getState().tabs[1].lastAccessedAt, lastAccessedAt)

  assert.equal(store.getState().unloadInactiveTabs('discarded'), 1)
  assert.equal(store.getState().settings.hibernateInactiveTabs, false)
  assert.equal(store.getState().tabs[1].lifecycle, 'discarded')
  assert.ok(store.getState().tabs[1].lastAccessedAt < lastAccessedAt)
  store.setState(initial, true)
})

test('repeated close requests respect a pending leave-site decision', async () => {
  const initial = store.getInitialState()
  store.setState(initial, true)
  const id = initial.tabs[0].id
  let answer!: (leave: boolean) => void
  let requests = 0
  compiled.exports.setTabCloseGuard(() => {
    requests++
    return new Promise<boolean>((resolve) => { answer = resolve })
  })
  try {
    store.getState().closeTab(id)
    store.getState().closeTab(id)
    assert.equal(requests, 1)
    assert.ok(store.getState().tabs.some((tab: { id: string }) => tab.id === id))
    answer(false)
    await Promise.resolve()
    assert.ok(store.getState().tabs.some((tab: { id: string }) => tab.id === id))

    store.getState().closeTab(id)
    assert.equal(requests, 2)
    answer(true)
    await Promise.resolve()
    assert.ok(!store.getState().tabs.some((tab: { id: string }) => tab.id === id))
    assert.equal(store.getState().tabs.length, 1)
  } finally {
    answer?.(false)
    await Promise.resolve()
    compiled.exports.setTabCloseGuard(undefined)
    store.setState(initial, true)
  }
})

test('moving a tab puts it in the chosen gap and skips no-op writes', () => {
  const initial = store.getInitialState()
  const order = (): string => store.getState().tabs.map((tab: { id: string }) => tab.id).join(',')
  store.setState({ ...initial, tabs: ['a', 'b', 'c', 'd'].map((id) => ({ ...initial.tabs[0], id })) }, true)
  store.getState().moveTab('a', 'c', 'after')
  assert.equal(order(), 'b,c,a,d')
  store.getState().moveTab('d', 'b', 'before')
  assert.equal(order(), 'd,b,c,a')
  let notifications = 0
  const unsubscribe = store.subscribe(() => { notifications++ })
  store.getState().moveTab('b', 'c', 'before')
  store.getState().moveTab('c', 'b', 'after')
  store.getState().moveTab('c', 'c', 'after')
  assert.equal(notifications, 0)
  unsubscribe()
  store.setState(initial, true)
})
