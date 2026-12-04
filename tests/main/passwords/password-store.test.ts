import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import type { PasswordCrypto, PasswordStore as PasswordStoreType } from '../../../src/main/passwords/password-store.ts'

// Main-process modules use extensionless imports; load them as CommonJS.
const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../../../', import.meta.url))
const modules = new Map<string, Record<string, unknown>>()
function load(file: string): any {
  file = resolve(file)
  const cached = modules.get(file)
  if (cached) return cached
  const exports: Record<string, unknown> = {}
  modules.set(file, exports)
  const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  runInNewContext(code, {
    exports, process, console, Buffer, setTimeout, clearTimeout, URL, structuredClone, crypto: globalThis.crypto,
    require: (id: string) => id.startsWith('.') ? load(resolve(dirname(file), id.endsWith('.ts') ? id : `${id}.ts`)) : require(id)
  })
  return exports
}
const { PasswordStore, encryptionStatus } = load(join(root, 'src/main/passwords/password-store.ts')) as {
  PasswordStore: new (crypto: PasswordCrypto, path: string, now?: () => number) => PasswordStoreType
  encryptionStatus: (crypto: PasswordCrypto) => { available: boolean }
}
const { signonOrigin } = load(join(root, 'src/main/passwords/password-origin.ts'))

// Values from the loaded module come from another realm; compare plain copies.
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

// A reversible stand-in for safeStorage: values never appear in clear on disk.
const fakeCrypto = (backend?: string, available = true): PasswordCrypto => ({
  isAvailable: () => available,
  backend: () => backend,
  encrypt: (value) => `enc:${Buffer.from(value, 'utf8').reverse().toString('base64')}`,
  decrypt: (value) => {
    if (!value.startsWith('enc:')) throw new Error('not encrypted')
    return Buffer.from(value.slice(4), 'base64').reverse().toString('utf8')
  }
})

function store(crypto = fakeCrypto()): { store: PasswordStoreType; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'vast-passwords-test-'))
  const file = join(dir, 'passwords.json')
  let time = 1_000
  return { store: new PasswordStore(crypto, file, () => (time += 10)), file }
}

const enc = (value: string): string => fakeCrypto().encrypt(value)

/** passwords.json as Vast 1.1.0 left it: a website login, a site sign-in and a "Never" site. */
function legacyFile(file: string): void {
  writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    items: [
      { id: 'form-1', origin: 'https://shop.example', kind: 'form', username: enc('alice@example.com'), password: enc('Shop-Pass-1'), note: enc('main account'), createdAt: 1, updatedAt: 1, timesUsed: 3 },
      { id: 'auth-1', origin: 'https://intranet.example', kind: 'http-auth', realm: 'Staff', username: enc('alice'), password: enc('staff-secret'), createdAt: 1, updatedAt: 1, timesUsed: 1 }
    ],
    neverSaved: ['https://news.example']
  }))
}

test('a site sign-in is encrypted on disk and found only for its origin and realm', async () => {
  const { store: passwords, file } = store()
  assert.equal(await passwords.remember({ origin: 'https://intranet.example.com/private/', realm: 'Staff', username: 'alice', password: 'Tr0ub4dor&3' }), 'saved')
  const raw = readFileSync(file, 'utf8')
  for (const secret of ['alice', 'Tr0ub4dor&3']) assert.ok(!raw.includes(secret), `${secret} stored in clear`)
  assert.ok(raw.includes('https://intranet.example.com'), 'the origin stays readable for matching')
  assert.equal((await passwords.find('https://intranet.example.com', 'Staff'))?.password, 'Tr0ub4dor&3')
  assert.equal(await passwords.find('https://intranet.example.com', 'Admin'), undefined, 'another realm')
  assert.equal(await passwords.find('https://intranet.example.com', undefined), undefined, 'no realm is its own realm')
  assert.equal(await passwords.find('http://intranet.example.com', 'Staff'), undefined, 'https sign-ins never go to http')
  assert.equal(await passwords.find('https://www.example.com', 'Staff'), undefined, 'never on another host')
  const [item] = await passwords.list()
  assert.deepEqual(plain({ origin: item.origin, realm: item.realm, username: item.username }), { origin: 'https://intranet.example.com', realm: 'Staff', username: 'alice' })
  assert.equal('password' in item, false, 'the list never carries passwords')
})

