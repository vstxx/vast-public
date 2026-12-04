$ErrorActionPreference = 'Stop'

# End-to-end checks of the standalone updater (`vast-updater.exe update`).
# Function-level behaviour (version order, registry metadata, legacy profile
# rules, long paths, Video & Audio cleanup) is covered by the Rust unit tests
# in tools/vast-updater.
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$Updater = if ($env:VAST_UPDATER_TEST_EXE) {
  $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($env:VAST_UPDATER_TEST_EXE)
} else {
  & node -e "const h = require(process.argv[1]); h.buildNativeHelper(h.updaterHelper)" (Join-Path $RepoRoot 'scripts\build-native-helpers.cjs')
  if ($LASTEXITCODE -ne 0) { throw 'Building vast-updater failed.' }
  Join-Path $RepoRoot '.vast-build\vast-updater\win32-x64\vast-updater.exe'
}
if (-not (Test-Path -LiteralPath $Updater)) {
  throw "Updater missing: $Updater"
}

function Assert-True {
  param([bool] $Condition, [string] $Message)
  if (-not $Condition) { throw "Assertion failed: $Message" }
}

function Assert-Equal {
  param([object] $Expected, [object] $Actual, [string] $Message)
  if ($Expected -ne $Actual) { throw "Assertion failed: $Message. Expected '$Expected', got '$Actual'." }
}

function Read-Text {
  param([string] $Path)
  return (Get-Content -Raw -LiteralPath $Path).Trim()
}

. (Join-Path $PSScriptRoot 'file-sha256.ps1')

function New-TestRoot {
  $root = Join-Path ([System.IO.Path]::GetTempPath()) ("vast-updater-test-{0}" -f ([System.Guid]::NewGuid().ToString('N')))
  New-Item -ItemType Directory -Path $root -Force | Out-Null
  return $root
}

function New-TestPayload {
  param([string] $Root)
  $payload = Join-Path $Root 'payload'
  New-Item -ItemType Directory -Path (Join-Path $payload 'resources'), (Join-Path $payload 'locales') -Force | Out-Null
  Set-Content -Path (Join-Path $payload 'Vast.exe') -Value 'vast-runtime-1.0.4' -Encoding UTF8
  Set-Content -Path (Join-Path $payload 'resources\app.asar') -Value 'asar-1.0.4' -Encoding UTF8
  Set-Content -Path (Join-Path $payload 'resources\version.json') -Value '{"version":"1.0.4","edition":"free"}' -Encoding UTF8
  Set-Content -Path (Join-Path $payload 'locales\en-US.pak') -Value 'locale-1.0.4' -Encoding UTF8
  Set-Content -Path (Join-Path $payload 'chrome_100_percent.pak') -Value 'pak-1.0.4' -Encoding UTF8
  return $payload
}

function New-TestInstall {
  param([string] $Root)
  $install = Join-Path $Root 'install'
  New-Item -ItemType Directory -Path (Join-Path $install 'resources'), (Join-Path $install 'profiles'), (Join-Path $install 'notes') -Force | Out-Null
  Set-Content -Path (Join-Path $install 'Vast.exe') -Value 'vast-runtime-1.0.3' -Encoding UTF8
  Set-Content -Path (Join-Path $install 'resources\app.asar') -Value 'asar-1.0.3' -Encoding UTF8
  Set-Content -Path (Join-Path $install 'version.json') -Value '{"version":"1.0.3"}' -Encoding UTF8
  Set-Content -Path (Join-Path $install 'profiles\profile.json') -Value '{"name":"primary"}' -Encoding UTF8
  Set-Content -Path (Join-Path $install 'notes\personal.md') -Value 'keep me' -Encoding UTF8
  return $install
}

