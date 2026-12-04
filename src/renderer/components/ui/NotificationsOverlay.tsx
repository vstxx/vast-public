import { AlertTriangle, CheckCircle2, Info, LoaderCircle, MonitorUp, ShieldAlert, X } from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import type { UiNotificationPayload, UiPromptPayload } from '../../../shared/types'
import { formatBytes } from '../../lib/format'
import { PresenceContext, useListPresence, usePresence, useRetained } from '../../lib/motion'
import { useBrowserStore } from '../../store/browser-store'
import { ModalShell } from './ModalShell'
import { NotificationCard } from './NotificationCard'

const ScreenSharePickerDialog = lazy(() => import('./ScreenSharePicker').then(({ ScreenSharePickerDialog }) => ({ default: ScreenSharePickerDialog })))

type ToastItem = UiNotificationPayload & { createdAt: number }
type DownloadItem = ReturnType<typeof useBrowserStore.getState>['downloads'][number]
type StackItem = { type: 'download'; download: DownloadItem } | { type: 'toast'; toast: ToastItem }

const stackKey = (entry: StackItem): string => entry.type === 'download' ? `download-${entry.download.id}` : entry.toast.id
// Warnings and errors (security, failed updates) show at once; only their exit animates.
const appearsImmediately = (entry: StackItem): boolean => entry.type === 'toast' && (entry.toast.tone === 'error' || entry.toast.tone === 'warning')

// The tone is carried by the icon alone; every notification shares one surface.
function toneIcon(tone: UiNotificationPayload['tone']): JSX.Element {
  if (tone === 'success') return <CheckCircle2 className="h-4 w-4 text-emerald-300" />
  if (tone === 'warning') return <AlertTriangle className="h-4 w-4 text-amber-300" />
  if (tone === 'error') return <ShieldAlert className="h-4 w-4 text-rose-300" />
  return <Info className="h-4 w-4 text-vast-soft" />
}

function promptActionStyles(tone: NonNullable<UiPromptPayload['actions'][number]['tone']> | undefined): string {
  if (tone === 'primary') return 'vast-button vast-button--primary vast-button--sm'
  // Success keeps its semantic green fill; the control system has no success variant.
  if (tone === 'success') return 'vast-button vast-button--sm border border-transparent bg-emerald-300 text-black hover:bg-emerald-200'
  if (tone === 'danger') return 'vast-button vast-button--danger vast-button--sm'
  return 'vast-button vast-button--secondary vast-button--sm'
}

