import { safeStorage } from 'electron/main'
import type { BrowserSettings } from '../../shared/types'
import type { PasswordManagerState } from '../../shared/passwords/types'
import { windowRegistry } from '../windows/WindowRegistry'
import { PasswordReauth } from './password-reauth'
import { ClientCertificateService } from './client-certificate-service'
import { SiteSignInService } from './site-sign-in-service'
import { PASSWORDS_FILE_NAME, PasswordStore, type PasswordCrypto } from './password-store'
import { dataFilePath } from '../data-path'

/** Electron safeStorage: DPAPI on Windows, the Secret Service or KWallet on Linux. */
const safeStorageCrypto: PasswordCrypto = {
  isAvailable: () => safeStorage.isEncryptionAvailable(),
  backend: () => process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : undefined,
  encrypt: (value) => safeStorage.encryptString(value).toString('base64'),
  decrypt: (value) => safeStorage.decryptString(Buffer.from(value, 'base64'))
}

export interface PasswordManager {
  store: PasswordStore
  /** Confirms the person before the website passwords left by Vast 1.1.0 are exported. */
  reauth: PasswordReauth
  signIns: SiteSignInService
  certificates: ClientCertificateService
  state(): Promise<PasswordManagerState>
}

export interface PasswordManagerOptions {
  settings(): BrowserSettings
}

// Site sign-ins only: password-manager extensions own website logins, so
// nothing here depends on what an extension set through chrome.privacy.
export function createPasswordManager(options: PasswordManagerOptions): PasswordManager {
  const store = new PasswordStore(safeStorageCrypto, dataFilePath(PASSWORDS_FILE_NAME))
  const reauth = new PasswordReauth()
  const signIns = new SiteSignInService(store, { enabled: () => options.settings().passwords.siteSignIns })
  const certificates = new ClientCertificateService()
  signIns.install()
  certificates.install()
  // Open Settings pages refresh whenever the list changes.
  store.subscribe(() => windowRegistry.broadcast('vast:passwords:changed'))

  return {
    store,
    reauth,
    signIns,
    certificates,
    async state() {
      const status = store.status()
      return {
        available: status.available,
        ...(status.reason ? { unavailableReason: status.reason } : {}),
        items: await store.list(),
        legacyWebsitePasswords: await store.legacyCount()
      }
    }
  }
}
