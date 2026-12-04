import { flushProfile } from '../store/profile-persistence'
import { profileGeneration } from '../../shared/profile-mutations'
import { type CoverHistorySettings, type WorkspaceHistoryPolicy } from '../../shared/history-policy'
import type { ID, UiNotificationPayload } from '../../shared/types'
import { selectVisibleRecordedHistory, useBrowserStore } from '../store/browser-store'
import { selectHistoryIds, type HistorySelection } from './history-deletion'

export type ToastRequest = Omit<UiNotificationPayload, 'id'> & { id?: string }

/** Shows a toast through App's notification stack from anywhere in the renderer. */
export function showToast(toast: ToastRequest): void {
  window.dispatchEvent(new CustomEvent<ToastRequest>('vast:toast', { detail: toast }))
}

async function persistNow(): Promise<void> {
  const result = await flushProfile()
  if (!result.ok) throw new Error(result.error ?? 'History changes could not be saved.')
}

export function newCoverGeneration(): NonNullable<CoverHistorySettings['generation']> {
  return { seed: crypto.randomUUID(), anchorAt: Date.now() }
}

export async function saveWorkspaceHistoryPolicy(workspaceId: ID, policy: WorkspaceHistoryPolicy): Promise<void> {
  const generation = profileGeneration(useBrowserStore.getState())
  try {
    // Flush visits made before pausing this workspace, including when it was just created.
    await persistNow()
    const result = await window.vast.storage.setWorkspaceHistoryPolicy(workspaceId, generation, policy)
    if (!result.ok) throw new Error(result.error ?? 'The workspace history setting could not be saved.')
  } catch (error) {
    showToast({ tone: 'error', title: 'History setting not saved', message: error instanceof Error ? error.message : String(error) })
  }
}

function entriesLabel(count: number): string {
  return count === 1 ? '1 page' : `${count} pages`
}

export type ConfirmDialog = (title: string, description?: string, confirmLabel?: string, options?: { danger?: boolean }) => Promise<boolean>

/** Asks once, then clears all history (or one workspace's) with Undo. */
export async function confirmClearAllHistory(confirm: ConfirmDialog, workspaceId?: ID): Promise<void> {
  const ok = await confirm(
    workspaceId ? 'Clear this workspace’s history?' : 'Clear all history?',
    workspaceId
      ? 'Every page visited in this workspace is removed from history.'
      : 'Every page in your history is removed, including from Vast’s automatic data backups.',
    'Clear history',
    { danger: true }
  )
  if (ok) await deleteHistory({ range: 'all', workspaceId })
}

/**
 * Deletes the selected history, saves immediately (so a crash cannot bring it
 * back) and offers Undo. Clearing all history also removes it from storage
 * backups.
 */
export async function deleteHistory(selection: HistorySelection): Promise<number> {
  const store = useBrowserStore.getState()
  const everything = selection.range === 'all' && !selection.ids && !selection.host && !selection.query && !selection.workspaceId
  const ids = selectHistoryIds(everything ? store.history : selectVisibleRecordedHistory(store), selection)
  if (ids.length === 0 && !everything) return 0
  const removed = store.removeHistoryEntries(ids)
  try {
    await persistNow()
    if (everything) {
      const result = await window.vast.storage.clearHistory()
      if (!result.ok) throw new Error(result.error ?? 'History backups could not be cleared.')
    }
  } catch (error) {
    showToast({ tone: 'error', title: 'History not saved', message: error instanceof Error ? error.message : String(error) })
    return removed.length
  }
  if (removed.length === 0) return 0
  showToast({
    tone: 'success',
    title: 'History deleted',
    message: `Removed ${entriesLabel(removed.length)} from history.`,
    durationMs: 8_000,
    actions: [{
      label: 'Undo',
      action: () => {
        useBrowserStore.getState().restoreHistoryEntries(removed)
        void persistNow().catch(() => undefined)
      }
    }]
  })
  return removed.length
}
