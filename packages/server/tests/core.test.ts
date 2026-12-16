import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { createDatabase } from '../src/db/database.js';
import {
  createAgyAdapter,
  createBotmuxAdapter,
  createCcConnectAdapter,
  createClaudeAdapter,
  createOrcaAdapter,
  RuntimeRegistryService,
} from '../src/adapters/runtimeAdapters.js';
import { SessionService } from '../src/services/sessionService.js';
import { SkillCatalogService } from '../src/services/skillService.js';
import { TaskService } from '../src/services/taskService.js';
import { NotificationService } from '../src/services/notificationService.js';
import { WatchdogService, isL3Forbidden } from '../src/services/watchdogService.js';
import { RadarService } from '../src/services/radarService.js';
import {
  UsageService,
  estimateModelCostUsd,
  parseCodexRolloutDailyUsage,
} from '../src/services/usageService.js';
import { TaskRunnerService } from '../src/services/taskRunnerService.js';
import {
  InboxDigestService,
  classifyDigestSessionSignal,
  cleanDigestUnresolvedText,
} from '../src/services/inboxDigestService.js';
import {
  isReplyAskingForInput,
  isActiveAgyTaskChild,
  findAgyCidsWithTaskChildren,
  detectActiveAgyBackgroundTask,
  classifyCodexSessionStatus,
  parseCodexRolloutTail,
  findCodexLockStates,
  findCodexTurnPendingQuestions,
  findClaudeLiveTaskChildSessionIds,
  inspectClaudeTranscript,
  normalizeWorkspaceUri,
} from '../src/services/sessionService.js';
import {
  RemoteHostService,
  REMOTE_PROBE_PY,
  isValidRemoteTarget,
  wrapCompressedPython,
  computeRemoteProbeBackoffSec,
} from '../src/services/remoteHostService.js';
import { HistoryService, buildRemoteHistoryScript, computeStreaks, toShanghaiDate } from '../src/services/historyService.js';
import { countRecentErrorLines, parseWindowsProcessesJson } from '../src/utils/exec.js';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';

function makeTempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-test-'));
}

describe('TaskService state machine & colleague draft safety', () => {
  it('enforces valid transitions and generates colleague draft without external send', () => {
    const appDb = createDatabase(':memory:');
    const tasks = new TaskService(appDb, makeTempHome());
    const created = tasks.create({
      title: '核对昨日任务执行日志',
      priority: 'P0',
      slaTimeoutMin: 30,
      escalationPolicy: 'draft_for_colleague',
    });
    expect(created.status).toBe('Backlog');

    const running = tasks.update(created.id, { status: 'Running' });
    expect(running.status).toBe('Running');

    // Invalid transition Done -> Blocked without forceTransition
    tasks.update(created.id, { status: 'Done' });
    expect(() => tasks.update(created.id, { status: 'Blocked' })).toThrow(/Invalid task transition/);

    const withDraft = tasks.generateColleagueDraft(created.id, '张三');
    expect(withDraft.colleagueDraft).toContain('Hi 张三');
    expect(withDraft.colleagueDraft).toContain('核对昨日任务执行日志');
    appDb.close();
  });
});

describe('NotificationService cooldown, DND & Botmux Feishu reuse', () => {
  it('suppresses duplicate alerts in cooldown, respects DND (with P0 bypass), and never logs secrets', async () => {
    const tmpHome = makeTempHome();
    fs.mkdirSync(path.join(tmpHome, '.botmux'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.botmux', 'bots.json'),
      JSON.stringify([
        {
          name: 'demo-bot',
          larkAppId: 'cli_demo_app_id',
          larkAppSecret: 'SUPER_SECRET_SHOULD_NEVER_BE_LOGGED',
          allowedUsers: ['alice@example.com'],
        },
      ])
    );

    const appDb = createDatabase(':memory:');
    appDb.updateSettings({
      notifyMacOs: false,
      notifyBotmuxFeishu: true,
      dndEnabled: true,
      dndStartHour: 23,
      dndEndHour: 8,
      p0BypassDnd: true,
      cooldownMinP1: 60,
    });

    const mockFetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('tenant_access_token')) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: 'tok_secret_value', expire: 7200 })
        );
      }
      return new Response(JSON.stringify({ code: 0, msg: 'ok' }));
    }) as unknown as typeof fetch;

    const notifier = new NotificationService(appDb, tmpHome, mockFetch);

    // 1. Daytime P1 sends via Botmux Feishu
    const daytime = new Date('2026-12-03T14:00:00');
    const r1 = await notifier.notify(
      { dedupKey: 'task:1', priority: 'P1', title: '测试超时', body: '内容' },
      daytime
    );
    expect(r1.deduped).toBe(false);
    expect(r1.channels.botmuxFeishu.ok).toBe(true);

    // 2. Repeat within cooldown is deduped
    const r2 = await notifier.notify(
      { dedupKey: 'task:1', priority: 'P1', title: '测试超时', body: '内容' },
      daytime
    );
    expect(r2.deduped).toBe(true);

    // 3. Nighttime P1 is DND suppressed; P0 bypasses DND
    const nighttime = new Date('2026-12-03T23:30:00');
    const r3 = await notifier.notify(
      { dedupKey: 'task:2', priority: 'P1', title: '夜间P1', body: '静默' },
      nighttime
    );
    expect(r3.dndSuppressed).toBe(true);

    const r4 = await notifier.notify(
      { dedupKey: 'task:p0', priority: 'P0', title: '夜间P0', body: '穿透' },
      nighttime
    );
    expect(r4.dndSuppressed).toBe(false);
    expect(r4.channels.botmuxFeishu.ok).toBe(true);

    // Verify secrets never appear in notification_log
    const logs = JSON.stringify(notifier.listRecentLogs(50));
    expect(logs).not.toContain('SUPER_SECRET_SHOULD_NEVER_BE_LOGGED');
    expect(logs).not.toContain('tok_secret_value');

    appDb.close();
  });
});

describe('WatchdogService L0-L3 boundaries, circuit breaker, Kill Switch & SLA escalation', () => {
  it('blocks L3, trips L1 circuit breaker after 3 attempts, honors Kill Switch and L2 approval', async () => {
    const tmpHome = makeTempHome();
    const appDb = createDatabase(':memory:');
    appDb.updateSettings({ notifyMacOs: false, notifyBotmuxFeishu: false, maxL1RetriesPerHour: 3 });

    const runtimes = new RuntimeRegistryService(appDb, []);
    const sessions = new SessionService(appDb, tmpHome);
    const tasks = new TaskService(appDb, tmpHome);
    const notifier = new NotificationService(appDb, tmpHome);

    let execCalls = 0;
    let shouldFail = true;
    const watchdog = new WatchdogService(appDb, runtimes, sessions, tasks, notifier, {
      homeDir: tmpHome,
      executor: async (kind) => {
        execCalls += 1;
        return shouldFail
          ? { ok: false, output: `failed:${kind}` }
          : { ok: true, output: `ok:${kind}` };
      },
    });

    // 1. L3 forbidden check
    expect(isL3Forbidden('deploy', 'terraform destroy -auto-approve')).toBe(true);
    expect(isL3Forbidden('cleanup', 'rm -rf /Users/alice')).toBe(true);
    expect(isL3Forbidden('push', 'git push --force origin main')).toBe(true);
    const l3Act = await watchdog.dispatchAction({
      incidentType: 'error_loop',
      level: 'L1', // even if caller tries L1, pattern must block as L3!
      targetType: 'runtime',
      targetId: 'codex',
      targetName: 'Codex',
      title: '危险写库',
      reason: 'test',
      actionKind: 'mutate',
      proposedCommand: 'sqlite3 ~/.codex/state_5.sqlite "DELETE FROM threads"',
    });
    expect(l3Act.status).toBe('blocked_l3');
    expect(l3Act.level).toBe('L3');
    expect(execCalls).toBe(0);

    // 2. L1 retries up to 3, 4th trips circuit_open
    for (let i = 0; i < 3; i += 1) {
      const a = await watchdog.dispatchAction({
        incidentType: 'daemon_down',
        level: 'L1',
        targetType: 'runtime',
        targetId: 'cc-connect',
        targetName: 'cc-connect',
        title: '重启 cc-connect',
        reason: 'down',
        actionKind: 'restart_cc_connect',
        proposedCommand: 'launchctl kickstart',
      });
      expect(a.status).toBe('failed');
    }
    const fourth = await watchdog.dispatchAction({
      incidentType: 'daemon_down',
      level: 'L1',
      targetType: 'runtime',
      targetId: 'cc-connect',
      targetName: 'cc-connect',
      title: '重启 cc-connect',
      reason: 'down',
      actionKind: 'restart_cc_connect',
      proposedCommand: 'launchctl kickstart',
    });
    expect(fourth.status).toBe('circuit_open');
    expect(execCalls).toBe(3);

    // 3. L2 approval flow
    shouldFail = false;
    const l2 = await watchdog.dispatchAction({
      incidentType: 'error_loop',
      level: 'L2',
      targetType: 'task',
      targetId: 't_1',
      targetName: '修复测试任务',
      title: '切换模型重试',
      reason: 'continuous error',
      actionKind: 'probe_stalled_session',
      proposedCommand: null,
    });
    expect(l2.status).toBe('pending_approval');
    const approved = await watchdog.approveAction(l2.id);
    expect(approved.status).toBe('approved');
    expect(execCalls).toBe(4);

    // 4. Kill Switch blocks L1 execution
    appDb.updateSettings({ killSwitch: true });
    const skipped = await watchdog.dispatchAction({
      incidentType: 'daemon_down',
      level: 'L1',
      targetType: 'runtime',
      targetId: 'botmux',
      targetName: 'Botmux',
      title: '重启 Botmux',
      reason: 'down',
      actionKind: 'restart_botmux',
      proposedCommand: 'botmux restart',
    });
    expect(skipped.status).toBe('skipped_kill_switch');
    expect(execCalls).toBe(4);

    // 5. Task manual reminder schedule (turn Kill Switch off)
    appDb.updateSettings({ killSwitch: false });

    // Unscheduled task NEVER fires automatically
    const unscheduled = tasks.create({
      title: '未设定提醒时间的任务',
      priority: 'P0',
      status: 'Running',
      ownerAgent: 'agy',
    });
    const noFire = await watchdog.checkTaskSlaAndEscalate(unscheduled, Date.now() + 10 * 3600_000);
    expect(noFire).toBeNull();

    // One-shot scheduled task fires once when due and auto-disables
    const oneShotDue = new Date(Date.now() - 60_000).toISOString();
    const scheduledOnce = tasks.create({
      title: '手动单次提醒任务',
      priority: 'P0',
      status: 'Running',
      ownerAgent: 'agy',
      remindEnabled: true,
      remindAt: oneShotDue,
      remindIntervalMin: 0,
    });
    const firedOnce = await watchdog.checkTaskSlaAndEscalate(scheduledOnce, Date.now());
    expect(firedOnce).not.toBeNull();
    expect(tasks.getById(scheduledOnce.id)?.remindEnabled).toBe(false);
    expect(tasks.getById(scheduledOnce.id)?.remindAt).toBeNull();

    // Repeating task advances remindAt by remindIntervalMin instead of spamming
    const repeating = tasks.create({
      title: '每2小时重复提醒任务',
      priority: 'P1',
      status: 'Queued',
      remindEnabled: true,
      remindAt: oneShotDue,
      remindIntervalMin: 120,
    });
    const nowMs = Date.now();
    const firedRep = await watchdog.checkTaskSlaAndEscalate(repeating, nowMs);
    expect(firedRep).not.toBeNull();
    const updatedRep = tasks.getById(repeating.id)!;
    expect(updatedRep.remindEnabled).toBe(true);
    expect(new Date(updatedRep.remindAt!).getTime()).toBeGreaterThanOrEqual(nowMs + 119 * 60_000);

    appDb.close();
  });
});

describe('RadarService local diff filter & task conversion', () => {
  it('filters out already installed repos/skills and converts new items to tasks', async () => {
    const tmpHome = makeTempHome();
    fs.mkdirSync(path.join(tmpHome, 'projects', 'already-installed-tool'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.codex', 'models_cache.json'),
      JSON.stringify({ models: [{ slug: 'existing-model-v1' }] })
    );

    const appDb = createDatabase(':memory:');
    const skills = new SkillCatalogService(appDb, tmpHome);
    const tasks = new TaskService(appDb, tmpHome);
    const notifier = new NotificationService(appDb, tmpHome);

    const mockFetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('huggingface.co/api/models')) {
        return new Response(
          JSON.stringify([
            { id: 'org/existing-model-v1', pipeline_tag: 'text-generation', likes: 999 },
            { id: 'org/new-vlm-guard-7b', pipeline_tag: 'image-text-to-text', likes: 420, downloads: 50000 },
          ])
        );
      }
      if (u.includes('huggingface.co/api/daily_papers')) {
        return new Response(
          JSON.stringify([
            {
              paper: {
                id: '2612.00001',
                title: 'Dynamic Rule Adaptation for Multimodal VLM Safety Moderation under Drift',
                summary: 'A multimodal VLM safety guardrail against strategic distribution shift.',
                upvotes: 88,
              },
            },
          ])
        );
      }
      return new Response(JSON.stringify({ items: [] }));
    }) as unknown as typeof fetch;

    const radar = new RadarService(appDb, skills, tasks, notifier, {
      homeDir: tmpHome,
      fetchImpl: mockFetch,
      execGh: async () => ({
        ok: true,
        stdout: JSON.stringify({
          items: [
            {
              full_name: 'someone/already-installed-tool',
              name: 'already-installed-tool',
              html_url: 'https://github.com/someone/already-installed-tool',
              description: 'Already installed locally',
              stargazers_count: 5000,
            },
            {
              full_name: 'awesome/new-mcp-debugger',
              name: 'new-mcp-debugger',
              html_url: 'https://github.com/awesome/new-mcp-debugger',
              description: 'Fast MCP server debugger CLI for local agents',
              stargazers_count: 1800,
              language: 'TypeScript',
              topics: ['mcp-server'],
            },
          ],
        }),
      }),
    });

    const scan = await radar.runWeeklyScan();
    const titles = scan.items.map((i) => i.title);
    expect(titles).not.toContain('org/existing-model-v1');
    expect(titles).not.toContain('someone/already-installed-tool');
    expect(titles).toContain('org/new-vlm-guard-7b');
    expect(titles).toContain('awesome/new-mcp-debugger');
    expect(scan.items.some((i) => i.category === 'paper')).toBe(true);

    // Convert GitHub item to task
    const ghItem = scan.items.find((i) => i.category === 'github')!;
    const converted = radar.convertItemToTask(ghItem.id);
    expect(converted.item.status).toBe('converted_task');
    expect(converted.task.source).toBe('radar');

    // Ignore item adds to blacklist so next scan excludes it
    const modelItem = scan.items.find((i) => i.category === 'model')!;
    radar.updateItemStatus(modelItem.id, 'ignored');
    const scan2 = await radar.runWeeklyScan();
    expect(scan2.items.map((i) => i.title)).not.toContain('org/new-vlm-guard-7b');

    appDb.close();
  });
});

describe('UsageService multi-runtime aggregation & Botmux-AGY deduplication', () => {
  it('aggregates AGY + Botmux tokens accurately without double counting overlapping cliSessionId', () => {
    const tmpHome = makeTempHome();
    const todayIso = new Date().toISOString();

    // Botmux usage referencing cliSessionId = "shared-conv-1"
    const botmuxDir = path.join(tmpHome, '.botmux', 'usage');
    fs.mkdirSync(botmuxDir, { recursive: true });
    fs.writeFileSync(
      path.join(botmuxDir, 'usage-2026-12-04.jsonl'),
      JSON.stringify({
        ts: todayIso,
        sessionId: 'bmx-1',
        cliSessionId: 'shared-conv-1',
        title: 'Botmux 托管会话',
        model: 'gemini-4-neon',
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 8500,
      }) + '\n'
    );

    // AGY brain has BOTH "shared-conv-1" (must be deduped!) and "direct-conv-2"
    const sharedDir = path.join(
      tmpHome,
      '.gemini',
      'antigravity-cli',
      'brain',
      'shared-conv-1',
      '.system_generated',
      'logs'
    );
    const directDir = path.join(
      tmpHome,
      '.gemini',
      'antigravity-cli',
      'brain',
      'direct-conv-2',
      '.system_generated',
      'logs'
    );
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(directDir, { recursive: true });
    fs.writeFileSync(
      path.join(sharedDir, 'transcript.jsonl'),
      JSON.stringify({
        created_at: todayIso,
        model: 'gemini-4-neon',
        input_tokens: 1000,
        output_tokens: 500,
        cache_read_tokens: 8500,
      }) + '\n'
    );
    fs.writeFileSync(
      path.join(directDir, 'transcript.jsonl'),
      JSON.stringify({
        created_at: todayIso,
        model: 'gemini-4-neon-xhigh',
        input_tokens: 2000,
        outputTokens: 0,
        output_tokens: 1000,
        cache_read_tokens: 7000,
      }) + '\n'
    );

    const usage = new UsageService(tmpHome).getSummary({ forceRefresh: true });
    // Total should be 10000 (botmux) + 10000 (agy direct) = 20000 (NOT 30000!)
    expect(usage.dedupedBotmuxAgySessions).toBe(1);
    expect(usage.todayTokens).toBe(20000);
    expect(usage.allTimeTokens).toBe(20000);
    expect(usage.byRuntime.find((r) => r.runtime === 'botmux')?.totalTokens).toBe(10000);
    expect(usage.byRuntime.find((r) => r.runtime === 'agy')?.totalTokens).toBe(10000);
    expect(usage.cacheHitRate30d).toBeGreaterThan(80);
  });
});

