#!/usr/bin/env python3
"""
app_bundle.py - Antigravity Electron 应用包发现、版本探测、完整性同步与 macOS 签名事务工具。

纯 Python 3 标准库实现，依赖同目录 asar_tool.py，兼容 macOS 与 Linux。
"""

import glob
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
from contextlib import contextmanager

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import asar_tool  # noqa: E402

CANDIDATE_APP_PATHS = [
    "/Applications/Antigravity.app",
    os.path.expanduser("~/Applications/Antigravity.app"),
]


def _resolve_resources_dir(app_path: str):
    """兼容 macOS (.app/Contents/Resources) 与 Linux Electron (<app>/resources)。"""
    for rel in (("Contents", "Resources"), ("resources",)):
        cand = os.path.join(app_path, *rel)
        if os.path.isdir(cand):
            return cand
    return None


def _discover_linux_candidates():
    """动态发现 Linux 下的 Antigravity 安装目录（含 Cage desktop-apps 与常规安装位）。"""
    candidates = []
    # 1. 动态扫描 /opt/desktop-apps/*/current（仅匹配同时含 antigravity 与 resources/app.asar 的目录）
    for cur in sorted(glob.glob("/opt/desktop-apps/*/current")):
        if os.path.isfile(os.path.join(cur, "antigravity")) and os.path.isfile(
            os.path.join(cur, "resources", "app.asar")
        ):
            candidates.append(cur)
    # 2. 常见 Linux Electron 安装路径
    for base in (
        "/opt/antigravity",
        "/usr/lib/antigravity",
        os.path.expanduser("~/.local/share/antigravity"),
    ):
        if os.path.isfile(os.path.join(base, "resources", "app.asar")):
            candidates.append(base)
    return candidates


def parse_version_tuple(ver_str: str):
    """将版本号字符串解析为可用于比较的整数元组。"""
    nums = re.findall(r"\d+", str(ver_str or ""))
    if not nums:
        return (0,)
    return tuple(int(n) for n in nums)


def _list_process_commands():
    """列出当前系统进程命令列表，用于识别运行中的应用包。"""
    try:
        fmt = "args=" if sys.platform.startswith("linux") else "comm="
        res = subprocess.run(
            ["ps", "-axo", fmt],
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
    """从活动系统进程中提取所有正在运行的 Antigravity 安装路径。"""
    found = []
    seen = set()
    if sys.platform.startswith("linux"):
        for line in _list_process_commands():
            parts = line.split()
            if not parts:
                continue
            exe = parts[0]
            if os.path.basename(exe) == "antigravity" and "--type=" not in line:
                app_dir = os.path.dirname(exe)
                if os.path.isdir(os.path.join(app_dir, "resources")):
                    real = os.path.realpath(app_dir)
                    if real not in seen:
                        seen.add(real)
                        found.append(app_dir)
        return found

    marker = ".app/Contents/MacOS/Antigravity"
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
    """检查指定安装路径下是否仍有相关进程正在运行。"""
    if sys.platform.startswith("linux"):
        real_prefix = os.path.realpath(app_path).rstrip("/") + "/"
        raw_prefix = app_path.rstrip("/") + "/"
        for line in _list_process_commands():
            parts = line.split()
            if not parts:
                continue
            exe = parts[0]
            if not exe.startswith("/"):
                continue
            if os.path.realpath(exe).startswith(real_prefix) or exe.startswith(raw_prefix):
                return True
        return False

    real_prefix = os.path.realpath(app_path).rstrip("/") + "/Contents/"
    for cmd in _list_process_commands():
        if os.path.realpath(cmd).startswith(real_prefix) or cmd.startswith(
            app_path.rstrip("/") + "/Contents/"
        ):
            return True
    return False


def get_app_version(app_path: str) -> str:
    """优先从 macOS Info.plist 读取版本号，其次读取 app.asar 内 package.json 或 version 文件。"""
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
    res_dir = _resolve_resources_dir(app_path)
    asar_path = os.path.join(res_dir, "app.asar") if res_dir else ""
    if asar_path and os.path.exists(asar_path):
        try:
            _, file_map = asar_tool.read_archive_into_memory(asar_path)
            pkg = json.loads(file_map.get("package.json", b"{}").decode("utf-8"))
            if pkg.get("version"):
                return str(pkg["version"])
        except Exception:
            pass
    ver_file = os.path.join(app_path, "version")
    if os.path.isfile(ver_file):
        try:
            ver = open(ver_file, "r", encoding="utf-8").read().strip()
            if ver:
                return ver
        except Exception:
            pass
    return "0.0.0"


def discover_installations():
    """扫描运行中进程与常见安装位，返回按活跃度与版本降序排列的安装列表。"""
    installs = []
    seen = set()
    candidates = (
        _discover_linux_candidates()
        if sys.platform.startswith("linux")
        else CANDIDATE_APP_PATHS
    )
    for p in get_running_app_paths() + candidates:
        if not os.path.isdir(p):
            continue
        res_dir = _resolve_resources_dir(p)
        if not res_dir:
            continue
        real = os.path.realpath(p)
        if real in seen:
            continue
        seen.add(real)
        asar_path = os.path.join(res_dir, "app.asar")
        installs.append({
            "path": p,
            "version": get_app_version(p),
            "running": is_app_running(p),
            "asar_path": asar_path,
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
    """解析目标 Antigravity 安装路径；未指定时自动选择最活跃或最新版本。"""
    if custom_path:
        if os.path.isdir(custom_path):
            return custom_path
        print(f"[!] Specified app path does not exist: {custom_path}")
        sys.exit(1)
    installs = discover_installations()
    if installs:
        return installs[0]["path"]
    print("[!] Could not locate Antigravity in standard locations.")
    print("    Please provide --app-path /path/to/Antigravity")
    sys.exit(1)


def get_resources_dir(app_path: str) -> str:
    """返回指定应用包的 Resources 目录，不存在时报错退出。"""
    res_dir = _resolve_resources_dir(app_path)
    if not res_dir:
        print(f"[!] Resources directory not found under: {app_path}")
        sys.exit(1)
    return res_dir


def update_info_plist_asar_integrity(app_path: str, header_sha256: str):
    """在 macOS Info.plist 中同步 ElectronAsarIntegrity['Resources/app.asar'] 的 header SHA-256。"""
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


def re_codesign(app_path: str) -> bool:
    """在 macOS 上对应用包执行保留 entitlements 的 ad-hoc 重签名；非 darwin 直接返回 True。"""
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
    """在 macOS 上包裹改包与重签流程；任一步骤失败时整包原子回滚到改动前快照。"""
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
                raise RuntimeError(
                    f"Rollback failed; original bundle preserved at {snapshot}"
                ) from rollback_error
            print("[!] Changes rolled back to the previous app bundle.", file=sys.stderr)
            raise
    finally:
        if not keep_snapshot:
            shutil.rmtree(work_dir)