test('a site and realm keep one sign-in: unchanged is left alone, a new one replaces it', async () => {
  const { store: passwords } = store()
  await passwords.remember({ origin: 'https://intranet.example', realm: 'Staff', username: 'alice', password: 'one' })
  assert.equal(await passwords.remember({ origin: 'https://intranet.example', realm: 'Staff', username: 'alice', password: 'one' }), 'unchanged')
  assert.equal(await passwords.remember({ origin: 'https://intranet.example', realm: 'Staff', username: 'bob', password: 'two' }), 'updated')
  const items = await passwords.list()
  assert.equal(items.length, 1)
  assert.equal(items[0].username, 'bob')
  assert.equal((await passwords.find('https://intranet.example', 'Staff'))?.password, 'two')
  assert.equal(await passwords.remember({ origin: 'https://intranet.example', realm: 'Admin', username: 'root', password: 'three' }), 'saved')
  assert.equal((await passwords.list()).length, 2)
})

test('only http and https sites can be saved', async () => {
  const { store: passwords } = store()
  for (const origin of ['file:///C:/login.html', 'vast://settings', 'javascript:alert(1)', 'not a url']) {
    await assert.rejects(passwords.remember({ origin, username: 'a', password: 'b' }))
  }
  await assert.rejects(passwords.remember({ origin: 'https://example.com', username: 'a', password: '' }), /empty/)
  assert.equal(signonOrigin('https://Example.COM:443/x'), 'https://example.com')
  assert.equal(signonOrigin('http://example.com:8080/x'), 'http://example.com:8080')
})

test('website passwords left by Vast 1.1.0 are never listed, found or touched, only exported or deleted', async () => {
  const { store: passwords, file } = store()
  legacyFile(file)
  assert.deepEqual(plain((await passwords.list()).map((item) => item.id)), ['auth-1'])
  assert.equal(await passwords.legacyCount(), 1)
  assert.equal(await passwords.find('https://shop.example', undefined), undefined, 'a website login never fills the sign-in dialog')
  assert.equal(await passwords.entry('form-1'), undefined)
  assert.equal(await passwords.remove('form-1'), false, 'deleting a site sign-in cannot delete a website password')

  // Saving a site sign-in rewrites the file without losing them.
  await passwords.remember({ origin: 'https://other.example', username: 'me', password: 'x' })
  const rewritten = JSON.parse(readFileSync(file, 'utf8'))
  assert.ok(rewritten.items.some((item: { id: string; password: string }) => item.id === 'form-1' && item.password === enc('Shop-Pass-1')), 'the website password is kept byte for byte')
  assert.deepEqual(rewritten.neverSaved, ['https://news.example'], 'a downgrade to 1.1.0 still finds its list')

  assert.deepEqual(plain(await passwords.exportLegacy()), [{ name: 'shop.example', url: 'https://shop.example', username: 'alice@example.com', password: 'Shop-Pass-1', note: 'main account' }])
  assert.equal(await passwords.removeLegacy(), 1)
  assert.equal(await passwords.legacyCount(), 0)
  assert.deepEqual(plain((await passwords.list()).map((item) => item.origin)), ['https://intranet.example', 'https://other.example'], 'site sign-ins stay')
  const after = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(after.items.some((item: { kind: string }) => item.kind === 'form'), false)
  assert.deepEqual(after.neverSaved, [])
  assert.equal(await passwords.removeLegacy(), 0)
})

test('Linux without a keyring (safeStorage basic_text) is refused', async () => {
  assert.equal(encryptionStatus(fakeCrypto('basic_text')).available, false)
  assert.equal(encryptionStatus(fakeCrypto('gnome_libsecret')).available, true)
  assert.equal(encryptionStatus(fakeCrypto(undefined, false)).available, false)
  const { store: passwords } = store(fakeCrypto('basic_text'))
  await assert.rejects(passwords.remember({ origin: 'https://example.com', username: 'a', password: 'b' }), /keyring/)
  await assert.rejects(passwords.exportLegacy(), /keyring/)
})

test('an unreadable passwords file is kept aside, not overwritten', async () => {
  const { store: passwords, file } = store()
  writeFileSync(file, '{ not json')
  assert.deepEqual(plain(await passwords.list()), [])
  const dir = join(file, '..')
  assert.ok(readdirSync(dir).some((name) => name.startsWith('passwords.json.unreadable-')))
})

