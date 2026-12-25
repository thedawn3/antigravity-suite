#!/usr/bin/env bash
# antigravity-armor Linux 一键封装（默认免改包 MITM 模式）
#   apply           : 生成本地单域名 MITM 证书 + 写入 ~/.profile 双门控钩子 + hooks + systemd --user 保活 divert
#   ensure [--apply]: 幂等自愈（默认 dry-run；加 --apply 续签证书/补齐钩子与 hooks 并重启 divert）
#   restore         : 停 divert -> 摘除 ~/.profile 双门控钩子与 hooks（官方客户端零改动）
#   status          : 免改包状态 + systemd --user divert 实况
#   verify [--json] : 运行 armor 完整校验
set -euo pipefail

SRC="${BASH_SOURCE[0]}"
while [[ -L "$SRC" ]]; do
  _D="$(cd "$(dirname "$SRC")" && pwd)"
  SRC="$(readlink "$SRC")"
  [[ "$SRC" != /* ]] && SRC="$_D/$SRC"
done
ARMOR_DIR="$(cd "$(dirname "$SRC")" && pwd)"
ARMOR_CLI="$ARMOR_DIR/src/cli.mjs"
STATE_DIR="${AARMOR_STATE_DIR:-$ARMOR_DIR/state}"
export AARMOR_STATE_DIR="$STATE_DIR"

DIVERT_UNIT="${AARMOR_DIVERT_UNIT:-antigravity-armor-divert.service}"
UNIT_FILE="$HOME/.config/systemd/user/$DIVERT_UNIT"
NODE_BIN="$(command -v node || true)"
[[ -n "$NODE_BIN" ]] || { echo "✗ 未找到 node（需要 Node >= 20）" >&2; exit 1; }

port_from_config() {
  local p
  p="$(sed -n 's/.*"port": *\([0-9]*\).*/\1/p' "$ARMOR_DIR/armor.config.json" 2>/dev/null | head -n 1 || true)"
  printf '%s\n' "${p:-50100}"
}

is_self_proxy() {
  local url="${1:-}" port="${2:-50100}"
  [[ -n "$url" ]] || return 1
  printf '%s' "$url" | grep -Eq "^(https?://)?(127\.0\.0\.1|localhost|\[::1\]):${port}(/|$)"
}

ensure_divert_unit() {
  local port proxy_line=""
  port="$(port_from_config)"
  local hp="${HTTPS_PROXY:-${https_proxy:-}}"
  if [[ -n "$hp" ]] && ! is_self_proxy "$hp" "$port"; then
    proxy_line="Environment=HTTPS_PROXY=$hp"
  fi
  mkdir -p "$(dirname "$UNIT_FILE")" "$STATE_DIR/logs"
  cat > "$UNIT_FILE" <<UNIT
[Unit]
Description=Antigravity Armor Divert Local Proxy (Zero-Patch MITM)
After=network.target

[Service]
Type=simple
WorkingDirectory=$ARMOR_DIR
Environment=AARMOR_STATE_DIR=$STATE_DIR
$proxy_line
ExecStart=$NODE_BIN $ARMOR_CLI divert run
Restart=always
RestartSec=2
StandardOutput=append:$STATE_DIR/logs/divert-stdout.log
StandardError=append:$STATE_DIR/logs/divert-stderr.log

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
}

usage() {
  cat <<EOF
用法: $(basename "$0") <command> [args...]

  status           查看免改包状态与 systemd divert 服务状态
  verify [--json]  运行 armor 完整校验
  apply            启用免改包 MITM（证书 + ~/.profile 双门控 + hooks + 启 divert）
  ensure [--apply] 幂等自愈证书、登录钩子与 hooks（默认 dry-run，加 --apply 写入）
  restore          停 divert -> 摘除登录钩子与 hooks（官方客户端零改动）
  divert-start     安装并启动 systemd --user divert 代理
  divert-stop      停止 divert 代理
  divert-restart   重启 divert 代理
  divert-status    查看 divert 服务与监听端口状态
  watch            实时跟随 divert 代理日志
  lsnet            语言服务器出站与代理链路体检
EOF
}

cmd="${1:-status}"
shift || true

case "$cmd" in
  status)
    "$NODE_BIN" "$ARMOR_CLI" status
    echo "── systemd --user divert 服务 ──"
    systemctl --user status "$DIVERT_UNIT" --no-pager -l 2>&1 | head -n 12 || true
    ;;
  verify)
    exec "$NODE_BIN" "$ARMOR_CLI" verify "$@"
    ;;
  apply)
    "$NODE_BIN" "$ARMOR_CLI" install --apply
    ensure_divert_unit
    systemctl --user enable --now "$DIVERT_UNIT"
    echo "[✔] 免改包 MITM 装甲与 divert 代理已就绪，请重新打开官方 Antigravity。"
    ;;
  ensure)
    "$NODE_BIN" "$ARMOR_CLI" ensure "$@"
    if [[ " $* " == *" --apply "* ]]; then
      ensure_divert_unit
      systemctl --user restart "$DIVERT_UNIT"
    fi
    ;;
  restore)
    systemctl --user disable --now "$DIVERT_UNIT" 2>/dev/null || true
    "$NODE_BIN" "$ARMOR_CLI" uninstall --apply
    echo "[✔] 已卸载免改包钩子与 hooks（官方客户端零改动）。"
    ;;
  divert-start)
    ensure_divert_unit
    systemctl --user enable --now "$DIVERT_UNIT"
    ;;
  divert-stop)
    systemctl --user stop "$DIVERT_UNIT"
    ;;
  divert-restart)
    ensure_divert_unit
    systemctl --user restart "$DIVERT_UNIT"
    ;;
  divert-status)
    systemctl --user status "$DIVERT_UNIT" --no-pager -l || true
    PORT="$(port_from_config)"
    if command -v lsof >/dev/null 2>&1; then
      lsof -nP -iTCP:"$PORT" -sTCP:LISTEN || true
    elif command -v ss >/dev/null 2>&1; then
      ss -tlnp "sport = :$PORT" || true
    fi
    ;;
  watch)
    exec tail -F "$STATE_DIR/logs/divert.log"
    ;;
  lsnet)
    exec "$NODE_BIN" "$ARMOR_CLI" lsnet "$@"
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    echo "未知子命令: $cmd" >&2
    usage
    exit 2
    ;;
esac
