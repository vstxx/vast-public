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
  PasswordStore: new (crypto: PasswordCrypto, path: string, domain: (host: string) => string, now?: () => number) => PasswordStoreType
  encryptionStatus: (crypto: PasswordCrypto) => { available: boolean }
}
const { matchOrigins, signonOrigin } = load(join(root, 'src/main/passwords/password-origin.ts'))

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

// "Last two labels" is enough for these test hosts.
const domainOf = (host: string): string => host.split('.').slice(-2).join('.')

function store(crypto = fakeCrypto()): { store: PasswordStoreType; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'vast-passwords-test-'))
  const file = join(dir, 'passwords.json')
  let time = 1_000
  return { store: new PasswordStore(crypto, file, domainOf, () => (time += 10)), file }
}

test('saved usernames, passwords and notes are encrypted on disk', async () => {
  const { store: passwords, file } = store()
  await passwords.save({ origin: 'https://example.com/login', username: 'alice@example.com', password: 'Tr0ub4dor&3', note: 'work account' })
  const raw = readFileSync(file, 'utf8')
  for (const secret of ['alice@example.com', 'Tr0ub4dor&3', 'work account']) assert.ok(!raw.includes(secret), `${secret} stored in clear`)
  assert.ok(raw.includes('https://example.com'), 'the origin stays readable for matching')
  const [item] = await passwords.list()
  assert.equal(item.origin, 'https://example.com')
  assert.equal(item.username, 'alice@example.com')
  assert.equal(item.note, 'work account')
  assert.equal(await passwords.password(item.id), 'Tr0ub4dor&3')
})

test('a login is saved once, updated when the password changes and left alone when unchanged', async () => {
  const { store: passwords } = store()
  assert.equal((await passwords.save({ origin: 'https://example.com', username: 'alice', password: 'one-password' })).action, 'saved')
  assert.equal((await passwords.plan({ origin: 'https://example.com', username: 'ALICE ', password: 'one-password' })).action, 'unchanged')
  const updated = await passwords.save({ origin: 'https://example.com', username: 'alice', password: 'two-password' })
  assert.equal(updated.action, 'updated')
  assert.equal((await passwords.list()).length, 1)
  assert.equal(await passwords.password((await passwords.list())[0].id), 'two-password')
  assert.equal((await passwords.save({ origin: 'https://example.com', username: 'bob', password: 'bob-password' })).action, 'saved')
  assert.equal((await passwords.list()).length, 2)
})

test('an empty username is not merged into an existing account', async () => {
  const { store: passwords } = store()
  await passwords.save({ origin: 'https://example.com', username: 'alice', password: 'secret-1' })
  assert.equal((await passwords.plan({ origin: 'https://example.com', username: '', password: 'other' })).action, 'ignored')
})

test('logins are offered on their site, as related logins on other subdomains, never from https on http', async () => {
  const { store: passwords } = store()
  await passwords.save({ origin: 'https://accounts.example.com', username: 'alice', password: 'secret-1' })
  await passwords.save({ origin: 'http://old.example.com', username: 'legacy', password: 'secret-2' })
  const exact = await passwords.matching('https://accounts.example.com/signin?next=/')
  assert.deepEqual(plain(exact.map((match) => [match.username, match.match])), [['alice', 'exact']])
  const related = await passwords.matching('https://www.example.com/login')
  assert.deepEqual(plain(related.map((match) => [match.username, match.match])), [['alice', 'related']])
  assert.ok(!(await passwords.matching('http://accounts.example.com/')).some((match) => match.username === 'alice'), 'https logins are not offered on http')
  assert.deepEqual(plain((await passwords.matching('https://old.example.com/')).map((match) => [match.username, match.match])), [['legacy', 'exact'], ['alice', 'related']], 'http logins follow the site to https; exact matches come first')
  assert.deepEqual(plain(await passwords.matching('https://example.org/')), [])
})

test('HTTP sign-in logins match only their origin and realm', async () => {
  const { store: passwords } = store()
  await passwords.save({ origin: 'https://intranet.example.com', kind: 'http-auth', realm: 'Staff', username: 'alice', password: 'secret' })
  assert.equal((await passwords.matching('https://intranet.example.com', 'http-auth', 'Staff')).length, 1)
  assert.equal((await passwords.matching('https://intranet.example.com', 'http-auth', 'Admin')).length, 0)
  assert.equal((await passwords.matching('https://intranet.example.com')).length, 0, 'not offered in page forms')
})

