const { spawnSync } = require('node:child_process')
const { rmSync } = require('node:fs')
const { join } = require('node:path')

const root = join(__dirname, '..')
const { buildNativeHelpers } = require('./build-native-helpers.cjs')

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, env: process.env, stdio: 'inherit', shell: process.platform === 'win32' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run('npx', ['tsc', '--noEmit'])
buildNativeHelpers()
run('npx', ['electron-vite', 'build'])
rmSync(join(root, 'out', 'obfuscation-report.json'), { force: true })
run('node', ['scripts/write-release-build-metadata.cjs'])
