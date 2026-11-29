import { safeStorage, session, type WebContents } from 'electron/main'
import type { BrowserSettings } from '../../shared/types'
import type { PasswordManagerState } from '../../shared/passwords/types'
import { VAST_DEFAULT_WEBVIEW_PARTITION } from '../../shared/oauth'
import { windowRegistry } from '../windows/WindowRegistry'
import { PasswordReauth } from './password-reauth'
import { PasswordService } from './password-service'
import { PASSWORDS_FILE_NAME, PasswordStore, type PasswordCrypto } from './password-store'
import { dataFilePath } from '../data-path'
import { getDomain } from '../tldts-runtime'
import { isDurableSession } from '../session-persistence'

/** Electron safeStorage: DPAPI on Windows, the Secret Service or KWallet on Linux. */
const safeStorageCrypto: PasswordCrypto = {
  isAvailable: () => safeStorage.isEncryptionAvailable(),
  backend: () => process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : undefined,
  encrypt: (value) => safeStorage.encryptString(value).toString('base64'),
  decrypt: (value) => safeStorage.decryptString(Buffer.from(value, 'base64'))
}

export interface PasswordManager {
  store: PasswordStore
  reauth: PasswordReauth
  service: PasswordService
  state(): Promise<PasswordManagerState>
}

export interface PasswordManagerOptions {
  settings(): BrowserSettings
  /** A password-manager extension that turned the browser's manager off for a session. */
  extensionController(targetSession: Electron.Session): Promise<{ id: string; name: string } | undefined>
}

export function createPasswordManager(options: PasswordManagerOptions): PasswordManager {
  const store = new PasswordStore(safeStorageCrypto, dataFilePath(PASSWORDS_FILE_NAME), getDomain)
  const reauth = new PasswordReauth()
  const service = new PasswordService(store, {
    // A private (in-memory) session never offers to save or update a login:
    // nothing typed there may reach the durable vault. Filling logins the
    // person already saved stays available, as in Chrome's Incognito.
    offerToSave: async (contents: WebContents) => isDurableSession(contents.session) && options.settings().passwords.offerToSave && !await options.extensionController(contents.session),
    autofill: async (contents: WebContents) => options.settings().passwords.autofill && !await options.extensionController(contents.session)
  })
  service.install()
  // Open manager pages refresh whenever the list changes.
  store.subscribe(() => windowRegistry.broadcast('vast:passwords:changed'))

  return {
    store,
    reauth,
    service,
    async state() {
      const status = store.status()
      const managedByExtension = await options.extensionController(session.fromPartition(VAST_DEFAULT_WEBVIEW_PARTITION))
      const settings = options.settings().passwords
      return {
        available: status.available,
        unavailableReason: status.reason,
        enabled: (settings.offerToSave || settings.autofill) && !managedByExtension,
        ...(managedByExtension ? { managedByExtension } : {}),
        items: await store.list(),
        neverSaved: await store.neverSaved(),
        insights: await store.insights()
      }
    }
  }
}
