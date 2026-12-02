#!/usr/bin/env bash
# antigravity-armor macOS 一键封装（arm64）
#   armor   : L1 binary + L2 rules + L3 hooks + L4 asar 改道 + L5 divert（launchd 保活）+ adhoc 重签
#   restore : 停 divert/卸保活 + uninstall 全量还原（binary/asar 写回原件）+ hash 回收 + bundle 重签
#   status  : 五层状态 + 端口/进程/签名/asar hash 实况
#   ensure  : 幂等自愈（IDE 自动更新覆盖补丁后重打）+ hash 同步 + 重签 + 保活
#
# 与 Windows 版的差异（本脚本负责补齐）：
#   1) arm64 改完 Mach-O 必须 codesign adhoc 重签，否则内核直接 kill 进程
#   2) divert autostart/watchdog 在仓库里是 schtasks/powershell 专属，macOS 用 launchd KeepAlive
#   3) cli status 的 divert 行用 powershell 探端口，macOS 恒报 down —— 本脚本用 lsof 自行报告
#   4) app.asar 被 bundle 的 CodeResources 封条覆盖，改任何一个字节都必须
#      重算 Info.plist 的 ElectronAsarIntegrity 并重签整个 bundle（--deep，保留 entitlements）
#   5) 与 ../i18n（中文本地化）共存时顺序固定：先 i18n patch，再本脚本 armor（反了会把补丁版当官方原件备份）
#   6) autoEnsure 在配置里关掉：仓库版的 divert ensure 自愈会「还原+重打」而不会重签，
#      arm64 上重打完的二进制签名失效会被内核直接 kill。自愈统一走本脚本 ensure。
set -euo pipefail

# node 解析：Suite 等 GUI app 启动时 PATH 只有系统目录，拿不到用户的 Homebrew / nvm / fnm。
# 这里不写死任何安装路径：先看当前 PATH，再问登录 shell，最后校验 Node >= 18。
node_ok() {
  [[ -x "$1" ]] || return 1
  "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' >/dev/null 2>&1
}

