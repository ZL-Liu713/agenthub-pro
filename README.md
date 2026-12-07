# AgentHub Pro

Local-first multi-agent monitoring, focus inbox, daily digest, and operations console for macOS (listening strictly on `127.0.0.1:4310`).

Built to unify observability and low-noise notifications across local AI coding agents — **Antigravity (AGY)**, **Codex**, **Orca**, **Botmux**, and **cc-connect** — without modifying third-party databases or exposing inbound ports.

## Highlights

- **Calm Focus Inbox (`行动收件箱`)**: Replaces noisy dashboard sprawl with 4 urgency buckets — `P0 异常` (alerts), `P1 等你拍板` (waiting for input / manual tasks), `P2 今日交付` (completed sessions ready for review), and `P3 在跑` (active runs) — with persistent acknowledgements, cross-runtime dedup, and a slide-over transcript + Git diff drawer.
- **Daily Digest (`今日复盘`)**: Auto-summarizes daily sessions, Git commits & dirty working trees across local repos, and Token attribution by runtime/model. Supports one-click Markdown copy and optional scheduled evening push (`20:30` by default, once-per-day guard, skips quiet days).
- **Native macOS Menu Bar Widget (`AgentHubMenuBar.app`)**: Zero-dependency Swift 5 / AppKit / SwiftUI micro-widget (`LSUIElement = true`, no Dock icon) with compact status badges (`!N`, `⚡N`, `✋N`, `✓N`), multi-host filter strip with live GPU utilization, dark native popover, live SSE sync, fresh-on-open fetch (`?fresh=1`), and one-click local jumps (Terminal / Finder / Orca / Feishu / Lark).
- **Multi-Host Remote Device Monitoring (`远端设备`)**: Zero-install monitoring for Linux / GPU servers via SSH `ControlMaster` connection reuse and a stateless read-only Python 3 probe (zero files written on the remote host, zero remote daemons), with automatic fallback to Orca paired environments (`orca --environment`). Tracks remote CPU/RAM/Load, `nvidia-smi` GPUs & compute processes, and **AGY / Claude Code / Codex (read-only) / Botmux** sessions, with one-click discovery from `~/.ssh/config` and Orca.
- **Background-Task Aware Status Detection**: Recognizes AGY reactive-wakeup background tasks (`task-*.log` live writes & open `RUNNING` handles) and active child subagents so sessions running background commands stay `running` instead of prematurely flipping to `completed`.
- **Fast / Slow Split Refresh Loop**:
  - **Fast loop (5s, zero subprocesses, ~5–20ms)**: `stat`s transcript files with per-file `(mtimeMs, size)` caching, emits SSE `inbox_updated` only on real state transitions, and ends AGY `running` state immediately on final replies.
  - **Slow Watchdog loop (dynamic, default 60s, hot-reloaded)**: Full process health checks, daemon log severity/timestamp parsing (last 60 min `ERROR` only), SLA reminders, and optional self-healing.
- **L0–L3 Safety Boundaries**:
  - Strictly read-only access to `~/.codex/` and third-party agent SQLite databases.
  - Zero-noise startup baseline (restarts never spam notifications).
  - L1 auto-heal circuit breaker (max 3 attempts/hour), L2 manual approval queue, global Kill Switch.
  - L3 hard blocklist for destructive commands (`git push --force`, `rm -rf` root/home, `kubectl delete namespace`, `terraform destroy`, `DROP DATABASE`, `.codex/*.sqlite` writes, and auto-messaging colleagues — colleague reminders only generate editable drafts).
  - Supports custom local L3 regex extensions via `~/.agenthub-pro/l3-patterns.json`.
- **Advanced Tools (Collapsible Drawer)**: Live interactive Agent Topology & Task Trajectories, direct task dispatch (`agy` / `codex exec`), multi-source Task Orchestrator (Markdown workstreams + Codex Goals), Token & Cache Hit Rate Analytics, Skills & MCP cross-runtime conflict scanner, and Weekly Tech Radar (HuggingFace / arXiv / GitHub).

## Architecture

