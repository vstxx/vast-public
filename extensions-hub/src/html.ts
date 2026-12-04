import type { ExtensionPermissionSnapshot } from '../../src/shared/extension-marketplace.ts'
import { escapeHtml, type HubSession } from './security.ts'

export interface CatalogViewItem {
  id: string
  slug: string
  name: string
  summary: string
  publisherName: string
  category: string
  kind: string
  version: string
  downloads: number
  dataPractice: 'local-only' | 'external-processing' | 'undisclosed'
  privacyPolicyUrl?: string
  remoteServices: string
  iconUrl?: string
  // Installed directly from the publisher's own distribution, so the Hub has no download count.
  upstream?: boolean
}

function downloadsLabel(item: CatalogViewItem): string {
  return item.upstream ? `Installed from ${escapeHtml(item.publisherName)}` : `${item.downloads.toLocaleString('en-US')} downloads`
}

type PageSection = 'publishers' | 'explore' | 'dashboard' | 'review' | 'reports'

const ICONS = {
  'arrow-right': '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
  'arrow-left': '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
} as const

type IconName = keyof typeof ICONS
type IconMotion = 'drop' | 'nudge' | 'forward' | ''

function svgIcon(name: IconName, motion: IconMotion = ''): string {
  return `<svg class="button__icon${motion ? ` button__icon--${motion}` : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`
}

const GITHUB_ICON = '<svg class="button__icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>'

