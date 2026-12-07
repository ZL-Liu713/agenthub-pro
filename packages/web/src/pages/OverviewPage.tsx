import React, { useEffect, useState } from 'react';
import { CheckCircle2, XCircle, Radar, ArrowRight } from 'lucide-react';
import type { TopologySnapshot, UsageSummary } from '@agenthub/shared';
import { api, formatRelativeTime, type OverviewResponse } from '../api/client';
import { Badge, KpiCard, SectionCard } from '../components/UiParts';
import { AgentTopologyCanvas } from '../components/AgentTopologyCanvas';
import { AgentTrajectoryView } from '../components/AgentTrajectoryView';
import { QuickDispatchPanel } from '../components/QuickDispatchPanel';

function fmtTok(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

export function OverviewPage({
  refreshSignal,
  onNavigate,
}: {
  refreshSignal: number;
  onNavigate: (tab: string) => void;
}) {
  const [data, setData] = useState<OverviewResponse | null>(null);
  const [topology, setTopology] = useState<TopologySnapshot | null>(null);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const load = async () => {
    try {
      const [ov, topo, usg] = await Promise.all([
        api.getOverview(),
        api.getTopology(),
        api.getUsage(),
      ]);
      setData(ov);
      setTopology(topo);
      setUsage(usg);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [refreshSignal]);

  const handleApprove = async (id: string) => {
    setBusyAction(id);
    try {
      await api.approveHeal(id);
      await load();
    } finally {
      setBusyAction(null);
    }
  };

  const handleReject = async (id: string) => {
    setBusyAction(id);
    try {
      await api.rejectHeal(id);
      await load();
    } finally {
      setBusyAction(null);
    }
  };

  if (loading && !data) {
    return <div className="p-8 text-sm text-slate-400">正在建立 Mission Control 实时遥测连接...</div>;
  }
  if (!data) return null;

  const { stats, pendingApprovals, urgentTasks, latestRadar } = data;
  const runningDispatches =
    topology?.nodes.find((n) => n.id === 'hub')?.runningDispatches ?? 0;

  return (
    <div className="space-y-6">
      {/* Live KPI strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard
          label="在线 Agent 运行时"
          value={`${stats.runtimesOnline} / ${stats.runtimesTotal}`}
          sub={`实时派发 ${runningDispatches} · 活跃会话 ${stats.sessionsRunning} / ${stats.sessionsTotal}`}
          accent="cyan"
          pulse
        />
        <KpiCard
          label="今日消耗 Token / Cache"
          value={usage ? fmtTok(usage.todayTokens) : '—'}
          sub={
            usage
              ? `近7日 ${fmtTok(usage.last7dTokens)} · Cache 命中 ${usage.cacheHitRate30d}%`
              : '用量统计中'
          }
          accent="indigo"
        />
        <KpiCard
          label="活跃待办与待介入"
          value={stats.tasksActive}
          sub={`待介入 ${stats.tasksNeedsHuman} · 阻塞 ${stats.tasksOverdueOrBlocked} · 待审批 ${stats.pendingApprovals}`}
          accent={stats.tasksOverdueOrBlocked > 0 || stats.pendingApprovals > 0 ? 'amber' : 'emerald'}
          pulse={stats.pendingApprovals > 0}
        />
        <KpiCard
          label="全机 Skills & 派生边"
          value={stats.skillsTotal}
          sub={`冲突 ${stats.skillsConflicts} 组 · Codex 主→子派生 ${topology?.codexSpawnEdgesTotal ?? 0} 条`}
          accent="emerald"
        />
      </div>

      {/* Quick Dispatch Commander */}
      <QuickDispatchPanel onDispatched={() => void load()} />

      {/* Live Animated Agent Interaction Topology Graph */}
      {topology && (
        <AgentTopologyCanvas
          topology={topology}
          selectedNodeId={selectedNodeId}
          onSelectNode={setSelectedNodeId}
        />
      )}

      {/* Per-Agent Task Completion Trajectory Graph */}
      {topology && (
        <AgentTrajectoryView
          trajectories={topology.trajectories}
          selectedRuntime={selectedNodeId}
          onSelectRuntime={setSelectedNodeId}
          onRefresh={() => void load()}
        />
      )}

      {/* Pending L2 Approvals */}
      {pendingApprovals.length > 0 && (
        <SectionCard
          title="待我审批（L2 中风险修复动作）"
          subtitle="批准后才会执行，严禁越权自动改代码或生产变更"
        >
          <div className="space-y-3">
            {pendingApprovals.map((act) => (
              <div
                key={act.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-950/20 p-3.5"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <Badge value={act.level} />
                    <span className="text-sm font-semibold text-white">{act.title}</span>
                  </div>
                  <p className="text-xs text-slate-300">{act.reason}</p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    disabled={busyAction === act.id}
                    onClick={() => void handleApprove(act.id)}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" /> 批准执行
                  </button>
                  <button
                    disabled={busyAction === act.id}
                    onClick={() => void handleReject(act.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
                  >
                    <XCircle className="h-3.5 w-3.5" /> 拒绝
                  </button>
                </div>
              </div>
            ))}
          </div>
        </SectionCard>
      )}

      {/* Compact Urgent Tasks + Radar */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <SectionCard
          title="高优待办与手动提醒排程"
          action={
            <button
              onClick={() => onNavigate('tasks')}
              className="inline-flex items-center gap-1 text-xs font-medium text-cyan-400 hover:text-cyan-300"
            >
              管理与派发 <ArrowRight className="h-3.5 w-3.5" />
            </button>
          }
        >
          <div className="divide-y divide-slate-800/70">
            {urgentTasks.slice(0, 6).map((t) => (
              <div key={t.id} className="flex items-start justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <Badge value={t.priority} />
                    <Badge value={t.status} />
                    <span className="truncate text-sm font-medium text-slate-100">{t.title}</span>
                  </div>
                  <p className="mt-1 line-clamp-1 text-xs text-slate-400">{t.description}</p>
                </div>
                <div className="shrink-0 text-right text-[11px] text-slate-400">
                  <div className={t.remindEnabled && t.remindAt ? 'text-cyan-300 font-medium' : ''}>
                    {t.remindEnabled && t.remindAt
                      ? new Date(t.remindAt).toLocaleString('zh-CN', {
                          month: '2-digit',
                          day: '2-digit',
                          hour: '2-digit',
                          minute: '2-digit',
                          hour12: false,
                        })
                      : '未设提醒'}
                  </div>
                  <div>{t.ownerAgent ?? '未绑定'}</div>
                </div>
              </div>
            ))}
          </div>
        </SectionCard>

        <SectionCard
          title={`每周前沿技术演进雷达 ${latestRadar ? `(${latestRadar.weekKey})` : ''}`}
          action={
            <button
              onClick={() => onNavigate('radar')}
              className="inline-flex items-center gap-1 text-xs font-medium text-cyan-400 hover:text-cyan-300"
            >
              进入周报 <ArrowRight className="h-3.5 w-3.5" />
            </button>
          }
        >
          <div className="flex items-start gap-3">
            <div className="rounded-xl bg-indigo-500/20 p-2.5 text-indigo-300 ring-1 ring-indigo-400/30">
              <Radar className="h-5 w-5" />
            </div>
            <div className="space-y-2 text-xs text-slate-300">
              <p className="leading-relaxed">
                {latestRadar?.summary ?? '每周自动追踪新模型、VLM/Agent 论文与 GitHub 本机未装项目。'}
              </p>
              <div className="text-[11px] text-slate-500">
                最近巡检：{formatRelativeTime(stats.lastWatchdogRunAt)}
              </div>
            </div>
          </div>
        </SectionCard>
      </div>
    </div>
  );
}
