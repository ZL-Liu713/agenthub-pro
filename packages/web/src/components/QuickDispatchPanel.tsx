import React, { useEffect, useState } from 'react';
import { Rocket, ShieldCheck, ShieldAlert } from 'lucide-react';
import type { TaskRunPermission } from '@agenthub/shared';
import { api } from '../api/client';

export function QuickDispatchPanel({
  onDispatched,
  defaultTaskId,
  defaultTitle,
  defaultPrompt,
}: {
  onDispatched: () => void;
  defaultTaskId?: string;
  defaultTitle?: string;
  defaultPrompt?: string;
}) {
  const [workspaces, setWorkspaces] = useState<Array<{ label: string; path: string }>>([]);
  const [title, setTitle] = useState(defaultTitle ?? '');
  const [prompt, setPrompt] = useState(defaultPrompt ?? '');
  const [runtime, setRuntime] = useState<'agy' | 'codex'>('agy');
  const [workspacePath, setWorkspacePath] = useState('');
  const [permissionMode, setPermissionMode] = useState<TaskRunPermission>('read-only');
  const [notifyOnComplete, setNotifyOnComplete] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    void api.getWorkspaces().then((res) => {
      setWorkspaces(res.items);
      if (res.items[0] && !workspacePath) {
        setWorkspacePath(res.items[0].path);
      }
    });
  }, []);

  const handleDispatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim()) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const run = await api.dispatchTask({
        taskId: defaultTaskId,
        title: title.trim() || undefined,
        runtime,
        workspacePath,
        permissionMode,
        prompt: prompt.trim(),
        notifyOnComplete,
      });
      setFeedback({
        ok: true,
        text: `已派发至 ${run.runtime.toUpperCase()} (${run.permissionMode})，Run ID: ${run.id} · 下方轨迹图已实时追踪`,
      });
      if (!defaultTaskId) {
        setTitle('');
        setPrompt('');
      }
      onDispatched();
    } catch (err) {
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : '派发失败',
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void handleDispatch(e)}
      className="glass-panel rounded-xl border-cyan-500/30 p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/40">
            <Rocket className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-white">
              直接布置并派发任务给本机 Agent 执行
            </h2>
            <p className="text-[11px] text-slate-400">
              内置 L3 安全红线拦截 · 执行过程实时点亮拓扑连线并记录完整任务轨迹
            </p>
          </div>
        </div>
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-1 text-[11px] text-emerald-300 ring-1 ring-emerald-500/30">
          <ShieldCheck className="h-3.5 w-3.5" /> L3 生产红线守护开启
        </span>
      </div>

      <div className="mt-3.5 grid grid-cols-1 gap-3 md:grid-cols-12">
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="任务标题（可选，留空自动取指令前段）"
          className="rounded-lg border border-slate-700 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-500 focus:outline-none md:col-span-4"
        />

        <select
          value={runtime}
          onChange={(e) => setRuntime(e.target.value as 'agy' | 'codex')}
          className="rounded-lg border border-slate-700 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 focus:border-cyan-500 focus:outline-none md:col-span-2"
        >
          <option value="agy">引擎：Antigravity (AGY)</option>
          <option value="codex">引擎：Codex Exec</option>
        </select>

        <select
          value={workspacePath}
          onChange={(e) => setWorkspacePath(e.target.value)}
          className="rounded-lg border border-slate-700 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 focus:border-cyan-500 focus:outline-none md:col-span-3"
        >
          {workspaces.map((w) => (
            <option key={w.path} value={w.path}>
              工作区：{w.label}
            </option>
          ))}
        </select>

        <select
          value={permissionMode}
          onChange={(e) => setPermissionMode(e.target.value as TaskRunPermission)}
          className="rounded-lg border border-slate-700 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 focus:border-cyan-500 focus:outline-none md:col-span-3"
        >
          <option value="read-only">权限：只读调研 / 出方案（默认安全）</option>
          <option value="workspace-write">权限：允许修改当前工作区代码</option>
        </select>

        <textarea
          required
          rows={2}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="输入要布置给 Agent 的具体任务指令（例如：扫描当前仓库最近 5 次提交并汇总关键改动与潜在风险）..."
          className="rounded-lg border border-slate-700 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-500 focus:outline-none md:col-span-12"
        />
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <label className="inline-flex items-center gap-2 text-xs text-slate-300">
          <input
            type="checkbox"
            checked={notifyOnComplete}
            onChange={(e) => setNotifyOnComplete(e.target.checked)}
            className="h-3.5 w-3.5 accent-cyan-500"
          />
          <span>执行完成后通过 Botmux 飞书机器人发一条结果卡片（单次通知，不反复催）</span>
        </label>

        <button
          type="submit"
          disabled={submitting}
          className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-500 to-indigo-500 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-cyan-500/20 hover:from-cyan-400 hover:to-indigo-400 disabled:opacity-50"
        >
          <Rocket className="h-3.5 w-3.5" />
          {submitting ? '正在拉起 Agent...' : '立即派发执行'}
        </button>
      </div>

      {feedback && (
        <div
          className={`mt-3 flex items-center gap-2 rounded-lg px-3 py-2 text-xs ${
            feedback.ok
              ? 'bg-emerald-500/15 text-emerald-200 ring-1 ring-emerald-500/35'
              : 'bg-rose-500/15 text-rose-200 ring-1 ring-rose-500/35'
          }`}
        >
          {feedback.ok ? <ShieldCheck className="h-4 w-4" /> : <ShieldAlert className="h-4 w-4" />}
          <span>{feedback.text}</span>
        </div>
      )}
    </form>
  );
}
