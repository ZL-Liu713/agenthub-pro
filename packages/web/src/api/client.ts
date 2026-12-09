import type {
  ActionInboxSnapshot,
  AgentSession,
  DailyDigestReport,
  DiscoveredRemoteCandidate,
  HealActionRecord,
  HistoryDayDetailResponse,
  HistoryOverviewResponse,
  HistoryRangeKey,
  HistorySyncStatus,
  McpServerAsset,
  OverviewStats,
  PlatformSettings,
  RadarItem,
  RadarReport,
  RemoteHostConfig,
  RemoteHostMode,
  RemoteHostSnapshot,
  RuntimeSnapshot,
  SkillAsset,
  SkillSource,
  SkillToolsTelemetry,
  TaskEvent,
  TaskRecord,
  TaskRunPermission,
  TaskRunRecord,
  TopologySnapshot,
  UsageSummary,
} from '@agenthub/shared';

export interface SessionGitContext {
  repoName: string;
  repoPath: string;
  branch: string;
  dirtyFiles: number;
  dirtyPreview: string[];
  recentCommits: Array<{ hash: string; subject: string; time: string }>;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body) {
    headers['Content-Type'] = 'application/json';
  }
  const resp = await fetch(url, {
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(text || `HTTP ${resp.status}`);
  }
  return (await resp.json()) as T;
}

export interface OverviewResponse {
  stats: OverviewStats;
  runtimes: RuntimeSnapshot[];
  pendingApprovals: HealActionRecord[];
  urgentTasks: TaskRecord[];
  recentHeals: HealActionRecord[];
  latestRadar: RadarReport | null;
  botmuxStatus: {
    configured: boolean;
    botName: string | null;
    defaultRecipientMasked: string | null;
  };
}

