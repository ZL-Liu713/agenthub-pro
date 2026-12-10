import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ActionInboxSnapshot,
  AgentSession,
  DailyDigestComparison,
  DailyDigestRepoCommit,
  DailyDigestReport,
  DailyDigestSessionItem,
  DailyDigestUnresolvedItem,
  DailyDigestWorkstream,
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

const UUID_ONLY_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROGRAMMATIC_TITLE_RE =
  /^(?:本轮是程序发起的请求[-—]应答|完整回复会原样回传给调用方|<botmux_routing>|<SYSTEM_MESSAGE>|You are (?:a|an) (?:helper|subagent))/i;
const LOW_SIGNAL_CONCLUSION_RE =
  /^(?:正在调用\s+[a-z0-9_.,\s-]+|正在执行中\.{0,3}|执行中\s*\|?\s*$|等待自动唤醒[。.]?$|等待后台(?:子进程|定时|任务)[。.]?$|Timer acked\.?$|BOTMUX_NOTHING_TO_SEND$|NO_REPLY$|空转探活)$/i;

export function classifyDigestSessionSignal(input: {
  title: string;
  conclusion: string;
  status: string;
  projectName?: string | null;
  turnsToday?: number;
}): {
  cleanTitle: string;
  cleanConclusion: string;
  lowSignal: boolean;
  noiseReason: string | null;
} {
  const rawTitle = (input.title || '').replace(/\s+/g, ' ').trim();
  const rawConc = (input.conclusion || '').replace(/\s+/g, ' ').trim();
  const turns = input.turnsToday ?? 0;

  let cleanTitle = rawTitle;
  let noiseReason: string | null = null;
  let lowSignal = false;

  const isUuidTitle = UUID_ONLY_RE.test(rawTitle);
  const isProgrammatic = PROGRAMMATIC_TITLE_RE.test(rawTitle);
  const isTransientConc = !rawConc || LOW_SIGNAL_CONCLUSION_RE.test(rawConc);

  if (isProgrammatic) {
    // Strip boilerplate prefix to recover a readable title when possible
    const stripped = rawTitle
      .replace(/^本轮是程序发起的请求[-—]应答[：:]\s*/i, '')
      .replace(/^完整回复会原样回传给调用方[，,]?\s*/i, '')
      .replace(/^不显示在任何聊天里[。.]?\s*/i, '')
      .replace(/^按本[\s\S]{0,6}$/i, '')
      .trim();
    cleanTitle =
      stripped.length >= 8
        ? stripped.slice(0, 72)
        : input.projectName
          ? `${input.projectName} | 内部协作子任务`
          : '内部请求-应答子任务';
    if (input.status !== 'waiting_input' && input.status !== 'errored') {
      lowSignal = true;
      noiseReason = '程序内部请求-应答';
    }
  } else if (isUuidTitle) {
    cleanTitle = input.projectName
      ? `${input.projectName} (${rawTitle.slice(0, 8)})`
      : `未命名子会话 (${rawTitle.slice(0, 8)})`;
    if (isTransientConc && turns === 0 && input.status !== 'waiting_input') {
      lowSignal = true;
      noiseReason = '未命名子代理 / 工具调用中';
    }
  } else if (isTransientConc && turns === 0 && input.status !== 'waiting_input' && input.status !== 'errored') {
    lowSignal = true;
    noiseReason = rawConc.includes('唤醒') ? '定时等待 / 休眠' : '暂无实质结论';
  }

  // Strip raw trailing markdown link remnants in title
  cleanTitle = cleanTitle.replace(/\s*\[?https?:\/\/\S*$/g, '').trim() || rawTitle.slice(0, 48);

  return {
    cleanTitle: cleanTitle.slice(0, 90),
    cleanConclusion: rawConc,
    lowSignal,
    noiseReason,
  };
}

export function cleanDigestUnresolvedText(
  rawTitle: string,
  rawReason: string
): { title: string; reason: string; sourceTag?: string } {
  const flatTitle = (rawTitle || '')
    .replace(/\[?https?:\/\/\S+\]?/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[：:,，;；\s]+$/, '')
    .trim();
  const title = flatTitle.length > 56 ? `${flatTitle.slice(0, 56).trim()}…` : flatTitle || '未命名事项';

  let sourceTag: string | undefined;
  let r = (rawReason || '').replace(/\s+/g, ' ').trim();
  const srcMatch = r.match(/^来自\s+([A-Za-z0-9\u4e00-\u9fa5 _-]{2,24})(?:\s*\([^)]*\))?(?:\s*[·|]\s*Thread\s+[0-9a-f-]{6,})?\s*/i);
  if (srcMatch) {
    sourceTag = srcMatch[1].trim();
    r = r.slice(srcMatch[0].length).trim();
  }
  r = r.replace(/\[?https?:\/\/\S+\]?/g, '[文档链接]').replace(/\s+/g, ' ').trim();

  // Suppress redundant reason when it merely repeats the title prefix
  const normT = flatTitle.slice(0, 22).toLowerCase();
  const normR = r.slice(0, 22).toLowerCase();
  if (normT.length >= 10 && (normR === normT || r.toLowerCase().startsWith(normT))) {
    const rest = r.slice(flatTitle.length).replace(/^[：:，,。.\s]+/, '').trim();
    r = rest.length >= 8 ? rest : '';
  }

  return {
    title,
    reason: r.slice(0, 140),
    sourceTag,
  };
}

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

  private normalizeSessionTitlePrefix(raw: string): string {
    return (raw || '')
      .replace(/^\[(?:headless|botmux[^\]]*)\]\s*/i, '')
      .replace(/(?:…|\.{3,})\s*$/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  private getHistoryDayTokenSum(dateKey: string): number {
    try {
      const row = this.deps.db.db
        .prepare(
          'SELECT COALESCE(SUM(tokens_total), 0) AS t FROM history_session_days WHERE date = ?'
        )
        .get(dateKey) as { t?: number } | undefined;
      return Number(row?.t ?? 0);
    } catch {
      return 0;
    }
  }

  private deduplicateSessions(sessions: AgentSession[]): AgentSession[] {
    const cliIdsByHost = new Set<string>();
    const cliTitlesByHost = new Map<string, string[]>();
    for (const s of sessions) {
      if (s.runtime === 'agy' || s.runtime === 'claude' || s.runtime === 'codex') {
        const h = s.hostId ?? 'local';
        cliIdsByHost.add(`${h}::${s.externalId}`);
        const norm = this.normalizeSessionTitlePrefix(s.title);
        if (norm.length >= 10) {
          const arr = cliTitlesByHost.get(h) ?? [];
          arr.push(norm);
          cliTitlesByHost.set(h, arr);
        }
      }
    }
    return sessions.filter((s) => {
      if (s.runtime === 'botmux') {
        const h = s.hostId ?? 'local';
        const cliId = s.sourceMeta.cliSessionId;
        if (typeof cliId === 'string' && cliIdsByHost.has(`${h}::${cliId}`)) {
          return false;
        }
        const bNorm = this.normalizeSessionTitlePrefix(s.title);
        if (bNorm.length >= 10) {
          const hostTitles = cliTitlesByHost.get(h) ?? [];
          if (hostTitles.some((t) => t.startsWith(bNorm) || bNorm.startsWith(t))) {
            return false;
          }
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

    const [branchRes, emailRes, statusRes] = await Promise.all([
      runExecFile('git', ['-C', repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 2500 }),
      runExecFile('git', ['-C', repoRoot, 'config', 'user.email'], { timeoutMs: 1200 }),
      runExecFile('git', ['-C', repoRoot, 'status', '--porcelain'], { timeoutMs: 2500 }),
    ]);

    const authorEmail = emailRes.ok ? emailRes.stdout.trim() : '';
    const logArgs = [
      '-C',
      repoRoot,
      'log',
      `--since=${dateKey} 00:00:00`,
      `--until=${dateKey} 23:59:59`,
      '--no-merges',
      '--pretty=format:__CM__\t%h\t%s\t%ad',
      '--date=format:%H:%M',
      '--shortstat',
      '-n',
      '40',
    ];
    if (authorEmail) {
      logArgs.push('--fixed-strings', `--author=${authorEmail}`);
    }
    const logRes = await runExecFile('git', logArgs, { timeoutMs: 3000 });

    const commits: DailyDigestRepoCommit['latestCommits'] = [];
    let insertionsToday = 0;
    let deletionsToday = 0;
    let filesChangedToday = 0;
    if (logRes.ok) {
      for (const rawLine of logRes.stdout.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('__CM__\t')) {
          const [, hash, subject, time] = line.split('\t');
          if (hash && subject) {
            commits.push({ hash, subject, time: time ?? '' });
          }
        } else if (commits.length > 0 && /files?\s+changed/.test(line)) {
          const fm = line.match(/(\d+)\s+files?\s+changed/);
          const im = line.match(/(\d+)\s+insertions?\(\+\)/);
          const dm = line.match(/(\d+)\s+deletions?\(-\)/);
          const f = fm ? Number(fm[1]) : 0;
          const ins = im ? Number(im[1]) : 0;
          const del = dm ? Number(dm[1]) : 0;
          filesChangedToday += f;
          insertionsToday += ins;
          deletionsToday += del;
          const last = commits[commits.length - 1];
          if (last) {
            last.insertions = ins;
            last.deletions = del;
          }
        }
      }
    }

    const dirtyLines = statusRes.ok
      ? statusRes.stdout
          .split('\n')
          .map((l) => l.trimEnd())
          .filter((l) => l.trim().length > 0)
      : [];
    const dirtyFiles = dirtyLines.length;
    const dirtyPreview = dirtyLines.slice(0, 6).map((l) => l.trim().slice(0, 72));

    const data: DailyDigestRepoCommit = {
      repoName: path.basename(repoRoot),
      repoPath: repoRoot,
      branch: branchRes.ok ? branchRes.stdout.trim() || 'HEAD' : 'HEAD',
      commitsToday: commits.length,
      insertionsToday,
      deletionsToday,
      filesChangedToday,
      latestCommits: commits,
      dirtyFiles,
      dirtyPreview,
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

    // 1. Always include repos that already have recorded history commits on dateKey
    try {
      const histRepoRows = this.deps.db.db
        .prepare('SELECT DISTINCT repo_path FROM history_git_commits WHERE date = ?')
        .all(dateKey) as unknown as Array<{ repo_path?: string | null }>;
      for (const r of histRepoRows) {
        if (typeof r.repo_path === 'string' && r.repo_path.trim() && fs.existsSync(r.repo_path)) {
          candidates.add(r.repo_path);
        }
      }
    } catch {
      // table may not exist in minimal unit-test DBs
    }

    // 2. Include all Git repos directly under ~/projects sorted by newest activity (no 12-repo alphabetical truncation)
    const projectsDir = path.join(this.homeDir, 'projects');
    if (fs.existsSync(projectsDir)) {
      try {
        const projRepos: Array<{ full: string; mtimeMs: number }> = [];
        for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
          const full = path.join(projectsDir, entry.name);
          const gitDir = path.join(full, '.git');
          if (!fs.existsSync(gitDir)) continue;
          let mtimeMs = 0;
          try {
            const stGit = fs.statSync(gitDir);
            const stDir = fs.statSync(full);
            mtimeMs = Math.max(stGit.mtimeMs, stDir.mtimeMs);
            const idxPath = path.join(gitDir, 'index');
            if (fs.existsSync(idxPath)) {
              mtimeMs = Math.max(mtimeMs, fs.statSync(idxPath).mtimeMs);
            }
          } catch {
            // ignore
          }
          projRepos.push({ full, mtimeMs });
        }
        projRepos.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const pr of projRepos.slice(0, 24)) {
          candidates.add(pr.full);
        }
      } catch {
        // ignore
      }
    }

    // 3. Include active local session workspaces
    for (const s of sessions) {
      if (!s.workspacePath) continue;
      if (s.hostId && s.hostId !== 'local') continue;
      const ageH = (nowMs - Date.parse(s.lastActivityAt)) / 3600_000;
      if (ageH <= 36 || s.status === 'running' || s.status === 'waiting_input') {
        candidates.add(s.workspacePath);
      }
      if (candidates.size >= 32) break;
    }

    const byRoot = new Map<string, DailyDigestRepoCommit>();
    const results = await Promise.all(
      Array.from(candidates)
        .slice(0, 32)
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
    const unifiedTodayTokens = Math.max(usage.todayTokens, this.getHistoryDayTokenSum(todayKey));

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
        todayTokens: unifiedTodayTokens,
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
    const todayKey = toShanghaiDateKey(new Date());
    const dateKey =
      dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : todayKey;
    const isToday = dateKey === todayKey;
    const nowMs = Date.now();
    const runtimes = this.deps.runtimeRegistry.getCached();
    const rawSessions = this.deps.sessionService.list({ limit: 220 });
    const sessions = this.deduplicateSessions(rawSessions);
    const tasks = this.deps.taskService.list();
    const usage = this.deps.usageService.getSummary({ cacheTtlMs: 60_000 });
    const repos = await this.scanRelevantRepos(sessions, dateKey);

    interface HistDayRow {
      host_id: string;
      host_label: string;
      runtime: string;
      session_id: string;
      title: string;
      workspace_path: string | null;
      model: string | null;
      is_new: number;
      is_final_day: number;
      turns_completed: number;
      turns_failed: number;
      tokens_total: number;
      estimated_cost_usd: number;
      duration_ms: number;
      sample_prompt: string | null;
      last_conclusion: string | null;
      last_activity_at: string;
    }
    let histRows: HistDayRow[] = [];
    const hourlyTurns = new Array<number>(24).fill(0);
    let comparison: DailyDigestComparison | undefined;
    try {
      histRows = this.deps.db.db
        .prepare(
          `SELECT host_id, host_label, runtime, session_id, title, workspace_path, model,
                  is_new, is_final_day, turns_completed, turns_failed, tokens_total,
                  estimated_cost_usd, duration_ms, sample_prompt, last_conclusion, last_activity_at
           FROM history_session_days
           WHERE date = ?
           ORDER BY tokens_total DESC, turns_completed DESC`
        )
        .all(dateKey) as unknown as HistDayRow[];

      const hrRows = this.deps.db.db
        .prepare(
          `SELECT hour, SUM(turns) AS t
           FROM history_hourly_turns
           WHERE date = ?
           GROUP BY hour`
        )
        .all(dateKey) as unknown as Array<{ hour: number; t: number }>;
      for (const hr of hrRows) {
        if (hr.hour >= 0 && hr.hour < 24) hourlyTurns[hr.hour] = Number(hr.t ?? 0);
      }

      const prevAggRows = this.deps.db.db
        .prepare(
          `SELECT date,
                  COUNT(*) AS sess,
                  SUM(turns_completed) AS turns,
                  SUM(tokens_total) AS tokens
           FROM history_session_days
           WHERE date < ?
           GROUP BY date
           ORDER BY date DESC
           LIMIT 90`
        )
        .all(dateKey) as unknown as Array<{ date: string; sess: number; turns: number; tokens: number }>;

      const commitAggRows = this.deps.db.db
        .prepare(
          `SELECT date, COUNT(*) AS c
           FROM history_git_commits
           WHERE date < ?
           GROUP BY date`
        )
        .all(dateKey) as unknown as Array<{ date: string; c: number }>;
      const commitByDate = new Map<string, number>(
        commitAggRows.map((r) => [r.date, Number(r.c ?? 0)])
      );

      const recent7 = prevAggRows.filter((r) => r.turns > 0 || r.sess > 0).slice(0, 7);
      const prevRow = prevAggRows[0] ?? null;
      const d7 = recent7.length;

      const activeSet = new Set<string>(prevAggRows.map((r) => r.date));
      if (histRows.length > 0) activeSet.add(dateKey);
      const allActiveDates = Array.from(activeSet).sort();
      let longestStreak = 0;
      let run = 0;
      let lastMs: number | null = null;
      for (const ds of allActiveDates) {
        const ms = Date.parse(`${ds}T00:00:00Z`);
        if (lastMs !== null && Math.round((ms - lastMs) / 86_400_000) === 1) {
          run += 1;
        } else {
          run = 1;
        }
        if (run > longestStreak) longestStreak = run;
        lastMs = ms;
      }
      let currentStreak = 0;
      let cursorMs = Date.parse(`${dateKey}T00:00:00Z`);
      if (!activeSet.has(dateKey)) cursorMs -= 86_400_000;
      while (activeSet.has(new Date(cursorMs).toISOString().slice(0, 10))) {
        currentStreak += 1;
        cursorMs -= 86_400_000;
      }

      const shClock = getShanghaiClock(new Date(nowMs));
      const paceLabel = !isToday
        ? '全日归档'
        : shClock.hour < 12
          ? '上午推进中'
          : shClock.hour < 18
            ? '下午推进中'
            : '晚间收口期';

      comparison = {
        prevDate: prevRow?.date ?? null,
        prevTurns: Number(prevRow?.turns ?? 0),
        prevSessions: Number(prevRow?.sess ?? 0),
        prevCommits: prevRow ? (commitByDate.get(prevRow.date) ?? 0) : 0,
        prevTokens: Number(prevRow?.tokens ?? 0),
        avg7dTurns: d7 > 0 ? Math.round(recent7.reduce((s, r) => s + Number(r.turns), 0) / d7) : 0,
        avg7dSessions:
          d7 > 0 ? Math.round((recent7.reduce((s, r) => s + Number(r.sess), 0) / d7) * 10) / 10 : 0,
        avg7dCommits:
          d7 > 0
            ? Math.round((recent7.reduce((s, r) => s + (commitByDate.get(r.date) ?? 0), 0) / d7) * 10) / 10
            : 0,
        avg7dTokens: d7 > 0 ? Math.round(recent7.reduce((s, r) => s + Number(r.tokens), 0) / d7) : 0,
        avg7dDays: d7,
        currentStreakDays: currentStreak,
        longestStreakDays: longestStreak,
        paceLabel,
      };
    } catch {
      // history tables may be absent in minimal test schemas
    }

    const histByKey = new Map<string, HistDayRow>();
    const histBySid = new Map<string, HistDayRow>();
    for (const hr of histRows) {
      histByKey.set(`${hr.host_id}:${hr.runtime}:${hr.session_id}`, hr);
      if (!histBySid.has(hr.session_id)) histBySid.set(hr.session_id, hr);
    }

    const daySessions = sessions.filter(
      (s) => s.runtime !== 'orca' && toShanghaiDateKey(s.lastActivityAt) === dateKey
    );

    const resolveProjectName = (ws: string | null, fallbackRepo?: DailyDigestRepoCommit | null): string | null => {
      if (fallbackRepo) return fallbackRepo.repoName;
      if (!ws || !ws.trim()) return null;
      const trimmed = ws.trim().replace(/[\\/]+$/, '');
      const homeNorm = path.resolve(this.homeDir).replace(/[\\/]+$/, '');
      if (
        trimmed === homeNorm ||
        trimmed === '/' ||
        /^\/(?:Users|home)\/[^/]+$/i.test(trimmed) ||
        /^[A-Za-z]:\\Users\\[^\\]+$/i.test(trimmed)
      ) {
        return null;
      }
      const base = path.basename(trimmed);
      if (!base || base === '.' || base === '~') return null;
      return base;
    };

    const seenMergedKeys = new Set<string>();
    const seenTitlePrefixesByHost = new Map<string, string[]>();
    const allDigestItems: DailyDigestSessionItem[] = [];
    for (const s of daySessions) {
      const hostId = s.hostId ?? 'local';
      const hostLabel = s.hostLabel ?? getLocalHostLabel();
      const hr = histByKey.get(`${hostId}:${s.runtime}:${s.externalId}`) ?? histBySid.get(s.externalId);
      const hasHistActivity = Boolean(hr && (hr.turns_completed > 0 || hr.tokens_total > 0));
      // Exclude dormant idle sessions (e.g. long-lived botmux tmux/headless wrappers stamped by probe)
      // unless history_session_days records real turns or tokens for dateKey.
      if (s.status === 'idle' && !hasHistActivity) {
        continue;
      }
      if (hr) seenMergedKeys.add(`${hr.host_id}:${hr.runtime}:${hr.session_id}`);
      const repo = hostId === 'local' ? this.findRepoForWorkspace(s.workspacePath, repos) : null;
      const projectName = resolveProjectName(s.workspacePath ?? hr?.workspace_path ?? null, repo);
      const rawConclusion = String(
        s.sourceMeta.pendingQuestion || s.sourceMeta.lastReply || hr?.last_conclusion || s.preview || ''
      ).trim();
      const signal = classifyDigestSessionSignal({
        title: s.title,
        conclusion: rawConclusion,
        status: s.status,
        projectName,
        turnsToday: hr?.turns_completed ?? 0,
      });
      const tokensToday = hr ? Number(hr.tokens_total ?? 0) : 0;
      if (s.runtime !== 'botmux') {
        const norm = this.normalizeSessionTitlePrefix(s.title);
        if (norm.length >= 10) {
          const arr = seenTitlePrefixesByHost.get(hostId) ?? [];
          arr.push(norm);
          seenTitlePrefixesByHost.set(hostId, arr);
        }
      }
      allDigestItems.push({
        id: s.id,
        runtime: s.runtime,
        hostId,
        hostLabel,
        title: signal.cleanTitle,
        status: s.status,
        conclusion: signal.cleanConclusion.slice(0, 260),
        samplePrompt: hr?.sample_prompt ? hr.sample_prompt.slice(0, 140) : null,
        projectName,
        workspacePath: s.workspacePath ?? hr?.workspace_path ?? null,
        model: s.model ?? hr?.model ?? null,
        tokensUsed: tokensToday > 0 ? tokensToday : s.tokensUsed,
        tokensScope: tokensToday > 0 ? 'today' : 'lifetime',
        turnsToday: hr?.turns_completed ?? 0,
        durationMs: hr?.duration_ms ?? 0,
        isNew: Boolean(hr?.is_new),
        isFinalDay: Boolean(hr?.is_final_day),
        resumeCommand: this.buildResumeCommand(s),
        lowSignal: signal.lowSignal,
        noiseReason: signal.noiseReason,
        lastActivityAt: s.lastActivityAt,
      });
    }

    for (const hr of histRows) {
      const k = `${hr.host_id}:${hr.runtime}:${hr.session_id}`;
      if (seenMergedKeys.has(k)) continue;
      if (hr.turns_completed === 0 && hr.tokens_total === 0) continue;
      if (hr.runtime === 'botmux') {
        const bNorm = this.normalizeSessionTitlePrefix(hr.title || '');
        const hostTitles = seenTitlePrefixesByHost.get(hr.host_id) ?? [];
        if (bNorm.length >= 10 && hostTitles.some((t) => t.startsWith(bNorm) || bNorm.startsWith(t))) {
          continue;
        }
      }
      const rt = (['agy', 'codex', 'claude', 'botmux', 'orca', 'cc-connect'].includes(hr.runtime)
        ? hr.runtime
        : 'agy') as RuntimeKind;
      const projectName = resolveProjectName(hr.workspace_path);
      const rawConclusion = String(hr.last_conclusion || hr.sample_prompt || '').trim();
      const signal = classifyDigestSessionSignal({
        title: hr.title || hr.session_id,
        conclusion: rawConclusion,
        status: 'completed',
        projectName,
        turnsToday: hr.turns_completed,
      });
      allDigestItems.push({
        id: `${hr.host_id === 'local' ? '' : `remote:${hr.host_id}:`}${hr.runtime}:${hr.session_id}`,
        runtime: rt,
        hostId: hr.host_id,
        hostLabel: hr.host_label || (hr.host_id === 'local' ? getLocalHostLabel() : hr.host_id),
        title: signal.cleanTitle,
        status: 'completed',
        conclusion: signal.cleanConclusion.slice(0, 260),
        samplePrompt: hr.sample_prompt ? hr.sample_prompt.slice(0, 140) : null,
        projectName,
        workspacePath: hr.workspace_path,
        model: hr.model,
        tokensUsed: Number(hr.tokens_total ?? 0),
        tokensScope: 'today',
        turnsToday: hr.turns_completed,
        durationMs: hr.duration_ms,
        isNew: Boolean(hr.is_new),
        isFinalDay: Boolean(hr.is_final_day),
        resumeCommand:
          hr.runtime === 'agy'
            ? `agy --resume ${hr.session_id}`
            : hr.runtime === 'codex'
              ? `codex resume ${hr.session_id}`
              : hr.runtime === 'claude'
                ? `claude --resume ${hr.session_id}`
                : null,
        lowSignal: signal.lowSignal,
        noiseReason: signal.noiseReason,
        lastActivityAt: hr.last_activity_at,
      });
    }

    const scoreHighlight = (h: DailyDigestSessionItem): number => {
      let sc = 0;
      if (h.status === 'waiting_input' || h.status === 'errored') sc += 500;
      else if (h.status === 'completed') sc += 320;
      else if (h.status === 'running') sc += 240;
      else sc += 100;
      sc += Math.min(200, (h.turnsToday ?? 0) * 28);
      if (h.tokensScope === 'today') sc += Math.min(120, Math.log10(Math.max(1, h.tokensUsed)) * 14);
      if (h.conclusion.length >= 24) sc += 40;
      return sc;
    };

    const substantive = allDigestItems
      .filter((h) => !h.lowSignal && Boolean(h.conclusion || (h.turnsToday ?? 0) > 0))
      .sort((a, b) => scoreHighlight(b) - scoreHighlight(a) || b.lastActivityAt.localeCompare(a.lastActivityAt));
    const lowSignalHighlights = allDigestItems
      .filter((h) => h.lowSignal)
      .slice(0, 12);
    const highlights = substantive.slice(0, 18);

    // Single source of truth: activeSessionsToday === sum(byRuntime.sessions) === sum(byHost.sessions)
    const activeSessionsToday = allDigestItems.length;
    const completedSessionsToday = allDigestItems.filter(
      (s) => s.status === 'completed' || s.status === 'idle'
    ).length;
    const runningSessionsToday = allDigestItems.filter((s) => s.status === 'running').length;

    const histTokensSum = histRows.reduce((s, r) => s + Number(r.tokens_total ?? 0), 0);
    const histCostSum = histRows.reduce((s, r) => s + Number(r.estimated_cost_usd ?? 0), 0);
    const completedTurnsToday = histRows.reduce((s, r) => s + Number(r.turns_completed ?? 0), 0);
    const failedTurnsToday = histRows.reduce((s, r) => s + Number(r.turns_failed ?? 0), 0);
    const activeDurationMsToday = histRows.reduce((s, r) => s + Number(r.duration_ms ?? 0), 0);

    const dailyPoint = usage.dailySeries.find((p) => p.date === dateKey);
    const usageTodayTokens = dailyPoint?.totalTokens ?? (isToday ? usage.todayTokens : 0);
    const usageTodayCost =
      dailyPoint?.estimatedCostUsd ?? (isToday ? usage.todayEstimatedCostUsd : 0);
    const todayTokens = histTokensSum > 0 ? Math.max(usageTodayTokens, histTokensSum) : usageTodayTokens;
    const todayCost =
      Math.round((histCostSum > 0 ? histCostSum : usageTodayCost) * 100) / 100;

    const byRuntimeMap = new Map<
      RuntimeKind,
      { sessions: number; completed: number; turns: number; tokens: number }
    >();
    const byHostMap = new Map<
      string,
      { hostId: string; hostLabel: string; sessions: number; turns: number; tokens: number }
    >();
    for (const item of allDigestItems) {
      const curRt = byRuntimeMap.get(item.runtime) ?? {
        sessions: 0,
        completed: 0,
        turns: 0,
        tokens: 0,
      };
      curRt.sessions += 1;
      if (item.status === 'completed' || item.status === 'idle') curRt.completed += 1;
      curRt.turns += item.turnsToday ?? 0;
      if (item.tokensScope === 'today') curRt.tokens += item.tokensUsed;
      byRuntimeMap.set(item.runtime, curRt);

      const hId = item.hostId ?? 'local';
      const hLbl = item.hostLabel ?? getLocalHostLabel();
      const curH = byHostMap.get(hId) ?? {
        hostId: hId,
        hostLabel: hLbl,
        sessions: 0,
        turns: 0,
        tokens: 0,
      };
      curH.sessions += 1;
      curH.turns += item.turnsToday ?? 0;
      if (item.tokensScope === 'today') curH.tokens += item.tokensUsed;
      byHostMap.set(hId, curH);
    }

    const repoActivity = Array.from(repos.values())
      .filter((r) => r.commitsToday > 0 || (isToday && r.dirtyFiles > 0))
      .sort((a, b) => b.commitsToday - a.commitsToday || b.dirtyFiles - a.dirtyFiles);
    const commitsToday = repoActivity.reduce((sum, r) => sum + r.commitsToday, 0);
    const insertionsToday = repoActivity.reduce((sum, r) => sum + (r.insertionsToday ?? 0), 0);
    const deletionsToday = repoActivity.reduce((sum, r) => sum + (r.deletionsToday ?? 0), 0);
    const dirtyReposCount = repoActivity.filter((r) => r.dirtyFiles > 0).length;

    const tasksDoneToday = tasks.filter(
      (t) => t.status === 'Done' && toShanghaiDateKey(t.updatedAt) === dateKey
    ).length;

    const ackSet = this.getAckSet();
    let ackedBlockersCount = 0;
    const pendingHeals = this.deps.watchdog.listActions(15, 'pending_approval');
    const unresolved: DailyDigestUnresolvedItem[] = [];
    for (const rt of runtimes) {
      if (rt.health === 'down') {
        const ackKey = `daemon:${rt.id}:${rt.checkedAt.slice(0, 13)}`;
        if (ackSet.has(ackKey)) {
          ackedBlockersCount += 1;
          continue;
        }
        unresolved.push({
          id: `rt:${rt.id}`,
          kind: '服务离线',
          title: rt.name,
          reason: rt.summary,
          runtime: rt.id,
          priority: 'P0',
          ageDays: 0,
          isHistoricalBacklog: false,
        });
      }
    }
    for (const h of pendingHeals) {
      unresolved.push({
        id: `heal:${h.id}`,
        kind: 'L2 待审批',
        title: h.title,
        reason: h.reason,
        runtime: 'system',
        priority: 'P0',
        ageDays: 0,
        isHistoricalBacklog: false,
      });
    }
    for (const s of daySessions) {
      if (s.status === 'waiting_input' || s.status === 'stalled' || s.status === 'errored') {
        const pendingQId =
          typeof s.sourceMeta.pendingQuestionId === 'string' && s.sourceMeta.pendingQuestionId
            ? s.sourceMeta.pendingQuestionId
            : null;
        const ackKey =
          s.status === 'waiting_input'
            ? `session_wait:${s.id}:${pendingQId ?? s.lastActivityAt}`
            : s.status === 'stalled'
              ? `session_stalled:${s.id}:${s.lastActivityAt}`
              : `session_err:${s.id}:${s.lastActivityAt}`;
        if (ackSet.has(ackKey)) {
          ackedBlockersCount += 1;
          continue;
        }
        const cleaned = cleanDigestUnresolvedText(
          s.title,
          String(s.sourceMeta.pendingQuestion || s.sourceMeta.lastReply || s.preview || '')
        );
        unresolved.push({
          id: `sess:${s.id}`,
          kind: s.status === 'waiting_input' ? '等你拍板' : s.status === 'stalled' ? '停滞' : '异常',
          title: cleaned.title,
          reason: cleaned.reason,
          runtime: s.runtime,
          priority: s.status === 'errored' ? 'P0' : 'P1',
          sessionId: s.id,
          hostLabel: s.hostLabel ?? getLocalHostLabel(),
          projectName: resolveProjectName(s.workspacePath),
          ageDays: 0,
          isHistoricalBacklog: false,
          resumeCommand: this.buildResumeCommand(s),
        });
      }
    }
    for (const t of tasks) {
      if (['NeedsHuman', 'Blocked', 'Stalled'].includes(t.status)) {
        const ackKey = `task:${t.id}:${t.updatedAt}`;
        if (ackSet.has(ackKey)) {
          ackedBlockersCount += 1;
          continue;
        }
        const refMs = Date.parse(t.updatedAt || t.createdAt);
        const ageDays = Number.isFinite(refMs)
          ? Math.max(0, Math.floor((nowMs - refMs) / 86_400_000))
          : 0;
        const cleaned = cleanDigestUnresolvedText(t.title, t.description || t.category);
        unresolved.push({
          id: `task:${t.id}`,
          kind: t.status === 'NeedsHuman' ? '待人工' : '受阻任务',
          title: cleaned.title,
          reason: cleaned.reason,
          sourceTag: cleaned.sourceTag,
          runtime: t.ownerAgent ?? 'task',
          priority: t.priority,
          taskId: t.id,
          projectName: resolveProjectName(t.workspacePath),
          ageDays,
          isHistoricalBacklog: ageDays >= 2,
        });
      }
    }
    const todayBlockersCount = unresolved.filter((u) => !u.isHistoricalBacklog).length;
    const backlogBlockersCount = unresolved.filter((u) => u.isHistoricalBacklog).length;

    const todayDenominator = Math.max(1, todayTokens, histTokensSum);
    let topTokenSessions: DailyDigestReport['topTokenSessions'] = [];
    if (histRows.length > 0) {
      topTokenSessions = histRows
        .filter((hr) => hr.tokens_total > 0)
        .slice(0, 6)
        .map((hr) => {
          const projectName = resolveProjectName(hr.workspace_path);
          const sig = classifyDigestSessionSignal({
            title: hr.title || hr.session_id,
            conclusion: hr.last_conclusion || '',
            status: 'completed',
            projectName,
            turnsToday: hr.turns_completed,
          });
          return {
            id: `${hr.host_id}:${hr.runtime}:${hr.session_id}`,
            runtime: hr.runtime,
            hostLabel: hr.host_label || (hr.host_id === 'local' ? getLocalHostLabel() : hr.host_id),
            title: sig.cleanTitle,
            tokens: Number(hr.tokens_total),
            turns: hr.turns_completed,
            sharePercent: Math.min(100, Math.round((Number(hr.tokens_total) / todayDenominator) * 1000) / 10),
            scope: 'today' as const,
            model: hr.model || hr.runtime.toUpperCase(),
          };
        });
    } else {
      topTokenSessions = usage.topSessions
        .filter((ts) => toShanghaiDateKey(ts.lastActivityAt) === dateKey)
        .slice(0, 6)
        .map((ts) => ({
          id: ts.id,
          runtime: ts.runtime,
          hostLabel: getLocalHostLabel(),
          title: ts.title,
          tokens: ts.totalTokens,
          turns: ts.turns,
          scope: 'lifetime' as const,
          model: ts.model,
        }));
    }

    const wsMap = new Map<
      string,
      {
        id: string;
        name: string;
        hosts: Set<string>;
        runtimes: Set<string>;
        commitsCount: number;
        insertions: number;
        deletions: number;
        dirtyFiles: number;
        turnsCount: number;
        tokensToday: number;
        sessionCount: number;
        completedSessionCount: number;
        hasRunning: boolean;
        hasWaiting: boolean;
        lastActivityAt: string;
        repoNames: string[];
        sessionIds: string[];
        unresolvedIndices: number[];
      }
    >();

    const normalizeWsKey = (rawName: string): string =>
      rawName
        .toLowerCase()
        .replace(/[\s_-]+/g, '')
        .slice(0, 36);

    const getOrCreateWs = (displayName: string, fallbackKey?: string) => {
      const key = fallbackKey || normalizeWsKey(displayName) || 'misc';
      let cur = wsMap.get(key);
      if (!cur) {
        cur = {
          id: `ws:${key}`,
          name: displayName,
          hosts: new Set(),
          runtimes: new Set(),
          commitsCount: 0,
          insertions: 0,
          deletions: 0,
          dirtyFiles: 0,
          turnsCount: 0,
          tokensToday: 0,
          sessionCount: 0,
          completedSessionCount: 0,
          hasRunning: false,
          hasWaiting: false,
          lastActivityAt: `${dateKey}T00:00:00.000Z`,
          repoNames: [],
          sessionIds: [],
          unresolvedIndices: [],
        };
        wsMap.set(key, cur);
      }
      return cur;
    };

    for (const repo of repoActivity) {
      const ws = getOrCreateWs(repo.repoName);
      ws.hosts.add(getLocalHostLabel());
      ws.commitsCount += repo.commitsToday;
      ws.insertions += repo.insertionsToday ?? 0;
      ws.deletions += repo.deletionsToday ?? 0;
      ws.dirtyFiles += repo.dirtyFiles;
      ws.repoNames.push(repo.repoName);
    }

    for (const h of highlights) {
      const matchName = h.projectName || h.title.slice(0, 32);
      const key = h.projectName
        ? normalizeWsKey(h.projectName)
        : `topic:${normalizeWsKey(h.title.slice(0, 28))}`;
      const ws = getOrCreateWs(matchName, key);
      if (h.hostLabel) ws.hosts.add(h.hostLabel);
      ws.runtimes.add(h.runtime);
      ws.sessionCount += 1;
      if (h.status === 'completed' || h.status === 'idle') ws.completedSessionCount += 1;
      if (h.status === 'running') ws.hasRunning = true;
      if (h.status === 'waiting_input' || h.status === 'errored') ws.hasWaiting = true;
      ws.turnsCount += h.turnsToday ?? 0;
      if (h.tokensScope === 'today') ws.tokensToday += h.tokensUsed;
      if (h.lastActivityAt > ws.lastActivityAt) ws.lastActivityAt = h.lastActivityAt;
      ws.sessionIds.push(h.id);
    }

    unresolved.forEach((u, idx) => {
      const targetKey = u.projectName ? normalizeWsKey(u.projectName) : '';
      let matched = targetKey ? wsMap.get(targetKey) : undefined;
      if (!matched) {
        const uNorm = normalizeWsKey(u.title);
        for (const [k, cand] of wsMap) {
          if (k.length >= 4 && !k.startsWith('topic:') && (uNorm.includes(k) || k.includes(uNorm.slice(0, 8)))) {
            matched = cand;
            break;
          }
        }
      }
      if (matched) {
        matched.unresolvedIndices.push(idx);
        if (!u.isHistoricalBacklog) matched.hasWaiting = true;
      }
    });

    const workstreams: DailyDigestWorkstream[] = Array.from(wsMap.values())
      .map((w) => {
        const status: DailyDigestWorkstream['status'] = w.hasWaiting
          ? 'blocked'
          : w.commitsCount > 0 && !w.hasRunning
            ? 'shipped'
            : w.hasRunning
              ? 'in_progress'
              : w.commitsCount > 0 || w.completedSessionCount > 0
                ? 'shipped'
                : 'review';
        return {
          id: w.id,
          name: w.name,
          status,
          hosts: Array.from(w.hosts),
          runtimes: Array.from(w.runtimes),
          commitsCount: w.commitsCount,
          insertions: w.insertions,
          deletions: w.deletions,
          dirtyFiles: w.dirtyFiles,
          turnsCount: w.turnsCount,
          tokensToday: w.tokensToday,
          sessionCount: w.sessionCount,
          completedSessionCount: w.completedSessionCount,
          unresolvedCount: w.unresolvedIndices.length,
          lastActivityAt: w.lastActivityAt,
          repoNames: w.repoNames,
          sessionIds: w.sessionIds,
          unresolvedIndices: w.unresolvedIndices,
        };
      })
      .sort((a, b) => {
        const score = (x: DailyDigestWorkstream) =>
          (x.commitsCount > 0 ? 400 : 0) +
          x.commitsCount * 50 +
          (x.status === 'blocked' ? 300 : 0) +
          x.turnsCount * 35 +
          x.sessionCount * 20 +
          (x.dirtyFiles > 0 ? 15 : 0);
        return score(b) - score(a) || b.tokensToday - a.tokensToday;
      });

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
    const churnText =
      insertionsToday > 0 || deletionsToday > 0
        ? ` (+${insertionsToday}/-${deletionsToday})`
        : '';
    const turnsText = completedTurnsToday > 0 ? `，解决 ${completedTurnsToday} 轮需求` : '';
    const sessionBreakdown =
      runningSessionsToday > 0
        ? `${activeSessionsToday} 有效会话：${completedSessionsToday} 已交付 | ${runningSessionsToday} 在跑`
        : `${activeSessionsToday} 有效会话（${completedSessionsToday} 已交付）`;
    const blockerText =
      todayBlockersCount > 0
        ? `，${todayBlockersCount} 项待拍板${backlogBlockersCount > 0 ? `（另 ${backlogBlockersCount} 项历史积压）` : ''}`
        : backlogBlockersCount > 0
          ? `，无新增阻塞（${backlogBlockersCount} 项历史积压）`
          : ackedBlockersCount > 0
            ? `，无待拍板项（${ackedBlockersCount} 项已处理）`
            : '，无阻塞项';
    const headline =
      activeSessionsToday === 0 && commitsToday === 0
        ? `${dateKey} 当日较安静，暂无新增 Agent 会话或代码提交。`
        : `${isToday ? '今日' : dateKey}推进 ${workstreams.length} 个主题（${sessionBreakdown}${turnsText}）、产出 ${commitsToday} 次 Git 提交${churnText}，当日消耗 ${formatCompactTokens(todayTokens)} tokens${blockerText}。`;

    const mdLines: string[] = [headline, ''];
    if (repoActivity.some((r) => r.commitsToday > 0)) {
      mdLines.push('**代码产出**');
      for (const r of repoActivity.filter((x) => x.commitsToday > 0).slice(0, 6)) {
        const diff =
          (r.insertionsToday ?? 0) > 0 || (r.deletionsToday ?? 0) > 0
            ? ` (+${r.insertionsToday ?? 0}/-${r.deletionsToday ?? 0})`
            : '';
        const subjects = r.latestCommits
          .slice(0, 3)
          .map((c) => `\`${c.hash}\` ${c.subject.slice(0, 56)}`)
          .join('；');
        mdLines.push(
          `- **${r.repoName}** (${r.branch}): ${r.commitsToday} 提交${diff}${r.dirtyFiles > 0 ? ` | ${r.dirtyFiles} 未提交` : ''} — ${subjects}`
        );
      }
      mdLines.push('');
    }
    if (highlights.length > 0) {
      mdLines.push('**重点会话结论**');
      for (const h of highlights.slice(0, 6)) {
        const projPrefix = h.projectName && !h.title.includes(h.projectName) ? `${h.projectName} / ` : '';
        mdLines.push(
          `- [${h.runtime.toUpperCase()}] **${projPrefix}${h.title.slice(0, 44)}**：${h.conclusion.slice(0, 120)}`
        );
      }
      mdLines.push('');
    }
    if (unresolved.length > 0) {
      mdLines.push(`**待跟进 / 需拍板 (${unresolved.length})**`);
      for (const u of unresolved.slice(0, 6)) {
        const ageTag = u.ageDays && u.ageDays >= 2 ? ` (${u.ageDays}d前)` : '';
        mdLines.push(
          `- [${u.kind}] **${u.title.slice(0, 48)}**${ageTag}${u.reason ? ` — ${u.reason.slice(0, 80)}` : ''}`
        );
      }
      mdLines.push('');
    }
    if (topTokenSessions.length > 0) {
      mdLines.push('**当日 Token 消耗 Top 会话**');
      for (const t of topTokenSessions.slice(0, 4)) {
        mdLines.push(
          `- [${t.runtime.toUpperCase()}] ${t.title.slice(0, 40)}：**${formatCompactTokens(t.tokens)}**${t.sharePercent ? ` (${t.sharePercent}%)` : ''}`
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
        activeSessionsToday,
        completedSessionsToday,
        runningSessionsToday,
        commitsToday,
        insertionsToday,
        deletionsToday,
        dirtyReposCount,
        reposTouched: repoActivity.length,
        tasksDoneToday,
        completedTurnsToday,
        failedTurnsToday,
        activeDurationMsToday,
        filteredNoiseCount: lowSignalHighlights.length,
        pendingHumanCount: unresolved.length,
        todayBlockersCount,
        backlogBlockersCount,
        ackedBlockersCount,
        servicesDownCount,
        realHealsToday,
        todayTokens,
        todayEstimatedCostUsd: todayCost,
        cacheHitRate30d: usage.cacheHitRate30d,
      },
      byRuntime: Array.from(byRuntimeMap.entries())
        .map(([runtime, v]) => ({ runtime, ...v }))
        .sort((a, b) => b.tokens - a.tokens || b.sessions - a.sessions),
      byHost: Array.from(byHostMap.values()).sort((a, b) => b.tokens - a.tokens || b.sessions - a.sessions),
      hourlyTurns,
      comparison,
      workstreams,
      repoActivity,
      highlights,
      lowSignalHighlights,
      unresolved,
      topTokenSessions,
      markdownBody: mdLines.join('\n').trim(),
    };
  }

  async pushDailyDigestToFeishu(options: {
    date?: string;
    force?: boolean;
    customMarkdown?: string;
    customTitle?: string;
  } = {}): Promise<{ ok: boolean; skipped?: boolean; reason?: string; report: DailyDigestReport }> {
    const report = await this.getDailyDigest(options.date);
    const lastDate = this.getStateValue<string>('last_daily_digest_date');
    if (!options.force && lastDate === report.date) {
      return { ok: true, skipped: true, reason: '今日复盘已推送过', report };
    }

    const bodyText =
      typeof options.customMarkdown === 'string' && options.customMarkdown.trim()
        ? options.customMarkdown.trim().slice(0, 4500)
        : report.markdownBody;
    const titleText =
      typeof options.customTitle === 'string' && options.customTitle.trim()
        ? options.customTitle.trim().slice(0, 80)
        : `今日 Agent 战报 (${report.date})`;

    const res = await this.deps.notifier.notify({
      dedupKey: `daily_digest:${report.date}`,
      priority: 'P2',
      cardTemplate: 'indigo',
      title: titleText,
      body: bodyText,
      cardFields: [
        {
          label: '有效会话 (交付/在跑)',
          value: `${report.metrics.activeSessionsToday} (${report.metrics.completedSessionsToday} / ${report.metrics.runningSessionsToday ?? 0})`,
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

  resetTodayDigestPushLock(now = new Date()): void {
    const clock = getShanghaiClock(now);
    const lastDate = this.getStateValue<string>('last_daily_digest_date');
    if (lastDate === clock.dateKey) {
      this.deps.db.db.prepare('DELETE FROM state_kv WHERE key = ?').run('last_daily_digest_date');
    }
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
