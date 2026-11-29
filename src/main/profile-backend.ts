import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Socket } from 'node:net'
import type { PersistedData } from '../shared/types'
import type { ProfileMutation } from '../shared/profile-mutations'
import { profileDatabaseDirectory } from '../shared/profile-files'

const requestTimeoutMs = 30_000

export interface NativeProfileStatus {
  revision: number
  token: string
}

export interface NativeProfileSnapshot extends NativeProfileStatus {
  data: PersistedData | null
}

export class NativeProfileError extends Error {
  constructor(message: string, readonly code: string) {
    super(message)
  }
}

function executable() {
  const directory = process.resourcesPath && existsSync(join(process.resourcesPath, 'app.asar'))
    ? join(process.resourcesPath, 'vast-profile')
    : join(process.cwd(), '.vast-build', 'vast-profile', process.platform + '-' + process.arch)
  return join(directory, process.platform === 'win32' ? 'vast-profile.exe' : 'vast-profile')
}

class ProfileProcess {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly lines: ReturnType<typeof createInterface>
  private pending?: { resolve: (value: unknown) => void; reject: (error: Error) => void }
  private failure?: Error
  private readonly exited: Promise<void>

  constructor(database: string) {
    this.child = spawn(executable(), [database], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    this.child.unref()
    this.child.stderr.resume()
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity })
    this.lines.on('line', (line) => {
      if (!this.pending) return
      try {
        const reply = JSON.parse(line) as unknown
        if (reply && typeof reply === 'object' && 'error' in reply) {
          this.pending.reject(new NativeProfileError(String(reply.error), 'code' in reply ? String(reply.code) : 'storage'))
        } else {
          this.pending.resolve(reply)
        }
      } catch {
        this.fail(new NativeProfileError('Vast profile helper returned an invalid response.', 'transport'))
        this.child.kill()
      }
    })
    this.child.stdin.on('error', () => {
      // Child close supplies transport failure if we received no database result.
    })
    this.child.on('error', (error) => this.fail(new NativeProfileError('Could not launch the Vast profile helper. ' + error.message, 'transport')))
    this.exited = new Promise<void>((resolve) => this.child.once('close', () => {
      this.lines.close()
      this.fail(new NativeProfileError('Vast profile helper disconnected.', 'transport'))
      resolve()
    }))
    this.keepAlive(false)
  }

  private fail(error: Error): void {
    this.failure = error
    this.pending?.reject(error)
  }

  private keepAlive(active: boolean): void {
    const method = active ? 'ref' : 'unref'
    this.child[method]()
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      const socket = stream as Socket
      socket[method]?.()
    }
  }

  async request<T>(request: object): Promise<T> {
    if (this.failure) throw this.failure
    if (this.pending) throw new Error('Concurrent request to the Vast profile helper.')
    this.keepAlive(true)
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      const payload = JSON.stringify(request) + '\n'
      return await new Promise<unknown>((resolve, reject) => {
        this.pending = { resolve, reject }
        timeout = setTimeout(() => {
          this.fail(new NativeProfileError('Vast profile helper timed out.', 'transport'))
          this.child.kill()
        }, requestTimeoutMs)
        this.child.stdin.write(payload)
      }) as T
    } finally {
      clearTimeout(timeout)
      this.pending = undefined
      this.keepAlive(false)
    }
  }

  async stop(): Promise<void> {
    this.keepAlive(true)
    this.child.stdin.end()
    await this.exited
  }
}

export class NativeProfileBackend {
  private process?: ProfileProcess
  private readonly directory: string

  constructor(userDataPath: string) {
    this.directory = join(userDataPath, profileDatabaseDirectory)
  }

  private async request<T>(request: object): Promise<T> {
    if (!this.process) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      this.process = new ProfileProcess(join(this.directory, 'profile.sqlite'))
    }
    try {
      return await this.process.request<T>(request)
    } catch (error) {
      if (error instanceof NativeProfileError && ['transport', 'corrupt'].includes(error.code)) {
        await this.stop()
      }
      throw error
    }
  }

  read(): Promise<NativeProfileSnapshot> {
    return this.request({ action: 'read' })
  }

  async commit(revision: number, change: ProfileMutation): Promise<NativeProfileStatus> {
    const request = { action: 'commit', revision, token: randomUUID(), change }
    try {
      return await this.request(request)
    } catch (error) {
      // SQLite may already have committed before the reply pipe was lost.
      // The same token makes a reconnect and resubmission idempotent.
      if (error instanceof NativeProfileError && error.code === 'transport') return this.request(request)
      throw error
    }
  }

  snapshot(path: string): Promise<number> {
    return this.request({ action: 'snapshot', path })
  }

  checkpoint(): Promise<void> {
    return this.request({ action: 'checkpoint' })
  }

  async stop(): Promise<void> {
    const running = this.process
    this.process = undefined
    await running?.stop()
  }
}