export function NotificationsOverlay({
  toasts,
  onDismiss
}: {
  toasts: ToastItem[]
  onDismiss: (id: string) => void
}): JSX.Element | null {
  // Subscribed here, not in App: download progress events would otherwise
  // re-render the whole browser chrome several times a second.
  const downloads = useBrowserStore((state) => state.downloads)
  // Progress cards the user clicked away; the download keeps running in the Downloads panel.
  const [hiddenDownloads, setHiddenDownloads] = useState<ReadonlySet<string>>(() => new Set())
  const onHideDownload = (id: string): void => setHiddenDownloads((current) => new Set(current).add(id))
  const activeDownloads = downloads
    .filter((item) => item.state === 'progressing' && !hiddenDownloads.has(item.id))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 4)

  const stack: StackItem[] = [
    ...activeDownloads.map((download): StackItem => ({ type: 'download', download })),
    ...toasts.map((toast): StackItem => ({ type: 'toast', toast }))
  ]
  const { entries, ref } = useListPresence(stack, stackKey, 'toast', appearsImmediately)

  if (entries.length === 0) return null

  return (
    <div className="vast-notification-stack pointer-events-none fixed right-5 top-5 z-65 flex flex-col gap-2" aria-live="polite">
      {entries.map(({ key, item: entry }) => {
        if (entry.type === 'toast') {
          const toast = entry.toast
          return (
            <NotificationCard
              key={key}
              ref={ref(key)}
              onClick={(event) => {
                // A click anywhere on the card dismisses it, unless the user is selecting its text.
                const selection = window.getSelection()
                if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)) return
                if ((event.target as HTMLElement).closest('[data-notification-action]')) return
                onDismiss(toast.id)
              }}
              className={`vast-toast vast-toast--${toast.tone} vast-float pointer-events-auto no-drag cursor-pointer overflow-hidden border border-white/10`}
            >
              <div className="flex items-start gap-2.5">
                <div className="vast-notification-icon">{toneIcon(toast.tone)}</div>
                <div className="min-w-0 flex-1">
                  <div className="vast-notification-title">{toast.title}</div>
                  {toast.message && <div className="vast-notification-message line-clamp-2">{toast.message}</div>}
                  {toast.detail && (toast.tone === 'error' || toast.tone === 'warning') && (
                    <div className="vast-notification-detail line-clamp-3">{toast.detail}</div>
                  )}
                </div>
                {toast.actions && toast.actions.length > 0 && (
                  <div className="flex shrink-0 items-center gap-1.5 self-center">
                    {toast.actions.map((action) => (
                      <button
                        key={action.label}
                        type="button"
                        data-notification-action
                        className="vast-button vast-button--selected vast-button--xs px-2.5 py-1 text-xs"
                        onClick={() => { action.action(); onDismiss(toast.id) }}
                      >
                        {action.label}
                      </button>
                    ))}
                  </div>
                )}
                <button
                  type="button"
                  aria-label="Dismiss notification"
                  onClick={(event) => { event.stopPropagation(); onDismiss(toast.id) }}
                  className="vast-notification-close vast-icon-button vast-icon-button--quiet grid h-5 w-5 shrink-0 place-items-center rounded-control"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            </NotificationCard>
          )
        }
        const item = entry.download
        const progress = item.totalBytes > 0 ? Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100)) : undefined
        return (
          <NotificationCard
            key={key}
            ref={ref(key)}
            onClick={() => onHideDownload(item.id)}
            title={`${formatBytes(item.receivedBytes)}${item.totalBytes > 0 ? ` of ${formatBytes(item.totalBytes)}` : ' received'}`}
            className="download-progress-toast vast-float pointer-events-auto no-drag cursor-pointer overflow-hidden border border-white/10"
          >
            <div className="flex items-center gap-2.5">
              <div className="vast-notification-icon text-vast-soft">
                <LoaderCircle className="h-4 w-4 animate-spin" />
              </div>
              <div className="min-w-0 flex-1 truncate text-[13px] leading-5">
                <span className="font-semibold text-white">Downloading</span>
                <span className="text-vast-soft"> {item.filename}</span>
              </div>
              <div className="shrink-0 text-xs tabular-nums text-vast-soft">
                {progress !== undefined ? `${progress}%` : formatBytes(item.receivedBytes)}
              </div>
            </div>
            <div className="ml-[26px] mt-1.5 h-[3px] overflow-hidden rounded-control bg-white/8">
              <div
                className="h-full origin-left rounded-control bg-white/[0.55] transition-transform duration-300 ease-out"
                style={{ transform: `scaleX(${(progress ?? 18) / 100})` }}
              />
            </div>
          </NotificationCard>
        )
      })}
    </div>
  )
}

export function ActionPromptModal({
  prompt,
  onResolve
}: {
  prompt: UiPromptPayload | null
  onResolve: (actionId: string, value?: string) => void
}): JSX.Element | null {
  // A resolved prompt animates out with its last content while the next
  // decision (or none) is already in effect.
  const presence = usePresence(Boolean(prompt))
  const shownPrompt = useRetained(prompt, presence.mounted)
  if (!presence.mounted || !shownPrompt) return null
  return (
    <PresenceContext.Provider value={presence}>
      {shownPrompt.screenShare
        ? <Suspense fallback={null}>
            <ScreenSharePickerDialog key={shownPrompt.id} prompt={shownPrompt} onResolve={(actionId) => { if (prompt) onResolve(actionId) }} />
          </Suspense>
        : <ActionPromptDialog key={shownPrompt.id} prompt={shownPrompt} onResolve={(actionId, value) => { if (prompt) onResolve(actionId, value) }} />}
    </PresenceContext.Provider>
  )
}

