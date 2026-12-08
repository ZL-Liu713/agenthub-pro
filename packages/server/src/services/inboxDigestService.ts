import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ActionInboxSnapshot,
  AgentSession,
  DailyDigestRepoCommit,
  DailyDigestReport,
  DailyDigestSessionItem,
  InboxActionItem,
  InboxRuntimePill,
  RuntimeKind,
} from '@agenthub/shared';
import type { AppDatabase } from '../db/database.js';
import type { RuntimeRegistryService } from '../adapters/runtimeAdapters.js';
import type { SessionService } from './sessionService.js';
import type { TaskService } from './taskService.js';
import type { WatchdogService } from './watchdogService.js';
import type { UsageService } from './usageService.js';
import { getPresetWorkspaces, type TaskRunnerService } from './taskRunnerService.js';
import type { NotificationService } from './notificationService.js';
import type { RemoteHostService } from './remoteHostService.js';
import { getLocalHostLabel, runExecFile } from '../utils/exec.js';

export function toShanghaiDateKey(input: Date | string = new Date()): string {
  const d = typeof input === 'string' ? new Date(input) : input;
  if (Number.isNaN(d.getTime())) return toShanghaiDateKey(new Date());
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function getShanghaiClock(now = new Date()): { dateKey: string; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return {
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number.parseInt(get('hour'), 10) || 0,
    minute: Number.parseInt(get('minute'), 10) || 0,
  };
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(0)}K`;
  return String(tokens);
}

export interface SessionGitContext {
  repoName: string;
  repoPath: string;
  branch: string;
  dirtyFiles: number;
  dirtyPreview: string[];
  recentCommits: Array<{ hash: string; subject: string; time: string }>;
}

interface CachedGitRepo {
  cachedAtMs: number;
  dateKey: string;
  data: DailyDigestRepoCommit | null;
}

const ALLOWED_OPEN_APPS = new Set(['Orca', 'Feishu', 'Lark', 'Terminal', 'Finder', 'Explorer']);

function isPathWithinRoot(targetPath: string, rootPath: string): boolean {
  const normTarget = path.resolve(targetPath);
  const normRoot = path.resolve(rootPath);
  if (process.platform === 'win32') {
    const t = normTarget.toLowerCase();
    const r = normRoot.toLowerCase();
    return t === r || t.startsWith(r.endsWith(path.sep) ? r : `${r}${path.sep}`);
  }
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}${path.sep}`);
}

