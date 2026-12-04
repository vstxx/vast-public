import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { ExtensionManager } from '../../src/main/extensions/extension-manager.ts'
import { chromeExtensionId, validateExtensionManifest } from '../../src/main/extensions/extension-manifest.ts'
import type { ExtensionSessionLike } from '../../src/main/extensions/extension-types.ts'
import { ICLOUD_PASSWORDS_EXTENSION_ID, type ICloudUpstreamClient } from '../../src/main/extensions/icloud-upstream.ts'
import type { Workspace } from '../../src/shared/types.ts'
import { createVextPackage } from '../../src/shared/vext-format.ts'

const fixturePath = resolve('tests/fixtures/extensions/content-script-basic')
const managedId = 'abcdefghijklmnopabcdefghijklmnop'
const manifestKey = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAk4xPYZla5XqlDN0PPiLCQAYRqdaR06jSl3sntEE5jHoe7XldFqhsdBSp4L8mozwjCwi6z5YtEpTV1L2k4WYmDuiwoH7YKGlQD/YbC8QMcPvGLWOr8WYfXWtECKv0Nx7Tahk8nCIDWgJVm8YmPIDhPv4o5VVrq6aUveCKvTOskHWFyRzSTC2VKpzIVX7F65UzqqOmqLfMpo6lfaLcKSC7G6oQLA/wS7hcGZEwZ11si6XWR4o/hDuUSt6zdacy/sc7H80eH3lMnEmvb6HoB7+KvxfGIU7dqRmhA/w/X0qkiIJYeoo4tZrNxBj7TTLz9hnHUbMRwJqsoIU+pkoprgFWDQIDAQAB'

const workspace = (id: string): Pick<Workspace, 'id' | 'isPrivate' | 'identity'> => ({
  id,
  isPrivate: false,
  identity: { sessionMode: 'isolated', proxyMode: 'system', proxyServer: '', proxyBypassRules: '<local>' }
})

function fakeRuntime(): ExtensionSessionLike & { loadedVersions: string[] } {
  const loaded = new Map<string, Electron.Extension>()
  const runtime = {
    loadedVersions: [] as string[],
    isPersistent: () => true,
    extensions: {
      async loadExtension(path: string) {
        const validated = await validateExtensionManifest(path)
        const id = chromeExtensionId(validated.rootPath, validated.manifest.key)
        runtime.loadedVersions.push(validated.manifest.version)
        const extension = { id, name: validated.manifest.name, version: validated.manifest.version, path } as Electron.Extension
        loaded.set(id, extension)
        return extension
      },
      removeExtension(id: string) { loaded.delete(id) },
      getExtension(id: string) { return loaded.get(id) ?? null }
    }
  }
  return runtime as ExtensionSessionLike & { loadedVersions: string[] }
}

function upstreamPackage(version: string, hash: string, manifest: Record<string, unknown> = {}) {
  return {
    extensionId: ICLOUD_PASSWORDS_EXTENSION_ID,
    version,
    packageSha256: hash.repeat(64),
    files: new Map([['manifest.json', new TextEncoder().encode(JSON.stringify({ manifest_version: 3, name: 'Synthetic upstream fixture', version, key: manifestKey, permissions: ['storage'], ...manifest }))]])
  }
}

async function installUpstream(root: string, latest: (current?: string) => Promise<unknown>) {
  const runtime = fakeRuntime()
  const manager = new ExtensionManager({ userDataRoot: root, sessionProvider: () => runtime, upstreamClient: { latest } as unknown as ICloudUpstreamClient })
  await manager.initialize([workspace('one')])
  const internals = manager as unknown as {
    hubClient: { details: () => Promise<unknown> }
    managedStore: { stageUpstreamPackage: (...args: unknown[]) => Promise<unknown>; rollbackRuntime: (...args: unknown[]) => Promise<void> }
  }
  internals.hubClient = {
    details: async () => ({
      id: ICLOUD_PASSWORDS_EXTENSION_ID, slug: 'icloud-passwords', name: 'iCloud Passwords', summary: 's', description: 'd',
      publisher: { id: 'publisher_upstreamappleinc', name: 'Apple', verified: false }, category: 'password-managers', kind: 'chrome',
      version: '3.3.0', updatedAt: '2026-09-25T00:00:00.000Z', downloads: 0, distribution: 'upstream',
      sourceRef: `Chrome Web Store ${ICLOUD_PASSWORDS_EXTENSION_ID}`, dataPractice: 'external-processing', screenshots: [],
      permissions: { chrome: ['storage'], hosts: [], vast: [] }, installed: false
    })
  }
  const preview = await manager.prepareHubInstall(ICLOUD_PASSWORDS_EXTENSION_ID)
  await manager.installPrepared(preview.token)
  return { manager, runtime, internals }
}

