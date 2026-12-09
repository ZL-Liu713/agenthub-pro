import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import type {
  HealActionStatus,
  OverviewStats,
  PlatformSettings,
  RuntimeKind,
  SessionStatus,
  SkillSource,
  TaskCategory,
  TaskPriority,
  TaskStatus,
} from '@agenthub/shared';
import { createDatabase, type AppDatabase } from './db/database.js';
import { RuntimeRegistryService } from './adapters/runtimeAdapters.js';
import { SessionService } from './services/sessionService.js';
import { SkillCatalogService } from './services/skillService.js';
import { TaskService, type CreateTaskInput, type UpdateTaskInput } from './services/taskService.js';
import { NotificationService } from './services/notificationService.js';
import { WatchdogService } from './services/watchdogService.js';
import { RadarService } from './services/radarService.js';
import { CloudSyncService } from './services/cloudSyncService.js';
import { UsageService } from './services/usageService.js';
import {
  getPresetWorkspaces,
  TaskRunnerService,
  type DispatchTaskInput,
} from './services/taskRunnerService.js';
import { TopologyService } from './services/topologyService.js';
import { InboxDigestService } from './services/inboxDigestService.js';
import { RemoteHostService } from './services/remoteHostService.js';
import { HistoryService } from './services/historyService.js';

export interface AppContext {
  app: FastifyInstance;
  db: AppDatabase;
  runtimeRegistry: RuntimeRegistryService;
  sessionService: SessionService;
  skillService: SkillCatalogService;
  taskService: TaskService;
  notifier: NotificationService;
  watchdog: WatchdogService;
  radar: RadarService;
  remoteHosts: RemoteHostService;
  usageService: UsageService;
  taskRunner: TaskRunnerService;
  topologyService: TopologyService;
  inboxDigest: InboxDigestService;
  historyService: HistoryService;
  cloudSync: CloudSyncService;
}

