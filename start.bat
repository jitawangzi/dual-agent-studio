@echo off
setlocal
title Dual-Agent Studio
echo ================================================================
echo  Starting Dual-Agent Studio Web Cockpit...
echo ================================================================

REM Ensure primary instance is never affected by residual secondary env vars
set PORT=
set STUDIO_DATA_DIR=
set STUDIO_PROFILES_DIR=
set STUDIO_INSTANCES_DIR=
set STUDIO_INSTANCE_NAME=

REM Proxy configuration for AI Engines & Git
if "%http_proxy%"=="" set http_proxy=http://127.0.0.1:10809
if "%https_proxy%"=="" set https_proxy=http://127.0.0.1:10809
echo  Proxy configured: %http_proxy%

REM Do not kill an already-running primary instance on port 3700 (exact port boundary)
netstat -aon | findstr /R /C:":3700 " | findstr LISTENING >nul 2>&1
if not errorlevel 1 (
    echo  Dual-Agent Studio is already running at http://localhost:3700
    echo  Tip: Run start-instance.bat to open a parallel secondary instance, or restart.bat to force restart.
    start http://localhost:3700
    exit /b 0
)

start http://localhost:3700
node --watch "%~dp0server.js"
pause
