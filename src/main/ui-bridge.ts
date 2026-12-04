import { app, type BrowserWindow, type WebContents } from 'electron/main'
import { randomUUID } from 'node:crypto'
import type { UiNotificationPayload, UiPromptPayload } from '../shared/types'
import { windowRegistry } from './windows/WindowRegistry'

interface PromptResolverEntry {
  resolve: (actionId: string | undefined, value?: string) => void
  timeout?: NodeJS.Timeout
  recipients: Set<number>
  sharedPrompt?: UiPromptPayload
  stopFollowingFocus?: () => void
}

const promptResolvers = new Map<string, PromptResolverEntry>()

function targetWindow(mainWindow?: BrowserWindow): BrowserWindow | undefined {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow
  return windowRegistry.focusedVastWindow()
}

function clearPromptResolver(promptId: string): PromptResolverEntry | undefined {
  const entry = promptResolvers.get(promptId)
  if (!entry) return undefined
  clearTimeout(entry.timeout)
  entry.stopFollowingFocus?.()
  promptResolvers.delete(promptId)
  return entry
}

function deliverPrompt(window: BrowserWindow, entry: PromptResolverEntry, prompt: UiPromptPayload): void {
  if (window.isDestroyed() || window.webContents.isDestroyed()) return
  entry.recipients.add(window.webContents.id)
  window.webContents.send('vast:ui:prompt', prompt)
}

function dismissPrompt(promptId: string, entry: PromptResolverEntry): void {
  for (const window of windowRegistry.vastWindows()) {
    if (!window.webContents.isDestroyed() && entry.recipients.has(window.webContents.id)) {
      window.webContents.send('vast:ui:prompt-cancelled', promptId)
    }
  }
}

export function replaySharedRendererPrompts(window: BrowserWindow): void {
  for (const entry of promptResolvers.values()) {
    if (!entry.sharedPrompt) continue
    if (!entry.stopFollowingFocus || entry.recipients.has(window.webContents.id)) {
      deliverPrompt(window, entry, entry.sharedPrompt)
    } else if (window.isFocused()) {
      movePrompt(window, entry, entry.sharedPrompt)
    }
  }
}

function movePrompt(window: BrowserWindow, entry: PromptResolverEntry, prompt: UiPromptPayload): void {
  if (entry.recipients.has(window.webContents.id)) return
  dismissPrompt(prompt.id, entry)
  entry.recipients.clear()
  deliverPrompt(window, entry, prompt)
}

export function showRendererNotification(
  mainWindow: BrowserWindow | undefined,
  notification: Omit<UiNotificationPayload, 'id'> & { id?: string }
): void {
  const window = targetWindow(mainWindow)
  if (!window) return
  const payload: UiNotificationPayload = {
    id: notification.id ?? randomUUID(),
    durationMs:
      notification.durationMs ??
      (notification.tone === 'error' ? 12_000 : notification.tone === 'warning' ? 9_000 : 4_800),
    ...notification
  }
  window.webContents.send('vast:ui:notification', payload)
}

export async function requestRendererPrompt(
  mainWindow: BrowserWindow | undefined,
  prompt: Omit<UiPromptPayload, 'id'> & { id?: string },
  timeoutMs = 60_000
): Promise<string | undefined> {
  return (await requestRendererPromptValue(mainWindow, prompt, timeoutMs)).actionId
}

export async function requestSharedRendererPrompt(
  window: BrowserWindow,
  prompt: UiPromptPayload,
  followFocus = false
): Promise<string | undefined> {
  return (await openRendererPrompt(window, prompt, null, followFocus)).actionId
}

/** Like requestRendererPrompt, also returning the text of an `input` prompt. */
export async function requestRendererPromptValue(
  mainWindow: BrowserWindow | undefined,
  prompt: Omit<UiPromptPayload, 'id'> & { id?: string },
  timeoutMs = 60_000
): Promise<{ actionId: string | undefined; value?: string }> {
  const window = targetWindow(mainWindow)
  if (!window) return { actionId: undefined }
  const payload: UiPromptPayload = {
    id: prompt.id ?? randomUUID(),
    ...prompt
  }
  return await openRendererPrompt(window, payload, timeoutMs)
}

function openRendererPrompt(
  window: BrowserWindow,
  payload: UiPromptPayload,
  timeoutMs: number | null,
  followFocus = false
): Promise<{ actionId: string | undefined; value?: string }> {
  return new Promise<{ actionId: string | undefined; value?: string }>((resolve) => {
    const entry: PromptResolverEntry = {
      resolve: (actionId, value) => resolve(value === undefined ? { actionId } : { actionId, value }),
      recipients: new Set()
    }
    if (timeoutMs === null) entry.sharedPrompt = payload
    else entry.timeout = setTimeout(() => {
      clearPromptResolver(payload.id)
      if (!window.isDestroyed()) window.webContents.send('vast:ui:prompt-cancelled', payload.id)
      resolve({ actionId: undefined })
    }, timeoutMs)
    promptResolvers.set(payload.id, entry)
    deliverPrompt(window, entry, payload)
    if (entry.sharedPrompt && followFocus) {
      const onFocus = (_event: Electron.Event, focused: BrowserWindow) => {
        if (windowRegistry.vastWindows().includes(focused) && windowRegistry.isRendererReady(focused)) {
          movePrompt(focused, entry, payload)
        }
      }
      app.on('browser-window-focus', onFocus)
      entry.stopFollowingFocus = () => app.removeListener('browser-window-focus', onFocus)
    } else if (entry.sharedPrompt) {
      for (const other of windowRegistry.vastWindows()) {
        if (other !== window && windowRegistry.isRendererReady(other)) deliverPrompt(other, entry, payload)
      }
    }
  })
}

export function resolveRendererPrompt(sender: WebContents, promptId: string, actionId: string, value?: string): boolean {
  const pending = promptResolvers.get(promptId)
  if (!pending?.recipients.has(sender.id)) return false
  if (pending.sharedPrompt && !pending.sharedPrompt.actions.some((action) => action.id === actionId)) return false
  const entry = clearPromptResolver(promptId)
  if (!entry) return false
  if (entry.sharedPrompt) dismissPrompt(promptId, entry)
  entry.resolve(actionId, value)
  return true
}

export function cancelRendererPrompt(promptId: string): boolean {
  const entry = clearPromptResolver(promptId)
  if (!entry) return false
  dismissPrompt(promptId, entry)
  entry.resolve(undefined)
  return true
}
