// beforeunload for Vast tabs.
//
// Electron cancels any unload a page objects to unless an app handles
// `will-prevent-unload`, and shows nothing, so a page with a beforeunload
// handler silently refused navigations and reloads. Closing a tab removed
// its <webview>, which skips beforeunload entirely and loses unsaved work.
//
// Here Chrome's "Leave site?" dialog is a Vast prompt on the tab:
// - Navigations and reloads: the unload is held (Electron's default), the
//   person chooses, and "Leave" lets the next unload of that tab through and
//   asks the renderer to repeat what it was doing.
// - Closing a tab: the renderer asks main first. `close({ waitForBeforeUnload })`
//   runs the page's handlers; if the page objects, the close is held with
//   Electron's internal `-before-unload-fired` veto (webview guests otherwise
//   unload regardless), and "Leave" closes the tab.
// - Typing into a form is reported so Smart Unload never discards that tab
//   (Chrome's form-interaction protection).

import { ipcMain, webContents as allWebContents, type BrowserWindow, type WebContents } from 'electron/main'
import { randomUUID } from 'node:crypto'
import type { UiPromptPayload } from '../shared/types'

export interface UnloadGuardDependencies {
  ownerWindow: (contents: WebContents) => BrowserWindow | undefined
  requestPrompt: (window: BrowserWindow, prompt: Omit<UiPromptPayload, 'id'> & { id: string }, timeoutMs: number) => Promise<string | undefined>
}

/** "Leave" lets this tab's next unload through for this long. */
export const LEAVE_BYPASS_MS = 8_000
/** A page that never answers beforeunload is closed anyway (Chromium's own hang timer is shorter). */
const CLOSE_TIMEOUT_MS = 6_000
const PROMPT_TIMEOUT_MS = 10 * 60 * 1000

interface GuestState {
  bypassUntil: number
  /** Window close is asking this page; its unload must not happen yet. */
  probing?: boolean
  closing?: { held: boolean; resolve: (closed: boolean) => void }
  prompting: boolean
  /** URL Electron reported as aborted when the unload was held (browser-initiated loads). */
  pendingUrl?: string
  /** edited: typed into a form. activated: the person interacted with the page (sticky activation). */
  unsaved: { edited: boolean; activated: boolean }
}

const guests = new Map<number, GuestState>()
const webContentsById = (id: number): WebContents | undefined => allWebContents.fromId(id) ?? undefined
let dependencies: UnloadGuardDependencies | undefined
let ipcInstalled = false

export function leavePromptFor(url: string): Pick<UiPromptPayload, 'title' | 'message' | 'actions' | 'tone'> {
  let host = 'This page'
  try {
    host = new URL(url).host || host
  } catch {
    // Keep the generic label.
  }
  return {
    tone: 'warning',
    title: 'Leave site?',
    message: `Changes you made on ${host} may not be saved.`,
    // Escape answers the last action: Stay, as in Chrome.
    actions: [
      { id: 'leave', label: 'Leave', tone: 'danger' },
      { id: 'stay', label: 'Stay', tone: 'default' }
    ]
  }
}

function stateOf(contents: WebContents): GuestState | undefined {
  return guests.get(contents.id)
}

function reportUnsaved(contents: WebContents, state: GuestState): void {
  const window = dependencies?.ownerWindow(contents)
  if (!window || window.isDestroyed()) return
  const active = state.unsaved.edited
  window.webContents.send('vast:browser:unload-protection', { webContentsId: contents.id, active })
}

async function askToLeave(contents: WebContents, state: GuestState): Promise<boolean> {
  const window = dependencies?.ownerWindow(contents)
  if (!dependencies || !window || window.isDestroyed()) return false
  state.prompting = true
  try {
    const choice = await dependencies.requestPrompt(window, {
      id: randomUUID(),
      ...leavePromptFor(contents.getURL()),
      sourceWebContentsId: contents.id
    }, PROMPT_TIMEOUT_MS)
    return choice === 'leave' && !contents.isDestroyed()
  } finally {
    state.prompting = false
  }
}

function installIpc(): void {
  if (ipcInstalled) return
  ipcInstalled = true
  // From the guest preload; a page can only claim it has unsaved work, which
  // at most keeps its own tab from being discarded.
  ipcMain.on('vast:guest:unsaved-state', (event, report: unknown) => {
    const contents = event.sender
    const state = stateOf(contents)
    if (!state || !event.senderFrame || event.senderFrame !== contents.mainFrame) return
    if (!report || typeof report !== 'object') return
    const { edited, activated } = report as { edited?: unknown; activated?: unknown }
    const next = { edited: edited === true, activated: activated === true }
    if (next.edited === state.unsaved.edited && next.activated === state.unsaved.activated) return
    const editedChanged = next.edited !== state.unsaved.edited
    state.unsaved = next
    if (editedChanged) reportUnsaved(contents, state)
  })
}

export function configureUnloadGuard(next: UnloadGuardDependencies): void {
  dependencies = next
  installIpc()
}

