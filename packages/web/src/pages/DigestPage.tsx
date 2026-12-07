import React, { useEffect, useState } from 'react';
import {
  Bell,
  Calendar,
  Copy,
  FolderOpen,
  GitCommit,
  RefreshCw,
  Save,
  Send,
  AlertCircle,
} from 'lucide-react';
import type { DailyDigestReport, PlatformSettings } from '@agenthub/shared';
import { api, formatRelativeTime } from '../api/client';
import { Badge, SectionCard } from '../components/UiParts';

function fmtTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
  return String(n);
}

function getTodayShanghai(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export function DigestPage({
  refreshSignal,
  onToast,
  initialDate,
}: {
  refreshSignal: number;
  onToast: (msg: string) => void;
  initialDate?: string | null;
}) {
  const [date, setDate] = useState(() => initialDate || getTodayShanghai());
  const [report, setReport] = useState<DailyDigestReport | null>(null);
  const [settings, setSettings] = useState<PlatformSettings | null>(null);
  const [pushing, setPushing] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (initialDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDate)) {
      setDate(initialDate);
    }
  }, [initialDate]);

  const load = async () => {
    const [d, s] = await Promise.all([api.getDigest(date), api.getSettings()]);
    setReport(d);
    setSettings(s.settings);
  };

  useEffect(() => {
    void load();
  }, [date, refreshSignal]);

  const handlePush = async () => {
    setPushing(true);
    try {
      const res = await api.pushDigest(date);
      setReport(res.report);
      onToast(
        res.ok
          ? `今日战报 (${date}) 已推送至飞书机器人`
          : `推送未完成：${res.reason ?? '请检查 Botmux 配置'}`
      );
    } finally {
      setPushing(false);
    }
  };

  const handleSaveSettings = async () => {
    if (!settings) return;
    setSaving(true);
    try {
      const res = await api.updateSettings({
        notifyOnSessionComplete: settings.notifyOnSessionComplete,
        notifyOnWaitingInput: settings.notifyOnWaitingInput,
        notifyOnDaemonDown: settings.notifyOnDaemonDown,
        notifyOnTokenSpike: settings.notifyOnTokenSpike,
        tokenSpikeThreshold10m: settings.tokenSpikeThreshold10m,
        dailyDigestEnabled: settings.dailyDigestEnabled,
        dailyDigestHour: settings.dailyDigestHour,
        dailyDigestMinute: settings.dailyDigestMinute,
      });
      setSettings(res.settings);
      onToast('飞书机器人精准推送与日报设置已保存');
    } finally {
      setSaving(false);
    }
  };

  const maxSessionTok = Math.max(
    1,
    ...(report?.topTokenSessions.map((t) => t.tokens) ?? [1])
  );

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      {/* Top toolbar */}
      <div className="glass-panel flex flex-wrap items-center justify-between gap-3 rounded-xl px-5 py-4">
        <div>
          <div className="flex items-center gap-2 text-sm font-bold text-white">
            <span>每日 Agent 产出复盘</span>
            {report?.pushedAt && (
              <Badge
                value="healthy"
                label={`已推送 ${new Date(report.pushedAt).toLocaleTimeString('zh-CN', {
                  hour: '2-digit',
                  minute: '2-digit',
                  hour12: false,
                })}`}
              />
            )}
          </div>
          <p className="mt-1 text-xs text-slate-300">
            {report?.headline ?? '正在汇总今日会话、代码提交与 Token 归因...'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950/80 px-2.5 py-1.5 text-xs text-slate-200">
            <Calendar className="h-3.5 w-3.5 text-slate-400" />
            <input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="bg-transparent text-xs outline-none"
            />
          </label>
          <button
            onClick={() => void load()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
          >
            <RefreshCw className="h-3.5 w-3.5" /> 刷新
          </button>
          {report && (
            <button
              onClick={async () => {
                await navigator.clipboard.writeText(report.markdownBody);
                onToast('已复制战报 Markdown');
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
            >
              <Copy className="h-3.5 w-3.5" /> 复制
            </button>
          )}
          <button
            disabled={pushing || !report}
            onClick={() => void handlePush()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" />
            {pushing ? '推送中...' : '推到飞书 Bot'}
          </button>
        </div>
      </div>

      {/* 4 Summary Metrics */}
      {report && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <div className="glass-panel rounded-xl p-4">
            <div className="text-xs text-slate-400">活跃 / 完成会话</div>
            <div className="mt-1 font-mono text-2xl font-bold text-white">
              {report.metrics.activeSessionsToday} / {report.metrics.completedSessionsToday}
            </div>
            <div className="mt-1 text-[11px] text-slate-400">
              {report.byRuntime.map((r) => `${r.runtime.toUpperCase()} ${r.sessions}`).join(' | ') ||
                '无活跃会话'}
            </div>
          </div>
          <div className="glass-panel rounded-xl p-4">
            <div className="text-xs text-slate-400">Git 提交 / 仓库</div>
            <div className="mt-1 font-mono text-2xl font-bold text-emerald-300">
              {report.metrics.commitsToday} / {report.metrics.reposTouched}
            </div>
            <div className="mt-1 text-[11px] text-slate-400">
              任务标记完成 {report.metrics.tasksDoneToday} 项
            </div>
          </div>
          <div className="glass-panel rounded-xl p-4">
            <div className="text-xs text-slate-400">今日 Token 消耗</div>
            <div className="mt-1 font-mono text-2xl font-bold text-cyan-300">
              {fmtTokens(report.metrics.todayTokens)}
            </div>
            <div className="mt-1 text-[11px] text-slate-400">
              缓存命中 {report.metrics.cacheHitRate30d.toFixed(0)}% | 约 $
              {report.metrics.todayEstimatedCostUsd.toFixed(2)}
            </div>
          </div>
          <div className="glass-panel rounded-xl p-4">
            <div className="text-xs text-slate-400">待拍板 / 真实自愈</div>
            <div className="mt-1 font-mono text-2xl font-bold text-amber-300">
              {report.metrics.pendingHumanCount} / {report.metrics.realHealsToday}
            </div>
            <div className="mt-1 text-[11px] text-slate-400">
              离线服务 {report.metrics.servicesDownCount} 个
            </div>
          </div>
        </div>
      )}

      {/* Main 2-column content */}
      {report && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          <div className="space-y-5 lg:col-span-7">
            <SectionCard
              title={`代码产出 (${report.repoActivity.length} 个仓库)`}
              subtitle="自动扫描当日活跃会话关联的本地 Git 仓库与 ~/projects"
            >
              {report.repoActivity.length === 0 ? (
                <p className="text-xs text-slate-500">该日期暂无检测到新的代码提交或未提交改动。</p>
              ) : (
                <div className="space-y-3">
                  {report.repoActivity.map((repo) => (
                    <div
                      key={repo.repoPath}
                      className="rounded-lg border border-slate-800 bg-slate-950/60 p-3.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <GitCommit className="h-4 w-4 text-emerald-400" />
                          <span className="text-xs font-semibold text-slate-100">
                            {repo.repoName}
                          </span>
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                            {repo.branch}
                          </span>
                          {repo.commitsToday > 0 && (
                            <span className="text-[11px] text-emerald-300">
                              {repo.commitsToday} 提交
                            </span>
                          )}
                          {repo.dirtyFiles > 0 && (
                            <span className="text-[11px] text-amber-300">
                              {repo.dirtyFiles} 未提交
                            </span>
                          )}
                        </div>
                        <button
                          onClick={async () => {
                            const r = await api.openLocal({
                              kind: 'dir',
                              workspacePath: repo.repoPath,
                            });
                            onToast(r.message);
                          }}
                          className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-white"
                        >
                          <FolderOpen className="h-3 w-3" /> 打开
                        </button>
                      </div>
                      {repo.latestCommits.length > 0 && (
                        <ul className="mt-2 space-y-1 font-mono text-[11px] text-slate-300">
                          {repo.latestCommits.slice(0, 6).map((c) => (
                            <li key={c.hash} className="flex items-baseline gap-2">
                              <span className="text-indigo-300">{c.hash}</span>
                              <span className="min-w-0 flex-1 truncate">{c.subject}</span>
                              <span className="shrink-0 text-[10px] text-slate-500">{c.time}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </SectionCard>

            <SectionCard title={`重点会话结论 (${report.highlights.length})`}>
              {report.highlights.length === 0 ? (
                <p className="text-xs text-slate-500">该日期暂无会话记录。</p>
              ) : (
                <div className="divide-y divide-slate-800/70">
                  {report.highlights.map((h) => (
                    <div key={h.id} className="py-3 first:pt-0 last:pb-0">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                            {h.runtime.toUpperCase()}
                          </span>
                          <span className="truncate text-xs font-semibold text-slate-100">
                            {h.title}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 text-[11px] text-slate-500 shrink-0">
                          {h.tokensUsed > 0 && (
                            <span className="font-mono">{fmtTokens(h.tokensUsed)}</span>
                          )}
                          <span>{formatRelativeTime(h.lastActivityAt)}</span>
                        </div>
                      </div>
                      <p className="mt-1 line-clamp-2 text-xs text-slate-400">{h.conclusion}</p>
                    </div>
                  ))}
                </div>
              )}
            </SectionCard>
          </div>

          <div className="space-y-5 lg:col-span-5">
            <SectionCard title={`仍悬而未决 (${report.unresolved.length})`}>
              {report.unresolved.length === 0 ? (
                <p className="text-xs text-emerald-300/90">无阻塞或待拍板事项。</p>
              ) : (
                <div className="space-y-2.5">
                  {report.unresolved.map((u, idx) => (
                    <div
                      key={idx}
                      className="rounded-lg border border-amber-500/25 bg-amber-950/15 p-3 text-xs"
                    >
                      <div className="flex items-center gap-1.5 font-semibold text-amber-200">
                        <AlertCircle className="h-3.5 w-3.5" />
                        <span>[{u.kind}]</span>
                        <span className="truncate text-slate-100">{u.title}</span>
                      </div>
                      {u.reason && (
                        <p className="mt-1 line-clamp-2 text-[11px] text-slate-400">{u.reason}</p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </SectionCard>

            <SectionCard title="Token 消耗 Top 会话归因" subtitle="Botmux 与 AGY 已去重">
              {report.topTokenSessions.length === 0 ? (
                <p className="text-xs text-slate-500">该日期暂无单会话用量明细。</p>
              ) : (
                <div className="space-y-3">
                  {report.topTokenSessions.map((t) => {
                    const pct = Math.max(6, Math.round((t.tokens / maxSessionTok) * 100));
                    return (
                      <div key={t.id} className="text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium text-slate-200">{t.title}</span>
                          <span className="shrink-0 font-mono text-cyan-300">
                            {fmtTokens(t.tokens)}
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-slate-800">
                          <div
                            className="h-full rounded-full bg-gradient-to-r from-cyan-500 to-indigo-500"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <div className="mt-0.5 text-[10px] text-slate-500">
                          {t.runtime.toUpperCase()} / {t.model}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </SectionCard>
          </div>
        </div>
      )}

      {/* Compact Feishu bot precise push & daily digest controls */}
      {settings && (
        <SectionCard
          title="飞书机器人精准推送策略"
          subtitle="仅在以下高价值节点主动推送，重启守护进程采用静默基线绝不重复刷屏"
          action={
            <button
              disabled={saving}
              onClick={() => void handleSaveSettings()}
              className="inline-flex items-center gap-1 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-white ring-1 ring-slate-600 hover:bg-slate-700 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" /> {saving ? '保存中...' : '保存推送设置'}
            </button>
          }
        >
          <div className="grid grid-cols-1 gap-3 text-xs md:grid-cols-2 lg:grid-cols-3">
            <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3">
              <div>
                <div className="font-medium text-slate-100">长任务完工通知</div>
                <div className="text-[11px] text-slate-500">运行中会话完成时附结论摘要</div>
              </div>
              <input
                type="checkbox"
                checked={settings.notifyOnSessionComplete}
                onChange={(e) =>
                  setSettings({ ...settings, notifyOnSessionComplete: e.target.checked })
                }
                className="h-4 w-4 accent-emerald-500"
              />
            </label>

            <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3">
              <div>
                <div className="font-medium text-slate-100">卡住 / 等你拍板</div>
                <div className="text-[11px] text-slate-500">提问待确认或会话停滞时通知</div>
              </div>
              <input
                type="checkbox"
                checked={settings.notifyOnWaitingInput}
                onChange={(e) =>
                  setSettings({ ...settings, notifyOnWaitingInput: e.target.checked })
                }
                className="h-4 w-4 accent-amber-500"
              />
            </label>

            <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3">
              <div>
                <div className="font-medium text-slate-100">服务离线 / 真实报错</div>
                <div className="text-[11px] text-slate-500">daemon 宕机自动拉起结果与 1h ERROR</div>
              </div>
              <input
                type="checkbox"
                checked={settings.notifyOnDaemonDown}
                onChange={(e) =>
                  setSettings({ ...settings, notifyOnDaemonDown: e.target.checked })
                }
                className="h-4 w-4 accent-rose-500"
              />
            </label>

            <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
              <div>
                <div className="font-medium text-slate-100">异常烧 Token 告警</div>
                <div className="text-[11px] text-slate-500">10 分钟单会话增量阈值 (M)</div>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={Math.max(1, Math.round(settings.tokenSpikeThreshold10m / 1_000_000))}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      tokenSpikeThreshold10m: Math.max(1, Number(e.target.value)) * 1_000_000,
                    })
                  }
                  className="w-16 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-right font-mono text-slate-100"
                />
                <input
                  type="checkbox"
                  checked={settings.notifyOnTokenSpike}
                  onChange={(e) =>
                    setSettings({ ...settings, notifyOnTokenSpike: e.target.checked })
                  }
                  className="h-4 w-4 accent-cyan-500"
                />
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 rounded-lg border border-indigo-500/30 bg-indigo-950/20 p-3 md:col-span-2">
              <div className="flex items-center gap-2">
                <Bell className="h-4 w-4 text-indigo-300" />
                <div>
                  <div className="font-medium text-slate-100">每日晚间产出战报（每天至多 1 次）</div>
                  <div className="text-[11px] text-slate-400">
                    无活动且无待办的安静周末自动跳过
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  max={23}
                  value={settings.dailyDigestHour}
                  onChange={(e) =>
                    setSettings({ ...settings, dailyDigestHour: Number(e.target.value) })
                  }
                  className="w-14 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-center font-mono text-slate-100"
                />
                <span className="text-slate-400">:</span>
                <input
                  type="number"
                  min={0}
                  max={59}
                  value={settings.dailyDigestMinute}
                  onChange={(e) =>
                    setSettings({ ...settings, dailyDigestMinute: Number(e.target.value) })
                  }
                  className="w-14 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-center font-mono text-slate-100"
                />
                <input
                  type="checkbox"
                  checked={settings.dailyDigestEnabled}
                  onChange={(e) =>
                    setSettings({ ...settings, dailyDigestEnabled: e.target.checked })
                  }
                  className="h-4 w-4 accent-indigo-500"
                />
              </div>
            </div>
          </div>
        </SectionCard>
      )}
    </div>
  );
}
