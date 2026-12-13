import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  L3_FORBIDDEN_ACTION_PATTERNS,
  type AgentSession,
  type HealActionRecord,
  type HealActionStatus,
  type HealLevel,
  type IncidentType,
  type RuntimeSnapshot,
  type SessionStatus,
  type TaskRecord,
} from '@agenthub/shared';
import type { AppDatabase } from '../db/database.js';
import type { RuntimeRegistryService } from '../adapters/runtimeAdapters.js';
import type { SessionService } from './sessionService.js';
import type { TaskService } from './taskService.js';
import type { NotificationService } from './notificationService.js';
import { readLogTail, runExecFile } from '../utils/exec.js';

export type ActionExecutor = (
  actionKind: string,
  command: string | null
) => Promise<{ ok: boolean; output: string }>;

function rowToHealAction(r: Record<string, unknown>): HealActionRecord {
  return {
    id: String(r.id),
    incidentType: r.incident_type as IncidentType,
    level: r.level as HealLevel,
    targetType: r.target_type as HealActionRecord['targetType'],
    targetId: String(r.target_id),
    targetName: String(r.target_name),
    title: String(r.title),
    reason: String(r.reason),
    actionKind: String(r.action_kind),
    proposedCommand: (r.proposed_command as string | null) ?? null,
    status: r.status as HealActionStatus,
    resultMessage: (r.result_message as string | null) ?? null,
    attemptNumber: Number(r.attempt_number ?? 1),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

let cachedExtraL3: { loadedAtMs: number; patterns: RegExp[] } | null = null;

function getExtraL3Patterns(): RegExp[] {
  const now = Date.now();
  if (cachedExtraL3 && now - cachedExtraL3.loadedAtMs < 60_000) {
    return cachedExtraL3.patterns;
  }
  const patterns: RegExp[] = [];
  const rawList: string[] = [];
  const envRaw = process.env.AGENTHUB_EXTRA_L3_PATTERNS?.trim();
  if (envRaw) {
    for (const part of envRaw.split('\n')) {
      if (part.trim()) rawList.push(part.trim());
    }
  }
  const cfgPath = path.join(os.homedir(), '.agenthub-pro', 'l3-patterns.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) rawList.push(item.trim());
        }
      }
    } catch {
      // ignore malformed local pattern file
    }
  }
  for (const src of rawList) {
    try {
      patterns.push(new RegExp(src, 'i'));
    } catch {
      // ignore invalid regex
    }
  }
  cachedExtraL3 = { loadedAtMs: now, patterns };
  return patterns;
}

export function isL3Forbidden(actionKind: string, command: string | null): boolean {
  const combined = `${actionKind} ${command ?? ''}`;
  return (
    L3_FORBIDDEN_ACTION_PATTERNS.some((rx) => rx.test(combined)) ||
    getExtraL3Patterns().some((rx) => rx.test(combined))
  );
}

interface SessionBaselineEntry {
  status: SessionStatus;
  lastActivityAt: string;
  observedRunningSinceMs: number | null;
  pendingQuestionId: string | null;
}