function ActionPromptDialog({ prompt, onResolve }: { prompt: UiPromptPayload; onResolve: (actionId: string, value?: string) => void }): JSX.Element {
  const closeAction = prompt.actions[prompt.actions.length - 1]?.id
  const primaryAction = prompt.actions[0]?.id
  const [inputValue, setInputValue] = useState(prompt.input?.defaultValue ?? '')
  // Only warnings carry an icon, next to the title; a question needs none.
  const toneIconElement =
    prompt.tone === 'danger'
      ? <ShieldAlert className="h-[18px] w-[18px] shrink-0 text-rose-300" aria-hidden="true" />
      : prompt.tone === 'warning'
        ? <AlertTriangle className="h-[18px] w-[18px] shrink-0 text-amber-300" aria-hidden="true" />
        : null

  return (
    <ModalShell
      onClose={() => closeAction && onResolve(closeAction)}
      width={prompt.choices?.length && prompt.choiceStyle !== 'list' ? 'max-w-4xl' : 'max-w-lg'}
      overlayClassName="vast-action-prompt-overlay"
      dismissOnBackdrop={!prompt.requiresExplicitAction}
      dismissOnEscape={!prompt.requiresExplicitAction}
      ariaLabel={prompt.title}
      topLayer
    >
      <div className="p-5">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-lg font-semibold tracking-tight text-white">{toneIconElement}{prompt.title}</div>
          <div className="mt-2 whitespace-pre-line text-sm leading-6 text-white/90">{prompt.message}</div>
          {prompt.detail && <div className="mt-2 whitespace-pre-wrap text-sm leading-6 text-vast-soft">{prompt.detail}</div>}
          {prompt.input && (
            <input
              autoFocus
              aria-label={prompt.input.label ?? prompt.title}
              value={inputValue}
              maxLength={prompt.input.maxLength}
              onChange={(event) => setInputValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && primaryAction) {
                  event.preventDefault()
                  onResolve(primaryAction, inputValue)
                }
              }}
              className="mt-4 h-11 w-full rounded-card border border-white/10 bg-black/25 px-4 text-sm font-medium text-white outline-hidden transition focus:border-vast-cyan/40 focus:bg-black/35"
            />
          )}
        </div>

        {prompt.choiceStyle === 'list' && prompt.choices && prompt.choices.length > 0 && (
          <div role="listbox" aria-label={prompt.title} className="prompt-choice-list vast-menu-surface mt-4 max-h-[46vh] overflow-y-auto border border-white/10 bg-black/20" data-testid="prompt-choice-list">
            {prompt.choices.map((choice) => (
              <button
                key={choice.id}
                type="button"
                role="option"
                aria-selected={false}
                onClick={() => onResolve(choice.id)}
                className="vast-menu-row flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm text-white transition hover:bg-white/8 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-vast-cyan/70"
              >
                <span className="min-w-0 truncate font-medium">{choice.label}</span>
                {choice.detail && <span className="shrink-0 truncate text-xs text-vast-soft">{choice.detail}</span>}
              </button>
            ))}
          </div>
        )}

        {prompt.choiceStyle !== 'list' && prompt.choices && prompt.choices.length > 0 && (
          <div className="mt-5 grid max-h-[52vh] grid-cols-1 gap-3 overflow-y-auto pr-1 sm:grid-cols-2 lg:grid-cols-3" data-testid="prompt-choice-grid">
            {prompt.choices.map((choice) => (
              <div key={choice.id} className="overflow-hidden rounded-card border border-white/10 bg-black/25 transition hover:border-vast-cyan/35 hover:bg-white/4.5">
                <button
                  type="button"
                  onClick={() => onResolve(choice.id)}
                  className="block w-full text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-vast-cyan/70"
                  data-testid="prompt-choice"
                >
                  <div className="aspect-video w-full overflow-hidden bg-black/45">
                    {choice.thumbnailDataUrl ? (
                      <img src={choice.thumbnailDataUrl} alt="" className="h-full w-full object-cover" />
                    ) : (
                      <div className="grid h-full place-items-center"><MonitorUp className="h-8 w-8 text-white/25" /></div>
                    )}
                  </div>
                  <div className="px-3 py-2.5">
                    <div className="truncate text-sm font-semibold text-white">{choice.label}</div>
                    {choice.detail && <div className="mt-0.5 text-xs text-vast-soft">{choice.detail}</div>}
                  </div>
                </button>
                {choice.alternateAction && (
                  <button
                    type="button"
                    onClick={() => onResolve(choice.alternateAction!.id)}
                    className="vast-button vast-button--secondary vast-button--xs mx-3 mb-3 w-[calc(100%-1.5rem)] justify-center text-xs"
                  >
                    {choice.alternateAction.label}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        <div className="mt-6 flex flex-wrap justify-end gap-2">
          {prompt.actions.map((action) => (
            <button
              key={action.id}
              type="button"
              data-autofocus={prompt.tone === 'danger' && action.id === closeAction ? '' : undefined}
              onClick={() => onResolve(action.id, prompt.input && action.id === primaryAction ? inputValue : undefined)}
              className={promptActionStyles(action.tone)}
            >
              {action.label}
            </button>
          ))}
        </div>
      </div>
    </ModalShell>
  )
}
