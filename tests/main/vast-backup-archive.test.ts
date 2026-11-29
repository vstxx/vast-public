import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createVastBackupArchive,
  extractVastBackupArchive,
  listZipEntries,
  validateBackupManifest,
  type VastBackupManifest
} from '../../src/main/vast-backup.ts'
import { legacyVastBackup } from '../fixtures/vast-backup-v1.ts'

function errno(code: string): Error & { code: string } {
  const error = new Error(`${code}: simulated locked file`)
  return Object.assign(error, { code })
}

test('full Vast backup creates a .vastbackup zip with manifest, checksums, and expected data', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-'))
  try {
    const dataRoot = join(tempRoot, 'Data')
    const archivePath = join(tempRoot, 'profile.vastbackup')
    await mkdir(join(dataRoot, 'Local Storage'), { recursive: true })
    await mkdir(join(dataRoot, 'Cache'), { recursive: true })
    await mkdir(join(dataRoot, 'DawnWebGPUCache'), { recursive: true })
    await mkdir(join(dataRoot, 'Partitions', 'vast-default', 'Service Worker', 'CacheStorage'), { recursive: true })
    await mkdir(join(dataRoot, 'Partitions', 'vast-default', 'Service Worker', 'ScriptCache'), { recursive: true })
    await mkdir(join(dataRoot, 'Partitions', 'vast-default', 'blob_storage'), { recursive: true })
    await mkdir(join(dataRoot, 'Backups', 'Vast-1.0.11', 'user-data-1'), { recursive: true })
    await mkdir(join(dataRoot, 'avidae'), { recursive: true })
    await writeFile(join(dataRoot, 'vast-data.json'), '{"schemaVersion":1,"notes":[{"id":"n1"}]}', 'utf8')
    await writeFile(join(dataRoot, 'legacy-user-state.bin'), 'preserve-unknown-user-data', 'utf8')
    await writeFile(join(dataRoot, 'password-vault.json'), 'retired-vault-must-remain-untouched', 'utf8')
    await writeFile(join(dataRoot, 'license-cache.json'), '{"state":"active","signature":"signed"}', 'utf8')
    await writeFile(join(dataRoot, 'license-device.json'), '{"deviceId":"legacy"}', 'utf8')
    await writeFile(join(dataRoot, 'Local State'), '{"os_crypt":{}}', 'utf8')
    await writeFile(join(dataRoot, 'Local Storage', 'leveldb.txt'), 'site-state', 'utf8')
    await writeFile(join(dataRoot, 'Cache', 'ignored.bin'), 'cache', 'utf8')
    await writeFile(join(dataRoot, 'DawnWebGPUCache', 'data_3'), Buffer.alloc(2 * 1024 * 1024), 'utf8')
    await writeFile(join(dataRoot, 'Partitions', 'vast-default', 'Service Worker', 'CacheStorage', 'cache-entry'), 'recoverable cache', 'utf8')
    await writeFile(join(dataRoot, 'Partitions', 'vast-default', 'Service Worker', 'ScriptCache', 'script-entry'), 'recoverable script cache', 'utf8')
    await writeFile(join(dataRoot, 'Partitions', 'vast-default', 'blob_storage', 'blob-entry'), 'recoverable blob cache', 'utf8')
    await writeFile(join(dataRoot, 'Backups', 'Vast-1.0.11', 'user-data-1', 'vast-data.json'), '{"redundant":true}', 'utf8')
    await writeFile(join(dataRoot, 'avidae', 'memory.json'), '{"enabled":true}', 'utf8')

    const report = await createVastBackupArchive({
      dataRoot,
      destinationPath: archivePath,
      appVersion: '1.0.9',
      appId: 'app.vast.browser',
      platform: 'win32'
    })

    assert.equal(report.ok, true)
    assert.equal(report.path, archivePath)
    assert.equal(report.includedFiles.includes('vast-data.json'), true)
    assert.equal(report.includedFiles.includes('legacy-user-state.bin'), true)
    assert.equal(report.includedFiles.includes('password-vault.json'), false)
    assert.equal(report.includedFiles.includes('license-cache.json'), false)
    assert.equal(report.includedFiles.includes('license-device.json'), false)
    assert.equal(report.includedFiles.includes('Local Storage/leveldb.txt'), true)
    assert.equal(report.includedFiles.includes('avidae/memory.json'), true)
    assert.equal(report.skippedFiles.includes('Cache/ignored.bin'), true)
    assert.equal(report.skippedFiles.includes('DawnWebGPUCache/data_3'), true)
    assert.equal(report.skippedFiles.includes('Partitions/vast-default/Service Worker/CacheStorage/cache-entry'), true)
    assert.equal(report.skippedFiles.includes('Partitions/vast-default/Service Worker/ScriptCache/script-entry'), true)
    assert.equal(report.skippedFiles.includes('Partitions/vast-default/blob_storage/blob-entry'), true)
    assert.equal(report.skippedFiles.includes('Backups'), true)
    assert.equal(report.manifest.excludedSections.includes('Redundant updater profile backups'), true)
    assert.equal(report.includedFileCount, report.includedFiles.length)
    assert.equal(report.skippedFileCount, report.skippedFiles.length)
    assert.equal(report.vastDataIncluded, true)
    assert.equal(report.manifest.sourceDataPath, undefined)

    const entries = await listZipEntries(archivePath)
    assert.equal(entries.includes('manifest.json'), true)
    assert.equal(entries.includes('README.md'), true)
    assert.equal(entries.includes('data/vast-data.json'), true)
    assert.equal(entries.includes('data/legacy-user-state.bin'), true)
    assert.equal(entries.includes('data/password-vault.json'), false)
    assert.equal(entries.includes('data/license-cache.json'), false)
    assert.equal(entries.includes('data/license-device.json'), false)
    assert.equal(entries.includes('data/avidae/memory.json'), true)
    assert.equal(entries.includes('data/Cache/ignored.bin'), false)
    assert.equal(entries.includes('data/DawnWebGPUCache/data_3'), false)
    assert.equal(entries.some((entry) => entry.includes('/CacheStorage/')), false)
    assert.equal(entries.some((entry) => entry.includes('/ScriptCache/')), false)
    assert.equal(entries.some((entry) => entry.includes('/blob_storage/')), false)
    assert.equal(entries.some((entry) => entry.startsWith('data/Backups/')), false)

    const extracted = await extractVastBackupArchive(archivePath, join(tempRoot, 'Extracted'))
    assert.equal(extracted.manifest.product, 'Vast')
    assert.equal(validateBackupManifest(extracted.manifest).ok, true)
    assert.equal(extracted.manifest.includedFileCount, report.includedFiles.length)
    assert.equal(extracted.manifest.skippedFileCount, report.skippedFiles.length)
    assert.equal(extracted.manifest.vastDataIncluded, true)
    assert.equal(extracted.manifest.includedSections.includes('Video & Audio data'), true)
    assert.equal(extracted.manifest.skippedFiles.some((item) => item.path === 'Cache/ignored.bin' && item.reason), true)
    assert.doesNotMatch(extracted.manifest.warnings.join('\n'), /license|reactivat/i)
    assert.equal(await readFile(join(tempRoot, 'Extracted', 'data', 'vast-data.json'), 'utf8'), '{"schemaVersion":1,"notes":[{"id":"n1"}]}')
    assert.equal(await readFile(join(dataRoot, 'password-vault.json'), 'utf8'), 'retired-vault-must-remain-untouched')
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('legacy backup metadata verifies but is not restored', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-legacy-metadata-'))
  try {
    const legacyEntries = {
      'data/license-cache.json': '{"state":"active","signature":"legacy"}',
      'data/license-device.json': '{"deviceId":"legacy"}',
      'data/password-vault.json': 'retired-vault-must-not-be-restored'
    }
    const archivePath = await createMinimalBackup(tempRoot, {
      extraEntries: Object.entries(legacyEntries).map(([path, data]) => ({ path, data })),
      manifestTransform: (manifest) => {
        for (const [path, data] of Object.entries(legacyEntries)) {
          manifest.checksums[path] = {
            sha256: createHash('sha256').update(data).digest('hex'),
            sizeBytes: Buffer.byteLength(data)
          }
          manifest.includedFileCount += 1
        }
      }
    })
    const destination = join(tempRoot, 'Extracted')
    const extracted = await extractVastBackupArchive(archivePath, destination)

    assert.equal(extracted.manifest.includedFileCount, 4)
    assert.equal(extracted.extractedFiles.includes('data/license-cache.json'), false)
    assert.equal(extracted.extractedFiles.includes('data/license-device.json'), false)
    assert.equal(extracted.extractedFiles.includes('data/password-vault.json'), false)
    await assert.rejects(() => readFile(join(destination, 'data', 'license-cache.json')), /ENOENT/)
    await assert.rejects(() => readFile(join(destination, 'data', 'license-device.json')), /ENOENT/)
    await assert.rejects(() => readFile(join(destination, 'data', 'password-vault.json')), /ENOENT/)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('full Vast backup skips locked non-critical files and records the reason', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-locked-'))
  try {
    const dataRoot = join(tempRoot, 'Data')
    const archivePath = join(tempRoot, 'profile.vastbackup')
    await mkdir(join(dataRoot, 'Local Storage'), { recursive: true })
    await writeFile(join(dataRoot, 'vast-data.json'), '{"schemaVersion":1,"tabs":[]}', 'utf8')
    await writeFile(join(dataRoot, 'Local Storage', 'leveldb.txt'), 'locked-site-state', 'utf8')

    const report = await createVastBackupArchive({
      dataRoot,
      destinationPath: archivePath,
      appVersion: '1.0.9',
      appId: 'app.vast.browser',
      platform: 'win32',
      fileOperationHooksForTests: {
        beforeCopy: (relativePath) => {
          if (relativePath === 'Local Storage/leveldb.txt') throw errno('EBUSY')
        }
      }
    })

    assert.equal(report.ok, true)
    assert.equal(report.includedFiles.includes('vast-data.json'), true)
    assert.equal(report.includedFiles.includes('Local Storage/leveldb.txt'), false)
    assert.equal(report.skippedFiles.includes('Local Storage/leveldb.txt'), true)
    assert.equal(report.skippedFileDetails.some((item) => item.path === 'Local Storage/leveldb.txt' && /EBUSY/.test(item.reason)), true)

    const entries = await listZipEntries(archivePath)
    assert.equal(entries.includes('data/vast-data.json'), true)
    assert.equal(entries.includes('data/Local Storage/leveldb.txt'), false)

    const extracted = await extractVastBackupArchive(archivePath, join(tempRoot, 'Extracted'))
    assert.equal(extracted.manifest.skippedFileCount, 1)
    assert.equal(extracted.manifest.skippedFiles[0]?.path, 'Local Storage/leveldb.txt')
    assert.match(extracted.manifest.warnings.join('\n'), /skipped/i)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})



test('full Vast backup fails clearly when vast-data.json is missing', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-missing-critical-'))
  try {
    const dataRoot = join(tempRoot, 'Data')
    const archivePath = join(tempRoot, 'profile.vastbackup')
    await mkdir(dataRoot, { recursive: true })

    await assert.rejects(
      () =>
        createVastBackupArchive({
          dataRoot,
          destinationPath: archivePath,
          appVersion: '1.0.9',
          appId: 'app.vast.browser',
          platform: 'win32'
        }),
      /Could not export Vast profile data because vast-data\.json is locked or unavailable\./
    )
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('full Vast backup fails clearly when vast-data.json is locked', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-locked-critical-'))
  try {
    const dataRoot = join(tempRoot, 'Data')
    const archivePath = join(tempRoot, 'profile.vastbackup')
    await mkdir(dataRoot, { recursive: true })
    await writeFile(join(dataRoot, 'vast-data.json'), '{"schemaVersion":1,"tabs":[]}', 'utf8')

    await assert.rejects(
      () =>
        createVastBackupArchive({
          dataRoot,
          destinationPath: archivePath,
          appVersion: '1.0.9',
          appId: 'app.vast.browser',
          platform: 'win32',
          fileOperationHooksForTests: {
            beforeCopy: (relativePath) => {
              if (relativePath === 'vast-data.json') throw errno('EBUSY')
            }
          }
        }),
      /Could not export Vast profile data because vast-data\.json is locked or unavailable\./
    )
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('backup extraction rejects zip-slip entries', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-slip-'))
  try {
    const archivePath = await createMinimalBackup(tempRoot, { extraEntries: [{ path: '../escape.txt', data: 'nope' }] })

    await assert.rejects(
      () => extractVastBackupArchive(archivePath, join(tempRoot, 'Extracted')),
      /Unsafe archive entry/
    )
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

interface LegacyFixtureOptions {
  extraEntries?: Array<{ path: string; data: string | Uint8Array }>
  manifestTransform?: (manifest: VastBackupManifest) => void
  archiveEntryOverrides?: Record<string, string | Uint8Array>
  omitArchiveEntries?: string[]
  withDescriptors?: boolean
}

async function createMinimalBackup(tempRoot: string, options: LegacyFixtureOptions = {}): Promise<string> {
  const archivePath = join(tempRoot, 'profile.vastbackup')
  const profile = '{"schemaVersion":1,"tabs":[],"workspaces":[]}'
  const manifest: VastBackupManifest = {
    product: 'Vast', appId: 'app.vast.browser', exportFormatVersion: 1, appVersion: '1.0.9',
    platform: 'win32', createdAt: '2026-01-01T00:00:00.000Z', includedSections: ['Vast profile JSON'],
    excludedSections: [], includedFileCount: 1, skippedFileCount: 0, skippedFiles: [],
    vastDataIncluded: true, warnings: [],
    checksums: { 'data/vast-data.json': { sha256: createHash('sha256').update(profile).digest('hex'), sizeBytes: Buffer.byteLength(profile) } }
  }
  options.manifestTransform?.(manifest)
  const entries = [
    { path: 'manifest.json', data: JSON.stringify(manifest) },
    { path: 'README.md', data: 'Legacy Vast Backup\n' },
    { path: 'data/vast-data.json', data: profile },
    ...options.extraEntries ?? []
  ].filter(({ path }) => !options.omitArchiveEntries?.includes(path))
    .map((entry) => ({ ...entry, data: options.archiveEntryOverrides?.[entry.path] ?? entry.data }))
  await writeFile(archivePath, legacyVastBackup(entries, options.withDescriptors))
  return archivePath
}

test('backup extraction verifies SHA-256, declared size, and expected files', async () => {
  const cases: Array<{ name: string; options: LegacyFixtureOptions; expected: RegExp }> = [
    {
      name: 'modified data',
      options: { archiveEntryOverrides: { 'data/vast-data.json': '{"tampered":true}' } },
      expected: /size mismatch|checksum mismatch/
    },
    {
      name: 'incorrect checksum',
      options: { manifestTransform: (manifest) => { manifest.checksums['data/vast-data.json'].sha256 = '0'.repeat(64) } },
      expected: /checksum mismatch/
    },
    {
      name: 'missing checksum',
      options: { manifestTransform: (manifest) => { delete manifest.checksums['data/vast-data.json'] } },
      expected: /file count|required Vast data file/
    },
    {
      name: 'missing expected file',
      options: { omitArchiveEntries: ['data/vast-data.json'] },
      expected: /missing expected file/
    }
  ]

  for (const item of cases) {
    const tempRoot = await mkdtemp(join(tmpdir(), `vast-backup-${item.name.replace(/\s/g, '-')}-`))
    try {
      const archivePath = await createMinimalBackup(tempRoot, item.options)
      await assert.rejects(() => extractVastBackupArchive(archivePath, join(tempRoot, 'Extracted')), item.expected)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  }
})

test('backup extraction rejects duplicate and unexpected archive entries', async () => {
  for (const extra of [
    { path: 'data/vast-data.json', data: '{}' },
    { path: 'unexpected.txt', data: 'nope' }
  ]) {
    const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-extra-'))
    try {
      const archivePath = await createMinimalBackup(tempRoot, { extraEntries: [extra] })
      await assert.rejects(
        () => extractVastBackupArchive(archivePath, join(tempRoot, 'Extracted')),
        extra.path === 'data/vast-data.json' ? /Duplicate or empty/ : /Unexpected file/
      )
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  }
})

test('backup extraction rejects oversized archives before reading them and suspicious compression ratios', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-limits-'))
  try {
    const oversized = join(tempRoot, 'oversized.vastbackup')
    await writeFile(oversized, '')
    await truncate(oversized, 512 * 1024 * 1024 + 1)
    await assert.rejects(() => extractVastBackupArchive(oversized, join(tempRoot, 'Oversized')), /archive is too large/)

    const archivePath = await createMinimalBackup(tempRoot)
    const archive = await readFile(archivePath)
    const centralSignature = Buffer.from([0x50, 0x4b, 0x01, 0x02])
    const centralOffset = archive.indexOf(centralSignature)
    assert.ok(centralOffset >= 0)
    archive.writeUInt32LE(200 * 1024 * 1024, centralOffset + 24)
    await writeFile(archivePath, archive)
    await assert.rejects(() => extractVastBackupArchive(archivePath, join(tempRoot, 'Bomb')), /suspicious compression ratio/)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('backup parser accepts highly compressible GPU cache from legacy exports', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-legacy-gpu-cache-'))
  try {
    const archivePath = await createMinimalBackup(tempRoot, {
      extraEntries: [{ path: 'data/DawnWebGPUCache/data_3', data: Buffer.alloc(2 * 1024 * 1024) }]
    })
    const entries = await listZipEntries(archivePath)
    assert.equal(entries.includes('data/DawnWebGPUCache/data_3'), true)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('backup parser accepts legacy exports that expand beyond the old 1 GiB limit', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-legacy-size-'))
  try {
    const payload = randomBytes(1024 * 1024)
    const extraEntries = Array.from({ length: 6 }, (_, index) => ({
      path: `data/legacy-large-${index}.bin`,
      data: payload
    }))
    const archivePath = await createMinimalBackup(tempRoot, { extraEntries: extraEntries })
    const archive = await readFile(archivePath)
    const eocdSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06])
    const eocd = archive.lastIndexOf(eocdSignature)
    assert.ok(eocd >= 0)
    const entryCount = archive.readUInt16LE(eocd + 10)
    let cursor = archive.readUInt32LE(eocd + 16)
    let rewritten = 0
    for (let index = 0; index < entryCount; index += 1) {
      assert.equal(archive.readUInt32LE(cursor), 0x02014b50)
      const nameLength = archive.readUInt16LE(cursor + 28)
      const extraLength = archive.readUInt16LE(cursor + 30)
      const commentLength = archive.readUInt16LE(cursor + 32)
      const name = archive.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
      if (name.startsWith('data/legacy-large-')) {
        archive.writeUInt32LE(200 * 1024 * 1024, cursor + 24)
        rewritten += 1
      }
      cursor += 46 + nameLength + extraLength + commentLength
    }
    assert.equal(rewritten, 6)
    await writeFile(archivePath, archive)

    const entries = await listZipEntries(archivePath)
    assert.equal(entries.filter((entry) => entry.startsWith('data/legacy-large-')).length, 6)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('interrupted activation preserves the previous destination', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-interrupted-'))
  try {
    const archivePath = await createMinimalBackup(tempRoot)
    const destination = join(tempRoot, 'Current')
    await mkdir(destination, { recursive: true })
    await writeFile(join(destination, 'sentinel.txt'), 'keep-me', 'utf8')
    await assert.rejects(
      () => extractVastBackupArchive(archivePath, destination, { beforeActivateForTests: () => { throw new Error('simulated interruption') } }),
      /simulated interruption/
    )
    assert.equal(await readFile(join(destination, 'sentinel.txt'), 'utf8'), 'keep-me')
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('streaming backup round-trips a highly compressible profile file', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-compressible-'))
  try {
    const dataRoot = join(tempRoot, 'Data')
    const destinationPath = join(tempRoot, 'profile.vastbackup')
    const destination = join(tempRoot, 'Restored')
    const large = Buffer.alloc(8 * 1024 * 1024)
    await mkdir(dataRoot)
    await writeFile(join(dataRoot, 'vast-data.json'), '{}')
    await writeFile(join(dataRoot, 'state.bin'), large)
    const progress: number[] = []
    await createVastBackupArchive({
      dataRoot, destinationPath, appVersion: '1.0.0', appId: 'app.vast.browser', platform: process.platform,
      onProgress: ({ processedBytes, totalBytes }) => {
        assert.equal(totalBytes, large.length + 2)
        progress.push(processedBytes)
      }
    })
    assert.equal(progress[0], 0)
    assert.equal(progress.at(-1), large.length + 2)
    assert.deepEqual(progress, [...progress].sort((a, b) => a - b))
    assert.ok((await readFile(destinationPath)).length < large.length / 100)
    await extractVastBackupArchive(destinationPath, destination)
    assert.deepEqual(await readFile(join(destination, 'data', 'state.bin')), large)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('restore accepts ZIP32 stored files with data descriptors', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-zip-descriptors-'))
  try {
    const archive = await createMinimalBackup(tempRoot, { withDescriptors: true })
    const destination = join(tempRoot, 'Restored')
    await extractVastBackupArchive(archive, destination)
    assert.deepEqual(JSON.parse(await readFile(join(destination, 'data', 'vast-data.json'), 'utf8')).tabs, [])
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('cancellation during streaming keeps existing output and removes staging', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-cancel-'))
  try {
    const existingArchive = await createMinimalBackup(tempRoot)
    const original = await readFile(existingArchive)
    const destination = join(tempRoot, 'Existing')
    const dataRoot = join(tempRoot, 'Data')
    await mkdir(destination)
    await mkdir(dataRoot)
    await writeFile(join(destination, 'sentinel.txt'), 'keep me')
    await writeFile(join(dataRoot, 'vast-data.json'), '{}')

    const exportController = new AbortController()
    await assert.rejects(() => createVastBackupArchive({
      dataRoot, destinationPath: existingArchive, appVersion: '1.0.0', appId: 'app.vast.browser', platform: process.platform,
      signal: exportController.signal,
      onProgress: () => exportController.abort()
    }), /cancelled/i)
    assert.deepEqual(await readFile(existingArchive), original)

    const importController = new AbortController()
    await assert.rejects(() => extractVastBackupArchive(existingArchive, destination, {
      signal: importController.signal,
      onProgress: () => importController.abort()
    }), /cancelled/i)
    assert.equal(await readFile(join(destination, 'sentinel.txt'), 'utf8'), 'keep me')
    assert.deepEqual((await readdir(tempRoot)).sort(), ['Data', 'Existing', 'profile.vastbackup'])
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('restore rejects unsafe Windows names and mismatched local headers before promotion', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'vast-backup-headers-'))
  try {
    const destination = join(tempRoot, 'Restored')
    for (const path of ['data/CON.txt', 'data/nested/name:stream', 'data/nested/child.']) {
      const archive = await createMinimalBackup(tempRoot, { extraEntries: [{ path, data: '' }] })
      await assert.rejects(() => extractVastBackupArchive(archive, destination), /Unsafe archive entry/)
    }
    const archive = await createMinimalBackup(tempRoot)
    const bytes = await readFile(archive)
    bytes[30] ^= 1
    await writeFile(archive, bytes)
    await assert.rejects(() => extractVastBackupArchive(archive, destination), /Invalid Vast backup local entry name/)
    assert.deepEqual(await readdir(tempRoot), ['profile.vastbackup'])
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})
