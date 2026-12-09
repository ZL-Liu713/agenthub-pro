import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Clock,
  Layers,
  Lock,
  Plug,
  Power,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Wrench,
} from 'lucide-react';
import type {
  McpServerAsset,
  SkillAsset,
  SkillSource,
  SkillToolsTelemetry,
  ToolCategory,
} from '@agenthub/shared';
import { api } from '../api/client';
import { Badge, SectionCard } from '../components/UiParts';

type SubTab = 'skills' | 'tools' | 'plugins';
type UsageFilter = 'all' | 'active' | 'unused' | 'conflicts';

const CATEGORY_LABELS: Record<ToolCategory, string> = {
  shell: 'Shell 命令',
  file: '文件读写',
  edit: '代码编辑',
  search: '检索查找',
  polling: '轮询等待',
  mcp: 'MCP 工具',
  agent: '子代理协作',
  web: 'Web 检索',
  other: '其他',
};

const RUNTIME_LABELS: Record<string, string> = {
  agy: 'AGY',
  codex: 'Codex',
  claude: 'Claude',
  botmux: 'Botmux',
  orca: 'Orca',
};

function formatRelative(iso: string | null): string {
  if (!iso) return '近 30d 未使用';
  const diffMs = Date.now() - Date.parse(iso);
  if (Number.isNaN(diffMs)) return '—';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 2) return '刚刚';
  if (mins < 60) return `${mins}m 前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h 前`;
  return `${Math.floor(hrs / 24)}d 前`;
}

