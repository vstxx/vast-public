import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { PersistedData } from '../../src/shared/types.ts'
import { profileStorageFixture } from '../fixtures/profile-storage.ts'

test('legacy profile migrates once and live writes leave the compatibility snapshot alone until requested', async () => {
  const item = await profileStorageFixture()
  try {
    const seed = structuredClone(item.constants.DEFAULT_DATA) as PersistedData
    seed.notes = [{ id: 'persisted-note', title: 'Zażółć', body: '📝'.repeat(20_000), createdAt: 1, updatedAt: 2 }]
    const file = join(item.directory, 'vast-data.json')
    await writeFile(file, '\uFEFF' + JSON.stringify(seed))
    const first = await item.storage.loadData() as PersistedData
    const checkpoint = await readFile(file, 'utf8')
    assert.equal(first.notes[0].title, seed.notes[0].title)

    const updated = { ...first, settings: { ...first.settings, theme: 'light' as const } }
    await item.storage.commitRendererProfileMutation(item.mutations.diffRendererProfile(first, updated))
    assert.equal(await readFile(file, 'utf8'), checkpoint)

    const db = new DatabaseSync(join(item.directory, 'ProfileStorage', 'profile.sqlite'), { readOnly: true })
    try {
      assert.equal(db.prepare("SELECT json FROM profile_records WHERE collection='notes' AND id='persisted-note'").get()?.json,
        JSON.stringify(seed.notes[0]))
      const settings = String(db.prepare("SELECT json FROM profile_fields WHERE name='settings'").get()?.json)
      assert.equal(JSON.parse(settings).theme, 'light')
    } finally {
      db.close()
    }

    await item.storage.checkpointProfileCompatibility()
    assert.equal(JSON.parse(await readFile(file, 'utf8')).settings.theme, 'light')
    const restarted = await item.reloadStorage()
    assert.equal((await restarted.loadData()).notes[0].body, seed.notes[0].body)
  } finally {
    await item.cleanup()
  }
})

test('different windows can edit the same note and settings without dropping unrelated changes', async () => {
  const item = await profileStorageFixture()
  try {
    const original = await item.storage.loadData() as PersistedData
    const note = { id: 'note-one', title: 'Before', body: 'Before', createdAt: 1, updatedAt: 2 }
    await item.storage.saveData({ ...original, notes: [note] })
    const base = await item.storage.loadData() as PersistedData
    const patch = (data: PersistedData) => item.mutations.diffRendererProfile(base, data)
    const left = patch({ ...base, notes: [{ ...note, title: 'Left' }],
      settings: { ...base.settings, appearance: { ...base.settings.appearance, cornerRadius: 21 } } })
    const right = patch({ ...base, notes: [{ ...note, body: 'Right' }],
      settings: { ...base.settings, appearance: { ...base.settings.appearance, cleanToolbarIcons: !base.settings.appearance.cleanToolbarIcons } } })
    await Promise.all([item.storage.commitRendererProfileMutation(left), item.storage.commitRendererProfileMutation(right)])
    const merged = await item.storage.loadData()
    assert.equal(merged.notes[0].title, 'Left')
    assert.equal(merged.notes[0].body, 'Right')
    assert.equal(merged.settings.appearance.cornerRadius, 21)
    assert.equal(merged.settings.appearance.cleanToolbarIcons, !base.settings.appearance.cleanToolbarIcons)

    await item.storage.commitRendererProfileMutation(patch({ ...base, notes: [] }))
    await item.storage.commitRendererProfileMutation(left)
    assert.equal((await item.storage.loadData()).notes.length, 0)
  } finally {
    await item.cleanup()
  }
})

