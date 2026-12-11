# Installs the four independent Windows services. Run as Administrator.
# Each service has its own process, port, log, environment and restart policy.
# The tester password hash is not created here; see README.md.

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$nssm = Join-Path $root 'service\nssm.exe'
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
$data = 'C:\ProgramData\marko-win\data'
$testerData = 'C:\ProgramData\marko-win\tester'
$logs = 'C:\ProgramData\marko-win\logs'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Host 'Run this script as Administrator.' -ForegroundColor Yellow
  exit 1
}
if (-not (Test-Path $nssm)) { throw "nssm.exe was not found at $nssm" }
if (-not $node) { throw 'node.exe was not found on PATH. Install Node.js first.' }

New-Item -ItemType Directory -Force $data, $testerData, $logs | Out-Null
$serviceAccount = 'NT AUTHORITY\LocalService'
$serviceSid = '*S-1-5-19'
# The code is read only for the service account. Data and logs are writable.
icacls $root /grant "${serviceSid}:(OI)(CI)RX" /T | Out-Null
foreach ($folder in @($data, $testerData, $logs)) {
  icacls $folder /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' "${serviceSid}:(OI)(CI)M" | Out-Null
}

function Remove-OldService($name) {
  $existing = Get-Service -Name $name -ErrorAction SilentlyContinue
  if (-not $existing) { return }
  & $nssm stop $name | Out-Null
  $deadline = (Get-Date).AddSeconds(8)
  while ((Get-Service -Name $name -ErrorAction SilentlyContinue).Status -ne 'Stopped' -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 400
  }
  if ((Get-Service -Name $name -ErrorAction SilentlyContinue).Status -ne 'Stopped') {
    $processId = (Get-CimInstance Win32_Service -Filter "Name='$name'").ProcessId
    if ($processId) { Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 2
  }
  & $nssm remove $name confirm | Out-Null
  Start-Sleep -Milliseconds 800
}

function Install-Role($name, $display, $description, $entry, $role, $port, $environment) {
  Remove-OldService $name
  $stdout = Join-Path $logs "$role-stdout.log"
  & $nssm install $name $node
  & $nssm set $name AppParameters (Join-Path $root $entry)
  & $nssm set $name AppDirectory $root
  & $nssm set $name DisplayName $display
  & $nssm set $name Description $description
  & $nssm set $name Start SERVICE_AUTO_START
  & $nssm set $name AppEnvironmentExtra $environment
  & $nssm set $name ObjectName $serviceAccount
  & $nssm set $name AppStdout $stdout
  & $nssm set $name AppStderr $stdout
  & $nssm set $name AppRotateFiles 0
  & $nssm set $name AppRotateOnline 0
  & $nssm set $name AppExit Default Exit
  & $nssm set $name AppStopMethodSkip 0
  & $nssm set $name AppStopMethodConsole 2000
  & $nssm set $name AppStopMethodWindow 2000
  & $nssm set $name AppStopMethodThreads 2000
  sc.exe failure $name reset= 86400 actions= restart/5000/restart/5000/restart/5000 | Out-Null
  & $nssm start $name | Out-Null
}

$markoEnv = "MARKO_ROLE=marko`r`nMARKO_PORT=8080`r`nMARKO_LOG=$logs\marko.log`r`nMARKO_DATA_DIR=$data"
$apiEnv = "MARKO_ROLE=api`r`nMARKO_PORT=9022`r`nMARKO_LOG=$logs\api.log`r`nMARKO_DATA_DIR=$data"
$statusEnv = "MARKO_ROLE=status`r`nMARKO_PORT=9025`r`nMARKO_LOG=$logs\status.log`r`nMARKO_DATA_DIR=$data"
$testerEnv = "MARKO_PORT=9030`r`nMARKO_LOG=$logs\tester.log`r`nMARKO_DATA_DIR=$data`r`nMARKO_TESTER_DATA=$testerData"

Install-Role 'markoWin' 'marko.win site' 'Serves the public repositories page on port 8080.' 'server.mjs' 'marko' 8080 $markoEnv
Install-Role 'markoApi' 'api.marko.win API' 'Serves the API index, docs and JSON routes on port 9022.' 'server.mjs' 'api' 9022 $apiEnv
Install-Role 'markoStatus' 'status.marko.win checks' 'Serves the public status page on port 9025.' 'server.mjs' 'status' 9025 $statusEnv
Install-Role 'markoTester' 'tester.marko.win panel' 'Serves the private test panel on port 9030.' 'tester\server.mjs' 'tester' 9030 $testerEnv

Start-Sleep -Seconds 5
Get-Service markoWin, markoApi, markoStatus, markoTester | Format-Table Name, Status, StartType -AutoSize

foreach ($port in 8080, 9022, 9025, 9030) {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/" -TimeoutSec 5
    Write-Host "Port $port -> HTTP $($response.StatusCode)"
  } catch {
    Write-Host "Port $port -> no answer." -ForegroundColor Yellow
  }
}
