const { copyFileSync, existsSync, mkdirSync } = require('node:fs')
const { join } = require('node:path')

const root = join(__dirname, '..')
const sourceRoot = join(root, 'resources', 'updater')
const targetRoot = join(root, 'release', 'Updater')
// The packaged payload's own updater, so the bundle's offline updater is the shipped binary.
const updater = join(root, 'release', 'win-unpacked', 'resources', 'vast-updater', 'vast-updater.exe')
const sources = { 'updater.config.json': join(sourceRoot, 'updater.config.json'), 'vast-updater.exe': updater }
const requiredFiles = Object.keys(sources)

for (const file of requiredFiles) {
  const source = sources[file]
  if (!existsSync(source)) {
    throw new Error(`Canonical updater source is missing: ${source}`)
  }
}

mkdirSync(targetRoot, { recursive: true })
for (const file of requiredFiles) {
  copyFileSync(sources[file], join(targetRoot, file))
}

console.log(`Staged ${requiredFiles.length} updater source files in ${targetRoot}`)
