import React, { useEffect, useState } from 'react';
import { Radar, Send, ExternalLink, PlusCircle, Check, EyeOff } from 'lucide-react';
import type { RadarCategory, RadarItem, RadarReport } from '@agenthub/shared';
import { api, formatRelativeTime } from '../api/client';
import { Badge, SectionCard } from '../components/UiParts';

export function RadarPage({ refreshSignal }: { refreshSignal: number }) {
  const [reports, setReports] = useState<RadarReport[]>([]);
  const [active, setActive] = useState<{ report: RadarReport; items: RadarItem[] } | null>(null);
  const [tab, setTab] = useState<RadarCategory>('github');
  const [scanning, setScanning] = useState(false);
  const [pushMsg, setPushMsg] = useState<string | null>(null);

  const load = async (reportId?: string) => {
    const res = await api.getRadarReports();
    setReports(res.reports);
    if (reportId) {
      setActive(await api.getRadarReport(reportId));
    } else {
      setActive(res.latest);
    }
  };

  useEffect(() => {
    void load();
  }, [refreshSignal]);

  const handleScan = async () => {
    setScanning(true);
    setPushMsg(null);
    try {
      const res = await api.scanRadar(false);
      setActive(res);
      await load(res.report.id);
    } finally {
      setScanning(false);
    }
  };

  const handlePush = async () => {
    if (!active) return;
    const res = await api.pushRadarReport(active.report.id);
    setPushMsg(res.ok ? '已通过 Botmux 飞书机器人推送本周摘要！' : `推送失败：${res.error}`);
    await load(active.report.id);
  };

  const filteredItems = active?.items.filter((i) => i.category === tab) ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-cyan-500/35 bg-slate-900/80 p-4">
        <div className="flex flex-wrap items-center gap-3">
          <button
            disabled={scanning}
            onClick={() => void handleScan()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            <Radar className={`h-4 w-4 ${scanning ? 'animate-spin' : ''}`} />
            {scanning ? '正在全网采集并做本机差集过滤...' : '立即扫描本周雷达'}
          </button>
          {active && (
            <button
              onClick={() => void handlePush()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900/80 px-3.5 py-2 text-xs font-medium text-slate-300 hover:bg-slate-950/70"
            >
              <Send className="h-3.5 w-3.5" /> 推送摘要到 Botmux 飞书
            </button>
          )}
          {pushMsg && <span className="text-xs font-medium text-emerald-300">{pushMsg}</span>}
        </div>
        {reports.length > 0 && (
          <select
            value={active?.report.id ?? ''}
            onChange={(e) => void load(e.target.value)}
            className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-1.5 text-xs"
          >
            {reports.map((r) => (
              <option key={r.id} value={r.id}>
                {r.weekKey} ({r.itemCount} 条 · {formatRelativeTime(r.generatedAt)})
              </option>
            ))}
          </select>
        )}
      </div>

      {active ? (
        <SectionCard
          title={`技术演进周报 · ${active.report.weekKey}`}
          subtitle={active.report.summary}
          action={
            <div className="inline-flex rounded-lg border border-slate-800 bg-slate-950/60 bg-slate-950/70 p-0.5 text-xs">
              {(
                [
                  ['github', `GitHub 未装好项目 (${active.items.filter((i) => i.category === 'github').length})`],
                  ['paper', `前沿论文 (${active.items.filter((i) => i.category === 'paper').length})`],
                  ['model', `新模型动态 (${active.items.filter((i) => i.category === 'model').length})`],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setTab(key)}
                  className={`rounded-md px-3 py-1 font-medium ${tab === key ? 'bg-slate-800 text-cyan-200 shadow-2xs' : 'text-slate-400'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          }
        >
          {filteredItems.length === 0 ? (
            <p className="text-xs text-slate-500">该分类本周暂无新增未用条目。</p>
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {filteredItems.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-col justify-between rounded-xl border border-slate-800 bg-slate-950/60 p-4 transition hover:border-indigo-400/50"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-sm font-semibold text-cyan-300 hover:underline"
                      >
                        {item.title} <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                      </a>
                      <div className="flex shrink-0 items-center gap-1">
                        <Badge
                          value={item.adoptionCost === 'low' ? 'healthy' : 'degraded'}
                          label={`接入成本:${item.adoptionCost}`}
                        />
                        <span className="rounded bg-slate-800/90 px-1.5 py-0.5 text-[11px] font-semibold text-slate-300">
                          {item.score}分
                        </span>
                      </div>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-slate-400">{item.summary}</p>
                    <div className="mt-2.5 rounded-lg bg-slate-950/70 p-2.5 text-xs">
                      <div className="font-medium text-slate-200">推荐理由：{item.whyRelevant}</div>
                      {item.painPointSolved && (
                        <div className="mt-1 text-slate-400">
                          解决本机痛点：{item.painPointSolved}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3">
                    <span className="text-[11px] text-slate-400">
                      状态：{item.status === 'converted_task' ? '已转为待办' : item.status}
                    </span>
                    <div className="flex items-center gap-2">
                      {item.status === 'new' && (
                        <>
                          <button
                            onClick={async () => {
                              await api.convertRadarItem(item.id);
                              await load(active.report.id);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-700"
                          >
                            <PlusCircle className="h-3.5 w-3.5" /> 转为待办
                          </button>
                          <button
                            onClick={async () => {
                              await api.markRadarItem(item.id, 'installed');
                              await load(active.report.id);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950/60 px-2.5 py-1 text-xs text-slate-400 hover:bg-slate-950/70"
                          >
                            <Check className="h-3.5 w-3.5" /> 已装
                          </button>
                          <button
                            onClick={async () => {
                              await api.markRadarItem(item.id, 'ignored');
                              await load(active.report.id);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950/60 px-2.5 py-1 text-xs text-slate-500 hover:bg-slate-950/70"
                          >
                            <EyeOff className="h-3.5 w-3.5" /> 忽略
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </SectionCard>
      ) : (
        <div className="rounded-xl border border-dashed border-slate-700 bg-slate-900/60 p-12 text-center">
          <Radar className="mx-auto h-10 w-10 text-indigo-400" />
          <h3 className="mt-3 text-sm font-semibold text-slate-100">尚未生成技术雷达周报</h3>
          <p className="mt-1 text-xs text-slate-500">
            系统默认每周日 21:00 自动扫描，也可以点击上方「立即扫描本周雷达」立刻体验。
          </p>
        </div>
      )}
    </div>
  );
}
