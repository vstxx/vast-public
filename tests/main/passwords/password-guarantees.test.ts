import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// Vast's password manager is only for sites that ask for a username and
// password natively (HTTP Basic or Digest) through Vast's own sign-in dialog.
// These checks keep it from growing back into a website form manager.

const root = fileURLToPath(new URL('../../../', import.meta.url))
const read = (path: string): string => readFileSync(join(root, path), 'utf8')
const signIns = read('src/main/passwords/site-sign-in-service.ts')
const certificates = read('src/main/passwords/client-certificate-service.ts')
const manager = read('src/main/passwords/password-manager.ts')
const ipc = read('src/main/ipc/passwords.ts')
const reauth = read('src/main/passwords/password-reauth.ts')
const guestPreload = read('src/preload/guest.ts')

function sources(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) return sources(path)
    return /\.(ts|tsx)$/.test(entry.name) ? [path] : []
  })
}

test('web pages never talk to the password manager', () => {
  assert.doesNotMatch(guestPreload, /password/i, 'the guest preload has no password code')
  for (const file of ['src/preload/password-forms.ts', 'src/preload/credential-form-parser.ts']) assert.equal(existsSync(join(root, file)), false, `${file} is gone`)
  for (const file of sources('src')) {
    const text = read(file)
    assert.doesNotMatch(text, /vast:passwords:(field|submitted|username|evidence|page|popup-key|suggestions|offer|accept)/, `${file} has no website form channel`)
    assert.doesNotMatch(text, /ipcMain\.on\('vast:passwords:/, `${file} listens to no page messages for passwords`)
  }
})

test('the manager only answers the browser\'s native sign-in requests', () => {
  assert.match(signIns, /app\.on\('login', \(event, contents, details, authInfo, callback\) => \{\s+if \(!contents \|\| contents\.isDestroyed\(\) \|\| !isRegisteredBrowserTab\(contents\)\) return\s+event\.preventDefault\(\)/)
  assert.match(certificates, /app\.on\('select-client-certificate', \(event, contents, url, certificates, callback\) => \{\s+if \(!contents \|\| contents\.isDestroyed\(\) \|\| certificates\.length === 0\) return\s+event\.preventDefault\(\)/)
})

test('"Remember" saves only a sign-in that worked, never a proxy or private one', () => {
  assert.match(signIns, /const usable = this\.store\.status\(\)\.available && this\.policy\.enabled\(\) && !authInfo\.isProxy/)
  assert.match(signIns, /const canRemember = usable && isDurableSession\(contents\.session\)/)
  assert.match(signIns, /remember: answer\.remember === true && pending\.request\.canRemember/)
  assert.match(signIns, /if \(this\.submitted\.get\(contentsId\) !== submitted\) return/, 'a new challenge in the failure window means the password was wrong')
  assert.match(signIns, /if \(!submitted\.remember \|\| !submitted\.durable/)
})

test('a password-manager extension does not switch the sign-in dialog off', () => {
  assert.doesNotMatch(manager, /extensionController|passwordSavingController|passwordManagerController|extensionManager/)
  assert.doesNotMatch(signIns, /extension/i)
  for (const file of sources('src/main/extensions')) assert.doesNotMatch(read(file), /passwordSavingController|passwordManagerController/, file)
})

test('only the window that showed a dialog can answer it or forget its sign-in', () => {
  const forget = signIns.slice(signIns.indexOf('async forget('), signIns.indexOf('async resolve('))
  assert.match(forget, /ownerWindowOf\(contents\)\?\.webContents !== host/)
  assert.match(forget, /entry\.origin !== pending\.origin \|\| \(entry\.realm \?\? ''\) !== \(pending\.realm \?\? ''\)/)
  const resolve = signIns.slice(signIns.indexOf('async resolve('), signIns.indexOf('private async succeeded('))
  assert.match(resolve, /ownerWindowOf\(contents\)\?\.webContents !== host/)
})

test('saved passwords never reach the renderer except to prefill their own dialog', () => {
  for (const channel of ['reveal', 'copy', 'add', 'update', 'import', 'set-never']) {
    assert.doesNotMatch(ipc, new RegExp(`handle\\('vast:passwords:${channel}'`), `no ${channel} channel`)
  }
  assert.match(ipc, /handle\('vast:passwords:export-legacy'/)
})

test('exporting the website passwords Vast 1.1.0 saved confirms the person first', () => {
  const body = ipc.slice(ipc.indexOf("handle('vast:passwords:export-legacy'"), ipc.indexOf("handle('vast:passwords:remove-legacy'"))
  assert.match(body, /await reauth\.verify\(/)
  // Falling back to an in-app confirmation is allowed only when Windows says it cannot verify.
  assert.match(body, /if \(outcome === 'cancelled' \|\| \(outcome === 'unavailable' && fallbackConfirmed !== true\)\) return \{ ok: false, reauth: outcome \}/)
  assert.ok(body.indexOf('reauth.verify') < body.indexOf('store.exportLegacy'), 'verification comes before decrypting')
})

test('the test-only reauth bypass needs the internal test harness and a test profile', () => {
  assert.match(reauth, /if \(!__VAST_INCLUDE_INTERNAL_TEST_HARNESS__ \|\| !process\.env\.VAST_TEST_USER_DATA_DIR\) return undefined/)
})
