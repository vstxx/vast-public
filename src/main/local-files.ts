// Serves local files to browser tabs through vast-file:// grants. See
// src/shared/local-files.ts for the model and why real file:// is not used.

import { app, type Session } from 'electron/main'
import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, readdir, readFile, realpath, stat, writeFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, sep } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LOCAL_FILE_PROTOCOL, LOCAL_FILE_SCHEME, LOCAL_VIEW_SOURCE_QUERY, localFileToken } from '../shared/local-files.ts'

/** Privileges for protocol.registerSchemesAsPrivileged (before app ready). */
export const LOCAL_FILE_SCHEME_PRIVILEGES = {
  scheme: LOCAL_FILE_SCHEME,
  // standard: relative links and resources resolve; stream: media seeking.
  // Not secure, no fetch/CORS/service workers: a local page is inert data.
  privileges: { standard: true, secure: false, supportFetchAPI: false, corsEnabled: false, stream: true, allowServiceWorkers: false, bypassCSP: false }
} as const

// Every response is a sandboxed document without allow-same-origin: an opaque
// origin, as Chrome gives file://. Scripts, forms, dialogs and popups work.
export const LOCAL_FILE_SANDBOX_CSP = 'sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock allow-presentation'
// Directory listings and error pages are Vast's own inert HTML.
const LISTING_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:"

const MIME: Record<string, string> = {
  '.html': 'text/html', '.htm': 'text/html', '.shtml': 'text/html', '.xhtml': 'application/xhtml+xml', '.xht': 'application/xhtml+xml', '.xml': 'text/xml', '.svg': 'image/svg+xml',
  '.txt': 'text/plain', '.text': 'text/plain', '.log': 'text/plain', '.md': 'text/plain', '.csv': 'text/plain', '.ini': 'text/plain', '.yml': 'text/plain', '.yaml': 'text/plain',
  '.json': 'application/json', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.wasm': 'application/wasm',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.flac': 'audio/flac',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mht': 'multipart/related', '.mhtml': 'multipart/related', '.pdf': 'application/pdf'
}
const TEXT_TYPES = /^(?:text\/|application\/(?:json|xml|xhtml\+xml)|image\/svg\+xml)/
const MAX_GRANTS = 256
const MAX_LISTING_ENTRIES = 5_000
const STORE_FILE = 'local-file-grants.json'

interface Grant {
  token: string
  root: string
  persistent: boolean
  usedAt: number
}

export interface LocalFileOpenResult {
  kind: 'file' | 'directory' | 'pdf'
  /** vast-file:// URL to load; for kind "pdf", the canonical path instead. */
  url: string
  path: string
  /** The folder's file:// URL, ending in "/". */
  rootFileUrl: string
  token: string
}

const grants = new Map<string, Grant>()
const tokensByRoot = new Map<string, string>()
const configured = new WeakSet<Session>()
const listeners = new Set<(token: string, rootFileUrl: string) => void>()
let loaded: Promise<void> | undefined
let saveTimer: NodeJS.Timeout | undefined

const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin'
const rootKey = (path: string): string => (caseInsensitive ? path.toLowerCase() : path)

function storePath(): string {
  return join(app.getPath('userData'), STORE_FILE)
}

function ensureLoaded(): Promise<void> {
  loaded ??= (async () => {
    try {
      const parsed = JSON.parse(await readFile(storePath(), 'utf8')) as unknown
      if (!Array.isArray(parsed)) return
      for (const entry of parsed.slice(0, MAX_GRANTS)) {
        if (!entry || typeof entry !== 'object') continue
        const { token, root, usedAt } = entry as Record<string, unknown>
        if (typeof token !== 'string' || !/^[a-f0-9]{32}$/.test(token) || typeof root !== 'string' || !isAbsolute(root) || isNetworkPath(root)) continue
        if (grants.has(token) || tokensByRoot.has(rootKey(root))) continue
        grants.set(token, { token, root, persistent: true, usedAt: typeof usedAt === 'number' ? usedAt : 0 })
        tokensByRoot.set(rootKey(root), token)
      }
    } catch {
      // No grants yet, or an unreadable file: start empty.
    }
  })()
  return loaded
}

