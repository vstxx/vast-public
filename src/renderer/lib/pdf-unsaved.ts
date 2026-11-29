// PDF tabs whose form fields were filled in and not saved. Closing one asks
// first, as Chrome's PDF viewer does ("Leave site?").

import type { ID } from '../../shared/types'

const unsaved = new Set<ID>()

export function setPdfTabUnsaved(tabId: ID, value: boolean): void {
  if (value) unsaved.add(tabId)
  else unsaved.delete(tabId)
}

export function isPdfTabUnsaved(tabId: ID): boolean {
  return unsaved.has(tabId)
}
