#!/usr/bin/env python3
"""
patch_capsule.py - Antigravity 对话框模型选择下方上下文胶囊注入管理工具。

特性：
1. 默认只读 / dry-run，显式传入 --apply 才写盘修改 app.asar 与重签名；
2. 在 dist/preload.js 与 dist/main.js 中均使用成对边界标记包裹，
   与 armor L4 等长补丁 100% 正交共存、互不覆盖，内置纯 Python 3 asar_tool 与 app_bundle；
3. 在 dist/main.js 注册只读 IPC 通道 agy-context-capsule:get，由主进程访问
   127.0.0.1 本地 Sidecar 桥接端口（失败自动降级读取 .state/capsule-summary.json），
   彻底绕开 Renderer CSP 与 CORS 限制且绝不访问外网。
"""

import argparse
import json
import os
import shutil
import sys
import urllib.request

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import app_bundle  # noqa: E402
import asar_tool  # noqa: E402

PRELOAD_START = "// [agy-context-capsule-start]"
PRELOAD_END = "// [agy-context-capsule-end]"
MAIN_START = "// [agy-context-capsule-main-start]"
MAIN_END = "// [agy-context-capsule-main-end]"

DEFAULT_STATE_DIR = os.path.expanduser("~/.gemini/config/plugins/context-manager/.state")

# 注入到 dist/main.js 的自包含 IPC 处理器（仅访问 127.0.0.1 与本地 .state 快照）
MAIN_IPC_SNIPPET = r"""// [agy-context-capsule-main-start]
(function () {
  try {
    const __electron = require("electron");
    const __fs = require("fs");
    const __http = require("http");
    const __os = require("os");
    const __path = require("path");
    const __ipc = __electron && __electron.ipcMain;
    if (!__ipc || typeof __ipc.handle !== "function") return;
    if (global.__agyContextCapsuleIpcInstalled) return;
    global.__agyContextCapsuleIpcInstalled = true;

    const __stateDir = () =>
      process.env.AGY_CONTEXT_STATE_DIR ||
      __path.join(__os.homedir(), ".gemini", "config", "plugins", "context-manager", ".state");

    const __readJson = (fp) => {
      try {
        if (!__fs.existsSync(fp)) return null;
        return JSON.parse(__fs.readFileSync(fp, "utf-8"));
      } catch (_) {
        return null;
      }
    };

    const __fetchLocal = (port, convId) =>
      new Promise((resolve, reject) => {
        const qs = convId ? `?conversationId=${encodeURIComponent(String(convId))}` : "";
        const req = __http.request(
          {
            hostname: "127.0.0.1",
            port: Number(port),
            path: `/capsule/summary${qs}`,
            method: "GET",
            timeout: 1500,
          },
          (res) => {
            let body = "";
            res.on("data", (c) => { body += c; });
            res.on("end", () => {
              if (res.statusCode >= 200 && res.statusCode < 300) {
                try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
              } else {
                reject(new Error(`HTTP ${res.statusCode}`));
              }
            });
          }
        );
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", reject);
        req.end();
      });

    __ipc.handle("agy-context-capsule:get", async (_event, payload) => {
      const convId = payload && typeof payload.conversationId === "string" ? payload.conversationId : "";
      const dir = __stateDir();
      const ep = __readJson(__path.join(dir, "capsule-endpoint.json"));
      if (ep && ep.host === "127.0.0.1" && Number(ep.port) > 0) {
        try {
          const data = await __fetchLocal(ep.port, convId);
          if (data && typeof data === "object") return data;
        } catch (_) {}
      }
      const snap = __readJson(__path.join(dir, "capsule-summary.json"));
      if (snap && typeof snap === "object") {
        return Object.assign({}, snap, { stale: true, source: "snapshot-fallback" });
      }
      return { error: "context-manager sidecar unavailable", stale: true };
    });
  } catch (_) {}
})();
// [agy-context-capsule-main-end]"""


def load_capsule_engine_code() -> str:
    engine_path = os.path.join(SCRIPT_DIR, "capsule_engine.js")
    with open(engine_path, "r", encoding="utf-8") as f:
        return f.read().strip()


def _strip_block(content: str, start_marker: str, end_marker: str) -> str:
    """移除成对边界标记包裹的代码段及其周边多余空行。"""
    s = content.find(start_marker)
    if s == -1:
        return content
    e = content.find(end_marker, s)
    if e == -1:
        return content
    e_end = e + len(end_marker)
    before = content[:s].rstrip("\r\n")
    after = content[e_end:].lstrip("\r\n")
    if before and after:
        return before + "\n\n" + after
    return (before or after) + ("\n" if (before or after) else "")


