import { randomUUID } from 'node:crypto'
import { readFile, rename } from 'node:fs/promises'
import { atomicWriteJson } from '../atomic-file'
import { SerializedTaskQueue } from '../serialized-task-queue'
import { canonicalCredentialUsername, resolveCredentialMatch } from '../../shared/passwords/credential-matching'
import { isWeakPassword } from '../../shared/passwords/password-generator'
import type { PasswordImportResult, PasswordInsights, SavedPassword, SavedPasswordKind } from '../../shared/passwords/types'
import { matchOrigins, signonOrigin, type RegistrableDomain } from './password-origin'

// Saved logins, encrypted with the operating system's key (DPAPI on Windows,
// the Secret Service or KWallet on Linux) through Electron safeStorage. The
// username, password and note are encrypted; the origin and timestamps stay
// readable so the file can be inspected and matched without decrypting.

export const PASSWORDS_FILE_NAME = 'passwords.json'
const MAX_ITEMS = 10_000
const MAX_NEVER_SAVED = 2_000
const MAX_USERNAME = 1_024
const MAX_PASSWORD = 4_096
const MAX_NOTE = 4_096

interface StoredPassword {
  id: string
  origin: string
  kind: SavedPasswordKind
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
  neverSaved: string[]
}

export interface CredentialInput {
  origin: string
  kind?: SavedPasswordKind
  realm?: string
  username: string
  password: string
  note?: string
}

export interface MatchingLogin {
  id: string
  origin: string
  username: string
  match: 'exact' | 'related'
  lastUsedAt?: number
  timesUsed: number
}

export type SaveResult = { action: 'saved' | 'updated' | 'unchanged'; id: string } | { action: 'ignored' }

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
    realm: text(item.realm, 1_024),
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

function validateCredential(input: CredentialInput): { origin: string; username: string; password: string; note?: string; kind: SavedPasswordKind; realm?: string } {
  const origin = signonOrigin(input.origin)
  if (!origin) throw new Error('Passwords can only be saved for http and https sites.')
  const username = text(input.username, MAX_USERNAME)
  if (username === undefined) throw new Error('The username is too long.')
  const password = text(input.password, MAX_PASSWORD)
  if (!password) throw new Error('The password is empty or too long.')
  const note = input.note === undefined ? undefined : text(input.note, MAX_NOTE)
  if (input.note !== undefined && note === undefined) throw new Error('The note is too long.')
  const kind = input.kind === 'http-auth' ? 'http-auth' : 'form'
  const realm = kind === 'http-auth' ? text(input.realm ?? '', 1_024) : undefined
  return { origin, username: username.trim(), password, note: note || undefined, kind, realm }
}

export class PasswordStore {
  private file?: PasswordFile
  private loading?: Promise<PasswordFile>
  private readonly queue = new SerializedTaskQueue()
  private readonly listeners = new Set<() => void>()

  private readonly crypto: PasswordCrypto
  /** The passwords file (passwords.json in the profile). */
  private readonly path: string
  private readonly registrableDomain: RegistrableDomain
  private readonly now: () => number

  constructor(crypto: PasswordCrypto, path: string, registrableDomain: RegistrableDomain, now: () => number = Date.now) {
    this.crypto = crypto
    this.path = path
    this.registrableDomain = registrableDomain
    this.now = now
  }

  status(): EncryptionStatus {
    return encryptionStatus(this.crypto)
  }

  /** Notified after every change, so open manager pages refresh. */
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
          neverSaved: Array.isArray(parsed.neverSaved)
            ? parsed.neverSaved.map((origin) => typeof origin === 'string' ? signonOrigin(origin) : undefined).filter((origin): origin is string => Boolean(origin)).slice(0, MAX_NEVER_SAVED)
            : []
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

  private publicItem(item: StoredPassword): SavedPassword {
    return {
      id: item.id,
      origin: item.origin,
      kind: item.kind,
      realm: item.realm,
      username: this.decryptOrEmpty(item.username),
      note: item.note ? this.decryptOrEmpty(item.note) || undefined : undefined,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      lastUsedAt: item.lastUsedAt,
      timesUsed: item.timesUsed
    }
  }

  async list(): Promise<SavedPassword[]> {
    const file = await this.load()
    return file.items.map((item) => this.publicItem(item)).sort((left, right) => left.origin.localeCompare(right.origin) || left.username.localeCompare(right.username))
  }

  async neverSaved(): Promise<string[]> {
    return [...(await this.load()).neverSaved].sort()
  }

  async isNeverSaved(origin: string): Promise<boolean> {
    const normalized = signonOrigin(origin)
    return Boolean(normalized && (await this.load()).neverSaved.includes(normalized))
  }

