$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'file-sha256.ps1')

# Builds VastUpdater-9.9.9.exe (Rust) and runs it against a local manifest and
# update ZIP shaped like scripts/prepare-release.ps1 output, and once over HTTP.
# RunAsInvoker skips the requireAdministrator prompt; the fixture is in TEMP.
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Version = '9.9.9'
$root = Join-Path ([System.IO.Path]::GetTempPath()) ("vast-bootstrapper-e2e-{0}" -f ([Guid]::NewGuid().ToString('N')))
New-Item -ItemType Directory -Path $root -Force | Out-Null

function Assert-True([bool] $Condition, [string] $Message) { if (-not $Condition) { throw "Assertion failed: $Message" } }
function Assert-Equal([object] $Expected, [object] $Actual, [string] $Message) { if ($Expected -ne $Actual) { throw "Assertion failed: $Message. Expected '$Expected', got '$Actual'." } }
function Read-Text([string] $Path) { (Get-Content -Raw -LiteralPath $Path).Trim() }

function New-Install([string] $Path) {
  New-Item -ItemType Directory -Path (Join-Path $Path 'resources') -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $Path 'Vast.exe') -Value 'vast-1.0.3' -Encoding UTF8
  Set-Content -LiteralPath (Join-Path $Path 'resources\app.asar') -Value 'asar-1.0.3' -Encoding UTF8
  Set-Content -LiteralPath (Join-Path $Path 'version.json') -Value '{"version":"1.0.3"}' -Encoding UTF8
}

function Invoke-Bootstrapper([string[]] $Arguments) {
  $env:__COMPAT_LAYER = 'RunAsInvoker'
  try {
    $output = & $exe @Arguments '--non-interactive' 2>&1
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = ($output -join "`n") }
  } finally {
    Remove-Item Env:\__COMPAT_LAYER -ErrorAction SilentlyContinue
  }
}

