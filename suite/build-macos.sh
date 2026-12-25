#!/usr/bin/env bash
# 构建 Antigravity Suite（macOS 原生 app）
#
#   ./build-macos.sh                 仅编译（运行时默认发现同仓库 ../armor 与 ../capsule，也可用 ARMOR_ROOT/CAPSULE_ROOT 指定）
#   ./build-macos.sh --vendor        把装甲与 capsule 一起打进 App（可拷到别的机器用）
#   ./build-macos.sh --vendor --python /path/to/python3
#                                    额外捆绑 Python 解释器（解释器需可重定位，例如 python-build-standalone）
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/.." && pwd)"
SRC="$HERE/macos/Sources/ArmorSuite.swift"
OUT="$HERE/build"
APP="$OUT/Antigravity Suite.app"
BIN="$APP/Contents/MacOS/AntigravitySuite"
ARMOR_SRC="${ARMOR_SRC:-$REPO_ROOT/armor}"
CAPSULE_SRC="${CAPSULE_SRC:-$REPO_ROOT/capsule}"

VENDOR=0
PYSRC=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --vendor) VENDOR=1; shift ;;
    --python) PYSRC="$2"; shift 2 ;;
    *) echo "未知参数: $1"; exit 1 ;;
  esac
done

command -v swiftc >/dev/null || { echo "✗ 需要 swiftc（xcode-select --install）"; exit 1; }

if [[ -e "$APP" ]]; then
  /usr/bin/trash "$APP" 2>/dev/null || mv "$APP" "${APP}.old.$$"
fi
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

echo "── 编译 ──"
swiftc -O -swift-version 5 -framework Cocoa -framework UserNotifications \
  -o "$BIN" "$SRC"
echo "  ✓ $BIN"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Antigravity Suite</string>
  <key>CFBundleDisplayName</key><string>Antigravity Suite</string>
  <key>CFBundleIdentifier</key><string>com.user.antigravity-suite</string>
  <key>CFBundleExecutable</key><string>AntigravitySuite</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHumanReadableCopyright</key><string>Local tool</string>
</dict>
</plist>
PLIST

if [[ "$VENDOR" -eq 1 ]]; then
  echo "── 打包资源 ──"
  RES="$APP/Contents/Resources"
  if [[ -d "$ARMOR_SRC" ]]; then
    mkdir -p "$RES/armor"
    cp -R "$ARMOR_SRC/src" "$ARMOR_SRC/assets" "$ARMOR_SRC/patches" "$RES/armor/"
    cp "$ARMOR_SRC/armor-mac.sh" "$ARMOR_SRC/armor.config.json" "$ARMOR_SRC/package.json" "$RES/armor/"
    chmod +x "$RES/armor/armor-mac.sh"
    echo "  ✓ armor → Resources/armor"
  else
    echo "  ✗ 未找到 $ARMOR_SRC" >&2
    exit 1
  fi
  if [[ -d "$CAPSULE_SRC" ]]; then
    mkdir -p "$RES/capsule"
    cp "$CAPSULE_SRC/asar_tool.py" "$CAPSULE_SRC/app_bundle.py" "$CAPSULE_SRC/capsule_engine.js" "$CAPSULE_SRC/patch_capsule.py" "$RES/capsule/"
    echo "  ✓ capsule → Resources/capsule"
  fi
  if [[ -n "$PYSRC" ]]; then
    mkdir -p "$RES/python/bin"
    if [[ -d "$PYSRC" ]]; then
      cp -R "$PYSRC"/. "$RES/python/"
    else
      cp "$PYSRC" "$RES/python/bin/python3"
    fi
    chmod +x "$RES/python/bin/python3"
    echo "  ✓ python → Resources/python"
  fi
fi

codesign --force --deep -s - "$APP"

echo
echo "✓ 产物: $APP"
echo "  自检: \"$BIN\" --self-test"
echo "  启动: open -a \"$APP\""
