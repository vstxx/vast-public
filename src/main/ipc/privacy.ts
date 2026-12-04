import type { WorkspaceIdentitySettings } from '../../shared/types'
import { session, type WebContents } from 'electron/main'
import { ephemeralPartitionForWorkspaceId } from '../../shared/workspace-identity'
import { endPrivateSession } from '../session-persistence'
import { clearSiteData, configureWebContentsIdentity, getSiteInformation } from '../sessions'
import { deleteBrowsingData } from '../browsing-data'
import { parseBrowsingDataRequest, SITE_BROWSING_DATA_KINDS } from '../../shared/browsing-data'
import { KIND_POLICIES } from '../permissions/permission-model'
import { changeSitePermission, changeSitePermissionForContents, clearAllSitePermissions, revokeFileAccess } from '../permissions/site-permissions'
import type { SitePermissionKind } from '../../shared/types'
import { assertNonEmptyString, assertObject, assertPositiveInteger, fail, ok, type IpcHandle } from './registration'

export function registerPrivacyIpc(handle: IpcHandle, resolveOwnedGuest: (sender: WebContents, id: number) => WebContents): void {
  handle('vast:privacy:clear-site-data', async (event, origin?: string, webContentsId?: number) => {
    try {
      if (origin !== undefined && (typeof origin !== 'string' || !/^https?:\/\//.test(origin))) throw new Error('Invalid site origin.')
      if (webContentsId !== undefined) {
        assertPositiveInteger(webContentsId, 'web contents identifier')
        resolveOwnedGuest(event.sender, webContentsId)
      }
      // Everything, everywhere: every workspace session, extension data kept.
      if (origin === undefined && webContentsId === undefined) await deleteBrowsingData({ kinds: [...SITE_BROWSING_DATA_KINDS], range: 'all' })
      else await clearSiteData(origin, webContentsId)
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  // Delete browsing data. The renderer has already saved its profile without
  // the Vast-managed lists; this removes website data and scrubs backups.
  handle('vast:privacy:delete-browsing-data', async (_event, input: unknown) => {
    try {
      return { ok: true as const, report: await deleteBrowsingData(parseBrowsingDataRequest(input)) }
    } catch (error) {
      return fail(error)
    }
  })

  // Site permissions are main-owned: the renderer's copy of the settings is
  // ignored on save, so every edit (Settings, Site information, Forget this
  // site) comes through here and reaches open pages at once.
  handle('vast:permissions:change', async (event, input: unknown) => {
    try {
      assertObject(input, 'permission change')
      const change = input as { webContentsId?: unknown; origin?: unknown; workspaceId?: unknown; kind?: unknown; embeddingOrigin?: unknown; setting?: unknown }
      assertNonEmptyString(change.origin, 'site origin', 2048)
      if (!/^https?:\/\//.test(change.origin as string)) throw new Error('Invalid site origin.')
      if (change.kind !== undefined && (typeof change.kind !== 'string' || !Object.prototype.hasOwnProperty.call(KIND_POLICIES, change.kind))) throw new Error('Invalid permission.')
      if (change.setting !== undefined && change.setting !== 'allow' && change.setting !== 'block') throw new Error('Invalid permission setting.')
      if (change.setting !== undefined && change.kind === undefined) throw new Error('A permission is required.')
      if (change.embeddingOrigin !== undefined && (typeof change.embeddingOrigin !== 'string' || !/^https?:\/\//.test(change.embeddingOrigin))) throw new Error('Invalid embedding site.')
      if (change.workspaceId !== undefined) assertNonEmptyString(change.workspaceId, 'workspace', 256)
      const request = {
        origin: change.origin as string,
        kind: change.kind as SitePermissionKind | undefined,
        embeddingOrigin: change.embeddingOrigin as string | undefined,
        setting: change.setting as 'allow' | 'block' | undefined
      }
      if (change.webContentsId !== undefined) {
        assertPositiveInteger(change.webContentsId, 'web contents identifier')
        await changeSitePermissionForContents(resolveOwnedGuest(event.sender, change.webContentsId as number), request)
      } else {
        await changeSitePermission({ ...request, workspaceId: change.workspaceId as string | undefined })
      }
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  // A private workspace was deleted: end its in-memory session's state.
  handle('vast:privacy:end-private-workspace', async (_event, workspaceId: unknown) => {
    try {
      assertNonEmptyString(workspaceId, 'workspace', 256)
      const target = session.fromPartition(ephemeralPartitionForWorkspaceId(workspaceId as string))
      if (target.isPersistent()) throw new Error('Not a private workspace.')
      await endPrivateSession(target)
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:permissions:clear-all', async () => {
    try {
      await clearAllSitePermissions()
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:permissions:revoke-file-access', async (event, webContentsId: number, origin: string) => {
    try {
      assertPositiveInteger(webContentsId, 'web contents identifier')
      const contents = resolveOwnedGuest(event.sender, webContentsId)
      assertNonEmptyString(origin, 'site origin', 2048)
      revokeFileAccess(contents.session, new URL(origin).origin)
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:privacy:site-information', async (event, webContentsId: number, url: string) => {
    try {
      assertPositiveInteger(webContentsId, 'web contents identifier')
      resolveOwnedGuest(event.sender, webContentsId)
      assertNonEmptyString(url, 'page URL', 32_768)
      return { ok: true, info: await getSiteInformation(webContentsId, url) }
    } catch (error) {
      return fail(error)
    }
  })



  handle('vast:privacy:configure-identity', async (
    event,
    webContentsId: number,
    identity: WorkspaceIdentitySettings,
    url: string,
    identityId: string
  ) => {
    try {
      assertPositiveInteger(webContentsId, 'web contents identifier')
      resolveOwnedGuest(event.sender, webContentsId)
      assertObject(identity, 'identity configuration')
      assertNonEmptyString(url, 'page URL', 32_768)
      assertNonEmptyString(identityId, 'workspace identity', 256)
      await configureWebContentsIdentity(webContentsId, identity, url, identityId)
      return ok()
    } catch (error) {
      return fail(error)
    }
  })
}
