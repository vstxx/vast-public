import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { isCertificateErrorCode, securityLevelForUrl } from '../../src/main/connection-security.ts'
import { tabSecurityLevel } from '../../src/renderer/lib/url.ts'

const source = readFileSync(new URL('../../src/main/connection-security.ts', import.meta.url), 'utf8')
const guestEvents = readFileSync(new URL('../../src/main/guest-runtime-events.ts', import.meta.url), 'utf8')
const siteInformation = readFileSync(new URL('../../src/main/sessions/site-information.ts', import.meta.url), 'utf8')
const addressBar = readFileSync(new URL('../../src/renderer/components/browser/AddressBar.tsx', import.meta.url), 'utf8')

test('a committed URL maps to Chrome\'s address-bar states', () => {
  assert.equal(securityLevelForUrl('https://example.com/'), 'secure')
  assert.equal(securityLevelForUrl('http://example.com/'), 'not-secure')
  // Loopback http is neutral in Chrome, not "Not secure".
  for (const url of ['http://localhost:3000/', 'http://app.localhost/', 'http://127.0.0.1:8080/', 'http://[::1]/']) {
    assert.equal(securityLevelForUrl(url), 'neutral', url)
  }
  assert.equal(securityLevelForUrl('http://192.168.1.10/'), 'not-secure', 'a LAN address is not loopback')
  assert.equal(securityLevelForUrl('file:///C:/notes.txt'), 'neutral')
  assert.equal(securityLevelForUrl('ftp://example.com/'), 'not-secure')
  assert.equal(securityLevelForUrl('not a url'), 'not-secure')
})

test('certificate errors are the -200 range of net errors', () => {
  assert.equal(isCertificateErrorCode(-202), true)
  assert.equal(isCertificateErrorCode(-200), true)
  assert.equal(isCertificateErrorCode(-299), true)
  assert.equal(isCertificateErrorCode(-300), false)
  assert.equal(isCertificateErrorCode(-105), false)
})

test('the tab state comes from main, never from the URL text', () => {
  // An https URL the main process has not reported as committed is not secure yet.
  assert.equal(tabSecurityLevel({ url: 'https://example.com/' }), 'neutral')
  assert.equal(tabSecurityLevel({ url: 'https://example.com/', security: 'secure' }), 'secure')
  assert.equal(tabSecurityLevel({ url: 'https://expired.example/', security: 'secure', error: { code: -201 } }), 'error')
  assert.equal(tabSecurityLevel({ url: 'http://example.com/', security: 'not-secure' }), 'not-secure')
  assert.equal(tabSecurityLevel({ url: 'vast://newtab' }), 'neutral', 'internal pages are neither secure nor insecure')
})

test('certificate validation is never weakened', () => {
  // The verify procedure only records: -3 returns Chromium's own verdict.
  assert.match(source, /target\.setCertificateVerifyProc\(\(request, callback\) => \{\s+(\/\/.*\s+)*callback\(-3\)/)
  assert.doesNotMatch(source, /callback\(0\)/)
  // certificate-error keeps the rejection.
  assert.match(source, /contents\.on\('certificate-error'[\s\S]*?callback\(false\)/)
  assert.doesNotMatch(source, /callback\(true\)/)
})

test('navigation state carries the committed security level to the address bar', () => {
  assert.match(guestEvents, /security: securityLevelFor\(contents\)/)
  const install = guestEvents.slice(guestEvents.indexOf('export function installGuestRuntimeEventHandling'))
  assert.ok(install.indexOf('trackConnectionSecurity(contents)') < install.indexOf("contents.on('did-navigate'"), 'committed state is recorded before it is reported')
  assert.doesNotMatch(addressBar, /isSecureUrl\(/)
  assert.match(addressBar, /tabSecurityLevel\(activeTab\)/)
  assert.doesNotMatch(siteInformation, /validated-by-chromium/)
  assert.match(siteInformation, /secure: security === 'secure'/)
})