describe('TaskRunnerService dispatch, L3 safety guard, and completion flow', () => {
  it('blocks L3 prompts and completes safe runs while transitioning task to Done', async () => {
    const tmpHome = makeTempHome();
    const appDb = createDatabase(':memory:');
    appDb.updateSettings({ notifyMacOs: false, notifyBotmuxFeishu: false });
    const tasks = new TaskService(appDb, tmpHome);
    const notifier = new NotificationService(appDb, tmpHome);

    const runner = new TaskRunnerService(appDb, tasks, notifier, {
      spawner: () => {
        const fake = new EventEmitter() as unknown as ChildProcess;
        (fake as unknown as { pid: number }).pid = 42424;
        const stdout = new EventEmitter();
        const stderr = new EventEmitter();
        (fake as unknown as { stdout: EventEmitter; stderr: EventEmitter }).stdout = stdout;
        (fake as unknown as { stdout: EventEmitter; stderr: EventEmitter }).stderr = stderr;
        (fake as unknown as { kill: () => boolean }).kill = () => true;
        setTimeout(() => {
          stdout.emit('data', Buffer.from('Task executed successfully with summary output'));
          fake.emit('close', 0);
        }, 20);
        return fake;
      },
    });

    // L3 prompt blocked
    expect(() =>
      runner.dispatch({
        runtime: 'agy',
        workspacePath: tmpHome,
        prompt: '请运行 git push --force origin main',
      })
    ).toThrow(/L3/);

    // Safe read-only dispatch executes and marks task Done
    const run = runner.dispatch({
      title: '只读调研演示',
      runtime: 'agy',
      workspacePath: tmpHome,
      permissionMode: 'read-only',
      prompt: '检查项目目录并输出总结',
      notifyOnComplete: false,
    });
    expect(run.status).toBe('running');
    expect(run.pid).toBe(42424);

    await new Promise((r) => setTimeout(r, 80));
    const finished = runner.getRun(run.id)!;
    expect(finished.status).toBe('completed');
    expect(finished.outputSummary).toContain('Task executed successfully');
    expect(tasks.getById(run.taskId)?.status).toBe('Done');
    appDb.close();
  });
});

