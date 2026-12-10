import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TaskPriority, TaskRecord, TaskStatus } from '@agenthub/shared';
import type { AppDatabase } from '../db/database.js';
import type { RuntimeRegistryService } from '../adapters/runtimeAdapters.js';
import type { SessionService } from './sessionService.js';
import type { SkillCatalogService } from './skillService.js';
import type { TaskService } from './taskService.js';
import type { NotificationService } from './notificationService.js';
import type { WatchdogService } from './watchdogService.js';
import type { RadarService } from './radarService.js';
import type { UsageService } from './usageService.js';
import type { TaskRunnerService } from './taskRunnerService.js';
import type { TopologyService } from './topologyService.js';
import type { InboxDigestService } from './inboxDigestService.js';
import type { HistoryService } from './historyService.js';
import type { RemoteHostService } from './remoteHostService.js';

export interface CloudSyncConfig {
  enabled: boolean;
  appId: string;
  baseUrl: string;
  apiKey: string;
  keyPreview?: string;
  agentHost?: string;
  intervalSec?: number;
}

export interface CloudSyncSafeStatus {
  configured: boolean;
  enabled: boolean;
  appId: string | null;
  onlineUrl: string | null;
  keyPreview: string | null;
  lastSyncAt: string | null;
  lastSyncOk: boolean | null;
  lastError: string | null;
  totalSyncCount: number;
}

interface RemotePendingCommand {
  id: string;
  commandType: string;
  payload: Record<string, unknown>;
}

interface CloudPullPayload {
  ok: boolean;
  serverTime: string;
  tasks: Array<{
    externalId: string;
    title: string;
    description: string;
    priority: TaskPriority;
    status: TaskStatus;
    category: string;
    source: string;
    ownerAgent: string | null;
    linkedSessionId: string | null;
    remindEnabled: boolean;
    remindAt: string | null;
    remindIntervalMin: number;
    escalationPolicy: TaskRecord['escalationPolicy'];
    externalLinks: string[];
    lastProgressAt: string;
    clientUpdatedAt: string;
    isDeleted: boolean;
  }>;
  pendingCommands: RemotePendingCommand[];
}

export class CloudSyncService {
  private lastSyncAt: string | null = null;
  private lastSyncOk: boolean | null = null;
  private lastError: string | null = null;
  private totalSyncCount = 0;
  private syncing = false;
  private lastHistoryPushMs = 0;
  private lastHistoryRowCount = -1;
  private forceHistoryPush = false;

  constructor(
    private readonly deps: {
      db: AppDatabase;
      runtimeRegistry: RuntimeRegistryService;
      sessionService: SessionService;
      skillService: SkillCatalogService;
      taskService: TaskService;
      notifier: NotificationService;
      watchdog: WatchdogService;
      radar: RadarService;
      usageService: UsageService;
      taskRunner: TaskRunnerService;
      topologyService: TopologyService;
      inboxDigest?: InboxDigestService;
      historyService?: HistoryService;
      remoteHosts?: RemoteHostService;
    },
    private readonly options: {
      configPath?: string;
      fetchImpl?: typeof fetch;
    } = {}
  ) {}

