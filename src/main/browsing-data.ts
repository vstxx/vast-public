import { readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  browsingDataRangeStart,
  hasProfileBrowsingData,
  hasSiteBrowsingData,
  normalizeBrowsingDataKinds,
  pruneBrowsingData,
  type BrowsingDataKind,
  type BrowsingDataLists,
  type BrowsingDataRequest
} from '../shared/browsing-data'
import { forgetDownloadHistory } from './downloads'
import { clearAllSitePermissions } from './permissions/site-permissions'
import { browsingDataSessions, clearWebsiteDataInSessions } from './sessions'
import { deleteStoredBrowsingData, loadData, scrubBrowsingDataFromStorageBackups } from './storage'

export interface BrowsingDataReport {
  /** Entries removed from the live profile (Clear on exit only; the renderer prunes its own copy). */
  removed: number
  /** Storage backups and recovery snapshots rewritten without the data. */
  scrubbed: number
  /** Backup files that could not be read and were left untouched. */
  skipped: number
}

let installedExtensionIds: () => readonly string[] = () => []
let recoveryRoot: string | undefined

/** Wires the parts owned by main.ts: installed extensions and startup recovery files. */
export function configureBrowsingData(options: { installedExtensionIds: () => readonly string[]; recoveryRoot: string }): void {
  installedExtensionIds = options.installedExtensionIds
  recoveryRoot = options.recoveryRoot
}

/**
 * Startup Recovery keeps a copy of the profile after repeated failed starts.
 * It is browsing data too, so it is pruned like a storage backup.
 */
async function scrubRecoverySnapshots(kinds: readonly BrowsingDataKind[], since: number): Promise<{ scrubbed: number; skipped: number }> {
  let scrubbed = 0
  let skipped = 0
  if (!recoveryRoot || !hasProfileBrowsingData(kinds)) return { scrubbed, skipped }
  const entries = await readdir(recoveryRoot).catch(() => [] as string[])
  for (const name of entries) {
    if (!/^session-\d+-[0-9a-f-]{36}\.json$/i.test(name)) continue
    const file = join(recoveryRoot, name)
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as { data?: unknown }
      if (!parsed || typeof parsed !== 'object' || !parsed.data || typeof parsed.data !== 'object') {
        skipped += 1
        continue
      }
      const { data, removed } = pruneBrowsingData(parsed.data as Partial<BrowsingDataLists>, kinds, since)
      if (removed === 0) continue
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmp, `${JSON.stringify({ ...parsed, data }, null, 2)}\n`, { encoding: 'utf8', flush: true })
      await rename(tmp, file)
      scrubbed += 1
    } catch {
      skipped += 1
    }
  }
  return { scrubbed, skipped }
}

async function clearWebsiteData(kinds: readonly BrowsingDataKind[]): Promise<void> {
  if (!hasSiteBrowsingData(kinds)) return
  const { workspaces } = await loadData()
  await clearWebsiteDataInSessions(browsingDataSessions(workspaces), kinds, installedExtensionIds())
}

/**
 * Delete browsing data, after the renderer has saved its own copy of the
 * profile without the Vast-managed lists. Removes website data, resets site
 * permissions when asked, and scrubs the same lists from storage backups and
 * recovery snapshots so the deletion cannot be undone by a restore.
 */
export async function deleteBrowsingData(request: BrowsingDataRequest, now = Date.now()): Promise<BrowsingDataReport> {
  const since = browsingDataRangeStart(request.range, now)
  if (request.kinds.includes('downloads')) forgetDownloadHistory(since)
  await clearWebsiteData(request.kinds)
  if (request.kinds.includes('permissions')) await clearAllSitePermissions()
  const backups = await scrubBrowsingDataFromStorageBackups(request.kinds, since)
  const recovery = await scrubRecoverySnapshots(request.kinds, since)
  return { removed: 0, scrubbed: backups.scrubbed + recovery.scrubbed, skipped: backups.skipped + recovery.skipped }
}

/** Clear on exit, Vast-managed lists: the live profile, its backups and recovery snapshots. */
export async function clearProfileBrowsingDataOnExit(kinds: unknown): Promise<BrowsingDataReport> {
  const selected = normalizeBrowsingDataKinds(kinds, { onExit: true })
  if (!hasProfileBrowsingData(selected)) return { removed: 0, scrubbed: 0, skipped: 0 }
  if (selected.includes('downloads')) forgetDownloadHistory(0)
  const stored = await deleteStoredBrowsingData(selected, 0)
  const recovery = await scrubRecoverySnapshots(selected, 0)
  return { removed: stored.removed, scrubbed: stored.scrubbed + recovery.scrubbed, skipped: stored.skipped + recovery.skipped }
}

/** Clear on exit, website data in every browsing session. */
export async function clearWebsiteBrowsingDataOnExit(kinds: unknown): Promise<void> {
  await clearWebsiteData(normalizeBrowsingDataKinds(kinds, { onExit: true }))
}

/**
 * Clear on exit. Runs once every window has closed and flushed (will-quit),
 * so no renderer save can bring the data back. After a crash the same work
 * runs at the next start: the lists before any window opens, website data
 * before any tab is allowed to load.
 */
export async function clearBrowsingDataOnExit(kinds: unknown): Promise<BrowsingDataReport | undefined> {
  const selected = normalizeBrowsingDataKinds(kinds, { onExit: true })
  if (selected.length === 0) return undefined
  await clearWebsiteBrowsingDataOnExit(selected)
  return clearProfileBrowsingDataOnExit(selected)
}
