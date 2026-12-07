import React, { useEffect, useState } from 'react';
import { RefreshCw, Search, AlertTriangle, Server } from 'lucide-react';
import type { McpServerAsset, SkillAsset } from '@agenthub/shared';
import { api } from '../api/client';
import { Badge, SectionCard } from '../components/UiParts';

export function SkillsPage({ refreshSignal }: { refreshSignal: number }) {
  const [skills, setSkills] = useState<SkillAsset[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerAsset[]>([]);
  const [q, setQ] = useState('');
  const [source, setSource] = useState('');
  const [conflictsOnly, setConflictsOnly] = useState(false);
  const [selected, setSelected] = useState<{
    skill: SkillAsset;
    content: string;
    peers: SkillAsset[];
  } | null>(null);

  const load = async () => {
    const res = await api.getSkills({
      q: q || undefined,
      source: source || undefined,
      conflictsOnly,
    });
    setSkills(res.skills);
    setMcpServers(res.mcpServers);
  };

  useEffect(() => {
    void load();
  }, [refreshSignal, source, conflictsOnly]);

  const conflictGroupCount = new Set(skills.filter((s) => s.hasConflict).map((s) => s.name)).size;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
          <div className="text-xs text-slate-500">已纳管 Skills 总数</div>
          <div className="mt-1 text-2xl font-bold text-slate-100">{skills.length}</div>
          <div className="mt-1 text-xs text-slate-500">覆盖 AGY Plugins / Builtin / Codex / .agents / Botmux</div>
        </div>
        <div
          className={`rounded-xl border p-4 ${
            conflictGroupCount > 0
              ? 'border-amber-500/40 bg-amber-950/20'
              : 'border-emerald-500/30 bg-emerald-950/15'
          }`}
        >
          <div
            className={`flex items-center gap-1.5 text-xs font-medium ${
              conflictGroupCount > 0 ? 'text-amber-200' : 'text-emerald-300'
            }`}
          >
            <AlertTriangle className="h-3.5 w-3.5" /> 同名重复 / 版本漂移组
          </div>
          <div
            className={`mt-1 text-2xl font-bold ${
              conflictGroupCount > 0 ? 'text-amber-300' : 'text-emerald-400'
            }`}
          >
            {conflictGroupCount}
          </div>
          <div className="mt-1 text-xs text-slate-400">
            仅告警版本漂移与同运行时重复加载（跨运行时同 Hash 镜像不误报）
          </div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
          <div className="flex items-center gap-1.5 text-xs text-slate-500">
            <Server className="h-3.5 w-3.5" /> 已配置 MCP Servers
          </div>
          <div className="mt-1 text-2xl font-bold text-slate-100">{mcpServers.length}</div>
          <div className="mt-1 truncate text-xs text-slate-500">
            {mcpServers.map((m) => m.name).join(' · ') || '暂无'}
          </div>
        </div>
      </div>

      <SectionCard
        title="全机 Skills 清单与冲突盘点"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-slate-400" />
              <input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void load()}
                placeholder="搜索 Skill 名称 / 描述..."
                className="rounded-lg border border-slate-700 bg-slate-950/80 py-1.5 pr-3 pl-8 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-500 focus:outline-none"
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
              <option value="agents-shared">.agents Shared</option>
              <option value="botmux">Botmux</option>
            </select>
            <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950/70 px-2.5 py-1.5 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={conflictsOnly}
                onChange={(e) => setConflictsOnly(e.target.checked)}
              />
              仅看冲突项
            </label>
            <button
              onClick={async () => {
                await api.scanSkills();
                await load();
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
            >
              <RefreshCw className="h-3.5 w-3.5" /> 重新扫描
            </button>
          </div>
        }
      >
        <div className="max-h-[460px] overflow-auto">
          <table className="min-w-full divide-y divide-slate-800 text-left text-xs">
            <thead className="sticky top-0 bg-slate-900/90 text-slate-500">
              <tr>
                <th className="px-3 py-2.5 font-medium">Skill 名称</th>
                <th className="px-3 py-2.5 font-medium">来源 / 插件</th>
                <th className="px-3 py-2.5 font-medium">简介</th>
                <th className="px-3 py-2.5 font-medium">Hash / 冲突</th>
                <th className="px-3 py-2.5 font-medium">30d 热度</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {skills.map((s) => (
                <tr
                  key={s.id}
                  onClick={async () => setSelected(await api.getSkillDetail(s.id))}
                  className="cursor-pointer hover:bg-slate-800/50"
                >
                  <td className="px-3 py-2.5 font-semibold text-slate-100 whitespace-nowrap">
                    {s.name}
                  </td>
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    <span className="rounded bg-slate-800/80 px-1.5 py-0.5 text-[11px] text-slate-300">
                      {s.source}
                      {s.pluginName ? `/${s.pluginName}` : ''}
                    </span>
                  </td>
                  <td className="max-w-md px-3 py-2.5">
                    <div className="line-clamp-1 text-slate-400">{s.description}</div>
                  </td>
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    <code className="text-[11px] text-slate-500">{s.contentHash.slice(0, 8)}</code>
                    {s.hasConflict && (
                      <span className="ml-1.5">
                        <Badge value="degraded" label={`重复×${s.conflictCount}`} />
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-slate-400">{s.usageCount30d}</td>
                </tr>
              ))}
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
                    {p.pluginName ? `/${p.pluginName}` : ''}] hash={p.contentHash} · {p.filePath}{' '}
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
    </div>
  );
}
