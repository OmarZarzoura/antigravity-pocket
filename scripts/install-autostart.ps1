param(
    [switch]$Run
)

$ErrorActionPreference = 'Stop'

$TaskName = 'AntigravityPocketHost'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$EntryScript = Join-Path $RepoRoot 'server\src\index.mjs'
$TunnelEnvPath = Join-Path $RepoRoot 'server\data\tunnel.env'

function Import-EnvFile {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) {
        return
    }
    Get-Content -LiteralPath $Path -Encoding UTF8 | ForEach-Object {
        $line = $_.Trim()
        if (-not $line -or $line.StartsWith('#')) {
            return
        }
        $eqIdx = $line.IndexOf('=')
        if ($eqIdx -le 0) {
            return
        }
        $key = $line.Substring(0, $eqIdx).Trim()
        $val = $line.Substring($eqIdx + 1).Trim()
        if (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'"))) {
            if ($val.Length -ge 2) {
                $val = $val.Substring(1, $val.Length - 2)
            }
        }
        if ($key) {
            [Environment]::SetEnvironmentVariable($key, $val, 'Process')
        }
    }
}

if ($Run) {
    Set-Location -LiteralPath $RepoRoot
    Import-EnvFile -Path $TunnelEnvPath
    $nodeCmd = Get-Command node -ErrorAction Stop
    & $nodeCmd.Source $EntryScript
    exit $LASTEXITCODE
}

if (-not (Test-Path -LiteralPath $EntryScript)) {
    throw "Server entry script not found: $EntryScript"
}

$SelfScript = $MyInvocation.MyCommand.Path
$ActionArgs = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$SelfScript`" -Run"

$Action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $ActionArgs -WorkingDirectory $RepoRoot
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Days 0) `
    -MultipleInstances IgnoreNew

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Principal $Principal `
    -Settings $Settings `
    -Description 'Antigravity Pocket Host Bridge & Admin Server' `
    -Force | Out-Null

Write-Output "Installed scheduled task '$TaskName' for user '$env:USERNAME'."
