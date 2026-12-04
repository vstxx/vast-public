import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { modelUrl, type CatalogFile, type CatalogPair } from '../../resources/first-party-extensions/translator-for-vast/src/shared/catalog.ts'
import { ModelStore } from '../../resources/first-party-extensions/translator-for-vast/src/engine/model-store.ts'

test('model commits survive simultaneous installs, deletion and cancellation', async (t) => {
  const cachesByName = new Map<string, Map<string, Response>>()
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const bytes = files.get(url)
    if (!bytes) throw new Error(`Unexpected fixture URL: ${url}`)
    if (stall && url === modelUrl(stall)) {
      stalled?.()
      return new Promise<Response>((_, reject) => {
        options.signal!.addEventListener('abort', () => reject(options.signal!.reason), { once: true })
      })
    }
    return new Response(new Uint8Array(bytes), { headers: { 'content-length': String(bytes.length) } })
  })
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      async open(name: string) {
        let entries = cachesByName.get(name)
        if (!entries) cachesByName.set(name, entries = new Map())
        const cache = entries
        return {
          match: async (key: string) => cache.get(key)?.clone(),
          put: async (key: string, response: Response) => { cache.set(key, response) },
          delete: async (key: string) => cache.delete(key)
        }
      },
      delete: async (name: string) => cachesByName.delete(name)
    }
  })
  t.after(() => Reflect.deleteProperty(globalThis, 'caches'))

  const files = new Map<string, Buffer>()
  let stall: CatalogFile | undefined
  let stalled: (() => void) | undefined
  function file(name: string): CatalogFile {
    const content = Buffer.from(name)
    const compressed = gzipSync(content)
    const entry = {
      name, path: `models/fixture/release/exported/${name}.gz`, bytes: content.length,
      gzipBytes: compressed.length, sha256: createHash('sha256').update(content).digest('hex')
    }
    files.set(modelUrl(entry), compressed)
    return entry
  }
  const vocab = file('shared-vocab')
  const pl: CatalogPair = { source: 'en', target: 'pl', version: '3.0', architecture: null, files: { model: file('pl-model'), vocab } }
  const de: CatalogPair = { ...pl, target: 'de', files: { model: file('de-model'), vocab } }
  const store = new ModelStore(() => undefined)
  await Promise.all([store.download(pl), store.download(de)])
  const restarted = new ModelStore(() => undefined)
  assert.deepEqual((await restarted.listInstalled({ 'en-pl': pl, 'en-de': de })).map((entry) => entry.pairKey), ['en-de', 'en-pl'])

  await restarted.deletePair('en-pl', pl)
  assert.equal(await restarted.isInstalled(de), true)
  assert.equal(await restarted.isInstalled(pl), false)
  assert.equal(Buffer.from((await restarted.read(de)).vocab!).toString(), 'shared-vocab')

  stall = pl.files.model
  const fetchStarted = new Promise<void>((resolve) => { stalled = resolve })
  const download = restarted.download(pl)
  const cancelled = assert.rejects(download, { code: 'cancelled' })
  await fetchStarted
  await restarted.deleteAll()
  await cancelled
  assert.equal(cachesByName.size, 0)
  stall = undefined
  await restarted.download(pl)
  assert.equal(await restarted.isInstalled(pl), true)
  assert.equal(await restarted.isInstalled(de), false)
})
