import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../../', import.meta.url))

export async function profileStorageFixture() {
  const directory = await fs.mkdtemp(join(tmpdir(), 'vast-profile-storage-test-'))
  const modules = new Map<string, any>()
  let failCommit = false
  let failReadback = false
  let gate: { entered: () => void; released: Promise<void> } | undefined
  let releaseGate: (() => void) | undefined

  function load(file: string): any {
    file = resolve(file)
    if (modules.has(file)) return modules.get(file)
    const exports: any = {}
    modules.set(file, exports)
    const code = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
    }).outputText
    runInNewContext(code, {
      exports, process, console, Buffer, setTimeout, clearTimeout, URL, structuredClone,
      require: (id: string) => {
        if (id === './data-path') return { vastDataPath: () => directory, dataFilePath: (name: string) => join(directory, name) }
        if (id === './performance-probe') return { recordStorageWrite() {} }
        if (id === './profile-backend') {
          const native = load(resolve(dirname(file), 'profile-backend.ts'))
          return { ...native, NativeProfileBackend: class extends native.NativeProfileBackend {
            async commit(...args: unknown[]) {
              if (failCommit) { failCommit = false; throw new Error('simulated transaction failure') }
              const wait = gate
              if (wait) { gate = undefined; wait.entered(); await wait.released }
              return super.commit(...args)
            }
            async read() {
              if (failReadback) { failReadback = false; throw new Error('simulated readback failure') }
              return super.read()
            }
          } }
        }
        if (id.startsWith('.')) return load(resolve(dirname(file), id.endsWith('.ts') ? id : id + '.ts'))
        return require(id)
      }
    })
    return exports
  }

  let storage = load(join(root, 'src/main/storage.ts'))
  return {
    directory, storage,
    constants: load(join(root, 'src/shared/constants.ts')),
    mutations: load(join(root, 'src/shared/profile-mutations.ts')),
    reloadStorage: async () => {
      await storage.closeProfileStorage()
      modules.clear()
      storage = load(join(root, 'src/main/storage.ts'))
      return storage
    },
    setFailCommit: () => { failCommit = true },
    setFailReadback: () => { failReadback = true },
    holdCommit: () => {
      let notify!: () => void
      const entered = new Promise<void>((resolve) => { notify = resolve })
      const released = new Promise<void>((resolve) => { releaseGate = resolve })
      gate = { entered: notify, released }
      return { entered, release: () => releaseGate?.() }
    },
    cleanup: async () => {
      releaseGate?.()
      await storage.closeProfileStorage()
      assert.equal(dirname(resolve(directory)), resolve(tmpdir()))
      assert.ok(basename(directory).startsWith('vast-profile-storage-test-'))
      await fs.rm(directory, { recursive: true, force: true })
    }
  }
}