def apply_capsule_to_file_map(file_map: dict, engine_code: str) -> dict:
    """
    在内存 file_map 中注入胶囊 IPC（dist/main.js）与前端胶囊（dist/preload.js）。
    通过成对边界标记幂等覆写，与 armor L4 等长补丁正交共存。
    """
    if "dist/main.js" not in file_map or "dist/preload.js" not in file_map:
        raise RuntimeError("app.asar 缺少 dist/main.js 或 dist/preload.js")

    # 1. dist/main.js
    main_orig = file_map["dist/main.js"].decode("utf-8")
    main_clean = _strip_block(main_orig, MAIN_START, MAIN_END).rstrip("\r\n")
    main_next = main_clean + "\n\n" + MAIN_IPC_SNIPPET + "\n"
    main_changed = main_next != main_orig
    file_map["dist/main.js"] = main_next.encode("utf-8")

    # 2. dist/preload.js（先剥离旧块再追加至末尾，保证幂等）
    preload_orig = file_map["dist/preload.js"].decode("utf-8")
    preload_clean = _strip_block(preload_orig, PRELOAD_START, PRELOAD_END)
    capsule_block = f"{PRELOAD_START}\n{engine_code.strip()}\n{PRELOAD_END}"
    preload_next = preload_clean.rstrip("\r\n") + "\n\n" + capsule_block + "\n"
    preload_changed = preload_next != preload_orig
    file_map["dist/preload.js"] = preload_next.encode("utf-8")

    return {
        "main_changed": main_changed,
        "preload_changed": preload_changed,
        "placement": "eof",
    }


def remove_capsule_from_file_map(file_map: dict) -> dict:
    """按边界标记精确剥离胶囊代码段，完整保留 armor 与其他补丁。"""
    main_changed = False
    preload_changed = False

    if "dist/main.js" in file_map:
        orig = file_map["dist/main.js"].decode("utf-8")
        cleaned = _strip_block(orig, MAIN_START, MAIN_END)
        if cleaned != orig:
            file_map["dist/main.js"] = cleaned.encode("utf-8")
            main_changed = True

    if "dist/preload.js" in file_map:
        orig = file_map["dist/preload.js"].decode("utf-8")
        cleaned = _strip_block(orig, PRELOAD_START, PRELOAD_END)
        if cleaned != orig:
            file_map["dist/preload.js"] = cleaned.encode("utf-8")
            preload_changed = True

    return {"main_changed": main_changed, "preload_changed": preload_changed}


def inspect_asar_capsule_status(asar_path: str) -> dict:
    _, fm = asar_tool.read_archive_into_memory(asar_path)
    main_js = fm.get("dist/main.js", b"").decode("utf-8", errors="ignore")
    preload_js = fm.get("dist/preload.js", b"").decode("utf-8", errors="ignore")
    main_patched = MAIN_START in main_js and MAIN_END in main_js
    preload_patched = PRELOAD_START in preload_js and PRELOAD_END in preload_js
    return {
        "main_patched": main_patched,
        "preload_patched": preload_patched,
    }


def check_sidecar_endpoint(state_dir: str = DEFAULT_STATE_DIR) -> dict:
    ep_path = os.path.join(state_dir, "capsule-endpoint.json")
    snap_path = os.path.join(state_dir, "capsule-summary.json")
    info = {
        "state_dir": state_dir,
        "endpoint_file": os.path.exists(ep_path),
        "snapshot_file": os.path.exists(snap_path),
        "live_reachable": False,
        "port": None,
    }
    if info["endpoint_file"]:
        try:
            with open(ep_path, "r", encoding="utf-8") as f:
                ep = json.load(f)
            port = int(ep.get("port") or 0)
            info["port"] = port
            if ep.get("host") == "127.0.0.1" and port > 0:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=0.5) as resp:
                    if resp.status == 200:
                        info["live_reachable"] = True
        except Exception:
            pass
    return info


def resolve_target_app(custom_path=None) -> str:
    return app_bundle.find_app_path(custom_path)


