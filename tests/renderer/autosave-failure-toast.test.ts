import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const appSource = readFileSync(new URL('../../src/renderer/app/App.tsx', import.meta.url), 'utf8')
const persistence = readFileSync(new URL('../../src/renderer/store/profile-persistence.ts', import.meta.url), 'utf8')

test('autosave failure stays visible and retries the latest snapshot', () => {
  assert.match(appSource, /id: failureToastId,[\s\S]*title: 'Vast could not save changes'/)
  assert.match(appSource, /durationMs: 0/)
  assert.match(appSource, /label: 'Retry'/)
  assert.match(appSource, /persistProfile\('retry'\)/)
  assert.match(persistence, /capture = \(\) => useBrowserStore\.getState\(\)\.toPersistedData\(\)/)
  assert.match(persistence, /await window\.vast\.storage\.commit\(change\)[\s\S]*if \(!result\.ok\) return result[\s\S]*baseline = data/)
  assert.match(appSource, /if \(!result\.ok\) throw new Error\(result\.error[^\n]*\n\s*dismissToast\(failureToastId\)/)
})