```text
AgentHub_Pro/
├── packages/
│   ├── shared/     # Shared TypeScript types, task state machine & L3 safety patterns
│   ├── server/     # Node 24 + node:sqlite (WAL) + Fastify HTTP/SSE server & Watchdog
│   ├── web/        # React 19 + Vite + Tailwind CSS dark mission-control UI
│   └── menubar/    # Pure Swift 5 / SwiftUI native macOS menu bar app
└── scripts/
    └── install-launchd.sh  # Optional macOS LaunchAgent installer
```

All runtime state is stored locally under `~/.agenthub-pro/` (never committed to Git):
- `~/.agenthub-pro/agenthub.db` — SQLite (WAL) database
- `~/.agenthub-pro/logs/` — daemon & menu bar logs
- `~/.agenthub-pro/AgentHubMenuBar.app` — compiled Swift menu bar bundle

## Quick Start

### Prerequisites
- macOS 14+ (Apple Silicon or Intel; menu bar widget requires Xcode Command Line Tools / `swiftc`)
- **Node.js 24+** (uses built-in `node:sqlite`)

### Install, Build & Run

```bash
git clone https://github.com/ZL-Liu713/agenthub-pro.git
cd agenthub-pro

npm install
npm run build
npm test

# Start foreground server on http://127.0.0.1:4310
npm start
```

### Run as macOS Background Services (`launchd`)

```bash
# Install & start backend daemon (default label: com.agenthub-pro.server)
bash scripts/install-launchd.sh

# Build & install native macOS menu bar app (default label: com.agenthub-pro.menubar)
npm run menubar:install

# Uninstall backend daemon
bash scripts/install-launchd.sh uninstall
```

## Optional Local Configuration

All personal integrations live outside the repository under `~/.agenthub-pro/` or via environment variables:

| File / Env Var | Purpose |
| :--- | :--- |
| `~/.agenthub-pro/remote-hosts.json` | Remote SSH / Orca server list managed via the `远端设备` page (`chmod 600`, never committed to Git). |
| `~/.agenthub-pro/workspaces.json` | Custom workspace presets for task dispatch (`[{"label":"My App","path":"/path/to/repo"}]`). Auto-discovers Git repos in `~/projects` if omitted. |
| `~/.agenthub-pro/l3-patterns.json` | Extra case-insensitive regex strings blocked as L3 forbidden commands (`["my-prod-cli\\s+deploy"]`). |
| `~/.agenthub-pro/workstreams.md` | Optional Markdown table file synced every 5 min into the task list (override path with `AGENTHUB_WORKSTREAMS_FILE`). |
| `~/.botmux/bots.json` | Optional read-only in-memory credential reuse for Feishu/Lark interactive notification cards via [botmux](https://github.com/ZL-Liu713/botmux). Secrets are never persisted or logged. |
| `~/.agenthub-pro/cloud-sync.json` | Optional outbound HTTPS bidirectional sync config (`enabled`, `appId`, `baseUrl`, `apiKey`, `intervalSec`). Zero inbound ports exposed. |
| `AGENTHUB_PORT` | HTTP listen port on `127.0.0.1` (default `4310`). |
| `AGENTHUB_LAUNCHD_LABEL` | Custom `launchd` service label for `install-launchd.sh` / `menubar/build.sh`. |
| `AGENTHUB_SERVER_LABEL` | Backend `launchd` label invoked by the menu bar's "Restart Server" action. |
| `AGENTHUB_CLOUD_URL` | Override cloud console URL opened by the menu bar app. |
| `AGENTHUB_FEISHU_EMAIL_DOMAIN` | Optional fallback email domain if `bots.json` `allowedUsers[0]` is a bare username instead of an email or `open_id`. |
| `AGENTHUB_EXTRA_L3_PATTERNS` | Newline-separated extra L3 regex patterns (in addition to `l3-patterns.json`). |

## Security & Privacy

- Binds strictly to loopback `127.0.0.1`.
- Never writes to third-party agent SQLite stores (`~/.codex/*.sqlite`, etc.).
- Notification credentials and tokens stay strictly in process memory and are verified by tests never to enter `notification_log`.
- Outbound cloud sync (if enabled) requires explicit local opt-in via `~/.agenthub-pro/cloud-sync.json` (`chmod 600`).

## License

[MIT](./LICENSE) © 2026 ZL-Liu713
