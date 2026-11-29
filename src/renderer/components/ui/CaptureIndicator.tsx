import { Camera, Mic, MonitorUp } from 'lucide-react'
import type { MouseEvent } from 'react'
import type { Tab } from '../../../shared/types'

export function captureLabel(capture: NonNullable<Tab['capture']>): string {
  if (capture.unknown) return 'Using your camera or microphone'
  const parts = [capture.camera && 'camera', capture.microphone && 'microphone', capture.screen && 'screen'].filter(Boolean) as string[]
  if (parts.length === 0) return 'Using your camera or microphone'
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]
  return capture.screen && parts.length === 1 ? 'Sharing your screen' : `Using your ${list}`
}

/**
 * Red, always-visible capture mark for a tab: the browser's own indicator,
 * which a page cannot hide while it holds a capture. Clicking it stops every
 * capture of that page.
 */
export function CaptureIndicator({ capture, compact = false }: { capture: Tab['capture']; compact?: boolean }): JSX.Element | null {
  if (!capture) return null
  const Icon = capture.screen && !capture.camera ? MonitorUp : capture.camera || capture.unknown ? Camera : Mic
  const label = captureLabel(capture)
  const stop = (event: MouseEvent): void => {
    event.preventDefault()
    event.stopPropagation()
    void window.vast.browser.stopCapture(capture.webContentsId)
  }
  // A span: tab rows are buttons themselves. The address-bar chip carries the
  // keyboard-reachable Stop.
  return (
    <span
      role="img"
      title={`${label}. Click to stop.`}
      aria-label={label}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={stop}
      className={`grid shrink-0 cursor-pointer place-items-center rounded-control text-red-300 transition hover:bg-red-500/15 ${compact ? 'h-4 w-4' : 'h-5 w-5'}`}
    >
      <Icon className={compact ? 'h-3 w-3' : 'h-3.5 w-3.5'} aria-hidden="true" />
    </span>
  )
}

/** Address-bar chip with an explicit Stop, as in Chrome's omnibox. */
export function CaptureChip({ capture }: { capture: Tab['capture'] }): JSX.Element | null {
  if (!capture) return null
  const Icon = capture.screen && !capture.camera ? MonitorUp : capture.camera || capture.unknown ? Camera : Mic
  return (
    <span className="flex shrink-0 items-center gap-1 rounded-control bg-red-500/12 pl-1.5 text-[12px] text-red-200" title={captureLabel(capture)}>
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
      <button
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => void window.vast.browser.stopCapture(capture.webContentsId)}
        className="rounded-control px-1.5 py-0.5 font-medium transition hover:bg-red-500/20"
      >
        Stop
      </button>
    </span>
  )
}
