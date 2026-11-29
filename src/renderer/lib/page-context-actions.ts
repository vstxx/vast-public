// Page context-menu actions that act inside the page: media controls at the
// clicked point and Copy Link to Highlight.

import { useBrowserStore } from '../store/browser-store'

export type MediaElementAction = 'play' | 'pause' | 'mute' | 'unmute' | 'loop' | 'unloop' | 'show-controls' | 'hide-controls' | 'picture-in-picture'

const MEDIA_ACTIONS = new Set<MediaElementAction>(['play', 'pause', 'mute', 'unmute', 'loop', 'unloop', 'show-controls', 'hide-controls', 'picture-in-picture'])

function zoomOf(webview: Electron.WebviewTag): number {
  try {
    const zoom = webview.getZoomFactor()
    return Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  } catch {
    return 1
  }
}

/**
 * Plays, pauses, mutes, loops or toggles controls of the <video>/<audio> at
 * the menu's point in the top document (Chrome's media context menu).
 */
export async function runMediaElementAction(webview: Electron.WebviewTag, x: number, y: number, action: MediaElementAction): Promise<void> {
  if (!MEDIA_ACTIONS.has(action)) return
  const zoom = zoomOf(webview)
  const script = `((x, y, action) => {
    const media = document.elementsFromPoint(x, y).find((element) => element instanceof HTMLMediaElement)
    if (!media) return false
    if (action === 'play') void media.play().catch(() => undefined)
    else if (action === 'pause') media.pause()
    else if (action === 'mute') media.muted = true
    else if (action === 'unmute') media.muted = false
    else if (action === 'loop') media.loop = true
    else if (action === 'unloop') media.loop = false
    else if (action === 'show-controls') media.controls = true
    else if (action === 'hide-controls') media.controls = false
    else if (action === 'picture-in-picture' && media instanceof HTMLVideoElement) {
      if (document.pictureInPictureElement === media) void document.exitPictureInPicture().catch(() => undefined)
      else void media.requestPictureInPicture().catch(() => undefined)
    }
    return true
  })(${JSON.stringify(x / zoom)}, ${JSON.stringify(y / zoom)}, ${JSON.stringify(action)})`
  // A user gesture: play() and Picture in Picture require one.
  const handled = await webview.executeJavaScript(script, true)
  if (handled !== true) throw new Error('This media is inside a frame Vast cannot control from here.')
}

/**
 * Text directive for the current selection (https://wicg.github.io/scroll-to-text-fragment/):
 * the whole text when short, otherwise its first and last words, with the
 * words before it when the text occurs more than once on the page.
 */
export const TEXT_FRAGMENT_SCRIPT = `(() => {
  const selection = getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null
  const text = selection.toString().replace(/\\s+/g, ' ').trim()
  if (!text || text.length > 20000) return null
  const encode = (value) => encodeURIComponent(value).replace(/-/g, '%2D')
  const words = text.split(' ')
  const long = words.length > 10 || text.length > 100
  const start = long ? words.slice(0, 5).join(' ') : text
  const end = long ? words.slice(-5).join(' ') : ''
  const page = ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ')
  const occurrences = (needle) => {
    let count = 0
    let index = -1
    while (count < 2 && (index = page.indexOf(needle, index + 1)) !== -1) count++
    return count
  }
  let prefix = ''
  if (occurrences(start) > 1) {
    try {
      const range = selection.getRangeAt(0)
      const before = document.createRange()
      before.setStart(document.body, 0)
      before.setEnd(range.startContainer, range.startOffset)
      prefix = before.toString().replace(/\\s+/g, ' ').trim().split(' ').slice(-3).join(' ')
    } catch {
      prefix = ''
    }
  }
  return (prefix ? encode(prefix) + '-,' : '') + encode(start) + (end ? ',' + encode(end) : '')
})()`

/** A link to the page that scrolls to and highlights the selected text. */
export function textFragmentLink(pageUrl: string, directive: string): string | undefined {
  if (!directive || directive.length > 8_000) return undefined
  try {
    const url = new URL(pageUrl)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    // An existing fragment directive is replaced; the page's own fragment stays.
    const hash = url.hash.replace(/^#/, '').split(':~:')[0]
    url.hash = ''
    return `${url.toString()}#${hash}:~:text=${directive}`
  } catch {
    return undefined
  }
}

export async function textFragmentLinkForSelection(webview: Electron.WebviewTag, pageUrl: string): Promise<string | undefined> {
  const directive = await webview.executeJavaScript(TEXT_FRAGMENT_SCRIPT, false)
  return typeof directive === 'string' ? textFragmentLink(pageUrl, directive) : undefined
}

/** Opens a link in the private (Incognito) workspace, creating it when needed. */
export function openLinkInPrivateWorkspace(url: string): void {
  const state = useBrowserStore.getState()
  const existing = state.workspaces.find((workspace) => workspace.isPrivate && workspace.name === 'Incognito')
  if (existing) {
    state.setActiveWorkspace(existing.id)
    state.createTab({ workspaceId: existing.id, url, title: url, activate: true })
    return
  }
  const workspace = state.createWorkspace('Incognito', state.settings.accentColor, true)
  const created = useBrowserStore.getState().workspaces.find((item) => item.id === workspace.id)
  if (created?.activeTabId) useBrowserStore.getState().navigateTab(created.activeTabId, url)
}
