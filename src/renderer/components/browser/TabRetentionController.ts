import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { isLikelyCallUrl } from '../../../shared/call-protection'
import type { BrowserSettings, ID, Tab } from '../../../shared/types'
import { isInternalUrl } from '../../lib/url'
import { useBrowserStore } from '../../store/browser-store'
import { hasInactiveRetentionCandidates, isTabRetainedWithoutAutomaticHibernation, planRetainedTabIds, sameTabRetentionInputs } from '../../store/tab-lifecycle'

interface EffectiveRamSettings {
  ramLimitMb: number
  maxAwakeWebviews: number
  hibernateAfterMs: number
  discardAfterMs: number
}

function effectiveRamSettings(settings: BrowserSettings['advanced'], visibleCount: number): EffectiveRamSettings {
  const hardLimitMb = Math.min(32_768, Math.max(1_024, settings.ramLimitMb ?? 3_072))
  const configuredHibernate = Math.max(1, settings.hibernateAfterMinutes ?? 30)
  const configuredDiscard = Math.max(1, settings.discardAfterMinutes ?? 240)
  const estimatedShellCostMb = 896
  const estimatedAwakeWebviewCostMb = 384
  const budgetForWebviewsMb = Math.max(estimatedAwakeWebviewCostMb, hardLimitMb - estimatedShellCostMb)
  const computedMaxAwake = Math.floor(budgetForWebviewsMb / estimatedAwakeWebviewCostMb)
  return {
    ramLimitMb: hardLimitMb,
    maxAwakeWebviews: Math.max(visibleCount, Math.min(16, Math.max(1, computedMaxAwake))),
    hibernateAfterMs: configuredHibernate * 60_000,
    discardAfterMs: configuredDiscard * 60_000
  }
}