test('editing a saved login cannot move it to another site', async () => {
  const { store: passwords } = store()
  const saved = await passwords.save({ origin: 'https://bank.example', username: 'alice', password: 'secret-1' })
  assert.equal(saved.action, 'saved')
  const id = (await passwords.list())[0].id
  const edited = await passwords.update(id, { username: 'alice2', password: 'secret-2', note: 'n', ...({ origin: 'https://attacker.example' } as object) })
  assert.equal(edited.origin, 'https://bank.example')
  assert.equal(edited.username, 'alice2')
  assert.equal(await passwords.password(id), 'secret-2')
  await passwords.save({ origin: 'https://bank.example', username: 'bob', password: 'secret-3' })
  await assert.rejects(passwords.update(id, { username: 'BOB' }), /already saved/)
})

test('only http and https sites can be saved', async () => {
  const { store: passwords } = store()
  for (const origin of ['file:///C:/login.html', 'vast://passwords', 'javascript:alert(1)', 'not a url']) {
    await assert.rejects(passwords.save({ origin, username: 'a', password: 'b' }))
  }
  assert.equal(signonOrigin('https://Example.COM:443/x'), 'https://example.com')
  assert.equal(signonOrigin('http://example.com:8080/x'), 'http://example.com:8080')
})

test('never-saved sites, import and export', async () => {
  const { store: passwords } = store()
  await passwords.setNeverSaved('https://news.example.com/login', true)
  assert.equal(await passwords.isNeverSaved('https://news.example.com'), true)
  const result = await passwords.importLogins([
    { url: 'https://a.example.com/login', username: 'one', password: 'p1' },
    { url: 'https://a.example.com/', username: 'one', password: 'p1' },
    { url: 'notes://x', username: 'x', password: 'y' },
    { url: 'https://b.example.com', username: 'two', password: '' }
  ])
  assert.deepEqual(plain(result), { added: 1, updated: 0, unchanged: 1, skipped: 2 })
  const exported = await passwords.exportLogins()
  assert.deepEqual(plain(exported.map((item) => [item.url, item.username, item.password])), [['https://a.example.com', 'one', 'p1']])
  // Saving a login for a never-saved site by hand removes it from that list.
  await passwords.save({ origin: 'https://news.example.com', username: 'me', password: 'x' })
  assert.equal(await passwords.isNeverSaved('https://news.example.com'), false)
})

test('checkup finds weak and reused passwords', async () => {
  const { store: passwords } = store()
  await passwords.save({ origin: 'https://a.example', username: 'u', password: 'password1' })
  await passwords.save({ origin: 'https://b.example', username: 'u', password: 'Same-Strong-Pass-42' })
  await passwords.save({ origin: 'https://c.example', username: 'u', password: 'Same-Strong-Pass-42' })
  const items = await passwords.list()
  const idFor = (origin: string): string => items.find((item) => item.origin === origin)!.id
  const insights = await passwords.insights()
  assert.deepEqual(plain(insights.weak), [idFor('https://a.example')])
  assert.deepEqual(plain([...insights.reused].sort()), [idFor('https://b.example'), idFor('https://c.example')].sort())
})

test('Linux without a keyring (safeStorage basic_text) is refused', async () => {
  assert.equal(encryptionStatus(fakeCrypto('basic_text')).available, false)
  assert.equal(encryptionStatus(fakeCrypto('gnome_libsecret')).available, true)
  assert.equal(encryptionStatus(fakeCrypto(undefined, false)).available, false)
  const { store: passwords } = store(fakeCrypto('basic_text'))
  await assert.rejects(passwords.save({ origin: 'https://example.com', username: 'a', password: 'b' }), /keyring/)
})

test('an unreadable passwords file is kept aside, not overwritten', async () => {
  const { store: passwords, file } = store()
  writeFileSync(file, '{ not json')
  assert.deepEqual(plain(await passwords.list()), [])
  const dir = join(file, '..')
  assert.ok(readdirSync(dir).some((name) => name.startsWith('passwords.json.unreadable-')))
})

test('origin matching rules', () => {
  assert.equal(matchOrigins('https://example.com', 'https://example.com', domainOf), 'exact')
  assert.equal(matchOrigins('http://example.com', 'https://example.com', domainOf), 'exact')
  assert.equal(matchOrigins('https://example.com', 'http://example.com', domainOf), undefined)
  assert.equal(matchOrigins('https://a.example.com', 'https://b.example.com', domainOf), 'related')
  assert.equal(matchOrigins('https://a.example.com:8443', 'https://b.example.com', domainOf), undefined)
  assert.equal(matchOrigins('https://10.0.0.1', 'https://10.0.0.2', domainOf), undefined)
})
