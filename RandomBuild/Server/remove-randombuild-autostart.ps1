$ErrorActionPreference = 'Stop'
$TaskName = 'RandomBuild Server'
$Task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($Task) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host 'RandomBuild automatic startup has been removed.' -ForegroundColor Green
} else {
    Write-Host 'The RandomBuild automatic-start task was not found.'
}
