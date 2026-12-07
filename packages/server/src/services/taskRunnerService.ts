import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TaskRunPermission, TaskRunRecord, TaskRunStatus } from '@agenthub/shared';
import type { AppDatabase } from '../db/database.js';
import type { TaskService } from './taskService.js';
import type { NotificationService } from './notificationService.js';
import { isL3Forbidden } from './watchdogService.js';
import { resolveAgyCliPath, resolveCodexCliPath } from '../utils/exec.js';

export interface DispatchTaskInput {
  taskId?: string;
  title?: string;
  runtime: 'agy' | 'codex';
  workspacePath: string;
  permissionMode?: TaskRunPermission;
  prompt: string;
  timeoutSec?: number;
  notifyOnComplete?: boolean;
  priority?: 'P0' | 'P1' | 'P2' | 'P3';
}

export type SpawnRunFn = (params: {
  runId: string;
  runtime: 'agy' | 'codex';
  workspacePath: string;
  permissionMode: TaskRunPermission;
  prompt: string;
  timeoutSec: number;
  outputFile: string;
}) => ChildProcess;

function rowToRun(r: Record<string, unknown>): TaskRunRecord {
  return {
    id: String(r.id),
    taskId: String(r.task_id),
    taskTitle: String(r.task_title),
    runtime: r.runtime as 'agy' | 'codex',
    workspacePath: String(r.workspace_path),
    permissionMode: (r.permission_mode as TaskRunPermission) ?? 'read-only',
    prompt: String(r.prompt),
    status: r.status as TaskRunStatus,
    pid: (r.pid as number | null) ?? null,
    exitCode: (r.exit_code as number | null) ?? null,
    outputSummary: String(r.output_summary ?? ''),
    logTail: String(r.log_tail ?? ''),
    notifyOnComplete: Number(r.notify_on_complete ?? 1) === 1,
    startedAt: String(r.started_at),
    finishedAt: (r.finished_at as string | null) ?? null,
    durationMs: (r.duration_ms as number | null) ?? null,
    createdAt: String(r.created_at),
  };
}

export function getPresetWorkspaces(
  homeDir = os.homedir(),
  cwd = process.cwd()
): Array<{ label: string; path: string }> {
  const customCfg = path.join(homeDir, '.agenthub-pro', 'workspaces.json');
  if (fs.existsSync(customCfg)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(customCfg, 'utf8')) as unknown;
      if (Array.isArray(parsed)) {
        const items = parsed.filter(
          (x): x is { label: string; path: string } =>
            Boolean(x && typeof x === 'object' && typeof (x as { label?: unknown }).label === 'string' && typeof (x as { path?: unknown }).path === 'string')
        );
        if (items.length > 0) return items;
      }
    } catch {
      // fall through to auto-discovery
    }
  }

  const seen = new Set<string>();
  const result: Array<{ label: string; path: string }> = [];
  const add = (label: string, dirPath: string) => {
    const resolved = path.resolve(dirPath);
    if (seen.has(resolved) || !fs.existsSync(resolved)) return;
    seen.add(resolved);
    result.push({ label, path: resolved });
  };

  add(path.basename(cwd) || 'Current Workspace', cwd);

  const scanParents = [
    path.join(homeDir, 'projects'),
    path.join(homeDir, 'workspace'),
    ...(process.env.AGENTHUB_WORKSPACE_ROOTS ?? '')
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter(Boolean),
  ];
  for (const parent of scanParents) {
    if (!fs.existsSync(parent)) continue;
    try {
      for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const full = path.join(parent, entry.name);
        if (fs.existsSync(path.join(full, '.git'))) {
          add(entry.name, full);
        }
        if (result.length >= 12) break;
      }
    } catch {
      // ignore unreadable directories
    }
  }

  add('Home Directory', homeDir);
  return result;
}

export const PRESET_WORKSPACES: Array<{ label: string; path: string }> = getPresetWorkspaces();

export class TaskRunnerService {
  private readonly activeChildren = new Map<string, ChildProcess>();
  private readonly spawner: SpawnRunFn;

