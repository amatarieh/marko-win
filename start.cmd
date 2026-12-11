@echo off
setlocal
cd /d "%~dp0"

rem Clear NODE_OPTIONS so no tool-specific hook can keep the server on localhost only.
set "NODE_OPTIONS="

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install Node.js 18 or newer, then run this file again.
  pause
  exit /b 1
)

echo Starting marko.win on ports 8080 and 9022...
node server.mjs
