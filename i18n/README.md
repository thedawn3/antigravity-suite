# Antigravity 中文本地化一键管理工具

专为 Google Antigravity 打造的中文本地化自动化管理套件。针对 Electron 架构的 `app.asar` 实现智能多版本定位、安全备份、在位补丁、SHA-256 完整性重算、`Info.plist` 哈希同步与保留 Entitlements 的 macOS 自动重签名。

**核心特性：**
- **智能识别运行目标与多版本共存**：自动从当前活动进程、`/Applications/Antigravity.app` 及 `~/Applications/Antigravity.app` 中探测所有版本，按「运行中 $\to$ 最新版本号 $\to$ `/Applications/Antigravity.app`」优先级自动锁定实际正在使用的应用，避免误改旧版副本。
- **零外部依赖（Zero Dependencies）**：纯 Python 3 原生实现 Electron asar 解包、打包、遍历与哈希校验，无需安装 Node.js、npm 或全局 asar 命令行工具。
- **全方位本地化覆盖**：
  1. **macOS 原生顶部菜单与右键菜单**（`dist/menu.js`、`dist/ipcHandlers.js`、`dist/updater.js`）：文件、编辑、视图、窗口、帮助、检查更新状态、标签页/会话右键上下文菜单、分屏、派生等全量汉化。
  2. **系统托盘与 Dock / 退出对话框**（`dist/tray.js`、`dist/main.js`）：智能体实时运行数量统计、托盘菜单、Dock「新建窗口」与退出确认弹窗。
  3. **启动加载遮罩**（`dist/loadingOverlay.js`）：兼容旧版文本启动页及新版纯 SVG 启动动画。
  4. **全界面深度动态汉化引擎**（`dist/preload.js`、`dist/ideInstall/wizardPreload.js`）：包含 1,730+ 词条，支持 Shadow DOM 穿透、MutationObserver 实时监听、TreeWalker 遍历、单页应用 (SPA) 路由切换与增量补丁。
- **版本平滑升级与无损回滚**：检测到未汉化新版 `app.asar` 时自动刷新 `app.asar.bak` 与 `Info.plist.bak` 原始备份；同步更新 `ElectronAsarIntegrity` 校验哈希，支持随时一键还原。

---

## 目录结构

```text
i18n/
├── run.sh              # 快速运行脚本 (推荐入口)
├── patch_app.py        # 汉化/还原/状态/重启动管理主程序
├── i18n_engine.js      # 汉化引擎源码 (包含 1,730+ 词条、DOM 监听与路由 Hook)
├── menu_map.json       # 原生顶部菜单、右键菜单、更新器、托盘与弹窗词典配置
├── asar_tool.py        # 纯 Python 实现的 asar 打包/解包/分析工具
└── README.md           # 使用说明文档
```

---

## 快速使用

请确保在终端进入本子目录：

```bash
cd <repo>/i18n
```

### 1. 查看所有已安装版本与当前汉化状态
```bash
./run.sh status
```
输出示例：
```text
================================================================
 Antigravity Localization Status (已安装版本检测)
================================================================
Target Role:    [★ 当前目标]
App Path:       /Applications/Antigravity.app
App Version:    2.32.1
Running:        YES (运行中)
app.asar:       Present (5656861 bytes)
app.asar.bak:   Present (5656861 bytes)
Status:         [Patched / 汉化生效中]
----------------------------------------------------------------
Target Role:    [旧版副本]
App Path:       ~/Applications/Antigravity.app
App Version:    2.15.0
Running:        No
app.asar:       Present (4897220 bytes)
app.asar.bak:   Present (4560390 bytes)
Status:         [Patched / 汉化生效中]
================================================================
```

### 2. 一键退出、汉化并重开 (推荐在外部 Terminal.app 中使用)
> 适用于 Antigravity 更新或首次汉化时，在独立终端执行：

```bash
./run.sh relaunch
```

### 3. 应用 / 重新应用汉化补丁
```bash
./run.sh patch
```
常用可选参数：
```bash
./run.sh patch -b                                      # 额外生成 backups/app.asar.YYYYMMDD_HHMMSS.bak 归档备份
./run.sh patch -f                                      # 强制写入 (若应用正在运行，需在完成后手动 Cmd+Q 重启)
./run.sh patch --app-path /path/to/Antigravity.app     # 手动指定目标 App 路径
```

### 4. 还原为官方英文原版
如需排查问题或恢复未经修改的原版状态（会同时还原 `app.asar.bak` 与 `Info.plist.bak`）：
```bash
./run.sh restore
```

### 5. 提取当前已安装应用的引擎代码
如果直接在应用内部进行了调试修改，可反向提取更新本地的 `i18n_engine.js`：
```bash
./run.sh extract
```

---

## 独立使用 asar 工具

`asar_tool.py` 是一个轻量级、独立的 asar 处理工具，支持随时用于其他 Electron 调试：

```bash
# 查看 asar 内部文件列表与体积
python3 asar_tool.py list /path/to/app.asar

# 解包 asar 到目录 (自动生成 .asar_header.json 保留元数据与权限)
python3 asar_tool.py unpack /path/to/app.asar ./extracted_dir

# 将目录重新打包为 asar
python3 asar_tool.py pack ./extracted_dir ./new_app.asar
```

---

## 自定义扩展与翻译微调

- **Web 界面与插件文本**：直接编辑 [i18n_engine.js](./i18n_engine.js) 中的 `dictionary` 对象，保存后重新运行 `./run.sh patch` 或 `./run.sh relaunch` 即可生效。
- **macOS 原生顶部菜单、右键菜单、更新提示与弹窗**：直接编辑 [menu_map.json](./menu_map.json) 中对应的 `menu`、`updater`、`dialogs`、`tray` 映射项，保存后重新应用补丁。
