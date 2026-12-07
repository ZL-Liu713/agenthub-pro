import React, { useEffect, useState } from 'react';
import { RefreshCw, Search, Terminal } from 'lucide-react';
import type { AgentSession, RuntimeSnapshot } from '@agenthub/shared';
import { api, formatRelativeTime } from '../api/client';
import { Badge, SectionCard } from '../components/UiParts';

export function AgentsSessionsPage({ refreshSignal }: { refreshSignal: number }) {
  const [runtimes, setRuntimes] = useState<RuntimeSnapshot[]>([]);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [runtimeFilter, setRuntimeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<{
    session: AgentSession;
    recentTranscript: string[];
  } | null>(null);

  const load = async (forceRefresh = false) => {
    const [rtRes, sRes] = await Promise.all([
      api.getRuntimes(forceRefresh),
      api.getSessions({
        runtime: runtimeFilter || undefined,
        status: statusFilter || undefined,
        q: query || undefined,
        refresh: forceRefresh,
      }),
    ]);
    setRuntimes(rtRes.items);
    setSessions(sRes.items);
  };

  useEffect(() => {
    void load();
  }, [refreshSignal, runtimeFilter, statusFilter]);

  const openDetail = async (s: AgentSession) => {
    const detail = await api.getSessionDetail(s.id);
    setSelected(detail);
  };

  return (
    <div className="space-y-6">
      <SectionCard
        title="运行时健康详情（5 类 Agent）"
        action={
          <button
            onClick={() => void load(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800/50"
          >
            <RefreshCw className="h-3.5 w-3.5" /> 重新采集全机进程与会话
          </button>
        }
      >
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-5">
          {runtimes.map((rt) => (
            <div key={rt.id} className="rounded-lg border border-slate-800 bg-slate-950/60 p-3.5">
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-slate-100">{rt.name}</span>
                <Badge value={rt.health} />
              </div>
              <p className="mt-1.5 text-xs text-slate-400">{rt.summary}</p>
              <div className="mt-2.5 grid grid-cols-2 gap-1 text-[11px] text-slate-500">
                <span>PID: {rt.pid ?? '—'}</span>
                <span>CPU: {rt.cpuPercent ?? 0}%</span>
                <span>MEM: {rt.memoryMb ?? 0}MB</span>
                <span>Errors: {rt.recentErrors1h}</span>
              </div>
            </div>
          ))}
        </div>
      </SectionCard>

      <SectionCard
        title={`跨端统一会话列表 (${sessions.length})`}
        subtitle="聚合 AGY CLI/Desktop、Codex、Botmux 托管与 Orca 工作区"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-slate-400" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void load()}
                placeholder="搜索标题 / 路径..."
                className="rounded-lg border border-slate-800 bg-slate-950/60 py-1.5 pr-3 pl-8 text-xs"
              />
            </div>
            <select
              value={runtimeFilter}
              onChange={(e) => setRuntimeFilter(e.target.value)}
              className="rounded-lg border border-slate-800 bg-slate-950/60 px-2.5 py-1.5 text-xs"
            >
              <option value="">全部运行时</option>
              <option value="agy">AGY</option>
              <option value="codex">Codex</option>
              <option value="botmux">Botmux</option>
              <option value="orca">Orca</option>
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-lg border border-slate-800 bg-slate-950/60 px-2.5 py-1.5 text-xs"
            >
              <option value="">全部状态</option>
              <option value="running">running</option>
              <option value="stalled">stalled</option>
              <option value="errored">errored</option>
              <option value="waiting_input">waiting_input</option>
              <option value="idle">idle</option>
            </select>
          </div>
        }
      >
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-800 text-left text-xs">
            <thead className="bg-slate-900/90 text-slate-500">
              <tr>
                <th className="px-3 py-2.5 font-medium">运行时 / 状态</th>
                <th className="px-3 py-2.5 font-medium">会话标题与预览</th>
                <th className="px-3 py-2.5 font-medium">工作区 / 模型</th>
                <th className="px-3 py-2.5 font-medium">Steps / Tokens</th>
                <th className="px-3 py-2.5 font-medium">最后活跃</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {sessions.map((s) => (
                <tr
                  key={s.id}
                  onClick={() => void openDetail(s)}
                  className="cursor-pointer hover:bg-slate-800/50"
                >
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <span className="rounded bg-slate-900 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-white">
                        {s.runtime}
                      </span>
                      <Badge value={s.status} />
                    </div>
                  </td>
                  <td className="max-w-md px-3 py-2.5">
                    <div className="truncate font-medium text-slate-100">{s.title}</div>
                    <div className="truncate text-[11px] text-slate-500">{s.preview}</div>
                  </td>
                  <td className="max-w-xs px-3 py-2.5">
                    <div className="truncate font-mono text-[11px] text-slate-400">
                      {s.workspacePath ?? '—'}
                    </div>
                    <div className="text-[11px] text-slate-400">{s.model ?? '—'}</div>
                  </td>
                  <td className="px-3 py-2.5 text-slate-400 whitespace-nowrap">
                    {s.stepCount > 0 ? `${s.stepCount} steps` : '—'}
                    {s.tokensUsed > 0 ? ` · ${(s.tokensUsed / 1000).toFixed(1)}k tok` : ''}
                  </td>
                  <td className="px-3 py-2.5 text-slate-500 whitespace-nowrap">
                    {formatRelativeTime(s.lastActivityAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SectionCard>

      {selected && (
        <SectionCard
          title={`会话详情：${selected.session.title}`}
          subtitle={`${selected.session.id} · 工作区: ${selected.session.workspacePath ?? '未知'}`}
          action={
            <button
              onClick={() => setSelected(null)}
              className="text-xs text-slate-400 hover:text-slate-100"
            >
              关闭
            </button>
          }
        >
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
              <Badge value={selected.session.status} />
              <span>模型：{selected.session.model ?? '—'}</span>
              <span>分支：{selected.session.gitBranch ?? '—'}</span>
              {selected.session.workspacePath && (
                <code className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-200">
                  <Terminal className="h-3 w-3" /> cd &quot;{selected.session.workspacePath}&quot;
                </code>
              )}
            </div>
            <div>
              <div className="mb-1 text-xs font-semibold text-slate-300">最近日志 / 交互摘录</div>
              {selected.recentTranscript.length > 0 ? (
                <pre className="max-h-64 overflow-auto rounded-lg bg-slate-950 p-3 text-[11px] leading-relaxed text-slate-200">
                  {selected.recentTranscript.join('\n')}
                </pre>
              ) : (
                <p className="text-xs text-slate-500">
                  {selected.session.preview || '该运行时未暴露本地 transcript 文本，已展示摘要元数据。'}
                </p>
              )}
            </div>
          </div>
        </SectionCard>
      )}
    </div>
  );
}