function spawnDetachedWindows(command: string, args: string[]): boolean {
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export class InboxDigestService {
  private readonly gitCache = new Map<string, CachedGitRepo>();
  private readonly homeDir: string;

  constructor(
    private readonly deps: {
      db: AppDatabase;
      runtimeRegistry: RuntimeRegistryService;
      sessionService: SessionService;
      taskService: TaskService;
      watchdog: WatchdogService;
      usageService: UsageService;
      taskRunner: TaskRunnerService;
      notifier: NotificationService;
      remoteHosts?: RemoteHostService;
    },
    homeDir = os.homedir()
  ) {
    this.homeDir = homeDir;
  }

  private getStateValue<T>(key: string): T | null {
    const row = this.deps.db.db
      .prepare('SELECT value_json FROM state_kv WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  private setStateValue(key: string, value: unknown): void {
    this.deps.db.db
      .prepare(
        `INSERT INTO state_kv (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  private getAckSet(): Set<string> {
    const rows = this.deps.db.db
      .prepare('SELECT item_key FROM inbox_acks')
      .all() as Array<{ item_key: string }>;
    return new Set(rows.map((r) => r.item_key));
  }

  ackItem(itemKey: string, action: 'ack' | 'dismiss' = 'ack'): void {
    this.deps.db.db
      .prepare(
        `INSERT INTO inbox_acks (item_key, action, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(item_key) DO UPDATE SET action = excluded.action, created_at = excluded.created_at`
      )
      .run(itemKey, action, new Date().toISOString());
    this.deps.notifier.emitEvent('inbox_updated', { itemKey, action });
  }

  unackItem(itemKey: string): void {
    this.deps.db.db.prepare('DELETE FROM inbox_acks WHERE item_key = ?').run(itemKey);
    this.deps.notifier.emitEvent('inbox_updated', { itemKey, action: 'unack' });
  }

  async ackAllDelivered(): Promise<{ acked: number }> {
    const snap = await this.getInboxSnapshot({ includeAcked: false });
    const delivered = snap.items.filter((i) => i.bucket === 'p2_delivered');
    const now = new Date().toISOString();
    const stmt = this.deps.db.db.prepare(
      `INSERT INTO inbox_acks (item_key, action, created_at)
       VALUES (?, 'ack', ?)
       ON CONFLICT(item_key) DO UPDATE SET action = 'ack', created_at = excluded.created_at`
    );
    for (const item of delivered) {
      stmt.run(item.id, now);
    }
    this.deps.notifier.emitEvent('inbox_updated', { action: 'ack_all_delivered', count: delivered.length });
    return { acked: delivered.length };
  }

  private deduplicateSessions(sessions: AgentSession[]): AgentSession[] {
    const cliIdsByHost = new Set(
      sessions
        .filter((s) => s.runtime === 'agy' || s.runtime === 'claude' || s.runtime === 'codex')
        .map((s) => `${s.hostId ?? 'local'}::${s.externalId}`)
    );
    return sessions.filter((s) => {
      if (s.runtime === 'botmux') {
        const cliId = s.sourceMeta.cliSessionId;
        if (typeof cliId === 'string' && cliIdsByHost.has(`${s.hostId ?? 'local'}::${cliId}`)) {
          return false;
        }
      }
      return true;
    });
  }

  private async resolveAndScanRepo(
    candidatePath: string,
    dateKey: string
  ): Promise<DailyDigestRepoCommit | null> {
    const normalized = path.resolve(candidatePath);
    if (normalized === path.resolve(this.homeDir) || normalized === '/' || !fs.existsSync(normalized)) {
      return null;
    }
    const cacheKey = `${normalized}::${dateKey}`;
    const cached = this.gitCache.get(cacheKey);
    const nowMs = Date.now();
    if (cached && nowMs - cached.cachedAtMs < 60_000) {
      return cached.data;
    }

    const topRes = await runExecFile('git', ['-C', normalized, 'rev-parse', '--show-toplevel'], {
      timeoutMs: 2500,
    });
    if (!topRes.ok || !topRes.stdout.trim()) {
      this.gitCache.set(cacheKey, { cachedAtMs: nowMs, dateKey, data: null });
      return null;
    }
    const repoRoot = path.resolve(topRes.stdout.trim());
    if (repoRoot === path.resolve(this.homeDir) || repoRoot === '/') {
      this.gitCache.set(cacheKey, { cachedAtMs: nowMs, dateKey, data: null });
      return null;
    }

    const rootCacheKey = `${repoRoot}::${dateKey}`;
    const rootCached = this.gitCache.get(rootCacheKey);
    if (rootCached && nowMs - rootCached.cachedAtMs < 60_000) {
      this.gitCache.set(cacheKey, rootCached);
      return rootCached.data;
    }

    const [branchRes, logRes, statusRes] = await Promise.all([
      runExecFile('git', ['-C', repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 2500 }),
      runExecFile(
        'git',
        [
          '-C',
          repoRoot,
          'log',
          `--since=${dateKey} 00:00:00`,
          `--until=${dateKey} 23:59:59`,
          '--pretty=format:%h\t%s\t%ad',
          '--date=format:%H:%M',
          '-n',
          '15',
        ],
        { timeoutMs: 3000 }
      ),
      runExecFile('git', ['-C', repoRoot, 'status', '--porcelain'], { timeoutMs: 2500 }),
    ]);

    const commits = logRes.ok
      ? logRes.stdout
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((line) => {
            const [hash, subject, time] = line.split('\t');
            return { hash: hash ?? '', subject: subject ?? '', time: time ?? '' };
          })
          .filter((c) => c.hash && c.subject)
      : [];

    const dirtyFiles = statusRes.ok
      ? statusRes.stdout.split('\n').filter((l) => l.trim().length > 0).length
      : 0;

    const data: DailyDigestRepoCommit = {
      repoName: path.basename(repoRoot),
      repoPath: repoRoot,
      branch: branchRes.ok ? branchRes.stdout.trim() || 'HEAD' : 'HEAD',
      commitsToday: commits.length,
      latestCommits: commits,
      dirtyFiles,
    };

    const entry: CachedGitRepo = { cachedAtMs: nowMs, dateKey, data };
    this.gitCache.set(rootCacheKey, entry);
    this.gitCache.set(cacheKey, entry);
    return data;
  }

  private async scanRelevantRepos(
    sessions: AgentSession[],
    dateKey: string
  ): Promise<Map<string, DailyDigestRepoCommit>> {
    const candidates = new Set<string>();
    const nowMs = Date.now();

    for (const s of sessions) {
      if (!s.workspacePath) continue;
      if (s.hostId && s.hostId !== 'local') continue;
      const ageH = (nowMs - Date.parse(s.lastActivityAt)) / 3600_000;
      if (ageH <= 36 || s.status === 'running' || s.status === 'waiting_input') {
        candidates.add(s.workspacePath);
      }
      if (candidates.size >= 8) break;
    }

    // Also inspect recently touched repos under ~/projects
    const projectsDir = path.join(this.homeDir, 'projects');
    if (fs.existsSync(projectsDir)) {
      try {
        for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
          const full = path.join(projectsDir, entry.name);
          if (!fs.existsSync(path.join(full, '.git'))) continue;
          try {
            const st = fs.statSync(path.join(full, '.git'));
            const stDir = fs.statSync(full);
            if (Math.max(st.mtimeMs, stDir.mtimeMs) >= nowMs - 48 * 3600_000) {
              candidates.add(full);
            }
          } catch {
            // ignore
          }
          if (candidates.size >= 12) break;
        }
      } catch {
        // ignore
      }
    }

    const byRoot = new Map<string, DailyDigestRepoCommit>();
    const results = await Promise.all(
      Array.from(candidates)
        .slice(0, 12)
        .map((p) => this.resolveAndScanRepo(p, dateKey))
    );
    for (const r of results) {
      if (r && !byRoot.has(r.repoPath)) {
        byRoot.set(r.repoPath, r);
      }
    }
    return byRoot;
  }

  private findRepoForWorkspace(
    workspacePath: string | null,
    repos: Map<string, DailyDigestRepoCommit>
  ): DailyDigestRepoCommit | null {
    if (!workspacePath) return null;
    const resolved = path.resolve(workspacePath);
    for (const repo of repos.values()) {
      if (resolved === repo.repoPath || resolved.startsWith(`${repo.repoPath}${path.sep}`)) {
        return repo;
      }
    }
    return null;
  }

  async getSessionGitContext(workspacePath: string | null): Promise<SessionGitContext | null> {
    if (!workspacePath) return null;
    const normalized = path.resolve(workspacePath);
    if (normalized === path.resolve(this.homeDir) || !fs.existsSync(normalized)) return null;
    const topRes = await runExecFile('git', ['-C', normalized, 'rev-parse', '--show-toplevel'], {
      timeoutMs: 2500,
    });
    if (!topRes.ok || !topRes.stdout.trim()) return null;
    const repoRoot = path.resolve(topRes.stdout.trim());
    if (repoRoot === path.resolve(this.homeDir)) return null;

    const [branchRes, statusRes, logRes] = await Promise.all([
      runExecFile('git', ['-C', repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 2500 }),
      runExecFile('git', ['-C', repoRoot, 'status', '--short'], { timeoutMs: 2500 }),
      runExecFile(
        'git',
        [
          '-C',
          repoRoot,
          'log',
          '--pretty=format:%h\t%s\t%cr',
          '-n',
          '6',
        ],
        { timeoutMs: 2500 }
      ),
    ]);

    const dirtyLines = statusRes.ok
      ? statusRes.stdout.split('\n').map((l) => l.trimEnd()).filter(Boolean)
      : [];
    const recentCommits = logRes.ok
      ? logRes.stdout
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const [hash, subject, time] = line.split('\t');
            return { hash: hash ?? '', subject: subject ?? '', time: time ?? '' };
          })
      : [];

    return {
      repoName: path.basename(repoRoot),
      repoPath: repoRoot,
      branch: branchRes.ok ? branchRes.stdout.trim() || 'HEAD' : 'HEAD',
      dirtyFiles: dirtyLines.length,
      dirtyPreview: dirtyLines.slice(0, 12),
      recentCommits,
    };
  }

  private buildResumeCommand(s: AgentSession): string | null {
    const isRemote = Boolean(s.hostId && s.hostId !== 'local');
    const sshHost = typeof s.sourceMeta.sshHost === 'string' ? s.sourceMeta.sshHost.trim() : '';
    let inner: string | null = null;
    if (s.runtime === 'agy') inner = `agy --resume ${s.externalId}`;
    else if (s.runtime === 'codex') inner = `codex resume ${s.externalId}`;
    else if (s.runtime === 'claude') inner = `claude --resume ${s.externalId}`;
    else if (s.runtime === 'botmux') inner = `tmux attach -t bmx-${s.externalId}`;
    else if (s.workspacePath) inner = `cd ${JSON.stringify(s.workspacePath)}`;

    if (isRemote && sshHost) {
      return inner ? `ssh -t ${sshHost} ${JSON.stringify(inner)}` : `ssh ${sshHost}`;
    }
    return inner;
  }

  private buildOpenApp(s: AgentSession): InboxActionItem['openApp'] {
    if (s.runtime === 'botmux') return 'Feishu';
    if (s.runtime === 'orca') return 'Orca';
    if (s.hostId && s.hostId !== 'local') {
      return typeof s.sourceMeta.orcaEnvironment === 'string' && s.sourceMeta.orcaEnvironment
        ? 'Orca'
        : 'Terminal';
    }
    if (s.workspacePath && s.workspacePath.includes('/orca/')) return 'Orca';
    return 'Terminal';
  }

  private safeWorkspaceLabel(
    workspacePath: string | null,
    repo: DailyDigestRepoCommit | null
  ): string | null {
    if (repo?.repoName) return repo.repoName;
    if (!workspacePath) return null;
    const resolved = path.resolve(workspacePath);
    if (resolved === path.resolve(this.homeDir) || resolved === '/') return null;
    return path.basename(resolved);
  }

  private buildGitChangeSummary(repo: DailyDigestRepoCommit | null): string | null {
    if (!repo) return null;
    const parts: string[] = [];
    if (repo.commitsToday > 0) parts.push(`今日 ${repo.commitsToday} 提交`);
    if (repo.dirtyFiles > 0) parts.push(`${repo.dirtyFiles} 未提交改动`);
    return parts.length > 0 ? parts.join(' / ') : null;
  }

  async getInboxSnapshot(options: { includeAcked?: boolean } = {}): Promise<ActionInboxSnapshot> {
    const todayKey = toShanghaiDateKey(new Date());
    const nowMs = Date.now();
    const runtimes = this.deps.runtimeRegistry.getCached();
    const rawSessions = this.deps.sessionService.list({ limit: 180 });
    const sessions = this.deduplicateSessions(rawSessions);
    const tasks = this.deps.taskService.list();
    const pendingHeals = this.deps.watchdog.listActions(20, 'pending_approval');
    const runs = this.deps.taskRunner.listRuns(20);
    const usage = this.deps.usageService.getSummary({ cacheTtlMs: 60_000 });
    const settings = this.deps.db.getSettings();
    const ackSet = this.getAckSet();
    const repos = await this.scanRelevantRepos(sessions, todayKey);

    // Enrich session tokens using UsageService accurate totals
    const usageTokenById = new Map<string, number>();
    for (const ts of usage.topSessions) {
      usageTokenById.set(ts.id, ts.totalTokens);
      usageTokenById.set(`${ts.runtime}:${ts.id}`, ts.totalTokens);
    }
    const getTokens = (s: AgentSession) =>
      Math.max(s.tokensUsed, usageTokenById.get(s.externalId) ?? 0, usageTokenById.get(s.id) ?? 0);

    // Unified running count per runtime (mathematically guaranteed to match KPI!)
    const runningCountByRuntime = new Map<RuntimeKind, number>();
    for (const s of sessions) {
      if (s.status === 'running') {
        runningCountByRuntime.set(s.runtime, (runningCountByRuntime.get(s.runtime) ?? 0) + 1);
      }
    }

    const runtimePills: InboxRuntimePill[] = runtimes.map((rt) => {
      const runningSessions = runningCountByRuntime.get(rt.id) ?? 0;
      return {
        id: rt.id,
        name: rt.name,
        health: rt.health === 'healthy' && runningSessions > 0 ? 'busy' : rt.health,
        runningSessions,
        recentErrors1h: rt.recentErrors1h,
        summary: rt.summary,
      };
    });

    const hasClaudeSessions = sessions.some((s) => s.runtime === 'claude');
    const remoteSnaps = this.deps.remoteHosts?.listSnapshots() ?? [];
    const hasRemoteClaude = remoteSnaps.some(
      (rs) => rs.config.enabled && rs.runtimes.some((r) => r.id === 'claude')
    );
    if ((hasClaudeSessions || hasRemoteClaude) && !runtimePills.some((p) => p.id === 'claude')) {
      const claudeRunning = runningCountByRuntime.get('claude') ?? 0;
      runtimePills.push({
        id: 'claude',
        name: 'Claude Code',
        health: claudeRunning > 0 ? 'busy' : 'healthy',
        runningSessions: claudeRunning,
        recentErrors1h: 0,
        summary: claudeRunning > 0 ? `${claudeRunning} 个活跃 Claude 会话` : '已纳入监控（含远端设备）',
      });
    }

    const allItems: InboxActionItem[] = [];

    // --- P0: Remote host outages / remote down daemons ---
    let remoteServicesDown = 0;
    for (const rs of remoteSnaps) {
      if (!rs.config.enabled) continue;
      if (rs.status === 'offline') {
        remoteServicesDown += 1;
        const key = `remote_offline:${rs.config.id}:${todayKey}`;
        allItems.push({
          id: key,
          bucket: 'p0_alert',
          kind: 'remote_offline',
          priority: 'P0',
          runtime: 'system',
          hostId: rs.config.id,
          hostLabel: rs.config.label,
          title: `远端设备失联：${rs.config.label}`,
          summary: rs.lastError || `连续 ${rs.consecutiveFailures} 次探测失败，已自动退避重试`,
          workspacePath: null,
          repoName: null,
          gitBranch: null,
          gitChangeSummary: null,
          model: rs.config.mode.toUpperCase(),
          tokensUsed: 0,
          timestamp: rs.lastCheckedAt ?? new Date(nowMs).toISOString(),
          durationSec: null,
          resumeCommand: rs.config.sshHost ? `ssh ${rs.config.sshHost}` : null,
          openApp: rs.config.orcaEnvironment ? 'Orca' : 'Terminal',
          acked: ackSet.has(key),
        });
      } else if (rs.status === 'online' || rs.status === 'degraded') {
        for (const rrt of rs.runtimes) {
          if (rrt.health === 'down') {
            remoteServicesDown += 1;
            const key = `remote_rt_down:${rs.config.id}:${rrt.id}:${todayKey}`;
            allItems.push({
              id: key,
              bucket: 'p0_alert',
              kind: 'daemon_down',
              priority: 'P0',
              runtime: rrt.id,
              hostId: rs.config.id,
              hostLabel: rs.config.label,
              title: `[${rs.config.label}] ${rrt.name} 离线`,
              summary: rrt.summary || '远端守护进程未运行',
              workspacePath: null,
              repoName: null,
              gitBranch: null,
              gitChangeSummary: null,
              model: null,
              tokensUsed: 0,
              timestamp: rs.lastCheckedAt ?? new Date(nowMs).toISOString(),
              durationSec: null,
              resumeCommand: rs.config.sshHost ? `ssh ${rs.config.sshHost}` : null,
              openApp: rs.config.orcaEnvironment ? 'Orca' : 'Terminal',
              acked: ackSet.has(key),
            });
          }
        }
      }
    }

    // --- P0: Real daemon outages, real 1h error storms, errored/stalled live sessions ---
    for (const rt of runtimes) {
      if (rt.health === 'down') {
        const key = `runtime_down:${rt.id}:${todayKey}`;
        allItems.push({
          id: key,
          bucket: 'p0_alert',
          kind: 'daemon_down',
          priority: 'P0',
          runtime: rt.id,
          title: `${rt.name} 离线`,
          summary: rt.summary || '进程未运行，点击右侧可直接尝试重启。',
          workspacePath: null,
          repoName: null,
          gitBranch: null,
          gitChangeSummary: null,
          model: rt.defaultModel,
          tokensUsed: 0,
          timestamp: rt.checkedAt,
          durationSec: null,
          openApp: rt.id === 'orca' ? 'Orca' : rt.id === 'botmux' ? 'Feishu' : 'Terminal',
          acked: ackSet.has(key),
        });
      } else if (rt.recentErrors1h >= 12) {
        const key = `runtime_err:${rt.id}:${todayKey}`;
        allItems.push({
          id: key,
          bucket: 'p0_alert',
          kind: 'error_loop',
          priority: 'P1',
          runtime: rt.id,
          title: `${rt.name} 近 1 小时 ${rt.recentErrors1h} 条真实 ERROR`,
          summary: rt.summary,
          workspacePath: null,
          repoName: null,
          gitBranch: null,
          gitChangeSummary: null,
          model: rt.defaultModel,
          tokensUsed: 0,
          timestamp: rt.checkedAt,
          durationSec: null,
          openApp: 'Terminal',
          acked: ackSet.has(key),
        });
      }
    }

    for (const s of sessions) {
      const isRemote = Boolean(s.hostId && s.hostId !== 'local');
      const ageMin = (nowMs - Date.parse(s.lastActivityAt)) / 60_000;
      const repo = isRemote ? null : this.findRepoForWorkspace(s.workspacePath, repos);
      const tokensUsed = getTokens(s);

      if (s.status === 'errored' && ageMin <= 720) {
        const key = `session_err:${s.id}:${s.lastActivityAt}`;
        allItems.push({
          id: key,
          bucket: 'p0_alert',
          kind: 'error_loop',
          priority: 'P0',
          runtime: s.runtime,
          hostId: s.hostId ?? 'local',
          hostLabel: s.hostLabel ?? getLocalHostLabel(),
          title: s.title,
          summary: s.preview || '会话最近一次模型响应异常中断',
          workspacePath: s.workspacePath,
          repoName: this.safeWorkspaceLabel(s.workspacePath, repo),
          gitBranch: s.gitBranch ?? repo?.branch ?? null,
          gitChangeSummary: this.buildGitChangeSummary(repo),
          model: s.model,
          tokensUsed,
          timestamp: s.lastActivityAt,
          durationSec: null,
          sessionId: s.id,
          resumeCommand: this.buildResumeCommand(s),
          openApp: this.buildOpenApp(s),
          acked: ackSet.has(key),
        });
      } else if (s.status === 'stalled' && ageMin <= 180) {
        const key = `session_stalled:${s.id}:${s.lastActivityAt}`;
        allItems.push({
          id: key,
          bucket: 'p0_alert',
          kind: 'session_stalled',
          priority: 'P1',
          runtime: s.runtime,
          hostId: s.hostId ?? 'local',
          hostLabel: s.hostLabel ?? getLocalHostLabel(),
          title: s.title,
          summary: `已 ${Math.round(ageMin)} 分钟无新输出 · ${s.preview || '建议检查是否卡在工具调用或等待确认'}`,
          workspacePath: s.workspacePath,
          repoName: this.safeWorkspaceLabel(s.workspacePath, repo),
          gitBranch: s.gitBranch ?? repo?.branch ?? null,
          gitChangeSummary: this.buildGitChangeSummary(repo),
          model: s.model,
          tokensUsed,
          timestamp: s.lastActivityAt,
          durationSec: Math.round(ageMin * 60),
          sessionId: s.id,
          resumeCommand: this.buildResumeCommand(s),
          openApp: this.buildOpenApp(s),
          acked: ackSet.has(key),
        });
      }
    }

    // --- P1: Waiting for human approval / answer / action ---
    for (const h of pendingHeals) {
      const key = `heal:${h.id}`;
      allItems.push({
        id: key,
        bucket: 'p1_waiting',
        kind: 'l2_approval',
        priority: 'P0',
        runtime: 'system',
        title: `待审批 L2：${h.title}`,
        summary: h.reason,
        workspacePath: null,
        repoName: null,
        gitBranch: null,
        gitChangeSummary: null,
        model: null,
        tokensUsed: 0,
        timestamp: h.createdAt,
        durationSec: null,
        healActionId: h.id,
        openApp: null,
        acked: false, // Pending approvals stay visible until approved or rejected
      });
    }

    for (const s of sessions) {
      if (s.status !== 'waiting_input') continue;
      const ageMin = (nowMs - Date.parse(s.lastActivityAt)) / 60_000;
      if (ageMin > 720) continue;
      const isRemote = Boolean(s.hostId && s.hostId !== 'local');
      const repo = isRemote ? null : this.findRepoForWorkspace(s.workspacePath, repos);
      const pendingQId =
        typeof s.sourceMeta.pendingQuestionId === 'string' && s.sourceMeta.pendingQuestionId
          ? s.sourceMeta.pendingQuestionId
          : null;
      const pendingQText =
        typeof s.sourceMeta.pendingQuestion === 'string' && s.sourceMeta.pendingQuestion
          ? s.sourceMeta.pendingQuestion
          : null;
      const pendingQCount =
        typeof s.sourceMeta.pendingQuestionCount === 'number' &&
        s.sourceMeta.pendingQuestionCount > 0
          ? s.sourceMeta.pendingQuestionCount
          : undefined;
      const concurrentRunning = s.sourceMeta.concurrentRunning === true ? true : undefined;
      const key = `session_wait:${s.id}:${pendingQId ?? s.lastActivityAt}`;
      allItems.push({
        id: key,
        bucket: 'p1_waiting',
        kind: 'session_waiting',
        priority: 'P1',
        runtime: s.runtime,
        hostId: s.hostId ?? 'local',
        hostLabel: s.hostLabel ?? getLocalHostLabel(),
        title: s.title,
        summary: pendingQText || String(s.sourceMeta.lastReply || s.preview || '等待你确认或回复下一步'),
        workspacePath: s.workspacePath,
        repoName: this.safeWorkspaceLabel(s.workspacePath, repo),
        gitBranch: s.gitBranch ?? repo?.branch ?? null,
        gitChangeSummary: this.buildGitChangeSummary(repo),
        model: s.model,
        tokensUsed: getTokens(s),
        timestamp: s.lastActivityAt,
        durationSec: null,
        sessionId: s.id,
        resumeCommand: this.buildResumeCommand(s),
        openApp: this.buildOpenApp(s),
        pendingQuestionCount: pendingQCount,
        concurrentRunning,
        acked: ackSet.has(key),
      });
    }

    for (const t of tasks) {
      if (!['NeedsHuman', 'Blocked', 'Stalled'].includes(t.status)) continue;
      const key = `task:${t.id}:${t.updatedAt}`;
      allItems.push({
        id: key,
        bucket: 'p1_waiting',
        kind: 'task_human',
        priority: t.priority,
        runtime: t.ownerAgent ?? 'system',
        title: t.title,
        summary: t.description || `任务状态：${t.status}（${t.category}）`,
        workspacePath: t.workspacePath,
        repoName: t.workspacePath ? path.basename(t.workspacePath) : null,
        gitBranch: null,
        gitChangeSummary: null,
        model: null,
        tokensUsed: 0,
        timestamp: t.updatedAt,
        durationSec: null,
        taskId: t.id,
        sessionId: t.linkedSessionId ?? undefined,
        openApp: t.workspacePath ? 'Terminal' : null,
        acked: ackSet.has(key),
      });
    }

    // --- P2: Recently completed deliveries (last 24h) ---
    let deliveredTodayCount = 0;
    for (const s of sessions) {
      if (s.status !== 'completed' || s.runtime === 'orca') continue;
      const ageH = (nowMs - Date.parse(s.lastActivityAt)) / 3600_000;
      if (ageH > 24) continue;
      const conclusion = String(s.sourceMeta.lastReply || s.preview || '').trim();
      if (!conclusion && s.stepCount < 2) continue;
      if (toShanghaiDateKey(s.lastActivityAt) === todayKey) {
        deliveredTodayCount += 1;
      }
      const isRemote = Boolean(s.hostId && s.hostId !== 'local');
      const repo = isRemote ? null : this.findRepoForWorkspace(s.workspacePath, repos);
      const key = `session_done:${s.id}:${s.lastActivityAt}`;
      allItems.push({
        id: key,
        bucket: 'p2_delivered',
        kind: 'session_completed',
        priority: 'P2',
        runtime: s.runtime,
        hostId: s.hostId ?? 'local',
        hostLabel: s.hostLabel ?? getLocalHostLabel(),
        title: s.title,
        summary: conclusion || '会话已完成并进入空闲状态',
        workspacePath: s.workspacePath,
        repoName: this.safeWorkspaceLabel(s.workspacePath, repo),
        gitBranch: s.gitBranch ?? repo?.branch ?? null,
        gitChangeSummary: this.buildGitChangeSummary(repo),
        model: s.model,
        tokensUsed: getTokens(s),
        timestamp: s.lastActivityAt,
        durationSec: null,
        sessionId: s.id,
        resumeCommand: this.buildResumeCommand(s),
        openApp: this.buildOpenApp(s),
        acked: ackSet.has(key),
      });
    }

    for (const r of runs) {
      if (r.status === 'completed' && r.finishedAt) {
        const ageH = (nowMs - Date.parse(r.finishedAt)) / 3600_000;
        if (ageH > 24) continue;
        const key = `run_done:${r.id}`;
        allItems.push({
          id: key,
          bucket: 'p2_delivered',
          kind: 'task_run',
          priority: 'P2',
          runtime: r.runtime,
          title: r.taskTitle,
          summary: r.outputSummary || '看板派发任务执行完成',
          workspacePath: r.workspacePath,
          repoName: path.basename(r.workspacePath),
          gitBranch: null,
          gitChangeSummary: null,
          model: null,
          tokensUsed: 0,
          timestamp: r.finishedAt,
          durationSec: r.durationMs ? Math.round(r.durationMs / 1000) : null,
          runId: r.id,
          taskId: r.taskId,
          openApp: 'Terminal',
          acked: ackSet.has(key),
        });
      }
    }

    // --- P3: Truly running right now ---
    for (const s of sessions) {
      if (s.status !== 'running') continue;
      const isRemote = Boolean(s.hostId && s.hostId !== 'local');
      const repo = isRemote ? null : this.findRepoForWorkspace(s.workspacePath, repos);
      allItems.push({
        id: `session_run:${s.id}`,
        bucket: 'p3_running',
        kind: 'session_running',
        priority: 'P2',
        runtime: s.runtime,
        hostId: s.hostId ?? 'local',
        hostLabel: s.hostLabel ?? getLocalHostLabel(),
        title: s.title,
        summary: s.preview || '正在执行中...',
        workspacePath: s.workspacePath,
        repoName: this.safeWorkspaceLabel(s.workspacePath, repo),
        gitBranch: s.gitBranch ?? repo?.branch ?? null,
        gitChangeSummary: this.buildGitChangeSummary(repo),
        model: s.model,
        tokensUsed: getTokens(s),
        timestamp: s.lastActivityAt,
        durationSec: s.lastUserInputAt
          ? Math.max(0, Math.round((nowMs - Date.parse(s.lastUserInputAt)) / 1000))
          : null,
        sessionId: s.id,
        resumeCommand: this.buildResumeCommand(s),
        openApp: this.buildOpenApp(s),
        acked: false,
      });
    }

    for (const r of runs) {
      if (r.status === 'running' || r.status === 'queued') {
        allItems.push({
          id: `run_active:${r.id}`,
          bucket: 'p3_running',
          kind: 'task_run',
          priority: 'P2',
          runtime: r.runtime,
          title: r.taskTitle,
          summary: r.logTail.slice(-180) || r.prompt.slice(0, 180),
          workspacePath: r.workspacePath,
          repoName: path.basename(r.workspacePath),
          gitBranch: null,
          gitChangeSummary: null,
          model: null,
          tokensUsed: 0,
          timestamp: r.startedAt,
          durationSec: Math.max(0, Math.round((nowMs - Date.parse(r.startedAt)) / 1000)),
          runId: r.id,
          taskId: r.taskId,
          openApp: 'Terminal',
          acked: false,
        });
      }
    }

    // Sort by bucket priority, then timestamp descending
    const bucketOrder = { p0_alert: 0, p1_waiting: 1, p2_delivered: 2, p3_running: 3 };
    allItems.sort((a, b) => {
      if (bucketOrder[a.bucket] !== bucketOrder[b.bucket]) {
        return bucketOrder[a.bucket] - bucketOrder[b.bucket];
      }
      return Date.parse(b.timestamp) - Date.parse(a.timestamp);
    });

    const ackedCount = allItems.filter((i) => i.acked).length;
    const visibleItems = options.includeAcked ? allItems : allItems.filter((i) => !i.acked);
    const activeItems = allItems.filter((i) => !i.acked);

    const commitsToday = Array.from(repos.values()).reduce((sum, r) => sum + r.commitsToday, 0);
    const runningNow = Array.from(runningCountByRuntime.values()).reduce((sum, c) => sum + c, 0);
    const alertsTotal = activeItems.filter((i) => i.bucket === 'p0_alert').length;

    return {
      generatedAt: new Date().toISOString(),
      kpis: {
        waitingForYou: activeItems.filter((i) => i.bucket === 'p1_waiting').length,
        runningNow,
        deliveredToday: deliveredTodayCount,
        commitsToday,
        servicesDown: runtimes.filter((r) => r.health === 'down').length + remoteServicesDown,
        alertsTotal,
        realHeals7d: this.deps.watchdog.countRealHeals(7),
        todayTokens: usage.todayTokens,
        cacheHitRate30d: usage.cacheHitRate30d,
      },
      runtimes: runtimePills,
      hosts: this.deps.remoteHosts?.getInboxHostPills(sessions) ?? [],
      items: visibleItems,
      ackedCount,
      lastWatchdogRunAt: this.deps.watchdog.getLastRunAt(),
      lastDigestPushedDate: this.getStateValue<string>('last_daily_digest_date'),
      lastDigestPushedAt: this.getStateValue<string>('last_daily_digest_pushed_at'),
      killSwitch: settings.killSwitch,
    };
  }

  async openLocalTarget(params: {
    kind: 'dir' | 'terminal' | 'app';
    workspacePath?: string;
    appName?: string;
  }): Promise<{ ok: boolean; message: string }> {
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      return { ok: false, message: '仅 macOS / Windows 本机支持直接拉起应用与目录' };
    }

    if (params.kind === 'app') {
      const app = String(params.appName ?? '');
      if (!ALLOWED_OPEN_APPS.has(app)) {
        return { ok: false, message: `不允许打开未在白名单内的应用: ${app}` };
      }

      if (process.platform === 'win32') {
        const localAppData = process.env.LOCALAPPDATA ?? path.join(this.homeDir, 'AppData', 'Local');
        if (app === 'Orca') {
          const orcaGui = path.join(localAppData, 'Programs', 'orca', 'Orca.exe');
          if (fs.existsSync(orcaGui) && spawnDetachedWindows(orcaGui, [])) {
            return { ok: true, message: '已切换至 Orca' };
          }
          return { ok: false, message: '未找到本机 Orca.exe 安装路径' };
        }
        if (app === 'Finder' || app === 'Explorer') {
          const ok = spawnDetachedWindows('explorer.exe', [this.homeDir]);
          return ok ? { ok: true, message: '已打开文件资源管理器' } : { ok: false, message: '无法打开文件资源管理器' };
        }
        if (app === 'Terminal') {
          if (spawnDetachedWindows('wt.exe', ['-d', this.homeDir])) {
            return { ok: true, message: '已打开 Windows Terminal' };
          }
          const ok = spawnDetachedWindows('cmd.exe', ['/c', 'start', '', 'powershell.exe']);
          return ok ? { ok: true, message: '已打开 PowerShell' } : { ok: false, message: '无法打开终端' };
        }
        if (app === 'Feishu' || app === 'Lark') {
          const candidates = [
            path.join(localAppData, 'Feishu', 'Feishu.exe'),
            path.join(localAppData, 'Lark', 'Lark.exe'),
          ];
          const bin = candidates.find((c) => fs.existsSync(c));
          if (bin && spawnDetachedWindows(bin, [])) {
            return { ok: true, message: `已切换至 ${path.basename(bin, '.exe')}` };
          }
          return { ok: false, message: '未找到本机飞书/Lark 客户端' };
        }
        return { ok: false, message: `暂不支持在 Windows 打开 ${app}` };
      }

      const res = await runExecFile('open', ['-a', app], { timeoutMs: 4000 });
      if (!res.ok && app === 'Feishu') {
        const larkRes = await runExecFile('open', ['-a', 'Lark'], { timeoutMs: 4000 });
        return larkRes.ok
          ? { ok: true, message: '已切换至飞书 (Lark)' }
          : { ok: false, message: larkRes.stderr || '无法打开飞书' };
      }
      return res.ok
        ? { ok: true, message: `已切换至 ${app}` }
        : { ok: false, message: res.stderr || `无法打开 ${app}` };
    }

    const rawPath = String(params.workspacePath ?? '').trim();
    if (!rawPath) {
      return { ok: false, message: '缺少 workspacePath' };
    }
    const resolved = path.resolve(rawPath);
    const allowedRoots = [
      this.homeDir,
      process.cwd(),
      ...getPresetWorkspaces(this.homeDir).map((w) => w.path),
      ...(process.env.AGENTHUB_ALLOWED_ROOTS ?? '')
        .split(path.delimiter)
        .map((s) => s.trim())
        .filter(Boolean),
    ];
    if (process.platform === 'win32') {
      const dataDir = path.join(this.homeDir, '.agenthub-pro');
      try {
        if (fs.existsSync(dataDir)) {
          const realDataDir = fs.realpathSync(dataDir);
          if (!isPathWithinRoot(realDataDir, this.homeDir)) {
            allowedRoots.push(realDataDir);
          }
        }
      } catch {
        // ignore junction/symlink resolution errors
      }
    }
    if (!allowedRoots.some((root) => isPathWithinRoot(resolved, root))) {
      return { ok: false, message: '安全限制：仅允许打开当前用户主目录或已配置工作区下的路径' };
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return { ok: false, message: `目录不存在: ${resolved}` };
    }

    if (process.platform === 'win32') {
      if (params.kind === 'terminal') {
        if (spawnDetachedWindows('wt.exe', ['-d', resolved])) {
          return { ok: true, message: `已在 Windows Terminal 打开 ${path.basename(resolved)}` };
        }
        const escaped = resolved.replace(/'/g, "''");
        const ok = spawnDetachedWindows('cmd.exe', [
          '/c',
          'start',
          '',
          'powershell.exe',
          '-NoExit',
          '-Command',
          `Set-Location -LiteralPath '${escaped}'`,
        ]);
        return ok
          ? { ok: true, message: `已在 PowerShell 打开 ${path.basename(resolved)}` }
          : { ok: false, message: '无法打开终端' };
      }
      const ok = spawnDetachedWindows('explorer.exe', [resolved]);
      return ok
        ? { ok: true, message: `已在资源管理器打开 ${path.basename(resolved)}` }
        : { ok: false, message: '无法打开资源管理器' };
    }

    const args = params.kind === 'terminal' ? ['-a', 'Terminal', resolved] : [resolved];
    const res = await runExecFile('open', args, { timeoutMs: 4000 });
    return res.ok
      ? {
          ok: true,
          message:
            params.kind === 'terminal'
              ? `已在 Terminal 打开 ${path.basename(resolved)}`
              : `已在 Finder 打开 ${path.basename(resolved)}`,
        }
      : { ok: false, message: res.stderr || '打开失败' };
  }

  async getDailyDigest(dateStr?: string): Promise<DailyDigestReport> {
    const dateKey =
      dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : toShanghaiDateKey(new Date());
    const runtimes = this.deps.runtimeRegistry.getCached();
    const rawSessions = this.deps.sessionService.list({ limit: 220 });
    const sessions = this.deduplicateSessions(rawSessions);
    const tasks = this.deps.taskService.list();
    const usage = this.deps.usageService.getSummary({ cacheTtlMs: 60_000 });
    const repos = await this.scanRelevantRepos(sessions, dateKey);

    const usageTokenById = new Map<string, number>();
    for (const ts of usage.topSessions) {
      usageTokenById.set(ts.id, ts.totalTokens);
      usageTokenById.set(`${ts.runtime}:${ts.id}`, ts.totalTokens);
    }

    const daySessions = sessions.filter(
      (s) => s.runtime !== 'orca' && toShanghaiDateKey(s.lastActivityAt) === dateKey
    );
    const completedDaySessions = daySessions.filter(
      (s) => s.status === 'completed' || s.status === 'idle'
    );

    const byRuntimeMap = new Map<RuntimeKind, { sessions: number; completed: number; tokens: number }>();
    for (const s of daySessions) {
      const cur = byRuntimeMap.get(s.runtime) ?? { sessions: 0, completed: 0, tokens: 0 };
      cur.sessions += 1;
      if (s.status === 'completed' || s.status === 'idle') cur.completed += 1;
      cur.tokens += Math.max(
        s.tokensUsed,
        usageTokenById.get(s.externalId) ?? 0,
        usageTokenById.get(s.id) ?? 0
      );
      byRuntimeMap.set(s.runtime, cur);
    }

    const dailyPoint = usage.dailySeries.find((p) => p.date === dateKey);
    const todayTokens = dailyPoint?.totalTokens ?? (dateKey === toShanghaiDateKey() ? usage.todayTokens : 0);
    const todayCost =
      dailyPoint?.estimatedCostUsd ?? (dateKey === toShanghaiDateKey() ? usage.todayEstimatedCostUsd : 0);

    const repoActivity = Array.from(repos.values())
      .filter((r) => r.commitsToday > 0 || r.dirtyFiles > 0)
      .sort((a, b) => b.commitsToday - a.commitsToday || b.dirtyFiles - a.dirtyFiles);
    const commitsToday = repoActivity.reduce((sum, r) => sum + r.commitsToday, 0);

    const tasksDoneToday = tasks.filter(
      (t) => t.status === 'Done' && toShanghaiDateKey(t.updatedAt) === dateKey
    ).length;

    const pendingHeals = this.deps.watchdog.listActions(15, 'pending_approval');
    const unresolved: DailyDigestReport['unresolved'] = [];
    for (const rt of runtimes) {
      if (rt.health === 'down') {
        unresolved.push({ kind: '服务离线', title: rt.name, reason: rt.summary, runtime: rt.id });
      }
    }
    for (const h of pendingHeals) {
      unresolved.push({ kind: 'L2 待审批', title: h.title, reason: h.reason, runtime: 'system' });
    }
    for (const s of daySessions) {
      if (s.status === 'waiting_input' || s.status === 'stalled' || s.status === 'errored') {
        unresolved.push({
          kind: s.status === 'waiting_input' ? '等你拍板' : s.status === 'stalled' ? '停滞' : '异常',
          title: s.title,
          reason: String(s.sourceMeta.lastReply || s.preview || '').slice(0, 140),
          runtime: s.runtime,
        });
      }
    }
    for (const t of tasks) {
      if (['NeedsHuman', 'Blocked', 'Stalled'].includes(t.status)) {
        unresolved.push({
          kind: t.status === 'NeedsHuman' ? '待人工' : '受阻任务',
          title: t.title,
          reason: t.description.slice(0, 120) || t.category,
          runtime: t.ownerAgent ?? 'task',
        });
      }
    }

    const highlights: DailyDigestSessionItem[] = daySessions
      .filter((s) => Boolean(s.sourceMeta.lastReply || s.preview))
      .slice(0, 10)
      .map((s) => ({
        id: s.id,
        runtime: s.runtime,
        hostId: s.hostId ?? 'local',
        hostLabel: s.hostLabel ?? getLocalHostLabel(),
        title: s.title,
        status: s.status,
        conclusion: String(s.sourceMeta.lastReply || s.preview || '').slice(0, 220),
        workspacePath: s.workspacePath,
        tokensUsed: Math.max(
          s.tokensUsed,
          usageTokenById.get(s.externalId) ?? 0,
          usageTokenById.get(s.id) ?? 0
        ),
        lastActivityAt: s.lastActivityAt,
      }));

    const topTokenSessions = usage.topSessions
      .filter((ts) => toShanghaiDateKey(ts.lastActivityAt) === dateKey)
      .slice(0, 5)
      .map((ts) => ({
        id: ts.id,
        runtime: ts.runtime,
        title: ts.title,
        tokens: ts.totalTokens,
        model: ts.model,
      }));

    const realHealsRow = this.deps.db.db
      .prepare(
        `SELECT COUNT(*) as c FROM heal_actions
         WHERE level IN ('L1','L2')
           AND action_kind NOT IN ('probe_stalled_session', 'diagnose_runtime_logs')
           AND status IN ('executed','approved')
           AND substr(datetime(created_at, '+8 hours'), 1, 10) = ?`
      )
      .get(dateKey) as { c: number } | undefined;
    const realHealsToday = realHealsRow?.c ?? 0;

    const servicesDownCount = runtimes.filter((r) => r.health === 'down').length;
    const headline =
      daySessions.length === 0 && commitsToday === 0
        ? `${dateKey} 今日较安静，暂无新增 Agent 会话或代码提交。`
        : `今日推进 ${daySessions.length} 个会话、产出 ${commitsToday} 次 Git 提交（涉及 ${repoActivity.length} 个仓库），消耗 ${formatCompactTokens(todayTokens)} tokens${unresolved.length > 0 ? `，尚有 ${unresolved.length} 项待跟进` : '，无阻塞项'}。`;

    // Build crisp Markdown for Feishu bot card & copy-to-clipboard
    const mdLines: string[] = [headline, ''];
    if (repoActivity.some((r) => r.commitsToday > 0)) {
      mdLines.push('**代码产出**');
      for (const r of repoActivity.filter((x) => x.commitsToday > 0).slice(0, 5)) {
        const subjects = r.latestCommits
          .slice(0, 3)
          .map((c) => `\`${c.hash}\` ${c.subject.slice(0, 48)}`)
          .join('；');
        mdLines.push(
          `- **${r.repoName}** (${r.branch}): ${r.commitsToday} 提交${r.dirtyFiles > 0 ? ` / ${r.dirtyFiles} 未提交` : ''} — ${subjects}`
        );
      }
      mdLines.push('');
    }
    if (highlights.length > 0) {
      mdLines.push('**重点会话结论**');
      for (const h of highlights.slice(0, 5)) {
        mdLines.push(
          `- [${h.runtime.toUpperCase()}] **${h.title.slice(0, 42)}**：${h.conclusion.slice(0, 110)}`
        );
      }
      mdLines.push('');
    }
    if (unresolved.length > 0) {
      mdLines.push(`**待跟进 / 需拍板 (${unresolved.length})**`);
      for (const u of unresolved.slice(0, 5)) {
        mdLines.push(`- [${u.kind}] **${u.title.slice(0, 44)}** — ${u.reason.slice(0, 80)}`);
      }
      mdLines.push('');
    }
    if (topTokenSessions.length > 0) {
      mdLines.push('**Token 消耗 Top 会话**');
      for (const t of topTokenSessions.slice(0, 3)) {
        mdLines.push(
          `- [${t.runtime.toUpperCase()}] ${t.title.slice(0, 38)}：**${formatCompactTokens(t.tokens)}** (${t.model})`
        );
      }
    }

    const lastDate = this.getStateValue<string>('last_daily_digest_date');
    const lastPushedAt = this.getStateValue<string>('last_daily_digest_pushed_at');

    return {
      date: dateKey,
      generatedAt: new Date().toISOString(),
      pushedAt: lastDate === dateKey ? lastPushedAt : null,
      headline,
      metrics: {
        activeSessionsToday: daySessions.length,
        completedSessionsToday: completedDaySessions.length,
        commitsToday,
        reposTouched: repoActivity.length,
        tasksDoneToday,
        pendingHumanCount: unresolved.length,
        servicesDownCount,
        realHealsToday,
        todayTokens,
        todayEstimatedCostUsd: todayCost,
        cacheHitRate30d: usage.cacheHitRate30d,
      },
      byRuntime: Array.from(byRuntimeMap.entries()).map(([runtime, v]) => ({
        runtime,
        ...v,
      })),
      repoActivity,
      highlights,
      unresolved,
      topTokenSessions,
      markdownBody: mdLines.join('\n').trim(),
    };
  }

  async pushDailyDigestToFeishu(options: {
    date?: string;
    force?: boolean;
  } = {}): Promise<{ ok: boolean; skipped?: boolean; reason?: string; report: DailyDigestReport }> {
    const report = await this.getDailyDigest(options.date);
    const lastDate = this.getStateValue<string>('last_daily_digest_date');
    if (!options.force && lastDate === report.date) {
      return { ok: true, skipped: true, reason: '今日复盘已推送过', report };
    }

    const res = await this.deps.notifier.notify({
      dedupKey: `daily_digest:${report.date}`,
      priority: 'P2',
      cardTemplate: 'indigo',
      title: `今日 Agent 战报 (${report.date})`,
      body: report.markdownBody,
      cardFields: [
        {
          label: '活跃 / 完成会话',
          value: `${report.metrics.activeSessionsToday} / ${report.metrics.completedSessionsToday}`,
        },
        {
          label: 'Git 提交 / 仓库',
          value: `${report.metrics.commitsToday} / ${report.metrics.reposTouched}`,
        },
        {
          label: '今日 Token / 缓存',
          value: `${formatCompactTokens(report.metrics.todayTokens)} (${report.metrics.cacheHitRate30d.toFixed(0)}%)`,
        },
        {
          label: '待拍板 / 真实自愈',
          value: `${report.metrics.pendingHumanCount} / ${report.metrics.realHealsToday}`,
        },
      ],
      force: Boolean(options.force),
    });

    const delivered =
      res.channels.botmuxFeishu.ok ||
      res.channels.macOs.ok ||
      (!res.channels.botmuxFeishu.attempted && !res.channels.macOs.attempted);

    if (delivered || options.force) {
      const nowIso = new Date().toISOString();
      this.setStateValue('last_daily_digest_date', report.date);
      this.setStateValue('last_daily_digest_pushed_at', nowIso);
      report.pushedAt = nowIso;
    }

    return {
      ok: delivered,
      reason: res.channels.botmuxFeishu.error ?? (res.dndSuppressed ? '处于免打扰时段' : undefined),
      report,
    };
  }

  async maybeRunScheduledDigest(now = new Date()): Promise<boolean> {
    const settings = this.deps.db.getSettings();
    if (!settings.dailyDigestEnabled || settings.killSwitch) return false;

    const clock = getShanghaiClock(now);
    const targetMinutes = settings.dailyDigestHour * 60 + settings.dailyDigestMinute;
    const currentMinutes = clock.hour * 60 + clock.minute;
    if (currentMinutes < targetMinutes) return false;

    const lastDate = this.getStateValue<string>('last_daily_digest_date');
    if (lastDate === clock.dateKey) return false;

    const report = await this.getDailyDigest(clock.dateKey);
    // Avoid sending empty pings on completely idle weekends unless there are unresolved items
    if (
      report.metrics.activeSessionsToday === 0 &&
      report.metrics.commitsToday === 0 &&
      report.metrics.pendingHumanCount === 0
    ) {
      this.setStateValue('last_daily_digest_date', clock.dateKey);
      return false;
    }

    const res = await this.pushDailyDigestToFeishu({ date: clock.dateKey, force: false });
    return res.ok && !res.skipped;
  }
}
