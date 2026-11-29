import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const splashSource = readFileSync(new URL('../../src/main/opening-splash.ts', import.meta.url), 'utf8')
const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

const documentSource = splashSource.match(/function splashDocument\([\s\S]*?return `data:text\/html[\s\S]*`/)?.[0] ?? ''
const logoRule = documentSource.match(/\.vast-opening-logo \{(?<body>[\s\S]*?)\n  \}/)?.groups?.body ?? ''
const haloRule = documentSource.match(/\.vast-opening-logo-halo \{(?<body>[\s\S]*?)\n  \}/)?.groups?.body ?? ''
const overlayRule = documentSource.match(/\.vast-opening-overlay \{(?<body>[\s\S]*?)\n  \}/)?.groups?.body ?? ''

test('packaged splash loads the same wordmark artwork used in development', () => {
  assert.match(splashSource, /join\(process\.cwd\(\), 'assets', 'logos', 'vast\.png'\)/)
  assert.match(splashSource, /join\(process\.resourcesPath, 'app-wordmark\.png'\)/)
  assert.ok(packageJson.build.extraResources.some((resource: { from: string; to: string }) =>
    resource.from === 'assets/logos/vast.png' && resource.to === 'app-wordmark.png'))
})

test('splash fills a frame shaped like the tightly cropped wordmark', () => {
  assert.match(documentSource, /aspect-ratio:\s*1358\s*\/\s*203;/)
  assert.match(logoRule, /width:\s*100%;/)
  assert.match(logoRule, /height:\s*100%;/)
  assert.match(logoRule, /object-fit:\s*contain;/)
})

test('splash animation avoids large blur filters that lower launch FPS', () => {
  assert.doesNotMatch(documentSource, /filter:\s*blur\(/)
})

test('splash paints its opaque background immediately with no baked-in overlay animation', () => {
  assert.match(overlayRule, /linear-gradient\(180deg,\s*#040404/)
  assert.match(overlayRule, /width:\s*100vw;/)
  assert.match(overlayRule, /height:\s*100vh;/)
  assert.match(overlayRule, /border-radius:\s*0;/)
  assert.doesNotMatch(documentSource, /animation:\s*vast-opening-overlay/)
})

test('splash logo glow stays high resolution dark purple instead of white', () => {
  assert.match(haloRule, /width:\s*min\(64vw,\s*56rem\);/)
  assert.match(haloRule, /rgba\(91,\s*64,\s*168,/)
  assert.match(haloRule, /rgba\(38,\s*24,\s*74,/)
  assert.doesNotMatch(haloRule, /rgba\(255,\s*255,\s*255,/)
})

test('the splash timeline settles, reveals, then holds its calm state for the reveal', () => {
  assert.match(documentSource, /@keyframes vast-opening-backdrop \{\s*0% \{ opacity: 0; \}\s*9\.3%, 100% \{ opacity: 1; \}/)
  assert.match(documentSource, /@keyframes vast-opening-logo \{\s*0%, 9\.3% \{ opacity: 0;/)
  assert.match(documentSource, /37%, 77\.8% \{ opacity: 1; transform: translateY\(0\) scale\(1\); \}/)
  assert.match(documentSource, /100% \{ opacity: 1; transform: translateY\(0\) scale\(1\); \}/)
  assert.match(documentSource, /@media \(prefers-reduced-motion: reduce\)/)
})
