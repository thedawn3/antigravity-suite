#!/usr/bin/env bash
# 把 Antigravity Suite 注册为登录自启（LaunchAgent）
set -euo pipefail
HEREDIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP="${SUITE_APP:-/Applications/Antigravity Suite.app}"
[[ -x "$APP/Contents/MacOS/AntigravitySuite" ]] || APP="$HEREDIR/build/Antigravity Suite.app"
BIN="$APP/Contents/MacOS/AntigravitySuite"
LABEL="com.user.antigravity-suite"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

[[ -x "$BIN" ]] || { echo "✗ 先跑 ./build-macos.sh"; exit 1; }
mkdir -p "$HOME/Library/LaunchAgents"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$BIN</string></array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
sleep 1
launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null || launchctl load -w "$PLIST"
echo "✓ 已注册登录自启: ${LABEL}"
echo "  卸载: launchctl bootout gui/$(id -u)/${LABEL} && rm -f \"$PLIST\""