export const api = {
  getOverview: () => request<OverviewResponse>('/api/overview'),
  getInbox: (includeAcked = false) =>
    request<ActionInboxSnapshot>(`/api/inbox${includeAcked ? '?includeAcked=true' : ''}`),
  ackInbox: (id: string, action: 'ack' | 'dismiss' = 'ack') =>
    request<{ ok: boolean }>('/api/inbox/ack', {
      method: 'POST',
      body: JSON.stringify({ id, action }),
    }),
  unackInbox: (id: string) =>
    request<{ ok: boolean }>('/api/inbox/unack', {
      method: 'POST',
      body: JSON.stringify({ id }),
    }),
  ackAllDelivered: () =>
    request<{ acked: number }>('/api/inbox/ack-delivered', { method: 'POST' }),
  openLocal: (body: {
    kind: 'dir' | 'terminal' | 'app';
    workspacePath?: string;
    appName?: 'Orca' | 'Feishu' | 'Terminal' | 'Finder';
  }) =>
    request<{ ok: boolean; message: string }>('/api/inbox/open', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  restartRuntime: (id: 'botmux' | 'cc-connect') =>
    request<{ ok: boolean; action: HealActionRecord }>(`/api/runtimes/${id}/restart`, {
      method: 'POST',
    }),
  getDigest: (date?: string) =>
    request<DailyDigestReport>(`/api/digest${date ? `?date=${encodeURIComponent(date)}` : ''}`),
  getHistoryOverview: (params?: { range?: HistoryRangeKey; hostId?: string; runtime?: string }) => {
    const sp = new URLSearchParams();
    if (params?.range) sp.set('range', params.range);
    if (params?.hostId && params.hostId !== 'all') sp.set('hostId', params.hostId);
    if (params?.runtime && params.runtime !== 'all') sp.set('runtime', params.runtime);
    const qs = sp.toString();
    return request<HistoryOverviewResponse>(`/api/history/overview${qs ? `?${qs}` : ''}`);
  },
  getHistoryDay: (date: string, params?: { hostId?: string; runtime?: string }) => {
    const sp = new URLSearchParams();
    if (params?.hostId && params.hostId !== 'all') sp.set('hostId', params.hostId);
    if (params?.runtime && params.runtime !== 'all') sp.set('runtime', params.runtime);
    const qs = sp.toString();
    return request<HistoryDayDetailResponse>(
      `/api/history/day/${encodeURIComponent(date)}${qs ? `?${qs}` : ''}`
    );
  },
  syncHistory: (options?: { full?: boolean; includeRemote?: boolean; includeGit?: boolean }) =>
    request<HistorySyncStatus>('/api/history/sync', {
      method: 'POST',
      body: JSON.stringify(options ?? {}),
    }),
  pushDigest: (
    date?: string,
    options?: { customMarkdown?: string; customTitle?: string }
  ) =>
    request<{ ok: boolean; skipped?: boolean; reason?: string; report: DailyDigestReport }>(
      '/api/digest/push',
      {
        method: 'POST',
        body: JSON.stringify({
          date,
          force: true,
          ...(options?.customMarkdown ? { customMarkdown: options.customMarkdown } : {}),
          ...(options?.customTitle ? { customTitle: options.customTitle } : {}),
        }),
      }
    ),
  getRuntimes: (refresh = false) =>
    request<{ items: RuntimeSnapshot[] }>(`/api/runtimes${refresh ? '?refresh=true' : ''}`),
  refreshRuntimes: () => request<{ items: RuntimeSnapshot[] }>('/api/runtimes/refresh', { method: 'POST' }),

  getSessions: (params?: { runtime?: string; status?: string; hostId?: string; q?: string; refresh?: boolean }) => {
    const sp = new URLSearchParams();
    if (params?.runtime) sp.set('runtime', params.runtime);
    if (params?.status) sp.set('status', params.status);
    if (params?.hostId) sp.set('hostId', params.hostId);
    if (params?.q) sp.set('q', params.q);
    if (params?.refresh) sp.set('refresh', 'true');
    const qs = sp.toString();
    return request<{ items: AgentSession[] }>(`/api/sessions${qs ? `?${qs}` : ''}`);
  },
  getSessionDetail: (id: string) =>
    request<{
      session: AgentSession;
      recentTranscript: string[];
      gitContext?: SessionGitContext | null;
    }>(`/api/sessions/${encodeURIComponent(id)}`),

  getTasks: (params?: { status?: string; priority?: string; q?: string }) => {
    const sp = new URLSearchParams();
    if (params?.status) sp.set('status', params.status);
    if (params?.priority) sp.set('priority', params.priority);
    if (params?.q) sp.set('q', params.q);
    const qs = sp.toString();
    return request<{ items: TaskRecord[] }>(`/api/tasks${qs ? `?${qs}` : ''}`);
  },
  getTaskDetail: (id: string) => request<{ task: TaskRecord; events: TaskEvent[] }>(`/api/tasks/${id}`),
  createTask: (body: Record<string, unknown>) =>
    request<TaskRecord>('/api/tasks', { method: 'POST', body: JSON.stringify(body) }),
  updateTask: (id: string, body: Record<string, unknown>) =>
    request<TaskRecord>(`/api/tasks/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteTask: (id: string) => request<{ ok: boolean }>(`/api/tasks/${id}`, { method: 'DELETE' }),
  syncTasks: () =>
    request<{ workstreamsImported: number; codexGoalsImported: number; totalSynced: number }>(
      '/api/tasks/sync',
      { method: 'POST' }
    ),
  generateColleagueDraft: (id: string, colleagueName: string) =>
    request<TaskRecord>(`/api/tasks/${id}/colleague-draft`, {
      method: 'POST',
      body: JSON.stringify({ colleagueName }),
    }),
  escalateTaskNow: (id: string) =>
    request<{ ok: boolean; action: HealActionRecord | null }>(`/api/tasks/${id}/escalate`, {
      method: 'POST',
    }),

  getSkills: (params?: { q?: string; source?: string; conflictsOnly?: boolean }) => {
    const sp = new URLSearchParams();
    if (params?.q) sp.set('q', params.q);
    if (params?.source) sp.set('source', params.source);
    if (params?.conflictsOnly) sp.set('conflictsOnly', 'true');
    const qs = sp.toString();
    return request<{
      skills: SkillAsset[];
      mcpServers: McpServerAsset[];
      telemetry: SkillToolsTelemetry;
    }>(`/api/skills${qs ? `?${qs}` : ''}`);
  },
  getSkillsTelemetry: (force = false) =>
    request<SkillToolsTelemetry>(`/api/skills/telemetry${force ? '?force=true' : ''}`),
  scanSkills: () =>
    request<{
      skillsCount: number;
      mcpCount: number;
      skills: SkillAsset[];
      mcpServers: McpServerAsset[];
      telemetry: SkillToolsTelemetry;
    }>('/api/skills/scan', { method: 'POST' }),
  archiveSkill: (id: string) =>
    request<{ ok: boolean; error?: string }>(`/api/skills/${encodeURIComponent(id)}/archive`, {
      method: 'POST',
    }),
  archiveUnusedSkills: (body?: { ids?: string[]; source?: SkillSource }) =>
    request<{ ok: boolean; archivedCount: number; skippedCount: number; archivedNames: string[] }>(
      '/api/skills/archive-unused',
      { method: 'POST', body: JSON.stringify(body ?? {}) }
    ),
  restoreArchivedSkill: (archiveId: string) =>
    request<{ ok: boolean; restoredName?: string; error?: string }>(
      `/api/skills/archived/${encodeURIComponent(archiveId)}/restore`,
      { method: 'POST' }
    ),
  toggleAgyPlugin: (name: string, enabled: boolean) =>
    request<{ ok: boolean; pluginName?: string; enabled?: boolean; error?: string }>(
      `/api/skills/plugins/${encodeURIComponent(name)}/toggle`,
      { method: 'POST', body: JSON.stringify({ enabled }) }
    ),
  getSkillDetail: (id: string) =>
    request<{ skill: SkillAsset; content: string; peers: SkillAsset[] }>(`/api/skills/${id}`),

  getAudit: (status?: string, includeDiagnostics = false) => {
    const sp = new URLSearchParams();
    if (status) sp.set('status', status);
    if (includeDiagnostics) sp.set('includeDiagnostics', 'true');
    const qs = sp.toString();
    return request<{
      actions: HealActionRecord[];
      notifications: Array<Record<string, unknown>>;
      lastWatchdogRunAt: string | null;
      realHeals7d?: number;
      diagnosticsCount7d?: number;
    }>(`/api/audit${qs ? `?${qs}` : ''}`);
  },
  purgeDiagnostics: () =>
    request<{ ok: boolean; removed: number }>('/api/audit/purge-diagnostics', { method: 'POST' }),
  runWatchdog: () =>
    request<{ checkedAt: string; actionsCreated: HealActionRecord[] }>('/api/watchdog/run', {
      method: 'POST',
    }),
  approveHeal: (id: string) =>
    request<HealActionRecord>(`/api/audit/${id}/approve`, { method: 'POST' }),
  rejectHeal: (id: string, reason?: string) =>
    request<HealActionRecord>(`/api/audit/${id}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  getRadarReports: () =>
    request<{
      reports: RadarReport[];
      latest: { report: RadarReport; items: RadarItem[] } | null;
    }>('/api/radar/reports'),
  getRadarReport: (id: string) =>
    request<{ report: RadarReport; items: RadarItem[] }>(`/api/radar/reports/${id}`),
  scanRadar: (pushToFeishu = false) =>
    request<{ report: RadarReport; items: RadarItem[] }>('/api/radar/scan', {
      method: 'POST',
      body: JSON.stringify({ pushToFeishu }),
    }),
  pushRadarReport: (id: string) =>
    request<{ ok: boolean; error?: string }>(`/api/radar/reports/${id}/push`, { method: 'POST' }),
  convertRadarItem: (id: string) =>
    request<{ item: RadarItem; task: TaskRecord }>(`/api/radar/items/${id}/convert-task`, {
      method: 'POST',
    }),
  markRadarItem: (id: string, status: 'installed' | 'ignored') =>
    request<RadarItem>(`/api/radar/items/${id}/status`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    }),

  getSettings: () =>
    request<{
      settings: PlatformSettings;
      botmuxStatus: {
        configured: boolean;
        botName: string | null;
        defaultRecipientMasked: string | null;
      };
    }>('/api/settings'),
  updateSettings: (patch: Partial<PlatformSettings>) =>
    request<{ settings: PlatformSettings }>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  sendTestNotification: () =>
    request<Record<string, unknown>>('/api/notifications/test', { method: 'POST' }),
  getUsage: (refresh = false) =>
    request<UsageSummary>(`/api/usage${refresh ? '?refresh=true' : ''}`),
  refreshUsage: () => request<UsageSummary>('/api/usage/refresh', { method: 'POST' }),
  getTopology: () => request<TopologySnapshot>('/api/topology'),
  getWorkspaces: () => request<{ items: Array<{ label: string; path: string }> }>('/api/workspaces'),
  getRuns: (taskId?: string) =>
    request<{ items: TaskRunRecord[] }>(
      `/api/runs${taskId ? `?taskId=${encodeURIComponent(taskId)}` : ''}`
    ),
  dispatchTask: (body: {
    taskId?: string;
    title?: string;
    runtime: 'agy' | 'codex';
    workspacePath: string;
    permissionMode: TaskRunPermission;
    prompt: string;
    notifyOnComplete?: boolean;
    priority?: 'P0' | 'P1' | 'P2' | 'P3';
  }) => request<TaskRunRecord>('/api/dispatch', { method: 'POST', body: JSON.stringify(body) }),
  cancelRun: (runId: string) =>
    request<TaskRunRecord>(`/api/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' }),

  getRemoteHosts: () => request<{ items: RemoteHostSnapshot[] }>('/api/remote-hosts'),
  discoverRemoteHosts: () =>
    request<{ items: DiscoveredRemoteCandidate[] }>('/api/remote-hosts/discover'),
  testRemoteHost: (body: { mode?: RemoteHostMode; sshHost?: string; orcaEnvironment?: string }) =>
    request<{
      ok: boolean;
      channelUsed: 'ssh' | 'orca' | null;
      latencyMs: number | null;
      summary: string;
      error?: string;
    }>('/api/remote-hosts/test', { method: 'POST', body: JSON.stringify(body) }),
  addRemoteHost: (body: {
    id?: string;
    label: string;
    mode?: RemoteHostMode;
    sshHost?: string;
    orcaEnvironment?: string;
    enabled?: boolean;
    pollIntervalSec?: number;
    watchGpu?: boolean;
    alertOnGpuDrop?: boolean;
    probeNow?: boolean;
  }) =>
    request<{ config: RemoteHostConfig; snapshot: RemoteHostSnapshot }>('/api/remote-hosts', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateRemoteHost: (
    id: string,
    patch: Partial<RemoteHostConfig> & { probeNow?: boolean }
  ) =>
    request<{ config: RemoteHostConfig; snapshot: RemoteHostSnapshot }>(
      `/api/remote-hosts/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(patch) }
    ),
  deleteRemoteHost: (id: string) =>
    request<{ ok: boolean }>(`/api/remote-hosts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  probeRemoteHost: (id: string) =>
    request<RemoteHostSnapshot>(`/api/remote-hosts/${encodeURIComponent(id)}/probe`, {
      method: 'POST',
    }),
  probeAllRemoteHosts: () =>
    request<{ items: RemoteHostSnapshot[] }>('/api/remote-hosts/probe-all', { method: 'POST' }),
};

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const diffSec = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (Number.isNaN(diffSec)) return '—';
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}
