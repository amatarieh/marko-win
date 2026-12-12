# Installs only the sixth service, markoNotes (Slate on notes.marko.win). The
# five existing services and their ports are left alone. Run as Administrator.
#
# The login record is not in this script and not in the repository. Create it
# first with:
#
#   $env:MARKO_NOTES_PASSWORD = '<the password>'
#   node tools/make-notes-login.mjs
#   Remove-Item Env:\MARKO_NOTES_PASSWORD
#
# The session secret is created by the service on its first run in the data
# folder. Both files stay outside the repository.

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$nssm = Join-Path $root 'service\nssm.exe'
if (-not (Test-Path $nssm)) {
  $nssm = (Get-Command nssm.exe -ErrorAction SilentlyContinue).Source
}
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
$data = 'C:\ProgramData\marko-win\data'
$notesData = 'C:\ProgramData\marko-win\notes'
$logs = 'C:\ProgramData\marko-win\logs'
$login = Join-Path $notesData 'login.json'
$port = 9040

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Host 'Run this script as Administrator.' -ForegroundColor Yellow
  exit 1
}
if (-not $nssm) { throw 'nssm.exe was not found. The existing services already have one in service\nssm.exe.' }
if (-not $node) { throw 'node.exe was not found on PATH.' }
if (-not (Test-Path $login)) {
  throw "No login record at $login. Run tools/make-notes-login.mjs with MARKO_NOTES_PASSWORD set first."
}

New-Item -ItemType Directory -Force $notesData, $logs | Out-Null
$serviceAccount = 'NT AUTHORITY\LocalService'
$serviceSid = '*S-1-5-19'
icacls $root /grant "${serviceSid}:(OI)(CI)RX" /T | Out-Null
icacls $notesData /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' "${serviceSid}:(OI)(CI)M" | Out-Null
icacls $login /inheritance:r /grant:r 'SYSTEM:F' 'Administrators:F' "${serviceSid}:R" | Out-Null
icacls $logs /grant "${serviceSid}:(OI)(CI)M" | Out-Null

$existing = Get-Service -Name 'markoNotes' -ErrorAction SilentlyContinue
if ($existing) {
  & $nssm stop markoNotes | Out-Null
  $deadline = (Get-Date).AddSeconds(8)
  while ((Get-Service -Name 'markoNotes' -ErrorAction SilentlyContinue).Status -ne 'Stopped' -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 300
  }
  if ((Get-Service -Name 'markoNotes' -ErrorAction SilentlyContinue).Status -ne 'Stopped') {
    $processId = (Get-CimInstance Win32_Service -Filter "Name='markoNotes'").ProcessId
    if ($processId) { Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 2
  }
  & $nssm remove markoNotes confirm | Out-Null
  Start-Sleep -Milliseconds 600
}

$stdout = Join-Path $logs 'notes-stdout.log'
& $nssm install markoNotes $node
& $nssm set markoNotes AppParameters (Join-Path $root 'notes\server.mjs')
& $nssm set markoNotes AppDirectory $root
& $nssm set markoNotes DisplayName 'notes.marko.win'
& $nssm set markoNotes Description 'Slate: boards, lists and cards for one person, on port 9040.'
& $nssm set markoNotes Start SERVICE_AUTO_START
& $nssm set markoNotes AppEnvironmentExtra "MARKO_PORT=$port`r`nMARKO_LOG=$logs\notes.log`r`nMARKO_NOTES_DATA=$notesData`r`nMARKO_DATA_DIR=$data"
& $nssm set markoNotes ObjectName $serviceAccount
& $nssm set markoNotes AppStdout $stdout
& $nssm set markoNotes AppStderr $stdout
& $nssm set markoNotes AppRotateFiles 0
& $nssm set markoNotes AppRotateOnline 0
& $nssm set markoNotes AppExit Default Exit
& $nssm set markoNotes AppStopMethodConsole 2000
& $nssm set markoNotes AppStopMethodWindow 2000
& $nssm set markoNotes AppStopMethodThreads 2000
sc.exe failure markoNotes reset= 86400 actions= restart/5000/restart/5000/restart/5000 | Out-Null
& $nssm start markoNotes | Out-Null

Start-Sleep -Seconds 4
Get-Service markoNotes | Format-Table Name, Status, StartType -AutoSize
try {
  $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/health" -TimeoutSec 6
  Write-Host "Port $port -> HTTP $($response.StatusCode)"
  Write-Host $response.Content
} catch {
  Write-Host "Port $port -> no answer. Read C:\ProgramData\marko-win\logs\notes.log." -ForegroundColor Yellow
}

Get-Service markoWin, markoApi, markoStatus, markoTester, markoAlerts | Format-Table Name, Status, StartType -AutoSize
