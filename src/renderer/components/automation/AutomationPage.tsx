import { Copy, GripVertical, Info, Play, Plus, Search, Sparkles, Square, Trash2, X } from 'lucide-react'
import { useDeferredValue, useMemo, useState } from 'react'
import type { MacroAction, MacroActionType, MacroTriggerType } from '../../../shared/types'
import { INTERNAL_AUTOMATION_URL, INTERNAL_DIAGNOSTICS_URL, INTERNAL_NEW_TAB_URL, INTERNAL_NOTES_URL, INTERNAL_SESSION_TIMELINE_URL } from '../../../shared/constants'
import { isSensitiveAutomationUrl, macroContainsSensitiveTarget, macroPermissionSummary } from '../../../shared/automation-policy'
import { useBrowserRuntime } from '../../app/browser-runtime'
import { formatRelativeTime } from '../../lib/format'
import { createId } from '../../lib/id'
import { useBrowserStore } from '../../store/browser-store'
import { VastSelect } from '../ui/VastSelect'
import { selectActiveTab } from '../../store/browser-store'
import { useVastConfirm } from '../ui/useVastConfirm'

const actionTypes: Array<{ value: MacroActionType; label: string }> = [
  { value: 'open-url-new-tab', label: 'Open URL in new tab' },
  { value: 'open-internal-page', label: 'Open internal page' },
  { value: 'switch-workspace', label: 'Switch workspace' },
  { value: 'create-note', label: 'Create note' },
  { value: 'open-side-panel', label: 'Open side panel' },
  { value: 'save-session-snapshot', label: 'Save session snapshot' },
  { value: 'close-duplicate-tabs', label: 'Close duplicate tabs' },
  { value: 'hibernate-inactive-tabs', label: 'Hibernate inactive tabs' },
  { value: 'toggle-focus-mode', label: 'Toggle focus mode' }
]

const triggerOptions: Array<{ value: MacroTriggerType; label: string }> = [
  { value: 'manual', label: 'Manual only' },
  { value: 'command-palette', label: 'Command palette' },
  { value: 'startup', label: 'Startup (not active in safe mode)' },
  { value: 'workspace-opened', label: 'Workspace opened (not active in safe mode)' },
  { value: 'new-tab-opened', label: 'New tab opened (not active in safe mode)' },
  { value: 'time', label: 'Timed (not active in safe mode)' }
]

function triggerShortLabel(trigger: MacroTriggerType): string {
  return (triggerOptions.find((option) => option.value === trigger)?.label ?? trigger).replace(/ \(.*\)$/, '')
}

function AutomationSelect<T extends string>({
  label,
  value,
  options,
  onChange,
  hideLabel = false
}: {
  label: string
  value: T
  options: Array<{ value: T; label: string }>
  onChange: (value: T) => void
  /** In a list of steps the label would repeat on every row; it stays for screen readers. */
  hideLabel?: boolean
}): JSX.Element {
  return (
    <div className="settings-select-label grid content-start gap-2 text-sm font-semibold">
      {!hideLabel && <span className="leading-5">{label}</span>}
      <VastSelect
        value={value}
        options={options}
        onChange={onChange}
        ariaLabel={label}
        className="settings-select-control w-full! min-w-0!"
        buttonClassName="h-11"
        dataSettingsSelect={label}
      />
    </div>
  )
}

function defaultAction(type: MacroActionType = 'open-url-new-tab'): MacroAction {
  return {
    id: createId('action'),
    type,
    url: type === 'open-url-new-tab' ? 'https://github.com' : undefined,
    internalUrl: type === 'open-internal-page' ? INTERNAL_NOTES_URL : undefined,
    noteTitle: type === 'create-note' ? 'Automation note' : undefined,
    noteBody: type === 'create-note' ? 'Created by a Vast macro.' : undefined,
    sidePanelView: type === 'open-side-panel' ? 'notes' : undefined
  }
}

