import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { profileStorageFixture as fixture } from '../fixtures/profile-storage.ts'
import { mergeImportCandidate } from '../../src/main/import/import-merge.ts'

const root = fileURLToPath(new URL('../../', import.meta.url))

function profile(overrides: Record<string, unknown>): any {
  const constants = readFileSync(join(root, 'src/shared/constants.ts'), 'utf8')
  assert.match(constants, /onboarding: \{ completed: false, revision: 1 \}/)
  return { schemaVersion: 9, workspaces: [], tabs: [], history: [], bookmarks: [], notes: [], settings: {}, ...overrides }
}

const visits = (count: number) => Array.from({ length: count }, (_, index) => ({
  id: `h${index}`, title: `Page ${index}`, url: `https://example.com/${index}`, visitCount: 1, lastVisitedAt: 1_700_000_000_000 + index
}))

test('cover history preserves stored visits and rejects a stale window write across restart', async () => {
  const item = await fixture()
  try {
    const storage = item.storage
    const initial = await storage.loadData()
    const workspaceId = initial.activeWorkspaceId
    const original = { ...visits(1)[0], workspaceId }
    const unrelated = { ...visits(2)[1], lastVisitedAt: original.lastVisitedAt - 1 }
    const before = await storage.mutateProfileData((current: any) => ({ ...current, history: [original, unrelated] }))
    const cover = { mode: 'cover', cover: { routine: 'learning', language: 'pl', days: 14, generation: null } }
    await storage.setWorkspaceHistoryPolicy(workspaceId, cover)
    const stale = { ...original, url: 'https://stale-window.test/', visitCount: 2 }
    let corrected
    await storage.commitRendererProfileMutation(item.mutations.diffRendererProfile(before, { ...before, history: [stale] }), undefined, (history: unknown) => { corrected = history })
    assert.deepEqual(JSON.parse(JSON.stringify(corrected)), [original, unrelated], 'the rejected visit cannot evict other rows')
    await storage.commitImportData('cover-history-import', (current: any) => {
      const merged = mergeImportCandidate(current, {
        sourceId: 'chrome', profileId: 'import-fixture', bookmarks: [], extensions: [],
        history: [{ title: 'Imported visit', url: original.url, visitCount: 3, lastVisitedAt: original.lastVisitedAt + 1 }],
        categories: { bookmarks: { status: 'empty' }, history: { status: 'ready' }, extensions: { status: 'empty' } }
      }, ['history'])
      return {
        data: merged.data,
        receipt: { operationId: 'cover-history-import', sourceId: 'chrome', profileId: 'import-fixture', committedAt: 1, counts: merged.counts }
      }
    })
    const restarted = await item.reloadStorage()
    const saved = await restarted.loadData()
    assert.deepEqual(JSON.parse(JSON.stringify(saved.workspaces[0].historyPolicy)), cover)
    assert.deepEqual(JSON.parse(JSON.stringify(saved.history.slice(1))), [original, unrelated])
    assert.equal(saved.history[0].title, 'Imported visit')
    assert.equal(saved.importState.receipt.counts.history.added, 1)
    await restarted.commitRendererProfileMutation(item.mutations.diffRendererProfile(saved, { ...saved, history: saved.history.filter((entry: any) => entry.id !== unrelated.id) }))
    await restarted.setWorkspaceHistoryPolicy(workspaceId, { mode: 'record', cover: cover.cover })
    assert.deepEqual(JSON.parse(JSON.stringify((await restarted.loadData()).history[1])), original)
    const paused = await restarted.loadData()
    await restarted.setWorkspaceHistoryPolicy(workspaceId, cover)
    await restarted.commitRendererProfileMutation(item.mutations.diffRendererProfile(paused, { ...paused, history: [paused.history[0]] }))
    assert.equal((await restarted.loadData()).history.length, 1, 'explicit deletion of a paused row persists')
  } finally { await item.cleanup() }
})

test('legacy Cover History migrates once and removes only entries matching the old generator', async () => {
  const item = await fixture()
  try {
    const data = structuredClone(item.constants.DEFAULT_DATA)
    const { title, url } = item.constants.FAKE_HISTORY_SEEDS[0]
    const decoy = { ...visits(1)[0], id: 'history-l2ph0g00-decoy123', title, url,
      favicon: `https://www.google.com/s2/favicons?domain_url=${encodeURIComponent(url)}&sz=32` }
    const ambiguous = { ...decoy, id: 'history-l2ph0g00-actual12', favicon: 'https://www.facebook.com/favicon.ico' }
    data.history = [decoy, ambiguous]
    data.settings.privacy.fakeHistoryEnabled = true
    await fs.writeFile(join(item.directory, 'vast-data.json'), JSON.stringify(data))
    const migrated = await item.storage.loadData()
    assert.deepEqual(JSON.parse(JSON.stringify(migrated.history)), [ambiguous])
    assert.equal(migrated.settings.privacy.fakeHistoryEnabled, false)
    const policy = migrated.workspaces[0].historyPolicy
    assert.equal(policy.mode, 'cover')
    assert.ok(policy.cover.generation.seed)
    const reloaded = await item.reloadStorage()
    assert.deepEqual(JSON.parse(JSON.stringify((await reloaded.loadData()).workspaces[0].historyPolicy)), JSON.parse(JSON.stringify(policy)))
  } finally { await item.cleanup() }
})

