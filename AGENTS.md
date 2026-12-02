# antigravity-armor Agent 规则

本仓库聚合 `armor/`（Node ≥ 20 五层补丁与本地代理）、`i18n/`（纯 Python 3 Electron `app.asar` 汉化）与 `suite/`（macOS/Windows 托盘伴侣）。架构与命令总览见根目录 `README.md` 与 `armor/docs/MANUAL.md`。

## 验证与开发约定

- **单测门禁**：改动 `armor/src/` 或 `armor/armor.config.json` 后，先执行 `cd armor && node test/run.mjs` 验证全部离线单测通过；单用例调试使用 `node scripts/run-one.mjs <testfile> <testname>`。
- **dry-run 优先**：`install`、`ensure`、`uninstall` 均默认 dry-run；只读核查统一使用 `node src/cli.mjs status`、`node src/cli.mjs verify --json` 与 `i18n/run.sh status`。
- **语言与注释**：新增或修改的代码注释与文档统一使用简体中文，保持 CLI 子命令、路径、配置键名与错误信息原文。

## 安全与不可逆红线

1. **严禁未经用户确认执行 `--apply` 修改宿主 IDE**：修改本机正在运行的 Antigravity `app.asar`、`language_server` 二进制、全局 `~/.gemini/` 规则或 `hooks.json` 必须先向用户说明影响与回滚路径，并取得明确授权。
2. **保护备份与状态机**：严禁删除或手动篡改 `armor/state/backup/`、`armor/state/purge/` 下的宿主原件备份与版本戳（`ensure` / `rollback` 依赖它们做安全还原）；`armor/state/` 下的运行日志与本地备份不要误提交至 Git。
3. **禁止破坏性命令**：严禁执行 `rm -rf`、`git clean -fd` 或 `git add -A`；保留未点名的本地改动与未跟踪状态文件。
4. **凭据与会话隐私**：严禁打印或提交任何账号 Token、Cookie、上游鉴权头或 `drive` 导出的私人对话日志。
