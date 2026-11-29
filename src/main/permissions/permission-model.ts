// Pure permission model: which Electron permission maps to which site
// permission, how each one is asked and how long an answer lasts. No Electron
// imports, so the rules are unit-tested directly.

import type { BrowserSettings, PermissionSetting, SitePermissionKind, SitePermissionOverride } from '../../shared/types'

export type PermissionState = 'granted' | 'denied' | 'prompt'

/** How a prompt for a kind is answered and how long each answer lasts. */
export type PromptShape =
  /** Allow this time (visit) · Allow on every visit (stored) · Never allow (stored). */
  | 'visit-or-always'
  /** Allow (stored) · Block (stored). */
  | 'allow-or-block'
  /** Allow this time (visit) · Don't allow (this time only). */
  | 'visit-only'

export interface KindPolicy {
  shape: PromptShape
  /** Global default when Settings has no row for the kind. */
  defaultSetting: PermissionSetting
  /** Settings key holding the global default, when the kind has one. */
  settingKey?: keyof BrowserSettings['security']
  /** Name(s) the Permissions API uses for this kind. */
  queryNames: readonly string[]
  /** A service worker (no document) may read a stored Allow for this kind. */
  workerCheckable?: boolean
  /** Keyed by requesting origin and top-level site together (Storage Access). */
  keyedByEmbedding?: boolean
}

export const KIND_POLICIES: Readonly<Record<SitePermissionKind, KindPolicy>> = {
  camera: { shape: 'visit-or-always', defaultSetting: 'ask', settingKey: 'permissionCamera', queryNames: ['camera'] },
  microphone: { shape: 'visit-or-always', defaultSetting: 'ask', settingKey: 'permissionMicrophone', queryNames: ['microphone'] },
  media: { shape: 'visit-or-always', defaultSetting: 'ask', queryNames: [] },
  geolocation: { shape: 'visit-or-always', defaultSetting: 'ask', settingKey: 'permissionLocation', queryNames: ['geolocation'] },
  notifications: { shape: 'allow-or-block', defaultSetting: 'ask', settingKey: 'permissionNotifications', queryNames: ['notifications', 'push'], workerCheckable: true },
  clipboard: { shape: 'allow-or-block', defaultSetting: 'ask', settingKey: 'permissionClipboard', queryNames: ['clipboard-read'] },
  fullscreen: { shape: 'allow-or-block', defaultSetting: 'allow', settingKey: 'permissionFullscreen', queryNames: [] },
  'pointer-lock': { shape: 'allow-or-block', defaultSetting: 'allow', settingKey: 'permissionPointerLock', queryNames: ['pointer-lock'] },
  'keyboard-lock': { shape: 'allow-or-block', defaultSetting: 'allow', settingKey: 'permissionKeyboardLock', queryNames: ['keyboard-lock'] },
  'window-management': { shape: 'allow-or-block', defaultSetting: 'ask', settingKey: 'permissionWindowManagement', queryNames: ['window-management'] },
  'local-network': { shape: 'allow-or-block', defaultSetting: 'ask', settingKey: 'permissionLocalNetwork', queryNames: ['local-network', 'local-network-access'] },
  'loopback-network': { shape: 'allow-or-block', defaultSetting: 'ask', settingKey: 'permissionLocalNetwork', queryNames: ['loopback-network'] },
  // Chrome grants the screen wake lock to visible documents without a prompt.
  'screen-wake-lock': { shape: 'allow-or-block', defaultSetting: 'allow', queryNames: ['screen-wake-lock'] },
  'storage-access': { shape: 'allow-or-block', defaultSetting: 'ask', queryNames: ['storage-access'], keyedByEmbedding: true },
  'speaker-selection': { shape: 'allow-or-block', defaultSetting: 'ask', queryNames: ['speaker-selection'] },
  'file-editing': { shape: 'visit-only', defaultSetting: 'ask', settingKey: 'permissionFileEditing', queryNames: [] },
  usb: { shape: 'allow-or-block', defaultSetting: 'ask', settingKey: 'permissionDevices', queryNames: [] },
  hid: { shape: 'allow-or-block', defaultSetting: 'ask', settingKey: 'permissionDevices', queryNames: [] },
  serial: { shape: 'allow-or-block', defaultSetting: 'ask', settingKey: 'permissionDevices', queryNames: [] },
  bluetooth: { shape: 'allow-or-block', defaultSetting: 'ask', settingKey: 'permissionDevices', queryNames: [] }
}