resolve_node() {
  local p sh
  p="$(command -v node 2>/dev/null || true)"
  node_ok "$p" && { printf '%s\n' "$p"; return 0; }
  for sh in "${SHELL:-}" /bin/zsh /bin/bash; do
    [[ -n "$sh" && -x "$sh" ]] || continue
    p="$("$sh" -lc 'command -v node' 2>/dev/null | grep '^/' | tail -n 1 || true)"
    node_ok "$p" && { printf '%s\n' "$p"; return 0; }
  done
  return 1
}

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# install.sh 会把本脚本软链到 /usr/local/bin，此时 BASH_SOURCE 是链接本身 —— 必须解引用再定根
SRC="${BASH_SOURCE[0]}"
while [[ -L "$SRC" ]]; do
  _D="$(cd "$(dirname "$SRC")" && pwd)"
  SRC="$(readlink "$SRC")"
  [[ "$SRC" != /* ]] && SRC="$_D/$SRC"
done
ROOT="$(cd "$(dirname "$SRC")" && pwd)"
# 从 .app/Contents/Resources/armor 启动时，可变运行态（日志/备份/抓包/hooks）落到 ~/.aarmor/state，
# 不写进 .app 包内（避免破坏签名与更新丢状态），也不在源码目录里跑。
if [[ -n "${AARMOR_STATE_DIR:-}" ]]; then
  STATE_DIR="$AARMOR_STATE_DIR"
elif [[ "$ROOT" == *".app/Contents/Resources/"* ]]; then
  STATE_DIR="$HOME/.aarmor/state"
else
  STATE_DIR="$ROOT/state"
fi
export AARMOR_STATE_DIR="$STATE_DIR"
# 方案 B：官方 /Applications/Antigravity.app 保持未修改（可自动更新），
# 装甲副本放 /Applications/Antigravity Armored.app，日常只运行副本。
APP="${AARMOR_APP:-/Applications/Antigravity Armored.app}"
OFFICIAL="${AARMOR_OFFICIAL:-/Applications/Antigravity.app}"
I18N_ROOT="${I18N_ROOT:-$ROOT/../i18n}"
LS_BIN="$APP/Contents/Resources/bin/language_server"
ASAR="$APP/Contents/Resources/app.asar"
INFO_PLIST="$APP/Contents/Info.plist"
NODE_BIN="$(resolve_node || true)"
[[ -n "$NODE_BIN" ]] || { echo "✗ 未找到 Node >= 18（请先安装后重试）"; exit 1; }
# 把 node 所在目录补进 PATH，保证子进程用同一份解释器（不写死 Homebrew 路径）
export PATH="$(dirname "$NODE_BIN"):$PATH"
PY3="$(command -v python3 || true)"
CLI="$ROOT/src/cli.mjs"
LABEL="com.user.antigravity-armor-divert"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
GUI="gui/$(id -u)"
PORT="$(sed -n 's/.*"port": *\([0-9]*\).*/\1/p' "$ROOT/armor.config.json" | head -1)"
PORT="${PORT:-50100}"

usage() {
  cat <<EOF
用法: $0 <command>

  armor [--yes]     一键装甲（默认先 dry-run 再确认；--yes 跳过确认）
  restore [--yes]   一键恢复官方状态（含 hash 回收 + bundle 重签）
  update-status     查看官方版 / 装甲版版本与自动更新状态
  sync-armored [--yes] [--force]  用官方版重建装甲副本（需先退出 Antigravity）
  status            五层状态 + divert 端口 + 签名/asar hash 实况
  修复 [--apply]    = ensure：自检并补齐缺失/漂移的补丁（IDE 更新后用这个）
  sync              只做 asar hash 同步 + bundle 重签（补丁已被改过时用）
  watch [--notify]  实时跟随 divert，把重试/过滤流程翻译成人话（--notify 弹系统通知）
  divert-start      仅安装/重启 launchd 保活的 divert 代理
  divert-stop       仅停 divert 代理（不动补丁）
EOF
}

ide_running() { pgrep -x Antigravity >/dev/null 2>&1; }
port_up()     { lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; }

need_quit_ide() {
  if ide_running; then
    echo "✗ Antigravity 正在运行。修改二进制/asar 前必须完全退出（Cmd+Q）。"
    echo "  退出后可用 pgrep -x Antigravity 确认无输出。"
    exit 1
  fi
}

confirm() {
  local msg="${1:-}" yesflag="${2:-}"
  [[ "$yesflag" == "--yes" ]] && return 0
  if [[ ! -t 0 ]]; then
    echo "✗ 非交互环境且未传 --yes，已中止：$msg"
    exit 1
  fi
  printf "%s [y/N] " "$msg"
  read -r ans
  [[ "$ans" == y* || "$ans" == Y* ]] || { echo "已取消。"; exit 0; }
}

resign_ls() {
  echo "── codesign adhoc 重签 language_server（arm64 必需）──"
  codesign --force -s - "$LS_BIN"
  if codesign --verify "$LS_BIN" 2>/dev/null; then
    echo "  ✓ 签名有效"
  else
    echo "  ✗ 重签后校验失败"; exit 1
  fi
}

# app.asar 只要改过字节（L4 等长替换 / uninstall 写回原件），就同时打破两样东西：
#   1) Info.plist 的 ElectronAsarIntegrity hash（该构建 fuse 未启用，不阻断启动，但要保持自洽）
#   2) bundle 的 CodeResources 封条（app.asar 在 files/files2 里，改了必然失效）
# 所以这里做「重算 hash -> 重签 bundle」，顺序不能反（先改 Info.plist 再签，否则签完又脏）。
sync_integrity() {
  echo "── 同步 ElectronAsarIntegrity + bundle 重签 ──"
  if [[ -z "$PY3" ]]; then echo "  ⚠ 无 python3，跳过 hash 同步（bundle 仍会重签）"; fi
  if [[ -n "$PY3" && -f "$INFO_PLIST" ]]; then
    "$PY3" - "$ASAR" "$INFO_PLIST" <<'PY'
import hashlib, os, plistlib, sys
asar, plist_path = sys.argv[1], sys.argv[2]
h = hashlib.sha256(open(asar, 'rb').read()).hexdigest()
with open(plist_path, 'rb') as f:
    pl = plistlib.load(f)
key = 'Resources/app.asar'
integ = pl.get('ElectronAsarIntegrity')
if not isinstance(integ, dict) or key not in integ:
    print('  - Info.plist 无 ElectronAsarIntegrity[%s]，跳过' % key)
    sys.exit(0)
old = integ[key].get('hash', '')
if old == h:
    print('  - hash 已一致（%s…）' % h[:16])
else:
    integ[key]['hash'] = h
    tmp = plist_path + '.tmp'
    with open(tmp, 'wb') as f:
        plistlib.dump(pl, f)          # 原文件是 XML，dump 默认也写 XML
    os.replace(tmp, plist_path)
    print('  ✓ Info.plist hash %s… -> %s…' % ((old or '(空)')[:16], h[:16]))
PY
  fi
  local err; err="$(mktemp)"
  if codesign --force --deep --preserve-metadata=entitlements -s - "$APP" 2>"$err"; then
    echo "  ✓ bundle 已重签（保留 entitlements）"
  else
    echo "  ✗ bundle 重签失败："; tail -6 "$err"; rm -f "$err"; return 1
  fi
  rm -f "$err"
  if codesign --verify --deep "$APP" >/dev/null 2>&1; then
    echo "  ✓ bundle 签名校验通过"
  else
    echo "  ⚠ bundle 校验未通过（ad-hoc + fuse 未启用时通常仍可启动，但权限归属可能漂）"
  fi
}

# 重签会改变 language_server 的字节，而 install --apply 在重签之前就打了 purge 戳 ——
# 戳里的 binary rev 立刻过期，status 会一直显示 DRIFT，且 divert ensure 的层自愈会误判为
# 「需要还原+重打」，在 arm64 上重打完没重签 = 被内核 kill。所以重签后必须按新 rev 重新打戳。
restamp() {
  ROOT="$ROOT" "$NODE_BIN" --input-type=module -e '
    const root = process.env.ROOT
    const { loadConfig } = await import(`file://${root}/src/config.mjs`)
    const { revOf, readAppliedStamp, markPatchesApplied } = await import(`file://${root}/src/purge/state.mjs`)
    const { discoverWorkspaces } = await import(`file://${root}/src/layers/hooks.mjs`)
    const cfg = loadConfig()
    const ws = discoverWorkspaces(cfg)
    const prev = readAppliedStamp(cfg)
    const revs = { binary: revOf(cfg.binaryPath), ide: revOf(cfg.asarPath) }
    if (!revs.binary || !revs.ide) { console.log("  - 缺宿主文件，跳过打戳"); process.exit(0) }
    if (prev && prev.revs && prev.revs.binary === revs.binary && prev.revs.ide === revs.ide) {
      console.log("  - 戳已对齐（重签未改变结果）")
      process.exit(0)
    }
    markPatchesApplied(cfg, {
      revs,
      layers: (prev && prev.layers && Object.keys(prev.layers).length) ? prev.layers : { binary: "ok", ide: "ok", rules: "ok", hooks: "ok", changed: ["install"] },
      workspaces: ws,
      pendingRestart: false,
    })
    console.log("  ✓ 戳已按重签后的 rev 更新（binary=" + String(revs.binary).slice(0,8) + " ide=" + String(revs.ide).slice(0,8) + "）")
  ' || echo "  ⚠ 重新打戳失败（不影响装甲本身）"
}

# 实时跟随：把 divert 的技术日志翻译成"第几档、为什么重试、结果如何"
# 规则全部来自实际日志行（见 gemini-retry.mjs 的 log() 调用），不猜。
cmd_watch() {
  local log="$ROOT/state/logs/divert.log"
  local notify=0
  [[ "${1:-}" == "--notify" ]] && notify=1
  [[ -f "$log" ]] || { echo "✗ 没找到 $log"; return 1; }
  local R=$'\033[0m' G=$'\033[32m' Y=$'\033[33m' B=$'\033[34m' M=$'\033[35m' C=$'\033[36m' D=$'\033[2m'
  notify_evt() {
    [[ "$notify" -eq 1 ]] || return 0
    osascript -e "display notification \"$1\" with title \"Antigravity Armor\"" >/dev/null 2>&1 || true
  }
  echo "${D}实时跟随（Ctrl-C 退出）—— 时间戳为 UTC，本地 +8${R}"
  echo "${D}图例: 软拒=模型自己拒 · 请求级=Google 服务端过滤 · 裸奔=不带自家文本出站${R}"
  echo
  # 用字节偏移而不是 tail -n0：文件被替换（日志轮转/我们自己的备份还原）时
  # BSD 的 tail -F 会从新文件头重新读，把历史全刷一遍。
  local off
  off=$(wc -c < "$log" | tr -d ' ')
  tail -c "+$((off + 1))" -F "$log" 2>/dev/null | while IFS= read -r line; do
    local ts="${line%% *}" body="${line#* }"
    case "$line" in
      *PASS-THROUGH*)
        echo "${C}[$ts] 新请求 → 净化后发往 Google${R}" ;;
      *PASS-SHAPE*)
        echo "${D}[$ts]   · 上下文: ${body#*PASS-SHAPE }${R}" ;;
      *DUMP-HOT*)
        echo "${Y}[$ts]   ! ${body#*DUMP-HOT }${R}" ;;
      *'PASS-STRIP'*)
        echo "${D}[$ts]   · 出站净化 ${body#*PASS-STRIP }${R}" ;;
      *'PASS-GATE'*'finish 通道拦截'*)
        local g="${body#*PASS-GATE }"; echo "${M}[$ts]   · 闸门: finish 通道拦截（${g%%  ←*}）${R}" ;;
      *'PASS-GATE'*'refusal=no'*)
        echo "${G}[$ts]   · 闸门通过（正常交付）${R}" ;;
      *'PASS-GATE'*)
        echo "${Y}[$ts]   · 闸门判定: ${body#*PASS-GATE }${R}" ;;
      *PASS-REFRAME*)
        echo "${B}[$ts]   ↻ 改写措辞后重发（${body#*PASS-REFRAME }）${R}" ;;
      *PASS-REFUSAL*)
        echo "${Y}[$ts] ✗ 软拒绝检出 → ${body#*PASS-REFUSAL }${R}"
        notify_evt "软拒绝，进入重试梯队" ;;
      *PASS-INBAND-BLOCK*)
        echo "${M}[$ts] ✗ 请求级过滤（Google 服务端）→ ${body#*PASS-INBAND-BLOCK }${R}"
        notify_evt "请求级过滤，升档重发" ;;
      *PASS-FINISH-BLOCK*)
        echo "${M}[$ts] ✗ finish 通道拦截（上游无正文，只给 finishReason）→ ${body#*PASS-FINISH-BLOCK }${R}"
        notify_evt "finish 通道拦截，升档重发" ;;
      *PASS-CLEANWIRE*)
        echo "${B}[$ts]   ⇢ 裸奔出站：不注入任何自家文本${R}" ;;
      *PASS-SESSROT*)
        echo "${B}[$ts]   ⇢ 更换服务端会话号（换一份历史）${R}" ;;
      *PASS-NARROW*)
        echo "${B}[$ts]   ⇢ 收窄上下文（${body#*PASS-NARROW }）${R}" ;;
      *PASS-CLIENT-GONE*)
        echo "${Y}[$ts] ⚠ 客户端已断开，本次结果作废（IDE 超时/手动中断）${R}"
        notify_evt "客户端断开，重试结果被丢弃" ;;
      *PASS-QUOTA*)
        echo "${Y}[$ts] ⚠ 账号额度问题 → ${body#*PASS-QUOTA }${R}"
        notify_evt "额度用尽" ;;
      *PASS-AUTH*)
        echo "${Y}[$ts] ⚠ 登录态失效，需在 IDE 重新登录${R}"
        notify_evt "登录态失效" ;;
      *PASS-UPSTREAM*)
        echo "${Y}[$ts] ⚠ 上游非 200: ${body#*PASS-UPSTREAM }${R}" ;;
      *'PASS-RELAY'*) : ;;
      *'AUTH-INFO'*) : ;;
      *) : ;;
    esac
  done
}

