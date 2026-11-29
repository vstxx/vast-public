import { BrowserWindow, dialog } from 'electron/main'
import { fail, type IpcHandle, type SenderWindowFor } from './registration'
import { localFileRoots, onLocalFileGrant, openLocalPath, type LocalFileOpenResult } from '../local-files'
import { pdfViewerUrlForResource, registerLocalPdfResource } from '../pdf-resources'
import type { LocalOpenTarget } from '../../shared/types'

const MAX_PATHS = 32

async function targetFor(ownerWebContentsId: number, result: LocalFileOpenResult): Promise<LocalOpenTarget> {
  if (result.kind === 'pdf') {
    // PDFs open in Vast's viewer, which reads the file through its own scoped resource.
    const resource = await registerLocalPdfResource(ownerWebContentsId, result.path)
    return { url: pdfViewerUrlForResource(resource), kind: 'pdf' }
  }
  return { url: result.url, kind: result.kind, token: result.token, rootFileUrl: result.rootFileUrl }
}

/** Resolves a target for the main process (OS launch, second instance). */
export async function localOpenTargetForPath(ownerWebContentsId: number, path: string, persistent = true): Promise<LocalOpenTarget> {
  return targetFor(ownerWebContentsId, await openLocalPath(path, { persistent }))
}

export function registerLocalFilesIpc(handle: IpcHandle, senderWindowFor: SenderWindowFor): void {
  // Grants are announced to every window so their omniboxes show file:// URLs.
  onLocalFileGrant((token, rootFileUrl) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('vast:files:root-granted', { token, rootFileUrl })
    }
  })

  handle('vast:files:roots', async () => ({ ok: true, roots: await localFileRoots() }))

  // Omnibox input, a drop on Vast's own chrome, or a bookmark to a file://
  // URL. The renderer is the browser UI; guests have no route to this.
  handle('vast:files:open', async (event, inputs: unknown, persistent: unknown) => {
    try {
      const owner = senderWindowFor(event)
      const list = Array.isArray(inputs) ? inputs : [inputs]
      if (list.length === 0 || list.length > MAX_PATHS || !list.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 32_768)) {
        throw new Error('Invalid local path.')
      }
      const targets: LocalOpenTarget[] = []
      const errors: string[] = []
      for (const input of list as string[]) {
        try {
          targets.push(await targetFor(owner.webContents.id, await openLocalPath(input, { persistent: persistent !== false })))
        } catch (error) {
          errors.push(error instanceof Error && !/ENOENT|EACCES|EPERM/.test(error.message) ? error.message : 'The file does not exist or cannot be read.')
        }
      }
      return targets.length ? { ok: true, targets, ...(errors.length ? { error: errors[0] } : {}) } : { ok: false, targets, error: errors[0] }
    } catch (error) {
      return { ...fail(error), targets: [] }
    }
  })

  // Ctrl/Cmd+O and Open Folder: the OS picker is the person's choice.
  handle('vast:files:open-dialog', async (event, mode: unknown, persistent: unknown) => {
    try {
      const owner = senderWindowFor(event)
      const folder = mode === 'folder'
      const picked = await dialog.showOpenDialog(owner, {
        title: folder ? 'Open folder' : 'Open file',
        properties: folder ? ['openDirectory'] : ['openFile', 'multiSelections']
      })
      if (picked.canceled || picked.filePaths.length === 0) return { ok: true, targets: [], canceled: true }
      const targets: LocalOpenTarget[] = []
      for (const path of picked.filePaths.slice(0, MAX_PATHS)) {
        targets.push(await targetFor(owner.webContents.id, await openLocalPath(path, { persistent: persistent !== false })))
      }
      return { ok: true, targets }
    } catch (error) {
      return { ...fail(error), targets: [] }
    }
  })
}