  /** Decrypts one password; callers decide whether the person may see it. */
  async password(id: string): Promise<string | undefined> {
    const item = (await this.load()).items.find((candidate) => candidate.id === id)
    if (!item) return undefined
    this.requireEncryption()
    return this.crypto.decrypt(item.password)
  }

  async entry(id: string): Promise<SavedPassword | undefined> {
    const item = (await this.load()).items.find((candidate) => candidate.id === id)
    return item ? this.publicItem(item) : undefined
  }

  /** Logins that may be offered on a page: same origin first, then related sites. */
  async matching(pageUrl: string, kind: SavedPasswordKind = 'form', realm?: string): Promise<MatchingLogin[]> {
    const pageOrigin = signonOrigin(pageUrl)
    if (!pageOrigin) return []
    const file = await this.load()
    const matches: MatchingLogin[] = []
    for (const item of file.items) {
      if (item.kind !== kind) continue
      if (kind === 'http-auth' && (item.origin !== pageOrigin || (item.realm ?? '') !== (realm ?? ''))) continue
      const match = kind === 'http-auth' ? 'exact' : matchOrigins(item.origin, pageOrigin, this.registrableDomain)
      if (!match) continue
      matches.push({ id: item.id, origin: item.origin, username: this.decryptOrEmpty(item.username), match, lastUsedAt: item.lastUsedAt, timesUsed: item.timesUsed })
    }
    return matches.sort((left, right) =>
      (left.match === right.match ? 0 : left.match === 'exact' ? -1 : 1) ||
      (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0) ||
      left.username.localeCompare(right.username))
  }

  /** What saving a submitted login would do, without saving it. */
  async plan(input: CredentialInput, previousPassword?: string): Promise<SaveResult> {
    const credential = validateCredential(input)
    const file = await this.load()
    const records = file.items
      .filter((item) => item.kind === credential.kind && item.origin === credential.origin && (item.realm ?? '') === (credential.realm ?? ''))
      .map((item) => ({ id: item.id, origin: item.origin, username: this.decryptOrEmpty(item.username), password: this.decryptOrEmpty(item.password), updatedAt: item.updatedAt, lastUsedAt: item.lastUsedAt }))
    const plan = resolveCredentialMatch({
      origin: credential.origin,
      username: credential.username,
      password: credential.password,
      kind: previousPassword ? 'change-password' : 'login',
      currentPassword: previousPassword
    }, records)
    if (plan.action === 'ignore') return { action: 'ignored' }
    if (plan.action === 'save') return { action: 'saved', id: '' }
    return { action: plan.action === 'update' ? 'updated' : 'unchanged', id: plan.recordId }
  }

  /** Saves a login captured from a page or added by hand, merging with an existing account. */
  save(input: CredentialInput, previousPassword?: string): Promise<SaveResult> {
    return this.queue.run(async () => {
      this.requireEncryption()
      const plan = await this.plan(input, previousPassword)
      const credential = validateCredential(input)
      const file = await this.load()
      const now = this.now()
      if (plan.action === 'ignored') return plan
      if (plan.action === 'unchanged') {
        const items = file.items.map((item) => item.id === plan.id ? { ...item, lastUsedAt: now, timesUsed: item.timesUsed + 1 } : item)
        await this.write({ ...file, items })
        return plan
      }
      if (plan.action === 'updated') {
        const items = file.items.map((item) => item.id === plan.id
          ? { ...item, username: this.crypto.encrypt(credential.username), password: this.crypto.encrypt(credential.password), updatedAt: now, lastUsedAt: now }
          : item)
        await this.write({ ...file, items })
        return plan
      }
      if (file.items.length >= MAX_ITEMS) throw new Error('The password list is full.')
      const id = randomUUID()
      const record: StoredPassword = {
        id,
        origin: credential.origin,
        kind: credential.kind,
        realm: credential.realm,
        username: this.crypto.encrypt(credential.username),
        password: this.crypto.encrypt(credential.password),
        note: credential.note ? this.crypto.encrypt(credential.note) : undefined,
        createdAt: now,
        updatedAt: now,
        lastUsedAt: now,
        timesUsed: 1
      }
      await this.write({ ...file, items: [...file.items, record], neverSaved: file.neverSaved.filter((origin) => origin !== credential.origin) })
      return { action: 'saved', id }
    })
  }

