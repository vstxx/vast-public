import { applyRendererProfileMutation, diffRendererProfile, profileGeneration } from '../../shared/profile-mutations'
import { mergeDeferredSessionSnapshots } from '../../shared/session-snapshot-list'
import type { PersistedData } from '../../shared/types'
import { useBrowserStore } from './browser-store'

let baseline: PersistedData | undefined
let detachedProfile = false
let deferred = false
let hydrationEpoch = 0
let deferredRequest: Promise<void> | undefined
let writeTail: Promise<void> = Promise.resolve()

export async function loadProfile(startup = false, detached = detachedProfile): Promise<PersistedData> {
  await writeTail
  const epoch = ++hydrationEpoch
  const data = await (startup ? window.vast.storage.loadStartup() : window.vast.storage.load())
  if (epoch === hydrationEpoch) {
    detachedProfile = detached
    baseline = data
    deferred = startup
    deferredRequest = undefined
  }
  return data
}

function mergeDeferred<T extends { id: string }>(local: T[], saved: T[]): T[] {
  if (local.length === 0) return saved
  const additions = new Set(local.map(({ id }) => id))
  return [...local, ...saved.filter(({ id }) => !additions.has(id))]
}

export function loadDeferredProfile(): Promise<void> {
  if (!baseline || !deferred) return Promise.resolve()
  const epoch = hydrationEpoch
  deferredRequest ??= window.vast.storage.loadDeferred().then(({ generation, data }) => {
    if (epoch !== hydrationEpoch || !baseline) return
    if (generation !== profileGeneration(baseline)) throw new Error('Profile changed during startup. Reload the current profile before saving.')
    baseline = { ...baseline, ...data }
    deferred = false
    useBrowserStore.setState((state) => ({
      notes: mergeDeferred(state.notes, data.notes),
      macroLogs: mergeDeferred(state.macroLogs, data.macroLogs).slice(0, 200),
      sessionSnapshots: mergeDeferredSessionSnapshots(state.sessionSnapshots, data.sessionSnapshots)
    }))
  }).finally(() => {
    if (epoch === hydrationEpoch) deferredRequest = undefined
  })
  return deferredRequest
}

/** Capture after queued commits and deferred hydration, so close cannot save stale data. */
export function flushProfile(capture = () => useBrowserStore.getState().toPersistedData()): Promise<{ ok: boolean; error?: string }> {
  const epoch = hydrationEpoch
  const task = writeTail.then(async () => {
    if (detachedProfile) return { ok: false, error: 'Profile changes must be saved from a main Vast window.' }
    if (epoch !== hydrationEpoch || !baseline) return { ok: false, error: 'The current profile must finish loading before it can be saved.' }
    await loadDeferredProfile()
    if (epoch !== hydrationEpoch) return { ok: false, error: 'The profile changed before the save was committed.' }
    let data = capture()
    const change = diffRendererProfile(baseline, data)
    if (Object.keys(change.fields).length || change.removeFields.length || Object.keys(change.collections).length || change.settings.length) {
      const result = await window.vast.storage.commit(change)
      if (!result.ok) return result
      if (epoch === hydrationEpoch && result.correctedHistory) {
        const latest = useBrowserStore.getState().toPersistedData().history
        const pending = diffRendererProfile(data, { ...data, history: latest })
        data = { ...data, history: result.correctedHistory }
        useBrowserStore.setState({ history: applyRendererProfileMutation(data, pending).history })
      }
    }
    if (epoch === hydrationEpoch) baseline = data
    return { ok: true }
  }).catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }))
  writeTail = task.then(() => undefined)
  return task
}