test('a downloaded release that is rejected is not staged again by background checks, but a manual check retries it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vast-extension-update-rejected-'))
  try {
    // 3.4.0 arrives intact but its manifest is unusable (no name).
    const { manager, internals } = await installUpstream(root, async (current) => current === '3.3.0' ? upstreamPackage('3.4.0', 'b', { name: '' }) : upstreamPackage('3.3.0', 'a'))
    const stage = internals.managedStore.stageUpstreamPackage.bind(internals.managedStore)
    let staged = 0
    internals.managedStore.stageUpstreamPackage = async (...args) => { staged += 1; return stage(...args) }

    const [failed] = await manager.checkForUpdates()
    assert.equal(failed?.version, '3.3.0', 'the installed version keeps running')
    assert.equal(failed?.update.state, 'failed')
    assert.equal(failed?.update.availableVersion, '3.4.0')
    assert.equal(staged, 1)

    const [skipped] = await manager.checkForUpdates()
    assert.equal(skipped?.update.state, 'failed')
    assert.match(skipped?.update.error ?? '', /previously failed/)
    assert.equal(staged, 1, 'background checks do not fetch the rejected release again')

    await manager.checkForUpdates(ICLOUD_PASSWORDS_EXTENSION_ID, { retryFailed: true })
    assert.equal(staged, 2, 'a check the user asks for tries the release again')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a check that cannot reach the server keeps an update waiting for approval', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vast-extension-update-offline-'))
  try {
    let offline = false
    const { manager } = await installUpstream(root, async (current) => {
      if (offline) throw new Error('getaddrinfo ENOTFOUND clients2.google.com')
      return current === '3.3.0' ? upstreamPackage('3.4.0', 'b', { permissions: ['storage', 'tabs'] }) : upstreamPackage('3.3.0', 'a')
    })
    const [pending] = await manager.checkForUpdates()
    assert.equal(pending?.update.state, 'pending-approval')
    assert.equal(pending?.update.availableVersion, '3.4.0')

    offline = true
    const [stillPending] = await manager.checkForUpdates()
    assert.equal(stillPending?.update.state, 'pending-approval')
    assert.equal(stillPending?.update.availableVersion, '3.4.0')
    assert.match(stillPending?.update.error ?? '', /ENOTFOUND/)

    offline = false
    const approved = await manager.approveUpdate(ICLOUD_PASSWORDS_EXTENSION_ID)
    assert.equal(approved.version, '3.4.0')
    assert.equal(approved.update.state, 'up-to-date')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a failed rollback rebuilds the previous version from its verified archive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vast-extension-update-rollback-'))
  const runtime = fakeRuntime()
  const load = runtime.extensions.loadExtension
  runtime.extensions.loadExtension = async (path, options) => {
    if ((await validateExtensionManifest(path)).manifest.version === '2.0.0') throw new Error('Simulated candidate startup failure')
    return load(path, options)
  }
  const manager = new ExtensionManager({ userDataRoot: root, sessionProvider: () => runtime })
  const writePackage = async (version: string) => {
    const manifest = JSON.parse(await readFile(join(fixturePath, 'manifest.json'), 'utf8')) as Record<string, unknown>
    const bytes = await createVextPackage({ extensionId: managedId, version, publisherId: null, files: new Map([
      ['content.js', new Uint8Array(await readFile(join(fixturePath, 'content.js')))],
      ['manifest.json', new TextEncoder().encode(JSON.stringify({ ...manifest, version }))]
    ]) })
    const output = join(root, `fixture-${version}.vext`)
    await writeFile(output, bytes)
    return output
  }
  try {
    await manager.initialize([workspace('one')])
    await manager.installPrepared((await manager.prepareLocalPackage(await writePackage('1.0.0'))).token)
    // The normal rollback fails, e.g. a file in the new copy is still locked.
    const internals = manager as unknown as { managedStore: { rollbackRuntime: () => Promise<void> } }
    internals.managedStore.rollbackRuntime = async () => { throw new Error('EBUSY: resource busy or locked') }

    const update = await manager.prepareLocalPackage(await writePackage('2.0.0'))
    await assert.rejects(manager.installPrepared(update.token), /previous version was restored.*Simulated candidate startup failure/)
    const [restored] = await manager.list()
    assert.equal(restored?.version, '1.0.0')
    assert.equal(restored?.runtimeState, 'loaded')
    assert.equal(runtime.loadedVersions.at(-1), '1.0.0', 'the files loaded are the previous release, not the failed one')
    const current = JSON.parse(await readFile(join(restored!.path, 'manifest.json'), 'utf8')) as { version: string }
    assert.equal(current.version, '1.0.0')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('background checks follow wall-clock time; manual checks may retry a failed release', async () => {
  const main = await readFile(resolve('src/main/main.ts'), 'utf8')
  const ipc = await readFile(resolve('src/main/ipc/extensions.ts'), 'utf8')
  assert.match(main, /Date\.now\(\) < nextExtensionUpdateCheckAt/)
  assert.match(main, /setInterval\(checkExtensionUpdatesIfDue, 60 \* 60_000\)/)
  assert.match(main, /retry \? EXTENSION_UPDATE_RETRY_MS : EXTENSION_UPDATE_INTERVAL_MS/)
  assert.match(ipc, /checkForUpdates\(id as string \| undefined, \{ retryFailed: true \}\)/)
})
