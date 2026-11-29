import { AppWindow, Globe, Monitor, MonitorUp, Volume2, VolumeX } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { ScreenShareSourceKind, UiPromptPayload, UiScreenShareSource } from '../../../shared/types'
import { ModalShell } from './ModalShell'

const KINDS: ScreenShareSourceKind[] = ['tab', 'window', 'screen']

const KIND_LABEL: Record<ScreenShareSourceKind, string> = {
  tab: 'Tab',
  window: 'Window',
  screen: 'Entire screen'
}

const EMPTY_MESSAGE: Record<ScreenShareSourceKind, string> = {
  tab: 'No other tabs are open in this workspace.',
  window: 'No application windows can be shared.',
  screen: 'No screens can be shared.'
}

function hostOf(origin: string): string {
  try {
    return new URL(origin).host || origin
  } catch {
    return origin
  }
}

function SourceIcon({ source, className }: { source: UiScreenShareSource; className: string }): JSX.Element {
  const [failed, setFailed] = useState(false)
  if (source.iconUrl && !failed) {
    return <img src={source.iconUrl} alt="" className={`${className} object-contain`} draggable={false} onError={() => setFailed(true)} />
  }
  const Icon = source.kind === 'tab' ? Globe : source.kind === 'window' ? AppWindow : Monitor
  return <Icon className={`${className} text-vast-soft`} aria-hidden="true" />
}

function Thumbnail({ source, placeholder, loading = false }: { source: UiScreenShareSource | undefined; placeholder: string; loading?: boolean }): JSX.Element {
  if (source?.thumbnailDataUrl) {
    return <img src={source.thumbnailDataUrl} alt="" className="h-full w-full object-contain" draggable={false} data-testid="screen-share-preview-image" />
  }
  if (source && loading) {
    return (
      <div className="grid h-full place-items-center">
        <SourceIcon source={source} className="h-8 w-8 animate-pulse" />
      </div>
    )
  }
  return (
    <div className="grid h-full place-items-center px-4 text-center">
      {source ? (
        <div className="flex flex-col items-center gap-2">
          {source.systemPicker ? <MonitorUp className="h-8 w-8 text-vast-soft" aria-hidden="true" /> : <SourceIcon source={source} className="h-8 w-8" />}
          <span className="text-xs text-vast-soft">{source.systemPicker ? source.detail : 'No preview available'}</span>
        </div>
      ) : (
        <span className="text-sm text-vast-soft">{placeholder}</span>
      )}
    </div>
  )
}

/**
 * Chrome-style source picker for getDisplayMedia: a tab, an application
 * window or an entire screen, with a switch for tab or system audio.
 */
