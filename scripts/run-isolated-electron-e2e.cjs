const { spawnSync } = require('node:child_process')
const { basename, join, resolve } = require('node:path')
const { defaultOutputPath } = require('./prepare-patched-electron-dist.cjs')

const root = join(__dirname, '..')
const npmCli = process.env.npm_execpath
const target = basename(String(process.argv[2] ?? ''))
const allowedTargets = new Set(['extensions-e2e.cjs', 'native-extensions-e2e.cjs', 'native-messaging-e2e.cjs', 'adblock-extension-e2e.cjs', 'fullscreen-appearance-e2e.cjs', 'tab-reorder-state-e2e.cjs', 'translator-e2e.cjs', 'screen-share-e2e.cjs', 'exclusive-access-e2e.cjs', 'passwords-e2e.cjs', 'browsing-data-e2e.cjs', 'visual-tour.cjs'])
const compatibilityTargets = new Set(['extensions-e2e.cjs', 'adblock-extension-e2e.cjs', 'native-messaging-e2e.cjs', 'fullscreen-appearance-e2e.cjs', 'tab-reorder-state-e2e.cjs', 'translator-e2e.cjs', 'screen-share-e2e.cjs', 'exclusive-access-e2e.cjs', 'passwords-e2e.cjs', 'browsing-data-e2e.cjs', 'visual-tour.cjs'])

if (!npmCli) throw new Error('npm_execpath is required to build the Electron E2E runtime.')
if (!allowedTargets.has(target)) throw new Error(`Unsupported isolated Electron E2E target: ${target || '(missing)'}`)

function run(command, args, env) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

// Test windows open off-screen and never take focus, so a run does not cover
// the person's work. Suites that must be on screen (full screen) say so.
const foregroundTargets = new Set(['fullscreen-appearance-e2e.cjs'])

const isolatedEnvironment = {
  ...process.env,
  VAST_TEST_WINDOW_MODE: process.env.VAST_TEST_WINDOW_MODE || (foregroundTargets.has(target) ? 'foreground' : 'background'),
  VAST_RELEASE_CHANNEL: 'dev',
  VAST_DISTRIBUTION_CHANNEL: 'direct',
  VAST_PRIVATE_BUILD: '1',
  VAST_PUBLIC_UNSIGNED_RELEASE: '0',
  VAST_UNSIGNED_RELEASE_ACK: '',
  VAST_UPDATE_ENABLED: '0',
  VAST_RELEASE_COMMIT: '',
  VAST_RELAY_ENABLED: '0',
  VAST_RELAY_ENVIRONMENT: 'staging',
  VAST_INCLUDE_INTERNAL_TEST_HARNESS: '1',
  VAST_RELAY_TEST_OFFLINE: '1'
}

if (compatibilityTargets.has(target)) {
  isolatedEnvironment.VAST_EXTENSION_COMPATIBILITY = '1'
  isolatedEnvironment.VAST_PATCHED_ELECTRON_COMPAT = '1'
  isolatedEnvironment.VAST_PATCHED_ELECTRON_DIST = resolve(
    process.env.VAST_PATCHED_ELECTRON_DIST || defaultOutputPath(require('../patches/extension-compatibility-runtime.json'))
  )
  run(process.execPath, [join('scripts', 'verify-extension-compat-runtime.cjs')], isolatedEnvironment)
}

run(process.execPath, [npmCli, 'run', 'build'], isolatedEnvironment)
run(process.execPath, [join('scripts', target)], isolatedEnvironment)
