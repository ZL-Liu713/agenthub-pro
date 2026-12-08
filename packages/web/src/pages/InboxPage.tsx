import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertOctagon,
  Check,
  CheckCheck,
  Copy,
  ExternalLink,
  FolderOpen,
  GitBranch,
  Hand,
  Loader2,
  RotateCcw,
  Sparkles,
  Terminal,
  X,
  FileText,
  RefreshCw,
  Server,
} from 'lucide-react';
import type { ActionInboxSnapshot, AgentSession, InboxActionItem, InboxBucket } from '@agenthub/shared';
import { api, formatRelativeTime, type SessionGitContext } from '../api/client';
import { Badge } from '../components/UiParts';

type FilterKey = 'all' | InboxBucket;

function fmtTokens(n: number): string {
  if (!n || n <= 0) return '';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
  return String(n);
}

const RUNTIME_LABELS: Record<string, string> = {
  agy: 'AGY',
  codex: 'Codex',
  claude: 'Claude',
  orca: 'Orca',
  botmux: 'Botmux',
  'cc-connect': 'cc-connect',
  system: '系统',
};

const BUCKET_META: Record<
  InboxBucket,
  { title: string; subtitle: string; rail: string; badgeCls: string; icon: React.ComponentType<{ className?: string }> }
> = {
  p0_alert: {
    title: '异常与停滞',
    subtitle: '真实离线、报错中断或长时无输出',
    rail: 'border-l-rose-500',
    badgeCls: 'bg-rose-500/15 text-rose-300 ring-rose-500/35',
    icon: AlertOctagon,
  },
  p1_waiting: {
    title: '等你拍板',
    subtitle: '待审批动作、等待你回复的提问或阻塞任务',
    rail: 'border-l-amber-400',
    badgeCls: 'bg-amber-500/15 text-amber-300 ring-amber-500/35',
    icon: Hand,
  },
  p2_delivered: {
    title: '刚完工待验收',
    subtitle: '近 24 小时完成的会话结论与产出',
    rail: 'border-l-emerald-400',
    badgeCls: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/35',
    icon: CheckCheck,
  },
  p3_running: {
    title: '正在后台执行',
    subtitle: '当前确实在输出或调用工具的活跃会话',
    rail: 'border-l-cyan-400',
    badgeCls: 'bg-cyan-500/15 text-cyan-300 ring-cyan-500/35',
    icon: Loader2,
  },
};

