import {
  browsingDataRangeStart,
  hasProfileBrowsingData,
  pruneBrowsingData,
  type BrowsingDataLists,
  type BrowsingDataRequest
} from '../../shared/browsing-data'
import { flushProfile } from '../store/profile-persistence'
import { useBrowserStore } from '../store/browser-store'

export interface BrowsingDataDeletionResult {
  /** Entries removed from Vast's own lists (history, Site Memory, ...). */
  removed: number
  /** Backups and recovery snapshots rewritten without the data. */
  scrubbed: number
  /** Backup files that could not be read and were left as they were. */
  skipped: number
}

/**
 * Delete browsing data. Vast's own lists are pruned here and saved at once
 * (the renderer owns them; main would otherwise get them back on the next
 * save); main then removes website data and scrubs the same lists from
 * storage backups and recovery snapshots. There is no Undo: the backups the
 * data could come back from are part of what is deleted.
 */
export async function deleteBrowsingData(request: BrowsingDataRequest, now = Date.now()): Promise<BrowsingDataDeletionResult> {
  let removed = 0
  if (hasProfileBrowsingData(request.kinds)) {
    const state = useBrowserStore.getState()
    const lists: BrowsingDataLists = {
      history: state.history,
      downloads: state.downloads,
      siteMemory: state.siteMemory,
      sessionSnapshots: state.sessionSnapshots,
      recentlyClosedTabs: state.recentlyClosedTabs
    }
    const pruned = pruneBrowsingData(lists, request.kinds, browsingDataRangeStart(request.range, now))
    removed = pruned.removed
    if (removed > 0) {
      useBrowserStore.setState(pruned.data)
      const saved = await flushProfile()
      if (!saved.ok) throw new Error(saved.error ?? 'Browsing data could not be saved.')
    }
  }
  const result = await window.vast.privacy.deleteBrowsingData(request)
  if (!result.ok) throw new Error(result.error ?? 'Browsing data could not be deleted.')
  return { removed, scrubbed: result.report?.scrubbed ?? 0, skipped: result.report?.skipped ?? 0 }
}
