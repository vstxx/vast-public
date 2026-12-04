param(
  [Parameter(Mandatory = $true)]
  [string] $ArchivePath,
  [Parameter(Mandatory = $true)]
  [string] $Version,
  [string] $ExtractRuntimeTo
)

$ErrorActionPreference = 'Stop'
$ArchivePath = (Resolve-Path -LiteralPath $ArchivePath).Path
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [System.IO.Compression.ZipFile]::OpenRead($ArchivePath)
try {
  $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $names = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
  [long] $uncompressedBytes = 0
  [int] $fileCount = 0
  foreach ($entry in $archive.Entries) {
    $rawName = [string] $entry.FullName
    if ([string]::IsNullOrWhiteSpace($rawName)) { throw 'Update ZIP contains an unnamed entry.' }
    if ($rawName.Contains('\') -and $rawName.Contains('/')) { throw "Update ZIP mixes path separators: $rawName" }
    $name = $rawName.Replace('\', '/')
    if ($name.StartsWith('/') -or $name -match '^[A-Za-z]:') { throw "Update ZIP contains an unsafe path: $name" }
    $segments = @($name.Split('/') | Where-Object { $_ -ne '' })
    if ($segments | Where-Object { $_ -eq '.' -or $_ -eq '..' }) { throw "Update ZIP contains path traversal: $name" }
    if ($segments | Where-Object { $_ -match '[:<>"|?*]' -or $_ -match '[. ]$' -or $_ -match '^(?i:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)' }) { throw "Update ZIP contains an unsafe Windows path segment: $name" }
    if (-not $seen.Add($name)) { throw "Update ZIP contains a duplicate path: $name" }
    if ($name.EndsWith('/')) { continue }
    $unixType = (($entry.ExternalAttributes -shr 16) -band 0xF000)
    if ($unixType -ne 0 -and $unixType -ne 0x8000) { throw "Update ZIP contains a link or special file: $name" }
    if (($entry.ExternalAttributes -band 0x400) -ne 0) { throw "Update ZIP contains a Windows reparse-point entry: $name" }
    if ($entry.Length -gt 1610612736) { throw "Update ZIP contains an oversized file: $name" }
    [void] $names.Add($name)
    $fileCount += 1
    $uncompressedBytes += $entry.Length
    if ($fileCount -gt 200000 -or $uncompressedBytes -gt 4294967296) { throw 'Update ZIP exceeds safe extraction limits.' }
  }

  $required = @(
    'Updater/vast-updater.exe',
    'Updater/updater.config.json',
    "Vast-$Version/win-unpacked/Vast.exe",
    "Vast-$Version/win-unpacked/resources/app.asar",
    "Vast-$Version/win-unpacked/resources/app-update.yml"
  )
  foreach ($requiredPath in $required) {
    if (-not $names.Contains($requiredPath)) { throw "Update ZIP is missing required entry: $requiredPath" }
  }
  foreach ($name in $names) {
    # The Video & Audio runtime is a separately signed, downloadable module.
    if ($name -match '(?i)^Vast-[^/]+/win-unpacked/resources/avidae(?:-runtime)?/' -or $name -match '(?i)/(?:VastVideoAudio|ffmpeg|ffprobe)\.exe$') {
      throw "Update ZIP contains Video & Audio module content: $name"
    }
    if ($name -match '(?i)(?:^|/)Vast-Setup-[^/]+\.exe$' -or $name -match '(?i)-Portable\.exe$' -or $name -match '(?i)-update\.zip$') {
      throw "Update ZIP embeds an unrelated distribution artifact: $name"
    }
  }

  # Resume reconstructs only the sealed ZIP's runtime, never build outputs.
  if ($ExtractRuntimeTo) {
    $destination = [IO.Path]::GetFullPath($ExtractRuntimeTo)
    if (Test-Path -LiteralPath $destination) { throw 'Runtime restore destination already exists.' }
    $prefix = "Vast-$Version/win-unpacked/"
    $entries = @($archive.Entries | Where-Object { $_.FullName.Replace('\', '/').StartsWith($prefix, [StringComparison]::Ordinal) -and -not $_.FullName.Replace('\', '/').EndsWith('/') })
    foreach ($entry in $entries) {
      $relative = $entry.FullName.Replace('\', '/').Substring($prefix.Length)
      if ($relative -match '[:<>"|?*]' -or ($relative.Split('/') | Where-Object { $_ -eq '' -or $_ -match '[. ]$' -or $_ -match '^(?i:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)' })) { throw 'Unsafe runtime extraction path.' }
      $target = [IO.Path]::GetFullPath((Join-Path $destination $relative))
      if (-not $target.StartsWith(($destination + [IO.Path]::DirectorySeparatorChar), [StringComparison]::OrdinalIgnoreCase)) { throw 'Runtime extraction escaped destination.' }
    }
    foreach ($entry in $entries) {
      $target = Join-Path $destination $entry.FullName.Replace('\', '/').Substring($prefix.Length)
      $parent = [IO.Path]::GetDirectoryName($target)
      [IO.Directory]::CreateDirectory($parent) | Out-Null
      $cursor = $parent
      while ($cursor -and $cursor.StartsWith($destination, [StringComparison]::OrdinalIgnoreCase)) {
        if (([IO.File]::GetAttributes($cursor) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Runtime extraction parent is a reparse point.' }
        if ($cursor -eq $destination) { break }
        $cursor = [IO.Path]::GetDirectoryName($cursor)
      }
      [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $false)
    }
  }

  [pscustomobject]@{
    ok = $true
    archive = $ArchivePath
    fileCount = $fileCount
    uncompressedBytes = $uncompressedBytes
    requiredEntries = $required
  } | ConvertTo-Json -Depth 4 -Compress
} finally {
  $archive.Dispose()
}
