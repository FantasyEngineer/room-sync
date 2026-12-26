@echo off
chcp 65001 >nul
cd /d "%~dp0"
if "%PORT%"=="" set PORT=8787
if not "%APP_PASSWORD%"=="" goto havepass
set /p APP_PASSWORD=请输入站点访问口令（不能为空）: 
if "%APP_PASSWORD%"=="" goto nopass
:havepass
echo room-sync starting on http://127.0.0.1:%PORT%
node server.js
pause
exit /b 0
:nopass
echo 未设置 APP_PASSWORD，已退出。
pause
exit /b 1
