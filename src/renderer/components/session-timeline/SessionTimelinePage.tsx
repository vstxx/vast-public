import { Clock3, History, Layers3, RotateCcw, Search, Sparkles, Trash2, Workflow } from 'lucide-react'
import { useDeferredValue, useMemo, useState } from 'react'
import type { ID, SessionSnapshot, SessionSnapshotTrigger } from '../../../shared/types'
import { useBrowserRuntime } from '../../app/browser-runtime'
import { formatDateTime, formatRelativeTime } from '../../lib/format'
import { displayUrl } from '../../lib/url'
import { useBrowserStore } from '../../store/browser-store'
import { InternalEmptyState, InternalFilterButton, InternalMetricCard, InternalPageHero, InternalPageSection, InternalPageShell } from '../internal/InternalPage'
import { Favicon } from '../ui/Favicon'

const triggerLabels: Record<SessionSnapshotTrigger, string> = {
  manual: 'Manual snapshot',
  'workspace-switch': 'Before workspace switch',
  startup: 'Restored on launch',
  restore: 'Safety snapshot before restore'
}

export function SessionTimelinePage(): JSX.Element {
  const runtime = useBrowserRuntime()
  const workspaces = useBrowserStore((state) => state.workspaces)
  const snapshots = useBrowserStore((state) => state.sessionSnapshots)
  const addSessionSnapshot = useBrowserStore((state) => state.addSessionSnapshot)
  const restoreSessionSnapshot = useBrowserStore((state) => state.restoreSessionSnapshot)
  const removeSessionSnapshot = useBrowserStore((state) => state.removeSessionSnapshot)
  const [query, setQuery] = useState('')
  const [workspaceFilter, setWorkspaceFilter] = useState<'all' | ID>('all')
  const [triggerFilter, setTriggerFilter] = useState<'all' | SessionSnapshotTrigger>('all')
  const deferredQuery = useDeferredValue(query)

  const filteredSnapshots = useMemo(() => {
    const needle = deferredQuery.trim().toLowerCase()
    return snapshots.filter((snapshot) => {
      const matchesWorkspace = workspaceFilter === 'all' || snapshot.workspaceId === workspaceFilter
      const matchesTrigger = triggerFilter === 'all' || snapshot.trigger === triggerFilter
      if (!matchesWorkspace || !matchesTrigger) return false
      if (!needle) return true
      const haystack = [
        snapshot.title,
        snapshot.workspaceName,
        snapshot.activeUrl,
        ...(snapshot.tabs ?? []).flatMap((tab) => [tab.title, tab.url, tab.groupName])
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return haystack.includes(needle)
    })
  }, [deferredQuery, snapshots, triggerFilter, workspaceFilter])

  const stats = useMemo(() => {
    const totalTabs = snapshots.reduce((sum, snapshot) => sum + (snapshot.counts?.tabs ?? snapshot.tabs?.length ?? 0), 0)
    const workspaceCount = new Set(snapshots.map((snapshot) => snapshot.workspaceId).filter(Boolean)).size
    const autoCaptured = snapshots.filter((snapshot) => snapshot.trigger && snapshot.trigger !== 'manual').length
    return {
      totalTabs,
      workspaceCount,
      autoCaptured
    }
  }, [snapshots])

  return (
    <InternalPageShell className="labs-page-surface bg-[#070707] p-5 lg:p-6">
      <div className="mx-auto max-w-7xl space-y-5">
        <InternalPageHero
          icon={History}
          title="Session Timeline"
          actions={
            <div className="grid w-full grid-cols-2 gap-2 sm:w-100" data-testid="timeline-primary-actions">
              <button type="button" onClick={() => addSessionSnapshot(undefined, { trigger: 'manual' })} className="vast-button vast-button--secondary vast-button--sm min-w-0 justify-center px-2">
                <Sparkles className="h-4 w-4" />
                Save snapshot now
              </button>
              <button
                type="button"
                onClick={() => {
                  const latest = filteredSnapshots[0]
                  if (latest?.tabs?.[0]) restoreSessionSnapshot(latest.id)
                }}
                disabled={!filteredSnapshots[0]?.tabs?.[0]}
                className="vast-button vast-button--secondary vast-button--sm min-w-0 justify-center px-2"
              >
                <RotateCcw className="h-4 w-4" />
                Restore latest
              </button>
            </div>
          }
        />

        <section className="grid gap-4 md:grid-cols-4">
          <InternalMetricCard icon={History} label="Timeline entries" value={String(snapshots.length)} />
          <InternalMetricCard icon={Layers3} label="Captured tabs" value={String(stats.totalTabs)} />
          <InternalMetricCard icon={Workflow} label="Workspaces seen" value={String(stats.workspaceCount)} />
          <InternalMetricCard icon={Clock3} label="Auto captures" value={String(stats.autoCaptured)} />
        </section>

        <InternalPageSection
          icon={Search}
          title="Browse snapshots"
        >
          <div className="grid gap-3 border-b border-white/6 pb-4">
            <div className="relative min-w-0">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-vast-soft" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search snapshots, pages, workspace names"
                className="h-11 w-full rounded-control border border-white/[0.07] bg-white/3 pl-10 pr-3 text-sm text-white outline-hidden transition-colors focus:border-white/16 focus:bg-white/4.5"
              />
            </div>
            <div className="grid gap-2 lg:grid-cols-[5.5rem_minmax(0,1fr)] lg:items-center">
              <div className="text-xs font-semibold text-vast-soft">Workspace</div>
              <div className="flex flex-wrap gap-1">
                <InternalFilterButton active={workspaceFilter === 'all'} onClick={() => setWorkspaceFilter('all')}>
                  All workspaces
                </InternalFilterButton>
                {workspaces.map((workspace) => (
                  <InternalFilterButton key={workspace.id} active={workspaceFilter === workspace.id} onClick={() => setWorkspaceFilter(workspace.id)}>
                    {workspace.name}
                  </InternalFilterButton>
                ))}
              </div>
            </div>
            <div className="grid gap-2 lg:grid-cols-[5.5rem_minmax(0,1fr)] lg:items-center">
              <div className="text-xs font-semibold text-vast-soft">Trigger</div>
              <div className="flex flex-wrap gap-1">
                <InternalFilterButton active={triggerFilter === 'all'} onClick={() => setTriggerFilter('all')}>
                  Everything
                </InternalFilterButton>
                {(Object.keys(triggerLabels) as SessionSnapshotTrigger[]).map((trigger) => (
                  <InternalFilterButton key={trigger} active={triggerFilter === trigger} onClick={() => setTriggerFilter(trigger)}>
                    {triggerLabels[trigger]}
                  </InternalFilterButton>
                ))}
              </div>
            </div>
          </div>

          <div className="mt-4 divide-y divide-white/6">
            {filteredSnapshots.length === 0 ? (
              <InternalEmptyState
                icon={History}
                title="No snapshots match"
                action={
                  <button type="button" onClick={() => addSessionSnapshot(undefined, { trigger: 'manual' })} className="vast-button vast-button--secondary vast-button--sm">
                    <Sparkles className="h-4 w-4" />
                    Create snapshot
                  </button>
                }
              />
            ) : (
              filteredSnapshots.map((snapshot) => (
                <SnapshotCard
                  key={snapshot.id}
                  snapshot={snapshot}
                  onOpenTab={(url) => runtime.openUrlInNewTab(url)}
                  onRestore={() => restoreSessionSnapshot(snapshot.id)}
                  onDelete={() => removeSessionSnapshot(snapshot.id)}
                />
              ))
            )}
          </div>
        </InternalPageSection>
      </div>
    </InternalPageShell>
  )
}

function hostOf(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'vast:') return url
    return parsed.hostname.replace(/^www\./, '')
  } catch {
    return displayUrl(url)
  }
}

