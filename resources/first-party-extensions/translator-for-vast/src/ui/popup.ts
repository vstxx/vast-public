import { languageName, sortByName } from '../shared/languages.ts'
import { formatBytes, t, uiLanguage } from '../shared/i18n.ts'
import { SCOPE, errorMessage, parsePageState, type DownloadProgress, type PageState, type RouteStatus } from '../shared/protocol.ts'
import { saveSettings, type DisplayMode, type Settings } from '../shared/settings.ts'
import { h, localize, onEngineEvents, request } from './common.ts'

interface TabInfo {
  supported: boolean
  tabId?: number
  host?: string
  detected?: { language: string | null; reliable: boolean }
  state?: PageState | null
  blocked?: boolean
  target: string
  sources: string[]
  targets: string[]
  settings: Settings
}

const language = uiLanguage()
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const view = {
  source: $<HTMLSelectElement>('source'),
  target: $<HTMLSelectElement>('target'),
  action: $<HTMLButtonElement>('action'),
  restore: $<HTMLButtonElement>('restore'),
  retryRoute: $<HTMLButtonElement>('retry-route'),
  status: $<HTMLParagraphElement>('status'),
  download: $<HTMLDivElement>('download'),
  downloadText: $<HTMLParagraphElement>('download-text'),
  downloadButton: $<HTMLButtonElement>('download-button'),
  downloadCancel: $<HTMLButtonElement>('download-cancel'),
  downloadBar: $<HTMLDivElement>('download-bar'),
  controls: $<HTMLDivElement>('controls'),
  display: $<HTMLDivElement>('display'),
  always: $<HTMLInputElement>('always'),
  alwaysLabel: $<HTMLSpanElement>('always-label'),
  never: $<HTMLInputElement>('never'),
  neverLabel: $<HTMLSpanElement>('never-label'),
  settings: $<HTMLButtonElement>('open-settings')
}

let info: TabInfo | null = null
let route: RouteStatus | null = null
let page: PageState | null = null
let pageRevision = 0
let routeRevision = 0
let routeError = ''
let notice: { text: string; error: boolean } | null = null
let acting = false
let cancelling = false
let pendingDownload: RouteStatus | null = null
let settingsWrite = Promise.resolve()
const loadedByPair = new Map<string, number>()

const name = (code: string) => languageName(code, language)

function fillSelect(select: HTMLSelectElement, codes: string[], selected: string, auto?: string | null): void {
  const options = sortByName(codes, language).map((code) => h('option', { value: code, selected: code === selected }, name(code)))
  if (auto !== undefined) options.unshift(h('option', { value: '', selected: selected === '' }, auto ? t('detected', { language: name(auto) }) : t('unknownLanguage')))
  select.replaceChildren(...options)
}

function source(): string | null {
  return view.source.value || info?.detected?.language || null
}

function setStatus(text: string, error = false): void {
  view.status.textContent = text
  view.status.classList.toggle('error', error)
}

function showingOriginalAction(): boolean {
  return page?.status === 'translated' && !page.error && page.source === source() &&
    page.target === view.target.value && (page.displayMode ?? info?.settings.displayMode) === info?.settings.displayMode
}

