#!/usr/bin/env bash
# 在 macOS 上预先打出 Windows 分发包（zip）。注意：本脚本**不编译**任何 Windows 二进制，
# 只是把 PowerShell 托盘 + 装甲 + i18n 资源打成一个目录，拷到 Windows 后双击 run-tray.cmd。
# 未在 Windows 实机验证过，仅保证目录结构与脚本语法。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/.." && pwd)"
ARMOR_SRC="${ARMOR_SRC:-$REPO_ROOT/armor}"
I18N_SRC="${I18N_SRC:-$REPO_ROOT/i18n}"
OUT="$HERE/build/windows-dist"
ZIP="$HERE/build/antigravity-suite-windows.zip"

rm -rf "$OUT" "$ZIP"
mkdir -p "$OUT/windows"

cp "$HERE/windows/run-tray.ps1" "$HERE/windows/run-tray.cmd" "$OUT/windows/" 2>/dev/null || cp "$HERE/windows/"* "$OUT/windows/"

if [[ -d "$ARMOR_SRC" ]]; then
  mkdir -p "$OUT/armor"
  cp -R "$ARMOR_SRC/src" "$ARMOR_SRC/assets" "$ARMOR_SRC/patches" "$OUT/armor/" 2>/dev/null || true
  cp "$ARMOR_SRC/package.json" "$OUT/armor/" 2>/dev/null || true
  echo "  ✓ armor 资源"
fi

if [[ -d "$I18N_SRC" ]]; then
  mkdir -p "$OUT/i18n"
  cp "$I18N_SRC"/*.py "$I18N_SRC"/*.js "$I18N_SRC"/*.json "$OUT/i18n/" 2>/dev/null || true
  echo "  ✓ i18n 资源"
fi

( cd "$HERE/build" && zip -qr "$(basename "$ZIP")" "$(basename "$OUT")" )
echo "✓ $ZIP"
echo "  Windows 上解压后：把 armor/i18n 路径写进环境变量（可选），双击 windows\\run-tray.cmd"