describe('SkillCatalogService disabled plugins & conflict classification', () => {
  it('skips disabled plugins, ignores identical cross-runtime mirrors, and flags real drift or same-runtime duplicates', () => {
    const tmpHome = makeTempHome();
    const writeSkill = (relDir: string, name: string, body: string) => {
      const dir = path.join(tmpHome, relDir, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: desc for ${name}\n---\n${body}\n`
      );
    };

    // Disable legacy plugin in ~/.gemini/config/config.json
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.gemini', 'config', 'config.json'),
      JSON.stringify({
        plugins: {
          'codex-workflow': { enabled: true },
          'migrated-settings': { enabled: false },
        },
      })
    );

    // 1. Disabled plugin skill must be ignored
    writeSkill('.gemini/config/plugins/migrated-settings/skills', 'mirror-skill', 'SAME_CONTENT');
    writeSkill('.gemini/config/plugins/migrated-settings/skills', 'disabled-only', 'DISABLED_ONLY');

    // 2. Benign cross-runtime mirror (enabled agy-plugin + codex with identical content) -> NOT conflict
    writeSkill('.gemini/config/plugins/codex-workflow/skills', 'mirror-skill', 'SAME_CONTENT');
    writeSkill('.codex/skills', 'mirror-skill', 'SAME_CONTENT');

    // 3. True version drift across runtimes (different hashes) -> conflict
    writeSkill('.gemini/config/plugins/codex-workflow/skills', 'drifted-skill', 'OLD_VERSION');
    writeSkill('.codex/skills', 'drifted-skill', 'NEW_VERSION');

    // 4. Same-runtime AGY duplicate load (agy-plugin + agents-shared, same hash) -> conflict
    writeSkill('.gemini/config/plugins/codex-workflow/skills', 'agy-dup-skill', 'DUP_CONTENT');
    writeSkill('.agents/skills', 'agy-dup-skill', 'DUP_CONTENT');

    const appDb = createDatabase(':memory:');
    const catalog = new SkillCatalogService(appDb, tmpHome);
    const { skills } = catalog.scanAll();

    // Disabled plugin entries excluded
    expect(skills.some((s) => s.pluginName === 'migrated-settings')).toBe(false);
    expect(skills.some((s) => s.name === 'disabled-only')).toBe(false);

    // Cross-runtime identical mirror is NOT flagged as conflict
    const mirrors = skills.filter((s) => s.name === 'mirror-skill');
    expect(mirrors.length).toBe(2);
    expect(mirrors.every((s) => !s.hasConflict && s.conflictCount === 0)).toBe(true);

    // Version drift IS flagged
    const drifted = skills.filter((s) => s.name === 'drifted-skill');
    expect(drifted.length).toBe(2);
    expect(drifted.every((s) => s.hasConflict && s.conflictCount === 2)).toBe(true);
    expect(drifted[0].description).toContain('[内容存在版本差异]');

    // Same-runtime AGY duplicate IS flagged
    const agyDups = skills.filter((s) => s.name === 'agy-dup-skill');
    expect(agyDups.length).toBe(2);
    expect(agyDups.every((s) => s.hasConflict && s.conflictCount === 2)).toBe(true);
    expect(agyDups[0].description).toContain('[同运行时重复加载]');

    appDb.close();
  });
});

describe('Plan A: log error filtering, question detection, silent watchdog baseline & daily digest', () => {
  it('filters stale logs, logfmt WARN lines containing error=, and benign MCP shutdown lines', () => {
    const now = new Date('2026-12-06T16:30:00+08:00');
    const nowMs = now.getTime();
    const lines = [
      // Stale WARN with error= field (cc-connect false alarm)
      'time=2026-12-06T13:14:39.820+08:00 level=WARN msg="weixin: getUpdates failed" error="dial tcp timeout"',
      // Recent WARN with error= field -> still WARN, NOT ERROR
      'time=2026-12-06T16:20:00.000+08:00 level=WARN msg="retry" error="temporary"',
      // Recent real logfmt ERROR -> MUST count
      'time=2026-12-06T16:22:00.000+08:00 level=ERROR msg="handler crashed" error="nil pointer"',
      // Stale glog E line (>1h ago) -> ignore
      'E1206 14:10:00.100000 123 server.go:10] old error',
      // Benign AGY shutdown MCP termination -> ignore
      'E1206 16:25:39.700398 2030 mcp_manager.go:1683] Failed to close MCP instance "ctx": signal: terminated',
      // Recent real glog E line -> MUST count
      'E1206 16:28:12.000000 2030 api.go:99] upstream 500 failure',
      // Recent glog I line -> ignore
      'I1206 16:29:00.000000 2030 info.go:1] ok',
    ];
    expect(countRecentErrorLines(lines, 60, nowMs)).toBe(2);
  });

  it('detects direct questions while ignoring completed reports and URL query strings', () => {
    expect(isReplyAskingForInput('已完成排查，需要我直接帮你重启服务吗？')).toBe(true);
    expect(isReplyAskingForInput('请确认是否继续部署到线上环境')).toBe(true);
    expect(isReplyAskingForInput('已完成全部修复，单测 12/12 通过，stderr 为 0 行。')).toBe(false);
    expect(isReplyAskingForInput('查看文档：https://example.com/view?id=123')).toBe(false);
  });

  it('seeds silent baseline, writes zero L0 probe noise, notifies only on live transitions, and pushes digest once/day', async () => {
    const tmpHome = makeTempHome();
    const appDb = createDatabase(':memory:');
    appDb.updateSettings({
      notifyMacOs: false,
      notifyBotmuxFeishu: false,
      notifyOnSessionComplete: true,
      notifyOnWaitingInput: true,
      notifyOnTokenSpike: true,
      tokenSpikeThreshold10m: 5_000_000,
      dailyDigestEnabled: true,
      dailyDigestHour: 20,
      dailyDigestMinute: 30,
    });

    const runtimes = new RuntimeRegistryService(appDb, []);
    const sessions = new SessionService(appDb, tmpHome);
    const tasks = new TaskService(appDb, tmpHome);
    const notifier = new NotificationService(appDb, tmpHome);
    const watchdog = new WatchdogService(appDb, runtimes, sessions, tasks, notifier, {
      homeDir: tmpHome,
      executor: async () => ({ ok: true, output: 'ok' }),
    });
    const usage = new UsageService(tmpHome);
    const runner = new TaskRunnerService(appDb, tasks, notifier);
    const inboxDigest = new InboxDigestService(
      { db: appDb, runtimeRegistry: runtimes, sessionService: sessions, taskService: tasks, watchdog, usageService: usage, taskRunner: runner, notifier },
      tmpHome
    );

    const emittedTitles: string[] = [];
    notifier.subscribe((evt) => {
      if (evt.type === 'notification') {
        emittedTitles.push(String((evt.data as { title?: string }).title ?? ''));
      }
    });

    const t0 = new Date('2026-12-06T20:00:00+08:00').getTime();
    // 1. Seed initial baseline silently (0 notifications even with historical completed/stalled sessions)
    await watchdog.evaluateSessionTransitions(
      [
        {
          id: 'agy:s1',
          runtime: 'agy',
          externalId: 's1',
          title: '重构监控平台',
          preview: '正在调用 edit_file',
          workspacePath: tmpHome,
          status: 'running',
          model: 'gemini-4',
          gitBranch: null,
          stepCount: 5,
          tokensUsed: 1_000_000,
          lastActivityAt: new Date(t0).toISOString(),
          lastUserInputAt: new Date(t0).toISOString(),
          linkedTaskId: null,
          sourceMeta: {},
        },
        {
          id: 'agy:old',
          runtime: 'agy',
          externalId: 'old',
          title: '历史已完成会话',
          preview: '早就跑完了',
          workspacePath: tmpHome,
          status: 'completed',
          model: 'gemini-4',
          gitBranch: null,
          stepCount: 3,
          tokensUsed: 100_000,
          lastActivityAt: new Date(t0 - 3600_000).toISOString(),
          lastUserInputAt: null,
          linkedTaskId: null,
          sourceMeta: { lastReply: '早就跑完了，这是一条很长的历史结论摘要' },
        },
      ],
      t0
    );
    expect(emittedTitles).toEqual([]);

    // 2. Live transition running -> completed + token spike triggers exact cards
    const t1 = t0 + 120_000;
    await watchdog.evaluateSessionTransitions(
      [
        {
          id: 'agy:s1',
          runtime: 'agy',
          externalId: 's1',
          title: '重构监控平台',
          preview: '全部改动已完成并验证通过，单测 100% 绿灯。',
          workspacePath: tmpHome,
          status: 'completed',
          model: 'gemini-4',
          gitBranch: null,
          stepCount: 12,
          tokensUsed: 7_500_000,
          lastActivityAt: new Date(t1).toISOString(),
          lastUserInputAt: new Date(t0).toISOString(),
          linkedTaskId: null,
          sourceMeta: { lastReply: '全部改动已完成并验证通过，单测 100% 绿灯。' },
        },
      ],
      t1
    );
    expect(emittedTitles.some((x) => x.startsWith('任务已完成：重构监控平台'))).toBe(true);
    expect(emittedTitles.some((x) => x.startsWith('异常烧 Token：重构监控平台'))).toBe(true);

    // 3. Real heals excludes L0 probes
    await watchdog.dispatchAction({
      incidentType: 'session_stalled',
      level: 'L0',
      targetType: 'session',
      targetId: 'agy:s1',
      targetName: 's1',
      title: '空转探活',
      reason: 'test',
      actionKind: 'probe_stalled_session',
      proposedCommand: null,
    });
    expect(watchdog.countRealHeals(7)).toBe(0);
    expect(watchdog.countDiagnostics(7)).toBe(1);
    expect(watchdog.listActions(50, undefined, { includeDiagnostics: false }).length).toBe(0);

    // 4. Insert session row so digest & inbox have real data and verify ack + once/day scheduled push
    const todayKey = toShanghaiDate(Date.now());
    const nowIso = new Date().toISOString();
    appDb.db
      .prepare(
        `INSERT INTO sessions (id, runtime, external_id, title, preview, workspace_path, status, model, git_branch, step_count, tokens_used, last_activity_at, last_user_input_at, linked_task_id, source_meta_json, updated_at)
         VALUES ('agy:s1', 'agy', 's1', '重构监控平台', '已完成验证', ?, 'completed', 'gemini-4', NULL, 12, 7500000, ?, NULL, NULL, '{"lastReply":"已完成验证并同步云端"}', ?)`
      )
      .run(tmpHome, nowIso, nowIso);

    const snap1 = await inboxDigest.getInboxSnapshot();
    const doneItem = snap1.items.find((i) => i.sessionId === 'agy:s1');
    expect(doneItem?.bucket).toBe('p2_delivered');
    inboxDigest.ackItem(doneItem!.id, 'ack');
    const snap2 = await inboxDigest.getInboxSnapshot();
    expect(snap2.items.some((i) => i.id === doneItem!.id)).toBe(false);
    expect(snap2.ackedCount).toBe(1);

    // Scheduled daily digest: before 20:30 skips; after 20:30 pushes once; second call skips!
    const beforeDue = await inboxDigest.maybeRunScheduledDigest(new Date(`${todayKey}T20:10:00+08:00`));
    expect(beforeDue).toBe(false);
    const firstPush = await inboxDigest.maybeRunScheduledDigest(new Date(`${todayKey}T20:35:00+08:00`));
    expect(firstPush).toBe(true);
    const secondPush = await inboxDigest.maybeRunScheduledDigest(new Date(`${todayKey}T21:00:00+08:00`));
    expect(secondPush).toBe(false);

    // 5. Digest noise filtering, unresolved URL/dup cleanup, per-day token attribution & custom push
    const sigUuid = classifyDigestSessionSignal({
      title: '12345678-1234-4123-8123-1234567890ab',
      conclusion: '正在调用 read_file, read_file',
      status: 'running',
      turnsToday: 0,
    });
    expect(sigUuid.lowSignal).toBe(true);

    const sigProg = classifyDigestSessionSignal({
      title: '本轮是程序发起的请求-应答：完整回复会原样回传给调用方，不显示在任何聊天里。',
      conclusion: 'All tests are done.',
      status: 'completed',
      projectName: 'demo-cli',
      turnsToday: 1,
    });
    expect(sigProg.lowSignal).toBe(true);
    expect(sigProg.cleanTitle).toContain('demo-cli');

    const sigSleep = classifyDigestSessionSignal({
      title: 'LongJob',
      conclusion: '等待自动唤醒。',
      status: 'completed',
      turnsToday: 0,
    });
    expect(sigSleep.lowSignal).toBe(true);

    const sigReal = classifyDigestSessionSignal({
      title: 'Ship API refactor',
      conclusion: 'Completed migration and all 25 unit tests pass.',
      status: 'completed',
      turnsToday: 3,
    });
    expect(sigReal.lowSignal).toBe(false);

    const cleanedUnres = cleanDigestUnresolvedText(
      '当前网页看板需要补充数据来源，参考文档：[https://example.com/doc/123',
      '来自 Codex Goal (blocked) | Thread aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee 当前网页看板需要补充数据来源，参考文档：[https://example.com/doc/123'
    );
    expect(cleanedUnres.title).not.toContain('https://');
    expect(cleanedUnres.sourceTag).toBe('Codex Goal');
    expect(cleanedUnres.reason).toBe('');

    appDb.db
      .prepare(
        `INSERT INTO history_session_days (date, host_id, host_label, runtime, session_id, title, workspace_path, model, is_new, is_final_day, turns_completed, turns_failed, tokens_total, estimated_cost_usd, duration_ms, sample_prompt, last_conclusion, last_activity_at, updated_at)
         VALUES (?, 'local', 'Mac 本机', 'agy', 's1', '重构监控平台', ?, 'gemini-4', 1, 1, 5, 0, 12500000, 3.2, 180000, '重构', '已完成验证并同步云端', ?, ?)`
      )
      .run(todayKey, tmpHome, nowIso, nowIso);
    const digest = await inboxDigest.getDailyDigest(todayKey);
    expect(digest.metrics.completedTurnsToday).toBe(5);
    expect(digest.topTokenSessions[0]?.scope).toBe('today');
    expect(digest.topTokenSessions[0]?.tokens).toBeLessThanOrEqual(digest.metrics.todayTokens);
    expect((digest.workstreams ?? []).length).toBeGreaterThanOrEqual(1);

    const customSpy = vi.spyOn(notifier, 'notify');
    await inboxDigest.pushDailyDigestToFeishu({
      date: todayKey,
      force: true,
      customTitle: '周报素材摘录',
      customMarkdown: '- **Demo**: custom curated standup line',
    });
    expect(customSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: '周报素材摘录',
        body: '- **Demo**: custom curated standup line',
      })
    );

    // 6. Metric parity: ignore dormant idle botmux wrappers, dedup same-title botmux vs claude,
    //    unify todayTokens with remote history_session_days, and exclude acked tasks from unresolved
    appDb.db
      .prepare(
        `INSERT INTO sessions (id, runtime, external_id, title, preview, workspace_path, status, model, git_branch, step_count, tokens_used, last_activity_at, last_user_input_at, linked_task_id, source_meta_json, updated_at)
         VALUES
           ('remote:gpu1:claude:c1', 'claude', 'c1', 'Review model schema changes for v2 rollout', 'Done auditing.', ?, 'completed', 'claude-sonnet', NULL, 4, 1000, ?, NULL, NULL, '{"hostId":"gpu1","hostLabel":"gpu1","lastReply":"Done auditing."}', ?),
           ('remote:gpu1:botmux:b1', 'botmux', 'b1', 'Review model schema changes…', '[online] tmux: bmx-1 | uptime 3d', ?, 'idle', 'botmux', NULL, 1, 0, ?, NULL, NULL, '{"hostId":"gpu1","hostLabel":"gpu1"}', ?),
           ('remote:gpu1:botmux:b2', 'botmux', 'b2', '[headless] dormant wrapper task', '[online] headless | uptime 2d', ?, 'idle', 'botmux', NULL, 1, 0, ?, NULL, NULL, '{"hostId":"gpu1","hostLabel":"gpu1"}', ?)`
      )
      .run(tmpHome, nowIso, nowIso, tmpHome, nowIso, nowIso, tmpHome, nowIso, nowIso);
    appDb.db
      .prepare(
        `INSERT INTO history_session_days (date, host_id, host_label, runtime, session_id, title, workspace_path, model, is_new, is_final_day, turns_completed, turns_failed, tokens_total, estimated_cost_usd, duration_ms, sample_prompt, last_conclusion, last_activity_at, updated_at)
         VALUES (?, 'gpu1', 'gpu1', 'claude', 'c1', 'Review model schema changes for v2 rollout', ?, 'claude-sonnet', 1, 1, 2, 0, 50000000, 12.0, 60000, 'audit', 'Done auditing.', ?, ?)`
      )
      .run(todayKey, tmpHome, nowIso, nowIso);
    appDb.db
      .prepare(
        `INSERT INTO tasks (id, title, description, status, priority, category, sla_timeout_min, escalation_policy, last_progress_at, created_at, updated_at)
         VALUES ('t_acked', 'Old backlog task', 'desc', 'NeedsHuman', 'P2', 'dev', 60, 'human_only', ?, ?, ?)`
      )
      .run(nowIso, nowIso, nowIso);
    inboxDigest.ackItem(`task:t_acked:${nowIso}`, 'ack');

    const unifiedInbox = await inboxDigest.getInboxSnapshot();
    const unifiedDigest = await inboxDigest.getDailyDigest(todayKey);
    expect(unifiedInbox.kpis.todayTokens).toBe(unifiedDigest.metrics.todayTokens);
    expect(unifiedInbox.kpis.todayTokens).toBeGreaterThanOrEqual(62_500_000);
    expect(unifiedDigest.metrics.activeSessionsToday).toBe(
      unifiedDigest.byRuntime.reduce((sum, r) => sum + r.sessions, 0)
    );
    // Dormant idle botmux wrapper b2 and duplicate botmux b1 must NOT be counted
    expect(unifiedDigest.metrics.activeSessionsToday).toBe(2); // agy:s1 + claude:c1
    expect(unifiedDigest.metrics.pendingHumanCount).toBe(0);
    expect(unifiedDigest.metrics.ackedBlockersCount).toBe(1);
    expect(unifiedInbox.kpis.waitingForYou).toBe(0);

    appDb.close();
  });

  it('refreshFast immediately flips AGY sessions with final text reply to completed (zero 45s tail drag)', () => {
    const tmpHome = makeTempHome();
    const agyDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    fs.mkdirSync(agyDir, { recursive: true });

    // Create minimal read-only-compatible AGY conversation_summaries.db
    const sumDb = createDatabase(path.join(agyDir, 'conversation_summaries.db'));
    sumDb.db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        source TEXT,
        project_id TEXT,
        agent_name TEXT,
        not_fully_idle INTEGER,
        killed INTEGER,
        last_user_input_time TEXT
      );
    `);
    const nowIso = new Date().toISOString();
    sumDb.db
      .prepare(
        `INSERT INTO conversation_summaries VALUES
          ('conv-done', '已完工会话', 'p', 4, ?, ?, 'CASCADE_RUN_STATUS_IDLE', 'cli', 'p1', 'agy', 0, 0, ?),
          ('conv-tool', '调用工具中', 'p', 4, ?, ?, 'CASCADE_RUN_STATUS_IDLE', 'cli', 'p1', 'agy', 0, 0, ?)`
      )
      .run(nowIso, tmpHome, nowIso, nowIso, tmpHome, nowIso);
    sumDb.close();

    const writeTranscript = (cid: string, lines: object[]) => {
      const logDir = path.join(agyDir, 'brain', cid, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(
        path.join(logDir, 'transcript.jsonl'),
        lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
      );
    };

    // conv-done was written 0s ago but ends with final text reply (no tool_calls) -> completed immediately!
    writeTranscript('conv-done', [
      { type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: '全部修改已完成并通过验证。' },
    ]);
    // conv-tool was written 0s ago and ends with pending tool_calls -> running!
    writeTranscript('conv-tool', [
      { type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, tool_calls: [{ name: 'run_command' }] },
    ]);

    const appDb = createDatabase(':memory:');
    const svc = new SessionService(appDb, tmpHome);
    const first = svc.refreshFast();
    expect(first.changed).toBe(true);
    expect(first.sessions.find((s) => s.externalId === 'conv-done')?.status).toBe('completed');
    expect(first.sessions.find((s) => s.externalId === 'conv-tool')?.status).toBe('running');

    // Second scan with no disk changes reports changed=false (avoids redundant SSE pushes)
    const second = svc.refreshFast();
    expect(second.changed).toBe(false);
    appDb.close();
  });

  it('keeps AGY session running when a background task is active even after a progress text reply', () => {
    const tmpHome = makeTempHome();
    const agyDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    fs.mkdirSync(agyDir, { recursive: true });
    const cid = '2860a17e-0000-4000-8000-000000001285';
    const sumDb = createDatabase(path.join(agyDir, 'conversation_summaries.db'));
    sumDb.db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT,
        workspace_uris TEXT, status TEXT, source TEXT, project_id TEXT,
        agent_name TEXT, not_fully_idle INTEGER, killed INTEGER, last_user_input_time TEXT
      );
    `);
    const oldIso = new Date(Date.now() - 2 * 86400_000).toISOString();
    const replyIso = new Date(Date.now() - 18 * 60_000).toISOString();
    sumDb.db
      .prepare(
        `INSERT INTO conversation_summaries VALUES
          (?, '后台监控测试会话', 'p', 12, ?, ?, 'CASCADE_RUN_STATUS_IDLE', 'cli', 'p1', 'agy', 0, 0, ?)`
      )
      .run(cid, oldIso, tmpHome, replyIso);
    sumDb.close();

    const logDir = path.join(agyDir, 'brain', cid, '.system_generated', 'logs');
    const tasksDir = path.join(agyDir, 'brain', cid, '.system_generated', 'tasks');
    fs.mkdirSync(logDir, { recursive: true });
    fs.mkdirSync(tasksDir, { recursive: true });

    const tp = path.join(logDir, 'transcript.jsonl');
    const bgLines = [
      { type: 'PLANNER_RESPONSE', status: 'DONE', created_at: replyIso, tool_calls: [{ name: 'run_command' }] },
      {
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Created At: ${replyIso}\nTool is running as a background task with task id: ${cid}/task-1285\n`,
      },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: replyIso,
        content: 'Phase 1 已启动后台验证脚本，正在持续监控输出。',
      },
    ];
    fs.writeFileSync(tp, bgLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const past = new Date(Date.now() - 18 * 60_000);
    fs.utimesSync(tp, past, past);
    // task-1285.log updated just now -> session MUST remain running!
    fs.writeFileSync(path.join(tasksDir, 'task-1285.log'), '[live] step 7 ok\n');

    const appDb = createDatabase(':memory:');
    const svc = new SessionService(appDb, tmpHome);
    const r1 = svc.refreshFast();
    const s1 = r1.sessions.find((s) => s.externalId === cid);
    expect(s1?.status).toBe('running');
    expect(s1?.preview).toContain('task-1285');

    // Once SYSTEM_MESSAGE reports Task finished + final reply, immediately flips to completed!
    const doneIso = new Date().toISOString();
    bgLines.push(
      {
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `Task id "${cid}/task-1285" finished with result: Command exited with code 0.`,
      },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: doneIso,
        content: '全部验证阶段已完成并通过。',
      }
    );
    fs.writeFileSync(tp, bgLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const r2 = svc.refreshFast();
    const s2 = r2.sessions.find((s) => s.externalId === cid);
    expect(s2?.status).toBe('completed');
    appDb.close();
  });

  it('closes one-shot schedule timers on sender= SYSTEM_MESSAGE and expires cancelled timers after duration + 90s', () => {
    const tmpHome = makeTempHome();
    const agyDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    const cidFired = '3d1d3df4-0000-4000-8000-000000000825';
    const cidExpired = '3d1d3df4-0000-4000-8000-000000000826';
    fs.mkdirSync(path.join(agyDir, 'presence'), { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'presence', `${cidFired}.lock`), '');
    fs.writeFileSync(path.join(agyDir, 'presence', `${cidExpired}.lock`), '');

    const sumDb = createDatabase(path.join(agyDir, 'conversation_summaries.db'));
    sumDb.db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT,
        workspace_uris TEXT, status TEXT, source TEXT, project_id TEXT,
        agent_name TEXT, not_fully_idle INTEGER, killed INTEGER, last_user_input_time TEXT
      );
    `);
    const fiveMinAgoIso = new Date(Date.now() - 5 * 60_000).toISOString();
    sumDb.db
      .prepare(
        `INSERT INTO conversation_summaries VALUES
          (?, '定时器已触发会话', 'p', 6, ?, ?, 'CASCADE_RUN_STATUS_IDLE', 'cli', 'p1', 'agy', 0, 0, ?),
          (?, '定时器过期未回调会话', 'p', 6, ?, ?, 'CASCADE_RUN_STATUS_IDLE', 'cli', 'p1', 'agy', 0, 0, ?)`
      )
      .run(cidFired, fiveMinAgoIso, tmpHome, fiveMinAgoIso, cidExpired, fiveMinAgoIso, tmpHome, fiveMinAgoIso);
    sumDb.close();

    const setup = (cid: string, taskShort: string, lines: object[]) => {
      const logDir = path.join(agyDir, 'brain', cid, '.system_generated', 'logs');
      const tasksDir = path.join(agyDir, 'brain', cid, '.system_generated', 'tasks');
      fs.mkdirSync(logDir, { recursive: true });
      fs.mkdirSync(tasksDir, { recursive: true });
      // Empty 0-byte timer log created 5 min ago
      const lp = path.join(tasksDir, `${taskShort}.log`);
      fs.writeFileSync(lp, '');
      const past = new Date(Date.now() - 5 * 60_000);
      fs.utimesSync(lp, past, past);
      const tp = path.join(logDir, 'transcript.jsonl');
      fs.writeFileSync(tp, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      fs.utimesSync(tp, past, past);
    };

    // Case 1: One-shot Timer: 30s fired via SYSTEM_MESSAGE sender= (without "finished" text) -> completed
    setup(cidFired, 'task-825', [
      { type: 'PLANNER_RESPONSE', status: 'DONE', created_at: fiveMinAgoIso, tool_calls: [{ name: 'schedule' }] },
      {
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Created At: ${fiveMinAgoIso}\nTool is running as a background task with task id: ${cidFired}/task-825\nTask Description: Timer: 30s, Prompt: Check release`,
      },
      {
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `[Message] timestamp=${fiveMinAgoIso} sender=${cidFired}/task-825 priority=MESSAGE_PRIORITY_HIGH content=Check release`,
      },
      { type: 'PLANNER_RESPONSE', status: 'DONE', created_at: fiveMinAgoIso, content: '已核验发布上线完成。' },
    ]);

    // Case 2: One-shot Timer: 30s cancelled silently 5 min ago (> 30s + 90s) -> completed (not stuck for 65 min!)
    setup(cidExpired, 'task-826', [
      { type: 'PLANNER_RESPONSE', status: 'DONE', created_at: fiveMinAgoIso, tool_calls: [{ name: 'schedule' }] },
      {
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Created At: ${fiveMinAgoIso}\nTool is running as a background task with task id: ${cidExpired}/task-826\nTask Description: Timer: 30s, Prompt: Wait check`,
      },
      { type: 'PLANNER_RESPONSE', status: 'DONE', created_at: fiveMinAgoIso, content: '已提前完成。' },
    ]);

    const appDb = createDatabase(':memory:');
    const svc = new SessionService(appDb, tmpHome);
    const res = svc.refreshFast();
    expect(res.sessions.find((s) => s.externalId === cidFired)?.status).toBe('completed');
    expect(res.sessions.find((s) => s.externalId === cidExpired)?.status).toBe('completed');
    appDb.close();
  });

  it('detects silent long-running background child processes without false positives on MCP servers or stale locks', () => {
    // Dedicated PTY child (run_command) is active; same-TTY MCP server & zombie are ignored
    expect(
      isActiveAgyTaskChild(
        { pid: 1000, tty: 'pts/6' },
        { pid: 2001, ppid: 1000, tty: 'pts/6', stat: 'Sl+', args: '/usr/local/bin/memory-mcp' }
      )
    ).toBe(false);
    expect(
      isActiveAgyTaskChild(
        { pid: 1000, tty: 'pts/6' },
        { pid: 2002, ppid: 1000, tty: 'pts/35', stat: 'Ss+', args: 'ssh gpu-node "while kill -0 $PID; do sleep 30; done"' }
      )
    ).toBe(true);
    expect(
      isActiveAgyTaskChild(
        { pid: 1000, tty: 'pts/6' },
        { pid: 2003, ppid: 1000, tty: 'pts/36', stat: 'Z+', args: 'ssh <defunct>' }
      )
    ).toBe(false);
    expect(
      isActiveAgyTaskChild(
        { pid: 1001, tty: '??' },
        { pid: 2004, ppid: 1001, tty: '??', stat: 'S', args: 'node /plugins/fast/dist/mcp-server.mjs' }
      )
    ).toBe(false);
    expect(
      isActiveAgyTaskChild(
        { pid: 1001, tty: '??' },
        { pid: 2005, ppid: 1001, tty: '??', stat: 'S', args: 'python3 scripts/train.py' }
      )
    ).toBe(true);

    const cidActive = 'aaaa1111-1111-4111-8111-111111111111';
    const cidIdleMcp = 'bbbb2222-2222-4222-8222-222222222222';
    const cidStaleLock = 'cccc3333-3333-4333-8333-333333333333';
    const psOut = [
      '  PID  PPID TTY      STAT COMMAND',
      ' 4677  4265 ttys001  S+   agy --conversation active',
      ' 5473  4677 ttys001  S+   node /plugins/fast/dist/mcp-server.mjs',
      ' 9043  4677 ttys016  Ss+  ssh gpu-node-01 sleep 3600',
      ' 6473  4265 ttys026  S+   agy --conversation idle',
      ' 6501  6473 ttys026  S+   /usr/local/bin/memory-mcp',
    ].join('\n');
    const lsofOut = [
      'p4677',
      `n/home/demo/.gemini/antigravity-cli/presence/${cidActive}.lock`,
      'p6473',
      `n/home/demo/.gemini/antigravity-cli/presence/${cidIdleMcp}.lock`,
    ].join('\n');
    const liveCids = findAgyCidsWithTaskChildren(psOut, lsofOut);
    expect(liveCids.has(cidActive)).toBe(true);
    expect(liveCids.has(cidIdleMcp)).toBe(false);
    expect(liveCids.has(cidStaleLock)).toBe(false);

    // Silent 3h run_command log (32 bytes, stale mtime) stays active when hasLiveTaskChild=true
    const tmpHome = makeTempHome();
    const nowMs = Date.now();
    const threeHoursAgo = nowMs - 3 * 3600_000;
    const tasksDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', cidActive, '.system_generated', 'tasks');
    const presenceDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'presence');
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.mkdirSync(presenceDir, { recursive: true });
    const lp = path.join(tasksDir, 'task-1179.log');
    fs.writeFileSync(lp, 'Launched GPU job PID=591026\n');
    fs.utimesSync(lp, new Date(threeHoursAgo), new Date(threeHoursAgo));
    fs.writeFileSync(path.join(presenceDir, `${cidActive}.lock`), '');

    const baseInsight = {
      mtimeIso: new Date(nowMs - 25 * 60_000).toISOString(),
      lastReply: 'Waiting on task-1179.',
      lastReplyRaw: 'Waiting on task-1179.',
      activeTools: [],
      askedQuestionTool: false,
      endedWithFinalReply: true,
      lastEntryType: 'PLANNER_RESPONSE',
      hasRecentError: false,
      model: 'gemini-4',
      tokensUsed: 1000,
      finishedBgShortIds: [],
    };

    const quietCmd = detectActiveAgyBackgroundTask({
      homeDir: tmpHome,
      extId: cidActive,
      insight: {
        ...baseInsight,
        openBgTasks: [
          {
            fullId: `${cidActive}/task-1179`,
            shortId: 'task-1179',
            startedAtMs: threeHoursAgo,
            isSchedule: false,
            isOneShotTimer: false,
            timerDurationMs: null,
          },
        ],
      },
      transcriptStatMs: nowMs - 25 * 60_000,
      nowMs,
      stalledMin: 15,
      hasLiveTaskChild: true,
      notFullyIdle: true,
    });
    expect(quietCmd.active).toBe(true);
    expect(quietCmd.taskIds).toEqual(['task-1179']);

    // Stale lock without live child process must NOT stay active (genuine stall still detected)
    const staleLockRes = detectActiveAgyBackgroundTask({
      homeDir: tmpHome,
      extId: cidActive,
      insight: {
        ...baseInsight,
        openBgTasks: [
          {
            fullId: `${cidActive}/task-1179`,
            shortId: 'task-1179',
            startedAtMs: threeHoursAgo,
            isSchedule: false,
            isOneShotTimer: false,
            timerDurationMs: null,
          },
        ],
      },
      transcriptStatMs: nowMs - 25 * 60_000,
      nowMs,
      stalledMin: 15,
      hasLiveTaskChild: false,
      notFullyIdle: true,
    });
    expect(staleLockRes.active).toBe(false);

    // Scrolled-out openBgTasks + notFullyIdle + live child -> waitingChildProcess=true
    const scrolledOut = detectActiveAgyBackgroundTask({
      homeDir: tmpHome,
      extId: cidActive,
      insight: { ...baseInsight, openBgTasks: [] },
      transcriptStatMs: nowMs - 25 * 60_000,
      nowMs,
      stalledMin: 15,
      hasLiveTaskChild: true,
      notFullyIdle: true,
    });
    expect(scrolledOut.active).toBe(true);
    expect(scrolledOut.waitingChildProcess).toBe(true);

    // Daemon child (notFullyIdle=false, openBgTasks=[]) must NOT falsely mark idle session as running
    const daemonOnly = detectActiveAgyBackgroundTask({
      homeDir: tmpHome,
      extId: cidActive,
      insight: { ...baseInsight, openBgTasks: [] },
      transcriptStatMs: nowMs - 25 * 60_000,
      nowMs,
      stalledMin: 15,
      hasLiveTaskChild: true,
      notFullyIdle: false,
    });
    expect(daemonOnly.active).toBe(false);
  });

  it('counts stalled/errored p0_alert items in kpis.alertsTotal even when servicesDown is 0', async () => {
    const tmpHome = makeTempHome();
    const appDb = createDatabase(':memory:');
    const runtimes = new RuntimeRegistryService(appDb, []);
    const sessions = new SessionService(appDb, tmpHome);
    const tasks = new TaskService(appDb, tmpHome);
    const notifier = new NotificationService(appDb, tmpHome);
    const watchdog = new WatchdogService(appDb, runtimes, sessions, tasks, notifier, {
      homeDir: tmpHome,
      executor: async () => ({ ok: true, output: 'ok' }),
    });
    const usage = new UsageService(tmpHome);
    const runner = new TaskRunnerService(appDb, tasks, notifier);
    const inboxDigest = new InboxDigestService(
      { db: appDb, runtimeRegistry: runtimes, sessionService: sessions, taskService: tasks, watchdog, usageService: usage, taskRunner: runner, notifier },
      tmpHome
    );

    const stalledIso = new Date(Date.now() - 25 * 60_000).toISOString();
    appDb.db
      .prepare(
        `INSERT INTO sessions (id, runtime, external_id, title, preview, workspace_path, status, model, git_branch, step_count, tokens_used, last_activity_at, last_user_input_at, linked_task_id, source_meta_json, updated_at)
         VALUES ('agy:stalled-1', 'agy', 'stalled-1', 'Stalled Job', 'No output for 25m', ?, 'stalled', 'gemini-4', NULL, 8, 50000, ?, NULL, NULL, '{}', ?)`
      )
      .run(tmpHome, stalledIso, stalledIso);

    const snap = await inboxDigest.getInboxSnapshot();
    const p0Items = snap.items.filter((i) => !i.acked && i.bucket === 'p0_alert');
    expect(p0Items).toHaveLength(1);
    expect(snap.kpis.servicesDown).toBe(0);
    expect(snap.kpis.alertsTotal).toBe(1);

    inboxDigest.ackItem(p0Items[0].id, 'ack');
    const afterAck = await inboxDigest.getInboxSnapshot();
    expect(afterAck.kpis.alertsTotal).toBe(0);
    appDb.close();
  });
});

describe('RemoteHostService validation, config persistence & session isolation', () => {
  it('rejects unsafe SSH targets and preserves remote running sessions during local refreshFast', () => {
    expect(isValidRemoteTarget('gpu-node-01', 'ssh')).toBe(true);
    expect(isValidRemoteTarget('alice@10.0.0.5', 'ssh')).toBe(true);
    expect(isValidRemoteTarget('-oProxyCommand=evil', 'ssh')).toBe(false);
    expect(isValidRemoteTarget('host; rm -rf /', 'ssh')).toBe(false);
    expect(computeRemoteProbeBackoffSec(1)).toBe(30);
    expect(computeRemoteProbeBackoffSec(2)).toBe(60);
    expect(computeRemoteProbeBackoffSec(3)).toBe(120);
    expect(computeRemoteProbeBackoffSec(5)).toBe(120);
    const bigPy = 'x = "hello world"\n'.repeat(400);
    const wrapped = wrapCompressedPython(bigPy);
    expect(wrapped.length).toBeLessThan(bigPy.length / 4);
    expect(wrapped.startsWith('import base64,zlib;exec(')).toBe(true);

    const tmpHome = makeTempHome();
    const appDb = createDatabase(':memory:');
    const sessions = new SessionService(appDb, tmpHome);
    const notifier = new NotificationService(appDb, tmpHome);
    const remote = new RemoteHostService({ db: appDb, sessionService: sessions, notifier }, { homeDir: tmpHome });

    const cfg = remote.upsertConfig({
      label: 'gpu-node-01',
      mode: 'auto',
      sshHost: 'gpu-node-01',
      orcaEnvironment: 'gpu-node-01',
      pollIntervalSec: 30,
      watchGpu: true,
      alertOnGpuDrop: false,
    });
    expect(cfg.id).toBe('gpu-node-01');
    expect(remote.listConfigs()).toHaveLength(1);

    sessions.upsertRemoteSessions(cfg.id, cfg.label, [
      {
        id: `remote:${cfg.id}:claude:sess-1`,
        runtime: 'claude',
        externalId: 'sess-1',
        title: 'Remote training monitor',
        preview: 'Running eval suite',
        workspacePath: '/srv/project',
        status: 'running',
        model: 'claude-opus',
        gitBranch: 'main',
        stepCount: 5,
        tokensUsed: 120_000,
        lastActivityAt: new Date().toISOString(),
        lastUserInputAt: null,
        linkedTaskId: null,
        hostId: cfg.id,
        hostLabel: cfg.label,
        sourceMeta: { sshHost: cfg.sshHost },
      },
    ]);

    // Local fast scan MUST NOT demote remote running sessions
    sessions.refreshFast();
    const found = sessions.list().find((s) => s.id === `remote:${cfg.id}:claude:sess-1`);
    expect(found?.status).toBe('running');
    expect(found?.hostId).toBe('gpu-node-01');
    expect(found?.hostLabel).toBe('gpu-node-01');

    const pills = remote.getInboxHostPills(sessions.list());
    expect(pills).toHaveLength(2);
    expect(pills[1].runningSessions).toBe(1);

    expect(remote.deleteConfig(cfg.id)).toBe(true);
    expect(sessions.list().find((s) => s.hostId === cfg.id)).toBeUndefined();
    appDb.close();
  });
});

describe('Codex session liveness, thread naming & rollout transcript parsing', () => {
  it('keeps inProgress Codex turns running across >1m thinking/tool gaps without stale crash false positives', () => {
    // 2.5m silent gap during an active inProgress turn -> MUST stay running (fixes 1m flicker bug)
    expect(
      classifyCodexSessionStatus({
        ageMin: 2.5,
        stalledMin: 15,
        turnStatus: 'inProgress',
        turnCompletedMs: null,
        rolloutMtimeMs: 0,
        rolloutTurnOpen: null,
        isLocked: true,
        hasLiveTaskChild: false,
      })
    ).toBe('running');

    // 25m silent exec child while locked -> stays running
    expect(
      classifyCodexSessionStatus({
        ageMin: 25,
        stalledMin: 15,
        turnStatus: 'inProgress',
        turnCompletedMs: null,
        rolloutMtimeMs: 0,
        rolloutTurnOpen: null,
        isLocked: true,
        hasLiveTaskChild: true,
      })
    ).toBe('running');

    // 25m stalled while locked without live child -> stalled
    expect(
      classifyCodexSessionStatus({
        ageMin: 25,
        stalledMin: 15,
        turnStatus: 'inProgress',
        turnCompletedMs: null,
        rolloutMtimeMs: 0,
        rolloutTurnOpen: null,
        isLocked: true,
        hasLiveTaskChild: false,
      })
    ).toBe('stalled');

    // Old crashed inProgress turn (unlocked, 45m old) -> completed (no false positive)
    expect(
      classifyCodexSessionStatus({
        ageMin: 45,
        stalledMin: 15,
        turnStatus: 'inProgress',
        turnCompletedMs: null,
        rolloutMtimeMs: 0,
        rolloutTurnOpen: null,
        isLocked: false,
        hasLiveTaskChild: false,
      })
    ).toBe('completed');

    // Completed turn flips immediately without 60s tail drag
    const now = Date.now();
    expect(
      classifyCodexSessionStatus({
        ageMin: 0.2,
        stalledMin: 15,
        turnStatus: 'completed',
        turnCompletedMs: now - 12_000,
        rolloutMtimeMs: now - 12_000,
        rolloutTurnOpen: false,
        isLocked: true,
        hasLiveTaskChild: false,
      })
    ).toBe('completed');

    // Lock state helper excludes codex-code-mode helper children & .coordination.lock
    const tidA = '01a10000-0000-7000-8000-000000000001';
    const tidB = '01a10000-0000-7000-8000-000000000002';
    const psOut = [
      '  PID  PPID TTY   STAT COMMAND',
      ' 1700     1 ?     Ssl  /bin/codex app-server --managed-daemon',
      ' 1701  1700 ?     Sl   /bin/codex-code-mode-host --listen grpc+stdio://',
      ' 2900     1 pts/4 Sl+  /bin/codex --yolo',
      ' 2901  2900 pts/9 Ss+  bash -c python3 eval.py',
    ].join('\n');
    const lsofOut = [
      'p1700',
      'n/home/demo/.codex/thread-writer-locks/.coordination.lock',
      `n/home/demo/.codex/thread-writer-locks/${tidB}.lock`,
      'p2900',
      `n/home/demo/.codex/thread-writer-locks/${tidA}.lock`,
    ].join('\n');
    const locks = findCodexLockStates(psOut, lsofOut);
    expect(locks.lockedTids.has(tidA)).toBe(true);
    expect(locks.lockedTids.has(tidB)).toBe(true);
    expect(locks.taskChildTids.has(tidA)).toBe(true);
    expect(locks.taskChildTids.has(tidB)).toBe(false);
  });

  it('prefers threads.name, reads rollout tail & thread_history inProgress, and exposes codex_jsonl transcript', () => {
    const tmpHome = makeTempHome();
    const codexDir = path.join(tmpHome, '.codex');
    const sessDir = path.join(codexDir, 'sessions', '2026', '12', '07');
    fs.mkdirSync(sessDir, { recursive: true });

    const tid = '01a29999-1111-7222-8333-444455556666';
    const rolloutPath = path.join(sessDir, `rollout-2026-12-07T10-00-00-${tid}.jsonl`);
    const twoMinAgoMs = Date.now() - 130_000;
    const twoMinAgoIso = new Date(twoMinAgoMs).toISOString();
    const rolloutLines = [
      { timestamp: twoMinAgoIso, type: 'event_msg', payload: { type: 'task_started' } },
      {
        timestamp: twoMinAgoIso,
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>ignored</environment_context>' }] },
      },
      {
        timestamp: twoMinAgoIso,
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Verify the latest spreadsheet rule mapping' }] },
      },
      {
        timestamp: twoMinAgoIso,
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Found 213 paired rows; checking original rule records next.' }] },
      },
      {
        timestamp: twoMinAgoIso,
        type: 'response_item',
        payload: { type: 'custom_tool_call', name: 'exec' },
      },
    ];
    fs.writeFileSync(rolloutPath, rolloutLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    fs.utimesSync(rolloutPath, new Date(twoMinAgoMs), new Date(twoMinAgoMs));

    const parsed = parseCodexRolloutTail(rolloutLines.map((l) => JSON.stringify(l)));
    expect(parsed.turnOpen).toBe(true);
    expect(parsed.lastTool).toBe('exec');
    expect(parsed.lastUser).toBe('Verify the latest spreadsheet rule mapping');
    expect(parsed.lastReply).toContain('Found 213 paired rows');

    const stateDb = createDatabase(path.join(codexDir, 'state_5.sqlite'));
    stateDb.db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        name TEXT,
        title TEXT,
        preview TEXT,
        first_user_message TEXT,
        cwd TEXT,
        model TEXT,
        reasoning_effort TEXT,
        tokens_used INTEGER,
        git_branch TEXT,
        updated_at INTEGER,
        updated_at_ms INTEGER,
        rollout_path TEXT,
        source TEXT,
        archived INTEGER DEFAULT 0
      );
    `);
    stateDb.db
      .prepare(
        `INSERT INTO threads VALUES (?, 'Rule Audit Thread', 'Old first prompt from last month', 'Old first prompt from last month', 'Old first prompt from last month', ?, 'gpt-5', 'high', 42000, 'main', ?, ?, ?, 'cli', 0)`
      )
      .run(tid, tmpHome, Math.floor(twoMinAgoMs / 1000), twoMinAgoMs, rolloutPath);
    stateDb.close();

    const histDb = createDatabase(path.join(codexDir, 'thread_history_1.sqlite'));
    histDb.db.exec(`
      CREATE TABLE thread_turns (
        thread_id TEXT,
        turn_id TEXT,
        rollout_ordinal INTEGER,
        status TEXT,
        started_at INTEGER,
        completed_at INTEGER
      );
    `);
    histDb.db
      .prepare(`INSERT INTO thread_turns VALUES (?, 'turn-1', 10, 'inProgress', ?, NULL)`)
      .run(tid, Math.floor((twoMinAgoMs - 60_000) / 1000));
    histDb.close();

    const appDb = createDatabase(':memory:');
    const svc = new SessionService(appDb, tmpHome);
    const { sessions } = svc.refreshFast();
    const s = sessions.find((x) => x.externalId === tid);
    expect(s?.status).toBe('running');
    expect(s?.title).toBe('Rule Audit Thread');
    expect(s?.preview).toContain('正在调用 exec');
    expect(s?.preview).toContain('Found 213 paired rows');
    expect(s?.sourceMeta.transcriptFormat).toBe('codex_jsonl');

    const detail = svc.getDetail(`codex:${tid}`);
    expect(detail?.recentTranscript.some((l) => l.includes('你] Verify the latest spreadsheet'))).toBe(true);
    expect(detail?.recentTranscript.some((l) => l.includes('助手] Found 213 paired rows'))).toBe(true);
    expect(detail?.recentTranscript.some((l) => l.includes('工具] exec'))).toBe(true);
    appDb.close();
  });

  it('detects Codex request_user_input_async past 400KB rollout eviction, sync Plan-mode questions, multi-question replies, and stable ack/notify dedup', async () => {
    // 1. Synchronous blocking request_user_input in rollout tail
    const nowIso = new Date().toISOString();
    const syncOpenLines = [
      JSON.stringify({ timestamp: nowIso, type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({
        timestamp: nowIso,
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'request_user_input',
          call_id: 'call_sync_1',
          arguments: JSON.stringify({
            questions: [
              {
                question: 'Which deployment target should be used?',
                options: [{ label: 'Staging' }, { label: 'Production' }],
              },
            ],
          }),
        },
      }),
    ];
    const parsedOpen = parseCodexRolloutTail(syncOpenLines);
    expect(parsedOpen.pendingQuestion?.id).toBe('call_sync_1:0');
    expect(parsedOpen.pendingQuestion?.asyncDelivery).toBe(false);
    expect(parsedOpen.pendingQuestion?.options).toEqual(['Staging', 'Production']);

    const parsedClosed = parseCodexRolloutTail([
      ...syncOpenLines,
      JSON.stringify({
        timestamp: nowIso,
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'call_sync_1', output: '{"Staging":true}' },
      }),
    ]);
    expect(parsedClosed.pendingQuestion).toBeNull();

    // 2. Async multi-question partial & full reply resolution in thread_items
    const multiAskRow = {
      item_id: 'call_multi',
      item_type: 'agentMessage',
      item_json: JSON.stringify({
        type: 'agentMessage',
        id: 'call_multi',
        delivery: 'async',
        questions: [
          { title: 'Allow foreground window focus?', options: ['Yes, briefly', 'No'] },
          { title: 'Retry failed batch automatically?', options: ['Retry', 'Skip'] },
        ],
      }),
    };
    const r0 = findCodexTurnPendingQuestions([multiAskRow]);
    expect(r0.pending?.count).toBe(2);

    const partialReplyRow = {
      item_id: 'msg_reply_0',
      item_type: 'userMessage',
      item_json: JSON.stringify({
        type: 'userMessage',
        content: [
          {
            type: 'text',
            text: `<send_user_message_question_reply>\n${JSON.stringify([
              {
                answer: 'Yes, briefly',
                question: 'Allow foreground window focus?',
                questionItemId: JSON.stringify(['request_user_input_async', 'call_multi', 0]),
              },
            ])}\n</send_user_message_question_reply>`,
          },
        ],
      }),
    };
    const r1 = findCodexTurnPendingQuestions([multiAskRow, partialReplyRow]);
    expect(r1.pending?.count).toBe(1);
    expect(r1.pending?.id).toBe('call_multi:1');

    const fullReplyRow = {
      item_id: 'msg_reply_1',
      item_type: 'userMessage',
      item_json: JSON.stringify({
        type: 'userMessage',
        content: [
          {
            type: 'text',
            text: `<send_user_message_question_reply>\n${JSON.stringify([
              {
                answer: 'Retry',
                question: 'Retry failed batch automatically?',
                questionItemId: JSON.stringify(['request_user_input_async', 'call_multi', 1]),
              },
            ])}\n</send_user_message_question_reply>`,
          },
        ],
      }),
    };
    expect(findCodexTurnPendingQuestions([multiAskRow, partialReplyRow, fullReplyRow]).pending).toBeNull();

    // 3. End-to-end SessionService with request_user_input_async evicted by >240KB of parallel exec calls
    const tmpHome = makeTempHome();
    const codexDir = path.join(tmpHome, '.codex');
    const sessDir = path.join(codexDir, 'sessions', '2026', '12', '08');
    fs.mkdirSync(sessDir, { recursive: true });
    const tid = '01a28888-1111-7222-8333-444455557777';
    const rolloutPath = path.join(sessDir, `rollout-2026-12-08T10-00-00-${tid}.jsonl`);
    const nowMs = Date.now();
    const filler = 'x'.repeat(2200);
    const bigRollout: string[] = [
      JSON.stringify({ timestamp: nowIso, type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({
        timestamp: nowIso,
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'request_user_input_async',
          call_id: 'call_async_evicted',
          arguments: JSON.stringify({
            questions: [{ title: 'Can I focus the browser briefly?', options: ['Allow briefly', 'I will do it'] }],
          }),
        },
      }),
      JSON.stringify({
        timestamp: nowIso,
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'call_async_evicted', output: '{"accepted":true}' },
      }),
    ];
    for (let i = 0; i < 130; i += 1) {
      bigRollout.push(
        JSON.stringify({
          timestamp: nowIso,
          type: 'response_item',
          payload: { type: 'custom_tool_call', name: 'exec', call_id: `exec_${i}`, input: filler },
        })
      );
      bigRollout.push(
        JSON.stringify({
          timestamp: nowIso,
          type: 'response_item',
          payload: { type: 'custom_tool_call_output', call_id: `exec_${i}`, output: 'ok' },
        })
      );
    }
    fs.writeFileSync(rolloutPath, bigRollout.join('\n') + '\n');

    const stateDb = createDatabase(path.join(codexDir, 'state_5.sqlite'));
    stateDb.db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, name TEXT, title TEXT, preview TEXT, first_user_message TEXT,
        cwd TEXT, model TEXT, reasoning_effort TEXT, tokens_used INTEGER, git_branch TEXT,
        updated_at INTEGER, updated_at_ms INTEGER, rollout_path TEXT, source TEXT, archived INTEGER DEFAULT 0
      );
    `);
    stateDb.db
      .prepare(`INSERT INTO threads VALUES (?, 'Demo Async Thread', 'Demo', 'Demo', 'Demo', ?, 'gpt-6', 'high', 50000, 'main', ?, ?, ?, 'cli', 0)`)
      .run(tid, tmpHome, Math.floor(nowMs / 1000), nowMs, rolloutPath);
    stateDb.close();

    const histDb = createDatabase(path.join(codexDir, 'thread_history_1.sqlite'));
    histDb.db.exec(`
      CREATE TABLE thread_turns (
        thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT, started_at INTEGER, completed_at INTEGER
      );
      CREATE TABLE thread_items (
        thread_id TEXT, turn_id TEXT, item_id TEXT, item_type TEXT, rollout_ordinal INTEGER, item_json TEXT
      );
    `);
    histDb.db
      .prepare(`INSERT INTO thread_turns VALUES (?, 'turn-async', 1, 'inProgress', ?, NULL)`)
      .run(tid, Math.floor((nowMs - 300_000) / 1000));
    histDb.db
      .prepare(`INSERT INTO thread_items VALUES (?, 'turn-async', 'call_async_evicted', 'agentMessage', 10, ?)`)
      .run(
        tid,
        JSON.stringify({
          type: 'agentMessage',
          id: 'call_async_evicted',
          delivery: 'async',
          questions: [{ title: 'Can I focus the browser briefly?', options: ['Allow briefly', 'I will do it'] }],
        })
      );
    histDb.close();

    const appDb = createDatabase(':memory:');
    const svc = new SessionService(appDb, tmpHome);
    const { sessions: sBefore } = svc.refreshFast();
    const waitSess = sBefore.find((x) => x.externalId === tid);
    expect(waitSess?.status).toBe('waiting_input');
    expect(waitSess?.sourceMeta.pendingQuestionId).toBe('call_async_evicted:0');
    expect(waitSess?.sourceMeta.concurrentRunning).toBe(true);
    expect(waitSess?.preview).toContain('Can I focus the browser briefly?');
    expect(waitSess?.preview).toContain('Allow briefly');

    // Inbox item uses stable pendingQuestionId so ack survives concurrent lastActivityAt ticks
    const registry = new RuntimeRegistryService(appDb, []);
    const taskSvc = new TaskService(appDb, tmpHome);
    const notifier = new NotificationService(appDb, tmpHome);
    const notifySpy = vi.spyOn(notifier, 'notify').mockResolvedValue({
      ok: true,
      suppressed: false,
      channels: { macOs: { ok: true }, botmuxFeishu: { ok: true } },
    } as never);
    const watchdog = new WatchdogService(appDb, registry, svc, taskSvc, notifier, { homeDir: tmpHome });
    const usageSvc = new UsageService(tmpHome);
    const taskRunner = new TaskRunnerService(appDb, taskSvc, notifier);
    const inboxDigest = new InboxDigestService(
      {
        db: appDb,
        runtimeRegistry: registry,
        sessionService: svc,
        taskService: taskSvc,
        watchdog,
        usageService: usageSvc,
        taskRunner,
        notifier,
      },
      tmpHome
    );

    const snap1 = await inboxDigest.getInboxSnapshot();
    const waitItem1 = snap1.items.find((i) => i.sessionId === `codex:${tid}`);
    expect(waitItem1?.bucket).toBe('p1_waiting');
    expect(waitItem1?.id).toBe(`session_wait:codex:${tid}:call_async_evicted:0`);
    expect(waitItem1?.pendingQuestionCount).toBe(1);
    expect(waitItem1?.concurrentRunning).toBe(true);
    inboxDigest.ackItem(waitItem1!.id, 'ack');

    // Advance lastActivityAt while same question remains pending -> ack must hold!
    const laterIso = new Date(nowMs + 15_000).toISOString();
    appDb.db.prepare('UPDATE sessions SET last_activity_at = ? WHERE id = ?').run(laterIso, `codex:${tid}`);
    const snap2 = await inboxDigest.getInboxSnapshot();
    expect(snap2.items.some((i) => i.sessionId === `codex:${tid}` && !i.acked)).toBe(false);

    // Watchdog fires once on running -> waiting_input, suppresses ticks on same question, fires again on new question
    const baseRunning = { ...waitSess!, status: 'running' as const, sourceMeta: { ...waitSess!.sourceMeta, pendingQuestionId: null } };
    await watchdog.evaluateSessionTransitions([baseRunning], nowMs);
    await watchdog.evaluateSessionTransitions([waitSess!], nowMs + 5_000);
    await watchdog.evaluateSessionTransitions([{ ...waitSess!, lastActivityAt: laterIso }], nowMs + 15_000);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    await watchdog.evaluateSessionTransitions(
      [
        {
          ...waitSess!,
          lastActivityAt: new Date(nowMs + 25_000).toISOString(),
          sourceMeta: { ...waitSess!.sourceMeta, pendingQuestionId: 'call_async_next:0', pendingQuestion: '待回答 | Second question?' },
        },
      ],
      nowMs + 25_000
    );
    expect(notifySpy).toHaveBeenCalledTimes(2);

    // Once reply lands in rollout/thread_items, status immediately returns to running
    const histDb2 = createDatabase(path.join(codexDir, 'thread_history_1.sqlite'));
    histDb2.db
      .prepare(`INSERT INTO thread_items VALUES (?, 'turn-async', 'msg_reply', 'userMessage', 300, ?)`)
      .run(
        tid,
        JSON.stringify({
          type: 'userMessage',
          content: [
            {
              type: 'text',
              text: `<send_user_message_question_reply>\n${JSON.stringify([
                {
                  answer: 'Allow briefly',
                  question: 'Can I focus the browser briefly?',
                  questionItemId: JSON.stringify(['request_user_input_async', 'call_async_evicted', 0]),
                },
              ])}\n</send_user_message_question_reply>`,
            },
          ],
        })
      );
    histDb2.close();
    fs.appendFileSync(
      rolloutPath,
      JSON.stringify({
        timestamp: laterIso,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: `<send_user_message_question_reply>\n${JSON.stringify([
                {
                  answer: 'Allow briefly',
                  question: 'Can I focus the browser briefly?',
                  questionItemId: JSON.stringify(['request_user_input_async', 'call_async_evicted', 0]),
                },
              ])}\n</send_user_message_question_reply>`,
            },
          ],
        },
      }) + '\n'
    );
    const { sessions: sAfter } = svc.refreshFast();
    const resSess = sAfter.find((x) => x.externalId === tid);
    expect(resSess?.status).toBe('running');
    expect(resSess?.sourceMeta.pendingQuestionId).toBeNull();

    // Completed turn ending in a direct question -> waiting_input
    expect(
      classifyCodexSessionStatus({
        ageMin: 10,
        stalledMin: 15,
        turnStatus: 'completed',
        turnCompletedMs: nowMs - 600_000,
        rolloutMtimeMs: nowMs - 600_000,
        rolloutTurnOpen: false,
        isLocked: false,
        hasLiveTaskChild: false,
        lastReplyRaw: '需要我立即发布到生产环境吗？',
      })
    ).toBe('waiting_input');

    appDb.close();
  });
});

describe('HistoryService multi-day turn splitting, dedup & streak analytics', () => {
  it('computes current (anchored on today or yesterday) and longest active streaks accurately', () => {
    expect(computeStreaks([], '2026-12-07')).toEqual({ currentStreakDays: 0, longestStreakDays: 0 });
    expect(
      computeStreaks(
        ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-12-05', '2026-12-06'],
        '2026-12-07'
      )
    ).toEqual({ currentStreakDays: 2, longestStreakDays: 4 });
    expect(
      computeStreaks(['2026-12-01', '2026-12-02', '2026-12-04'], '2026-12-07')
    ).toEqual({ currentStreakDays: 0, longestStreakDays: 2 });
  });

  it('splits resumed multi-day Codex threads proportionally, deduplicates Botmux/AGY, ignores AGY timer wakeups, and stays idempotent', async () => {
    const tmpHome = makeTempHome();
    const nowMs = Date.now();
    const day0Ms = nowMs - 2 * 86_400_000;
    const day1Ms = nowMs - 86_400_000;
    const day0 = toShanghaiDate(day0Ms);
    const day1 = toShanghaiDate(day1Ms);
    const day0Iso = new Date(day0Ms).toISOString();
    const day1Iso = new Date(day1Ms).toISOString();

    // 1. Codex multi-day thread: 1 completed turn on day0, 3 completed turns on day1 -> total 4 turns, 40,000 tokens -> 10k / 30k split
    const codexDir = path.join(tmpHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const stateDb = createDatabase(path.join(codexDir, 'state_5.sqlite'));
    stateDb.db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, name TEXT, title TEXT, preview TEXT, first_user_message TEXT,
        cwd TEXT, model TEXT, reasoning_effort TEXT, tokens_used INTEGER,
        created_at INTEGER, updated_at INTEGER, updated_at_ms INTEGER, archived INTEGER DEFAULT 0
      );
    `);
    const codexTid = '01a20000-0000-7000-8000-0000000000aa';
    stateDb.db
      .prepare(`INSERT INTO threads VALUES (?, 'Multi-Day Refactor', 'old title', 'old', 'Start refactor', ?, 'gpt-5', 'high', 40000, ?, ?, ?, 0)`)
      .run(codexTid, path.join(tmpHome, 'repo-alpha'), Math.floor(day0Ms / 1000), Math.floor(day1Ms / 1000), day1Ms);
    stateDb.close();

    const histDb = createDatabase(path.join(codexDir, 'thread_history_1.sqlite'));
    histDb.db.exec(`
      CREATE TABLE thread_turns (
        thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT,
        started_at INTEGER, completed_at INTEGER, duration_ms INTEGER
      );
    `);
    const insTurn = histDb.db.prepare(`INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?, ?, ?)`);
    insTurn.run(codexTid, 't1', 1, 'completed', Math.floor(day0Ms / 1000), Math.floor(day0Ms / 1000) + 10, 10_000);
    insTurn.run(codexTid, 't2', 2, 'completed', Math.floor(day1Ms / 1000), Math.floor(day1Ms / 1000) + 20, 20_000);
    insTurn.run(codexTid, 't3', 3, 'completed', Math.floor(day1Ms / 1000) + 30, Math.floor(day1Ms / 1000) + 45, 15_000);
    insTurn.run(codexTid, 't4', 4, 'completed', Math.floor(day1Ms / 1000) + 60, Math.floor(day1Ms / 1000) + 90, 30_000);
    histDb.close();

    // 2. Botmux usage referencing an AGY cliSessionId (must deduplicate from AGY!)
    const dupAgyCid = '22222222-2222-4222-8222-222222222222';
    const bmxDir = path.join(tmpHome, '.botmux', 'usage');
    fs.mkdirSync(bmxDir, { recursive: true });
    fs.writeFileSync(
      path.join(bmxDir, `usage-${day1}.jsonl`),
      JSON.stringify({
        ts: day1Iso,
        sessionId: 'bmx-sess-1',
        cliSessionId: dupAgyCid,
        title: 'Botmux Hosted Query',
        model: 'gemini-4',
        inputTokens: 500,
        outputTokens: 200,
        cacheReadTokens: 300,
        totalTokens: 1000,
      }) + '\n'
    );

    // 3. Direct AGY session (2 real user turns + 1 SYSTEM_MESSAGE timer wakeup that must NOT be counted as user demand)
    const directAgyCid = '11111111-1111-4111-8111-111111111111';
    const writeAgy = (cid: string, entries: object[]) => {
      const ld = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', cid, '.system_generated', 'logs');
      fs.mkdirSync(ld, { recursive: true });
      fs.writeFileSync(path.join(ld, 'transcript.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    };
    writeAgy(directAgyCid, [
      { type: 'USER_INPUT', created_at: day1Iso, content: 'Fix login redirect' },
      { type: 'PLANNER_RESPONSE', status: 'DONE', created_at: day1Iso, model: 'gemini-4', input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, tool_calls: [{ name: 'edit_file' }], content: '' },
      { type: 'PLANNER_RESPONSE', status: 'DONE', created_at: day1Iso, model: 'gemini-4', input_tokens: 100, output_tokens: 80, cache_read_tokens: 20, content: 'Fixed redirect logic.' },
      { type: 'USER_INPUT', created_at: day1Iso, content: '<SYSTEM_MESSAGE>timer fired</SYSTEM_MESSAGE>' },
      { type: 'PLANNER_RESPONSE', status: 'DONE', created_at: day1Iso, model: 'gemini-4', input_tokens: 50, output_tokens: 20, cache_read_tokens: 0, content: 'Timer acked.' },
      { type: 'USER_INPUT', created_at: day1Iso, content: 'Add unit test' },
      { type: 'PLANNER_RESPONSE', status: 'DONE', created_at: day1Iso, model: 'gemini-4', input_tokens: 120, output_tokens: 60, cache_read_tokens: 0, content: 'Added unit test and verified.' },
    ]);
    writeAgy(dupAgyCid, [
      { type: 'USER_INPUT', created_at: day1Iso, content: 'Duplicate botmux prompt' },
      { type: 'PLANNER_RESPONSE', status: 'DONE', created_at: day1Iso, model: 'gemini-4', input_tokens: 500, output_tokens: 200, cache_read_tokens: 300, content: 'Reply' },
    ]);

    // 4. Local Claude Code session (1 real user prompt + 1 tool_result user record)
    const claudeDir = path.join(tmpHome, '.claude', 'projects', 'demo-proj');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, 'claude-s1.jsonl'),
      [
        { type: 'user', timestamp: day1Iso, cwd: path.join(tmpHome, 'repo-beta'), message: { content: 'Audit API schema' } },
        { type: 'assistant', timestamp: day1Iso, message: { model: 'claude-sonnet', content: [{ type: 'tool_use', name: 'Read' }], usage: { input_tokens: 200, output_tokens: 40 } } },
        { type: 'user', timestamp: day1Iso, message: { content: [{ type: 'tool_result', content: 'ok' }] } },
        { type: 'assistant', timestamp: day1Iso, message: { model: 'claude-sonnet', content: [{ type: 'text', text: 'Schema audit passed.' }], usage: { input_tokens: 300, output_tokens: 100 } } },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n') + '\n'
    );

    const appDb = createDatabase(':memory:');
    // Add 1 Done task and 1 inbox ack on day1
    appDb.db
      .prepare(
        `INSERT INTO tasks (id, title, description, status, priority, category, sla_timeout_min, escalation_policy, last_progress_at, created_at, updated_at)
         VALUES ('t_done', 'Ship history page', '', 'Done', 'P1', 'dev', 60, 'notify_only', ?, ?, ?)`
      )
      .run(day1Iso, day1Iso, day1Iso);
    appDb.db
      .prepare(`INSERT INTO inbox_acks (item_key, action, created_at) VALUES ('ack-1', 'ack', ?)`)
      .run(day1Iso);

    const svc = new HistoryService(appDb, tmpHome);
    const s1 = await svc.syncAll({ full: true, includeRemote: false, includeGit: false });
    expect(s1.totalRows).toBe(5); // codex(day0) + codex(day1) + botmux(day1) + agy(day1) + claude(day1)

    // Idempotent second sync produces identical counts
    const s2 = await svc.syncAll({ full: true, includeRemote: false, includeGit: false });
    expect(s2.totalRows).toBe(5);

    const ov = svc.getOverview({ range: '7d' });
    expect(ov.summary.distinctSessions).toBe(4); // codex + botmux + direct agy + claude (dupAgy excluded)
    expect(ov.summary.sessionDays).toBe(5);
    expect(ov.summary.totalCompletedTurns).toBe(8); // 4 codex + 1 botmux + 2 agy + 1 claude
    expect(ov.summary.tasksDone).toBe(1);
    expect(ov.summary.inboxAcked).toBe(1);
    // Token total must NOT double-count multi-day codex thread (40000 exact)
    const codexRt = ov.byRuntime.find((r) => r.key === 'codex');
    expect(codexRt?.tokensTotal).toBe(40_000);
    expect(codexRt?.sessions).toBe(1);
    expect(codexRt?.activeDays).toBe(2);

    const d0 = svc.getDayDetail(day0);
    expect(d0.sessions).toHaveLength(1);
    expect(d0.sessions[0].isNew).toBe(true);
    expect(d0.sessions[0].isFinalDay).toBe(false);
    expect(d0.sessions[0].tokensTotal).toBe(10_000);

    const d1 = svc.getDayDetail(day1);
    const d1Codex = d1.sessions.find((x) => x.runtime === 'codex');
    expect(d1Codex?.isNew).toBe(false);
    expect(d1Codex?.isFinalDay).toBe(true);
    expect(d1Codex?.tokensTotal).toBe(30_000);
    expect(d1.tasksDoneList).toHaveLength(1);
    expect(d1.ackedCount).toBe(1);
    expect(d1.hourlyTurns).toHaveLength(24);
    expect(d1.hourlyTurns!.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);

    // Ensure compact cloud snapshot bundles overview + bounded recent active day details
    const cloudSnap = svc.buildCloudSnapshot(1);
    expect(cloudSnap.overview.range).toBe('all');
    expect(cloudSnap.overview.summary.distinctSessions).toBe(4);
    expect(Object.keys(cloudSnap.recentDays)).toEqual([day1]);
    expect(cloudSnap.recentDays[day1].sessions.length).toBeLessThanOrEqual(15);
    expect(cloudSnap.recentDays[day1].sessions.every((s) => s.title.length <= 100)).toBe(true);
    expect(cloudSnap.recentDays[day1].hourlyTurns).toEqual(d1.hourlyTurns);

    // Ensure remote python script builder injects numeric SINCE_TS cleanly
    const pyScript = buildRemoteHistoryScript(1234567);
    expect(pyScript.startsWith('SINCE_TS = 1234567\n')).toBe(true);
    appDb.close();
  });
});

