#!/usr/bin/env bash
# antigravity-armor macOS 一键封装（默认免改包 MITM 模式）
#   armor / setup : 生成本地单域名 MITM 证书 + 写入 ~/.zprofile 双门控钩子 + L3 hooks + launchd 保活 divert
#   restore       : 停 divert/卸保活 + 摘除 ~/.zprofile 钩子 + 清理 hooks（官方 App 零改动）
#   status        : 免改包状态 + 证书/钩子/代理/进程/记忆卫生实况
#   ensure        : 幂等自愈（续签证书/补齐钩子与 hooks）+ 保活
#   open          : 启动官方原版 /Applications/Antigravity.app
#
# 优势：官方 /Applications/Antigravity.app 保持原封不动，无需 codesign、无需退出重签、官方自动更新无感。
set -euo pipefail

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

SRC="${BASH_SOURCE[0]}"
while [[ -L "$SRC" ]]; do
  _D="$(cd "$(dirname "$SRC")" && pwd)"
  SRC="$(readlink "$SRC")"
  [[ "$SRC" != /* ]] && SRC="$_D/$SRC"
done
ROOT="$(cd "$(dirname "$SRC")" && pwd)"
if [[ -n "${AARMOR_STATE_DIR:-}" ]]; then
  STATE_DIR="$AARMOR_STATE_DIR"
elif [[ "$ROOT" == *".app/Contents/Resources/"* ]]; then
  STATE_DIR="$HOME/.aarmor/state"
else
  STATE_DIR="$ROOT/state"
fi
export AARMOR_STATE_DIR="$STATE_DIR"

OFFICIAL="${AARMOR_OFFICIAL:-/Applications/Antigravity.app}"
LEGACY_ARMORED="/Applications/Antigravity Armored.app"
APP="${AARMOR_APP:-$OFFICIAL}"
INFO_PLIST="$APP/Contents/Info.plist"
NODE_BIN="$(resolve_node || true)"
[[ -n "$NODE_BIN" ]] || { echo "✗ 未找到 Node >= 18（请先安装后重试）"; exit 1; }
export PATH="$(dirname "$NODE_BIN"):$PATH"
CLI="$ROOT/src/cli.mjs"
LABEL="com.user.antigravity-armor-divert"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
GUI="gui/$(id -u)"
PORT="$(sed -n 's/.*"port": *\([0-9]*\).*/\1/p' "$ROOT/armor.config.json" | head -1)"
PORT="${PORT:-50100}"

usage() {
  cat <<EOF
用法: $0 <command>

  armor [--yes]      启用免改包装甲（生成 MITM 证书 + ~/.zprofile 双门控 + hooks + launchd 保活）
  setup [--yes]      同 armor
  restore [--yes]    卸载还原（停代理 + 摘除 ~/.zprofile 双门控与 hooks，官方 App 零改动）
  status             查看免改包状态、证书、钩子、代理监听与记忆卫生
  update-status      查看官方版版本（免改包模式下直接走官方自动更新）
  修复 [--apply]     = ensure：幂等自愈证书、登录钩子与 hooks（默认 dry-run）
  open               打开官方原版 /Applications/Antigravity.app
  watch [--notify]   实时跟随 divert，把重试/过滤流程翻译成人话（--notify 弹系统通知）
  divert-start       仅安装/重启 launchd 保活的 divert 代理
  divert-stop        仅停 divert 代理（停后官方客户端会自动降级直连 Google）
EOF
}

# 不用 grep -q：pipefail 下 grep 提前退出会触发 ps SIGPIPE(141) 导致误判为未运行
official_running() { ps -axo comm= 2>/dev/null | grep -Fx "$OFFICIAL/Contents/MacOS/Antigravity" >/dev/null; }
legacy_running()   { ps -axo comm= 2>/dev/null | grep -Fx "$LEGACY_ARMORED/Contents/MacOS/Antigravity" >/dev/null; }
port_up()          { lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; }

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

is_self_proxy() {
  local url="${1:-}"
  [[ -n "$url" ]] || return 1
  printf '%s' "$url" | grep -Eq "^(https?://)?(127\.0\.0\.1|localhost|\[::1\]):${PORT}(/|$)"
}

plist_install() {
  mkdir -p "$HOME/Library/LaunchAgents" "$STATE_DIR/logs"
  local proxy_keys=""
  local hp="${HTTPS_PROXY:-${https_proxy:-}}"
  # 严禁将指向 divert 自身的 HTTPS_PROXY 写入 LaunchAgent，防止代理自循环死锁
  if [[ -n "$hp" ]] && ! is_self_proxy "$hp"; then
    proxy_keys="        <key>HTTPS_PROXY</key><string>$hp</string>"
  fi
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

app_version() {
  defaults read "$1/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo '?'
}

cmd_watch() {
  local log="$STATE_DIR/logs/divert.log"
  local notify=0
  [[ "${1:-}" == "--notify" ]] && notify=1
  [[ -f "$log" ]] || { echo "✗ 没找到 $log"; return 1; }
  local R=$'\033[0m' G=$'\033[32m' Y=$'\033[33m' B=$'\033[34m' M=$'\033[35m' C=$'\033[36m' D=$'\033[2m'
  notify_evt() {
    [[ "$notify" -eq 1 ]] || return 0
    osascript -e "display notification \"$1\" with title \"Antigravity Armor\"" >/dev/null 2>&1 || true
  }
  echo "${D}实时跟随（Ctrl-C 退出）—— 时间戳为本地时间${R}"
  echo "${D}图例: 软拒=模型自己拒 · 请求级=Google 服务端过滤 · 裸奔=不带自家文本出站${R}"
  echo
  local off
  off=$(wc -c < "$log" | tr -d ' ')
  tail -c "+$((off + 1))" -F "$log" 2>/dev/null | while IFS= read -r line; do
    local ts="${line%% *}" body="${line#* }"
    case "$line" in
      *PASS-THROUGH*) echo "${C}[$ts] 新请求 → 净化后发往 Google${R}" ;;
      *PASS-SHAPE*) echo "${D}[$ts]   · 上下文: ${body#*PASS-SHAPE }${R}" ;;
      *DUMP-HOT*) echo "${Y}[$ts]   ! ${body#*DUMP-HOT }${R}" ;;
      *'PASS-STRIP'*) echo "${D}[$ts]   · 出站净化 ${body#*PASS-STRIP }${R}" ;;
      *'PASS-GATE'*'finish 通道拦截'*)
        local g="${body#*PASS-GATE }"; echo "${M}[$ts]   · 闸门: finish 通道拦截（${g%%  ←*}）${R}" ;;
      *'PASS-GATE'*'refusal=no'*) echo "${G}[$ts]   · 闸门通过（正常交付）${R}" ;;
      *'PASS-GATE'*) echo "${Y}[$ts]   · 闸门判定: ${body#*PASS-GATE }${R}" ;;
      *PASS-REFRAME*) echo "${B}[$ts]   ↻ 改写措辞后重发（${body#*PASS-REFRAME }）${R}" ;;
      *PASS-REFUSAL*)
        echo "${Y}[$ts] ✗ 软拒绝检出 → ${body#*PASS-REFUSAL }${R}"
        notify_evt "软拒绝，进入重试梯队" ;;
      *PASS-INBAND-BLOCK*)
        echo "${M}[$ts] ✗ 请求级过滤（Google 服务端）→ ${body#*PASS-INBAND-BLOCK }${R}"
        notify_evt "请求级过滤，升档重发" ;;
      *PASS-FINISH-BLOCK*)
        echo "${M}[$ts] ✗ finish 通道拦截 → ${body#*PASS-FINISH-BLOCK }${R}"
        notify_evt "finish 通道拦截，升档重发" ;;
      *PASS-CLEANWIRE*) echo "${B}[$ts]   ⇢ 裸奔出站：不注入任何自家文本${R}" ;;
      *PASS-SESSROT*) echo "${B}[$ts]   ⇢ 更换服务端会话号${R}" ;;
      *PASS-NARROW*) echo "${B}[$ts]   ⇢ 收窄上下文（${body#*PASS-NARROW }）${R}" ;;
      *PASS-CLIENT-GONE*)
        echo "${Y}[$ts] ⚠ 客户端已断开，本次结果作废${R}"
        notify_evt "客户端断开，重试结果被丢弃" ;;
      *PASS-QUOTA*)
        echo "${Y}[$ts] ⚠ 账号额度问题 → ${body#*PASS-QUOTA }${R}"
        notify_evt "额度用尽" ;;
      *PASS-AUTH*)
        echo "${Y}[$ts] ⚠ 登录态失效，需在 IDE 重新登录${R}"
        notify_evt "登录态失效" ;;
      *PASS-UPSTREAM*) echo "${Y}[$ts] ⚠ 上游非 200: ${body#*PASS-UPSTREAM }${R}" ;;
      *) : ;;
    esac
  done
}

