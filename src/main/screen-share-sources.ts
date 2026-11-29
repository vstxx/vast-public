import { app, desktopCapturer, type WebContents } from 'electron/main'
import type { ScreenShareSourceKind } from '../shared/types'
import { setGuestPreviewPainted } from './guest-runtime-events'

// Browser tabs a website may be offered in the screen-sharing picker. Only
// <webview> guests that Vast mounted as tabs are registered here; extension
// popups, side panels and other surfaces never are.
interface BrowserTabGuest {
  contents: WebContents
  faviconUrl?: string
  lastActiveAt: number
}

export interface ShareableTab {
  contents: WebContents
  title: string
  detail: string
  faviconUrl?: string
}

const tabGuests = new Map<number, BrowserTabGuest>()
const MAX_FAVICON_DATA_URL = 64 * 1024
const THUMBNAIL_WIDTH = 480
const THUMBNAIL_HEIGHT = 270
const MAX_TABS = 60
const MAX_DESKTOP_SOURCES = 80

function displayableFavicon(url: string | undefined): string | undefined {
  if (!url) return undefined
  // The browser chrome's CSP allows https: and data: images only.
  if (url.startsWith('https://') && url.length <= 2048) return url
  if (/^data:image\/(png|x-icon|vnd\.microsoft\.icon|gif|jpeg|webp|svg\+xml);/i.test(url) && url.length <= MAX_FAVICON_DATA_URL) return url
  return undefined
}

export function registerBrowserTabGuest(contents: WebContents): void {
  if (contents.isDestroyed() || tabGuests.has(contents.id)) return
  const id = contents.id
  const entry: BrowserTabGuest = { contents, lastActiveAt: Date.now() }
  tabGuests.set(id, entry)
  contents.on('page-favicon-updated', (_event, favicons) => {
    entry.faviconUrl = favicons.map(displayableFavicon).find(Boolean)
  })
  contents.on('did-navigate', () => {
    entry.faviconUrl = undefined
  })
  contents.on('focus', () => {
    entry.lastActiveAt = Date.now()
  })
  contents.once('destroyed', () => {
    if (tabGuests.get(id) === entry) tabGuests.delete(id)
  })
}

export function isRegisteredBrowserTab(contents: WebContents): boolean {
  return !contents.isDestroyed() && tabGuests.get(contents.id)?.contents === contents
}

function tabDetail(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.host
    if (parsed.protocol === 'file:') return 'Local file'
    return parsed.protocol.replace(/:$/, '')
  } catch {
    return ''
  }
}

/**
 * Tabs the requesting page may capture: open tabs in the same browsing
 * session (workspace profile, or private session), most recently used first.
 * The requesting tab itself is left out, as in Chrome, so a call does not
 * share itself into an endless mirror.
 */
export function shareableTabsFor(requesting: WebContents): ShareableTab[] {
  return [...tabGuests.values()]
    .filter(({ contents }) => (
      contents !== requesting &&
      !contents.isDestroyed() &&
      !contents.isCrashed() &&
      contents.session === requesting.session &&
      Boolean((contents as WebContents & { hostWebContents?: WebContents }).hostWebContents)
    ))
    .sort((left, right) => right.lastActiveAt - left.lastActiveAt)
    .slice(0, MAX_TABS)
    .map(({ contents, faviconUrl }) => {
      const url = contents.getURL()
      return {
        contents,
        title: contents.getTitle().trim() || url || 'Untitled tab',
        detail: tabDetail(url),
        faviconUrl
      }
    })
}

function thumbnailDataUrl(image: Electron.NativeImage | undefined): string | undefined {
  if (!image || image.isEmpty()) return undefined
  const { width, height } = image.getSize()
  if (width <= 0 || height <= 0) return undefined
  const scale = Math.min(1, THUMBNAIL_WIDTH / width, THUMBNAIL_HEIGHT / height)
  const sized = scale < 1
    ? image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'good' })
    : image
  return `data:image/jpeg;base64,${sized.toJPEG(72).toString('base64')}`
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs) })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

interface PickerPreview {
  ownerWebContentsId: number
  requesting: WebContents
  tabBySourceId: Map<string, number>
  previewing?: WebContents
}

const pickerPreviews = new Map<string, PickerPreview>()
// A background tab needs a moment to lay out and paint its first frame.
const FIRST_PREVIEW_DELAY_MS = 250

/** Lets the open picker (prompt) ask for live previews of the tabs it offers. */
export function openPickerPreviews(promptId: string, ownerWebContentsId: number, requesting: WebContents, tabBySourceId: Map<string, number>): void {
  pickerPreviews.set(promptId, { ownerWebContentsId, requesting, tabBySourceId })
}