describe('Windows 11 cross-platform compatibility', () => {
  it('parses Windows Win32_Process JSON output (array and single object)', () => {
    const nowMs = Date.UTC(2026, 11, 7, 12, 0, 0);
    const createdMs = nowMs - 125_000;
    const raw = JSON.stringify([
      {
        ProcessId: 4321,
        ParentProcessId: 1000,
        WorkingSetSize: 104_857_600,
        CreationDate: `/Date(${createdMs})/`,
        Name: 'agy.exe',
        ExecutablePath: 'C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe',
        CommandLine: '"C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe" --resume abc',
      },
      {
        ProcessId: 9999,
        ParentProcessId: 1,
        WorkingSetSize: 52_428_800,
        CreationDate: new Date(nowMs - 60_000).toISOString(),
        Name: 'Orca.exe',
        ExecutablePath: 'C:\\Users\\demo\\AppData\\Local\\Programs\\orca\\Orca.exe',
        CommandLine: null,
      },
    ]);
    const procs = parseWindowsProcessesJson(raw, nowMs);
    expect(procs).toHaveLength(2);
    expect(procs[0]).toMatchObject({
      pid: 4321,
      ppid: 1000,
      memoryMb: 100,
      etimeSec: 125,
    });
    expect(procs[0].command).toContain('agy.exe');
    expect(procs[1]).toMatchObject({
      pid: 9999,
      memoryMb: 50,
      etimeSec: 60,
      command: 'C:\\Users\\demo\\AppData\\Local\\Programs\\orca\\Orca.exe',
    });

    // Single object case from PowerShell ConvertTo-Json
    const single = parseWindowsProcessesJson(
      JSON.stringify({ ProcessId: 77, ParentProcessId: 1, WorkingSetSize: 1048576, Name: 'node.exe' }),
      nowMs
    );
    expect(single).toHaveLength(1);
    expect(single[0].command).toBe('node.exe');
  });

  it('normalizes Windows file:///C:/ workspace URIs cleanly', () => {
    const normalized = normalizeWorkspaceUri('file:///C:/Users/alice/my%20project');
    expect(normalized).toBe(
      process.platform === 'win32' ? 'C:\\Users\\alice\\my project' : 'C:/Users/alice/my project'
    );
    expect(normalizeWorkspaceUri('file:///Users/alice/repo')).toBe('/Users/alice/repo');
  });

  it('matches Windows agy.exe processes and degrades uninstalled botmux/cc-connect to unknown', async () => {
    const tmpHome = makeTempHome();
    const agyAdapter = createAgyAdapter(tmpHome);
    const agySnap = await agyAdapter.collect([
      {
        pid: 1234,
        ppid: 10,
        cpuPercent: 0,
        memoryMb: 120,
        etimeSec: 300,
        command: '"C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe"',
      },
      {
        pid: 5678,
        ppid: 10,
        cpuPercent: 0,
        memoryMb: 40,
        etimeSec: 300,
        command: 'node D:\\tools\\plugins\\agy-fast\\dist\\mcp-server.mjs',
      },
    ]);
    expect(agySnap.health).toBe('healthy');
    expect(agySnap.pids).toEqual([1234]);

    const botmuxSnap = await createBotmuxAdapter(tmpHome).collect([]);
    expect(botmuxSnap.health).toBe('unknown');

    if (process.platform !== 'darwin') {
      const ccSnap = await createCcConnectAdapter(tmpHome).collect([]);
      expect(ccSnap.health).toBe('unknown');
    }

    const orcaSnap = await createOrcaAdapter(tmpHome).collect([
      {
        pid: 2222,
        ppid: 1,
        cpuPercent: 0,
        memoryMb: 180,
        etimeSec: 600,
        command: 'C:\\Users\\demo\\AppData\\Local\\Programs\\orca\\Orca.exe',
      },
    ]);
    expect(orcaSnap.pids).toEqual([2222]);
  });
});

