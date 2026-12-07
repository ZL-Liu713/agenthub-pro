import { buildApp } from './app.js';

const HOST = '127.0.0.1';
const PORT = Number.parseInt(process.env.AGENTHUB_PORT ?? '4310', 10);

async function main() {
  const ctx = await buildApp({ serveStatic: true });

  // Warm initial snapshots asynchronously after listen so startup is instant
  await ctx.app.listen({ host: HOST, port: PORT });
  console.log(`[AgentHub_Pro] listening on http://${HOST}:${PORT}`);

  ctx.remoteHosts.setOnSessionsUpdated(async (allSessions) => {
    await ctx.watchdog.evaluateSessionTransitions(allSessions);
  });

  const warmUp = async () => {
    try {
      await ctx.runtimeRegistry.refreshAll();
      await ctx.sessionService.refreshAll();
      // Silent remote probe first if configured (runs asynchronously without blocking startup)
      await ctx.remoteHosts.probeDueHosts({ force: true, silent: true });
      const sessions = ctx.sessionService.list({ limit: 240 });
      // Seed watchdog session transition baseline silently so restarts NEVER spam alerts
      await ctx.watchdog.evaluateSessionTransitions(sessions);
      ctx.skillService.scanAll();
      ctx.taskService.syncExternalSources();
      // Non-blocking historical backfill (full on first boot, incremental thereafter)
      void ctx.historyService
        .syncAll({ includeRemote: true, includeGit: true })
        .then((hs) => {
          ctx.notifier.emitEvent('history_updated', { totalRows: hs.totalRows });
        })
        .catch((err) => {
          console.error('[AgentHub_Pro] initial history backfill error:', err);
        });
      if (ctx.cloudSync.getSafeStatus().enabled) {
        await ctx.cloudSync.syncOnce();
      }
    } catch (err) {
      console.error('[AgentHub_Pro] warm-up error:', err);
    }
  };
  void warmUp();

  // Independent remote-host poll loop (checks every 10s; each host honors its own pollIntervalSec & backoff)
  let remoteBusy = false;
  const remoteHostTimer = setInterval(async () => {
    if (remoteBusy) return;
    remoteBusy = true;
    try {
      await ctx.remoteHosts.probeDueHosts();
    } catch (err) {
      console.error('[AgentHub_Pro] remote host poll error:', err);
    } finally {
      remoteBusy = false;
    }
  }, 10_000);

  // Optional outbound bidirectional sync loop to remote cloud console (zero inbound ports exposed)
  const cloudSyncTimer = setInterval(async () => {
    if (!ctx.cloudSync.getSafeStatus().enabled) return;
    try {
      await ctx.cloudSync.syncOnce();
    } catch (err) {
      console.error('[AgentHub_Pro] cloud sync error:', err);
    }
  }, ctx.cloudSync.getIntervalMs());

  // Fast lightweight session loop (every 5s, zero subprocesses, <20ms):
  // Immediately pushes SSE updates & evaluates live notification transitions whenever a session changes.
  let fastBusy = false;
  const fastSessionTimer = setInterval(async () => {
    if (fastBusy) return;
    fastBusy = true;
    try {
      const res = ctx.sessionService.refreshFast();
      if (res.changed) {
        ctx.notifier.emitEvent('inbox_updated', {
          source: 'fast_poll',
          durationMs: res.durationMs,
        });
        await ctx.watchdog.evaluateSessionTransitions(res.sessions);
      }
    } catch (err) {
      console.error('[AgentHub_Pro] fast session poll error:', err);
    } finally {
      fastBusy = false;
    }
  }, 5_000);

  // Full Watchdog loop (dynamic interval from settings — hot-applies without restart; defaults to 60s)
  let watchdogBusy = false;
  let watchdogTimeout: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const scheduleNextWatchdog = () => {
    if (stopped) return;
    const intervalSec = Math.max(ctx.db.getSettings().watchdogIntervalSec, 15);
    watchdogTimeout = setTimeout(async () => {
      if (!watchdogBusy && !stopped) {
        watchdogBusy = true;
        try {
          await ctx.watchdog.runSweep({ refreshSnapshots: true });
        } catch (err) {
          console.error('[AgentHub_Pro] watchdog sweep error:', err);
        } finally {
          watchdogBusy = false;
        }
      }
      scheduleNextWatchdog();
    }, intervalSec * 1000);
  };
  scheduleNextWatchdog();

  // Periodic external task source sync (every 5 min: workstreams Markdown + Codex Goals)
  const taskSyncTimer = setInterval(() => {
    try {
      const res = ctx.taskService.syncExternalSources();
      if (res.totalSynced > 0) {
        ctx.notifier.emitEvent('task_updated', { synced: res.totalSynced });
      }
    } catch (err) {
      console.error('[AgentHub_Pro] task sync error:', err);
    }
  }, 5 * 60_000);

  // Weekly Tech Radar scheduler check (every 15 min: Sunday 21:00 local time if not yet generated this week)
  let lastAutoRadarDate = '';
  const radarTimer = setInterval(async () => {
    const now = new Date();
    const dateKey = now.toISOString().slice(0, 10);
    if (now.getDay() === 0 && now.getHours() === 21 && lastAutoRadarDate !== dateKey) {
      lastAutoRadarDate = dateKey;
      try {
        await ctx.radar.runWeeklyScan({ pushToFeishu: true });
      } catch (err) {
        console.error('[AgentHub_Pro] weekly radar error:', err);
      }
    }
  }, 15 * 60_000);

  // Daily evening digest auto-push check (every 60s, pushes at most once per Shanghai date)
  const digestTimer = setInterval(async () => {
    try {
      await ctx.inboxDigest.maybeRunScheduledDigest();
    } catch (err) {
      console.error('[AgentHub_Pro] daily digest error:', err);
    }
  }, 60_000);

  // Low-frequency incremental history sync (every 30 min; decoupled from 30s live remote probe)
  const historySyncTimer = setInterval(async () => {
    try {
      const hs = await ctx.historyService.syncAll({
        full: false,
        includeRemote: true,
        includeGit: true,
      });
      ctx.notifier.emitEvent('history_updated', { totalRows: hs.totalRows });
    } catch (err) {
      console.error('[AgentHub_Pro] incremental history sync error:', err);
    }
  }, 30 * 60_000);

  const shutdown = async () => {
    stopped = true;
    clearInterval(fastSessionTimer);
    clearInterval(remoteHostTimer);
    if (watchdogTimeout) clearTimeout(watchdogTimeout);
    clearInterval(taskSyncTimer);
    clearInterval(radarTimer);
    clearInterval(digestTimer);
    clearInterval(historySyncTimer);
    clearInterval(cloudSyncTimer);
    await ctx.app.close();
    ctx.db.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[AgentHub_Pro] fatal startup error:', err);
  process.exit(1);
});
