const assert = require('node:assert/strict')
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { dirname, join } = require('node:path')
const { createPackage } = require('@electron/asar')
const test = require('node:test')
const { checkPackagedPerformanceBudget } = require('../../scripts/check-performance-budget.cjs')

test('the packaged budget counts app chunks and rejects an oversized main entry', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vast-packaged-budget-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const archive = join(root, 'app.asar')
  function addFile(path, bytes) {
    const file = join(source, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, Buffer.alloc(bytes, 32))
  }
  addFile('out/main/main.js', 80)
  addFile('out/preload/index.js', 60)
  addFile('out/renderer/assets/index-fixture.js', 130)
  addFile('out/renderer/assets/lazy.js', 50)
  addFile('node_modules/example/index.js', 7_000_000)
  await createPackage(source, archive)
  assert.deepEqual(checkPackagedPerformanceBudget(archive).actual, {
    initialRendererBytes: 130, mainEntryBytes: 80, preloadEntryBytes: 60, totalJavaScriptBytes: 320
  })

  addFile('out/main/main.js', 505_001)
  const overBudget = join(root, 'over-budget.asar')
  await createPackage(source, overBudget)
  assert.throws(() => checkPackagedPerformanceBudget(overBudget), /Packaged performance budget exceeded: mainEntryBytes/)
})
