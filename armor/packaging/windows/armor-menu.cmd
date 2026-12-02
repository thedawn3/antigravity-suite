@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

:menu
cls
echo ┌──────────────────────────────────────────────┐
echo │  Antigravity Armor  ·  Windows               │
echo └──────────────────────────────────────────────┘
echo   1) 查看状态（五层 + 端口 + 进程）
echo   2) 装甲（先 dry-run 预览，再确认）
echo   3) 恢复官方状态
echo   4) ensure（IDE 更新后自愈重打）
echo   5) 开关 divert 代理
echo   0) 退出
echo.
set "c="
set /p c=选择: 
if "%c%"=="1" ( call aarmor.cmd status & goto pause )
if "%c%"=="2" ( goto doinstall )
if "%c%"=="3" ( goto dorestore )
if "%c%"=="4" ( call aarmor.cmd ensure --apply & goto pause )
if "%c%"=="5" ( goto divert )
if "%c%"=="0" ( exit /b 0 )
goto menu

:doinstall
echo.
echo [*] 先跑 dry-run 预览（不写盘）...
call aarmor.cmd install
echo.
set "y="
set /p y=确认执行装甲？(y/N): 
if /i "!y!"=="y" ( call aarmor.cmd install --apply )
goto pause

:dorestore
echo.
set "y="
set /p y=确认还原为官方状态？(y/N): 
if /i "!y!"=="y" ( call aarmor.cmd uninstall --apply )
goto pause

:divert
set "d="
set /p d=  s) 启动保活  t) 停止代理  [回车取消]: 
if /i "%d%"=="s" ( call aarmor.cmd divert start & goto pause )
if /i "%d%"=="t" ( call aarmor.cmd divert stop & goto pause )
goto menu

:pause
echo.
pause
goto menu
