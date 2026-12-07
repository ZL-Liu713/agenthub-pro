import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ALLOWED_TASK_TRANSITIONS,
  type HealLevel,
  type RuntimeKind,
  type TaskCategory,
  type TaskEvent,
  type TaskPriority,
  type TaskRecord,
  type TaskStatus,
} from '@agenthub/shared';
import type { AppDatabase } from '../db/database.js';
import { openReadOnlySqlite } from '../db/database.js';

export interface CreateTaskInput {
  title: string;
  description?: string;
  priority?: TaskPriority;
  status?: TaskStatus;
  category?: TaskCategory;
  source?: TaskRecord['source'];
  sourceKey?: string | null;
  ownerAgent?: RuntimeKind | null;
  linkedSessionId?: string | null;
  workspacePath?: string | null;
  acceptanceCriteria?: string;
  slaTimeoutMin?: number;
  deadlineAt?: string | null;
  remindEnabled?: boolean;
  remindAt?: string | null;
  remindIntervalMin?: number;
  autoHealLevel?: Exclude<HealLevel, 'L3'>;
  escalationPolicy?: TaskRecord['escalationPolicy'];
  externalLinks?: string[];
}

export interface UpdateTaskInput {
  title?: string;
  description?: string;
  priority?: TaskPriority;
  status?: TaskStatus;
  category?: TaskCategory;
  ownerAgent?: RuntimeKind | null;
  linkedSessionId?: string | null;
  workspacePath?: string | null;
  acceptanceCriteria?: string;
  slaTimeoutMin?: number;
  deadlineAt?: string | null;
  remindEnabled?: boolean;
  remindAt?: string | null;
  remindIntervalMin?: number;
  autoHealLevel?: Exclude<HealLevel, 'L3'>;
  escalationPolicy?: TaskRecord['escalationPolicy'];
  externalLinks?: string[];
  colleagueDraft?: string | null;
  note?: string;
}

