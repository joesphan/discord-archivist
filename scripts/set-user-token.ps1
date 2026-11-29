# Stores a Discord USER token in .env without echoing it, validates it against
# /users/@me, refuses bot tokens, and optionally restarts the service.
#
#   powershell -ExecutionPolicy Bypass -File scripts\set-user-token.ps1 -Restart
#
# The token is read with Read-Host -AsSecureString (hidden input) and never
# printed. It is written only to the gitignored .env file.
param(
    [switch]$Restart,
    [switch]$FromClipboard
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $repo '.env'

if ($FromClipboard) {
    $token = (Get-Clipboard -Raw -ErrorAction Stop).Trim()
    if (-not $token) { throw 'clipboard is empty' }
    $token = $token -replace '^(?i)authorization:\s*', '' -replace '^(?i)bearer\s+', ''
    $token = $token.Trim().Trim('"')
    Write-Host 'using token from clipboard'
} else {
    $secure = Read-Host -AsSecureString 'Discord USER token (input hidden)'
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim()
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}

if (-not $token) {
    throw 'empty token'
}
if ($token -match '^Bot\s+') {
    throw 'that looks like a bot token (Bot prefix); user mode needs the raw user token'
}

Write-Host 'validating with Discord...'
try {
    $me = Invoke-RestMethod -Uri 'https://discord.com/api/v10/users/@me' `
        -Headers @{ Authorization = $token } -Method Get -TimeoutSec 20
} catch {
    throw "Discord rejected the token: $($_.Exception.Message)"
}
if ($me.bot) {
    throw 'that is a bot token, not a user account token'
}
Write-Host "token belongs to $($me.username) ($($me.id))"

$lines = if (Test-Path $envFile) { @(Get-Content -Path $envFile) } else { @() }
$found = $false
$out = foreach ($line in $lines) {
    if ($line -match '^\s*DISCORD_USER_TOKEN\s*=') {
        $found = $true
        "DISCORD_USER_TOKEN=$token"
    } else {
        $line
    }
}
if (-not $found) {
    $out = @($out) + "DISCORD_USER_TOKEN=$token"
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllLines($envFile, [string[]]$out, $utf8NoBom)
Write-Host "wrote DISCORD_USER_TOKEN to $envFile (gitignored)"

if ($Restart) {
    Stop-ScheduledTask -TaskName 'discord-archivist' -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    Start-ScheduledTask -TaskName 'discord-archivist'
    Start-Sleep -Seconds 6
    try {
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:8787/health' -TimeoutSec 10
        Write-Host "service mode=$($health.mode) send_enabled=$($health.send_enabled)"
    } catch {
        Write-Warning "service not answering yet: $($_.Exception.Message)"
    }
}

Write-Host 'Done. Token was not echoed anywhere.'