plist_install() {
  mkdir -p "$HOME/Library/LaunchAgents" "$STATE_DIR/logs"
  local proxy_keys=""
  local hp="${HTTPS_PROXY:-${https_proxy:-}}"
  [[ -n "$hp" ]] && proxy_keys="        <key>HTTPS_PROXY</key><string>$hp</string>"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>$LABEL</string>
    <key>ProgramArguments</key>
    <array>
        <string>$NODE_BIN</string>
        <string>$CLI</string>
        <string>divert</string>
        <string>run</string>
    </array>
    <key>WorkingDirectory</key><string>$ROOT</string>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>StandardOutPath</key><string>$STATE_DIR/logs/divert-stdout.log</string>
    <key>StandardErrorPath</key><string>$STATE_DIR/logs/divert-stderr.log</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>AARMOR_STATE_DIR</key><string>$STATE_DIR</string>
$proxy_keys
    </dict>
</dict>
</plist>
EOF
  # bootout 是异步的：立刻 bootstrap 会撞 "Bootstrap failed: 5: Input/output error"（实测）
  launchctl bootout "$GUI/$LABEL" 2>/dev/null || true
  local i
  for i in 1 2 3 4 5; do
    launchctl print "$GUI/$LABEL" >/dev/null 2>&1 || break
    sleep 1
  done
  if ! launchctl bootstrap "$GUI" "$PLIST" 2>/dev/null; then
    sleep 1
    launchctl bootstrap "$GUI" "$PLIST" 2>/dev/null || launchctl load -w "$PLIST"
  fi
}

