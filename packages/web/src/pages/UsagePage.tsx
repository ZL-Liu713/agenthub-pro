import React, { useEffect, useState } from 'react';
import { RefreshCw, BarChart3, Flame, Database, Gauge } from 'lucide-react';
import type { UsageSummary } from '@agenthub/shared';
import { api, formatRelativeTime } from '../api/client';
import { Badge, KpiCard, SectionCard } from '../components/UiParts';

function fmtTok(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function UsagePage({ refreshSignal }: { refreshSignal: number }) {
  const [data, setData] = useState<UsageSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const load = async (force = false) => {
    if (force) setRefreshing(true);
    else setLoading(true);
    try {
      setData(force ? await api.refreshUsage() : await api.getUsage());
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    void load(false);
  }, [refreshSignal]);

  if (loading && !data) {
    return <div className="p-8 text-sm text-slate-500">正在聚合本机 AGY / Botmux / Codex 用量数据...</div>;
  }
  if (!data) return null;

  const maxDaily = Math.max(1, ...data.dailySeries.map((d) => d.totalTokens));
  const maxModel = Math.max(1, ...data.byModel.map((m) => m.totalTokens));
  const budgetPct = Math.min(100, Math.round((data.todayTokens / Math.max(1, data.dailyBudgetTokens)) * 100));

  return (
    <div className="space-y-6">
      {/* KPI cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard
          label="今日总消耗 Token"
          value={fmtTok(data.todayTokens)}
          sub={`今日 ${data.todayTurns} 轮 · 参考估算 $${data.todayEstimatedCostUsd.toFixed(2)}`}
          accent={budgetPct >= 80 ? 'rose' : 'indigo'}
        />
        <KpiCard
          label="近 7 天消耗 Token"
          value={fmtTok(data.last7dTokens)}
          sub={`7日参考等值费用 $${data.last7dEstimatedCostUsd.toFixed(2)}`}
          accent="emerald"
        />
        <KpiCard
          label="近 30 天 / 累计总量"
          value={fmtTok(data.last30dTokens)}
          sub={`历史累计 ${fmtTok(data.allTimeTokens)} · 30日估算 $${data.last30dEstimatedCostUsd.toFixed(2)}`}
          accent="amber"
        />
        <KpiCard
          label="30 天 Prompt Cache 命中率"
          value={`${data.cacheHitRate30d}%`}
          sub={`已自动去重 ${data.dedupedBotmuxAgySessions} 个 Botmux↔AGY 重叠会话`}
          accent="slate"
        />
      </div>

      {/* Daily Budget Gauge */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-semibold text-slate-200">
            <Gauge className="h-4 w-4 text-indigo-600" />
            今日用量参考水位（阈值 {fmtTok(data.dailyBudgetTokens)}）
          </span>
          <div className="flex items-center gap-3">
            <span className="font-semibold text-slate-300">{budgetPct}%</span>
            <button
              disabled={refreshing}
              onClick={() => void load(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1 text-xs font-medium text-slate-300 hover:bg-slate-950/70 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              重新统计
            </button>
          </div>
        </div>
        <div className="mt-2.5 h-2.5 w-full overflow-hidden rounded-full bg-slate-800/80">
          <div
            className={`h-full rounded-full transition-all ${
              budgetPct >= 90 ? 'bg-rose-500' : budgetPct >= 65 ? 'bg-amber-500' : 'bg-indigo-600'
            }`}
            style={{ width: `${Math.max(2, budgetPct)}%` }}
          />
        </div>
        <p className="mt-2 text-[11px] text-slate-400">
          统计时区：{data.timezone} · 更新于 {formatRelativeTime(data.generatedAt)} · 费用为按公开标准单价折算的等值参考值（内部配额不实际扣费）。
        </p>
      </div>

      {/* 14-day Stacked Trend Chart */}
      <SectionCard
        title="近 14 天每日 Token 消耗趋势"
        subtitle="分运行时堆叠：靛蓝 = AGY 直连 · 翠绿 = Botmux 飞书托管 · 琥珀 = Codex"
        action={
          <div className="flex items-center gap-3 text-[11px] text-slate-400">
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-xs bg-indigo-500" /> AGY 直连
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-xs bg-emerald-500" /> Botmux
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-xs bg-amber-500" /> Codex
            </span>
          </div>
        }
      >
        <div className="grid grid-cols-14 items-end gap-1.5 pt-4" style={{ minHeight: 190 }}>
          {data.dailySeries.map((pt) => {
            const totalH = pt.totalTokens > 0 ? Math.max(6, Math.round((pt.totalTokens / maxDaily) * 140)) : 2;
            const agyPct = pt.totalTokens > 0 ? (pt.agyTokens / pt.totalTokens) * 100 : 0;
            const botPct = pt.totalTokens > 0 ? (pt.botmuxTokens / pt.totalTokens) * 100 : 0;
            const codexPct = pt.totalTokens > 0 ? (pt.codexTokens / pt.totalTokens) * 100 : 0;
            return (
              <div
                key={pt.date}
                title={`${pt.date}\n总计: ${fmtTok(pt.totalTokens)} (${pt.turns} 轮)\nAGY直连: ${fmtTok(pt.agyTokens)}\nBotmux: ${fmtTok(pt.botmuxTokens)}\nCodex: ${fmtTok(pt.codexTokens)}\n参考费用: $${pt.estimatedCostUsd.toFixed(2)}`}
                className="group flex flex-col items-center gap-1.5"
              >
                <span className="text-[10px] font-medium text-slate-500 opacity-80 group-hover:font-bold group-hover:text-slate-100">
                  {pt.totalTokens > 0 ? fmtTok(pt.totalTokens) : ''}
                </span>
                <div
                  className="flex w-full max-w-8 flex-col-reverse overflow-hidden rounded-t-md bg-slate-800/80"
                  style={{ height: totalH }}
                >
                  {agyPct > 0 && <div className="w-full bg-indigo-500" style={{ height: `${agyPct}%` }} />}
                  {botPct > 0 && <div className="w-full bg-emerald-500" style={{ height: `${botPct}%` }} />}
                  {codexPct > 0 && <div className="w-full bg-amber-500" style={{ height: `${codexPct}%` }} />}
                </div>
                <span className="text-[10px] text-slate-400">{pt.date.slice(5)}</span>
              </div>
            );
          })}
        </div>
      </SectionCard>

      {/* By Runtime Breakdown */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {data.byRuntime.map((rt) => (
          <div
            key={rt.runtime}
            className="glass-panel rounded-xl p-4 transition-colors hover:border-slate-600/80"
          >
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold text-slate-100">{rt.label}</span>
              <Badge value={rt.todayTokens > 0 ? 'busy' : 'idle'} label={`今日 ${fmtTok(rt.todayTokens)}`} />
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
              <div className="rounded-lg bg-slate-950/70 p-2.5">
                <div className="text-[11px] text-slate-500">近 7 天</div>
                <div className="mt-0.5 text-base font-bold text-slate-100">{fmtTok(rt.last7dTokens)}</div>
              </div>
              <div className="rounded-lg bg-slate-950/70 p-2.5">
                <div className="text-[11px] text-slate-500">累计总量</div>
                <div className="mt-0.5 text-base font-bold text-slate-100">{fmtTok(rt.totalTokens)}</div>
              </div>
            </div>
            <div className="mt-3 space-y-1 text-[11px] text-slate-400">
              <div className="flex justify-between">
                <span>会话 / 轮次</span>
                <span className="font-medium">{rt.sessions} 会话 · {rt.turns} 轮</span>
              </div>
              <div className="flex justify-between">
                <span>Input / Output</span>
                <span className="font-mono">{fmtTok(rt.inputTokens)} / {fmtTok(rt.outputTokens)}</span>
              </div>
              <div className="flex justify-between">
                <span>Cache Read (命中率)</span>
                <span className="font-mono">{fmtTok(rt.cacheReadTokens)} ({rt.cacheHitRate}%)</span>
              </div>
              <div className="flex justify-between">
                <span>近 30 天参考费用</span>
                <span className="font-semibold text-slate-200">${rt.estimatedCostUsd30d.toFixed(2)}</span>
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Bottom 2-column: By Model & Top Sessions */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <SectionCard
          title="按模型消耗分布（Top 15）"
          subtitle="汇总本机所有运行时的模型调用占比"
          action={<BarChart3 className="h-4 w-4 text-slate-400" />}
        >
          <div className="space-y-3">
            {data.byModel.map((m) => {
              const pct = Math.max(3, Math.round((m.totalTokens / maxModel) * 100));
              return (
                <div key={`${m.runtime}:${m.model}`} className="space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="rounded bg-slate-900 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-white">
                        {m.runtime}
                      </span>
                      <span className="truncate font-semibold text-slate-200">{m.model}</span>
                    </div>
                    <span className="shrink-0 font-mono text-slate-400">
                      {fmtTok(m.totalTokens)} · ${m.estimatedCostUsd.toFixed(2)}
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800/80">
                    <div
                      className={`h-full rounded-full ${
                        m.runtime === 'agy'
                          ? 'bg-indigo-500'
                          : m.runtime === 'botmux'
                            ? 'bg-emerald-500'
                            : 'bg-amber-500'
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </SectionCard>

        <SectionCard
          title="近 30 天高消耗会话榜（Top 12）"
          subtitle="快速定位哪些长会话或任务消耗最多 Token"
          action={<Flame className="h-4 w-4 text-amber-500" />}
        >
          <div className="divide-y divide-slate-800/70">
            {data.topSessions.map((s) => (
              <div key={s.id} className="flex items-start justify-between gap-3 py-2.5 text-xs">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="rounded bg-slate-900 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-white">
                      {s.runtime}
                    </span>
                    <span className="truncate font-medium text-slate-100">{s.title}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-slate-500">
                    <span>{s.model}</span>
                    <span>· In {fmtTok(s.inputTokens)}</span>
                    <span>· Cache {fmtTok(s.cacheReadTokens)}</span>
                    <span>· Out {fmtTok(s.outputTokens)}</span>
                  </div>
                </div>
                <div className="shrink-0 text-right">
                  <div className="font-mono font-bold text-slate-100">{fmtTok(s.totalTokens)}</div>
                  <div className="text-[10px] text-slate-400">{formatRelativeTime(s.lastActivityAt)}</div>
                </div>
              </div>
            ))}
          </div>
        </SectionCard>
      </div>
    </div>
  );
}
