import { useEffect, useState } from 'react'
import type { ExclusiveAccessNotice } from '../../../shared/types'
import { useTopLayer } from '../../lib/top-layer'

const SHOW_MS = 3_500

function EscKey(): JSX.Element {
  return <kbd className="exclusive-access-bubble__key">Esc</kbd>
}

function message(notice: ExclusiveAccessNotice): JSX.Element {
  if (notice.kind === 'pointer-lock') return <>Press <EscKey /> to show your cursor</>
  if (notice.kind === 'keyboard-lock') return <>Press and hold <EscKey /> to exit full screen</>
  return <>Press <EscKey /> to exit full screen</>
}

/**
 * Chrome's exclusive-access bubble. Whenever a tab takes over the screen,
 * the keyboard or the mouse, it says how to get control back, and names the
 * site so a page cannot pass itself off as the browser or the system.
 */
export function ExclusiveAccessBubble(): JSX.Element | null {
  const [notice, setNotice] = useState<(ExclusiveAccessNotice & { shownAt: number; top: number; left: number }) | null>(null)
  const [visible, setVisible] = useState(false)
  // Shown over a full-screen tab, which sits in the top layer.
  const topLayerRef = useTopLayer<HTMLDivElement>()

  useEffect(() => window.vast.browser.onExclusiveAccess((next) => {
    // Centred over the page, just below the browser chrome (the whole
    // screen in full screen), as in Chrome.
    const stage = document.querySelector('[data-testid="browser-stage"]')?.getBoundingClientRect()
    const top = Math.max(0, stage?.top ?? 0) + 20
    const left = stage && stage.width > 0 ? stage.left + stage.width / 2 : window.innerWidth / 2
    setNotice({ ...next, shownAt: Date.now(), top, left })
    setVisible(true)
  }), [])

  useEffect(() => {
    if (!notice) return
    const hide = window.setTimeout(() => setVisible(false), SHOW_MS)
    const unmount = window.setTimeout(() => setNotice((current) => current === notice ? null : current), SHOW_MS + 400)
    return () => {
      window.clearTimeout(hide)
      window.clearTimeout(unmount)
    }
  }, [notice])

  if (!notice) return null
  return (
    <div
      ref={topLayerRef}
      role="status"
      aria-live="polite"
      className={`exclusive-access-bubble ${visible ? 'is-visible' : ''}`}
      data-testid="exclusive-access-bubble"
      data-kind={notice.kind}
      style={{ top: notice.top, left: notice.left }}
    >
      {notice.origin && <span className="exclusive-access-bubble__origin">{notice.origin}</span>}
      <span>{message(notice)}</span>
    </div>
  )
}