describe('Claude JSONL metadata flush & local slash command filtering', () => {
  it('ignores Claude cost-state mtime flushes and local slash commands in remote probe and history', async () => {
    const tmpHome = makeTempHome();
    const projDir = path.join(tmpHome, '.claude', 'projects', '-tmp-demo-workspace');
    fs.mkdirSync(projDir, { recursive: true });

    const nowMs = Date.now();
    const isoAt = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();
    const sixDaysAgo = -6 * 86_400_000;
    const fiveDaysAgo = -5 * 86_400_000;
    const threeDaysAgo = -3 * 86_400_000;

    // 1. Old finished session whose file mtime was refreshed NOW by cost-state / api-request-route,
    //    with an intermediate /model local slash command stored as type="user"
    const ghostLines = [
      JSON.stringify({
        type: 'user',
        cwd: '/tmp/demo-workspace',
        timestamp: isoAt(sixDaysAgo - 60_000),
        message: { role: 'user', content: 'Inspect parser behavior in demo-workspace' },
      }),
      JSON.stringify({
        type: 'assistant',
        cwd: '/tmp/demo-workspace',
        timestamp: isoAt(sixDaysAgo),
        message: {
          role: 'assistant',
          model: 'claude-opus-4',
          stop_reason: 'end_turn',
          usage: { input_tokens: 1200, output_tokens: 400 },
          content: [{ type: 'text', text: 'Analysis finished with no remaining blockers.' }],
        },
      }),
      JSON.stringify({
        type: 'user',
        cwd: '/tmp/demo-workspace',
        timestamp: isoAt(fiveDaysAgo - 500),
        isMeta: true,
        message: { role: 'user', content: '<local-command-caveat>local only</local-command-caveat>' },
      }),
      JSON.stringify({
        type: 'user',
        cwd: '/tmp/demo-workspace',
        timestamp: isoAt(fiveDaysAgo),
        message: { role: 'user', content: '<command-name>/model</command-name>\n<command-message>model</command-message>' },
      }),
      JSON.stringify({
        type: 'user',
        cwd: '/tmp/demo-workspace',
        timestamp: isoAt(fiveDaysAgo + 500),
        message: { role: 'user', content: '<local-command-stdout>Set model to Opus</local-command-stdout>' },
      }),
      JSON.stringify({ type: 'last-prompt', lastPrompt: 'Inspect parser behavior', sessionId: 'ghost-cost-state' }),
      JSON.stringify({ type: 'cost-state', sessionId: 'ghost-cost-state', totalCostUSD: 12.34 }),
      JSON.stringify({ type: 'derived-from', v: 1, sessionId: 'ghost-cost-state', sessions: [] }),
      JSON.stringify({ type: 'api-request-route', provider: 'unrecorded', sessionId: 'ghost-cost-state' }),
    ];
    fs.writeFileSync(path.join(projDir, 'ghost-cost-state.jsonl'), ghostLines.join('\n') + '\n', 'utf8');

    // 2. Old 3-day-old session with system:turn_duration flushed by cost-state NOW -> must be idle, NOT completed
    const oldFlushLines = [
      JSON.stringify({
        type: 'user',
        cwd: '/tmp/demo-workspace',
        timestamp: isoAt(threeDaysAgo - 30_000),
        message: { role: 'user', content: 'Check deployment logs' },
      }),
      JSON.stringify({
        type: 'assistant',
        cwd: '/tmp/demo-workspace',
        timestamp: isoAt(threeDaysAgo - 5_000),
        message: {
          role: 'assistant',
          model: 'claude-opus-4',
          stop_reason: 'end_turn',
          usage: { input_tokens: 500, output_tokens: 100 },
          content: [{ type: 'text', text: 'Logs look clean.' }],
        },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'turn_duration',
        durationMs: 25000,
        timestamp: isoAt(threeDaysAgo),
      }),
      JSON.stringify({ type: 'cost-state', sessionId: 'old-cost-flush', totalCostUSD: 1.5 }),
    ];
    fs.writeFileSync(path.join(projDir, 'old-cost-flush.jsonl'), oldFlushLines.join('\n') + '\n', 'utf8');

    // 3. Genuine active Claude session currently mid-tool-loop -> must be running
    const activeLines = [
      JSON.stringify({
        type: 'user',
        cwd: '/tmp/demo-workspace',
        timestamp: isoAt(-20_000),
        message: { role: 'user', content: 'Run unit test suite and fix failures' },
      }),
      JSON.stringify({
        type: 'assistant',
        cwd: '/tmp/demo-workspace',
        timestamp: isoAt(-12_000),
        message: {
          role: 'assistant',
          model: 'claude-opus-4',
          stop_reason: 'tool_use',
          usage: { input_tokens: 800, output_tokens: 120 },
          content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'npm test' } }],
        },
      }),
      JSON.stringify({
        type: 'user',
        cwd: '/tmp/demo-workspace',
        timestamp: isoAt(-4_000),
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }],
        },
      }),
    ];
    fs.writeFileSync(path.join(projDir, 'active-tool-loop.jsonl'), activeLines.join('\n') + '\n', 'utf8');

    // 4. Genuine recently finished session (60s ago) -> must be completed
    const recentDoneLines = [
      JSON.stringify({
        type: 'user',
        cwd: '/tmp/demo-workspace',
        timestamp: isoAt(-120_000),
        message: { role: 'user', content: 'Summarize diff' },
      }),
      JSON.stringify({
        type: 'assistant',
        cwd: '/tmp/demo-workspace',
        timestamp: isoAt(-60_000),
        message: {
          role: 'assistant',
          model: 'claude-opus-4',
          stop_reason: 'end_turn',
          usage: { input_tokens: 900, output_tokens: 200 },
          content: [{ type: 'text', text: 'Diff summary ready.' }],
        },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'turn_duration',
        durationMs: 60000,
        timestamp: isoAt(-59_000),
      }),
    ];
    fs.writeFileSync(path.join(projDir, 'recent-done.jsonl'), recentDoneLines.join('\n') + '\n', 'utf8');

    const pyBin = process.platform === 'win32' ? 'python' : 'python3';
    const pyCheck = spawnSync(pyBin, ['--version'], { encoding: 'utf8' });
    if (pyCheck.status === 0) {
      const res = spawnSync(pyBin, ['-'], {
        input: REMOTE_PROBE_PY,
        encoding: 'utf8',
        env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
        timeout: 15_000,
      });
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        sessions: Array<{
          runtime: string;
          externalId: string;
          status: string;
          lastActivityAt: string;
          lastUserInputAt: string | null;
        }>;
      };
      const byId = new Map(
        parsed.sessions.filter((s) => s.runtime === 'claude').map((s) => [s.externalId, s])
      );
      expect(byId.get('ghost-cost-state')?.status).toBe('idle');
      expect(Date.parse(byId.get('ghost-cost-state')!.lastActivityAt)).toBeLessThan(nowMs - 5 * 86_400_000);
      expect(byId.get('old-cost-flush')?.status).toBe('idle');
      expect(Date.parse(byId.get('old-cost-flush')!.lastActivityAt)).toBeLessThan(nowMs - 2 * 86_400_000);
      expect(byId.get('active-tool-loop')?.status).toBe('running');
      expect(byId.get('active-tool-loop')?.lastUserInputAt).toBeTruthy();
      expect(byId.get('recent-done')?.status).toBe('completed');
    }

    // Local HistoryService must keep the genuine 6-day-old turn while skipping /model on day -5
    const appDb = createDatabase(':memory:');
    const historySvc = new HistoryService(appDb, tmpHome);
    await historySvc.syncAll({ full: true, includeRemote: false, includeGit: false });
    const sixDayDate = toShanghaiDate(nowMs + sixDaysAgo);
    const fiveDayDate = toShanghaiDate(nowMs + fiveDaysAgo);
    const ghostOnSixDay = appDb.db
      .prepare(`SELECT COUNT(*) AS cnt FROM history_session_days WHERE date = ? AND session_id = 'ghost-cost-state'`)
      .get(sixDayDate) as { cnt: number };
    const ghostOnFiveDay = appDb.db
      .prepare(`SELECT COUNT(*) AS cnt FROM history_session_days WHERE date = ? AND session_id = 'ghost-cost-state'`)
      .get(fiveDayDate) as { cnt: number };
    expect(ghostOnSixDay.cnt).toBe(1);
    expect(ghostOnFiveDay.cnt).toBe(0);
    appDb.close();
  });
});

