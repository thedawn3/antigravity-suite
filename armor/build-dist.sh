#!/usr/bin/env bash
# 打包 macOS / Windows 分发包
#   macOS : antigravity-armor-<ver>-macos.tar.gz   （含 armor 主脚本 + 双击菜单 + 安装器）
#   Windows: antigravity-armor-<ver>-windows.zip    （含 aarmor.cmd + 菜单 + 配置生成器）
# 两包都只含运行时文件；state/ test/ scripts/ 不入包。
# 说明：本项目是零依赖 Node 工程（engines: node>=20），不产单文件二进制 ——
#   divert 用 process.execPath + import.meta.url 自重启，SEA 打包后该路径不可用。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

VER="$(node -p "require('./package.json').version")"
NAME="antigravity-armor-$VER"
DIST="$ROOT/dist"
COMMON=(src assets patches docs package.json LICENSE README.md CHANGELOG.md)

rm -rf "$DIST"
mkdir -p "$DIST"

stage() {
  local out="$DIST/$1"
  mkdir -p "$out"
  for f in "${COMMON[@]}"; do
    [[ -e "$ROOT/$f" ]] || { echo "✗ 缺少 $f"; exit 1; }
    cp -R "$ROOT/$f" "$out/"
  done
  echo "$out"
}

echo "── macOS 包 ──"
MAC="$(stage "$NAME-macos")"
cp "$ROOT/armor.config.json" "$MAC/armor.config.json"
cp "$ROOT/armor-mac.sh" "$MAC/armor"
cp "$ROOT/packaging/macos/armor.command" "$MAC/armor.command"
cp "$ROOT/packaging/macos/install.sh" "$MAC/install.sh"
chmod +x "$MAC/armor" "$MAC/armor.command" "$MAC/install.sh"
tar -czf "$DIST/$NAME-macos.tar.gz" -C "$DIST" "$NAME-macos"
echo "  → dist/$NAME-macos.tar.gz  ($(du -h "$DIST/$NAME-macos.tar.gz" | cut -f1))"

echo "── Windows 包 ──"
WIN="$(stage "$NAME-windows")"
cp "$ROOT/packaging/armor.config.win.template.json" "$WIN/armor.config.template.json"
cp "$ROOT/packaging/windows/aarmor.cmd" "$WIN/aarmor.cmd"
cp "$ROOT/packaging/windows/armor-menu.cmd" "$WIN/armor-menu.cmd"
cp "$ROOT/packaging/windows/install.cmd" "$WIN/install.cmd"
cp "$ROOT/packaging/windows/setup-config.ps1" "$WIN/setup-config.ps1"
( cd "$DIST" && zip -qr "$NAME-windows.zip" "$NAME-windows" )
echo "  → dist/$NAME-windows.zip  ($(du -h "$DIST/$NAME-windows.zip" | cut -f1))"

echo
echo "✓ 打包完成："
ls -lh "$DIST"/*.tar.gz "$DIST"/*.zip | awk '{print "  " $9 "  " $5}'
echo
echo "macOS 安装：tar -xzf $NAME-macos.tar.gz && cd $NAME-macos && ./install.sh"
echo "Windows 安装：解压 $NAME-windows.zip 后双击 install.cmd"
