$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$src = Join-Path $repo 'tray\ArchivistTray.cs'
$outDir = Join-Path $repo 'tray\bin'
$out = Join-Path $outDir 'ArchivistTray.exe'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not (Test-Path $csc)) { throw "csc.exe not found: $csc" }
if (-not (Test-Path $src)) { throw "source not found: $src" }

New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$args = @(
    '/nologo',
    '/target:winexe',
    '/platform:anycpu',
    "/out:$out",
    '/reference:System.Windows.Forms.dll',
    '/reference:System.Drawing.dll',
    $src
)
& $csc @args
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $out)) {
    throw "csc failed with exit code $LASTEXITCODE"
}
Write-Host "Built $out"
