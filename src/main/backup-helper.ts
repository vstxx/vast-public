import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export interface ArchiveProgress {
  processedBytes: number
  totalBytes: number
}

export interface ArchiveOptions {
  signal?: AbortSignal
  onProgress?: (progress: ArchiveProgress) => void
  onCommit?: () => void
  helperDirectory?: string
}

type HelperRequest =
  | { action: 'pack'; root: string; archive: string; files: string[] }
  | { action: 'extract'; archive: string; staging: string }
  | { action: 'list'; archive: string }

export async function runBackupHelper<TResult>(
  request: HelperRequest,
  options: ArchiveOptions,
  packMetadata?: (inventory: unknown) => { manifest: string; readme: string }
): Promise<TResult> {
  options.signal?.throwIfAborted()
  const directory = options.helperDirectory ?? join(process.cwd(), '.vast-build', 'vast-backup', process.platform + '-' + process.arch)
  const executable = join(directory, process.platform === 'win32' ? 'vast-backup.exe' : 'vast-backup')
  const child = spawn(executable, {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true
  })
  let failure: Error | undefined
  let inputError: Error | undefined
  let complete: TResult | undefined
  let receivedInventory = false
  const kill = (): void => { child.kill() }
  const abort = (): void => {
    failure ??= new Error('Backup operation cancelled.')
    kill()
  }
  process.once('exit', kill)
  options.signal?.addEventListener('abort', abort, { once: true })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  try {
    await new Promise<void>((resolve) => {
      child.once('error', (error) => {
        failure ??= new Error('Could not start the Vast backup helper. Repair the Vast installation or rebuild the development checkout.', { cause: error })
      })
      // Prefer a failure reported by the helper itself over a closed stdin pipe.
      child.stdin.on('error', (error) => { inputError = error })
      lines.on('line', (line) => {
        if (failure) return
        try {
          if (line.length > 48 * 1024 * 1024) throw new Error('Vast backup helper returned an oversized response.')
          const event = JSON.parse(line)
          switch (event.type) {
            case 'progress':
              options.onProgress?.({ processedBytes: event.processedBytes, totalBytes: event.totalBytes })
              break
            case 'inventory':
              if (!packMetadata || receivedInventory) throw new Error('Unexpected Vast backup inventory.')
              receivedInventory = true
              child.stdin.end(JSON.stringify(packMetadata(event.checksums)) + '\n')
              break
            case 'complete':
              if (complete || (packMetadata && !receivedInventory)) throw new Error('Unexpected Vast backup completion.')
              complete = event as TResult
              break
            case 'error':
              failure = new Error(String(event.message))
              break
            default:
              throw new Error('Unexpected Vast backup helper response.')
          }
        } catch (error) {
          failure = error instanceof Error ? error : new Error(String(error))
          kill()
        }
      })
      child.once('close', (code, signal) => {
        if (code !== 0 || complete === undefined) {
          failure ??= new Error('Vast backup helper exited before completing the operation' + (signal ? ' (' + signal + ').' : ' (exit code ' + code + ').'), { cause: inputError })
        }
        resolve()
      })
      const payload = JSON.stringify(request) + '\n'
      if (packMetadata) child.stdin.write(payload)
      else child.stdin.end(payload)
      if (options.signal?.aborted) abort()
    })
    if (failure) throw failure
    options.signal?.throwIfAborted()
    return complete!
  } finally {
    lines.close()
    options.signal?.removeEventListener('abort', abort)
    process.removeListener('exit', kill)
  }
}
