#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_BUNDLE="${HOME}/.agenthub-pro/AgentHubMenuBar.app"
BIN_PATH="${APP_BUNDLE}/Contents/MacOS/AgentHubMenuBar"
PLIST_LABEL="${AGENTHUB_LAUNCHD_LABEL:-com.agenthub-pro.menubar}"
SERVER_LABEL="${AGENTHUB_SERVER_LABEL:-com.agenthub-pro.server}"
PORT="${AGENTHUB_PORT:-4310}"
LAUNCH_PLIST="${HOME}/Library/LaunchAgents/${PLIST_LABEL}.plist"
LOG_DIR="${HOME}/.agenthub-pro/logs"

mkdir -p "${APP_BUNDLE}/Contents/MacOS" "${LOG_DIR}"

echo "[AgentHubMenuBar] Compiling native Swift binary..."
swiftc \
  -O \
  -swift-version 5 \
  -framework AppKit \
  -framework SwiftUI \
  -framework Combine \
  -framework Foundation \
  "${SCRIPT_DIR}/Sources/Models.swift" \
  "${SCRIPT_DIR}/Sources/HubStore.swift" \
  "${SCRIPT_DIR}/Sources/PopoverView.swift" \
  "${SCRIPT_DIR}/Sources/main.swift" \
  -o "${BIN_PATH}"

cp "${SCRIPT_DIR}/Info.plist" "${APP_BUNDLE}/Contents/Info.plist"
chmod +x "${BIN_PATH}"

# Ad-hoc codesign for clean local launch on Apple Silicon
codesign --force --deep --sign - "${APP_BUNDLE}" >/dev/null 2>&1 || true

echo "[AgentHubMenuBar] Built bundle: ${APP_BUNDLE}"
ls -lh "${BIN_PATH}"

if [[ "${1:-}" == "--install-launchd" ]]; then
  mkdir -p "${HOME}/Library/LaunchAgents"
  cat > "${LAUNCH_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BIN_PATH}</string>
  </array>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AGENTHUB_PORT</key>
    <string>${PORT}</string>
    <key>AGENTHUB_SERVER_LABEL</key>
    <string>${SERVER_LABEL}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/menubar-stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/menubar-stderr.log</string>
</dict>
</plist>
EOF

  UID_NUM="$(id -u)"
  launchctl bootout "gui/${UID_NUM}/${PLIST_LABEL}" 2>/dev/null || true
  pkill -x AgentHubMenuBar 2>/dev/null || true
  sleep 0.4
  launchctl bootstrap "gui/${UID_NUM}" "${LAUNCH_PLIST}"
  launchctl kickstart -k "gui/${UID_NUM}/${PLIST_LABEL}"
  echo "[AgentHubMenuBar] Installed & launched LaunchAgent: ${PLIST_LABEL}"
fi
