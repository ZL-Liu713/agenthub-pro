import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  ExternalLink,
  FileText,
  FolderGit2,
  GitCommit,
  RefreshCw,
  Server,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  HistoryDailyPoint,
  HistoryDayDetailResponse,
  HistoryHeatmapCell,
  HistoryOverviewResponse,
  HistoryRangeKey,
  HistorySessionDayItem,
} from '@agenthub/shared';
import { api, formatRelativeTime } from '../api/client';
import { Badge, KpiCard, SectionCard } from '../components/UiParts';

type MetricKey = 'turns' | 'sessions' | 'commits' | 'tokens';
type StackMode = 'runtime' | 'host';

const RANGE_OPTIONS: Array<{ key: HistoryRangeKey; label: string }> = [
  { key: '7d', label: '7D' },
  { key: '30d', label: '30D' },
  { key: '90d', label: '90D' },
  { key: '180d', label: '180D' },
  { key: 'all', label: '全部' },
];

const METRIC_OPTIONS: Array<{ key: MetricKey; label: string; unit: string }> = [
  { key: 'turns', label: '解决需求', unit: '轮' },
  { key: 'sessions', label: '活跃会话', unit: '个' },
  { key: 'commits', label: 'Git 提交', unit: '次' },
  { key: 'tokens', label: 'Token', unit: 'tok' },
];

const RUNTIME_COLORS: Record<string, { fill: string; bar: string; badge: string; label: string }> = {
  agy: {
    fill: '#6366f1',
    bar: 'bg-indigo-500',
    badge: 'bg-indigo-500/15 text-indigo-300 ring-indigo-400/35',
    label: 'AGY',
  },
  codex: {
    fill: '#f59e0b',
    bar: 'bg-amber-400',
    badge: 'bg-amber-500/15 text-amber-300 ring-amber-400/35',
    label: 'Codex',
  },
  claude: {
    fill: '#a855f7',
    bar: 'bg-purple-400',
    badge: 'bg-purple-500/15 text-purple-300 ring-purple-400/35',
    label: 'Claude',
  },
  botmux: {
    fill: '#10b981',
    bar: 'bg-emerald-400',
    badge: 'bg-emerald-500/15 text-emerald-300 ring-emerald-400/35',
    label: 'Botmux',
  },
  orca: {
    fill: '#38bdf8',
    bar: 'bg-sky-400',
    badge: 'bg-sky-500/15 text-sky-300 ring-sky-400/35',
    label: 'Orca',
  },
};

const HOST_PALETTE = ['#22d3ee', '#a78bfa', '#f472b6', '#34d399', '#fbbf24', '#60a5fa'];