export function closePickerPreviews(promptId: string): void {
  const preview = pickerPreviews.get(promptId)
  if (!preview) return
  pickerPreviews.delete(promptId)
  if (preview.previewing) setGuestPreviewPainted(preview.previewing, false)
}

async function captureTabPreview(contents: WebContents): Promise<string | undefined> {
  if (contents.isDestroyed()) return undefined
  try {
    return thumbnailDataUrl(await withTimeout(contents.capturePage(), 1_500))
  } catch {
    return undefined
  }
}

/**
 * Waits until a tab that has just started painting in the background has
 * produced a frame. Tab capture that starts before the first frame waits for
 * the page to change, which a static page never does.
 */
export async function waitForTabFrame(contents: WebContents, timeoutMs = 1_500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!contents.isDestroyed() && Date.now() < deadline) {
    try {
      const image = await withTimeout(contents.capturePage(), Math.max(100, deadline - Date.now()))
      if (image && !image.isEmpty()) return true
    } catch {
      // Not painted yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

/**
 * A current image of the tab selected in the picker. The tab is painted
 * (laid out behind the visible tab) while it stays selected, so repeated
 * calls give a live-updating preview; an empty sourceId ends the preview.
 */
export async function previewPickerTab(sender: WebContents, promptId: string, sourceId: string): Promise<string | undefined> {
  const preview = pickerPreviews.get(promptId)
  if (!preview || preview.ownerWebContentsId !== sender.id) return undefined
  const tabId = sourceId ? preview.tabBySourceId.get(sourceId) : undefined
  const tab = tabId === undefined || preview.requesting.isDestroyed()
    ? undefined
    : shareableTabsFor(preview.requesting).find((candidate) => candidate.contents.id === tabId)?.contents
  if (preview.previewing && preview.previewing !== tab) {
    setGuestPreviewPainted(preview.previewing, false)
    preview.previewing = undefined
  }
  if (!tab) return undefined
  if (preview.previewing !== tab) {
    preview.previewing = tab
    setGuestPreviewPainted(tab, true)
    await new Promise((resolve) => setTimeout(resolve, FIRST_PREVIEW_DELAY_MS))
  }
  if (pickerPreviews.get(promptId) !== preview || preview.previewing !== tab) return undefined
  return await captureTabPreview(tab)
}

/**
 * On a Wayland desktop, listing windows or screens opens the desktop portal's
 * own dialog. Vast then offers one entry per kind that opens that dialog
 * only when the person chooses it, instead of before the picker appears.
 */
export function desktopSourcesNeedSystemPicker(): boolean {
  if (process.platform !== 'linux') return false
  const ozone = app.commandLine.getSwitchValue('ozone-platform')
  if (ozone === 'x11') return false
  if (ozone === 'wayland') return true
  return process.env.XDG_SESSION_TYPE === 'wayland' || Boolean(process.env.WAYLAND_DISPLAY)
}

export interface DesktopShareSource {
  source: Electron.DesktopCapturerSource
  kind: Exclude<ScreenShareSourceKind, 'tab'>
  thumbnailDataUrl?: string
  iconUrl?: string
}

export async function desktopShareSources(): Promise<DesktopShareSource[]> {
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: THUMBNAIL_WIDTH, height: THUMBNAIL_HEIGHT },
    fetchWindowIcons: true
  })
  return sources.slice(0, MAX_DESKTOP_SOURCES).map((source) => ({
    source,
    kind: source.id.startsWith('screen:') ? 'screen' as const : 'window' as const,
    thumbnailDataUrl: thumbnailDataUrl(source.thumbnail),
    iconUrl: source.appIcon && !source.appIcon.isEmpty() ? source.appIcon.resize({ width: 32, height: 32 }).toDataURL() : undefined
  }))
}

/** After a Wayland portal entry is chosen: the portal returns the one source picked there. */
export async function systemPickedSource(kind: Exclude<ScreenShareSourceKind, 'tab'>): Promise<Electron.DesktopCapturerSource | undefined> {
  const sources = await desktopCapturer.getSources({ types: [kind], thumbnailSize: { width: 0, height: 0 } })
  return sources[0]
}

/** Why system audio cannot be shared here (Electron's loopback capture is Windows-only). */
export function systemAudioUnavailableReason(): string | undefined {
  if (process.platform === 'win32') return undefined
  return 'System audio can only be shared on Windows. To include sound, share a tab.'
}
