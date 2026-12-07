import React, { useState } from 'react';
import {
  CheckCircle2,
  Circle,
  Loader2,
  XCircle,
  Square,
  ChevronDown,
  ChevronUp,
  Terminal,
  GitBranch,
} from 'lucide-react';
import type { AgentTaskTrajectory, AgentTrajectoryStep } from '@agenthub/shared';
import { api, formatRelativeTime } from '../api/client';
import { Badge } from './UiParts';

const RUNTIME_FILTERS = [
  { id: 'all', label: '全部 Agent' },
  { id: 'agy', label: 'AGY' },
  { id: 'codex', label: 'Codex' },
  { id: 'botmux', label: 'Botmux' },
  { id: 'orca', label: 'Orca' },
];

export function AgentTrajectoryView({
  trajectories,
  selectedRuntime,
  onSelectRuntime,
  onRefresh,
}: {
  trajectories: AgentTaskTrajectory[];
  selectedRuntime: string | null;
  onSelectRuntime: (rt: string | null) => void;
  onRefresh: () => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const activeFilter =
    selectedRuntime && ['agy', 'codex', 'botmux', 'orca'].includes(selectedRuntime)
      ? selectedRuntime
      : 'all';

  const visible = trajectories.filter((t) =>
    activeFilter === 'all' ? true : t.runtime === activeFilter
  );

  const handleCancel = async (runId: string) => {
    setCancellingId(runId);
    try {
      await api.cancelRun(runId);
      onRefresh();
    } finally {
      setCancellingId(null);
    }
  };

  return (
    <div className="glass-panel rounded-xl overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 px-5 py-3.5">
        <div>
          <div className="flex items-center gap-2">
            <GitBranch className="h-4 w-4 text-cyan-400" />
            <h2 className="text-sm font-semibold text-white">
              Agent 任务完成轨迹图（Task Execution Trajectories）
            </h2>
          </div>
          <p className="mt-0.5 text-xs text-slate-400">
            实时追踪每个 Agent 从布置指令 → 启动接单 → 推理工具执行 → 验收落库 → 云端/飞书同步的全链路节点
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {RUNTIME_FILTERS.map((f) => {
            const active = activeFilter === f.id;
            return (
              <button
                key={f.id}
                onClick={() => onSelectRuntime(f.id === 'all' ? null : f.id)}
                className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                  active
                    ? 'bg-cyan-500/20 text-cyan-200 ring-1 ring-cyan-400/50'
                    : 'bg-slate-900/80 text-slate-400 hover:text-slate-200'
                }`}
              >
                {f.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="divide-y divide-slate-800/70 p-4 space-y-3">
        {visible.slice(0, 12).map((traj) => {
          const isExpanded = expandedId === traj.id;
          const isRunning = traj.status === 'running';
          return (
            <div
              key={traj.id}
              className={`rounded-xl border p-4 transition ${
                isRunning
                  ? 'border-cyan-500/45 bg-cyan-950/15 shadow-[0_0_24px_-10px_rgba(34,211,238,0.45)]'
                  : 'border-slate-800/80 bg-slate-950/50 hover:border-slate-700'
              }`}
            >
              {/* Header */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-cyan-300 ring-1 ring-slate-700">
                    {traj.runtime}
                  </span>
                  <Badge
                    value={traj.status}
                    label={
                      traj.sourceKind === 'dispatch_run' ? `看板派发 · ${traj.status}` : traj.status
                    }
                  />
                  <span className="truncate text-sm font-semibold text-slate-100">
                    {traj.title}
                  </span>
                </div>

                <div className="flex items-center gap-2 text-[11px] text-slate-400">
                  {traj.durationSec != null && (
                    <span className="font-mono text-cyan-300">{traj.durationSec}s</span>
                  )}
                  <span>{formatRelativeTime(traj.updatedAt)}</span>
                  {isRunning && traj.runId && (
                    <button
                      disabled={cancellingId === traj.runId}
                      onClick={() => void handleCancel(traj.runId!)}
                      className="inline-flex items-center gap-1 rounded-md bg-rose-500/20 px-2 py-1 text-[11px] font-medium text-rose-200 ring-1 ring-rose-400/40 hover:bg-rose-500/30"
                    >
                      <Square className="h-3 w-3" /> 终止
                    </button>
                  )}
                  <button
                    onClick={() => setExpandedId(isExpanded ? null : traj.id)}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
                  >
                    <Terminal className="h-3 w-3" />
                    {isExpanded ? '收起输出' : '查看输出'}
                    {isExpanded ? (
                      <ChevronUp className="h-3 w-3" />
                    ) : (
                      <ChevronDown className="h-3 w-3" />
                    )}
                  </button>
                </div>
              </div>

              {/* Animated Step Trajectory Pipeline */}
              <div className="mt-4 flex items-start gap-0 overflow-x-auto pb-1">
                {traj.steps.map((step: AgentTrajectoryStep, idx: number) => {
                  const isLast = idx === traj.steps.length - 1;
                  const lineColor =
                    step.status === 'done'
                      ? 'bg-emerald-400/70'
                      : step.status === 'active'
                        ? 'bg-cyan-400 shimmer-bar'
                        : step.status === 'failed'
                          ? 'bg-rose-500/60'
                          : 'bg-slate-800';

                  return (
                    <div key={step.id} className="flex min-w-[155px] flex-1 items-start">
                      <div className="flex flex-col items-start pr-2 w-full">
                        <div className="flex w-full items-center">
                          <div className="relative flex h-6 w-6 shrink-0 items-center justify-center">
                            {step.status === 'active' && (
                              <span className="absolute inline-flex h-6 w-6 animate-ping rounded-full bg-cyan-400/40" />
                            )}
                            {step.status === 'done' && (
                              <CheckCircle2 className="h-5 w-5 text-emerald-400" />
                            )}
                            {step.status === 'active' && (
                              <Loader2 className="h-5 w-5 animate-spin text-cyan-400" />
                            )}
                            {step.status === 'failed' && (
                              <XCircle className="h-5 w-5 text-rose-400" />
                            )}
                            {step.status === 'pending' && (
                              <Circle className="h-4 w-4 text-slate-600" />
                            )}
                          </div>
                          {!isLast && <div className={`mx-1.5 h-0.5 flex-1 rounded-full ${lineColor}`} />}
                        </div>
                        <div className="mt-1.5 text-xs font-medium text-slate-200">{step.label}</div>
                        <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-400">
                          {step.detail}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Expandable live log / result output */}
              {isExpanded && (
                <div className="mt-3 rounded-lg border border-slate-800 bg-[#03060d] p-3">
                  <div className="mb-1.5 flex items-center justify-between text-[11px] text-slate-400">
                    <span>工作区：{traj.workspacePath ?? '—'}</span>
                    <span>模型：{traj.model ?? '—'}</span>
                  </div>
                  <pre className="max-h-56 overflow-auto whitespace-pre-wrap text-xs leading-relaxed text-emerald-300/90">
                    {traj.outputPreview || '暂无输出日志，任务执行中将自动刷新...'}
                  </pre>
                </div>
              )}
            </div>
          );
        })}

        {visible.length === 0 && (
          <div className="py-8 text-center text-xs text-slate-500">
            该 Agent 暂无任务轨迹，点击上方「立即布置任务」即可启动实时追踪。
          </div>
        )}
      </div>
    </div>
  );
}
