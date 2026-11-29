// Browser-owned website permissions for every Vast session: the check and
// request handlers, prompts, answer lifetimes, private-session isolation,
// File System Access grants and the live state pages read.
//
// Decisions are keyed by the top-level origin (Chrome's permission
// delegation: an embedded frame only gets what the page it is on was given,
// and Chromium enforces Permissions Policy before asking), the workspace scope
// and, for private sessions, the Session object itself.

import { webContents as allWebContents, type BrowserWindow, type Session, type WebContents } from 'electron/main'
import { randomUUID } from 'node:crypto'
import { normalize, resolve, sep } from 'node:path'
import type { BrowserSettings, PermissionSetting, SitePermissionKind, SitePermissionOverride, UiPromptPayload } from '../../shared/types'
import { isDurableSession, onPrivateSessionEnded } from '../session-persistence'
import {
  DismissalEmbargo,
  KIND_POLICIES,
  QUERYABLE_KINDS,
  VisitGrants,
  answerEffect,
  effectivePermissionState,
  originFromPermissionUrl,
  permissionKindsFromElectronPermission,
  permissionOriginFromFrame,
  promptActionsFor,
  removeOverrides,
  storedPolicy,
  upsertOverride,
  type DecisionKey,
  type OverrideRemoval,
  type PermissionState
} from './permission-model'

export interface SitePermissionDependencies {
  settings: () => BrowserSettings
  /** Workspace identity of an isolated or ephemeral session; undefined when shared. */
  workspaceScope: (target: Session) => string | undefined
  ownerWindow: (contents: WebContents | undefined | null) => BrowserWindow | undefined
  requestPrompt: (window: BrowserWindow, prompt: Omit<UiPromptPayload, 'id'> & { id: string }, timeoutMs?: number) => Promise<string | undefined>
  cancelPrompt: (id: string) => void
  /** Durable decisions: one serialized read-modify-write against stored data. */
  mutateDurable: (mutate: (current: readonly SitePermissionOverride[]) => SitePermissionOverride[]) => Promise<readonly SitePermissionOverride[]>
  /** Hard rules outside the site decision (WebRTC disabled, spoofed fixed location). */
  forcedDecision: (origin: string, kind: SitePermissionKind, settings: BrowserSettings) => boolean | undefined
  onMediaGranted: (contents: WebContents) => void
  onExclusiveAccessGranted: (contents: WebContents, kind: 'pointer-lock' | 'keyboard-lock') => void
  /** Tells the person a restricted folder cannot be shared. */
  notify: (window: BrowserWindow | undefined, message: { tone: 'warning' | 'info'; title: string; message: string }) => void
}

type PermissionDetails = Electron.PermissionRequest | Electron.MediaAccessPermissionRequest | Electron.FilesystemPermissionRequest | Electron.OpenExternalPermissionRequest
type CheckDetails = Electron.PermissionCheckHandlerHandlerDetails & { embeddingOrigin?: string; filePath?: string; isDirectory?: boolean; fileAccessType?: string }

// Longer than the prompt dialog's exit (motion and focus hand-back).
const EXCLUSIVE_ACCESS_PROMPT_SETTLE_MS = 700
const EXCLUSIVE_ACCESS_FOCUS_SETTLE_MS = 120
const PROMPT_TIMEOUT_MS = 120_000

let dependencies: SitePermissionDependencies | undefined
const configuredSessions = new WeakSet<Session>()
const sessionIds = new WeakMap<Session, number>()
let nextSessionId = 1
/** Decisions made in private sessions: memory only, gone with the session. */
const privateOverrides = new WeakMap<Session, SitePermissionOverride[]>()
const visitGrants = new VisitGrants()
const embargo = new DismissalEmbargo()
/** Bumped on every cross-document main-frame navigation of a tab. */
const documentGeneration = new Map<number, number>()
const trackedContents = new Set<number>()
const pendingPrompts = new Map<string, Array<(allowed: boolean) => void>>()

// File System Access. Chromium creates read grants itself when the person
// picks or drops a file; with a check handler installed it asks Vast for
// their status. Read access stays with the origin unless revoked; editing
// needs a visit-scoped "Allow" from Vast for that exact path or a folder above.
const fileWriteGrants = new WeakMap<Session, Map<string, Array<{ path: string; isDirectory: boolean }>>>()
const fileReadRevoked = new WeakMap<Session, Set<string>>()

function deps(): SitePermissionDependencies {
  if (!dependencies) throw new Error('Site permissions are not configured.')
  return dependencies
}

