import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bell,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Edit3,
  Eye,
  FileCode2,
  Filter,
  Flame,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitCommit,
  Layers,
  ListChecks,
  PenLine,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  Server,
  SlidersHorizontal,
  Terminal,
  Trash2,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import type {
  DailyDigestRepoCommit,
  DailyDigestReport,
  DailyDigestSessionItem,
  DailyDigestUnresolvedItem,
  DailyDigestWorkstream,
  PlatformSettings,
} from '@agenthub/shared';
import { api, formatRelativeTime } from '../api/client';

type ViewMode = 'workstreams' | 'code' | 'sessions';
type StatusFilter = 'all' | 'shipped' | 'in_progress' | 'blocked';
type BlockerTab = 'today' | 'backlog' | 'dirty';
type TokenTab = 'sessions' | 'runtime' | 'host';
type ReportTemplate = 'feishu' | 'deep' | 'weekly' | 'standup';

interface FocusGoalItem {
  id: string;
  text: string;
  done: boolean;
  synced?: boolean;
}

interface StoredReviewNote {
  note: string;
  goals: FocusGoalItem[];
  excludedIds: string[];
}

const RUNTIME_META: Record<
  string,
  { label: string; pill: string; bar: string; dot: string }
> = {
  agy: {
    label: 'AGY',
    pill: 'border-indigo-400/30 bg-indigo-500/12 text-indigo-300',
    bar: 'bg-indigo-400',
    dot: 'bg-indigo-400',
  },
  codex: {
    label: 'Codex',
    pill: 'border-amber-400/30 bg-amber-500/12 text-amber-300',
    bar: 'bg-amber-400',
    dot: 'bg-amber-400',
  },
  claude: {
    label: 'Claude',
    pill: 'border-purple-400/30 bg-purple-500/12 text-purple-300',
    bar: 'bg-purple-400',
    dot: 'bg-purple-400',
  },
  botmux: {
    label: 'Botmux',
    pill: 'border-emerald-400/30 bg-emerald-500/12 text-emerald-300',
    bar: 'bg-emerald-400',
    dot: 'bg-emerald-400',
  },
  orca: {
    label: 'Orca',
    pill: 'border-sky-400/30 bg-sky-500/12 text-sky-300',
    bar: 'bg-sky-400',
    dot: 'bg-sky-400',
  },
  'cc-connect': {
    label: 'cc-connect',
    pill: 'border-rose-400/30 bg-rose-500/12 text-rose-300',
    bar: 'bg-rose-400',
    dot: 'bg-rose-400',
  },
};

const WS_STATUS_META: Record<
  DailyDigestWorkstream['status'],
  { label: string; rail: string; chip: string; dot: string }
> = {
  shipped: {
    label: '已交付',
    rail: 'border-l-emerald-500/75',
    chip: 'border-emerald-500/30 bg-emerald-500/12 text-emerald-300',
    dot: 'bg-emerald-400',
  },
  in_progress: {
    label: '推进中',
    rail: 'border-l-cyan-400/75',
    chip: 'border-cyan-500/30 bg-cyan-500/12 text-cyan-300',
    dot: 'bg-cyan-400',
  },
  blocked: {
    label: '待拍板',
    rail: 'border-l-amber-400/85',
    chip: 'border-amber-500/35 bg-amber-500/15 text-amber-200',
    dot: 'bg-amber-400',
  },
  review: {
    label: '待整理',
    rail: 'border-l-slate-500/70',
    chip: 'border-slate-700 bg-slate-800/70 text-slate-300',
    dot: 'bg-slate-400',
  },
};

const TEMPLATE_META: Array<{ key: ReportTemplate; label: string; titlePrefix: string }> = [
  { key: 'feishu', label: '飞书精简', titlePrefix: '今日 Agent 战报' },
  { key: 'deep', label: '深度复盘', titlePrefix: '每日深度复盘' },
  { key: 'weekly', label: '周报 Bullet', titlePrefix: '周报素材摘录' },
  { key: 'standup', label: '明日 Standup', titlePrefix: 'Standup 同步' },
];