function scheduleSave(): void {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = undefined
    const durable = [...grants.values()].filter((grant) => grant.persistent).sort((a, b) => b.usedAt - a.usedAt).slice(0, MAX_GRANTS)
    void mkdir(dirname(storePath()), { recursive: true })
      .then(() => writeFile(storePath(), JSON.stringify(durable.map(({ token, root, usedAt }) => ({ token, root, usedAt }))), 'utf8'))
      .catch(() => undefined)
  }, 500)
  saveTimer.unref?.()
}

function evict(): void {
  if (grants.size <= MAX_GRANTS) return
  const oldest = [...grants.values()].sort((a, b) => a.usedAt - b.usedAt)
  while (grants.size > MAX_GRANTS && oldest.length) {
    const grant = oldest.shift()!
    grants.delete(grant.token)
    tokensByRoot.delete(rootKey(grant.root))
  }
}

/** UNC and device paths: opening them can send credentials to another machine. */
export function isNetworkPath(path: string): boolean {
  return /^(?:\\\\|\/\/)/.test(path)
}

function rootFileUrl(root: string): string {
  const href = pathToFileURL(root).href
  return href.endsWith('/') ? href : `${href}/`
}

export function encodeLocalPath(relative: string): string {
  return relative.split(/[\\/]+/).filter(Boolean).map((segment) => encodeURIComponent(segment)).join('/')
}

/** Resolves omnibox, dialog, drop or command-line input to an absolute path. */
export function localPathFromInput(input: string): string {
  const value = input.trim()
  if (!value || value.length > 32_768 || value.includes('\0')) throw new Error('Invalid local path.')
  let path: string
  if (/^file:\/\//i.test(value)) {
    const parsed = new URL(value)
    if (parsed.hostname === '~') path = join(homedir(), decodeURIComponent(parsed.pathname))
    else if (parsed.hostname && parsed.hostname !== 'localhost') throw new Error('Files on other computers are not opened in Vast.')
    else path = fileURLToPath(parsed)
  } else if (value.startsWith('~/') || value === '~') {
    path = join(homedir(), value.slice(1))
  } else {
    path = value
  }
  if (!isAbsolute(path)) throw new Error('Use a full path to open a local file.')
  if (isNetworkPath(path)) throw new Error('Files on other computers are not opened in Vast.')
  return path
}