function New-TestUserData {
  param([string] $Root)
  $userData = Join-Path $Root 'user-data'
  foreach ($folder in 'Bookmarks', 'Sessions', 'Network', 'Partitions\vast-default\Network', 'Partitions\vast-default\Service Worker\Database', 'Partitions\vast-default\Service Worker\CacheStorage\volatile-cache', 'Partitions\vast-default\Code Cache\js') {
    New-Item -ItemType Directory -Path (Join-Path $userData $folder) -Force | Out-Null
  }
  Set-Content -Path (Join-Path $userData 'settings.json') -Value '{"theme":"dark"}' -Encoding UTF8
  Set-Content -Path (Join-Path $userData 'vast-data.json') -Value '{"schemaVersion":5,"bookmarks":[{"title":"Keep"}]}' -Encoding UTF8
  Set-Content -Path (Join-Path $userData 'Bookmarks\bookmarks.json') -Value '{"items":[{"title":"Vast"}]}' -Encoding UTF8
  Set-Content -Path (Join-Path $userData 'Sessions\session.json') -Value '{"tabs":["https://example.test"]}' -Encoding UTF8
  Set-Content -Path (Join-Path $userData 'Network\Cookies') -Value 'default-cookie-db' -Encoding UTF8
  Set-Content -Path (Join-Path $userData 'Partitions\vast-default\Network\Cookies') -Value 'partition-cookie-db' -Encoding UTF8
  Set-Content -Path (Join-Path $userData 'Partitions\vast-default\Service Worker\Database\service-worker-db') -Value 'preserve-service-worker-registration' -Encoding UTF8
  Set-Content -Path (Join-Path $userData 'Partitions\vast-default\Service Worker\CacheStorage\volatile-cache\index.txt') -Value 'recoverable-cache-entry' -Encoding UTF8
  Set-Content -Path (Join-Path $userData 'Partitions\vast-default\Code Cache\js\index') -Value 'recoverable-code-cache' -Encoding UTF8
  return $userData
}

function New-TestLegacyUserData {
  param([string] $Root)
  $legacy = Join-Path $Root 'legacy-user-data'
  New-Item -ItemType Directory -Path (Join-Path $legacy 'ProfileStorage'), (Join-Path $legacy 'Network'), (Join-Path $legacy 'Partitions\vast-default\Network') -Force | Out-Null
  Set-Content -Path (Join-Path $legacy 'vast-data.json') -Value '{"schemaVersion":5,"bookmarks":[{"title":"Keep"}],"tabs":[{"url":"https://keep.example"}],"settings":{"theme":"custom"}}' -Encoding UTF8
  Set-Content -Path (Join-Path $legacy 'ProfileStorage\profile.sqlite') -Value 'legacy-live-profile' -Encoding UTF8
  Set-Content -Path (Join-Path $legacy 'ProfileStorage\profile.sqlite-wal') -Value 'legacy-profile-wal' -Encoding UTF8
  Set-Content -Path (Join-Path $legacy 'vast-network-devices.json') -Value '{"devices":[{"name":"router"}]}' -Encoding UTF8
  Set-Content -Path (Join-Path $legacy 'Local State') -Value '{"os_crypt":{"encrypted_key":"legacy-key"}}' -Encoding UTF8
  Set-Content -Path (Join-Path $legacy 'Network\Cookies') -Value 'legacy-default-cookie-db' -Encoding UTF8
  Set-Content -Path (Join-Path $legacy 'Partitions\vast-default\Network\Cookies') -Value 'legacy-partition-cookie-db' -Encoding UTF8
  return $legacy
}

# Runs the updater and returns its result record ({ ExitCode, Status, ... }).
function Invoke-Updater {
  param([string[]] $Arguments, [string] $Root)
  $resultPath = Join-Path $Root ("result-{0}.json" -f ([System.Guid]::NewGuid().ToString('N')))
  $output = & $Updater update @Arguments -NonInteractive -ResultPath $resultPath 2>&1
  $exitCode = $LASTEXITCODE
  Assert-True (Test-Path -LiteralPath $resultPath) "updater should write its result. Output: $output"
  $result = Get-Content -Raw -LiteralPath $resultPath | ConvertFrom-Json
  $result | Add-Member -NotePropertyName ExitCode -NotePropertyValue $exitCode
  $result | Add-Member -NotePropertyName Output -NotePropertyValue ($output -join "`n")
  return $result
}

