import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { historyFrecencyBoost, rankAddressMatches } from '../../src/renderer/lib/address-suggestions.ts'

const DAY = 86_400_000
const now = Date.UTC(2026, 10, 30)
const none = new Set<string>()

const entry = (url: string, title: string, visitCount: number, daysAgo: number) => ({ url, title, visitCount, lastVisitedAt: now - daysAgo * DAY })

test('imported visit counts lift frequently used sites in the address bar', () => {
  // Gmail's title only contains "mail"; a page visited once starts with it.
  const history = [
    entry('https://mailchimp.com/pricing/', 'Mailchimp pricing', 1, 60),
    entry('https://mail.google.com/mail/u/0/', 'Gmail', 420, 30)
  ]
  assert.deepEqual(rankAddressMatches('mail', [], history, now, none, 6).map((item) => item.url), [
    'https://mail.google.com/mail/u/0/',
    'https://mailchimp.com/pricing/'
  ])
})

test('recency breaks ties between equally frequent matches', () => {
  const history = [
    entry('https://docs.example.com/old', 'Docs old', 5, 90),
    entry('https://docs.example.com/new', 'Docs new', 5, 0.1)
  ]
  assert.equal(rankAddressMatches('docs', [], history, now, none, 6)[0].url, 'https://docs.example.com/new')
})

test('a much better text match still beats raw popularity', () => {
  const history = [
    entry('https://news.example.com/', 'Daily headlines', 900, 0.1),
    entry('https://github.com/', 'GitHub', 2, 20)
  ]
  // "github" matches the title exactly; the news site does not match at all.
  assert.deepEqual(rankAddressMatches('github', [], history, now, none, 6).map((item) => item.url), ['https://github.com/'])
})

test('one row per address: a bookmark keeps its row and earns its visits', () => {
  const bookmarks = [{ url: 'https://calendar.example.com/', title: 'Calendar' }]
  const history = [
    entry('https://calendar.example.com/', 'Calendar', 300, 0.2),
    entry('https://cal.example.org/', 'Calendar tips', 1, 400)
  ]
  const ranked = rankAddressMatches('calendar', bookmarks, history, now, none, 6)
  assert.deepEqual(ranked.map((item) => [item.type, item.url]), [
    ['Bookmark', 'https://calendar.example.com/'],
    ['History', 'https://cal.example.org/']
  ])
})

test('open tabs are excluded and the result is capped', () => {
  // Visits stay below the frequency cap so every entry has a distinct boost.
  const history = Array.from({ length: 12 }, (_, index) => entry(`https://shop${index}.example.com/`, `Shop ${index}`, index + 1, 30))
  const ranked = rankAddressMatches('shop', [], history, now, new Set(['https://shop11.example.com/']), 6)
  assert.deepEqual(ranked.map((item) => item.url), [10, 9, 8, 7, 6, 5].map((index) => `https://shop${index}.example.com/`))
})

test('frecency boost is bounded and tolerates bad imported values', () => {
  assert.equal(historyFrecencyBoost(Number.NaN, Number.NaN, now), 0)
  assert.equal(historyFrecencyBoost(-4, now - 400 * DAY, now), 0)
  assert.equal(historyFrecencyBoost(1_000_000, now, now), 34)
})

test('the address bar and command palette use the same history signal', () => {
  const addressBar = readFileSync(new URL('../../src/renderer/components/browser/AddressBar.tsx', import.meta.url), 'utf8')
  const palette = readFileSync(new URL('../../src/renderer/components/command-palette/CommandPalette.tsx', import.meta.url), 'utf8')
  assert.match(addressBar, /rankAddressMatches\(query, bookmarks, history, Date\.now\(\)/)
  assert.match(palette, /boost: historyFrecencyBoost\(entry\.visitCount, entry\.lastVisitedAt, now\)/)
})