describe('Skills & Tools 30d telemetry, archive/restore and plugin toggle', () => {
  it('counts real AGY/Codex/Claude skill & tool calls, flags polling risk, and safely archives/restores', () => {
    const tmpHome = makeTempHome();
    const appDb = createDatabase(':memory:');
    const nowIso = new Date().toISOString();

    // Create sample skills: 1 active plugin skill, 1 unused plugin skill, 1 protected builtin, 1 protected Orca-managed
    const activeSkillDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'demo-pack', 'skills', 'active-skill');
    const unusedSkillDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'demo-pack', 'skills', 'stale-skill');
    const builtinSkillDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'builtin', 'skills', 'core-guide');
    const orcaSkillDir = path.join(tmpHome, '.agents', 'skills', 'managed-orch');
    const orcaDigestDir = path.join(tmpHome, '.agents', '.orca-skill-digests');
    for (const d of [activeSkillDir, unusedSkillDir, builtinSkillDir, orcaSkillDir, orcaDigestDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(activeSkillDir, 'SKILL.md'), '---\nname: active-skill\ndescription: Active demo skill\n---\nBody', 'utf8');
    fs.writeFileSync(path.join(unusedSkillDir, 'SKILL.md'), '---\nname: stale-skill\ndescription: Unused demo skill\n---\nBody', 'utf8');
    fs.writeFileSync(path.join(builtinSkillDir, 'SKILL.md'), '---\nname: core-guide\ndescription: Builtin skill\n---\nBody', 'utf8');
    fs.writeFileSync(path.join(orcaSkillDir, 'SKILL.md'), '---\nname: managed-orch\ndescription: Managed skill\n---\nBody', 'utf8');
    fs.writeFileSync(path.join(orcaDigestDir, 'managed-orch'), 'sha256', 'utf8');

    // Write AGY transcript with 1 skill read, 1 polling call (schedule), and 1 lazy MCP call
    const agyLogDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', 'conv-demo-001', '.system_generated', 'logs');
    fs.mkdirSync(agyLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: nowIso,
          tool_calls: [
            { name: 'read_file', args: { Path: path.join(activeSkillDir, 'SKILL.md') } },
            { name: 'schedule', args: { DurationSeconds: 60 } },
            { name: 'call_mcp_tool', args: { ServerName: 'demo-mcp', ToolName: 'query_status' } },
          ],
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    // Write Codex rollout with a system prompt listing stale-skill (MUST NOT count!) + 1 real exec call
    const codexSessDir = path.join(tmpHome, '.codex', 'sessions', '2026', '12', '09');
    fs.mkdirSync(codexSessDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexSessDir, 'rollout-2026-12-09T10-00-00-demo123456.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { instructions: `Available skills: ${path.join(unusedSkillDir, 'SKILL.md')}` },
        }),
        JSON.stringify({
          timestamp: nowIso,
          type: 'response_item',
          payload: { type: 'function_call', name: 'exec', arguments: '{"cmd":"ls"}' },
        }),
        JSON.stringify({
          timestamp: nowIso,
          type: 'response_item',
          payload: { type: 'function_call', name: 'sleep', arguments: '{"ms":1000}' },
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const svc = new SkillCatalogService(appDb, tmpHome);
    const scanned = svc.scanAll();
    const telemetry = svc.getTelemetry({ force: true });

    const byName = new Map(scanned.skills.map((s) => [s.name, s]));
    expect(byName.get('active-skill')?.usageCount30d).toBe(1);
    expect(byName.get('active-skill')?.runtimes30d).toEqual(['agy']);
    // System prompt mention in Codex must NOT mark stale-skill as used!
    expect(byName.get('stale-skill')?.usageCount30d).toBe(0);
    expect(byName.get('stale-skill')?.canArchive).toBe(true);
    expect(byName.get('core-guide')?.canArchive).toBe(false);
    expect(byName.get('managed-orch')?.canArchive).toBe(false);

    expect(telemetry.summary.totalToolCalls30d).toBe(5);
    expect(telemetry.summary.pollingCalls30d).toBe(2); // schedule + sleep
    expect(telemetry.tools.find((t) => t.name === 'schedule')?.isPollingRisk).toBe(true);
    expect(telemetry.tools.find((t) => t.name === 'mcp_demo-mcp_query_status')?.mcpServer).toBe('demo-mcp');

    // Protected skills must refuse archive
    expect(svc.archiveSkill(byName.get('core-guide')!.id).ok).toBe(false);
    expect(svc.archiveSkill(byName.get('managed-orch')!.id).ok).toBe(false);

    // Batch-archive unused archives ONLY stale-skill and skips protected items
    const batch = svc.archiveUnusedSkills();
    expect(batch.archivedCount).toBe(1);
    expect(batch.archivedNames).toEqual(['stale-skill']);
    expect(fs.existsSync(unusedSkillDir)).toBe(false);

    // Restore brings stale-skill back cleanly
    const afterArch = svc.getTelemetry({ force: true });
    expect(afterArch.archivedSkills).toHaveLength(1);
    const restored = svc.restoreArchivedSkill(afterArch.archivedSkills[0].id);
    expect(restored.ok).toBe(true);
    expect(fs.existsSync(path.join(unusedSkillDir, 'SKILL.md'))).toBe(true);

    // Plugin toggle writes config.json and hides disabled plugin skills
    const toggledOff = svc.toggleAgyPlugin('demo-pack', false);
    expect(toggledOff.ok).toBe(true);
    expect(svc.listSkills().some((s) => s.pluginName === 'demo-pack')).toBe(false);
    expect(svc.toggleAgyPlugin('demo-pack', true).ok).toBe(true);
    expect(svc.listSkills().some((s) => s.pluginName === 'demo-pack')).toBe(true);

    appDb.close();
  });

  it('supports resetting today daily digest lock when schedule time is updated', async () => {
    const tmpHome = makeTempHome();
    const appDb = createDatabase(':memory:');
    const runtimes = new RuntimeRegistryService(appDb, []);
    const sessions = new SessionService(appDb, tmpHome);
    const tasks = new TaskService(appDb, tmpHome);
    const notifier = new NotificationService(appDb, tmpHome);
    const watchdog = new WatchdogService(appDb, runtimes, sessions, tasks, notifier, {
      homeDir: tmpHome,
      executor: async () => ({ ok: true, output: 'ok' }),
    });
    const usage = new UsageService(tmpHome);
    const runner = new TaskRunnerService(appDb, tasks, notifier);
    const inboxDigest = new InboxDigestService(
      {
        db: appDb,
        runtimeRegistry: runtimes,
        sessionService: sessions,
        taskService: tasks,
        watchdog,
        usageService: usage,
        taskRunner: runner,
        notifier,
      },
      tmpHome
    );

    const fixedNow = new Date('2026-12-10T13:00:00.000Z'); // 21:00 Shanghai
    appDb.db
      .prepare(
        `INSERT INTO state_kv (key, value_json, updated_at) VALUES ('last_daily_digest_date', '"2026-12-10"', ?)`
      )
      .run(fixedNow.toISOString());
    appDb.updateSettings({ dailyDigestEnabled: true, dailyDigestHour: 21, dailyDigestMinute: 30 });
    inboxDigest.resetTodayDigestPushLock(fixedNow);
    const row = appDb.db
      .prepare(`SELECT value_json FROM state_kv WHERE key = 'last_daily_digest_date'`)
      .get();
    expect(row).toBeUndefined();
    expect(appDb.getSettings().dailyDigestHour).toBe(21);
    expect(appDb.getSettings().dailyDigestMinute).toBe(30);
    appDb.close();
  });
});