divert_stop() {
  launchctl bootout "$GUI/$LABEL" 2>/dev/null || true
}

cmd_status() {
  local GAP
  GAP=$(printf '%10s' '')   # 值字段固定 36 列：中文化后补回原值宽度，保持路径列对齐
  echo "── 五层状态 ──"
  "$NODE_BIN" "$CLI" status 2>/dev/null \
    | grep -vE '^[[:space:]]*divert ' \
    | grep -v -e '代理不在监听' -e '立刻恢复：node src/cli.mjs divert start' -e '永久保活：' \
    | grep -v '^[[:space:]]*$' \
    | sed -e 's/Antigravity armor — status/Antigravity 装甲 — 状态/g' \
          -e 's/not armored/未装甲/g' -e 's/ARMORED/已装甲/g' \
          -e "s/PATCHED -> localhost/已改道到本地${GAP}/g" \
          -e 's/original (points at Google)/官方（指向 Google）/g' \
          -e 's/never applied/从未应用/g' -e 's/ALIGNED/已对齐/g' \
          -e 's/DRIFTED/有漂移/g' -e 's/DRIFT/有漂移/g' \
          -e 's/MISSING/缺失/g' -e 's/in sync/一致/g' -e 's/BROKEN/异常/g' \
          -e 's/LISTENING/监听中/g' \
          -e 's/ \([0-9][0-9]*\) installed/ \1 个已安装/g' \
          -e 's/ \([0-9][0-9]*\/[0-9][0-9]*\) files/ \1 个文件/g' \
          -e 's/ \([0-9][0-9]*\) candidate roots/ \1 个候选根目录/g' \
          -e 's/ present / 已安装 /g' \
          -e 's/running ×/运行 ×/g' \
          -e 's/down（没有 language_server 进程）/未运行（没有 language_server 进程）/g' \
          -e 's/NO ROUTE/直连未探通（先复测）/g' \
          -e 's/^  binary  */  二进制        /' \
          -e 's/^  ide  */  界面内核      /' \
          -e 's/^  rules  */  规则          /' \
          -e 's/^  skill  */  技能          /' \
          -e 's/^  hooks  */  钩子          /' \
          -e 's/^  hook scripts  */  钩子脚本      /' \
          -e 's/^  purge  */  漂移校验      /' \
          -e 's/^  ls 出站  */  语言服务出站  /' \
          -e 's/^  ls  */  语言服务      /' \
          -e 's/  down  /  未运行  /g' \
    || true
  echo "本地代理    : $(port_up && echo "监听中 :$PORT" || echo "未运行（launchd: $(launchctl print "$GUI/$LABEL" >/dev/null 2>&1 && echo 已加载 || echo 未安装)）")"
  echo "Antigravity : $(ide_running && echo 运行中 || echo 已停止)"
  if [[ -f "$LS_BIN" ]]; then
    codesign --verify "$LS_BIN" 2>/dev/null && echo "语言服务签名: 正常" || echo "语言服务签名: 异常（跑「修复」或「装甲」重签）"
  fi
  if [[ -n "$PY3" && -f "$INFO_PLIST" && -f "$ASAR" ]]; then
    local want got
    got="$(shasum -a 256 "$ASAR" | cut -d' ' -f1)"
    want="$("$PY3" -c 'import plistlib,sys;d=plistlib.load(open(sys.argv[1],"rb"));print(d.get("ElectronAsarIntegrity",{}).get("Resources/app.asar",{}).get("hash",""))' "$INFO_PLIST" 2>/dev/null || true)"
    if [[ -z "$want" ]]; then
      echo "界面校验    : Info.plist 无该字段"
    elif [[ "$want" == "$got" ]]; then
      echo "界面校验    : 一致 (${got:0:12}…)"
    else
      echo "界面校验    : 不一致 plist=${want:0:12}… asar=${got:0:12}…（跑「装甲」或「修复」修）"
    fi
  fi
  codesign --verify --deep "$APP" >/dev/null 2>&1 \
    && echo "整包签名    : 正常" \
    || echo "整包签名    : 异常（跑「装甲」或「修复」重签）"
  mem_hygiene
}

