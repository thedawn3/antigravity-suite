@echo off
rem Antigravity Suite — Windows 托盘启动器
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0run-tray.ps1"
endlocal
