import { createHash, randomBytes } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { unstable_readConfig, unstable_splitSqlQuery } from 'wrangler'
import { TEST_SIGNING_KEY_ID, TEST_SIGNING_PRIVATE_PKCS8 } from '../tests/fixtures/test-signing-key.ts'

const hubDir = path.resolve(import.meta.dirname, '..')
const port = Number(process.argv[2] ?? 8793)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Pass a local port from 1024 to 65535.')
const origin = `http://127.0.0.1:${port}`
const publisherId = 'publisher_44454d4f50554231'
const reviewerId = 'publisher_44454d4f52455631'
const config = unstable_readConfig({ config: path.join(hubDir, 'wrangler.jsonc') })
const bundle = await build({
  entryPoints: [path.join(hubDir, 'demo', 'worker.ts')],
  bundle: true, write: false, format: 'esm', platform: 'browser', external: ['node:*']
})

const miniflare = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1',
  port,
  workers: [{
    name: 'vast-extensions-local-demo',
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    d1Databases: ['DB'],
    r2Buckets: ['PACKAGES'],
    assets: {
      directory: path.join(hubDir, 'public'), binding: 'ASSETS',
      run_worker_first: [...config.assets.run_worker_first, '/__demo/*', '/health'],
      routerConfig: { has_user_worker: true }
    },
    images: { binding: 'IMAGES' },
    ratelimits: Object.fromEntries(config.ratelimits.map(({ name, namespace_id, simple }) => [name, { namespace_id, simple }])),
    bindings: {
      ENVIRONMENT: 'test',
      HUB_ORIGIN: origin,
      SIGNING_KEY_ID: TEST_SIGNING_KEY_ID,
      HUB_SIGNING_PRIVATE_KEY_PKCS8: TEST_SIGNING_PRIVATE_PKCS8,
      HUB_LEGAL_OPERATOR_NAME: 'Vast Extensions demo operator',
      HUB_LEGAL_CONTACT_URL: 'https://vastbrowser.com/legal',
      DEMO_PUBLISHER_ID: publisherId,
      DEMO_REVIEWER_ID: reviewerId
    }
  }]
}))

const digest = value => createHash('sha256').update(value).digest('hex')

async function seedAccount(db, id, role, name) {
  const timestamp = new Date().toISOString()
  const session = randomBytes(32).toString('base64url')
  const csrf = randomBytes(32).toString('base64url')
  await db.batch([
    db.prepare(`INSERT INTO publishers(id,github_user_id,github_login,display_name,publisher_name,role,created_at,updated_at)
      VALUES(?1,?1,?2,?3,?3,?4,?5,?5)`).bind(id, `demo-${role}`, name, role, timestamp),
    db.prepare('INSERT INTO publisher_sessions(id_hash,publisher_id,csrf_hash,expires_at,created_at) VALUES(?1,?2,?3,?4,?5)')
      .bind(digest(session), id, digest(csrf), new Date(Date.now() + 3_600_000).toISOString(), timestamp)
  ])
  return { cookie: `__Host-vast_hub_session=${session}; __Host-vast_hub_csrf=${csrf}`, 'x-csrf-token': csrf }
}

async function request(route, { method = 'POST', auth = {}, data, contentType = 'application/json' } = {}) {
  const response = await miniflare.dispatchFetch(origin + route, {
    method, headers: { origin, ...auth, 'content-type': contentType },
    body: data === undefined || contentType !== 'application/json' ? data : JSON.stringify(data)
  })
  if (!response.ok) throw new Error(`${method} ${route} failed with ${response.status}: ${await response.text()}`)
  return response
}

