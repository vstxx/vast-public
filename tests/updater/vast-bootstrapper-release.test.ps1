$ErrorActionPreference = 'Stop'

$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$PackageJson = Get-Content -Raw -LiteralPath (Join-Path $RepoRoot 'package.json') | ConvertFrom-Json
$Version = [string] $PackageJson.version
$Crate = Join-Path $RepoRoot 'tools\vast-updater'
$BootstrapPath = Join-Path $Crate 'src\bootstrap.rs'
$EntryPath = Join-Path $Crate 'src\bootstrapper.rs'
$WinPath = Join-Path $Crate 'src\win.rs'
$ApplicationManifestPath = Join-Path $Crate 'vast-updater-bootstrapper.manifest'
$BuildRsPath = Join-Path $Crate 'build.rs'
$ManifestPath = Join-Path $RepoRoot 'release\Downloads\update-manifest.json'
$BootstrapperBuildScript = Join-Path $RepoRoot 'scripts\build-updater-bootstrapper.ps1'
$BuildReleaseScript = Join-Path $RepoRoot 'scripts\build-release.cjs'
$BootstrapperExe = Join-Path $RepoRoot "release\Updater\VastUpdater-$Version.exe"
$CanonicalUpdaterConfigPath = Join-Path $RepoRoot 'resources\updater\updater.config.json'

function Assert-True {
  param([bool] $Condition, [string] $Message)
  if (-not $Condition) { throw "Assertion failed: $Message" }
}

function Assert-Equal {
  param([object] $Expected, [object] $Actual, [string] $Message)
  if ($Expected -ne $Actual) { throw "Assertion failed: $Message. Expected '$Expected', got '$Actual'." }
}

foreach ($path in $BootstrapPath, $EntryPath, $WinPath, $ApplicationManifestPath, $BuildRsPath, $BootstrapperBuildScript, $BuildReleaseScript) {
  Assert-True (Test-Path -LiteralPath $path -PathType Leaf) "single-file updater source should exist: $path"
}
Assert-True (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'tools\VastUpdaterBootstrapper'))) 'the .NET bootstrapper has been replaced'