function page(title: string, content: string, session?: HubSession, active: PageSection = 'publishers'): string {
  const navItem = (href: string, label: string, key: PageSection): string => `<a class="nav-item${active === key ? ' is-active' : ''}" href="${href}"${active === key ? ' aria-current="page"' : ''}>${label}</a>`
  const reviewNavigation = session && session.publisher.role !== 'publisher' ? `${navItem('/review', 'Review', 'review')}${navItem('/review/reports', 'Reports', 'reports')}` : ''
  const leftNavigation = `${navItem('/', 'Publishers', 'publishers')}${navItem('/explore', 'Catalog', 'explore')}${session ? navItem('/dashboard', 'Dashboard', 'dashboard') : ''}${reviewNavigation}`
  const account = session
    ? `<a class="account-pill" href="/dashboard" aria-label="Dashboard for ${escapeHtml(session.publisher.publisherName)}"><span class="account-pill__status" aria-hidden="true"></span><span>${escapeHtml(session.publisher.publisherName)}</span></a><button class="nav-item nav-item--button" data-action="logout" data-url="/auth/logout">Sign out</button>`
    : `<a class="nav-item nav-item--signin" href="/auth/github/start">${GITHUB_ICON}Sign in with GitHub</a>`

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="color-scheme" content="dark">
    <meta name="theme-color" content="#050507">
    <title>${escapeHtml(title)} · Vast Publishers</title>
    <link rel="icon" href="/vast-extensions.png" type="image/png">
    <link rel="preload" href="/InterDisplay-Light.woff2" as="font" type="font/woff2" crossorigin>
    <link rel="preload" href="/InterDisplay-Regular.woff2" as="font" type="font/woff2" crossorigin>
    <link rel="stylesheet" href="/styles.css">
    <script src="/app.js" defer></script>
  </head>
  <body>
    <div class="site-shell">
      <header class="topbar">
        <div class="topbar__inner">
          <nav class="topbar__nav topbar__nav--primary" aria-label="Primary navigation">${leftNavigation}</nav>
          <a class="brand" href="/" aria-label="Vast Extensions for Publishers home"><img class="brand__image" src="/vast-extensions-for-publishers.png" alt="Vast Extensions for Publishers"></a>
          <nav class="topbar__nav topbar__nav--right" aria-label="Publisher account">${account}</nav>
        </div>
      </header>
      <main class="wrap">${content}</main>
      <footer class="footer"><div class="footer__inner"><span class="footer__copyright">Vast-owned source is GPL-3.0-only licensed. Publisher extensions retain their own licenses.</span><nav class="footer__links" aria-label="Legal and documentation"><a href="https://docs.vastbrowser.com/extensions/extension-development/" rel="noreferrer">Documentation</a><a href="https://vastbrowser.com/legal" rel="noreferrer">Legal information</a><a href="/legal/privacy">Privacy</a><a href="/legal/copyright">Copyright/IP</a><a href="/legal/platform-terms">Platform Terms</a><a href="/legal/publisher-terms">Publisher Terms</a><a href="/legal/publishing-policy">Publishing Policy</a></nav></div></footer>
    </div>
  </body>
</html>`
}

export function publisherHomePage(session?: HubSession): string {
  const primaryAction = session
    ? `<a class="button primary button--large" href="/dashboard">Open publisher dashboard${svgIcon('arrow-right', 'forward')}</a>`
    : `<a class="button primary button--large" href="/auth/github/start?return=%2Fdashboard">${GITHUB_ICON}Start publishing with GitHub</a>`
  const secondaryAction = session && session.publisher.role !== 'publisher'
    ? `<a class="button button--quiet button--large" href="/review">Open release review${svgIcon('arrow-right', 'forward')}</a>`
    : `<a class="button button--quiet button--large" href="/explore">Browse the catalog${svgIcon('arrow-right', 'forward')}</a>`
  return page('Publisher Platform', `<section class="publisher-hero">
    <div class="publisher-hero__copy"><h1>Build for Vast.<br><span>Publish to Explore.</span></h1><p>Build an extension, send it through review, and it shows up in the catalog. All from one place.</p><div class="publisher-hero__actions">${primaryAction}${secondaryAction}</div></div>
  </section>
  <nav class="publisher-resources" aria-label="Publisher resources"><a href="https://docs.vastbrowser.com/extensions/extension-development/" rel="noreferrer"><span>Documentation</span><span aria-hidden="true">&nearr;</span></a><a href="/explore"><span>Explore the catalog</span><span aria-hidden="true">&rarr;</span></a></nav>`, session, 'publishers')
}

function card(item: CatalogViewItem): string {
  const icon = item.iconUrl
    ? `<img class="extension-icon__image" src="${escapeHtml(item.iconUrl)}" alt="" loading="lazy">`
    : `<span class="extension-icon__letter">${escapeHtml(item.name.slice(0, 1).toUpperCase())}</span>`
  return `<article class="card">
    <div class="card__top"><span class="extension-icon">${icon}</span><div class="card__badges"><span class="badge">${escapeHtml(item.kind)}</span><span class="badge badge--quiet">${escapeHtml(item.category)}</span></div></div>
    <div class="card__body"><h2><a href="/extension/${escapeHtml(item.id)}">${escapeHtml(item.name)}</a></h2><p class="muted">${escapeHtml(item.summary)}</p></div>
    <div class="card__meta"><span>By ${escapeHtml(item.publisherName)}</span><span>v${escapeHtml(item.version)}</span><span>${downloadsLabel(item)}</span></div>
    <div class="card__actions"><a class="button button--quiet" href="/extension/${escapeHtml(item.id)}">Details${svgIcon('arrow-right', 'forward')}</a></div>
  </article>`
}

export function homePage(items: CatalogViewItem[], query: string, categories: string[], session?: HubSession, selectedCategory = ''): string {
  const allHref = query ? `/explore?query=${encodeURIComponent(query)}` : '/explore'
  const categoryLinks = [`<a class="category-chip${selectedCategory ? '' : ' is-active'}" href="${allHref}">All</a>`, ...categories.map((category) => `<a class="category-chip${selectedCategory === category ? ' is-active' : ''}" href="/explore?category=${encodeURIComponent(category)}${query ? `&query=${encodeURIComponent(query)}` : ''}">${escapeHtml(category)}</a>`)].join('')
  const filtered = Boolean(query || selectedCategory)
  const emptyTitle = filtered ? 'Nothing matched that search.' : 'Nothing here yet.'
  const emptyCopy = filtered ? 'Try another phrase, or clear the category.' : 'Reviewed extensions show up here once their first release is published.'
  const body = `<section class="hero hero--catalog">
    <h1>Make Vast yours.</h1>
    <p class="hero__copy">Reviewed extensions made for Vast. They stay out of your way.</p>
    <form class="search" method="get">
      <label class="search__field"><span class="sr-only">Search extensions</span><input name="query" maxlength="128" value="${escapeHtml(query)}" aria-label="Search extensions" placeholder="Search extensions by name or publisher" autocomplete="off"></label>
      ${selectedCategory ? `<input type="hidden" name="category" value="${escapeHtml(selectedCategory)}">` : ''}
      <button class="button primary" type="submit">Search</button>
    </form>
    <nav class="category-list" aria-label="Extension categories">${categoryLinks}</nav>
  </section>
  ${items.length ? `<section class="catalog-section"><div class="section-heading"><div><h2>${filtered ? 'Search results' : 'Featured extensions'}</h2></div><span class="result-count">${items.length} ${items.length === 1 ? 'extension' : 'extensions'}</span></div><div class="grid">${items.map(card).join('')}</div></section>` : `<section class="empty-state"><span class="empty-state__mark" aria-hidden="true"></span><div><h2>${emptyTitle}</h2><p>${emptyCopy}</p></div>${filtered ? '<a class="button button--quiet" href="/explore">Clear filters</a>' : ''}</section>`}`
  return page('Extension catalog', body, session, 'explore')
}

export function detailPage(item: CatalogViewItem & { description: string; homepage?: string; sourceUrl?: string; permissions: ExtensionPermissionSnapshot }, session?: HubSession): string {
  const permissions = [...item.permissions.chrome, ...item.permissions.hosts, ...item.permissions.vast]
  const icon = item.iconUrl ? `<img class="extension-icon__image" src="${escapeHtml(item.iconUrl)}" alt="">` : `<span class="extension-icon__letter">${escapeHtml(item.name.slice(0, 1).toUpperCase())}</span>`
  return page(item.name, `<a class="breadcrumb" href="/explore"><span aria-hidden="true">←</span> Extension catalog</a>
    <section class="detail-hero">
      <div class="detail-hero__identity"><span class="extension-icon extension-icon--large">${icon}</span><div><h1>${escapeHtml(item.name)}</h1><p class="hero__copy">${escapeHtml(item.description)}</p><div class="detail-meta"><span>Published by ${escapeHtml(item.publisherName)}</span><span>Version ${escapeHtml(item.version)}</span><span>${downloadsLabel(item)}</span></div></div></div>
    </section>
    <section class="detail-grid"><article class="panel panel--content"><div class="panel__heading"><h2>Requested permissions</h2></div><div class="permissions">${permissions.length ? permissions.map((permission) => `<span>${escapeHtml(permission)}</span>`).join('') : '<span>No additional permissions</span>'}</div></article><article class="panel panel--content"><div class="panel__heading"><h2>Data practices</h2></div><p>${item.upstream ? "Published and maintained by Apple. Vast does not host or modify this extension, so its data practices are Apple's own." : item.dataPractice === 'local-only' ? 'The publisher declares that this extension processes data only on the device and does not send it to external services.' : item.dataPractice === 'external-processing' ? 'The publisher declares that this extension sends data to or processes data with external services.' : 'No current data-practice declaration is available for this legacy listing.'}</p>${item.remoteServices ? `<p><strong>Remote services:</strong> ${escapeHtml(item.remoteServices)}</p>` : ''}${item.privacyPolicyUrl ? `<a class="resource-link" rel="noreferrer" href="${escapeHtml(item.privacyPolicyUrl)}"><span>Publisher privacy policy</span><span aria-hidden="true">&nearr;</span></a>` : ''}</article><article class="panel panel--content"><div class="panel__heading"><h2>Extension resources</h2></div><div class="resource-links">${item.homepage ? `<a class="resource-link" rel="noreferrer" href="${escapeHtml(item.homepage)}"><span>Homepage</span><span aria-hidden="true">&nearr;</span></a>` : ''}${item.sourceUrl ? `<a class="resource-link" rel="noreferrer" href="${escapeHtml(item.sourceUrl)}"><span>Source code</span><span aria-hidden="true">&nearr;</span></a>` : ''}${!item.homepage && !item.sourceUrl ? '<p class="muted">No external resources supplied.</p>' : ''}${item.upstream ? '' : `<a class="resource-link" href="/report/${escapeHtml(item.id)}"><span>Report extension</span><span aria-hidden="true">&rarr;</span></a>`}</div></article></section>`, session, 'explore')
}

export interface DashboardExtension {
  id: string
  name: string
  slug: string
  status: string
  currentReleaseId?: string
  dataPractice: 'local-only' | 'external-processing' | 'undisclosed'
  privacyPolicyUrl?: string
  remoteServices: string
  releases: Array<{ id: string; version: string; status: string; createdAt: string; validation?: string[]; reviewNote?: string }>
}

export type DashboardSection = 'releases' | 'media' | 'privacy'

const dashboardHref = (id: string, section: DashboardSection = 'releases') =>
  `/dashboard?extension=${encodeURIComponent(id)}${section === 'releases' ? '' : '&amp;section=' + section}`

function dashboardStatus(): string {
  return '<p class="status dashboard-status" role="status" hidden></p>'
}

function publisherTermsPanel(accepted: boolean): string {
  return accepted ? '' : `<section class="panel terms-panel"><div class="panel__heading"><h2>Publisher Terms required</h2><p>Review and accept the current terms before publishing.</p></div><form method="post" id="accept-terms-form" class="terms-form"><label class="consent-control"><input required name="accepted" type="checkbox" value="true"><span>I have read and accept the current Publisher Terms.</span></label><div class="form-actions"><a class="button button--quiet" href="/legal/publisher-terms">Read terms</a><button class="button primary" type="submit">Accept terms</button></div>${dashboardStatus()}</form></section>`
}

function dashboardHeading(title: string, copy: string, trailing = ''): string {
  return `<section class="hero hero--workspace dashboard-heading"><div><h1>${escapeHtml(title)}</h1>${copy ? `<p class="hero__copy">${copy}</p>` : ''}</div>${trailing}</section>`
}

const dashboardBack = '<a class="breadcrumb" href="/dashboard"><span aria-hidden="true">←</span> Your extensions</a>'

function dashboardLabel(status: string): string {
  return ({
    draft: 'Draft', pending: 'In review', reviewing: 'In review', published: 'Published',
    changes: 'Changes requested', rejected: 'Rejected', yanked: 'Withdrawn', suspended: 'Suspended', removed: 'Removed'
  } as Record<string, string>)[status] ?? status
}

function dashboardActivity(extension: DashboardExtension): string {
  if (['suspended', 'removed'].includes(extension.status)) return dashboardLabel(extension.status)
  const latest = extension.releases[0]
  if (!latest) return 'Upload first release'
  if (latest.id === extension.currentReleaseId) return 'Published'
  if (latest.status === 'draft') return 'Draft ready to submit'
  return dashboardLabel(latest.status)
}

export function dashboardPage(extensions: DashboardExtension[], session: HubSession, termsAccepted: boolean): string {
  const create = `<a class="button primary" href="/dashboard?new=1">${svgIcon('plus')}New extension</a>`
  const rows = extensions.map(extension => {
    const current = extension.status === 'published' && extension.releases.find(release => release.id === extension.currentReleaseId)
    return `<li><a class="dashboard-list__row" href="${dashboardHref(extension.id)}">
      <span class="dashboard-list__name"><strong>${escapeHtml(extension.name)}</strong><small class="muted">/${escapeHtml(extension.slug)}</small></span>
      <span class="badge badge--quiet">${current ? `Live · v${escapeHtml(current.version)}` : 'Unpublished'}</span>
      <span class="dashboard-list__activity">${escapeHtml(dashboardActivity(extension))}</span>
      ${svgIcon('arrow-right', 'forward')}</a></li>`
  }).join('')
  return page('Publisher dashboard', `${dashboardHeading('Your extensions', 'Manage listings and check release status.', create)}
    ${publisherTermsPanel(termsAccepted)}
    ${rows ? `<ul class="panel dashboard-list" aria-label="Your extensions">${rows}</ul>` :
      '<div class="empty-state"><span class="empty-state__mark" aria-hidden="true"></span><div><h2>No extension listings yet.</h2><p>Create a listing to upload your first release.</p></div></div>'}`, session, 'dashboard')
}

export function dashboardCreatePage(session: HubSession, categories: string[], termsAccepted: boolean): string {
  const options = categories.map(category => `<option value="${escapeHtml(category)}">${escapeHtml(category.replaceAll('-', ' '))}</option>`).join('')
  return page('Create extension', `${dashboardBack}${dashboardHeading('Create extension', 'Add the catalog details before uploading a release package.')}
    ${publisherTermsPanel(termsAccepted)}
    <section class="panel panel--form dashboard-create"><form method="post" id="create-extension-form" class="dashboard-form"><fieldset class="form-section"><legend>Catalog details</legend><div class="form-grid"><label class="field"><span>Name</span><input required name="name" maxlength="128" placeholder="Extension name"></label><label class="field"><span>Slug</span><input required name="slug" pattern="[a-z0-9]+(?:\\-[a-z0-9]+)*" maxlength="64" placeholder="extension-name"></label><label class="field wide"><span>Extension ID <em>Optional for new projects</em></span><input name="extensionId" pattern="[a-p]{32}" minlength="32" maxlength="32" placeholder="32 letters from a to p" autocomplete="off"><small>Use the ID embedded in an existing .vext package. Leave blank to generate a new ID.</small></label><label class="field"><span>Summary</span><input required name="summary" maxlength="280" placeholder="A concise catalog description"></label><label class="field"><span>Category</span><select name="category">${options}</select></label><label class="field wide"><span>Description</span><textarea required name="description" maxlength="16000" placeholder="What does this extension add to Vast?"></textarea></label></div></fieldset><fieldset class="form-section"><legend>Privacy and links</legend><div class="form-grid"><label class="field"><span>Data practices</span><select name="dataPractice"><option value="local-only">Local processing only</option><option value="external-processing">External processing or transmission</option></select></label><label class="field"><span>Privacy policy URL <em>Required for external processing</em></span><input name="privacyPolicyUrl" type="url" placeholder="https://"></label><label class="field wide"><span>Remote services <em>Leave blank if none</em></span><textarea name="remoteServices" maxlength="2000" placeholder="Name the services and explain why they are used."></textarea></label><label class="field"><span>Homepage <em>Optional</em></span><input name="homepage" type="url" placeholder="https://"></label><label class="field"><span>Source URL <em>Optional</em></span><input name="sourceUrl" type="url" placeholder="https://github.com/"></label></div></fieldset><div class="form-actions"><a class="button button--quiet" href="/dashboard">Cancel</a><button class="button primary" type="submit"${termsAccepted ? '' : ' disabled'}>${svgIcon('plus')}Create listing</button></div>${dashboardStatus()}</form></section>`, session, 'dashboard')
}

function dashboardUpload(extensionId: string, enabled: boolean, type?: 'icon' | 'screenshot'): string {
  const title = type === 'icon' ? 'Catalog icon' : type === 'screenshot' ? 'Catalog screenshot' : 'Extension package'
  const hint = type === 'icon' ? 'Square PNG, JPEG or WebP' : type === 'screenshot' ? 'Up to five PNG, JPEG or WebP previews' : 'Upload a .vext file to validate it and save a draft.'
  const submit = type === 'icon' ? 'Upload icon' : type === 'screenshot' ? 'Add screenshot' : 'Validate package'
  const format = type ? 'image/png,image/jpeg,image/webp' : '.vext,application/vnd.vast.extension+zip'
  return `<form method="post" class="upload-form${type ? ' media-upload-form' : ''}" data-extension-id="${escapeHtml(extensionId)}"${type ? ` data-kind="${type}"` : ''}>
    <div class="upload-form__copy"><div><strong>${title}</strong><span>${hint}</span></div></div>
    <label class="file-picker"><input required type="file" accept="${format}" aria-label="${type ? 'Choose ' + type : 'Choose extension package'}"${enabled ? '' : ' disabled'}>
      <span class="file-picker__surface"><span class="file-picker__action">${type ? 'Choose image' : 'Choose package'}</span><span class="file-picker__name" data-file-name>No file selected</span></span></label>
    <button class="button ${type ? 'button--quiet' : 'primary'}" type="submit"${enabled ? '' : ' disabled'}>${submit}</button>${dashboardStatus()}</form>`
}

function dashboardPrivacy(extension: DashboardExtension, enabled: boolean): string {
  const practices = extension.dataPractice
  const localSelected = practices === 'local-only' ? ' selected' : ''
  const externalSelected = practices === 'external-processing' ? ' selected' : ''
  return `<section class="panel panel--form"><div class="panel__heading"><h2>Data practices</h2></div>
    <form method="post" class="form-grid listing-data-form" data-extension-id="${escapeHtml(extension.id)}">
      <label class="field"><span>Processing</span><select required name="dataPractice">
        ${practices === 'undisclosed' ? '<option value="" selected disabled>Select a declaration</option>' : ''}
        <option value="local-only"${localSelected}>Local processing only</option><option value="external-processing"${externalSelected}>External processing or transmission</option>
      </select></label>
      <label class="field"><span>Privacy policy URL <em>Required for external processing</em></span><input name="privacyPolicyUrl" type="url" value="${escapeHtml(extension.privacyPolicyUrl ?? '')}" placeholder="https://"></label>
      <label class="field wide"><span>Remote services</span><textarea name="remoteServices" maxlength="2000">${escapeHtml(extension.remoteServices)}</textarea></label>
      <div class="form-actions wide"><button class="button primary" type="submit"${enabled ? '' : ' disabled'}>Save data practices</button></div>
      <div class="wide">${dashboardStatus()}</div>
    </form></section>`
}

function dashboardRelease(extension: DashboardExtension, release: DashboardExtension['releases'][number], enabled: boolean): string {
  const canSubmit = ['draft', 'changes', 'rejected'].includes(release.status)
  const disclosure = extension.dataPractice !== 'undisclosed' &&
    (extension.dataPractice !== 'external-processing' || Boolean(extension.privacyPolicyUrl && extension.remoteServices))
  const date = new Date(release.createdAt).toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: 'UTC' })
  const id = escapeHtml(release.id)
  return `<details class="dashboard-release" id="${id}"${canSubmit && release === extension.releases[0] ? ' open' : ''}>
    <summary class="release"><div><strong>Version ${escapeHtml(release.version)}</strong><span class="release__date">${escapeHtml(date)}</span></div>
      <span class="badge badge--quiet">${escapeHtml(dashboardLabel(release.status))}</span><span aria-hidden="true" class="dashboard-release__chevron"></span></summary>
    <div class="dashboard-release__body">
      ${release.reviewNote ? `<div><h3>Reviewer feedback</h3><p class="muted dashboard-note">${escapeHtml(release.reviewNote)}</p></div>` : ''}
      ${release.validation?.length ? `<div><h3>Package validation</h3><ul>${release.validation.map(finding => `<li>${escapeHtml(finding)}</li>`).join('')}</ul></div>` : '<p class="status">No validation findings recorded.</p>'}
      ${canSubmit ? `<form method="post" class="dashboard-submit" data-url="/v1/publisher/releases/${id}/submit">
        ${!disclosure ? `<a class="resource-link" href="${dashboardHref(extension.id, 'privacy')}">Complete data practices before submitting${svgIcon('arrow-right')}</a>` : ''}
        <label class="consent-control"><input name="warrantyAccepted" type="checkbox" required${enabled && disclosure ? '' : ' disabled'}><span>I confirm that this release and its disclosures comply with the <a href="/legal/publisher-terms">Publisher Terms</a>.</span></label>
        <button class="button primary" type="submit"${enabled && disclosure ? '' : ' disabled'}>Submit for review</button>${dashboardStatus()}</form>` : ''}
    </div></details>`
}

export function dashboardListingPage(extension: DashboardExtension, section: DashboardSection, session: HubSession, termsAccepted: boolean): string {
  const enabled = termsAccepted && !['suspended', 'removed'].includes(extension.status)
  const tabs: Array<[DashboardSection, string]> = [['releases', 'Releases'], ['media', 'Catalog media'], ['privacy', 'Data practices']]
  const navigation = tabs.map(([key, title]) =>
    `<a class="category-chip${section === key ? ' is-active' : ''}" href="${dashboardHref(extension.id, key)}"${section === key ? ' aria-current="page"' : ''}>${title}</a>`).join('')
  const releases = `<div class="dashboard-releases">
    ${dashboardUpload(extension.id, enabled)}
    <section class="panel listing-card dashboard-history"><div class="panel__heading"><h2>Release history</h2></div>
      ${extension.releases.length ? extension.releases.map(release => dashboardRelease(extension, release, enabled)).join('') :
        '<p class="status">No releases uploaded yet.</p>'}
    </section></div>`
  const media = `<section class="panel listing-card"><div class="panel__heading"><h2>Catalog media</h2></div>
    <div class="dashboard-media">${dashboardUpload(extension.id, enabled, 'icon')}${dashboardUpload(extension.id, enabled, 'screenshot')}</div>
  </section>`
  return page(extension.name, `${dashboardBack}${dashboardHeading(extension.name, `<span class="badge">${escapeHtml(dashboardLabel(extension.status))}</span> <code class="dashboard-id">${escapeHtml(extension.id)}</code>`,
    extension.status === 'published' ? `<a class="button button--quiet" href="/extension/${escapeHtml(extension.id)}">View in catalog${svgIcon('arrow-right', 'forward')}</a>` : '')}
    ${publisherTermsPanel(termsAccepted)}
    <nav class="category-list dashboard-tabs" aria-label="Manage extension">${navigation}</nav>
    ${section === 'media' ? media : section === 'privacy' ? dashboardPrivacy(extension, enabled) : releases}`, session, 'dashboard')
}

export interface ReviewItem {
  submissionId: string
  releaseId: string
  extensionId: string
  extensionName: string
  version: string
  publisherName: string
  submittedAt: string
  summary: string
  description: string
  sourceUrl?: string
  manifest: { name: string; description: string; kind: string }
  screenshots: string[]
  validation: string[]
  permissions: ExtensionPermissionSnapshot
  addedPermissions: string[]
  publisherId: string
}

export interface ExtensionReportReviewItem {
  id: string
  extensionName: string
  publisherName: string
  category: string
  details: string
  reporterName?: string
  reporterEmail?: string
  status: 'open' | 'reviewing'
  legalHold: boolean
  createdAt: string
}

export function reviewPage(items: ReviewItem[], session: HubSession): string {
  const queue = items.map((item) => {
    const permissions = [...item.permissions.chrome, ...item.permissions.hosts, ...item.permissions.vast]
    const ownedByReviewer = item.publisherId === session.publisher.id
    const adminSelfReview = ownedByReviewer && session.publisher.role === 'admin'
    const separateReviewerRequired = ownedByReviewer && !adminSelfReview
    return `<article class="panel review-card"><div class="review-card__header"><div><div class="review-card__badges"><span class="badge">Pending review</span>${adminSelfReview ? '<span class="badge badge--admin">Admin self-review</span>' : separateReviewerRequired ? '<span class="badge">Separate reviewer required</span>' : ''}</div><h2>${escapeHtml(item.extensionName)} <span>${escapeHtml(item.version)}</span></h2><p class="meta">${escapeHtml(item.publisherName)} &middot; submitted ${escapeHtml(item.submittedAt)}</p></div><span class="review-card__id">${escapeHtml(item.submissionId)}</span></div>
      <div class="review-summary"><strong>${escapeHtml(item.summary)}</strong><p>${escapeHtml(item.description)}</p></div>
      <div class="review-grid"><div><h3>${escapeHtml(item.manifest.name)} · ${escapeHtml(item.manifest.kind)}</h3><p>${escapeHtml(item.manifest.description)}</p></div><div><h3>${item.validation.length} automated checks</h3><p>${item.validation.map(escapeHtml).join(', ') || 'No findings recorded.'}</p></div></div>
      <div class="review-resources">${item.sourceUrl ? `<a class="resource-link" rel="noreferrer" href="${escapeHtml(item.sourceUrl)}"><span>Inspect source</span><span aria-hidden="true">&nearr;</span></a>` : '<span class="status">No source URL supplied.</span>'}${item.screenshots.length ? item.screenshots.map((url, index) => `<a class="button button--quiet" rel="noreferrer" href="${escapeHtml(url)}">Screenshot ${index + 1}</a>`).join('') : '<span class="status">No screenshots supplied.</span>'}</div>
      <div class="review-permissions"><div><h3>Requested permissions</h3></div><div class="permissions">${permissions.map((permission) => `<span>${escapeHtml(permission)}</span>`).join('') || '<span>No additional permissions</span>'}</div><p>Added since the current release: ${item.addedPermissions.length ? item.addedPermissions.map(escapeHtml).join(', ') : 'none'}</p></div>
      <label class="field"><span>Reviewer note</span><textarea data-review-note="${escapeHtml(item.submissionId)}" maxlength="4000" placeholder="Add a concise note for the publisher"></textarea></label>
      ${adminSelfReview ? '<p class="admin-review-note">Administrator exception: you may approve and sign this release. The self-review is recorded in the audit log.</p>' : separateReviewerRequired ? '<p class="admin-review-note">This release belongs to your publisher identity. A different reviewer must handle it.</p>' : ''}<div class="review-actions"><button class="button primary" data-action="approve" data-review="${escapeHtml(item.submissionId)}" data-url="/v1/review/submissions/${escapeHtml(item.submissionId)}"${separateReviewerRequired ? ' disabled' : ''}>${svgIcon('check')}Approve and sign</button><button class="button button--quiet" data-action="changes" data-review="${escapeHtml(item.submissionId)}" data-url="/v1/review/submissions/${escapeHtml(item.submissionId)}"${ownedByReviewer ? ' disabled' : ''}>Request changes</button><button class="button danger" data-action="reject" data-review="${escapeHtml(item.submissionId)}" data-url="/v1/review/submissions/${escapeHtml(item.submissionId)}"${ownedByReviewer ? ' disabled' : ''}>Reject</button></div>
    </article>`
  }).join('')
  return page('Review queue', `<section class="hero hero--workspace"><div><h1>Release queue</h1><p class="hero__copy">Every approval revalidates the package, signs the official artifact, and publishes its descriptor atomically.</p></div><div class="workspace-badge"><span class="workspace-badge__dot"></span><div><strong>${items.length} pending</strong><span>Review workspace</span></div></div></section><section class="workspace-section">${queue || '<div class="empty-state"><span class="empty-state__mark empty-state__mark--clear" aria-hidden="true"></span><div><h2>The review queue is clear.</h2><p>New submissions will appear here after package validation.</p></div></div>'}</section>`, session, 'review')
}

export function messagePage(title: string, message: string, session?: HubSession): string {
  return page(title, `<section class="message-state"><span class="empty-state__mark" aria-hidden="true"></span><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><a class="button button--quiet" href="/">${svgIcon('arrow-left')}Back to Publisher Platform</a></section>`, session)
}

export function reportReviewPage(items: ExtensionReportReviewItem[], session: HubSession): string {
  const queue = items.map((item) => `<article class="panel review-card">
    <div class="review-card__header"><div><div class="review-card__badges"><span class="badge">${escapeHtml(item.category)}</span><span class="badge badge--quiet">${escapeHtml(item.status)}</span>${item.legalHold ? '<span class="badge badge--admin">Legal hold</span>' : ''}</div><h2>${escapeHtml(item.extensionName)}</h2><p class="meta">Published by ${escapeHtml(item.publisherName)} &middot; reported ${escapeHtml(item.createdAt)}</p></div><span class="review-card__id">${escapeHtml(item.id)}</span></div>
    <div class="review-summary"><p>${escapeHtml(item.details)}</p></div>
    <div class="review-grid"><div><h3>Reporter</h3><p>${escapeHtml(item.reporterName || 'Name not supplied')}</p><p>${escapeHtml(item.reporterEmail || 'Email not supplied')}</p></div><div><h3>Handling policy</h3><p>A report does not automatically delist an extension. Record an evidence-based decision and separately confirm any publisher notification.</p></div></div>
    <form class="report-review-form form-grid" data-report-id="${escapeHtml(item.id)}">
      <label class="field"><span>Decision</span><select required name="status"><option value="reviewing"${item.status === 'reviewing' ? ' selected' : ''}>Keep under review</option><option value="actioned">Actioned</option><option value="dismissed">Dismissed</option></select></label>
      <label class="field"><span>Evidence retention</span><span><input name="legalHold" type="checkbox" value="true"${item.legalHold ? ' checked' : ''}> Preserve report under legal hold</span></label>
      <label class="field wide"><span>Internal reason</span><textarea required name="reason" minlength="10" maxlength="4000" placeholder="Record the evidence reviewed and the reason for this decision."></textarea></label>
      <label class="field wide"><span><input name="publisherNotified" type="checkbox" value="true"> I confirm that the publisher has been notified outside the Hub</span></label>
      <div class="form-actions wide"><span>The action, reviewer, timestamp, legal-hold state, and notification confirmation are written to the audit trail.</span><button class="button primary" type="submit">Record decision</button></div>
    </form>
  </article>`).join('')
  return page('Extension reports', `<section class="hero hero--workspace"><div><h1>Extension reports</h1><p class="hero__copy">Review abuse and rights reports without automatic delisting. Decisions and evidence-retention changes remain auditable.</p></div><div class="workspace-badge"><span class="workspace-badge__dot"></span><div><strong>${items.length} open</strong><span>Review workspace</span></div></div></section><section class="workspace-section">${queue || '<div class="empty-state"><span class="empty-state__mark empty-state__mark--clear" aria-hidden="true"></span><div><h2>No open reports.</h2><p>New reports will appear here for human review.</p></div></div>'}</section>`, session, 'reports')
}

export function legalPage(title: string, paragraphs: string[], session?: HubSession): string {
  return page(title, `<section class="hero hero--workspace"><div><h1>${escapeHtml(title)}</h1></div></section><article class="panel panel--content">${paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join('')}</article>`, session)
}

export function reportPage(item: CatalogViewItem, session?: HubSession): string {
  return page(`Report ${item.name}`, `<section class="hero hero--workspace"><div><h1>Report ${escapeHtml(item.name)}</h1><p class="hero__copy">Reports are reviewed by a person. Filing a report does not automatically remove the extension.</p></div></section><section class="panel panel--form"><form id="report-extension-form" class="form-grid" data-extension-id="${escapeHtml(item.id)}"><label class="field"><span>Category</span><select required name="category"><option value="copyright">Copyright or IP</option><option value="malware">Malware</option><option value="illegal">Illegal functionality</option><option value="privacy">Privacy abuse</option><option value="impersonation">Impersonation</option><option value="other">Other</option></select></label><label class="field"><span>Email <em>Optional</em></span><input name="reporterEmail" type="email" maxlength="254"></label><label class="field wide"><span>Details</span><textarea required name="details" minlength="20" maxlength="8000"></textarea></label><label class="field"><span>Name <em>Optional</em></span><input name="reporterName" maxlength="200"></label><div class="form-actions wide"><span>Do not include passwords, session tokens, or private school data.</span><button class="button primary" type="submit">Submit report</button></div></form></section>`, session, 'explore')
}