interface TokenWindowEntry {
  tokens: number;
  recordedAtMs: number;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(0)}K`;
  return String(tokens);
}

export class WatchdogService {
  private lastRunAt: string | null = null;
  private readonly executor: ActionExecutor;
  private baselineInitialized = false;
  private readonly sessionBaseline = new Map<string, SessionBaselineEntry>();
  private readonly tokenWindow = new Map<string, TokenWindowEntry>();

  constructor(
    private readonly appDb: AppDatabase,
    private readonly runtimeRegistry: RuntimeRegistryService,
    private readonly sessionService: SessionService,
    private readonly taskService: TaskService,
    private readonly notifier: NotificationService,
    options: { homeDir?: string; executor?: ActionExecutor } = {}
  ) {
    const homeDir = options.homeDir ?? os.homedir();
    this.executor = options.executor ?? ((kind, cmd) => this.defaultExecute(kind, cmd, homeDir));
  }

  getLastRunAt(): string | null {
    return this.lastRunAt;
  }

  listActions(
    limit = 80,
    status?: HealActionStatus,
    options: { includeDiagnostics?: boolean } = {}
  ): HealActionRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }
    if (!options.includeDiagnostics) {
      clauses.push("action_kind NOT IN ('probe_stalled_session', 'diagnose_runtime_logs')");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);
    const rows = this.appDb.db
      .prepare(`SELECT * FROM heal_actions ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(rowToHealAction);
  }

  countRealHeals(days = 7): number {
    const sinceIso = new Date(Date.now() - days * 86400_000).toISOString();
    const row = this.appDb.db
      .prepare(
        `SELECT COUNT(*) as c FROM heal_actions
         WHERE level IN ('L1', 'L2')
           AND action_kind NOT IN ('probe_stalled_session', 'diagnose_runtime_logs')
           AND status IN ('executed', 'approved')
           AND created_at >= ?`
      )
      .get(sinceIso) as { c: number } | undefined;
    return row?.c ?? 0;
  }

  countDiagnostics(days = 7): number {
    const sinceIso = new Date(Date.now() - days * 86400_000).toISOString();
    const row = this.appDb.db
      .prepare(
        `SELECT COUNT(*) as c FROM heal_actions
         WHERE action_kind IN ('probe_stalled_session', 'diagnose_runtime_logs')
           AND created_at >= ?`
      )
      .get(sinceIso) as { c: number } | undefined;
    return row?.c ?? 0;
  }

  purgeDiagnosticNoise(): number {
    const res = this.appDb.db
      .prepare(
        `DELETE FROM heal_actions
         WHERE action_kind IN ('probe_stalled_session', 'diagnose_runtime_logs')`
      )
      .run();
    return Number(res.changes ?? 0);
  }

  async restartRuntime(runtimeId: 'botmux' | 'cc-connect'): Promise<HealActionRecord> {
    const actionKind = runtimeId === 'cc-connect' ? 'restart_cc_connect' : 'restart_botmux';
    const targetName = runtimeId === 'cc-connect' ? 'cc-connect Daemon' : 'Botmux (飞书网关)';
    return this.dispatchAction({
      incidentType: 'daemon_down',
      level: 'L1',
      targetType: 'runtime',
      targetId: runtimeId,
      targetName,
      title: `手动重启守护进程 ${targetName}`,
      reason: '用户在 Action Inbox 触发一键重启',
      actionKind,
      proposedCommand:
        runtimeId === 'cc-connect'
          ? 'launchctl kickstart -k gui/$(id -u)/com.cc-connect.service'
          : '~/.botmux/bin/botmux restart',
      priority: 'P1',
    });
  }

  private countRecentL1Attempts(targetId: string): number {
    const oneHourAgo = new Date(Date.now() - 3600_000).toISOString();
    const row = this.appDb.db
      .prepare(
        `SELECT COUNT(*) as c FROM heal_actions
         WHERE target_id = ? AND level = 'L1'
           AND status IN ('executed', 'failed')
           AND created_at >= ?`
      )
      .get(targetId, oneHourAgo) as { c: number } | undefined;
    return row?.c ?? 0;
  }

  private insertAction(input: {
    incidentType: IncidentType;
    level: HealLevel;
    targetType: HealActionRecord['targetType'];
    targetId: string;
    targetName: string;
    title: string;
    reason: string;
    actionKind: string;
    proposedCommand: string | null;
    status: HealActionStatus;
    resultMessage: string | null;
    attemptNumber: number;
  }): HealActionRecord {
    const id = `heal_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    this.appDb.db
      .prepare(
        `INSERT INTO heal_actions (
          id, incident_type, level, target_type, target_id, target_name,
          title, reason, action_kind, proposed_command, status, result_message,
          attempt_number, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.incidentType,
        input.level,
        input.targetType,
        input.targetId,
        input.targetName,
        input.title,
        input.reason,
        input.actionKind,
        input.proposedCommand,
        input.status,
        input.resultMessage,
        input.attemptNumber,
        now,
        now
      );

    const rec = rowToHealAction(
      this.appDb.db.prepare('SELECT * FROM heal_actions WHERE id = ?').get(id) as Record<
        string,
        unknown
      >
    );
    this.notifier.emitEvent('heal_action', rec);
    return rec;
  }

  private async defaultExecute(
    actionKind: string,
    _command: string | null,
    homeDir: string
  ): Promise<{ ok: boolean; output: string }> {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;

    if (actionKind === 'restart_cc_connect') {
      if (process.platform !== 'darwin') {
        return { ok: false, output: 'cc-connect LaunchAgent 重启仅支持 macOS' };
      }
      const res = await runExecFile(
        'launchctl',
        ['kickstart', '-k', `gui/${uid}/com.cc-connect.service`],
        { timeoutMs: 8000 }
      );
      return {
        ok: res.ok,
        output: res.ok ? 'launchctl kickstart 成功拉起 com.cc-connect.service' : res.stderr || 'kickstart 失败',
      };
    }

    if (actionKind === 'restart_botmux') {
      const candidates =
        process.platform === 'win32'
          ? [
              path.join(homeDir, '.botmux', 'bin', 'botmux.exe'),
              path.join(homeDir, '.botmux', 'bin', 'botmux.cmd'),
              path.join(homeDir, '.botmux', 'bin', 'botmux'),
            ]
          : [path.join(homeDir, '.botmux', 'bin', 'botmux')];
      const botmuxBin = candidates.find((p) => fs.existsSync(p));
      if (!botmuxBin) {
        return { ok: false, output: 'botmux 可执行文件不存在' };
      }
      const res = await runExecFile(botmuxBin, ['restart'], { timeoutMs: 12000 });
      return {
        ok: res.ok,
        output: (res.stdout || res.stderr || 'botmux restart 已执行').slice(0, 400),
      };
    }

    if (actionKind === 'probe_stalled_session') {
      return {
        ok: true,
        output: '已记录会话停滞诊断探针并建议检查上下文水位或发送继续指令',
      };
    }

    if (actionKind === 'diagnose_runtime_logs') {
      const logPath = path.join(homeDir, '.cc-connect', 'logs', 'cc-connect.log');
      const tail = readLogTail(logPath, 10);
      return {
        ok: true,
        output: tail.length > 0 ? `最近日志尾：\n${tail.join('\n').slice(0, 400)}` : '未发现可读日志',
      };
    }

    return { ok: false, output: `未知自愈动作类型: ${actionKind}` };
  }

  async dispatchAction(params: {
    incidentType: IncidentType;
    level: HealLevel;
    targetType: HealActionRecord['targetType'];
    targetId: string;
    targetName: string;
    title: string;
    reason: string;
    actionKind: string;
    proposedCommand: string | null;
    priority?: 'P0' | 'P1' | 'P2' | 'P3';
  }): Promise<HealActionRecord> {
    const settings = this.appDb.getSettings();

    // Hard L3 guard — ALWAYS enforced even if caller mistakenly passes L1/L2
    if (params.level === 'L3' || isL3Forbidden(params.actionKind, params.proposedCommand)) {
      return this.insertAction({
        ...params,
        level: 'L3',
        status: 'blocked_l3',
        resultMessage: '触发 L3 安全红线拦截：严禁自动执行生产发布、强推代码、写入第三方内部 DB 或自动对外催同事',
        attemptNumber: 0,
      });
    }

    // Kill Switch check
    if (settings.killSwitch && params.level !== 'L0') {
      return this.insertAction({
        ...params,
        status: 'skipped_kill_switch',
        resultMessage: '全局急停开关 (Kill Switch) 已开启，仅记录异常不执行自愈动作',
        attemptNumber: 0,
      });
    }

    // L0: Read-only diagnosis
    if (params.level === 'L0') {
      const execRes = await this.executor(params.actionKind, params.proposedCommand);
      return this.insertAction({
        ...params,
        status: execRes.ok ? 'executed' : 'failed',
        resultMessage: execRes.output,
        attemptNumber: 1,
      });
    }

    // L2: Requires explicit human approval
    if (params.level === 'L2') {
      const rec = this.insertAction({
        ...params,
        status: 'pending_approval',
        resultMessage: '等待人工在控制台一键批准执行',
        attemptNumber: 1,
      });
      await this.notifier.notify({
        dedupKey: `l2_approval:${params.targetId}:${params.actionKind}`,
        priority: params.priority ?? 'P1',
        title: `待审批 L2 修复：${params.targetName}`,
        body: `**异常原因**：${params.reason}\n**建议动作**：${params.title}\n请前往 AgentHub_Pro 控制台一键批准或拒绝。`,
        cardFields: [
          { label: '安全等级', value: 'L2（需人工确认）' },
          { label: '目标对象', value: params.targetName },
        ],
      });
      return rec;
    }

    // L1: Auto-heal with circuit breaker (max N retries per hour)
    const recentAttempts = this.countRecentL1Attempts(params.targetId);
    if (recentAttempts >= settings.maxL1RetriesPerHour) {
      const rec = this.insertAction({
        ...params,
        status: 'circuit_open',
        resultMessage: `过去 1 小时已尝试 ${recentAttempts} 次 L1 自愈，触发熔断并升级人工介入`,
        attemptNumber: recentAttempts + 1,
      });
      await this.notifier.notify({
        dedupKey: `circuit_open:${params.targetId}`,
        priority: 'P0',
        title: `自愈熔断升级：${params.targetName}`,
        body: `**异常原因**：${params.reason}\n**熔断状态**：1 小时内已达最大自愈次数（${settings.maxL1RetriesPerHour} 次），已停止自动重试，请人工介入排查。`,
        cardFields: [
          { label: '异常类型', value: params.incidentType },
          { label: '已重试次数', value: String(recentAttempts) },
        ],
      });
      return rec;
    }

    const execRes = await this.executor(params.actionKind, params.proposedCommand);
    const rec = this.insertAction({
      ...params,
      status: execRes.ok ? 'executed' : 'failed',
      resultMessage: execRes.output,
      attemptNumber: recentAttempts + 1,
    });

    if (!execRes.ok) {
      await this.notifier.notify({
        dedupKey: `l1_fail:${params.targetId}:${recentAttempts + 1}`,
        priority: params.priority ?? 'P1',
        title: `L1 自愈失败 (${recentAttempts + 1}/${settings.maxL1RetriesPerHour})：${params.targetName}`,
        body: `**动作**：${params.title}\n**返回**：${execRes.output}`,
      });
    }

    return rec;
  }

  async approveAction(actionId: string): Promise<HealActionRecord> {
    const row = this.appDb.db
      .prepare('SELECT * FROM heal_actions WHERE id = ?')
      .get(actionId) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Heal action not found: ${actionId}`);
    const action = rowToHealAction(row);
    if (action.status !== 'pending_approval') {
      throw new Error(`Action ${actionId} is not pending approval (current=${action.status})`);
    }
    if (isL3Forbidden(action.actionKind, action.proposedCommand)) {
      this.appDb.db
        .prepare("UPDATE heal_actions SET status = 'blocked_l3', result_message = ?, updated_at = ? WHERE id = ?")
        .run('安全红线二次校验拦截 L3 操作', new Date().toISOString(), actionId);
      return rowToHealAction(
        this.appDb.db.prepare('SELECT * FROM heal_actions WHERE id = ?').get(actionId) as Record<
          string,
          unknown
        >
      );
    }

    const execRes = await this.executor(action.actionKind, action.proposedCommand);
    const nextStatus: HealActionStatus = execRes.ok ? 'approved' : 'failed';
    this.appDb.db
      .prepare('UPDATE heal_actions SET status = ?, result_message = ?, updated_at = ? WHERE id = ?')
      .run(nextStatus, execRes.output, new Date().toISOString(), actionId);

    const updated = rowToHealAction(
      this.appDb.db.prepare('SELECT * FROM heal_actions WHERE id = ?').get(actionId) as Record<
        string,
        unknown
      >
    );
    this.notifier.emitEvent('heal_action', updated);
    return updated;
  }

  rejectAction(actionId: string, reason = '人工拒绝执行'): HealActionRecord {
    const row = this.appDb.db
      .prepare('SELECT * FROM heal_actions WHERE id = ?')
      .get(actionId) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Heal action not found: ${actionId}`);
    this.appDb.db
      .prepare("UPDATE heal_actions SET status = 'rejected', result_message = ?, updated_at = ? WHERE id = ?")
      .run(reason, new Date().toISOString(), actionId);
    const updated = rowToHealAction(
      this.appDb.db.prepare('SELECT * FROM heal_actions WHERE id = ?').get(actionId) as Record<
        string,
        unknown
      >
    );
    this.notifier.emitEvent('heal_action', updated);
    return updated;
  }

  async runSweep(options: { refreshSnapshots?: boolean } = {}): Promise<{
    checkedAt: string;
    runtimesChecked: number;
    sessionsChecked: number;
    tasksChecked: number;
    actionsCreated: HealActionRecord[];
  }> {
    const checkedAt = new Date().toISOString();
    this.lastRunAt = checkedAt;
    const actionsCreated: HealActionRecord[] = [];

    const runtimes: RuntimeSnapshot[] =
      options.refreshSnapshots !== false
        ? await this.runtimeRegistry.refreshAll()
        : this.runtimeRegistry.getCached();
    const sessions =
      options.refreshSnapshots !== false
        ? await this.sessionService.refreshAll()
        : this.sessionService.list();
    const tasks = this.taskService.list();

    const settings = this.appDb.getSettings();
    const nowMs = Date.now();

    // 1. Check runtimes: REAL daemon outages only (NO empty L0 log-probe spam!)
    for (const rt of runtimes) {
      if (rt.health === 'down' && (rt.id === 'cc-connect' || rt.id === 'botmux')) {
        const actionKind = rt.id === 'cc-connect' ? 'restart_cc_connect' : 'restart_botmux';
        const act = await this.dispatchAction({
          incidentType: 'daemon_down',
          level: 'L1',
          targetType: 'runtime',
          targetId: rt.id,
          targetName: rt.name,
          title: `自动重启离线守护进程 ${rt.name}`,
          reason: `巡检检测到 ${rt.name} 状态为 down (${rt.summary})`,
          actionKind,
          proposedCommand:
            rt.id === 'cc-connect'
              ? 'launchctl kickstart -k gui/$(id -u)/com.cc-connect.service'
              : '~/.botmux/bin/botmux restart',
          priority: 'P0',
        });
        actionsCreated.push(act);
        if (settings.notifyOnDaemonDown && act.status === 'executed') {
          await this.notifier.notify({
            dedupKey: `daemon_recovered:${rt.id}`,
            priority: 'P1',
            cardTemplate: 'orange',
            title: `服务离线已自动拉起：${rt.name}`,
            body: `检测到 **${rt.name}** 意外离线，已执行 L1 自动重启并恢复。\n**返回**：${act.resultMessage ?? 'ok'}`,
            cardFields: [
              { label: '目标服务', value: rt.name },
              { label: '自愈级别', value: 'L1 自动重启' },
            ],
          });
        }
      } else if (
        rt.recentErrors1h >= 12 &&
        settings.notifyOnDaemonDown &&
        !settings.killSwitch &&
        this.baselineInitialized
      ) {
        // Real errors within the last 60 minutes (timestamp-verified, WARN ignored)
        await this.notifier.notify({
          dedupKey: `runtime_errors_1h:${rt.id}`,
          priority: 'P1',
          cardTemplate: 'orange',
          title: `服务高频报错：${rt.name}`,
          body: `近 1 小时日志中检测到 **${rt.recentErrors1h} 条真实 ERROR**（已过滤历史日志与 WARN）。\n**摘要**：${rt.summary}`,
          cardFields: [
            { label: '服务', value: rt.name },
            { label: '近 1h ERROR', value: `${rt.recentErrors1h} 条` },
          ],
        });
      }
    }

    // 2. High-signal session transition notifications (silent baseline on first startup sweep!)
    await this.evaluateSessionTransitions(sessions, nowMs);

    // 3. Check tasks with explicit user-scheduled reminders ONLY
    for (const t of tasks) {
      if (t.status === 'Done' || t.status === 'Archived') continue;
      this.taskService.markChecked(t.id);
      const act = await this.checkTaskSlaAndEscalate(t, nowMs);
      if (act) actionsCreated.push(act);
    }

    this.notifier.emitEvent('watchdog_sweep', {
      checkedAt,
      runtimesChecked: runtimes.length,
      sessionsChecked: sessions.length,
      tasksChecked: tasks.length,
      actionsCount: actionsCreated.length,
    });

    return {
      checkedAt,
      runtimesChecked: runtimes.length,
      sessionsChecked: sessions.length,
      tasksChecked: tasks.length,
      actionsCreated,
    };
  }

  /**
   * Detect real live transitions (running -> completed / waiting_input / stalled / token spike).
   * First invocation seeds the baseline silently so restarts NEVER spam historical sessions.
   */
  async evaluateSessionTransitions(sessions: AgentSession[], nowMs = Date.now()): Promise<void> {
    const settings = this.appDb.getSettings();
    if (!this.baselineInitialized) {
      for (const s of sessions) {
        this.sessionBaseline.set(s.id, {
          status: s.status,
          lastActivityAt: s.lastActivityAt,
          observedRunningSinceMs: s.status === 'running' ? nowMs : null,
          pendingQuestionId:
            typeof s.sourceMeta.pendingQuestionId === 'string' && s.sourceMeta.pendingQuestionId
              ? s.sourceMeta.pendingQuestionId
              : null,
        });
        if (s.tokensUsed > 0) {
          this.tokenWindow.set(s.id, { tokens: s.tokensUsed, recordedAtMs: nowMs });
        }
      }
      this.baselineInitialized = true;
      return;
    }

    const hourBucket = new Date(nowMs).toISOString().slice(0, 13);

    for (const s of sessions) {
      // Skip static Orca workspace folders from chat-style completion alerts
      if (s.runtime === 'orca') continue;
      // Avoid double-notifying Botmux wrapper when the underlying AGY session is also tracked
      if (s.runtime === 'botmux' && typeof s.sourceMeta.cliSessionId === 'string') continue;

      const prev = this.sessionBaseline.get(s.id);
      const wasRunning = prev?.status === 'running';
      const isRemote = Boolean(s.hostId && s.hostId !== 'local');
      const hostTag = isRemote ? `[${s.hostLabel ?? s.hostId}] ` : '';
      const sshHost = typeof s.sourceMeta.sshHost === 'string' ? s.sourceMeta.sshHost.trim() : '';
      const rawResume =
        s.runtime === 'agy'
          ? `agy --resume ${s.externalId}`
          : s.runtime === 'codex'
            ? `codex resume ${s.externalId}`
            : s.runtime === 'claude'
              ? `claude --resume ${s.externalId}`
              : null;
      const resumeHint =
        isRemote && sshHost && rawResume
          ? `ssh -t ${sshHost} ${JSON.stringify(rawResume)}`
          : rawResume;
      const wsLabel = s.workspacePath ? path.basename(s.workspacePath) : '默认目录';
      const actMs = Date.parse(s.lastActivityAt);
      const prevActMs = prev ? Date.parse(prev.lastActivityAt) : NaN;
      const isFreshActivity =
        !Number.isNaN(actMs) && nowMs - actMs >= -15_000 && nowMs - actMs <= 3 * 60_000;
      const remoteActivityAdvanced =
        isRemote &&
        isFreshActivity &&
        (prev === undefined || (!Number.isNaN(prevActMs) && actMs > prevActMs));
      const summaryText = String(s.sourceMeta.lastReply || s.preview || '').trim();

      if (
        !settings.killSwitch &&
        settings.notifyOnSessionComplete &&
        s.status === 'completed' &&
        (wasRunning || (remoteActivityAdvanced && summaryText.length >= 24))
      ) {
        const ranSec =
          wasRunning && prev?.observedRunningSinceMs
            ? Math.max(0, Math.round((nowMs - prev.observedRunningSinceMs) / 1000))
            : 0;
        // Notify when a meaningful task finishes (ran >= 45s or produced a substantive conclusion)
        if (ranSec >= 45 || summaryText.length >= 24) {
          await this.notifier.notify({
            dedupKey: `session_done:${s.id}:${s.lastActivityAt}`,
            priority: 'P2',
            cardTemplate: 'green',
            title: `${hostTag}任务已完成：${s.title.slice(0, 44)}`,
            body: `${summaryText ? `**结论摘要**：${summaryText.slice(0, 260)}\n` : ''}${resumeHint ? `**续聊命令**：\`${resumeHint}\`` : ''}`,
            cardFields: [
              ...(isRemote ? [{ label: '设备', value: s.hostLabel ?? s.hostId ?? 'remote' }] : []),
              { label: 'Agent', value: s.runtime.toUpperCase() },
              { label: '工作区', value: wsLabel },
              ...(s.tokensUsed > 0
                ? [{ label: '用量', value: `${formatCompactTokens(s.tokensUsed)} tokens` }]
                : []),
            ],
          });
        }
      } else if (
        !settings.killSwitch &&
        settings.notifyOnWaitingInput &&
        ((wasRunning && (s.status === 'waiting_input' || s.status === 'stalled')) ||
          (s.status === 'waiting_input' &&
            ((typeof s.sourceMeta.pendingQuestionId === 'string' &&
              s.sourceMeta.pendingQuestionId.length > 0 &&
              prev !== undefined &&
              prev.pendingQuestionId !== s.sourceMeta.pendingQuestionId) ||
              remoteActivityAdvanced)))
      ) {
        const isStalled = s.status === 'stalled';
        const waitAnchor =
          typeof s.sourceMeta.pendingQuestionId === 'string' && s.sourceMeta.pendingQuestionId
            ? s.sourceMeta.pendingQuestionId
            : s.lastActivityAt;
        const snippet = String(
          s.sourceMeta.pendingQuestion || s.sourceMeta.lastReply || s.preview || '等待你的下一步指示'
        ).slice(0, 260);
        await this.notifier.notify({
          dedupKey: `session_wait:${s.id}:${waitAnchor}`,
          priority: 'P1',
          cardTemplate: 'orange',
          title: `${hostTag}${isStalled ? '会话停滞' : '等你拍板'}：${s.title.slice(0, 44)}`,
          body: `**最新内容**：${snippet}\n${resumeHint ? `**快速接管**：\`${resumeHint}\`` : ''}`,
          cardFields: [
            ...(isRemote ? [{ label: '设备', value: s.hostLabel ?? s.hostId ?? 'remote' }] : []),
            { label: 'Agent', value: s.runtime.toUpperCase() },
            { label: '工作区', value: wsLabel },
          ],
        });
      }

      // Token burn spike detection (~10m rolling window)
      if (!settings.killSwitch && settings.notifyOnTokenSpike && s.tokensUsed > 0) {
        const snap = this.tokenWindow.get(s.id);
        if (!snap) {
          this.tokenWindow.set(s.id, { tokens: s.tokensUsed, recordedAtMs: nowMs });
        } else {
          const elapsedMin = (nowMs - snap.recordedAtMs) / 60_000;
          const delta = s.tokensUsed - snap.tokens;
          if (delta >= settings.tokenSpikeThreshold10m && elapsedMin <= 15) {
            await this.notifier.notify({
              dedupKey: `token_spike:${s.id}:${hourBucket}`,
              priority: 'P1',
              cardTemplate: 'orange',
              title: `异常烧 Token：${s.title.slice(0, 44)}`,
              body: `会话在 **${Math.max(1, Math.round(elapsedMin))} 分钟** 内新增消耗 **${formatCompactTokens(delta)} tokens**（阈值 ${formatCompactTokens(settings.tokenSpikeThreshold10m)}），建议检查是否存在死循环或大日志重扫。\n${resumeHint ? `**快速接管**：\`${resumeHint}\`` : ''}`,
              cardFields: [
                { label: 'Agent', value: `${s.runtime.toUpperCase()} / ${s.model ?? 'default'}` },
                { label: '新增消耗', value: `+${formatCompactTokens(delta)}` },
              ],
            });
            this.tokenWindow.set(s.id, { tokens: s.tokensUsed, recordedAtMs: nowMs });
          } else if (elapsedMin > 12) {
            this.tokenWindow.set(s.id, { tokens: s.tokensUsed, recordedAtMs: nowMs });
          }
        }
      }

      this.sessionBaseline.set(s.id, {
        status: s.status,
        lastActivityAt: s.lastActivityAt,
        observedRunningSinceMs:
          s.status === 'running' ? (prev?.observedRunningSinceMs ?? nowMs) : null,
        pendingQuestionId:
          typeof s.sourceMeta.pendingQuestionId === 'string' && s.sourceMeta.pendingQuestionId
            ? s.sourceMeta.pendingQuestionId
            : null,
      });
    }
  }

  async checkTaskSlaAndEscalate(
    task: TaskRecord,
    nowMs = Date.now(),
    options: { manualForce?: boolean } = {}
  ): Promise<HealActionRecord | null> {
    const settings = this.appDb.getSettings();

    // Respect user-defined per-task reminder schedule unless manually triggered via UI button
    if (!options.manualForce) {
      if (!task.remindEnabled || !task.remindAt) {
        return null;
      }
      const dueMs = new Date(task.remindAt).getTime();
      if (Number.isNaN(dueMs) || dueMs > nowMs) {
        return null;
      }
    }

    if (settings.killSwitch && !options.manualForce) {
      return this.insertAction({
        incidentType: 'task_sla_breach',
        level: 'L0',
        targetType: 'task',
        targetId: task.id,
        targetName: task.title,
        title: `任务定时提醒已跳过（Kill Switch）：${task.title}`,
        reason: '已到达设定提醒时间，因全局 Kill Switch 开启暂不催办',
        actionKind: 'task_escalation_skipped',
        proposedCommand: null,
        status: 'skipped_kill_switch',
        resultMessage: 'Kill Switch 已拦截催办动作',
        attemptNumber: 0,
      });
    }

    const scheduledLabel = task.remindAt
      ? new Date(task.remindAt).toLocaleString('zh-CN', { hour12: false })
      : '手动触发';

    // Advance or disable schedule BEFORE notifying so even if DND/failure happens we never spin-spam every 60s
    const { nextRemindAt } = options.manualForce
      ? { nextRemindAt: task.remindAt }
      : this.taskService.advanceOrFinishReminder(task.id, nowMs);
    if (options.manualForce) {
      this.taskService.markEscalated(task.id);
    }

    const nextScheduleNote = nextRemindAt
      ? `下次提醒：${new Date(nextRemindAt).toLocaleString('zh-CN', { hour12: false })}（每 ${task.remindIntervalMin} 分钟）`
      : '本次为单次提醒，触发后已自动关闭';

    // Policy: colleague draft only — NEVER auto-message colleagues
    if (task.escalationPolicy === 'draft_for_colleague') {
      const updated = this.taskService.generateColleagueDraft(task.id);
      const dispatchRes = await this.notifier.notify({
        dedupKey: `task_colleague_draft:${task.id}:${nowMs}`,
        priority: task.priority,
        title: `定时催办 · 已生成催同事草稿：${task.title}`,
        body: `已到达你设定的提醒时间（${scheduledLabel}）。按安全策略已生成催办草稿（未自动发送给同事）：\n\n> ${updated.colleagueDraft ?? ''}\n\n${nextScheduleNote}`,
        cardFields: [
          { label: '当前状态', value: task.status },
          { label: '提醒策略', value: task.remindIntervalMin > 0 ? `每 ${task.remindIntervalMin} 分钟` : '单次提醒' },
        ],
        force: options.manualForce,
      });
      return this.insertAction({
        incidentType: 'task_sla_breach',
        level: 'L0',
        targetType: 'task',
        targetId: task.id,
        targetName: task.title,
        title: `定时生成催同事草稿：${task.title}`,
        reason: `到达手动设定时间 (${scheduledLabel})`,
        actionKind: 'generate_colleague_draft',
        proposedCommand: null,
        status: 'executed',
        resultMessage: dispatchRes.dndSuppressed
          ? `夜间免打扰未发飞书（${nextScheduleNote}）`
          : `草稿已生成并推送（${nextScheduleNote}）`,
        attemptNumber: 1,
      });
    }

    this.taskService.addEvent(
      task.id,
      'escalation',
      `按设定时间触发飞书机器人提醒（${scheduledLabel}）· ${nextScheduleNote}`
    );

    const dispatchRes = await this.notifier.notify({
      dedupKey: `task_remind:${task.id}:${task.remindAt ?? nowMs}`,
      priority: task.priority,
      title: `任务定时提醒：${task.title}`,
      body: `**状态**：${task.status} · **责任 Agent**：${task.ownerAgent ?? '未绑定'}\n**设定时间**：${scheduledLabel}\n**说明**：${task.description || '无'}\n\n_${nextScheduleNote}_`,
      cardFields: [
        { label: '优先级', value: task.priority },
        { label: '分类', value: task.category },
      ],
      force: options.manualForce,
    });

    return this.insertAction({
      incidentType: 'task_sla_breach',
      level: 'L0',
      targetType: 'task',
      targetId: task.id,
      targetName: task.title,
      title: `按设定时间提醒：${task.title}`,
      reason: `到达手动设定时间 (${scheduledLabel})`,
      actionKind: 'notify_human_escalation',
      proposedCommand: null,
      status: 'executed',
      resultMessage: dispatchRes.dndSuppressed
        ? `夜间免打扰已静默（${nextScheduleNote}）`
        : `已触达 Web / macOS(${dispatchRes.channels.macOs.ok}) / Botmux飞书(${dispatchRes.channels.botmuxFeishu.ok}) · ${nextScheduleNote}`,
      attemptNumber: 1,
    });
  }
}
