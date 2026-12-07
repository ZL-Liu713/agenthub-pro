#!/usr/bin/env bash
set -euo pipefail

LABEL="${AGENTHUB_LAUNCHD_LABEL:-com.agenthub-pro.server}"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR="$HOME/.agenthub-pro"
LOG_DIR="${DATA_DIR}/logs"
NODE_BIN="$(command -v node)"
NODE_DIR="$(dirname "${NODE_BIN}")"
PORT="${AGENTHUB_PORT:-4310}"
UID_NUM="$(id -u)"

mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"

if [[ "${1:-install}" == "uninstall" ]]; then
  launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
  rm -f "$PLIST"
  echo "[AgentHub_Pro] Uninstalled ${LABEL}"
  exit 0
fi

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${REPO_DIR}/packages/server/dist/index.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${REPO_DIR}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AGENTHUB_PORT</key>
    <string>${PORT}</string>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>PATH</key>
    <string>${NODE_DIR}:${HOME}/.local/bin:/Applications/Orca.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/stderr.log</string>
</dict>
</plist>
EOF

if launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
  launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
  for _ in 1 2 3 4 5; do
    if ! launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
      break
    fi
    sleep 0.3
  done
fi
OLD_PIDS="$(lsof -ti :"${PORT}" -sTCP:LISTEN 2>/dev/null || true)"
if [[ -n "${OLD_PIDS}" ]]; then
  kill -TERM ${OLD_PIDS} 2>/dev/null || true
  sleep 0.6
  OLD_PIDS="$(lsof -ti :"${PORT}" -sTCP:LISTEN 2>/dev/null || true)"
  if [[ -n "${OLD_PIDS}" ]]; then
    kill -KILL ${OLD_PIDS} 2>/dev/null || true
  fi
fi
if launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
  launchctl kickstart -k "gui/${UID_NUM}/${LABEL}"
else
  launchctl bootstrap "gui/${UID_NUM}" "$PLIST"
fi
echo "[AgentHub_Pro] Installed & started ${LABEL} on http://127.0.0.1:${PORT}"