def cmd_status(args):
    app_path = resolve_target_app(args.app_path)
    asar_path = os.path.join(app_bundle.get_resources_dir(app_path), "app.asar")
    st = inspect_asar_capsule_status(asar_path)
    ep = check_sidecar_endpoint()
    print(f"目标应用: {app_path} (v{app_bundle.get_app_version(app_path)})")
    print(f"运行状态: {'运行中' if app_bundle.is_app_running(app_path) else '未运行'}")
    print(f"胶囊主进程 IPC (dist/main.js): {'已注入' if st['main_patched'] else '未注入'}")
    print(f"胶囊渲染器引擎 (dist/preload.js): {'已注入' if st['preload_patched'] else '未注入'}")
    print(
        f"Context Manager 桥接端点: {'可达 127.0.0.1:' + str(ep['port']) if ep['live_reachable'] else '未就绪'}"
        f" | 离线快照: {'存在' if ep['snapshot_file'] else '无'}"
    )


def _write_and_sign(app_path: str, asar_path: str, header: dict, file_map: dict, backup_name: str):
    bak_path = os.path.join(os.path.dirname(asar_path), backup_name)
    if not os.path.exists(bak_path):
        shutil.copy2(asar_path, bak_path)
        print(f"[+] 已创建备份: {bak_path}")
    tmp_asar = asar_path + ".capsule.tmp"
    header_sha = asar_tool.write_archive_from_memory(tmp_asar, header, file_map)
    os.replace(tmp_asar, asar_path)
    app_bundle.update_info_plist_asar_integrity(app_path, header_sha)
    ok = app_bundle.re_codesign(app_path)
    if not ok:
        raise RuntimeError("macOS 重签名失败，请检查 codesign 输出")
    print(f"[+] 写盘、完整性校验更新与重签名完成 (header_sha256={header_sha[:16]}...)")


def cmd_install(args):
    app_path = resolve_target_app(args.app_path)
    asar_path = os.path.join(app_bundle.get_resources_dir(app_path), "app.asar")
    engine_code = load_capsule_engine_code()
    header, file_map = asar_tool.read_archive_into_memory(asar_path)
    res = apply_capsule_to_file_map(file_map, engine_code)

    print(f"[{'APPLY' if args.apply else 'DRY-RUN'}] 目标应用: {app_path}")
    print(f"  dist/main.js 变更: {res['main_changed']}")
    print(f"  dist/preload.js 变更: {res['preload_changed']} (位置={res['placement']})")

    if not args.apply:
        print("[i] 当前为 dry-run 模式，未修改任何磁盘文件。确认无误后可追加 --apply 落盘。")
        return

    _write_and_sign(app_path, asar_path, header, file_map, "app.asar.capsule.bak")
    print("[i] 请重启 Antigravity 应用以加载新的主进程 IPC 与对话框胶囊。")


def cmd_uninstall(args):
    app_path = resolve_target_app(args.app_path)
    asar_path = os.path.join(app_bundle.get_resources_dir(app_path), "app.asar")
    header, file_map = asar_tool.read_archive_into_memory(asar_path)
    res = remove_capsule_from_file_map(file_map)

    print(f"[{'APPLY' if args.apply else 'DRY-RUN'}] 目标应用: {app_path}")
    print(f"  dist/main.js 剥离: {res['main_changed']}")
    print(f"  dist/preload.js 剥离: {res['preload_changed']}")

    if not args.apply:
        print("[i] 当前为 dry-run 模式，未修改任何磁盘文件。确认无误后可追加 --apply 落盘。")
        return

    if not res["main_changed"] and not res["preload_changed"]:
        print("[i] 未检测到胶囊补丁，无需修改。")
        return

    _write_and_sign(app_path, asar_path, header, file_map, "app.asar.capsule.pre-uninstall.bak")
    print("[i] 已无损移除胶囊补丁（保留 armor 补丁），重启应用生效。")


def main():
    parser = argparse.ArgumentParser(description="Antigravity Composer 上下文胶囊补丁管理工具")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_st = sub.add_parser("status", help="只读检查胶囊补丁与桥接端点状态")
    p_st.add_argument("--app-path", default=None, help="指定 Antigravity.app 路径")

    p_in = sub.add_parser("install", help="安装/更新胶囊补丁（默认 dry-run）")
    p_in.add_argument("--app-path", default=None, help="指定 Antigravity.app 路径")
    p_in.add_argument("--apply", action="store_true", help="真正写入 app.asar 并重签名")

    p_un = sub.add_parser("uninstall", help="无损卸载胶囊补丁（默认 dry-run）")
    p_un.add_argument("--app-path", default=None, help="指定 Antigravity.app 路径")
    p_un.add_argument("--apply", action="store_true", help="真正写入 app.asar 并重签名")

    args = parser.parse_args()
    if args.cmd == "status":
        cmd_status(args)
    elif args.cmd == "install":
        cmd_install(args)
    elif args.cmd == "uninstall":
        cmd_uninstall(args)


if __name__ == "__main__":
    main()
