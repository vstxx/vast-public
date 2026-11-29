const { readdirSync, statSync } = require('node:fs')
const { join } = require('node:path')

const root = join(__dirname, '..', 'out')
const limits = {
  initialRendererBytes: 1_400_000,
  mainEntryBytes: 505_000,
  preloadEntryBytes: 24_000,
  totalJavaScriptBytes: 6_800_000
}

function filesUnder(dir, prefix = '', result = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    const name = prefix + entry.name
    if (entry.isDirectory()) filesUnder(path, name + '/', result)
    else if (/\.(js|cjs|mjs)$/.test(name)) result.push({ name, bytes: statSync(path).size })
  }
  return result
}

function filesInAsar(tree, prefix = '', result = []) {
  for (const [entry, node] of Object.entries(tree)) {
    const name = prefix + entry
    if (node.files) filesInAsar(node.files, name + '/', result)
    else if (/\.(js|cjs|mjs)$/.test(name)) {
      if (!Number.isSafeInteger(node.size) || node.size < 0) throw new Error(`Invalid packaged JavaScript size: ${name}`)
      result.push({ name, bytes: node.size })
    }
  }
  return result
}

function measure(files) {
  const renderer = files.filter(({ name }) => /^renderer\/assets\/index-[\w-]+\.js$/.test(name))
  const actual = {
    initialRendererBytes: renderer.length === 1 ? renderer[0].bytes : Number.POSITIVE_INFINITY,
    mainEntryBytes: files.find(({ name }) => name === 'main/main.js')?.bytes ?? Number.POSITIVE_INFINITY,
    preloadEntryBytes: files.find(({ name }) => name === 'preload/index.js')?.bytes ?? Number.POSITIVE_INFINITY,
    totalJavaScriptBytes: files.reduce((sum, file) => sum + file.bytes, 0)
  }
  const failures = Object.keys(limits).filter((key) => actual[key] > limits[key])
  return { limits, actual, failures }
}

function checkPackagedPerformanceBudget(appAsarPath) {
  const { getRawHeader } = require('@electron/asar')
  const tree = getRawHeader(appAsarPath).header.files.out?.files ?? {}
  const report = measure(filesInAsar(tree))
  if (report.failures.length) throw new Error(`Packaged performance budget exceeded: ${report.failures.join(', ')}`)
  return report
}

if (require.main === module) {
  const report = measure(filesUnder(root))
  console.log(JSON.stringify({ limits: report.limits, actual: report.actual }, null, 2))
  if (report.failures.length) {
    console.error(`Performance budget exceeded: ${report.failures.join(', ')}`)
    process.exitCode = 1
  }
}

module.exports = { checkPackagedPerformanceBudget }