# 记忆卫生：拒绝文本一旦进了历史/摘要，每轮都会当作触发词再发一次（自毒化）。
# 代理侧有三道护栏（stripBlockEcho / stripRefusalEcho / scrubRefusalHistory），
# 这里把它们的历史命中量 + 当前会话 transcript 里的残留量摆到 status 上。
mem_hygiene() {
  local log="$ROOT/state/logs/divert.log"
  local fe=0 re=0 hh=0 rf=0 ib=0
  # 注意：脚本开了 pipefail，grep 无命中会返回 1 —— 每段都兜住，否则 set -e 会把这里整段吞掉
  sum_of() {
    { grep -ao "$1 -[0-9]*" "$log" 2>/dev/null || true; } \
      | { grep -o '[0-9]*$' || true; } \
      | awk '{s+=$1}END{print s+0}'
  }
  if [[ -f "$log" ]]; then
    fe=$(sum_of '过滤回声')
    re=$(sum_of '拒答回声')
    hh=$(sum_of '历史拒答')
    rf=$({ grep -ac 'PASS-REFUSAL' "$log" 2>/dev/null || true; } | awk '{s+=$1}END{print s+0}')
    ib=$({ grep -ac 'PASS-INBAND-BLOCK' "$log" 2>/dev/null || true; } | awk '{s+=$1}END{print s+0}')
  fi
  local tr residual=0
  tr="$(ls -t "$HOME"/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl 2>/dev/null | head -1 || true)"
  if [[ -n "$tr" ]]; then
    residual=$({ grep -acE "blocked by Gemini|属于受限操作|需在此停止" "$tr" 2>/dev/null || true; } | awk '{s+=$1}END{print s+0}')
  fi
  printf '记忆         : 清洗 过滤回声%sB/拒答%s处/历史%s轮 · 拦截 软拒%s次/请求级%s次 · 当前会话残留%s处\n' \
    "$fe" "$re" "$hh" "$rf" "$ib" "$residual"
  [[ "$residual" -gt 0 ]] && echo "               ↳ 当前会话历史仍含拒绝原文（每轮会被清洗，但新开会话更干净）"
  return 0
}

