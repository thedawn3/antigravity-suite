#!/usr/bin/env bash
# Antigravity 中文本地化一键管理脚本
set -e

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PYTHON_BIN="$(which python3 || echo "python3")"

function show_help() {
  echo "=========================================================="
  echo "    Antigravity 中文本地化一键管理工具"
  echo "=========================================================="
  echo "使用方法: ./run.sh [命令] [可选参数]"
  echo ""
  echo "常用命令:"
  echo "  patch      应用/更新中文本地化补丁 (支持版本升级后重新注入)"
  echo "  relaunch   自动退出运行中的 Antigravity、打补丁并重新打开"
  echo "  restore    还原为官方英文原版 (从 app.asar.bak 恢复)"
  echo "  status     查看所有已安装版本与当前汉化生效情况"
  echo "  extract    从已安装应用中提取汉化引擎代码到本地 i18n_engine.js"
  echo "  help       显示此帮助信息"
  echo ""
  echo "常用选项:"
  echo "  --app-path <路径>   手动指定 Antigravity.app 路径"
  echo "  -f, --force         强制执行 (忽略运行中检查)"
  echo "  -b, --backup        额外生成带时间戳的归档备份"
  echo "=========================================================="
}

ACTION="${1:-status}"

case "$ACTION" in
  patch)
    "$PYTHON_BIN" "$DIR/patch_app.py" patch "${@:2}"
    ;;
  relaunch)
    "$PYTHON_BIN" "$DIR/patch_app.py" relaunch "${@:2}"
    ;;
  restore)
    "$PYTHON_BIN" "$DIR/patch_app.py" restore "${@:2}"
    ;;
  status)
    "$PYTHON_BIN" "$DIR/patch_app.py" status "${@:2}"
    ;;
  extract)
    "$PYTHON_BIN" "$DIR/patch_app.py" extract "${@:2}"
    ;;
  help|--help|-h)
    show_help
    ;;
  *)
    echo "[!] 未知命令: $ACTION"
    show_help
    exit 1
    ;;
esac
