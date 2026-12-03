#!/usr/bin/env python3
"""
patch_app.py - Antigravity App Chinese Localization Manager
Applies, updates, verifies, and restores the Chinese localization patch for Antigravity.app.
"""

import os
import re
import sys
import json
import time
import shutil
import plistlib
import subprocess
import argparse
import tempfile
from contextlib import contextmanager
from datetime import datetime

# Import our pure-python asar tool
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPT_DIR)
import asar_tool

ENGINE_MARKER = "// Antigravity 2.0 Chinese Localization Engine Enhanced"
CTX_MENU_START = "// [i18n-context-menu-start]"
CTX_MENU_END = "// [i18n-context-menu-end]"

CANDIDATE_APP_PATHS = [
    "/Applications/Antigravity.app",
    os.path.expanduser("~/Applications/Antigravity.app"),
]


def parse_version_tuple(ver_str: str):
    nums = re.findall(r"\d+", str(ver_str or ""))
    if not nums:
        return (0,)
    return tuple(int(n) for n in nums)


def _list_process_commands():
    try:
        res = subprocess.run(
            ["ps", "-axo", "comm="],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        if res.returncode != 0:
            return []
        return [line.strip() for line in res.stdout.splitlines() if line.strip()]
    except Exception:
        return []


def get_running_app_paths():
    """Find all running Antigravity.app bundle paths from active OS processes."""
    marker = ".app/Contents/MacOS/Antigravity"
    found = []
    seen = set()
    for cmd in _list_process_commands():
        idx = cmd.find(marker)
        if idx != -1 and cmd.endswith(marker) and "Helper" not in cmd:
            bundle = cmd[: idx + 4]
            if os.path.isdir(bundle):
                real = os.path.realpath(bundle)
                if real not in seen:
                    seen.add(real)
                    found.append(bundle)
    return found


def is_app_running(app_path: str) -> bool:
    """Check whether any process belonging to the specific app_path bundle is running."""
    real_prefix = os.path.realpath(app_path).rstrip("/") + "/Contents/"
    for cmd in _list_process_commands():
        if os.path.realpath(cmd).startswith(real_prefix) or cmd.startswith(
            app_path.rstrip("/") + "/Contents/"
        ):
            return True
    return False


def get_app_version(app_path: str) -> str:
    plist_path = os.path.join(app_path, "Contents", "Info.plist")
    if os.path.exists(plist_path):
        try:
            with open(plist_path, "rb") as f:
                pl = plistlib.load(f)
            ver = pl.get("CFBundleShortVersionString")
            if ver:
                return str(ver)
        except Exception:
            pass
    asar_path = os.path.join(app_path, "Contents", "Resources", "app.asar")
    if os.path.exists(asar_path):
        try:
            _, file_map = asar_tool.read_archive_into_memory(asar_path)
            pkg = json.loads(file_map.get("package.json", b"{}").decode("utf-8"))
            if pkg.get("version"):
                return str(pkg["version"])
        except Exception:
            pass
    return "0.0.0"


def check_is_patched(asar_path: str) -> bool:
    if not os.path.exists(asar_path):
        return False
    try:
        _, file_map = asar_tool.read_archive_into_memory(asar_path)
        preload_data = file_map.get("dist/preload.js", b"").decode("utf-8", errors="ignore")
        return ENGINE_MARKER in preload_data
    except Exception:
        return False


def discover_installations():
    """Discover all Antigravity.app installations across running processes and standard paths."""
    installs = []
    seen = set()
    for p in get_running_app_paths() + CANDIDATE_APP_PATHS:
        if not os.path.isdir(p):
            continue
        real = os.path.realpath(p)
        if real in seen:
            continue
        seen.add(real)
        res_dir = os.path.join(p, "Contents", "Resources")
        asar_path = os.path.join(res_dir, "app.asar")
        bak_path = os.path.join(res_dir, "app.asar.bak")
        installs.append({
            "path": p,
            "version": get_app_version(p),
            "running": is_app_running(p),
            "patched": check_is_patched(asar_path),
            "asar_path": asar_path,
            "bak_path": bak_path,
        })
    installs.sort(
        key=lambda inst: (
            inst["running"],
            parse_version_tuple(inst["version"]),
            inst["path"] == "/Applications/Antigravity.app",
        ),
        reverse=True,
    )
    return installs


def find_app_path(custom_path=None) -> str:
    if custom_path:
        if os.path.isdir(custom_path):
            return custom_path
        print(f"[!] Specified app path does not exist: {custom_path}")
        sys.exit(1)
    installs = discover_installations()
    if installs:
        return installs[0]["path"]
    print("[!] Could not locate Antigravity.app in standard locations.")
    print("    Please provide --app-path /path/to/Antigravity.app")
    sys.exit(1)


def get_resources_dir(app_path: str) -> str:
    res_dir = os.path.join(app_path, "Contents", "Resources")
    if not os.path.isdir(res_dir):
        print(f"[!] Resources directory not found: {res_dir}")
        sys.exit(1)
    return res_dir


def re_codesign(app_path: str) -> bool:
    """Ad-hoc codesign app bundle on macOS while preserving entitlements."""
    if sys.platform != "darwin":
        return True
    try:
        print(f"[*] Re-signing {app_path} (ad-hoc, preserving entitlements)...")
        res = subprocess.run(
            [
                "codesign",
                "--force",
                "--deep",
                "--preserve-metadata=entitlements",
                "--sign",
                "-",
                app_path,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        if res.returncode == 0:
            print("[+] Codesign successful.")
            return True
        print(f"[!] Codesign failed: {res.stderr.strip()}", file=sys.stderr)
        return False
    except Exception as e:
        print(f"[!] Codesign failed: {e}", file=sys.stderr)
        return False


@contextmanager
def signing_transaction(app_path: str):
    if sys.platform != "darwin":
        yield
        return

    app_path = os.path.realpath(app_path)
    work_dir = tempfile.mkdtemp(prefix=".antigravity-sign-", dir=os.path.dirname(app_path))
    snapshot = os.path.join(work_dir, "original.app")
    failed_app = os.path.join(work_dir, "failed.app")
    keep_snapshot = False
    try:
        subprocess.run(["/usr/bin/ditto", app_path, snapshot], check=True)
        try:
            yield
            if not re_codesign(app_path):
                raise RuntimeError("Codesign failed")
        except BaseException:
            try:
                os.replace(app_path, failed_app)
                os.replace(snapshot, app_path)
            except OSError as rollback_error:
                keep_snapshot = True
                raise RuntimeError(f"Rollback failed; original bundle preserved at {snapshot}") from rollback_error
            print("[!] Changes rolled back to the previous app bundle.", file=sys.stderr)
            raise
    finally:
        if not keep_snapshot:
            shutil.rmtree(work_dir)


def update_info_plist_asar_integrity(app_path: str, header_sha256: str):
    plist_path = os.path.join(app_path, "Contents", "Info.plist")
    if not os.path.exists(plist_path):
        return
    try:
        with open(plist_path, "rb") as f:
            pl = plistlib.load(f)
        integrity = pl.get("ElectronAsarIntegrity")
        if isinstance(integrity, dict) and "Resources/app.asar" in integrity:
            integrity["Resources/app.asar"]["hash"] = header_sha256
            tmp_plist = plist_path + ".tmp"
            with open(tmp_plist, "wb") as f:
                plistlib.dump(pl, f)
            os.replace(tmp_plist, plist_path)
            print("[+] Synced Info.plist ElectronAsarIntegrity hash.")
    except Exception as e:
        print(f"[-] Warning: failed to update Info.plist ElectronAsarIntegrity: {e}")


def load_engine_code() -> str:
    engine_file = os.path.join(SCRIPT_DIR, "i18n_engine.js")
    if not os.path.exists(engine_file):
        print(f"[!] Localization engine not found: {engine_file}")
        sys.exit(1)
    with open(engine_file, "r", encoding="utf-8") as f:
        return f.read().strip()


def load_menu_map() -> dict:
    map_file = os.path.join(SCRIPT_DIR, "menu_map.json")
    if os.path.exists(map_file):
        with open(map_file, "r", encoding="utf-8") as f:
            return json.load(f)
    return {}


def apply_patches_to_file_map(file_map: dict, engine_code: str, menu_cfg: dict) -> list:
    """Apply all Chinese localization patches to an in-memory asar file_map idempotently."""
    patched_files = []

    # 1. dist/loadingOverlay.js
    if "dist/loadingOverlay.js" in file_map:
        loading_js = file_map["dist/loadingOverlay.js"].decode("utf-8")
        orig_text = menu_cfg.get("loading", {}).get("original", "Loading Antigravity")
        trans_text = menu_cfg.get("loading", {}).get("translated", "正在加载 Antigravity...")
        if orig_text in loading_js:
            loading_js = loading_js.replace(orig_text, trans_text)
            file_map["dist/loadingOverlay.js"] = loading_js.encode("utf-8")
            patched_files.append("dist/loadingOverlay.js")
            print("[+] Patched: dist/loadingOverlay.js")
        elif trans_text in loading_js:
            print("[i] dist/loadingOverlay.js already translated.")
        else:
            print("[i] dist/loadingOverlay.js: v2.32+ 使用纯 SVG 动画启动页，无需文本替换")

    # 2. dist/tray.js
    if "dist/tray.js" in file_map:
        tray_js = file_map["dist/tray.js"].decode("utf-8")
        tray_cfg = menu_cfg.get("tray", {})
        no_agents_zh = tray_cfg.get("no_agents", "没有智能体在运行")
        open_zh = tray_cfg.get("open_prefix", "打开 Antigravity")
        quit_zh = tray_cfg.get("quit", "退出")
        running_suffix_zh = tray_cfg.get("agents_running_suffix", "个智能体运行中")

        orig_build = "contextMenu = electron_1.Menu.buildFromTemplate(actions);"
        new_build = (
            "const translatedActions = actions.map(action => {\n"
            f"        if (action.label === 'No agents running') action.label = {json.dumps(no_agents_zh, ensure_ascii=False)};\n"
            f"        if (action.label && action.label.startsWith('Open ')) action.label = {json.dumps(open_zh, ensure_ascii=False)};\n"
            f"        if (action.label === 'Quit') action.label = {json.dumps(quit_zh, ensure_ascii=False)};\n"
            "        return action;\n"
            "    });\n"
            "    contextMenu = electron_1.Menu.buildFromTemplate(translatedActions);"
        )

        orig_count = (
            "countItem.label =\n"
            "                (count > 0 ? `${count}` : 'No') +\n"
            "                    ' agent' +\n"
            "                    (count === 1 ? '' : 's') +\n"
            "                    ' running';"
        )
        new_count = (
            f"countItem.label = count > 0 ? `${{count}} {running_suffix_zh}` : {json.dumps(no_agents_zh, ensure_ascii=False)};"
        )

        patched_tray = False
        if orig_build in tray_js:
            tray_js = tray_js.replace(orig_build, new_build)
            patched_tray = True
        if orig_count in tray_js:
            tray_js = tray_js.replace(orig_count, new_count)
            patched_tray = True

        if patched_tray:
            file_map["dist/tray.js"] = tray_js.encode("utf-8")
            patched_files.append("dist/tray.js")
            print("[+] Patched: dist/tray.js")
        else:
            print("[i] dist/tray.js already patched or signatures not found.")

    # 3. dist/updater.js
    if "dist/updater.js" in file_map:
        updater_js = file_map["dist/updater.js"].decode("utf-8")
        upd_cfg = menu_cfg.get("updater", {})
        step_map = {
            "CheckForUpdates": upd_cfg.get("CheckForUpdates", "检查更新"),
            "CheckingForUpdates": upd_cfg.get("CheckingForUpdates", "正在检查更新..."),
            "DownloadingUpdate": upd_cfg.get("DownloadingUpdate", "正在下载更新..."),
            "RestartToUpdate": upd_cfg.get("RestartToUpdate", "重启以应用更新"),
        }
        new_updater_js = updater_js
        for key, zh_val in step_map.items():
            pattern = rf'MenuUpdateStep\["{key}"\]\s*=\s*"[^"]*";'
            replacement = f'MenuUpdateStep["{key}"] = {json.dumps(zh_val, ensure_ascii=False)};'
            new_updater_js = re.sub(pattern, replacement, new_updater_js)

        no_upd_title = upd_cfg.get("no_updates_title", "检查更新")
        no_upd_msg = upd_cfg.get("no_updates_message", "当前已是最新版本")
        ok_btn = upd_cfg.get("ok_button", "确定")
        dialog_pattern = (
            r"title:\s*'[^']*',\s*\n(\s*)message:\s*'[^']*',\s*\n\1buttons:\s*\['[^']*'\],"
        )
        if "No updates available" in new_updater_js or no_upd_msg in new_updater_js:
            new_updater_js = re.sub(
                dialog_pattern,
                lambda m: (
                    f"title: {json.dumps(no_upd_title, ensure_ascii=False)},\n"
                    f"{m.group(1)}message: {json.dumps(no_upd_msg, ensure_ascii=False)},\n"
                    f"{m.group(1)}buttons: [{json.dumps(ok_btn, ensure_ascii=False)}],"
                ),
                new_updater_js,
                count=1,
            )

        if new_updater_js != updater_js:
            file_map["dist/updater.js"] = new_updater_js.encode("utf-8")
            patched_files.append("dist/updater.js")
            print("[+] Patched: dist/updater.js")
        else:
            print("[i] dist/updater.js already up-to-date.")

    # 4. dist/menu.js
    if "dist/menu.js" in file_map:
        menu_js = file_map["dist/menu.js"].decode("utf-8")
        new_menu_js = menu_js

        hook_line = "if (typeof translateMenu === 'function') { menu.items.forEach(translateMenu); } electron_1.Menu.setApplicationMenu(menu);"
        orig_menu_set = "electron_1.Menu.setApplicationMenu(menu);"
        # Normalize first for idempotency across both occurrences in v2.32.1
        new_menu_js = new_menu_js.replace(hook_line, orig_menu_set)
        new_menu_js = new_menu_js.replace(orig_menu_set, hook_line)

        orig_find_submenu = "const submenuItem = appMenu.items.find((item) => item.label === submenuLabel);"
        new_find_submenu = (
            "const submenuItem = appMenu.items.find((item) => item.label === submenuLabel || "
            "(typeof menuTranslationMap !== 'undefined' && item.label === menuTranslationMap[submenuLabel]));"
        )
        if orig_find_submenu in new_menu_js:
            new_menu_js = new_menu_js.replace(orig_find_submenu, new_find_submenu)

        menu_items_json = json.dumps(menu_cfg.get("menu", {}), ensure_ascii=False, indent=2)
        menu_appendix = (
            f"const menuTranslationMap = {menu_items_json};\n"
            "function translateMenu(menuItem) {\n"
            "  if (menuItem.label && menuTranslationMap[menuItem.label]) {\n"
            "    menuItem.label = menuTranslationMap[menuItem.label];\n"
            "  }\n"
            "  if (menuItem.submenu && menuItem.submenu.items) {\n"
            "    menuItem.submenu.items.forEach(translateMenu);\n"
            "  }\n"
            "}\n"
        )

        if "const menuTranslationMap =" in new_menu_js:
            idx = new_menu_js.find("const menuTranslationMap =")
            new_menu_js = new_menu_js[:idx].rstrip() + "\n\n" + menu_appendix
        else:
            new_menu_js = new_menu_js.rstrip() + "\n\n" + menu_appendix

        file_map["dist/menu.js"] = new_menu_js.encode("utf-8")
        patched_files.append("dist/menu.js")
        print("[+] Patched: dist/menu.js")

    # 5. dist/ipcHandlers.js (right-click context menu in Hub UI)
    if "dist/ipcHandlers.js" in file_map:
        ipc_js = file_map["dist/ipcHandlers.js"].decode("utf-8")
        ctx_map_json = json.dumps(menu_cfg.get("menu", {}), ensure_ascii=False, indent=2)
        ctx_helper = (
            f"{CTX_MENU_START}\n"
            f"const contextMenuTranslationMap = {ctx_map_json};\n"
            "function translateContextMenuLabel(lbl) {\n"
            "    return (lbl && contextMenuTranslationMap[lbl]) ? contextMenuTranslationMap[lbl] : lbl;\n"
            "}\n"
            f"{CTX_MENU_END}\n"
        )

        new_ipc_js = ipc_js
        if CTX_MENU_START in new_ipc_js and CTX_MENU_END in new_ipc_js:
            s_idx = new_ipc_js.find(CTX_MENU_START)
            e_idx = new_ipc_js.find(CTX_MENU_END) + len(CTX_MENU_END)
            if e_idx < len(new_ipc_js) and new_ipc_js[e_idx] == "\n":
                e_idx += 1
            new_ipc_js = new_ipc_js[:s_idx] + ctx_helper + new_ipc_js[e_idx:]
        elif "function buildContextMenuTemplate(items, onSelect) {" in new_ipc_js:
            anchor = "function buildContextMenuTemplate(items, onSelect) {"
            new_ipc_js = new_ipc_js.replace(anchor, ctx_helper + anchor, 1)

        if "function buildContextMenuTemplate(items, onSelect) {" in new_ipc_js:
            orig_lbl = "label: item.label ?? '',"
            new_lbl = "label: translateContextMenuLabel(item.label ?? ''),"
            if orig_lbl in new_ipc_js:
                new_ipc_js = new_ipc_js.replace(orig_lbl, new_lbl)

        if new_ipc_js != ipc_js:
            file_map["dist/ipcHandlers.js"] = new_ipc_js.encode("utf-8")
            patched_files.append("dist/ipcHandlers.js")
            print("[+] Patched: dist/ipcHandlers.js")
        else:
            print("[i] dist/ipcHandlers.js already up-to-date.")

    # 6. dist/main.js (macOS Dock menu + Quit confirmation dialog)
    if "dist/main.js" in file_map:
        main_js = file_map["dist/main.js"].decode("utf-8")
        dlg_cfg = menu_cfg.get("dialogs", {})
        dock_new_win = dlg_cfg.get("dock_new_window", "新建窗口")
        quit_cancel = dlg_cfg.get("quit_cancel", "取消")
        quit_confirm = dlg_cfg.get("quit_confirm", "退出")
        quit_title = dlg_cfg.get("quit_title", "确认退出")
        quit_msg = dlg_cfg.get("quit_message", "您确定要退出吗？")
        quit_detail = dlg_cfg.get("quit_detail", "可能还有智能体或后台任务正在运行。")

        new_main_js = main_js
        dock_pattern = re.compile(
            r"(const dockMenu = electron_1\.Menu\.buildFromTemplate\(\[\s*\{\s*label:\s*)'[^']*'(,\s*click:\s*\(\) => \(0, utils_1\.createWindow\)\(url, storageManager, \{ cascade: true \}\),)"
        )
        new_main_js = dock_pattern.sub(
            lambda m: f"{m.group(1)}{json.dumps(dock_new_win, ensure_ascii=False)}{m.group(2)}",
            new_main_js,
            count=1,
        )

        quit_pattern = re.compile(
            r"buttons:\s*\['[^']*',\s*'[^']*'\],\s*\n(\s*)defaultId:\s*1,\s*\n\1cancelId:\s*0,\s*\n\1title:\s*'[^']*',\s*\n\1message:\s*'[^']*',\s*\n\1detail:\s*'[^']*',"
        )
        new_main_js = quit_pattern.sub(
            lambda m: (
                f"buttons: [{json.dumps(quit_cancel, ensure_ascii=False)}, {json.dumps(quit_confirm, ensure_ascii=False)}],\n"
                f"{m.group(1)}defaultId: 1,\n"
                f"{m.group(1)}cancelId: 0,\n"
                f"{m.group(1)}title: {json.dumps(quit_title, ensure_ascii=False)},\n"
                f"{m.group(1)}message: {json.dumps(quit_msg, ensure_ascii=False)},\n"
                f"{m.group(1)}detail: {json.dumps(quit_detail, ensure_ascii=False)},"
            ),
            new_main_js,
            count=1,
        )

        if new_main_js != main_js:
            file_map["dist/main.js"] = new_main_js.encode("utf-8")
            patched_files.append("dist/main.js")
            print("[+] Patched: dist/main.js")
        else:
            print("[i] dist/main.js already up-to-date.")

    # 7. dist/preload.js & dist/ideInstall/wizardPreload.js
    for target_path in ["dist/preload.js", "dist/ideInstall/wizardPreload.js"]:
        if target_path in file_map:
            content = file_map[target_path].decode("utf-8")
            if ENGINE_MARKER in content:
                idx = content.find(ENGINE_MARKER)
                content = content[:idx].rstrip() + "\n\n" + engine_code + "\n"
                print(f"[+] Updated existing engine in: {target_path}")
            else:
                content = content.rstrip() + "\n\n" + engine_code + "\n"
                print(f"[+] Injected localization engine into: {target_path}")
            file_map[target_path] = content.encode("utf-8")
            patched_files.append(target_path)

    return patched_files


def cmd_status(args):
    installs = discover_installations()
    if args.app_path:
        target = find_app_path(args.app_path)
        if not any(os.path.realpath(i["path"]) == os.path.realpath(target) for i in installs):
            res_dir = get_resources_dir(target)
            asar_path = os.path.join(res_dir, "app.asar")
            bak_path = os.path.join(res_dir, "app.asar.bak")
            installs.insert(0, {
                "path": target,
                "version": get_app_version(target),
                "running": is_app_running(target),
                "patched": check_is_patched(asar_path),
                "asar_path": asar_path,
                "bak_path": bak_path,
            })
    else:
        target = installs[0]["path"] if installs else None

    green = "\033[32m"
    yellow = "\033[33m"
    cyan = "\033[36m"
    dim = "\033[90m"
    reset = "\033[0m"

    print("=" * 64)
    print(" Antigravity Localization Status (已安装版本检测)")
    print("=" * 64)
    if not installs:
        print("[-] 未检测到任何 Antigravity.app 安装包。")
        print("=" * 64)
        return

    target_real = os.path.realpath(target) if target else ""
    for idx, inst in enumerate(installs):
        is_target = os.path.realpath(inst["path"]) == target_real
        role_tag = f"{cyan}[★ 当前目标]{reset}" if is_target else f"{dim}[旧版副本]{reset}"
        running_text = f"{green}YES (运行中){reset}" if inst["running"] else "No"
        asar_text = (
            f"Present ({os.path.getsize(inst['asar_path'])} bytes)"
            if os.path.exists(inst["asar_path"])
            else "Missing"
        )
        bak_text = (
            f"Present ({os.path.getsize(inst['bak_path'])} bytes)"
            if os.path.exists(inst["bak_path"])
            else "None"
        )
        status_text = "[Patched / 汉化生效中]" if inst["patched"] else "[Original / 原版英文]"
        status_color = green if inst["patched"] else yellow

        if idx > 0:
            print("-" * 64)
        print(f"Target Role:    {role_tag}")
        print(f"App Path:       {inst['path']}")
        print(f"App Version:    {inst['version']}")
        print(f"Running:        {running_text}")
        print(f"app.asar:       {asar_text}")
        print(f"app.asar.bak:   {bak_text}")
        print(f"Status:         {status_color}{status_text}{reset}")
    print("=" * 64)


def run_patch_for_app(app_path: str, force: bool = False, extra_backup: bool = False):
    res_dir = get_resources_dir(app_path)
    asar_path = os.path.join(res_dir, "app.asar")
    bak_path = os.path.join(res_dir, "app.asar.bak")
    plist_path = os.path.join(app_path, "Contents", "Info.plist")
    plist_bak_path = plist_path + ".bak"

    if not os.path.exists(asar_path):
        print(f"[!] app.asar not found at {asar_path}")
        sys.exit(1)

    was_running = is_app_running(app_path)
    if was_running and not force:
        print(f"[!] Antigravity ({app_path}) is currently running!")
        print("    Please quit Antigravity first (Cmd+Q) to ensure clean file writing.")
        print("    (Or use --force to patch on disk, or run `./run.sh relaunch` in Terminal)")
        sys.exit(1)

    already_patched = check_is_patched(asar_path)

    # 包内备份（app.asar.bak / Info.plist.bak）也要进事务快照：它们写在 .app 内部，
    # 原签名并未覆盖。若在快照之后才写，重签失败回滚会还原出一个「带多余未签名文件」
    # 的包，签名校验照样过不了。
    with signing_transaction(app_path):
        # Refresh canonical backup when app.asar is clean/unpatched (e.g. after auto-update)
        if not already_patched or not os.path.exists(bak_path):
            print(f"[*] Creating/refreshing canonical original backup: {bak_path}")
            shutil.copy2(asar_path, bak_path)
            if os.path.exists(plist_path):
                shutil.copy2(plist_path, plist_bak_path)
        else:
            print(f"[+] Canonical backup already exists at {bak_path}")
            if os.path.exists(plist_path) and not os.path.exists(plist_bak_path):
                shutil.copy2(plist_path, plist_bak_path)

        if extra_backup:
            backup_dir = os.path.join(SCRIPT_DIR, "backups")
            os.makedirs(backup_dir, exist_ok=True)
            ts = datetime.now().strftime("%Y%m%d_%H%M%S")
            ts_backup = os.path.join(backup_dir, f"app.asar.{ts}.bak")
            print(f"[*] Saving timestamped backup to {ts_backup}")
            shutil.copy2(asar_path, ts_backup)

        print(f"[*] Reading app.asar archive ({app_path})...")
        header, file_map = asar_tool.read_archive_into_memory(asar_path)
        engine_code = load_engine_code()
        menu_cfg = load_menu_map()

        apply_patches_to_file_map(file_map, engine_code, menu_cfg)

        print("[*] Repacking and computing SHA256 integrity blocks...")
        header_sha256 = asar_tool.write_archive_from_memory(asar_path, header, file_map)
        update_info_plist_asar_integrity(app_path, header_sha256)

    green = "\033[32m"
    yellow = "\033[33m"
    reset = "\033[0m"
    print(f"\n{green}[✔] 中文本地化补丁应用成功！目标: {app_path} (v{get_app_version(app_path)}){reset}")
    if was_running:
        print(f"{yellow}[!] 注意: 检测到目标应用当前仍在运行，请完全退出 (Cmd+Q) 后重新打开 Antigravity 使汉化与新签名生效。{reset}")


def cmd_patch(args):
    app_path = find_app_path(args.app_path)
    run_patch_for_app(app_path, force=args.force, extra_backup=args.backup)


def cmd_restore(args):
    app_path = find_app_path(args.app_path)
    res_dir = get_resources_dir(app_path)
    asar_path = os.path.join(res_dir, "app.asar")
    bak_path = os.path.join(res_dir, "app.asar.bak")
    plist_path = os.path.join(app_path, "Contents", "Info.plist")
    plist_bak_path = plist_path + ".bak"

    if not os.path.exists(bak_path):
        print(f"[!] Backup file not found: {bak_path}")
        print("    Cannot restore without original backup.")
        sys.exit(1)

    if is_app_running(app_path) and not args.force:
        print(f"[!] Antigravity ({app_path}) is currently running!")
        print("    Please quit Antigravity before restoring.")
        sys.exit(1)

    print(f"[*] Restoring app.asar from backup: {bak_path}")
    with signing_transaction(app_path):
        shutil.copy2(bak_path, asar_path)
        if os.path.exists(plist_bak_path):
            print(f"[*] Restoring Info.plist from backup: {plist_bak_path}")
            shutil.copy2(plist_bak_path, plist_path)
    print("[+] Restored original app.asar successfully.")

    green = "\033[32m"
    reset = "\033[0m"
    print(f"\n{green}[✔] 已成功还原为官方原版英文环境: {app_path}{reset}")


def cmd_extract(args):
    app_path = find_app_path(args.app_path)
    res_dir = get_resources_dir(app_path)
    asar_path = os.path.join(res_dir, "app.asar")

    if not os.path.exists(asar_path):
        print(f"[!] app.asar not found at {asar_path}")
        sys.exit(1)

    print(f"[*] Reading app.asar ({app_path})...")
    _, file_map = asar_tool.read_archive_into_memory(asar_path)
    preload_js = file_map.get("dist/preload.js", b"").decode("utf-8")

    idx = preload_js.find(ENGINE_MARKER)
    if idx == -1:
        print("[-] No localization engine found in currently selected app.asar.")
        return

    extracted_engine = preload_js[idx:].strip()
    out_file = os.path.join(SCRIPT_DIR, "i18n_engine.js")
    with open(out_file, "w", encoding="utf-8") as f:
        f.write(extracted_engine + "\n")
    print(f"[+] Extracted localization engine ({len(extracted_engine)} chars) -> {out_file}")


def cmd_relaunch(args):
    """Gracefully quit running Antigravity, patch it, and re-open it (for external Terminal use)."""
    app_path = find_app_path(args.app_path)
    if is_app_running(app_path):
        print(f"[*] Requesting graceful quit for {app_path}...")
        subprocess.run(
            ["osascript", "-e", 'tell application "Antigravity" to quit'],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        deadline = time.time() + 15
        while time.time() < deadline and is_app_running(app_path):
            time.sleep(0.5)
        if is_app_running(app_path):
            print("[!] Antigravity did not exit within 15 seconds. Please close it manually and retry.")
            sys.exit(1)

    try:
        run_patch_for_app(app_path, force=False, extra_backup=args.backup)
    finally:
        # 补丁或重签失败会向上抛异常；这里必须兜底重启应用，避免它停在已退出状态。
        print(f"[*] Launching {app_path}...")
        subprocess.run(["open", app_path], check=False)


def main():
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--app-path", help="Custom path to Antigravity.app", default=argparse.SUPPRESS)

    parser = argparse.ArgumentParser(description="Antigravity Chinese Localization Patch Tool")
    parser.add_argument("--app-path", help="Custom path to Antigravity.app", default=None)
    subparsers = parser.add_subparsers(dest="cmd", required=True)

    status_parser = subparsers.add_parser("status", parents=[common], help="Check current localization status")
    status_parser.set_defaults(func=cmd_status)

    patch_parser = subparsers.add_parser("patch", parents=[common], help="Apply or update Chinese localization patch")
    patch_parser.add_argument("-f", "--force", action="store_true", help="Force patch even if app is running")
    patch_parser.add_argument("-b", "--backup", action="store_true", help="Create extra timestamped backup")
    patch_parser.set_defaults(func=cmd_patch)

    restore_parser = subparsers.add_parser("restore", parents=[common], help="Restore original official app.asar from backup")
    restore_parser.add_argument("-f", "--force", action="store_true", help="Force restore even if app is running")
    restore_parser.set_defaults(func=cmd_restore)

    extract_parser = subparsers.add_parser("extract", parents=[common], help="Extract localization engine from app to local file")
    extract_parser.set_defaults(func=cmd_extract)

    relaunch_parser = subparsers.add_parser("relaunch", parents=[common], help="Quit app, apply patch, and relaunch")
    relaunch_parser.add_argument("-b", "--backup", action="store_true", help="Create extra timestamped backup")
    relaunch_parser.set_defaults(func=cmd_relaunch)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