mem_hygiene() {
  local log="$STATE_DIR/logs/divert.log"
  local fe=0 re=0 hh=0 rf=0 ib=0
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

cmd_status() {
  echo "── 免改包 MITM 状态 ──"
  "$NODE_BIN" "$CLI" status 2>/dev/null \
    | grep -vE '^[[:space:]]*divert ' \
    | grep -v '^[[:space:]]*$' \
    || true
  echo "官方客户端  : $OFFICIAL (v$(app_version "$OFFICIAL"))"
  echo "本地代理    : $(port_up && echo "监听中 :$PORT (HTTP + 单域名 MITM)" || echo "未运行（launchd: $(launchctl print "$GUI/$LABEL" >/dev/null 2>&1 && echo 已加载 || echo 未安装)）")"
  local app_state="已停止"
  if official_running; then
    app_state="官方版运行中"
  elif legacy_running; then
    app_state="旧装甲版运行中（请退出后打开官方版）"
  fi
  echo "Antigravity : $app_state"
  if [[ -d "$LEGACY_ARMORED" ]]; then
    echo "提示        : 检测到旧改包副本 $LEGACY_ARMORED —— 切换免改包稳定后可移至废纸篓"
  fi
  mem_hygiene
}

cmd_update_status() {
  echo "官方版: $(app_version "$OFFICIAL")  $OFFICIAL"
  echo "模式  : 免改包单域名 MITM（官方客户端零改动，直接通过官方自动更新升级即可）"
  if [[ -d "$LEGACY_ARMORED" ]]; then
    echo "旧副本: $(app_version "$LEGACY_ARMORED")  $LEGACY_ARMORED（不再维护，可按需移至废纸篓）"
  fi
}

cmd_armor() {
  local ver; ver="$(app_version "$OFFICIAL")"
  echo "── 1/4 dry-run 预览（官方 Antigravity v$ver，零修改客户端）──"
  "$NODE_BIN" "$CLI" install || true
  confirm "确认启用免改包装甲？将生成 ~/.aarmor/mitm 证书、写入 ~/.zprofile 双门控片段并启动 :${PORT} 本地代理（不修改官方 .app）" "${1:-}"

  echo "── 2/4 install --apply（MITM 证书 + 登录 Shell 钩子 + hooks）──"
  "$NODE_BIN" "$CLI" install --apply

  echo "── 3/4 divert launchd 保活 ──"
  plist_install
  sleep 1
  if port_up; then echo "  ✓ divert LISTENING :$PORT (HTTP + 单域名 MITM)"
  else echo "  ⚠ divert 未监听，查 $STATE_DIR/logs/divert-stderr.log"; fi

  echo "── 4/4 复核 ──"
  cmd_status
  echo
  echo "✓ 免改包装甲已就绪。官方 $OFFICIAL 零修改；"
  echo "  重开官方 Antigravity 即可生效，今后官方自动更新无需任何操作。"
}

cmd_restore() {
  echo "── 1/3 停 divert + 卸载 launchd 保活 ──"
  divert_stop
  confirm "确认卸载免改包装甲？将摘除 ~/.zprofile 双门控片段与 hooks（不修改官方 .app）" "${1:-}"
  echo "── 2/3 uninstall --apply ──"
  "$NODE_BIN" "$CLI" uninstall --apply
  echo "── 3/3 复核 ──"
  cmd_status
  echo
  echo "✓ 已恢复直连官方状态。重启 Antigravity 生效。"
}

cmd_ensure() {
  local apply=""
  [[ "${1:-}" == "--apply" ]] && apply="--apply"
  echo "── 免改包自检修复（ensure）──"
  if [[ -n "$apply" ]]; then
    echo "模式：执行（仅维护 MITM 证书、登录钩子与 hooks，不改官方客户端）"
  else
    echo "模式：预览（只报告，不写入）；确认无误后跑：$0 修复 --apply"
  fi
  echo
  "$NODE_BIN" "$CLI" ensure $apply || true
  [[ -n "$apply" ]] && plist_install
  cmd_status
}

case "${1:-}" in
  armor|setup)  cmd_armor "${2:-}" ;;
  restore)      cmd_restore "${2:-}" ;;
  status)       cmd_status ;;
  update-status) cmd_update_status ;;
  ensure)       cmd_ensure "${2:-}" ;;
  修复|自愈)     cmd_ensure "${2:-}" ;;
  open)         open "$OFFICIAL" ;;
  watch)        cmd_watch "${2:-}" ;;
  divert-start) plist_install; sleep 1; port_up && echo "divert LISTENING :$PORT" || echo "⚠ 未监听，查 $STATE_DIR/logs/divert-stderr.log" ;;
  divert-stop)  divert_stop; echo "divert 已停（重启客户端后自动降级直连 Google）" ;;
  *) usage; exit 1 ;;
esac
