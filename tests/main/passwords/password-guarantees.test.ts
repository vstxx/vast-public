import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')
const service = read('../../../src/main/passwords/password-service.ts')
const ipc = read('../../../src/main/ipc/passwords.ts')
const reauth = read('../../../src/main/passwords/password-reauth.ts')
const forms = read('../../../src/preload/password-forms.ts')
const suggestions = read('../../../src/renderer/components/passwords/PasswordSuggestions.tsx')

test('only a browser tab\'s main frame on an http(s) page talks to the password manager', () => {
  const guard = service.slice(service.indexOf('private guestOrigin('), service.indexOf('private withGuest('))
  assert.match(guard, /isRegisteredBrowserTab\(contents\)/)
  assert.match(guard, /event\.senderFrame !== contents\.mainFrame/)
  assert.match(guard, /signonOrigin\(event\.senderFrame\.url\)/)
})

test('a password is sent to a page only for the account picked, on the site it was offered for', () => {
  const accept = service.slice(service.indexOf('async accept('), service.indexOf('setPopupState('))
  assert.match(accept, /this\.ownerOf\(contents\)\?\.webContents !== host/, 'only the window that showed the list can answer it')
  assert.match(accept, /signonOrigin\(contents\.getURL\(\)\) !== session\.origin/, 'the page must still be on that origin')
  assert.match(accept, /!session\.accountIds\.has\(choice\)/, 'only accounts that were offered')
  assert.match(accept, /matchOrigins\(entry\.origin, session\.origin, getDomain\)/)
  // The page never receives the list of saved accounts.
  assert.doesNotMatch(forms, /suggestions|accountIds/)
  assert.match(suggestions, /window\.vast\.passwords\.accept\(session, item\.id\)/)
})

test('pages cannot fake input: only trusted events count as typing or submitting', () => {
  assert.match(forms, /if \(!\(event\.target instanceof HTMLInputElement\) \|\| !event\.isTrusted\) return/)
  assert.match(forms, /if \(event\.isTrusted && event\.target instanceof Element\) submit\(event\.target\)/)
  assert.match(forms, /if \(!event\.isTrusted\) return/)
})

test('revealing, copying, editing and exporting passwords confirm the person first', () => {
  for (const channel of ['vast:passwords:reveal', 'vast:passwords:update', 'vast:passwords:export']) {
    const start = ipc.indexOf(`handle('${channel}'`)
    const body = ipc.slice(start, ipc.indexOf("handle('", start + 10))
    assert.match(body, /await verify\(/, `${channel} verifies`)
  }
  const copy = ipc.slice(ipc.indexOf("handle('vast:passwords:copy'"), ipc.indexOf("handle('vast:passwords:add'"))
  assert.match(copy, /verify\('Vast wants to copy a saved password\.'/)
  // Falling back to an in-app confirmation is allowed only when Windows says it cannot verify.
  assert.match(ipc, /if \(outcome === 'unavailable' && fallbackConfirmed === true\) return \{ ok: true \}/)
})

test('the test-only reauth bypass needs the internal test harness and a test profile', () => {
  assert.match(reauth, /if \(!__VAST_INCLUDE_INTERNAL_TEST_HARNESS__ \|\| !process\.env\.VAST_TEST_USER_DATA_DIR\) return undefined/)
})

test('a browser extension that took over password saving turns Vast\'s manager off', () => {
  const manager = read('../../../src/main/passwords/password-manager.ts')
  assert.match(manager, /offerToSave: async \(contents: WebContents\) => isDurableSession\(contents\.session\) && options\.settings\(\)\.passwords\.offerToSave && !await options\.extensionController\(contents\.session\)/)
  assert.match(manager, /autofill: async \(contents: WebContents\) => options\.settings\(\)\.passwords\.autofill && !await options\.extensionController\(contents\.session\)/)
})

test('site sign-in dialogs and client certificates are handled by Vast, not auto-answered', () => {
  assert.match(service, /app\.on\('login', \(event, contents, details, authInfo, callback\) => \{/)
  assert.match(service, /app\.on\('select-client-certificate', \(event, contents, url, certificates, callback\) => \{\s+if \(!contents \|\| contents\.isDestroyed\(\) \|\| certificates\.length === 0\) return\s+event\.preventDefault\(\)/)
})
