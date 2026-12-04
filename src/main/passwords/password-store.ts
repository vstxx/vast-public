import { randomUUID } from 'node:crypto'
import { readFile, rename } from 'node:fs/promises'
import { atomicWriteJson } from '../atomic-file'
import { SerializedTaskQueue } from '../serialized-task-queue'
import type { LegacyWebsitePassword, SavedSiteSignIn } from '../../shared/passwords/types'
import { signonOrigin } from './password-origin'

// Saved site sign-ins: the username and password typed into Vast's own
// sign-in dialog when a site asks for them natively (HTTP Basic or Digest
// authentication). Nothing typed into a web page is ever stored here.
//
// Encrypted with the operating system's key (DPAPI on Windows, the Secret
// Service or KWallet on Linux) through Electron safeStorage. The username and
// password are encrypted; the origin, realm and timestamps stay readable so
// the file can be inspected and matched without decrypting.
//
// Vast 1.1.0 also saved website form logins in this file ("form" entries).
// Vast no longer saves or fills those; they stay on disk untouched until the
// person exports or deletes them from Settings, so nobody loses a password
// they kept only here.

export const PASSWORDS_FILE_NAME = 'passwords.json'
const MAX_ITEMS = 10_000
const MAX_USERNAME = 1_024
const MAX_PASSWORD = 4_096
const MAX_REALM = 1_024

type StoredKind = 'http-auth' | 'form'

interface StoredPassword {
  id: string
  origin: string
  kind: StoredKind
  realm?: string
  username: string
  password: string
  note?: string
  createdAt: number
  updatedAt: number
  lastUsedAt?: number
  timesUsed: number
}

interface PasswordFile {
  schemaVersion: 1
  items: StoredPassword[]
  /** Kept as read so a downgrade to 1.1.0 finds the file it wrote; never used. */
  neverSaved: string[]
}

export interface SiteSignInInput {
  origin: string
  realm?: string
  username: string
  password: string
}

export type RememberResult = 'saved' | 'updated' | 'unchanged'

export interface EncryptionStatus {
  available: boolean
  reason?: string
}

export interface PasswordCrypto {
  isAvailable(): boolean
  backend(): string | undefined
  encrypt(value: string): string
  decrypt(value: string): string
}

/** On Linux without a keyring, safeStorage falls back to a fixed key; Vast refuses that. */
export function encryptionStatus(crypto: PasswordCrypto): EncryptionStatus {
  if (!crypto.isAvailable()) return { available: false, reason: 'This system cannot encrypt passwords for Vast.' }
  if (crypto.backend() === 'basic_text') {
    return { available: false, reason: 'No secure keyring (GNOME Keyring or KWallet) is available, so Vast does not store passwords.' }
  }
  return { available: true }
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length <= max ? value : undefined
}

function validNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function sanitizeStored(value: unknown): StoredPassword | undefined {
  if (!value || typeof value !== 'object') return undefined
  const item = value as Record<string, unknown>
  const id = text(item.id, 64)
  const origin = typeof item.origin === 'string' ? signonOrigin(item.origin) : undefined
  const kind = item.kind === 'http-auth' ? 'http-auth' : item.kind === 'form' ? 'form' : undefined
  const username = text(item.username, 16_384)
  const password = text(item.password, 16_384)
  const createdAt = validNumber(item.createdAt)
  const updatedAt = validNumber(item.updatedAt)
  if (!id || !origin || !kind || username === undefined || !password || createdAt === undefined || updatedAt === undefined) return undefined
  return {
    id,
    origin,
    kind,
    realm: text(item.realm, MAX_REALM),
    username,
    password,
    note: text(item.note, 16_384),
    createdAt,
    updatedAt,
    lastUsedAt: validNumber(item.lastUsedAt),
    timesUsed: validNumber(item.timesUsed) ?? 0
  }
}

function emptyFile(): PasswordFile {
  return { schemaVersion: 1, items: [], neverSaved: [] }
}