function fmtTok(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.round(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

function fmtMetricVal(metric: MetricKey, val: number): string {
  if (metric === 'tokens') return fmtTok(val);
  return val.toLocaleString();
}

function getDailyMetricValue(pt: HistoryDailyPoint, metric: MetricKey): number {
  if (metric === 'turns') return pt.completedTurns;
  if (metric === 'sessions') return pt.activeSessions;
  if (metric === 'commits') return pt.gitCommits;
  return pt.tokensTotal;
}

function getHeatValue(cell: HistoryHeatmapCell, metric: MetricKey): number {
  if (metric === 'turns') return cell.completedTurns;
  if (metric === 'sessions') return cell.activeSessions;
  if (metric === 'commits') return cell.gitCommits;
  return cell.tokensTotal;
}

function shiftDate(dateStr: string, delta: number): string {
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(ms)) return dateStr;
  return new Date(ms + delta * 86_400_000).toISOString().slice(0, 10);
}

function downloadTextFile(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function buildCsv(data: HistoryOverviewResponse): string {
  const header = [
    'date',
    'active_sessions',
    'new_sessions',
    'completed_sessions',
    'completed_turns',
    'failed_turns',
    'tasks_done',
    'inbox_acked',
    'git_commits',
    'tokens_total',
    'estimated_cost_usd',
    'active_duration_min',
    'real_heals',
  ].join(',');
  const rows = data.dailySeries.map((d) =>
    [
      d.date,
      d.activeSessions,
      d.newSessions,
      d.completedSessions,
      d.completedTurns,
      d.failedTurns,
      d.tasksDone,
      d.inboxAcked,
      d.gitCommits,
      d.tokensTotal,
      d.estimatedCostUsd.toFixed(3),
      (d.activeDurationMs / 60_000).toFixed(1),
      d.realHeals,
    ].join(',')
  );
  return `${header}\n${rows.join('\n')}\n`;
}

function buildMarkdownReport(data: HistoryOverviewResponse): string {
  const s = data.summary;
  const hostLabel =
    data.hostId === 'all'
      ? '全部设备'
      : data.availableHosts.find((h) => h.id === data.hostId)?.label ?? data.hostId;
  const rtLabel =
    data.runtime === 'all'
      ? '全部 Runtime'
      : data.availableRuntimes.find((r) => r.id === data.runtime)?.label ?? data.runtime;

  const lines: string[] = [
    `# AgentHub_Pro 历史战绩报告 (${data.startDate} ~ ${data.endDate})`,
    '',
    `> 筛选范围：${data.range.toUpperCase()} | 设备：${hostLabel} | Runtime：${rtLabel} | 时区：${data.timezone}`,
    '',
    '## 核心指标汇总',
    '',
    '| 指标 | 数值 | 备注 |',
    '| :--- | ---: | :--- |',
    `| 解决需求（完成轮次） | ${s.totalCompletedTurns.toLocaleString()} | 失败/中断 ${s.totalFailedTurns} | 成功率 ${s.successRatePercent}% |`,
    `| 独立活跃会话 | ${s.distinctSessions.toLocaleString()} | 新开 ${s.newSessions} / 收尾 ${s.completedSessions} / 会话日 ${s.sessionDays} |`,
    `| Git 代码提交 | ${s.gitCommits.toLocaleString()} | 仅统计本机作者提交 |`,
    `| 任务 Done / 已验收 | ${s.tasksDone} / ${s.inboxAcked} | 真实自愈 ${s.realHeals} 次 |`,
    `| Token 总消耗 | ${fmtTok(s.tokensTotal)} | 参考估算 $${s.estimatedCostUsd.toFixed(2)} |`,
    `| 活跃天数 | ${s.activeDays} / ${s.totalDays} | 日均 ${s.avgTurnsPerActiveDay} 轮 | 当前连续 ${s.currentStreakDays} 天 (最长 ${s.longestStreakDays} 天) |`,
    '',
  ];

  if (data.byRuntime.length > 0) {
    lines.push('## 按 Runtime 分布', '', '| Runtime | 独立会话 | 解决需求 | 活跃天数 | Token | 参考费用 |', '| :--- | ---: | ---: | ---: | ---: | ---: |');
    for (const r of data.byRuntime) {
      lines.push(`| ${r.label} | ${r.sessions} | ${r.completedTurns} | ${r.activeDays} | ${fmtTok(r.tokensTotal)} | $${r.estimatedCostUsd.toFixed(2)} |`);
    }
    lines.push('');
  }

  if (data.topProjects.length > 0) {
    lines.push('## Top 活跃项目 / 工作区', '', '| 项目 | 设备 | 活跃天数 | 会话 | 解决需求 | Git 提交 | Token |', '| :--- | :--- | ---: | ---: | ---: | ---: | ---: |');
    for (const p of data.topProjects.slice(0, 10)) {
      lines.push(`| ${p.projectName} | ${p.hostLabel} | ${p.activeDays} | ${p.sessions} | ${p.completedTurns} | ${p.gitCommits} | ${fmtTok(p.tokensTotal)} |`);
    }
    lines.push('');
  }

  const activeRows = [...data.dailySeries]
    .filter((d) => d.activeSessions > 0 || d.completedTurns > 0 || d.gitCommits > 0)
    .reverse()
    .slice(0, 31);
  if (activeRows.length > 0) {
    lines.push('## 每日明细（最近活跃日）', '', '| 日期 | 活跃会话 | 新开 | 收尾 | 解决需求 | Git 提交 | Token |', '| :--- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const d of activeRows) {
      lines.push(`| ${d.date} | ${d.activeSessions} | ${d.newSessions} | ${d.completedSessions} | ${d.completedTurns} | ${d.gitCommits} | ${fmtTok(d.tokensTotal)} |`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function heatCellClass(val: number, maxVal: number, metric: MetricKey): string {
  if (val <= 0 || maxVal <= 0) return 'bg-slate-900/90 border-slate-800/80';
  const ratio = val / maxVal;
  if (metric === 'turns') {
    if (ratio >= 0.75) return 'bg-emerald-400 border-emerald-300/60';
    if (ratio >= 0.45) return 'bg-emerald-500/80 border-emerald-400/40';
    if (ratio >= 0.2) return 'bg-emerald-600/60 border-emerald-500/35';
    return 'bg-emerald-900/75 border-emerald-700/40';
  }
  if (metric === 'sessions') {
    if (ratio >= 0.75) return 'bg-cyan-400 border-cyan-300/60';
    if (ratio >= 0.45) return 'bg-cyan-500/80 border-cyan-400/40';
    if (ratio >= 0.2) return 'bg-cyan-600/60 border-cyan-500/35';
    return 'bg-cyan-900/75 border-cyan-700/40';
  }
  if (metric === 'commits') {
    if (ratio >= 0.75) return 'bg-amber-400 border-amber-300/60';
    if (ratio >= 0.45) return 'bg-amber-500/80 border-amber-400/40';
    if (ratio >= 0.2) return 'bg-amber-600/60 border-amber-500/35';
    return 'bg-amber-900/75 border-amber-700/40';
  }
  if (ratio >= 0.75) return 'bg-indigo-400 border-indigo-300/60';
  if (ratio >= 0.45) return 'bg-indigo-500/80 border-indigo-400/40';
  if (ratio >= 0.2) return 'bg-indigo-600/60 border-indigo-500/35';
  return 'bg-indigo-900/75 border-indigo-700/40';
}

export function HistoryPage({
  refreshSignal,
  onToast,
  onOpenDigestDate,
}: {
  refreshSignal: number;
  onToast: (msg: string) => void;
  onOpenDigestDate?: (date: string) => void;
}) {
  const [range, setRange] = useState<HistoryRangeKey>('30d');
  const [hostId, setHostId] = useState<string>('all');
  const [runtime, setRuntime] = useState<string>('all');
  const [metric, setMetric] = useState<MetricKey>('turns');
  const [stackMode, setStackMode] = useState<StackMode>('runtime');
  const [showMovingAvg, setShowMovingAvg] = useState(true);

  const [overview, setOverview] = useState<HistoryOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);

  const [selectedDate, setSelectedDate] = useState<string>('');
  const [dayDetail, setDayDetail] = useState<HistoryDayDetailResponse | null>(null);
  const [loadingDay, setLoadingDay] = useState(false);

  const [hoveredHeat, setHoveredHeat] = useState<HistoryHeatmapCell | null>(null);
  const [hoveredBar, setHoveredBar] = useState<HistoryDailyPoint | null>(null);

  const [drawer, setDrawer] = useState<{
    item: HistorySessionDayItem;
    loading: boolean;
    lines: string[];
    error?: string;
  } | null>(null);

  const detailRef = useRef<HTMLDivElement | null>(null);

  const loadOverview = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await api.getHistoryOverview({ range, hostId, runtime });
        setOverview(res);
        setSyncing(res.syncStatus.syncing);
        setSelectedDate((prev) => prev || res.endDate);
      } catch (err) {
        if (!silent) {
          onToast(err instanceof Error ? err.message : '加载历史战绩失败');
        }
      } finally {
        setLoading(false);
      }
    },
    [range, hostId, runtime, onToast]
  );

  const loadDay = useCallback(
    async (date: string) => {
      if (!date) return;
      setLoadingDay(true);
      try {
        const res = await api.getHistoryDay(date, { hostId, runtime });
        setDayDetail(res);
      } catch {
        setDayDetail(null);
      } finally {
        setLoadingDay(false);
      }
    },
    [hostId, runtime]
  );

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  // Refresh quietly on periodic SSE / tick signal
  useEffect(() => {
    if (refreshSignal > 0) {
      void loadOverview(true);
    }
  }, [refreshSignal, loadOverview]);

  useEffect(() => {
    if (selectedDate) {
      void loadDay(selectedDate);
    }
  }, [selectedDate, loadDay]);

  const handleSync = async (full: boolean) => {
    setSyncing(true);
    try {
      const status = await api.syncHistory({ full, includeRemote: true, includeGit: true });
      await loadOverview(true);
      if (selectedDate) await loadDay(selectedDate);
      const errCount = Object.keys(status.remoteErrors).length;
      onToast(
        `${full ? '全量历史回溯' : '增量同步'}完成：共 ${status.totalRows} 条会话日记录${
          status.lastDurationMs ? ` (${(status.lastDurationMs / 1000).toFixed(1)}s)` : ''
        }${errCount > 0 ? `，${errCount} 台远端待重试` : ''}`
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : '历史同步失败');
    } finally {
      setSyncing(false);
    }
  };

  const handleSelectDate = (date: string, scroll = false) => {
    setSelectedDate(date);
    if (scroll && detailRef.current) {
      detailRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const openTranscriptDrawer = async (item: HistorySessionDayItem) => {
    setDrawer({ item, loading: true, lines: [] });
    try {
      const detail = await api.getSessionDetail(item.sessionId);
      setDrawer({
        item,
        loading: false,
        lines: detail.recentTranscript ?? [],
      });
    } catch {
      setDrawer({
        item,
        loading: false,
        lines: [],
        error: '该历史会话已不在实时会话缓存中，仅保留已归档的摘要与轮次记录。',
      });
    }
  };

  // Host color mapping
  const hostColorMap = useMemo(() => {
    const map = new Map<string, string>();
    (overview?.availableHosts ?? []).forEach((h, idx) => {
      map.set(h.id, HOST_PALETTE[idx % HOST_PALETTE.length]);
    });
    if (!map.has('local')) map.set('local', HOST_PALETTE[0]);
    return map;
  }, [overview?.availableHosts]);

  // Build week columns (Monday = row 0 .. Sunday = row 6) for 180-day heatmap
  const heatmapGrid = useMemo(() => {
    const cells = overview?.heatmap ?? [];
    if (cells.length === 0) return { weeks: [] as Array<Array<HistoryHeatmapCell | null>>, maxVal: 0, monthLabels: [] as Array<{ col: number; label: string }> };
    const firstDate = new Date(`${cells[0].date}T00:00:00Z`);
    const mondayIdx = (firstDate.getUTCDay() + 6) % 7;
    const padded: Array<HistoryHeatmapCell | null> = [
      ...Array.from({ length: mondayIdx }, () => null),
      ...cells,
    ];
    while (padded.length % 7 !== 0) padded.push(null);
    const weeks: Array<Array<HistoryHeatmapCell | null>> = [];
    for (let i = 0; i < padded.length; i += 7) {
      weeks.push(padded.slice(i, i + 7));
    }
    let maxVal = 0;
    for (const c of cells) {
      const v = getHeatValue(c, metric);
      if (v > maxVal) maxVal = v;
    }
    const monthLabels: Array<{ col: number; label: string }> = [];
    let lastMonth = '';
    weeks.forEach((wk, col) => {
      const firstReal = wk.find((x) => x !== null);
      if (!firstReal) return;
      const ym = firstReal.date.slice(0, 7);
      if (ym !== lastMonth) {
        lastMonth = ym;
        monthLabels.push({ col, label: `${Number(ym.slice(5, 7))}月` });
      }
    });
    return { weeks, maxVal, monthLabels };
  }, [overview?.heatmap, metric]);

  // Chart calculations (stacked bar + 7-day moving average)
  const chartData = useMemo(() => {
    const series = overview?.dailySeries ?? [];
    const totals = series.map((d) => getDailyMetricValue(d, metric));
    const ma7 = totals.map((_, idx) => {
      const start = Math.max(0, idx - 6);
      let sum = 0;
      for (let i = start; i <= idx; i += 1) sum += totals[i];
      return sum / (idx - start + 1);
    });
    const maxVal = Math.max(1, ...totals, ...ma7);
    const runtimeKeys = ['codex', 'agy', 'claude', 'botmux', 'orca'].filter((k) =>
      series.some((d) => (d.byRuntime[k]?.turns ?? 0) > 0 || (d.byRuntime[k]?.sessions ?? 0) > 0 || (d.byRuntime[k]?.tokens ?? 0) > 0)
    );
    const hostKeys = (overview?.availableHosts ?? []).map((h) => h.id).filter((id) =>
      series.some((d) => (d.byHost[id]?.turns ?? 0) > 0 || (d.byHost[id]?.sessions ?? 0) > 0 || (d.byHost[id]?.tokens ?? 0) > 0)
    );
    return { series, totals, ma7, maxVal, runtimeKeys, hostKeys };
  }, [overview, metric]);

  if (loading && !overview) {
    return (
      <div className="mx-auto max-w-6xl p-8 text-center text-xs text-slate-400">
        正在汇总本机与远端历史会话与需求记录...
      </div>
    );
  }
  if (!overview) return null;

  const { summary, syncStatus } = overview;
  const maxHourTurns = Math.max(1, ...overview.hourlyDistribution.map((h) => h.turns));
  const peakHour = overview.hourlyDistribution.reduce(
    (best, cur) => (cur.turns > best.turns ? cur : best),
    { hour: 0, turns: 0 }
  );
  const totalRtTurns = Math.max(1, overview.byRuntime.reduce((s, r) => s + r.completedTurns, 0));
  const totalHostTurns = Math.max(1, overview.byHost.reduce((s, r) => s + r.completedTurns, 0));
  const metricMeta = METRIC_OPTIONS.find((m) => m.key === metric)!;
  const remoteErrorEntries = Object.entries(syncStatus.remoteErrors ?? {});

  // SVG layout constants
  const svgW = 920;
  const svgH = 210;
  const padL = 44;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const barCount = Math.max(1, chartData.series.length);
  const slotW = plotW / barCount;
  const barW = Math.max(1.5, Math.min(24, slotW * 0.72));
  const labelEvery = barCount <= 10 ? 1 : barCount <= 35 ? 5 : barCount <= 95 ? 12 : Math.ceil(barCount / 10);

  const maPoints =
    chartData.series.length >= 2
      ? chartData.ma7
          .map((v, i) => {
            const x = padL + i * slotW + slotW / 2;
            const y = padT + plotH - (v / chartData.maxVal) * plotH;
            return `${x.toFixed(1)},${y.toFixed(1)}`;
          })
          .join(' ')
      : '';

  const canStepNext = Boolean(selectedDate && selectedDate < overview.endDate);

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      {/* Top Toolbar & Filters */}
      <div className="glass-panel space-y-3 rounded-xl px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2 text-sm font-bold text-white">
              <CalendarDays className="h-4 w-4 text-cyan-400" />
              <span>历史使用与战绩看板</span>
              {syncStatus.earliestDate && syncStatus.latestDate && (
                <span className="rounded-md bg-slate-800/90 px-2 py-0.5 font-mono text-[10px] font-medium text-slate-300 ring-1 ring-slate-700">
                  {syncStatus.earliestDate} ~ {syncStatus.latestDate} | {syncStatus.totalRows.toLocaleString()} 条会话日
                </span>
              )}
              {syncStatus.lastLocalSyncAt && (
                <span className="text-[11px] font-normal text-slate-400">
                  最近同步 {formatRelativeTime(syncStatus.lastLocalSyncAt)}
                </span>
              )}
            </div>
            <p className="mt-1 text-xs text-slate-400">
              跨天续聊按真实完成轮次精确切分，已自动对 Botmux 与底层 AGY / Codex 去重，绝不写入第三方数据库。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={syncing}
              onClick={() => void handleSync(false)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:border-cyan-500/50 hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 text-cyan-400 ${syncing ? 'animate-spin' : ''}`} />
              {syncing ? '同步中...' : '同步历史'}
            </button>
            <button
              type="button"
              disabled={syncing}
              onClick={() => void handleSync(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-950/70 px-2.5 py-1.5 text-xs text-slate-300 hover:border-slate-500 hover:text-white disabled:opacity-50"
              title="重新全量扫描本机与远端近 365 天历史与 Git 提交"
            >
              全量回溯
            </button>
            <button
              type="button"
              onClick={() => {
                downloadTextFile(
                  `agenthub-history-${overview.startDate}_to_${overview.endDate}.md`,
                  buildMarkdownReport(overview),
                  'text/markdown;charset=utf-8'
                );
                onToast('已导出 Markdown 周期报告');
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-950/70 px-2.5 py-1.5 text-xs text-slate-300 hover:border-emerald-500/40 hover:text-emerald-200"
            >
              <FileText className="h-3.5 w-3.5" />
              导出 MD
            </button>
            <button
              type="button"
              onClick={() => {
                downloadTextFile(
                  `agenthub-history-${overview.startDate}_to_${overview.endDate}.csv`,
                  buildCsv(overview),
                  'text/csv;charset=utf-8'
                );
                onToast('已导出 CSV 每日明细');
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-950/70 px-2.5 py-1.5 text-xs text-slate-300 hover:border-indigo-500/40 hover:text-indigo-200"
            >
              <Download className="h-3.5 w-3.5" />
              导出 CSV
            </button>
          </div>
        </div>

        {/* Filter Pills Row */}
        <div className="flex flex-wrap items-center gap-2 border-t border-slate-800/80 pt-3 text-xs">
          {/* Time Range */}
          <div className="inline-flex rounded-lg border border-slate-800 bg-slate-950/80 p-0.5">
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                onClick={() => setRange(opt.key)}
                className={`rounded-md px-2.5 py-1 font-mono text-[11px] font-medium transition ${
                  range === opt.key
                    ? 'bg-cyan-500/20 text-cyan-200 ring-1 ring-cyan-400/40'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <span className="h-4 w-px bg-slate-800" />

          {/* Host Filter */}
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => setHostId('all')}
              className={`rounded-md px-2 py-1 text-[11px] transition ${
                hostId === 'all'
                  ? 'bg-slate-800 text-white ring-1 ring-slate-600'
                  : 'text-slate-400 hover:bg-slate-900 hover:text-slate-200'
              }`}
            >
              全部设备
            </button>
            {overview.availableHosts.map((h) => (
              <button
                key={h.id}
                type="button"
                onClick={() => setHostId(h.id)}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] transition ${
                  hostId === h.id
                    ? h.isLocal
                      ? 'bg-cyan-500/20 text-cyan-200 ring-1 ring-cyan-400/40'
                      : 'bg-violet-500/20 text-violet-200 ring-1 ring-violet-400/40'
                    : 'text-slate-400 hover:bg-slate-900 hover:text-slate-200'
                }`}
              >
                {!h.isLocal && <Server className="h-3 w-3 text-violet-400" />}
                {h.label}
              </button>
            ))}
          </div>

          <span className="h-4 w-px bg-slate-800" />

          {/* Runtime Filter */}
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => setRuntime('all')}
              className={`rounded-md px-2 py-1 text-[11px] transition ${
                runtime === 'all'
                  ? 'bg-slate-800 text-white ring-1 ring-slate-600'
                  : 'text-slate-400 hover:bg-slate-900 hover:text-slate-200'
              }`}
            >
              全部 Agent
            </button>
            {overview.availableRuntimes.map((rt) => (
              <button
                key={rt.id}
                type="button"
                onClick={() => setRuntime(rt.id)}
                className={`rounded-md px-2 py-1 text-[11px] transition ${
                  runtime === rt.id
                    ? 'bg-indigo-500/20 text-indigo-200 ring-1 ring-indigo-400/40'
                    : 'text-slate-400 hover:bg-slate-900 hover:text-slate-200'
                }`}
              >
                {RUNTIME_COLORS[rt.id]?.label ?? rt.label}
              </button>
            ))}
          </div>
        </div>

        {remoteErrorEntries.length > 0 && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-200">
            部分远端历史回溯待重试：
            {remoteErrorEntries.map(([id, msg]) => `${id} (${msg})`).join(' | ')}
          </div>
        )}
      </div>

      {/* L1: 6 Honest Summary KPI Cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
        <KpiCard
          label="解决需求 (轮次)"
          value={summary.totalCompletedTurns.toLocaleString()}
          sub={
            summary.peakDay
              ? `日均 ${summary.avgTurnsPerActiveDay} 轮 | 峰值 ${summary.peakDay.date.slice(5)} (${summary.peakDay.completedTurns})`
              : `日均 ${summary.avgTurnsPerActiveDay} 轮`
          }
          accent="emerald"
        />
        <KpiCard
          label="推进会话数"
          value={summary.distinctSessions.toLocaleString()}
          sub={`新开 ${summary.newSessions} | 收尾 ${summary.completedSessions} | 日次 ${summary.sessionDays}`}
          accent="cyan"
        />
        <KpiCard
          label="Git 代码提交"
          value={summary.gitCommits.toLocaleString()}
          sub={
            hostId !== 'all' && hostId !== 'local'
              ? '仅统计本机仓库'
              : runtime !== 'all'
                ? '切换全部 Agent 可见'
                : `活跃 ${summary.activeDays} / ${summary.totalDays} 天`
          }
          accent="amber"
        />
        <KpiCard
          label="Token 总消耗"
          value={fmtTok(summary.tokensTotal)}
          sub={`估算 $${summary.estimatedCostUsd.toFixed(1)}${summary.activeDurationMs > 0 ? ` | 耗时 ${fmtDuration(summary.activeDurationMs)}` : ''}`}
          accent="indigo"
        />
        <KpiCard
          label="连续活跃"
          value={`${summary.currentStreakDays} 天`}
          sub={`历史最长 ${summary.longestStreakDays} 天 | 活跃率 ${summary.totalDays > 0 ? Math.round((summary.activeDays / summary.totalDays) * 100) : 0}%`}
          accent="slate"
        />
        <KpiCard
          label="轮次成功率"
          value={`${summary.successRatePercent}%`}
          sub={`Done ${summary.tasksDone} | 验收 ${summary.inboxAcked} | 自愈 ${summary.realHeals}`}
          accent={summary.successRatePercent >= 95 ? 'emerald' : 'rose'}
        />
      </div>

      {/* GitHub-style 180-day Contribution Heatmap */}
      <SectionCard
        title="近 180 天贡献热力图"
        subtitle="点击任意一天即可在下方下钻当日会话、需求与 Git 提交"
        action={
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <div className="inline-flex rounded-lg border border-slate-800 bg-slate-950/80 p-0.5">
              {METRIC_OPTIONS.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  onClick={() => setMetric(m.key)}
                  className={`rounded px-2 py-0.5 text-[11px] transition ${
                    metric === m.key
                      ? 'bg-slate-800 font-medium text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>
        }
      >
        <div className="space-y-2.5">
          <div className="overflow-x-auto pb-1">
            <div className="inline-block min-w-full">
              {/* Month Labels */}
              <div className="mb-1 ml-7 flex text-[10px] text-slate-500">
                {heatmapGrid.weeks.map((_, col) => {
                  const ml = heatmapGrid.monthLabels.find((x) => x.col === col);
                  return (
                    <div key={col} className="w-[15px] shrink-0 text-left">
                      {ml ? ml.label : ''}
                    </div>
                  );
                })}
              </div>
              <div className="flex items-start gap-1">
                {/* Weekday Axis */}
                <div className="flex w-6 shrink-0 flex-col gap-[3px] text-[9px] leading-[12px] text-slate-500">
                  <span>一</span>
                  <span className="opacity-0">二</span>
                  <span>三</span>
                  <span className="opacity-0">四</span>
                  <span>五</span>
                  <span className="opacity-0">六</span>
                  <span>日</span>
                </div>
                {/* Columns */}
                <div className="flex gap-[3px]">
                  {heatmapGrid.weeks.map((wk, col) => (
                    <div key={col} className="flex flex-col gap-[3px]">
                      {wk.map((cell, row) => {
                        if (!cell) {
                          return <div key={row} className="h-[12px] w-[12px] rounded-[2px]" />;
                        }
                        const v = getHeatValue(cell, metric);
                        const isSel = cell.date === selectedDate;
                        return (
                          <button
                            key={cell.date}
                            type="button"
                            onMouseEnter={() => setHoveredHeat(cell)}
                            onMouseLeave={() => setHoveredHeat((prev) => (prev?.date === cell.date ? null : prev))}
                            onClick={() => handleSelectDate(cell.date, true)}
                            className={`h-[12px] w-[12px] rounded-[2px] border transition ${heatCellClass(
                              v,
                              heatmapGrid.maxVal,
                              metric
                            )} ${isSel ? 'ring-2 ring-white ring-offset-1 ring-offset-slate-950' : 'hover:scale-125'}`}
                            aria-label={`${cell.date}: ${cell.completedTurns} 轮需求, ${cell.activeSessions} 会话`}
                          />
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* Heatmap footer: live hover readout + legend */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
            <div className="font-mono text-slate-300">
              {hoveredHeat ? (
                <span>
                  {hoveredHeat.date} | 需求 <strong className="text-emerald-300">{hoveredHeat.completedTurns}</strong> 轮 | 会话{' '}
                  <strong className="text-cyan-300">{hoveredHeat.activeSessions}</strong> 个 | 提交{' '}
                  <strong className="text-amber-300">{hoveredHeat.gitCommits}</strong> | Token{' '}
                  <strong className="text-indigo-300">{fmtTok(hoveredHeat.tokensTotal)}</strong>
                </span>
              ) : (
                <span className="text-slate-500">
                  当前选中：{selectedDate || overview.endDate}（悬浮查看单日数值，点击格子跳转明细）
                </span>
              )}
            </div>
            <div className="inline-flex items-center gap-1 text-[10px] text-slate-500">
              <span>少</span>
              {[0, 0.12, 0.3, 0.55, 0.9].map((r, i) => (
                <span
                  key={i}
                  className={`h-[10px] w-[10px] rounded-[2px] border ${heatCellClass(r * 10, 10, metric)}`}
                />
              ))}
              <span>多</span>
            </div>
          </div>
        </div>
      </SectionCard>

      {/* Daily Trend Stacked Bar Chart + 7-Day Moving Average */}
      <SectionCard
        title={`每日${metricMeta.label}趋势 (${overview.startDate} ~ ${overview.endDate})`}
        subtitle="点击柱子可下钻当日详情"
        action={
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            {metric !== 'commits' && (
              <div className="inline-flex rounded-lg border border-slate-800 bg-slate-950/80 p-0.5">
                <button
                  type="button"
                  onClick={() => setStackMode('runtime')}
                  className={`rounded px-2 py-0.5 transition ${
                    stackMode === 'runtime' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  按 Agent
                </button>
                <button
                  type="button"
                  onClick={() => setStackMode('host')}
                  className={`rounded px-2 py-0.5 transition ${
                    stackMode === 'host' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  按设备
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={() => setShowMovingAvg((v) => !v)}
              className={`rounded-md border px-2 py-0.5 transition ${
                showMovingAvg
                  ? 'border-cyan-500/40 bg-cyan-500/15 text-cyan-200'
                  : 'border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              7日均线
            </button>
          </div>
        }
      >
        <div className="space-y-3">
          {/* Hover detail ribbon */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="font-mono text-slate-300">
              {hoveredBar ? (
                <span>
                  {hoveredBar.date} | 需求 <strong className="text-emerald-300">{hoveredBar.completedTurns}</strong> | 活跃会话{' '}
                  <strong className="text-cyan-300">{hoveredBar.activeSessions}</strong> (新开 {hoveredBar.newSessions} / 收尾{' '}
                  {hoveredBar.completedSessions}) | 提交 <strong className="text-amber-300">{hoveredBar.gitCommits}</strong> | Token{' '}
                  <strong className="text-indigo-300">{fmtTok(hoveredBar.tokensTotal)}</strong>
                </span>
              ) : (
                <span className="text-slate-500">
                  共 {chartData.series.length} 天 | 峰值 {fmtMetricVal(metric, Math.max(0, ...chartData.totals))} {metricMeta.unit}
                </span>
              )}
            </div>
            {/* Legend */}
            <div className="flex flex-wrap items-center gap-3 text-[10px] text-slate-400">
              {metric === 'commits' ? (
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-xs bg-amber-400" />
                  Git 提交
                </span>
              ) : stackMode === 'runtime' ? (
                chartData.runtimeKeys.map((rk) => (
                  <span key={rk} className="inline-flex items-center gap-1">
                    <span
                      className="h-2 w-2 rounded-xs"
                      style={{ backgroundColor: RUNTIME_COLORS[rk]?.fill ?? '#64748b' }}
                    />
                    {RUNTIME_COLORS[rk]?.label ?? rk}
                  </span>
                ))
              ) : (
                chartData.hostKeys.map((hk) => {
                  const lbl = overview.availableHosts.find((h) => h.id === hk)?.label ?? hk;
                  return (
                    <span key={hk} className="inline-flex items-center gap-1">
                      <span
                        className="h-2 w-2 rounded-xs"
                        style={{ backgroundColor: hostColorMap.get(hk) ?? '#22d3ee' }}
                      />
                      {lbl}
                    </span>
                  );
                })
              )}
              {showMovingAvg && (
                <span className="inline-flex items-center gap-1 text-cyan-300">
                  <span className="h-0.5 w-3 bg-cyan-300" />
                  7日均值
                </span>
              )}
            </div>
          </div>

          {/* Responsive SVG Chart */}
          <div className="w-full overflow-x-auto">
            <svg
              viewBox={`0 0 ${svgW} ${svgH}`}
              className="h-[210px] w-full min-w-[560px] select-none"
              role="img"
              aria-label={`每日${metricMeta.label}趋势图`}
            >
              {/* Horizontal Grid Lines */}
              {[0, 0.25, 0.5, 0.75, 1].map((t) => {
                const y = padT + plotH * (1 - t);
                const val = chartData.maxVal * t;
                return (
                  <g key={t}>
                    <line
                      x1={padL}
                      y1={y}
                      x2={svgW - padR}
                      y2={y}
                      stroke="rgba(148,163,184,0.12)"
                      strokeDasharray={t === 0 ? undefined : '3 3'}
                    />
                    <text
                      x={padL - 6}
                      y={y + 3}
                      textAnchor="end"
                      fontSize="9.5"
                      fill="#64748b"
                      fontFamily="ui-monospace, SFMono-Regular, monospace"
                    >
                      {metric === 'tokens' ? fmtTok(val) : Math.round(val)}
                    </text>
                  </g>
                );
              })}

              {/* Bars */}
              {chartData.series.map((pt, i) => {
                const xCenter = padL + i * slotW + slotW / 2;
                const xBar = xCenter - barW / 2;
                const isSel = pt.date === selectedDate;
                const isHov = hoveredBar?.date === pt.date;

                const segments: Array<{ key: string; val: number; color: string }> = [];
                if (metric === 'commits') {
                  if (pt.gitCommits > 0) {
                    segments.push({ key: 'commits', val: pt.gitCommits, color: '#fbbf24' });
                  }
                } else if (stackMode === 'runtime') {
                  for (const rk of chartData.runtimeKeys) {
                    const slot = pt.byRuntime[rk];
                    if (!slot) continue;
                    const v = metric === 'turns' ? slot.turns : metric === 'sessions' ? slot.sessions : slot.tokens;
                    if (v > 0) {
                      segments.push({ key: rk, val: v, color: RUNTIME_COLORS[rk]?.fill ?? '#64748b' });
                    }
                  }
                } else {
                  for (const hk of chartData.hostKeys) {
                    const slot = pt.byHost[hk];
                    if (!slot) continue;
                    const v = metric === 'turns' ? slot.turns : metric === 'sessions' ? slot.sessions : slot.tokens;
                    if (v > 0) {
                      segments.push({ key: hk, val: v, color: hostColorMap.get(hk) ?? '#22d3ee' });
                    }
                  }
                }

                let accY = padT + plotH;
                return (
                  <g
                    key={pt.date}
                    className="cursor-pointer"
                    onMouseEnter={() => setHoveredBar(pt)}
                    onMouseLeave={() => setHoveredBar((prev) => (prev?.date === pt.date ? null : prev))}
                    onClick={() => handleSelectDate(pt.date, true)}
                  >
                    {/* Hit target */}
                    <rect
                      x={padL + i * slotW}
                      y={padT}
                      width={slotW}
                      height={plotH}
                      fill={isSel ? 'rgba(34,211,238,0.09)' : isHov ? 'rgba(148,163,184,0.07)' : 'transparent'}
                    />
                    {segments.map((seg) => {
                      const h = Math.max(1, (seg.val / chartData.maxVal) * plotH);
                      accY -= h;
                      return (
                        <rect
                          key={seg.key}
                          x={xBar}
                          y={accY}
                          width={barW}
                          height={h}
                          rx={barW >= 6 ? 1.5 : 0}
                          fill={seg.color}
                          opacity={isSel || isHov || (!hoveredBar) ? 0.92 : 0.48}
                        />
                      );
                    })}
                    {isSel && (
                      <line
                        x1={xCenter}
                        y1={padT}
                        x2={xCenter}
                        y2={padT + plotH}
                        stroke="rgba(224,242,254,0.45)"
                        strokeDasharray="2 2"
                      />
                    )}
                    {(i % labelEvery === 0 || i === chartData.series.length - 1) && (
                      <text
                        x={xCenter}
                        y={svgH - 7}
                        textAnchor="middle"
                        fontSize="9.5"
                        fill={isSel ? '#67e8f9' : '#64748b'}
                        fontFamily="ui-monospace, SFMono-Regular, monospace"
                      >
                        {pt.date.slice(5)}
                      </text>
                    )}
                  </g>
                );
              })}

              {/* 7-Day Moving Average Line */}
              {showMovingAvg && maPoints && (
                <polyline
                  fill="none"
                  stroke="#67e8f9"
                  strokeWidth="1.8"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  points={maPoints}
                  pointerEvents="none"
                />
              )}
            </svg>
          </div>
        </div>
      </SectionCard>

      {/* Two-Column Breakdown: Runtime/Host/24h Distribution vs Top Projects */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="space-y-4">
          <SectionCard title="Runtime 与设备分布" subtitle="按解决需求轮次排序，会话数为去重独立会话">
            <div className="space-y-4">
              {/* By Runtime */}
              <div className="space-y-2">
                <div className="text-[11px] font-medium text-slate-400">按 Agent Runtime</div>
                {overview.byRuntime.length === 0 ? (
                  <div className="text-xs text-slate-500">当前筛选范围内暂无数据</div>
                ) : (
                  overview.byRuntime.map((r) => {
                    const pct = Math.round((r.completedTurns / totalRtTurns) * 1000) / 10;
                    const sty = RUNTIME_COLORS[r.key];
                    return (
                      <div key={r.key} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="inline-flex items-center gap-2 text-slate-200">
                            <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset ${sty?.badge ?? 'bg-slate-800 text-slate-300 ring-slate-700'}`}>
                              {sty?.label ?? r.label}
                            </span>
                            <span className="text-[11px] text-slate-400">
                              {r.sessions} 会话 | {r.activeDays} 天
                            </span>
                          </span>
                          <span className="font-mono text-[11px] text-slate-200">
                            {r.completedTurns.toLocaleString()} 轮 ({pct}%) | {fmtTok(r.tokensTotal)}
                          </span>
                        </div>
                        <div className="h-1.5 overflow-hidden rounded-full bg-slate-800/90">
                          <div
                            className={`h-full rounded-full ${sty?.bar ?? 'bg-slate-400'}`}
                            style={{ width: `${Math.max(pct > 0 ? 2 : 0, pct)}%` }}
                          />
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {/* By Host */}
              <div className="space-y-2 border-t border-slate-800/80 pt-3">
                <div className="text-[11px] font-medium text-slate-400">按执行设备</div>
                {overview.byHost.length === 0 ? (
                  <div className="text-xs text-slate-500">暂无设备记录</div>
                ) : (
                  overview.byHost.map((h) => {
                    const pct = Math.round((h.completedTurns / totalHostTurns) * 1000) / 10;
                    const color = hostColorMap.get(h.key) ?? '#22d3ee';
                    return (
                      <div key={h.key} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="inline-flex items-center gap-1.5 text-slate-200">
                            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
                            <span>{h.label}</span>
                            <span className="text-[11px] text-slate-400">
                              {h.sessions} 会话 | {h.activeDays} 天
                            </span>
                          </span>
                          <span className="font-mono text-[11px] text-slate-200">
                            {h.completedTurns.toLocaleString()} 轮 ({pct}%) | {fmtTok(h.tokensTotal)}
                          </span>
                        </div>
                        <div className="h-1.5 overflow-hidden rounded-full bg-slate-800/90">
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `${Math.max(pct > 0 ? 2 : 0, pct)}%`,
                              backgroundColor: color,
                            }}
                          />
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </SectionCard>

          {/* 24h Distribution */}
          <SectionCard
            title="24 小时活跃时段分布"
            subtitle={
              peakHour.turns > 0
                ? `高峰时段 ${String(peakHour.hour).padStart(2, '0')}:00–${String((peakHour.hour + 1) % 24).padStart(2, '0')}:00 (${peakHour.turns} 轮)`
                : 'Asia/Shanghai 时区'
            }
          >
            <div className="flex h-28 items-end gap-1 pt-2">
              {overview.hourlyDistribution.map((h) => {
                const pct = h.turns > 0 ? Math.max(6, (h.turns / maxHourTurns) * 100) : 2;
                const isPeak = peakHour.turns > 0 && h.hour === peakHour.hour;
                return (
                  <div
                    key={h.hour}
                    className="group flex flex-1 flex-col items-center justify-end gap-1"
                    title={`${String(h.hour).padStart(2, '0')}:00 | ${h.turns} 轮`}
                  >
                    <div
                      className={`w-full rounded-t-xs transition ${
                        h.turns === 0
                          ? 'bg-slate-800/60'
                          : isPeak
                            ? 'bg-cyan-400'
                            : 'bg-indigo-500/75 group-hover:bg-cyan-300'
                      }`}
                      style={{ height: `${pct}%` }}
                    />
                    <span className="font-mono text-[9px] text-slate-500">
                      {h.hour % 3 === 0 ? String(h.hour).padStart(2, '0') : ''}
                    </span>
                  </div>
                );
              })}
            </div>
          </SectionCard>
        </div>

        {/* Top Active Projects */}
        <SectionCard
          title="Top 活跃项目 / 工作区"
          subtitle={`展示当前时间范围内需求轮次最多的前 ${overview.topProjects.length} 个目录`}
        >
          {overview.topProjects.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-500">暂无工作区记录</div>
          ) : (
            <div className="space-y-2.5">
              {overview.topProjects.map((p, idx) => {
                const maxProjTurns = Math.max(1, overview.topProjects[0].completedTurns);
                const wPct = Math.max(3, (p.completedTurns / maxProjTurns) * 100);
                return (
                  <div
                    key={`${p.hostLabel}:${p.workspacePath}`}
                    className="rounded-lg border border-slate-800/80 bg-slate-950/60 px-3 py-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="w-4 shrink-0 font-mono text-[10px] text-slate-500">
                          {idx + 1}
                        </span>
                        <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
                        <span className="truncate text-xs font-medium text-slate-100" title={p.workspacePath}>
                          {p.projectName}
                        </span>
                        <span className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                          {p.hostLabel}
                        </span>
                      </div>
                      <span className="shrink-0 font-mono text-xs font-semibold text-emerald-300">
                        {p.completedTurns} 轮
                      </span>
                    </div>
                    <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-slate-800">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-cyan-500 to-emerald-400"
                        style={{ width: `${wPct}%` }}
                      />
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] text-slate-400">
                      <span>
                        {p.sessions} 会话 | {p.activeDays} 天
                        {p.gitCommits > 0 ? ` | ${p.gitCommits} 提交` : ''}
                      </span>
                      <span>
                        {fmtTok(p.tokensTotal)} tok | 最近 {p.lastDate.slice(5)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </SectionCard>
      </div>

      {/* Single-Day Drill-Down Panel */}
      <div ref={detailRef}>
        <SectionCard
          title={`单日明细下钻：${selectedDate || overview.endDate}`}
          subtitle="展示该日实际推进过的全部会话、需求轮次、结论摘要与 Git 提交"
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => handleSelectDate(shiftDate(selectedDate || overview.endDate, -1))}
                className="rounded-md border border-slate-700 bg-slate-900 p-1 text-slate-300 hover:border-slate-500 hover:text-white"
                title="前一天"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <input
                type="date"
                value={selectedDate || overview.endDate}
                max={overview.endDate}
                onChange={(e) => {
                  if (e.target.value) handleSelectDate(e.target.value);
                }}
                className="rounded-md border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-slate-200 focus:border-cyan-400 focus:outline-none"
              />
              <button
                type="button"
                disabled={!canStepNext}
                onClick={() => handleSelectDate(shiftDate(selectedDate || overview.endDate, 1))}
                className="rounded-md border border-slate-700 bg-slate-900 p-1 text-slate-300 hover:border-slate-500 hover:text-white disabled:opacity-40"
                title="后一天"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
              {onOpenDigestDate && selectedDate && (
                <button
                  type="button"
                  onClick={() => onOpenDigestDate(selectedDate)}
                  className="ml-1 inline-flex items-center gap-1 rounded-md border border-cyan-500/35 bg-cyan-500/10 px-2.5 py-1 text-[11px] font-medium text-cyan-200 hover:bg-cyan-500/20"
                >
                  <ExternalLink className="h-3 w-3" />
                  打开当日复盘
                </button>
              )}
            </div>
          }
        >
          {loadingDay && !dayDetail ? (
            <div className="py-8 text-center text-xs text-slate-400">正在加载当日明细...</div>
          ) : !dayDetail ? (
            <div className="py-8 text-center text-xs text-slate-500">暂无该日记录</div>
          ) : (
            <div className="space-y-4">
              {/* Day Metric Strip */}
              <div className="flex flex-wrap gap-2 font-mono text-[11px]">
                <span className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-emerald-200">
                  解决需求 {dayDetail.summary.completedTurns} 轮
                </span>
                <span className="rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-1 text-cyan-200">
                  活跃会话 {dayDetail.summary.activeSessions} (新开 {dayDetail.summary.newSessions} / 收尾 {dayDetail.summary.completedSessions})
                </span>
                {dayDetail.summary.failedTurns > 0 && (
                  <span className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-rose-200">
                    失败/中断 {dayDetail.summary.failedTurns}
                  </span>
                )}
                <span className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-amber-200">
                  Git 提交 {dayDetail.summary.gitCommits}
                </span>
                <span className="rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-1 text-indigo-200">
                  Token {fmtTok(dayDetail.summary.tokensTotal)} (${dayDetail.summary.estimatedCostUsd.toFixed(2)})
                </span>
                {dayDetail.summary.activeDurationMs > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-slate-300">
                    <Clock className="h-3 w-3" />
                    {fmtDuration(dayDetail.summary.activeDurationMs)}
                  </span>
                )}
                {(dayDetail.summary.tasksDone > 0 || dayDetail.ackedCount > 0) && (
                  <span className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-slate-300">
                    Done {dayDetail.summary.tasksDone} | 已验收 {dayDetail.ackedCount}
                  </span>
                )}
              </div>

              {/* Sessions List */}
              {dayDetail.sessions.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-800 py-8 text-center text-xs text-slate-500">
                  {dayDetail.date} 当日没有符合筛选条件的 Agent 会话记录。
                </div>
              ) : (
                <div className="space-y-2">
                  {dayDetail.sessions.map((s) => {
                    const rtStyle = RUNTIME_COLORS[s.runtime];
                    const isRemote = s.hostId !== 'local';
                    return (
                      <div
                        key={`${s.hostId}:${s.runtime}:${s.sessionId}`}
                        className="rounded-xl border border-slate-800/90 bg-slate-950/65 px-4 py-3 transition hover:border-slate-700"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ring-1 ring-inset ${
                                  rtStyle?.badge ?? 'bg-slate-800 text-slate-300 ring-slate-700'
                                }`}
                              >
                                {rtStyle?.label ?? s.runtime.toUpperCase()}
                              </span>
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10px] ring-1 ring-inset ${
                                  isRemote
                                    ? 'bg-violet-500/15 text-violet-200 ring-violet-400/35'
                                    : 'bg-slate-800 text-slate-300 ring-slate-700'
                                }`}
                              >
                                {s.hostLabel}
                              </span>
                              {s.isNew && (
                                <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 text-[10px] text-cyan-300">
                                  新开
                                </span>
                              )}
                              {s.isFinalDay && (
                                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300">
                                  收尾
                                </span>
                              )}
                              <span className="truncate text-xs font-semibold text-white">
                                {s.title}
                              </span>
                            </div>

                            {(s.lastConclusion || s.samplePrompt) && (
                              <p className="line-clamp-2 text-[11px] leading-relaxed text-slate-300">
                                {s.lastConclusion || s.samplePrompt}
                              </p>
                            )}

                            <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-slate-500">
                              {s.projectName && <span>{s.projectName}</span>}
                              {s.model && <span>| {s.model}</span>}
                              {s.durationMs > 0 && <span>| 耗时 {fmtDuration(s.durationMs)}</span>}
                              <span>| {fmtTok(s.tokensTotal)} tok</span>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            <div className="text-right font-mono">
                              <div className="text-xs font-bold text-emerald-300">
                                {s.turnsCompleted} 轮
                              </div>
                              {s.turnsFailed > 0 && (
                                <div className="text-[10px] text-rose-400">
                                  失败 {s.turnsFailed}
                                </div>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() => void openTranscriptDrawer(s)}
                              className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] text-slate-200 hover:border-cyan-500/50 hover:text-white"
                            >
                              记录
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Git Commits on Selected Day */}
              {dayDetail.commits.length > 0 && (
                <div className="space-y-2 border-t border-slate-800/80 pt-3">
                  <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                    <GitCommit className="h-3.5 w-3.5 text-amber-400" />
                    当日 Git 提交 ({dayDetail.commits.length})
                  </div>
                  <div className="grid grid-cols-1 gap-1.5 md:grid-cols-2">
                    {dayDetail.commits.slice(0, 20).map((c) => (
                      <div
                        key={`${c.repoName}:${c.hash}`}
                        className="flex items-center gap-2 rounded-lg border border-slate-800/80 bg-slate-950/60 px-3 py-1.5 text-[11px]"
                      >
                        <span className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                          {c.hash}
                        </span>
                        <span className="shrink-0 text-[10px] text-cyan-300">{c.repoName}</span>
                        <span className="min-w-0 flex-1 truncate text-slate-200" title={c.subject}>
                          {c.subject}
                        </span>
                        {c.time && (
                          <span className="shrink-0 font-mono text-[10px] text-slate-500">
                            {c.time}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Tasks marked Done on Selected Day */}
              {dayDetail.tasksDoneList.length > 0 && (
                <div className="space-y-2 border-t border-slate-800/80 pt-3">
                  <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                    <Sparkles className="h-3.5 w-3.5 text-emerald-400" />
                    当日闭环任务 ({dayDetail.tasksDoneList.length})
                  </div>
                  <div className="space-y-1.5">
                    {dayDetail.tasksDoneList.map((t) => (
                      <div
                        key={t.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-3 py-1.5 text-xs"
                      >
                        <span className="text-slate-100">{t.title}</span>
                        <div className="flex items-center gap-1.5">
                          <Badge value={t.priority} />
                          <Badge value="Done" />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </SectionCard>
      </div>

      {/* Transcript Inspection Modal */}
      {drawer && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-end bg-black/60 backdrop-blur-xs"
          onClick={() => setDrawer(null)}
        >
          <div
            className="flex h-full w-full max-w-xl flex-col border-l border-slate-800 bg-[#0b101b] p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-slate-800 pb-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge value={drawer.item.runtime === 'agy' ? 'busy' : 'completed'} label={RUNTIME_COLORS[drawer.item.runtime]?.label ?? drawer.item.runtime} />
                  <span className="text-[11px] text-slate-400">
                    {drawer.item.hostLabel} | {drawer.item.date} | {drawer.item.turnsCompleted} 轮
                  </span>
                </div>
                <h3 className="mt-1 truncate text-sm font-bold text-white">{drawer.item.title}</h3>
                {drawer.item.workspacePath && (
                  <p className="mt-0.5 truncate font-mono text-[10px] text-slate-500">
                    {drawer.item.workspacePath}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setDrawer(null)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 flex-1 space-y-3 overflow-y-auto pr-1 text-xs">
              {drawer.item.samplePrompt && (
                <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-3">
                  <div className="text-[10px] font-medium text-cyan-300">当日代表提问</div>
                  <p className="mt-1 whitespace-pre-wrap text-slate-200">{drawer.item.samplePrompt}</p>
                </div>
              )}
              {drawer.item.lastConclusion && (
                <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/5 p-3">
                  <div className="text-[10px] font-medium text-emerald-300">当日最后结论</div>
                  <p className="mt-1 whitespace-pre-wrap text-slate-200">{drawer.item.lastConclusion}</p>
                </div>
              )}

              <div className="border-t border-slate-800 pt-3">
                <div className="mb-2 text-[11px] font-semibold text-slate-300">最近对话轨迹</div>
                {drawer.loading ? (
                  <div className="py-6 text-center text-slate-400">正在读取 transcript...</div>
                ) : drawer.error ? (
                  <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3 text-slate-400">
                    {drawer.error}
                  </div>
                ) : drawer.lines.length === 0 ? (
                  <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3 text-slate-500">
                    暂无更多原始轨迹行。
                  </div>
                ) : (
                  <div className="space-y-1.5 font-mono text-[11px] leading-relaxed">
                    {drawer.lines.map((ln, idx) => (
                      <div
                        key={idx}
                        className="rounded-lg border border-slate-800/80 bg-slate-950/70 px-3 py-2 whitespace-pre-wrap text-slate-200"
                      >
                        {ln}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
