import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RuntimeHealth, RuntimeKind, RuntimeSnapshot } from '@agenthub/shared';
import type { AppDatabase } from '../db/database.js';
import { openReadOnlySqlite } from '../db/database.js';
import {
  countRecentErrorLines,
  listProcesses,
  readLogTail,
  resolveOrcaCliPath,
  runExecFile,
  type ProcessInfo,
} from '../utils/exec.js';

export interface RuntimeAdapter {
  id: RuntimeKind;
  name: string;
  collect(processes: ProcessInfo[]): Promise<RuntimeSnapshot>;
}

function summarizeProcesses(procs: ProcessInfo[]): {
  pid: number | null;
  pids: number[];
  uptimeSec: number | null;
  cpuPercent: number;
  memoryMb: number;
} {
  if (procs.length === 0) {
    return { pid: null, pids: [], uptimeSec: null, cpuPercent: 0, memoryMb: 0 };
  }
  const sorted = [...procs].sort((a, b) => b.etimeSec - a.etimeSec);
  return {
    pid: sorted[0].pid,
    pids: sorted.map((p) => p.pid),
    uptimeSec: sorted[0].etimeSec,
    cpuPercent: Math.round(procs.reduce((sum, p) => sum + p.cpuPercent, 0) * 10) / 10,
    memoryMb: Math.round(procs.reduce((sum, p) => sum + p.memoryMb, 0) * 10) / 10,
  };
}

function latestFileMtimeIso(dir: string): string | null {
  if (!fs.existsSync(dir)) return null;
  try {
    let maxMs = 0;
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs > maxMs) maxMs = st.mtimeMs;
      } catch {
        // ignore unreadable entry
      }
    }
    return maxMs > 0 ? new Date(maxMs).toISOString() : null;
  } catch {
    return null;
  }
}

function findLatestAgyLogFile(cliDir: string): string {
  const direct = path.join(cliDir, 'cli.log');
  if (fs.existsSync(direct)) return direct;
  const logDir = path.join(cliDir, 'log');
  if (!fs.existsSync(logDir)) return direct;
  try {
    let bestPath = direct;
    let bestMtime = 0;
    for (const entry of fs.readdirSync(logDir)) {
      if (!entry.endsWith('.log')) continue;
      const full = path.join(logDir, entry);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.mtimeMs > bestMtime) {
          bestMtime = st.mtimeMs;
          bestPath = full;
        }
      } catch {
        // ignore unreadable entry
      }
    }
    return bestPath;
  } catch {
    return direct;
  }
}

