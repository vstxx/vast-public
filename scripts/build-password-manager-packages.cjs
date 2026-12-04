const { createHash } = require('node:crypto')
const { mkdir, readFile, writeFile } = require('node:fs/promises')
const { join, resolve } = require('node:path')
const { readCrxIdentity } = require('./password-manager-gate/crx-identity.cjs')

const PUBLISHER_ID = 'publisher_7b1e2c9f4a806d3e5b709c12'
const GPL_PATH = resolve('LICENSE')
const targets = [
  {
    key: 'bitwarden',
    id: 'nngceckbapebfimnlniiiahkandclblb',
    version: '2026.10.2',
    crxSha256: '5bbfc441c6ab382a8677b133aea3fc3ff2baed7ccfe6eb1b16171b42989373f2',
    releaseZipSha256: '2ebc61246a2ea82a65c589b8484e26a5678253fa6474c26dc5b6a7a7fcacbda4',
    publisher: 'Bitwarden Inc.',
    sourceUrl: 'https://github.com/bitwarden/clients',
    sourceRef: 'browser-v2026.10.2',
    sourceCommit: 'a540dcdb74db44fd90d20d721ef91a7225d5a34f',
    output: 'Bitwarden-2026.10.2.vext',
    listing: {
      slug: 'bitwarden-password-manager',
      name: 'Bitwarden Password Manager',
      summary: 'Use the upstream Bitwarden browser extension in Vast.',
      description: 'Bitwarden’s upstream open-source Chrome release, packaged for Vast with the official Chrome extension identity. The runtime files come from the publisher’s GitHub release. Maintained for Vast compatibility.',
      homepage: 'https://bitwarden.com',
      dataPractice: 'external-processing',
      privacyPolicyUrl: 'https://bitwarden.com/privacy/',
      remoteServices: 'Bitwarden account, authentication, vault sync, and related services selected by the user.'
    }
  },
  {
    key: 'protonpass',
    id: 'ghmbeldphafepmbegfdlkpapadhbakde',
    version: '1.45.0',
    crxSha256: '4e926585424f9ed0e04dfdb8d3064e29a0a5459b9ba4f30f09fafef18f7e503d',
    publisher: 'Proton AG',
    sourceUrl: 'https://github.com/ProtonMail/WebClients',
    sourceRef: 'proton-pass@1.45.0',
    sourceCommit: 'dff435a6bfd387b7b70b5303427751a4dc291b74',
    output: 'Proton-Pass-1.45.0.vext',
    listing: {
      slug: 'proton-pass',
      name: 'Proton Pass',
      summary: 'Use the upstream Proton Pass browser extension in Vast.',
      description: 'The unmodified upstream Proton Pass browser-extension runtime, packaged for Vast with only its CRX public key restored in manifest.json to preserve the official Chrome extension ID. Not an official or publisher-verified Proton distribution.',
      homepage: 'https://proton.me/pass',
      dataPractice: 'external-processing',
      privacyPolicyUrl: 'https://proton.me/legal/privacy',
      remoteServices: 'Proton account, authentication, vault sync, and related Proton Pass services selected by the user.'
    }
  }
]

function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex') }

async function main() {
  const format = await import('../src/shared/vext-format.ts')
  const { verifyCwsCrx3 } = await import('../src/main/extensions/crx3-verifier.ts')
  const source = resolve(process.argv[2] || 'extension-reference')
  const out = resolve('artifacts')
  await mkdir(out, { recursive: true })
  const gpl = new Uint8Array(await readFile(GPL_PATH))
  for (const target of targets) {
    const crxPath = join(source, `${target.key}.crx`)
    const identity = readCrxIdentity(crxPath, target.id)
    if (identity.crxSha256 !== target.crxSha256) throw new Error(`${target.key} CRX hash differs from the reviewed upstream package.`)
    let files
    if (target.releaseZipSha256) {
      // The pinned CRX supplies the identity. The publisher's versioned GitHub ZIP supplies all runtime bytes.
      const releaseZip = await readFile(join(source, `${target.key}.zip`))
      if (sha256(releaseZip) !== target.releaseZipSha256) throw new Error(`${target.key} ZIP differs from the reviewed GitHub release.`)
      files = format.extractSecureZipEntries(releaseZip)
    } else {
      files = verifyCwsCrx3(await readFile(crxPath), target.id).files
    }
    const sourceManifestBytes = files.get('manifest.json')
    if (!sourceManifestBytes) throw new Error(`${target.key} manifest is missing.`)
    const manifest = JSON.parse(new TextDecoder().decode(sourceManifestBytes))
    if (manifest.version !== target.version) throw new Error(`${target.key} version differs from the reviewed upstream version.`)
    if (manifest.key !== undefined && manifest.key !== identity.manifestKey) throw new Error(`${target.key} manifest key does not match the reviewed Chrome identity.`)
    files.set('manifest.json', new TextEncoder().encode(`${JSON.stringify({ ...manifest, key: identity.manifestKey }, null, 2)}\n`))
    const provenance = {
      schemaVersion: 1,
      upstreamPublisher: target.publisher,
      upstreamExtensionId: target.id,
      upstreamVersion: target.version,
      upstreamCrxSha256: target.crxSha256,
      ...(target.releaseZipSha256 ? {
        upstreamReleaseZipSha256: target.releaseZipSha256,
        upstreamReleaseArtifact: `${target.sourceUrl}/releases/download/${target.sourceRef}/dist-chrome-${target.version}.zip`,
        crxPurpose: 'Chrome extension identity only'
      } : {}),
      upstreamSource: target.sourceUrl,
      upstreamSourceRef: target.sourceRef,
      upstreamSourceCommit: target.sourceCommit,
      license: 'GPL-3.0-only',
      modifications: ['Set manifest.key from the pinned CRX3 public key to preserve the upstream Chrome extension ID.', 'Added this provenance record and a GPL-3.0 license copy.'],
      endorsement: 'This package is maintained for Vast compatibility and does not imply upstream publisher authorization, partnership, endorsement, or verified-publisher status.'
    }
    files.set('VAST-UPSTREAM-PROVENANCE.json', new TextEncoder().encode(`${JSON.stringify(provenance, null, 2)}\n`))
    files.set('LICENSE-GPL-3.0.txt', gpl)
    const bytes = await format.createVextPackage({ extensionId: target.id, version: target.version, publisherId: PUBLISHER_ID, files })
    const parsed = await format.parseVextPackage(bytes)
    if (parsed.metadata.extension_id !== target.id || parsed.metadata.version !== target.version) throw new Error(`${target.key} package identity verification failed.`)
    const packagePath = join(out, target.output)
    await writeFile(packagePath, bytes)
    const listing = {
      extensionId: target.id,
      ...target.listing,
      category: 'password-managers',
      sourceUrl: `${target.sourceUrl}/tree/${target.sourceCommit}`,
      attributionName: target.publisher,
      attributionUrl: target.listing.homepage,
      license: 'GPL-3.0-only',
      sourceRef: `${target.sourceRef} (${target.sourceCommit})`,
      publisherId: PUBLISHER_ID,
      version: target.version,
      packageFile: target.output,
      packageSha256: sha256(bytes),
      publisherVerified: false
    }
    await writeFile(join(out, `${target.output.slice(0, -5)}-Hub-listing.json`), `${JSON.stringify(listing, null, 2)}\n`)
    process.stdout.write(`${packagePath} ${bytes.byteLength} bytes sha256=${listing.packageSha256}\n`)
  }
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1 })
