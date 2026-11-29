import type { DragEvent } from 'react'
import { useBrowserRuntime } from '../app/browser-runtime'
import { dragCarriesExternalPayload, externalTabStripDrop } from './tab-drag-session'

/**
 * Drop handlers for a tab strip: local files and web links dropped on it open
 * in new tabs, as in Chrome. Vast's own tab drags are left to the tabs.
 */
export function useExternalTabDrop<T extends HTMLElement>(): { onDragOver: (event: DragEvent<T>) => void; onDrop: (event: DragEvent<T>) => void } {
  const runtime = useBrowserRuntime()
  return {
    onDragOver: (event) => {
      if (!dragCarriesExternalPayload(event.dataTransfer)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    },
    onDrop: (event) => {
      const payload = externalTabStripDrop(event.dataTransfer)
      if (!payload) return
      event.preventDefault()
      if ('files' in payload) runtime.openDroppedFiles(payload.files, false)
      else runtime.openUrlInNewTab(payload.url)
    }
  }
}
