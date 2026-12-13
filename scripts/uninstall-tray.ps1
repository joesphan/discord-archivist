$ErrorActionPreference = 'Stop'

$startup = [Environment]::GetFolderPath('Startup')
$shortcutPath = Join-Path $startup 'discord-archivist tray.lnk'
if (Test-Path $shortcutPath) { Remove-Item $shortcutPath -Force }

Get-Process ArchivistTray -ErrorAction SilentlyContinue | Stop-Process -Force
Write-Host 'Removed tray autostart and stopped ArchivistTray. The service task was not changed.'
