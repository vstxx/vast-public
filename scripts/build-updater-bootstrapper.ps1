param(
  [string] $Version = '',
  [string] $DefaultManifestUrl = '',
  [ValidateSet('internal-unsigned', 'unsigned-public-release', 'authenticode-signed')]
  [string] $SignaturePolicy = 'internal-unsigned',
  [string] $ExpectedSignerSubject = '',
  # Tests build elsewhere; releases use release\Updater\VastUpdater-<version>.exe.
  [string] $OutputPath = ''
)

$ErrorActionPreference = 'Stop'

# Builds VastUpdater-<version>.exe from tools/vast-updater (Rust). The release
# values below are compiled into the executable; it downloads that release's
# update package, verifies it and applies it in place without PowerShell.
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot '..')
if ([string]::IsNullOrWhiteSpace($Version)) {
  $Version = (Get-Content -Raw -Encoding UTF8 (Join-Path $RepoRoot 'package.json') | ConvertFrom-Json).version
}
$Crate = Join-Path $RepoRoot 'tools\vast-updater'
$TargetDir = Join-Path $RepoRoot '.vast-build\vast-updater-bootstrapper-cargo'
$OutputExe = if ($OutputPath) { $OutputPath } else { Join-Path $RepoRoot "release\Updater\VastUpdater-$Version.exe" }

if (-not (Test-Path -LiteralPath (Join-Path $Crate 'Cargo.toml') -PathType Leaf)) {
  throw "Updater crate missing: $Crate"
}

if ([string]::IsNullOrWhiteSpace($DefaultManifestUrl)) {
  $DefaultManifestUrl = "https://github.com/vstxx/vast-public/releases/download/v$Version/update-manifest.json"
}

if (-not $DefaultManifestUrl.StartsWith('https://', [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "DefaultManifestUrl must use HTTPS: $DefaultManifestUrl"
}
if ($SignaturePolicy -eq 'authenticode-signed' -and [string]::IsNullOrWhiteSpace($ExpectedSignerSubject)) {
  throw 'ExpectedSignerSubject is required for an authenticode-signed updater.'
}

$env:VAST_BOOTSTRAPPER_VERSION = $Version
$env:VAST_BOOTSTRAPPER_MANIFEST_URL = $DefaultManifestUrl
$env:VAST_BOOTSTRAPPER_SIGNATURE_POLICY = $SignaturePolicy
$env:VAST_BOOTSTRAPPER_SIGNER_SUBJECT = $ExpectedSignerSubject
try {
  & cargo build --release --locked --bin vast-updater-bootstrapper --manifest-path (Join-Path $Crate 'Cargo.toml') --target-dir $TargetDir
  if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE." }
} finally {
  Remove-Item Env:\VAST_BOOTSTRAPPER_VERSION, Env:\VAST_BOOTSTRAPPER_MANIFEST_URL, Env:\VAST_BOOTSTRAPPER_SIGNATURE_POLICY, Env:\VAST_BOOTSTRAPPER_SIGNER_SUBJECT -ErrorAction SilentlyContinue
}

$builtExe = Join-Path $TargetDir 'release\vast-updater-bootstrapper.exe'
if (-not (Test-Path -LiteralPath $builtExe -PathType Leaf)) {
  throw "Built updater exe missing: $builtExe"
}

New-Item -ItemType Directory -Path (Split-Path -Parent $OutputExe) -Force | Out-Null
Copy-Item -LiteralPath $builtExe -Destination $OutputExe -Force
Write-Host "Built single-file updater: $OutputExe"
Write-Host "Default manifest URL: $DefaultManifestUrl"