  /** Edits an entry's username, password or note. Its site cannot change. */
  update(id: string, change: { username?: string; password?: string; note?: string }): Promise<SavedPassword> {
    return this.mutate((file) => {
      this.requireEncryption()
      const current = file.items.find((item) => item.id === id)
      if (!current) throw new Error('This password no longer exists.')
      const username = change.username === undefined ? undefined : text(change.username, MAX_USERNAME)
      const password = change.password === undefined ? undefined : text(change.password, MAX_PASSWORD)
      const note = change.note === undefined ? undefined : text(change.note, MAX_NOTE)
      if (change.username !== undefined && username === undefined) throw new Error('The username is too long.')
      if (change.password !== undefined && !password) throw new Error('The password is empty or too long.')
      if (change.note !== undefined && note === undefined) throw new Error('The note is too long.')
      if (username !== undefined) {
        const clash = file.items.some((item) => item.id !== id && item.kind === current.kind && item.origin === current.origin &&
          (item.realm ?? '') === (current.realm ?? '') && canonicalCredentialUsername(this.decryptOrEmpty(item.username)) === canonicalCredentialUsername(username))
        if (clash) throw new Error('A password for this username is already saved for this site.')
      }
      const updated: StoredPassword = {
        ...current,
        username: username === undefined ? current.username : this.crypto.encrypt(username.trim()),
        password: password === undefined ? current.password : this.crypto.encrypt(password),
        note: note === undefined ? current.note : note ? this.crypto.encrypt(note) : undefined,
        updatedAt: this.now()
      }
      return { next: { ...file, items: file.items.map((item) => item.id === id ? updated : item) }, result: this.publicItem(updated) }
    })
  }

  remove(id: string): Promise<boolean> {
    return this.mutate((file) => {
      if (!file.items.some((item) => item.id === id)) return { result: false }
      return { next: { ...file, items: file.items.filter((item) => item.id !== id) }, result: true }
    })
  }

  markUsed(id: string): Promise<void> {
    return this.mutate((file) => ({
      next: { ...file, items: file.items.map((item) => item.id === id ? { ...item, lastUsedAt: this.now(), timesUsed: item.timesUsed + 1 } : item) },
      result: undefined
    }))
  }

  setNeverSaved(origin: string, never: boolean): Promise<void> {
    const normalized = signonOrigin(origin)
    if (!normalized) return Promise.reject(new Error('Only http and https sites can be listed.'))
    return this.mutate((file) => {
      const listed = file.neverSaved.includes(normalized)
      if (listed === never) return { result: undefined }
      const neverSaved = never ? [...file.neverSaved, normalized].slice(-MAX_NEVER_SAVED) : file.neverSaved.filter((item) => item !== normalized)
      return { next: { ...file, neverSaved }, result: undefined }
    })
  }

  async importLogins(items: Array<{ url: string; username: string; password: string; note?: string }>): Promise<PasswordImportResult> {
    const result: PasswordImportResult = { added: 0, updated: 0, unchanged: 0, skipped: 0 }
    for (const item of items) {
      if (!signonOrigin(item.url) || !item.password) {
        result.skipped += 1
        continue
      }
      try {
        const saved = await this.save({ origin: item.url, username: item.username, password: item.password, note: item.note })
        if (saved.action === 'saved') result.added += 1
        else if (saved.action === 'updated') result.updated += 1
        else if (saved.action === 'unchanged') result.unchanged += 1
        else result.skipped += 1
      } catch {
        result.skipped += 1
      }
    }
    return result
  }

  async exportLogins(): Promise<Array<{ name: string; url: string; username: string; password: string; note?: string }>> {
    this.requireEncryption()
    const file = await this.load()
    return file.items.filter((item) => item.kind === 'form').map((item) => ({
      name: new URL(item.origin).hostname,
      url: item.origin,
      username: this.decryptOrEmpty(item.username),
      password: this.crypto.decrypt(item.password),
      note: item.note ? this.decryptOrEmpty(item.note) || undefined : undefined
    }))
  }

  /** Chrome's Password Checkup, computed locally: weak and reused passwords. */
  async insights(): Promise<PasswordInsights> {
    const file = await this.load()
    if (!this.status().available) return { weak: [], reused: [] }
    const byPassword = new Map<string, StoredPassword[]>()
    const weak: string[] = []
    for (const item of file.items) {
      const password = this.decryptOrEmpty(item.password)
      if (!password) continue
      if (isWeakPassword(password)) weak.push(item.id)
      byPassword.set(password, [...(byPassword.get(password) ?? []), item])
    }
    const reused = [...byPassword.values()]
      .filter((group) => new Set(group.map((item) => item.origin)).size > 1)
      .flat()
      .map((item) => item.id)
    return { weak, reused }
  }
}
