#!/usr/bin/env bash
# 双击运行：Antigravity Armor 控制台（macOS）
# 等价于在终端执行 ./armor <子命令>
cd "$(dirname "$0")" || exit 1

pause() { printf '\n按回车返回菜单…'; read -r _; }

while true; do
  clear
  cat <<'BANNER'
┌──────────────────────────────────────────────┐
│  Antigravity Armor  ·  macOS                 │
└──────────────────────────────────────────────┘
BANNER
  echo "  1) 查看状态（五层 + 端口 + 签名）"
  echo "  2) 装甲（先 dry-run 预览，再确认）"
  echo "  3) 恢复官方状态"
  echo "  4) ensure（IDE 更新后自愈重打）"
  echo "  5) 开关 divert 代理"
  echo "  0) 退出"
  echo
  printf "选择: "
  read -r c
  case "$c" in
    1) ./armor status; pause ;;
    2) ./armor armor; pause ;;
    3) ./armor restore; pause ;;
    4) ./armor ensure --apply; pause ;;
    5)
      printf "  s) 启动保活  t) 停止代理  [回车取消]: "
      read -r d
      case "$d" in
        s|S) ./armor divert-start; pause ;;
        t|T) ./armor divert-stop; pause ;;
        *) ;;
      esac
      ;;
    0|q|Q) exit 0 ;;
    *) ;;
  esac
done