$root = New-TestRoot
try {
  $payload = New-TestPayload -Root $root
  $install = New-TestInstall -Root $root
  $userData = New-TestUserData -Root $root
  $largeProfilePath = Join-Path $userData 'Partitions\vast-workspace-large\IndexedDB\large-profile.leveldb'
  New-Item -ItemType Directory -Path (Split-Path -Parent $largeProfilePath) -Force | Out-Null
  [IO.File]::WriteAllBytes($largeProfilePath, (New-Object byte[] (16 * 1024 * 1024)))
  $largeProfileHash = Get-Sha256 $largeProfilePath
  $logPath = Join-Path $root 'updater.log'
  $backupRoot = Join-Path $userData 'Backups'
  $common = @('-InstallPath', $install, '-PayloadPath', $payload, '-UserDataRoot', $userData, '-BackupRoot', $backupRoot, '-LogPath', $logPath, '-TargetVersion', '1.0.4')

  $result = Invoke-Updater -Root $root -Arguments ($common + @('-TargetEdition', 'free'))
  Assert-Equal 0 $result.ExitCode "update should exit 0. Output: $($result.Output)"
  Assert-Equal 'Updated' $result.Status 'update should report Updated'
  Assert-True ($result.Output -match 'Vast Browser updated successfully to version 1\.0\.4\.') 'console should confirm the update'
  Assert-Equal '1.0.4' ((Get-Content -Raw (Join-Path $install 'version.json') | ConvertFrom-Json).version) 'installed version should be updated'
  Assert-Equal 'vast-runtime-1.0.4' (Read-Text (Join-Path $install 'Vast.exe')) 'runtime executable should be replaced'
  Assert-Equal 'asar-1.0.4' (Read-Text (Join-Path $install 'resources\app.asar')) 'app archive should be replaced'
  Assert-Equal 'pak-1.0.4' (Read-Text (Join-Path $install 'chrome_100_percent.pak')) 'new runtime files should be added'
  Assert-Equal '{"name":"primary"}' (Read-Text (Join-Path $install 'profiles\profile.json')) 'install-local profiles should be preserved'
  Assert-Equal 'keep me' (Read-Text (Join-Path $install 'notes\personal.md')) 'install-local notes should be preserved'
  Assert-Equal '{"schemaVersion":5,"bookmarks":[{"title":"Keep"}]}' (Read-Text (Join-Path $userData 'vast-data.json')) 'main Vast data file should be preserved'
  Assert-Equal '{"theme":"dark"}' (Read-Text (Join-Path $userData 'settings.json')) 'settings should be preserved'
  Assert-True ((Get-Content -Raw -Path $logPath) -match 'Update completed successfully') 'log should record success'
  Assert-True ($result.BackupPath.StartsWith($backupRoot, [System.StringComparison]::OrdinalIgnoreCase)) 'backup should be created in the requested root'
  Assert-True (Test-Path -LiteralPath (Join-Path $result.BackupPath 'backup-manifest.json')) 'backup should have a manifest'
  Assert-Equal 'default-cookie-db' (Read-Text (Join-Path $result.BackupPath 'user-data-1\Network\Cookies')) 'default-session cookies should be backed up'
  Assert-Equal 'partition-cookie-db' (Read-Text (Join-Path $result.BackupPath 'user-data-1\Partitions\vast-default\Network\Cookies')) 'partition cookies should be backed up'
  Assert-Equal '{"name":"primary"}' (Read-Text (Join-Path $result.BackupPath 'install-local\profiles\profile.json')) 'install-local profiles should be backed up'
  $largeProfileBackup = Join-Path $result.BackupPath 'user-data-1\Partitions\vast-workspace-large\IndexedDB\large-profile.leveldb'
  Assert-Equal $largeProfileHash (Get-Sha256 $largeProfileBackup) 'large profile backup must preserve exact bytes'
  Assert-Equal 'preserve-service-worker-registration' (Read-Text (Join-Path $result.BackupPath 'user-data-1\Partitions\vast-default\Service Worker\Database\service-worker-db')) 'service worker registration data should be backed up'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $result.BackupPath 'user-data-1\Partitions\vast-default\Service Worker\CacheStorage'))) 'recoverable service worker cache storage should not be backed up'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $result.BackupPath 'user-data-1\Partitions\vast-default\Code Cache'))) 'recoverable code cache should not be backed up'
  Assert-True (-not ((Get-Content -Raw -Path (Join-Path $install 'version.json')) -match 'edition')) 'new installed version metadata must not generate edition'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $install '.vast-update'))) 'a verified update should leave no transaction folder'

  Set-Content -Path (Join-Path $payload 'resources\app.asar') -Value 'asar-1.0.4-repaired' -Encoding UTF8
  $repair = Invoke-Updater -Root $root -Arguments $common
  Assert-Equal 'Repaired' $repair.Status 'same-version update should repair changed runtime files'
  Assert-Equal 'asar-1.0.4-repaired' (Read-Text (Join-Path $install 'resources\app.asar')) 'same-version repair should replace changed runtime file'

  $current = Invoke-Updater -Root $root -Arguments @('-InstallPath', $install, '-PayloadPath', $payload, '-UserDataRoot', $userData, '-LogPath', $logPath, '-TargetVersion', '1.0.4')
  Assert-Equal 0 $current.ExitCode 'an up-to-date installation is not an error'
  Assert-Equal 'AlreadyCurrent' $current.Status 'second update should detect current version'
  Assert-True ($current.Output -match 'already version 1\.0\.4') 'console should say no update was needed'
} finally {
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}

