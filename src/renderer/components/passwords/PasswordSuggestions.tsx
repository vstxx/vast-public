import { KeyRound, Settings2, Sparkles, UserRound } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { INTERNAL_PASSWORDS_URL } from '../../../shared/constants'
import type { PasswordSuggestionsPayload } from '../../../shared/passwords/types'
import { useBrowserRuntime } from '../../app/browser-runtime'

const HIDE_AFTER_BLUR_MS = 180
const MIN_WIDTH = 280

interface Placement {
  left: number
  top: number
  width: number
  above: boolean
}

function webviewFor(webContentsId: number): Electron.WebviewTag | undefined {
  for (const view of document.querySelectorAll<Electron.WebviewTag>('webview.browser-webview')) {
    try {
      if (view.getWebContentsId() === webContentsId) return view
    } catch {
      // Not attached yet.
    }
  }
  return undefined
}

function placementFor(payload: PasswordSuggestionsPayload, rows: number): Placement | undefined {
  const view = webviewFor(payload.webContentsId)
  if (!view || document.fullscreenElement) return undefined
  const frame = view.getBoundingClientRect()
  if (frame.width === 0 || frame.height === 0) return undefined
  let zoom = 1
  try {
    zoom = view.getZoomFactor() || 1
  } catch {
    zoom = 1
  }
  const field = {
    left: frame.left + payload.rect.x * zoom,
    top: frame.top + payload.rect.y * zoom,
    width: payload.rect.width * zoom,
    bottom: frame.top + (payload.rect.y + payload.rect.height) * zoom
  }
  if (field.bottom < frame.top || field.top > frame.bottom) return undefined
  const width = Math.min(Math.max(field.width, MIN_WIDTH), window.innerWidth - 16)
  const height = rows * 48 + 52
  const above = field.bottom + height + 8 > window.innerHeight && field.top - height - 8 > 0
  return {
    left: Math.min(Math.max(8, field.left), window.innerWidth - width - 8),
    top: above ? field.top - height - 4 : field.bottom + 4,
    width,
    above
  }
}

/**
 * Chrome's password dropdown: saved accounts (or a suggested strong
 * password) under the focused login field. Drawn by the browser, so the
 * page cannot read or restyle it.
 */
export function PasswordSuggestions(): JSX.Element | null {
  const runtime = useBrowserRuntime()
  const [payload, setPayload] = useState<PasswordSuggestionsPayload | null>(null)
  const [highlighted, setHighlighted] = useState(-1)
  const hideTimer = useRef<number | undefined>(undefined)
  const pointerInside = useRef(false)

  const items = useMemo(() => {
    if (!payload) return []
    if (payload.generated) return [{ id: 'generated', label: 'Use suggested password', detail: payload.generated }]
    return payload.suggestions.map((suggestion) => ({ id: suggestion.id, label: suggestion.username || '(no username)', detail: suggestion.fromOrigin ? `From ${suggestion.fromOrigin}` : '••••••••' }))
  }, [payload])

  const close = useCallback((target?: PasswordSuggestionsPayload | null) => {
    const current = target ?? payload
    setPayload(null)
    setHighlighted(-1)
    if (current) void window.vast.passwords.setPopupState(current.webContentsId, false, false)
  }, [payload])

  const accept = useCallback((index: number) => {
    const item = items[index]
    if (!payload || !item) return
    const session = payload.sessionId
    close(payload)
    void window.vast.passwords.accept(session, item.id)
  }, [close, items, payload])

  useEffect(() => window.vast.passwords.onSuggestions((next) => {
    if (hideTimer.current !== undefined) window.clearTimeout(hideTimer.current)
    setPayload(next)
    setHighlighted(-1)
    void window.vast.passwords.setPopupState(next.webContentsId, true, false)
  }), [])

  useEffect(() => window.vast.passwords.onHideSuggestions(({ webContentsId }) => {
    if (hideTimer.current !== undefined) window.clearTimeout(hideTimer.current)
    // The page loses focus when the dropdown itself is clicked; wait for that click.
    hideTimer.current = window.setTimeout(() => {
      if (pointerInside.current) return
      setPayload((current) => {
        if (current?.webContentsId !== webContentsId) return current
        void window.vast.passwords.setPopupState(webContentsId, false, false)
        return null
      })
      setHighlighted(-1)
    }, HIDE_AFTER_BLUR_MS)
  }), [])

  useEffect(() => window.vast.passwords.onPopupKey(({ webContentsId, key }) => {
    if (!payload || payload.webContentsId !== webContentsId) return
    if (key === 'Escape') {
      close()
      return
    }
    if (key === 'Enter') {
      if (highlighted >= 0) accept(highlighted)
      return
    }
    const step = key === 'ArrowDown' ? 1 : -1
    const next = highlighted < 0 ? (step > 0 ? 0 : items.length - 1) : (highlighted + step + items.length) % items.length
    setHighlighted(next)
    void window.vast.passwords.setPopupState(webContentsId, true, next >= 0)
  }), [accept, close, highlighted, items.length, payload])

  // Switching tabs, resizing or leaving the page closes the list.
  useEffect(() => {
    if (!payload) return
    const onResize = (): void => close()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [close, payload])

  if (!payload || items.length === 0) return null
  const placement = placementFor(payload, items.length)
  if (!placement) return null

  return (
    <div
      role="listbox"
      aria-label={payload.generated ? 'Suggested password' : `Saved passwords for ${payload.host}`}
      className="password-suggestions vast-menu-surface"
      style={{ left: placement.left, top: placement.top, width: placement.width }}
      data-testid="password-suggestions"
      onPointerEnter={() => { pointerInside.current = true }}
      onPointerLeave={() => { pointerInside.current = false }}
      onPointerDown={(event) => event.preventDefault()}
    >
      {items.map((item, index) => (
        <button
          key={item.id}
          type="button"
          role="option"
          aria-selected={index === highlighted}
          className={`password-suggestions__item vast-menu-row ${index === highlighted ? 'is-highlighted' : ''}`}
          onMouseEnter={() => setHighlighted(index)}
          onClick={() => accept(index)}
          data-testid="password-suggestion"
        >
          <span className="password-suggestions__icon" aria-hidden="true">
            {payload.generated ? <Sparkles className="h-4 w-4" /> : <UserRound className="h-4 w-4" />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{item.label}</span>
            <span className={`block truncate text-xs text-vast-soft ${payload.generated ? 'font-mono' : ''}`}>{item.detail}</span>
          </span>
        </button>
      ))}
      {payload.generated && (
        <div className="password-suggestions__note">Vast will save this password for {payload.host}.</div>
      )}
      <button
        type="button"
        className="password-suggestions__footer"
        onClick={() => {
          close()
          runtime.openUrlInNewTab(INTERNAL_PASSWORDS_URL)
        }}
      >
        {payload.generated ? <KeyRound className="h-3.5 w-3.5" aria-hidden="true" /> : <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />}
        Manage passwords
      </button>
    </div>
  )
}
