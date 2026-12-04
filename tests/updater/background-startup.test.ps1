$ErrorActionPreference = 'Stop'
$env:VAST_TEST_WINDOW_MODE = 'background'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$root = Join-Path ([IO.Path]::GetTempPath()) ('vast-startup-test-' + [guid]::NewGuid().ToString('N') + ' space')
New-Item -ItemType Directory -Path $root | Out-Null
$compiler = Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'electron-builder\Cache') -Filter makensis.exe -Recurse | Select-Object -First 1
if (-not $compiler) { throw 'NSIS compiler is required.' }
# The Rust helper (tools/vast-updater) that Electron starts on quit.
& node -e "const h = require(process.argv[1]); h.buildNativeHelper(h.updaterHelper)" (Join-Path $repo 'scripts\build-native-helpers.cjs')
if ($LASTEXITCODE -ne 0) { throw 'Could not build vast-updater.' }
$helper = Join-Path $repo '.vast-build\vast-updater\win32-x64\vast-updater.exe'
$browser = Join-Path $root 'Vast fixture.exe'
$installer = Join-Path $root 'Vast-Update-Fixture.exe'
$installed = Join-Path $root 'installed.txt'
$opened = Join-Path $root 'opened.txt'
$recordPath = Join-Path $root 'pending.json'
$argsPath = Join-Path $root 'args.json'
$readyPath = Join-Path $root 'ready.txt'
$lockPath = Join-Path $root 'install.lock'
$parent = $null
$blocked = $null
function Build-Fixture([string]$Exe, [string]$Body) {
  $text = @'
Unicode true
RequestExecutionLevel user
SilentInstall silent
!include FileFunc.nsh
Name "Vast isolated handoff fixture"
OutFile "OUTPUT"
Section
BODY
SectionEnd
'@
  $text = $text.Replace('OUTPUT',$Exe).Replace('BODY',$Body)
  Set-Content -LiteralPath ($Exe + '.nsi') -Value $text -Encoding UTF8
  & $compiler.FullName /V2 ($Exe + '.nsi')
  if ($LASTEXITCODE -ne 0) { throw 'Could not compile fixture.' }
}
function Invoke-Handoff([string]$ExpectedHash, [int]$ParentId, [switch]$Restart, [switch]$ReusePrepared) {
  if (-not $ReusePrepared) {
    @{version='9999.0.0';executable=$browser;installer=$installer;sha512=$ExpectedHash;attempts=0;automatic=$true} | ConvertTo-Json | Set-Content -LiteralPath $recordPath -Encoding UTF8
  }
  @('https://example.test/a?x=1&y=2','--profile=path with spaces') | ConvertTo-Json | Set-Content -LiteralPath $argsPath -Encoding UTF8
  $arguments = @('handoff','--record',('"' + $recordPath + '"'),'--launch',('"' + $browser + '"'),'--arguments',('"' + $argsPath + '"'),'--parent',([string]$ParentId),'--lock',('"' + $lockPath + '"'))
  if ($Restart) { $arguments += '--restart' }
  Start-Process -FilePath $helper -ArgumentList $arguments -WindowStyle Hidden -PassThru -RedirectStandardOutput $readyPath
}
function Wait-InstallUnlock {
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  while ([DateTime]::UtcNow -lt $deadline) {
    try { [IO.File]::OpenRead($lockPath).Dispose(); return } catch [IO.IOException] { Start-Sleep -Milliseconds 100 }
  }
  throw 'Installer did not release its lock.'
}
function Wait-Opened([string]$ExpectedUrl = 'https://example.test/a?x=1&y=2') {
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  while (-not (Test-Path -LiteralPath $opened) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
  if (-not (Test-Path -LiteralPath $opened)) { throw 'Browser did not reopen after handoff.' }
  $argsText = Get-Content -LiteralPath $opened -Raw
  if (-not $argsText.Contains('--vast-after-update') -or -not $argsText.Contains($ExpectedUrl)) { throw 'Launch arguments were lost.' }
}
try {
  $browserBody = '  FileOpen $0 "' + $opened + '" w' + "`n" + '  ${GetParameters} $1' + "`n" + '  FileWrite $0 $1' + "`n" + '  FileClose $0'
  $installerBody = '  FileOpen $0 "' + $installed + '" w' + "`n" + '  FileWrite $0 "installed"' + "`n" + '  FileClose $0'
  Build-Fixture $browser $browserBody
  Build-Fixture $installer $installerBody
  $hash = [Convert]::ToBase64String([Security.Cryptography.SHA512]::Create().ComputeHash([IO.File]::ReadAllBytes($installer)))
  $parent = Start-Process -FilePath (Join-Path $env:WINDIR 'System32\ping.exe') -ArgumentList '-t','127.0.0.1' -WindowStyle Hidden -PassThru
  $run = Invoke-Handoff $hash $parent.Id
  $deadline = [DateTime]::UtcNow.AddSeconds(8)
  while ((-not (Test-Path -LiteralPath $readyPath) -or -not (Get-Content -LiteralPath $readyPath -Raw)) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
  if (-not (Get-Content -LiteralPath $readyPath -Raw).Contains('VAST_UPDATE_READY')) { throw 'Helper did not acknowledge its handoff before parent exit.' }
  [void]$run.WaitForExit(5000)
  if (-not $run.HasExited) { throw 'The handoff launcher must exit while its installer worker waits independently for the browser.' }
  if (Test-Path -LiteralPath $installed) { throw 'Installer started before its parent exited.' }
  Stop-Process -Id $parent.Id
  $parent.WaitForExit()
  $run.WaitForExit()
  Wait-InstallUnlock
  if (-not (Test-Path -LiteralPath $installed)) { throw 'Verified installer did not run.' }
  if (Test-Path -LiteralPath $opened) { throw 'An ordinary close reopened Vast.' }
  Remove-Item -LiteralPath $installed
  $run = Invoke-Handoff $hash $parent.Id -Restart
  $run.WaitForExit()
  Wait-Opened
  $relaunch = Get-Content -LiteralPath $opened -Raw
  if (-not $relaunch.Contains('"https://example.test/a?x=1&y=2" "--profile=path with spaces"')) {
    throw "Restart did not preserve separate arguments: $relaunch"
  }
  if (-not (Test-Path -LiteralPath $installed)) { throw 'Restart did not run the verified installer.' }
  Remove-Item -LiteralPath $opened,$installed
  # Corruption must block execution and still reopen the previous browser once.
  $run = Invoke-Handoff ([Convert]::ToBase64String((New-Object byte[] 64))) $parent.Id -Restart
  $run.WaitForExit()
  Wait-Opened
  if (Test-Path -LiteralPath $installed) { throw 'Corrupt installer executed.' }
  if (-not (Get-Content -LiteralPath ($recordPath + '.error') -Raw).Contains('SHA-512')) { throw 'Missing verification failure.' }
  if ((Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json).attempts -ne 1) { throw 'Attempt count was not persisted.' }
  Remove-Item -LiteralPath $opened
  Build-Fixture $installer '  SetErrorLevel 2'
  $hash = [Convert]::ToBase64String([Security.Cryptography.SHA512]::Create().ComputeHash([IO.File]::ReadAllBytes($installer)))
  $run = Invoke-Handoff $hash $parent.Id -Restart
  $run.WaitForExit()
  Wait-Opened
  if (-not (Test-Path -LiteralPath ($recordPath + '.deferred'))) { throw 'Installer deferral was not recorded.' }
  if ((Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json).attempts -ne 0) { throw 'A deferral exhausted an installation attempt.' }
  if (-not (Test-Path -LiteralPath $installer)) { throw 'A deferral removed the downloaded package.' }
  Remove-Item -LiteralPath $opened

  Build-Fixture $installer $installerBody
  $hash = [Convert]::ToBase64String([Security.Cryptography.SHA512]::Create().ComputeHash([IO.File]::ReadAllBytes($installer)))
  $blocked = [IO.File]::Open($browser, 'Open', 'Read', 'Read')
  $run = Invoke-Handoff $hash $parent.Id
  $run.WaitForExit()
  Wait-InstallUnlock
  if (Test-Path -LiteralPath $installed) { throw 'An executable lock did not defer the installer.' }
  if ((Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json).attempts -ne 0) { throw 'An executable lock consumed an attempt.' }
  $blocked.Dispose()
  $blocked = $null

  $parent = Start-Process -FilePath (Join-Path $env:WINDIR 'System32\ping.exe') -ArgumentList '-t','127.0.0.1' -WindowStyle Hidden -PassThru
  $run = Invoke-Handoff $hash $parent.Id -ReusePrepared
  if (-not $run.WaitForExit(12000) -or -not ((Get-Content -LiteralPath $readyPath -Raw) -match 'VAST_UPDATE_READY')) {
    $failure = Get-Content -LiteralPath ($recordPath + '.error') -Raw -ErrorAction SilentlyContinue
    throw "The verified cached package could not be handed off again. Exit code: $($run.ExitCode). $failure"
  }
  & node -e "try { require('node:fs').readFileSync(process.argv[1]); process.exitCode = 1 } catch (error) { if (error.code !== 'EBUSY') throw error }" $lockPath
  if ($LASTEXITCODE -ne 0) { throw 'Electron would not detect the active installer lock.' }
  @{args=@('https://example.test/queued?x=1&y=2','--profile=path with spaces');cwd=$root} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $root 'launch-test.json') -Encoding UTF8
  Stop-Process -Id $parent.Id
  $parent.WaitForExit()
  Wait-Opened 'https://example.test/queued?x=1&y=2'
  if (-not (Get-Content -LiteralPath $opened -Raw).Contains('"https://example.test/queued?x=1&y=2" "--profile=path with spaces"')) {
    throw 'The queued launch did not preserve separate arguments.'
  }
  if (-not (Test-Path -LiteralPath $installed)) { throw 'Queued launch ran before the cached update.' }
  if (Test-Path -LiteralPath ($recordPath + '.deferred')) { throw 'Successful retry left a deferral marker.' }
  Write-Output 'PASS shutdown handoff: silent close, explicit restart, parent wait, preserved arguments, hash verification, cached retry after a file lock and queued launch during installation.'
} finally {
  if ($blocked) { $blocked.Dispose() }
  if ($parent -and -not $parent.HasExited) { Stop-Process -Id $parent.Id }
  $resolved = [IO.Path]::GetFullPath($root)
  if (-not $resolved.StartsWith([IO.Path]::GetFullPath([IO.Path]::GetTempPath()),[StringComparison]::OrdinalIgnoreCase) -or (Split-Path $resolved -Leaf) -notlike 'vast-startup-test-*') { throw 'Unexpected fixture cleanup path.' }
  # The reopened fixture writes its marker before Windows releases its executable.
  # Bound cleanup retries so a real leaked process still fails the test.
  $cleanupDeadline = [DateTime]::UtcNow.AddSeconds(5)
  while (Test-Path -LiteralPath $resolved) {
    try {
      Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction Stop
    } catch {
      if ([DateTime]::UtcNow -ge $cleanupDeadline) { throw }
      Start-Sleep -Milliseconds 100
    }
  }
}
