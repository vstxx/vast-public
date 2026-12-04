// GitHub immutable releases lock a release's assets and tag once it is
// published. Vast's publication already uploads every asset to a draft and
// only then publishes, which is the order immutability requires; this guard
// makes the protection a checked part of that flow:
//   setting  - before anything public is created: the production repository
//              must have immutable releases enabled.
//   release  - after publication: the published release must report
//              immutable: true, so its assets and tag can no longer change.
// Drafts stay mutable, so resuming an unpublished candidate keeps working.
const { spawnSync } = require('node:child_process')

const repo = String(process.env.VAST_RELEASE_REPO || 'vstxx/vast-public').trim()

function gh(args) {
  const result = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
  return { ok: !result.error && result.status === 0, stdout: result.stdout || '', stderr: result.stderr || result.error?.message || '' }
}

function assertRepository(name) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) throw new Error(`Invalid release repository: ${name}`)
}

/** Parses GET /repos/{repo}/immutable-releases; a 404 means the setting is off. */
function immutableSettingFromResponse(response) {
  if (!response.ok) {
    if (/HTTP 404|Not Found/i.test(response.stderr)) return { enabled: false }
    throw new Error(`Could not read the immutable releases setting of ${repo}: ${response.stderr.trim()}`)
  }
  const body = JSON.parse(response.stdout)
  return { enabled: body?.enabled === true, enforcedByOwner: body?.enforced_by_owner === true }
}

function checkSetting() {
  assertRepository(repo)
  const setting = immutableSettingFromResponse(gh(['api', `repos/${repo}/immutable-releases`]))
  if (!setting.enabled) {
    throw new Error(`Immutable releases are not enabled for ${repo}. Enable them in Settings > General > Releases before publishing; nothing was published.`)
  }
  console.log(JSON.stringify({ ok: true, repository: repo, immutableReleases: setting }))
}

function checkRelease(version) {
  assertRepository(repo)
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid release version: ${version}`)
  const tag = `v${version}`
  const response = gh(['api', `repos/${repo}/releases/tags/${tag}`])
  if (!response.ok) throw new Error(`Published release ${tag} was not found in ${repo}: ${response.stderr.trim()}`)
  const release = JSON.parse(response.stdout)
  if (release.draft) throw new Error(`${tag} is still a draft.`)
  if (release.immutable !== true) throw new Error(`${tag} was published without immutability; its assets and tag can still change.`)
  console.log(JSON.stringify({ ok: true, repository: repo, tag, immutable: true }))
}

function main() {
  const [mode] = process.argv.slice(2)
  const version = String(process.env.VAST_RELEASE_VERSION || require('../package.json').version).trim()
  if (mode === 'setting') return checkSetting()
  if (mode === 'release') return checkRelease(version)
  throw new Error('Usage: node scripts/immutable-release-guard.cjs <setting|release>')
}

if (require.main === module) {
  try { main() } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

module.exports = { immutableSettingFromResponse }