export const SITE_PERMISSION_KINDS = Object.keys(KIND_POLICIES) as SitePermissionKind[]

/** Kinds a page reads through navigator.permissions / Notification.permission. */
export const QUERYABLE_KINDS = SITE_PERMISSION_KINDS.filter((kind) => KIND_POLICIES[kind].queryNames.length > 0)

export function originFromPermissionUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.origin
  } catch {
    return undefined
  }
}

/** The requesting frame's origin, or nothing when the evidence is missing or conflicts. */
export function permissionOriginFromFrame(rawUrl: string, ...assertedOrigins: Array<string | undefined>): string | undefined {
  const origin = originFromPermissionUrl(rawUrl)
  if (!origin || assertedOrigins.some((value) => value !== undefined && originFromPermissionUrl(value) !== origin)) return undefined
  return origin
}

export function permissionKindsFromElectronPermission(permission: string, mediaTypes: readonly string[] = []): SitePermissionKind[] {
  switch (permission) {
    case 'media': {
      const kinds: SitePermissionKind[] = []
      if (mediaTypes.includes('video')) kinds.push('camera')
      if (mediaTypes.includes('audio')) kinds.push('microphone')
      return kinds.length > 0 ? kinds : ['media']
    }
    case 'geolocation': return ['geolocation']
    case 'notifications': return ['notifications']
    case 'clipboard-read':
    case 'clipboard-sanitized-write': return ['clipboard']
    case 'fullscreen': return ['fullscreen']
    case 'pointerLock': return ['pointer-lock']
    case 'keyboardLock': return ['keyboard-lock']
    case 'window-management': return ['window-management']
    // Chrome 145 split Local Network Access; the old name is an alias of the
    // public-to-local permission.
    case 'local-network':
    case 'local-network-access': return ['local-network']
    case 'loopback-network': return ['loopback-network']
    case 'screen-wake-lock': return ['screen-wake-lock']
    case 'storage-access':
    case 'top-level-storage-access': return ['storage-access']
    case 'speaker-selection': return ['speaker-selection']
    case 'fileSystem': return ['file-editing']
    case 'usb': return ['usb']
    case 'hid': return ['hid']
    case 'serial': return ['serial']
    default: return []
  }
}

export function globalDefaultForPermission(settings: BrowserSettings, kind: SitePermissionKind): PermissionSetting {
  const policy = KIND_POLICIES[kind]
  if (!policy) return 'block'
  const value = policy.settingKey ? settings.security[policy.settingKey] : undefined
  return value === 'allow' || value === 'block' || value === 'ask' ? value : policy.defaultSetting
}

/** Identifies one stored decision. Shared workspaces have no workspace id. */
export interface DecisionKey {
  origin: string
  kind: SitePermissionKind
  workspaceId?: string
  /** Top-level origin, only for kinds keyed by embedding (Storage Access). */
  embeddingOrigin?: string
}

export function sameDecision(item: Pick<SitePermissionOverride, 'origin' | 'permission' | 'workspaceId' | 'embeddingOrigin'>, key: DecisionKey): boolean {
  return item.origin === key.origin && item.permission === key.kind && item.workspaceId === key.workspaceId &&
    (KIND_POLICIES[key.kind]?.keyedByEmbedding ? item.embeddingOrigin === key.embeddingOrigin : true)
}

export function findOverride(overrides: readonly SitePermissionOverride[] | undefined, key: DecisionKey): SitePermissionOverride | undefined {
  return overrides?.find((item) => sameDecision(item, key))
}

