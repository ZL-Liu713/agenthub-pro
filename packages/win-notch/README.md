# AgentHub Pro — Windows 11 Floating Notch (`win-notch`)

Zero-dependency native C# WPF floating status capsule & system tray companion for **Windows 11**, compiled directly with Windows' built-in .NET Framework 4.x `csc.exe` (no Electron, no .NET SDK required).

## Features

- **Ultra-slim 4-edge magnetic docking**: Drag freely to snap to **Top / Right / Bottom / Left** screen edge (left/right edges automatically morph into a `26px` vertical side-pill so browser tabs are never obscured). Also switchable via the footer `↑ → ↓ ←` buttons or tray menu.
- **Click to expand**: Real-time SSE (`/api/events`) + 8s fallback poll against local `http://127.0.0.1:4310`.
- **Action Inbox & Daily Digest**: Clickable semantic KPI cards, installed runtime status strip, one-click ack / dismiss / open folder / open terminal / copy resume command / copy digest Markdown.
- **Zero idle CPU & fullscreen auto-hide**: Pauses visibility during fullscreen apps/videos/presentations and uses static vector halos with cached tray icons (`0%` steady-state CPU).

## Quick Start (PowerShell)

```powershell
# Compile standalone single-file exe to packages/win-notch/dist/AgentHubNotch.exe
powershell -ExecutionPolicy Bypass -File .\packages\win-notch\build.ps1

# Start / stop / restart / check status
powershell -ExecutionPolicy Bypass -File .\packages\win-notch\win-notch.ps1 start
powershell -ExecutionPolicy Bypass -File .\packages\win-notch\win-notch.ps1 status
powershell -ExecutionPolicy Bypass -File .\packages\win-notch\win-notch.ps1 restart
powershell -ExecutionPolicy Bypass -File .\packages\win-notch\win-notch.ps1 stop

# Optional: enable / disable silent logon autostart
powershell -ExecutionPolicy Bypass -File .\packages\win-notch\win-notch.ps1 install-startup
powershell -ExecutionPolicy Bypass -File .\packages\win-notch\win-notch.ps1 uninstall-startup
```

> Pair with `scripts/agenthub-win.ps1` to manage the local Node.js backend service on Windows.