function formatKb(bytes?: number): string {
  if (!bytes || bytes <= 0) return '—';
  return bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(1)}KB`;
}

export function SkillsPage({ refreshSignal }: { refreshSignal: number }) {
  const [subTab, setSubTab] = useState<SubTab>('skills');
  const [skills, setSkills] = useState<SkillAsset[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerAsset[]>([]);
  const [telemetry, setTelemetry] = useState<SkillToolsTelemetry | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmBatchArchive, setConfirmBatchArchive] = useState(false);

  // Skill filters
  const [q, setQ] = useState('');
  const [source, setSource] = useState<string>('');
  const [usageFilter, setUsageFilter] = useState<UsageFilter>('all');
  const [selected, setSelected] = useState<{
    skill: SkillAsset;
    content: string;
    peers: SkillAsset[];
  } | null>(null);

  // Tool filters
  const [toolQuery, setToolQuery] = useState('');
  const [toolCategory, setToolCategory] = useState<string>('all');

  // Archive search
  const [archiveQuery, setArchiveQuery] = useState('');

  const showNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice((prev) => (prev === msg ? null : prev)), 4500);
  };

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.getSkills({
        source: source || undefined,
      });
      setSkills(res.skills);
      setMcpServers(res.mcpServers);
      setTelemetry(res.telemetry ?? null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [refreshSignal, source]);

  const filteredSkills = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return skills.filter((s) => {
      if (usageFilter === 'active' && s.usageCount30d <= 0) return false;
      if (usageFilter === 'unused' && s.usageCount30d > 0) return false;
      if (usageFilter === 'conflicts' && !s.hasConflict) return false;
      if (kw) {
        return (
          s.name.toLowerCase().includes(kw) ||
          s.description.toLowerCase().includes(kw) ||
          (s.pluginName ?? '').toLowerCase().includes(kw) ||
          s.filePath.toLowerCase().includes(kw)
        );
      }
      return true;
    });
  }, [skills, q, usageFilter]);

  const archivableUnusedInView = useMemo(
    () => filteredSkills.filter((s) => s.usageCount30d === 0 && s.canArchive),
    [filteredSkills]
  );

  const filteredTools = useMemo(() => {
    const tools = telemetry?.tools ?? [];
    const kw = toolQuery.trim().toLowerCase();
    return tools.filter((t) => {
      if (toolCategory === 'polling_risk' && !t.isPollingRisk) return false;
      if (toolCategory !== 'all' && toolCategory !== 'polling_risk' && t.category !== toolCategory) {
        return false;
      }
      if (kw) {
        return (
          t.name.toLowerCase().includes(kw) ||
          (t.mcpServer ?? '').toLowerCase().includes(kw) ||
          CATEGORY_LABELS[t.category].toLowerCase().includes(kw)
        );
      }
      return true;
    });
  }, [telemetry, toolQuery, toolCategory]);

  const filteredArchived = useMemo(() => {
    const items = telemetry?.archivedSkills ?? [];
    const kw = archiveQuery.trim().toLowerCase();
    if (!kw) return items;
    return items.filter(
      (a) =>
        a.name.toLowerCase().includes(kw) ||
        (a.pluginName ?? '').toLowerCase().includes(kw) ||
        a.originalDir.toLowerCase().includes(kw)
    );
  }, [telemetry, archiveQuery]);

  const maxToolCalls = useMemo(
    () => Math.max(1, ...(filteredTools.map((t) => t.calls30d))),
    [filteredTools]
  );

  const handleScan = async () => {
    setBusyKey('scan');
    try {
      const res = await api.scanSkills();
      setSkills(res.skills);
      setMcpServers(res.mcpServers);
      setTelemetry(res.telemetry);
      showNotice(
        `重扫完成：${res.skills.length} 个 Skills | 30d 工具调用 ${res.telemetry.summary.totalToolCalls30d.toLocaleString()} 次`
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleArchiveSingle = async (s: SkillAsset) => {
    setBusyKey(`archive:${s.id}`);
    try {
      const res = await api.archiveSkill(s.id);
      if (res.ok) {
        if (selected?.skill.id === s.id) setSelected(null);
        showNotice(`已可逆归档 Skill：${s.name}（可随时在「插件与归档」中还原）`);
        await load();
      } else {
        showNotice(`归档失败：${res.error ?? '未知错误'}`);
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleBatchArchiveUnused = async () => {
    setBusyKey('batch-archive');
    setConfirmBatchArchive(false);
    try {
      const ids = archivableUnusedInView.map((s) => s.id);
      const res = await api.archiveUnusedSkills({
        ids,
        source: (source || undefined) as SkillSource | undefined,
      });
      showNotice(`已批量归档 ${res.archivedCount} 个 30d 未使用 Skill（跳过 ${res.skippedCount} 个保护项）`);
      await load();
    } finally {
      setBusyKey(null);
    }
  };

  const handleRestore = async (archiveId: string, name: string) => {
    setBusyKey(`restore:${archiveId}`);
    try {
      const res = await api.restoreArchivedSkill(archiveId);
      if (res.ok) {
        showNotice(`已还原 Skill：${res.restoredName ?? name}`);
        await load();
      } else {
        showNotice(`还原失败：${res.error ?? '未知错误'}`);
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleTogglePlugin = async (name: string, enabled: boolean) => {
    setBusyKey(`plugin:${name}`);
    try {
      const res = await api.toggleAgyPlugin(name, enabled);
      if (res.ok) {
        showNotice(`插件 ${name} 已${enabled ? '启用' : '禁用'}`);
        await load();
      } else {
        showNotice(`切换失败：${res.error ?? '未知错误'}`);
      }
    } finally {
      setBusyKey(null);
    }
  };

  const sum = telemetry?.summary;
  const plugins = telemetry?.plugins ?? [];
  const enabledPlugins = plugins.filter((p) => p.enabled).length;
  const conflictGroupCount = new Set(skills.filter((s) => s.hasConflict).map((s) => s.name)).size;
  const pollingHighRisk = (sum?.pollingSharePct ?? 0) >= 5;

  return (
    <div className="space-y-5">
      {/* Header Banner */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/80 px-5 py-4">
        <div>
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-cyan-400" />
            <h2 className="text-base font-semibold text-slate-100">Skills 与工具调用监控中心</h2>
            <span className="rounded-full border border-cyan-500/30 bg-cyan-500/10 px-2 py-0.5 text-[11px] font-medium text-cyan-300">
              近 30 天跨运行时实测
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            统一观测 AGY / Codex / Claude 的真实 Skill 命中、工具与 MCP 频次、高频轮询风险，支持一键可逆归档与插件启停。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {notice && (
            <span className="rounded-lg border border-emerald-500/35 bg-emerald-950/50 px-3 py-1.5 text-xs text-emerald-200">
              {notice}
            </span>
          )}
          <button
            onClick={() => void handleScan()}
            disabled={busyKey === 'scan' || loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-100 hover:border-cyan-500/50 hover:text-cyan-200 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busyKey === 'scan' || loading ? 'animate-spin' : ''}`} />
            重新扫描
          </button>
        </div>
      </div>

      {/* 5 Executive KPI Cards */}
      <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-5">
        <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
          <div className="text-xs text-slate-400">活跃 / 已纳管 Skills</div>
          <div className="mt-1 flex items-baseline gap-1.5">
            <span className="text-2xl font-bold text-slate-100">{sum?.usedSkills30d ?? 0}</span>
            <span className="text-xs text-slate-500">/ {sum?.totalSkills ?? skills.length}</span>
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            未用 {sum?.unusedSkills30d ?? 0} | 底噪 ~{((sum?.estimatedPromptTokens ?? 0) / 1000).toFixed(1)}k tok
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
          <div className="flex items-center gap-1.5 text-xs text-slate-400">
            <Wrench className="h-3.5 w-3.5 text-cyan-400" /> 30d 工具总调用
          </div>
          <div className="mt-1 text-2xl font-bold text-slate-100">
            {(sum?.totalToolCalls30d ?? 0).toLocaleString()}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            近 7d {(sum?.totalToolCalls7d ?? 0).toLocaleString()} | 覆盖 {sum?.scannedSessions30d ?? 0} 会话
          </div>
        </div>

        <div
          className={`rounded-xl border p-4 ${
            pollingHighRisk
              ? 'border-amber-500/40 bg-amber-950/20'
              : 'border-slate-800 bg-slate-900/80'
          }`}
        >
          <div
            className={`flex items-center gap-1.5 text-xs font-medium ${
              pollingHighRisk ? 'text-amber-200' : 'text-slate-400'
            }`}
          >
            <Clock className="h-3.5 w-3.5" /> 轮询等待类调用
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className={`text-2xl font-bold ${pollingHighRisk ? 'text-amber-300' : 'text-slate-100'}`}>
              {(sum?.pollingCalls30d ?? 0).toLocaleString()}
            </span>
            <span className="text-xs text-slate-400">{sum?.pollingSharePct ?? 0}%</span>
          </div>
          <div className="mt-1 text-[11px] text-slate-400">
            wait / sleep / schedule | 建议剥离长会话
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
          <div className="flex items-center gap-1.5 text-xs text-slate-400">
            <Server className="h-3.5 w-3.5 text-indigo-400" /> 插件与 MCP 服务
          </div>
          <div className="mt-1 flex items-baseline gap-1.5">
            <span className="text-2xl font-bold text-slate-100">{enabledPlugins}</span>
            <span className="text-xs text-slate-500">/ {plugins.length} 插件 | {mcpServers.length} MCP</span>
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            30d 活跃 MCP 工具 {sum?.activeMcpTools30d ?? 0} 个 | 冲突组 {conflictGroupCount}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
          <div className="flex items-center gap-1.5 text-xs text-slate-400">
            <Archive className="h-3.5 w-3.5 text-emerald-400" /> 可逆归档库
          </div>
          <div className="mt-1 text-2xl font-bold text-slate-100">{sum?.archivedSkillsCount ?? 0}</div>
          <div className="mt-1 text-[11px] text-slate-500">
            可清理未用 {sum?.archivableUnusedCount ?? 0} | 支持一键还原
          </div>
        </div>
      </div>

      {/* Cross-runtime breakdown strip */}
      {telemetry && telemetry.byRuntime.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-800/80 bg-slate-950/60 px-4 py-2.5 text-xs">
          <span className="font-medium text-slate-400">跨运行时 30d 分布：</span>
          {telemetry.byRuntime.map((rt) => (
            <div
              key={rt.runtime}
              className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1"
            >
              <span className="font-semibold text-cyan-300">
                {RUNTIME_LABELS[rt.runtime] ?? rt.runtime.toUpperCase()}
              </span>
              <span className="text-slate-300">工具 {rt.toolCalls30d.toLocaleString()}</span>
              <span className="text-slate-500">|</span>
              <span className="text-slate-300">Skills {rt.skillCalls30d}</span>
              {rt.pollingCalls30d > 0 && (
                <>
                  <span className="text-slate-500">|</span>
                  <span className="text-amber-300">轮询 {rt.pollingCalls30d}</span>
                </>
              )}
              <span className="text-slate-500">|</span>
              <span className="text-slate-400">{rt.sessions30d} 会话</span>
            </div>
          ))}
        </div>
      )}

      {/* Sub-tab Switcher */}
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 pb-2">
        {(
          [
            { id: 'skills', label: `Skills 监控与治理 (${skills.length})`, icon: Layers },
            {
              id: 'tools',
              label: `工具与 MCP 调用排行 (${telemetry?.tools.length ?? 0})`,
              icon: Wrench,
            },
            {
              id: 'plugins',
              label: `插件开关与归档恢复 (${plugins.length} 插件 | ${sum?.archivedSkillsCount ?? 0} 已归档)`,
              icon: Plug,
            },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = subTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => setSubTab(tab.id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors ${
                active
                  ? 'border border-cyan-500/40 bg-cyan-500/15 text-cyan-200'
                  : 'border border-transparent text-slate-400 hover:bg-slate-800/60 hover:text-slate-200'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* TAB 1: SKILLS GOVERNANCE */}
      {subTab === 'skills' && (
        <>
          <SectionCard
            title={`Skills 实时盘点 (${filteredSkills.length})`}
            subtitle="按 30d 真实调用频次排序（剔除系统 Prompt 目录误报），支持单条或批量可逆归档"
            action={
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-slate-400" />
                  <input
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    placeholder="搜索 Skill / 插件 / 路径..."
                    className="w-48 rounded-lg border border-slate-700 bg-slate-950/80 py-1.5 pr-3 pl-8 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-500 focus:outline-none"
                  />
                </div>
                <select
                  value={source}
                  onChange={(e) => setSource(e.target.value)}
                  className="rounded-lg border border-slate-700 bg-slate-950/80 px-2.5 py-1.5 text-xs text-slate-100 focus:border-cyan-500 focus:outline-none"
                >
                  <option value="">全部来源</option>
                  <option value="agy-plugin">AGY Plugins</option>
                  <option value="agy-builtin">AGY Builtin</option>
                  <option value="codex">Codex Skills</option>
                  <option value="claude">Claude Skills</option>
                  <option value="agents-shared">.agents Shared</option>
                  <option value="botmux">Botmux</option>
                </select>
                <div className="inline-flex rounded-lg border border-slate-700 bg-slate-950/80 p-0.5 text-[11px]">
                  {(
                    [
                      ['all', '全部'],
                      ['active', '30d 活跃'],
                      ['unused', '30d 未使用'],
                      ['conflicts', '冲突项'],
                    ] as const
                  ).map(([val, lbl]) => (
                    <button
                      key={val}
                      onClick={() => setUsageFilter(val)}
                      className={`rounded-md px-2 py-1 font-medium transition-colors ${
                        usageFilter === val
                          ? 'bg-cyan-500/20 text-cyan-200'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                {archivableUnusedInView.length > 0 &&
                  (confirmBatchArchive ? (
                    <div className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/50 bg-amber-950/40 px-2.5 py-1 text-xs">
                      <span className="text-amber-200">
                        确认归档 {archivableUnusedInView.length} 个未使用？
                      </span>
                      <button
                        onClick={() => void handleBatchArchiveUnused()}
                        disabled={busyKey === 'batch-archive'}
                        className="rounded bg-amber-500 px-2 py-0.5 font-medium text-slate-950 hover:bg-amber-400"
                      >
                        确认
                      </button>
                      <button
                        onClick={() => setConfirmBatchArchive(false)}
                        className="text-slate-400 hover:text-slate-200"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      onClick={() => setConfirmBatchArchive(true)}
                      className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/20"
                    >
                      <Archive className="h-3.5 w-3.5" />
                      归档 30d 未使用 ({archivableUnusedInView.length})
                    </button>
                  ))}
              </div>
            }
          >
            <div className="max-h-[500px] overflow-auto">
              <table className="min-w-full divide-y divide-slate-800 text-left text-xs">
                <thead className="sticky top-0 bg-slate-900/95 text-slate-400">
                  <tr>
                    <th className="px-3 py-2.5 font-medium">Skill 名称</th>
                    <th className="px-3 py-2.5 font-medium">来源 / 插件</th>
                    <th className="px-3 py-2.5 font-medium">30d 调用 / 会话</th>
                    <th className="px-3 py-2.5 font-medium">运行时与最近使用</th>
                    <th className="px-3 py-2.5 font-medium">大小</th>
                    <th className="px-3 py-2.5 font-medium">简介</th>
                    <th className="px-3 py-2.5 text-right font-medium">管理</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {filteredSkills.map((s) => (
                    <tr
                      key={s.id}
                      onClick={async () => setSelected(await api.getSkillDetail(s.id))}
                      className="cursor-pointer hover:bg-slate-800/45"
                    >
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span className="font-semibold text-slate-100">{s.name}</span>
                          {s.hasConflict && <Badge value="degraded" label={`冲突×${s.conflictCount}`} />}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span className="rounded bg-slate-800/80 px-1.5 py-0.5 text-[11px] text-slate-300">
                          {s.source}
                          {s.pluginName ? `/${s.pluginName}` : ''}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        {s.usageCount30d > 0 ? (
                          <span className="font-mono font-semibold text-emerald-300">
                            {s.usageCount30d} 次
                            <span className="ml-1 font-normal text-slate-500">
                              | {s.sessions30d ?? 0} 会话
                            </span>
                          </span>
                        ) : (
                          <span className="rounded bg-slate-800/60 px-1.5 py-0.5 text-[11px] text-slate-500">
                            0 次
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          {(s.runtimes30d ?? []).map((rt) => (
                            <span
                              key={rt}
                              className="rounded border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] font-medium text-cyan-300"
                            >
                              {RUNTIME_LABELS[rt] ?? rt}
                            </span>
                          ))}
                          <span className="text-[11px] text-slate-400">
                            {formatRelative(s.lastUsedAt)}
                          </span>
                        </div>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                        {formatKb(s.sizeBytes)}
                      </td>
                      <td className="max-w-sm px-3 py-2.5">
                        <div className="line-clamp-1 text-slate-400">{s.description}</div>
                      </td>
                      <td
                        className="px-3 py-2.5 text-right whitespace-nowrap"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {s.canArchive ? (
                          <button
                            onClick={() => void handleArchiveSingle(s)}
                            disabled={busyKey === `archive:${s.id}`}
                            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-300 hover:border-amber-500/50 hover:text-amber-200 disabled:opacity-40"
                          >
                            <Archive className="h-3 w-3" /> 归档
                          </button>
                        ) : (
                          <span
                            title={s.protectedReason ?? '系统保护'}
                            className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-950/70 px-2 py-0.5 text-[10px] text-slate-500"
                          >
                            <Lock className="h-3 w-3" /> {s.protectedReason ?? '受保护'}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                  {filteredSkills.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                        当前筛选条件下无匹配 Skill。
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </SectionCard>

          {selected && (
            <SectionCard
              title={`Skill 详情：${selected.skill.name}`}
              subtitle={selected.skill.filePath}
              action={
                <button
                  onClick={() => setSelected(null)}
                  className="text-xs text-slate-400 hover:text-slate-100"
                >
                  关闭
                </button>
              }
            >
              {selected.peers.length > 0 && (
                <div
                  className={`mb-3 rounded-lg border p-3 text-xs ${
                    selected.skill.hasConflict
                      ? 'border-amber-500/40 bg-amber-950/30'
                      : 'border-slate-700 bg-slate-900/70'
                  }`}
                >
                  <div
                    className={`font-semibold ${
                      selected.skill.hasConflict ? 'text-amber-300' : 'text-slate-200'
                    }`}
                  >
                    {selected.skill.hasConflict
                      ? `检测到 ${selected.peers.length} 个冲突副本：`
                      : `存在 ${selected.peers.length} 个跨运行时同版本镜像（内容一致，非冲突）：`}
                  </div>
                  <ul
                    className={`mt-1 space-y-1 font-mono text-[11px] ${
                      selected.skill.hasConflict ? 'text-amber-200' : 'text-slate-300'
                    }`}
                  >
                    {selected.peers.map((p) => (
                      <li key={p.id}>
                        [{p.source}
                        {p.pluginName ? `/${p.pluginName}` : ''}] hash={p.contentHash} | {p.filePath}{' '}
                        {p.contentHash === selected.skill.contentHash ? '(内容一致)' : '(内容有差异!)'}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <pre className="max-h-80 overflow-auto rounded-lg bg-slate-950 p-4 text-xs leading-relaxed text-slate-200">
                {selected.content}
              </pre>
            </SectionCard>
          )}
        </>
      )}

      {/* TAB 2: TOOLS & MCP MONITORING */}
      {subTab === 'tools' && (
        <div className="space-y-5">
          <SectionCard
            title={`跨 Agent 工具调用排行 Top ${filteredTools.length}`}
            subtitle="统计近 30 天（及近 7 天）AGY / Codex / Claude 真实工具调用频次，自动标注高频轮询烧 Token 风险工具"
            action={
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-slate-400" />
                  <input
                    value={toolQuery}
                    onChange={(e) => setToolQuery(e.target.value)}
                    placeholder="搜索工具名 / MCP Server..."
                    className="w-48 rounded-lg border border-slate-700 bg-slate-950/80 py-1.5 pr-3 pl-8 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-500 focus:outline-none"
                  />
                </div>
                <select
                  value={toolCategory}
                  onChange={(e) => setToolCategory(e.target.value)}
                  className="rounded-lg border border-slate-700 bg-slate-950/80 px-2.5 py-1.5 text-xs text-slate-100 focus:border-cyan-500 focus:outline-none"
                >
                  <option value="all">全部分类</option>
                  <option value="polling_risk">仅看轮询风险 (wait/sleep/schedule)</option>
                  <option value="shell">Shell 命令</option>
                  <option value="file">文件读写</option>
                  <option value="edit">代码编辑</option>
                  <option value="search">检索查找</option>
                  <option value="mcp">MCP 工具</option>
                  <option value="agent">子代理协作</option>
                  <option value="web">Web 检索</option>
                  <option value="other">其他</option>
                </select>
              </div>
            }
          >
            <div className="max-h-[460px] overflow-auto">
              <table className="min-w-full divide-y divide-slate-800 text-left text-xs">
                <thead className="sticky top-0 bg-slate-900/95 text-slate-400">
                  <tr>
                    <th className="px-3 py-2.5 font-medium">工具名称</th>
                    <th className="px-3 py-2.5 font-medium">分类</th>
                    <th className="px-3 py-2.5 font-medium">30d 调用量</th>
                    <th className="px-3 py-2.5 font-medium">7d 调用</th>
                    <th className="px-3 py-2.5 font-medium">覆盖会话</th>
                    <th className="px-3 py-2.5 font-medium">运行时分布</th>
                    <th className="px-3 py-2.5 font-medium">最近使用</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {filteredTools.map((t) => {
                    const pct = Math.max(3, Math.round((t.calls30d / maxToolCalls) * 100));
                    return (
                      <tr key={t.name} className="hover:bg-slate-800/40">
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <code className="font-mono font-semibold text-slate-100">{t.name}</code>
                            {t.isPollingRisk && (
                              <span className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
                                <AlertTriangle className="h-2.5 w-2.5" /> 轮询风险
                              </span>
                            )}
                            {t.mcpServer && (
                              <span className="rounded border border-indigo-500/35 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] text-indigo-300">
                                MCP:{t.mcpServer}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
                            {CATEGORY_LABELS[t.category]}
                          </span>
                        </td>
                        <td className="w-56 px-3 py-2.5">
                          <div className="flex items-center gap-2">
                            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-800">
                              <div
                                className={`h-full rounded-full ${
                                  t.isPollingRisk ? 'bg-amber-400' : 'bg-cyan-400'
                                }`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className="w-14 text-right font-mono font-semibold text-slate-100">
                              {t.calls30d.toLocaleString()}
                            </span>
                          </div>
                        </td>
                        <td className="px-3 py-2.5 font-mono text-slate-300 whitespace-nowrap">
                          {t.calls7d.toLocaleString()}
                        </td>
                        <td className="px-3 py-2.5 font-mono text-slate-400 whitespace-nowrap">
                          {t.sessions30d}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <div className="flex flex-wrap gap-1">
                            {Object.entries(t.byRuntime).map(([rt, cnt]) => (
                              <span
                                key={rt}
                                className="rounded bg-slate-800/90 px-1.5 py-0.5 font-mono text-[10px] text-slate-300"
                              >
                                {RUNTIME_LABELS[rt] ?? rt}:{cnt}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-slate-400 whitespace-nowrap">
                          {formatRelative(t.lastUsedAt)}
                        </td>
                      </tr>
                    );
                  })}
                  {filteredTools.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                        暂无匹配的工具调用记录。
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </SectionCard>

          {/* MCP Servers Activity Panel */}
          <SectionCard
            title={`MCP Servers 活跃度 (${mcpServers.length})`}
            subtitle="识别长期配置但 30d 零调用的闲置 MCP 服务，降低工具 Schema 注入开销"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {mcpServers.map((m) => {
                const calls = m.calls30d ?? 0;
                return (
                  <div
                    key={m.id}
                    className={`rounded-lg border p-3.5 ${
                      calls > 0
                        ? 'border-slate-800 bg-slate-950/60'
                        : 'border-slate-800/70 bg-slate-950/30 opacity-85'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-xs font-semibold text-slate-100">{m.name}</span>
                      {calls > 0 ? (
                        <span className="rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                          30d 活跃
                        </span>
                      ) : (
                        <span className="rounded-full border border-slate-700 bg-slate-800/80 px-2 py-0.5 text-[10px] text-slate-400">
                          30d 闲置
                        </span>
                      )}
                    </div>
                    <div className="mt-2 flex items-center justify-between text-[11px] text-slate-400">
                      <span>来源：{m.source}</span>
                      <span className="font-mono text-slate-300">
                        {calls.toLocaleString()} 次 | {m.activeTools30d ?? 0} 工具
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </SectionCard>
        </div>
      )}

      {/* TAB 3: PLUGINS & ARCHIVED SKILLS */}
      {subTab === 'plugins' && (
        <div className="space-y-5">
          <SectionCard
            title={`AGY 插件治理 (${enabledPlugins} 启用 / ${plugins.length} 总计)`}
            subtitle="直接读写 ~/.gemini/config/config.json；禁用前留意是否承载在用的 MCP 或 Rules"
          >
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
              {plugins.map((p) => (
                <div
                  key={p.name}
                  className={`flex flex-col justify-between rounded-xl border p-4 ${
                    p.enabled
                      ? 'border-slate-800 bg-slate-900/70'
                      : 'border-slate-800/60 bg-slate-950/50 opacity-75'
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-sm font-semibold text-slate-100">{p.name}</span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          p.enabled
                            ? 'border border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
                            : 'border border-slate-700 bg-slate-800 text-slate-400'
                        }`}
                      >
                        {p.enabled ? '已启用' : '已禁用'}
                      </span>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300">
                        Skills {p.skillsCount}（30d 活跃 {p.usedSkills30d}）
                      </span>
                      {p.hasMcp && (
                        <span className="rounded border border-indigo-500/35 bg-indigo-500/10 px-1.5 py-0.5 text-indigo-300">
                          MCP
                        </span>
                      )}
                      {p.hasRules && (
                        <span className="rounded border border-cyan-500/35 bg-cyan-500/10 px-1.5 py-0.5 text-cyan-300">
                          Rules
                        </span>
                      )}
                      {p.hasHooks && (
                        <span className="rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-amber-200">
                          Hooks
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="mt-3 flex items-center justify-between border-t border-slate-800/70 pt-3">
                    <span className="text-[11px] text-slate-500">
                      {p.hasMcp || p.hasRules ? '含规则/MCP 依赖，谨慎禁用' : '纯 Skill 包，可安全启停'}
                    </span>
                    <button
                      onClick={() => void handleTogglePlugin(p.name, !p.enabled)}
                      disabled={busyKey === `plugin:${p.name}`}
                      className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-40 ${
                        p.enabled
                          ? 'border border-slate-700 bg-slate-950 text-slate-300 hover:border-amber-500/50 hover:text-amber-200'
                          : 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
                      }`}
                    >
                      <Power className="h-3 w-3" />
                      {p.enabled ? '禁用' : '启用'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </SectionCard>

          <SectionCard
            title={`已归档 Skills（${filteredArchived.length} 可还原）`}
            subtitle="安全暂存于 ~/.agenthub-pro/archived-skills/，不注入系统 Prompt，需要时随时一键还原至原目录"
            action={
              <div className="relative">
                <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-slate-400" />
                <input
                  value={archiveQuery}
                  onChange={(e) => setArchiveQuery(e.target.value)}
                  placeholder="搜索已归档 Skill..."
                  className="w-52 rounded-lg border border-slate-700 bg-slate-950/80 py-1.5 pr-3 pl-8 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-500 focus:outline-none"
                />
              </div>
            }
          >
            <div className="max-h-[420px] overflow-auto">
              <table className="min-w-full divide-y divide-slate-800 text-left text-xs">
                <thead className="sticky top-0 bg-slate-900/95 text-slate-400">
                  <tr>
                    <th className="px-3 py-2.5 font-medium">Skill 名称</th>
                    <th className="px-3 py-2.5 font-medium">原来源</th>
                    <th className="px-3 py-2.5 font-medium">原路径</th>
                    <th className="px-3 py-2.5 font-medium">归档时间</th>
                    <th className="px-3 py-2.5 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {filteredArchived.map((a) => (
                    <tr key={a.id} className="hover:bg-slate-800/40">
                      <td className="px-3 py-2.5 font-semibold text-slate-100 whitespace-nowrap">
                        {a.name}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
                          {a.source}
                          {a.pluginName ? `/${a.pluginName}` : ''}
                        </span>
                      </td>
                      <td className="max-w-md truncate px-3 py-2.5 font-mono text-[11px] text-slate-400">
                        {a.originalDir}
                      </td>
                      <td className="px-3 py-2.5 text-slate-400 whitespace-nowrap">
                        {formatRelative(a.archivedAt)}
                      </td>
                      <td className="px-3 py-2.5 text-right whitespace-nowrap">
                        <button
                          onClick={() => void handleRestore(a.id, a.name)}
                          disabled={busyKey === `restore:${a.id}`}
                          className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/20 disabled:opacity-40"
                        >
                          <ArchiveRestore className="h-3 w-3" /> 还原
                        </button>
                      </td>
                    </tr>
                  ))}
                  {filteredArchived.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                        <ShieldCheck className="mx-auto mb-1.5 h-5 w-5 text-slate-600" />
                        当前没有已归档的 Skill。
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </SectionCard>
        </div>
      )}
    </div>
  );
}
