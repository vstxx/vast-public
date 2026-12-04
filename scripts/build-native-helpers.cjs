const { spawnSync } = require('node:child_process')
const { copyFileSync, mkdirSync, readdirSync, renameSync, unlinkSync, utimesSync } = require('node:fs')
const { basename, dirname, join } = require('node:path')

const root = join(__dirname, '..')
function nativeHelper(name) {
  const executable = process.platform === 'win32' ? name + '.exe' : name
  return { name, executable, buildDirectory: join(root, '.vast-build', name, process.platform + '-' + process.arch) }
}

const backupHelper = nativeHelper('vast-backup')
const profileHelper = nativeHelper('vast-profile')
const agentHelper = nativeHelper('vast-agent')
// Installs Direct updates in place; Windows only.
const updaterHelper = nativeHelper('vast-updater')

function cargo(name, args, capture = false) {
  const manifest = join(root, 'tools', name, 'Cargo.toml')
  const result = spawnSync('cargo', [...args, '--locked', '--manifest-path', manifest], {
    cwd: root, encoding: 'utf8', windowsHide: true, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit'
  })
  if (result.error?.code === 'ENOENT') throw new Error('Rust and Cargo are required to build ' + name + '.')
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('Cargo failed to build ' + name + '.')
  return result.stdout
}

function buildNativeHelper({ name, executable, buildDirectory }) {
  const target = join(root, '.vast-build', name + '-cargo')
  // Only the helper itself: tools/vast-updater also builds the release bootstrapper.
  cargo(name, ['build', '--release', '--bin', name, '--target-dir', target])
  const toolchain = spawnSync('rustc', ['-vV'], { cwd: root, encoding: 'utf8', windowsHide: true })
  const host = /^host: (.+)$/m.exec(toolchain.stdout ?? '')?.[1].trim()
  if (!host) throw new Error('Could not resolve the Rust host target.')
  const metadata = JSON.parse(cargo(name, ['metadata', '--format-version', '1', '--filter-platform', host], true))
  const resolved = new Set(metadata.resolve.nodes.map((node) => node.id))
  const licenses = join(buildDirectory, 'licenses')
  const expected = new Set()
  const stagedAt = new Date()
  mkdirSync(licenses, { recursive: true })
  for (const dependency of metadata.packages.filter((item) => item.source && resolved.has(item.id))) {
    const source = dirname(dependency.manifest_path)
    const notices = readdirSync(source, { withFileTypes: true })
      .filter((file) => file.isFile() && /^(?:LICENSE|COPYING|NOTICE)(?:[.-]|$)/i.test(file.name))
    if (!notices.length && dependency.license !== 'Unlicense') throw new Error('Missing license files for ' + dependency.name)
    for (const file of notices) {
      const name = dependency.name + '-' + dependency.version + '-' + file.name
      expected.add(name)
      copyFileSync(join(source, file.name), join(licenses, name))
      // Some crates.io tarballs carry 1970s timestamps, which the update ZIP
      // (Compress-Archive) cannot store. The notice's date means nothing.
      utimesSync(join(licenses, name), stagedAt, stagedAt)
    }
  }
  for (const entry of readdirSync(licenses, { withFileTypes: true })) {
    if (entry.isFile() && !expected.has(entry.name)) unlinkSync(join(licenses, entry.name))
  }
  const binary = join(buildDirectory, executable)
  const staged = join(buildDirectory, process.pid + '-' + basename(binary))
  copyFileSync(join(target, 'release', executable), staged)
  renameSync(staged, binary)
}

function buildNativeHelpers() {
  buildNativeHelper(backupHelper)
  buildNativeHelper(profileHelper)
  buildNativeHelper(agentHelper)
  if (process.platform === 'win32') buildNativeHelper(updaterHelper)
}

if (require.main === module) {
  try {
    buildNativeHelpers()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

module.exports = { buildNativeHelpers, buildNativeHelper, backupHelper, profileHelper, agentHelper, updaterHelper }
