import { app, dialog } from 'electron/main'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import {
  cancelDownload,
  clearCompletedDownloadHistory,
  downloadPickerDirectory,
  listCurrentDownloads,
  openDownloadedFile,
  pauseDownload,
  resumeDownload,
  retryDownload,
  showInFolder
} from '../downloads'
import { assertNonEmptyString, fail, ok, type IpcHandle, type SenderWindowFor } from './registration'

const downloadOperations = { pauseDownload, resumeDownload, cancelDownload }

export function registerDownloadsIpc(handle: IpcHandle, senderWindowFor: SenderWindowFor): void {
  handle('vast:downloads:default-directory', () => app.getPath('downloads'))
  handle('vast:downloads:choose-directory', async (event) => {
    try {
      const { canceled, filePaths } = await dialog.showOpenDialog(senderWindowFor(event), {
        title: 'Choose a download folder',
        defaultPath: downloadPickerDirectory(),
        properties: ['openDirectory', 'createDirectory']
      })
      const [directory] = filePaths
      if (canceled || !directory) return ok()
      try {
        if (!(await stat(directory)).isDirectory()) throw new Error('Expected a directory.')
        await access(directory, constants.W_OK)
      } catch {
        throw new Error('Vast cannot write to this folder. Choose a different folder.')
      }
      return { ok: true, directory: directory === app.getPath('downloads') ? '' : directory }
    } catch (error) {
      return fail(error)
    }
  })
  handle('vast:downloads:list-current', async () => listCurrentDownloads())
  handle('vast:downloads:show-in-folder', async (_event, path: string) => {
    try {
      assertNonEmptyString(path, 'path', 32_768)
      await showInFolder(path)
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:downloads:open-file', async (_event, path: string) => {
    try {
      assertNonEmptyString(path, 'path', 32_768)
      await openDownloadedFile(path)
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  for (const [channel, operation] of [
    ['vast:downloads:pause', 'pauseDownload'],
    ['vast:downloads:resume', 'resumeDownload'],
    ['vast:downloads:cancel', 'cancelDownload']
  ] as const) {
    handle(channel, async (_event, id: string) => {
      try {
        assertNonEmptyString(id, 'download id', 512)
        downloadOperations[operation](id)
        return ok()
      } catch (error) {
        return fail(error)
      }
    })
  }

  handle('vast:downloads:retry', async (_event, id: string) => {
    try {
      assertNonEmptyString(id, 'download id', 512)
      await retryDownload(id)
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:downloads:clear-completed', async () => {
    try {
      await clearCompletedDownloadHistory()
      return ok()
    } catch (error) {
      return fail(error)
    }
  })
}
