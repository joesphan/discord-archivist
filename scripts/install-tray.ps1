$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $repo 'tray\bin\ArchivistTray.exe'

& (Join-Path $PSScriptRoot 'build-tray.ps1')

$startup = [Environment]::GetFolderPath('Startup')
$shortcutPath = Join-Path $startup 'discord-archivist tray.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $exe
$shortcut.WorkingDirectory = Split-Path -Parent $exe
$shortcut.WindowStyle = 7
$shortcut.Description = 'discord-archivist tray supervisor'
$shortcut.Save()

Start-Process -FilePath $exe
Write-Host "Installed autostart: $shortcutPath"
Write-Host "Started: $exe"