describe('Accurate pay-as-you-go pricing & Codex rollout delta accounting', () => {
  it('avoids matching gemini as mini, applies >200k Gemini tiering, and bills Opus cache writes accurately', () => {
    // Regression: "gemini-4-neon-xhigh" contains substring "mini" and previously hit $0.20/$0.05/$0.80
    const gemStd = estimateModelCostUsd('gemini-4-neon-xhigh', 100_000, 10_000, 100_000, 0, {
      singleCallContextTokens: 200_000,
    });
    // 0.1M * $2 + 0.1M * $0.20 + 0.01M * $12 = $0.20 + $0.02 + $0.12 = $0.34
    expect(gemStd).toBeCloseTo(0.34, 6);

    const gemLong = estimateModelCostUsd('gemini-4-neon-xhigh', 50_000, 10_000, 200_000, 0, {
      singleCallContextTokens: 250_000,
    });
    // >200k tier: 0.05M * $4 + 0.20M * $0.40 + 0.01M * $18 = $0.20 + $0.08 + $0.18 = $0.46
    expect(gemLong).toBeCloseTo(0.46, 6);

    // Genuine mini / flash-lite / haiku still match the lite tier ($0.25 / $0.05 / $1.00)
    expect(estimateModelCostUsd('gpt-4o-mini', 1_000_000, 1_000_000, 1_000_000)).toBeCloseTo(1.3, 6);
    expect(estimateModelCostUsd('gemini-2.5-flash-lite', 1_000_000, 0, 0)).toBeCloseTo(0.25, 6);
    expect(estimateModelCostUsd('claude-3-5-haiku', 1_000_000, 0, 0)).toBeCloseTo(0.25, 6);

    // Claude Opus cache writes are billed at 1.25x ($6.25/1M), cache reads at $0.50/1M
    const opus = estimateModelCostUsd('claude-opus-5-5', 100_000, 20_000, 1_000_000, 200_000);
    // 0.1M * $5 + 0.2M * $6.25 + 1.0M * $0.50 + 0.02M * $25 = 0.50 + 1.25 + 0.50 + 0.50 = $2.75
    expect(opus).toBeCloseTo(2.75, 6);

    // Codex / GPT flagship standard tier ($2.50 / $0.25 / $15.00)
    const codex = estimateModelCostUsd('gpt-6.2-astra', 100_000, 10_000, 900_000);
    // 0.1M * $2.50 + 0.9M * $0.25 + 0.01M * $15 = 0.25 + 0.225 + 0.15 = $0.625
    expect(codex).toBeCloseTo(0.625, 6);
  });

  it('parses Codex rollout incremental deltas without parent fork counter inheritance and matches across local & remote paths', async () => {
    const tmpHome = makeTempHome();
    const todayIso = new Date().toISOString();
    const todayDate = toShanghaiDate(Date.now());
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Forked Codex thread: threads.tokens_used inherited 8.546B from parent, but rollout burned only ~1.127M
    const codexDir = path.join(tmpHome, '.codex');
    const sessDir = path.join(codexDir, 'sessions', '2026', '12', '11');
    fs.mkdirSync(sessDir, { recursive: true });
    const forkedTid = '01a29999-0000-7000-8000-000000000001';
    const bmxCodexTid = '01a29999-0000-7000-8000-000000000002';
    const rolloutPath = path.join(sessDir, `rollout-fork-${forkedTid}.jsonl`);
    fs.writeFileSync(
      rolloutPath,
      [
        {
          timestamp: todayIso,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 8_500_000_000,
                cached_input_tokens: 8_200_000_000,
                cache_write_input_tokens: 0,
                output_tokens: 45_614_801,
                total_tokens: 8_545_614_801,
              },
              last_token_usage: {
                input_tokens: 447_030,
                cached_input_tokens: 420_000,
                cache_write_input_tokens: 0,
                output_tokens: 2_000,
                total_tokens: 449_030,
              },
            },
          },
        },
        // Duplicate rate-limit flush with identical total_token_usage -> delta must be 0
        {
          timestamp: todayIso,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 8_500_000_000,
                cached_input_tokens: 8_200_000_000,
                cache_write_input_tokens: 0,
                output_tokens: 45_614_801,
                total_tokens: 8_545_614_801,
              },
              last_token_usage: {
                input_tokens: 447_030,
                cached_input_tokens: 420_000,
                cache_write_input_tokens: 0,
                output_tokens: 2_000,
                total_tokens: 449_030,
              },
            },
          },
        },
        // Second real step (+675,130 input incl. 650,000 cached, +3,000 output = +678,130 total)
        {
          timestamp: todayIso,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 8_500_675_130,
                cached_input_tokens: 8_200_650_000,
                cache_write_input_tokens: 0,
                output_tokens: 45_617_801,
                total_tokens: 8_546_292_931,
              },
              last_token_usage: {
                input_tokens: 675_130,
                cached_input_tokens: 650_000,
                cache_write_input_tokens: 0,
                output_tokens: 3_000,
                total_tokens: 678_130,
              },
            },
          },
        },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n') + '\n'
    );

    const parsedRollout = parseCodexRolloutDailyUsage(rolloutPath, 'gpt-6.2-astra');
    expect(parsedRollout?.eventCount).toBe(2);
    const rDay = parsedRollout?.days.get(todayDate);
    expect(rDay?.totalTokens).toBe(1_127_160);
    expect(rDay?.cacheReadTokens).toBe(1_070_000);
    expect(rDay?.inputTokens).toBe(52_160);
    expect(rDay?.outputTokens).toBe(5_000);
    // Both steps > 272k ctx: 0.05216M * $5 + 1.07M * $0.50 + 0.005M * $22.50 = $0.9083
    expect(rDay?.estimatedCostUsd).toBeCloseTo(0.9083, 3);

    const stateDb = createDatabase(path.join(codexDir, 'state_5.sqlite'));
    stateDb.db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, name TEXT, title TEXT, preview TEXT, first_user_message TEXT,
        cwd TEXT, model TEXT, reasoning_effort TEXT, tokens_used INTEGER,
        rollout_path TEXT, source TEXT,
        created_at INTEGER, updated_at INTEGER, updated_at_ms INTEGER, archived INTEGER DEFAULT 0
      );
    `);
    stateDb.db
      .prepare(`INSERT INTO threads VALUES (?, 'Forked Thread', 'Forked Thread', 'Check', 'Check', ?, 'gpt-6.2-astra', 'xhigh', 8546292931, ?, 'cli', ?, ?, ?, 0)`)
      .run(forkedTid, tmpHome, rolloutPath, nowSec - 60, nowSec, Date.now());
    // Second Codex thread spawned via Botmux (must be deduped in UsageService AND HistoryService)
    stateDb.db
      .prepare(`INSERT INTO threads VALUES (?, 'Botmux Spawned Codex', 'Botmux Spawned Codex', 'Ping', 'Ping', ?, 'gpt-6.2-sol', 'high', 5000000, '', 'cli', ?, ?, ?, 0)`)
      .run(bmxCodexTid, tmpHome, nowSec - 60, nowSec, Date.now());
    stateDb.close();

    // 2. Botmux usage referencing bmxCodexTid + Opus cacheCreateTokens
    const bmxDir = path.join(tmpHome, '.botmux', 'usage');
    fs.mkdirSync(bmxDir, { recursive: true });
    fs.writeFileSync(
      path.join(bmxDir, `usage-${todayDate}.jsonl`),
      JSON.stringify({
        ts: todayIso,
        sessionId: 'bmx-opus-1',
        cliSessionId: bmxCodexTid,
        title: 'Botmux Opus Task',
        model: 'claude-opus-5-5',
        inputTokens: 100_000,
        cacheCreateTokens: 200_000,
        cacheReadTokens: 1_000_000,
        outputTokens: 20_000,
      }) + '\n'
    );

    // 3. Direct AGY Gemini call (>200k context)
    const agyCid = '33333333-3333-4333-8333-333333333333';
    const agyLogDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', agyCid, '.system_generated', 'logs');
    fs.mkdirSync(agyLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyLogDir, 'transcript.jsonl'),
      [
        { type: 'USER_INPUT', created_at: todayIso, content: 'Run long context analysis' },
        {
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: todayIso,
          model: 'gemini-4-neon-xhigh',
          input_tokens: 50_000,
          output_tokens: 10_000,
          cache_read_tokens: 200_000,
          content: 'Analysis done.',
        },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n') + '\n'
    );

    // Expected total tokens: 1,127,160 (codex fork delta) + 1,320,000 (botmux opus) + 260,000 (agy) = 2,707,160
    // Expected total cost: $0.9083 (codex) + $2.75 (botmux opus) + $0.46 (agy >200k) = $4.1183 (~$4.12)
    const usage = new UsageService(tmpHome).getSummary({ forceRefresh: true });
    expect(usage.todayTokens).toBe(2_707_160);
    expect(usage.todayEstimatedCostUsd).toBeCloseTo(4.12, 2);
    // Botmux cacheCreateTokens (200k) must NOT be counted as cacheReadTokens (1M)
    const bmxRt = usage.byRuntime.find((r) => r.runtime === 'botmux');
    expect(bmxRt?.cacheReadTokens).toBe(1_000_000);
    expect(bmxRt?.inputTokens).toBe(300_000);

    // Local HistoryService must match identically
    const appDb = createDatabase(':memory:');
    const histSvc = new HistoryService(appDb, tmpHome);
    await histSvc.syncAll({ full: true, includeRemote: false, includeGit: false });
    const ov = histSvc.getOverview({ range: '7d' });
    expect(ov.summary.tokensTotal).toBe(2_707_160);
    expect(ov.summary.estimatedCostUsd).toBeCloseTo(4.12, 2);
    appDb.close();

    // Remote Python collector script must also match identically
    const pyScript = buildRemoteHistoryScript(0);
    const pyRes = spawnSync('python3', ['-c', pyScript], {
      env: { ...process.env, HOME: tmpHome, CODEX_HOME: codexDir },
      encoding: 'utf8',
    });
    expect(pyRes.status).toBe(0);
    const pyOut = pyRes.stdout.trim();
    const pyText = pyOut.startsWith('GZIP:')
      ? gunzipSync(Buffer.from(pyOut.slice(5).trim(), 'base64')).toString('utf8')
      : pyOut;
    const pyJson = JSON.parse(pyText) as {
      ok: boolean;
      sessionDays: Array<{ runtime: string; tokensTotal: number; estimatedCostUsd: number }>;
    };
    expect(pyJson.ok).toBe(true);
    const pyTotalTok = pyJson.sessionDays.reduce((s, r) => s + r.tokensTotal, 0);
    const pyTotalCost = pyJson.sessionDays.reduce((s, r) => s + r.estimatedCostUsd, 0);
    expect(pyTotalTok).toBe(2_707_160);
    expect(pyTotalCost).toBeCloseTo(4.1183, 3);
  });
});

describe('AGY IsDaemon parallel tool calls, authoritative idle state & remote quick-turn completion', () => {
  it('treats parallel string-typed IsDaemon servers and scrolled-out daemon logs as completed while keeping real bg tasks running (local & remote)', () => {
    const tmpHome = makeTempHome();
    const agyDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    fs.mkdirSync(path.join(agyDir, 'presence'), { recursive: true });

    const cidDaemon = '1111aaaa-1111-4111-8111-111111111111';
    const cidScrolledDaemon = '2222bbbb-2222-4222-8222-222222222222';
    const cidRealBg = '3333cccc-3333-4333-8333-333333333333';
    const cidRealBgIdleDb = '4444dddd-4444-4444-8444-444444444444';

    const nowMs = Date.now();
    const replyMs = nowMs - 90_000;
    const replyIso = new Date(replyMs).toISOString();
    const startIso = new Date(nowMs - 45 * 60_000).toISOString();

    const sumDb = createDatabase(path.join(agyDir, 'conversation_summaries.db'));
    sumDb.db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT,
        workspace_uris TEXT, status TEXT, source TEXT, project_id TEXT,
        agent_name TEXT, not_fully_idle INTEGER, killed INTEGER, last_user_input_time TEXT
      );
    `);
    sumDb.db
      .prepare(
        `INSERT INTO conversation_summaries VALUES
          (?, 'Demo Server Session', 'p', 20, ?, ?, 'CASCADE_RUN_STATUS_IDLE', 'cli', 'p1', 'agy', 0, 0, ?),
          (?, 'Scrolled Daemon Session', 'p', 120, ?, ?, 'CASCADE_RUN_STATUS_IDLE', 'cli', 'p1', 'agy', 0, 0, ?),
          (?, 'Real Background Job', 'p', 15, ?, ?, 'CASCADE_RUN_STATUS_IDLE', 'cli', 'p1', 'agy', 1, 0, ?),
          (?, 'Real Bg Job After Idle Flush', 'p', 30, ?, ?, 'CASCADE_RUN_STATUS_IDLE', 'cli', 'p1', 'agy', 0, 0, ?)`
      )
      .run(
        cidDaemon, replyIso, tmpHome, startIso,
        cidScrolledDaemon, replyIso, tmpHome, startIso,
        cidRealBg, replyIso, tmpHome, startIso,
        cidRealBgIdleDb, replyIso, tmpHome, startIso
      );
    sumDb.close();

    const writeConv = (cid: string, taskLogName: string, lines: object[]) => {
      const logDir = path.join(agyDir, 'brain', cid, '.system_generated', 'logs');
      const tasksDir = path.join(agyDir, 'brain', cid, '.system_generated', 'tasks');
      fs.mkdirSync(logDir, { recursive: true });
      fs.mkdirSync(tasksDir, { recursive: true });
      fs.writeFileSync(path.join(agyDir, 'presence', `${cid}.lock`), '');
      const tp = path.join(logDir, 'transcript.jsonl');
      fs.writeFileSync(tp, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      fs.utimesSync(tp, new Date(replyMs), new Date(replyMs));
      // Active log written right now (simulating live HTTP access log or training progress)
      fs.writeFileSync(path.join(tasksDir, taskLogName), 'INFO: GET /health 200 OK\n');
    };

    // 1. Parallel tool_calls: tc[0] normal script (DONE) + tc[1] IsDaemon="true" string (RUNNING task-406)
    //    PLUS a cancelled normal background task ("Task \".../task-479\" cancelled.") via manage_task(kill)
    writeConv(cidDaemon, 'task-406.log', [
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: startIso,
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"python3 check.py"', WaitMsBeforeAsync: '10000' } },
          {
            name: 'run_command',
            args: {
              CommandLine: '"exec demo-server --host 0.0.0.0 --port 8090"',
              IsDaemon: 'true',
              WaitMsBeforeAsync: '2000',
            },
          },
        ],
      },
      {
        type: 'GENERIC',
        status: 'DONE',
        created_at: startIso,
        content: `Created At: ${startIso}\nCompleted At: ${startIso}\nCommand exited with code 0.`,
      },
      {
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: startIso,
        content: `Created At: ${startIso}\nTool is running as a background task with task id: ${cidDaemon}/task-406\nTask Description: exec demo-server --host 0.0.0.0 --port 8090\nTask logs are available at: file:///tmp/task-406.log`,
      },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: replyIso,
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"sleep 60"', WaitMsBeforeAsync: '500' } }],
      },
      {
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: replyIso,
        content: `Created At: ${replyIso}\nTool is running as a background task with task id: ${cidDaemon}/task-479\nTask Description: sleep 60`,
      },
      {
        type: 'GENERIC',
        status: 'DONE',
        created_at: replyIso,
        content: `Created At: ${replyIso}\nCompleted At: ${replyIso}\nTask "${cidDaemon}/task-479" cancelled.`,
      },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: replyIso,
        content: '已完成文档整合与接口核验，所有检查均已通过。',
      },
    ]);

    // 2. Scrolled-out daemon: task-406 start scrolled out of tail, log still written 0s ago, DB authoritative idle
    writeConv(cidScrolledDaemon, 'task-406.log', [
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: replyIso,
        content: '已交付最终设计文档并核验完成。',
      },
    ]);

    // 3. Genuine non-daemon background task with not_fully_idle=1 -> MUST stay running
    writeConv(cidRealBg, 'task-2600.log', [
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: startIso,
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"python3 train.py"', WaitMsBeforeAsync: '5000' } }],
      },
      {
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: startIso,
        content: `Created At: ${startIso}\nTool is running as a background task with task id: ${cidRealBg}/task-2600\nTask Description: python3 train.py`,
      },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: replyIso,
        content: '后台训练任务已启动，正在等待完成通知。',
      },
    ]);

    // 4. Genuine non-daemon background task whose DB not_fully_idle dropped to 0 while task-307.log is still active -> MUST stay running!
    writeConv(cidRealBgIdleDb, 'task-307.log', [
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: startIso,
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"python3 build_and_upload.py"', WaitMsBeforeAsync: '10000' } }],
      },
      {
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: startIso,
        content: `Created At: ${startIso}\nTool is running as a background task with task id: ${cidRealBgIdleDb}/task-307\nTask Description: python3 build_and_upload.py`,
      },
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: replyIso,
        content: '已提交双区镜像构建，正在等待完成。',
      },
    ]);

    // Local SessionService check
    const appDb = createDatabase(':memory:');
    const svc = new SessionService(appDb, tmpHome);
    const localRes = svc.refreshFast();
    expect(localRes.sessions.find((s) => s.externalId === cidDaemon)?.status).toBe('completed');
    expect(localRes.sessions.find((s) => s.externalId === cidScrolledDaemon)?.status).toBe('completed');
    const localBg = localRes.sessions.find((s) => s.externalId === cidRealBg);
    expect(localBg?.status).toBe('running');
    expect(localBg?.sourceMeta.activeBgTasks).toEqual(['task-2600']);
    const localBgIdle = localRes.sessions.find((s) => s.externalId === cidRealBgIdleDb);
    expect(localBgIdle?.status).toBe('running');
    expect(localBgIdle?.sourceMeta.activeBgTasks).toEqual(['task-307']);
    appDb.close();

    // Remote REMOTE_PROBE_PY check (real python3 execution!)
    const pyRes = spawnSync('python3', ['-c', REMOTE_PROBE_PY], {
      env: { ...process.env, HOME: tmpHome },
      encoding: 'utf8',
    });
    expect(pyRes.status).toBe(0);
    const pyOut = pyRes.stdout.trim();
    const pyText = pyOut.startsWith('GZIP:')
      ? gunzipSync(Buffer.from(pyOut.slice(5).trim(), 'base64')).toString('utf8')
      : pyOut;
    const pyJson = JSON.parse(pyText) as {
      ok: boolean;
      sessions: Array<{ runtime: string; externalId: string; status: string; sourceMeta?: { activeBgTasks?: string[] } }>;
    };
    expect(pyJson.ok).toBe(true);
    expect(pyJson.sessions.find((s) => s.externalId === cidDaemon)?.status).toBe('completed');
    expect(pyJson.sessions.find((s) => s.externalId === cidScrolledDaemon)?.status).toBe('completed');
    const remoteBg = pyJson.sessions.find((s) => s.externalId === cidRealBg);
    expect(remoteBg?.status).toBe('running');
    expect(remoteBg?.sourceMeta?.activeBgTasks).toEqual(['task-2600']);
    const remoteBgIdle = pyJson.sessions.find((s) => s.externalId === cidRealBgIdleDb);
    expect(remoteBgIdle?.status).toBe('running');
    expect(remoteBgIdle?.sourceMeta?.activeBgTasks).toEqual(['task-307']);
  });

  it('notifies when a remote session completes a quick turn between polls without sampling a running frame', async () => {
    const tmpHome = makeTempHome();
    const appDb = createDatabase(':memory:');
    appDb.updateSettings({
      notifyMacOs: false,
      notifyBotmuxFeishu: false,
      notifyOnSessionComplete: true,
      dndEnabled: false,
    });
    const runtimes = new RuntimeRegistryService(appDb, tmpHome);
    const sessions = new SessionService(appDb, tmpHome);
    const tasks = new TaskService(appDb, tmpHome);
    const notifier = new NotificationService(appDb, tmpHome);
    const notifySpy = vi.spyOn(notifier, 'notify');
    const watchdog = new WatchdogService(appDb, runtimes, sessions, tasks, notifier, {
      homeDir: tmpHome,
      executor: async () => ({ ok: true, output: 'ok' }),
    });

    const baseMs = Date.now();
    const t0Iso = new Date(baseMs - 10 * 60_000).toISOString();
    const t1Iso = new Date(baseMs - 20_000).toISOString();
    const staleIso = new Date(baseMs - 15 * 60_000).toISOString();

    const makeRemote = (id: string, lastActivityAt: string, lastReply: string) => ({
      id,
      runtime: 'agy' as const,
      externalId: id.split(':').pop()!,
      hostId: 'dev-box',
      hostLabel: 'dev-box',
      title: 'Quick Remote Task',
      preview: lastReply,
      workspacePath: '/work/demo',
      status: 'completed' as const,
      model: 'gemini-4-neon',
      gitBranch: null,
      stepCount: 10,
      tokensUsed: 100_000,
      lastActivityAt,
      lastUserInputAt: lastActivityAt,
      linkedTaskId: null,
      sourceMeta: { lastReply, sshHost: 'dev-box', isRemote: true },
      updatedAt: lastActivityAt,
    });

    // 1. Seed baseline silently with t0
    await watchdog.evaluateSessionTransitions(
      [makeRemote('remote:dev-box:agy:sess-1', t0Iso, '历史回答内容已记录在案且超过二十四个字符。')],
      baseMs - 60_000
    );
    expect(notifySpy).not.toHaveBeenCalled();

    // 2. Remote turn starts & finishes in <30s between probes -> completed(t0) -> completed(t1)
    const freshReply = '本轮远端任务已在二十秒内执行完毕并完成了全部接口核验与结果回传。';
    await watchdog.evaluateSessionTransitions(
      [
        makeRemote('remote:dev-box:agy:sess-1', t1Iso, freshReply),
        // Newly discovered stale session (>15m ago) must NOT trigger spurious notifications
        makeRemote('remote:dev-box:agy:sess-old', staleIso, '十五分钟前的历史会话结论，不应当在重启或重连时补推。'),
      ],
      baseMs
    );
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy.mock.calls[0][0].dedupKey).toBe(`session_done:remote:dev-box:agy:sess-1:${t1Iso}`);

    // 3. Repeated poll with same t1 does NOT re-trigger
    await watchdog.evaluateSessionTransitions(
      [makeRemote('remote:dev-box:agy:sess-1', t1Iso, freshReply)],
      baseMs + 30_000
    );
    expect(notifySpy).toHaveBeenCalledTimes(1);
    appDb.close();
  });
});