function sessionScope(target: Session): string {
  let id = sessionIds.get(target)
  if (!id) {
    id = nextSessionId++
    sessionIds.set(target, id)
  }
  return `${id}:${deps().workspaceScope(target) ?? ''}`
}

/** The committed top-level origin of a tab, from its main frame. */
export function topLevelOrigin(contents: WebContents): string | undefined {
  if (contents.isDestroyed()) return undefined
  try {
    const frameOrigin = contents.mainFrame?.origin
    if (frameOrigin && frameOrigin !== 'null') return originFromPermissionUrl(frameOrigin)
  } catch {
    // Fall back to the committed URL.
  }
  return originFromPermissionUrl(contents.getURL())
}

function generationOf(contents: WebContents): number {
  return documentGeneration.get(contents.id) ?? 0
}

function overridesFor(target: Session): readonly SitePermissionOverride[] {
  return privateOverrides.get(target) ?? []
}

function decisionKey(target: Session, kind: SitePermissionKind, topOrigin: string, frameOrigin: string): DecisionKey {
  const workspaceId = deps().workspaceScope(target)
  return KIND_POLICIES[kind]?.keyedByEmbedding
    ? { origin: frameOrigin, kind, workspaceId, embeddingOrigin: topOrigin }
    : { origin: topOrigin, kind, workspaceId }
}

function storedFor(target: Session, key: DecisionKey, settings = deps().settings()): PermissionSetting {
  const forced = deps().forcedDecision(key.origin, key.kind, settings)
  if (forced !== undefined) return forced ? 'allow' : 'block'
  return storedPolicy(settings, overridesFor(target), key, isDurableSession(target))
}

function allowedNow(target: Session, contentsId: number | undefined, key: DecisionKey, settings = deps().settings()): boolean {
  const stored = storedFor(target, key, settings)
  return stored === 'allow' || (stored !== 'block' && visitGrants.has(contentsId, sessionScope(target), key.origin, key.kind))
}

/**
 * Storage Access the person allowed for this embedded site on this top-level
 * site. Vast's own third-party cookie filter honors it, so an allowed
 * document.requestStorageAccess() actually gets its cookies.
 */
export function storageAccessGrantedFor(target: Session, requestUrl: string, topLevelUrl: string): boolean {
  if (!dependencies) return false
  const origin = originFromPermissionUrl(requestUrl)
  const top = originFromPermissionUrl(topLevelUrl)
  if (!origin || !top || origin === top) return false
  return storedFor(target, { origin, kind: 'storage-access', workspaceId: deps().workspaceScope(target), embeddingOrigin: top }) === 'allow'
}

/** The device chooser may open for this site (not blocked in Settings or Site information). */
export function deviceKindAllowed(contents: WebContents, frameOrigin: string, kind: 'usb' | 'hid' | 'serial' | 'bluetooth'): boolean {
  if (!dependencies || contents.isDestroyed() || !deps().ownerWindow(contents)) return false
  const topOrigin = topLevelOrigin(contents)
  if (!topOrigin) return false
  return storedFor(contents.session, decisionKey(contents.session, kind, topOrigin, frameOrigin)) !== 'block'
}

/** Pages read the same state the handlers enforce. */
export function permissionStatesForWebContents(contents: WebContents, requestedUrl: string): Record<string, PermissionState> {
  const states: Record<string, PermissionState> = {}
  if (contents.isDestroyed() || !dependencies || !deps().ownerWindow(contents)) return states
  const origin = originFromPermissionUrl(requestedUrl)
  const committed = topLevelOrigin(contents)
  // The preload asks while its own document is starting; a stale request for
  // a document the tab no longer shows gets nothing.
  if (!origin || (committed && committed !== origin && originFromPermissionUrl(contents.getURL()) !== origin)) return states
  const target = contents.session
  const settings = deps().settings()
  const scope = sessionScope(target)
  for (const kind of QUERYABLE_KINDS) {
    if (KIND_POLICIES[kind].keyedByEmbedding) continue
    const key = decisionKey(target, kind, origin, origin)
    const forced = deps().forcedDecision(origin, kind, settings)
    const state = effectivePermissionState({
      stored: storedPolicy(settings, overridesFor(target), key, isDurableSession(target)),
      visitGranted: visitGrants.has(contents.id, scope, origin, kind),
      embargoed: embargo.isEmbargoed(scope, origin, kind),
      forced: forced === undefined ? undefined : forced ? 'granted' : 'denied'
    })
    for (const name of KIND_POLICIES[kind].queryNames) states[name] = state
  }
  return states
}