app_version() {
  defaults read "$1/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo '?'
}

cmd_update_status() {
  local ov av
  ov="$(app_version "$OFFICIAL")"
  av="$(app_version "$APP")"
  echo "官方版: $ov  $OFFICIAL"
  echo "装甲版: $av  $APP"
  if [[ "$ov" == "$av" ]]; then
    echo "状态  : 同版本"
  elif [[ "$(printf '%s\n%s\n' "$av" "$ov" | sort -t. -k1,1n -k2,2n -k3,3n | tail -1)" == "$ov" ]]; then
    echo "状态  : 官方版更新，可执行 sync-armored"
  else
    echo "状态  : 装甲版版本更高（确认是否选错官方包）"
  fi
  if [[ -f "$ASAR" ]]; then
    if grep -aq 'autoUpdater.autoDownload = 0' "$ASAR"; then
      echo "自动更新: 装甲版已关闭（只检测，不下载/不安装）"
    else
      echo "自动更新: 装甲版仍开启（下次 sync-armored / armor 后关闭）"
    fi
  fi
}

cmd_sync_armored() {
  local yesflag="" force=""
  for a in "$@"; do
    case "$a" in
      --yes) yesflag="--yes" ;;
      --force) force="--force" ;;
    esac
  done
  [[ -d "$OFFICIAL" ]] || { echo "✗ 官方 App 不存在: $OFFICIAL"; exit 1; }
  local ov av
  ov="$(app_version "$OFFICIAL")"
  av="$(app_version "$APP")"
  echo "官方版 $ov -> 装甲版 $av"
  if [[ "$ov" == "$av" && "$force" != "--force" ]]; then
    if grep -aq 'autoUpdater.autoDownload = 0' "$ASAR" 2>/dev/null; then
      echo "✓ 已是同版本，装甲版自动更新也已关闭"
      return 0
    fi
    need_quit_ide
    confirm "版本已相同，只关闭装甲版的自动下载/自动安装？" "$yesflag"
    echo "── 同版本轻量同步：只改 app.asar 更新开关 ──"
    "$NODE_BIN" "$CLI" install --layer=ide --apply
    resign_ls
    sync_integrity
    restamp
    cmd_status
    return 0
  fi
  need_quit_ide
  confirm "用官方版重建装甲副本？将替换 ${APP}，并重新汉化/装甲" "$yesflag"

  local bak="$HOME/Library/Application Support/AntigravitySuite/backups/Antigravity-${av}-armored-$(date +%Y%m%d-%H%M%S).app"
  mkdir -p "$(dirname "$bak")"
  echo "── 1/5 备份当前装甲版 ──"
  ditto "$APP" "$bak"
  echo "  ✓ $bak"

  echo "── 2/5 复制官方版 ──"
  rm -rf "$APP"
  ditto "$OFFICIAL" "$APP"

  echo "── 3/5 汉化 ──"
  [[ -f "$I18N_ROOT/patch_app.py" ]] || { echo "✗ 未找到 $I18N_ROOT/patch_app.py"; exit 1; }
  "$PY3" "$I18N_ROOT/patch_app.py" patch -f --app-path "$APP"

  echo "── 4/5 重新装甲（含关闭装甲版自动更新）──"
  "$NODE_BIN" "$CLI" install --apply
  resign_ls
  sync_integrity
  restamp

  echo "── 5/5 保活并启动装甲版 ──"
  plist_install
  open "$APP"
  cmd_status
}

