@echo off
chcp 65001 >nul
title Qwen4-35B-A3B Local Server
powershell.exe -NoExit -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-server.ps1" %*