/** Pushes the live state to every open document of the site in that session. */
function publishStates(target: Session, origin: string): void {
  for (const contents of allWebContents.getAllWebContents()) {
    if (contents.isDestroyed() || contents.session !== target || contents.getType() !== 'webview') continue
    if (topLevelOrigin(contents) !== origin) continue
    const states = permissionStatesForWebContents(contents, contents.getURL())
    if (Object.keys(states).length > 0) contents.send('vast:permission-state', states)
  }
}

function trackContents(contents: WebContents): void {
  if (trackedContents.has(contents.id)) return
  trackedContents.add(contents.id)
  const id = contents.id
  const target = contents.session
  contents.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return
    documentGeneration.set(id, (documentGeneration.get(id) ?? 0) + 1)
    const before = topLevelOrigin(contents)
    const next = originFromPermissionUrl(url)
    visitGrants.navigated(id, next)
    if (before && before !== next) releaseFileGrantsIfUnused(target, before, id)
  })
  contents.once('destroyed', () => {
    const before = (() => {
      try { return originFromPermissionUrl(contents.getURL()) } catch { return undefined }
    })()
    trackedContents.delete(id)
    documentGeneration.delete(id)
    visitGrants.end(id)
    if (before) releaseFileGrantsIfUnused(target, before, id)
  })
}

