import semver from 'semver'
import { createVextPackage } from '../../src/shared/vext-format.ts'
import hub from '../src/index.ts'
import {
  clearCsrfCookie, clearSessionCookie, cookie, csrfCookie, escapeHtml, html, optionalSession,
  randomToken, secureResponse, sessionCookie, sha256, SESSION_COOKIE, SESSION_TTL_MS
} from '../src/security.ts'

interface DemoEnv extends Env {
  DEMO_PUBLISHER_ID: string
  DEMO_REVIEWER_ID: string
}

const demoRoles = [
  { id: 'visitor', label: 'Visitor', destination: '/explore' },
  { id: 'publisher', label: 'Publisher', destination: '/dashboard' },
  { id: 'reviewer', label: 'Reviewer', destination: '/review' }
] as const

type DemoRole = (typeof demoRoles)[number]

const demoNavigationScript = `
document.addEventListener('click', event => {
  const link = event.target.closest('a[data-demo-role-switch]')
  if (!link || event.defaultPrevented || event.button !== 0 ||
      event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  const form = document.createElement('form')
  form.method = 'post'
  form.action = link.href
  document.body.append(form)
  form.submit()
})
`

async function switchRole(request: Request, env: DemoEnv, role: DemoRole): Promise<Response> {
  if (request.method === 'GET') {
    const response = html(`<!doctype html><html lang="en"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1"><title>${role.label} · Vast Extensions demo</title>
      <link rel="stylesheet" href="/styles.css"></head><body><main class="wrap"><section class="message-state">
      <h1>Continue as ${role.label.toLowerCase()}</h1><form method="post" action="/__demo/session/${role.id}">
      <button class="button primary" type="submit">Continue</button> <a class="button button--quiet" href="/explore">Back to catalog</a>
      </form></section></main></body></html>`)
    response.headers.set('referrer-policy', 'same-origin')
    return response
  }
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'GET, POST' } })
  if (request.headers.get('origin') !== env.HUB_ORIGIN) return new Response('Open the demo to switch roles.', { status: 403 })

  const headers = new Headers({ location: role.destination, 'cache-control': 'no-store' })
  const previous = cookie(request, SESSION_COOKIE)
  const revoke = previous ? env.DB.prepare('DELETE FROM publisher_sessions WHERE id_hash=?1').bind(await sha256(previous)) : undefined
  if (role.id !== 'visitor') {
    const [token, csrf] = [randomToken(), randomToken()]
    const expires = new Date(Date.now() + SESSION_TTL_MS)
    const create = env.DB.prepare('INSERT INTO publisher_sessions(id_hash,publisher_id,csrf_hash,expires_at,created_at) VALUES(?1,?2,?3,?4,?5)')
      .bind(await sha256(token), role.id === 'publisher' ? env.DEMO_PUBLISHER_ID : env.DEMO_REVIEWER_ID, await sha256(csrf), expires.toISOString(), new Date().toISOString())
    await env.DB.batch(revoke ? [revoke, create] : [create])
    headers.append('set-cookie', sessionCookie(token, expires))
    headers.append('set-cookie', csrfCookie(csrf, expires))
  } else {
    if (revoke) await revoke.run()
    headers.append('set-cookie', clearSessionCookie())
    headers.append('set-cookie', clearCsrfCookie())
  }
  return secureResponse(new Response(null, { status: 303, headers }))
}

