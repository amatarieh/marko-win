# Installs only the fifth service, markoAlerts. The four existing services and
# their ports are left alone. Run as Administrator.
#
# The PIN hash is copied from the tester data folder; the PIN is not in this
# script or in the repository. VAPID keys and channel secrets are created
# by the service on first run in the alerts data folder.

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$nssm = Join-Path $root 'service\nssm.exe'
if (-not (Test-Path $nssm)) {
  $nssm = (Get-Command nssm.exe -ErrorAction SilentlyContinue).Source
}
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
$data = 'C:\ProgramData\marko-win\data'
$alertsData = 'C:\ProgramData\marko-win\alerts'
$logs = 'C:\ProgramData\marko-win\logs'
$testerHash = 'C:\ProgramData\marko-win\tester\login.json'
$alertsHash = Join-Path $alertsData 'login.json'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Host 'Run this script as Administrator.' -ForegroundColor Yellow
  exit 1
}
if (-not $nssm) { throw 'nssm.exe was not found. The existing services already have one in service\nssm.exe.' }
if (-not $node) { throw 'node.exe was not found on PATH.' }
if (-not (Test-Path $testerHash)) { throw "The tester login hash was not found at $testerHash." }

New-Item -ItemType Directory -Force $alertsData, $logs | Out-Null
$serviceAccount = 'NT AUTHORITY\LocalService'
$serviceSid = '*S-1-5-19'
icacls $root /grant "${serviceSid}:(OI)(CI)RX" /T | Out-Null
icacls $alertsData /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' "${serviceSid}:(OI)(CI)M" | Out-Null
icacls $logs /grant "${serviceSid}:(OI)(CI)M" | Out-Null
if (-not (Test-Path $alertsHash)) {
  Copy-Item -LiteralPath $testerHash -Destination $alertsHash
  icacls $alertsHash /inheritance:r /grant:r 'SYSTEM:F' 'Administrators:F' | Out-Null
}

$existing = Get-Service -Name 'markoAlerts' -ErrorAction SilentlyContinue
if ($existing) {
  & $nssm stop markoAlerts | Out-Null
  $deadline = (Get-Date).AddSeconds(8)
  while ((Get-Service -Name 'markoAlerts' -ErrorAction SilentlyContinue).Status -ne 'Stopped' -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 300
  }
  if ((Get-Service -Name 'markoAlerts' -ErrorAction SilentlyContinue).Status -ne 'Stopped') {
    $processId = (Get-CimInstance Win32_Service -Filter "Name='markoAlerts'").ProcessId
    if ($processId) { Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 2
  }
  & $nssm remove markoAlerts confirm | Out-Null
  Start-Sleep -Milliseconds 600
}

$stdout = Join-Path $logs 'alerts-stdout.log'
& $nssm install markoAlerts $node
& $nssm set markoAlerts AppParameters (Join-Path $root 'alerts\server.mjs')
& $nssm set markoAlerts AppDirectory $root
& $nssm set markoAlerts DisplayName 'alerts.marko.win'
& $nssm set markoAlerts Description 'Sends service, power and server alerts from port 9035.'
& $nssm set markoAlerts Start SERVICE_AUTO_START
& $nssm set markoAlerts AppEnvironmentExtra "MARKO_PORT=9035`r`nMARKO_LOG=$logs\alerts.log`r`nMARKO_DATA_DIR=$data`r`nMARKO_ALERTS_DATA=$alertsData"
& $nssm set markoAlerts ObjectName $serviceAccount
& $nssm set markoAlerts AppStdout $stdout
& $nssm set markoAlerts AppStderr $stdout
& $nssm set markoAlerts AppRotateFiles 0
& $nssm set markoAlerts AppRotateOnline 0
& $nssm set markoAlerts AppExit Default Exit
& $nssm set markoAlerts AppStopMethodConsole 2000
& $nssm set markoAlerts AppStopMethodWindow 2000
& $nssm set markoAlerts AppStopMethodThreads 2000
sc.exe failure markoAlerts reset= 86400 actions= restart/5000/restart/5000/restart/5000 | Out-Null
& $nssm start markoAlerts | Out-Null

Start-Sleep -Seconds 4
Get-Service markoAlerts | Format-Table Name, Status, StartType -AutoSize
try {
  $response = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:9035/health' -TimeoutSec 6
  Write-Host "Port 9035 -> HTTP $($response.StatusCode)"
  Write-Host $response.Content
} catch {
  Write-Host 'Port 9035 -> no answer. Read C:\ProgramData\marko-win\logs\alerts.log.' -ForegroundColor Yellow
}

Get-Service markoWin, markoApi, markoStatus, markoTester | Format-Table Name, Status, StartType -AutoSize
