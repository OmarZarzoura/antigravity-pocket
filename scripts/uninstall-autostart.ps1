$ErrorActionPreference = 'Stop'

$TaskName = 'AntigravityPocketHost'

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($null -ne $existing) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "Uninstalled scheduled task '$TaskName'."
} else {
    Write-Output "Scheduled task '$TaskName' is not installed."
}
