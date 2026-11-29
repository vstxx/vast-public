import { useCallback, useEffect, useRef, type DragEvent, type RefObject } from 'react'
import { useBrowserStore } from '../store/browser-store'
import { abandonTabDrag, activeTabDragId, isTabDragActive, recordTabDrop } from './tab-drag-session'
import { resolveTabDropSlot, type TabDropItem, type TabDropSlot } from './tab-drop-slot'

type Axis = 'x' | 'y'

interface MeasuredTab extends TabDropItem {
  /** Where the tab's visible surface starts across the axis, and how big it is. */
  crossStart: number
  crossSize: number
}

const INDICATOR_THICKNESS = 2
// Longer than the line's fade-out (index.css), so it never jumps while visible.
const PARK_DELAY_MS = 150

// Content coordinates: relative to the container's padding box, scrolled
// content included, so they stay valid while the strip or the page scrolls.
function containerOrigin(container: HTMLElement, axis: Axis): { main: number; cross: number } {
  const box = container.getBoundingClientRect()
  const left = box.left + container.clientLeft - container.scrollLeft
  const top = box.top + container.clientTop - container.scrollTop
  return axis === 'x' ? { main: left, cross: top } : { main: top, cross: left }
}

function measureTabs(container: HTMLElement, axis: Axis): MeasuredTab[] {
  const origin = containerOrigin(container, axis)
  const tabs: MeasuredTab[] = []
  for (const element of container.querySelectorAll<HTMLElement>('[data-tab-motion-id]')) {
    const id = element.dataset.tabMotionId
    if (!id) continue
    const rect = element.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) continue
    const surface = (element.querySelector<HTMLElement>('[data-tab-surface]') ?? element).getBoundingClientRect()
    tabs.push({
      id,
      pinned: element.dataset.tabPinned === 'true',
      start: (axis === 'x' ? rect.left : rect.top) - origin.main,
      end: (axis === 'x' ? rect.right : rect.bottom) - origin.main,
      crossStart: (axis === 'x' ? surface.top : surface.left) - origin.cross,
      crossSize: axis === 'x' ? surface.height : surface.width
    })
  }
  return tabs
}

/**
 * Reordering for a tab strip. While a tab is dragged over the strip, a single
 * insertion line shows the gap it will land in, and dropping puts the tab in
 * that gap. Tabs are measured once per pass over the strip and the line moves
 * with a transform, so a drag never re-renders a tab.
 */
