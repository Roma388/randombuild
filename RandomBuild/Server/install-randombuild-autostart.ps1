$ErrorActionPreference = 'Stop'

$ServerDir = $PSScriptRoot
$ProjectRoot = Split-Path -Parent $ServerDir
$ServerFile = Join-Path $ServerDir 'server.js'
$LaunchFile = Join-Path $ServerDir 'run-randombuild-server.cmd'
$LogFile = Join-Path $ServerDir 'server-autostart.log'
$TaskName = 'RandomBuild Server'

if (-not (Test-Path -LiteralPath $ServerFile -PathType Leaf)) {
    throw "server.js was not found: $ServerFile. Extract this archive into the root of D:\RandomBuild."
}

$NodeCommand = Get-Command 'node.exe' -ErrorAction SilentlyContinue
if (-not $NodeCommand) {
    throw 'node.exe was not found in PATH. Install Node.js or add C:\Program Files\nodejs to PATH.'
}
$NodeExe = $NodeCommand.Source

$Occupied = @(Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue)
if ($Occupied.Count -gt 0) {
    $Pids = ($Occupied | Select-Object -ExpandProperty OwningProcess -Unique) -join ', '
    throw "Port 3001 is already occupied (PID: $Pids). Stop the currently running local Hunt service, then run this installer again."
}

$BatchContent = @"
@echo off
setlocal
cd /d "$ProjectRoot"
"$NodeExe" "$ServerFile" >> "$LogFile" 2>&1
"@
Set-Content -LiteralPath $LaunchFile -Value $BatchContent -Encoding ASCII

$CurrentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$Action = New-ScheduledTaskAction `
    -Execute $env:ComSpec `
    -Argument ('/d /c ""{0}""' -f $LaunchFile) `
    -WorkingDirectory $ProjectRoot
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $CurrentUser
$Principal = New-ScheduledTaskPrincipal `
    -UserId $CurrentUser `
    -LogonType Interactive `
    -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -RestartCount 5 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries
$Task = New-ScheduledTask -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings
Register-ScheduledTask -TaskName $TaskName -InputObject $Task -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

$Started = $false
for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    $Listener = Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($Listener) { $Started = $true; break }
}

if ($Started) {
    Write-Host ''
    Write-Host 'RandomBuild local Hunt service task installed and started.' -ForegroundColor Green
    Write-Host "Task: $TaskName"
    Write-Host 'Startup: when this Windows user signs in (needed for the local Hunt screen reader).'
    Write-Host "Log: $LogFile"
    Write-Host 'Local Hunt API port 3001 is listening.'
} else {
    Write-Warning 'Task was registered, but port 3001 did not start within 10 seconds.'
    Write-Host "Check the log: $LogFile"
    Write-Host 'Task Scheduler > Task Scheduler Library > RandomBuild Server'
}
