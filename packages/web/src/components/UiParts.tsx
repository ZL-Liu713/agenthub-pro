import React from 'react';

const BADGE_STYLES: Record<string, string> = {
  healthy: 'bg-emerald-500/15 text-emerald-300 ring-emerald-400/30',
  busy: 'bg-cyan-500/15 text-cyan-300 ring-cyan-400/35',
  degraded: 'bg-amber-500/15 text-amber-300 ring-amber-400/35',
  down: 'bg-rose-500/15 text-rose-300 ring-rose-400/35',
  unknown: 'bg-slate-700/50 text-slate-300 ring-slate-500/30',

  running: 'bg-cyan-500/15 text-cyan-300 ring-cyan-400/35',
  waiting_input: 'bg-amber-500/15 text-amber-300 ring-amber-400/35',
  stalled: 'bg-rose-500/15 text-rose-300 ring-rose-400/35',
  errored: 'bg-rose-500/15 text-rose-300 ring-rose-400/35',
  idle: 'bg-slate-800/80 text-slate-400 ring-slate-600/35',
  completed: 'bg-emerald-500/15 text-emerald-300 ring-emerald-400/30',
  cancelled: 'bg-slate-700/50 text-slate-300 ring-slate-500/30',

  P0: 'bg-rose-500/20 text-rose-200 ring-rose-400/45 font-semibold',
  P1: 'bg-amber-500/20 text-amber-200 ring-amber-400/40 font-semibold',
  P2: 'bg-sky-500/15 text-sky-300 ring-sky-400/30',
  P3: 'bg-slate-800 text-slate-400 ring-slate-600/35',

  Backlog: 'bg-slate-800/80 text-slate-300 ring-slate-600/40',
  Queued: 'bg-indigo-500/20 text-indigo-200 ring-indigo-400/35',
  Running: 'bg-cyan-500/20 text-cyan-200 ring-cyan-400/40',
  Stalled: 'bg-orange-500/20 text-orange-200 ring-orange-400/40',
  Blocked: 'bg-rose-500/20 text-rose-200 ring-rose-400/40',
  NeedsHuman: 'bg-fuchsia-500/20 text-fuchsia-200 ring-fuchsia-400/40 font-medium',
  Done: 'bg-emerald-500/20 text-emerald-200 ring-emerald-400/35',
  Archived: 'bg-slate-800 text-slate-500 ring-slate-700/40',

  L0: 'bg-slate-800 text-slate-300 ring-slate-600/40',
  L1: 'bg-emerald-500/15 text-emerald-300 ring-emerald-400/35',
  L2: 'bg-amber-500/15 text-amber-300 ring-amber-400/35',
  L3: 'bg-rose-500/25 text-rose-200 ring-rose-400/45 font-semibold',

  executed: 'bg-emerald-500/15 text-emerald-300 ring-emerald-400/30',
  approved: 'bg-teal-500/15 text-teal-300 ring-teal-400/30',
  pending_approval: 'bg-amber-500/20 text-amber-200 ring-amber-400/40 font-medium',
  failed: 'bg-rose-500/20 text-rose-200 ring-rose-400/40',
  rejected: 'bg-slate-800 text-slate-400 ring-slate-600/40',
  blocked_l3: 'bg-rose-500/25 text-rose-200 ring-rose-400/45 font-semibold',
  circuit_open: 'bg-fuchsia-500/20 text-fuchsia-200 ring-fuchsia-400/40 font-semibold',
  skipped_kill_switch: 'bg-slate-800 text-slate-400 ring-slate-600/40',
};

export function Badge({ value, label }: { value: string; label?: string }) {
  const cls = BADGE_STYLES[value] ?? 'bg-slate-800 text-slate-300 ring-slate-600/40';
  return (
    <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-[11px] ring-1 ring-inset ${cls}`}>
      {label ?? value}
    </span>
  );
}

export function KpiCard({
  label,
  value,
  sub,
  accent = 'slate',
  pulse = false,
}: {
  label: string;
  value: string | number;
  sub: string;
  accent?: 'emerald' | 'indigo' | 'amber' | 'rose' | 'slate' | 'cyan';
  pulse?: boolean;
}) {
  const glowMap = {
    emerald: 'from-emerald-500/15 via-transparent to-transparent border-emerald-500/30',
    cyan: 'from-cyan-500/15 via-transparent to-transparent border-cyan-500/35',
    indigo: 'from-indigo-500/15 via-transparent to-transparent border-indigo-500/30',
    amber: 'from-amber-500/15 via-transparent to-transparent border-amber-500/30',
    rose: 'from-rose-500/15 via-transparent to-transparent border-rose-500/35',
    slate: 'from-slate-500/10 via-transparent to-transparent border-slate-700/70',
  };
  const dotMap = {
    emerald: 'bg-emerald-400',
    cyan: 'bg-cyan-400',
    indigo: 'bg-indigo-400',
    amber: 'bg-amber-400',
    rose: 'bg-rose-400',
    slate: 'bg-slate-400',
  };
  return (
    <div
      className={`glass-panel relative overflow-hidden rounded-xl bg-gradient-to-br ${glowMap[accent]} p-4`}
    >
      <div className="flex items-center justify-between text-xs font-medium text-slate-400">
        <span>{label}</span>
        <span className="relative flex h-2 w-2">
          {pulse && (
            <span
              className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 ${dotMap[accent]}`}
            />
          )}
          <span className={`relative inline-flex h-2 w-2 rounded-full ${dotMap[accent]}`} />
        </span>
      </div>
      <div className="mt-1.5 font-mono text-2xl font-bold tracking-tight text-white">{value}</div>
      <div className="mt-1 text-[11px] text-slate-400">{sub}</div>
    </div>
  );
}

export function SectionCard({
  title,
  subtitle,
  action,
  children,
}: {
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="glass-panel rounded-xl">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 px-5 py-3.5">
        <div>
          <h2 className="text-sm font-semibold text-slate-100">{title}</h2>
          {subtitle && <p className="text-xs text-slate-400">{subtitle}</p>}
        </div>
        {action}
      </div>
      <div className="p-5">{children}</div>
    </section>
  );
}
