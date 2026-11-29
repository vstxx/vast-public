import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  displayFileUrl,
  isLocalFileTabUrl,
  isViewSourceWebUrl,
  localFileToken,
  looksLikeLocalPath,
  viewSourceUrlFor,
  LOCAL_VIEW_SOURCE_QUERY
} from '../../src/shared/local-files.ts'
import { hostResolverConfiguration, isValidDohTemplate, SECURE_DNS_PROVIDERS } from '../../src/shared/secure-dns.ts'
import {
  customEngineAsSearchEngine,
  isValidSearchKeyword,
  isValidSearchTemplate,
  sanitizeCustomSearchEngines
} from '../../src/shared/custom-search-engines.ts'
import { MAX_TAB_HISTORY_ENTRIES, sameTabHistory, sanitizeTabHistory, tabHistorySnapshot } from '../../src/shared/tab-history.ts'
import {
  clearHttpsUpgradeExemptions,
  exemptHostFromHttpsUpgrade,
  httpFallbackFor,
  isHostExemptFromHttpsUpgrade,
  recordHttpsUpgrade
} from '../../src/main/https-upgrades.ts'
import { historyMenuEntries, savable, savePageFilename, saveTypeForPath } from '../../src/main/ipc/page-command-helpers.ts'
import { localFileArgument } from '../../src/main/windows/ExternalNavigationRouter.ts'
import { localPathInputToFileUrl, resolveAddressInput, searchShortcutHint, setCustomSearchEngines } from '../../src/renderer/lib/url.ts'

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const TOKEN = '0123456789abcdef0123456789abcdef'

test('local tab URLs need a 32-hex grant token', () => {
  assert.equal(isLocalFileTabUrl(`vast-file://${TOKEN}/index.html`), true)
  assert.equal(localFileToken(`vast-file://${TOKEN}/a/b.html`), TOKEN)
  assert.equal(isLocalFileTabUrl('vast-file://short/index.html'), false)
  assert.equal(isLocalFileTabUrl('file:///C:/index.html'), false)
  assert.equal(isLocalFileTabUrl('https://example.com/'), false)
})

test('local tabs display the file:// URL of their folder, and view source as view-source:file:', () => {
  const root = 'file:///C:/Docs/'
  assert.equal(displayFileUrl(`vast-file://${TOKEN}/a%20b.html#top`, root), 'file:///C:/Docs/a%20b.html#top')
  assert.equal(displayFileUrl(`vast-file://${TOKEN}/page.html${LOCAL_VIEW_SOURCE_QUERY}`, 'file:///C:/Docs'), 'view-source:file:///C:/Docs/page.html')
  assert.equal(displayFileUrl('https://example.com/', root), undefined)
})

test('view source exists only for web pages and local tabs', () => {
  assert.equal(viewSourceUrlFor('https://example.com/a?b=1#c'), 'view-source:https://example.com/a?b=1')
  assert.equal(viewSourceUrlFor(`vast-file://${TOKEN}/a.html#x`), `vast-file://${TOKEN}/a.html${LOCAL_VIEW_SOURCE_QUERY}`)
  assert.equal(viewSourceUrlFor('vast://settings'), undefined)
  assert.equal(viewSourceUrlFor('data:text/html,hi'), undefined)
  assert.equal(isViewSourceWebUrl('view-source:https://example.com/'), true)
  assert.equal(isViewSourceWebUrl('view-source:file:///etc/passwd'), false)
  assert.equal(isViewSourceWebUrl('view-source:https://user:pw@example.com/'), false)
  assert.equal(isViewSourceWebUrl('view-source:javascript:alert(1)'), false)
})

test('omnibox local-path detection is explicit and platform-aware', () => {
  assert.equal(looksLikeLocalPath('C:\\Users\\a\\page.html', 'win32'), true)
  assert.equal(looksLikeLocalPath('c:/x.pdf', 'win32'), true)
  assert.equal(looksLikeLocalPath('/home/a/page.html', 'win32'), false)
  assert.equal(looksLikeLocalPath('/home/a/page.html', 'linux'), true)
  assert.equal(looksLikeLocalPath('~/page.html', 'darwin'), true)
  assert.equal(looksLikeLocalPath('//example.com/x', 'linux'), false)
  assert.equal(looksLikeLocalPath('file:///tmp/a.html', 'linux'), true)
  assert.equal(looksLikeLocalPath('example.com', 'linux'), false)
  assert.equal(looksLikeLocalPath('a\0b', 'linux'), false)
})

test('typed paths become file:// URLs with literal %, # and ?', () => {
  assert.equal(localPathInputToFileUrl('C:\\Docs\\100% #1?.html', 'win32'), 'file:///C:/Docs/100%25%20%231%3F.html')
  assert.equal(localPathInputToFileUrl('/srv/a b.html', 'linux'), 'file:///srv/a%20b.html')
  assert.equal(localPathInputToFileUrl('~/notes.txt', 'darwin'), 'file://~/notes.txt')
  assert.equal(localPathInputToFileUrl('example.com', 'linux'), undefined)
})