function render(): void {
  if (!info) return
  const src = source()
  const target = view.target.value
  const restoring = showingOriginalAction()
  const translating = page?.status === 'translating' || page?.status === 'restoring'
  view.source.disabled = view.target.disabled = Boolean(pendingDownload)
  view.action.disabled = true
  view.action.classList.toggle('primary', !restoring && !translating)
  view.action.textContent = translating ? t('cancel') : restoring ? t('showOriginal') : t('translatePage')
  view.restore.hidden = page?.status !== 'translated' || restoring
  view.restore.disabled = acting || Boolean(pendingDownload)
  view.retryRoute.hidden = !routeError
  view.download.hidden = true

  if (!info.supported) return setStatus(t('pageUnsupported'))
  if (translating && !pendingDownload) {
    view.action.disabled = acting || page?.status === 'restoring'
    return setStatus(notice?.text ?? t('translating', { done: page!.done, total: Math.max(page!.total, page!.done) }), notice?.error)
  }

  if (routeError) setStatus(routeError, true)
  else if (notice) setStatus(notice.text, notice.error)
  else if (page?.error) setStatus(t('errorGeneric', { error: page.error }), true)
  else if (!src) setStatus(t('unknownLanguage'))
  else if (src === target) setStatus(t('pageAlreadyTarget', { language: name(target) }))
  else if (page?.status === 'translated') setStatus(t('translated', { done: page.done }))
  else if (page?.kept) setStatus(t('translatedKept', { kept: page.kept }))
  else setStatus('')

  if (restoring && !pendingDownload) {
    view.action.disabled = acting
    return
  }
  const current = pendingDownload ?? route
  if (!current || current.source !== src || current.target !== target) return
  if (!current.available) {
    if (!notice) setStatus(t('noRoute', { source: name(src), target: name(target) }))
    return
  }
  if (!current.installed) {
    view.download.hidden = false
    view.downloadText.textContent = `${t('downloadNeeded', { source: name(current.source), target: name(current.target) })}${current.pivot ? ` ${t('downloadPivot')}` : ''}`
    view.downloadButton.hidden = Boolean(pendingDownload)
    view.downloadCancel.hidden = view.downloadBar.hidden = !pendingDownload
    view.downloadCancel.disabled = cancelling
    view.downloadButton.textContent = t('downloadAction', { size: formatBytes(current.downloadBytes) })
    return
  }
  view.action.disabled = acting
  if (!view.status.textContent) setStatus(t('offlineReady'))
}

async function refreshRoute(): Promise<void> {
  const revision = ++routeRevision
  const src = source()
  const target = view.target.value
  route = null
  routeError = ''
  render()
  if (!info?.supported || !src || src === target) return
  try {
    const result = await request<RouteStatus>('ui:route', { source: src, target })
    if (revision !== routeRevision) return
    route = result
  } catch (error) {
    if (revision !== routeRevision) return
    routeError = errorMessage(error)
  }
  render()
}

function renderToggles(): void {
  if (!info) return
  const src = source()
  view.controls.hidden = !info.supported
  for (const button of view.display.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.mode === info.settings.displayMode))
  view.always.parentElement!.hidden = !src || src === view.target.value
  if (src) {
    view.alwaysLabel.textContent = t('alwaysTranslateLanguage', { language: name(src) })
    view.always.checked = info.settings.alwaysTranslate.includes(src)
  }
  view.never.parentElement!.hidden = !info.host
  view.neverLabel.textContent = t('neverTranslateSite', { site: info.host ?? '' })
  view.never.checked = Boolean(info.blocked)
}

function updateSettings(patch: Partial<Settings>): void {
  if (!info) return
  info.settings = { ...info.settings, ...patch }
  renderToggles()
  render()
  settingsWrite = settingsWrite.then(async () => {
    await saveSettings(patch)
    await request('ui:settings-changed')
  }).catch((error: unknown) => {
    notice = { text: errorMessage(error), error: true }
    render()
  })
}

async function start(): Promise<void> {
  localize()
  try {
    info = await request<TabInfo>('ui:tab')
  } catch (error) {
    setStatus(errorMessage(error), true)
    return
  }
  page = info.state ?? null
  const detected = info.detected?.language ?? null
  const chosenSource = page?.source && page.source !== detected ? page.source : ''
  fillSelect(view.source, info.sources, chosenSource, detected)
  fillSelect(view.target, info.targets, page?.target ?? info.target)
  renderToggles()
  render()
  await refreshRoute()
}

function languageChanged(): void {
  notice = null
  renderToggles()
  void refreshRoute()
}

view.retryRoute.addEventListener('click', () => void refreshRoute())
view.source.addEventListener('change', languageChanged)
view.target.addEventListener('change', () => {
  updateSettings({ targetLanguage: view.target.value })
  languageChanged()
})