export function createAgyAdapter(homeDir = os.homedir()): RuntimeAdapter {
  return {
    id: 'agy',
    name: 'Antigravity (AGY)',
    async collect(processes) {
      const now = new Date().toISOString();
      const cliDir = path.join(homeDir, '.gemini', 'antigravity-cli');
      const desktopDir = path.join(homeDir, '.gemini', 'antigravity');
      const procs = processes.filter(
        (p) =>
          /(?:^|[\\/\s"])agy(?:\.exe)?(?:["\s]|$)/i.test(p.command) &&
          !p.command.includes('agy-fast') &&
          !p.command.includes('agy-statusline') &&
          !p.command.includes('AgentHub_Pro') &&
          !/agenthub-pro/i.test(p.command)
      );
      const procMeta = summarizeProcesses(procs);

      let activeSessions = 0;
      let totalCliSessions = 0;
      let lastHeartbeatAt: string | null = latestFileMtimeIso(path.join(cliDir, 'presence'));

      const dbPath = path.join(cliDir, 'conversation_summaries.db');
      const ro = openReadOnlySqlite(dbPath);
      if (ro) {
        try {
          const totalRow = ro
            .prepare('SELECT COUNT(*) as c, MAX(last_modified_time) as latest FROM conversation_summaries')
            .get() as { c: number; latest: string | null } | undefined;
          totalCliSessions = totalRow?.c ?? 0;
          if (totalRow?.latest && (!lastHeartbeatAt || totalRow.latest > lastHeartbeatAt)) {
            lastHeartbeatAt = new Date(totalRow.latest).toISOString();
          }
          const twoHoursAgoIso = new Date(Date.now() - 2 * 3600_000).toISOString();
          const activeRow = ro
            .prepare(
              `SELECT COUNT(*) as c FROM conversation_summaries
               WHERE (status = 'CASCADE_RUN_STATUS_RUNNING' OR not_fully_idle = 1)
                 AND killed = 0
                 AND replace(substr(last_modified_time, 1, 19), ' ', 'T') || 'Z' >= ?`
            )
            .get(twoHoursAgoIso) as { c: number } | undefined;
          activeSessions = activeRow?.c ?? 0;
        } catch {
          // ignore schema mismatch
        } finally {
          ro.close();
        }
      }

      const logTail = readLogTail(findLatestAgyLogFile(cliDir), 120);
      const recentErrors1h = countRecentErrorLines(logTail, 60);

      let desktopConvCount = 0;
      try {
        const desktopConvDir = path.join(desktopDir, 'conversations');
        if (fs.existsSync(desktopConvDir)) {
          desktopConvCount = fs.readdirSync(desktopConvDir).length;
        }
      } catch {
        // ignore
      }

      let health: RuntimeHealth = 'down';
      if (procs.length > 0) {
        health = recentErrors1h >= 12 ? 'degraded' : activeSessions > 0 ? 'busy' : 'healthy';
      } else if (totalCliSessions > 0) {
        health = 'healthy';
      }

      return {
        id: 'agy',
        name: 'Antigravity (AGY)',
        health,
        pid: procMeta.pid,
        pids: procMeta.pids,
        uptimeSec: procMeta.uptimeSec,
        cpuPercent: procMeta.cpuPercent,
        memoryMb: procMeta.memoryMb,
        activeSessions,
        recentErrors1h,
        defaultModel: 'Gemini 4 Neon / AGY',
        version: 'CLI + Desktop',
        lastHeartbeatAt,
        summary:
          activeSessions > 0
            ? `${activeSessions} 个会话运行中 · 索引 CLI ${totalCliSessions} / Desktop ${desktopConvCount}`
            : `空闲就绪 · 索引 CLI ${totalCliSessions} / Desktop ${desktopConvCount} 会话`,
        details: {
          cliSessions: totalCliSessions,
          desktopSessions: desktopConvCount,
          processCount: procs.length,
          lsAddressConfigured: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
        },
        checkedAt: now,
      };
    },
  };
}