export function ScreenSharePickerDialog({ prompt, onResolve }: { prompt: UiPromptPayload; onResolve: (actionId: string) => void }): JSX.Element {
  const picker = prompt.screenShare!
  const cancelId = prompt.actions[prompt.actions.length - 1]?.id ?? 'cancel'
  const host = hostOf(picker.origin)
  const sourcesByKind = useMemo(() => {
    const grouped: Record<ScreenShareSourceKind, UiScreenShareSource[]> = { tab: [], window: [], screen: [] }
    for (const source of picker.sources) grouped[source.kind].push(source)
    return grouped
  }, [picker.sources])
  const [kind, setKind] = useState<ScreenShareSourceKind>(() => KINDS.find((candidate) => sourcesByKind[candidate].length > 0) ?? 'tab')
  const [selectedByKind, setSelectedByKind] = useState<Partial<Record<ScreenShareSourceKind, string>>>({})
  // Tab audio is on by default, as in Chrome. System audio carries every
  // sound on the computer, so it is opt-in.
  const [audioByKind, setAudioByKind] = useState<Record<ScreenShareSourceKind, boolean>>({ tab: true, window: false, screen: false })
  const optionRefs = useRef(new Map<string, HTMLButtonElement>())
  const tabRefs = useRef(new Map<ScreenShareSourceKind, HTMLButtonElement>())

  const [initialFocusSource] = useState(() => sourcesByKind[kind][0])
  const sources = sourcesByKind[kind]
  const selected = sources.find((source) => source.id === selectedByKind[kind])
  const kindCarriesAudio = sources.some((source) => source.audioId)
  const audioAvailable = picker.audioRequested && (selected ? Boolean(selected.audioId) : kindCarriesAudio)
  const includeAudio = audioAvailable && audioByKind[kind]
  const audioLabel = kind === 'tab' ? 'Also share tab audio' : 'Also share system audio'

  // Live preview of the selected tab: main paints that tab behind the visible
  // one while it is selected and returns a fresh image on every call.
  const [tabPreviews, setTabPreviews] = useState<Record<string, string>>({})
  const previewTabId = kind === 'tab' ? selected?.id ?? '' : ''
  useEffect(() => {
    let cancelled = false
    let timer: number | undefined
    const refresh = (): void => {
      void window.vast.ui.screenSharePreview(prompt.id, previewTabId)
        .then((result) => {
          if (cancelled) return
          const dataUrl = result.ok ? result.dataUrl : undefined
          if (previewTabId && dataUrl) setTabPreviews((current) => ({ ...current, [previewTabId]: dataUrl }))
          if (previewTabId) timer = window.setTimeout(refresh, 1_500)
        })
        .catch(() => undefined)
    }
    refresh()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [prompt.id, previewTabId])


  const share = useCallback((source: UiScreenShareSource | undefined = selected): void => {
    if (!source) return
    onResolve(audioByKind[source.kind] && picker.audioRequested && source.audioId ? source.audioId : source.id)
  }, [audioByKind, onResolve, picker.audioRequested, selected])

  const select = useCallback((source: UiScreenShareSource, focus = false): void => {
    setSelectedByKind((current) => current[source.kind] === source.id ? current : { ...current, [source.kind]: source.id })
    if (focus) optionRefs.current.get(source.id)?.focus()
  }, [])

  const onListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (sources.length === 0) return
    const index = selected ? sources.indexOf(selected) : -1
    const step = (delta: number): void => {
      event.preventDefault()
      const next = index < 0 ? (delta > 0 ? 0 : sources.length - 1) : Math.min(sources.length - 1, Math.max(0, index + delta))
      select(sources[next], true)
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') step(1)
    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') step(-1)
    else if (event.key === 'Home') { event.preventDefault(); select(sources[0], true) }
    else if (event.key === 'End') { event.preventDefault(); select(sources[sources.length - 1], true) }
    else if (event.key === 'Enter' || event.key === ' ') {
      // Enter or Space picks the focused source; Enter on the picked one shares it.
      const focused = sources.find((source) => optionRefs.current.get(source.id) === document.activeElement)
      if (!focused) return
      event.preventDefault()
      if (event.key === 'Enter' && focused.id === selected?.id) share()
      else select(focused)
    }
  }

  const onTabsKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const next = KINDS[(KINDS.indexOf(kind) + (event.key === 'ArrowRight' ? 1 : KINDS.length - 1)) % KINDS.length]
    setKind(next)
    tabRefs.current.get(next)?.focus()
  }

  const option = (source: UiScreenShareSource, layout: 'row' | 'card'): JSX.Element => {
    const isSelected = source.id === selected?.id
    const focusable = isSelected || (!selected && source === sources[0])
    return (
      <button
        key={source.id}
        ref={(element) => {
          if (element) optionRefs.current.set(source.id, element)
          else optionRefs.current.delete(source.id)
        }}
        type="button"
        role="option"
        aria-selected={isSelected}
        tabIndex={focusable ? 0 : -1}
        onClick={() => select(source)}
        onDoubleClick={() => share(source)}
        className={`screen-share-option screen-share-option--${layout} ${isSelected ? 'is-selected' : ''}`}
        data-testid="screen-share-source"
        data-kind={source.kind}
        // Start in the list without picking anything: as in Chrome, a source
        // is shared only after the person chooses it.
        data-autofocus={source === initialFocusSource ? true : undefined}
      >
        {layout === 'card' && (
          <span className="screen-share-option__thumb" aria-hidden="true">
            <Thumbnail source={source} placeholder="" />
          </span>
        )}
        <span className="flex min-w-0 items-center gap-2.5">
          {source.systemPicker
            ? <MonitorUp className="h-4 w-4 shrink-0 text-vast-soft" aria-hidden="true" />
            : <SourceIcon source={source} className="h-4 w-4 shrink-0" />}
          <span className="min-w-0 flex-1 text-left">
            <span className="block truncate text-sm font-medium text-white">{source.label}</span>
            {source.detail && <span className="block truncate text-xs text-vast-soft">{source.detail}</span>}
          </span>
        </span>
      </button>
    )
  }

  const emptyState = <div className="grid h-full min-h-40 place-items-center px-6 text-center text-sm text-vast-soft">{EMPTY_MESSAGE[kind]}</div>

  return (
    <ModalShell onClose={() => onResolve(cancelId)} width="max-w-3xl" overlayClassName="vast-action-prompt-overlay" topLayer ariaLabel={`Choose what to share with ${host}`}>
      <div className="screen-share-picker p-5" data-testid="screen-share-picker">
        <h2 className="text-lg font-semibold tracking-tight text-white">Choose what to share with <span className="break-all">{host}</span></h2>
        <p className="mt-1 text-sm leading-6 text-vast-soft">{prompt.message}</p>

        <div role="tablist" aria-label="Source type" className="screen-share-tabs mt-5" onKeyDown={onTabsKeyDown}>
          {KINDS.map((candidate) => (
            <button
              key={candidate}
              ref={(element) => {
                if (element) tabRefs.current.set(candidate, element)
                else tabRefs.current.delete(candidate)
              }}
              type="button"
              role="tab"
              id={`screen-share-tab-${candidate}`}
              aria-selected={kind === candidate}
              aria-controls="screen-share-panel"
              tabIndex={kind === candidate ? 0 : -1}
              onClick={() => setKind(candidate)}
              className={`screen-share-tab ${kind === candidate ? 'is-active' : ''}`}
              data-testid={`screen-share-kind-${candidate}`}
            >
              {KIND_LABEL[candidate]}
            </button>
          ))}
        </div>

        <div id="screen-share-panel" role="tabpanel" aria-labelledby={`screen-share-tab-${kind}`} className="screen-share-panel mt-3">
          {kind === 'tab' ? (
            <div className="screen-share-tab-layout">
              <div role="listbox" aria-label="Tabs" className="screen-share-list" onKeyDown={onListKeyDown}>
                {sources.length > 0 ? sources.map((source) => option(source, 'row')) : emptyState}
              </div>
              <div className="screen-share-preview" aria-live="polite">
                <Thumbnail
                  source={selected && tabPreviews[selected.id] ? { ...selected, thumbnailDataUrl: tabPreviews[selected.id] } : selected}
                  placeholder="Select a tab to share"
                  loading={Boolean(selected && !tabPreviews[selected.id])}
                />
              </div>
            </div>
          ) : (
            <div role="listbox" aria-label={kind === 'window' ? 'Windows' : 'Screens'} className="screen-share-grid" onKeyDown={onListKeyDown}>
              {sources.length > 0 ? sources.map((source) => option(source, 'card')) : emptyState}
            </div>
          )}
        </div>

        {picker.audioRequested && (
          <div className="screen-share-audio mt-3" data-testid="screen-share-audio">
            {audioAvailable ? (
              <label className="flex w-full cursor-pointer items-center justify-between gap-3">
                <span className="flex min-w-0 items-center gap-2.5 text-sm text-white">
                  <Volume2 className="h-4 w-4 shrink-0 text-vast-soft" aria-hidden="true" />
                  <span className="min-w-0">
                    <span className="block">{audioLabel}</span>
                    {kind !== 'tab' && <span className="block text-xs text-vast-soft">Includes every sound playing on this computer.</span>}
                  </span>
                </span>
                <input
                  type="checkbox"
                  role="switch"
                  className="settings-switch"
                  checked={audioByKind[kind]}
                  onChange={(event) => {
                    const checked = event.target.checked
                    setAudioByKind((current) => ({ ...current, [kind]: checked }))
                  }}
                  data-testid="screen-share-audio-switch"
                />
              </label>
            ) : (
              <span className="flex items-center gap-2.5 text-xs text-vast-soft">
                <VolumeX className="h-4 w-4 shrink-0" aria-hidden="true" />
                {kind === 'tab'
                  ? 'Audio is not available for this tab.'
                  : sources.some((source) => source.systemPicker)
                    ? 'Audio is not shared from your desktop\'s sharing dialog. To include sound, share a tab.'
                    : picker.systemAudioUnavailableReason ?? 'Audio is not available for this source.'}
              </span>
            )}
          </div>
        )}

        <div className="mt-5 flex flex-wrap items-center justify-end gap-3">
          <div className="flex gap-2">
            <button type="button" onClick={() => onResolve(cancelId)} className="vast-button vast-button--secondary vast-button--sm">Cancel</button>
            <button
              type="button"
              disabled={!selected}
              onClick={() => share()}
              className="vast-button vast-button--primary vast-button--sm disabled:opacity-50"
              data-testid="screen-share-confirm"
            >
              {includeAudio && selected ? 'Share with audio' : 'Share'}
            </button>
          </div>
        </div>
      </div>
    </ModalShell>
  )
}