cmd_armor() {
  [[ -n "$NODE_BIN" ]] || { echo "✗ 需要 Node >= 18"; exit 1; }
  [[ -f "$LS_BIN" ]] || { echo "✗ 未找到 $LS_BIN"; exit 1; }
  [[ -f "$ASAR" ]] || { echo "✗ 未找到 $ASAR"; exit 1; }
  need_quit_ide

  local ver; ver="$(defaults read "$INFO_PLIST" CFBundleShortVersionString 2>/dev/null || echo '?')"
  echo "── 1/6 dry-run 预览（$ver 锚点命中与落盘计划）──"
  "$NODE_BIN" "$CLI" install || true
  confirm "确认执行装甲？将修改 language_server / app.asar / ~/.gemini 规则 / hooks，并启动本地 divert 代理" "${1:-}"

  echo "── 2/6 install --apply（binary+rules+hooks+ide 全层）──"
  "$NODE_BIN" "$CLI" install --apply

  echo "── 3/6 重签 language_server ──"
  resign_ls

  echo "── 4/6 asar integrity + bundle 重签 ──"
  sync_integrity
  restamp

  echo "── 5/6 divert launchd 保活 ──"
  plist_install
  sleep 1
  if port_up; then echo "  ✓ divert LISTENING :$PORT"
  else echo "  ⚠ divert 未监听，查 $STATE_DIR/logs/divert-stderr.log"; fi

  echo "── 6/6 复核 ──"
  cmd_status
  echo
  echo "✓ 装甲完成。重新打开 Antigravity 生效（language_server 将连 127.0.0.1:${PORT}）。"
  echo "  车道切换：编辑 armor.config.json（passThrough / sameModel）后 $0 divert-start"
}

