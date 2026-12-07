import os from 'node:os';
import path from 'node:path';
import type {
  AgentGraphNode,
  AgentInteractionEdge,
  AgentTaskTrajectory,
  AgentTrajectoryStep,
  TelemetryPoint,
  TopologySnapshot,
} from '@agenthub/shared';
import { openReadOnlySqlite } from '../db/database.js';
import type { RuntimeRegistryService } from '../adapters/runtimeAdapters.js';
import type { SessionService } from './sessionService.js';
import type { TaskService } from './taskService.js';
import type { UsageService } from './usageService.js';
import type { TaskRunnerService } from './taskRunnerService.js';
import type { CloudSyncService } from './cloudSyncService.js';

export class TopologyService {
  private readonly history: TelemetryPoint[] = [];

  constructor(
    private readonly deps: {
      runtimeRegistry: RuntimeRegistryService;
      sessionService: SessionService;
      taskService: TaskService;
      usageService: UsageService;
      taskRunner: TaskRunnerService;
      getCloudSync: () => CloudSyncService | null;
    },
    private readonly homeDir = os.homedir()
  ) {}

  private countCodexSpawnEdges(): number {
    const ro = openReadOnlySqlite(path.join(this.homeDir, '.codex', 'state_5.sqlite'));
    if (!ro) return 0;
    try {
      const row = ro.prepare('SELECT COUNT(*) as c FROM thread_spawn_edges').get() as
        | { c: number }
        | undefined;
      return row?.c ?? 0;
    } catch {
      return 0;
    } finally {
      ro.close();
    }
  }

