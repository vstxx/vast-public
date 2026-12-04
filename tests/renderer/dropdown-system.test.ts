import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const rendererRoot = new URL('../../src/renderer/', import.meta.url)
const componentsRoot = new URL('../../src/renderer/components/', import.meta.url)
const selectSource = readFileSync(new URL('../../src/renderer/components/ui/VastSelect.tsx', import.meta.url), 'utf8')
const settingsSource = readFileSync(new URL('../../src/renderer/components/settings/SettingsModal.tsx', import.meta.url), 'utf8')
const stylesSource = readFileSync(new URL('../../src/renderer/styles/index.css', import.meta.url), 'utf8')

function collectTsx(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry)
    return statSync(path).isDirectory() ? collectTsx(path) : entry.endsWith('.tsx') ? [path] : []
  })
}

test('renderer uses the shared Vast dropdown instead of native selects', () => {
  const componentFiles = collectTsx(fileURLToPath(componentsRoot))
  const offenders = componentFiles.filter((path) => /<select\b|<option\b/.test(readFileSync(path, 'utf8')))
  assert.deepEqual(offenders, [])
  const labelWrappedButtons = componentFiles.filter((path) => {
    const source = readFileSync(path, 'utf8')
    return [...source.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/g)].some((match) => /<VastSelect\b/.test(match[1]))
  })
  assert.deepEqual(labelWrappedButtons, [], 'VastSelect buttons must not be nested in labels because label activation can reopen a dismissed menu')

  const expectedConsumers = [
    'settings/SettingsModal.tsx',
    'automation/AutomationPage.tsx',
    'notes/NotesPage.tsx',
    'new-tab/NewTabPage.tsx',
    'side-panel/SidePanel.tsx',
    'tabs/TabRow.tsx',
    'pdf/PdfViewerPage.tsx'
  ]
  for (const relativePath of expectedConsumers) {
    assert.match(readFileSync(new URL(`components/${relativePath}`, rendererRoot), 'utf8'), /<VastSelect\b/, relativePath)
  }
})

