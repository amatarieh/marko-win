# Stops and removes the marko.win Windows service. Run this script as Administrator.

$ErrorActionPreference = 'Stop'

$serviceName = 'markoWin'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$nssm = Join-Path $root 'service\nssm.exe'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Host 'Run this script as Administrator.' -ForegroundColor Yellow
  exit 1
}

if (-not (Test-Path $nssm)) { throw "nssm.exe was not found at $nssm" }

if (-not (Get-Service -Name $serviceName -ErrorAction SilentlyContinue)) {
  Write-Host "The service $serviceName is not installed."
  exit 0
}

& $nssm stop $serviceName | Out-Null
& $nssm remove $serviceName confirm | Out-Null
Start-Sleep -Seconds 1

if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {
  Write-Host "The service $serviceName is still installed." -ForegroundColor Yellow
  exit 1
}

Write-Host "The service $serviceName was stopped and removed."
