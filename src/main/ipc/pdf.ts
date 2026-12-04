import type { BrowserWindow } from 'electron/main'
import { writeFile } from 'node:fs/promises'
import { assertPositiveInteger, fail, ok, type IpcHandle, type SenderWindowFor } from './registration'
import { pdfCapturesForGuest, pdfResourceInfo, pdfResourcePath, pdfResourceSession, pdfViewerUrlForResource, readPdfResourceRange, registerLocalPdfResource, sanitizePdfFilename, savePdfResource } from '../pdf-resources'
import { recordSavedDownload, saveFileDownload } from '../downloads'

const pdfSaveOptions = { title: 'Save PDF', filters: [{ name: 'PDF document', extensions: ['pdf'] }] }

type ResolveGuest = (host: Electron.WebContents, id: number) => Electron.WebContents
type Notify = (window: BrowserWindow, notification: {
  tone: 'error'
  title: string
  message: string
  detail: string
}) => void

// A saved PDF is a download: it gets the completion notification, a Downloads
// panel entry and the security scan. The file is already written, so a
// failure here never turns a successful save into an error.
function recordPdfSave(owner: BrowserWindow, ownerWebContentsId: number, id: string, savePath: string): void {
  const warn = (error: unknown): void => console.warn('[pdf] Could not record the saved PDF as a download:', error)
  try {
    const resource = pdfResourceInfo(ownerWebContentsId, id)
    void recordSavedDownload({
      owner,
      savePath,
      url: resource.sourceUrl,
      mimeType: resource.mimeType,
      sourceSession: pdfResourceSession(ownerWebContentsId, id)
    }).catch(warn)
  } catch (error) {
    warn(error)
  }
}

function assertResourceId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/i.test(value)) throw new Error('Invalid PDF resource id.')
}

export function registerPdfIpc(
  handle: IpcHandle,
  senderWindowFor: SenderWindowFor,
  resolveGuest: ResolveGuest,
  notify: Notify
): void {
  handle('vast:browser:print-web-contents', async (event, webContentsId: number) => {
    try {
      assertPositiveInteger(webContentsId, 'webContents id')
      const owner = senderWindowFor(event)
      const target = resolveGuest(event.sender, webContentsId)
      await (await import('./pdf-implementation')).printPage(target, owner)
      return ok()
    } catch (error) {
      notify(senderWindowFor(event), {
        tone: 'error', title: 'Print failed', message: 'Vast could not open the print dialog for this page.',
        detail: error instanceof Error ? error.message : String(error)
      })
      return fail(error)
    }
  })

  handle('vast:pdf:info', async (event, id: string) => {
    try {
      assertResourceId(id)
      return { ok: true, resource: pdfResourceInfo(event.sender.id, id) }
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:pdf:open-local-file', async (event, path: string) => {
    let owner: BrowserWindow | undefined
    try {
      owner = senderWindowFor(event)
      const resource = await registerLocalPdfResource(owner.webContents.id, path)
      return { ok: true, viewerUrl: pdfViewerUrlForResource(resource) }
    } catch (error) {
      if (owner) {
        notify(owner, {
          tone: 'error', title: 'PDF could not be opened', message: 'Vast could not open this local PDF.',
          detail: error instanceof Error ? error.message : String(error)
        })
      }
      return fail(error)
    }
  })

  handle('vast:pdf:captures', async (event, guestWebContentsId: number) => {
    try {
      assertPositiveInteger(guestWebContentsId, 'webContents id')
      resolveGuest(event.sender, guestWebContentsId)
      return { ok: true, captures: pdfCapturesForGuest(event.sender.id, guestWebContentsId) }
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:pdf:read-range', async (event, id: string, begin: number, end: number) => {
    try {
      assertResourceId(id)
      return { ok: true, data: await readPdfResourceRange(event.sender.id, id, begin, end) }
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:pdf:save', async (event, id: string, filename?: string) => {
    try {
      assertResourceId(id)
      const owner = senderWindowFor(event)
      const suggested = sanitizePdfFilename(filename ?? pdfResourceInfo(event.sender.id, id).filename)
      const savePath = await saveFileDownload(owner, suggested, pdfSaveOptions,
        (path, exclusive) => savePdfResource(owner, id, path, exclusive))
      if (!savePath) return { ok: true, canceled: true }
      recordPdfSave(owner, event.sender.id, id, savePath)
      return { ok: true, canceled: false }
    } catch (error) {
      notify(senderWindowFor(event), {
        tone: 'error', title: 'PDF save failed', message: 'Vast could not save this PDF.',
        detail: error instanceof Error ? error.message : String(error)
      })
      return fail(error)
    }
  })

  // A PDF whose form fields were filled in: PDF.js serialized it in the
  // viewer; main checks it is a PDF of bounded size before saving a copy.
  handle('vast:pdf:save-edited', async (event, id: string, filename: unknown, bytes: unknown) => {
    try {
      assertResourceId(id)
      if (!(bytes instanceof Uint8Array) || bytes.byteLength < 5 || bytes.byteLength > 1024 * 1024 * 1024) throw new Error('Invalid PDF data.')
      if (Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-') throw new Error('Invalid PDF data.')
      const owner = senderWindowFor(event)
      const suggested = sanitizePdfFilename(typeof filename === 'string' ? filename : pdfResourceInfo(event.sender.id, id).filename)
      const savePath = await saveFileDownload(owner, suggested, pdfSaveOptions,
        (path, exclusive) => writeFile(path, bytes, { flag: exclusive ? 'wx' : 'w' }))
      if (!savePath) return { ok: true, canceled: true }
      recordPdfSave(owner, event.sender.id, id, savePath)
      return { ok: true, canceled: false }
    } catch (error) {
      notify(senderWindowFor(event), {
        tone: 'error', title: 'PDF save failed', message: 'Vast could not save this PDF.',
        detail: error instanceof Error ? error.message : String(error)
      })
      return fail(error)
    }
  })

  handle('vast:pdf:open-external-fallback', async (event, id: string) => {
    try {
      assertResourceId(id)
      await (await import('./pdf-implementation')).openPdfExternal(pdfResourcePath(event.sender.id, id))
      return ok()
    } catch (error) {
      notify(senderWindowFor(event), {
        tone: 'error', title: 'External PDF fallback failed', message: 'Vast could not open this PDF in the system viewer.',
        detail: error instanceof Error ? error.message : String(error)
      })
      return fail(error)
    }
  })

  handle('vast:pdf:print', async (event, id: string) => {
    try {
      assertResourceId(id)
      const owner = senderWindowFor(event)
      await (await import('./pdf-implementation')).printPdf(pdfResourcePath(event.sender.id, id), owner)
      return ok()
    } catch (error) {
      notify(senderWindowFor(event), {
        tone: 'error', title: 'PDF print failed', message: 'Vast could not prepare this PDF for printing.',
        detail: error instanceof Error ? error.message : String(error)
      })
      return fail(error)
    }
  })
}