async function changePage(restore: boolean): Promise<void> {
  if (info?.tabId === undefined || acting) return
  const src = source()
  if (!restore && !src) return
  const revision = pageRevision
  notice = null
  acting = true
  render()
  try {
    const result = restore
      ? await request<PageState>('ui:restore', { tabId: info.tabId })
      : await request<PageState>('ui:translate', { tabId: info.tabId, source: src, target: view.target.value, displayMode: info.settings.displayMode })
    if (revision === pageRevision) page = result
  } catch (error) {
    notice = { text: errorMessage(error), error: true }
  } finally {
    acting = false
    render()
  }
}

view.action.addEventListener('click', () => void changePage(page?.status === 'translating' || showingOriginalAction()))
view.restore.addEventListener('click', () => void changePage(true))

view.downloadButton.addEventListener('click', async () => {
  if (!route || pendingDownload) return
  const { source: src, target } = route
  pendingDownload = route
  loadedByPair.clear()
  ;(view.downloadBar.firstElementChild as HTMLElement).style.width = '0%'
  notice = null
  render()
  try {
    route = await request<RouteStatus>('ui:download', { source: src, target })
    notice = null
  } catch (error) {
    const cancelled = (error as { code?: string }).code === 'cancelled'
    notice = { text: cancelled ? t('downloadCancelled') : t('downloadFailed', { error: errorMessage(error) }), error: !cancelled }
    await refreshRoute()
  } finally {
    pendingDownload = null
    cancelling = false
    render()
  }
})

view.downloadCancel.addEventListener('click', async () => {
  if (!pendingDownload || cancelling) return
  cancelling = true
  render()
  try {
    const { source, target } = pendingDownload
    const result = await request<{ cancelled: boolean }>('ui:cancel-route-download', { source, target })
    if (!result.cancelled) cancelling = false
  } catch (error) {
    cancelling = false
    notice = { text: errorMessage(error), error: true }
  }
  render()
})

view.display.addEventListener('click', (event) => {
  const mode = (event.target as HTMLElement).closest('button')?.dataset.mode as DisplayMode | undefined
  if (mode) {
    notice = null
    updateSettings({ displayMode: mode })
  }
})

view.always.addEventListener('change', () => {
  const src = source()
  if (!info || !src) return
  const list = new Set(info.settings.alwaysTranslate)
  if (view.always.checked) list.add(src)
  else list.delete(src)
  updateSettings({ alwaysTranslate: [...list] })
})

view.never.addEventListener('change', () => {
  if (!info?.host) return
  const host = info.host.replace(/^www\./, '')
  const list = new Set(info.settings.neverTranslateSites)
  if (view.never.checked) list.add(host)
  else list.delete(host)
  info.blocked = view.never.checked
  updateSettings({ neverTranslateSites: [...list] })
})

// Vast shows extension pages inside its own surface. Navigate within that surface so settings
// remain reachable even when ECE does not open a Chrome options tab.
view.settings.addEventListener('click', () => { location.href = chrome.runtime.getURL('options.html') })

onEngineEvents({
  progress(progress: DownloadProgress) {
    if (!pendingDownload?.hops.some((hop) => !hop.installed && hop.pairKey === progress.pairKey)) return
    loadedByPair.set(progress.pairKey, progress.loadedBytes)
    const total = pendingDownload.downloadBytes
    const done = [...loadedByPair.values()].reduce((sum, value) => sum + value, 0)
    ;(view.downloadBar.firstElementChild as HTMLElement).style.width = `${Math.min(100, Math.round(done / Math.max(1, total) * 100))}%`
    if (progress.phase === 'download' && !cancelling) {
      notice = { text: t('downloading', { loaded: formatBytes(done), total: formatBytes(total) }), error: false }
      render()
    }
  }
})

// Progress of the page translation comes straight from the tab's content script.
chrome.runtime.onMessage.addListener((message: unknown, sender) => {
  if (sender.id !== chrome.runtime.id || sender.tab?.id !== info?.tabId || sender.frameId !== 0) return false
  const value = message as { scope?: string; type?: string; state?: unknown }
  if (value?.scope !== SCOPE || value.type !== 'content:state') return false
  const state = parsePageState(value.state)
  if (state) {
    pageRevision += 1
    page = state
    render()
  }
  return false
})

void start()
