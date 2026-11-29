/** A tab's extent along the strip's axis, in the strip's content coordinates. */
export interface TabDropItem {
  id: string
  pinned: boolean
  start: number
  end: number
}

export interface TabDropSlot {
  targetId: string
  placement: 'before' | 'after'
  /** Gap index within the dragged tab's section (0 = before its first tab). */
  index: number
  /** Where the insertion line sits: the middle of the gap between two tabs. */
  at: number
}

/** Half the 4px gap tabs keep between them, used at the ends of a section. */
const EDGE_OFFSET = 2

/**
 * The gap a dragged tab would land in. Tabs always go between tabs, never
 * onto one: the pointer picks the nearer side of the tab under it. A tab stays
 * in its own pinned or unpinned section, and a gap next to the dragged tab
 * (which would not move it) gives null.
 */
export function resolveTabDropSlot(items: readonly TabDropItem[], draggedId: string, pointer: number): TabDropSlot | null {
  const dragged = items.find((item) => item.id === draggedId)
  if (!dragged || !Number.isFinite(pointer)) return null
  const section = items.filter((item) => item.pinned === dragged.pinned)
  let index = section.findIndex((item) => pointer < (item.start + item.end) / 2)
  if (index < 0) index = section.length
  const from = section.indexOf(dragged)
  if (index === from || index === from + 1) return null
  const previous = section[index - 1]
  const next = section[index]
  if (next) {
    return { targetId: next.id, placement: 'before', index, at: previous ? (previous.end + next.start) / 2 : next.start - EDGE_OFFSET }
  }
  return { targetId: previous.id, placement: 'after', index, at: previous.end + EDGE_OFFSET }
}
