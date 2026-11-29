# Registers discord-archivist as a hidden per-user scheduled task.
# S4U: starts at logon without a console window and survives logoff/logon.
# Run from an elevated PowerShell; S4U registration needs admin.
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node).Source
$script = Join-Path $repo 'dist\index.js'

if (-not (Test-Path $script)) {
    throw "Build first: $script is missing (npm run build)"
}
if (-not (Test-Path (Join-Path $repo '.env'))) {
    Write-Warning "No .env found in $repo; relying on the clankerchat token fallback."
}

$action = New-ScheduledTaskAction -Execute $node -Argument "`"$script`"" -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew `
    -Hidden

try {
    $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType S4U -RunLevel Limited
    Register-ScheduledTask -TaskName 'discord-archivist' -Action $action -Trigger $trigger `
        -Settings $settings -Principal $principal -Force | Out-Null
    Write-Host "Registered 'discord-archivist' (S4U, hidden)."
} catch {
    Write-Warning "S4U registration failed: $($_.Exception.Message)"
    $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName 'discord-archivist' -Action $action -Trigger $trigger `
        -Settings $settings -Principal $principal -Force | Out-Null
    Write-Host "Registered 'discord-archivist' (Interactive fallback)."
}

Start-ScheduledTask -TaskName 'discord-archivist'
Write-Host "Started. Check: Get-ScheduledTaskInfo -TaskName discord-archivist"