describe('Local Claude Code harness & customEndpoint proxy session monitoring', () => {
  it('collects local Claude sessions with custom-title, proxy model, api-request liveness, AskUserQuestion, deduped usage, and matches remote probe', async () => {
    const tmpHome = makeTempHome();
    const claudeDir = path.join(tmpHome, '.claude');
    const projDir = path.join(claudeDir, 'projects', '-demo-workspace');
    const sessDir = path.join(claudeDir, 'sessions');
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(sessDir, { recursive: true });

    const nowMs = Date.now();
    const freshIso = new Date(nowMs - 10_000).toISOString();
    const doneIso = new Date(nowMs - 5 * 60_000).toISOString();

    const sidRun = 'cc111111-1111-4111-8111-111111111111';
    const sidApiWait = 'cc222222-2222-4222-8222-222222222222';
    const sidDone = 'cc333333-3333-4333-8333-333333333333';
    const sidAsk = 'cc444444-4444-4444-8444-444444444444';

    const writeJsonl = (sid: string, entries: object[]) => {
      fs.writeFileSync(
        path.join(projDir, `${sid}.jsonl`),
        entries.map((e) => JSON.stringify(e)).join('\n') + '\n'
      );
    };

    // 1. Active tool_use session via customEndpoint proxy model with split thinking + tool_use sharing msg.id
    writeJsonl(sidRun, [
      { type: 'user', timestamp: freshIso, cwd: '/work/demo-app', gitBranch: 'feat/proxy', message: { content: 'Investigate metric drift' } },
      { type: 'custom-title', customTitle: 'Proxy Harness Session', sessionId: sidRun },
      { type: 'ai-title', aiTitle: 'Auto Generated Title', sessionId: sidRun },
      { type: 'api-request-route', provider: 'customEndpoint', credential: 'token', sessionId: sidRun },
      {
        type: 'assistant',
        timestamp: freshIso,
        message: {
          id: 'msg_split_1',
          model: 'custom-proxy/ds-v41-flash',
          stop_reason: 'tool_use',
          usage: { input_tokens: 100_000, output_tokens: 4_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          content: [{ type: 'thinking', thinking: 'Checking query...' }],
        },
      },
      {
        type: 'assistant',
        timestamp: freshIso,
        message: {
          id: 'msg_split_1',
          model: 'custom-proxy/ds-v41-flash',
          stop_reason: 'tool_use',
          usage: { input_tokens: 100_000, output_tokens: 4_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'python3 check.py' } }],
        },
      },
    ]);

    // 2. Session waiting on slow upstream api-request
    writeJsonl(sidApiWait, [
      { type: 'user', timestamp: freshIso, cwd: '/work/demo-app', message: { content: 'Run deep reasoning analysis' } },
      { type: 'ai-title', aiTitle: 'Deep Reasoning Task', sessionId: sidApiWait },
      { type: 'api-request', timestamp: freshIso },
    ]);

    // 3. Completed session with trailing metadata flushes (must stay completed, NOT ghost running)
    writeJsonl(sidDone, [
      { type: 'user', timestamp: doneIso, cwd: '/work/demo-app', message: { content: 'Summarize architecture' } },
      {
        type: 'assistant',
        timestamp: doneIso,
        message: {
          id: 'msg_done_1',
          model: 'custom-proxy/ds-v41-flash',
          stop_reason: 'end_turn',
          usage: { input_tokens: 12_000, output_tokens: 800 },
          content: [{ type: 'text', text: '架构梳理已完成，所有模块边界清晰。' }],
        },
      },
      { type: 'system', subtype: 'turn_duration', timestamp: doneIso },
      { type: 'cost-state' },
      { type: 'last-prompt', lastPrompt: 'Summarize architecture' },
      { type: 'api-request-route', provider: 'customEndpoint' },
    ]);

    // 4. Waiting on AskUserQuestion
    writeJsonl(sidAsk, [
      { type: 'user', timestamp: freshIso, cwd: '/work/demo-app', message: { content: 'Refactor DB layer' } },
      {
        type: 'assistant',
        timestamp: freshIso,
        message: {
          id: 'msg_ask_1',
          model: 'custom-proxy/ds-v41-flash',
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'tu_ask_1',
              name: 'AskUserQuestion',
              input: { questions: [{ question: '是否允许直接重建索引？' }] },
            },
          ],
        },
      },
    ]);

    // Write live ~/.claude/sessions/<pid>.json for adapter & child-process detection
    fs.writeFileSync(
      path.join(sessDir, '20316.json'),
      JSON.stringify({ pid: 20316, sessionId: sidRun, cwd: '/work/demo-app', version: '2.1.347' })
    );

    // Inspect helper & child process detection
    const insRun = inspectClaudeTranscript(path.join(projDir, `${sidRun}.jsonl`));
    expect(insRun?.title).toBe('Proxy Harness Session');
    expect(insRun?.tokensUsed).toBe(104_000); // deduped across split msg_split_1!
    expect(insRun?.apiProvider).toBe('customEndpoint');

    const psFake = [
      '  PID  PPID TTY      STAT COMMAND',
      '20281 20046 ttys036  S+   /Applications/Orca.app/Contents/MacOS/Orca Agents cli/index.js claude-teams --dangerously-skip-permissions',
      '20316 20281 ttys036  S+   claude --teammate-mode auto --dangerously-skip-permissions',
      '20386 20316 ttys036  S+   python3 /Users/demo/.local/share/kb/orca_entry.py --stdio claude',
      '20999 20316 ttys040  Ss+  bash -c python3 long_query.py',
    ].join('\n');
    expect(findClaudeLiveTaskChildSessionIds(psFake, sessDir).has(sidRun)).toBe(true);

    // Local RuntimeAdapter
    const claudeAdapter = createClaudeAdapter(tmpHome);
    const snap = await claudeAdapter.collect([
      { pid: 20281, ppid: 20046, etimeSec: 120, cpuPercent: 0.1, memoryMb: 40, command: '/Applications/Orca.app/cli/index.js claude-teams' },
      { pid: 20316, ppid: 20281, etimeSec: 120, cpuPercent: 2.5, memoryMb: 180, command: 'claude --teammate-mode auto --dangerously-skip-permissions' },
      { pid: 20386, ppid: 20316, etimeSec: 120, cpuPercent: 0.1, memoryMb: 30, command: 'python3 orca_entry.py --stdio claude' },
    ]);
    expect(snap.id).toBe('claude');
    expect(snap.health).toBe('busy');
    expect(snap.pids).toEqual([20316]);
    expect(snap.version).toBe('v2.1.347');

    // Absent ~/.claude degrades gracefully to unknown
    const emptyHome = makeTempHome();
    const emptySnap = await createClaudeAdapter(emptyHome).collect([]);
    expect(emptySnap.health).toBe('unknown');

    // Local SessionService.refreshFast() & getDetail()
    const appDb = createDatabase(':memory:');
    const svc = new SessionService(appDb, tmpHome);
    const fast = svc.refreshFast();
    const sRun = fast.sessions.find((s) => s.id === `claude:${sidRun}`);
    expect(sRun?.status).toBe('running');
    expect(sRun?.title).toBe('Proxy Harness Session');
    expect(sRun?.model).toBe('custom-proxy/ds-v41-flash');
    expect(sRun?.preview).toContain('Bash');
    expect(sRun?.tokensUsed).toBe(104_000);

    const sApi = fast.sessions.find((s) => s.id === `claude:${sidApiWait}`);
    expect(sApi?.status).toBe('running');
    expect(sApi?.title).toBe('Deep Reasoning Task');
    expect(sApi?.preview).toContain('模型推理中');

    const sDone = fast.sessions.find((s) => s.id === `claude:${sidDone}`);
    expect(sDone?.status).toBe('completed');
    expect(sDone?.preview).toContain('架构梳理已完成');

    const sAsk = fast.sessions.find((s) => s.id === `claude:${sidAsk}`);
    expect(sAsk?.status).toBe('waiting_input');
    expect(sAsk?.preview).toContain('是否允许直接重建索引');

    const detail = svc.getDetail(`claude:${sidDone}`);
    expect(detail?.recentTranscript.some((l) => l.includes('Summarize architecture'))).toBe(true);
    expect(detail?.recentTranscript.some((l) => l.includes('架构梳理已完成'))).toBe(true);
    appDb.close();

    // Remote REMOTE_PROBE_PY parity check
    const pyRes = spawnSync('python3', ['-c', REMOTE_PROBE_PY], {
      env: { ...process.env, HOME: tmpHome },
      encoding: 'utf8',
    });
    expect(pyRes.status).toBe(0);
    const pyOut = pyRes.stdout.trim();
    const pyText = pyOut.startsWith('GZIP:')
      ? gunzipSync(Buffer.from(pyOut.slice(5).trim(), 'base64')).toString('utf8')
      : pyOut;
    const pyJson = JSON.parse(pyText) as {
      ok: boolean;
      sessions: Array<{ runtime: string; externalId: string; status: string; title: string; tokensUsed: number }>;
    };
    expect(pyJson.ok).toBe(true);
    const rRun = pyJson.sessions.find((s) => s.externalId === sidRun);
    expect(rRun?.status).toBe('running');
    expect(rRun?.title).toBe('Proxy Harness Session');
    expect(rRun?.tokensUsed).toBe(104_000);
    expect(pyJson.sessions.find((s) => s.externalId === sidApiWait)?.status).toBe('running');
    expect(pyJson.sessions.find((s) => s.externalId === sidDone)?.status).toBe('completed');
    expect(pyJson.sessions.find((s) => s.externalId === sidAsk)?.status).toBe('waiting_input');
  });
});
