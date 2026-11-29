const applyWindowsIcon = require('./apply-windows-icon.cjs')
const { applyElectronFuses } = require('./electron-fuses.cjs')
const { cp, mkdir } = require('node:fs/promises')
const { execFile } = require('node:child_process')
const { join } = require('node:path')
const { promisify } = require('node:util')
const { Arch } = require('electron-builder')
const { backupHelper, profileHelper } = require('./build-native-helpers.cjs')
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

module.exports = async function afterPackHardening(context) {
  checkPackagedPerformanceBudget(join(context.packager.getResourcesDir(context.appOutDir), 'app.asar'))
  // Both mutations happen in afterPack, before electron-builder performs any
  // platform signing. The fuses are verified from the packaged binary before
  // control returns to the signing pipeline.
  await applyWindowsIcon(context)
  await applyElectronFuses(context)
  await Promise.all([installNativeHelper(context, backupHelper), installNativeHelper(context, profileHelper)])
}
