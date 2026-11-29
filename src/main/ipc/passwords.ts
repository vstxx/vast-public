import { clipboard, dialog } from 'electron/main'
import { readFile, writeFile } from 'node:fs/promises'
import type { PasswordManager } from '../passwords/password-manager'
import { parsePasswordImportCsv, passwordCsv } from '../../shared/passwords/password-csv'
import type { PasswordOfferAction } from '../../shared/passwords/types'
import { assertNonEmptyString, assertObject, fail, type IpcHandle, type SenderWindowFor } from './registration'

const OFFER_ACTIONS = new Set<PasswordOfferAction>(['save', 'never', 'dismiss'])

function optionalString(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > max) throw new Error(`Invalid ${label}.`)
  return value
}

export function registerPasswordsIpc(handle: IpcHandle, senderWindowFor: SenderWindowFor, manager: PasswordManager): void {
  const { service, store, reauth } = manager

  // Sensitive actions confirm the person first. Without Windows Hello the
  // page asks in Vast and says so ("fallbackConfirmed").
  const verify = async (message: string, fallbackConfirmed: unknown): Promise<{ ok: true } | { ok: false; reauth: 'cancelled' | 'unavailable' }> => {
    const outcome = await reauth.verify(message)
    if (outcome === 'verified') return { ok: true }
    if (outcome === 'unavailable' && fallbackConfirmed === true) return { ok: true }
    return { ok: false, reauth: outcome }
  }

  // --- Dropdown, save bubble and dialogs (browser chrome) ---
  handle('vast:passwords:accept', async (event, sessionId: unknown, choice: unknown) => {
    try {
      assertNonEmptyString(sessionId, 'suggestion session', 64)
      assertNonEmptyString(choice, 'suggestion', 64)
      await service.accept(event.sender, sessionId, choice)
      return { ok: true }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:popup-state', async (event, webContentsId: unknown, open: unknown, highlighted: unknown) => {
    if (!Number.isInteger(webContentsId)) return fail(new Error('Invalid tab.'))
    service.setPopupState(event.sender, webContentsId as number, open === true, highlighted === true)
    return { ok: true }
  })
  handle('vast:passwords:offer-password', async (event, offerId: unknown) => {
    try {
      assertNonEmptyString(offerId, 'offer', 64)
      return { ok: true, password: service.offerPassword(event.sender, offerId) }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:resolve-offer', async (event, offerId: unknown, action: unknown, username: unknown) => {
    try {
      assertNonEmptyString(offerId, 'offer', 64)
      if (typeof action !== 'string' || !OFFER_ACTIONS.has(action as PasswordOfferAction)) throw new Error('Invalid choice.')
      await service.resolveOffer(event.sender, offerId, action as PasswordOfferAction, optionalString(username, 'username', 1_024))
      return { ok: true }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:current-offer', async (event, webContentsId: unknown) => {
    if (!Number.isInteger(webContentsId)) return fail(new Error('Invalid tab.'))
    return { ok: true, offer: service.currentOffer(event.sender, webContentsId as number) }
  })
  handle('vast:passwords:resolve-http-auth', async (event, requestId: unknown, answer: unknown) => {
    try {
      assertNonEmptyString(requestId, 'sign-in request', 64)
      let credentials: { username: string; password: string; remember: boolean } | null = null
      if (answer !== null && answer !== undefined) {
        assertObject(answer, 'credentials')
        credentials = { username: optionalString(answer.username, 'username', 1_024) ?? '', password: optionalString(answer.password, 'password', 4_096) ?? '', remember: answer.remember === true }
      }
      await service.resolveHttpAuth(event.sender, requestId, credentials)
      return { ok: true }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:forget-http-auth', async (event, requestId: unknown) => {
    try {
      assertNonEmptyString(requestId, 'sign-in request', 64)
      return { ok: await service.forgetHttpAuth(event.sender, requestId) }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:resolve-client-certificate', async (event, requestId: unknown, fingerprint: unknown) => {
    try {
      assertNonEmptyString(requestId, 'certificate request', 64)
      service.resolveClientCertificate(event.sender, requestId, typeof fingerprint === 'string' && fingerprint.length <= 512 ? fingerprint : null)
      return { ok: true }
    } catch (error) {
      return fail(error)
    }
  })

  // --- Password manager page ---
  handle('vast:passwords:state', async () => {
    try {
      return { ok: true, state: await manager.state() }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:reveal', async (_event, id: unknown, fallbackConfirmed: unknown) => {
    try {
      assertNonEmptyString(id, 'password', 64)
      const verified = await verify('Vast wants to show a saved password.', fallbackConfirmed)
      if (!verified.ok) return verified
      return { ok: true, password: await store.password(id) ?? '' }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:copy', async (_event, id: unknown, field: unknown, fallbackConfirmed: unknown) => {
    try {
      assertNonEmptyString(id, 'password', 64)
      if (field !== 'username' && field !== 'password') throw new Error('Invalid field.')
      if (field === 'username') {
        clipboard.writeText((await store.entry(id))?.username ?? '')
        return { ok: true }
      }
      const verified = await verify('Vast wants to copy a saved password.', fallbackConfirmed)
      if (!verified.ok) return verified
      clipboard.writeText(await store.password(id) ?? '')
      return { ok: true }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:add', async (_event, input: unknown) => {
    try {
      assertObject(input, 'password')
      const result = await store.save({
        origin: optionalString(input.url, 'site', 2_048) ?? '',
        username: optionalString(input.username, 'username', 1_024) ?? '',
        password: optionalString(input.password, 'password', 4_096) ?? '',
        note: optionalString(input.note, 'note', 4_096) || undefined
      })
      if (result.action === 'ignored') throw new Error('This login could not be added.')
      return { ok: true, result: result.action }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:update', async (_event, id: unknown, change: unknown, fallbackConfirmed: unknown) => {
    try {
      assertNonEmptyString(id, 'password', 64)
      assertObject(change, 'change')
      const verified = await verify('Vast wants to edit a saved password.', fallbackConfirmed)
      if (!verified.ok) return verified
      const item = await store.update(id, {
        username: optionalString(change.username, 'username', 1_024),
        password: optionalString(change.password, 'password', 4_096),
        note: optionalString(change.note, 'note', 4_096)
      })
      return { ok: true, item }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:remove', async (_event, id: unknown) => {
    try {
      assertNonEmptyString(id, 'password', 64)
      return { ok: true, removed: await store.remove(id) }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:set-never', async (_event, origin: unknown, never: unknown) => {
    try {
      assertNonEmptyString(origin, 'site', 2_048)
      await store.setNeverSaved(origin, never === true)
      return { ok: true }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:import', async (event) => {
    try {
      const selection = await dialog.showOpenDialog(senderWindowFor(event), {
        title: 'Import passwords',
        properties: ['openFile'],
        filters: [{ name: 'Password CSV', extensions: ['csv'] }]
      })
      const file = selection.filePaths[0]
      if (selection.canceled || !file) return { ok: true, canceled: true }
      const raw = await readFile(file, 'utf8')
      if (raw.length > 20 * 1024 * 1024) throw new Error('The file is too large.')
      const parsed = parsePasswordImportCsv(raw)
      const result = await store.importLogins(parsed.items)
      return { ok: true, result: { ...result, skipped: result.skipped + parsed.skipped } }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:passwords:export', async (event, fallbackConfirmed: unknown) => {
    try {
      const verified = await verify('Vast wants to export your saved passwords.', fallbackConfirmed)
      if (!verified.ok) return verified
      const target = await dialog.showSaveDialog(senderWindowFor(event), {
        title: 'Export passwords',
        defaultPath: 'Vast Passwords.csv',
        filters: [{ name: 'Password CSV', extensions: ['csv'] }]
      })
      if (target.canceled || !target.filePath) return { ok: true, canceled: true }
      const items = await store.exportLogins()
      await writeFile(target.filePath, passwordCsv(items), { encoding: 'utf8', mode: 0o600 })
      return { ok: true, count: items.length }
    } catch (error) {
      return fail(error)
    }
  })
}