export function InboxPage({
  refreshSignal,
  onNavigate,
  onToast,
  onAttentionCount,
}: {
  refreshSignal: number;
  onNavigate: (tab: string) => void;
  onToast: (msg: string) => void;
  onAttentionCount?: (count: number) => void;
}) {
  const [snap, setSnap] = useState<ActionInboxSnapshot | null>(null);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [hostFilter, setHostFilter] = useState<string>('all');
  const [includeAcked, setIncludeAcked] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [drawer, setDrawer] = useState<{
    item: InboxActionItem;
    loading: boolean;
    session?: AgentSession;
    transcript: string[];
    git?: SessionGitContext | null;
  } | null>(null);

  const load = async () => {
    try {
      const data = await api.getInbox(includeAcked);
      setSnap(data);
      const alerts = data.items.filter((i) => !i.acked && i.bucket === 'p0_alert').length;
      const waiting = data.items.filter((i) => !i.acked && i.bucket === 'p1_waiting').length;
      onAttentionCount?.(alerts + waiting);
    } catch {
      // ignore transient poll error
    }
  };

  useEffect(() => {
    void load();
  }, [refreshSignal, includeAcked]);

  const hostFilteredItems = useMemo(() => {
    const items = snap?.items ?? [];
    if (hostFilter === 'all') return items;
    return items.filter((i) => (i.hostId ?? 'local') === hostFilter);
  }, [snap, hostFilter]);

  const counts = useMemo(() => {
    const items = hostFilteredItems;
    return {
      all: items.length,
      p0_alert: items.filter((i) => i.bucket === 'p0_alert').length,
      p1_waiting: items.filter((i) => i.bucket === 'p1_waiting').length,
      p2_delivered: items.filter((i) => i.bucket === 'p2_delivered').length,
      p3_running: items.filter((i) => i.bucket === 'p3_running').length,
    };
  }, [hostFilteredItems]);

  const grouped = useMemo(() => {
    const order: InboxBucket[] = ['p0_alert', 'p1_waiting', 'p2_delivered', 'p3_running'];
    const items = hostFilteredItems;
    return order
      .filter((b) => filter === 'all' || filter === b)
      .map((b) => ({ bucket: b, items: items.filter((i) => i.bucket === b) }))
      .filter((g) => g.items.length > 0);
  }, [hostFilteredItems, filter]);

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onToast(`已复制${label}`);
    } catch {
      onToast(`复制失败，请手动复制：${text}`);
    }
  };

  const handleOpenLocal = async (params: {
    kind: 'dir' | 'terminal' | 'app';
    workspacePath?: string;
    appName?: 'Orca' | 'Feishu' | 'Terminal' | 'Finder';
  }) => {
    try {
      const res = await api.openLocal(params);
      onToast(res.message);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '打开失败');
    }
  };

  const openSessionDrawer = async (item: InboxActionItem) => {
    if (!item.sessionId) return;
    setDrawer({ item, loading: true, transcript: [], git: null });
    try {
      const detail = await api.getSessionDetail(item.sessionId);
      setDrawer({
        item,
        loading: false,
        session: detail.session,
        transcript: detail.recentTranscript,
        git: detail.gitContext ?? null,
      });
    } catch {
      setDrawer({ item, loading: false, transcript: ['无法读取该会话详情'], git: null });
    }
  };

  const handleAck = async (id: string, action: 'ack' | 'dismiss' = 'ack') => {
    setBusyId(id);
    try {
      await api.ackInbox(id, action);
      if (drawer?.item.id === id) setDrawer(null);
      onToast(action === 'ack' ? '已标记验收' : '已忽略');
      await load();
    } finally {
      setBusyId(null);
    }
  };

  const handleUnack = async (id: string) => {
    setBusyId(id);
    try {
      await api.unackInbox(id);
      onToast('已恢复到收件箱');
      await load();
    } finally {
      setBusyId(null);
    }
  };

  const handleRestart = async (rtId: 'botmux' | 'cc-connect', key: string) => {
    setBusyId(key);
    try {
      const res = await api.restartRuntime(rtId);
      onToast(res.ok ? `已重启 ${rtId}` : `重启失败：${res.action.resultMessage ?? ''}`);
      await load();
    } finally {
      setBusyId(null);
    }
  };

  const handleTaskStatus = async (taskId: string, status: 'Done' | 'Running', key: string) => {
    setBusyId(key);
    try {
      await api.updateTask(taskId, { status, forceTransition: true });
      onToast(status === 'Done' ? '任务已标记完成' : '任务已转为进行中');
      await load();
    } finally {
      setBusyId(null);
    }
  };

  const handleColleagueDraft = async (taskId: string, key: string) => {
    setBusyId(key);
    try {
      const updated = await api.generateColleagueDraft(taskId, '相关同学');
      if (updated.colleagueDraft) {
        await copyText(updated.colleagueDraft, '催办话术草稿（未自动发送）');
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleApproveHeal = async (healId: string, approve: boolean) => {
    setBusyId(healId);
    try {
      if (approve) {
        await api.approveHeal(healId);
        onToast('已批准并执行 L2 修复');
      } else {
        await api.rejectHeal(healId, '在收件箱拒绝执行');
        onToast('已拒绝该 L2 修复');
      }
      await load();
    } finally {
      setBusyId(null);
    }
  };

  if (!snap) {
    return (
      <div className="flex h-64 items-center justify-center text-xs text-slate-400">
        正在加载行动收件箱...
      </div>
    );
  }

  const { kpis } = snap;
  const alertCount =
    kpis.alertsTotal ?? snap.items.filter((i) => !i.acked && i.bucket === 'p0_alert').length;
  const unackedDeliverableCount = snap.items.filter(
    (i) => !i.acked && i.bucket === 'p2_delivered'
  ).length;
  const isInboxZero =
    !includeAcked &&
    counts.p0_alert === 0 &&
    counts.p1_waiting === 0 &&
    counts.p2_delivered === 0;

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      {/* L1: 5-second scan — 4 honest, non-inflated KPI cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <button
          onClick={() => setFilter(filter === 'p1_waiting' ? 'all' : 'p1_waiting')}
          className={`glass-panel rounded-xl p-4 text-left transition hover:border-amber-400/50 ${
            filter === 'p1_waiting' ? 'ring-1 ring-amber-400/60' : ''
          }`}
        >
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>等你拍板</span>
            <span
              className={`h-2 w-2 rounded-full ${
                kpis.waitingForYou > 0 ? 'bg-amber-400 animate-pulse' : 'bg-slate-600'
              }`}
            />
          </div>
          <div
            className={`mt-1.5 font-mono text-2xl font-bold ${
              kpis.waitingForYou > 0 ? 'text-amber-300' : 'text-slate-100'
            }`}
          >
            {kpis.waitingForYou}
          </div>
          <div className="mt-1 text-[11px] text-slate-400">待审批 / 等回复 / 阻塞任务</div>
        </button>

        <button
          onClick={() => setFilter(filter === 'p3_running' ? 'all' : 'p3_running')}
          className={`glass-panel rounded-xl p-4 text-left transition hover:border-cyan-400/50 ${
            filter === 'p3_running' ? 'ring-1 ring-cyan-400/60' : ''
          }`}
        >
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>真正在跑</span>
            <span
              className={`h-2 w-2 rounded-full ${
                kpis.runningNow > 0 ? 'bg-cyan-400 animate-pulse' : 'bg-slate-600'
              }`}
            />
          </div>
          <div
            className={`mt-1.5 font-mono text-2xl font-bold ${
              kpis.runningNow > 0 ? 'text-cyan-300' : 'text-slate-100'
            }`}
          >
            {kpis.runningNow}
          </div>
          <div className="mt-1 text-[11px] text-slate-400">与下方各 Agent 计数严格一致</div>
        </button>

        <button
          onClick={() => setFilter(filter === 'p2_delivered' ? 'all' : 'p2_delivered')}
          className={`glass-panel rounded-xl p-4 text-left transition hover:border-emerald-400/50 ${
            filter === 'p2_delivered' ? 'ring-1 ring-emerald-400/60' : ''
          }`}
        >
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>今日已交付</span>
            <span className="h-2 w-2 rounded-full bg-emerald-400" />
          </div>
          <div className="mt-1.5 font-mono text-2xl font-bold text-emerald-300">
            {kpis.deliveredToday}
          </div>
          <div className="mt-1 text-[11px] text-slate-400">
            Git {kpis.commitsToday} 提交 | {fmtTokens(kpis.todayTokens) || '0'} tok
          </div>
        </button>

        <button
          onClick={() => setFilter(filter === 'p0_alert' ? 'all' : 'p0_alert')}
          className={`glass-panel rounded-xl p-4 text-left transition hover:border-rose-400/50 ${
            filter === 'p0_alert' ? 'ring-1 ring-rose-400/60' : ''
          }`}
        >
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>异常与停滞</span>
            <span
              className={`h-2 w-2 rounded-full ${
                alertCount > 0 ? 'bg-rose-500 animate-pulse' : 'bg-emerald-400'
              }`}
            />
          </div>
          <div
            className={`mt-1.5 font-mono text-2xl font-bold ${
              alertCount > 0 ? 'text-rose-400' : 'text-emerald-300'
            }`}
          >
            {alertCount}
          </div>
          <div className="mt-1 text-[11px] text-slate-400">
            服务离线 {kpis.servicesDown} | 7天真实自愈 {kpis.realHeals7d} 次
          </div>
        </button>
      </div>

      {/* Unified micro runtime health strip */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800/80 bg-slate-900/50 px-3.5 py-2.5 text-xs">
        <span className="mr-1 text-[11px] font-medium text-slate-500">运行态</span>
        {snap.runtimes.map((rt) => {
          const dot =
            rt.health === 'down'
              ? 'bg-rose-500'
              : rt.health === 'degraded'
                ? 'bg-amber-400'
                : rt.runningSessions > 0
                  ? 'bg-cyan-400 animate-pulse'
                  : 'bg-emerald-400';
          return (
            <div
              key={rt.id}
              title={rt.summary}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-1 text-[11px] text-slate-300"
            >
              <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
              <span className="font-medium text-slate-200">{RUNTIME_LABELS[rt.id] ?? rt.id}</span>
              {rt.runningSessions > 0 && (
                <span className="font-mono text-cyan-300">{rt.runningSessions}</span>
              )}
              {rt.health === 'down' && (
                <span className="text-rose-400">离线</span>
              )}
              {rt.health === 'down' && (rt.id === 'botmux' || rt.id === 'cc-connect') && (
                <button
                  disabled={busyId === `pill:${rt.id}`}
                  onClick={() => void handleRestart(rt.id as 'botmux' | 'cc-connect', `pill:${rt.id}`)}
                  className="ml-1 rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] text-rose-200 hover:bg-rose-500/35"
                >
                  重启
                </button>
              )}
            </div>
          );
        })}
        <div className="ml-auto flex items-center gap-3 text-[11px] text-slate-500">
          <button
            onClick={() => onNavigate('remote')}
            className="inline-flex items-center gap-1 text-violet-300 hover:text-violet-200"
          >
            <Server className="h-3.5 w-3.5" />
            {(snap.hosts?.filter((h) => !h.isLocal).length ?? 0) > 0
              ? `管理设备 (${snap.hosts!.filter((h) => !h.isLocal).length})`
              : '+ 接入远端'}
          </button>
          <button
            onClick={() => onNavigate('digest')}
            className="inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200"
          >
            <FileText className="h-3.5 w-3.5" />
            {snap.lastDigestPushedDate
              ? `战报已推 (${snap.lastDigestPushedDate.slice(5)})`
              : '查看今日战报'}
          </button>
        </div>
      </div>

      {/* Multi-host device selector strip (shown when remote hosts are enabled) */}
      {(snap.hosts?.length ?? 0) > 1 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800/80 bg-slate-900/40 px-3.5 py-2 text-xs">
          <span className="mr-1 text-[11px] font-medium text-slate-500">设备</span>
          <button
            onClick={() => setHostFilter('all')}
            className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
              hostFilter === 'all'
                ? 'bg-slate-800 text-white ring-1 ring-slate-600'
                : 'text-slate-400 hover:bg-slate-900 hover:text-slate-200'
            }`}
          >
            全部设备
          </button>
          {snap.hosts!.map((h) => {
            const active = hostFilter === h.id;
            const dot =
              h.status === 'offline'
                ? 'bg-rose-500'
                : h.status === 'degraded'
                  ? 'bg-amber-400'
                  : h.runningSessions > 0
                    ? 'bg-cyan-400 animate-pulse'
                    : h.status === 'online'
                      ? 'bg-emerald-400'
                      : 'bg-slate-500';
            return (
              <button
                key={h.id}
                onClick={() => setHostFilter(active ? 'all' : h.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] transition ${
                  active
                    ? 'border-violet-400/60 bg-violet-500/15 text-white'
                    : 'border-slate-800 bg-slate-950/70 text-slate-300 hover:border-slate-600'
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
                <span className={h.isLocal ? 'font-medium' : 'font-mono font-medium'}>
                  {h.label}
                </span>
                {h.runningSessions > 0 && (
                  <span className="font-mono text-cyan-300">{h.runningSessions}</span>
                )}
                {h.gpuSummary && (
                  <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                    {h.gpuSummary}
                  </span>
                )}
                {h.status === 'offline' && <span className="text-rose-400">离线</span>}
              </button>
            );
          })}
        </div>
      )}

      {/* Filter & bulk action bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {(
            [
              ['all', '全部', counts.all],
              ['p0_alert', '异常', counts.p0_alert],
              ['p1_waiting', '等你拍板', counts.p1_waiting],
              ['p2_delivered', '刚完工', counts.p2_delivered],
              ['p3_running', '正在跑', counts.p3_running],
            ] as Array<[FilterKey, string, number]>
          ).map(([key, label, cnt]) => (
            <button
              key={key}
              onClick={() => setFilter(key)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                filter === key
                  ? 'bg-slate-800 text-white ring-1 ring-slate-600'
                  : 'text-slate-400 hover:bg-slate-900 hover:text-slate-200'
              }`}
            >
              {label}
              <span className="font-mono text-[10px] text-slate-400">{cnt}</span>
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          {unackedDeliverableCount > 1 && (
            <button
              onClick={async () => {
                const res = await api.ackAllDelivered();
                onToast(`已批量验收 ${res.acked} 条完工会话`);
                await load();
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20"
            >
              <CheckCheck className="h-3.5 w-3.5" /> 全部验收 ({unackedDeliverableCount})
            </button>
          )}
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/60 px-2.5 py-1.5 text-xs text-slate-400 hover:text-slate-200">
            <input
              type="checkbox"
              checked={includeAcked}
              onChange={(e) => setIncludeAcked(e.target.checked)}
              className="accent-indigo-500"
            />
            显示已处理 ({snap.ackedCount})
          </label>
        </div>
      </div>

      {/* Calm Inbox Zero banner when no actionable items remain */}
      {isInboxZero && filter === 'all' && (
        <div className="glass-panel flex flex-wrap items-center justify-between gap-4 rounded-xl border-emerald-500/25 px-6 py-8">
          <div className="flex items-center gap-3.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-300">
              <Sparkles className="h-5 w-5" />
            </div>
            <div>
              <div className="text-sm font-semibold text-slate-100">
                Inbox Zero — 当前无需你拍板或验收
              </div>
              <div className="mt-0.5 text-xs text-slate-400">
                有长任务完成、卡住等确认、服务离线或异常烧 Token 时，Botmux 飞书机器人会主动推给你。
              </div>
            </div>
          </div>
          <button
            onClick={() => onNavigate('digest')}
            className="rounded-lg border border-slate-700 bg-slate-900 px-3.5 py-2 text-xs font-medium text-slate-200 hover:border-indigo-400/50 hover:text-white"
          >
            打开今日复盘
          </button>
        </div>
      )}

      {/* L2: Action Inbox Stream grouped by urgency */}
      {grouped.length === 0 && !isInboxZero && (
        <div className="rounded-xl border border-dashed border-slate-800 py-12 text-center text-xs text-slate-500">
          当前筛选下暂无条目
        </div>
      )}

      {grouped.map(({ bucket, items }) => {
        const meta = BUCKET_META[bucket];
        const Icon = meta.icon;
        return (
          <section key={bucket} className="space-y-2.5">
            <div className="flex items-center gap-2 px-1">
              <Icon
                className={`h-4 w-4 ${
                  bucket === 'p3_running'
                    ? 'text-cyan-400 animate-spin'
                    : bucket === 'p0_alert'
                      ? 'text-rose-400'
                      : bucket === 'p1_waiting'
                        ? 'text-amber-300'
                        : 'text-emerald-400'
                }`}
              />
              <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-200">
                {meta.title}
              </h2>
              <span
                className={`rounded-full px-2 py-0.5 font-mono text-[10px] ring-1 ring-inset ${meta.badgeCls}`}
              >
                {items.length}
              </span>
              <span className="hidden text-[11px] text-slate-500 sm:inline">{meta.subtitle}</span>
            </div>

            <div className="space-y-2">
              {items.map((item) => {
                const isBusy = busyId === item.id || busyId === item.healActionId;
                return (
                  <div
                    key={item.id}
                    className={`glass-panel flex flex-col justify-between gap-3 rounded-xl border-l-2 ${meta.rail} px-4 py-3.5 transition hover:border-slate-600/80 md:flex-row md:items-center ${
                      item.acked ? 'opacity-50' : ''
                    }`}
                  >
                    {/* Left content */}
                    <div
                      className={`min-w-0 flex-1 ${item.sessionId ? 'cursor-pointer' : ''}`}
                      onClick={() => item.sessionId && void openSessionDrawer(item)}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-300">
                          {RUNTIME_LABELS[item.runtime] ?? item.runtime}
                        </span>
                        {item.hostId && item.hostId !== 'local' && (
                          <span className="inline-flex items-center gap-1 rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-violet-300 ring-1 ring-inset ring-violet-500/30">
                            <Server className="h-2.5 w-2.5" />
                            {item.hostLabel ?? item.hostId}
                          </span>
                        )}
                        {item.kind === 'task_human' && <Badge value={item.priority} />}
                        {item.kind === 'l2_approval' && <Badge value="L2" label="L2 审批" />}
                        {item.kind === 'session_stalled' && <Badge value="stalled" label="停滞" />}
                        {item.kind === 'session_waiting' &&
                          item.pendingQuestionCount &&
                          item.pendingQuestionCount > 0 && (
                            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-300 ring-1 ring-inset ring-amber-400/35">
                              ? {item.pendingQuestionCount} 待答
                            </span>
                          )}
                        {item.kind === 'session_waiting' && item.concurrentRunning && (
                          <span className="inline-flex items-center gap-1 rounded bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-cyan-300 ring-1 ring-inset ring-cyan-400/35">
                            <span className="h-1.5 w-1.5 rounded-full bg-cyan-400 animate-pulse" />
                            后台并行中
                          </span>
                        )}
                        <span className="truncate text-sm font-semibold text-slate-100 hover:text-cyan-200">
                          {item.title}
                        </span>
                        <span className="text-[11px] text-slate-500">
                          {formatRelativeTime(item.timestamp)}
                        </span>
                      </div>

                      <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-300/90">
                        {item.summary}
                      </p>

                      <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-slate-500">
                        {item.repoName && (
                          <span className="inline-flex items-center gap-1 text-slate-400">
                            <FolderOpen className="h-3 w-3" />
                            {item.repoName}
                          </span>
                        )}
                        {item.gitBranch && (
                          <span className="inline-flex items-center gap-1 font-mono text-slate-400">
                            <GitBranch className="h-3 w-3" />
                            {item.gitBranch}
                          </span>
                        )}
                        {item.gitChangeSummary && (
                          <span className="rounded bg-indigo-500/10 px-1.5 py-0.5 text-[10px] text-indigo-300">
                            {item.gitChangeSummary}
                          </span>
                        )}
                        {item.model && <span className="font-mono">{item.model}</span>}
                        {item.tokensUsed > 0 && (
                          <span className="font-mono text-slate-400">
                            {fmtTokens(item.tokensUsed)} tok
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Right direct actions (<= 2 clicks, zero dead end) */}
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {item.acked ? (
                        <button
                          disabled={isBusy}
                          onClick={() => void handleUnack(item.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] text-slate-300 hover:text-white"
                        >
                          <RotateCcw className="h-3 w-3" /> 恢复
                        </button>
                      ) : (
                        <>
                          {item.kind === 'daemon_down' &&
                            (!item.hostId || item.hostId === 'local') &&
                            (item.runtime === 'botmux' || item.runtime === 'cc-connect') && (
                              <button
                                disabled={isBusy}
                                onClick={() =>
                                  void handleRestart(
                                    item.runtime as 'botmux' | 'cc-connect',
                                    item.id
                                  )
                                }
                                className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-rose-500 disabled:opacity-50"
                              >
                                <RefreshCw className="h-3 w-3" /> 一键重启
                              </button>
                            )}

                          {item.kind === 'l2_approval' && item.healActionId && (
                            <>
                              <button
                                disabled={isBusy}
                                onClick={() => void handleApproveHeal(item.healActionId!, true)}
                                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-emerald-500"
                              >
                                <Check className="h-3 w-3" /> 批准执行
                              </button>
                              <button
                                disabled={isBusy}
                                onClick={() => void handleApproveHeal(item.healActionId!, false)}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] text-slate-300 hover:bg-slate-800"
                              >
                                <X className="h-3 w-3" /> 拒绝
                              </button>
                            </>
                          )}

                          {item.kind === 'task_human' && item.taskId && (
                            <>
                              <button
                                disabled={isBusy}
                                onClick={() => void handleTaskStatus(item.taskId!, 'Done', item.id)}
                                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/90 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-emerald-500"
                              >
                                <Check className="h-3 w-3" /> 完成
                              </button>
                              <button
                                disabled={isBusy}
                                onClick={() =>
                                  void handleTaskStatus(item.taskId!, 'Running', item.id)
                                }
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] text-slate-200 hover:bg-slate-800"
                              >
                                继续推进
                              </button>
                              <button
                                disabled={isBusy}
                                onClick={() => void handleColleagueDraft(item.taskId!, item.id)}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] text-slate-300 hover:bg-slate-800"
                              >
                                <Copy className="h-3 w-3" /> 催办草稿
                              </button>
                            </>
                          )}

                          {item.workspacePath && (!item.hostId || item.hostId === 'local') && (
                            <button
                              title={`打开目录：${item.workspacePath}`}
                              onClick={() =>
                                void handleOpenLocal({
                                  kind: bucket === 'p2_delivered' ? 'dir' : 'terminal',
                                  workspacePath: item.workspacePath!,
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900/90 px-2.5 py-1.5 text-[11px] text-slate-200 hover:border-slate-500 hover:bg-slate-800"
                            >
                              {bucket === 'p2_delivered' ? (
                                <>
                                  <FolderOpen className="h-3 w-3" /> 目录
                                </>
                              ) : (
                                <>
                                  <Terminal className="h-3 w-3" /> 终端
                                </>
                              )}
                            </button>
                          )}

                          {(!item.workspacePath || (item.hostId && item.hostId !== 'local')) &&
                            (item.openApp === 'Feishu' || item.openApp === 'Orca') && (
                              <button
                                onClick={() =>
                                  void handleOpenLocal({ kind: 'app', appName: item.openApp! })
                                }
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900/90 px-2.5 py-1.5 text-[11px] text-slate-200 hover:bg-slate-800"
                              >
                                <ExternalLink className="h-3 w-3" />
                                {item.openApp === 'Feishu' ? '飞书' : 'Orca'}
                              </button>
                            )}

                          {item.resumeCommand && (
                            <button
                              title={item.resumeCommand}
                              onClick={() => void copyText(item.resumeCommand!, '续聊命令')}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900/90 px-2.5 py-1.5 text-[11px] text-slate-300 hover:border-slate-500 hover:text-white"
                            >
                              <Copy className="h-3 w-3" /> 续聊
                            </button>
                          )}

                          {item.sessionId && (
                            <button
                              onClick={() => void openSessionDrawer(item)}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900/90 px-2.5 py-1.5 text-[11px] text-slate-300 hover:border-cyan-500/50 hover:text-cyan-200"
                            >
                              详情
                            </button>
                          )}

                          {bucket === 'p2_delivered' && (
                            <button
                              disabled={isBusy}
                              onClick={() => void handleAck(item.id, 'ack')}
                              className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/20 px-2.5 py-1.5 text-[11px] font-medium text-emerald-200 ring-1 ring-emerald-500/35 hover:bg-emerald-500/30"
                            >
                              <Check className="h-3 w-3" /> 验收
                            </button>
                          )}

                          {(bucket === 'p0_alert' ||
                            (bucket === 'p1_waiting' && item.kind !== 'l2_approval')) && (
                            <button
                              disabled={isBusy}
                              onClick={() => void handleAck(item.id, 'dismiss')}
                              title="标记已处理/暂时忽略"
                              className="inline-flex items-center rounded-lg border border-slate-800 px-2 py-1.5 text-[11px] text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}

      {/* L3: On-demand slide-over session detail drawer (Git diff + readable transcript) */}
      {drawer && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs"
          onClick={() => setDrawer(null)}
        >
          <div
            className="flex h-full w-full max-w-xl flex-col border-l border-slate-800 bg-[#0b101c] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-slate-800 px-5 py-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <Badge value={drawer.session?.status ?? 'idle'} />
                  {drawer.item.hostId && drawer.item.hostId !== 'local' && (
                    <span className="inline-flex items-center gap-1 rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] text-violet-300 ring-1 ring-violet-500/30">
                      <Server className="h-2.5 w-2.5" />
                      {drawer.item.hostLabel ?? drawer.item.hostId}
                    </span>
                  )}
                  <span className="font-mono text-[11px] text-slate-400">
                    {RUNTIME_LABELS[drawer.item.runtime] ?? drawer.item.runtime}
                    {drawer.item.model ? ` / ${drawer.item.model}` : ''}
                  </span>
                </div>
                <h3 className="mt-1.5 text-sm font-bold text-white">{drawer.item.title}</h3>
                {drawer.item.workspacePath && (
                  <p className="mt-0.5 truncate font-mono text-[11px] text-slate-400">
                    {drawer.item.workspacePath}
                  </p>
                )}
              </div>
              <button
                onClick={() => setDrawer(null)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Action toolbar */}
            <div className="flex flex-wrap items-center gap-2 border-b border-slate-800/80 bg-slate-950/50 px-5 py-3 text-xs">
              {drawer.item.workspacePath && (!drawer.item.hostId || drawer.item.hostId === 'local') && (
                <>
                  <button
                    onClick={() =>
                      void handleOpenLocal({
                        kind: 'terminal',
                        workspacePath: drawer.item.workspacePath!,
                      })
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-200 hover:bg-slate-800"
                  >
                    <Terminal className="h-3.5 w-3.5" /> Terminal 打开
                  </button>
                  <button
                    onClick={() =>
                      void handleOpenLocal({
                        kind: 'dir',
                        workspacePath: drawer.item.workspacePath!,
                      })
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-200 hover:bg-slate-800"
                  >
                    <FolderOpen className="h-3.5 w-3.5" /> 打开目录
                  </button>
                </>
              )}
              {drawer.item.resumeCommand && (
                <button
                  onClick={() => void copyText(drawer.item.resumeCommand!, '续聊命令')}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-200 hover:bg-slate-800"
                >
                  <Copy className="h-3.5 w-3.5" /> 复制续聊命令
                </button>
              )}
              {!drawer.item.acked && drawer.item.bucket !== 'p3_running' && (
                <button
                  onClick={() => void handleAck(drawer.item.id, 'ack')}
                  className="ml-auto inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500"
                >
                  <Check className="h-3.5 w-3.5" /> 标记已验收
                </button>
              )}
            </div>

            <div className="flex-1 space-y-5 overflow-y-auto p-5 text-xs">
              {drawer.loading ? (
                <div className="py-12 text-center text-slate-400">正在读取轨迹与 Git 改动...</div>
              ) : (
                <>
                  {/* Git summary */}
                  {drawer.git && (
                    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-slate-200">
                          Git 仓库：{drawer.git.repoName} ({drawer.git.branch})
                        </span>
                        <span className="text-[11px] text-slate-400">
                          未提交改动 {drawer.git.dirtyFiles}
                        </span>
                      </div>
                      {drawer.git.recentCommits.length > 0 && (
                        <ul className="mt-2.5 space-y-1 font-mono text-[11px] text-slate-300">
                          {drawer.git.recentCommits.map((c) => (
                            <li key={c.hash} className="flex items-baseline gap-2">
                              <span className="text-indigo-300">{c.hash}</span>
                              <span className="min-w-0 flex-1 truncate">{c.subject}</span>
                              <span className="shrink-0 text-[10px] text-slate-500">{c.time}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                      {drawer.git.dirtyPreview.length > 0 && (
                        <pre className="mt-2.5 max-h-28 overflow-auto rounded-lg bg-slate-950 p-2.5 text-[11px] text-amber-200/90">
                          {drawer.git.dirtyPreview.join('\n')}
                        </pre>
                      )}
                    </div>
                  )}

                  {/* Recent transcript */}
                  <div>
                    <div className="mb-2 font-semibold text-slate-200">
                      最近对话与工具轨迹 ({drawer.transcript.length})
                    </div>
                    {drawer.transcript.length === 0 ? (
                      <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-4 text-slate-400">
                        <div className="text-slate-300">{drawer.item.summary}</div>
                        <div className="mt-2 text-[11px] text-slate-500">
                          该运行时无本地 JSONL 轨迹文件，仅显示最新摘要。
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {drawer.transcript.map((line, idx) => {
                          const isUser = line.includes(' 你]');
                          const isTool = line.includes(' 工具]');
                          return (
                            <div
                              key={idx}
                              className={`rounded-lg border px-3 py-2 leading-relaxed ${
                                isUser
                                  ? 'border-indigo-500/30 bg-indigo-950/25 text-indigo-100'
                                  : isTool
                                    ? 'border-slate-800 bg-slate-950/70 font-mono text-[11px] text-slate-400'
                                    : 'border-slate-800 bg-slate-900/70 text-slate-200'
                              }`}
                            >
                              {line}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
