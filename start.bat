@echo off
chcp 65001 >nul
cd /d "%~dp0"
if "%PORT%"=="" set PORT=8787
if "%APP_PASSWORD%"=="" set APP_PASSWORD=houjiguo1993
echo room-sync starting on http://127.0.0.1:%PORT%
node server.js
pause
