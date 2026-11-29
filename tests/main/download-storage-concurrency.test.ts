import assert from 'node:assert/strict'
import test from 'node:test'
import { profileStorageFixture } from '../fixtures/profile-storage.ts'

test('simultaneous downloads preserve the newest queued renderer settings and main-owned history', async () => {
  const { storage, holdCommit, cleanup } = await profileStorageFixture()
  try {
    const data = await storage.loadData()
    const gate = holdCommit()
    const first = storage.saveRendererData({...data, settings: {...data.settings, appearance: {...data.settings.appearance, cornerRadius: 21}}})
    await gate.entered
    const newest = storage.saveRendererData({...data, settings: {...data.settings, appearance: {...data.settings.appearance, cornerRadius: 36}}})
    await new Promise(resolve => setImmediate(resolve))
    const item = (id: string) => ({id, filename:id+'.bin',url:'https://example.test/file',receivedBytes:100,totalBytes:100,state:'completed',startedAt:Date.now(),updatedAt:Date.now(),sourcePartition:'persist:isolated'})
    const downloads = [storage.upsertDownload(item('one')),storage.upsertDownload(item('two'))]
    await new Promise(resolve => setImmediate(resolve))
    gate.release()
    await Promise.all([first,newest,...downloads])
    let stored = JSON.parse(JSON.stringify(await storage.loadData()))
    assert.equal(stored.settings.appearance.cornerRadius,36)
    assert.deepEqual(stored.downloads.map((v: any)=>v.id).sort(),['one','two'])
    // Renderer reload/autosave can still contain an old list or private live data.
    await storage.saveRendererData({...stored,downloads:[item('private-never-durable')]})
    stored = JSON.parse(JSON.stringify(await storage.loadData()))
    assert.deepEqual(stored.downloads.map((v: any)=>v.id).sort(),['one','two'])
  } finally {
    await cleanup()
  }
})
