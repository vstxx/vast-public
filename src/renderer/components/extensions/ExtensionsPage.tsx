import { AlertTriangle, BadgeCheck, ChevronDown, Code2, Compass, ExternalLink, FolderOpen, Loader2, PackagePlus, Puzzle, RefreshCw, Search } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { VastExtensionInfo, VastExtensionMutationResult } from '../../../shared/types'
import type { VastNativePermission } from '../../../shared/extension-native-api'
import type { ExtensionPackagePreview, VastHubCatalogItem, VastHubCatalogResult } from '../../../shared/extension-marketplace'
import { useBrowserRuntime } from '../../app/browser-runtime'
import { InternalEmptyState, InternalLoadingSkeleton, InternalPageHero, InternalPageShell } from '../internal/InternalPage'
import { useVastConfirm } from '../ui/useVastConfirm'
import { installDetail } from './install-review'

const DEVELOPER_MODE_KEY = 'vast.extensions.developer-mode'
const EXTENSION_PUBLISHER_URL = 'https://extensions.vastbrowser.com/dashboard'
const MANAGED_EXTENSION_ID = /^[a-p]{32}$/

function hostLabel(value: string): string { return value === '<all_urls>' ? 'All websites' : value }
function kindLabel(kind: VastExtensionInfo['kind']): string { return kind === 'chrome' ? 'Chrome' : kind === 'vast' ? 'Vast Native' : 'Chrome + Vast' }
function sourceLabel(extension: VastExtensionInfo): string {
  if (extension.source === 'bundled') return 'From Vast Extensions'
  if (extension.source === 'upstream') return 'Installed from upstream'
  if (extension.source === 'cws') return 'From Chrome Web Store'
  if (extension.source === 'hub') return 'From Vast Extensions'
  if (extension.source === 'local-vext') return extension.trust === 'official' ? 'Verified package installed from file' : 'Local package'
  if (extension.source === 'local-chromium') return 'Local / Unverified · Imported from Chromium'
  return 'Developer extension'
}

type StatusTone = 'neutral' | 'warning' | 'error'
/** Only what differs from normal is shown: an enabled, compatible, up-to-date extension has no status line. */
function extensionStatuses(extension: VastExtensionInfo, hasError: boolean): Array<{ label: string; tone: StatusTone }> {
  const statuses: Array<{ label: string; tone: StatusTone }> = []
  if (extension.compatibility === 'partial') statuses.push({ label: 'Partial compatibility', tone: 'warning' })
  if (extension.compatibility === 'unsupported') statuses.push({ label: 'Unsupported configuration', tone: 'error' })
  if (extension.native.state === 'pending-permission') statuses.push({ label: 'Needs permission review', tone: 'warning' })
  // An error message below says it already; "Needs attention" only stands in when there is none.
  else if (!hasError && (extension.native.state === 'error' || extension.runtimeState === 'error')) statuses.push({ label: 'Needs attention', tone: 'error' })
  const updates: Partial<Record<VastExtensionInfo['update']['state'], { label: string; tone: StatusTone }>> = {
    checking: { label: 'Checking for update…', tone: 'neutral' },
    available: { label: 'Update available', tone: 'neutral' },
    updating: { label: 'Updating…', tone: 'neutral' },
    'pending-approval': { label: 'Update needs approval', tone: 'warning' },
    failed: { label: 'Update failed', tone: 'error' }
  }
  const update = updates[extension.update.state]
  if (update) statuses.push(update)
  return statuses
}
const statusToneClass: Record<StatusTone, string> = { neutral: 'text-vast-soft', warning: 'text-amber-200', error: 'text-rose-300' }

function Detail({ label, value, wide = false }: { label: string; value: string; wide?: boolean }): JSX.Element {
  return <div className={`min-w-0 ${wide ? 'md:col-span-2' : ''}`}><dt className="text-vast-soft">{label}</dt><dd className="mt-0.5 wrap-break-word leading-5 text-white/85">{value}</dd></div>
}

interface ExtensionCardProps {
  extension: VastExtensionInfo
  developerMode: boolean
  busy: boolean
  onToggle: () => void
  onReload: () => void
  onRemove: () => void
  onApprove: () => void
  onPermission: (permission: VastNativePermission, granted: boolean) => void
  onApproveUpdate: () => void
}

