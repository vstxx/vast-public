import type { HistoryEntry, ID, Workspace } from './types.ts'

export type HistoryMode = 'record' | 'off' | 'cover'
export type CoverRoutine = 'everyday' | 'work' | 'learning'
export type CoverLanguage = 'en' | 'pl'
export type CoverDays = 7 | 14 | 30

export interface CoverHistorySettings {
  routine: CoverRoutine
  language: CoverLanguage
  days: CoverDays
  generation: { seed: string; anchorAt: number } | null
}

export interface WorkspaceHistoryPolicy {
  mode: HistoryMode
  cover?: CoverHistorySettings
}

export const DEFAULT_COVER_HISTORY: CoverHistorySettings = { routine: 'everyday', language: 'en', days: 14, generation: null }
export const MAX_STORED_HISTORY = 1200
const MAX_RECORDING_HISTORY = 1000

export function isTemporaryWorkspace(workspace?: Workspace): boolean {
  return Boolean(workspace?.isPrivate || workspace?.identity?.sessionMode === 'ephemeral')
}

export function workspaceHistoryMode(workspace: Workspace | undefined, disableHistory: boolean): HistoryMode {
  if (isTemporaryWorkspace(workspace)) return 'off'
  return workspace?.historyPolicy?.mode ?? (disableHistory ? 'off' : 'record')
}

export function normalizeWorkspaceHistoryPolicy(value: unknown): WorkspaceHistoryPolicy | undefined {
  if (!value || typeof value !== 'object' || !('mode' in value)) return undefined
  const { mode } = value
  if (mode !== 'record' && mode !== 'off' && mode !== 'cover') return undefined
  const input = ('cover' in value ? value.cover : undefined) as Partial<CoverHistorySettings> | undefined
  if (!input || typeof input !== 'object') return { mode }
  const { routine, language, days, generation } = input
  const validGeneration = generation && typeof generation.seed === 'string' && /^[a-z0-9-]{1,80}$/i.test(generation.seed) &&
    Number.isSafeInteger(generation.anchorAt) && generation.anchorAt >= 0 && generation.anchorAt <= 8.64e15
  return {
    mode,
    cover: {
      routine: routine === 'work' || routine === 'learning' ? routine : 'everyday',
      language: language === 'pl' ? 'pl' : 'en',
      days: days === 7 || days === 30 ? days : 14,
      generation: validGeneration ? { seed: generation.seed, anchorAt: generation.anchorAt } : null
    }
  }
}

export function pausedHistoryWorkspaceIds(workspaces: readonly Workspace[], disableHistory: boolean): Set<ID> {
  return new Set(workspaces.filter((workspace) => workspaceHistoryMode(workspace, disableHistory) !== 'record').map(({ id }) => id))
}

export function historyEntryIsPaused(entry: HistoryEntry, paused: ReadonlySet<ID>): boolean {
  return Boolean(entry.workspaceId && paused.has(entry.workspaceId))
}

export function limitRecordedHistory(history: HistoryEntry[], paused: ReadonlySet<ID>): HistoryEntry[] {
  if (history.length <= MAX_RECORDING_HISTORY) return history
  const pausedCount = history.filter((entry) => historyEntryIsPaused(entry, paused)).length
  // Use the storage headroom so a full paused workspace cannot stop recording
  // everywhere else. At the hard limit each allowance keeps its newest rows.
  const headroom = MAX_STORED_HISTORY - MAX_RECORDING_HISTORY
  let recordingSlots = Math.min(history.length - pausedCount, MAX_RECORDING_HISTORY, Math.max(headroom, MAX_STORED_HISTORY - pausedCount))
  let pausedSlots = MAX_STORED_HISTORY - recordingSlots
  if (recordingSlots + Math.min(pausedSlots, pausedCount) === history.length) return history
  return history.filter((entry) => historyEntryIsPaused(entry, paused) ? pausedSlots-- > 0 : recordingSlots-- > 0)
}