test('a corrupt native database is quarantined and recovered from the newest verified checkpoint', async () => {
  const item = await profileStorageFixture()
  try {
    const initial = await item.storage.loadData()
    await item.storage.saveData({ ...initial, settings: { ...initial.settings, theme: 'light' } })
    await item.storage.closeProfileStorage()
    const database = join(item.directory, 'ProfileStorage', 'profile.sqlite')
    await writeFile(database, 'corrupt profile')
    const restarted = await item.reloadStorage()
    assert.equal((await restarted.loadData()).settings.theme, 'light')
    const state = restarted.getStorageRecoveryState()
    assert.equal(state.active, true)
    assert.equal(await readFile(join(state.backupPath, 'profile.sqlite'), 'utf8'), 'corrupt profile')
    assert.ok((await readdir(item.directory)).some((name) => name.startsWith('ProfileStorage.invalid-')))
  } finally {
    await item.cleanup()
  }
})

test('private and borrowed ephemeral tab identities stay out of live storage and portable checkpoints', async () => {
  const item = await profileStorageFixture()
  try {
    const initial = await item.storage.loadData() as PersistedData
    const workspace = initial.workspaces[0]
    const ephemeral = { ...workspace, id: 'ephemeral-test', isPrivate: false, identity: { ...workspace.identity!, sessionMode: 'ephemeral' as const } }
    const original = initial.tabs[0]
    const secrets = ['https://private-tab.example/', 'https://borrowed-identity.example/']
    const next: PersistedData = {
      ...initial,
      workspaces: [...initial.workspaces, ephemeral],
      tabs: [...initial.tabs,
        { ...original, id: 'ephemeral-tab', workspaceId: ephemeral.id, url: secrets[0] },
        { ...original, id: 'borrowed-tab', identityWorkspaceId: ephemeral.id, url: secrets[1] }]
    }
    await item.storage.commitRendererProfileMutation(item.mutations.diffRendererProfile(initial, next))
    const db = new DatabaseSync(join(item.directory, 'ProfileStorage', 'profile.sqlite'), { readOnly: true })
    try {
      const rows = db.prepare("SELECT id FROM profile_records WHERE collection='tabs'").all()
      assert.deepEqual(rows.map((row) => row.id), [original.id])
    } finally {
      db.close()
    }
    await item.storage.checkpointProfileCompatibility()
    const portable = await readFile(join(item.directory, 'vast-data.json'), 'utf8')
    for (const secret of secrets) assert.ok(!portable.includes(secret))
  } finally {
    await item.cleanup()
  }
})

test('WAL commits survive a killed helper and transaction tokens make a retry idempotent', async () => {
  const item = await profileStorageFixture()
  const active = join(item.directory, 'ProfileStorage')
  const database = join(active, 'profile.sqlite')
  const executable = join(process.cwd(), '.vast-build', 'vast-profile', process.platform + '-' + process.arch,
    process.platform === 'win32' ? 'vast-profile.exe' : 'vast-profile')
  const worker = () => {
    const child = spawn(executable, [database], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    const stopped = once(child, 'close')
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    return {
      async request(request: object) {
        child.stdin.write(JSON.stringify(request) + '\n')
        const reply = await lines.next()
        assert.ok(!reply.done)
        return JSON.parse(reply.value)
      },
      async stop(kill = false) {
        if (kill) child.kill()
        else child.stdin.end()
        await stopped
      }
    }
  }
  let child: ReturnType<typeof worker> | undefined
  try {
    await mkdir(active)
    const base = structuredClone(item.constants.DEFAULT_DATA)
    child = worker()
    const seed = { action: 'commit', revision: 0, token: 'first', change: item.mutations.diffNativeProfile(null, base) }
    assert.equal((await child.request(seed)).revision, 1)
    const changed = { ...base, sidebarCollapsed: !base.sidebarCollapsed }
    const transaction = { action: 'commit', revision: 1, token: 'retry-token', change: item.mutations.diffNativeProfile(base, changed) }
    assert.equal((await child.request(transaction)).revision, 2)
    await child.stop(true)
    child = undefined
    assert.ok((await stat(database + '-wal')).size > 0)
    child = worker()
    assert.equal((await child.request({ action: 'read' })).data.sidebarCollapsed, changed.sidebarCollapsed)
    assert.equal((await child.request(transaction)).revision, 2)
    assert.match((await child.request({ ...transaction, token: 'stale-token' })).error, /revision changed/)
  } finally {
    await child?.stop()
    await item.cleanup()
  }
})