test('command-line files open only when local, viewable and not a switch', () => {
  assert.ok(localFileArgument('"C:\\Docs\\page.html"')?.endsWith('page.html'))
  assert.ok(localFileArgument('/tmp/image.svg'))
  assert.equal(localFileArgument('\\\\server\\share\\page.html'), undefined)
  assert.equal(localFileArgument('//server/share/page.html'), undefined)
  assert.equal(localFileArgument('--disable-web-security'), undefined)
  assert.equal(localFileArgument('https://example.com/page.html'), undefined)
  assert.equal(localFileArgument('C:\\tools\\app.exe'), undefined)
  assert.equal(localFileArgument('C:\\a.bat'), undefined)
})

test('secure DNS maps settings to Chromium host-resolver modes', () => {
  assert.deepEqual(hostResolverConfiguration('automatic', ''), { secureDnsMode: 'automatic', secureDnsServers: [] })
  assert.deepEqual(hostResolverConfiguration('off', ''), { secureDnsMode: 'off', secureDnsServers: [] })
  assert.deepEqual(hostResolverConfiguration('google', ''), { secureDnsMode: 'secure', secureDnsServers: [SECURE_DNS_PROVIDERS.google.template] })
  assert.deepEqual(hostResolverConfiguration('custom', ' https://dns.example/dns-query{?dns} '), { secureDnsMode: 'secure', secureDnsServers: ['https://dns.example/dns-query{?dns}'] })
  // An unusable custom template never produces a broken resolver.
  assert.deepEqual(hostResolverConfiguration('custom', 'http://dns.example/dns-query'), { secureDnsMode: 'automatic', secureDnsServers: [] })
  assert.equal(isValidDohTemplate('https://user:pw@dns.example/q'), false)
  assert.equal(isValidDohTemplate('https://dns.example/q#x'), false)
  assert.equal(isValidDohTemplate('not a url'), false)
})

test('custom search engines are validated, deduplicated and reach the omnibox', () => {
  assert.equal(isValidSearchKeyword('wiki'), true)
  assert.equal(isValidSearchKeyword('two words'), false)
  assert.equal(isValidSearchTemplate('https://en.wikipedia.org/w/index.php?search=%s'), true)
  assert.equal(isValidSearchTemplate('http://example.com/?q=%s'), false)
  assert.equal(isValidSearchTemplate('http://localhost:8080/?q=%s'), true)
  assert.equal(isValidSearchTemplate('https://example.com/'), false)
  assert.equal(isValidSearchTemplate('javascript:alert(%s)'), false)
  const engines = sanitizeCustomSearchEngines([
    { name: 'Wikipedia', shortcut: 'Wiki', searchUrl: 'https://en.wikipedia.org/w/index.php?search=%s' },
    { name: 'Duplicate', shortcut: 'wiki', searchUrl: 'https://example.com/?q=%s' },
    { name: 'Reserved', shortcut: 'g', searchUrl: 'https://example.com/?q=%s' },
    { name: 'Bad', shortcut: 'bad', searchUrl: 'ftp://example.com/%s' },
    'junk'
  ], new Set(['g']))
  assert.deepEqual(engines, [{ id: 'custom-wiki', name: 'Wikipedia', shortcut: 'wiki', searchUrl: 'https://en.wikipedia.org/w/index.php?search=%s' }])
  assert.equal(customEngineAsSearchEngine(engines[0]).homeUrl, 'https://en.wikipedia.org')
  setCustomSearchEngines(engines)
  try {
    assert.equal(resolveAddressInput('wiki web browser', 'google'), 'https://en.wikipedia.org/w/index.php?search=web%20browser')
    assert.equal(searchShortcutHint('wiki x')?.name, 'Wikipedia')
  } finally {
    setCustomSearchEngines([])
  }
  assert.equal(searchShortcutHint('wiki x'), undefined)
})

test('tab history keeps only web entries around the active one', () => {
  const entries = [
    { url: 'vast://newtab', title: 'New tab' },
    { url: 'https://a.example/', title: 'A' },
    { url: 'data:text/html,x', title: '' },
    { url: 'https://b.example/', title: 'B' },
    { url: 'https://c.example/', title: 'C' }
  ]
  assert.deepEqual(tabHistorySnapshot(entries, 3), {
    entries: [{ url: 'https://a.example/', title: 'A' }, { url: 'https://b.example/', title: 'B' }, { url: 'https://c.example/', title: 'C' }],
    index: 1
  })
  // The active entry must itself be restorable, and there must be somewhere to go.
  assert.equal(tabHistorySnapshot(entries, 0), undefined)
  assert.equal(tabHistorySnapshot([{ url: 'https://a.example/', title: 'A' }], 0), undefined)
  const long = Array.from({ length: 120 }, (_, index) => ({ url: `https://example.com/${index}`, title: String(index) }))
  const window = tabHistorySnapshot(long, 100)
  assert.equal(window?.entries.length, MAX_TAB_HISTORY_ENTRIES)
  assert.equal(window?.entries[window.index].url, 'https://example.com/100')
  const end = tabHistorySnapshot(long, 119)
  assert.equal(end?.entries[end.index].url, 'https://example.com/119')
  assert.equal(end?.entries.length, MAX_TAB_HISTORY_ENTRIES)
})