export function onLocalFileGrant(listener: (token: string, rootFileUrl: string) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function grantRoot(root: string, persistent: boolean): string {
  const key = rootKey(root)
  const existing = tokensByRoot.get(key)
  const now = Date.now()
  if (existing) {
    const grant = grants.get(existing)!
    grant.usedAt = now
    if (persistent && !grant.persistent) grant.persistent = true
    if (grant.persistent) scheduleSave()
    return existing
  }
  const token = randomBytes(16).toString('hex')
  grants.set(token, { token, root, persistent, usedAt: now })
  tokensByRoot.set(key, token)
  evict()
  if (persistent) scheduleSave()
  for (const listener of listeners) listener(token, rootFileUrl(root))
  return token
}

/**
 * Grants a local file's folder (or a folder itself) to browser tabs. Only
 * browser-owned commands call this: Open File, Open Folder, the omnibox, a
 * drop on Vast's chrome and the OS. Pages never can.
 */
export async function openLocalPath(input: string, options: { persistent: boolean }): Promise<LocalFileOpenResult> {
  await ensureLoaded()
  const requested = localPathFromInput(input)
  const canonical = await realpath(requested)
  if (isNetworkPath(canonical)) throw new Error('Files on other computers are not opened in Vast.')
  const info = await stat(canonical)
  if (info.isDirectory()) {
    const token = grantRoot(canonical, options.persistent)
    return { kind: 'directory', url: `${LOCAL_FILE_PROTOCOL}//${token}/`, path: canonical, rootFileUrl: rootFileUrl(canonical), token }
  }
  if (!info.isFile()) throw new Error('This is not a file Vast can open.')
  const root = dirname(canonical)
  const token = grantRoot(root, options.persistent)
  const url = `${LOCAL_FILE_PROTOCOL}//${token}/${encodeLocalPath(basename(canonical))}`
  return { kind: extname(canonical).toLowerCase() === '.pdf' ? 'pdf' : 'file', url, path: canonical, rootFileUrl: rootFileUrl(root), token }
}

/** token → the folder's file:// URL, for the omnibox's display of local tabs. */
export async function localFileRoots(): Promise<Record<string, string>> {
  await ensureLoaded()
  const roots: Record<string, string> = {}
  for (const grant of grants.values()) roots[grant.token] = rootFileUrl(grant.root)
  return roots
}

/** The canonical path a local tab URL refers to, inside its grant only. */
export async function resolveLocalFileUrl(rawUrl: string): Promise<{ path: string; grant: Grant; relative: string[] } | undefined> {
  await ensureLoaded()
  const token = localFileToken(rawUrl)
  const grant = token ? grants.get(token) : undefined
  if (!grant) return undefined
  const segments: string[] = []
  for (const raw of new URL(rawUrl).pathname.split('/')) {
    if (!raw) continue
    let segment: string
    try {
      segment = decodeURIComponent(raw)
    } catch {
      return undefined
    }
    if (segment === '.' || segment === '..' || segment.includes('\0') || /[\\/]/.test(segment) || (process.platform === 'win32' && segment.includes(':'))) return undefined
    segments.push(segment)
  }
  let real: string
  try {
    real = await realpath(join(grant.root, ...segments))
  } catch {
    return undefined
  }
  // Symlinks that leave the granted folder are not followed.
  const root = rootKey(grant.root)
  const candidate = rootKey(real)
  if (candidate !== root && !candidate.startsWith(root.endsWith(sep) ? root : root + sep)) return undefined
  return { path: real, grant, relative: segments }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`)
}

function htmlResponse(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': LISTING_CSP, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' }
  })
}

const PAGE_STYLE = 'body{font:14px/1.5 system-ui,sans-serif;margin:24px 32px;color:#1d1d1f;background:#fff}@media(prefers-color-scheme:dark){body{color:#e8e6ea;background:#141216}a{color:#d1a3ff}}h1{font-size:18px;font-weight:600;word-break:break-all}table{border-collapse:collapse;min-width:min(720px,100%)}td{padding:3px 16px 3px 0;white-space:nowrap}td.n{white-space:normal;word-break:break-all}.m{opacity:.65}'

function notFoundPage(): Response {
  return htmlResponse(`<!doctype html><meta charset="utf-8"><title>File not available</title><style>${PAGE_STYLE}</style><h1>This file is not available</h1><p>It was moved or deleted, or it was opened in an earlier session. Open it again with Open File (Ctrl+O).</p>`, 404)
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['kB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`
}

/** Listing links are absolute paths, so a folder URL needs no trailing slash. */
export async function directoryListing(path: string, title: string, relative: readonly string[]): Promise<string> {
  const base = `/${relative.map((segment) => encodeURIComponent(segment)).join('/')}${relative.length ? '/' : ''}`
  const entries = (await readdir(path, { withFileTypes: true })).slice(0, MAX_LISTING_ENTRIES)
  const rows = await Promise.all(entries.map(async (entry) => {
    const directory = entry.isDirectory()
    let size = ''
    let modified = ''
    try {
      const info = await stat(join(path, entry.name))
      if (!directory) size = formatSize(info.size)
      modified = info.mtime.toLocaleString()
    } catch {
      // Unreadable entries are listed without details.
    }
    return { name: entry.name, directory, size, modified }
  }))
  rows.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
  const lines = rows.map((row) => {
    const href = `${base}${encodeURIComponent(row.name)}${row.directory ? '/' : ''}`
    return `<tr><td class="n"><a href="${href}">${escapeHtml(row.name)}${row.directory ? '/' : ''}</a></td><td class="m">${row.size}</td><td class="m">${escapeHtml(row.modified)}</td></tr>`
  })
  const parentHref = `/${relative.slice(0, -1).map((segment) => encodeURIComponent(segment)).join('/')}${relative.length > 1 ? '/' : ''}`
  const parent = relative.length === 0 ? '' : `<p><a href="${parentHref}">Parent folder</a></p>`
  return `<!doctype html><meta charset="utf-8"><title>Index of ${escapeHtml(title)}</title><style>${PAGE_STYLE}</style><h1>Index of ${escapeHtml(title)}</h1>${parent}<table>${lines.join('')}</table>${rows.length === 0 ? '<p class="m">This folder is empty.</p>' : ''}`
}

async function sniffContentType(path: string): Promise<string> {
  const type = MIME[extname(path).toLowerCase()]
  if (type) return TEXT_TYPES.test(type) ? `${type}; charset=utf-8` : type
  // Unknown types: text without NUL bytes is shown, anything else downloads.
  const handle = await open(path, 'r')
  try {
    const sample = Buffer.alloc(4096)
    const { bytesRead } = await handle.read(sample, 0, sample.length, 0)
    return sample.subarray(0, bytesRead).includes(0) ? 'application/octet-stream' : 'text/plain; charset=utf-8'
  } finally {
    await handle.close()
  }
}

/** Parses a single "bytes=" range; undefined when absent or unusable. */
export function parseByteRange(header: string | null, size: number): { start: number; end: number } | 'unsatisfiable' | undefined {
  if (!header) return undefined
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (!match[1] && !match[2])) return undefined
  let start: number
  let end: number
  if (!match[1]) {
    const suffix = Number(match[2])
    if (suffix === 0) return 'unsatisfiable'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  }
  if (start >= size || start > end) return 'unsatisfiable'
  return { start, end }
}

