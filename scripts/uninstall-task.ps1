$ErrorActionPreference = 'Stop'
Unregister-ScheduledTask -TaskName 'discord-archivist' -Confirm:$false -ErrorAction SilentlyContinue
Write-Host "Removed scheduled task 'discord-archivist'."