/** One snapshot: what it is in one line, its tabs as a plain list, Restore; Delete stays quiet. */
function SnapshotCard({
  snapshot,
  onOpenTab,
  onRestore,
  onDelete
}: {
  snapshot: SessionSnapshot
  onOpenTab: (url: string) => void
  onRestore: () => void
  onDelete: () => void
}): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const tabs = snapshot.tabs ?? []
  const shown = expanded ? tabs : tabs.slice(0, 6)
  const hidden = tabs.length - shown.length
  const trigger = snapshot.trigger ?? 'manual'
  const tabCount = snapshot.counts?.tabs ?? tabs.length
  const pinned = snapshot.counts?.pinned ?? tabs.filter((tab) => tab.pinned).length
  const meta = [
    triggerLabels[trigger],
    `${tabCount} ${tabCount === 1 ? 'tab' : 'tabs'}`,
    pinned > 0 ? `${pinned} pinned` : '',
    formatRelativeTime(snapshot.createdAt)
  ].filter(Boolean).join(' · ')

  return (
    <article className="internal-page-enter py-5 first:pt-1">
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[15px] font-semibold tracking-tight text-white">{snapshot.title}</h2>
          <p className="mt-0.5 text-xs text-vast-soft" title={formatDateTime(snapshot.createdAt)}>{meta}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button type="button" onClick={onRestore} disabled={tabs.length === 0} className="vast-button vast-button--secondary vast-button--sm">
            <RotateCcw className="h-4 w-4" />
            Restore
          </button>
          <button type="button" onClick={onDelete} className="snapshot-delete vast-icon-button vast-icon-button--quiet grid h-9 w-9 place-items-center rounded-control" title="Delete snapshot" aria-label={`Delete ${snapshot.title}`}>
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </div>

      {tabs.length > 0 ? (
        <ul className="mt-2 grid gap-x-6 md:grid-cols-2">
          {shown.map((tab) => (
            <li key={`${snapshot.id}-${tab.url}-${tab.title}`}>
              <button
                type="button"
                onClick={() => onOpenTab(tab.url)}
                className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-control px-2 py-1.5 text-left transition-colors hover:bg-white/5"
              >
                <Favicon url={tab.url} favicon={tab.favicon} title={tab.title} />
                <span className="min-w-0 flex-1 truncate text-sm text-white">{tab.title}</span>
                <span className="max-w-[40%] shrink-0 truncate text-xs text-vast-soft">{tab.pinned ? 'Pinned · ' : ''}{hostOf(tab.url)}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-sm text-vast-soft">This older snapshot has no tab list.</p>
      )}

      {(hidden > 0 || expanded) && tabs.length > 6 && (
        <button type="button" onClick={() => setExpanded(!expanded)} className="mt-1.5 text-xs font-medium text-vast-soft transition-colors hover:text-white">
          {expanded ? 'Show less' : `Show ${hidden} more`}
        </button>
      )}
    </article>
  )
}