function rowToTask(row: Record<string, unknown>): TaskRecord {
  return {
    id: String(row.id),
    title: String(row.title),
    description: String(row.description ?? ''),
    priority: row.priority as TaskPriority,
    status: row.status as TaskStatus,
    category: row.category as TaskCategory,
    source: row.source as TaskRecord['source'],
    sourceKey: (row.source_key as string | null) ?? null,
    ownerAgent: (row.owner_agent as RuntimeKind | null) ?? null,
    linkedSessionId: (row.linked_session_id as string | null) ?? null,
    workspacePath: (row.workspace_path as string | null) ?? null,
    acceptanceCriteria: String(row.acceptance_criteria ?? ''),
    slaTimeoutMin: Number(row.sla_timeout_min ?? 60),
    deadlineAt: (row.deadline_at as string | null) ?? null,
    remindEnabled: Number(row.remind_enabled ?? 0) === 1,
    remindAt: (row.remind_at as string | null) ?? null,
    remindIntervalMin: Number(row.remind_interval_min ?? 0),
    autoHealLevel: (row.auto_heal_level as Exclude<HealLevel, 'L3'>) ?? 'L1',
    escalationPolicy: (row.escalation_policy as TaskRecord['escalationPolicy']) ?? 'auto',
    externalLinks: JSON.parse(String(row.external_links_json || '[]')) as string[],
    colleagueDraft: (row.colleague_draft as string | null) ?? null,
    lastProgressAt: String(row.last_progress_at),
    lastCheckedAt: (row.last_checked_at as string | null) ?? null,
    lastEscalatedAt: (row.last_escalated_at as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function inferCategory(text: string): TaskCategory {
  if (/论文|research|paper|VLM|实验|arXiv|科研/i.test(text)) return '学术科研';
  if (/分析|财报|benchmark|eval|调研/i.test(text)) return '研究分析';
  if (/告警|回滚|冷启动|上线|线上|deploy|incident|AB/i.test(text)) return '线上运维';
  if (/AgentHub|skill|效率|监控|雷达/i.test(text)) return '个人效率';
  return '工作开发';
}

export class TaskService {
  constructor(
    private readonly appDb: AppDatabase,
    private readonly homeDir = os.homedir()
  ) {}

  list(filters: {
    status?: TaskStatus;
    priority?: TaskPriority;
    category?: TaskCategory;
    q?: string;
  } = {}): TaskRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filters.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }
    if (filters.priority) {
      clauses.push('priority = ?');
      params.push(filters.priority);
    }
    if (filters.category) {
      clauses.push('category = ?');
      params.push(filters.category);
    }
    if (filters.q && filters.q.trim()) {
      clauses.push('(title LIKE ? OR description LIKE ?)');
      const like = `%${filters.q.trim()}%`;
      params.push(like, like);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.appDb.db
      .prepare(
        `SELECT * FROM tasks ${where}
         ORDER BY
           CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END ASC,
           updated_at DESC`
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(rowToTask);
  }

  getById(id: string): TaskRecord | null {
    const row = this.appDb.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToTask(row) : null;
  }

  getEvents(taskId: string, limit = 40): TaskEvent[] {
    const rows = this.appDb.db
      .prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY id DESC LIMIT ?')
      .all(taskId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      taskId: String(r.task_id),
      eventType: r.event_type as TaskEvent['eventType'],
      message: String(r.message),
      meta: JSON.parse(String(r.meta_json || '{}')) as Record<string, unknown>,
      createdAt: String(r.created_at),
    }));
  }

  addEvent(
    taskId: string,
    eventType: TaskEvent['eventType'],
    message: string,
    meta: Record<string, unknown> = {}
  ): void {
    this.appDb.db
      .prepare(
        'INSERT INTO task_events (task_id, event_type, message, meta_json, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(taskId, eventType, message, JSON.stringify(meta), new Date().toISOString());
  }

  create(input: CreateTaskInput): TaskRecord {
    const now = new Date().toISOString();
    const settings = this.appDb.getSettings();
    const id = `task_${crypto.randomBytes(6).toString('hex')}`;
    const priority = input.priority ?? 'P1';
    const status = input.status ?? 'Backlog';
    const category = input.category ?? inferCategory(`${input.title} ${input.description ?? ''}`);
    const slaTimeoutMin = input.slaTimeoutMin ?? settings.defaultSlaTimeoutMin;
    const remindAt = input.remindAt ?? null;
    const remindEnabled =
      input.remindEnabled !== undefined ? input.remindEnabled : Boolean(remindAt);
    const remindIntervalMin = Math.max(0, input.remindIntervalMin ?? 0);

    this.appDb.db
      .prepare(
        `INSERT INTO tasks (
          id, title, description, priority, status, category, source, source_key,
          owner_agent, linked_session_id, workspace_path, acceptance_criteria,
          sla_timeout_min, deadline_at, remind_enabled, remind_at, remind_interval_min,
          auto_heal_level, escalation_policy,
          external_links_json, colleague_draft, last_progress_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.title.trim(),
        input.description?.trim() ?? '',
        priority,
        status,
        category,
        input.source ?? 'manual',
        input.sourceKey ?? null,
        input.ownerAgent ?? null,
        input.linkedSessionId ?? null,
        input.workspacePath ?? null,
        input.acceptanceCriteria?.trim() ?? '',
        slaTimeoutMin,
        input.deadlineAt ?? null,
        remindEnabled ? 1 : 0,
        remindAt,
        remindIntervalMin,
        input.autoHealLevel ?? 'L1',
        input.escalationPolicy ?? 'auto',
        JSON.stringify(input.externalLinks ?? []),
        null,
        now,
        now,
        now
      );

    this.addEvent(id, 'created', `创建待办 [${priority}] ${input.title.trim()}`, {
      source: input.source ?? 'manual',
    });

    if (input.linkedSessionId) {
      this.appDb.db
        .prepare('UPDATE sessions SET linked_task_id = ? WHERE id = ?')
        .run(id, input.linkedSessionId);
    }

    return this.getById(id)!;
  }

  update(id: string, patch: UpdateTaskInput, options: { forceTransition?: boolean } = {}): TaskRecord {
    const existing = this.getById(id);
    if (!existing) {
      throw new Error(`Task not found: ${id}`);
    }

    const nextStatus = patch.status ?? existing.status;
    if (
      patch.status &&
      patch.status !== existing.status &&
      !options.forceTransition &&
      !ALLOWED_TASK_TRANSITIONS[existing.status]?.includes(patch.status)
    ) {
      throw new Error(`Invalid task transition: ${existing.status} -> ${patch.status}`);
    }

    const now = new Date().toISOString();
    const isProgressUpdate =
      (patch.status && ['Running', 'Done'].includes(patch.status) && patch.status !== existing.status) ||
      Boolean(patch.note);

    const nextRemindAt = patch.remindAt !== undefined ? patch.remindAt : existing.remindAt;
    const nextRemindEnabled =
      patch.remindEnabled !== undefined
        ? patch.remindEnabled
        : patch.remindAt !== undefined
          ? Boolean(patch.remindAt)
          : existing.remindEnabled;
    const nextRemindIntervalMin =
      patch.remindIntervalMin !== undefined
        ? Math.max(0, patch.remindIntervalMin)
        : existing.remindIntervalMin;

    this.appDb.db
      .prepare(
        `UPDATE tasks SET
          title = ?, description = ?, priority = ?, status = ?, category = ?,
          owner_agent = ?, linked_session_id = ?, workspace_path = ?,
          acceptance_criteria = ?, sla_timeout_min = ?, deadline_at = ?,
          remind_enabled = ?, remind_at = ?, remind_interval_min = ?,
          auto_heal_level = ?, escalation_policy = ?, external_links_json = ?,
          colleague_draft = ?, last_progress_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.title !== undefined ? patch.title.trim() : existing.title,
        patch.description !== undefined ? patch.description.trim() : existing.description,
        patch.priority ?? existing.priority,
        nextStatus,
        patch.category ?? existing.category,
        patch.ownerAgent !== undefined ? patch.ownerAgent : existing.ownerAgent,
        patch.linkedSessionId !== undefined ? patch.linkedSessionId : existing.linkedSessionId,
        patch.workspacePath !== undefined ? patch.workspacePath : existing.workspacePath,
        patch.acceptanceCriteria !== undefined
          ? patch.acceptanceCriteria.trim()
          : existing.acceptanceCriteria,
        patch.slaTimeoutMin ?? existing.slaTimeoutMin,
        patch.deadlineAt !== undefined ? patch.deadlineAt : existing.deadlineAt,
        nextRemindEnabled ? 1 : 0,
        nextRemindEnabled ? nextRemindAt : null,
        nextRemindIntervalMin,
        patch.autoHealLevel ?? existing.autoHealLevel,
        patch.escalationPolicy ?? existing.escalationPolicy,
        JSON.stringify(patch.externalLinks ?? existing.externalLinks),
        patch.colleagueDraft !== undefined ? patch.colleagueDraft : existing.colleagueDraft,
        isProgressUpdate ? now : existing.lastProgressAt,
        now,
        id
      );

    if (patch.linkedSessionId && patch.linkedSessionId !== existing.linkedSessionId) {
      this.appDb.db
        .prepare('UPDATE sessions SET linked_task_id = ? WHERE id = ?')
        .run(id, patch.linkedSessionId);
    }

    if (patch.status && patch.status !== existing.status) {
      this.addEvent(id, 'status_changed', `状态变更: ${existing.status} → ${patch.status}`, {
        from: existing.status,
        to: patch.status,
      });
    }
    if (patch.note) {
      this.addEvent(id, 'human_note', patch.note);
    }
    if (patch.remindAt !== undefined || patch.remindEnabled !== undefined) {
      const msg =
        nextRemindEnabled && nextRemindAt
          ? `手动设定提醒时间：${new Date(nextRemindAt).toLocaleString('zh-CN', { hour12: false })}${nextRemindIntervalMin > 0 ? `（每 ${nextRemindIntervalMin} 分钟重复）` : '（仅提醒一次）'}`
          : '已关闭该任务的飞书机器人定时催办提醒';
      this.addEvent(id, 'human_note', msg);
    }

    return this.getById(id)!;
  }

  delete(id: string): boolean {
    const res = this.appDb.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  upsertFromCloud(incoming: {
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
  }): boolean {
    const existing = this.getById(incoming.externalId);
    if (incoming.isDeleted) {
      if (existing && incoming.clientUpdatedAt > existing.updatedAt) {
        this.delete(incoming.externalId);
        return true;
      }
      return false;
    }

    if (!existing) {
      const now = incoming.clientUpdatedAt || new Date().toISOString();
      this.appDb.db
        .prepare(
          `INSERT INTO tasks (
            id, title, description, priority, status, category, source, source_key,
            owner_agent, linked_session_id, workspace_path, acceptance_criteria,
            sla_timeout_min, deadline_at, remind_enabled, remind_at, remind_interval_min,
            auto_heal_level, escalation_policy, external_links_json, colleague_draft,
            last_progress_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, '', 60, NULL, ?, ?, ?, 'L1', ?, ?, NULL, ?, ?, ?)`
        )
        .run(
          incoming.externalId,
          incoming.title,
          incoming.description,
          incoming.priority,
          incoming.status,
          incoming.category,
          incoming.source === 'workstreams' ||
            incoming.source === 'codex_goal' ||
            incoming.source === 'radar'
            ? incoming.source
            : 'manual',
          incoming.ownerAgent,
          incoming.linkedSessionId,
          incoming.remindEnabled ? 1 : 0,
          incoming.remindEnabled ? incoming.remindAt : null,
          incoming.remindEnabled ? Math.max(0, incoming.remindIntervalMin) : 0,
          incoming.escalationPolicy,
          JSON.stringify(incoming.externalLinks ?? []),
          incoming.lastProgressAt || now,
          now,
          now
        );
      this.addEvent(incoming.externalId, 'created', `从云端控制台同步新建待办：${incoming.title}`);
      return true;
    }

    if (incoming.clientUpdatedAt > existing.updatedAt) {
      this.appDb.db
        .prepare(
          `UPDATE tasks SET
            title = ?, description = ?, priority = ?, status = ?, category = ?,
            owner_agent = ?, remind_enabled = ?, remind_at = ?, remind_interval_min = ?,
            escalation_policy = ?, external_links_json = ?, last_progress_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          incoming.title,
          incoming.description,
          incoming.priority,
          incoming.status,
          incoming.category,
          incoming.ownerAgent,
          incoming.remindEnabled ? 1 : 0,
          incoming.remindEnabled ? incoming.remindAt : null,
          incoming.remindEnabled ? Math.max(0, incoming.remindIntervalMin) : 0,
          incoming.escalationPolicy,
          JSON.stringify(incoming.externalLinks ?? []),
          incoming.lastProgressAt || existing.lastProgressAt,
          incoming.clientUpdatedAt,
          incoming.externalId
        );
      this.addEvent(
        incoming.externalId,
        'human_note',
        incoming.remindEnabled && incoming.remindAt
          ? `从云端控制台同步更新提醒时间：${new Date(incoming.remindAt).toLocaleString('zh-CN', { hour12: false })}`
          : '从云端控制台同步更新待办配置'
      );
      return true;
    }

    return false;
  }

  markChecked(id: string): void {
    this.appDb.db
      .prepare('UPDATE tasks SET last_checked_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
  }

  markEscalated(id: string): void {
    this.appDb.db
      .prepare('UPDATE tasks SET last_escalated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
  }

  advanceOrFinishReminder(id: string, nowMs = Date.now()): { nextRemindAt: string | null } {
    const task = this.getById(id);
    if (!task) return { nextRemindAt: null };
    const nowIso = new Date(nowMs).toISOString();
    if (task.remindIntervalMin > 0) {
      const nextRemindAt = new Date(nowMs + task.remindIntervalMin * 60_000).toISOString();
      this.appDb.db
        .prepare(
          'UPDATE tasks SET remind_at = ?, last_escalated_at = ?, updated_at = ? WHERE id = ?'
        )
        .run(nextRemindAt, nowIso, nowIso, id);
      return { nextRemindAt };
    }
    this.appDb.db
      .prepare(
        'UPDATE tasks SET remind_enabled = 0, remind_at = NULL, last_escalated_at = ?, updated_at = ? WHERE id = ?'
      )
      .run(nowIso, nowIso, id);
    return { nextRemindAt: null };
  }

  generateColleagueDraft(id: string, colleagueName = '相关同学'): TaskRecord {
    const task = this.getById(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    const linksText =
      task.externalLinks.length > 0 ? `\n相关链接：${task.externalLinks.join(' , ')}` : '';
    const deadlineText = task.deadlineAt ? `\n期望节点：${task.deadlineAt}` : '';
    const draft = `Hi ${colleagueName}，同步跟进一下【${task.title}】（优先级 ${task.priority}）：\n当前阻塞/待确认事项：${task.description || '请协助推进当前节点'}${deadlineText}${linksText}\n方便看下目前进展和预计完成时间吗？辛苦！`;
    const updated = this.update(id, { colleagueDraft: draft });
    this.addEvent(
      id,
      'escalation',
      '已生成催同事草稿（按安全策略仅生成草稿，绝不自动对外发送）',
      { colleagueName }
    );
    return updated;
  }

  syncExternalSources(): { workstreamsImported: number; codexGoalsImported: number; totalSynced: number } {
    const workstreamsImported = this.syncFromWorkstreamsMarkdown();
    const codexGoalsImported = this.syncFromCodexGoals();
    return {
      workstreamsImported,
      codexGoalsImported,
      totalSynced: workstreamsImported + codexGoalsImported,
    };
  }

  private syncFromWorkstreamsMarkdown(): number {
    const envPath = process.env.AGENTHUB_WORKSTREAMS_FILE?.trim();
    const indexPath = envPath
      ? path.resolve(envPath)
      : path.join(this.homeDir, '.agenthub-pro', 'workstreams.md');
    if (!fs.existsSync(indexPath)) return 0;

    let count = 0;
    try {
      const content = fs.readFileSync(indexPath, 'utf8');
      // Parse markdown table rows under "## 3. 当前优先关注事项"
      const sectionIdx = content.indexOf('当前优先关注事项');
      if (sectionIdx === -1) return 0;
      const section = content.slice(sectionIdx);
      const lines = section.split('\n');
      for (const line of lines) {
        const m = line.match(/^\|\s*\*\*(P[0-3])\*\*\s*\|\s*\*\*(.+?)\*\*\s*\|\s*(.+?)\s*\|/);
        if (!m) continue;
        const priority = m[1] as TaskPriority;
        const title = m[2].trim();
        const nextStep = m[3].trim();
        const sourceKey = `workstreams:${crypto.createHash('sha1').update(title).digest('hex').slice(0, 12)}`;

        const existing = this.appDb.db
          .prepare('SELECT id FROM tasks WHERE source_key = ?')
          .get(sourceKey) as { id: string } | undefined;

        if (!existing) {
          this.create({
            title,
            description: nextStep,
            priority,
            status: priority === 'P0' ? 'Queued' : 'Backlog',
            category: inferCategory(`${title} ${nextStep}`),
            source: 'workstreams',
            sourceKey,
            ownerAgent: 'agy',
            slaTimeoutMin: priority === 'P0' ? 120 : 360,
            autoHealLevel: 'L1',
            escalationPolicy: 'auto',
          });
          count += 1;
        }
      }
    } catch {
      // ignore parse errors
    }
    return count;
  }

  private syncFromCodexGoals(): number {
    const goalsPath = path.join(this.homeDir, '.codex', 'goals_1.sqlite');
    const ro = openReadOnlySqlite(goalsPath);
    if (!ro) return 0;

    let count = 0;
    try {
      const rows = ro
        .prepare(
          `SELECT thread_id, goal_id, objective, status, tokens_used, time_used_seconds, updated_at_ms
           FROM thread_goals
           ORDER BY updated_at_ms DESC
           LIMIT 50`
        )
        .all() as Array<Record<string, unknown>>;

      const statusMap: Record<string, TaskStatus> = {
        active: 'Running',
        paused: 'Queued',
        blocked: 'Blocked',
        usage_limited: 'Blocked',
        budget_limited: 'Blocked',
        complete: 'Done',
      };

      for (const r of rows) {
        const goalId = String(r.goal_id);
        const threadId = String(r.thread_id);
        const objective = String(r.objective || goalId).trim();
        const mappedStatus = statusMap[String(r.status)] ?? 'Backlog';
        const sourceKey = `codex_goal:${goalId}`;

        const existing = this.appDb.db
          .prepare('SELECT id, status FROM tasks WHERE source_key = ?')
          .get(sourceKey) as { id: string; status: TaskStatus } | undefined;

        if (!existing) {
          this.create({
            title: objective.slice(0, 100),
            description: `来自 Codex Goal (${String(r.status)}) · Thread ${threadId}\n${objective}`,
            priority: mappedStatus === 'Blocked' ? 'P0' : 'P1',
            status: mappedStatus,
            category: inferCategory(objective),
            source: 'codex_goal',
            sourceKey,
            ownerAgent: 'codex',
            linkedSessionId: `codex:${threadId}`,
            slaTimeoutMin: 180,
            autoHealLevel: 'L0',
          });
          count += 1;
        }
      }
    } catch {
      // ignore
    } finally {
      ro.close();
    }
    return count;
  }
}
