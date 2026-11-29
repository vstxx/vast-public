import { useCallback, useRef } from 'react'

/**
 * Keeps an element in the browser's top layer (as a manual popover).
 *
 * While a tab is in HTML full screen its <webview> is the document's
 * fullscreen element, which lives in the top layer above every z-index. UI
 * that must stay visible then (a site's permission request, the "Press Esc"
 * bubble) has to join the top layer itself. Elements entering the top layer
 * later stack above earlier ones, so the element is raised again whenever
 * full screen changes.
 */
export function useTopLayer<T extends HTMLElement>(): (element: T | null) => void {
  const cleanupRef = useRef<(() => void) | null>(null)
  return useCallback((element: T | null) => {
    cleanupRef.current?.()
    cleanupRef.current = null
    if (!element || typeof element.showPopover !== 'function') return
    element.setAttribute('popover', 'manual')
    const raise = (): void => {
      try {
        if (element.matches(':popover-open')) element.hidePopover()
        element.showPopover()
      } catch {
        // Disconnected while raising; nothing to show.
      }
    }
    raise()
    document.addEventListener('fullscreenchange', raise)
    cleanupRef.current = () => {
      document.removeEventListener('fullscreenchange', raise)
      try {
        if (element.matches(':popover-open')) element.hidePopover()
      } catch {
        // Already gone.
      }
    }
  }, [])
}

/**
 * Keeps a <dialog> open as a modal in the top layer.
 *
 * A full-screen element is modal: the rest of the document is inert, so a
 * popover above it can be seen but not clicked or focused. A dialog opened
 * with showModal() after it becomes the topmost modal and stays interactive.
 * It is reopened when full screen changes so it stays on top.
 */
export function useModalTopLayer(): (element: HTMLDialogElement | null) => void {
  const cleanupRef = useRef<(() => void) | null>(null)
  return useCallback((element: HTMLDialogElement | null) => {
    cleanupRef.current?.()
    cleanupRef.current = null
    if (!element || typeof element.showModal !== 'function') return
    const raise = (): void => {
      try {
        if (element.open) element.close()
        if (element.hasAttribute(RELEASED_ATTRIBUTE)) element.show()
        else element.showModal()
      } catch {
        // Disconnected while raising; nothing to show.
      }
    }
    // Escape is handled by the dialog's own content; never let the browser
    // close it underneath React.
    const keepOpen = (event: Event): void => event.preventDefault()
    element.addEventListener('cancel', keepOpen)
    raise()
    document.addEventListener('fullscreenchange', raise)
    cleanupRef.current = () => {
      document.removeEventListener('fullscreenchange', raise)
      element.removeEventListener('cancel', keepOpen)
      try {
        if (element.open) element.close()
      } catch {
        // Already gone.
      }
    }
  }, [])
}

const RELEASED_ATTRIBUTE = 'data-top-layer-released'

/**
 * Lets the page take input again while a modal top-layer dialog plays its
 * exit. A modal dialog keeps the rest of the document inert until it closes,
 * so a click right after answering a prompt would otherwise be swallowed for
 * the length of the fade. The dialog stays open, non-modal and click-through,
 * only to finish that fade.
 */
export function releaseModalTopLayer(element: HTMLDialogElement): void {
  if (element.hasAttribute(RELEASED_ATTRIBUTE)) return
  element.setAttribute(RELEASED_ATTRIBUTE, '')
  element.style.pointerEvents = 'none'
  try {
    if (element.open) element.close()
    element.show()
  } catch {
    // Disconnected; nothing left to release.
  }
}