  constructor(
    private readonly appDb: AppDatabase,
    private readonly taskService: TaskService,
    private readonly notifier: NotificationService,
    options: { spawner?: SpawnRunFn } = {}
  ) {
    this.spawner = options.spawner ?? ((p) => this.defaultSpawn(p));
    // Mark stale running entries from prior server crash as failed on startup
    this.appDb.db
      .prepare(
        `UPDATE task_runs
         SET status = 'failed', finished_at = ?, output_summary = CASE WHEN output_summary = '' THEN '服务重启，进程已中断' ELSE output_summary END
         WHERE status = 'running'`
      )
      .run(new Date().toISOString());
  }

  private defaultSpawn(params: {
    runId: string;
    runtime: 'agy' | 'codex';
    workspacePath: string;
    permissionMode: TaskRunPermission;
    prompt: string;
    timeoutSec: number;
    outputFile: string;
  }): ChildProcess {
    const homeDir = os.homedir();
    const nodeBinDir = path.dirname(process.execPath);
    const cwd = fs.existsSync(params.workspacePath) ? params.workspacePath : homeDir;
    const extraDirs =
      process.platform === 'win32'
        ? [
            nodeBinDir,
            process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'agy', 'bin') : '',
            process.env.LOCALAPPDATA
              ? path.join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin')
              : '',
            process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : '',
          ].filter(Boolean)
        : [
            nodeBinDir,
            path.join(homeDir, '.local', 'bin'),
            '/Applications/Orca.app/Contents/Resources/bin',
            '/opt/homebrew/bin',
            '/usr/local/bin',
            '/usr/bin',
            '/bin',
          ];
    const extraPath = extraDirs.join(path.delimiter);
    const env = {
      ...process.env,
      PATH: `${extraPath}${path.delimiter}${process.env.PATH ?? ''}`,
    };

    if (params.runtime === 'codex') {
      const cmd = resolveCodexCliPath(homeDir, env);
      const sandbox = params.permissionMode === 'workspace-write' ? 'workspace-write' : 'read-only';
      const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
      return spawn(
        cmd,
        [
          'exec',
          '-C',
          cwd,
          '-s',
          sandbox,
          '--skip-git-repo-check',
          '-o',
          params.outputFile,
          params.prompt,
        ],
        { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell: useShell, windowsHide: true }
      );
    }