  private get configPath(): string {
    return (
      this.options.configPath ??
      path.join(os.homedir(), '.agenthub-pro', 'cloud-sync.json')
    );
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  /** Read config strictly in memory; NEVER expose apiKey in logs or status responses. */
  private loadConfig(): CloudSyncConfig | null {
    if (!fs.existsSync(this.configPath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as CloudSyncConfig;
      if (!parsed.baseUrl || !parsed.apiKey) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  getSafeStatus(): CloudSyncSafeStatus {
    const cfg = this.loadConfig();
    return {
      configured: Boolean(cfg),
      enabled: Boolean(cfg?.enabled),
      appId: cfg?.appId ?? null,
      onlineUrl: cfg?.baseUrl ?? null,
      keyPreview: cfg?.keyPreview ?? (cfg?.apiKey ? `****${cfg.apiKey.slice(-4)}` : null),
      lastSyncAt: this.lastSyncAt,
      lastSyncOk: this.lastSyncOk,
      lastError: this.lastError,
      totalSyncCount: this.totalSyncCount,
    };
  }

  getIntervalMs(): number {
    const cfg = this.loadConfig();
    const sec = Math.max(15, cfg?.intervalSec ?? 30);
    return sec * 1000;
  }

  private buildHeaders(apiKey: string, hasBody = false): Record<string, string> {
    const h: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      'X-Api-Key': apiKey,
      Accept: 'application/json',
    };
    if (hasBody) {
      h['Content-Type'] = 'application/json';
    }
    return h;
  }

  private async executeRemoteCommand(
    cmd: RemotePendingCommand
  ): Promise<{ id: string; status: 'executed' | 'failed'; resultMessage: string }> {
    try {
      switch (cmd.commandType) {
        case 'run_watchdog': {
          const res = await this.deps.watchdog.runSweep({ refreshSnapshots: true });
          return {
            id: cmd.id,
            status: 'executed',
            resultMessage: `巡检完成：${res.runtimesChecked} 运行时 / ${res.sessionsChecked} 会话 / ${res.actionsCreated.length} 动作`,
          };
        }
        case 'toggle_kill_switch': {
          const next = Boolean(cmd.payload.killSwitch);
          this.deps.db.updateSettings({ killSwitch: next });
          return {
            id: cmd.id,
            status: 'executed',
            resultMessage: next ? '已远程开启全局急停开关' : '已远程关闭急停开关，恢复自治',
          };
        }
        case 'run_radar': {
          const res = await this.deps.radar.runWeeklyScan({ pushToFeishu: false });
          return {
            id: cmd.id,
            status: 'executed',
            resultMessage: `雷达扫描完成 (${res.report.weekKey})，共 ${res.items.length} 条`,
          };
        }
        case 'push_radar_feishu': {
          const reports = this.deps.radar.listReports(1);
          const targetId =
            typeof cmd.payload.reportId === 'string'
              ? cmd.payload.reportId
              : reports[0]?.id;
          if (!targetId) {
            return { id: cmd.id, status: 'failed', resultMessage: '尚无可推送的雷达周报' };
          }
          const res = await this.deps.radar.pushReportToFeishu(targetId);
          return {
            id: cmd.id,
            status: res.ok ? 'executed' : 'failed',
            resultMessage: res.ok ? '已通过 Botmux 飞书推送周报摘要' : res.error ?? '推送失败',
          };
        }
        case 'approve_heal': {
          const actionId = String(cmd.payload.actionId ?? '');
          const act = await this.deps.watchdog.approveAction(actionId);
          return {
            id: cmd.id,
            status: 'executed',
            resultMessage: `已批准并执行 ${act.title}: ${act.resultMessage ?? act.status}`,
          };
        }
        case 'reject_heal': {
          const actionId = String(cmd.payload.actionId ?? '');
          this.deps.watchdog.rejectAction(actionId, '来自云端控制台远程拒绝');
          return { id: cmd.id, status: 'executed', resultMessage: '已拒绝该 L2 修复动作' };
        }
        case 'escalate_task': {
          const extId = String(cmd.payload.externalId ?? '');
          const task = this.deps.taskService.getById(extId);
          if (!task) {
            return { id: cmd.id, status: 'failed', resultMessage: `任务不存在: ${extId}` };
          }
          await this.deps.watchdog.checkTaskSlaAndEscalate(task, Date.now(), { manualForce: true });
          return { id: cmd.id, status: 'executed', resultMessage: `已手动触发任务「${task.title}」飞书提醒` };
        }
        case 'send_test_notify': {
          const res = await this.deps.notifier.notify({
            dedupKey: `cloud_test:${Date.now()}`,
            priority: 'P1',
            title: 'AgentHub_Pro 云端远程连通性测试',
            body: '来自云端控制台的远程指令已由 Mac 本机探针执行成功！',
            force: true,
          });
          return {
            id: cmd.id,
            status: 'executed',
            resultMessage: `macOS=${res.channels.macOs.ok}, 飞书Bot=${res.channels.botmuxFeishu.ok}`,
          };
        }
        case 'sync_local_sources': {
          const res = this.deps.taskService.syncExternalSources();
          this.deps.skillService.scanAll();
          return {
            id: cmd.id,
            status: 'executed',
            resultMessage: `已重扫本地源：新增待办 ${res.totalSynced} 条`,
          };
        }
        case 'dispatch_task': {
          const runtime = cmd.payload.runtime === 'codex' ? 'codex' : 'agy';
          const permissionMode =
            cmd.payload.permissionMode === 'workspace-write' ? 'workspace-write' : 'read-only';
          const run = this.deps.taskRunner.dispatch({
            taskId: typeof cmd.payload.taskId === 'string' ? cmd.payload.taskId : undefined,
            title: typeof cmd.payload.title === 'string' ? cmd.payload.title : undefined,
            runtime,
            workspacePath:
              typeof cmd.payload.workspacePath === 'string' && cmd.payload.workspacePath.trim()
                ? cmd.payload.workspacePath.trim()
                : process.cwd(),
            permissionMode,
            prompt: String(cmd.payload.prompt ?? ''),
            notifyOnComplete: cmd.payload.notifyOnComplete !== false,
          });
          return {
            id: cmd.id,
            status: 'executed',
            resultMessage: `已派发 ${run.runtime.toUpperCase()} (${run.permissionMode}) 启动执行 · Run ${run.id}`,
          };
        }
        case 'cancel_task_run': {
          const runId = String(cmd.payload.runId ?? '');
          this.deps.taskRunner.cancelRun(runId);
          return {
            id: cmd.id,
            status: 'executed',
            resultMessage: `已终止运行 ${runId}`,
          };
        }
        case 'push_daily_digest': {
          if (!this.deps.inboxDigest) {
            return { id: cmd.id, status: 'failed', resultMessage: 'InboxDigestService 未初始化' };
          }
          const date = typeof cmd.payload.date === 'string' ? cmd.payload.date : undefined;
          const customMarkdown =
            typeof cmd.payload.customMarkdown === 'string' ? cmd.payload.customMarkdown : undefined;
          const customTitle =
            typeof cmd.payload.customTitle === 'string' ? cmd.payload.customTitle : undefined;
          const res = await this.deps.inboxDigest.pushDailyDigestToFeishu({
            date,
            force: true,
            customMarkdown,
            customTitle,
          });
          return {
            id: cmd.id,
            status: res.ok ? 'executed' : 'failed',
            resultMessage: res.ok
              ? `已通过 Botmux 推送今日战报 (${res.report.date})`
              : res.reason ?? '推送失败',
          };
        }
        case 'ack_inbox_item': {
          if (!this.deps.inboxDigest) {
            return { id: cmd.id, status: 'failed', resultMessage: 'InboxDigestService 未初始化' };
          }
          const itemId = String(cmd.payload.itemId ?? '');
          if (!itemId) return { id: cmd.id, status: 'failed', resultMessage: '缺少 itemId' };
          this.deps.inboxDigest.ackItem(itemId, cmd.payload.action === 'dismiss' ? 'dismiss' : 'ack');
          return { id: cmd.id, status: 'executed', resultMessage: `已标记处理 ${itemId}` };
        }
        case 'ack_all_delivered': {
          if (!this.deps.inboxDigest) {
            return { id: cmd.id, status: 'failed', resultMessage: 'InboxDigestService 未初始化' };
          }
          const res = await this.deps.inboxDigest.ackAllDelivered();
          return { id: cmd.id, status: 'executed', resultMessage: `已批量验收 ${res.acked} 条已完成会话` };
        }
        case 'restart_runtime': {
          const rtId = String(cmd.payload.runtimeId ?? '');
          if (rtId !== 'botmux' && rtId !== 'cc-connect') {
            return { id: cmd.id, status: 'failed', resultMessage: `不支持远程重启: ${rtId}` };
          }
          const act = await this.deps.watchdog.restartRuntime(rtId);
          await this.deps.runtimeRegistry.refreshAll();
          return {
            id: cmd.id,
            status: act.status === 'executed' ? 'executed' : 'failed',
            resultMessage: act.resultMessage ?? act.status,
          };
        }
        case 'sync_history': {
          if (!this.deps.historyService) {
            return { id: cmd.id, status: 'failed', resultMessage: 'HistoryService 未初始化' };
          }
          const full = Boolean(cmd.payload.full);
          const hs = await this.deps.historyService.syncAll({
            full,
            includeRemote: cmd.payload.includeRemote !== false,
            includeGit: cmd.payload.includeGit !== false,
          });
          this.forceHistoryPush = true;
          const errCount = Object.keys(hs.remoteErrors).length;
          return {
            id: cmd.id,
            status: 'executed',
            resultMessage: `${full ? '全量' : '增量'}历史同步完成：${hs.totalRows} 条会话日${errCount > 0 ? ` (${errCount} 台远端待重试)` : ''}`,
          };
        }
        case 'probe_remote_hosts': {
          if (!this.deps.remoteHosts) {
            return { id: cmd.id, status: 'failed', resultMessage: 'RemoteHostService 未初始化' };
          }
          const hostId = typeof cmd.payload.hostId === 'string' ? cmd.payload.hostId.trim() : '';
          if (hostId) {
            const snap = await this.deps.remoteHosts.probeHost(hostId, { force: true });
            if (!snap) {
              return { id: cmd.id, status: 'failed', resultMessage: `远端设备不存在: ${hostId}` };
            }
            return {
              id: cmd.id,
              status: snap.status === 'offline' ? 'failed' : 'executed',
              resultMessage: `${snap.config.label}: ${snap.status}${snap.channelUsed ? ` (${snap.channelUsed})` : ''}${snap.lastError ? ` | ${snap.lastError}` : ''}`,
            };
          }
          const snaps = await this.deps.remoteHosts.probeDueHosts({ force: true });
          const online = snaps.filter((s) => s.status === 'online').length;
          return {
            id: cmd.id,
            status: 'executed',
            resultMessage: `已完成远端探测：${online}/${snaps.length} 在线`,
          };
        }
        case 'scan_skills': {
          const scanned = this.deps.skillService.scanAll();
          const telemetry = this.deps.skillService.getTelemetry({ force: true });
          return {
            id: cmd.id,
            status: 'executed',
            resultMessage: `已重扫 Skills (${scanned.skills.length}) 与 30d 工具调用 (${telemetry.summary.totalToolCalls30d})`,
          };
        }
        case 'archive_skill': {
          const skillId = String(cmd.payload.skillId ?? '');
          const res = this.deps.skillService.archiveSkill(skillId);
          return {
            id: cmd.id,
            status: res.ok ? 'executed' : 'failed',
            resultMessage: res.ok ? `已归档 Skill: ${res.archived?.name ?? skillId}` : (res.error ?? '归档失败'),
          };
        }
        case 'archive_unused_skills': {
          const source = typeof cmd.payload.source === 'string' ? (cmd.payload.source as never) : undefined;
          const res = this.deps.skillService.archiveUnusedSkills({ source });
          return {
            id: cmd.id,
            status: 'executed',
            resultMessage: `已批量归档 ${res.archivedCount} 个 30d 未使用 Skill（跳过 ${res.skippedCount} 个保护项）`,
          };
        }
        case 'restore_skill': {
          const archiveId = String(cmd.payload.archiveId ?? '');
          const res = this.deps.skillService.restoreArchivedSkill(archiveId);
          return {
            id: cmd.id,
            status: res.ok ? 'executed' : 'failed',
            resultMessage: res.ok ? `已恢复 Skill: ${res.restoredName ?? archiveId}` : (res.error ?? '恢复失败'),
          };
        }
        case 'toggle_plugin': {
          const pluginName = String(cmd.payload.pluginName ?? '');
          const enabled = Boolean(cmd.payload.enabled);
          const res = this.deps.skillService.toggleAgyPlugin(pluginName, enabled);
          return {
            id: cmd.id,
            status: res.ok ? 'executed' : 'failed',
            resultMessage: res.ok
              ? `插件 ${pluginName} 已${enabled ? '启用' : '禁用'}`
              : (res.error ?? '切换失败'),
          };
        }
        case 'update_digest_schedule': {
          const enabled =
            typeof cmd.payload.enabled === 'boolean'
              ? cmd.payload.enabled
              : this.deps.db.getSettings().dailyDigestEnabled;
          const rawHour = Number(cmd.payload.hour);
          const rawMinute = Number(cmd.payload.minute);
          if (
            !Number.isInteger(rawHour) ||
            rawHour < 0 ||
            rawHour > 23 ||
            !Number.isInteger(rawMinute) ||
            rawMinute < 0 ||
            rawMinute > 59
          ) {
            return {
              id: cmd.id,
              status: 'failed',
              resultMessage: '触发时间格式非法，小时需为 0-23、分钟需为 0-59',
            };
          }
          const updated = this.deps.db.updateSettings({
            dailyDigestEnabled: enabled,
            dailyDigestHour: rawHour,
            dailyDigestMinute: rawMinute,
          });
          const resetTodayLock = Boolean(cmd.payload.resetTodayLock);
          if (enabled && resetTodayLock) {
            this.deps.inboxDigest?.resetTodayDigestPushLock();
          }
          this.deps.notifier.emitEvent('settings_updated', {
            dailyDigestEnabled: updated.dailyDigestEnabled,
            dailyDigestHour: updated.dailyDigestHour,
            dailyDigestMinute: updated.dailyDigestMinute,
          });
          const hhmm = `${String(rawHour).padStart(2, '0')}:${String(rawMinute).padStart(2, '0')}`;
          return {
            id: cmd.id,
            status: 'executed',
            resultMessage: enabled
              ? `已设置每日战报定时推送为 ${hhmm}${resetTodayLock ? '（今日按新时间生效）' : ''}`
              : '已关闭每日战报定时自动推送',
          };
        }
        default:
          return {
            id: cmd.id,
            status: 'failed',
            resultMessage: `不支持的远程指令类型: ${cmd.commandType}`,
          };
      }
    } catch (err) {
      return {
        id: cmd.id,
        status: 'failed',
        resultMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async syncOnce(): Promise<{
    ok: boolean;
    pulledTasks: number;
    executedCommands: number;
    error?: string;
  }> {
    if (this.syncing) {
      return { ok: true, pulledTasks: 0, executedCommands: 0 };
    }
    const cfg = this.loadConfig();
    if (!cfg || !cfg.enabled) {
      return { ok: false, pulledTasks: 0, executedCommands: 0, error: 'cloud sync not configured' };
    }

    this.syncing = true;
    const base = cfg.baseUrl.replace(/\/+$/, '');
    let pulledTasks = 0;
    const commandAcks: Array<{ id: string; status: 'executed' | 'failed'; resultMessage: string }> =
      [];

    try {
      // 1. Pull cloud task changes & pending remote commands
      const pullResp = await this.fetchImpl(`${base}/openapi/sync/pull`, {
        method: 'GET',
        headers: this.buildHeaders(cfg.apiKey, false),
        signal: AbortSignal.timeout(12_000),
      });

      if (!pullResp.ok) {
        const text = (await pullResp.text()).slice(0, 220);
        throw new Error(`PULL HTTP ${pullResp.status}: ${text}`);
      }

      const pullData = (await pullResp.json()) as CloudPullPayload;
      for (const ct of pullData.tasks ?? []) {
        if (this.deps.taskService.upsertFromCloud(ct)) {
          pulledTasks += 1;
        }
      }

      for (const cmd of pullData.pendingCommands ?? []) {
        const ack = await this.executeRemoteCommand(cmd);
        commandAcks.push(ack);
      }

      // 2. Push fresh sanitized local snapshots + merged tasks + command ACKs
      const settings = this.deps.db.getSettings();
      const botmux = this.deps.notifier.getBotmuxSafeStatus();
      const latestReports = this.deps.radar.listReports(1);
      const latestRadar = latestReports[0]
        ? this.deps.radar.getReportWithItems(latestReports[0].id)
        : null;

      const localTasks = this.deps.taskService.list().map((t) => ({
        externalId: t.id,
        title: t.title,
        description: t.description,
        priority: t.priority,
        status: t.status,
        category: t.category,
        source: t.source,
        ownerAgent: t.ownerAgent,
        linkedSessionId: t.linkedSessionId,
        remindEnabled: t.remindEnabled,
        remindAt: t.remindAt,
        remindIntervalMin: t.remindIntervalMin,
        escalationPolicy: t.escalationPolicy,
        colleagueDraft: t.colleagueDraft,
        externalLinks: t.externalLinks,
        lastProgressAt: t.lastProgressAt,
        clientUpdatedAt: t.updatedAt,
        isDeleted: false,
      }));

      const inboxSnapshot = this.deps.inboxDigest
        ? await this.deps.inboxDigest.getInboxSnapshot()
        : null;
      const digestSnapshot = this.deps.inboxDigest
        ? await this.deps.inboxDigest.getDailyDigest()
        : null;
      const cachedRuntimes = this.deps.runtimeRegistry.getCached().map((rt) => {
        const pill = inboxSnapshot?.runtimes.find((p) => p.id === rt.id);
        return pill ? { ...rt, activeSessions: pill.runningSessions } : rt;
      });

      const remoteHostSnapshots = this.deps.remoteHosts
        ? this.deps.remoteHosts.listSnapshots().map((s) => ({
            id: s.config.id,
            label: s.config.label,
            mode: s.config.mode,
            enabled: s.config.enabled,
            watchGpu: s.config.watchGpu,
            pollIntervalSec: s.config.pollIntervalSec,
            status: s.status,
            channelUsed: s.channelUsed,
            latencyMs: s.latencyMs,
            hostname: s.hostname,
            os: s.os,
            arch: s.arch,
            uptimeSec: s.uptimeSec,
            cpuCores: s.cpuCores,
            load1m: s.load1m,
            load5m: s.load5m,
            load15m: s.load15m,
            memTotalMb: s.memTotalMb,
            memUsedMb: s.memUsedMb,
            memUsagePercent: s.memUsagePercent,
            gpus: s.gpus,
            computeProcesses: s.computeProcesses.slice(0, 6),
            runtimes: s.runtimes,
            sessionsTotal: s.sessionsTotal,
            runningSessions: s.runningSessions,
            waitingSessions: s.waitingSessions,
            consecutiveFailures: s.consecutiveFailures,
            lastError: s.lastError,
            lastCheckedAt: s.lastCheckedAt,
            lastOnlineAt: s.lastOnlineAt,
          }))
        : undefined;

      // Push compact history bundle on first sync, when row count changes, when forced, or every 5 min
      let historySnapshot: ReturnType<HistoryService['buildCloudSnapshot']> | undefined;
      let pushedHistoryRows = this.lastHistoryRowCount;
      if (this.deps.historyService) {
        const hs = this.deps.historyService.getSyncStatus();
        const nowMs = Date.now();
        const due =
          this.forceHistoryPush ||
          this.lastHistoryPushMs === 0 ||
          hs.totalRows !== this.lastHistoryRowCount ||
          nowMs - this.lastHistoryPushMs >= 5 * 60_000;
        if (due && hs.totalRows > 0) {
          historySnapshot = this.deps.historyService.buildCloudSnapshot(21);
          pushedHistoryRows = hs.totalRows;
        }
      }

      const pushBody = {
        agentHost: cfg.agentHost ?? 'mac-primary',
        meta: {
          agentHost: cfg.agentHost ?? 'mac-primary',
          killSwitch: settings.killSwitch,
          lastWatchdogRunAt: this.deps.watchdog.getLastRunAt(),
          botmuxBotName: botmux.botName,
          botmuxConfigured: botmux.configured,
          memoryMb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10,
          uptimeSec: Math.round(process.uptime()),
          localUrl: 'http://127.0.0.1:4310',
          realHeals7d: this.deps.watchdog.countRealHeals(7),
          diagnosticsCount7d: this.deps.watchdog.countDiagnostics(7),
          lastDigestPushedDate: inboxSnapshot?.lastDigestPushedDate ?? null,
          lastDigestPushedAt: inboxSnapshot?.lastDigestPushedAt ?? null,
          dailyDigestEnabled: settings.dailyDigestEnabled,
          dailyDigestHour: settings.dailyDigestHour,
          dailyDigestMinute: settings.dailyDigestMinute,
        },
        runtimes: cachedRuntimes,
        sessions: this.deps.sessionService.list({ limit: 120 }),
        skills: this.deps.skillService.listSkills(),
        mcpServers: this.deps.skillService.listMcpServers(),
        skillsTelemetry: this.deps.skillService.getTelemetry(),
        radarReport: latestRadar?.report ?? null,
        radarItems: latestRadar?.items ?? [],
        auditLogs: this.deps.watchdog.listActions(60, undefined, { includeDiagnostics: false }),
        usage: this.deps.usageService.getSummary({ cacheTtlMs: 60_000 }),
        taskRuns: this.deps.taskRunner.listRuns(30),
        topology: this.deps.topologyService.getSnapshot(),
        inbox: inboxSnapshot,
        digest: digestSnapshot,
        ...(historySnapshot ? { history: historySnapshot } : {}),
        ...(remoteHostSnapshots !== undefined ? { remoteHosts: remoteHostSnapshots } : {}),
        tasks: localTasks,
        commandAcks,
      };

      const pushResp = await this.fetchImpl(`${base}/openapi/sync/push`, {
        method: 'POST',
        headers: this.buildHeaders(cfg.apiKey, true),
        body: JSON.stringify(pushBody),
        signal: AbortSignal.timeout(20_000),
      });

      if (!pushResp.ok) {
        const text = (await pushResp.text()).slice(0, 220);
        throw new Error(`PUSH HTTP ${pushResp.status}: ${text}`);
      }

      if (historySnapshot) {
        this.lastHistoryPushMs = Date.now();
        this.lastHistoryRowCount = pushedHistoryRows;
        this.forceHistoryPush = false;
      }

      this.lastSyncAt = new Date().toISOString();
      this.lastSyncOk = true;
      this.lastError = null;
      this.totalSyncCount += 1;

      if (pulledTasks > 0 || commandAcks.length > 0) {
        this.deps.notifier.emitEvent('cloud_synced', {
          pulledTasks,
          executedCommands: commandAcks.length,
        });
      }

      return { ok: true, pulledTasks, executedCommands: commandAcks.length };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastSyncOk = false;
      this.lastError = msg;
      return { ok: false, pulledTasks, executedCommands: commandAcks.length, error: msg };
    } finally {
      this.syncing = false;
    }
  }
}
