#!/usr/bin/env bash
# 把 armor 注册为全局命令（/usr/local/bin/armor）
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="/usr/local/bin/armor"

chmod +x "$DIR/armor" "$DIR/armor.command"

if [[ ! -d /usr/local/bin ]]; then
  echo "✗ /usr/local/bin 不存在，先执行：sudo mkdir -p /usr/local/bin"
  exit 1
fi

if [[ -w /usr/local/bin ]]; then
  ln -sf "$DIR/armor" "$TARGET"
else
  echo "需要管理员权限写入 /usr/local/bin，将提示输入密码："
  sudo ln -sf "$DIR/armor" "$TARGET"
fi

echo "✓ 已安装：armor -> $DIR/armor"
echo
echo "  前置条件：Node.js >= 20（node -v 检查）"
echo "  下一步：armor status     # 先看状态"
echo "          armor armor      # 执行装甲（含 dry-run 确认）"
echo
echo "  也可以直接双击本目录的 armor.command 用菜单操作。"
