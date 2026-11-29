// alert(), confirm() and prompt() as Vast tab-modal dialogs.
//
// Electron answers these with a native, app-modal message box that names no
// site, blocks every tab of the window and rejects prompt() outright. Chrome
// shows a dialog attached to the tab that names the origin that asked, waits
// while the tab is in the background, offers to stop a page that keeps
// opening dialogs, and drops pending dialogs when the page navigates away.
//
// The dialog is answered only by the Vast window that owns the tab (the
// prompt bridge checks the sender), and a page can never answer its own.

import { randomUUID } from 'node:crypto'
import type { BrowserWindow, WebContents } from 'electron/main'
import type { UiPromptPayload } from '../shared/types'

type DialogType = 'alert' | 'confirm' | 'prompt'
type DialogCallback = (success: boolean, userInput: string) => void

interface DialogInfo {
  frame?: { origin?: string; url?: string; parent?: unknown; top?: unknown } | null
  dialogType: DialogType
  messageText: string
  defaultPromptText: string
}

export interface PageDialogDependencies {
  ownerWindow: (contents: WebContents) => BrowserWindow | undefined
  requestPrompt: (window: BrowserWindow, prompt: Omit<UiPromptPayload, 'id'> & { id: string }, timeoutMs: number) => Promise<{ actionId: string | undefined; value?: string }>
  cancelPrompt: (id: string) => void
}

/** After this many dialogs in one document Chrome offers to block more. */
export const DIALOG_SPAM_THRESHOLD = 2
/** Page dialogs wait for the person as long as the tab lives. */
const PAGE_DIALOG_TIMEOUT_MS = 12 * 60 * 60 * 1000
const MAX_MESSAGE_LENGTH = 4_000
const MAX_PROMPT_LENGTH = 10_000

interface DocumentDialogState {
  count: number
  suppressed: boolean
}

const installed = new Set<number>()

export function dialogSourceLabel(frameOrigin: string | undefined, topOrigin: string | undefined): string {
  const host = (origin: string | undefined): string => {
    if (!origin || origin === 'null') return 'This page'
    try {
      const parsed = new URL(origin)
      if (parsed.protocol === 'file:') return 'This file'
      return parsed.host || origin
    } catch {
      return origin
    }
  }
  if (frameOrigin && topOrigin && frameOrigin !== topOrigin) return `An embedded page at ${host(frameOrigin)}`
  return host(frameOrigin ?? topOrigin)
}

export function truncateDialogText(text: unknown, limit = MAX_MESSAGE_LENGTH): string {
  const value = typeof text === 'string' ? text : ''
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

export interface DialogPlan {
  title: string
  message: string
  actions: UiPromptPayload['actions']
  input?: UiPromptPayload['input']
  offerSuppress: boolean
}

/** What the dialog shows; pure for tests. */
export function planPageDialog(type: DialogType, source: string, messageText: string, defaultPromptText: string, dialogsSoFar: number): DialogPlan {
  const offerSuppress = dialogsSoFar >= DIALOG_SPAM_THRESHOLD
  const suppress = offerSuppress ? [{ id: 'suppress', label: 'Block more dialogs', tone: 'default' as const }] : []
  const title = `${source} says`
  const message = truncateDialogText(messageText)
  if (type === 'alert') {
    // Escape answers the last action, so OK stays last for an alert.
    return { title, message, actions: [...suppress, { id: 'ok', label: 'OK', tone: 'primary' }], offerSuppress }
  }
  if (type === 'confirm') {
    return { title, message, actions: [{ id: 'ok', label: 'OK', tone: 'primary' }, ...suppress, { id: 'cancel', label: 'Cancel', tone: 'default' }], offerSuppress }
  }
  return {
    title,
    message,
    input: { defaultValue: truncateDialogText(defaultPromptText, MAX_PROMPT_LENGTH), maxLength: MAX_PROMPT_LENGTH },
    actions: [{ id: 'ok', label: 'OK', tone: 'primary' }, ...suppress, { id: 'cancel', label: 'Cancel', tone: 'default' }],
    offerSuppress
  }
}

function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'file:' ? 'file://' : parsed.origin
  } catch {
    return undefined
  }
}

export function installPageDialogs(contents: WebContents, dependencies: PageDialogDependencies): void {
  if (installed.has(contents.id)) return
  const emitter = contents as unknown as NodeJS.EventEmitter
  // Replace Electron's native message-box handler; two listeners would both
  // answer the same callback.
  emitter.removeAllListeners('-run-dialog')
  installed.add(contents.id)
  const id = contents.id

  let document: DocumentDialogState = { count: 0, suppressed: false }
  const open = new Set<string>()
  const cancelOpen = (): void => {
    for (const promptId of open) dependencies.cancelPrompt(promptId)
    open.clear()
  }
  contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return
    // A new document starts with a clean count, as in Chrome.
    document = { count: 0, suppressed: false }
  })
  // Chromium drops pending dialogs on navigation and teardown; its callback
  // must not be answered after that.
  emitter.on('-cancel-dialogs', cancelOpen)
  contents.once('destroyed', () => {
    cancelOpen()
    installed.delete(id)
  })

  emitter.on('-run-dialog', (info: DialogInfo, callback: DialogCallback) => {
    void (async () => {
      const respond = (success: boolean, input = ''): void => {
        if (contents.isDestroyed()) return
        try {
          callback(success, input)
        } catch {
          // The dialog was already dropped by Chromium.
        }
      }
      const type = info?.dialogType
      if (type !== 'alert' && type !== 'confirm' && type !== 'prompt') return respond(false)
      const window = dependencies.ownerWindow(contents)
      if (!window || window.isDestroyed()) return respond(false)
      const state = document
      if (state.suppressed) return respond(false)
      state.count += 1

      const topOrigin = originOf(contents.getURL())
      const frameOrigin = info.frame?.origin && info.frame.origin !== 'null' ? info.frame.origin : originOf(info.frame?.url ?? undefined)
      const plan = planPageDialog(type, dialogSourceLabel(frameOrigin, topOrigin), info.messageText, info.defaultPromptText, state.count - 1)
      const promptId = randomUUID()
      open.add(promptId)
      let result: { actionId: string | undefined; value?: string }
      try {
        result = await dependencies.requestPrompt(window, {
          id: promptId,
          tone: 'question',
          title: plan.title,
          message: plan.message,
          actions: plan.actions,
          ...(plan.input ? { input: plan.input } : {}),
          sourceWebContentsId: id
        }, PAGE_DIALOG_TIMEOUT_MS)
      } finally {
        open.delete(promptId)
      }
      // The page navigated or the dialog was cancelled meanwhile.
      if (state !== document || result.actionId === undefined) return
      if (result.actionId === 'suppress') {
        state.suppressed = true
        return respond(false)
      }
      if (type === 'alert') return respond(true)
      if (result.actionId !== 'ok') return respond(false)
      return respond(true, type === 'prompt' ? truncateDialogText(result.value ?? '', MAX_PROMPT_LENGTH) : '')
    })()
  })
}