export function installUnloadGuard(contents: WebContents): void {
  if (guests.has(contents.id)) return
  const state: GuestState = { bypassUntil: 0, prompting: false, unsaved: { edited: false, activated: false } }
  guests.set(contents.id, state)
  const id = contents.id
  const emitter = contents as unknown as NodeJS.EventEmitter

  contents.on('will-prevent-unload', (event) => {
    if (Date.now() < state.bypassUntil) {
      state.bypassUntil = 0
      event.preventDefault()
      return
    }
    // Hold the unload (Electron's default) and ask.
    if (state.probing) return
    if (state.closing) {
      state.closing.held = true
      return
    }
    if (state.prompting) return
    state.pendingUrl = undefined
    void askToLeave(contents, state).then((leave) => {
      if (leave) state.bypassUntil = Date.now() + LEAVE_BYPASS_MS
      const window = dependencies?.ownerWindow(contents)
      if (!window || window.isDestroyed() || contents.isDestroyed()) return
      // Leave: the renderer repeats the navigation. Stay: it shows the page's
      // real URL again in place of the one that was typed or clicked.
      window.webContents.send('vast:browser:unload-decision', { webContentsId: id, leave, ...(leave && state.pendingUrl ? { pendingUrl: state.pendingUrl } : {}) })
    })
  })
  contents.on('did-fail-load', (_event, errorCode, _description, validatedURL, isMainFrame) => {
    // Electron reports a held browser-initiated load as aborted right after
    // will-prevent-unload; remember where it was going.
    if (isMainFrame && errorCode === -3 && state.prompting && /^https?:|^file:/.test(validatedURL)) state.pendingUrl = validatedURL
  })
  emitter.on('-before-unload-fired', (event: { preventDefault: () => void }, proceed: boolean) => {
    // Webview guests unload regardless of the page's answer unless vetoed.
    // A window-close probe never unloads here: the window closes them all.
    if (state.probing || (state.closing && !proceed)) event.preventDefault()
  })
  contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return
    const wasEdited = state.unsaved.edited
    state.unsaved = { edited: false, activated: false }
    if (wasEdited) reportUnsaved(contents, state)
  })
  contents.once('destroyed', () => {
    state.closing?.resolve(true)
    guests.delete(id)
  })
}

/**
 * Closes a tab's guest the way Chrome closes a tab: beforeunload first. True
 * when the guest is gone (or never had a page), false when the person chose
 * to stay.
 */
export async function closeGuestWithUnload(contents: WebContents): Promise<boolean> {
  if (contents.isDestroyed()) return true
  const state = stateOf(contents)
  if (!state) return true
  if (state.closing || state.prompting) return false
  // Chrome asks only when the page has a beforeunload handler and the person
  // interacted with it (sticky activation). Electron's
  // close({ waitForBeforeUnload }) grants activation itself, so every handler
  // would ask; a page nobody interacted with is removed as before.
  if (!state.unsaved.activated) return true
  const closed = await new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      contents.removeListener('-before-unload-fired' as never, onFired as never)
      state.closing = undefined
      resolve(value)
    }
    const onFired = (_event: unknown, proceed: boolean): void => {
      if (proceed) return
      // The page objected: ask, then close or keep the tab.
      clearTimeout(timer)
      state.closing = undefined
      void askToLeave(contents, state).then((leave) => {
        if (!leave || contents.isDestroyed()) return finish(contents.isDestroyed())
        state.bypassUntil = Date.now() + LEAVE_BYPASS_MS
        contents.close()
        finish(true)
      })
    }
    const timer = setTimeout(() => {
      // An unresponsive page does not keep its tab open.
      if (!contents.isDestroyed()) contents.close()
      finish(true)
    }, CLOSE_TIMEOUT_MS)
    state.closing = { held: false, resolve: finish }
    ;(contents as unknown as NodeJS.EventEmitter).once('-before-unload-fired', onFired)
    contents.close({ waitForBeforeUnload: true })
  })
  return closed
}

/** Runs one page's beforeunload without closing it; true when it may unload. */
function probeBeforeUnload(contents: WebContents, state: GuestState): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (contents.isDestroyed()) return resolve(true)
    const emitter = contents as unknown as NodeJS.EventEmitter
    let settled = false
    const done = (proceed: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      state.probing = false
      emitter.removeListener('-before-unload-fired', onFired)
      contents.removeListener('destroyed', onDestroyed)
      resolve(proceed)
    }
    const onFired = (_event: unknown, proceed: boolean): void => done(proceed)
    const onDestroyed = (): void => done(true)
    const timer = setTimeout(() => done(true), CLOSE_TIMEOUT_MS)
    state.probing = true
    emitter.on('-before-unload-fired', onFired)
    contents.once('destroyed', onDestroyed)
    // A page with no beforeunload or unload handler closes at once; the
    // window is closing anyway.
    contents.close({ waitForBeforeUnload: true })
  })
}

/**
 * Before a Vast window closes, every tab the person interacted with runs its
 * beforeunload, as when Chrome closes a window. False when the person chose
 * to stay on one of them; the window then stays open.
 */
export async function confirmUnloadForWindow(window: BrowserWindow): Promise<boolean> {
  if (!dependencies) return true
  for (const [id, state] of guests) {
    if (!state.unsaved.activated || state.prompting) continue
    const contents = webContentsById(id)
    if (!contents || contents.isDestroyed() || dependencies.ownerWindow(contents) !== window) continue
    if (await probeBeforeUnload(contents, state)) continue
    if (contents.isDestroyed()) continue
    // Shown at once (no source tab), naming the site, since the tab may be in the background.
    state.prompting = true
    let choice: string | undefined
    try {
      choice = await dependencies.requestPrompt(window, { id: randomUUID(), ...leavePromptFor(contents.getURL()) }, PROMPT_TIMEOUT_MS)
    } finally {
      state.prompting = false
    }
    if (choice !== 'leave') return false
  }
  return true
}
