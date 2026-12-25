# Antigravity Composer 上下文胶囊（`capsule/`）

为 Google Antigravity 2.0 桌面端在**对话框模型选择器下方**挂载一行只读轻量状态胶囊，实时显示：
- 当前会话上下文占用 `%`；
- 当前活跃模型池的 **`7d`/`5h` 动态窗口已用配额 `%`、窗口实测 Token、`1%` 额度折合 Token 与刷新倒计时**；
- 今日累计 Token；
- 点击胶囊展开紧凑浮层，查看当前会话上下文、Gemini/Claude 双池 `7d`/`5h` 窗口（含 `1%` 额度折合 Token、预计剩余与时间进度竖标）、本周/近 7 天用量、今日统计（vs 日均）与今日 Top 项目。

## 架构与隔离边界

- **数据源**：由伴侣插件 `antigravity-context-manager` 的 Sidecar 后端提供（仅监听 `127.0.0.1` 随机回环端口，并同步原子写入 `~/.gemini/config/plugins/context-manager/.state/capsule-summary.json` 作为离线兜底）。
- **IPC 通道**：在 `dist/main.js` 注入极薄 `ipcMain.handle('agy-context-capsule:get')`，由 Electron 主进程访问本机回环或本地快照，完全绕开 Renderer CSP `connect-src` 与 CORS 限制，零外网访问。
- **与 `armor/` 共存**：内置纯 Python 3 `asar_tool.py` 与 `app_bundle.py`（负责 `app.asar` 解包/重算 SHA-256 与 macOS 重签），在 `dist/main.js` 和 `dist/preload.js` 中使用成对边界标记包裹，与 `armor` L4 等长补丁正交共存、互不覆盖。

## 使用与回滚命令

```bash
# 1. 只读检查状态（不改盘）
python3 -B capsule/patch_capsule.py status

# 2. 内存演练安装（默认 dry-run，不改盘）
python3 -B capsule/patch_capsule.py install

# 3. 正式应用到当前 Antigravity 应用并自动重签名（需重启客户端生效）
python3 -B capsule/patch_capsule.py install --apply

# 4. 无损卸载并回滚（保留 armor 补丁）
python3 -B capsule/patch_capsule.py uninstall --apply

# 5. 通过 armor/armor-mac.sh 透传管理（默认作用于 Antigravity Armored.app）
./armor/armor-mac.sh capsule status
```

## 离线单测

```bash
node --check capsule/capsule_engine.js
node --test capsule/test_capsule_engine.mjs
python3 -B -m unittest capsule/test_capsule.py -v
```
