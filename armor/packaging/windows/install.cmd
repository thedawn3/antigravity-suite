@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo [*] 检查 Node.js ...
where node >nul 2>nul
if errorlevel 1 (
  echo [!] 未检测到 Node.js。请先安装 Node 20 或更高版本：https://nodejs.org/
  echo.
  pause
  exit /b 1
)
for /f "delims=" %%v in ('node -v') do echo     检测到 node %%v

echo.
if exist "armor.config.json" (
  echo [=] armor.config.json 已存在，跳过生成
) else (
  echo [*] 生成 armor.config.json ...
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-config.ps1"
  if errorlevel 1 (
    echo [!] 配置生成失败
    pause
    exit /b 1
  )
)

echo.
echo 用法：
echo    aarmor.cmd status              查看五层状态
echo    aarmor.cmd install             dry-run 预览（不写盘）
echo    aarmor.cmd install --apply     执行装甲
echo    aarmor.cmd ensure --apply      IDE 更新后自愈重打
echo    aarmor.cmd uninstall --apply   全量还原
echo    或双击 armor-menu.cmd 用菜单操作
echo.
echo 注意：补丁锚点来自作者实测版本，与你机器上的 Antigravity 版本可能存在差异。
echo       务必先跑 dry-run，确认 total edits 命中数量，再决定是否 --apply。
echo.
pause