function fmtTok(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  const totalMin = Math.round(ms / 60_000);
  if (totalMin < 1) return '<1m';
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function getTodayShanghai(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function shiftDate(dateStr: string, deltaDays: number): string {
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(ms)) return dateStr;
  return new Date(ms + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

function formatWeekdayZh(dateStr: string): string {
  const ms = Date.parse(`${dateStr}T12:00:00Z`);
  if (!Number.isFinite(ms)) return '';
  const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  return names[new Date(ms).getUTCDay()] ?? '';
}

function formatDeltaPct(current: number, baseline: number): { text: string; up: boolean } | null {
  if (!Number.isFinite(baseline) || baseline <= 0) return null;
  const pct = Math.round(((current - baseline) / baseline) * 100);
  if (pct === 0) return { text: '持平 7D', up: true };
  return { text: `${pct > 0 ? '+' : ''}${pct}% vs 7D`, up: pct >= 0 };
}

function loadStoredReview(date: string): StoredReviewNote {
  try {
    const raw = window.localStorage.getItem(`agenthub.digest.review.${date}`);
    if (!raw) return { note: '', goals: [], excludedIds: [] };
    const parsed = JSON.parse(raw) as Partial<StoredReviewNote>;
    return {
      note: typeof parsed.note === 'string' ? parsed.note : '',
      goals: Array.isArray(parsed.goals) ? parsed.goals : [],
      excludedIds: Array.isArray(parsed.excludedIds) ? parsed.excludedIds : [],
    };
  } catch {
    return { note: '', goals: [], excludedIds: [] };
  }
}

function saveStoredReview(date: string, data: StoredReviewNote): void {
  try {
    window.localStorage.setItem(`agenthub.digest.review.${date}`, JSON.stringify(data));
  } catch {
    // ignore quota errors
  }
}

function triggerDownload(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function buildCuratedMarkdown(params: {
  report: DailyDigestReport;
  workstreams: DailyDigestWorkstream[];
  excludedSet: Set<string>;
  template: ReportTemplate;
  note: string;
  goals: FocusGoalItem[];
}): string {
  const { report, workstreams, excludedSet, template, note, goals } = params;
  const repoByName = new Map(report.repoActivity.map((r) => [r.repoName, r]));
  const sessById = new Map(report.highlights.map((s) => [s.id, s]));
  const selectedRepos = report.repoActivity.filter((r) => !excludedSet.has(`repo:${r.repoName}`));
  const selectedSessions = report.highlights.filter((s) => !excludedSet.has(s.id));
  const todayBlockers = report.unresolved.filter((u) => !u.isHistoricalBacklog);
  const backlogBlockers = report.unresolved.filter((u) => u.isHistoricalBacklog);
  const openGoals = goals.filter((g) => !g.done && g.text.trim());
  const m = report.metrics;
  const churn =
    (m.insertionsToday ?? 0) > 0 || (m.deletionsToday ?? 0) > 0
      ? ` (+${m.insertionsToday ?? 0}/-${m.deletionsToday ?? 0})`
      : '';

  if (template === 'weekly') {
    const lines: string[] = [`### ${report.date} (${formatWeekdayZh(report.date)}) 进展摘录`, ''];
    for (const ws of workstreams) {
      const wsRepos = ws.repoNames
        .map((n) => repoByName.get(n))
        .filter((x): x is DailyDigestRepoCommit => Boolean(x) && !excludedSet.has(`repo:${x!.repoName}`));
      const wsSess = ws.sessionIds
        .map((id) => sessById.get(id))
        .filter((x): x is DailyDigestSessionItem => Boolean(x) && !excludedSet.has(x!.id));
      if (wsRepos.length === 0 && wsSess.length === 0) continue;
      const statusTag = WS_STATUS_META[ws.status].label;
      const commitSummary = wsRepos
        .filter((r) => r.commitsToday > 0)
        .map((r) => `${r.commitsToday} commits`)
        .join(', ');
      const topConc = wsSess[0]?.conclusion.slice(0, 120) || wsRepos[0]?.latestCommits[0]?.subject || '';
      lines.push(
        `- **${ws.name}** [${statusTag}]${commitSummary ? ` (${commitSummary})` : ''}：${topConc}`
      );
    }
    if (note.trim()) lines.push('', `- **关键复盘**：${note.trim()}`);
    return lines.join('\n').trim();
  }

  if (template === 'standup') {
    const lines: string[] = [`**Standup 同步 (${report.date})**`, '', '**已完成 / 推进中**'];
    for (const s of selectedSessions.slice(0, 6)) {
      const prefix = s.projectName && !s.title.includes(s.projectName) ? `${s.projectName} | ` : '';
      lines.push(`- ${prefix}${s.title}：${s.conclusion.slice(0, 95)}`);
    }
    if (selectedRepos.some((r) => r.commitsToday > 0)) {
      const repoLine = selectedRepos
        .filter((r) => r.commitsToday > 0)
        .map((r) => `${r.repoName} (${r.commitsToday} 提交)`)
        .join(' | ');
      lines.push(`- 代码合入：${repoLine}${churn}`);
    }
    lines.push('', '**下一步计划**');
    if (openGoals.length > 0) {
      for (const g of openGoals) lines.push(`- [ ] ${g.text.trim()}`);
    } else if (selectedRepos.some((r) => r.dirtyFiles > 0)) {
      for (const r of selectedRepos.filter((x) => x.dirtyFiles > 0)) {
        lines.push(`- [ ] 整理并提交 ${r.repoName} (${r.branch}) 的 ${r.dirtyFiles} 个未提交改动`);
      }
    } else {
      lines.push('- [ ] 推进今日在跑会话收口与验收');
    }
    if (todayBlockers.length > 0 || backlogBlockers.length > 0) {
      lines.push('', '**阻塞 / 需拍板**');
      for (const u of [...todayBlockers, ...backlogBlockers.slice(0, 3)]) {
        lines.push(`- [${u.kind}] ${u.title}`);
      }
    }
    return lines.join('\n').trim();
  }

  if (template === 'deep') {
    const lines: string[] = [
      `# 每日 Agent 产出复盘 (${report.date} ${formatWeekdayZh(report.date)})`,
      '',
      `> ${report.headline}`,
      '',
      `- 活跃会话：${m.activeSessionsToday} (完成 ${m.completedSessionsToday}) | 解决需求：${m.completedTurnsToday ?? 0} 轮`,
      `- 代码交付：${m.commitsToday} 次提交${churn} | 涉及 ${m.reposTouched} 仓库`,
      `- 当日算力：${fmtTok(m.todayTokens)} tokens (约 $${m.todayEstimatedCostUsd.toFixed(2)}) | 30D 缓存命中 ${m.cacheHitRate30d.toFixed(1)}%`,
      '',
      '## 按项目战果',
    ];
    for (const ws of workstreams) {
      const wsRepos = ws.repoNames
        .map((n) => repoByName.get(n))
        .filter((x): x is DailyDigestRepoCommit => Boolean(x) && !excludedSet.has(`repo:${x!.repoName}`));
      const wsSess = ws.sessionIds
        .map((id) => sessById.get(id))
        .filter((x): x is DailyDigestSessionItem => Boolean(x) && !excludedSet.has(x!.id));
      if (wsRepos.length === 0 && wsSess.length === 0) continue;
      lines.push('', `### ${ws.name} (${WS_STATUS_META[ws.status].label})`);
      for (const r of wsRepos) {
        if (r.commitsToday > 0) {
          lines.push(`- 仓库 \`${r.repoName}\` (${r.branch}): ${r.commitsToday} 提交 (+${r.insertionsToday ?? 0}/-${r.deletionsToday ?? 0})`);
          for (const c of r.latestCommits.slice(0, 5)) {
            lines.push(`  - \`${c.hash}\` ${c.subject} (${c.time})`);
          }
        }
        if (r.dirtyFiles > 0) lines.push(`- 待提交改动：${r.repoName} (${r.dirtyFiles} 个文件)`);
      }
      for (const s of wsSess) {
        const rtLabel = RUNTIME_META[s.runtime]?.label ?? s.runtime.toUpperCase();
        lines.push(`- **[${rtLabel}] ${s.title}**：${s.conclusion}`);
      }
    }
    if (report.unresolved.length > 0) {
      lines.push('', `## 待跟进事项 (${report.unresolved.length})`);
      for (const u of report.unresolved) {
        lines.push(`- [${u.kind}] **${u.title}**${u.ageDays && u.ageDays >= 2 ? ` (${u.ageDays}d前)` : ''}${u.reason ? ` — ${u.reason}` : ''}`);
      }
    }
    if (note.trim()) lines.push('', '## 个人复盘手记', note.trim());
    if (openGoals.length > 0) {
      lines.push('', '## 明日 Top Focus');
      for (const g of openGoals) lines.push(`- [ ] ${g.text.trim()}`);
    }
    return lines.join('\n').trim();
  }

  const lines: string[] = [report.headline, ''];
  const committedRepos = selectedRepos.filter((r) => r.commitsToday > 0);
  if (committedRepos.length > 0) {
    lines.push('**代码产出**');
    for (const r of committedRepos.slice(0, 6)) {
      const diff =
        (r.insertionsToday ?? 0) > 0 || (r.deletionsToday ?? 0) > 0
          ? ` (+${r.insertionsToday ?? 0}/-${r.deletionsToday ?? 0})`
          : '';
      const subjects = r.latestCommits
        .slice(0, 3)
        .map((c) => `\`${c.hash}\` ${c.subject.slice(0, 54)}`)
        .join('；');
      lines.push(`- **${r.repoName}** (${r.branch}): ${r.commitsToday} 提交${diff} — ${subjects}`);
    }
    lines.push('');
  }
  if (selectedSessions.length > 0) {
    lines.push('**重点进展**');
    for (const s of selectedSessions.slice(0, 6)) {
      const rtLabel = RUNTIME_META[s.runtime]?.label ?? s.runtime.toUpperCase();
      lines.push(`- [${rtLabel}] **${s.title.slice(0, 44)}**：${s.conclusion.slice(0, 115)}`);
    }
    lines.push('');
  }
  if (todayBlockers.length > 0 || backlogBlockers.length > 0) {
    lines.push(`**待跟进 (${report.unresolved.length})**`);
    for (const u of [...todayBlockers, ...backlogBlockers].slice(0, 5)) {
      const age = u.ageDays && u.ageDays >= 2 ? ` (${u.ageDays}d前)` : '';
      lines.push(`- [${u.kind}] **${u.title.slice(0, 48)}**${age}`);
    }
    lines.push('');
  }
  if (note.trim()) lines.push(`**今日手记**：${note.trim()}`, '');
  if (openGoals.length > 0) {
    lines.push('**明日 Focus**');
    for (const g of openGoals.slice(0, 4)) lines.push(`- ${g.text.trim()}`);
  }
  return lines.join('\n').trim();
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
  const todayStr = getTodayShanghai();
  const [date, setDate] = useState(() => initialDate || todayStr);
  const [report, setReport] = useState<DailyDigestReport | null>(null);
  const [settings, setSettings] = useState<PlatformSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [pushing, setPushing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showSettings, setShowSettings] = useState(false);

  const [viewMode, setViewMode] = useState<ViewMode>('workstreams');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [blockerTab, setBlockerTab] = useState<BlockerTab>('today');
  const [tokenTab, setTokenTab] = useState<TokenTab>('sessions');
  const [template, setTemplate] = useState<ReportTemplate>('feishu');
  const [editingDraft, setEditingDraft] = useState(false);
  const [customDraft, setCustomDraft] = useState('');
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [expandedDirty, setExpandedDirty] = useState<Set<string>>(() => new Set());
  const [showNoise, setShowNoise] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [note, setNote] = useState('');
  const [goals, setGoals] = useState<FocusGoalItem[]>([]);
  const [newGoalText, setNewGoalText] = useState('');
  const [excludedIds, setExcludedIds] = useState<string[]>([]);

  useEffect(() => {
    if (initialDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDate)) {
      setDate(initialDate);
    }
  }, [initialDate]);

  useEffect(() => {
    const stored = loadStoredReview(date);
    setNote(stored.note);
    setGoals(stored.goals);
    setExcludedIds(stored.excludedIds);
    setEditingDraft(false);
    setCustomDraft('');
  }, [date]);

  const persistReview = (next: Partial<StoredReviewNote>) => {
    saveStoredReview(date, {
      note: next.note ?? note,
      goals: next.goals ?? goals,
      excludedIds: next.excludedIds ?? excludedIds,
    });
  };

  const load = useCallback(async () => {
    try {
      const [d, s] = await Promise.all([api.getDigest(date), api.getSettings()]);
      setReport(d);
      setSettings(s.settings);
    } finally {
      setLoading(false);
    }
  }, [date]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  const todayBlockers = useMemo(
    () => (report?.unresolved ?? []).filter((u) => !u.isHistoricalBacklog),
    [report?.unresolved]
  );
  const backlogBlockers = useMemo(
    () => (report?.unresolved ?? []).filter((u) => u.isHistoricalBacklog),
    [report?.unresolved]
  );
  const dirtyRepos = useMemo(
    () => (report?.repoActivity ?? []).filter((r) => r.dirtyFiles > 0),
    [report?.repoActivity]
  );

  useEffect(() => {
    if (todayBlockers.length > 0) setBlockerTab('today');
    else if (backlogBlockers.length > 0) setBlockerTab('backlog');
    else if (dirtyRepos.length > 0) setBlockerTab('dirty');
  }, [date, todayBlockers.length, backlogBlockers.length, dirtyRepos.length]);

  const workstreams = useMemo(() => report?.workstreams ?? [], [report?.workstreams]);
  const excludedSet = useMemo(() => new Set(excludedIds), [excludedIds]);

  const generatedMarkdown = useMemo(() => {
    if (!report) return '';
    return buildCuratedMarkdown({ report, workstreams, excludedSet, template, note, goals });
  }, [report, workstreams, excludedSet, template, note, goals]);

  const finalMarkdown = editingDraft ? customDraft : generatedMarkdown;
  const activeTplMeta = TEMPLATE_META.find((t) => t.key === template) ?? TEMPLATE_META[0];
  const isToday = date === todayStr;

  const handlePush = async () => {
    if (!report) return;
    setPushing(true);
    try {
      const res = await api.pushDigest(date, {
        customTitle: `${activeTplMeta.titlePrefix} (${report.date})`,
        customMarkdown: finalMarkdown,
      });
      setReport(res.report);
      onToast(
        res.ok
          ? `「${activeTplMeta.label}」战报 (${date}) 已推送至飞书机器人`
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

  const handleCopyText = async (txt: string, msg: string) => {
    try {
      await navigator.clipboard.writeText(txt);
      onToast(msg);
    } catch {
      onToast('复制失败，请手动选中复制');
    }
  };

  const handleMarkTaskDone = async (taskId: string, title: string) => {
    setBusyKey(`done:${taskId}`);
    try {
      await api.updateTask(taskId, { status: 'Done' });
      onToast(`已标记完成「${title.slice(0, 28)}」`);
      await load();
    } finally {
      setBusyKey(null);
    }
  };

  const handleEscalateTask = async (taskId: string, title: string) => {
    setBusyKey(`esc:${taskId}`);
    try {
      const r = await api.escalateTaskNow(taskId);
      onToast(r.ok ? `已触发飞书提醒「${title.slice(0, 24)}」` : '提醒触发失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleCreateTomorrowTask = async (
    title: string,
    description: string,
    ownerAgent = 'agy',
    goalId?: string
  ) => {
    const key = goalId ? `goal:${goalId}` : `add:${title}`;
    setBusyKey(key);
    try {
      await api.createTask({
        title: title.slice(0, 120),
        description: description.slice(0, 400),
        priority: 'P1',
        status: 'Backlog',
        category: '工作开发',
        ownerAgent,
      });
      if (goalId) {
        const next = goals.map((g) => (g.id === goalId ? { ...g, synced: true } : g));
        setGoals(next);
        persistReview({ goals: next });
      }
      onToast(`已加入明日待办池「${title.slice(0, 28)}」`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleAddGoal = () => {
    const t = newGoalText.trim();
    if (!t) return;
    const next = [...goals, { id: `g_${Date.now()}`, text: t, done: false }];
    setGoals(next);
    setNewGoalText('');
    persistReview({ goals: next });
  };

  const toggleInclude = (key: string) => {
    const next = excludedSet.has(key)
      ? excludedIds.filter((x) => x !== key)
      : [...excludedIds, key];
    setExcludedIds(next);
    persistReview({ excludedIds: next });
  };

  const toggleWorkstreamInclude = (ws: DailyDigestWorkstream) => {
    const keys = [...ws.repoNames.map((n) => `repo:${n}`), ...ws.sessionIds];
    const allExcluded = keys.length > 0 && keys.every((k) => excludedSet.has(k));
    const nextSet = new Set(excludedIds);
    for (const k of keys) {
      if (allExcluded) nextSet.delete(k);
      else nextSet.add(k);
    }
    const next = Array.from(nextSet);
    setExcludedIds(next);
    persistReview({ excludedIds: next });
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleDirtyExpand = (repoName: string) => {
    setExpandedDirty((prev) => {
      const next = new Set(prev);
      if (next.has(repoName)) next.delete(repoName);
      else next.add(repoName);
      return next;
    });
  };

  if (loading && !report) {
    return (
      <div className="mx-auto max-w-6xl space-y-4" role="status" aria-busy="true">
        <div className="h-28 animate-pulse rounded-xl border border-slate-800 bg-slate-900/60" />
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="h-24 animate-pulse rounded-xl border border-slate-800 bg-slate-900/50" />
          ))}
        </div>
      </div>
    );
  }

  const m = report?.metrics;
  const cmp = report?.comparison;
  const repoByName = new Map<string, DailyDigestRepoCommit>(
    (report?.repoActivity ?? []).map((r) => [r.repoName, r])
  );
  const sessById = new Map<string, DailyDigestSessionItem>(
    (report?.highlights ?? []).map((s) => [s.id, s])
  );
  const lowSignalList = report?.lowSignalHighlights ?? [];

  const totalSelectable = (report?.highlights.length ?? 0) + (report?.repoActivity.length ?? 0);
  const selectedCount =
    (report?.highlights.filter((s) => !excludedSet.has(s.id)).length ?? 0) +
    (report?.repoActivity.filter((r) => !excludedSet.has(`repo:${r.repoName}`)).length ?? 0);

  const filteredWorkstreams = workstreams.filter((ws) =>
    statusFilter === 'all' ? true : ws.status === statusFilter
  );
  const filteredSessions = (report?.highlights ?? []).filter((s) => {
    if (statusFilter === 'all') return true;
    if (statusFilter === 'shipped') return s.status === 'completed' || s.status === 'idle';
    if (statusFilter === 'in_progress') return s.status === 'running';
    return s.status === 'waiting_input' || s.status === 'errored' || s.status === 'stalled';
  });

  const hourly =
    report?.hourlyTurns && report.hourlyTurns.length === 24
      ? report.hourlyTurns
      : new Array<number>(24).fill(0);
  const maxHour = Math.max(1, ...hourly);
  const totalHourTurns = hourly.reduce((a, b) => a + b, 0);
  const peakHour = hourly.reduce((best, v, idx) => (v > hourly[best] ? idx : best), 0);

  const commitDelta =
    cmp && m && cmp.avg7dCommits > 0 ? formatDeltaPct(m.commitsToday, cmp.avg7dCommits) : null;
  const turnDelta =
    cmp && m && cmp.avg7dTurns > 0 && (m.completedTurnsToday ?? 0) > 0
      ? formatDeltaPct(m.completedTurnsToday ?? 0, cmp.avg7dTurns)
      : null;

  const maxSessionTok = Math.max(1, ...(report?.topTokenSessions.map((t) => t.tokens) ?? [1]));
  const maxRtTok = Math.max(1, ...(report?.byRuntime.map((r) => r.tokens || r.sessions) ?? [1]));
  const byHostList = report?.byHost ?? [];
  const maxHostTok = Math.max(1, ...byHostList.map((h) => h.tokens || h.sessions));

  const enabledRulesCount = settings
    ? [
        settings.notifyOnSessionComplete,
        settings.notifyOnWaitingInput,
        settings.notifyOnDaemonDown,
        settings.notifyOnTokenSpike,
      ].filter(Boolean).length
    : 0;

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      {/* 1. Editorial Hero Briefing Surface */}
      <section className="relative overflow-hidden rounded-xl border border-slate-800/90 bg-gradient-to-b from-slate-900/95 to-[#090e1c]/95 px-5 py-4 text-slate-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-24 left-12 h-48 w-80 rounded-full bg-cyan-500/8 blur-3xl"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-24 right-10 h-44 w-72 rounded-full bg-emerald-500/6 blur-3xl"
        />

        <div className="relative flex flex-col justify-between gap-4 lg:flex-row lg:items-center">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1.5 rounded-md border border-slate-700/80 bg-slate-950/70 px-2 py-0.5 font-mono text-slate-200">
                <CalendarDays className="h-3 w-3 text-cyan-400" />
                {date} | {formatWeekdayZh(date)}
              </span>
              {cmp?.paceLabel && (
                <span
                  className={`rounded-md border px-2 py-0.5 font-medium ${
                    isToday
                      ? 'border-cyan-500/30 bg-cyan-500/10 text-cyan-300'
                      : 'border-slate-700 bg-slate-800/70 text-slate-300'
                  }`}
                >
                  {cmp.paceLabel}
                </span>
              )}
              {cmp && cmp.currentStreakDays > 0 && (
                <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 font-mono text-amber-300">
                  <Flame className="h-3 w-3" /> 连续 {cmp.currentStreakDays} 天
                </span>
              )}
              <button
                type="button"
                onClick={() => setShowSettings((v) => !v)}
                className="inline-flex items-center gap-1 rounded-md border border-slate-700/70 bg-slate-950/60 px-2 py-0.5 text-slate-300 transition hover:border-cyan-500/40 hover:text-cyan-200"
                title="点击展开/收起底部定时战报与飞书推送时间设置"
              >
                <Bell className="h-3 w-3 text-cyan-400" />
                {report?.pushedAt
                  ? `已推送 ${new Date(report.pushedAt).toLocaleTimeString('zh-CN', {
                      hour: '2-digit',
                      minute: '2-digit',
                      hour12: false,
                    })} | `
                  : ''}
                {settings?.dailyDigestEnabled
                  ? `自动推送 ${String(settings.dailyDigestHour).padStart(2, '0')}:${String(settings.dailyDigestMinute).padStart(2, '0')}`
                  : '自动推送未开启'}
              </button>
            </div>

            <h2 className="text-lg font-semibold tracking-tight text-white">
              {isToday ? '今日产出复盘' : `${date} 产出复盘`}
            </h2>

            <p className="max-w-3xl text-xs leading-relaxed text-slate-300">
              {report?.headline ?? '正在汇总当日会话、代码提交与 Token 归因...'}
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <div className="inline-flex items-center rounded-lg border border-slate-700/80 bg-slate-950/80 p-0.5">
              <button
                type="button"
                onClick={() => setDate((d) => shiftDate(d, -1))}
                aria-label="前一天"
                className="rounded-md p-1.5 text-slate-300 hover:bg-slate-800"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <input
                type="date"
                value={date}
                max={todayStr}
                onChange={(e) => setDate(e.target.value)}
                aria-label="选择复盘日期"
                className="bg-transparent px-1 font-mono text-[11px] text-slate-200 outline-none"
              />
              <button
                type="button"
                disabled={isToday}
                onClick={() => setDate((d) => shiftDate(d, 1))}
                aria-label="后一天"
                className="rounded-md p-1.5 text-slate-300 hover:bg-slate-800 disabled:opacity-30"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>

            {!isToday && (
              <button
                type="button"
                onClick={() => setDate(todayStr)}
                className="h-8 rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-xs text-cyan-300 hover:bg-slate-800"
              >
                回今天
              </button>
            )}

            <button
              type="button"
              onClick={() => void load()}
              aria-label="刷新"
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-xs text-slate-200 hover:bg-slate-800"
            >
              <RefreshCw className="h-3.5 w-3.5 text-slate-400" />
            </button>

            <button
              type="button"
              disabled={!report}
              onClick={() =>
                void handleCopyText(finalMarkdown, `已复制「${activeTplMeta.label}」Markdown`)
              }
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
            >
              <Copy className="h-3.5 w-3.5 text-slate-400" /> 复制 ({activeTplMeta.label})
            </button>

            <button
              type="button"
              disabled={pushing || !report}
              onClick={() => void handlePush()}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-cyan-500 px-3.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400 disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              {pushing ? '推送中...' : '推到飞书 Bot'}
            </button>
          </div>
        </div>
      </section>

      {/* 2. 5-Tile Telemetry KPI Strip */}
      {report && m && (
        <section className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-5">
          <div className="relative overflow-hidden rounded-xl border border-slate-800/85 bg-[#0b1120]/90 p-3.5">
            <div className="absolute inset-x-0 top-0 h-[2px] bg-emerald-500/60" />
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span>代码交付</span>
              <span className="font-mono text-[10px] text-slate-500">{m.reposTouched} 仓</span>
            </div>
            <div className="mt-2 flex items-baseline gap-2">
              <span className="font-mono text-2xl font-bold tabular-nums tracking-tight text-emerald-300">
                {m.commitsToday}
              </span>
              <span className="text-[11px] text-slate-400">提交</span>
              {((m.insertionsToday ?? 0) > 0 || (m.deletionsToday ?? 0) > 0) && (
                <span className="ml-auto font-mono text-[10px] tabular-nums">
                  <span className="text-emerald-400">+{m.insertionsToday ?? 0}</span>{' '}
                  <span className="text-rose-400">-{m.deletionsToday ?? 0}</span>
                </span>
              )}
            </div>
            <div className="mt-2 flex items-center justify-between text-[10px] text-slate-500">
              <span>{cmp && cmp.avg7dCommits > 0 ? `7D均 ${cmp.avg7dCommits}` : '代码提交'}</span>
              {commitDelta && !isToday && (
                <span
                  className={`inline-flex items-center gap-0.5 font-mono ${
                    commitDelta.up ? 'text-emerald-400' : 'text-slate-400'
                  }`}
                >
                  {commitDelta.up ? (
                    <TrendingUp className="h-2.5 w-2.5" />
                  ) : (
                    <TrendingDown className="h-2.5 w-2.5" />
                  )}
                  {commitDelta.text}
                </span>
              )}
              {isToday && (m.dirtyReposCount ?? dirtyRepos.length) > 0 && (
                <span className="font-mono text-amber-300">
                  {m.dirtyReposCount ?? dirtyRepos.length} 仓未提交
                </span>
              )}
            </div>
          </div>

          <div className="relative overflow-hidden rounded-xl border border-slate-800/85 bg-[#0b1120]/90 p-3.5">
            <div className="absolute inset-x-0 top-0 h-[2px] bg-cyan-400/60" />
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span>需求与会话</span>
              <span className="font-mono text-[10px] text-slate-500">{workstreams.length} 主题</span>
            </div>
            <div className="mt-2 flex items-baseline gap-2">
              <span className="font-mono text-2xl font-bold tabular-nums tracking-tight text-cyan-300">
                {(m.completedTurnsToday ?? 0) > 0 ? m.completedTurnsToday : m.activeSessionsToday}
              </span>
              <span className="text-[11px] text-slate-400">
                {(m.completedTurnsToday ?? 0) > 0 ? '轮' : '会话'}
              </span>
              <span className="ml-auto font-mono text-[10px] tabular-nums text-slate-400">
                {m.completedSessionsToday} 交付
                {(m.runningSessionsToday ?? 0) > 0
                  ? ` | ${m.runningSessionsToday} 在跑`
                  : ` / ${m.activeSessionsToday}`}
              </span>
            </div>
            <div className="mt-2 flex items-center justify-between text-[10px] text-slate-500">
              <span>
                {cmp && cmp.avg7dTurns > 0
                  ? `7D均 ${cmp.avg7dTurns} 轮`
                  : `已过滤噪声 ${lowSignalList.length}`}
              </span>
              {turnDelta && !isToday ? (
                <span className={`font-mono ${turnDelta.up ? 'text-cyan-300' : 'text-slate-400'}`}>
                  {turnDelta.text}
                </span>
              ) : lowSignalList.length > 0 ? (
                <span className="font-mono text-slate-400">降噪 -{lowSignalList.length}</span>
              ) : null}
            </div>
          </div>

          <div className="relative overflow-hidden rounded-xl border border-slate-800/85 bg-[#0b1120]/90 p-3.5">
            <div className="absolute inset-x-0 top-0 h-[2px] bg-amber-400/55" />
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span>当日 Token</span>
              <span className="rounded bg-slate-800/80 px-1 py-0.5 font-mono text-[9px] text-slate-400">
                按日拆分
              </span>
            </div>
            <div className="mt-2 flex items-baseline gap-2">
              <span className="font-mono text-2xl font-bold tabular-nums tracking-tight text-white">
                {fmtTok(m.todayTokens)}
              </span>
              <span className="ml-auto font-mono text-[10px] tabular-nums text-amber-300">
                约 ${m.todayEstimatedCostUsd.toFixed(0)}
              </span>
            </div>
            <div className="mt-2 flex items-center justify-between text-[10px] text-slate-500">
              <span>缓存命中 {m.cacheHitRate30d.toFixed(1)}%</span>
              {(m.activeDurationMsToday ?? 0) > 0 && (
                <span className="font-mono text-slate-400">
                  耗时 {fmtDuration(m.activeDurationMsToday ?? 0)}
                </span>
              )}
            </div>
          </div>

          <div className="relative overflow-hidden rounded-xl border border-slate-800/85 bg-[#0b1120]/90 p-3.5">
            <div
              className={`absolute inset-x-0 top-0 h-[2px] ${
                todayBlockers.length > 0 ? 'bg-amber-400/80' : 'bg-emerald-400/60'
              }`}
            />
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span>闭环健康</span>
              <span className="font-mono text-[10px] text-slate-500">Done {m.tasksDoneToday}</span>
            </div>
            <div className="mt-2 flex items-baseline gap-2">
              <span
                className={`font-mono text-2xl font-bold tabular-nums tracking-tight ${
                  todayBlockers.length > 0 ? 'text-amber-300' : 'text-emerald-300'
                }`}
              >
                {todayBlockers.length}
              </span>
              <span className="text-[11px] text-slate-400">今日待拍板</span>
            </div>
            <div className="mt-2 flex items-center justify-between text-[10px] text-slate-500">
              <span>
                积压 {backlogBlockers.length}
                {(m.ackedBlockersCount ?? 0) > 0 ? ` | 已处理 ${m.ackedBlockersCount}` : ''}
              </span>
              <span>自愈 {m.realHealsToday} | 离线 {m.servicesDownCount}</span>
            </div>
          </div>

          <div className="relative col-span-2 overflow-hidden rounded-xl border border-slate-800/85 bg-[#0b1120]/90 p-3.5 md:col-span-1">
            <div className="absolute inset-x-0 top-0 h-[2px] bg-sky-400/55" />
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span>24h 活跃节奏</span>
              <span className="font-mono text-[10px] text-sky-300">
                {totalHourTurns > 0 ? `峰值 ${String(peakHour).padStart(2, '0')}:00` : '暂无'}
              </span>
            </div>
            <div
              className="mt-2.5 flex h-9 items-end gap-[2px]"
              role="img"
              aria-label="当日 24 小时活跃轮次节奏图"
            >
              {hourly.map((v, hr) => {
                const hPct = v > 0 ? Math.max(16, Math.round((v / maxHour) * 100)) : 8;
                const isPeak = v > 0 && hr === peakHour;
                return (
                  <div
                    key={hr}
                    title={`${String(hr).padStart(2, '0')}:00 — ${v} 轮`}
                    className={`flex-1 rounded-t-[2px] transition-colors ${
                      isPeak
                        ? 'bg-cyan-300'
                        : v > 0
                          ? 'bg-sky-500/70 hover:bg-cyan-400'
                          : 'bg-slate-800/70'
                    }`}
                    style={{ height: `${hPct}%` }}
                  />
                );
              })}
            </div>
            <div className="mt-1 flex justify-between font-mono text-[9px] text-slate-600">
              <span>00</span>
              <span>06</span>
              <span>12</span>
              <span>18</span>
              <span>23</span>
            </div>
          </div>
        </section>
      )}

      {/* 3. Balanced 8 : 4 Editorial Main Grid */}
      {report && (
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-12">
          {/* LEFT COLUMN (8/12) */}
          <div className="space-y-3 lg:col-span-8">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800/85 bg-[#0b1120]/80 px-3 py-2">
              <div className="inline-flex items-center rounded-lg border border-slate-800 bg-slate-950/90 p-0.5 text-xs">
                {(
                  [
                    ['workstreams', '按项目聚合', Layers, workstreams.length],
                    ['code', '代码产出', FolderGit2, report.repoActivity.length],
                    ['sessions', '全部会话', Terminal, report.highlights.length],
                  ] as const
                ).map(([key, label, Icon, cnt]) => (
                  <button
                    type="button"
                    key={key}
                    onClick={() => setViewMode(key)}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                      viewMode === key
                        ? 'bg-slate-800 text-white shadow-sm'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Icon className="h-3 w-3" />
                    {label}
                    <span className="font-mono text-[10px] text-slate-400">{cnt}</span>
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                {viewMode !== 'code' && (
                  <div className="inline-flex items-center gap-1">
                    <Filter className="h-3 w-3 text-slate-500" />
                    {(
                      [
                        ['all', '全部'],
                        ['shipped', '已交付'],
                        ['in_progress', '推进中'],
                        ['blocked', '待拍板'],
                      ] as const
                    ).map(([k, lbl]) => (
                      <button
                        type="button"
                        key={k}
                        onClick={() => setStatusFilter(k)}
                        className={`rounded-md px-2 py-0.5 text-[11px] transition ${
                          statusFilter === k
                            ? 'bg-cyan-500/18 text-cyan-200 ring-1 ring-cyan-400/35'
                            : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200'
                        }`}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                )}

                {totalSelectable > 0 && (
                  <div className="ml-1 inline-flex items-center gap-1.5 border-l border-slate-800 pl-2 font-mono text-[10px] text-slate-400">
                    <span>
                      入报 <span className="text-cyan-300">{selectedCount}</span>/{totalSelectable}
                    </span>
                    {excludedIds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setExcludedIds([]);
                          persistReview({ excludedIds: [] });
                        }}
                        className="text-cyan-400 hover:underline"
                      >
                        全选
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {viewMode === 'workstreams' && (
              <div className="space-y-3">
                {filteredWorkstreams.length === 0 ? (
                  <div className="rounded-xl border border-slate-800 bg-[#0b1120]/70 px-6 py-12 text-center text-xs text-slate-500">
                    当前筛选条件下暂无项目进展记录。
                  </div>
                ) : (
                  filteredWorkstreams.map((ws) => {
                    const st = WS_STATUS_META[ws.status] ?? WS_STATUS_META.review;
                    const wsRepos = ws.repoNames
                      .map((n) => repoByName.get(n))
                      .filter((x): x is DailyDigestRepoCommit => Boolean(x));
                    const wsSessions = ws.sessionIds
                      .map((id) => sessById.get(id))
                      .filter((x): x is DailyDigestSessionItem => Boolean(x));
                    const wsUnresolved = ws.unresolvedIndices
                      .map((idx) => report.unresolved[idx])
                      .filter((x): x is DailyDigestUnresolvedItem => Boolean(x));
                    const memberKeys = [...ws.repoNames.map((n) => `repo:${n}`), ...ws.sessionIds];
                    const isWsIncluded =
                      memberKeys.length === 0 || memberKeys.some((k) => !excludedSet.has(k));

                    return (
                      <article
                        key={ws.id}
                        className={`rounded-xl border border-slate-800/90 border-l-2 ${st.rail} bg-[#0b1120]/90 p-4 transition ${
                          isWsIncluded ? 'hover:border-slate-700' : 'opacity-50'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <button
                              type="button"
                              onClick={() => toggleWorkstreamInclude(ws)}
                              aria-label={`切换 ${ws.name} 是否纳入日报`}
                              className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition ${
                                isWsIncluded
                                  ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-200'
                                  : 'border-slate-700 bg-slate-950 text-transparent'
                              }`}
                            >
                              <Check className="h-2.5 w-2.5" />
                            </button>
                            <h3 className="truncate text-sm font-semibold text-white">{ws.name}</h3>
                            <span
                              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${st.chip}`}
                            >
                              <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />
                              {st.label}
                            </span>
                            {ws.hosts
                              .filter((h) => h !== 'Mac 本机')
                              .map((h) => (
                                <span
                                  key={h}
                                  className="inline-flex items-center gap-1 rounded border border-violet-500/30 bg-violet-500/12 px-1.5 py-0.5 font-mono text-[10px] text-violet-300"
                                >
                                  <Server className="h-2.5 w-2.5" />
                                  {h}
                                </span>
                              ))}
                          </div>

                          <div className="flex shrink-0 flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums text-slate-400">
                            {ws.commitsCount > 0 && (
                              <span className="text-emerald-300">
                                {ws.commitsCount} 提交
                                {(ws.insertions > 0 || ws.deletions > 0) && (
                                  <span className="ml-1 text-[10px] text-slate-400">
                                    (+{ws.insertions}/-{ws.deletions})
                                  </span>
                                )}
                              </span>
                            )}
                            {ws.dirtyFiles > 0 && (
                              <span className="text-amber-300">{ws.dirtyFiles} 未提交</span>
                            )}
                            {ws.turnsCount > 0 && (
                              <span className="text-cyan-300">{ws.turnsCount} 轮</span>
                            )}
                            {ws.tokensToday > 0 && <span>{fmtTok(ws.tokensToday)}</span>}
                          </div>
                        </div>

                        {wsRepos.length > 0 && (
                          <div className="mt-3 space-y-2">
                            {wsRepos.map((repo) => {
                              const showDirtyFiles = expandedDirty.has(repo.repoName);
                              return (
                                <div
                                  key={repo.repoPath}
                                  className="rounded-lg border border-slate-800/80 bg-slate-950/65 px-3 py-2.5"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                    <div className="flex items-center gap-2">
                                      <GitBranch className="h-3.5 w-3.5 text-emerald-400" />
                                      <span className="font-mono text-slate-200">{repo.repoName}</span>
                                      <span className="rounded bg-slate-800/90 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                                        {repo.branch}
                                      </span>
                                    </div>
                                    <div className="flex items-center gap-2">
                                      {repo.dirtyFiles > 0 && (
                                        <button
                                          type="button"
                                          onClick={() => toggleDirtyExpand(repo.repoName)}
                                          className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-300 hover:bg-amber-500/20"
                                        >
                                          <FileCode2 className="h-2.5 w-2.5" />
                                          {repo.dirtyFiles} 文件未提交
                                          <ChevronDown
                                            className={`h-2.5 w-2.5 transition ${showDirtyFiles ? 'rotate-180' : ''}`}
                                          />
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        onClick={async () => {
                                          const r = await api.openLocal({
                                            kind: 'dir',
                                            workspacePath: repo.repoPath,
                                          });
                                          onToast(r.message);
                                        }}
                                        className="inline-flex items-center gap-1 text-[10px] text-slate-400 hover:text-white"
                                      >
                                        <FolderOpen className="h-3 w-3" /> 打开
                                      </button>
                                    </div>
                                  </div>
                                  {repo.latestCommits.length > 0 && (
                                    <ul className="mt-2 space-y-1.5 font-mono text-[11px]">
                                      {repo.latestCommits.slice(0, 5).map((c) => (
                                        <li
                                          key={c.hash}
                                          className="flex items-start justify-between gap-2.5 text-slate-300"
                                        >
                                          <span className="mt-0.5 shrink-0 rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-indigo-300">
                                            {c.hash}
                                          </span>
                                          <span className="min-w-0 flex-1 break-words font-sans text-xs leading-snug text-slate-200">
                                            {c.subject}
                                          </span>
                                          <span className="shrink-0 whitespace-nowrap text-[10px] tabular-nums text-slate-500">
                                            {((c.insertions ?? 0) > 0 || (c.deletions ?? 0) > 0) && (
                                              <span className="mr-1.5">
                                                <span className="text-emerald-400">+{c.insertions ?? 0}</span>/
                                                <span className="text-rose-400">-{c.deletions ?? 0}</span>
                                              </span>
                                            )}
                                            {c.time}
                                          </span>
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                  {showDirtyFiles && repo.dirtyPreview && repo.dirtyPreview.length > 0 && (
                                    <div className="mt-2 space-y-0.5 border-t border-slate-800/80 pt-2 font-mono text-[10px] text-amber-200/80">
                                      {repo.dirtyPreview.map((line) => (
                                        <div key={line} className="truncate">
                                          {line}
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {wsSessions.length > 0 && (
                          <div className="mt-3 divide-y divide-slate-800/65">
                            {wsSessions.map((s) => {
                              const rt = RUNTIME_META[s.runtime];
                              const checked = !excludedSet.has(s.id);
                              const isExp = expandedIds.has(s.id);
                              const isLong = s.conclusion.length > 135;
                              return (
                                <div
                                  key={s.id}
                                  className={`py-2.5 first:pt-0 last:pb-0 transition ${checked ? '' : 'opacity-45'}`}
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                                      {wsSessions.length > 1 && (
                                        <button
                                          type="button"
                                          onClick={() => toggleInclude(s.id)}
                                          aria-label={`勾选会话 ${s.title}`}
                                          className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border ${
                                            checked
                                              ? 'border-cyan-400/50 bg-cyan-500/20 text-cyan-200'
                                              : 'border-slate-700 text-transparent'
                                          }`}
                                        >
                                          <Check className="h-2 w-2" />
                                        </button>
                                      )}
                                      <span
                                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                                          rt?.pill ?? 'border-slate-700 bg-slate-800 text-slate-300'
                                        }`}
                                      >
                                        {rt?.label ?? s.runtime.toUpperCase()}
                                      </span>
                                      {s.isNew && (
                                        <span className="rounded bg-cyan-500/12 px-1 py-0.5 font-mono text-[9px] text-cyan-300">
                                          NEW
                                        </span>
                                      )}
                                      <span className="truncate text-xs font-medium text-slate-100">
                                        {s.title}
                                      </span>
                                    </div>
                                    <div className="flex shrink-0 items-center gap-2 font-mono text-[10px] tabular-nums text-slate-500">
                                      {(s.turnsToday ?? 0) > 0 && (
                                        <span className="text-slate-400">{s.turnsToday}轮</span>
                                      )}
                                      {s.tokensUsed > 0 && s.tokensScope === 'today' && (
                                        <span>{fmtTok(s.tokensUsed)}</span>
                                      )}
                                      <span>{formatRelativeTime(s.lastActivityAt)}</span>
                                    </div>
                                  </div>
                                  <p
                                    className={`mt-1.5 text-xs leading-relaxed text-slate-300/90 ${
                                      isExp ? '' : 'line-clamp-2'
                                    }`}
                                  >
                                    {s.conclusion}
                                  </p>
                                  <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[10px] text-slate-500">
                                    {isLong && (
                                      <button
                                        type="button"
                                        onClick={() => toggleExpand(s.id)}
                                        className="text-cyan-400 hover:underline"
                                      >
                                        {isExp ? '收起' : '展开全文'}
                                      </button>
                                    )}
                                    {s.resumeCommand && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void handleCopyText(
                                            s.resumeCommand!,
                                            `已复制续聊命令 (${s.title.slice(0, 18)})`
                                          )
                                        }
                                        className="inline-flex items-center gap-1 hover:text-slate-200"
                                      >
                                        <Copy className="h-2.5 w-2.5" /> 复制续聊
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      disabled={busyKey === `add:跟进：${s.title}`}
                                      onClick={() =>
                                        void handleCreateTomorrowTask(
                                          `跟进：${s.title}`,
                                          `来自 ${report.date} 复盘结论：${s.conclusion}`,
                                          s.runtime === 'codex' ? 'codex' : 'agy'
                                        )
                                      }
                                      className="inline-flex items-center gap-1 hover:text-cyan-300"
                                    >
                                      <Plus className="h-2.5 w-2.5" /> 转明日待办
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {wsUnresolved.length > 0 && (
                          <div className="mt-3 space-y-1.5">
                            {wsUnresolved.map((u, i) => (
                              <div
                                key={u.id ?? i}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/25 bg-amber-950/20 px-3 py-2 text-[11px]"
                              >
                                <div className="flex min-w-0 items-center gap-1.5 text-amber-200">
                                  <AlertCircle className="h-3 w-3 shrink-0" />
                                  <span className="shrink-0 font-medium">[{u.kind}]</span>
                                  <span className="truncate text-slate-200">{u.title}</span>
                                  {u.ageDays !== undefined && u.ageDays >= 2 && (
                                    <span className="shrink-0 font-mono text-[10px] text-slate-500">
                                      {u.ageDays}d前
                                    </span>
                                  )}
                                </div>
                                {u.taskId && (
                                  <button
                                    type="button"
                                    disabled={busyKey === `done:${u.taskId}`}
                                    onClick={() => void handleMarkTaskDone(u.taskId!, u.title)}
                                    className="shrink-0 rounded border border-emerald-500/30 bg-emerald-500/12 px-2 py-0.5 text-[10px] text-emerald-300 hover:bg-emerald-500/25"
                                  >
                                    标记完成
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </article>
                    );
                  })
                )}
              </div>
            )}

            {viewMode === 'code' && (
              <div className="space-y-3">
                {report.repoActivity.length === 0 ? (
                  <div className="rounded-xl border border-slate-800 bg-[#0b1120]/70 px-6 py-12 text-center text-xs text-slate-500">
                    {report.date} 暂无检测到 Git 代码提交或未提交改动。
                  </div>
                ) : (
                  report.repoActivity.map((repo) => {
                    const ins = repo.insertionsToday ?? 0;
                    const del = repo.deletionsToday ?? 0;
                    const churnTotal = Math.max(1, ins + del);
                    const insPct = Math.round((ins / churnTotal) * 100);
                    const isIncluded = !excludedSet.has(`repo:${repo.repoName}`);

                    return (
                      <article
                        key={repo.repoPath}
                        className={`rounded-xl border border-slate-800/90 bg-[#0b1120]/90 p-4 ${
                          isIncluded ? '' : 'opacity-50'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => toggleInclude(`repo:${repo.repoName}`)}
                              aria-label={`勾选仓库 ${repo.repoName}`}
                              className={`flex h-4 w-4 items-center justify-center rounded border ${
                                isIncluded
                                  ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-200'
                                  : 'border-slate-700 text-transparent'
                              }`}
                            >
                              <Check className="h-2.5 w-2.5" />
                            </button>
                            <GitCommit className="h-4 w-4 text-emerald-400" />
                            <span className="text-sm font-semibold text-white">{repo.repoName}</span>
                            <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                              {repo.branch}
                            </span>
                          </div>
                          <div className="flex items-center gap-3 font-mono text-[11px] tabular-nums">
                            {repo.commitsToday > 0 && (
                              <span className="text-emerald-300">{repo.commitsToday} 提交</span>
                            )}
                            {(ins > 0 || del > 0) && (
                              <span>
                                <span className="text-emerald-400">+{ins}</span>{' '}
                                <span className="text-rose-400">-{del}</span>
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={async () => {
                                const r = await api.openLocal({
                                  kind: 'dir',
                                  workspacePath: repo.repoPath,
                                });
                                onToast(r.message);
                              }}
                              className="inline-flex items-center gap-1 font-sans text-[11px] text-slate-400 hover:text-white"
                            >
                              <FolderOpen className="h-3 w-3" /> 打开
                            </button>
                          </div>
                        </div>

                        {(ins > 0 || del > 0) && (
                          <div className="mt-2.5 flex h-1 overflow-hidden rounded-full bg-slate-800">
                            <div className="bg-emerald-400" style={{ width: `${insPct}%` }} />
                            <div className="bg-rose-400" style={{ width: `${100 - insPct}%` }} />
                          </div>
                        )}

                        {repo.latestCommits.length > 0 && (
                          <ul className="mt-3 divide-y divide-slate-800/60 font-mono text-[11px]">
                            {repo.latestCommits.map((c) => (
                              <li key={c.hash} className="flex items-start gap-2.5 py-2 first:pt-0 last:pb-0">
                                <span className="shrink-0 rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-indigo-300">
                                  {c.hash}
                                </span>
                                <span className="min-w-0 flex-1 break-words font-sans text-xs text-slate-200">
                                  {c.subject}
                                </span>
                                <span className="shrink-0 text-[10px] tabular-nums text-slate-500">
                                  {((c.insertions ?? 0) > 0 || (c.deletions ?? 0) > 0) && (
                                    <span className="mr-1.5">
                                      <span className="text-emerald-400">+{c.insertions ?? 0}</span>/
                                      <span className="text-rose-400">-{c.deletions ?? 0}</span>
                                    </span>
                                  )}
                                  {c.time}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}

                        {repo.dirtyFiles > 0 && repo.dirtyPreview && repo.dirtyPreview.length > 0 && (
                          <div className="mt-3 rounded-lg border border-amber-500/25 bg-amber-950/15 p-2.5 font-mono text-[10px] text-amber-200/85">
                            <div className="mb-1 font-sans text-[11px] font-medium text-amber-300">
                              未提交改动 ({repo.dirtyFiles})
                            </div>
                            {repo.dirtyPreview.map((line) => (
                              <div key={line} className="truncate">
                                {line}
                              </div>
                            ))}
                          </div>
                        )}
                      </article>
                    );
                  })
                )}
              </div>
            )}

            {viewMode === 'sessions' && (
              <div className="divide-y divide-slate-800/70 rounded-xl border border-slate-800/90 bg-[#0b1120]/90 px-4">
                {filteredSessions.length === 0 ? (
                  <div className="py-12 text-center text-xs text-slate-500">
                    当前筛选条件下暂无实质会话记录。
                  </div>
                ) : (
                  filteredSessions.map((s) => {
                    const rt = RUNTIME_META[s.runtime];
                    const checked = !excludedSet.has(s.id);
                    const isExp = expandedIds.has(s.id);
                    return (
                      <div key={s.id} className={`py-3.5 transition ${checked ? '' : 'opacity-45'}`}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => toggleInclude(s.id)}
                              aria-label={`勾选会话 ${s.title}`}
                              className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                                checked
                                  ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-200'
                                  : 'border-slate-700 text-transparent'
                              }`}
                            >
                              <Check className="h-2.5 w-2.5" />
                            </button>
                            <span
                              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                                rt?.pill ?? 'border-slate-700 bg-slate-800 text-slate-300'
                              }`}
                            >
                              {rt?.label ?? s.runtime.toUpperCase()}
                            </span>
                            {s.hostId && s.hostId !== 'local' && s.hostLabel && (
                              <span className="rounded border border-violet-500/30 bg-violet-500/12 px-1.5 py-0.5 font-mono text-[10px] text-violet-300">
                                {s.hostLabel}
                              </span>
                            )}
                            {s.projectName && (
                              <span className="rounded bg-slate-800/90 px-1.5 py-0.5 text-[10px] text-slate-400">
                                {s.projectName}
                              </span>
                            )}
                            <span className="truncate text-xs font-semibold text-white">{s.title}</span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2 font-mono text-[10px] tabular-nums text-slate-500">
                            {(s.turnsToday ?? 0) > 0 && <span className="text-cyan-300">{s.turnsToday}轮</span>}
                            {s.tokensUsed > 0 && s.tokensScope === 'today' && <span>{fmtTok(s.tokensUsed)}</span>}
                            <span>{formatRelativeTime(s.lastActivityAt)}</span>
                          </div>
                        </div>
                        <p className={`mt-1.5 pl-6 text-xs leading-relaxed text-slate-300 ${isExp ? '' : 'line-clamp-2'}`}>
                          {s.conclusion}
                        </p>
                        <div className="mt-1.5 flex items-center gap-3 pl-6 text-[10px] text-slate-500">
                          {s.conclusion.length > 135 && (
                            <button type="button" onClick={() => toggleExpand(s.id)} className="text-cyan-400 hover:underline">
                              {isExp ? '收起' : '展开全文'}
                            </button>
                          )}
                          {s.resumeCommand && (
                            <button
                              type="button"
                              onClick={() => void handleCopyText(s.resumeCommand!, '已复制续聊命令')}
                              className="inline-flex items-center gap-1 hover:text-slate-200"
                            >
                              <Copy className="h-2.5 w-2.5" /> 复制续聊
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              void handleCreateTomorrowTask(
                                `跟进：${s.title}`,
                                `来自 ${report.date} 复盘结论：${s.conclusion}`,
                                s.runtime === 'codex' ? 'codex' : 'agy'
                              )
                            }
                            className="inline-flex items-center gap-1 hover:text-cyan-300"
                          >
                            <Plus className="h-2.5 w-2.5" /> 转明日待办
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {lowSignalList.length > 0 && (
              <div className="rounded-xl border border-slate-800/70 bg-slate-950/60">
                <button
                  type="button"
                  onClick={() => setShowNoise((v) => !v)}
                  aria-expanded={showNoise}
                  className="flex w-full items-center justify-between px-4 py-2.5 text-left text-[11px] text-slate-400 transition hover:text-slate-200"
                >
                  <span>
                    已自动折叠 <span className="font-mono text-slate-200">{lowSignalList.length}</span>{' '}
                    条低信号会话（未命名子代理 / 程序内部请求 / 定时休眠）
                  </span>
                  <ChevronDown className={`h-3.5 w-3.5 transition ${showNoise ? 'rotate-180' : ''}`} />
                </button>
                {showNoise && (
                  <div className="divide-y divide-slate-800/60 border-t border-slate-800/70 px-4 py-2 text-[11px]">
                    {lowSignalList.map((item) => {
                      const rt = RUNTIME_META[item.runtime];
                      return (
                        <div key={item.id} className="flex items-start justify-between gap-3 py-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`rounded border px-1 py-0.5 font-mono text-[9px] ${
                                  rt?.pill ?? 'border-slate-700 text-slate-400'
                                }`}
                              >
                                {rt?.label ?? item.runtime.toUpperCase()}
                              </span>
                              <span className="truncate text-slate-300">{item.title}</span>
                              {item.noiseReason && (
                                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[9px] text-slate-500">
                                  {item.noiseReason}
                                </span>
                              )}
                            </div>
                            {item.conclusion && (
                              <p className="mt-0.5 truncate text-[10px] text-slate-500">
                                {item.conclusion}
                              </p>
                            )}
                          </div>
                          <span className="shrink-0 font-mono text-[10px] text-slate-600">
                            {formatRelativeTime(item.lastActivityAt)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* RIGHT COLUMN (4/12) */}
          <aside className="space-y-4 lg:col-span-4">
            {/* Actionable Closure & Blockers */}
            <section className="rounded-xl border border-slate-800/90 bg-[#0b1120]/90 p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="inline-flex items-center gap-1.5 text-xs font-semibold text-white">
                  <ListChecks className="h-3.5 w-3.5 text-amber-400" />
                  闭环与待跟进
                </h3>
                <div className="inline-flex rounded-md border border-slate-800 bg-slate-950/90 p-0.5 text-[10px]">
                  <button
                    type="button"
                    onClick={() => setBlockerTab('today')}
                    className={`rounded px-1.5 py-0.5 ${
                      blockerTab === 'today' ? 'bg-slate-800 text-white' : 'text-slate-400'
                    }`}
                  >
                    今日 {todayBlockers.length}
                  </button>
                  <button
                    type="button"
                    onClick={() => setBlockerTab('backlog')}
                    className={`rounded px-1.5 py-0.5 ${
                      blockerTab === 'backlog' ? 'bg-slate-800 text-white' : 'text-slate-400'
                    }`}
                  >
                    积压 {backlogBlockers.length}
                  </button>
                  <button
                    type="button"
                    onClick={() => setBlockerTab('dirty')}
                    className={`rounded px-1.5 py-0.5 ${
                      blockerTab === 'dirty' ? 'bg-slate-800 text-white' : 'text-slate-400'
                    }`}
                  >
                    未提交 {dirtyRepos.length}
                  </button>
                </div>
              </div>

              <div className="mt-3 space-y-2">
                {blockerTab === 'dirty' ? (
                  dirtyRepos.length === 0 ? (
                    <div className="flex items-center gap-2 rounded-lg border border-emerald-500/20 bg-emerald-950/15 px-3 py-3 text-xs text-emerald-300">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      所有活跃仓库工作树均已干净。
                    </div>
                  ) : (
                    dirtyRepos.map((r) => (
                      <div
                        key={r.repoPath}
                        className="rounded-lg border border-amber-500/25 bg-amber-950/15 p-3 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-medium text-slate-100">{r.repoName}</span>
                          <button
                            type="button"
                            onClick={async () => {
                              const res = await api.openLocal({ kind: 'dir', workspacePath: r.repoPath });
                              onToast(res.message);
                            }}
                            className="inline-flex items-center gap-1 text-[10px] text-amber-300 hover:underline"
                          >
                            <FolderOpen className="h-2.5 w-2.5" /> 打开
                          </button>
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-slate-500">
                          {r.branch} | {r.dirtyFiles} 文件
                        </div>
                        {r.dirtyPreview && r.dirtyPreview.length > 0 && (
                          <div className="mt-1.5 space-y-0.5 font-mono text-[10px] text-slate-400">
                            {r.dirtyPreview.slice(0, 4).map((f) => (
                              <div key={f} className="truncate">
                                {f}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))
                  )
                ) : (blockerTab === 'today' ? todayBlockers : backlogBlockers).length === 0 ? (
                  <div className="flex items-center gap-2 rounded-lg border border-emerald-500/20 bg-emerald-950/15 px-3 py-3 text-xs text-emerald-300">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    {blockerTab === 'today' ? '今日无新增阻塞或待拍板项。' : '暂无历史积压任务。'}
                  </div>
                ) : (
                  (blockerTab === 'today' ? todayBlockers : backlogBlockers).map((u, idx) => (
                    <div
                      key={u.id ?? `${u.title}-${idx}`}
                      className={`rounded-lg border p-3 text-xs ${
                        u.isHistoricalBacklog
                          ? 'border-slate-800 bg-slate-950/65'
                          : 'border-amber-500/30 bg-amber-950/20'
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                        <span
                          className={`rounded px-1.5 py-0.5 font-medium ${
                            u.isHistoricalBacklog
                              ? 'bg-slate-800 text-amber-300'
                              : 'bg-amber-500/20 text-amber-200'
                          }`}
                        >
                          {u.kind}
                        </span>
                        {u.priority && <span className="font-mono text-slate-400">{u.priority}</span>}
                        {u.sourceTag && (
                          <span className="rounded bg-slate-800/80 px-1 py-0.5 text-slate-400">
                            {u.sourceTag}
                          </span>
                        )}
                        {u.ageDays !== undefined && u.ageDays >= 1 && (
                          <span className="ml-auto inline-flex items-center gap-0.5 font-mono text-slate-500">
                            <Clock className="h-2.5 w-2.5" />
                            {u.ageDays}d前
                          </span>
                        )}
                      </div>
                      <div className="mt-1.5 text-xs font-medium leading-snug text-slate-100">
                        {u.title}
                      </div>
                      {u.reason && (
                        <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-slate-400">
                          {u.reason}
                        </p>
                      )}
                      {(u.taskId || u.resumeCommand) && (
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          {u.taskId && (
                            <>
                              <button
                                type="button"
                                disabled={busyKey === `done:${u.taskId}`}
                                onClick={() => void handleMarkTaskDone(u.taskId!, u.title)}
                                className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-40"
                              >
                                <Check className="h-2.5 w-2.5" /> 完成
                              </button>
                              <button
                                type="button"
                                disabled={busyKey === `esc:${u.taskId}`}
                                onClick={() => void handleEscalateTask(u.taskId!, u.title)}
                                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800 disabled:opacity-40"
                              >
                                <Bell className="h-2.5 w-2.5 text-amber-300" /> 飞书提醒
                              </button>
                            </>
                          )}
                          {u.resumeCommand && (
                            <button
                              type="button"
                              onClick={() => void handleCopyText(u.resumeCommand!, '已复制续聊命令')}
                              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-300 hover:bg-slate-800"
                            >
                              <Copy className="h-2.5 w-2.5" /> 续聊
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </section>

            {/* Exact Daily Token Attribution */}
            <section className="rounded-xl border border-slate-800/90 bg-[#0b1120]/90 p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-white">当日 Token 归因</h3>
                <div className="inline-flex rounded-md border border-slate-800 bg-slate-950/90 p-0.5 text-[10px]">
                  <button
                    type="button"
                    onClick={() => setTokenTab('sessions')}
                    className={`rounded px-1.5 py-0.5 ${
                      tokenTab === 'sessions' ? 'bg-slate-800 text-white' : 'text-slate-400'
                    }`}
                  >
                    会话
                  </button>
                  <button
                    type="button"
                    onClick={() => setTokenTab('runtime')}
                    className={`rounded px-1.5 py-0.5 ${
                      tokenTab === 'runtime' ? 'bg-slate-800 text-white' : 'text-slate-400'
                    }`}
                  >
                    Agent
                  </button>
                  {byHostList.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setTokenTab('host')}
                      className={`rounded px-1.5 py-0.5 ${
                        tokenTab === 'host' ? 'bg-slate-800 text-white' : 'text-slate-400'
                      }`}
                    >
                      设备
                    </button>
                  )}
                </div>
              </div>

              <div className="mt-3 space-y-3">
                {tokenTab === 'sessions' ? (
                  report.topTokenSessions.length === 0 ? (
                    <p className="text-xs text-slate-500">该日期暂无按日拆分的单会话用量。</p>
                  ) : (
                    report.topTokenSessions.map((t) => {
                      const pct = Math.max(4, Math.round((t.tokens / maxSessionTok) * 100));
                      const rt = RUNTIME_META[t.runtime];
                      return (
                        <div key={t.id} className="space-y-1 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span
                                className={`h-2 w-2 shrink-0 rounded-full ${rt?.dot ?? 'bg-cyan-400'}`}
                              />
                              <span className="truncate font-medium text-slate-200">{t.title}</span>
                            </div>
                            <span className="shrink-0 font-mono text-[11px] tabular-nums text-slate-100">
                              {fmtTok(t.tokens)}
                              {t.sharePercent !== undefined && t.sharePercent > 0 && (
                                <span className="ml-1 text-[10px] text-slate-500">
                                  {t.sharePercent}%
                                </span>
                              )}
                            </span>
                          </div>
                          <div className="h-1.5 overflow-hidden rounded-full bg-slate-800/90">
                            <div
                              className={`h-full rounded-full ${rt?.bar ?? 'bg-cyan-400'}`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <div className="flex items-center justify-between text-[10px] text-slate-500">
                            <span className="truncate">
                              {rt?.label ?? t.runtime.toUpperCase()}
                              {t.hostLabel && t.hostLabel !== 'Mac 本机' ? ` | ${t.hostLabel}` : ''}
                              {t.turns ? ` | ${t.turns}轮` : ''}
                            </span>
                            <span className="shrink-0 font-mono">
                              {t.scope === 'lifetime' ? '累计' : '当日'}
                            </span>
                          </div>
                        </div>
                      );
                    })
                  )
                ) : tokenTab === 'runtime' ? (
                  report.byRuntime.map((r) => {
                    const rt = RUNTIME_META[r.runtime];
                    const val = r.tokens > 0 ? r.tokens : r.sessions;
                    const pct = Math.max(5, Math.round((val / maxRtTok) * 100));
                    return (
                      <div key={r.runtime} className="space-y-1 text-xs">
                        <div className="flex items-center justify-between">
                          <span className="font-medium text-slate-200">
                            {rt?.label ?? r.runtime.toUpperCase()}
                          </span>
                          <span className="font-mono text-[11px] tabular-nums text-slate-300">
                            {r.tokens > 0 ? fmtTok(r.tokens) : `${r.sessions} 会话`}
                            <span className="ml-1.5 text-[10px] text-slate-500">
                              {r.sessions}会话{r.turns ? ` | ${r.turns}轮` : ''}
                            </span>
                          </span>
                        </div>
                        <div className="h-1.5 overflow-hidden rounded-full bg-slate-800/90">
                          <div
                            className={`h-full rounded-full ${rt?.bar ?? 'bg-cyan-400'}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })
                ) : (
                  byHostList.map((h) => {
                    const val = h.tokens > 0 ? h.tokens : h.sessions;
                    const pct = Math.max(5, Math.round((val / maxHostTok) * 100));
                    return (
                      <div key={h.hostId} className="space-y-1 text-xs">
                        <div className="flex items-center justify-between">
                          <span className="font-medium text-slate-200">{h.hostLabel}</span>
                          <span className="font-mono text-[11px] tabular-nums text-slate-300">
                            {h.tokens > 0 ? fmtTok(h.tokens) : `${h.sessions} 会话`}
                            <span className="ml-1.5 text-[10px] text-slate-500">
                              {h.sessions}会话 | {h.turns}轮
                            </span>
                          </span>
                        </div>
                        <div className="h-1.5 overflow-hidden rounded-full bg-slate-800/90">
                          <div
                            className={`h-full rounded-full ${
                              h.hostId !== 'local' ? 'bg-violet-400' : 'bg-cyan-400'
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </section>

            {/* Personal Reflection & Tomorrow Focus */}
            <section className="rounded-xl border border-slate-800/90 bg-[#0b1120]/90 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="inline-flex items-center gap-1.5 text-xs font-semibold text-white">
                  <PenLine className="h-3.5 w-3.5 text-cyan-400" />
                  复盘手记 & 明日 Focus
                </h3>
                <span className="text-[10px] text-slate-500">自动写入日报</span>
              </div>

              <textarea
                rows={2}
                value={note}
                onChange={(e) => {
                  setNote(e.target.value);
                  persistReview({ note: e.target.value });
                }}
                placeholder="记一句今日最大收获、关键决策或踩坑..."
                aria-label="今日复盘手记"
                className="w-full resize-none rounded-lg border border-slate-800 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-600 outline-none focus:border-cyan-500/50"
              />

              <div className="space-y-1.5">
                {goals.map((g) => (
                  <div
                    key={g.id}
                    className="flex items-center gap-2 rounded-md border border-slate-800/80 bg-slate-950/60 px-2.5 py-1.5 text-xs"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        const next = goals.map((x) => (x.id === g.id ? { ...x, done: !x.done } : x));
                        setGoals(next);
                        persistReview({ goals: next });
                      }}
                      aria-label={`切换 ${g.text} 完成状态`}
                      className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border ${
                        g.done
                          ? 'border-emerald-400 bg-emerald-500/20 text-emerald-300'
                          : 'border-slate-600 text-transparent'
                      }`}
                    >
                      <Check className="h-2.5 w-2.5" />
                    </button>
                    <span
                      className={`min-w-0 flex-1 truncate ${
                        g.done ? 'line-through text-slate-500' : 'text-slate-200'
                      }`}
                    >
                      {g.text}
                    </span>
                    {!g.synced ? (
                      <button
                        type="button"
                        disabled={busyKey === `goal:${g.id}`}
                        onClick={() =>
                          void handleCreateTomorrowTask(
                            g.text,
                            `来自 ${report.date} 明日 Focus 清单`,
                            'agy',
                            g.id
                          )
                        }
                        className="shrink-0 text-[10px] text-cyan-400 hover:underline"
                      >
                        转待办
                      </button>
                    ) : (
                      <span className="shrink-0 text-[9px] text-emerald-400">已同步</span>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        const next = goals.filter((x) => x.id !== g.id);
                        setGoals(next);
                        persistReview({ goals: next });
                      }}
                      aria-label="删除条目"
                      className="shrink-0 text-slate-600 hover:text-rose-400"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                ))}

                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={newGoalText}
                    onChange={(e) => setNewGoalText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddGoal();
                      }
                    }}
                    placeholder="+ 添加明日 Top Focus（回车）"
                    aria-label="添加明日重点"
                    className="min-w-0 flex-1 rounded-lg border border-slate-800 bg-slate-950/80 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-600 outline-none focus:border-cyan-500/50"
                  />
                  <button
                    type="button"
                    onClick={handleAddGoal}
                    className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
                  >
                    添加
                  </button>
                </div>
              </div>
            </section>

            {/* Interactive Report Studio */}
            <section className="rounded-xl border border-slate-800/90 bg-[#0b1120]/90 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-white">日报工坊</h3>
                <button
                  type="button"
                  onClick={() => {
                    if (!editingDraft) {
                      setCustomDraft(generatedMarkdown);
                      setEditingDraft(true);
                    } else {
                      setEditingDraft(false);
                    }
                  }}
                  className="inline-flex items-center gap-1 text-[10px] text-cyan-400 hover:underline"
                >
                  {editingDraft ? (
                    <>
                      <Eye className="h-3 w-3" /> 自动联动预览
                    </>
                  ) : (
                    <>
                      <Edit3 className="h-3 w-3" /> 手动微调
                    </>
                  )}
                </button>
              </div>

              <div className="grid grid-cols-2 gap-1 rounded-lg border border-slate-800 bg-slate-950/90 p-1 text-[10px]">
                {TEMPLATE_META.map((t) => (
                  <button
                    type="button"
                    key={t.key}
                    onClick={() => {
                      setTemplate(t.key);
                      setEditingDraft(false);
                    }}
                    className={`rounded-md px-2 py-1 font-medium transition ${
                      template === t.key
                        ? 'bg-slate-800 text-cyan-200'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {editingDraft ? (
                <textarea
                  rows={9}
                  value={customDraft}
                  onChange={(e) => setCustomDraft(e.target.value)}
                  aria-label="编辑日报 Markdown"
                  className="w-full rounded-lg border border-cyan-500/40 bg-slate-950 p-2.5 font-mono text-[11px] leading-relaxed text-slate-200 outline-none"
                />
              ) : (
                <pre className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-slate-800/80 bg-slate-950/80 p-2.5 font-mono text-[10px] leading-relaxed text-slate-300">
                  {finalMarkdown || '暂无可导出的内容'}
                </pre>
              )}

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    void handleCopyText(finalMarkdown, `已复制「${activeTplMeta.label}」Markdown`)
                  }
                  className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 hover:bg-slate-800"
                >
                  <Copy className="h-3 w-3" /> 复制
                </button>
                <button
                  type="button"
                  onClick={() => {
                    triggerDownload(`agenthub-digest-${report.date}-${template}.md`, `${finalMarkdown}\n`);
                    onToast(`已下载 ${report.date} (${activeTplMeta.label}) Markdown`);
                  }}
                  className="inline-flex items-center justify-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] text-slate-200 hover:bg-slate-800"
                >
                  <Download className="h-3 w-3" /> .md
                </button>
                {editingDraft && (
                  <button
                    type="button"
                    onClick={() => setCustomDraft(generatedMarkdown)}
                    title="重置为自动生成内容"
                    className="inline-flex items-center justify-center rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-[11px] text-slate-400 hover:text-white"
                  >
                    <RotateCcw className="h-3 w-3" />
                  </button>
                )}
                <button
                  type="button"
                  disabled={pushing}
                  onClick={() => void handlePush()}
                  className="inline-flex items-center justify-center gap-1 rounded-lg bg-cyan-500/20 px-3 py-1.5 text-[11px] font-medium text-cyan-200 ring-1 ring-cyan-400/40 hover:bg-cyan-500/30 disabled:opacity-50"
                >
                  <Send className="h-3 w-3" /> 推送此稿
                </button>
              </div>
            </section>
          </aside>
        </div>
      )}

      {/* 4. Collapsible Feishu Bot Push Policy Strip (quiet by default, 1 click to expand) */}
      {settings && (
        <section className="rounded-xl border border-slate-800/85 bg-[#0b1120]/80">
          <button
            type="button"
            onClick={() => setShowSettings((v) => !v)}
            aria-expanded={showSettings}
            className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left text-xs transition hover:bg-slate-900/50"
          >
            <div className="inline-flex items-center gap-2 font-medium text-slate-200">
              <SlidersHorizontal className="h-3.5 w-3.5 text-slate-400" />
              飞书机器人精准推送与定时战报策略
            </div>
            <div className="inline-flex items-center gap-3 font-mono text-[11px] text-slate-400">
              <span>事件规则 {enabledRulesCount}/4 开启</span>
              <span>|</span>
              <span>
                {settings.dailyDigestEnabled
                  ? `每日 ${String(settings.dailyDigestHour).padStart(2, '0')}:${String(settings.dailyDigestMinute).padStart(2, '0')} 自动推送`
                  : '定时战报已关闭'}
              </span>
              <ChevronDown
                className={`h-3.5 w-3.5 transition ${showSettings ? 'rotate-180' : ''}`}
              />
            </div>
          </button>

          {showSettings && (
            <div className="space-y-3 border-t border-slate-800/80 p-4">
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

                <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3 md:col-span-2">
                  <div className="flex items-center gap-2">
                    <Bell className="h-4 w-4 text-cyan-400" />
                    <div>
                      <div className="font-medium text-slate-100">每日晚间产出战报（至多 1 次）</div>
                      <div className="text-[11px] text-slate-500">无活动且无待办的安静周末自动跳过</div>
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
                      className="h-4 w-4 accent-cyan-500"
                    />
                  </div>
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveSettings()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-800 px-3.5 py-1.5 text-xs font-medium text-white ring-1 ring-slate-600 hover:bg-slate-700 disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" /> {saving ? '保存中...' : '保存推送设置'}
                </button>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