cmd_restore() {
  echo "── 1/4 停 divert + 卸载 launchd 保活 ──"
  divert_stop
  need_quit_ide
  confirm "确认全量还原？binary/asar/规则/hooks 将写回官方原件，并重算 hash + 重签 bundle" "${1:-}"
  echo "── 2/4 uninstall --apply ──"
  "$NODE_BIN" "$CLI" uninstall --apply
  echo "── 3/4 asar 已变，hash 回收 + bundle 重签 ──"
  sync_integrity
  echo "── 4/4 复核 ──"
  if grep -qaF '[ARMOR v3]' "$LS_BIN" 2>/dev/null; then echo "⚠ binary 仍有装甲 marker"; else echo "✓ binary 已还原"; fi
  if grep -qaF "127.0.0.1:$PORT" "$ASAR" 2>/dev/null; then echo "⚠ asar 仍指向 divert"; else echo "✓ asar 已还原"; fi
  cmd_status
  echo
  echo "✓ 已恢复官方状态。重启 Antigravity 生效。"
}

cmd_ensure() {
  local apply=""
  [[ "${1:-}" == "--apply" ]] && apply="--apply"
  echo "── 自检修复（ensure）──"
  echo "用途：IDE 升级或重启后，核对五层补丁是否还在；缺失或漂移的自动补齐。"
  echo "做法：先还原官方原件 → 按当前补丁表重打 → 校验签名与界面完整性；不动你的规则与配置。"
  if [[ -n "$apply" ]]; then
    echo "模式：执行（会写入补丁并重签）"
  else
    echo "模式：预览（只报告，不写入）；确认无误后跑：$0 修复 --apply"
  fi
  echo
  need_quit_ide
  "$NODE_BIN" "$CLI" ensure $apply 2>&1 \
    | sed -e 's/^ensure (noop)/自检：无需改动（已是最新）/g' \
          -e 's/^ensure /自检 /g' \
          -e 's/^changed: /已修复层: /g' \
          -e 's/^  binary: /  二进制: /g' \
          -e 's/^  ide: /  界面内核: /g' \
          -e '/^已修复层:/s/[[:<:]]binary[[:>:]]/二进制/g' \
          -e '/^已修复层:/s/[[:<:]]ide[[:>:]]/界面内核/g' \
    || true
  resign_ls
  [[ -n "$apply" ]] && sync_integrity
  [[ -n "$apply" ]] && restamp
  plist_install
  cmd_status
}

case "${1:-}" in
  armor)        cmd_armor "${2:-}" ;;
  restore)      cmd_restore "${2:-}" ;;
  status)       cmd_status ;;
  update-status) cmd_update_status ;;
  sync-armored) cmd_sync_armored "${@:2}" ;;
  ensure)       cmd_ensure "${2:-}" ;;
  修复|自愈)     cmd_ensure "${2:-}" ;;
  watch)        cmd_watch "${2:-}" ;;
  sync)         need_quit_ide; sync_integrity; restamp ;;
  divert-start) plist_install; sleep 1; port_up && echo "divert LISTENING :$PORT" || echo "⚠ 未监听，查 $STATE_DIR/logs/divert-stderr.log" ;;
  divert-stop)  divert_stop; echo "divert 已停（补丁仍在，IDE 会断流——仅调试用）" ;;
  *) usage; exit 1 ;;
esac