export function upsertOverride(
  overrides: readonly SitePermissionOverride[],
  key: DecisionKey,
  setting: Exclude<PermissionSetting, 'ask'>,
  now = Date.now()
): SitePermissionOverride[] {
  const origin = originFromPermissionUrl(key.origin)
  if (!origin || !KIND_POLICIES[key.kind]) return [...overrides]
  const normalized: DecisionKey = { ...key, origin }
  const entry: SitePermissionOverride = {
    origin,
    workspaceId: key.workspaceId,
    permission: key.kind,
    setting,
    updatedAt: now,
    ...(KIND_POLICIES[key.kind].keyedByEmbedding && key.embeddingOrigin ? { embeddingOrigin: key.embeddingOrigin } : {})
  }
  return [...overrides.filter((item) => !sameDecision(item, normalized)), entry].sort((a, b) =>
    a.origin.localeCompare(b.origin) || (a.workspaceId ?? '').localeCompare(b.workspaceId ?? '') || a.permission.localeCompare(b.permission))
}

export interface OverrideRemoval {
  origin: string
  workspaceId?: string
  /** All kinds when omitted: "Reset permissions" for the site. */
  kind?: SitePermissionKind
  embeddingOrigin?: string
}

export function removeOverrides(overrides: readonly SitePermissionOverride[], removal: OverrideRemoval): SitePermissionOverride[] {
  return overrides.filter((item) => !(
    item.origin === removal.origin &&
    item.workspaceId === removal.workspaceId &&
    (removal.kind === undefined || item.permission === removal.kind) &&
    (removal.embeddingOrigin === undefined || item.embeddingOrigin === removal.embeddingOrigin)
  ))
}

/** What the stored rules say, before visit grants and embargo. */
export function storedPolicy(
  settings: BrowserSettings,
  privateOverrides: readonly SitePermissionOverride[] | undefined,
  key: DecisionKey,
  durable: boolean
): PermissionSetting {
  if (!originFromPermissionUrl(key.origin)) return 'block'
  const override = durable
    ? findOverride(settings.security.sitePermissions, key)
    // A private session reads its own decisions first. A durable Block for
    // the same workspace still applies (Chrome's Incognito inherits blocks,
    // not grants); durable Allows never leak in.
    : findOverride(privateOverrides, key) ?? (findOverride(settings.security.sitePermissions, key)?.setting === 'block'
      ? findOverride(settings.security.sitePermissions, key)
      : undefined)
  return override?.setting ?? globalDefaultForPermission(settings, key.kind)
}

/** Answers offered by a prompt of the given shape, in display order. */
export function promptActionsFor(shape: PromptShape): Array<{ id: PromptAnswer; label: string; tone: 'primary' | 'success' | 'danger' | 'default' }> {
  if (shape === 'visit-or-always') {
    return [
      { id: 'allow-once', label: 'Allow this time', tone: 'primary' },
      { id: 'allow-always', label: 'Allow on every visit', tone: 'success' },
      { id: 'block', label: 'Never allow', tone: 'danger' }
    ]
  }
  if (shape === 'visit-only') {
    return [
      { id: 'allow-once', label: 'Allow', tone: 'primary' },
      { id: 'deny-once', label: "Don't allow", tone: 'default' }
    ]
  }
  return [
    { id: 'allow-always', label: 'Allow', tone: 'primary' },
    { id: 'block', label: 'Block', tone: 'danger' }
  ]
}

export type PromptAnswer = 'allow-once' | 'allow-always' | 'block' | 'deny-once'

/** The effect of an answer: grant now, and what (if anything) to store. */
export function answerEffect(answer: string | undefined, shape: PromptShape): { granted: boolean; store?: 'allow' | 'block'; visit: boolean; dismissed: boolean } {
  const offered = new Set(promptActionsFor(shape).map((action) => action.id))
  if (!answer || !offered.has(answer as PromptAnswer)) return { granted: false, visit: false, dismissed: true }
  if (answer === 'allow-once') return { granted: true, visit: true, dismissed: false }
  if (answer === 'allow-always') return { granted: true, store: 'allow', visit: false, dismissed: false }
  if (answer === 'block') return { granted: false, store: 'block', visit: false, dismissed: false }
  return { granted: false, visit: false, dismissed: false }
}

/**
 * Chrome stops prompting after repeated dismissals (embargo). Vast does it per
 * session for the rest of the run: three ignored prompts for the same site and
 * permission deny further requests without asking.
 */
export const DISMISSAL_EMBARGO_LIMIT = 3