test('stored tab history is rejected unless every entry is a web page', () => {
  const good = { entries: [{ url: 'https://a.example/', title: 'A' }, { url: 'https://b.example/', title: 'B' }], index: 1 }
  assert.deepEqual(sanitizeTabHistory(good), good)
  assert.equal(sanitizeTabHistory({ ...good, index: 2 }), undefined)
  assert.equal(sanitizeTabHistory({ entries: [...good.entries, { url: 'file:///etc/passwd', title: '' }], index: 0 }), undefined)
  assert.equal(sanitizeTabHistory({ entries: [{ url: 'javascript:alert(1)', title: '' }, good.entries[0]], index: 1 }), undefined)
  assert.equal(sanitizeTabHistory({ entries: [good.entries[0]], index: 0 }), undefined)
  assert.equal(sameTabHistory(good, sanitizeTabHistory(good)), true)
  assert.equal(sameTabHistory(good, { ...good, index: 0 }), false)
})

test('HTTPS-First fallback is offered only for Vast upgrades, and exemptions are per session', () => {
  recordHttpsUpgrade('http://plain.example/a', 'https://plain.example/a')
  assert.equal(httpFallbackFor('https://plain.example/a#frag'), 'http://plain.example/a')
  assert.equal(httpFallbackFor('https://other.example/'), undefined)
  const one = {} as Electron.Session
  const two = {} as Electron.Session
  exemptHostFromHttpsUpgrade(one, 'Plain.Example')
  assert.equal(isHostExemptFromHttpsUpgrade(one, 'plain.example'), true)
  assert.equal(isHostExemptFromHttpsUpgrade(two, 'plain.example'), false)
  assert.equal(isHostExemptFromHttpsUpgrade(undefined, 'plain.example'), false)
  clearHttpsUpgradeExemptions(one)
  assert.equal(isHostExemptFromHttpsUpgrade(one, 'plain.example'), false)
})

test('Save Page As names files safely and picks the format from the extension', () => {
  assert.equal(savePageFilename('A: <Title> / "x"', 'https://e.example/'), 'A Title x.html')
  assert.equal(savePageFilename('', 'https://e.example/docs/guide.php'), 'guide.html')
  assert.equal(savePageFilename('', 'https://e.example/'), 'e.example.html')
  assert.equal(savePageFilename('CON', 'https://e.example/'), 'CON_.html')
  assert.equal(saveTypeForPath('C:\\a\\page.mhtml'), 'MHTML')
  assert.equal(saveTypeForPath('/a/page.html'), 'HTMLComplete')
  assert.equal(savable('https://e.example/'), true)
  assert.equal(savable(`vast-file://${TOKEN}/a.html`), true)
  assert.equal(savable('vast://settings'), false)
})

test('Back/Forward menus list neighbours nearest first, at most 15', () => {
  const entries = Array.from({ length: 30 }, (_, index) => ({ url: `https://e.example/${index}`, title: `${index}` }))
  const back = historyMenuEntries(entries, 20, 'back')
  assert.equal(back.length, 15)
  assert.deepEqual(back.slice(0, 2).map((entry) => entry.index), [19, 18])
  assert.deepEqual(historyMenuEntries(entries, 27, 'forward').map((entry) => entry.index), [28, 29])
  assert.deepEqual(historyMenuEntries(entries, 0, 'back'), [])
})

test('local documents are sandboxed with an opaque origin and no privileged access', () => {
  const source = read('src/main/local-files.ts')
  const csp = source.match(/LOCAL_FILE_SANDBOX_CSP = '([^']+)'/)?.[1] ?? ''
  assert.match(csp, /^sandbox /)
  assert.doesNotMatch(csp, /allow-same-origin|allow-top-navigation/)
  assert.match(source, /supportFetchAPI: false/)
  assert.match(source, /corsEnabled: false/)
  assert.match(source, /allowServiceWorkers: false/)
  assert.match(source, /secure: false/)
  // Web pages can never load a local file, even with a stolen token.
  assert.match(source, /referrer/i)
  const sessions = read('src/main/sessions.ts')
  assert.match(sessions, /isLocalFileTabUrl\(src\)/)
  assert.doesNotMatch(read('src/main/main.ts'), /webSecurity:\s*false/)
})

test('downloads resume only through Chromium and never after a restart', () => {
  const source = read('src/main/downloads.ts')
  assert.match(source, /canResume\(\)/)
  assert.match(source, /canResume: false/)
  assert.doesNotMatch(source, /flags:\s*'a'|appendFile/)
})

test('WebAuthn account choice and HTTPS fallback stay user-mediated', () => {
  assert.match(read('src/main/device-chooser.ts'), /select-webauthn-account/)
  assert.doesNotMatch(read('src/main/main.ts'), /configureWebAuthn/)
  const pageCommands = read('src/main/ipc/page-commands.ts')
  assert.match(pageCommands, /httpFallbackFor/)
  assert.match(pageCommands, /This tab already has history/)
  assert.doesNotMatch(read('src/main/sessions.ts'), /setCertificateVerifyProc|ignore-certificate-errors/)
})
