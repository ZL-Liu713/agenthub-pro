import React from 'react';
import type {
  AgentGraphNode,
  AgentInteractionEdge,
  TelemetryPoint,
  TopologySnapshot,
} from '@agenthub/shared';

const NODE_POS: Record<string, { x: number; y: number }> = {
  cloud: { x: 130, y: 78 },
  botmux: { x: 130, y: 185 },
  orca: { x: 130, y: 292 },
  'cc-connect': { x: 130, y: 382 },
  hub: { x: 470, y: 215 },
  agy: { x: 810, y: 110 },
  codex: { x: 810, y: 245 },
  'codex-sub': { x: 810, y: 365 },
};

const EDGE_COLOR: Record<AgentInteractionEdge['kind'], string> = {
  orchestrate: '#22d3ee',
  delegate: '#34d399',
  spawn: '#a78bfa',
  notify: '#fbbf24',
  sync: '#38bdf8',
};

const HEALTH_COLOR: Record<string, string> = {
  healthy: '#34d399',
  busy: '#22d3ee',
  degraded: '#fbbf24',
  down: '#fb7185',
  unknown: '#64748b',
};

function fmtTok(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function buildCurvePath(x1: number, y1: number, x2: number, y2: number): {
  d: string;
  midX: number;
  midY: number;
} {
  if (Math.abs(x1 - x2) < 20) {
    // Vertical arc slightly bowed right for codex -> codex-sub
    const cx = x1 + 58;
    const cy = (y1 + y2) / 2;
    return {
      d: `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`,
      midX: x1 + 36,
      midY: cy,
    };
  }
  const dx = (x2 - x1) * 0.48;
  const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  const midX = (x1 + x2) / 2;
  const midY = (y1 + y2) / 2;
  return { d, midX, midY };
}

export function LiveSparkline({
  points,
  label,
  color = '#22d3ee',
  valueText,
}: {
  points: number[];
  label: string;
  color?: string;
  valueText: string;
}) {
  const safe = points.length >= 2 ? points : [0, ...(points.length ? points : [0])];
  const max = Math.max(1, ...safe);
  const w = 130;
  const h = 34;
  const coords = safe
    .map((v, idx) => {
      const x = (idx / (safe.length - 1)) * w;
      const y = h - 4 - (v / max) * (h - 8);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const areaCoords = `0,${h} ${coords} ${w},${h}`;

  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-800/90 bg-slate-950/60 px-3 py-2">
      <div>
        <div className="text-[10px] uppercase tracking-wider text-slate-400">{label}</div>
        <div className="font-mono text-sm font-bold text-slate-100">{valueText}</div>
      </div>
      <svg width={w} height={h} className="overflow-visible">
        <defs>
          <linearGradient id={`grad-${label}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.35" />
            <stop offset="100%" stopColor={color} stopOpacity="0.02" />
          </linearGradient>
        </defs>
        <polygon points={areaCoords} fill={`url(#grad-${label})`} />
        <polyline
          points={coords}
          fill="none"
          stroke={color}
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </div>
  );
}

export function AgentTopologyCanvas({
  topology,
  selectedNodeId,
  onSelectNode,
}: {
  topology: TopologySnapshot;
  selectedNodeId: string | null;
  onSelectNode: (id: string | null) => void;
}) {
  const latestTelemetry: TelemetryPoint | undefined =
    topology.telemetryHistory[topology.telemetryHistory.length - 1];

  return (
    <div className="glass-panel rounded-xl overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 px-5 py-3.5">
        <div>
          <div className="flex items-center gap-2">
            <span className="relative flex h-2.5 w-2.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-cyan-400 opacity-75" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-cyan-400" />
            </span>
            <h2 className="text-sm font-semibold text-white">
              Agent 实时交互拓扑与协作流光网（点击节点联动下方轨迹图）
            </h2>
          </div>
          <p className="mt-0.5 text-xs text-slate-400">
            实时呈现本机 5 大 Agent、Codex {topology.codexSpawnEdgesTotal} 条主→子派生边、Botmux 托管路由与云端双向同步
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <LiveSparkline
            label="Total CPU"
            color="#22d3ee"
            valueText={`${latestTelemetry?.cpuTotal ?? 0}%`}
            points={topology.telemetryHistory.map((p) => p.cpuTotal)}
          />
          <LiveSparkline
            label="Active Mem"
            color="#a78bfa"
            valueText={`${Math.round(latestTelemetry?.memTotalMb ?? 0)} MB`}
            points={topology.telemetryHistory.map((p) => p.memTotalMb)}
          />
        </div>
      </div>

      {/* Legend bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/60 bg-slate-950/40 px-5 py-2 text-[11px] text-slate-400">
        <div className="flex flex-wrap items-center gap-4">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-4 rounded-full bg-cyan-400" /> 任务派发/编排
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-4 rounded-full bg-emerald-400" /> 托管/Worktree 协作
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-4 rounded-full bg-violet-400" /> 主→子 Agent 派生
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-4 rounded-full bg-amber-400" /> Botmux 通知流
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-4 rounded-full bg-sky-400" /> 云端双向同步
          </span>
        </div>
        {selectedNodeId && (
          <button
            onClick={() => onSelectNode(null)}
            className="text-cyan-400 hover:text-cyan-300 underline"
          >
            清除节点聚焦 ({selectedNodeId})
          </button>
        )}
      </div>

      {/* Interactive animated SVG canvas */}
      <div className="relative overflow-x-auto bg-[#050811]/80 px-2 py-3">
        <svg viewBox="0 0 960 440" className="mx-auto w-full min-w-[760px] max-w-[1100px]">
          <defs>
            <filter id="neon-glow" x="-30%" y="-30%" width="160%" height="160%">
              <feGaussianBlur stdDeviation="4" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          {/* Column backdrop lanes */}
          <rect x="20" y="18" width="220" height="404" rx="14" fill="rgba(15,23,42,0.35)" stroke="rgba(51,65,85,0.35)" />
          <text x="130" y="38" textAnchor="middle" fill="#64748b" fontSize="11" fontWeight="600">
            接入网关与编排层
          </text>

          <rect x="360" y="18" width="220" height="404" rx="14" fill="rgba(15,23,42,0.45)" stroke="rgba(34,211,238,0.22)" />
          <text x="470" y="38" textAnchor="middle" fill="#22d3ee" fontSize="11" fontWeight="600">
            AgentHub_Pro 核心控制面
          </text>

          <rect x="700" y="18" width="240" height="404" rx="14" fill="rgba(15,23,42,0.35)" stroke="rgba(51,65,85,0.35)" />
          <text x="820" y="38" textAnchor="middle" fill="#64748b" fontSize="11" fontWeight="600">
            执行引擎与子代理群
          </text>

          {/* Interaction Lines + Moving Glowing Particles */}
          {topology.edges.map((edge) => {
            const p1 = NODE_POS[edge.source];
            const p2 = NODE_POS[edge.target];
            if (!p1 || !p2) return null;
            const color = EDGE_COLOR[edge.kind];
            const dimmed =
              selectedNodeId !== null &&
              edge.source !== selectedNodeId &&
              edge.target !== selectedNodeId;
            const { d, midX, midY } = buildCurvePath(p1.x, p1.y, p2.x, p2.y);
            const dur = edge.intensity === 3 ? '1.6s' : edge.intensity === 2 ? '2.4s' : '3.6s';

            return (
              <g key={edge.id} opacity={dimmed ? 0.16 : 1} className="transition-opacity duration-300">
                {/* Base soft line */}
                <path d={d} fill="none" stroke={color} strokeOpacity={edge.active ? 0.25 : 0.1} strokeWidth={edge.intensity + 2} />
                {/* Animated dashed flow line */}
                <path
                  id={`edge-path-${edge.id}`}
                  d={d}
                  fill="none"
                  stroke={color}
                  strokeOpacity={edge.active ? 0.85 : 0.35}
                  strokeWidth={edge.active ? 2 : 1.2}
                  className={edge.active ? (edge.intensity === 3 ? 'edge-flow-fast' : 'edge-flow') : ''}
                />
                {/* Moving luminous packet particle */}
                {edge.active && (
                  <circle r={edge.intensity === 3 ? 4 : 3} fill={color} filter="url(#neon-glow)">
                    <animateMotion dur={dur} repeatCount="indefinite" path={d} />
                  </circle>
                )}
                {/* Edge metric pill */}
                <g transform={`translate(${midX}, ${midY})`}>
                  <rect
                    x="-62"
                    y="-10"
                    width="124"
                    height="20"
                    rx="10"
                    fill="rgba(6, 10, 20, 0.92)"
                    stroke={color}
                    strokeOpacity={edge.active ? 0.55 : 0.22}
                  />
                  <text
                    textAnchor="middle"
                    y="3.5"
                    fill={edge.active ? '#e2e8f0' : '#64748b'}
                    fontSize="9.5"
                    fontWeight="500"
                  >
                    {edge.metricText.slice(0, 20)}
                  </text>
                </g>
              </g>
            );
          })}

          {/* Agent Nodes */}
          {topology.nodes.map((node: AgentGraphNode) => {
            const pos = NODE_POS[node.id];
            if (!pos) return null;
            const hColor = HEALTH_COLOR[node.health] ?? '#64748b';
            const isSelected = selectedNodeId === node.id;
            const isHub = node.kind === 'hub';
            const cardW = isHub ? 176 : 184;
            const cardH = isHub ? 94 : 74;

            return (
              <g
                key={node.id}
                transform={`translate(${pos.x}, ${pos.y})`}
                onClick={() => onSelectNode(isSelected ? null : node.id)}
                className="cursor-pointer"
              >
                {/* Pulsing radar halo when busy or hub */}
                {(node.health === 'busy' || node.runningDispatches > 0 || isHub) && (
                  <rect
                    x={-cardW / 2 - 4}
                    y={-cardH / 2 - 4}
                    width={cardW + 8}
                    height={cardH + 8}
                    rx="16"
                    fill="none"
                    stroke={hColor}
                    strokeWidth="1.5"
                    className="pulse-ring"
                  />
                )}

                <rect
                  x={-cardW / 2}
                  y={-cardH / 2}
                  width={cardW}
                  height={cardH}
                  rx="12"
                  fill={isSelected ? 'rgba(14, 116, 144, 0.35)' : isHub ? 'rgba(15, 23, 42, 0.96)' : 'rgba(15, 23, 42, 0.9)'}
                  stroke={isSelected ? '#22d3ee' : hColor}
                  strokeWidth={isSelected || isHub ? 2 : 1.2}
                />

                {/* Status LED */}
                <circle cx={-cardW / 2 + 16} cy={-cardH / 2 + 18} r="4.5" fill={hColor} filter="url(#neon-glow)" />

                <text
                  x={-cardW / 2 + 28}
                  y={-cardH / 2 + 22}
                  fill="#f8fafc"
                  fontSize={isHub ? '13' : '12'}
                  fontWeight="700"
                >
                  {node.label}
                </text>
                <text
                  x={-cardW / 2 + 14}
                  y={-cardH / 2 + 39}
                  fill="#94a3b8"
                  fontSize="10"
                >
                  {node.sublabel}
                </text>

                {/* Live telemetry footer inside node */}
                <text
                  x={-cardW / 2 + 14}
                  y={cardH / 2 - 12}
                  fill={hColor}
                  fontSize="10"
                  fontWeight="600"
                >
                  {node.runningDispatches > 0
                    ? `⚡ 执行中 ${node.runningDispatches} · `
                    : ''}
                  活跃 {node.activeSessions}
                  {node.todayTokens > 0 ? ` · 今日 ${fmtTok(node.todayTokens)}` : ''}
                  {node.memoryMb > 0 && node.todayTokens === 0 ? ` · ${Math.round(node.memoryMb)}MB` : ''}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
