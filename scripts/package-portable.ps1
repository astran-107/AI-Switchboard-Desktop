$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$version = (Get-Content -LiteralPath (Join-Path $repoRoot 'package.json') -Raw | ConvertFrom-Json).version
if ($version -notmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$') {
    throw 'package.json must have a stable semantic version.'
}

$unpacked = Join-Path $repoRoot 'release\win-unpacked'
$artifactRoot = Join-Path $repoRoot 'artifacts'
$name = "AI-Switchboard-$version-Windows-x64.zip"
$zip = Join-Path $artifactRoot $name
$temporaryZip = Join-Path $artifactRoot "$name.$([guid]::NewGuid().ToString('N')).tmp"

foreach ($required in @('AI Switchboard.exe', 'resources\app.asar')) {
    if (-not (Test-Path -LiteralPath (Join-Path $unpacked $required) -PathType Leaf)) {
        throw "Electron Builder output is missing $required. Run 'npm run package:portable' first."
    }
}

New-Item -ItemType Directory -Force -Path $artifactRoot | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem
try {
    $archive = [System.IO.Compression.ZipFile]::Open($temporaryZip, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($file in Get-ChildItem -LiteralPath $unpacked -Recurse -File) {
            $entry = [System.IO.Path]::GetRelativePath($unpacked, $file.FullName).Replace('\', '/')
            # A previously launched unpacked app can contain signed-in profiles.
            if ($entry -like 'data/*' -or $entry -eq 'resources/default_app.asar') { continue }
            if ($entry -eq 'AI Switchboard.exe') { $entry = 'AI-Switchboard.exe' }
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $file.FullName, $entry) | Out-Null
        }
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $archive, (Join-Path $repoRoot 'README.md'), 'README.txt'
        ) | Out-Null
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $archive, (Join-Path $repoRoot 'LICENSE'), 'LICENSE.txt'
        ) | Out-Null
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $archive, (Join-Path $repoRoot 'assets/wordmark.png'), 'assets/wordmark.png'
        ) | Out-Null
        foreach ($notice in @('assets/CATALOG-LICENSE.txt','docs/rebuild/CATALOG.md')) {
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                $archive, (Join-Path $repoRoot $notice), [System.IO.Path]::GetFileName($notice)
            ) | Out-Null
        }
    } finally {
        $archive.Dispose()
    }
    $hash = (Get-FileHash -LiteralPath $temporaryZip -Algorithm SHA256).Hash.ToLowerInvariant()
    Move-Item -LiteralPath $temporaryZip -Destination $zip -Force
    [System.IO.File]::WriteAllText("$zip.sha256", "$hash  $name`n", [System.Text.Encoding]::ASCII)
} finally {
    if (Test-Path -LiteralPath $temporaryZip) { Remove-Item -LiteralPath $temporaryZip -Force }
}
Write-Host "Portable package created: $zip"