export function createCodexAdapter(homeDir = os.homedir()): RuntimeAdapter {
  return {
    id: 'codex',
    name: 'Codex (CLI & App)',
    async collect(processes) {
      const now = new Date().toISOString();
      const codexDir = path.join(homeDir, '.codex');
      const procs = processes.filter(
        (p) =>
          (/\bcodex(?:\.exe|\.cmd)?\b/i.test(p.command) || p.command.includes('Codex.app')) &&
          !p.command.includes('Sparkle') &&
          !p.command.includes('AgentHub_Pro') &&
          !/agenthub-pro/i.test(p.command)
      );
      const procMeta = summarizeProcesses(procs);

      let totalThreads = 0;
      let runningThreads = 0;
      let activeGoals = 0;
      let blockedGoals = 0;
      let defaultModel: string | null = null;
      let lastHeartbeatAt: string | null = null;

      const stateDb = openReadOnlySqlite(path.join(codexDir, 'state_5.sqlite'));
      if (stateDb) {
        try {
          const row = stateDb
            .prepare(
              'SELECT COUNT(*) as c, MAX(updated_at_ms) as latest FROM threads WHERE archived = 0'
            )
            .get() as { c: number; latest: number | null } | undefined;
          totalThreads = row?.c ?? 0;
          if (row?.latest) {
            lastHeartbeatAt = new Date(row.latest).toISOString();
          }
          const cutoffMs = Date.now() - 3 * 60_000;
          const runRow = stateDb
            .prepare(
              'SELECT COUNT(*) as c FROM threads WHERE archived = 0 AND COALESCE(updated_at_ms, updated_at * 1000) >= ?'
            )
            .get(cutoffMs) as { c: number } | undefined;
          runningThreads = runRow?.c ?? 0;
          const modelRow = stateDb
            .prepare(
              "SELECT model FROM threads WHERE model IS NOT NULL AND model != '' ORDER BY updated_at_ms DESC LIMIT 1"
            )
            .get() as { model: string } | undefined;
          defaultModel = modelRow?.model ?? null;
        } catch {
          // ignore
        } finally {
          stateDb.close();
        }
      }

      const goalsDb = openReadOnlySqlite(path.join(codexDir, 'goals_1.sqlite'));
      if (goalsDb) {
        try {
          const rows = goalsDb
            .prepare('SELECT status, COUNT(*) as c FROM thread_goals GROUP BY status')
            .all() as Array<{ status: string; c: number }>;
          for (const r of rows) {
            if (r.status === 'active') activeGoals += r.c;
            if (['blocked', 'usage_limited', 'budget_limited'].includes(r.status)) {
              blockedGoals += r.c;
            }
          }
        } catch {
          // ignore
        } finally {
          goalsDb.close();
        }
      }

      const hasCodexDir = fs.existsSync(codexDir);
      let health: RuntimeHealth = 'unknown';
      if (procs.length > 0 || hasCodexDir) {
        health = runningThreads > 0 ? 'busy' : 'healthy';
      } else {
        health = 'down';
      }

      return {
        id: 'codex',
        name: 'Codex (CLI & App)',
        health,
        pid: procMeta.pid,
        pids: procMeta.pids,
        uptimeSec: procMeta.uptimeSec,
        cpuPercent: procMeta.cpuPercent,
        memoryMb: procMeta.memoryMb,
        activeSessions: runningThreads,
        recentErrors1h: 0,
        defaultModel,
        version: 'Read-Only Indexed',
        lastHeartbeatAt,
        summary: `${runningThreads > 0 ? `${runningThreads} 个线程活跃` : '空闲就绪'} · 只读索引 ${totalThreads} 线程${blockedGoals > 0 ? `（${blockedGoals} Goal 受阻）` : ''}`,
        details: {
          totalThreads,
          runningThreads,
          activeGoals,
          blockedGoals,
          readOnlyProtected: true,
        },
        checkedAt: now,
      };
    },
  };
}

