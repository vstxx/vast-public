const applyWindowsIcon = require('./apply-windows-icon.cjs')
const { applyElectronFuses } = require('./electron-fuses.cjs')
const { createHash } = require('node:crypto')
const { cp, mkdir, readFile, writeFile } = require('node:fs/promises')
const { execFile } = require('node:child_process')
const { join, resolve } = require('node:path')
const { promisify } = require('node:util')
const { Arch } = require('electron-builder')
const { backupHelper, profileHelper, agentHelper, updaterHelper } = require('./build-native-helpers.cjs')
const { checkPackagedPerformanceBudget } = require('./check-performance-budget.cjs')

async function installNativeHelper(context, { name, executable, buildDirectory }) {
  if (context.electronPlatformName !== process.platform || Arch[context.arch] !== process.arch) {
    throw new Error('Build Vast’s native helpers and package Vast on the target OS and architecture.')
  }
  const destination = join(context.packager.getResourcesDir(context.appOutDir), name)
  await mkdir(destination, { recursive: true })
  await Promise.all([
    cp(join(buildDirectory, executable), join(destination, executable)),
    cp(join(buildDirectory, 'licenses'), join(destination, 'licenses'), { recursive: true })
  ])
  const { stdout } = await promisify(execFile)(join(destination, executable), ['--protocol-version'], {
    windowsHide: true,
    timeout: 10_000
  })
  if (stdout.trim() !== '1') throw new Error('The packaged ' + name + ' helper uses an incompatible protocol.')
}

/**
 * Everything the NSIS installer does besides copying files. vast-updater
 * replaces files in place only when the installed and the new build carry the
 * same fingerprint; otherwise it runs the full installer.
 */
async function installFingerprint(context) {
  const config = context.packager.config
  const nsis = config.nsis ?? {}
  const include = nsis.include ? (await readFile(resolve(context.packager.projectDir, nsis.include), 'utf8')).replace(/\r\n/g, '\n') : ''
  const parts = [
    'vast-install-fingerprint-1', require('electron-builder/package.json').version, config.appId, config.productName,
    JSON.stringify(nsis), JSON.stringify(config.protocols ?? []), JSON.stringify(config.fileAssociations ?? []), include
  ]
  return {
    fingerprint: createHash('sha256').update(parts.join('\0')).digest('hex'),
    // Installer steps the in-place update repeats (resources/installer.nsh customInstall).
    steps: { registerShell: include.includes('vast-agent.exe" --register-shell') }
  }
}

async function installUpdaterHelper(context) {
  if (context.electronPlatformName !== 'win32' || process.env.VAST_DISTRIBUTION_CHANNEL === 'microsoft-store') return
  await installNativeHelper(context, updaterHelper)
  const directory = join(context.packager.getResourcesDir(context.appOutDir), updaterHelper.name)
  const { fingerprint, steps } = await installFingerprint(context)
  await Promise.all([
    writeFile(join(directory, 'install-fingerprint.txt'), fingerprint + '\n', 'utf8'),
    writeFile(join(directory, 'install-steps.json'), JSON.stringify(steps) + '\n', 'utf8')
  ])
}

module.exports = async function afterPackHardening(context) {
  checkPackagedPerformanceBudget(join(context.packager.getResourcesDir(context.appOutDir), 'app.asar'))
  // Both mutations happen in afterPack, before electron-builder performs any
  // platform signing. The fuses are verified from the packaged binary before
  // control returns to the signing pipeline.
  await applyWindowsIcon(context)
  await applyElectronFuses(context)
  await Promise.all([
    installNativeHelper(context, backupHelper), installNativeHelper(context, profileHelper), installNativeHelper(context, agentHelper),
    installUpdaterHelper(context)
  ])
}