export async function handleLocalFileRequest(request: Request): Promise<Response> {
  try {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 })
    // Defense in depth: a web page never gets local files, even with a token.
    const referrer = request.headers.get('referer') ?? ''
    if (/^(?:https?|wss?):/i.test(referrer)) return new Response(null, { status: 403 })
    const resolved = await resolveLocalFileUrl(request.url)
    if (!resolved) return notFoundPage()
    const info = await stat(resolved.path)
    if (info.isDirectory()) {
      const title = resolved.relative.length ? join(resolved.grant.root, ...resolved.relative) : resolved.grant.root
      return htmlResponse(await directoryListing(resolved.path, title, resolved.relative), 200)
    }
    if (!info.isFile()) return notFoundPage()
    resolved.grant.usedAt = Date.now()
    // View Source of a local file: its bytes as inert text.
    const viewSource = new URL(request.url).search === LOCAL_VIEW_SOURCE_QUERY
    const headers: Record<string, string> = {
      'content-type': viewSource ? 'text/plain; charset=utf-8' : await sniffContentType(resolved.path),
      'content-security-policy': LOCAL_FILE_SANDBOX_CSP,
      'x-content-type-options': 'nosniff',
      'accept-ranges': 'bytes',
      'cache-control': 'no-cache',
      'last-modified': info.mtime.toUTCString()
    }
    const range = parseByteRange(request.headers.get('range'), info.size)
    if (range === 'unsatisfiable') return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${info.size}` } })
    const start = range?.start ?? 0
    const end = range?.end ?? info.size - 1
    headers['content-length'] = String(info.size === 0 ? 0 : end - start + 1)
    if (range) headers['content-range'] = `bytes ${start}-${end}/${info.size}`
    const body = request.method === 'HEAD' || info.size === 0
      ? null
      : Readable.toWeb(createReadStream(resolved.path, { start, end })) as unknown as ReadableStream<Uint8Array>
    return new Response(body, { status: range ? 206 : 200, headers })
  } catch {
    return notFoundPage()
  }
}

export function registerLocalFileProtocol(target: Session): void {
  if (configured.has(target)) return
  configured.add(target)
  try {
    target.protocol.handle(LOCAL_FILE_SCHEME, handleLocalFileRequest)
  } catch (error) {
    console.warn('[local-files] Could not register the local file handler:', error)
  }
}

/** The person's own grants, for clearing with browsing data. */
export function forgetLocalFileGrants(): void {
  grants.clear()
  tokensByRoot.clear()
  scheduleSave()
}