export function createOrcaAdapter(homeDir = os.homedir()): RuntimeAdapter {
  return {
    id: 'orca',
    name: 'Orca Orchestrator',
    async collect(processes) {
      const now = new Date().toISOString();
      const cmd = resolveOrcaCliPath();
      const procs = processes.filter(
        (p) =>
          (p.command.includes('/Applications/Orca.app') ||
            /[\\/]orca(?:-terminal-host)?(?:\.exe)?(?:["\s]|$)/i.test(p.command) ||
            /\borca(?:\.exe)?\b/i.test(p.command)) &&
          !/agenthub-pro|AgentHub_Pro|orca-terminal-session-title/i.test(p.command)
      );
      const procMeta = summarizeProcesses(procs);

      const res = await runExecFile(cmd, ['status', '--json'], { timeoutMs: 4000 });
      let health: RuntimeHealth = procs.length > 0 ? 'degraded' : 'down';
      let version: string | null = null;
      let pid = procMeta.pid;
      let runtimeState = 'unreachable';

      if (res.ok && res.stdout.trim()) {
        try {
          const parsed = JSON.parse(res.stdout) as {
            ok?: boolean;
            result?: {
              app?: { running?: boolean; pid?: number };
              runtime?: { state?: string; reachable?: boolean; appVersion?: string };
            };
          };
          const appRunning = Boolean(parsed.result?.app?.running);
          const reachable = Boolean(parsed.result?.runtime?.reachable);
          runtimeState = parsed.result?.runtime?.state ?? 'unknown';
          version = parsed.result?.runtime?.appVersion ?? null;
          if (parsed.result?.app?.pid) pid = parsed.result.app.pid;
          if (appRunning && reachable) {
            health = 'healthy';
          } else if (appRunning) {
            health = 'degraded';
          } else {
            health = 'down';
          }
        } catch {
          // keep fallback
        }
      }

      let workspacesCount = 0;
      let recentlyActiveWorkspaces = 0;
      const wsDir = path.join(homeDir, 'orca', 'workspaces');
      if (fs.existsSync(wsDir)) {
        try {
          const cutoffMs = Date.now() - 3 * 60_000;
          for (const name of fs.readdirSync(wsDir)) {
            if (name.startsWith('.')) continue;
            workspacesCount += 1;
            try {
              const st = fs.statSync(path.join(wsDir, name));
              if (st.mtimeMs >= cutoffMs) recentlyActiveWorkspaces += 1;
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore
        }
      }

      return {
        id: 'orca',
        name: 'Orca Orchestrator',
        health: health === 'healthy' && recentlyActiveWorkspaces > 0 ? 'busy' : health,
        pid,
        pids: procMeta.pids,
        uptimeSec: procMeta.uptimeSec,
        cpuPercent: procMeta.cpuPercent,
        memoryMb: procMeta.memoryMb,
        activeSessions: recentlyActiveWorkspaces,
        recentErrors1h: health === 'down' ? 1 : 0,
        defaultModel: null,
        version,
        lastHeartbeatAt: health === 'healthy' ? now : null,
        summary:
          health === 'healthy'
            ? `Orca ${runtimeState} (v${version ?? 'unknown'}) · ${workspacesCount} 个工作区`
            : `Orca 状态 ${runtimeState}，进程数 ${procs.length}`,
        details: { runtimeState, workspacesCount, recentlyActiveWorkspaces },
        checkedAt: now,
      };
    },
  };
}

export function createBotmuxAdapter(homeDir = os.homedir()): RuntimeAdapter {
  return {
    id: 'botmux',
    name: 'Botmux (飞书网关)',
    async collect(processes) {
      const now = new Date().toISOString();
      const botmuxDir = path.join(homeDir, '.botmux');
      const botmuxCandidates =
        process.platform === 'win32'
          ? [
              path.join(botmuxDir, 'bin', 'botmux.exe'),
              path.join(botmuxDir, 'bin', 'botmux.cmd'),
              path.join(botmuxDir, 'bin', 'botmux'),
            ]
          : [path.join(botmuxDir, 'bin', 'botmux')];
      const botmuxBin = botmuxCandidates.find((p) => fs.existsSync(p)) ?? botmuxCandidates[0];
      const procs = processes.filter((p) => /\.botmux[\\/]bin[\\/]botmux/i.test(p.command));
      const procMeta = summarizeProcesses(procs);

      const botmuxInstalled = fs.existsSync(botmuxBin) || fs.existsSync(botmuxDir);
      if (!botmuxInstalled && procs.length === 0) {
        return {
          id: 'botmux',
          name: 'Botmux (飞书网关)',
          health: 'unknown',
          pid: null,
          pids: [],
          uptimeSec: null,
          cpuPercent: 0,
          memoryMb: 0,
          activeSessions: 0,
          recentErrors1h: 0,
          defaultModel: 'botmux-gateway',
          version: null,
          lastHeartbeatAt: null,
          summary: '未安装（可选飞书网关）',
          details: { installed: false, wsConnected: false, onlineWrappers: 0, activeSessions: 0 },
          checkedAt: now,
        };
      }

      let health: RuntimeHealth = procs.length > 0 ? 'healthy' : 'down';
      let version: string | null = null;
      let lastHeartbeatAt: string | null = null;
      let activeSessions = 0;
      let wsConnected = false;
      let statusSummary = '';

      let onlineWrappers = 0;
      if (fs.existsSync(botmuxBin)) {
        const [stRes, listRes] = await Promise.all([
          runExecFile(botmuxBin, ['status'], { timeoutMs: 4000 }),
          runExecFile(botmuxBin, ['list', '--plain'], { timeoutMs: 4000 }),
        ]);

        if (stRes.ok) {
          const out = stRes.stdout;
          wsConnected = /connected/i.test(out);
          const vMatch = out.match(/\b(\d+\.\d+\.\d+)\b/);
          if (vMatch) version = vMatch[1];
          const inboundMatch = out.match(/last-inbound=([^\s]+)/);
          if (inboundMatch) lastHeartbeatAt = inboundMatch[1];
          const firstLine = out.split('\n').find((l) => l.trim()) ?? '';
          statusSummary = firstLine.trim();
          if (/在线|online/i.test(out)) {
            health = wsConnected ? 'healthy' : 'degraded';
          } else {
            health = 'down';
          }
        }

        if (listRes.ok) {
          onlineWrappers = listRes.stdout
            .split('\n')
            .filter((l) => l.includes('│') && /\|\s*online\s*\||│\s*online\s*│/i.test(l)).length;
        }
      }

      // Count truly active Botmux sessions (usage emitted within last 3 minutes)
      const usageDir = path.join(botmuxDir, 'usage');
      if (fs.existsSync(usageDir)) {
        try {
          const cutoffMs = Date.now() - 3 * 60_000;
          const activeSet = new Set<string>();
          const files = fs
            .readdirSync(usageDir)
            .filter((f) => f.endsWith('.jsonl'))
            .sort()
            .slice(-2);
          for (const f of files) {
            const full = path.join(usageDir, f);
            const st = fs.statSync(full);
            if (st.mtimeMs < cutoffMs) continue;
            for (const line of readLogTail(full, 80, 65536)) {
              try {
                const obj = JSON.parse(line) as { ts?: string; sessionId?: string };
                if (obj.ts && Date.parse(obj.ts) >= cutoffMs && obj.sessionId) {
                  activeSet.add(obj.sessionId);
                }
              } catch {
                // ignore
              }
            }
          }
          activeSessions = activeSet.size;
        } catch {
          // ignore
        }
      }

      if (health === 'healthy' && activeSessions > 0) {
        health = 'busy';
      }

      return {
        id: 'botmux',
        name: 'Botmux (飞书网关)',
        health,
        pid: procMeta.pid,
        pids: procMeta.pids,
        uptimeSec: procMeta.uptimeSec,
        cpuPercent: procMeta.cpuPercent,
        memoryMb: procMeta.memoryMb,
        activeSessions,
        recentErrors1h: wsConnected || health === 'down' ? 0 : 1,
        defaultModel: 'botmux-gateway',
        version,
        lastHeartbeatAt,
        summary: statusSummary
          ? `${wsConnected ? '飞书 WS 已连接' : 'WS 异常'} · ${onlineWrappers} 个常驻会话壳${activeSessions > 0 ? ` (${activeSessions} 活跃中)` : ''}`
          : `进程数 ${procs.length} · ${onlineWrappers} 个常驻会话壳`,
        details: { wsConnected, onlineWrappers, activeSessions },
        checkedAt: now,
      };
    },
  };
}

export function createCcConnectAdapter(homeDir = os.homedir()): RuntimeAdapter {
  return {
    id: 'cc-connect',
    name: 'cc-connect Daemon',
    async collect(processes) {
      const now = new Date().toISOString();
      const procs = processes.filter(
        (p) => /cc-connect/i.test(p.command) && !/agenthub-pro|AgentHub_Pro/i.test(p.command)
      );
      const procMeta = summarizeProcesses(procs);

      const ccConnectDir = path.join(homeDir, '.cc-connect');
      if (process.platform !== 'darwin' && procs.length === 0 && !fs.existsSync(ccConnectDir)) {
        return {
          id: 'cc-connect',
          name: 'cc-connect Daemon',
          health: 'unknown',
          pid: null,
          pids: [],
          uptimeSec: null,
          cpuPercent: 0,
          memoryMb: 0,
          activeSessions: 0,
          recentErrors1h: 0,
          defaultModel: null,
          version: 'N/A (可选)',
          lastHeartbeatAt: null,
          summary: '未安装（可选守护进程）',
          details: { installed: false, launchState: 'not_applicable' },
          checkedAt: now,
        };
      }

      let launchState = process.platform === 'darwin' ? 'unknown' : 'not_applicable';
      let pid = procMeta.pid;
      let lastExitCode: number | null = null;

      if (process.platform === 'darwin') {
        const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
        const launchRes = await runExecFile(
          'launchctl',
          ['print', `gui/${uid}/com.cc-connect.service`],
          { timeoutMs: 4000 }
        );

        if (launchRes.ok) {
          const stateMatch = launchRes.stdout.match(/^\s*state\s*=\s*(\w+)/m);
          if (stateMatch) launchState = stateMatch[1];
          const pidMatch = launchRes.stdout.match(/^\s*pid\s*=\s*(\d+)/m);
          if (pidMatch) pid = Number.parseInt(pidMatch[1], 10);
          const exitMatch = launchRes.stdout.match(/last exit code\s*=\s*(-?\d+)/);
          if (exitMatch) lastExitCode = Number.parseInt(exitMatch[1], 10);
        }
      }

      const logPath = path.join(homeDir, '.cc-connect', 'logs', 'cc-connect.log');
      const tail = readLogTail(logPath, 100);
      const recentErrors1h = countRecentErrorLines(tail, 60);
      let lastHeartbeatAt: string | null = null;
      if (fs.existsSync(logPath)) {
        try {
          lastHeartbeatAt = fs.statSync(logPath).mtime.toISOString();
        } catch {
          // ignore
        }
      }

      let health: RuntimeHealth = 'down';
      if (launchState === 'running' || procs.length > 0) {
        health = recentErrors1h >= 12 ? 'degraded' : 'healthy';
      } else if (launchState === 'waiting') {
        health = 'degraded';
      }

      return {
        id: 'cc-connect',
        name: 'cc-connect Daemon',
        health,
        pid,
        pids: procMeta.pids,
        uptimeSec: procMeta.uptimeSec,
        cpuPercent: procMeta.cpuPercent,
        memoryMb: procMeta.memoryMb,
        activeSessions: 0,
        recentErrors1h,
        defaultModel: null,
        version: 'LaunchAgent',
        lastHeartbeatAt,
        summary: `launchd=${launchState}${pid ? ` (PID ${pid})` : ''}${recentErrors1h > 0 ? ` · 近1h ${recentErrors1h} 条 ERROR` : ' · 正常'}`,
        details: { launchState, lastExitCode, logPath },
        checkedAt: now,
      };
    },
  };
}

export function createClaudeAdapter(homeDir = os.homedir()): RuntimeAdapter {
  return {
    id: 'claude',
    name: 'Claude Code',
    async collect(processes) {
      const now = new Date().toISOString();
      const claudeDir = path.join(homeDir, '.claude');
      const projectsDir = path.join(claudeDir, 'projects');
      const sessionsDir = path.join(claudeDir, 'sessions');
      const procs = processes.filter(
        (p) =>
          /(?:^|[\\/\s"])claude(?:\.exe)?(?:["\s]|$)/i.test(p.command) &&
          !/claude-teams|orca_entry\.py|claude-agent-view|AgentHub_Pro|agenthub-pro/i.test(p.command)
      );
      const procMeta = summarizeProcesses(procs);

      const claudeInstalled = fs.existsSync(claudeDir);
      if (!claudeInstalled && procs.length === 0) {
        return {
          id: 'claude',
          name: 'Claude Code',
          health: 'unknown',
          pid: null,
          pids: [],
          uptimeSec: null,
          cpuPercent: 0,
          memoryMb: 0,
          activeSessions: 0,
          recentErrors1h: 0,
          defaultModel: null,
          version: null,
          lastHeartbeatAt: null,
          summary: '未检测到本地 Claude Code',
          details: { installed: false },
          checkedAt: now,
        };
      }

      let totalSessions = 0;
      let activeSessions = 0;
      let latestMs = 0;
      const activeCutoffMs = Date.now() - 3 * 60_000;
      if (fs.existsSync(projectsDir)) {
        try {
          for (const proj of fs.readdirSync(projectsDir)) {
            const pdir = path.join(projectsDir, proj);
            let pst: fs.Stats;
            try {
              pst = fs.statSync(pdir);
            } catch {
              continue;
            }
            if (!pst.isDirectory()) continue;
            for (const fn of fs.readdirSync(pdir)) {
              if (!fn.endsWith('.jsonl') || fn.startsWith('agent-')) continue;
              try {
                const st = fs.statSync(path.join(pdir, fn));
                if (st.size <= 100) continue;
                totalSessions += 1;
                if (st.mtimeMs > latestMs) latestMs = st.mtimeMs;
                if (st.mtimeMs >= activeCutoffMs) activeSessions += 1;
              } catch {
                // ignore
              }
            }
          }
        } catch {
          // ignore
        }
      }

      let version: string | null = null;
      let liveSessionFiles = 0;
      if (fs.existsSync(sessionsDir)) {
        try {
          const livePids = new Set(procs.map((p) => p.pid));
          for (const fn of fs.readdirSync(sessionsDir)) {
            if (!fn.endsWith('.json')) continue;
            try {
              const obj = JSON.parse(fs.readFileSync(path.join(sessionsDir, fn), 'utf8')) as {
                pid?: number;
                version?: string;
              };
              if (obj.version && !version) version = String(obj.version);
              if (typeof obj.pid === 'number' && livePids.has(obj.pid)) {
                liveSessionFiles += 1;
              }
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore
        }
      }

      let defaultModel: string | null = null;
      const settingsPath = path.join(claudeDir, 'settings.json');
      if (fs.existsSync(settingsPath)) {
        try {
          const cfg = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
            model?: string;
            env?: Record<string, string>;
          };
          defaultModel =
            cfg.model ||
            cfg.env?.ANTHROPIC_MODEL ||
            cfg.env?.CLAUDE_MODEL ||
            null;
        } catch {
          // ignore
        }
      }

      const health: RuntimeHealth =
        procs.length > 0 ? (activeSessions > 0 ? 'busy' : 'healthy') : 'healthy';

      return {
        id: 'claude',
        name: 'Claude Code',
        health,
        pid: procMeta.pid,
        pids: procMeta.pids,
        uptimeSec: procMeta.uptimeSec,
        cpuPercent: procMeta.cpuPercent,
        memoryMb: procMeta.memoryMb,
        activeSessions,
        recentErrors1h: 0,
        defaultModel,
        version: version ? `v${version}` : 'CLI',
        lastHeartbeatAt: latestMs > 0 ? new Date(latestMs).toISOString() : null,
        summary:
          procs.length > 0
            ? `${procs.length} 个 CLI 进程${activeSessions > 0 ? ` (${activeSessions} 活跃)` : ''} | 历史会话 ${totalSessions}`
            : `已安装 | 历史会话 ${totalSessions}`,
        details: {
          totalSessions,
          liveSessionFiles,
          processCount: procs.length,
        },
        checkedAt: now,
      };
    },
  };
}

export class RuntimeRegistryService {
  private readonly adapters: RuntimeAdapter[];

  constructor(
    private readonly appDb: AppDatabase,
    adapters?: RuntimeAdapter[]
  ) {
    this.adapters = adapters ?? [
      createAgyAdapter(),
      createCodexAdapter(),
      createClaudeAdapter(),
      createOrcaAdapter(),
      createBotmuxAdapter(),
      createCcConnectAdapter(),
    ];
  }

  async refreshAll(): Promise<RuntimeSnapshot[]> {
    const processes = await listProcesses();
    const results = await Promise.all(
      this.adapters.map(async (adapter): Promise<RuntimeSnapshot> => {
        try {
          return await adapter.collect(processes);
        } catch (err) {
          return {
            id: adapter.id,
            name: adapter.name,
            health: 'unknown',
            pid: null,
            pids: [],
            uptimeSec: null,
            cpuPercent: null,
            memoryMb: null,
            activeSessions: 0,
            recentErrors1h: 1,
            defaultModel: null,
            version: null,
            lastHeartbeatAt: null,
            summary: `采集异常: ${err instanceof Error ? err.message : String(err)}`,
            details: {},
            checkedAt: new Date().toISOString(),
          };
        }
      })
    );

    const stmt = this.appDb.db.prepare(`
      INSERT INTO runtimes (
        id, name, health, pid, pids_json, uptime_sec, cpu_percent, memory_mb,
        active_sessions, recent_errors_1h, default_model, version, last_heartbeat_at,
        summary, details_json, checked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        health = excluded.health,
        pid = excluded.pid,
        pids_json = excluded.pids_json,
        uptime_sec = excluded.uptime_sec,
        cpu_percent = excluded.cpu_percent,
        memory_mb = excluded.memory_mb,
        active_sessions = excluded.active_sessions,
        recent_errors_1h = excluded.recent_errors_1h,
        default_model = excluded.default_model,
        version = excluded.version,
        last_heartbeat_at = excluded.last_heartbeat_at,
        summary = excluded.summary,
        details_json = excluded.details_json,
        checked_at = excluded.checked_at
    `);

    for (const r of results) {
      stmt.run(
        r.id,
        r.name,
        r.health,
        r.pid,
        JSON.stringify(r.pids),
        r.uptimeSec,
        r.cpuPercent,
        r.memoryMb,
        r.activeSessions,
        r.recentErrors1h,
        r.defaultModel,
        r.version,
        r.lastHeartbeatAt,
        r.summary,
        JSON.stringify(r.details),
        r.checkedAt
      );
    }

    return results;
  }

  getCached(): RuntimeSnapshot[] {
    const rows = this.appDb.db
      .prepare('SELECT * FROM runtimes ORDER BY id ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: row.id as RuntimeKind,
      name: String(row.name),
      health: row.health as RuntimeHealth,
      pid: (row.pid as number | null) ?? null,
      pids: JSON.parse(String(row.pids_json || '[]')) as number[],
      uptimeSec: (row.uptime_sec as number | null) ?? null,
      cpuPercent: (row.cpu_percent as number | null) ?? null,
      memoryMb: (row.memory_mb as number | null) ?? null,
      activeSessions: Number(row.active_sessions ?? 0),
      recentErrors1h: Number(row.recent_errors_1h ?? 0),
      defaultModel: (row.default_model as string | null) ?? null,
      version: (row.version as string | null) ?? null,
      lastHeartbeatAt: (row.last_heartbeat_at as string | null) ?? null,
      summary: String(row.summary ?? ''),
      details: JSON.parse(String(row.details_json || '{}')) as Record<string, unknown>,
      checkedAt: String(row.checked_at),
    }));
  }
}