export function useTabReorderDrop<T extends HTMLElement>(containerRef: RefObject<T | null>, axis: Axis): {
  indicatorRef: RefObject<HTMLDivElement | null>
  onDragOver: (event: DragEvent<T>) => void
  onDragLeave: (event: DragEvent<T>) => void
  onDrop: (event: DragEvent<T>) => void
} {
  const indicatorRef = useRef<HTMLDivElement | null>(null)
  const measuredRef = useRef<MeasuredTab[] | null>(null)
  const slotKeyRef = useRef<string | null>(null)
  const frameRef = useRef<number | undefined>(undefined)
  const parkTimerRef = useRef<number | undefined>(undefined)

  // A hidden line still counts toward the strip's scrollable size, so once it
  // has faded it goes back to the start. Left at an old gap past the last tab,
  // it would let the strip scroll into empty space after a tab closes.
  const conceal = useCallback((): void => {
    const indicator = indicatorRef.current
    slotKeyRef.current = null
    if (!indicator?.hasAttribute('data-visible')) return
    indicator.removeAttribute('data-visible')
    window.clearTimeout(parkTimerRef.current)
    parkTimerRef.current = window.setTimeout(() => {
      parkTimerRef.current = undefined
      if (!indicator.hasAttribute('data-visible')) indicator.style.transform = ''
    }, PARK_DELAY_MS)
  }, [])

  const hide = useCallback((): void => {
    measuredRef.current = null
    if (frameRef.current !== undefined) cancelAnimationFrame(frameRef.current)
    frameRef.current = undefined
    conceal()
  }, [conceal])

  const slotAt = useCallback((event: DragEvent<T>, draggedId: string): { slot: TabDropSlot; tabs: MeasuredTab[] } | null => {
    const container = containerRef.current
    if (!container) return null
    const tabs = measuredRef.current ?? (measuredRef.current = measureTabs(container, axis))
    const origin = containerOrigin(container, axis)
    const pointer = (axis === 'x' ? event.clientX : event.clientY) - origin.main
    const slot = resolveTabDropSlot(tabs, draggedId, pointer)
    return slot ? { slot, tabs } : null
  }, [axis, containerRef])

  const showSlot = useCallback((slot: TabDropSlot, tabs: MeasuredTab[]): void => {
    const indicator = indicatorRef.current
    const container = containerRef.current
    if (!indicator || !container) return
    const key = `${slot.targetId}:${slot.placement}`
    if (slotKeyRef.current === key) return
    slotKeyRef.current = key
    const neighbour = tabs.find((tab) => tab.id === slot.targetId)
    if (!neighbour) return
    const extent = axis === 'x' ? container.scrollWidth : container.scrollHeight
    const main = Math.min(Math.max(0, slot.at - INDICATOR_THICKNESS / 2), Math.max(0, extent - INDICATOR_THICKNESS))
    const appearing = !indicator.hasAttribute('data-visible')
    // A line that appears fades in at its gap; only a visible line glides.
    if (appearing) indicator.style.transitionProperty = 'opacity'
    indicator.style.transform = axis === 'x'
      ? `translate3d(${main}px, ${neighbour.crossStart}px, 0)`
      : `translate3d(${neighbour.crossStart}px, ${main}px, 0)`
    if (axis === 'x') indicator.style.height = `${neighbour.crossSize}px`
    else indicator.style.width = `${neighbour.crossSize}px`
    indicator.setAttribute('data-visible', '')
    if (appearing) {
      if (frameRef.current !== undefined) cancelAnimationFrame(frameRef.current)
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = undefined
        indicator.style.transitionProperty = ''
      })
    }
  }, [axis, containerRef])

  const onDragOver = useCallback((event: DragEvent<T>): void => {
    const draggedId = activeTabDragId()
    if (!draggedId) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    const result = slotAt(event, draggedId)
    if (!result) {
      conceal()
      return
    }
    showSlot(result.slot, result.tabs)
  }, [showSlot, slotAt])

  const onDragLeave = useCallback((event: DragEvent<T>): void => {
    if (!activeTabDragId()) return
    const next = event.relatedTarget
    if (next instanceof Node && containerRef.current?.contains(next)) return
    hide()
  }, [containerRef, hide])

  const onDrop = useCallback((event: DragEvent<T>): void => {
    const draggedId = activeTabDragId()
    if (!draggedId) return
    event.preventDefault()
    const result = slotAt(event, draggedId)
    hide()
    // Any drop on the strip counts as handled, so it never tears the tab out.
    recordTabDrop(draggedId)
    if (result) useBrowserStore.getState().moveTab(draggedId, result.slot.targetId, result.slot.placement)
  }, [hide, slotAt])

  // A drag can end anywhere, including outside the window.
  useEffect(() => {
    const onDragEnd = (): void => {
      hide()
      // The source tab's own dragend has run by now; one left over means the
      // tab was removed mid-drag.
      if (isTabDragActive()) abandonTabDrag()
    }
    document.addEventListener('dragend', onDragEnd)
    document.addEventListener('drop', hide)
    return () => {
      document.removeEventListener('dragend', onDragEnd)
      document.removeEventListener('drop', hide)
      hide()
      window.clearTimeout(parkTimerRef.current)
    }
  }, [hide])

  return { indicatorRef, onDragOver, onDragLeave, onDrop }
}
