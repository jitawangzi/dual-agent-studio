@echo off
title Dual-Agent Studio (Secondary Instance)
pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-instance.ps1" %*
if errorlevel 1 pause