export function AutomationPage(): JSX.Element {
  const confirm = useVastConfirm()
  const runtime = useBrowserRuntime()
  const macros = useBrowserStore((state) => state.macros)
  const logs = useBrowserStore((state) => state.macroLogs)
  const workspaces = useBrowserStore((state) => state.workspaces)
  const createMacro = useBrowserStore((state) => state.createMacro)
  const updateMacro = useBrowserStore((state) => state.updateMacro)
  const deleteMacro = useBrowserStore((state) => state.deleteMacro)
  const duplicateMacro = useBrowserStore((state) => state.duplicateMacro)
  const activeTab = useBrowserStore(selectActiveTab)
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState(macros[0]?.id ?? '')
  const [runningId, setRunningId] = useState<string | null>(null)
  const [dragActionId, setDragActionId] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const deferredQuery = useDeferredValue(query)

  const filtered = useMemo(() => {
    const needle = deferredQuery.toLowerCase().trim()
    return macros.filter((macro) => !needle || `${macro.name} ${macro.description}`.toLowerCase().includes(needle))
  }, [deferredQuery, macros])
  const selected = macros.find((macro) => macro.id === selectedId) ?? filtered[0]

  const addMacro = (): void => {
    const macro = createMacro({
      name: 'New Macro',
      description: 'Manual Vast automation.',
      icon: 'Sparkles',
      color: '#74e7ff',
      trigger: 'manual',
      actions: [defaultAction()]
    })
    setSelectedId(macro.id)
  }

  const updateAction = (actionId: string, patch: Partial<MacroAction>): void => {
    if (!selected) return
    updateMacro(selected.id, {
      actions: selected.actions.map((action) => (action.id === actionId ? { ...action, ...patch } : action))
    })
  }

  const removeAction = (actionId: string): void => {
    if (!selected) return
    updateMacro(selected.id, { actions: selected.actions.filter((action) => action.id !== actionId) })
  }

  const moveAction = (sourceId: string, targetId: string): void => {
    if (!selected || sourceId === targetId) return
    const actions = [...selected.actions]
    const sourceIndex = actions.findIndex((action) => action.id === sourceId)
    const targetIndex = actions.findIndex((action) => action.id === targetId)
    if (sourceIndex < 0 || targetIndex < 0) return
    const [moved] = actions.splice(sourceIndex, 1)
    actions.splice(targetIndex, 0, moved)
    updateMacro(selected.id, { actions })
  }

  const removeMacro = async (): Promise<void> => {
    if (!selected) return
    if (await confirm(`Delete “${selected.name}”?`, 'Its steps and activity are removed.', 'Delete')) deleteMacro(selected.id)
  }

  const runMacro = async (dryRun = false): Promise<void> => {
    if (!selected || runningId) return
    if (selected.actions.length > 25) {
      setStatusMessage('This macro exceeds the 25-action safety limit.')
      return
    }
    const permissions = macroPermissionSummary(selected.actions)
    const sensitive = isSensitiveAutomationUrl(activeTab?.url ?? '') || macroContainsSensitiveTarget(selected.actions)
    if (!dryRun) {
      const approved = await confirm(
        sensitive ? 'Run macro on sensitive content?' : `Run “${selected.name}”?`,
        `${permissions.join(', ') || 'No persistent changes'}. Maximum 25 actions and 30 seconds.${sensitive ? ' This touches authentication or payment content and needs this one-time approval.' : ''}`,
        sensitive ? 'Approve and run' : 'Run macro'
      )
      if (!approved) return
    }
    setRunningId(selected.id)
    const result = await runtime.runMacro(selected.id, { dryRun, allowSensitive: dryRun || sensitive })
    setRunningId(null)
    setStatusMessage(result.message)
  }

  const permissions = selected ? macroPermissionSummary(selected.actions) : []
  const selectedLogs = selected ? logs.filter((log) => log.macroId === selected.id).slice(0, 8) : []

  return (
    <div className="labs-page-surface h-full overflow-y-auto overflow-x-hidden bg-[#070707] p-6 text-white" data-testid="automation-page">
      <div className="mx-auto grid max-w-7xl gap-5 xl:grid-cols-[320px_minmax(0,1fr)]">
        <section className="vast-glass-panel rounded-panel p-4">
          <div className="mb-4 flex items-center justify-between gap-3 px-1">
            <h1 className="text-2xl font-semibold tracking-tight">Automation</h1>
            <button type="button" onClick={addMacro} className="vast-icon-button vast-icon-button--quiet grid h-9 w-9 place-items-center rounded-control" title="Create macro" aria-label="Create macro">
              <Plus className="h-[18px] w-[18px]" />
            </button>
          </div>
          <div className="relative mb-2">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-vast-soft" />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search macros" className="automation-search h-10 w-full rounded-card border border-white/10 bg-black/20 pl-10 pr-3 text-sm text-white outline-hidden focus:border-vast-cyan/35" />
          </div>
          <div className="space-y-0.5">
            {filtered.map((macro) => (
              <button key={macro.id} type="button" onClick={() => setSelectedId(macro.id)} className={`flex w-full items-center gap-3 rounded-card px-3 py-2.5 text-left transition-colors ${selected?.id === macro.id ? 'bg-white/8' : 'hover:bg-white/4'}`}>
                <span className="h-2 w-2 shrink-0 vast-geometry-circle" style={{ backgroundColor: macro.color }} aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className={`block truncate text-sm font-medium ${macro.enabled ? 'text-white' : 'text-vast-soft'}`}>{macro.name}</span>
                  <span className="block truncate text-xs text-vast-soft">{macro.actions.length} {macro.actions.length === 1 ? 'action' : 'actions'} · {triggerShortLabel(macro.trigger)}{macro.enabled ? '' : ' · Off'}</span>
                </span>
              </button>
            ))}
            {filtered.length === 0 && macros.length > 0 && <div className="p-8 text-center text-sm text-vast-soft">No macros match this search.</div>}
          </div>
        </section>

        <section className="vast-glass-panel min-h-[720px] rounded-panel p-6">
          {selected ? (
            <div>
              <div className="flex items-start gap-4">
                <div className="min-w-0 flex-1">
                  <input value={selected.name} onChange={(event) => updateMacro(selected.id, { name: event.target.value })} aria-label="Macro name" className="automation-title" data-testid="macro-name-input" />
                  <textarea value={selected.description} onChange={(event) => updateMacro(selected.id, { description: event.target.value })} rows={1} placeholder="Add a description" aria-label="Description" className="automation-description" />
                </div>
                <label className="mt-2 flex shrink-0 items-center gap-2.5 text-sm text-vast-soft">
                  {selected.enabled ? 'On' : 'Off'}
                  <input type="checkbox" role="switch" className="settings-switch" aria-label="Macro enabled" checked={selected.enabled} onChange={(event) => updateMacro(selected.id, { enabled: event.target.checked })} />
                </label>
              </div>

              <div className="mt-5 flex flex-wrap items-center gap-2">
                <div className="grid w-full grid-cols-2 gap-2 sm:w-64" data-testid="automation-primary-actions">
                  <button type="button" onClick={() => void runMacro(false)} disabled={Boolean(runningId)} className="vast-button vast-button--primary vast-button--sm min-w-0 justify-center px-2 disabled:opacity-50" data-testid="macro-run-button"><Play className="h-4 w-4" />{runningId ? 'Running…' : 'Run'}</button>
                  <button type="button" onClick={() => void runMacro(true)} disabled={Boolean(runningId)} className="vast-button vast-button--secondary vast-button--sm min-w-0 justify-center px-2">Dry run</button>
                </div>
                {runningId === selected.id && <button type="button" onClick={() => runtime.stopMacro(selected.id)} className="vast-button vast-button--danger vast-button--sm justify-center"><Square className="h-4 w-4" />Stop</button>}
                <div className="ml-auto flex items-center gap-1">
                  <button type="button" onClick={() => duplicateMacro(selected.id)} className="vast-icon-button vast-icon-button--quiet grid h-9 w-9 place-items-center rounded-control" title="Duplicate" aria-label="Duplicate macro"><Copy className="h-4 w-4" /></button>
                  <button type="button" onClick={() => void removeMacro()} className="automation-delete vast-icon-button vast-icon-button--quiet grid h-9 w-9 place-items-center rounded-control" title="Delete" aria-label="Delete macro"><Trash2 className="h-4 w-4" /></button>
                </div>
              </div>
              {statusMessage && <p className="mt-3 text-sm text-vast-soft" role="status">{statusMessage}</p>}

              <p className="mt-5 flex items-start gap-2 text-sm">
                <span className="shrink-0 text-vast-soft">Can</span>
                <span className="min-w-0 flex-1 text-white/85">{permissions.length > 0 ? permissions.join(' · ') : 'Make no lasting changes'}</span>
                <span className="shrink-0 text-vast-soft" title="Sign-in and payment pages are blocked unless you approve that run. Each run stops after 25 actions or 30 seconds." aria-label="Limits: sign-in and payment pages need your approval; each run stops after 25 actions or 30 seconds.">
                  <Info className="h-4 w-4" />
                </span>
              </p>

              <div className="mt-5 grid items-end justify-start gap-4 border-t border-white/8 pt-5 sm:grid-cols-[minmax(0,22rem)_auto]">
                <AutomationSelect
                  label="Trigger"
                  value={selected.trigger}
                  options={triggerOptions}
                  onChange={(trigger) => updateMacro(selected.id, { trigger })}
                />
                <label className="grid content-start gap-2 text-sm font-semibold">
                  <span className="leading-5">Color</span>
                  <input className="automation-color" type="color" value={selected.color} onChange={(event) => updateMacro(selected.id, { color: event.target.value })} aria-label="Macro color" />
                </label>
              </div>

              <div className="mt-7">
                <div className="mb-1 flex items-center justify-between">
                  <h2 className="text-[15px] font-semibold tracking-tight">Actions</h2>
                  <button type="button" onClick={() => updateMacro(selected.id, { actions: [...selected.actions, defaultAction()] })} className="vast-button vast-button--quiet vast-button--xs"><Plus className="h-3.5 w-3.5" />Add action</button>
                </div>
                <ol className="divide-y divide-white/6">
                  {selected.actions.map((action, index) => (
                    <li
                      key={action.id}
                      draggable
                      onDragStart={() => setDragActionId(action.id)}
                      onDragEnd={() => setDragActionId(null)}
                      onDragOver={(event) => event.preventDefault()}
                      onDrop={() => {
                        if (dragActionId) moveAction(dragActionId, action.id)
                        setDragActionId(null)
                      }}
                      className={`automation-step group flex items-center gap-3 py-3 transition-opacity ${dragActionId === action.id ? 'opacity-50' : ''}`}
                    >
                      <span className="automation-step__index" aria-hidden="true">
                        <span className="group-hover:hidden">{index + 1}</span>
                        <GripVertical className="hidden h-4 w-4 cursor-grab group-hover:block" />
                      </span>
                      <div className="grid min-w-0 flex-1 gap-3 md:grid-cols-2">
                        <AutomationSelect
                          label={`Step ${index + 1} action`}
                          hideLabel
                          value={action.type}
                          options={actionTypes}
                          onChange={(type) => updateAction(action.id, defaultAction(type))}
                        />
                        {(action.type === 'open-url-new-tab' || action.type === 'open-url-current') && (
                          <input className="automation-field" aria-label={`Step ${index + 1} URL`} value={action.url ?? ''} onChange={(event) => updateAction(action.id, { url: event.target.value })} placeholder="https://example.com" />
                        )}
                        {action.type === 'open-internal-page' && (
                          <AutomationSelect
                            hideLabel
                            label="Page"
                            value={action.internalUrl ?? INTERNAL_NEW_TAB_URL}
                            options={[
                              { value: INTERNAL_NEW_TAB_URL, label: 'New tab' },
                              { value: INTERNAL_NOTES_URL, label: 'Notes' },
                              { value: INTERNAL_AUTOMATION_URL, label: 'Automation' },
                              { value: INTERNAL_DIAGNOSTICS_URL, label: 'Diagnostics' },
                              { value: INTERNAL_SESSION_TIMELINE_URL, label: 'Session Timeline' }
                            ]}
                            onChange={(internalUrl) => updateAction(action.id, { internalUrl })}
                          />
                        )}
                        {action.type === 'switch-workspace' && (
                          <AutomationSelect
                            hideLabel
                            label="Workspace"
                            value={action.workspaceId ?? ''}
                            options={[
                              { value: '', label: 'Choose workspace' },
                              ...workspaces.map((workspace) => ({ value: workspace.id, label: workspace.name }))
                            ]}
                            onChange={(workspaceId) => updateAction(action.id, { workspaceId })}
                          />
                        )}
                        {action.type === 'create-note' && (
                          <>
                            <input className="automation-field" aria-label="Note title" placeholder="Note title" value={action.noteTitle ?? ''} onChange={(event) => updateAction(action.id, { noteTitle: event.target.value })} />
                            <input className="automation-field md:col-start-2" aria-label="Note text" placeholder="Note text" value={action.noteBody ?? ''} onChange={(event) => updateAction(action.id, { noteBody: event.target.value })} />
                          </>
                        )}
                      </div>
                      <button type="button" onClick={() => removeAction(action.id)} className="vast-icon-button vast-icon-button--quiet grid h-8 w-8 shrink-0 place-items-center rounded-control opacity-60 transition-opacity group-hover:opacity-100" title="Remove step" aria-label={`Remove step ${index + 1}`}><X className="h-4 w-4" /></button>
                    </li>
                  ))}
                </ol>
              </div>

              {selectedLogs.length > 0 && (
                <div className="mt-7">
                  <h2 className="mb-1 text-[15px] font-semibold tracking-tight">Activity</h2>
                  <ul className="divide-y divide-white/6 text-sm">
                    {selectedLogs.map((log) => (
                      <li key={log.id} className="flex items-baseline gap-3 py-2.5">
                        <span className={`shrink-0 ${log.status === 'success' ? 'text-emerald-300' : 'text-amber-200'}`}>{log.status === 'success' ? 'Done' : log.status}</span>
                        <span className="min-w-0 flex-1 truncate text-vast-soft">{log.message}</span>
                        <span className="shrink-0 text-xs text-vast-soft">{formatRelativeTime(log.ranAt)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : (
            <div className="grid h-full place-items-center text-center">
              <div><Sparkles className="mx-auto h-6 w-6 text-vast-soft" /><div className="mt-3 text-lg font-semibold tracking-tight">No macros yet</div><button type="button" onClick={addMacro} className="vast-button vast-button--primary vast-button--sm mt-4 justify-center">Create macro</button></div>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