function validateSignIn(input: SiteSignInInput): { origin: string; realm: string; username: string; password: string } {
  const origin = signonOrigin(input.origin)
  if (!origin) throw new Error('Sign-ins can only be saved for http and https sites.')
  const realm = text(input.realm ?? '', MAX_REALM)
  if (realm === undefined) throw new Error('The realm is too long.')
  const username = text(input.username, MAX_USERNAME)
  if (username === undefined) throw new Error('The username is too long.')
  const password = text(input.password, MAX_PASSWORD)
  if (!password) throw new Error('The password is empty or too long.')
  return { origin, realm, username: username.trim(), password }
}

const sameRealm = (item: StoredPassword, realm: string | undefined): boolean => (item.realm ?? '') === (realm ?? '')

export class PasswordStore {
  private file?: PasswordFile
  private loading?: Promise<PasswordFile>
  private readonly queue = new SerializedTaskQueue()
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly crypto: PasswordCrypto,
    /** The passwords file (passwords.json in the profile). */
    private readonly path: string,
    private readonly now: () => number = Date.now
  ) {}

  status(): EncryptionStatus {
    return encryptionStatus(this.crypto)
  }

  /** Notified after every change, so open Settings pages refresh. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private async load(): Promise<PasswordFile> {
    if (this.file) return this.file
    this.loading ??= (async () => {
      let raw: string
      try {
        raw = await readFile(this.path, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyFile()
        throw error
      }
      try {
        const parsed = JSON.parse(raw) as Partial<PasswordFile>
        if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.items)) throw new Error('unsupported')
        return {
          schemaVersion: 1,
          items: parsed.items.map(sanitizeStored).filter((item): item is StoredPassword => Boolean(item)).slice(0, MAX_ITEMS),
          neverSaved: Array.isArray(parsed.neverSaved) ? parsed.neverSaved.filter((origin): origin is string => typeof origin === 'string' && origin.length <= 2_048).slice(0, 2_000) : []
        }
      } catch {
        // Keep an unreadable file aside instead of overwriting it.
        await rename(this.path, `${this.path}.unreadable-${this.now()}`).catch(() => undefined)
        return emptyFile()
      }
    })()
    this.file = await this.loading
    this.loading = undefined
    return this.file
  }

  private async write(next: PasswordFile): Promise<void> {
    await atomicWriteJson(this.path, next)
    this.file = next
    for (const listener of this.listeners) listener()
  }

  private mutate<T>(change: (file: PasswordFile) => { next?: PasswordFile; result: T }): Promise<T> {
    return this.queue.run(async () => {
      const current = await this.load()
      const { next, result } = change(current)
      if (next) await this.write(next)
      return result
    })
  }

  private requireEncryption(): void {
    const status = this.status()
    if (!status.available) throw new Error(status.reason)
  }

  private decryptOrEmpty(value: string | undefined): string {
    if (!value) return ''
    try {
      return this.crypto.decrypt(value)
    } catch {
      return ''
    }
  }

  private publicItem(item: StoredPassword): SavedSiteSignIn {
    return {
      id: item.id,
      origin: item.origin,
      ...(item.realm ? { realm: item.realm } : {}),
      username: this.decryptOrEmpty(item.username),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      ...(item.lastUsedAt !== undefined ? { lastUsedAt: item.lastUsedAt } : {})
    }
  }

  /** Saved site sign-ins, for the list in Settings. Passwords stay in main. */
  async list(): Promise<SavedSiteSignIn[]> {
    const file = await this.load()
    return file.items
      .filter((item) => item.kind === 'http-auth')
      .map((item) => this.publicItem(item))
      .sort((left, right) => left.origin.localeCompare(right.origin) || (left.realm ?? '').localeCompare(right.realm ?? '') || left.username.localeCompare(right.username))
  }

  /** The sign-in saved for exactly this origin and realm, to prefill the dialog. */
  async find(origin: string, realm: string | undefined): Promise<{ id: string; username: string; password: string } | undefined> {
    const normalized = signonOrigin(origin)
    if (!normalized) return undefined
    const file = await this.load()
    const item = file.items
      .filter((candidate) => candidate.kind === 'http-auth' && candidate.origin === normalized && sameRealm(candidate, realm))
      .sort((left, right) => (right.lastUsedAt ?? right.updatedAt) - (left.lastUsedAt ?? left.updatedAt))[0]
    if (!item) return undefined
    this.requireEncryption()
    return { id: item.id, username: this.decryptOrEmpty(item.username), password: this.crypto.decrypt(item.password) }
  }

  async entry(id: string): Promise<SavedSiteSignIn | undefined> {
    const item = (await this.load()).items.find((candidate) => candidate.id === id && candidate.kind === 'http-auth')
    return item ? this.publicItem(item) : undefined
  }

  /**
   * Remembers a sign-in that worked. A site and realm keep one sign-in: a new
   * username or password replaces the saved one, as the dialog only fills one.
   */
  remember(input: SiteSignInInput): Promise<RememberResult> {
    return this.queue.run(async () => {
      this.requireEncryption()
      const credential = validateSignIn(input)
      const file = await this.load()
      const now = this.now()
      const current = file.items.find((item) => item.kind === 'http-auth' && item.origin === credential.origin && sameRealm(item, credential.realm))
      if (current) {
        const unchanged = this.decryptOrEmpty(current.username) === credential.username && this.decryptOrEmpty(current.password) === credential.password
        const updated: StoredPassword = unchanged
          ? { ...current, lastUsedAt: now, timesUsed: current.timesUsed + 1 }
          : { ...current, username: this.crypto.encrypt(credential.username), password: this.crypto.encrypt(credential.password), updatedAt: now, lastUsedAt: now, timesUsed: current.timesUsed + 1 }
        const items = file.items
          .filter((item) => item === current || !(item.kind === 'http-auth' && item.origin === credential.origin && sameRealm(item, credential.realm)))
          .map((item) => item === current ? updated : item)
        await this.write({ ...file, items })
        return unchanged ? 'unchanged' : 'updated'
      }
      if (file.items.length >= MAX_ITEMS) throw new Error('The sign-in list is full.')
      const record: StoredPassword = {
        id: randomUUID(),
        origin: credential.origin,
        kind: 'http-auth',
        ...(credential.realm ? { realm: credential.realm } : {}),
        username: this.crypto.encrypt(credential.username),
        password: this.crypto.encrypt(credential.password),
        createdAt: now,
        updatedAt: now,
        lastUsedAt: now,
        timesUsed: 1
      }
      await this.write({ ...file, items: [...file.items, record] })
      return 'saved'
    })
  }

  /** Deletes one saved site sign-in. Never touches anything else. */
  remove(id: string): Promise<boolean> {
    return this.mutate((file) => {
      if (!file.items.some((item) => item.id === id && item.kind === 'http-auth')) return { result: false }
      return { next: { ...file, items: file.items.filter((item) => item.id !== id) }, result: true }
    })
  }

  // --- Website passwords left by Vast 1.1.0 --------------------------------

  async legacyCount(): Promise<number> {
    return (await this.load()).items.filter((item) => item.kind === 'form').length
  }

  /** Decrypts the website passwords Vast 1.1.0 saved, for a one-time export. */
  async exportLegacy(): Promise<LegacyWebsitePassword[]> {
    this.requireEncryption()
    const file = await this.load()
    return file.items.filter((item) => item.kind === 'form').map((item) => ({
      name: new URL(item.origin).hostname,
      url: item.origin,
      username: this.decryptOrEmpty(item.username),
      password: this.crypto.decrypt(item.password),
      ...(item.note ? { note: this.decryptOrEmpty(item.note) || undefined } : {})
    }))
  }

  /** Deletes every website password Vast 1.1.0 saved; site sign-ins stay. */
  removeLegacy(): Promise<number> {
    return this.mutate((file) => {
      const kept = file.items.filter((item) => item.kind !== 'form')
      const removed = file.items.length - kept.length
      if (removed === 0) return { result: 0 }
      return { next: { ...file, items: kept, neverSaved: [] }, result: removed }
    })
  }
}