export function useTabRetentionController({
  webviews,
  tabs,
  visibleIds,
  hibernateInactiveTabs,
  ramSettings
}: {
  webviews: MutableRefObject<Map<ID, Electron.WebviewTag>>
  tabs: Tab[]
  visibleIds: ID[]
  hibernateInactiveTabs: boolean
  ramSettings: BrowserSettings['advanced']
}): {
  webTabs: Tab[]
  setMediaActive: (tabId: ID, active: boolean) => void
  callProtectedTabIds: Set<ID>
} {
  const updateTabLifecycles = useBrowserStore((state) => state.updateTabLifecycles)
  const setKeepAwakeTabIds = useBrowserStore((state) => state.setKeepAwakeTabIds)
  const agentAwakeTabIds = useBrowserStore((state) => state.agentAwakeTabIds)
  const [ramClock, setRamClock] = useState(() => Date.now())
  const [actualWorkingSetMb, setActualWorkingSetMb] = useState(0)
  const [mediaActiveTabIds, setMediaActiveTabIds] = useState<Set<ID>>(() => new Set())
  const [captureActiveWebContentsIds, setCaptureActiveWebContentsIds] = useState<Set<number>>(() => new Set())
  // Pages with unsaved form input are never discarded (Chrome's form-interaction protection).
  const [unsavedWebContentsIds, setUnsavedWebContentsIds] = useState<Set<number>>(() => new Set())
  const retentionTabsRef = useRef(tabs)
  if (!sameTabRetentionInputs(tabs, retentionTabsRef.current)) retentionTabsRef.current = tabs
  const retentionTabs = retentionTabsRef.current
  const visibleIdSet = useMemo(() => new Set(visibleIds), [visibleIds])
  const effectiveRam = useMemo(() => effectiveRamSettings(ramSettings, visibleIds.length), [ramSettings, visibleIds.length])
  const shouldPollRetention = hibernateInactiveTabs && hasInactiveRetentionCandidates(retentionTabs, visibleIdSet, isInternalUrl)

  useEffect(() => {
    if (!shouldPollRetention) return undefined
    setRamClock(Date.now())
    const interval = window.setInterval(() => setRamClock(Date.now()), 30_000)
    return () => window.clearInterval(interval)
  }, [shouldPollRetention])

  useEffect(() => {
    if (!shouldPollRetention) {
      setActualWorkingSetMb(0)
      return undefined
    }
    let cancelled = false
    const updateMetrics = (): void => {
      void window.vast.app.processMetrics().then((metrics) => {
        if (!cancelled) setActualWorkingSetMb(metrics.totalWorkingSetMb)
      }).catch(() => undefined)
    }
    updateMetrics()
    const interval = window.setInterval(updateMetrics, 15_000)
    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [shouldPollRetention])

  const setMediaActive = useCallback((tabId: ID, active: boolean): void => {
    setMediaActiveTabIds((current) => {
      if (active === current.has(tabId)) return current
      const next = new Set(current)
      if (active) next.add(tabId)
      else next.delete(tabId)
      return next
    })
  }, [])

  useEffect(
    () => window.vast.browser.onMediaCaptureState((state) => {
      setCaptureActiveWebContentsIds((current) => {
        if (state.active === current.has(state.webContentsId)) return current
        const next = new Set(current)
        if (state.active) next.add(state.webContentsId)
        else next.delete(state.webContentsId)
        return next
      })
    }),
    []
  )

  useEffect(
    () => window.vast.browser.onUnloadProtection(({ webContentsId, active }) => {
      setUnsavedWebContentsIds((current) => {
        if (active === current.has(webContentsId)) return current
        const next = new Set(current)
        if (active) next.add(webContentsId)
        else next.delete(webContentsId)
        return next
      })
    }),
    []
  )

  const unsavedTabIds = useMemo(() => {
    const protectedIds = new Set<ID>()
    if (unsavedWebContentsIds.size === 0) return protectedIds
    for (const [tabId, webview] of webviews.current) {
      try {
        if (unsavedWebContentsIds.has(webview.getWebContentsId())) protectedIds.add(tabId)
      } catch {
        // The guest is gone.
      }
    }
    return protectedIds
  }, [unsavedWebContentsIds, retentionTabs, webviews])

  const captureActiveTabIds = useMemo(() => {
    const protectedIds = new Set<ID>()
    for (const [tabId, webview] of webviews.current) {
      try {
        if (captureActiveWebContentsIds.has(webview.getWebContentsId())) protectedIds.add(tabId)
      } catch {
        // A guest can disappear while capture state is being reconciled.
      }
    }
    return protectedIds
  }, [captureActiveWebContentsIds, retentionTabs, webviews])

  const callProtectedTabIds = useMemo(() => {
    const protectedIds = new Set<ID>()
    for (const tab of retentionTabs) {
      if (
        tab.status !== 'error' &&
        (mediaActiveTabIds.has(tab.id) || captureActiveTabIds.has(tab.id) || (tab.lifecycle !== 'discarded' && isLikelyCallUrl(tab.url)))
      ) protectedIds.add(tab.id)
    }
    for (const id of agentAwakeTabIds) protectedIds.add(id)
    return protectedIds
  }, [agentAwakeTabIds, captureActiveTabIds, mediaActiveTabIds, retentionTabs])

  const appliedCallProtectionRef = useRef<Set<ID> | null>(null)
  useEffect(() => {
    const previous = appliedCallProtectionRef.current
    if (previous?.size === callProtectedTabIds.size &&
      [...callProtectedTabIds].every((id) => previous.has(id))) return
    appliedCallProtectionRef.current = callProtectedTabIds
    for (const [tabId, webview] of webviews.current) {
      try {
        void window.vast.browser.setKeepAwake(webview.getWebContentsId(), callProtectedTabIds.has(tabId))
      } catch {
        // A guest can be destroyed between protection reconciliation and IPC.
      }
    }
  }, [callProtectedTabIds, webviews])

  // Smart Unload skips calls, capture and unsaved forms; only calls and
  // capture also stop background throttling (above).
  useEffect(() => {
    setKeepAwakeTabIds([...new Set([...callProtectedTabIds, ...unsavedTabIds])])
  }, [callProtectedTabIds, unsavedTabIds, setKeepAwakeTabIds])

  useEffect(() => () => {
    setKeepAwakeTabIds([])
    for (const webview of webviews.current.values()) {
      try {
        void window.vast.browser.setKeepAwake(webview.getWebContentsId(), false)
      } catch {
        // The webview may already have been detached while BrowserStage unmounts.
      }
    }
  }, [setKeepAwakeTabIds, webviews])

  // When each tab last left the screen. lastAccessedAt only moves when a tab
  // is activated, so without this a tab read for half an hour would look idle
  // for half an hour the moment someone switched away from it.
  const releasedAtRef = useRef(new Map<ID, number>())
  const previousVisibleRef = useRef<ReadonlySet<ID>>(visibleIdSet)
  if (previousVisibleRef.current !== visibleIdSet) {
    const now = Date.now()
    for (const id of previousVisibleRef.current) {
      if (!visibleIdSet.has(id)) releasedAtRef.current.set(id, now)
    }
    previousVisibleRef.current = visibleIdSet
  }

  const retainedWebTabIds = useMemo(() => {
    const webCandidates = retentionTabs.filter((tab) => !isInternalUrl(tab.url))
    if (!hibernateInactiveTabs) return new Set(webCandidates
      .filter((tab) => agentAwakeTabIds.includes(tab.id) || isTabRetainedWithoutAutomaticHibernation(tab, visibleIdSet))
      .map((tab) => tab.id))
    const releasedAt = releasedAtRef.current
    return planRetainedTabIds({
      tabs: webCandidates,
      visibleIds,
      protectedIds: callProtectedTabIds,
      keepPinnedTabsAwake: ramSettings.keepPinnedTabsAwake,
      // Never older than a release recorded since the last clock tick.
      now: Math.max(ramClock, ...releasedAt.values()),
      recency: (tab) => Math.max(tab.lastAccessedAt, releasedAt.get(tab.id) ?? 0),
      hibernateAfterMs: effectiveRam.hibernateAfterMs,
      discardAfterMs: effectiveRam.discardAfterMs,
      maxAwakeWebviews: effectiveRam.maxAwakeWebviews,
      memoryPressureSlots: actualWorkingSetMb > effectiveRam.ramLimitMb
        ? Math.ceil((actualWorkingSetMb - effectiveRam.ramLimitMb) / 384)
        : 0
    })
  }, [actualWorkingSetMb, agentAwakeTabIds, callProtectedTabIds, effectiveRam, hibernateInactiveTabs, ramClock, ramSettings.keepPinnedTabsAwake, retentionTabs, visibleIdSet, visibleIds])

  const webTabs = useMemo(
    () => tabs
      .filter((tab) => !isInternalUrl(tab.url) && retainedWebTabIds.has(tab.id))
      // Moving a live <webview> in the DOM destroys and recreates its Electron
      // guest. Keep the stage in creation order; only the tab strip follows the
      // user's reorder. The ID breaks ties for tabs created in the same tick.
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    [retainedWebTabIds, tabs]
  )

  useEffect(() => {
    const releasedAt = releasedAtRef.current
    if (releasedAt.size > 0) {
      const open = new Set(retentionTabs.map((tab) => tab.id))
      for (const id of releasedAt.keys()) if (!open.has(id)) releasedAt.delete(id)
    }
    const updates: Array<{ id: ID; lifecycle: Tab['lifecycle'] }> = []
    for (const tab of retentionTabs) {
      if (isInternalUrl(tab.url)) continue
      if (tab.lifecycle === 'crashed' && tab.status === 'error') continue
      let nextLifecycle: Tab['lifecycle'] = visibleIdSet.has(tab.id) || callProtectedTabIds.has(tab.id) ? 'active' : 'sleeping'
      if (!retainedWebTabIds.has(tab.id)) nextLifecycle = 'discarded'
      if (tab.lifecycle !== nextLifecycle) updates.push({ id: tab.id, lifecycle: nextLifecycle })
    }
    updateTabLifecycles(updates)
  }, [callProtectedTabIds, hibernateInactiveTabs, retainedWebTabIds, retentionTabs, updateTabLifecycles, visibleIdSet])

  return { webTabs, setMediaActive, callProtectedTabIds }
}
