import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const source = readFileSync(new URL('../../src/main/updater-startup.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText

function fixture(mode: 'ready' | 'error' | 'exit' | 'timeout', pending = true, attempts = 0, autoInstall = true) {
  let killed = false, unreferenced = false, spawned = false, restart = false, prepared: string[] | undefined
  const output = Object.assign(new EventEmitter(), { destroy() {} })
  const child = Object.assign(new EventEmitter(), { stdout: output, kill() { killed = true }, unref() { unreferenced = true } })
  const exports: any = {}
  runInNewContext(compiled, {
    exports, Buffer, console: { warn() {} },
    setTimeout: (callback: () => void) => setTimeout(callback, 20), clearTimeout,
    process: { platform: 'win32', resourcesPath: 'C:\\Vast\\resources', env: { LOCALAPPDATA: 'C:\\cache' }, argv: ['C:\\Vast\\Vast.exe', '--profile=with spaces'], pid: 123 },
    require(name: string) {
      if (name === 'electron/main') return { app: { isPackaged: true, getPath: (key: string) => key === 'exe' ? 'C:\\Vast\\Vast.exe' : 'C:\\profile', getVersion: () => '0.2.7' } }
      if (name === './build-info') return { getBuildMetadata: () => ({}) }
      if (name === '../shared/updater-policy') return { updaterDisabledReason: () => undefined }
      if (name === '../shared/build-metadata') return { envFlag: () => autoInstall }
      if (name === './updater-pending') return {
        pendingUpdatePath: () => 'C:\\profile\\UpdateCache\\pending.json',
        findPreparedUpdate: async () => pending ? { installer: 'C:\\cache\\setup.exe', automatic: true, attempts } : undefined,
        assertUpdateProfileOutsideInstall: async () => {},
        stagePendingUpdate: async () => 0,
        updateCacheKey: () => 'test'
      }
      if (name === 'node:fs') return { existsSync: () => pending, mkdirSync: () => undefined, readFileSync: () => '' }
      if (name === 'node:fs/promises') return { copyFile: async () => {}, mkdir: async () => {}, rm: async () => {}, writeFile: async () => {} }
      if (name === 'node:child_process') return { spawn: (file: string, args: string[], options: any) => {
        assert.equal(options.windowsHide, true)
        if (args[0] === 'prepare') {
          assert.equal(file, 'C:\\Vast\\resources\\vast-updater\\vast-updater.exe')
          assert.equal(options.detached, true, 'Background preparation must outlive a quick quit')
          prepared = args
          return child
        }
        spawned = true
        restart = args.includes('--restart')
        assert.equal(args[0], 'handoff')
        assert.match(file, /UpdateHandoff\\test\\vast-updater\.exe$/, 'The handoff must run a copy outside the installation it replaces')
        assert.notEqual(options.detached, true, 'The handoff launcher must stay attached so Electron can read its readiness line')
        queueMicrotask(() => {
          child.emit('spawn') // Process existence alone must never approve a handoff.
          if (mode === 'ready') { output.emit('data', Buffer.from('VAST_UPDATE_')); output.emit('data', Buffer.from('READY\r\n')) }
          if (mode === 'error') child.emit('error', new Error('Execution blocked'))
          if (mode === 'exit') child.emit('exit', 1)
        })
        return child
      } }
      return require(name)
    }
  })
  return {
    run: () => exports.prepareWindowsUpdateOnQuit(),
    request: () => exports.requestWindowsUpdateRestart(),
    cancel: () => exports.cancelWindowsUpdateRestart(),
    prepare: () => exports.prepareWindowsUpdateInBackground(),
    prepared: () => prepared,
    state: () => ({ killed, unreferenced, spawned, restart })
  }
}

test('shutdown hands a prepared installer to a worker without reopening Vast', async () => {
  const valid = fixture('ready')
  assert.equal((await valid.run()).accepted, true)
  assert.deepEqual(valid.state(), { killed: false, unreferenced: true, spawned: true, restart: false })
  for (const mode of ['error', 'exit', 'timeout'] as const) {
    const blocked = fixture(mode)
    assert.equal((await blocked.run()).accepted, false, mode + ' must leave the staged download available')
    assert.deepEqual(blocked.state(), { killed: true, unreferenced: false, spawned: true, restart: false })
  }
})

test('ordinary shutdown does not spawn a helper without a pending update', async () => {
  const empty = fixture('ready', false)
  assert.equal((await empty.run()).accepted, false)
  assert.equal(empty.state().spawned, false)
})

test('cancelling an explicit restart respects the automatic installation opt-out', async () => {
  const cancelled = fixture('ready', true, 0, false)
  cancelled.request()
  cancelled.cancel()
  assert.equal((await cancelled.run()).accepted, false)
  assert.equal(cancelled.state().spawned, false)
})

test('an explicit restart can retry a prepared update after the automatic attempt limit', async () => {
  const explicit = fixture('ready', true, 3, false)
  explicit.request()
  assert.equal((await explicit.run()).accepted, true)
  assert.equal(explicit.state().restart, true)
})

test('a downloaded update is prepared in the background from the installed helper', () => {
  const ready = fixture('ready')
  ready.prepare()
  assert.deepEqual([...ready.prepared()!], [
    'prepare', '--record', 'C:\\profile\\UpdateCache\\pending.json', '--install-dir', 'C:\\Vast',
    '--log', 'C:\\cache\\Vast\\UpdateHandoff\\test\\update.log'
  ])
  const missing = fixture('ready', false)
  missing.prepare()
  assert.equal(missing.prepared(), undefined)
})

test('the Windows update helper answers Electron over a readiness pipe', { skip: process.platform !== 'win32' }, async () => {
  // scripts/run-node-tests.cjs builds the native helpers first.
  const helper = spawn(fileURLToPath(new URL('../../.vast-build/vast-updater/win32-x64/vast-updater.exe', import.meta.url)), [
    '--protocol-version'
  ], { windowsHide: true, detached: false, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = '', errors = ''
  helper.stdout.on('data', chunk => { output += String(chunk) })
  helper.stderr.on('data', chunk => { errors += String(chunk) })
  const code = await new Promise<number | null>((resolve, reject) => {
    const timeout = setTimeout(() => { helper.kill(); reject(new Error('Update helper readiness pipe timed out.')) }, 8_000)
    helper.once('error', error => { clearTimeout(timeout); reject(error) })
    helper.once('close', exitCode => { clearTimeout(timeout); resolve(exitCode) })
  })
  assert.equal(code, 0, errors)
  assert.equal(output.trim(), '1')
})