    // Default: Antigravity (agy) non-interactive print mode
    const cmd = resolveAgyCliPath(homeDir, env);
    const agyMode = params.permissionMode === 'workspace-write' ? 'accept-edits' : 'plan';
    return spawn(
      cmd,
      [
        '--print',
        '--output-format',
        'text',
        '--mode',
        agyMode,
        '--add-dir',
        cwd,
        '--print-timeout',
        `${params.timeoutSec}s`,
        params.prompt,
      ],
      { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
  }

  listRuns(limit = 40, taskId?: string): TaskRunRecord[] {
    const rows = taskId
      ? (this.appDb.db
          .prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY created_at DESC LIMIT ?')
          .all(taskId, limit) as Array<Record<string, unknown>>)
      : (this.appDb.db
          .prepare('SELECT * FROM task_runs ORDER BY created_at DESC LIMIT ?')
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map(rowToRun);
  }

  getRun(runId: string): TaskRunRecord | null {
    const row = this.appDb.db.prepare('SELECT * FROM task_runs WHERE id = ?').get(runId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToRun(row) : null;
  }

  getRunningCount(): number {
    return this.activeChildren.size;
  }

  dispatch(input: DispatchTaskInput): TaskRunRecord {
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new Error('任务执行指令 Prompt 不能为空');
    }
    if (isL3Forbidden('dispatch_task', prompt)) {
      throw new Error(
        '触发 L3 安全红线拦截：严禁通过派发器执行生产发布、强推代码、删除主目录或写 .codex 内部库'
      );
    }

    const permissionMode: TaskRunPermission =
      input.permissionMode === 'workspace-write' ? 'workspace-write' : 'read-only';
    const workspacePath = input.workspacePath.trim() || os.homedir();
    const timeoutSec = Math.min(Math.max(input.timeoutSec ?? 600, 30), 3600);
    const notifyOnComplete = input.notifyOnComplete !== false;

    // Bind existing task or auto-create a tracked task
    let task = input.taskId ? this.taskService.getById(input.taskId) : null;
    if (!task) {
      task = this.taskService.create({
        title: (input.title?.trim() || prompt.slice(0, 64)).slice(0, 100),
        description: prompt,
        priority: input.priority ?? 'P1',
        status: 'Running',
        ownerAgent: input.runtime,
        workspacePath,
      });
    } else {
      task = this.taskService.update(
        task.id,
        {
          status: 'Running',
          ownerAgent: input.runtime,
          workspacePath,
        },
        { forceTransition: true }
      );
    }

    const runId = `run_${crypto.randomBytes(6).toString('hex')}`;
    const nowIso = new Date().toISOString();
    const startedMs = Date.now();
    const outDir = path.join(os.tmpdir(), 'agenthub-pro-runs');
    fs.mkdirSync(outDir, { recursive: true });
    const outputFile = path.join(outDir, `${runId}.out.txt`);

    this.appDb.db
      .prepare(
        `INSERT INTO task_runs (
          id, task_id, task_title, runtime, workspace_path, permission_mode, prompt,
          status, pid, exit_code, output_summary, log_tail, notify_on_complete,
          started_at, finished_at, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', NULL, NULL, '', '', ?, ?, NULL, NULL, ?)`
      )
      .run(
        runId,
        task.id,
        task.title,
        input.runtime,
        workspacePath,
        permissionMode,
        prompt,
        notifyOnComplete ? 1 : 0,
        nowIso,
        nowIso
      );

    this.taskService.addEvent(
      task.id,
      'progress',
      `看板已派发至 ${input.runtime.toUpperCase()} (${permissionMode}) 执行 · Run ${runId} · 工作区 ${workspacePath}`
    );

    let child: ChildProcess;
    try {
      child = this.spawner({
        runId,
        runtime: input.runtime,
        workspacePath,
        permissionMode,
        prompt,
        timeoutSec,
        outputFile,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.finishRun(runId, task.id, task.title, input.runtime, 'failed', 1, msg, msg, startedMs, notifyOnComplete);
      return this.getRun(runId)!;
    }

    this.activeChildren.set(runId, child);
    if (child.pid) {
      this.appDb.db.prepare('UPDATE task_runs SET pid = ? WHERE id = ?').run(child.pid, runId);
    }

    const initialRec = this.getRun(runId)!;
    this.notifier.emitEvent('task_run_update', initialRec);

    let logBuffer = '';
    let lastFlushMs = 0;

    const appendChunk = (chunk: Buffer | string) => {
      const text = chunk.toString();
      logBuffer = (logBuffer + text).slice(-6000);
      const now = Date.now();
      if (now - lastFlushMs >= 1500) {
        lastFlushMs = now;
        this.appDb.db
          .prepare('UPDATE task_runs SET log_tail = ? WHERE id = ?')
          .run(logBuffer, runId);
        const snap = this.getRun(runId);
        if (snap) this.notifier.emitEvent('task_run_update', snap);
      }
    };

    child.stdout?.on('data', appendChunk);
    child.stderr?.on('data', appendChunk);

    const timeoutHandle = setTimeout(() => {
      if (this.activeChildren.has(runId)) {
        logBuffer = `${logBuffer}\n[AgentHub_Pro] 达到超时上限 (${timeoutSec}s)，正在终止进程...`.slice(-6000);
        child.kill('SIGTERM');
      }
    }, timeoutSec * 1000);

    child.on('error', (err) => {
      clearTimeout(timeoutHandle);
      this.activeChildren.delete(runId);
      const msg = `进程启动失败: ${err.message}`;
      this.finishRun(
        runId,
        task!.id,
        task!.title,
        input.runtime,
        'failed',
        1,
        msg,
        `${logBuffer}\n${msg}`.slice(-6000),
        startedMs,
        notifyOnComplete
      );
    });

    child.on('close', (code) => {
      clearTimeout(timeoutHandle);
      const wasCancelled = this.getRun(runId)?.status === 'cancelled';
      this.activeChildren.delete(runId);
      if (wasCancelled) return;

      let summary = '';
      if (fs.existsSync(outputFile)) {
        try {
          summary = fs.readFileSync(outputFile, 'utf8').trim();
          fs.unlinkSync(outputFile);
        } catch {
          // ignore
        }
      }
      if (!summary) {
        summary = logBuffer.trim().slice(-1500);
      }
      const exitCode = typeof code === 'number' ? code : 1;
      const finalStatus: TaskRunStatus = exitCode === 0 ? 'completed' : 'failed';

      this.finishRun(
        runId,
        task!.id,
        task!.title,
        input.runtime,
        finalStatus,
        exitCode,
        summary || (finalStatus === 'completed' ? '执行完成（无标准输出）' : `进程异常退出 code=${exitCode}`),
        logBuffer.slice(-6000),
        startedMs,
        notifyOnComplete
      );
    });

    return initialRec;
  }

  private finishRun(
    runId: string,
    taskId: string,
    taskTitle: string,
    runtime: 'agy' | 'codex',
    status: TaskRunStatus,
    exitCode: number,
    outputSummary: string,
    logTail: string,
    startedMs: number,
    notifyOnComplete: boolean
  ): void {
    const finishedAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.now() - startedMs);

    this.appDb.db
      .prepare(
        `UPDATE task_runs
         SET status = ?, exit_code = ?, output_summary = ?, log_tail = ?, finished_at = ?, duration_ms = ?
         WHERE id = ?`
      )
      .run(status, exitCode, outputSummary.slice(0, 3000), logTail, finishedAt, durationMs, runId);

    const existingTask = this.taskService.getById(taskId);
    if (existingTask) {
      const nextTaskStatus = status === 'completed' ? 'Done' : 'NeedsHuman';
      this.taskService.update(taskId, { status: nextTaskStatus }, { forceTransition: true });
      this.taskService.addEvent(
        taskId,
        'progress',
        `${runtime.toUpperCase()} 执行${status === 'completed' ? '已完成' : `失败 (exit=${exitCode})`} · 耗时 ${Math.round(durationMs / 1000)}s\n${outputSummary.slice(0, 260)}`
      );
    }

    const updated = this.getRun(runId);
    if (updated) {
      this.notifier.emitEvent('task_run_update', updated);
      this.notifier.emitEvent('task_updated', { id: taskId });
    }

    if (notifyOnComplete) {
      void this.notifier.notify({
        dedupKey: `task_run_done:${runId}`,
        priority: status === 'completed' ? 'P2' : 'P1',
        title: `Agent 执行${status === 'completed' ? '完成' : '失败'}：${taskTitle}`,
        body: `**执行引擎**：${runtime.toUpperCase()} · **耗时**：${Math.round(durationMs / 1000)}s\n**结果摘要**：\n${outputSummary.slice(0, 600)}`,
        cardFields: [
          { label: '执行状态', value: status },
          { label: 'Run ID', value: runId },
        ],
        force: true,
      });
    }
  }

  cancelRun(runId: string): TaskRunRecord {
    const existing = this.getRun(runId);
    if (!existing) throw new Error(`Run not found: ${runId}`);
    const nowIso = new Date().toISOString();
    const durationMs = Math.max(0, Date.now() - new Date(existing.startedAt).getTime());

    this.appDb.db
      .prepare(
        `UPDATE task_runs
         SET status = 'cancelled', finished_at = ?, duration_ms = ?, output_summary = '已由用户手动终止执行'
         WHERE id = ?`
      )
      .run(nowIso, durationMs, runId);

    const child = this.activeChildren.get(runId);
    if (child) {
      child.kill('SIGTERM');
      setTimeout(() => {
        if (this.activeChildren.has(runId)) {
          child.kill('SIGKILL');
          this.activeChildren.delete(runId);
        }
      }, 3000);
    }

    const task = this.taskService.getById(existing.taskId);
    if (task && task.status === 'Running') {
      this.taskService.update(task.id, { status: 'Queued' }, { forceTransition: true });
      this.taskService.addEvent(task.id, 'human_note', `已手动终止运行 ${runId}`);
    }

    const updated = this.getRun(runId)!;
    this.notifier.emitEvent('task_run_update', updated);
    return updated;
  }
}
