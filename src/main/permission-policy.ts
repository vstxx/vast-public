import type { BrowserSettings, PermissionSetting, SitePermissionKind } from '../shared/types'
import {
  globalDefaultForPermission,
  originFromPermissionUrl,
  removeOverrides,
  storedPolicy,
  upsertOverride
} from './permissions/permission-model.ts'

export {
  originFromPermissionUrl,
  permissionKindsFromElectronPermission,
  permissionOriginFromFrame
} from './permissions/permission-model.ts'

/** Stored decision for a durable session (no private overrides). */
export function resolveStoredPermissionPolicy(settings: BrowserSettings, rawOrigin: string, kind: SitePermissionKind, workspaceId?: string): PermissionSetting {
  const origin = originFromPermissionUrl(rawOrigin)
  if (!origin) return 'block'
  return storedPolicy(settings, undefined, { origin, kind, workspaceId }, true)
}

export function upsertOriginPermissionOverride(
  settings: BrowserSettings,
  rawOrigin: string,
  kind: SitePermissionKind,
  setting: Exclude<PermissionSetting, 'ask'>,
  workspaceId?: string
): BrowserSettings {
  const origin = originFromPermissionUrl(rawOrigin)
  if (!origin) return settings
  return {
    ...settings,
    security: {
      ...settings.security,
      sitePermissions: upsertOverride(settings.security.sitePermissions ?? [], { origin, kind, workspaceId }, setting)
    }
  }
}

export function removeOriginPermissionOverride(settings: BrowserSettings, rawOrigin: string, kind: SitePermissionKind, workspaceId?: string): BrowserSettings {
  const origin = originFromPermissionUrl(rawOrigin)
  if (!origin) return settings
  return {
    ...settings,
    security: {
      ...settings.security,
      sitePermissions: removeOverrides(settings.security.sitePermissions ?? [], { origin, kind, workspaceId })
    }
  }
}

export { globalDefaultForPermission }
