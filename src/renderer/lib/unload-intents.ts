// The navigation a tab was asked to make, so "Leave" on a page's
// "Leave site?" dialog can repeat it (reload, back and forward have no URL
// Electron could report). Each intent is short-lived and used at most once.

const INTENT_LIFETIME_MS = 10_000
const intents = new Map<number, { at: number; replay: () => void }>()

export function noteUnloadIntent(webview: { getWebContentsId: () => number } | undefined | null, replay: () => void): void {
  if (!webview) return
  try {
    intents.set(webview.getWebContentsId(), { at: Date.now(), replay })
  } catch {
    // A guest that is not attached yet cannot be held by beforeunload.
  }
}

export function takeUnloadIntent(webContentsId: number, now = Date.now()): (() => void) | undefined {
  const intent = intents.get(webContentsId)
  intents.delete(webContentsId)
  return intent && now - intent.at <= INTENT_LIFETIME_MS ? intent.replay : undefined
}
