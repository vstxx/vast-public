import { app, dialog, type BrowserWindow } from 'electron/main'
import { sanitizeTabHistory } from '../../shared/tab-history'
import { join } from 'node:path'
import { historyMenuEntries, savable, savePageFilename, saveTypeForPath } from './page-command-helpers.ts'
import { assertPositiveInteger, fail, ok, type IpcHandle, type SenderWindowFor } from './registration'
import { exemptHostFromHttpsUpgrade, httpFallbackFor } from '../https-upgrades'
import { customDictionaryWords, removeCustomDictionaryWord, spellcheckLanguages } from '../spellcheck'

type ResolveGuest = (host: Electron.WebContents, id: number) => Electron.WebContents
type Notify = (window: BrowserWindow, notification: { tone: 'error' | 'success'; title: string; message: string; detail?: string }) => void

export function registerPageCommandsIpc(handle: IpcHandle, senderWindowFor: SenderWindowFor, resolveGuest: ResolveGuest, notify: Notify): void {
  // Save Page As (Ctrl/Cmd+S): complete HTML with its resources, or one MHTML file.
  handle('vast:browser:save-page', async (event, webContentsId: number) => {
    try {
      assertPositiveInteger(webContentsId, 'webContents id')
      const owner = senderWindowFor(event)
      const target = resolveGuest(event.sender, webContentsId)
      const url = target.getURL()
      if (!savable(url)) throw new Error('This page cannot be saved.')
      const picked = await dialog.showSaveDialog(owner, {
        title: 'Save page as',
        defaultPath: join(app.getPath('downloads'), savePageFilename(target.getTitle(), url)),
        filters: [
          { name: 'Webpage, complete', extensions: ['html', 'htm'] },
          { name: 'Webpage, single file', extensions: ['mhtml'] }
        ]
      })
      if (picked.canceled || !picked.filePath) return { ok: true, canceled: true }
      if (target.isDestroyed()) throw new Error('The page was closed.')
      await target.savePage(picked.filePath, saveTypeForPath(picked.filePath))
      return { ok: true, path: picked.filePath }
    } catch (error) {
      try {
        notify(senderWindowFor(event), { tone: 'error', title: 'Page not saved', message: 'Vast could not save this page.', detail: error instanceof Error ? error.message : String(error) })
      } catch {
        // The window is gone.
      }
      return fail(error)
    }
  })

  // Back/Forward menus (right-click or long-press on the buttons).
  handle('vast:browser:navigation-entries', async (event, webContentsId: number, direction: unknown) => {
    try {
      assertPositiveInteger(webContentsId, 'webContents id')
      if (direction !== 'back' && direction !== 'forward') throw new Error('Invalid direction.')
      const target = resolveGuest(event.sender, webContentsId)
      const history = target.navigationHistory
      return { ok: true, entries: historyMenuEntries(history.getAllEntries(), history.getActiveIndex(), direction) }
    } catch (error) {
      return { ...fail(error), entries: [] }
    }
  })

  // Session restore: only a guest that has not loaded anything yet (its
  // about:blank placeholder) may have its history rebuilt, and only from
  // web entries.
  handle('vast:browser:restore-history', async (event, webContentsId: number, raw: unknown) => {
    try {
      assertPositiveInteger(webContentsId, 'webContents id')
      const history = sanitizeTabHistory(raw)
      if (!history) throw new Error('Invalid history.')
      const target = resolveGuest(event.sender, webContentsId)
      const current = target.getURL()
      if ((current && current !== 'about:blank') || target.navigationHistory.length() > 1) throw new Error('This tab already has history.')
      await target.navigationHistory.restore({ entries: history.entries, index: history.index })
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:browser:add-to-dictionary', async (event, webContentsId: number, word: unknown) => {
    try {
      assertPositiveInteger(webContentsId, 'webContents id')
      if (typeof word !== 'string' || !/^\S{1,99}$/u.test(word)) throw new Error('Invalid word.')
      const target = resolveGuest(event.sender, webContentsId)
      if (!target.session.addWordToSpellCheckerDictionary(word)) throw new Error('The dictionary did not accept this word.')
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  // HTTPS-First fallback: the HTTP URL to offer when Vast's upgrade failed.
  handle('vast:browser:https-fallback', async (_event, failedUrl: unknown) => {
    if (typeof failedUrl !== 'string' || failedUrl.length > 64 * 1024) return { ok: false, error: 'Invalid URL.' }
    const httpUrl = httpFallbackFor(failedUrl)
    return httpUrl ? { ok: true, httpUrl } : { ok: true }
  })

  handle('vast:browser:allow-http', async (event, webContentsId: number, httpUrl: unknown) => {
    try {
      assertPositiveInteger(webContentsId, 'webContents id')
      if (typeof httpUrl !== 'string') throw new Error('Invalid URL.')
      const parsed = new URL(httpUrl)
      const secure = new URL(httpUrl)
      secure.protocol = 'https:'
      // Only a URL Vast itself upgraded can be continued over HTTP.
      if (parsed.protocol !== 'http:' || httpFallbackFor(secure.toString()) !== httpUrl) throw new Error('This page was not upgraded by Vast.')
      const target = resolveGuest(event.sender, webContentsId)
      exemptHostFromHttpsUpgrade(target.session, parsed.hostname)
      return ok()
    } catch (error) {
      return fail(error)
    }
  })

  handle('vast:spellcheck:info', async () => ({
    ok: true,
    languages: spellcheckLanguages(),
    words: await customDictionaryWords(),
    platform: process.platform
  }))

  handle('vast:spellcheck:remove-word', async (_event, word: unknown) => {
    if (typeof word !== 'string' || !/^\S{1,99}$/u.test(word)) return { ok: false, error: 'Invalid word.' }
    return removeCustomDictionaryWord(word) ? ok() : { ok: false, error: 'This word is not in the dictionary.' }
  })

  handle('vast:browser:go-to-entry', async (event, webContentsId: number, index: number) => {
    try {
      assertPositiveInteger(webContentsId, 'webContents id')
      const target = resolveGuest(event.sender, webContentsId)
      const history = target.navigationHistory
      if (!Number.isInteger(index) || index < 0 || index >= history.length() || index === history.getActiveIndex()) throw new Error('Invalid history entry.')
      history.goToIndex(index)
      return ok()
    } catch (error) {
      return fail(error)
    }
  })
}
