# antigravity-armor Agent 规则

本仓库聚合 `armor/`（Node ≥ 20，默认 `mode: "mitm"` 免改包单域名 TLS MITM 透明代理，兼容旧 `mode: "patch"`）、`capsule/`（可选改包模式上下文胶囊与纯 Python 3 `asar_tool.py` / `app_bundle.py`）与 `suite/`（macOS/Windows 托盘伴侣，macOS 版集成菜单栏上下文/配额摘要）。架构与命令总览见根目录 `README.md`、`capsule/README.md` 与 `armor/docs/MANUAL.md`。

## 验证与开发约定

- **单测门禁**：改动 `armor/src/` 或 `armor/armor.config.json` 后，先执行 `cd armor && node test/run.mjs` 验证全部离线单测通过；单用例调试使用 `node scripts/run-one.mjs <testfile> <testname>`；改动 `capsule/` 后运行 `node --test capsule/test_capsule_engine.mjs` 与 `python3 -B -m unittest capsule/test_capsule.py -v`。
- **dry-run 优先**：`install`、`ensure`、`uninstall` 均默认 dry-run；只读核查统一使用 `node src/cli.mjs status`、`node src/cli.mjs verify --json` 与 `python3 -B capsule/patch_capsule.py status`。
- **语言与注释**：新增或修改的代码注释与文档统一使用简体中文，保持 CLI 子命令、路径、配置键名与错误信息原文。

## 安全与不可逆红线

1. **严禁未经用户确认执行 `--apply` 修改宿主 IDE**：修改本机正在运行的 Antigravity `app.asar`、`language_server` 二进制、全局 `~/.gemini/` 规则或 `hooks.json` 必须先向用户说明影响与回滚路径，并取得明确授权。
2. **保护备份与状态机**：严禁删除或手动篡改 `armor/state/backup/`、`armor/state/purge/` 下的宿主原件备份与版本戳（`ensure` / `rollback` 依赖它们做安全还原）；`armor/state/` 下的运行日志与本地备份不要误提交至 Git。
3. **禁止破坏性命令**：严禁执行 `rm -rf`、`git clean -fd` 或 `git add -A`；保留未点名的本地改动与未跟踪状态文件。
4. **凭据与会话隐私**：严禁打印或提交任何账号 Token、Cookie、上游鉴权头或 `drive` 导出的私人对话日志。