test('profiles without an onboarding record are onboarded, never pushed into setup', async () => {
  const item = await fixture()
  try {
    const legacy = item.storage.migrateData(profile({ schemaVersion: 5, onboarding: undefined }))
    assert.deepEqual(JSON.parse(JSON.stringify(legacy.onboarding)), { completed: true, revision: 1 })
  } finally { await item.cleanup() }
})

test('profiles stuck in onboarding by older builds are repaired once when clearly in use', async () => {
  const item = await fixture()
  try {
    const used = item.storage.migrateData(profile({ onboarding: { completed: false }, history: visits(25) }))
    assert.equal(used.onboarding.completed, true)
    const bookmarked = item.storage.migrateData(profile({ onboarding: { completed: false }, bookmarks: [{ id: 'b', title: 'B', url: 'https://b.test/', createdAt: 1, updatedAt: 1 }] }))
    assert.equal(bookmarked.onboarding.completed, true)
    // A genuinely new profile from an older build still sees onboarding.
    const fresh = item.storage.migrateData(profile({ onboarding: { completed: false }, history: visits(3) }))
    assert.deepEqual(JSON.parse(JSON.stringify(fresh.onboarding)), { completed: false, revision: 1 })
    // Records written by this build are never second-guessed, e.g. mid-setup after an import.
    const current = item.storage.migrateData(profile({ onboarding: { completed: false, revision: 1 }, history: visits(500) }))
    assert.equal(current.onboarding.completed, false)
    const done = item.storage.migrateData(profile({ onboarding: { completed: true, revision: 1 } }))
    assert.equal(done.onboarding.completed, true)
  } finally { await item.cleanup() }
})

test('clearing all history scrubs it from storage backups and leaves unreadable files alone', async () => {
  const item = await fixture()
  try {
    const backups = join(item.directory, 'storage-backups')
    await fs.mkdir(backups, { recursive: true })
    const withHistory = { schemaVersion: 9, history: visits(3), bookmarks: [{ id: 'keep' }], settings: { theme: 'dark' } }
    await fs.writeFile(join(backups, 'rolling-17000000000001.json'), JSON.stringify(withHistory))
    await fs.writeFile(join(backups, 'manual-17000000000002.json'), JSON.stringify({ ...withHistory, history: [] }))
    await fs.writeFile(join(backups, 'invalid-17000000000003.json'), '{ not json')
    await fs.writeFile(join(backups, 'unrelated.json'), JSON.stringify(withHistory))
    const result = await item.storage.scrubHistoryFromStorageBackups()
    assert.deepEqual({ ...result }, { scrubbed: 1, skipped: 1 })
    const scrubbed = JSON.parse(await fs.readFile(join(backups, 'rolling-17000000000001.json'), 'utf8'))
    assert.deepEqual(scrubbed.history, [])
    assert.deepEqual(scrubbed.bookmarks, [{ id: 'keep' }], 'everything except history is preserved')
    assert.equal(scrubbed.settings.theme, 'dark')
    assert.equal(await fs.readFile(join(backups, 'invalid-17000000000003.json'), 'utf8'), '{ not json')
    assert.equal(JSON.parse(await fs.readFile(join(backups, 'unrelated.json'), 'utf8')).history.length, 3, 'only Vast backup files are touched')
    assert.deepEqual((await fs.readdir(backups)).filter((name) => name.endsWith('.tmp')), [])
  } finally { await item.cleanup() }
})

test('motion settings: older profiles get Standard, Off stays Off, unknown levels are refused', async () => {
  const item = await fixture()
  try {
    const legacy = item.storage.migrateData(profile({ settings: { animations: true } }))
    assert.equal(legacy.settings.animations, true)
    assert.equal(legacy.settings.motionLevel, 'standard')
    const off = item.storage.migrateData(profile({ settings: { animations: false } }))
    assert.equal(off.settings.animations, false, 'turning animations off is never undone by the new setting')
    assert.equal(off.settings.motionLevel, 'standard')
    const enhanced = item.storage.migrateData(profile({ settings: { animations: true, motionLevel: 'enhanced' } }))
    assert.equal(enhanced.settings.motionLevel, 'enhanced')
    for (const motionLevel of ['off', 'ultra', 3, null]) {
      assert.equal(item.storage.migrateData(profile({ settings: { motionLevel } })).settings.motionLevel, 'standard', String(motionLevel))
    }
  } finally { await item.cleanup() }
})
