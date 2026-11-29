const DRAGGING_ATTRIBUTE = 'data-tab-dragging'

let activeDrag: { tabId: string; droppedOnTab: boolean; element?: HTMLElement; frame?: number } | undefined

function releaseDraggedElement(): void {
  if (!activeDrag) return
  if (activeDrag.frame !== undefined) cancelAnimationFrame(activeDrag.frame)
  activeDrag.element?.removeAttribute(DRAGGING_ATTRIBUTE)
}

/**
 * Starts a tab drag. The source tab dims one frame later, after Chromium has
 * taken the drag image, so the image under the pointer stays fully opaque.
 */
export function beginTabDrag(tabId: string, dataTransfer: DataTransfer, element?: HTMLElement): void {
  releaseDraggedElement()
  activeDrag = { tabId, droppedOnTab: false, element }
  dataTransfer.effectAllowed = 'move'
  dataTransfer.setData('text/plain', tabId)
  if (element && typeof requestAnimationFrame === 'function') {
    const drag = activeDrag
    drag.frame = requestAnimationFrame(() => {
      drag.frame = undefined
      if (activeDrag === drag) element.setAttribute(DRAGGING_ATTRIBUTE, '')
    })
  }
}

export function recordTabDrop(tabId: string): void {
  if (activeDrag?.tabId === tabId) activeDrag.droppedOnTab = true
}

export function consumeTabDrop(tabId: string): boolean {
  if (activeDrag?.tabId !== tabId) return false
  const droppedOnTab = activeDrag.droppedOnTab
  releaseDraggedElement()
  activeDrag = undefined
  return droppedOnTab
}

/** Clears a drag whose source tab disappeared before its dragend ran. */
export function abandonTabDrag(): void {
  releaseDraggedElement()
  activeDrag = undefined
}

/** True while one of Vast's own tabs is being dragged. */
export function isTabDragActive(): boolean {
  return activeDrag !== undefined
}

/** The tab being dragged. dragover cannot read DataTransfer, so strips ask here. */
export function activeTabDragId(): string | undefined {
  return activeDrag?.tabId
}

/** Files or a web link dragged in from the OS or a page (not a Vast tab). */
export function externalTabStripDrop(dataTransfer: DataTransfer): { files: File[] } | { url: string } | undefined {
  if (activeDrag) return undefined
  const types = Array.from(dataTransfer.types)
  if (types.includes('Files')) return { files: Array.from(dataTransfer.files) }
  if (!types.includes('text/uri-list')) return undefined
  const url = dataTransfer.getData('text/uri-list').split(/\r?\n/).find((line) => line.trim() && !line.startsWith('#'))?.trim()
  // Only web links; a dropped javascript: or data: URL never runs.
  return url && /^https?:\/\//i.test(url) ? { url } : undefined
}

export function dragCarriesExternalPayload(dataTransfer: DataTransfer): boolean {
  if (activeDrag) return false
  const types = Array.from(dataTransfer.types)
  return types.includes('Files') || types.includes('text/uri-list')
}