async function seed() {
  const db = await miniflare.getD1Database('DB')
  const directory = path.join(hubDir, 'migrations')
  const migrations = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort()
  for (const migration of migrations) {
    const sql = await readFile(path.join(directory, migration), 'utf8')
    await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)))
  }
  const publisher = await seedAccount(db, publisherId, 'publisher', 'Demo Publisher')
  const reviewer = await seedAccount(db, reviewerId, 'reviewer', 'Demo Reviewer')
  await request('/v1/publisher/terms/accept', { auth: publisher, data: { accepted: true } })

  const examples = [
    { name: 'Tab Notes', category: 'productivity', summary: 'Keep a short note with the page you’re working on.', description: 'A private place for context you want to keep with a tab, such as a question, a reminder, or the next thing to check.', version: '1.2.0', status: 'published' },
    { name: 'Page Marks', category: 'productivity', summary: 'Save your place in a long article or reference page.', description: 'Create a named mark on a page so you can jump back to the section you were reading.', version: '1.0.0', status: 'published' },
    { name: 'Copy Clean Link', category: 'privacy', summary: 'Copy a page link with common tracking parameters removed.', description: 'Inspect the cleaned URL before copying it. The original page and address remain open.', version: '2.1.0', status: 'published' },
    { name: 'Focus Tabs', category: 'utilities', summary: 'Keep related tabs together when switching between projects.', description: 'Organize tabs into named sets and restore a set when returning to a project.', version: '1.1.0', status: 'published' },
    { name: 'Reading View', category: 'accessibility', summary: 'Adjust text size, line spacing, and reading width.', description: 'Apply reading preferences to the current page and keep the original page available.', version: '1.0.0', status: 'published' },
    { name: 'Link Shelf', category: 'sidebar', summary: 'Set aside links you want to come back to this week.', description: 'Keep a short queue of links inside your browser sidebar.', version: '1.0.0', status: 'pending' },
    { name: 'Heading Outline', category: 'accessibility', summary: 'Navigate long pages through their heading structure.', description: 'List headings in page order and jump to a section from the outline.', version: '1.0.0', status: 'pending' },
    { name: 'Request Lens', category: 'developer', summary: 'Keep a local record of requests while testing a site.', description: 'Inspect the names and timing of requests made during a debugging session.', version: '1.0.0', status: 'changes' },
    { name: 'Tab Timer', category: 'utilities', summary: 'Set a short reminder for the tab you are working in.', description: 'A simple timer attached to a tab.', status: 'draft' }
  ]

  for (const example of examples) {
    const { name, category, summary, description, version, status } = example
    const created = await request('/v1/publisher/extensions', { auth: publisher, data: {
      name, category, summary, description, slug: name.toLowerCase().replaceAll(' ', '-'), dataPractice: 'local-only'
    } })
    const { id } = await created.json()
    if (!version) continue
    const sample = await request(`/__demo/package?extension=${id}&version=${version}`, { method: 'GET', auth: publisher })
    const upload = await request(`/v1/publisher/extensions/${id}/releases`, {
      auth: publisher, data: await sample.arrayBuffer(), contentType: 'application/vnd.vast.extension+zip'
    })
    const { releaseId } = await upload.json()
    const submission = await request(`/v1/publisher/releases/${releaseId}/submit`, { auth: publisher, data: { warrantyAccepted: true } })
    const { submissionId } = await submission.json()
    if (status === 'published' || status === 'changes') {
      await request(`/v1/review/submissions/${submissionId}`, {
        auth: reviewer, data: status === 'published' ? { action: 'approve', note: '' } :
          { action: 'changes', note: 'Describe which request metadata the extension retains and when it is cleared.' }
      })
    }
    if (name === 'Tab Notes' || name === 'Copy Clean Link') {
      const report = await request(`/v1/extensions/${id}/reports`, { data: name === 'Tab Notes'
        ? { category: 'other', details: 'When I restored a closed tab, the saved note was associated with a different page.' }
        : { category: 'privacy', details: 'The listing does not explain whether the original URL is retained after a link is cleaned.' } })
      if (name === 'Copy Clean Link') {
        const { id: reportId } = await report.json()
        await request(`/v1/review/reports/${reportId}`, { auth: reviewer, data: {
          status: 'reviewing', reason: 'Compare the listing’s disclosure with how the package handles the original URL.'
        } })
      }
    }
  }
}

try {
  await miniflare.ready
  await seed()
  console.log(`Vast Extensions demo is ready at ${origin}/explore`)
} catch (error) {
  await miniflare.dispose()
  throw error
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { void miniflare.dispose() })
}
