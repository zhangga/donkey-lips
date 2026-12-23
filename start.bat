@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title Donkey-Lips

if not defined PORT set "PORT=3456"
if not defined HOST set "HOST=0.0.0.0"

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js not found in PATH. Please install Node.js 20+ first.
  pause
  exit /b 1
)

for /f "usebackq delims=" %%i in (`node --input-type=module -e "import { getShareUrl } from './src/server.mjs'; console.log(getShareUrl(Number(process.env.PORT)||3456, process.env.HOST||'0.0.0.0'));"`) do set "URL=%%i"
if not defined URL set "URL=http://127.0.0.1:%PORT%"

node -e "fetch(process.env.URL + '/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >nul 2>&1
if %errorlevel%==0 (
  echo [donkey-lips] Service is already running at %URL% - opening browser...
  start "" "%URL%"
  exit /b 0
)

echo ==================================================
echo   Donkey-Lips (LAN)  %URL%
echo   Close this window or press Ctrl+C to stop.
echo ==================================================
echo.

node src/server.mjs --open
if errorlevel 1 (
  echo.
  echo [ERROR] Server exited with code %errorlevel%.
  pause
)