test('Vast dropdown keeps menus above clipped surfaces and supports keyboard interaction', () => {
  assert.match(selectSource, /createPortal\(/)
  assert.match(selectSource, /closest\('\.app-shell'\)/)
  assert.match(selectSource, /role="listbox"/)
  assert.match(selectSource, /role="option"/)
  assert.match(selectSource, /aria-activedescendant/)
  assert.match(selectSource, /event\.key === 'ArrowDown'/)
  assert.match(selectSource, /event\.key === 'Home'/)
  assert.match(selectSource, /event\.key === 'Escape'/)
  assert.match(selectSource, /typeaheadRef/)
  assert.match(stylesSource, /\.vast-select-menu\s*\{[\s\S]*?position:\s*fixed/)
  assert.match(stylesSource, /\.vast-select-button:focus-visible/)
})

test('Vast dropdown joins the trigger on either side with matching option dimensions', () => {
  assert.match(selectSource, /edge: placement === 'bottom' \? rect\.bottom - 1 : viewportHeight - rect\.top - 1/)
  assert.match(selectSource, /width: rect\.width,\s*rowHeight: rect\.height/)
  assert.match(selectSource, /presence\.ref\('select'\)/)
  assert.match(stylesSource, /\.vast-select-button\[data-select-placement='bottom'\],\s*\.vast-select-menu\[data-placement='top'\]/)
  assert.match(stylesSource, /\.vast-select-button\[data-select-placement='top'\],\s*\.vast-select-menu\[data-placement='bottom'\]/)
  assert.match(stylesSource, /\.vast-select-option\s*\{[^}]*height:\s*var\(--vast-select-row-height\);\s*width:\s*100%/)
  assert.match(selectSource, /className="vast-select-trailing-icon"/)
})

test('long dropdowns remain scrollable without narrowing individual options', () => {
  assert.match(stylesSource, /\.vast-select-menu\s*\{[^}]*overflow-y:\s*auto;[^}]*scrollbar-width:\s*none/)
  assert.match(selectSource, /title=\{option\.label\}/)
  assert.match(stylesSource, /\.settings-select-control\s*\{[\s\S]*?max-width:\s*100%/)
  assert.doesNotMatch(stylesSource, /\.vast-select-menu\s*\{[^}]*scrollbar-gutter:\s*stable/)
})

test('Vast dropdown exposes exactly three deliberate control lengths', () => {
  assert.match(selectSource, /export type VastSelectSize = 'short' \| 'medium' \| 'long'/)
  assert.match(selectSource, /vast-select-size-\$\{size\}/)
  assert.match(stylesSource, /\.vast-select-size-short\s*\{[^}]*width:\s*min\(100%, 9rem\)/s)
  assert.match(stylesSource, /\.vast-select-size-medium\s*\{[^}]*width:\s*min\(100%, 12rem\)/s)
  assert.match(stylesSource, /\.vast-select-size-long\s*\{[^}]*width:\s*min\(100%, 16rem\)/s)
  assert.match(settingsSource, /label="Sidebar density"/)
  assert.match(settingsSource, /label="Fingerprinting"/)
})

test('settings dropdown titles stay concise and on one line', () => {
  assert.match(settingsSource, /className="settings-row-label settings-select-title" title=\{label\}/)
  assert.match(stylesSource, /\.settings-select-title\s*\{[^}]*white-space:\s*nowrap/)
  assert.match(stylesSource, /\.settings-rows\s*\{/)
  assert.match(stylesSource, /\.settings-row:hover\s*\{/)
  assert.match(stylesSource, /\.light-theme \.settings-rows,\s*\.light-theme \.settings-card,\s*\.light-theme \.settings-feature\s*\{/)
  for (const longLabel of [
    'Fingerprinting protection',
    'Microphone permission',
    'Notifications permission',
    'Default search engine',
    'Startup behavior'
  ]) {
    assert.doesNotMatch(settingsSource, new RegExp(`label="${longLabel}"`))
  }
})

test('all primary settings labels use the shared row-label font size', () => {
  assert.doesNotMatch(stylesSource, /\.settings-color-item \.settings-row-label\s*\{[^}]*font-size:/)
  assert.match(stylesSource, /\.settings-row-label\s*\{[^}]*font-size:\s*0\.84rem/)
  assert.match(stylesSource, /\.settings-feature-label\s*\{[^}]*font-size:\s*0\.84rem/)
})

test('legacy one-off settings and PDF dropdown styles are gone', () => {
  assert.doesNotMatch(stylesSource, /\.settings-select-(?:button|menu|option)\b/)
  assert.doesNotMatch(stylesSource, /\.pdf-select-(?:button|menu|option)\b/)
})

test('menu rows stay concentric with their menu at every corner radius, and menus keep no empty scrollbar track', () => {
  const surface = stylesSource.match(/\.vast-menu-surface \{[\s\S]*?\n\}/)?.[0] ?? ''
  // row = menu - inset - border, capped at half the row height; the menu corner follows the row.
  assert.match(surface, /calc\(var\(--vast-menu-outer-target\) - var\(--vast-menu-inset\) - var\(--vast-menu-border\)\)/)
  assert.match(surface, /calc\(var\(--vast-menu-row-height\) \/ 2\)/)
  assert.match(surface, /border-radius: min\(\s*var\(--vast-menu-outer-target\),\s*calc\(var\(--vast-menu-row-radius\) \+ var\(--vast-menu-inset\) \+ var\(--vast-menu-border\)\)/)
  assert.match(surface, /scrollbar-gutter: auto/)
  assert.match(stylesSource, /\.vast-menu-surface \.vast-menu-item,\s*\.vast-menu-surface \.vast-menu-row \{\s*border-radius: var\(--vast-menu-row-radius\)/)
  assert.match(stylesSource, /\[role='menu'\],\s*\[role='listbox'\],[\s\S]*?\{\s*scrollbar-gutter: auto;/)
})