$server = $null
try {
  $exe = Join-Path $root "VastUpdater-$Version.exe"
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $RepoRoot 'scripts\build-updater-bootstrapper.ps1') -Version $Version -DefaultManifestUrl 'https://example.invalid/update-manifest.json' -OutputPath $exe | Out-Null
  Assert-True (Test-Path -LiteralPath $exe) 'bootstrapper should build'

  # Bundle: Updater\ (config + offline updater) and Vast-<version>\win-unpacked.
  $bundle = Join-Path $root 'bundle'
  $payload = Join-Path $bundle "Vast-$Version\win-unpacked"
  New-Item -ItemType Directory -Path (Join-Path $payload 'resources'), (Join-Path $bundle 'Updater') -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $payload 'Vast.exe') -Value "vast-$Version" -Encoding UTF8
  Set-Content -LiteralPath (Join-Path $payload 'resources\app.asar') -Value "asar-$Version" -Encoding UTF8
  Set-Content -LiteralPath (Join-Path $payload 'resources\version.json') -Value "{`"version`":`"$Version`"}" -Encoding UTF8
  @{ targetVersion = $Version; payloadPath = "..\Vast-$Version\win-unpacked"; processNames = @('DefinitelyNotVast') } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $bundle 'Updater\updater.config.json') -Encoding UTF8
  Copy-Item -LiteralPath (Join-Path $RepoRoot '.vast-build\vast-updater\win32-x64\vast-updater.exe') -Destination (Join-Path $bundle 'Updater\vast-updater.exe')
  $downloads = Join-Path $root 'Downloads'
  New-Item -ItemType Directory -Path $downloads -Force | Out-Null
  $zip = Join-Path $downloads "Vast-$Version-update.zip"
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::CreateFromDirectory($bundle, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
  $hash = Get-Sha256 $zip
  function Write-Manifest([string] $Path, [string] $ManifestVersion, [string] $Sha256) {
    [pscustomobject]@{
      product = 'Vast Browser'; version = $ManifestVersion; signaturePolicy = 'internal-unsigned'
      package = [pscustomobject]@{ url = "Vast-$Version-update.zip"; sha256 = $Sha256; size = (Get-Item -LiteralPath $zip).Length; entrypoint = 'Updater/vast-updater.exe'; configPath = 'Updater/updater.config.json'; payloadPath = "Vast-$Version/win-unpacked" }
    } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $Path -Encoding UTF8
  }
  $manifest = Join-Path $downloads 'update-manifest.json'
  Write-Manifest $manifest $Version $hash

  # 1. Local manifest: verified, extracted and applied in place.
  $install = Join-Path $root 'install'
  $data = Join-Path $root 'data'
  New-Install $install
  New-Item -ItemType Directory -Path $data -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $data 'vast-data.json') -Value '{"bookmarks":[{"title":"keep"}]}' -Encoding UTF8
  $download = Join-Path $root 'download-1'
  $log = Join-Path $root 'bootstrapper.log'
  $started = Get-Date
  $run = Invoke-Bootstrapper @('--manifest-url', $manifest, '--install-path', $install, '--user-data-root', $data, '--backup-root', (Join-Path $root 'backups'), '--download-dir', $download, '--bootstrap-log-path', $log, '-LogPath', (Join-Path $root 'updater.log'))
  $elapsed = ((Get-Date) - $started).TotalMilliseconds
  Assert-Equal 0 $run.ExitCode "bootstrapper should succeed. Output: $($run.Output)"
  Assert-True ($run.Output -match "Vast Browser updated successfully to version $([regex]::Escape($Version))\.") 'success should be reported'
  Assert-Equal "vast-$Version" (Read-Text (Join-Path $install 'Vast.exe')) 'runtime should be replaced'
  Assert-Equal $Version ((Get-Content -Raw (Join-Path $install 'version.json') | ConvertFrom-Json).version) 'installed version should advance'
  Assert-True ((Read-Text $log) -match "Package SHA256: $hash") 'the package hash should be logged'
  Assert-True (-not (Test-Path -LiteralPath $download)) 'downloads are removed after success'
  Assert-True (@(Get-ChildItem -LiteralPath (Join-Path $root 'backups') -Recurse -Filter 'vast-data.json').Count -eq 1) 'user data should be backed up'
  Write-Host ("Local update applied in {0:N0} ms (includes process start)." -f $elapsed)

  # 2. Integrity and binding failures leave the installation untouched.
  $install2 = Join-Path $root 'install-2'
  New-Install $install2
  $bad = Join-Path $downloads 'bad-hash.json'
  Write-Manifest $bad $Version ('0' * 64)
  $run = Invoke-Bootstrapper @('--manifest-url', $bad, '--install-path', $install2, '--user-data-root', $data, '--download-dir', (Join-Path $root 'download-2'), '--bootstrap-log-path', $log)
  Assert-Equal 1 $run.ExitCode 'a hash mismatch should fail'
  Assert-True ($run.Output -match 'Downloaded package hash mismatch') 'the hash mismatch should be reported'
  $other = Join-Path $downloads 'other-version.json'
  Write-Manifest $other '9.9.8' $hash
  $run = Invoke-Bootstrapper @('--manifest-url', $other, '--install-path', $install2, '--user-data-root', $data, '--download-dir', (Join-Path $root 'download-3'), '--bootstrap-log-path', $log)
  Assert-Equal 1 $run.ExitCode 'another release manifest should fail'
  Assert-True ($run.Output -match "Manifest targets version '9\.9\.8', but this updater targets '9\.9\.9'") 'the version binding should be reported'
  Assert-Equal 'vast-1.0.3' (Read-Text (Join-Path $install2 'Vast.exe')) 'failures must not modify the installation'

  # 3. HTTP: manifest and package through WinHTTP, package URL relative to the manifest.
  $port = Get-Random -Minimum 20000 -Maximum 40000
  $serverScript = "const http=require('http'),fs=require('fs'),path=require('path');http.createServer((q,s)=>{const f=path.join(process.argv[1],decodeURIComponent(q.url.split('?')[0]));fs.stat(f,(e,st)=>{if(e||!st.isFile()){s.writeHead(404);return s.end()}s.writeHead(200,{'content-length':st.size});fs.createReadStream(f).pipe(s)})}).listen(Number(process.argv[2]),'127.0.0.1')"
  $server = Start-Process -FilePath 'node' -ArgumentList @('-e', "`"$serverScript`"", "`"$downloads`"", $port) -PassThru -WindowStyle Hidden
  Start-Sleep -Milliseconds 700
  $install3 = Join-Path $root 'install-3'
  New-Install $install3
  $run = Invoke-Bootstrapper @('--manifest-url', "http://127.0.0.1:$port/update-manifest.json", '--install-path', $install3, '--user-data-root', $data, '--backup-root', (Join-Path $root 'backups'), '--download-dir', (Join-Path $root 'download-4'), '--bootstrap-log-path', $log)
  Assert-Equal 0 $run.ExitCode "HTTP update should succeed. Output: $($run.Output)"
  Assert-True ($run.Output -match 'Download progress: 100%') 'download progress should be reported'
  Assert-Equal "vast-$Version" (Read-Text (Join-Path $install3 'Vast.exe')) 'HTTP update should replace the runtime'
  $run = Invoke-Bootstrapper @('--manifest-url', "http://127.0.0.1:$port/missing.json", '--install-path', $install3, '--download-dir', (Join-Path $root 'download-5'), '--bootstrap-log-path', $log)
  Assert-Equal 1 $run.ExitCode 'a missing manifest should fail'
  Assert-True ($run.Output -match '404') 'the HTTP status should be reported'

  Write-Host 'Vast bootstrapper end-to-end tests passed.'
} finally {
  if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