export async function buildApp(options: {
  dbPath?: string;
  homeDir?: string;
  serveStatic?: boolean;
} = {}): Promise<AppContext> {
  const db = createDatabase(options.dbPath);
  const runtimeRegistry = new RuntimeRegistryService(db);
  const sessionService = new SessionService(db, options.homeDir);
  const skillService = new SkillCatalogService(db, options.homeDir);
  const taskService = new TaskService(db, options.homeDir);
  const notifier = new NotificationService(db, options.homeDir);
  const watchdog = new WatchdogService(db, runtimeRegistry, sessionService, taskService, notifier, {
    homeDir: options.homeDir,
  });
  const radar = new RadarService(db, skillService, taskService, notifier, {
    homeDir: options.homeDir,
  });
  const usageService = new UsageService(options.homeDir);
  const taskRunner = new TaskRunnerService(db, taskService, notifier);
  let cloudSyncRef: CloudSyncService | null = null;
  const topologyService = new TopologyService(
    {
      runtimeRegistry,
      sessionService,
      taskService,
      usageService,
      taskRunner,
      getCloudSync: () => cloudSyncRef,
    },
    options.homeDir
  );
  const remoteHosts = new RemoteHostService(
    { db, sessionService, notifier },
    { homeDir: options.homeDir }
  );
  const historyService = new HistoryService(db, options.homeDir, remoteHosts);
  const inboxDigest = new InboxDigestService(
    {
      db,
      runtimeRegistry,
      sessionService,
      taskService,
      watchdog,
      usageService,
      taskRunner,
      notifier,
      remoteHosts,
    },
    options.homeDir
  );
  const cloudSync = new CloudSyncService({
    db,
    runtimeRegistry,
    sessionService,
    skillService,
    taskService,
    notifier,
    watchdog,
    radar,
    usageService,
    taskRunner,
    topologyService,
    inboxDigest,
    historyService,
    remoteHosts,
  });
  cloudSyncRef = cloudSync;

  const app = Fastify({ logger: false });
  await app.register(cors, { origin: true });

  // Health
  app.get('/api/health', async () => ({
    ok: true,
    service: 'AgentHub_Pro',
    version: '1.0.0',
    uptimeSec: Math.round(process.uptime()),
    memoryMb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10,
    now: new Date().toISOString(),
  }));

  // Overview (metrics aligned with Action Inbox — zero L0 noise!)
  app.get('/api/overview', async () => {
    const runtimes = runtimeRegistry.getCached();
    const sessions = sessionService.list({ limit: 300 });
    const tasks = taskService.list();
    const skills = skillService.listSkills();
    const settings = db.getSettings();
    const inbox = await inboxDigest.getInboxSnapshot();

    const pendingRow = db.db
      .prepare("SELECT COUNT(*) as c FROM heal_actions WHERE status = 'pending_approval'")
      .get() as { c: number } | undefined;

    const alignedRuntimes = runtimes.map((rt) => {
      const pill = inbox.runtimes.find((p) => p.id === rt.id);
      return pill ? { ...rt, activeSessions: pill.runningSessions } : rt;
    });

    const stats: OverviewStats = {
      runtimesOnline: alignedRuntimes.filter((r) => r.health === 'healthy' || r.health === 'busy')
        .length,
      runtimesTotal: alignedRuntimes.length,
      sessionsRunning: inbox.kpis.runningNow,
      sessionsTotal: sessions.length,
      waitingForYou: inbox.kpis.waitingForYou,
      deliveredToday: inbox.kpis.deliveredToday,
      servicesDown: inbox.kpis.servicesDown,
      tasksActive: tasks.filter((t) => !['Done', 'Archived'].includes(t.status)).length,
      tasksOverdueOrBlocked: tasks.filter((t) => ['Stalled', 'Blocked'].includes(t.status)).length,
      tasksNeedsHuman: tasks.filter((t) => t.status === 'NeedsHuman').length,
      healsExecuted7d: watchdog.countRealHeals(7),
      diagnosticsLogged7d: watchdog.countDiagnostics(7),
      pendingApprovals: pendingRow?.c ?? 0,
      skillsTotal: skills.length,
      skillsConflicts: new Set(skills.filter((s) => s.hasConflict).map((s) => s.name)).size,
      killSwitch: settings.killSwitch,
      lastWatchdogRunAt: watchdog.getLastRunAt(),
    };

    const latestReports = radar.listReports(1);
    return {
      stats,
      runtimes: alignedRuntimes,
      pendingApprovals: watchdog.listActions(10, 'pending_approval'),
      urgentTasks: tasks
        .filter((t) => !['Done', 'Archived'].includes(t.status))
        .slice(0, 8),
      recentHeals: watchdog.listActions(10),
      latestRadar: latestReports[0] ?? null,
      botmuxStatus: notifier.getBotmuxSafeStatus(),
    };
  });

  // Action Inbox (unified decision stream + safe local jump/ack)
  // Pass ?fresh=1 (e.g. on menu bar popover open) to trigger a fast <20ms local session scan if stale >2s.
  app.get('/api/inbox', async (req) => {
    const q = req.query as { includeAcked?: string; fresh?: string };
    const wantFresh = q.fresh === '1' || q.fresh === 'true';
    if (wantFresh && Date.now() - sessionService.getLastRefreshMs() >= 2000) {
      sessionService.refreshFast();
    }
    return inboxDigest.getInboxSnapshot({ includeAcked: q.includeAcked === 'true' });
  });

  app.post('/api/inbox/ack', async (req, reply) => {
    const body = (req.body as { id?: string; action?: 'ack' | 'dismiss' } | undefined) ?? {};
    if (!body.id) return reply.code(400).send({ error: 'id is required' });
    inboxDigest.ackItem(body.id, body.action === 'dismiss' ? 'dismiss' : 'ack');
    return { ok: true };
  });

  app.post('/api/inbox/unack', async (req, reply) => {
    const body = (req.body as { id?: string } | undefined) ?? {};
    if (!body.id) return reply.code(400).send({ error: 'id is required' });
    inboxDigest.unackItem(body.id);
    return { ok: true };
  });

  app.post('/api/inbox/ack-delivered', async () => inboxDigest.ackAllDelivered());

  app.post('/api/inbox/open', async (req, reply) => {
    const body = (req.body as {
      kind?: 'dir' | 'terminal' | 'app';
      workspacePath?: string;
      appName?: string;
    } | undefined) ?? {};
    if (body.kind !== 'dir' && body.kind !== 'terminal' && body.kind !== 'app') {
      return reply.code(400).send({ error: 'kind must be dir, terminal, or app' });
    }
    const res = await inboxDigest.openLocalTarget({
      kind: body.kind,
      workspacePath: body.workspacePath,
      appName: body.appName,
    });
    return res.ok ? res : reply.code(400).send(res);
  });

  app.post('/api/runtimes/:id/restart', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (id !== 'botmux' && id !== 'cc-connect') {
      return reply.code(400).send({ error: '仅支持一键重启 botmux 或 cc-connect 守护进程' });
    }
    const action = await watchdog.restartRuntime(id);
    await runtimeRegistry.refreshAll();
    return { ok: action.status === 'executed', action };
  });

  // Daily Evening Digest (preview + manual Feishu bot push)
  app.get('/api/digest', async (req) => {
    const q = req.query as { date?: string };
    return inboxDigest.getDailyDigest(q.date);
  });

  app.post('/api/digest/push', async (req) => {
    const body =
      (req.body as
        | { date?: string; force?: boolean; customMarkdown?: string; customTitle?: string }
        | undefined) ?? {};
    return inboxDigest.pushDailyDigestToFeishu({
      date: body.date,
      force: body.force !== false,
      customMarkdown: body.customMarkdown,
      customTitle: body.customTitle,
    });
  });

  // Historical productivity & usage analytics (local + remote read-only backfill persisted in SQLite)
  app.get('/api/history/overview', async (req) => {
    const q = req.query as { range?: string; hostId?: string; runtime?: string };
    if (!historyService.hasAnyHistory() && !historyService.getSyncStatus().syncing) {
      await historyService.syncAll({ full: true, includeRemote: false, includeGit: false });
    }
    return historyService.getOverview({
      range: q.range,
      hostId: q.hostId,
      runtime: q.runtime,
    });
  });

  app.get('/api/history/day/:date', async (req) => {
    const { date } = req.params as { date: string };
    const q = req.query as { hostId?: string; runtime?: string };
    return historyService.getDayDetail(date, {
      hostId: q.hostId,
      runtime: q.runtime,
    });
  });

  app.post('/api/history/sync', async (req) => {
    const q = req.query as { full?: string; remote?: string; git?: string };
    const body = (req.body as { full?: boolean; includeRemote?: boolean; includeGit?: boolean } | undefined) ?? {};
    const full = body.full ?? (q.full === 'true' ? true : q.full === 'false' ? false : undefined);
    const includeRemote = body.includeRemote ?? (q.remote === 'false' ? false : true);
    const includeGit = body.includeGit ?? (q.git === 'false' ? false : true);
    const status = await historyService.syncAll({ full, includeRemote, includeGit });
    notifier.emitEvent('history_updated', { totalRows: status.totalRows, latestDate: status.latestDate });
    return status;
  });

  // SSE stream
  app.get('/api/events', async (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    reply.raw.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

    const unsub = notifier.subscribe((evt) => {
      reply.raw.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
    });
    const keepAlive = setInterval(() => {
      reply.raw.write(': ping\n\n');
    }, 25_000);

    req.raw.on('close', () => {
      clearInterval(keepAlive);
      unsub();
    });
    return reply;
  });

  // Runtimes
  app.get('/api/runtimes', async (req) => {
    const query = req.query as { refresh?: string };
    const items =
      query.refresh === 'true' ? await runtimeRegistry.refreshAll() : runtimeRegistry.getCached();
    return { items: items.length > 0 ? items : await runtimeRegistry.refreshAll() };
  });

  app.post('/api/runtimes/refresh', async () => {
    const items = await runtimeRegistry.refreshAll();
    notifier.emitEvent('runtimes_updated', { count: items.length });
    return { items };
  });

  // Sessions
  app.get('/api/sessions', async (req) => {
    const q = req.query as {
      runtime?: RuntimeKind;
      status?: SessionStatus;
      hostId?: string;
      q?: string;
      refresh?: string;
      limit?: string;
    };
    if (q.refresh === 'true') {
      await sessionService.refreshAll();
    }
    let items = sessionService.list({
      runtime: q.runtime,
      status: q.status,
      q: q.q,
      limit: q.limit ? Number.parseInt(q.limit, 10) : 180,
    });
    if (q.hostId && q.hostId !== 'all') {
      items = items.filter((s) => (s.hostId ?? 'local') === q.hostId);
    }
    return { items };
  });

  app.post('/api/sessions/refresh', async () => {
    const items = await sessionService.refreshAll();
    return { items };
  });

  app.get('/api/sessions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const detail = sessionService.getDetail(decodeURIComponent(id));
    if (!detail) return reply.code(404).send({ error: 'Session not found' });
    const isRemote = Boolean(detail.session.hostId && detail.session.hostId !== 'local');
    const recentTranscript = isRemote
      ? await remoteHosts.fetchRemoteSessionTranscript(detail.session)
      : detail.recentTranscript;
    const gitContext = isRemote
      ? null
      : await inboxDigest.getSessionGitContext(detail.session.workspacePath);
    return { session: detail.session, recentTranscript, gitContext };
  });

  // Remote Hosts (SSH stateless probe + Orca paired environment fallback)
  app.get('/api/remote-hosts', async () => ({
    items: remoteHosts.listSnapshots(),
  }));

  app.get('/api/remote-hosts/discover', async () => ({
    items: await remoteHosts.discoverCandidates(),
  }));

  app.post('/api/remote-hosts/test', async (req) => {
    const body = (req.body as {
      mode?: 'auto' | 'ssh' | 'orca';
      sshHost?: string;
      orcaEnvironment?: string;
    }) ?? {};
    return remoteHosts.testConnection(body);
  });

  app.post('/api/remote-hosts/probe-all', async () => {
    const items = await remoteHosts.probeDueHosts({ force: true });
    return { items };
  });

  app.post('/api/remote-hosts', async (req, reply) => {
    const body = (req.body as {
      id?: string;
      label: string;
      mode?: 'auto' | 'ssh' | 'orca';
      sshHost?: string;
      orcaEnvironment?: string;
      enabled?: boolean;
      pollIntervalSec?: number;
      watchGpu?: boolean;
      alertOnGpuDrop?: boolean;
      tags?: string[];
      probeNow?: boolean;
    }) ?? { label: '' };
    try {
      const config = remoteHosts.upsertConfig(body);
      if (config.enabled && body.probeNow !== false) {
        void remoteHosts.probeHost(config.id, { force: true });
      }
      return reply.code(201).send({ config, snapshot: remoteHosts.getSnapshot(config.id) });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.patch('/api/remote-hosts/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = remoteHosts.listConfigs().find((c) => c.id === id);
    if (!existing) return reply.code(404).send({ error: 'Remote host not found' });
    const patch = (req.body as Partial<typeof existing> & { probeNow?: boolean }) ?? {};
    try {
      const config = remoteHosts.upsertConfig({
        ...existing,
        ...patch,
        id: existing.id,
      });
      if (config.enabled && patch.probeNow) {
        void remoteHosts.probeHost(config.id, { force: true });
      }
      return { config, snapshot: remoteHosts.getSnapshot(config.id) };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/remote-hosts/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = remoteHosts.deleteConfig(id);
    if (!ok) return reply.code(404).send({ error: 'Remote host not found' });
    return { ok: true };
  });

  app.post('/api/remote-hosts/:id/probe', async (req, reply) => {
    const { id } = req.params as { id: string };
    const snap = await remoteHosts.probeHost(id, { force: true });
    if (!snap) return reply.code(404).send({ error: 'Remote host not found' });
    return snap;
  });

  // Tasks
  app.get('/api/tasks', async (req) => {
    const q = req.query as {
      status?: TaskStatus;
      priority?: TaskPriority;
      category?: TaskCategory;
      q?: string;
    };
    return { items: taskService.list(q) };
  });

  app.post('/api/tasks', async (req, reply) => {
    const body = req.body as CreateTaskInput;
    if (!body?.title || !body.title.trim()) {
      return reply.code(400).send({ error: 'title is required' });
    }
    const created = taskService.create(body);
    notifier.emitEvent('task_updated', created);
    return reply.code(201).send(created);
  });

  app.get('/api/tasks/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = taskService.getById(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    return { task, events: taskService.getEvents(id) };
  });

  app.patch('/api/tasks/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as UpdateTaskInput & { forceTransition?: boolean };
    try {
      const updated = taskService.update(id, body, { forceTransition: body.forceTransition });
      notifier.emitEvent('task_updated', updated);
      return updated;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/tasks/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = taskService.delete(id);
    if (!ok) return reply.code(404).send({ error: 'Task not found' });
    return { ok: true };
  });

  app.post('/api/tasks/sync', async () => {
    const result = taskService.syncExternalSources();
    notifier.emitEvent('tasks_synced', result);
    return result;
  });

  app.post('/api/tasks/:id/colleague-draft', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body as { colleagueName?: string } | undefined) ?? {};
    try {
      return taskService.generateColleagueDraft(id, body.colleagueName || '相关同学');
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tasks/:id/escalate', async (req, reply) => {
    const { id } = req.params as { id: string };
    const task = taskService.getById(id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const action = await watchdog.checkTaskSlaAndEscalate(task, Date.now(), { manualForce: true });
    return { ok: true, action };
  });

  // Skills, Tools & MCP Management
  app.get('/api/skills', async (req) => {
    const q = req.query as { q?: string; source?: SkillSource; conflictsOnly?: string };
    const skills = skillService.listSkills({
      q: q.q,
      source: q.source,
      conflictsOnly: q.conflictsOnly === 'true',
    });
    const mcpServers = skillService.listMcpServers();
    const telemetry = skillService.getTelemetry();
    return { skills, mcpServers, telemetry };
  });

  app.get('/api/skills/telemetry', async (req) => {
    const q = req.query as { force?: string };
    return skillService.getTelemetry({ force: q.force === 'true' });
  });

  app.post('/api/skills/scan', async () => {
    const result = skillService.scanAll();
    const telemetry = skillService.getTelemetry({ force: true });
    return {
      skillsCount: result.skills.length,
      mcpCount: result.mcpServers.length,
      skills: result.skills,
      mcpServers: result.mcpServers,
      telemetry,
    };
  });

  app.post('/api/skills/archive-unused', async (req) => {
    const body = (req.body ?? {}) as { ids?: string[]; source?: SkillSource };
    return skillService.archiveUnusedSkills({
      ids: Array.isArray(body.ids) ? body.ids : undefined,
      source: body.source,
    });
  });

  app.post('/api/skills/archived/:archiveId/restore', async (req, reply) => {
    const { archiveId } = req.params as { archiveId: string };
    const res = skillService.restoreArchivedSkill(archiveId);
    if (!res.ok) return reply.code(400).send(res);
    return res;
  });

  app.post('/api/skills/plugins/:name/toggle', async (req, reply) => {
    const { name } = req.params as { name: string };
    const body = (req.body ?? {}) as { enabled?: boolean };
    if (typeof body.enabled !== 'boolean') {
      return reply.code(400).send({ ok: false, error: 'enabled (boolean) is required' });
    }
    const res = skillService.toggleAgyPlugin(name, body.enabled);
    if (!res.ok) return reply.code(400).send(res);
    return res;
  });

  app.post('/api/skills/:id/archive', async (req, reply) => {
    const { id } = req.params as { id: string };
    const res = skillService.archiveSkill(id);
    if (!res.ok) return reply.code(400).send(res);
    return res;
  });

  app.get('/api/skills/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const detail = skillService.getSkillContent(id);
    if (!detail) return reply.code(404).send({ error: 'Skill not found' });
    return detail;
  });

  // Watchdog & Audit (excludes legacy L0 probe spam by default)
  app.get('/api/audit', async (req) => {
    const q = req.query as {
      status?: HealActionStatus;
      limit?: string;
      includeDiagnostics?: string;
    };
    const includeDiagnostics = q.includeDiagnostics === 'true';
    const actions = watchdog.listActions(
      q.limit ? Number.parseInt(q.limit, 10) : 80,
      q.status,
      { includeDiagnostics }
    );
    const notifications = notifier.listRecentLogs(40);
    return {
      actions,
      notifications,
      lastWatchdogRunAt: watchdog.getLastRunAt(),
      realHeals7d: watchdog.countRealHeals(7),
      diagnosticsCount7d: watchdog.countDiagnostics(7),
    };
  });

  app.post('/api/audit/purge-diagnostics', async () => {
    const removed = watchdog.purgeDiagnosticNoise();
    return { ok: true, removed };
  });

  app.post('/api/watchdog/run', async () => {
    return watchdog.runSweep({ refreshSnapshots: true });
  });

  app.post('/api/audit/:id/approve', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await watchdog.approveAction(id);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/audit/:id/reject', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body as { reason?: string } | undefined) ?? {};
    try {
      return watchdog.rejectAction(id, body.reason || '人工拒绝执行');
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Weekly Tech Radar
  app.get('/api/radar/reports', async () => {
    const reports = radar.listReports(16);
    const latest = reports[0] ? radar.getReportWithItems(reports[0].id) : null;
    return { reports, latest };
  });

  app.get('/api/radar/reports/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const data = radar.getReportWithItems(id);
    if (!data) return reply.code(404).send({ error: 'Report not found' });
    return data;
  });

  app.post('/api/radar/scan', async (req) => {
    const body = (req.body as { pushToFeishu?: boolean } | undefined) ?? {};
    return radar.runWeeklyScan({ pushToFeishu: Boolean(body.pushToFeishu) });
  });

  app.post('/api/radar/reports/:id/push', async (req) => {
    const { id } = req.params as { id: string };
    return radar.pushReportToFeishu(id);
  });

  app.post('/api/radar/items/:id/convert-task', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return radar.convertItemToTask(id);
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/radar/items/:id/status', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { status?: 'installed' | 'ignored' };
    if (body?.status !== 'installed' && body?.status !== 'ignored') {
      return reply.code(400).send({ error: 'status must be installed or ignored' });
    }
    try {
      return radar.updateItemStatus(id, body.status);
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Settings & Notification test
  app.get('/api/settings', async () => ({
    settings: db.getSettings(),
    botmuxStatus: notifier.getBotmuxSafeStatus(),
  }));

  app.patch('/api/settings', async (req) => {
    const patch = req.body as Partial<PlatformSettings>;
    const updated = db.updateSettings(patch);
    notifier.emitEvent('settings_updated', { killSwitch: updated.killSwitch });
    return { settings: updated };
  });

  app.post('/api/notifications/test', async () => {
    return notifier.notify({
      dedupKey: `test_ping:${Date.now()}`,
      priority: 'P1',
      title: 'AgentHub_Pro 通道连通性测试',
      body: '这是一条来自本机 **AgentHub_Pro** 监控平台的测试通知，已复用 Botmux 飞书机器人与 macOS 通知通道。',
      cardFields: [
        { label: '控制台地址', value: 'http://127.0.0.1:4310' },
        { label: '状态', value: '监控引擎运行正常' },
      ],
      force: true,
    });
  });

  // Cloud Sync (optional external webhook/OpenAPI console)
  app.get('/api/cloud-sync/status', async () => ctxSafeCloudStatus(cloudSync));
  app.post('/api/cloud-sync/trigger', async () => cloudSync.syncOnce());

  // Usage monitoring (Tokens, Cache Hit Rate, Daily Trend, By Runtime & Model)
  app.get('/api/usage', async (req) => {
    const q = req.query as { refresh?: string };
    return usageService.getSummary({ forceRefresh: q.refresh === 'true' });
  });
  app.post('/api/usage/refresh', async () => {
    return usageService.getSummary({ forceRefresh: true });
  });

  // Live Agent Interaction Topology & Per-Agent Task Trajectory
  app.get('/api/topology', async () => topologyService.getSnapshot());
  app.get('/api/workspaces', async () => ({ items: getPresetWorkspaces() }));

  // Task Dispatch & Runner API
  app.get('/api/runs', async (req) => {
    const q = req.query as { taskId?: string; limit?: string };
    const limit = q.limit ? Number.parseInt(q.limit, 10) : 40;
    return { items: taskRunner.listRuns(limit, q.taskId) };
  });

  app.post('/api/dispatch', async (req, reply) => {
    const body = req.body as DispatchTaskInput;
    if (!body?.prompt || !body.prompt.trim()) {
      return reply.code(400).send({ error: 'prompt is required' });
    }
    const runtime = body.runtime === 'codex' ? 'codex' : 'agy';
    try {
      const run = taskRunner.dispatch({
        ...body,
        runtime,
        workspacePath: body.workspacePath || getPresetWorkspaces()[0]?.path || process.cwd(),
      });
      return reply.code(201).send(run);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/runs/:id/cancel', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return taskRunner.cancelRun(id);
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Serve built web frontend if present
  if (options.serveStatic !== false) {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const webDist = path.resolve(__dirname, '../../web/dist');
    if (fs.existsSync(webDist)) {
      await app.register(fastifyStatic, {
        root: webDist,
        prefix: '/',
      });
      app.setNotFoundHandler(async (req, reply) => {
        if (req.url.startsWith('/api/')) {
          return reply.code(404).send({ error: 'API route not found' });
        }
        return reply.sendFile('index.html');
      });
    }
  }

  return {
    app,
    db,
    runtimeRegistry,
    sessionService,
    skillService,
    taskService,
    notifier,
    watchdog,
    radar,
    remoteHosts,
    usageService,
    taskRunner,
    topologyService,
    inboxDigest,
    historyService,
    cloudSync,
  };
}

function ctxSafeCloudStatus(cloudSync: CloudSyncService) {
  return cloudSync.getSafeStatus();
}