export class DismissalEmbargo {
  private readonly counts = new Map<string, number>()

  private key(scope: string, origin: string, kind: SitePermissionKind): string {
    return `${scope}\u0000${origin}\u0000${kind}`
  }

  dismissed(scope: string, origin: string, kinds: readonly SitePermissionKind[]): void {
    for (const kind of kinds) {
      const key = this.key(scope, origin, kind)
      this.counts.set(key, (this.counts.get(key) ?? 0) + 1)
    }
  }

  isEmbargoed(scope: string, origin: string, kind: SitePermissionKind): boolean {
    return (this.counts.get(this.key(scope, origin, kind)) ?? 0) >= DISMISSAL_EMBARGO_LIMIT
  }

  /** A decision or a reset ends the embargo for that site. */
  clear(scope: string, origin: string, kinds?: readonly SitePermissionKind[]): void {
    for (const key of [...this.counts.keys()]) {
      const [keyScope, keyOrigin, keyKind] = key.split('\u0000')
      if (keyScope === scope && keyOrigin === origin && (!kinds || kinds.includes(keyKind as SitePermissionKind))) this.counts.delete(key)
    }
  }

  /** A private session ended: forget every site's count in it. */
  clearScope(scope: string): void {
    for (const key of [...this.counts.keys()]) {
      if (key.split('\u0000')[0] === scope) this.counts.delete(key)
    }
  }
}

/**
 * "Allow this time": the grant belongs to one document lifetime of one tab.
 * It ends when that tab starts a cross-document navigation to another origin,
 * crashes or closes. The document generation is bumped by the caller on every
 * cross-document main-frame navigation; a same-origin reload keeps the grant,
 * as in Chrome.
 */
export class VisitGrants {
  private readonly grants = new Map<number, { origin: string; scope: string; kinds: Set<SitePermissionKind> }>()

  grant(contentsId: number, scope: string, origin: string, kinds: readonly SitePermissionKind[]): void {
    if (kinds.length === 0) return
    const existing = this.grants.get(contentsId)
    if (existing && existing.origin === origin && existing.scope === scope) {
      for (const kind of kinds) existing.kinds.add(kind)
      return
    }
    this.grants.set(contentsId, { origin, scope, kinds: new Set(kinds) })
  }

  has(contentsId: number | undefined, scope: string, origin: string, kind: SitePermissionKind): boolean {
    if (contentsId === undefined) return false
    const grant = this.grants.get(contentsId)
    return Boolean(grant && grant.origin === origin && grant.scope === scope && grant.kinds.has(kind))
  }

  /** The tab committed to a new origin (or is gone): its one-time grants end. */
  navigated(contentsId: number, nextOrigin: string | undefined): void {
    const grant = this.grants.get(contentsId)
    if (grant && grant.origin !== nextOrigin) this.grants.delete(contentsId)
  }

  end(contentsId: number): void {
    this.grants.delete(contentsId)
  }

  revoke(scope: string, origin: string, kinds?: readonly SitePermissionKind[]): number[] {
    const affected: number[] = []
    for (const [contentsId, grant] of this.grants) {
      if (grant.scope !== scope || grant.origin !== origin) continue
      for (const kind of kinds ?? [...grant.kinds]) grant.kinds.delete(kind)
      if (grant.kinds.size === 0) this.grants.delete(contentsId)
      affected.push(contentsId)
    }
    return affected
  }

  kindsFor(contentsId: number): { origin: string; kinds: SitePermissionKind[] } | undefined {
    const grant = this.grants.get(contentsId)
    return grant ? { origin: grant.origin, kinds: [...grant.kinds] } : undefined
  }
}

/** The state a page should read for a queryable kind. */
export function effectivePermissionState(input: {
  stored: PermissionSetting
  visitGranted: boolean
  embargoed: boolean
  /** WebRTC disabled, spoofed fixed location and similar hard rules. */
  forced?: PermissionState
}): PermissionState {
  if (input.forced) return input.forced
  if (input.stored === 'block') return 'denied'
  if (input.stored === 'allow' || input.visitGranted) return 'granted'
  return input.embargoed ? 'denied' : 'prompt'
}
