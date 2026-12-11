# Installs marko.win as a Windows service (through the Windows service manager,
# using the local nssm helper). Run this script as Administrator, once.

$ErrorActionPreference = 'Stop'

$serviceName = 'markoWin'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$serviceDir = Join-Path $root 'service'
$nssm = Join-Path $serviceDir 'nssm.exe'
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
$server = Join-Path $root 'server.mjs'
$log = Join-Path $root 'service-stdout.log'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Host 'Run this script as Administrator.' -ForegroundColor Yellow
  exit 1
}

if (-not (Test-Path $nssm)) { throw "nssm.exe was not found at $nssm" }
if (-not (Test-Path $server)) { throw "server.mjs was not found at $server" }
if (-not $node) { throw 'node.exe was not found on PATH. Install Node.js first.' }

icacls $root /grant '*S-1-5-19:(OI)(CI)RX' /T | Out-Null

$existing = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($existing) {
  & $nssm stop $serviceName | Out-Null
  $deadline = (Get-Date).AddSeconds(8)
  while ((Get-Service -Name $serviceName -ErrorAction SilentlyContinue).Status -ne 'Stopped' -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500
  }
  $stopped = (Get-Service -Name $serviceName -ErrorAction SilentlyContinue).Status
  if ($stopped -ne 'Stopped') {
    Write-Host 'The old service did not stop. Ending its helper process...' -ForegroundColor Yellow
    $pid = (Get-CimInstance Win32_Service -Filter "Name='$serviceName'").ProcessId
    if ($pid) { Stop-Process -Id $pid -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 2
  }
  & $nssm remove $serviceName confirm | Out-Null
  Start-Sleep -Seconds 1
}

# Run server.mjs directly. The service manager restarts it if it exits, so no
# wrapper process is needed.
& $nssm install $serviceName $node
& $nssm set $serviceName AppParameters $server
& $nssm set $serviceName AppDirectory $root
& $nssm set $serviceName ObjectName 'NT AUTHORITY\LocalService'
& $nssm set $serviceName DisplayName 'marko.win site'
& $nssm set $serviceName Description 'Serves marko.win on port 8080, and the status and API pages on port 9022.'
& $nssm set $serviceName Start SERVICE_AUTO_START
# Two log files, on purpose:
#   service.log         the app writes it and rotates it itself at 256 KiB
#                       (server.mjs: rotateLog), keeping one old copy.
#   service-stdout.log  nssm's crash text only. It stays tiny.
#
# nssm's own rotation is off. With AppRotateFiles 1 this machine sat in "Stop
# Pending" on every restart and both ports stayed down; with rotation off the
# same restart takes about 1.4 seconds. Measured, not guessed.
& $nssm set $serviceName AppStdout $log
& $nssm set $serviceName AppStderr $log
& $nssm set $serviceName AppRotateFiles 0
& $nssm set $serviceName AppRotateOnline 0

# Do not restart the app from inside nssm. Let the service manager own that.
& $nssm set $serviceName AppExit Default Exit
& sc.exe failure $serviceName reset= 86400 actions= restart/5000/restart/5000/restart/5000 | Out-Null

# Use the normal stop sequence. With AppStopMethodSkip 7 the stop never
# finishes on this machine: the service sits in "Stop Pending" forever.
& $nssm set $serviceName AppStopMethodSkip 0
& $nssm set $serviceName AppStopMethodConsole 2000
& $nssm set $serviceName AppStopMethodWindow 2000
& $nssm set $serviceName AppStopMethodThreads 2000

& $nssm start $serviceName | Out-Null
Start-Sleep -Seconds 3

Get-Service -Name $serviceName | Format-Table Name, Status, StartType -AutoSize

foreach ($port in 8080, 9022) {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/" -TimeoutSec 5
    Write-Host "Port $port -> HTTP $($response.StatusCode)"
  } catch {
    Write-Host "Port $port -> no answer. Another program may hold the port." -ForegroundColor Yellow
    Write-Host "Free the port, then run: sc.exe start $serviceName" -ForegroundColor Yellow
  }
}

# Prove the service stops and starts again in a reasonable time.
Write-Host 'Testing a restart (this should take about ten seconds)...'
$stopwatch = [Diagnostics.Stopwatch]::StartNew()
Restart-Service -Name $serviceName -Force
$stopwatch.Stop()
Write-Host ("Restart took {0} ms" -f $stopwatch.ElapsedMilliseconds)

foreach ($port in 8080, 9022) {
  $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/" -TimeoutSec 5
  Write-Host "Port $port -> HTTP $($response.StatusCode)"
}