$source = Get-Content -Raw -LiteralPath $BootstrapPath
$entry = Get-Content -Raw -LiteralPath $EntryPath
$win = Get-Content -Raw -LiteralPath $WinPath
$applicationManifest = Get-Content -Raw -LiteralPath $ApplicationManifestPath
$buildRs = Get-Content -Raw -LiteralPath $BuildRsPath
$buildScript = Get-Content -Raw -LiteralPath $BootstrapperBuildScript
$releaseScript = Get-Content -Raw -LiteralPath $BuildReleaseScript
Assert-True ($source -match 'VAST_UPDATE_MANIFEST_URL') 'bootstrapper should support an environment manifest URL'
Assert-True ($source -match '--manifest-url') 'bootstrapper should support a command-line manifest URL'
Assert-True ($source -match 'Sha256::new\(\)' -and $source -match 'Downloaded package hash mismatch') 'bootstrapper should verify downloaded package SHA-256'
Assert-True ($source -match 'pub fn extract\(') 'bootstrapper should validate and extract the downloaded update bundle'
Assert-True ($source -match 'create_new\(true\)') 'bootstrapper extraction must never overwrite files'
Assert-True ($source -match 'Update extraction parent is a reparse point' -and $source -match 'Windows reparse-point entry') 'bootstrapper should reject symlink, junction, and reparse-point extraction paths'
Assert-True ($source -match '"CON" \| "PRN" \| "AUX" \| "NUL"' -and $source -match 'starts_with\("COM"\) \|\| stem\.starts_with\("LPT"\)') 'bootstrapper should reject reserved Windows device names'
Assert-True ($source -match 'package size mismatch') 'bootstrapper should verify the exact manifest package size'
Assert-True ($source -match 'signature_policy != release\.signature_policy') 'bootstrapper should bind the manifest to its compiled release signature policy'
Assert-True ($source -match 'fn verify_signature' -and $win -match 'WinVerifyTrust') 'signed bootstrapper should verify the extracted Vast executable with WinVerifyTrust'
Assert-True ($source -match 'release\.signer_subject') 'signed bootstrapper should bind payload verification to the expected publisher'
Assert-True ($source.IndexOf('verify_signature(&payload.join("Vast.exe")') -lt $source.IndexOf('standalone::update(&updater)')) 'payload signature verification must happen before the update is applied'
Assert-True ($source -match 'standalone::update\(&updater\)' -and $source -notmatch 'Command::new') 'bootstrapper should apply the update in-process without running downloaded code'
Assert-True ($entry -match 'option_env!\("VAST_BOOTSTRAPPER_VERSION"\)') 'bootstrapper release constants should be compiled in at build time'
Assert-True ($source -match 'Press Enter to close') 'bootstrapper should keep interactive output visible'
Assert-True ($source -match 'is_terminal\(\)') 'bootstrapper should not pause non-interactive automation'
Assert-True ($buildRs -match 'vast-updater-bootstrapper' -and $buildRs -match '/MANIFEST:EMBED') 'bootstrapper build should embed the Windows application manifest'
Assert-True ($applicationManifest -match 'requestedExecutionLevel level="requireAdministrator"') 'bootstrapper should request administrator rights through UAC'
Assert-True ($buildScript -match 'VAST_BOOTSTRAPPER_VERSION = \$Version') 'bootstrapper build should inject the requested target version'
Assert-True ($buildScript -match '--bin vast-updater-bootstrapper') 'bootstrapper build should compile the Rust bootstrapper'
Assert-True ($buildScript -notmatch 'TargetEdition') 'bootstrapper build should not generate target edition metadata'
Assert-True ($buildScript -match 'DefaultManifestUrl') 'bootstrapper build should accept an explicit default manifest URL'
Assert-True ($buildScript -match "ValidateSet\('internal-unsigned', 'unsigned-public-release', 'authenticode-signed'\)") 'bootstrapper build should accept only known signature policies'
Assert-True ($buildScript -match 'ExpectedSignerSubject is required') 'signed bootstrapper build should fail without an expected publisher'
Assert-True ($buildScript -match 'https://github.com/vstxx/vast-public/releases/download/v\$Version/update-manifest\.json') 'default updater URL should target the public vast-public repo'
Assert-True ($buildScript -notmatch 'updates\.vastbrowser\.app') 'bootstrapper must not default to the unconfigured updates.vastbrowser.app host'
Assert-True ($buildScript -notmatch 'dotnet') 'bootstrapper build no longer needs .NET'
Assert-True ($releaseScript -match 'VAST_RELEASE_REPO') 'release build should allow overriding the public release repo'
Assert-True ($releaseScript -match 'vstxx/vast-public') 'release build should default hosted updater assets to the public vast-public repo'
Assert-True ($releaseScript -match 'v\$\{pkg\.version\}/update-manifest\.json') 'release build should use the single-product GitHub release tag'
Assert-True ($releaseScript -match "'-SignaturePolicy'") 'release build should compile its exact signature policy into the standalone updater'
Assert-True ($releaseScript -match 'VAST_EXPECTED_SIGNER_SUBJECT') 'release build should compile the expected publisher into a signed standalone updater'

Assert-True (Test-Path -LiteralPath $CanonicalUpdaterConfigPath -PathType Leaf) 'canonical updater config should exist'
$updaterConfig = Get-Content -Raw -LiteralPath $CanonicalUpdaterConfigPath | ConvertFrom-Json
Assert-True (-not ($updaterConfig.PSObject.Properties.Name -contains 'targetEdition')) 'canonical updater config should not generate target edition metadata'
Assert-Equal $Version $updaterConfig.targetVersion 'canonical updater config should match generated package version'
Assert-True (([string] $updaterConfig.payloadPath).Contains("Vast-$Version")) 'canonical updater config should point at the generated package payload'

if (Test-Path -LiteralPath $BootstrapperExe -PathType Leaf) {
  Assert-True (Test-Path -LiteralPath $ManifestPath -PathType Leaf) 'a current candidate bootstrapper must have a matching download manifest'
  $manifest = Get-Content -Raw -LiteralPath $ManifestPath | ConvertFrom-Json
  Assert-Equal $Version $manifest.version "download manifest should target $Version"
  Assert-True (-not [string]::IsNullOrWhiteSpace([string] $manifest.package.url)) 'download manifest should include package URL'
  Assert-True (($manifest.package.sha256 -as [string]) -match '^[a-fA-F0-9]{64}$') 'download manifest should include SHA-256'
  Assert-True ([int64] $manifest.package.size -gt 0) 'download manifest should include package size'
  Assert-True (-not ($manifest.PSObject.Properties.Name -contains 'edition')) 'download manifest should not generate edition metadata'
  Assert-True (-not ($manifest.package.PSObject.Properties.Name -contains 'edition')) 'download package should not generate edition metadata'
  Assert-True ((Get-Item -LiteralPath $BootstrapperExe).Length -gt 256KB) 'single-file updater exe should be a real executable'
}

Write-Host 'Vast bootstrapper release tests passed.'