/** One row of the installed list: icon, name and what it does, the switch; actions stay quiet until needed. */
function ExtensionCard({ extension, developerMode, busy, onToggle, onReload, onRemove, onApprove, onPermission, onApproveUpdate }: ExtensionCardProps): JSX.Element {
  const displayedError = extension.update.error ?? extension.native.error ?? extension.error
  const statuses = extensionStatuses(extension, Boolean(displayedError))
  return <article className="extension-row internal-page-enter" data-extension-id={extension.id}>
    <div className="flex min-w-0 items-start gap-4">
      <div className="grid h-10 w-10 shrink-0 place-items-center overflow-hidden text-vast-soft">{extension.iconDataUrl ? <img src={extension.iconDataUrl} alt="" className="h-10 w-10 object-contain" /> : <Puzzle className="h-6 w-6" />}</div>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-2">
          <h2 className="truncate text-[15px] font-semibold tracking-tight text-white">{extension.name}</h2>
          {extension.trust === 'official' && <BadgeCheck className="h-3.5 w-3.5 shrink-0 self-center text-vast-soft" aria-label="Verified Vast package" />}
          <span className="shrink-0 text-xs text-vast-soft">{extension.version}</span>
        </div>
        <p className="mt-0.5 line-clamp-2 max-w-3xl text-sm leading-5 text-vast-soft">{extension.description || extension.publisherName || sourceLabel(extension)}</p>
        {statuses.length > 0 && <p className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs font-medium">{statuses.map((status) => <span key={status.label} className={statusToneClass[status.tone]}>{status.label}</span>)}</p>}
      </div>
      <button type="button" role="switch" aria-checked={extension.enabled} aria-label={`${extension.enabled ? 'Disable' : 'Enable'} ${extension.name}`} disabled={busy} onClick={onToggle} className={`extensions-enabled-switch mt-1 shrink-0 ${extension.enabled ? 'is-active' : ''}`}><span /></button>
    </div>

    <div className="pl-14">
      {displayedError && <p role="alert" className="mt-3 flex items-start gap-2 text-xs leading-5 text-rose-300"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span>{displayedError}</span></p>}
      {extension.update.state === 'pending-approval' && <div className="mt-3 flex flex-wrap items-center gap-3 text-xs"><span className="text-amber-200">Version {extension.update.availableVersion} asks for more access. This version stays active until you approve.</span><button type="button" disabled={busy} onClick={onApproveUpdate} className="vast-button vast-button--secondary vast-button--xs">Review update</button></div>}
      {extension.native.requestedPermissions.length > 0 && <div className="mt-3">
        <div className="flex items-center gap-3"><span className="text-xs font-semibold text-white">Vast permissions</span>{extension.native.state === 'pending-permission' && <button type="button" disabled={busy} onClick={onApprove} className="vast-button vast-button--secondary vast-button--xs">Review & approve</button>}</div>
        <div className="mt-1.5 divide-y divide-white/6">{extension.native.permissionDetails.map((permission) => { const granted = extension.native.grantedPermissions.includes(permission.id); return <label key={permission.id} className="flex items-center justify-between gap-3 py-2"><span className="min-w-0"><span className="block text-xs text-white">{permission.title}</span><span className="block text-xs text-vast-soft">{permission.description}</span></span><input type="checkbox" role="switch" className="settings-switch" aria-label={`${granted ? 'Revoke' : 'Allow'} ${permission.title}`} checked={granted} disabled={busy} onChange={(event) => onPermission(permission.id, event.target.checked)} /></label> })}</div>
      </div>}
      <details className="group mt-2">
        <summary className="extension-row__actions">
          <span className="extension-row__action inline-flex items-center gap-1">Details<ChevronDown className="h-3 w-3 transition group-open:rotate-180" /></span>
          {developerMode && extension.source === 'unpacked' && <button type="button" disabled={busy} onClick={(event) => { event.preventDefault(); onReload() }} className="extension-row__action">Reload</button>}
          {extension.removable && <button type="button" disabled={busy} onClick={(event) => { event.preventDefault(); onRemove() }} className="extension-row__action extension-row__action--danger">Remove</button>}
        </summary>
        <dl className="mt-2 grid gap-x-6 gap-y-2.5 pb-1 text-xs md:grid-cols-2"><Detail label="Publisher" value={extension.publisherName || '—'} /><Detail label="Install source" value={sourceLabel(extension)} /><Detail label="Type" value={kindLabel(extension.kind)} /><Detail label="Extension ID" value={extension.id} />{extension.category && <Detail label="Category" value={extension.category} />}<Detail label="Chrome runtime" value={`${extension.chrome.state} · ${extension.chrome.loadedSessionCount}/${extension.chrome.eligibleSessionCount} persistent sessions`} /><Detail label="Vast integration" value={`${extension.native.state}${extension.native.apiVersion ? ` · API v${extension.native.apiVersion}` : ''}`} /><Detail label="Manifest" value={`Version ${extension.manifestVersion}`} /><Detail label="Chrome permissions" value={extension.permissions.join(', ') || 'None'} /><Detail label="Website access" value={extension.hostPermissions.map(hostLabel).join(', ') || 'Only declared content-script sites'} /><Detail label="Updates" value={extension.firstParty ? 'Updated with Vast' : extension.update.state.replaceAll('-', ' ')} />{developerMode && <Detail label="Installed path" value={extension.path} wide />}{extension.compatibilityWarnings.length > 0 && <Detail label="Compatibility notes" value={extension.compatibilityWarnings.join(' · ')} wide />}</dl>
      </details>
    </div>
  </article>
}

function CatalogCard({ item, busy, onInstall }: { item: VastHubCatalogItem; busy: boolean; onInstall: () => void }): JSX.Element {
  return <article className="extensions-flat-card vast-glass-panel flex min-h-56 flex-col rounded-panel p-5"><div className="flex items-start gap-3"><div className="grid h-10 w-10 shrink-0 place-items-center overflow-hidden text-vast-soft">{item.iconUrl ? <img src={item.iconUrl} alt="" className="h-10 w-10 object-contain" /> : <Puzzle className="h-6 w-6" />}</div><div className="min-w-0"><h3 className="truncate font-semibold text-white">{item.name}</h3><p className="mt-1 truncate text-xs text-vast-soft">{item.publisher.name}{item.publisher.verified ? ' · Verified' : ''}</p></div></div><p className="mt-4 line-clamp-3 flex-1 text-sm leading-6 text-vast-soft">{item.summary}</p><div className="mt-4 flex items-center justify-between gap-3 border-t border-white/6 pt-4"><span className="text-[11px] font-medium text-white/55">{item.kind === 'hybrid' ? 'Chrome + Vast' : item.kind === 'vast' ? 'Vast Native' : 'Chrome'} · {item.version}</span><button type="button" disabled={busy || item.installed} onClick={onInstall} aria-label={`Install ${item.name}`} className="vast-button vast-button--secondary vast-button--sm disabled:opacity-50">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <PackagePlus className="h-4 w-4" />}{item.installed ? 'Installed' : 'Install'}</button></div></article>
}