async function samplePackage(request: Request, env: DemoEnv, url: URL): Promise<Response> {
  const session = await optionalSession(request, env)
  const extensionId = url.searchParams.get('extension') ?? ''
  if (!session || !/^[a-p]{32}$/.test(extensionId)) return new Response('Listing not found.', { status: 404 })
  const listing = await env.DB.prepare(`SELECT e.name,e.publisher_id FROM extensions e JOIN extension_owners o ON o.extension_id=e.id
    WHERE e.id=?1 AND o.publisher_id=?2`).bind(extensionId, session.publisher.id).first<{ name: string; publisher_id: string }>()
  if (!listing) return new Response('Listing not found.', { status: 404 })

  const versions = (await env.DB.prepare('SELECT version FROM releases WHERE extension_id=?1').bind(extensionId).all<{ version: string }>()).results
    .map(row => row.version).filter(version => semver.valid(version)).sort(semver.rcompare)
  const requested = url.searchParams.get('version')
  const version = requested ?? (versions.length ? semver.inc(versions[0], 'patch') : '1.0.0')
  if (!version || !semver.valid(version)) return new Response('Invalid sample version.', { status: 400 })

  const encoder = new TextEncoder()
  const manifest = {
    manifest_version: 3, name: listing.name, version, description: 'Sample package for the local Extensions Hub demo.',
    vast: { api_version: 1, extension_id: extensionId, background: 'background.js', permissions: ['vast.storage'] }
  }
  const bytes = await createVextPackage({ extensionId, version, publisherId: listing.publisher_id, files: new Map([
    ['manifest.json', encoder.encode(JSON.stringify(manifest))],
    ['background.js', encoder.encode('"use strict";')]
  ]) })
  return secureResponse(new Response(bytes.slice().buffer, { headers: {
    'content-type': 'application/vnd.vast.extension+zip',
    'content-disposition': `attachment; filename="demo-${extensionId.slice(0, 8)}-${version}.vext"`,
    'cache-control': 'private, no-store'
  } }))
}

export default {
  async fetch(request: Request, env: DemoEnv): Promise<Response> {
    const url = new URL(request.url)
    if (String(env.ENVIRONMENT) !== 'test' || url.hostname !== '127.0.0.1' || url.origin !== env.HUB_ORIGIN) {
      return new Response('Local demo only.', { status: 404 })
    }

    const role = demoRoles.find(({ id }) => url.pathname === `/__demo/session/${id}`)
    if (role) return switchRole(request, env, role)
    if (url.pathname === '/__demo/package' && request.method === 'GET') return samplePackage(request, env, url)
    if (url.pathname === '/__demo/navigation.js' && request.method === 'GET') {
      return secureResponse(new Response(demoNavigationScript, { headers: { 'content-type': 'text/javascript; charset=utf-8' } }))
    }
    if (url.pathname === '/auth/github/start') {
      return secureResponse(new Response(null, { status: 303, headers: { location: '/__demo/session/publisher', 'cache-control': 'no-store' } }))
    }

    const response = await hub.fetch(request, env)
    if (!response.headers.get('content-type')?.startsWith('text/html')) return response
    const session = await optionalSession(request, env)
    const currentRole = session?.publisher.role ?? 'visitor'
    const viewingReports = currentRole === 'reviewer' && url.pathname === '/review/reports'
    const sampleId = url.searchParams.get('extension')
    const sample = url.pathname === '/dashboard' && (url.searchParams.get('section') ?? 'releases') === 'releases' &&
      currentRole === 'publisher' && response.ok && sampleId && /^[a-p]{32}$/.test(sampleId)
      ? `<a class="text-link" href="/__demo/package?extension=${escapeHtml(sampleId)}" download>Download sample .vext</a>` : ''
    const links = demoRoles.map(({ id, label, destination }) => {
      const current = currentRole === id
      const active = current && !viewingReports
      return `<a class="nav-item${active ? ' is-active' : ''}" href="${current ? destination : `/__demo/session/${id}`}"${active ? ' aria-current="true"' : ''}${current ? '' : ' data-demo-role-switch'}>${label}</a>`
    }).join('')
    const reports = currentRole === 'reviewer'
      ? `<a class="nav-item${viewingReports ? ' is-active' : ''}" href="/review/reports"${viewingReports ? ' aria-current="page"' : ''}>Reports</a>` : ''
    const headers = new Headers(response.headers)
    headers.set('cache-control', 'private, no-store')
    headers.set('referrer-policy', 'same-origin')
    return new HTMLRewriter()
      .on('head', { element: element => { element.append('<script src="/__demo/navigation.js" defer></script>', { html: true }) } })
      .on('.topbar__nav--primary', { element: element => {
        element.setAttribute('aria-label', 'Demo navigation')
        element.setInnerContent(links + reports, { html: true })
      } })
      .on('.topbar__nav--right', { element: element => { element.remove() } })
      .on('.publisher-hero__actions a[href^="/auth/github/start"]', { element: element => {
        element.setAttribute('href', '/__demo/session/publisher')
        element.setAttribute('data-demo-role-switch', '')
        element.setInnerContent('Open publisher dashboard')
      } })
      .on('.dashboard-releases .upload-form', { element: element => { if (sample) element.after(sample, { html: true }) } })
      .transform(new Response(response.body, { status: response.status, headers }))
  }
}
