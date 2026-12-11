@echo off
setlocal
cd /d "%~dp0"

rem Clear NODE_OPTIONS so no tool-specific hook can change the bind address.
set "NODE_OPTIONS="

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install Node.js 20 or newer, then run this file again.
  pause
  exit /b 1
)

set "ROLE=%~1"
if "%ROLE%"=="" set "ROLE=marko"
if /I "%ROLE%"=="marko" set "MARKO_ROLE=marko" & set "MARKO_PORT=8080"
if /I "%ROLE%"=="api" set "MARKO_ROLE=api" & set "MARKO_PORT=9022"
if /I "%ROLE%"=="status" set "MARKO_ROLE=status" & set "MARKO_PORT=9025"
if /I "%ROLE%"=="tester" goto tester
if not "%MARKO_ROLE%"=="" goto run
echo Use marko, api, status or tester.
exit /b 1

:tester
echo Starting tester.marko.win on port 9030...
node tester\server.mjs
exit /b %errorlevel%

:run
echo Starting %MARKO_ROLE% on port %MARKO_PORT%...
node server.mjs
