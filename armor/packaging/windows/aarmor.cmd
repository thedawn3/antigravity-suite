@echo off
chcp 65001 >nul
rem 参数直通入口：aarmor.cmd status / install --apply / ensure --apply / uninstall --apply
node "%~dp0src\cli.mjs" %*
