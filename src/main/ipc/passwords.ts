import { dialog } from 'electron/main'
import { writeFile } from 'node:fs/promises'
import type { PasswordManager } from '../passwords/password-manager'
import { passwordCsv } from '../../shared/passwords/password-csv'
import { assertNonEmptyString, assertObject, fail, type IpcHandle, type SenderWindowFor } from './registration'

function optionalString(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > max) throw new Error(`Invalid ${label}.`)
  return value
}

export function registerPasswordsIpc(handle: IpcHandle, senderWindowFor: SenderWindowFor, manager: PasswordManager): void {
  const { signIns, certificates, store, reauth } = manager

  // --- Sign-in and certificate dialogs (browser chrome) ---
  handle('vast:passwords:resolve-http-auth', async (event, requestId: unknown, answer: unknown) => {
    try {
      assertNonEmptyString(requestId, 'sign-in request', 64)
      let credentials: { username: string; password: string; remember: boolean } | null = null
      if (answer !== null && answer !== undefined) {
        assertObject(answer, 'credentials')
        credentials = { username: optionalString(answer.username, 'username', 1_024) ?? '', password: optionalString(answer.password, 'password', 4_096) ?? '', remember: answer.remember === true }
      }
      await signIns.resolve(event.sender, requestId, credentials)
      return { ok: true }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:forget-http-auth', async (event, requestId: unknown) => {
    try {
      assertNonEmptyString(requestId, 'sign-in request', 64)
      return { ok: await signIns.forget(event.sender, requestId) }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:resolve-client-certificate', async (event, requestId: unknown, fingerprint: unknown) => {
    try {
      assertNonEmptyString(requestId, 'certificate request', 64)
      certificates.resolve(event.sender, requestId, typeof fingerprint === 'string' && fingerprint.length <= 512 ? fingerprint : null)
      return { ok: true }
    } catch (error) {
      return fail(error)
    }
  })

  // --- Saved site sign-ins (Settings > Security) ---
  handle('vast:passwords:state', async () => {
    try {
      return { ok: true, state: await manager.state() }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:remove', async (_event, id: unknown) => {
    try {
      assertNonEmptyString(id, 'sign-in', 64)
      return { ok: true, removed: await store.remove(id) }
    } catch (error) {
      return fail(error)
    }
  })

  // --- Website passwords left by Vast 1.1.0: export once, then delete ---
  // Exporting decrypts every one of them, so the person confirms first.
  // Without Windows Hello, Settings asks in Vast and says so ("fallbackConfirmed").
  handle('vast:passwords:export-legacy', async (event, fallbackConfirmed: unknown) => {
    try {
      const outcome = await reauth.verify('Vast wants to export the website passwords it saved before.')
      if (outcome === 'cancelled' || (outcome === 'unavailable' && fallbackConfirmed !== true)) return { ok: false, reauth: outcome }
      const target = await dialog.showSaveDialog(senderWindowFor(event), {
        title: 'Export website passwords',
        defaultPath: 'Vast website passwords.csv',
        filters: [{ name: 'Password CSV', extensions: ['csv'] }]
      })
      if (target.canceled || !target.filePath) return { ok: true, canceled: true }
      const items = await store.exportLegacy()
      await writeFile(target.filePath, passwordCsv(items), { encoding: 'utf8', mode: 0o600 })
      return { ok: true, count: items.length }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:remove-legacy', async () => {
    try {
      return { ok: true, removed: await store.removeLegacy() }
    } catch (error) {
      return fail(error)
    }
  })
}
