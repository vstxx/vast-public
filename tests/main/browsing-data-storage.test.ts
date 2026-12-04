import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { profileStorageFixture as fixture } from '../fixtures/profile-storage.ts'

const HOUR = 3_600_000
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value))

test('Clear on exit settings: the old cookie switch becomes the same three categories', async () => {
  const item = await fixture()
  try {
    const base = await item.storage.loadData()
    const migrate = (privacy: Record<string, unknown>) => item.storage.migrateData({ ...plain(base), settings: { ...plain(base.settings), privacy: { ...plain(base.settings.privacy), ...privacy } } }).settings.privacy
    const legacyOn = migrate({ clearCookiesOnExit: true, clearOnExit: undefined })
    assert.deepEqual(plain(legacyOn.clearOnExit), ['cookies', 'siteStorage', 'cache'])
    assert.equal(legacyOn.clearCookiesOnExit, true)
    const legacyOff = migrate({ clearCookiesOnExit: false, clearOnExit: undefined })
    assert.deepEqual(plain(legacyOff.clearOnExit), [])
    // A saved list wins over the old switch and is cleaned.
    const current = migrate({ clearCookiesOnExit: true, clearOnExit: ['history', 'permissions', 'nope', 'history'] })
    assert.deepEqual(plain(current.clearOnExit), ['history'])
    assert.equal(current.clearCookiesOnExit, false, 'the old switch follows the cookie category for older builds')
  } finally { await item.cleanup() }
})

test('deleting a time range prunes the live profile and every Vast backup the same way', async () => {
  const item = await fixture()
  try {
    const now = Date.now()
    const history = [
      { id: 'recent', title: 'Recent', url: 'https://recent.test/', visitCount: 2, lastVisitedAt: now - 5 * 60_000 },
      { id: 'older', title: 'Older', url: 'https://older.test/', visitCount: 9, lastVisitedAt: now - 3 * 24 * HOUR }
    ]
    const siteMemory = [{ origin: 'https://recent.test', hostname: 'recent.test', zoom: 1.2, visitCount: 4, lastUsedAt: now - 60_000, updatedAt: now - 60_000 }]
    const initial = await item.storage.loadData()
    await item.storage.saveData({ ...initial, history, siteMemory })

    const backups = join(item.directory, 'storage-backups')
    await fs.mkdir(backups, { recursive: true })
    const backup = { schemaVersion: 9, history, siteMemory, bookmarks: [{ id: 'keep' }] }
    await fs.writeFile(join(backups, 'rolling-17000000000001.json'), JSON.stringify(backup))
    await fs.writeFile(join(backups, 'pre-import-17000000000002.json'), JSON.stringify({ ...backup, siteMemory: [] }))
    await fs.writeFile(join(backups, 'invalid-17000000000003.json'), '{ not json')

    const result = await item.storage.deleteStoredBrowsingData(['history', 'siteMemory'], now - HOUR)
    assert.deepEqual(plain(result), { removed: 2, scrubbed: 2, skipped: 1 })

    const live = await item.storage.loadData()
    assert.deepEqual(plain(live.history.map((entry: any) => entry.id)), ['older'])
    assert.deepEqual(plain(live.siteMemory), [])
    const reloaded = await (await item.reloadStorage()).loadData()
    assert.deepEqual(plain(reloaded.history.map((entry: any) => entry.id)), ['older'], 'the deletion is durable')

    const rolling = JSON.parse(await fs.readFile(join(backups, 'rolling-17000000000001.json'), 'utf8'))
    assert.deepEqual(rolling.history.map((entry: any) => entry.id), ['older'])
    assert.deepEqual(rolling.siteMemory, [])
    assert.deepEqual(rolling.bookmarks, [{ id: 'keep' }])
    const preImport = JSON.parse(await fs.readFile(join(backups, 'pre-import-17000000000002.json'), 'utf8'))
    assert.deepEqual(preImport.history.map((entry: any) => entry.id), ['older'])
    assert.equal(await fs.readFile(join(backups, 'invalid-17000000000003.json'), 'utf8'), '{ not json')
    assert.deepEqual((await fs.readdir(backups)).filter((name) => name.endsWith('.tmp')), [])
  } finally { await item.cleanup() }
})

test('Clear on exit runs after windows flush, keeps extension storage and survives crashes', () => {
  const main = readFileSync(new URL('../../src/main/main.ts', import.meta.url), 'utf8')
  const sessions = readFileSync(new URL('../../src/main/sessions.ts', import.meta.url), 'utf8')
  const privacy = readFileSync(new URL('../../src/main/ipc/privacy.ts', import.meta.url), 'utf8')
  assert.match(main, /app\.on\('will-quit'[\s\S]*runClearOnExit\(\)\.then\(\(\) => closeProfileStorage\(\)\)/)
  assert.match(main, /CLEAR_ON_EXIT_TIMEOUT_MS[\s\S]*startupHealth\.markUncleanExit\(\)/)
  assert.match(main, /previousExitClean === false && data\.settings\.privacy\.clearOnExit\.length > 0[\s\S]*clearProfileBrowsingDataOnExit/)
  assert.match(main, /tabRequestsReady = clearOnExitAfterCrash[\s\S]*clearWebsiteBrowsingDataOnExit[\s\S]*holdTabRequestsUntil\(tabRequestsReady\)/)
  // Website data is removed by type, never with an empty clearData() that
  // would wipe extension storage and service workers.
  assert.match(sessions, /excludeOrigins/)
  assert.match(sessions, /chrome-extension:\/\/\$\{id\}/)
  assert.match(privacy, /'vast:privacy:delete-browsing-data'[\s\S]*parseBrowsingDataRequest\(/)
})