  getSnapshot(): TopologySnapshot {
    const nowIso = new Date().toISOString();
    const runtimes = this.deps.runtimeRegistry.getCached();
    const sessions = this.deps.sessionService.list({ limit: 160 });
    const tasks = this.deps.taskService.list();
    const runs = this.deps.taskRunner.listRuns(30);
    const usage = this.deps.usageService.getSummary({ cacheTtlMs: 60_000 });
    const cloudStatus = this.deps.getCloudSync()?.getSafeStatus() ?? null;
    const codexSpawnEdgesTotal = this.countCodexSpawnEdges();

    const rtMap = new Map(runtimes.map((r) => [r.id, r]));
    const usageByRt = new Map(usage.byRuntime.map((u) => [u.runtime, u]));
    const activeRunsByRt = (rt: 'agy' | 'codex') =>
      runs.filter((r) => r.runtime === rt && r.status === 'running').length;

    const totalCpu =
      Math.round(runtimes.reduce((s, r) => s + (r.cpuPercent ?? 0), 0) * 10) / 10;
    const totalMem =
      Math.round(runtimes.reduce((s, r) => s + (r.memoryMb ?? 0), 0) * 10) / 10;
    const activeSessionTotal = sessions.filter((s) => s.status === 'running').length;
    const runningDispatches = runs.filter((r) => r.status === 'running').length;

    this.history.push({
      ts: nowIso,
      cpuTotal: totalCpu,
      memTotalMb: totalMem,
      activeSessions: activeSessionTotal,
      runningDispatches,
    });
    if (this.history.length > 24) {
      this.history.splice(0, this.history.length - 24);
    }

    const agyRt = rtMap.get('agy');
    const codexRt = rtMap.get('codex');
    const orcaRt = rtMap.get('orca');
    const botmuxRt = rtMap.get('botmux');
    const ccRt = rtMap.get('cc-connect');

    const nodes: AgentGraphNode[] = [
      {
        id: 'hub',
        label: 'AgentHub_Pro',
        sublabel: '本地总控与派发大脑',
        kind: 'hub',
        health: runningDispatches > 0 ? 'busy' : 'healthy',
        activeSessions: activeSessionTotal,
        runningDispatches,
        todayTokens: usage.todayTokens,
        cpuPercent: totalCpu,
        memoryMb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10,
        summary: `统筹 5 运行时 · 活跃派发 ${runningDispatches} · 追踪 ${tasks.length} 项待办`,
      },
      {
        id: 'agy',
        label: 'Antigravity (AGY)',
        sublabel: '主力执行与多模态 Agent',
        kind: 'runtime',
        health: activeRunsByRt('agy') > 0 ? 'busy' : (agyRt?.health ?? 'unknown'),
        activeSessions: agyRt?.activeSessions ?? 0,
        runningDispatches: activeRunsByRt('agy'),
        todayTokens: usageByRt.get('agy')?.todayTokens ?? 0,
        cpuPercent: agyRt?.cpuPercent ?? 0,
        memoryMb: agyRt?.memoryMb ?? 0,
        summary: agyRt?.summary ?? '等待采集',
      },
      {
        id: 'codex',
        label: 'Codex (CLI & App)',
        sublabel: '代码工程与子 Agent 集群',
        kind: 'runtime',
        health: activeRunsByRt('codex') > 0 ? 'busy' : (codexRt?.health ?? 'unknown'),
        activeSessions: codexRt?.activeSessions ?? 0,
        runningDispatches: activeRunsByRt('codex'),
        todayTokens: usageByRt.get('codex')?.todayTokens ?? 0,
        cpuPercent: codexRt?.cpuPercent ?? 0,
        memoryMb: codexRt?.memoryMb ?? 0,
        summary: codexRt?.summary ?? '只读监控',
      },
      {
        id: 'orca',
        label: 'Orca Orchestrator',
        sublabel: '多 Worktree 工作区编排',
        kind: 'runtime',
        health: orcaRt?.health ?? 'unknown',
        activeSessions: orcaRt?.activeSessions ?? 0,
        runningDispatches: 0,
        todayTokens: 0,
        cpuPercent: orcaRt?.cpuPercent ?? 0,
        memoryMb: orcaRt?.memoryMb ?? 0,
        summary: orcaRt?.summary ?? '工作区编排',
      },
      {
        id: 'botmux',
        label: 'Botmux Gateway',
        sublabel: '飞书多 Bot 托管与触达网关',
        kind: 'runtime',
        health: botmuxRt?.health ?? 'unknown',
        activeSessions: botmuxRt?.activeSessions ?? 0,
        runningDispatches: 0,
        todayTokens: usageByRt.get('botmux')?.todayTokens ?? 0,
        cpuPercent: botmuxRt?.cpuPercent ?? 0,
        memoryMb: botmuxRt?.memoryMb ?? 0,
        summary: botmuxRt?.summary ?? '飞书机器人网关',
      },
      {
        id: 'cc-connect',
        label: 'cc-connect',
        sublabel: '常驻后台桥接守护进程',
        kind: 'runtime',
        health: ccRt?.health ?? 'unknown',
        activeSessions: ccRt?.activeSessions ?? 0,
        runningDispatches: 0,
        todayTokens: 0,
        cpuPercent: ccRt?.cpuPercent ?? 0,
        memoryMb: ccRt?.memoryMb ?? 0,
        summary: ccRt?.summary ?? 'LaunchAgent 常驻',
      },
      {
        id: 'codex-sub',
        label: 'Sub-Agent Swarm',
        sublabel: 'Codex 派生子代理群',
        kind: 'subagent',
        health: codexSpawnEdgesTotal > 0 ? 'healthy' : 'unknown',
        activeSessions: 0,
        runningDispatches: 0,
        todayTokens: 0,
        cpuPercent: 0,
        memoryMb: 0,
        summary: `累计真实主→子派生交互 ${codexSpawnEdgesTotal} 次`,
      },
      {
        id: 'cloud',
        label: '云端控制台',
        sublabel: '手机/网页远程控制台',
        kind: 'cloud',
        health: cloudStatus?.lastSyncOk ? 'healthy' : 'degraded',
        activeSessions: cloudStatus?.totalSyncCount ?? 0,
        runningDispatches: 0,
        todayTokens: 0,
        cpuPercent: 0,
        memoryMb: 0,
        summary: cloudStatus?.lastSyncOk
          ? `已同步 ${cloudStatus.totalSyncCount} 次 · 双向实时`
          : '等待云端同步',
      },
    ];

    const orcaAgyCount = sessions.filter(
      (s) => s.runtime === 'agy' && /[\\/]orca[\\/]/i.test(s.workspacePath ?? '')
    ).length;
    const orcaCodexCount = sessions.filter(
      (s) => s.runtime === 'codex' && /[\\/]orca[\\/]/i.test(s.workspacePath ?? '')
    ).length;
    const agyDispatches = runs.filter((r) => r.runtime === 'agy').length;
    const codexDispatches = runs.filter((r) => r.runtime === 'codex').length;

    const edges: AgentInteractionEdge[] = [
      {
        id: 'hub-agy',
        source: 'hub',
        target: 'agy',
        label: '任务派发 & 巡检',
        kind: 'orchestrate',
        active: activeRunsByRt('agy') > 0 || agyRt?.health === 'busy',
        intensity: activeRunsByRt('agy') > 0 ? 3 : 2,
        metricText:
          activeRunsByRt('agy') > 0
            ? `${activeRunsByRt('agy')} 执行中`
            : `累计派发 ${agyDispatches} · 监测 ${agyRt?.activeSessions ?? 0}`,
      },
      {
        id: 'hub-codex',
        source: 'hub',
        target: 'codex',
        label: '任务派发 & 只读观测',
        kind: 'orchestrate',
        active: activeRunsByRt('codex') > 0 || codexRt?.health === 'busy',
        intensity: activeRunsByRt('codex') > 0 ? 3 : 1,
        metricText:
          activeRunsByRt('codex') > 0
            ? `${activeRunsByRt('codex')} 执行中`
            : `累计派发 ${codexDispatches} · 只读守护`,
      },
      {
        id: 'botmux-agy',
        source: 'botmux',
        target: 'agy',
        label: '飞书托管路由',
        kind: 'delegate',
        active: (botmuxRt?.activeSessions ?? 0) > 0,
        intensity: (botmuxRt?.activeSessions ?? 0) > 0 ? 3 : 1,
        metricText: `${botmuxRt?.activeSessions ?? 0} 活跃托管 · ${usage.dedupedBotmuxAgySessions} 关联会话`,
      },
      {
        id: 'orca-agy',
        source: 'orca',
        target: 'agy',
        label: 'Worktree 协作',
        kind: 'delegate',
        active: orcaRt?.health === 'healthy' && orcaAgyCount > 0,
        intensity: orcaAgyCount > 0 ? 2 : 1,
        metricText: `${orcaAgyCount} 共享工作区会话`,
      },
      {
        id: 'orca-codex',
        source: 'orca',
        target: 'codex',
        label: 'Worktree 协作',
        kind: 'delegate',
        active: orcaCodexCount > 0,
        intensity: 1,
        metricText: `${orcaCodexCount} 共享工作区会话`,
      },
      {
        id: 'codex-spawn',
        source: 'codex',
        target: 'codex-sub',
        label: '主→子 Agent 派生',
        kind: 'spawn',
        active: codexSpawnEdgesTotal > 0,
        intensity: 2,
        metricText: `${codexSpawnEdgesTotal} 条真实派生边`,
      },
      {
        id: 'hub-botmux',
        source: 'hub',
        target: 'botmux',
        label: 'Botmux 定时提醒 & 完成通知',
        kind: 'notify',
        active: botmuxRt?.health === 'healthy' || botmuxRt?.health === 'busy',
        intensity: 2,
        metricText: '按需单次精准触达',
      },
      {
        id: 'hub-cloud',
        source: 'hub',
        target: 'cloud',
        label: 'OpenAPI 双向同步',
        kind: 'sync',
        active: Boolean(cloudStatus?.lastSyncOk),
        intensity: 3,
        metricText: `30s 心跳 · 已同步 ${cloudStatus?.totalSyncCount ?? 0} 次`,
      },
      {
        id: 'cc-hub',
        source: 'cc-connect',
        target: 'hub',
        label: '守护心跳上报',
        kind: 'sync',
        active: ccRt?.health === 'healthy' || ccRt?.health === 'degraded',
        intensity: 1,
        metricText: ccRt?.pid ? `PID ${ccRt.pid}` : '离线',
      },
    ];

    // Build per-Agent Task Trajectories (dispatched runs first, then tracked tasks, then recent active sessions)
    const trajectories: AgentTaskTrajectory[] = [];

    for (const run of runs.slice(0, 12)) {
      const isRunning = run.status === 'running';
      const isDone = run.status === 'completed';
      const isFailed = run.status === 'failed' || run.status === 'cancelled';

      const steps: AgentTrajectoryStep[] = [
        {
          id: `${run.id}:s1`,
          label: '看板布置指令',
          status: 'done',
          timestamp: run.createdAt,
          detail: `权限模式: ${run.permissionMode} · 工作区: ${run.workspacePath}`,
        },
        {
          id: `${run.id}:s2`,
          label: `${run.runtime.toUpperCase()} 接单启动`,
          status: 'done',
          timestamp: run.startedAt,
          detail: run.pid ? `子进程 PID ${run.pid} 已拉起` : '进程已派发',
        },
        {
          id: `${run.id}:s3`,
          label: '任务执行中',
          status: isRunning ? 'active' : isDone ? 'done' : 'failed',
          timestamp: run.finishedAt ?? run.startedAt,
          detail: isRunning
            ? run.logTail.slice(-160) || '正在运行并实时采集输出...'
            : `耗时 ${Math.round((run.durationMs ?? 0) / 1000)}s · exit=${run.exitCode ?? '-'}`,
        },
        {
          id: `${run.id}:s4`,
          label: isFailed ? '异常待介入' : '结果回写看板',
          status: isRunning ? 'pending' : isDone ? 'done' : 'failed',
          timestamp: run.finishedAt,
          detail: isRunning ? '等待执行结束' : run.outputSummary.slice(0, 180) || '已归档',
        },
        {
          id: `${run.id}:s5`,
          label: '云端同步 / 飞书触达',
          status: isRunning ? 'pending' : isDone ? 'done' : 'pending',
          timestamp: run.finishedAt,
          detail: run.notifyOnComplete ? '完成后自动通过 Botmux 飞书回传' : '仅更新本地与云端看板',
        },
      ];

      trajectories.push({
        id: `traj_run_${run.id}`,
        runtime: run.runtime,
        title: run.taskTitle,
        sourceKind: 'dispatch_run',
        status: run.status,
        model: run.runtime === 'agy' ? 'Antigravity CLI' : 'Codex Exec',
        workspacePath: run.workspacePath,
        startedAt: run.startedAt,
        updatedAt: run.finishedAt ?? run.startedAt,
        durationSec: run.durationMs ? Math.round(run.durationMs / 1000) : null,
        tokensUsed: 0,
        steps,
        outputPreview: run.outputSummary || run.logTail.slice(-400),
        runId: run.id,
      });
    }

    // Recent sessions mapped as agent completion trajectories
    const topRecentSessions = sessions.slice(0, 14);
    for (const s of topRecentSessions) {
      const isRun = s.status === 'running';
      const isErr = s.status === 'errored' || s.status === 'stalled';
      const steps: AgentTrajectoryStep[] = [
        {
          id: `${s.id}:1`,
          label: '会话初始化',
          status: 'done',
          timestamp: s.lastUserInputAt ?? s.lastActivityAt,
          detail: s.workspacePath ?? '默认工作区',
        },
        {
          id: `${s.id}:2`,
          label: `${s.runtime.toUpperCase()} 推理与工具调用`,
          status: isRun ? 'active' : isErr ? 'failed' : 'done',
          timestamp: s.lastActivityAt,
          detail: `${s.model ?? s.runtime}${s.stepCount > 0 ? ` · ${s.stepCount} 步` : ''}${s.tokensUsed > 0 ? ` · ${(s.tokensUsed / 1000).toFixed(1)}k tok` : ''}`,
        },
        {
          id: `${s.id}:3`,
          label: isRun ? '持续推进中' : isErr ? '停滞 / 异常' : '阶段收敛完成',
          status: isRun ? 'active' : isErr ? 'failed' : 'done',
          timestamp: s.lastActivityAt,
          detail: s.preview.slice(0, 140) || '已同步至监控面板',
        },
      ];

      trajectories.push({
        id: `traj_sess_${s.id}`,
        runtime: s.runtime,
        title: s.title,
        sourceKind: 'session',
        status: s.status,
        model: s.model,
        workspacePath: s.workspacePath,
        startedAt: s.lastUserInputAt ?? s.lastActivityAt,
        updatedAt: s.lastActivityAt,
        durationSec: null,
        tokensUsed: s.tokensUsed,
        steps,
        outputPreview: s.preview,
      });
    }

    return {
      generatedAt: nowIso,
      nodes,
      edges,
      trajectories,
      telemetryHistory: [...this.history],
      codexSpawnEdgesTotal,
    };
  }
}
