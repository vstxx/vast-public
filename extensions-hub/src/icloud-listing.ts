import { VEXT_VERSION } from '../../src/shared/vext-format.ts'
import { readBodyBounded } from './security.ts'

export const ICLOUD_PASSWORDS_ID = 'pejdijmoenmkgeppbflobdenhhabjlaj'
const LAST_VERIFIED_VERSION = '3.4.1'
const REFRESH_MS = 6 * 60 * 60_000
const FEED_URL = new URL('https://clients2.google.com/service/update2/crx')
FEED_URL.search = new URLSearchParams({
  response: 'updatecheck',
  acceptformat: 'crx3',
  prodversion: '151.0.0.0',
  x: `id=${ICLOUD_PASSWORDS_ID}&uc`
}).toString()

export async function iCloudListingVersion(origin: string): Promise<string> {
  const key = new URL('/internal-cache/icloud-passwords-version', origin).href
  const cache = await caches.open('upstream-versions').catch(() => undefined)
  const cached = await cache?.match(key).catch(() => undefined)
  const cachedVersion = cached?.headers.get('x-vast-upstream-version')
  const previous = cachedVersion && VEXT_VERSION.test(cachedVersion) ? cachedVersion : LAST_VERIFIED_VERSION
  const refreshAfter = Number(cached?.headers.get('x-vast-refresh-after'))
  if (refreshAfter > Date.now()) return previous

  let version = previous
  let refreshDelay = 5 * 60_000
  try {
    const response = await fetch(FEED_URL, { redirect: 'error', signal: AbortSignal.timeout(1_500), headers: { accept: 'text/xml' } })
    if (!response.ok) throw new Error('iCloud update metadata is unavailable.')
    const bytes = await readBodyBounded(response.body, response.headers.get('content-length'), 32 * 1024)
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const listing = /<app\b([^>]*)>([\s\S]*?)<\/app>/.exec(xml)
    const update = /<updatecheck\b[^>]*\bstatus="ok"[^>]*>/.exec(listing?.[2] ?? '')?.[0]
    const reported = /\bversion="([^"]+)"/.exec(update ?? '')?.[1]
    if (!listing?.[1].includes(`appid="${ICLOUD_PASSWORDS_ID}"`) || !reported || !VEXT_VERSION.test(reported)) {
      throw new Error('iCloud update metadata is invalid.')
    }
    version = reported
    refreshDelay = REFRESH_MS
  } catch {
    // Keep serving the last verified version during an upstream outage.
  }
  await cache?.put(key, new Response(null, { headers: {
    'cache-control': 'public, max-age=604800',
    'x-vast-upstream-version': version,
    'x-vast-refresh-after': String(Date.now() + refreshDelay)
  } })).catch(() => undefined)
  return version
}