$migrationRoot = New-TestRoot
$previousAppData = $env:APPDATA
$previousLocalAppData = $env:LOCALAPPDATA
try {
  $env:APPDATA = Join-Path $migrationRoot 'isolated-appdata'
  $env:LOCALAPPDATA = Join-Path $migrationRoot 'isolated-localappdata'
  New-Item -ItemType Directory -Path $env:APPDATA, $env:LOCALAPPDATA -Force | Out-Null
  $payload = New-TestPayload -Root $migrationRoot
  $install = New-TestInstall -Root $migrationRoot
  $newUserData = Join-Path $migrationRoot 'new-user-data'
  $legacyUserData = New-TestLegacyUserData -Root $migrationRoot
  $configPath = Join-Path $migrationRoot 'updater.config.json'
  New-Item -ItemType Directory -Path $newUserData -Force | Out-Null
  Set-Content -Path (Join-Path $newUserData 'vast-data.json') -Value '{"schemaVersion":5,"bookmarks":[],"tabs":[],"settings":{"theme":"default"}}' -Encoding UTF8
  Set-Content -Path (Join-Path $newUserData 'Local State') -Value '{"os_crypt":{"encrypted_key":"new-default-key"}}' -Encoding UTF8
  @{
    targetVersion = '1.0.4'
    targetEdition = 'free'
    payloadPath = $payload
    installPaths = @($install)
    userDataPaths = @($newUserData, $legacyUserData)
    backupRoot = (Join-Path $migrationRoot 'updater-backups')
    processNames = @('DefinitelyNotVast')
    criticalUserDataItems = @('vast-data.json', 'ProfileStorage', 'vast-network-devices.json', 'Local State', 'Network', 'Partitions')
  } | ConvertTo-Json -Depth 5 | Set-Content -Path $configPath -Encoding UTF8

  # Target version, payload and install all come from the configuration.
  $migration = Invoke-Updater -Root $migrationRoot -Arguments @('-ConfigPath', $configPath, '-LogPath', (Join-Path $migrationRoot 'migration.log'))
  Assert-Equal 'Updated' $migration.Status "configured update should succeed. Output: $($migration.Output)"
  Assert-Equal (Read-Text (Join-Path $legacyUserData 'vast-data.json')) (Read-Text (Join-Path $newUserData 'vast-data.json')) 'legacy main data should migrate to canonical user data root'
  Assert-Equal 'legacy-live-profile' (Read-Text (Join-Path $newUserData 'ProfileStorage\profile.sqlite')) 'live profile should migrate alongside its compatibility snapshot'
  Assert-Equal 'legacy-profile-wal' (Read-Text (Join-Path $newUserData 'ProfileStorage\profile.sqlite-wal')) 'profile WAL should migrate with its database'
  Assert-Equal (Read-Text (Join-Path $legacyUserData 'vast-network-devices.json')) (Read-Text (Join-Path $newUserData 'vast-network-devices.json')) 'legacy network devices should migrate'
  Assert-Equal 'legacy-default-cookie-db' (Read-Text (Join-Path $newUserData 'Network\Cookies')) 'legacy default-session cookies should migrate'
  Assert-Equal 'legacy-partition-cookie-db' (Read-Text (Join-Path $newUserData 'Partitions\vast-default\Network\Cookies')) 'legacy partition cookies should migrate'
  Assert-True (@(Get-ChildItem -LiteralPath (Join-Path $newUserData 'Backups') -Filter 'migration-manifest.json' -File -Recurse).Count -eq 1) 'replaced canonical items should be kept with a migration manifest'
} finally {
  if ($null -eq $previousAppData) { Remove-Item Env:\APPDATA -ErrorAction SilentlyContinue } else { $env:APPDATA = $previousAppData }
  if ($null -eq $previousLocalAppData) { Remove-Item Env:\LOCALAPPDATA -ErrorAction SilentlyContinue } else { $env:LOCALAPPDATA = $previousLocalAppData }
  Remove-Item -LiteralPath $migrationRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$lockRoot = New-TestRoot
try {
  $payload = New-TestPayload -Root $lockRoot
  $install = New-TestInstall -Root $lockRoot
  $userData = New-TestUserData -Root $lockRoot
  $stream = [System.IO.File]::Open((Join-Path $install 'Vast.exe'), [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
  try {
    $locked = Invoke-Updater -Root $lockRoot -Arguments @('-InstallPath', $install, '-PayloadPath', $payload, '-UserDataRoot', $userData, '-BackupRoot', (Join-Path $lockRoot 'b'), '-LogPath', (Join-Path $lockRoot 'locked.log'), '-TargetVersion', '1.0.4')
    Assert-Equal 1 $locked.ExitCode 'locked runtime file should make update fail'
    Assert-Equal 'Failed' $locked.Status 'locked runtime file should report failure'
    Assert-True ($locked.Error -match 'Cannot update locked or protected file') 'failure should name the locked file'
    Assert-True ($locked.Output -match 'Vast Browser update failed\.') 'console should report failure'
  } finally {
    $stream.Dispose()
  }
  Assert-Equal '{"version":"1.0.3"}' (Read-Text (Join-Path $install 'version.json')) 'locked-file failure should leave installed version unchanged'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $lockRoot 'b'))) 'locked-file failure should stop before backing up'
} finally {
  Remove-Item -LiteralPath $lockRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$dryRunRoot = New-TestRoot
try {
  $payload = New-TestPayload -Root $dryRunRoot
  $install = New-TestInstall -Root $dryRunRoot
  $userData = New-TestUserData -Root $dryRunRoot
  $beforeExe = Read-Text (Join-Path $install 'Vast.exe')
  $beforeData = Read-Text (Join-Path $userData 'vast-data.json')
  $dryRun = Invoke-Updater -Root $dryRunRoot -Arguments @('-InstallPath', $install, '-PayloadPath', $payload, '-UserDataRoot', $userData, '-LogPath', (Join-Path $dryRunRoot 'dry-run.log'), '-TargetVersion', '1.0.4', '-DryRun')
  Assert-Equal 'DryRun' $dryRun.Status 'dry run should report its non-mutating mode'
  Assert-Equal $beforeExe (Read-Text (Join-Path $install 'Vast.exe')) 'dry run should not modify runtime files'
  Assert-Equal $beforeData (Read-Text (Join-Path $userData 'vast-data.json')) 'dry run should not modify user data'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $install '.vast-update'))) 'dry run should not create a runtime transaction folder'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $userData 'Backups'))) 'dry run should not create user-data backups'
} finally {
  Remove-Item -LiteralPath $dryRunRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$validationRoot = New-TestRoot
try {
  $payload = New-TestPayload -Root $validationRoot
  $install = New-TestInstall -Root $validationRoot
  $userData = New-TestUserData -Root $validationRoot
  $downgrade = Invoke-Updater -Root $validationRoot -Arguments @('-InstallPath', $install, '-PayloadPath', $payload, '-UserDataRoot', $userData, '-LogPath', (Join-Path $validationRoot 'v.log'), '-TargetVersion', '1.0.2')
  Assert-Equal 1 $downgrade.ExitCode 'updater should reject a mismatched payload before writing files'
  Assert-Equal 'vast-runtime-1.0.3' (Read-Text (Join-Path $install 'Vast.exe')) 'rejected update should not modify the runtime'

  Set-Content -Path (Join-Path $install 'version.json') -Value '{"version":"1.0.5"}' -Encoding UTF8
  $newer = Invoke-Updater -Root $validationRoot -Arguments @('-InstallPath', $install, '-PayloadPath', $payload, '-UserDataRoot', $userData, '-LogPath', (Join-Path $validationRoot 'v.log'), '-TargetVersion', '1.0.4')
  Assert-True ($newer.Error -match 'Refusing to downgrade') 'updater should refuse to downgrade a newer installation'
  Assert-Equal 'vast-runtime-1.0.3' (Read-Text (Join-Path $install 'Vast.exe')) 'rejected downgrade should not modify the runtime'

  Remove-Item -LiteralPath (Join-Path $payload 'resources\app.asar') -Force
  $incomplete = Invoke-Updater -Root $validationRoot -Arguments @('-InstallPath', $install, '-PayloadPath', $payload, '-UserDataRoot', $userData, '-LogPath', (Join-Path $validationRoot 'v.log'), '-TargetVersion', '1.0.4')
  Assert-True ($incomplete.Error -match 'Missing required file') 'incomplete update payload should fail validation'
} finally {
  Remove-Item -LiteralPath $validationRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$rollbackRoot = New-TestRoot
try {
  $payload = New-TestPayload -Root $rollbackRoot
  $install = New-TestInstall -Root $rollbackRoot
  $userData = New-TestUserData -Root $rollbackRoot
  $rollbackProfilePath = Join-Path $userData 'Partitions\vast-workspace-large\IndexedDB\rollback-profile.leveldb'
  New-Item -ItemType Directory -Path (Split-Path -Parent $rollbackProfilePath) -Force | Out-Null
  [IO.File]::WriteAllBytes($rollbackProfilePath, (New-Object byte[] (64 * 1024 * 1024)))
  $rollbackProfileHash = Get-Sha256 $rollbackProfilePath
  $rollbackBackupRoot = Join-Path $rollbackRoot 'updater-backups'
  $logPath = Join-Path $rollbackRoot 'rollback.log'
  # A file where the payload needs a folder makes the copy fail midway.
  Set-Content -LiteralPath (Join-Path $install 'locales') -Value 'parent-path-collision' -Encoding UTF8

  $rollback = Invoke-Updater -Root $rollbackRoot -Arguments @('-InstallPath', $install, '-PayloadPath', $payload, '-UserDataRoot', $userData, '-BackupRoot', $rollbackBackupRoot, '-LogPath', $logPath, '-TargetVersion', '1.0.4')
  Assert-Equal 1 $rollback.ExitCode 'mid-copy failure should fail the update'
  Assert-True ($rollback.Error -match 'rollback was attempted') 'failure should say the runtime was rolled back'
  Assert-Equal 'vast-runtime-1.0.3' (Read-Text (Join-Path $install 'Vast.exe')) 'rollback should restore an already replaced executable'
  Assert-Equal 'asar-1.0.3' (Read-Text (Join-Path $install 'resources\app.asar')) 'rollback should preserve the old application archive'
  Assert-Equal '{"version":"1.0.3"}' (Read-Text (Join-Path $install 'version.json')) 'rollback should preserve the installed version'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $install 'chrome_100_percent.pak'))) 'rollback should remove newly introduced runtime files'
  Assert-Equal $rollbackProfileHash (Get-Sha256 $rollbackProfilePath) 'rollback must leave a large active profile byte-exact'
  $rollbackBackupProfile = Get-ChildItem -LiteralPath $rollbackBackupRoot -Filter 'rollback-profile.leveldb' -File -Recurse | Select-Object -First 1
  Assert-True ($null -ne $rollbackBackupProfile) 'failed update should retain the large pre-update profile backup'
  Assert-Equal $rollbackProfileHash (Get-Sha256 $rollbackBackupProfile.FullName) 'large rollback backup must preserve exact profile bytes'
  Assert-True ((Get-Content -Raw -LiteralPath $logPath) -match 'Rolling back application runtime changes') 'rollback should be recorded in the updater log'
} finally {
  Remove-Item -LiteralPath $rollbackRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$backupFailureRoot = New-TestRoot
try {
  $payload = New-TestPayload -Root $backupFailureRoot
  $install = New-TestInstall -Root $backupFailureRoot
  $userData = New-TestUserData -Root $backupFailureRoot
  $stream = [System.IO.File]::Open((Join-Path $userData 'vast-data.json'), [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
  try {
    $backupFailure = Invoke-Updater -Root $backupFailureRoot -Arguments @('-InstallPath', $install, '-PayloadPath', $payload, '-UserDataRoot', $userData, '-BackupRoot', (Join-Path $backupFailureRoot 'updater-backups'), '-LogPath', (Join-Path $backupFailureRoot 'b.log'), '-TargetVersion', '1.0.4')
    Assert-Equal 1 $backupFailure.ExitCode 'failure to back up critical user data should abort the update'
    Assert-True ($backupFailure.Error -match 'Critical user data backup failed') 'failure should name the backup'
    Assert-Equal 'vast-runtime-1.0.3' (Read-Text (Join-Path $install 'Vast.exe')) 'backup failure should abort before runtime replacement'
  } finally {
    $stream.Dispose()
  }
} finally {
  Remove-Item -LiteralPath $backupFailureRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$longPathRoot = New-TestRoot
$previousLocalAppData = $env:LOCALAPPDATA
try {
  $env:LOCALAPPDATA = Join-Path $longPathRoot 'local-app-data'
  $payload = New-TestPayload -Root $longPathRoot
  $install = New-TestInstall -Root $longPathRoot
  $longUserData = Join-Path $longPathRoot ('custom-user-data-' + ('x' * 60))
  $longRelativePath = 'Partitions\vast-workspace-workspace-personal\IndexedDB\https_test-pages.privacytests2.org_0.indexeddb.leveldb\MANIFEST-000001'
  $longSource = '\\?\' + (Join-Path $longUserData $longRelativePath)
  [System.IO.Directory]::CreateDirectory((Split-Path -Parent $longSource)) | Out-Null
  [System.IO.File]::WriteAllText($longSource, 'long-path-critical-data')

  $long = Invoke-Updater -Root $longPathRoot -Arguments @('-InstallPath', $install, '-PayloadPath', $payload, '-UserDataRoot', $longUserData, '-LogPath', (Join-Path $longPathRoot 'long.log'), '-TargetVersion', '1.0.4')
  Assert-Equal 'Updated' $long.Status "long-path update should succeed. Output: $($long.Output)"
  Assert-True ($long.BackupPath.StartsWith((Join-Path $env:LOCALAPPDATA 'Vast\UpdaterBackups'), [System.StringComparison]::OrdinalIgnoreCase)) 'default updater backups should stay outside a potentially deep custom profile root'
  $longDestination = Join-Path (Join-Path $long.BackupPath 'user-data-1') $longRelativePath
  Assert-True ($longDestination.Length -gt 260) 'long-path regression fixture should exceed the legacy Windows MAX_PATH limit'
  Assert-Equal 'long-path-critical-data' ([System.IO.File]::ReadAllText('\\?\' + $longDestination)) 'long-path backup should preserve file contents'
} finally {
  if ($null -eq $previousLocalAppData) { Remove-Item Env:\LOCALAPPDATA -ErrorAction SilentlyContinue } else { $env:LOCALAPPDATA = $previousLocalAppData }
  & cmd /c rd /s /q "\\?\$longPathRoot" 2>$null
  Remove-Item -LiteralPath $longPathRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$avidaeRoot = New-TestRoot
try {
  $payload = New-TestPayload -Root $avidaeRoot
  $install = New-TestInstall -Root $avidaeRoot
  $userData = New-TestUserData -Root $avidaeRoot
  # Pre-module installation: bundled runtime and source under resources.
  $bundledRuntime = Join-Path $install 'resources\avidae-runtime'
  New-Item -ItemType Directory -Path (Join-Path $bundledRuntime 'media'), (Join-Path $bundledRuntime 'ms-playwright\chromium-1\chrome-win64') -Force | Out-Null
  Set-Content -Path (Join-Path $bundledRuntime 'runtime-manifest.json') -Value '{"schemaVersion":3,"playwrightBrowsersPath":"ms-playwright"}' -Encoding UTF8
  Set-Content -Path (Join-Path $bundledRuntime 'media\ffmpeg.exe') -Value 'ffmpeg' -Encoding UTF8
  Set-Content -Path (Join-Path $bundledRuntime 'ms-playwright\chromium-1\chrome-win64\chrome.exe') -Value 'chromium' -Encoding UTF8
  New-Item -ItemType Directory -Path (Join-Path $install 'resources\avidae\static') -Force | Out-Null
  Set-Content -Path (Join-Path $install 'resources\avidae\app.py') -Value 'app' -Encoding UTF8
  # Video & Audio jobs and media live in the profile and must survive.
  $mediaData = Join-Path $userData 'avidae\downloads'
  New-Item -ItemType Directory -Path $mediaData -Force | Out-Null
  Set-Content -Path (Join-Path $mediaData 'recording.mp4') -Value 'user media' -Encoding UTF8
  # A user folder with a similar name elsewhere must survive.
  New-Item -ItemType Directory -Path (Join-Path $install 'notes\avidae-runtime') -Force | Out-Null
  Set-Content -Path (Join-Path $install 'notes\avidae-runtime\keep.txt') -Value 'keep' -Encoding UTF8
  $arguments = @('-InstallPath', $install, '-PayloadPath', $payload, '-UserDataRoot', $userData, '-BackupRoot', (Join-Path $avidaeRoot 'backups'), '-LogPath', (Join-Path $avidaeRoot 'avidae.log'), '-TargetVersion', '1.0.4')

  $avidae = Invoke-Updater -Root $avidaeRoot -Arguments $arguments
  Assert-Equal 'Updated' $avidae.Status 'update with bundled Video & Audio should succeed'
  Assert-True (-not (Test-Path -LiteralPath $bundledRuntime)) 'obsolete bundled Video & Audio runtime should be removed after the update'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $install 'resources\avidae'))) 'obsolete bundled Video & Audio source should be removed after the update'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $install '.vast-update'))) 'quarantined runtime should be deleted, recovering the disk space'
  Assert-Equal 'user media' (Read-Text (Join-Path $mediaData 'recording.mp4')) 'Video & Audio user media must be preserved'
  Assert-Equal 'keep' (Read-Text (Join-Path $install 'notes\avidae-runtime\keep.txt')) 'similarly named user folders must be preserved'
  Assert-Equal 'asar-1.0.4' (Read-Text (Join-Path $install 'resources\app.asar')) 'core runtime should still be updated'
  Assert-True ((Get-Content -Raw -Path (Join-Path $avidaeRoot 'avidae.log')) -match 'Removed obsolete bundled Video & Audio folder') 'migration should be logged'

  $again = Invoke-Updater -Root $avidaeRoot -Arguments $arguments
  Assert-Equal 'AlreadyCurrent' $again.Status 'repeat run should be a no-op'
} finally {
  Remove-Item -LiteralPath $avidaeRoot -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host 'Vast updater tests passed.'