// --- File System Access -----------------------------------------------------

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' || process.platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function isWithin(child: string, parent: string): boolean {
  if (samePath(child, parent)) return true
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`
  return process.platform === 'win32' || process.platform === 'darwin'
    ? child.toLowerCase().startsWith(prefix.toLowerCase())
    : child.startsWith(prefix)
}

function normalizedPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 32_768 || raw.includes('\0')) return undefined
  return normalize(resolve(raw))
}

function fileWriteAllowed(target: Session, origin: string, path: string): boolean {
  const grants = fileWriteGrants.get(target)?.get(origin) ?? []
  return grants.some((grant) => grant.isDirectory ? isWithin(path, grant.path) : samePath(path, grant.path))
}

function grantFileAccess(target: Session, origin: string, path: string, isDirectory: boolean, mode: 'readable' | 'writable'): void {
  if (mode === 'readable') {
    fileReadRevoked.get(target)?.delete(origin)
    return
  }
  const byOrigin = fileWriteGrants.get(target) ?? new Map<string, Array<{ path: string; isDirectory: boolean }>>()
  const grants = byOrigin.get(origin) ?? []
  if (!grants.some((grant) => samePath(grant.path, path))) grants.push({ path, isDirectory })
  byOrigin.set(origin, grants.slice(-200))
  fileWriteGrants.set(target, byOrigin)
}

/** Chrome keeps file grants while any tab of the site is open in the profile. */
function releaseFileGrantsIfUnused(target: Session, origin: string, leavingContentsId: number): void {
  if (!fileWriteGrants.get(target)?.has(origin)) return
  const stillOpen = allWebContents.getAllWebContents().some((contents) =>
    contents.id !== leavingContentsId && !contents.isDestroyed() && contents.session === target && topLevelOrigin(contents) === origin)
  if (!stillOpen) fileWriteGrants.get(target)?.delete(origin)
}

/** Site information: "File editing · Remove" ends every file grant of the site. */
export function revokeFileAccess(target: Session, origin: string): void {
  fileWriteGrants.get(target)?.delete(origin)
  const revoked = fileReadRevoked.get(target) ?? new Set<string>()
  revoked.add(origin)
  fileReadRevoked.set(target, revoked)
}

export function fileAccessSummary(target: Session, origin: string): { editable: string[]; readRevoked: boolean } {
  return {
    editable: (fileWriteGrants.get(target)?.get(origin) ?? []).map((grant) => grant.path),
    readRevoked: fileReadRevoked.get(target)?.has(origin) === true
  }
}

function checkFileSystem(target: Session, requestingOrigin: string, details: CheckDetails | undefined): boolean {
  const origin = originFromPermissionUrl(requestingOrigin)
  const path = normalizedPath(details?.filePath)
  if (!origin || !path) return false
  if (storedFor(target, { origin, kind: 'file-editing', workspaceId: deps().workspaceScope(target) }) === 'block') return false
  if (details?.fileAccessType === 'writable') return fileWriteAllowed(target, origin, path)
  return fileReadRevoked.get(target)?.has(origin) !== true
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

// --- Prompt wording ---------------------------------------------------------

function hostOf(origin: string): string {
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}

function promptText(kinds: readonly SitePermissionKind[], origin: string, details: PermissionDetails | undefined, frameOrigin: string): { title: string; message: string; detail?: string } {
  const host = hostOf(origin)
  const embedded = frameOrigin !== origin ? `Asked by ${hostOf(frameOrigin)}, embedded in this page.` : undefined
  const withEmbedded = (text: { title: string; message: string; detail?: string }): typeof text =>
    embedded ? { ...text, detail: text.detail ? `${text.detail}\n${embedded}` : embedded } : text
  const kind = kinds[0]
  if (kinds.includes('camera') && kinds.includes('microphone')) return withEmbedded({ title: 'Use your camera and microphone?', message: `${host} wants to use your camera and microphone.` })
  switch (kind) {
    case 'camera': return withEmbedded({ title: 'Use your camera?', message: `${host} wants to use your camera.` })
    case 'microphone': return withEmbedded({ title: 'Use your microphone?', message: `${host} wants to use your microphone.` })
    case 'geolocation': return withEmbedded({ title: 'Know your location?', message: `${host} wants to know your location.` })
    case 'notifications': return withEmbedded({ title: 'Show notifications?', message: `${host} wants to show notifications.` })
    case 'clipboard': return withEmbedded({ title: 'See your clipboard?', message: `${host} wants to see text and images you copy.` })
    case 'pointer-lock': return { title: 'Lock your mouse pointer?', message: `${host} wants to hide and lock your mouse pointer.`, detail: 'Press Esc to get your pointer back.' }
    case 'keyboard-lock': return { title: 'Capture your keyboard?', message: `${host} wants to capture your keyboard in full screen, including Alt+Tab and the Windows key.`, detail: 'Hold Esc to exit full screen and get your keyboard back.' }
    case 'window-management': return withEmbedded({ title: 'Manage your windows?', message: `${host} wants to manage windows on all your displays: see where they are, place windows on them and open full screen on one you choose.` })
    case 'local-network': return withEmbedded({ title: 'Connect to devices on your network?', message: `${host} wants to look for and connect to devices on your local network, such as printers, routers and smart-home hubs.` })
    case 'loopback-network': return withEmbedded({ title: 'Connect to apps on this device?', message: `${host} wants to connect to apps and services running on this computer.` })
    case 'storage-access': return { title: `Let ${hostOf(frameOrigin)} use its cookies here?`, message: `${hostOf(frameOrigin)} is embedded in ${host} and wants to use the cookies and data it saved, for example to keep you signed in.`, detail: 'It could then recognize you across both sites.' }
    case 'speaker-selection': return withEmbedded({ title: 'Choose a speaker?', message: `${host} wants to play sound on an output device you choose.` })
    case 'screen-wake-lock': return withEmbedded({ title: 'Keep your screen on?', message: `${host} wants to stop your screen from turning off while you look at it.` })
    case 'file-editing': {
      const fileDetails = details as Electron.FilesystemPermissionRequest | undefined
      const name = fileDetails?.filePath ? baseName(fileDetails.filePath) : 'this item'
      const folder = fileDetails?.isDirectory === true
      if (fileDetails?.fileAccessType === 'writable') {
        return { title: `Let ${host} edit ${folder ? 'files in ' : ''}${name}?`, message: `${host} will be able to save changes to ${folder ? `the files in the folder ${name}` : name} until you close all its tabs.` }
      }
      return { title: `Let ${host} view ${name}?`, message: `${host} wants to open ${folder ? `the folder ${name}` : name} again, which you chose for it before.` }
    }
    default: return withEmbedded({ title: 'Allow this site?', message: `${host} wants a permission Vast does not recognize.` })
  }
}

// --- Handlers ---------------------------------------------------------------

/** Chrome never prompts for these; a stored or default Block still applies. */
function grantWithoutPrompt(permission: string): boolean {
  return permission === 'clipboard-sanitized-write'
}

function checkPermission(
  target: Session,
  requestingContents: WebContents | null,
  permission: string,
  requestingOrigin: string,
  details: CheckDetails | undefined
): boolean {
  const settings = deps().settings()
  if (permission === 'fileSystem') return checkFileSystem(target, requestingOrigin, details)

  // No document: a service or shared worker. It may read a durable Allow the
  // site already holds for a worker-visible permission (Push and
  // notifications), never a one-time grant and never a third-party context.
  if (!requestingContents) {
    const kinds = permissionKindsFromElectronPermission(permission)
    const kind = kinds[0]
    if (kinds.length !== 1 || !kind || !KIND_POLICIES[kind]?.workerCheckable) return false
    const origin = originFromPermissionUrl(requestingOrigin)
    const embedding = details?.embeddingOrigin ? originFromPermissionUrl(details.embeddingOrigin) : origin
    if (!origin || embedding !== origin) return false
    return storedFor(target, { origin, kind, workspaceId: deps().workspaceScope(target) }, settings) === 'allow'
  }

  if (!details || requestingContents.isDestroyed() || requestingContents.session !== target || !deps().ownerWindow(requestingContents)) return false
  const frameOrigin = permissionOriginFromFrame(requestingOrigin, details.requestingUrl, details.securityOrigin)
  const topOrigin = topLevelOrigin(requestingContents)
  if (!frameOrigin || !topOrigin) return false
  if (details.isMainFrame && frameOrigin !== topOrigin) return false
  if (details.embeddingOrigin && originFromPermissionUrl(details.embeddingOrigin) !== topOrigin) return false
  trackContents(requestingContents)

  if (permission === 'display-capture') return deps().forcedDecision(topOrigin, 'camera', settings) !== false
  const allowed = (kind: SitePermissionKind): boolean => allowedNow(target, requestingContents.id, decisionKey(target, kind, topOrigin, frameOrigin), settings)
  if (grantWithoutPrompt(permission)) return storedFor(target, decisionKey(target, 'clipboard', topOrigin, frameOrigin), settings) !== 'block'
  // WebUSB, WebHID and Web Serial: the device chooser is the consent, so the
  // check only lets the chooser open unless the site is blocked.
  if (permission === 'usb' || permission === 'hid' || permission === 'serial') {
    return storedFor(target, decisionKey(target, permission, topOrigin, frameOrigin), settings) !== 'block'
  }
  // A media check without a device type gates device names in
  // enumerateDevices: the site may see them once it may use either device.
  const mediaType = details.mediaType
  if (permission === 'media' && !mediaType) return allowed('camera') || allowed('microphone')
  // Output devices are listed once the microphone is allowed (Chrome), or
  // after the person picked a speaker for the site.
  if (permission === 'speaker-selection') return allowed('speaker-selection') || allowed('microphone')
  const kinds = permissionKindsFromElectronPermission(permission, mediaType ? [mediaType] : [])
  if (kinds.length === 0 || kinds.includes('media')) return false
  return kinds.every(allowed)
}

function settleOnce(answer: (allowed: boolean) => void): (allowed: boolean) => void {
  let done = false
  return (allowed) => {
    if (done) return
    done = true
    try {
      answer(allowed)
    } catch {
      // The request is already gone.
    }
  }
}

function requestPermission(
  target: Session,
  contents: WebContents,
  permission: string,
  rawAnswer: (allowed: boolean) => void,
  details: PermissionDetails | undefined
): void {
  const answer = settleOnce(rawAnswer)
  const settings = deps().settings()
  const window = deps().ownerWindow(contents)
  const frameOrigin = permissionOriginFromFrame(details?.requestingUrl ?? '', (details as Electron.MediaAccessPermissionRequest | undefined)?.securityOrigin)
  const topOrigin = topLevelOrigin(contents)
  if (!details || !window || contents.isDestroyed() || contents.session !== target || !frameOrigin || !topOrigin ||
    (details.isMainFrame && frameOrigin !== topOrigin)) {
    answer(false)
    return
  }
  trackContents(contents)
  const mediaTypes = Array.isArray((details as Electron.MediaAccessPermissionRequest).mediaTypes)
    ? [...(details as Electron.MediaAccessPermissionRequest).mediaTypes!]
    : []

  // Before getDisplayMedia reaches setDisplayMediaRequestHandler, Electron
  // 42-44 emit an empty `media` request and Electron 45+ `display-capture`.
  // This gate grants no source by itself: the handler requires a user gesture
  // and Vast's source picker.
  if ((permission === 'media' && mediaTypes.length === 0) || permission === 'display-capture') {
    answer(deps().forcedDecision(topOrigin, 'camera', settings) !== false)
    return
  }
  if (grantWithoutPrompt(permission)) {
    answer(storedFor(target, decisionKey(target, 'clipboard', topOrigin, frameOrigin), settings) !== 'block')
    return
  }

  const kinds = permissionKindsFromElectronPermission(permission, mediaTypes)
  // Unknown and unsupported permissions fail closed.
  if (kinds.length === 0 || kinds.includes('media')) {
    answer(false)
    return
  }
  const scope = sessionScope(target)
  const keys = kinds.map((kind) => decisionKey(target, kind, topOrigin, frameOrigin))
  const keyOrigin = keys[0]!.origin
  const isMedia = permission === 'media' && mediaTypes.some((type) => type === 'audio' || type === 'video')
  const generation = generationOf(contents)
  const workspaceId = deps().workspaceScope(target)

  const requestIsCurrent = (): boolean => !contents.isDestroyed() && !window.isDestroyed() &&
    contents.session === target && deps().workspaceScope(target) === workspaceId &&
    deps().ownerWindow(contents) === window && generationOf(contents) === generation &&
    topLevelOrigin(contents) === topOrigin

  // A granted mouse or keyboard lock shows Chrome's "Press Esc" bubble. When
  // Vast's prompt answered it, the dialog held focus and hands it back as it
  // closes, and Chromium releases a lock the moment its page loses focus:
  // give the tab focus once the dialog is gone, then lock, for the same
  // document only.
  const grant = (prompted: boolean): void => {
    if (permission !== 'pointerLock' && permission !== 'keyboardLock') {
      if (isMedia) deps().onMediaGranted(contents)
      answer(true)
      return
    }
    const kind = permission === 'pointerLock' ? 'pointer-lock' : 'keyboard-lock'
    const lock = (): void => {
      deps().onExclusiveAccessGranted(contents, kind)
      answer(true)
    }
    if (!prompted) {
      lock()
      return
    }
    setTimeout(() => {
      if (!requestIsCurrent()) return answer(false)
      contents.focus()
      setTimeout(() => (requestIsCurrent() ? lock() : answer(false)), EXCLUSIVE_ACCESS_FOCUS_SETTLE_MS)
    }, EXCLUSIVE_ACCESS_PROMPT_SETTLE_MS)
  }

  if (permission === 'fileSystem') {
    const fileDetails = details as Electron.FilesystemPermissionRequest
    const path = normalizedPath(fileDetails.filePath)
    if (!path || storedFor(target, keys[0]!, settings) === 'block') {
      answer(false)
      return
    }
    const mode = fileDetails.fileAccessType === 'writable' ? 'writable' : 'readable'
    if (mode === 'writable' ? fileWriteAllowed(target, topOrigin, path) : fileReadRevoked.get(target)?.has(topOrigin) !== true) {
      answer(true)
      return
    }
    // Restored handles and edits need a fresh decision; Chromium already
    // required the click that started this request.
    void askPerson(window, contents, kinds, keys, frameOrigin, details, requestIsCurrent).then(({ effect }) => {
      if (effect.granted && requestIsCurrent()) {
        grantFileAccess(target, topOrigin, path, fileDetails.isDirectory === true, mode)
        answer(true)
      } else answer(false)
    }, () => answer(false))
    return
  }

  const policies = keys.map((key) => storedFor(target, key, settings))
  if (policies.some((setting) => setting === 'block')) {
    answer(false)
    return
  }
  if (keys.every((key, index) => policies[index] === 'allow' || visitGrants.has(contents.id, scope, key.origin, key.kind))) {
    grant(false)
    return
  }
  // Repeatedly ignored prompts stop appearing for the rest of the session.
  if (kinds.some((kind) => embargo.isEmbargoed(scope, keyOrigin, kind))) {
    answer(false)
    return
  }

  // Concurrent identical requests from the same document share one prompt.
  const dedupeKey = `${contents.id}|${generation}|${keys.map((key) => `${key.origin}>${key.embeddingOrigin ?? ''}>${key.kind}`).join(',')}`
  const waiting = pendingPrompts.get(dedupeKey)
  if (waiting) {
    waiting.push((allowed) => (allowed ? grant(true) : answer(false)))
    return
  }
  const waiters: Array<(allowed: boolean) => void> = []
  pendingPrompts.set(dedupeKey, waiters)
  const settleAll = (allowed: boolean, prompted: boolean): void => {
    pendingPrompts.delete(dedupeKey)
    if (allowed) grant(prompted)
    else answer(false)
    for (const waiter of waiters) waiter(allowed)
  }

  void askPerson(window, contents, kinds, keys, frameOrigin, details, requestIsCurrent)
    .then(async ({ effect }) => {
      if (!requestIsCurrent()) return settleAll(false, true)
      if (effect.dismissed) {
        embargo.dismissed(scope, keyOrigin, kinds)
        return settleAll(false, true)
      }
      embargo.clear(scope, keyOrigin, kinds)
      if (effect.store) await storeDecisions(target, keys, effect.store)
      if (effect.visit) visitGrants.grant(contents.id, scope, keyOrigin, kinds)
      publishStates(target, topOrigin)
      settleAll(effect.granted && requestIsCurrent(), true)
    })
    .catch(() => settleAll(false, true))
}

async function askPerson(
  window: BrowserWindow,
  contents: WebContents,
  kinds: readonly SitePermissionKind[],
  keys: readonly DecisionKey[],
  frameOrigin: string,
  details: PermissionDetails | undefined,
  requestIsCurrent: () => boolean
): Promise<{ effect: ReturnType<typeof answerEffect> }> {
  const shape = KIND_POLICIES[kinds[0]!]?.shape ?? 'allow-or-block'
  const requestId = randomUUID()
  let invalidated = false
  const invalidate = (): void => {
    if (invalidated) return
    invalidated = true
    deps().cancelPrompt(requestId)
  }
  const onNavigation = (_event: Electron.Event, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
    if (isMainFrame && !isInPlace) invalidate()
  }
  contents.on('did-start-navigation', onNavigation)
  contents.once('destroyed', invalidate)
  contents.once('render-process-gone', invalidate)
  window.once('closed', invalidate)
  const askedAt = Date.now()
  try {
    const choice = await deps().requestPrompt(window, {
      id: requestId,
      tone: 'question',
      ...promptText(kinds, keys[0]!.embeddingOrigin ?? keys[0]!.origin, details, frameOrigin),
      sourceWebContentsId: contents.id,
      persistSettingKeys: [],
      permissionRequest: { origin: keys[0]!.origin, workspaceId: keys[0]!.workspaceId, permission: kinds[0]! },
      actions: promptActionsFor(shape)
    }, PROMPT_TIMEOUT_MS)
    if (invalidated || !requestIsCurrent()) return { effect: { granted: false, visit: false, dismissed: false } }
    // A prompt that waited unseen in a background tab until it timed out was
    // not dismissed by the person: deny, without counting toward the embargo.
    if (choice === undefined && Date.now() - askedAt >= PROMPT_TIMEOUT_MS - 250) return { effect: { granted: false, visit: false, dismissed: false } }
    return { effect: answerEffect(choice, shape) }
  } finally {
    contents.removeListener('did-start-navigation', onNavigation)
    contents.removeListener('destroyed', invalidate)
    contents.removeListener('render-process-gone', invalidate)
    window.removeListener('closed', invalidate)
  }
}

async function storeDecisions(target: Session, keys: readonly DecisionKey[], setting: 'allow' | 'block'): Promise<void> {
  if (isDurableSession(target)) {
    await deps().mutateDurable((current) => keys.reduce<SitePermissionOverride[]>((next, key) => upsertOverride(next, key, setting), [...current]))
    return
  }
  // Private: memory only, gone with the session.
  privateOverrides.set(target, keys.reduce<SitePermissionOverride[]>((next, key) => upsertOverride(next, key, setting), [...overridesFor(target)]))
}

// --- Management (Settings, Site information) -------------------------------

export interface SitePermissionChange {
  origin: string
  workspaceId?: string
  kind?: SitePermissionKind
  embeddingOrigin?: string
  /** Undefined resets the decision (back to Ask or the default). */
  setting?: 'allow' | 'block'
}

/** Sessions whose workspace scope matches, for durable edits from Settings. */
function sessionsForScope(workspaceId: string | undefined): Session[] {
  const found = new Set<Session>()
  for (const contents of allWebContents.getAllWebContents()) {
    if (contents.isDestroyed() || contents.getType() !== 'webview') continue
    if (deps().workspaceScope(contents.session) === workspaceId) found.add(contents.session)
  }
  return [...found]
}

/**
 * Applies a change made in Settings or Site information. Durable changes go
 * through the serialized store; a private session's own decisions change in
 * memory. Visit grants and the embargo for the site end too, and every open
 * document of the site reads its new state at once.
 */
export async function changeSitePermission(change: SitePermissionChange, privateSession?: Session): Promise<void> {
  const origin = originFromPermissionUrl(change.origin)
  if (!origin) throw new Error('Invalid site.')
  if (change.kind !== undefined && !KIND_POLICIES[change.kind]) throw new Error('Invalid permission.')
  const removal: OverrideRemoval = { origin, workspaceId: change.workspaceId, kind: change.kind, embeddingOrigin: change.embeddingOrigin }
  const targets = privateSession ? [privateSession] : sessionsForScope(change.workspaceId)
  if (privateSession && !isDurableSession(privateSession)) {
    const current = overridesFor(privateSession)
    privateOverrides.set(privateSession, change.setting && change.kind
      ? upsertOverride(current, { origin, kind: change.kind, workspaceId: change.workspaceId, embeddingOrigin: change.embeddingOrigin }, change.setting)
      : removeOverrides(current, removal))
  } else {
    await deps().mutateDurable((current) => change.setting && change.kind
      ? upsertOverride(current, { origin, kind: change.kind, workspaceId: change.workspaceId, embeddingOrigin: change.embeddingOrigin }, change.setting)
      : removeOverrides(current, removal))
  }
  for (const target of targets) {
    const scope = sessionScope(target)
    if (!change.setting) {
      visitGrants.revoke(scope, origin, change.kind ? [change.kind] : undefined)
      embargo.clear(scope, origin, change.kind ? [change.kind] : undefined)
      if (!change.kind || change.kind === 'file-editing') revokeFileAccess(target, origin)
    }
    publishStates(target, origin)
  }
}

/** A change made from Site information for the tab's own session and workspace. */
export async function changeSitePermissionForContents(contents: WebContents, change: Omit<SitePermissionChange, 'workspaceId'>): Promise<void> {
  const target = contents.session
  await changeSitePermission({ ...change, workspaceId: deps().workspaceScope(target) }, isDurableSession(target) ? undefined : target)
}

/** Removes every stored decision (Settings › Reset). */
export async function clearAllSitePermissions(): Promise<void> {
  await deps().mutateDurable(() => [])
  for (const contents of allWebContents.getAllWebContents()) {
    if (contents.isDestroyed() || contents.getType() !== 'webview') continue
    const origin = topLevelOrigin(contents)
    if (!origin) continue
    visitGrants.revoke(sessionScope(contents.session), origin)
    embargo.clear(sessionScope(contents.session), origin)
    if (isDurableSession(contents.session)) revokeFileAccess(contents.session, origin)
    publishStates(contents.session, origin)
  }
}

/** A private session's own decisions, for Site information. */
export function privateDecisionsFor(target: Session, origin: string): SitePermissionOverride[] {
  return overridesFor(target).filter((item) => item.origin === origin || item.embeddingOrigin === origin)
}

/** One-time grants a tab holds now, for Site information. */
export function visitGrantsFor(contents: WebContents): SitePermissionKind[] {
  const grant = visitGrants.kindsFor(contents.id)
  return grant && grant.origin === topLevelOrigin(contents) ? grant.kinds : []
}

/** A private workspace was closed: its session's decisions and grants end now. */
export function forgetPrivateSession(target: Session): void {
  if (isDurableSession(target)) return
  privateOverrides.delete(target)
  fileWriteGrants.delete(target)
  fileReadRevoked.delete(target)
  embargo.clearScope(sessionScope(target))
}

export function configureSitePermissions(nextDependencies: SitePermissionDependencies): void {
  dependencies = nextDependencies
}

onPrivateSessionEnded(forgetPrivateSession)

export function installSitePermissionHandlers(target: Session): void {
  if (configuredSessions.has(target)) return
  configuredSessions.add(target)
  target.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    try {
      return checkPermission(target, contents, permission, requestingOrigin, details as CheckDetails | undefined)
    } catch {
      return false
    }
  })
  target.setPermissionRequestHandler((contents, permission, answer, details) => {
    try {
      requestPermission(target, contents, permission, answer, details as PermissionDetails | undefined)
    } catch {
      answer(false)
    }
  })
  // A restricted location (system or browser data folders) is never shared;
  // the picker reopens so the person can choose somewhere else, as in Chrome.
  ;(target as unknown as NodeJS.EventEmitter).on('file-system-access-restricted', (_event: unknown, details: { webContents?: WebContents | null; isDirectory?: boolean }, callback: (action: 'allow' | 'deny' | 'tryAgain') => void) => {
    try {
      callback('tryAgain')
    } catch {
      return
    }
    deps().notify(deps().ownerWindow(details?.webContents ?? undefined), {
      tone: 'warning',
      title: details?.isDirectory ? "This folder can't be opened" : "This file can't be opened",
      message: 'It contains system files or browser data. Choose another location.'
    })
  })
}