export function ExtensionsPage({ requestedInstallId, requestedExtensionId }: { requestedInstallId?: string; requestedExtensionId?: string }): JSX.Element {
  const runtime = useBrowserRuntime()
  const confirm = useVastConfirm()
  const [tab, setTab] = useState<'installed' | 'explore'>('installed')
  const [extensions, setExtensions] = useState<VastExtensionInfo[]>([])
  const [catalog, setCatalog] = useState<VastHubCatalogResult | null>(null)
  const [query, setQuery] = useState('')
  const [cwsUrl, setCwsUrl] = useState('')
  const [category, setCategory] = useState('')
  const [loading, setLoading] = useState(true)
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [catalogError, setCatalogError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [developerMode, setDeveloperMode] = useState(() => localStorage.getItem(DEVELOPER_MODE_KEY) === '1')
  const handledDeepLink = useRef<string | null>(null)
  const catalogRequested = useRef(false)
  const catalogRequestId = useRef(0)
  const catalogRequestStartedAt = useRef(0)
  const queryRef = useRef(query)
  const categoryRef = useRef(category)
  queryRef.current = query
  categoryRef.current = category

  const refresh = useCallback(async (): Promise<void> => { const result = await window.vast.extensions.list(); if (result.ok) { setExtensions(result.extensions ?? []); setError(null) } else setError(result.error ?? 'Could not load installed extensions.'); setLoading(false) }, [])
  const loadCatalog = useCallback(async (nextQuery?: string, nextCategory?: string): Promise<void> => {
    const requestId = ++catalogRequestId.current
    catalogRequestStartedAt.current = Date.now()
    const resolvedQuery = nextQuery ?? queryRef.current
    const resolvedCategory = nextCategory ?? categoryRef.current
    setCatalogLoading(true)
    const result = await window.vast.extensions.catalog({
      query: resolvedQuery || undefined,
      category: resolvedCategory || undefined,
      page: 1,
      sort: resolvedQuery ? 'updated' : 'popular'
    })
    if (requestId !== catalogRequestId.current) return
    if (result.ok && result.catalog) {
      setCatalog(result.catalog)
      setCatalogError(null)
    } else {
      setCatalogError(result.error ?? 'Vast Extensions is currently unavailable.')
    }
    setCatalogLoading(false)
  }, [])
  useEffect(() => {
    void refresh()
    return window.vast.extensions.onChanged(() => {
      void refresh()
      if (catalogRequested.current) void loadCatalog()
    })
  }, [loadCatalog, refresh])
  useEffect(() => {
    if (tab !== 'explore') return
    catalogRequested.current = true
    void loadCatalog()
    const refreshVisibleCatalog = (): void => {
      if (document.visibilityState === 'visible' && Date.now() - catalogRequestStartedAt.current > 2_000) void loadCatalog()
    }
    window.addEventListener('focus', refreshVisibleCatalog)
    document.addEventListener('visibilitychange', refreshVisibleCatalog)
    return () => {
      window.removeEventListener('focus', refreshVisibleCatalog)
      document.removeEventListener('visibilitychange', refreshVisibleCatalog)
    }
  }, [loadCatalog, tab])

  const run = useCallback(async (key: string, operation: () => Promise<VastExtensionMutationResult>): Promise<void> => { setBusyId(key); setError(null); try { const result = await operation(); if (!result.ok) setError(result.error ?? 'The extension operation failed.'); await refresh() } catch (operationError) { setError(operationError instanceof Error ? operationError.message : 'The extension operation failed.') } finally { setBusyId(null) } }, [refresh])
  const confirmPreview = useCallback(async (preview: ExtensionPackagePreview): Promise<void> => { const approved = await confirm(`${preview.isUpdate ? 'Update' : 'Install'} ${preview.name}?`, installDetail(preview), preview.isUpdate ? 'Update' : 'Install'); if (!approved) { await window.vast.extensions.cancelInstall(preview.token); return } await run(preview.extensionId, () => window.vast.extensions.confirmInstall(preview.token)); setTab('installed') }, [confirm, run])
  const prepareHub = useCallback(async (id: string): Promise<void> => { setBusyId(id); setCatalogError(null); try { const result = await window.vast.extensions.prepareHubInstall(id); if (!result.ok || !result.preview) { setCatalogError(result.error ?? 'Could not prepare extension installation.'); return } await confirmPreview(result.preview) } finally { setBusyId(null) } }, [confirmPreview])
  useEffect(() => { if (!requestedInstallId || handledDeepLink.current === requestedInstallId || !MANAGED_EXTENSION_ID.test(requestedInstallId)) return; handledDeepLink.current = requestedInstallId; setTab('explore'); void prepareHub(requestedInstallId) }, [prepareHub, requestedInstallId])
  useEffect(() => {
    if (loading || !requestedExtensionId || !MANAGED_EXTENSION_ID.test(requestedExtensionId) || !extensions.some((extension) => extension.id === requestedExtensionId)) return
    setTab('installed')
    const frame = window.requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-extension-id="${requestedExtensionId}"]`)?.scrollIntoView({ block: 'center' }))
    return () => window.cancelAnimationFrame(frame)
  }, [extensions, loading, requestedExtensionId])

  const installPackage = async (): Promise<void> => { setBusyId('package'); const result = await window.vast.extensions.installPackage(); setBusyId(null); if (!result.ok) { setError(result.error ?? 'Could not read extension package.'); return } if (result.preview) await confirmPreview(result.preview) }
  const prepareCws = async (listingUrl = cwsUrl, busyKey = 'cws'): Promise<void> => {
    setBusyId(busyKey)
    setError(null)
    try {
      const result = await window.vast.extensions.prepareCwsInstall(listingUrl.trim())
      if (!result.ok || !result.preview) { setError(result.error ?? 'Could not prepare Chrome Web Store installation.'); return }
      await confirmPreview(result.preview)
      setCwsUrl('')
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not prepare Chrome Web Store installation.') }
    finally { setBusyId(null) }
  }
  const remove = async (extension: VastExtensionInfo): Promise<void> => { const detail = extension.source === 'unpacked' ? 'Vast will unload it and forget the installation. The developer source directory will not be deleted.' : extension.source === 'bundled' ? 'Vast will remove this extension from Installed. You can install it again from Explore.' : 'Vast will remove the managed package, permission grants, contributions, and data stored by this extension.'; if (await confirm(`Remove ${extension.name}?`, detail, 'Remove')) await run(extension.id, () => window.vast.extensions.remove(extension.id)) }
  const approvePermissions = async (extension: VastExtensionInfo): Promise<void> => { if (await confirm(`Allow ${extension.name} to integrate with Vast?`, extension.native.permissionDetails.map((permission) => permission.title).join('\n'), 'Allow')) await run(extension.id, () => window.vast.extensions.approvePermissions(extension.id, extension.native.requestedPermissions)) }
  const setPermission = async (extension: VastExtensionInfo, permission: VastNativePermission, granted: boolean): Promise<void> => { if (granted) { const details = extension.native.permissionDetails.find((item) => item.id === permission); if (!await confirm(`Allow ${extension.name}?`, details?.description ?? permission, 'Allow')) return } await run(extension.id, () => window.vast.extensions.setPermission(extension.id, permission, granted)) }
  const checkUpdates = async (id?: string): Promise<void> => { setBusyId(id ?? 'updates'); const result = await window.vast.extensions.checkForUpdates(id); if (!result.ok) setError(result.error ?? 'Could not check for updates.'); await refresh(); setBusyId(null) }
  const setDeveloper = (enabled: boolean): void => { setDeveloperMode(enabled); localStorage.setItem(DEVELOPER_MODE_KEY, enabled ? '1' : '0') }

  return <InternalPageShell className="extensions-page-surface labs-page-surface bg-[#070707] p-5 lg:p-6" data-testid="extensions-page"><div className="mx-auto max-w-7xl space-y-5">
    <InternalPageHero title="Extensions" actions={<div className="flex w-full flex-col items-stretch gap-2.5 lg:w-auto lg:items-end"><div className="flex w-full flex-wrap items-center justify-end gap-2 lg:w-auto"><button type="button" disabled={busyId === 'updates'} onClick={() => { void checkUpdates() }} className="vast-button vast-button--secondary vast-button--sm min-w-0 justify-center px-4"><RefreshCw className={`h-4 w-4 ${busyId === 'updates' ? 'animate-spin' : ''}`} />Check for updates</button><button type="button" role="switch" aria-checked={developerMode} data-testid="extensions-developer-mode" onClick={() => setDeveloper(!developerMode)} className={`vast-button vast-button--secondary vast-button--sm min-w-0 justify-center px-4 ${developerMode ? 'border-vast-cyan/30 text-vast-cyan' : ''}`}><Code2 className="h-4 w-4" />Developer mode<span className="text-[11px] text-vast-soft">{developerMode ? 'On' : 'Off'}</span></button>{developerMode && <><button type="button" disabled={busyId !== null} onClick={() => { void installPackage() }} className="vast-button vast-button--secondary vast-button--sm min-w-0 justify-center px-4"><PackagePlus className="h-4 w-4" />Install package</button><button type="button" disabled={busyId !== null} onClick={() => { void run('load', () => window.vast.extensions.loadUnpacked()) }} className="vast-button vast-button--secondary vast-button--sm min-w-0 justify-center px-4" data-testid="load-unpacked-extension"><FolderOpen className="h-4 w-4" />Load unpacked</button></>}</div><div role="tablist" aria-label="Extension sections" className="extensions-tablist"><button type="button" role="tab" aria-selected={tab === 'installed'} onClick={() => setTab('installed')} className={`extensions-tab ${tab === 'installed' ? 'is-active' : ''}`}>Installed</button><button type="button" role="tab" aria-selected={tab === 'explore'} onClick={() => setTab('explore')} className={`extensions-tab ${tab === 'explore' ? 'is-active' : ''}`}>Explore</button></div></div>} />

    {tab === 'explore' && error && <div role="alert" className="rounded-card border border-red-400/15 bg-red-400/[0.07] px-4 py-3 text-sm text-red-100">{error}</div>}
    <form onSubmit={(event) => { event.preventDefault(); void prepareCws() }} className="vast-glass-panel rounded-panel p-4" aria-label="Install from Chrome Web Store">
      <label htmlFor="cws-listing-url" className="block text-sm font-semibold text-white">Install from Chrome Web Store</label>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        <input id="cws-listing-url" type="url" required value={cwsUrl} onChange={(event) => setCwsUrl(event.target.value.slice(0, 4096))} placeholder="https://chromewebstore.google.com/detail/..." className="min-w-0 flex-1 rounded-control border border-white/10 bg-black/20 px-3 py-2 text-sm text-white outline-none focus:border-vast-cyan/50" />
        <button type="submit" disabled={busyId !== null} className="vast-button vast-button--secondary vast-button--sm justify-center">{busyId === 'cws' ? <Loader2 className="h-4 w-4 animate-spin" /> : <PackagePlus className="h-4 w-4" />}Review installation</button>
      </div>
    </form>

    {tab === 'installed' ? <>
      {error && <div role="alert" className="flex items-start gap-3 rounded-card border border-red-400/15 bg-red-400/[0.07] px-4 py-3 text-sm leading-6 text-red-100"><AlertTriangle className="mt-1 h-4 w-4 shrink-0" /><span>{error}</span></div>}
      {loading ? <InternalLoadingSkeleton title="Loading extensions" lines={4} /> : extensions.length === 0 ? <InternalEmptyState icon={Puzzle} title="No extensions installed" action={<button type="button" onClick={() => setTab('explore')} className="vast-button vast-button--secondary vast-button--sm"><Compass className="h-4 w-4" />Explore extensions</button>} /> : <section className="extension-list vast-glass-panel rounded-panel" aria-label="Installed extensions">{extensions.map((extension) => <ExtensionCard key={extension.id} extension={extension} developerMode={developerMode} busy={busyId === extension.id} onToggle={() => { void run(extension.id, () => extension.enabled ? window.vast.extensions.disable(extension.id) : window.vast.extensions.enable(extension.id)) }} onReload={() => { void run(extension.id, () => window.vast.extensions.reload(extension.id)) }} onRemove={() => { void remove(extension) }} onApprove={() => { void approvePermissions(extension) }} onPermission={(permission, granted) => { void setPermission(extension, permission, granted) }} onApproveUpdate={() => { if (extension.source === 'cws') { void prepareCws(`https://chromewebstore.google.com/detail/${extension.id}`, extension.id) } else { void run(extension.id, () => window.vast.extensions.approveUpdate(extension.id)) } }} />)}</section>}
    </> : <>
      <form onSubmit={(event) => { event.preventDefault(); void loadCatalog() }} className="extensions-search-panel vast-glass-panel"><label className="extensions-search-field"><Search className="h-4 w-4 shrink-0 text-vast-soft" /><input value={query} onChange={(event) => setQuery(event.target.value.slice(0, 128))} placeholder="Search Vast Extensions" aria-label="Search Vast Extensions" className="h-full min-w-0 flex-1 bg-transparent text-sm text-white outline-hidden placeholder:text-vast-soft" /></label><button type="submit" disabled={catalogLoading} className="extensions-search-button vast-button vast-button--secondary vast-button--sm">{catalogLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}Search</button></form>
      {catalog?.categories && <div className="flex flex-wrap gap-2" aria-label="Extension categories"><button type="button" onClick={() => { setCategory(''); void loadCatalog(query, '') }} className={`extensions-filter-chip ${!category ? 'is-active' : ''}`}>All</button>{catalog.categories.map((item) => <button key={item} type="button" onClick={() => { setCategory(item); void loadCatalog(query, item) }} className={`extensions-filter-chip ${category === item ? 'is-active' : ''}`}>{item}</button>)}</div>}
      {catalogError && <div role="alert" className="rounded-card border border-amber-400/15 bg-amber-400/6 px-4 py-3 text-sm text-amber-100">{catalogError} Installed and local extensions continue to work offline.</div>}
      {catalogLoading && !catalog ? <InternalLoadingSkeleton title="Loading Vast Extensions" lines={4} /> : catalog && catalog.items.length > 0 ? <section className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" aria-label="Vast Extensions catalog">{catalog.items.map((item) => <CatalogCard key={item.id} item={item} busy={busyId === item.id} onInstall={() => { void prepareHub(item.id) }} />)}</section> : catalog && !catalogLoading && <InternalEmptyState icon={Compass} title="No extensions found" description="Try a shorter search or another category." />}
    </>}
    <footer className="extensions-developer-footer"><button type="button" onClick={() => runtime.openUrlInNewTab(EXTENSION_PUBLISHER_URL)} className="extensions-developer-link">Developer dashboard<ExternalLink className="h-3 w-3" /></button></footer>
  </div></InternalPageShell>
}
