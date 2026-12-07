import React, { useEffect, useState } from 'react';
import {
  Plus,
  RefreshCw,
  BellRing,
  BellOff,
  Clock,
  Copy,
  Check,
  Trash2,
  Columns3,
  List,
  Rocket,
} from 'lucide-react';
import type {
  AgentSession,
  RuntimeKind,
  TaskCategory,
  TaskEvent,
  TaskPriority,
  TaskRecord,
  TaskRunPermission,
  TaskStatus,
} from '@agenthub/shared';
import { api, formatRelativeTime } from '../api/client';
import { Badge } from '../components/UiParts';

function toLocalDatetimeInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatRemindBadge(task: TaskRecord): string {
  if (!task.remindEnabled || !task.remindAt) return '未设提醒';
  const d = new Date(task.remindAt);
  if (Number.isNaN(d.getTime())) return '未设提醒';
  const pad = (n: number) => String(n).padStart(2, '0');
  const timeStr = `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (task.remindIntervalMin > 0) {
    const unit =
      task.remindIntervalMin >= 1440
        ? `每${Math.round(task.remindIntervalMin / 1440)}天`
        : task.remindIntervalMin >= 60
          ? `每${Math.round(task.remindIntervalMin / 60)}h`
          : `每${task.remindIntervalMin}m`;
    return `${timeStr} · ${unit}`;
  }
  return `${timeStr} (单次)`;
}

function presetTomorrowAt(hour: number, minute = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(hour, minute, 0, 0);
  return toLocalDatetimeInput(d.toISOString());
}

function presetInMinutes(min: number): string {
  return toLocalDatetimeInput(new Date(Date.now() + min * 60_000).toISOString());
}

const COLUMNS: Array<{ key: string; title: string; statuses: TaskStatus[] }> = [
  { key: 'todo', title: '待办池 / 排队', statuses: ['Backlog', 'Queued'] },
  { key: 'running', title: 'Agent 执行中', statuses: ['Running'] },
  { key: 'alert', title: '卡住 / 阻塞', statuses: ['Stalled', 'Blocked'] },
  { key: 'human', title: '待我介入', statuses: ['NeedsHuman'] },
  { key: 'done', title: '已完成', statuses: ['Done'] },
];

export function TasksPage({ refreshSignal }: { refreshSignal: number }) {
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [workspaces, setWorkspaces] = useState<Array<{ label: string; path: string }>>([]);
  const [viewMode, setViewMode] = useState<'board' | 'list'>('board');
  const [selectedTask, setSelectedTask] = useState<TaskRecord | null>(null);
  const [taskEvents, setTaskEvents] = useState<TaskEvent[]>([]);
  const [showCreate, setShowCreate] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const [copiedDraft, setCopiedDraft] = useState(false);

  // Create form
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState<TaskPriority>('P1');
  const [category, setCategory] = useState<TaskCategory>('工作开发');
  const [ownerAgent, setOwnerAgent] = useState<RuntimeKind>('agy');
  const [createRemindAt, setCreateRemindAt] = useState('');
  const [createRemindInterval, setCreateRemindInterval] = useState(0);
  const [escalationPolicy, setEscalationPolicy] =
    useState<TaskRecord['escalationPolicy']>('auto');

  // Reminder editor
  const [editRemindAt, setEditRemindAt] = useState('');
  const [editRemindInterval, setEditRemindInterval] = useState(0);
  const [remindSavedMsg, setRemindSavedMsg] = useState<string | null>(null);

  // Dispatch existing task controls
  const [dispatchRuntime, setDispatchRuntime] = useState<'agy' | 'codex'>('agy');
  const [dispatchWorkspace, setDispatchWorkspace] = useState('');
  const [dispatchPerm, setDispatchPerm] = useState<TaskRunPermission>('read-only');
  const [dispatchMsg, setDispatchMsg] = useState<string | null>(null);

  const load = async () => {
    const [tRes, sRes, wRes] = await Promise.all([
      api.getTasks(),
      api.getSessions(),
      api.getWorkspaces(),
    ]);
    setTasks(tRes.items);
    setSessions(sRes.items);
    setWorkspaces(wRes.items);
    if (!dispatchWorkspace && wRes.items[0]) {
      setDispatchWorkspace(wRes.items[0].path);
    }
    if (selectedTask) {
      const fresh = tRes.items.find((i) => i.id === selectedTask.id);
      if (fresh) {
        setSelectedTask(fresh);
        const det = await api.getTaskDetail(fresh.id);
        setTaskEvents(det.events);
      }
    }
  };

  useEffect(() => {
    void load();
  }, [refreshSignal]);

  const openTask = async (task: TaskRecord) => {
    setSelectedTask(task);
    setEditRemindAt(toLocalDatetimeInput(task.remindAt));
    setEditRemindInterval(task.remindIntervalMin ?? 0);
    setDispatchRuntime(task.ownerAgent === 'codex' ? 'codex' : 'agy');
    if (task.workspacePath) setDispatchWorkspace(task.workspacePath);
    setRemindSavedMsg(null);
    setDispatchMsg(null);
    const det = await api.getTaskDetail(task.id);
    setTaskEvents(det.events);
  };

  const handleSaveReminder = async (enable: boolean) => {
    if (!selectedTask) return;
    if (enable && !editRemindAt) {
      setRemindSavedMsg('请先选择提醒日期和时间');
      return;
    }
    const iso = enable ? new Date(editRemindAt).toISOString() : null;
    await api.updateTask(selectedTask.id, {
      remindEnabled: enable,
      remindAt: iso,
      remindIntervalMin: enable ? editRemindInterval : 0,
    });
    if (!enable) setEditRemindAt('');
    setRemindSavedMsg(enable ? '已保存手动提醒时间' : '已关闭该任务的定时催办');
    await load();
    setTimeout(() => setRemindSavedMsg(null), 3500);
  };

  const handleDispatchSelected = async () => {
    if (!selectedTask) return;
    try {
      const run = await api.dispatchTask({
        taskId: selectedTask.id,
        title: selectedTask.title,
        runtime: dispatchRuntime,
        workspacePath: dispatchWorkspace,
        permissionMode: dispatchPerm,
        prompt: `${selectedTask.title}\n${selectedTask.description || ''}`.trim(),
        notifyOnComplete: true,
      });
      setDispatchMsg(`已派发至 ${run.runtime.toUpperCase()} 执行 (Run ${run.id})`);
      await load();
    } catch (err) {
      setDispatchMsg(err instanceof Error ? err.message : '派发失败');
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    await api.createTask({
      title,
      description,
      priority,
      category,
      ownerAgent,
      remindEnabled: Boolean(createRemindAt),
      remindAt: createRemindAt ? new Date(createRemindAt).toISOString() : null,
      remindIntervalMin: createRemindAt ? createRemindInterval : 0,
      escalationPolicy,
      status: 'Queued',
    });
    setTitle('');
    setDescription('');
    setCreateRemindAt('');
    setCreateRemindInterval(0);
    setShowCreate(false);
    await load();
  };

  const handleSync = async () => {
    const res = await api.syncTasks();
    setSyncMsg(
      `已同步：个人记忆新增 ${res.workstreamsImported} 条，Codex Goals 新增 ${res.codexGoalsImported} 条`
    );
    await load();
    setTimeout(() => setSyncMsg(null), 5000);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowCreate(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-500 to-indigo-500 px-3.5 py-2 text-xs font-semibold text-white hover:from-cyan-400 hover:to-indigo-400"
          >
            <Plus className="h-4 w-4" /> 新建待办
          </button>
          <button
            onClick={() => void handleSync()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900/80 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            <RefreshCw className="h-3.5 w-3.5" /> 同步长期记忆 & Codex Goals
          </button>
          {syncMsg && <span className="text-xs font-medium text-emerald-300">{syncMsg}</span>}
        </div>
        <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900/90 p-0.5">
          <button
            onClick={() => setViewMode('board')}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium ${viewMode === 'board' ? 'bg-cyan-500/20 text-cyan-200' : 'text-slate-400'}`}
          >
            <Columns3 className="h-3.5 w-3.5" /> 看板
          </button>
          <button
            onClick={() => setViewMode('list')}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium ${viewMode === 'list' ? 'bg-cyan-500/20 text-cyan-200' : 'text-slate-400'}`}
          >
            <List className="h-3.5 w-3.5" /> 清单
          </button>
        </div>
      </div>

      {showCreate && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="glass-panel rounded-xl border-cyan-500/35 p-5"
        >
          <h3 className="text-sm font-semibold text-white">创建受监控待办事项</h3>
          <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
            <input
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="待办标题（例：核对昨日服务异常日志）"
              className="rounded-lg border border-slate-700 bg-slate-950/90 px-3 py-2 text-xs text-slate-100 md:col-span-2"
            />
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="详细描述 / 下一步 / 验收标准"
              rows={2}
              className="rounded-lg border border-slate-700 bg-slate-950/90 px-3 py-2 text-xs text-slate-100 md:col-span-2"
            />
            <select
              value={priority}
              onChange={(e) => setPriority(e.target.value as TaskPriority)}
              className="rounded-lg border border-slate-700 bg-slate-950/90 px-3 py-2 text-xs text-slate-100"
            >
              <option value="P0">P0 紧急核心</option>
              <option value="P1">P1 重要优先</option>
              <option value="P2">P2 常规推进</option>
              <option value="P3">P3 低优备忘</option>
            </select>
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value as TaskCategory)}
              className="rounded-lg border border-slate-700 bg-slate-950/90 px-3 py-2 text-xs text-slate-100"
            >
              <option value="工作开发">工作开发</option>
              <option value="线上运维">线上运维</option>
              <option value="学术科研">学术科研</option>
              <option value="研究分析">研究分析</option>
              <option value="个人效率">个人效率</option>
            </select>
            <select
              value={ownerAgent}
              onChange={(e) => setOwnerAgent(e.target.value as RuntimeKind)}
              className="rounded-lg border border-slate-700 bg-slate-950/90 px-3 py-2 text-xs text-slate-100"
            >
              <option value="agy">责任 Agent：Antigravity (AGY)</option>
              <option value="codex">责任 Agent：Codex</option>
              <option value="orca">责任 Agent：Orca</option>
              <option value="botmux">责任 Agent：Botmux</option>
            </select>
            <input
              type="datetime-local"
              value={createRemindAt}
              onChange={(e) => setCreateRemindAt(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950/90 px-3 py-2 text-xs text-slate-100"
            />
            <select
              value={createRemindInterval}
              onChange={(e) => setCreateRemindInterval(Number(e.target.value))}
              className="rounded-lg border border-slate-700 bg-slate-950/90 px-3 py-2 text-xs text-slate-100"
            >
              <option value={0}>提醒节奏：仅提醒一次</option>
              <option value={60}>每 1 小时重复</option>
              <option value={120}>每 2 小时重复</option>
              <option value={240}>每 4 小时重复</option>
              <option value={1440}>每天重复一次</option>
            </select>
            <select
              value={escalationPolicy}
              onChange={(e) =>
                setEscalationPolicy(e.target.value as TaskRecord['escalationPolicy'])
              }
              className="rounded-lg border border-slate-700 bg-slate-950/90 px-3 py-2 text-xs text-slate-100"
            >
              <option value="auto">到点飞书机器人提醒本人</option>
              <option value="human_only">仅提醒本人</option>
              <option value="draft_for_colleague">催同事仅生成草稿</option>
            </select>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300"
            >
              取消
            </button>
            <button
              type="submit"
              className="rounded-lg bg-cyan-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-cyan-500"
            >
              创建待办
            </button>
          </div>
        </form>
      )}

      {viewMode === 'board' ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-5">
          {COLUMNS.map((col) => {
            const colItems = tasks.filter((t) => col.statuses.includes(t.status));
            return (
              <div
                key={col.key}
                className="flex flex-col rounded-xl border border-slate-800/80 bg-slate-950/50 p-3"
              >
                <div className="mb-2.5 flex items-center justify-between px-1">
                  <span className="text-xs font-semibold text-slate-300">{col.title}</span>
                  <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-cyan-300">
                    {colItems.length}
                  </span>
                </div>
                <div className="space-y-2.5">
                  {colItems.map((t) => (
                    <button
                      key={t.id}
                      onClick={() => void openTask(t)}
                      className={`w-full rounded-lg border bg-slate-900/85 p-3 text-left transition hover:border-cyan-500/50 ${
                        selectedTask?.id === t.id
                          ? 'border-cyan-400 ring-1 ring-cyan-400/50'
                          : 'border-slate-800'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <Badge value={t.priority} />
                        <span
                          className={`inline-flex items-center gap-1 text-[10px] font-medium ${
                            t.remindEnabled && t.remindAt ? 'text-cyan-300' : 'text-slate-500'
                          }`}
                        >
                          {t.remindEnabled && t.remindAt ? (
                            <Clock className="h-3 w-3" />
                          ) : (
                            <BellOff className="h-3 w-3" />
                          )}
                          {formatRemindBadge(t)}
                        </span>
                      </div>
                      <div className="mt-1.5 text-xs font-semibold text-slate-100">{t.title}</div>
                      <p className="mt-1 line-clamp-2 text-[11px] text-slate-400">
                        {t.description || '暂无描述'}
                      </p>
                      <div className="mt-2 flex items-center justify-between text-[10px] text-slate-500">
                        <span>{t.category}</span>
                        <span>{formatRelativeTime(t.lastProgressAt)}</span>
                      </div>
                    </button>
                  ))}
                  {colItems.length === 0 && (
                    <div className="rounded-lg border border-dashed border-slate-800 p-4 text-center text-[11px] text-slate-600">
                      暂无事项
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="glass-panel overflow-hidden rounded-xl">
          <table className="min-w-full divide-y divide-slate-800 text-left text-xs">
            <thead className="bg-slate-900/90 text-slate-400">
              <tr>
                <th className="px-4 py-3 font-medium">优先级 / 状态</th>
                <th className="px-4 py-3 font-medium">待办标题</th>
                <th className="px-4 py-3 font-medium">责任 Agent</th>
                <th className="px-4 py-3 font-medium">手动提醒时间</th>
                <th className="px-4 py-3 font-medium">来源</th>
                <th className="px-4 py-3 font-medium">最近进展</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {tasks.map((t) => (
                <tr
                  key={t.id}
                  onClick={() => void openTask(t)}
                  className="cursor-pointer hover:bg-slate-800/40"
                >
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-1.5">
                      <Badge value={t.priority} />
                      <Badge value={t.status} />
                    </div>
                  </td>
                  <td className="px-4 py-3 font-medium text-slate-100">{t.title}</td>
                  <td className="px-4 py-3 text-slate-400">{t.ownerAgent ?? '—'}</td>
                  <td className="px-4 py-3">
                    <span className={t.remindEnabled && t.remindAt ? 'text-cyan-300' : 'text-slate-500'}>
                      {formatRemindBadge(t)}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-slate-500">{t.source}</td>
                  <td className="px-4 py-3 text-slate-500">{formatRelativeTime(t.lastProgressAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Task Detail + Direct Agent Dispatch + Manual Reminder */}
      {selectedTask && (
        <div className="glass-panel rounded-xl border-cyan-500/40 p-5">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-3">
            <div>
              <div className="flex items-center gap-2">
                <Badge value={selectedTask.priority} />
                <Badge value={selectedTask.status} />
                <h3 className="text-base font-semibold text-white">{selectedTask.title}</h3>
              </div>
              <p className="mt-1 whitespace-pre-wrap text-xs text-slate-300">
                {selectedTask.description}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={selectedTask.status}
                onChange={async (e) => {
                  await api.updateTask(selectedTask.id, {
                    status: e.target.value,
                    forceTransition: true,
                  });
                  await load();
                }}
                className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200"
              >
                {(['Backlog', 'Queued', 'Running', 'Stalled', 'Blocked', 'NeedsHuman', 'Done', 'Archived'] as TaskStatus[]).map(
                  (st) => (
                    <option key={st} value={st}>
                      流转至: {st}
                    </option>
                  )
                )}
              </select>
              <button
                onClick={async () => {
                  await api.escalateTaskNow(selectedTask.id);
                  await load();
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-500"
              >
                <BellRing className="h-3.5 w-3.5" /> 立即催办
              </button>
              <button
                onClick={async () => {
                  await api.generateColleagueDraft(selectedTask.id, '相关同学');
                  await load();
                }}
                className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
              >
                催同事草稿
              </button>
              <button
                onClick={async () => {
                  await api.deleteTask(selectedTask.id);
                  setSelectedTask(null);
                  await load();
                }}
                className="rounded-lg border border-rose-500/40 p-1.5 text-rose-400 hover:bg-rose-950/50"
                title="删除任务"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 text-xs">
            <div className="space-y-3">
              {/* One-click dispatch this task to AGY / Codex */}
              <div className="rounded-lg border border-cyan-500/35 bg-cyan-950/20 p-3.5 space-y-2.5">
                <div className="flex items-center gap-1.5 font-semibold text-cyan-200">
                  <Rocket className="h-3.5 w-3.5 text-cyan-400" />
                  一键派发本任务给 Agent 立即执行
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <select
                    value={dispatchRuntime}
                    onChange={(e) => setDispatchRuntime(e.target.value as 'agy' | 'codex')}
                    className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100"
                  >
                    <option value="agy">AGY (Print)</option>
                    <option value="codex">Codex Exec</option>
                  </select>
                  <select
                    value={dispatchWorkspace}
                    onChange={(e) => setDispatchWorkspace(e.target.value)}
                    className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100"
                  >
                    {workspaces.map((w) => (
                      <option key={w.path} value={w.path}>
                        {w.label}
                      </option>
                    ))}
                  </select>
                  <select
                    value={dispatchPerm}
                    onChange={(e) => setDispatchPerm(e.target.value as TaskRunPermission)}
                    className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100"
                  >
                    <option value="read-only">只读调研</option>
                    <option value="workspace-write">工作区可写</option>
                  </select>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleDispatchSelected()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-500 to-indigo-500 px-3 py-1.5 text-xs font-semibold text-white hover:from-cyan-400 hover:to-indigo-400"
                  >
                    <Rocket className="h-3.5 w-3.5" /> 立即派发执行
                  </button>
                  {dispatchMsg && <span className="text-emerald-300">{dispatchMsg}</span>}
                </div>
              </div>

              {/* Manual Feishu bot reminder scheduler */}
              <div className="rounded-lg border border-indigo-500/35 bg-indigo-950/20 p-3.5 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-indigo-200">
                    <Clock className="h-3.5 w-3.5 text-indigo-400" /> 定时催办设定
                  </span>
                  <span className="text-[11px] text-cyan-300">
                    当前：{formatRemindBadge(selectedTask)}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {[
                    ['+30分钟', () => presetInMinutes(30)],
                    ['+1小时', () => presetInMinutes(60)],
                    ['+2小时', () => presetInMinutes(120)],
                    ['+4小时', () => presetInMinutes(240)],
                    ['明天 10:00', () => presetTomorrowAt(10, 0)],
                    ['明天 14:00', () => presetTomorrowAt(14, 0)],
                  ].map(([label, fn]) => (
                    <button
                      key={label as string}
                      type="button"
                      onClick={() => setEditRemindAt((fn as () => string)())}
                      className="rounded-md border border-indigo-500/40 bg-slate-950/80 px-2 py-1 text-[11px] text-indigo-200 hover:bg-indigo-900/40"
                    >
                      {label as string}
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <input
                    type="datetime-local"
                    value={editRemindAt}
                    onChange={(e) => setEditRemindAt(e.target.value)}
                    className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
                  />
                  <select
                    value={editRemindInterval}
                    onChange={(e) => setEditRemindInterval(Number(e.target.value))}
                    className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
                  >
                    <option value={0}>仅提醒一次（后自动关闭）</option>
                    <option value={60}>每 1 小时重复</option>
                    <option value={120}>每 2 小时重复</option>
                    <option value={240}>每 4 小时重复</option>
                    <option value={480}>每 8 小时重复</option>
                    <option value={1440}>每天重复一次</option>
                  </select>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleSaveReminder(true)}
                    className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
                  >
                    保存提醒时间
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSaveReminder(false)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
                  >
                    <BellOff className="h-3.5 w-3.5" /> 关闭催办
                  </button>
                  {remindSavedMsg && <span className="text-emerald-300">{remindSavedMsg}</span>}
                </div>
              </div>

              <div>
                <label className="font-medium text-slate-400">绑定本地 Agent 会话</label>
                <select
                  value={selectedTask.linkedSessionId ?? ''}
                  onChange={async (e) => {
                    await api.updateTask(selectedTask.id, {
                      linkedSessionId: e.target.value || null,
                    });
                    await load();
                  }}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200"
                >
                  <option value="">未绑定会话</option>
                  {sessions.slice(0, 40).map((s) => (
                    <option key={s.id} value={s.id}>
                      [{s.runtime}] {s.title.slice(0, 60)}
                    </option>
                  ))}
                </select>
              </div>
              {selectedTask.colleagueDraft && (
                <div className="rounded-lg border border-amber-500/40 bg-amber-950/25 p-3">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-amber-200">
                      催同事草稿（安全保护：绝不自动发出）
                    </span>
                    <button
                      onClick={() => {
                        void navigator.clipboard.writeText(selectedTask.colleagueDraft ?? '');
                        setCopiedDraft(true);
                        setTimeout(() => setCopiedDraft(false), 2000);
                      }}
                      className="inline-flex items-center gap-1 text-amber-300 hover:underline"
                    >
                      {copiedDraft ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedDraft ? '已复制' : '复制草稿'}
                    </button>
                  </div>
                  <pre className="mt-2 whitespace-pre-wrap text-xs text-slate-200">
                    {selectedTask.colleagueDraft}
                  </pre>
                </div>
              )}
            </div>

            <div>
              <div className="text-xs font-semibold text-slate-300">任务事件与执行轨迹</div>
              <div className="mt-2 max-h-72 space-y-2 overflow-y-auto pr-1">
                {taskEvents.map((ev) => (
                  <div
                    key={ev.id}
                    className="rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-xs"
                  >
                    <div className="flex items-center justify-between text-[11px] text-slate-500">
                      <span className="font-mono text-cyan-400/90">{ev.eventType}</span>
                      <span>{formatRelativeTime(ev.createdAt)}</span>
                    </div>
                    <div className="mt-0.5 whitespace-pre-wrap text-slate-200">{ev.message}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
