export type RuntimeKind = 'agy' | 'codex' | 'claude' | 'orca' | 'botmux' | 'cc-connect';

export type RuntimeHealth = 'healthy' | 'busy' | 'degraded' | 'down' | 'unknown';

export interface RuntimeSnapshot {
  id: RuntimeKind;
  name: string;
  health: RuntimeHealth;
  pid: number | null;
  pids: number[];
  uptimeSec: number | null;
  cpuPercent: number | null;
  memoryMb: number | null;
  activeSessions: number;
  recentErrors1h: number;
  defaultModel: string | null;
  version: string | null;
  lastHeartbeatAt: string | null;
  summary: string;
  details: Record<string, unknown>;
  checkedAt: string;
}

export type SessionStatus =
  | 'running'
  | 'waiting_input'
  | 'stalled'
  | 'errored'
  | 'idle'
  | 'completed';

export interface AgentSession {
  id: string;
  runtime: RuntimeKind;
  externalId: string;
  title: string;
  preview: string;
  workspacePath: string | null;
  status: SessionStatus;
  model: string | null;
  gitBranch: string | null;
  stepCount: number;
  tokensUsed: number;
  lastActivityAt: string;
  lastUserInputAt: string | null;
  linkedTaskId: string | null;
  hostId?: string;
  hostLabel?: string;
  sourceMeta: Record<string, unknown>;
}

export type TaskPriority = 'P0' | 'P1' | 'P2' | 'P3';

export type TaskStatus =
  | 'Backlog'
  | 'Queued'
  | 'Running'
  | 'Stalled'
  | 'Blocked'
  | 'NeedsHuman'
  | 'Done'
  | 'Archived';

export type TaskCategory =
  | '工作开发'
  | '线上运维'
  | '学术科研'
  | '研究分析'
  | '个人效率';

export type HealLevel = 'L0' | 'L1' | 'L2' | 'L3';

export interface TaskRecord {
  id: string;
  title: string;
  description: string;
  priority: TaskPriority;
  status: TaskStatus;
  category: TaskCategory;
  source: 'manual' | 'workstreams' | 'codex_goal' | 'radar';
  sourceKey: string | null;
  ownerAgent: RuntimeKind | null;
  linkedSessionId: string | null;
  workspacePath: string | null;
  acceptanceCriteria: string;
  slaTimeoutMin: number;
  deadlineAt: string | null;
  remindEnabled: boolean;
  remindAt: string | null;
  remindIntervalMin: number;
  autoHealLevel: Exclude<HealLevel, 'L3'>;
  escalationPolicy: 'auto' | 'human_only' | 'draft_for_colleague';
  externalLinks: string[];
  colleagueDraft: string | null;
  lastProgressAt: string;
  lastCheckedAt: string | null;
  lastEscalatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskEvent {
  id: number;
  taskId: string;
  eventType:
    | 'created'
    | 'status_changed'
    | 'progress'
    | 'incident'
    | 'heal_attempt'
    | 'escalation'
    | 'human_note';
  message: string;
  meta: Record<string, unknown>;
  createdAt: string;
}

export type SkillSource =
  | 'agy-plugin'
  | 'agy-builtin'
  | 'codex'
  | 'claude'
  | 'agents-shared'
  | 'botmux';

export interface SkillAsset {
  id: string;
  name: string;
  description: string;
  source: SkillSource;
  pluginName: string | null;
  filePath: string;
  contentHash: string;
  modifiedAt: string;
  usageCount30d: number;
  lastUsedAt: string | null;
  hasConflict: boolean;
  conflictCount: number;
  sizeBytes?: number;
  sessions30d?: number;
  runtimes30d?: RuntimeKind[];
  canArchive?: boolean;
  protectedReason?: string | null;
}

export interface McpServerAsset {
  id: string;
  name: string;
  source: string;
  command: string | null;
  enabled: boolean;
  status: 'configured' | 'running' | 'unknown';
  calls30d?: number;
  activeTools30d?: number;
}

export type ToolCategory =
  | 'shell'
  | 'file'
  | 'search'
  | 'edit'
  | 'polling'
  | 'mcp'
  | 'agent'
  | 'web'
  | 'other';

export interface ToolUsageMetric {
  name: string;
  category: ToolCategory;
  calls30d: number;
  calls7d: number;
  sessions30d: number;
  byRuntime: Partial<Record<RuntimeKind, number>>;
  lastUsedAt: string | null;
  isPollingRisk: boolean;
  mcpServer: string | null;
}

export interface PluginAsset {
  name: string;
  enabled: boolean;
  skillsCount: number;
  usedSkills30d: number;
  hasMcp: boolean;
  hasRules: boolean;
  hasHooks: boolean;
}

export interface ArchivedSkillItem {
  id: string;
  name: string;
  source: SkillSource;
  pluginName: string | null;
  originalDir: string;
  archiveDir: string;
  archivedAt: string;
}

export interface RuntimeSkillToolSummary {
  runtime: RuntimeKind;
  toolCalls30d: number;
  skillCalls30d: number;
  pollingCalls30d: number;
  sessions30d: number;
}

export interface SkillToolsTelemetry {
  generatedAt: string;
  windowDays: number;
  summary: {
    totalSkills: number;
    usedSkills30d: number;
    unusedSkills30d: number;
    archivableUnusedCount: number;
    archivedSkillsCount: number;
    estimatedPromptTokens: number;
    totalToolCalls30d: number;
    totalToolCalls7d: number;
    pollingCalls30d: number;
    pollingSharePct: number;
    activeMcpTools30d: number;
    scannedSessions30d: number;
  };
  tools: ToolUsageMetric[];
  byRuntime: RuntimeSkillToolSummary[];
  plugins: PluginAsset[];
  archivedSkills: ArchivedSkillItem[];
}

export type IncidentType =
  | 'daemon_down'
  | 'session_stalled'
  | 'error_loop'
  | 'token_spike'
  | 'auth_expired'
  | 'context_high'
  | 'task_sla_breach';

export type HealActionStatus =
  | 'executed'
  | 'failed'
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'blocked_l3'
  | 'circuit_open'
  | 'skipped_kill_switch';

export interface HealActionRecord {
  id: string;
  incidentType: IncidentType;
  level: HealLevel;
  targetType: 'runtime' | 'session' | 'task';
  targetId: string;
  targetName: string;
  title: string;
  reason: string;
  actionKind: string;
  proposedCommand: string | null;
  status: HealActionStatus;
  resultMessage: string | null;
  attemptNumber: number;
  createdAt: string;
  updatedAt: string;
}

export type RadarCategory = 'model' | 'paper' | 'github';

export interface RadarReport {
  id: string;
  weekKey: string;
  generatedAt: string;
  summary: string;
  sourceStatus: Record<string, string>;
  itemCount: number;
  pushedToFeishuAt: string | null;
}

export interface RadarItem {
  id: string;
  reportId: string;
  category: RadarCategory;
  externalKey: string;
  title: string;
  url: string;
  summary: string;
  whyRelevant: string;
  painPointSolved: string | null;
  adoptionCost: 'low' | 'medium' | 'high';
  score: number;
  metrics: Record<string, unknown>;
  status: 'new' | 'converted_task' | 'installed' | 'ignored';
  convertedTaskId: string | null;
  createdAt: string;
}

export interface PlatformSettings {
  killSwitch: boolean;
  watchdogIntervalSec: number;
  slaCheckIntervalSec: number;
  stalledSessionThresholdMin: number;
  defaultSlaTimeoutMin: number;
  maxL1RetriesPerHour: number;
  dndEnabled: boolean;
  dndStartHour: number;
  dndEndHour: number;
  p0BypassDnd: boolean;
  cooldownMinP0: number;
  cooldownMinP1: number;
  cooldownMinP2: number;
  notifyMacOs: boolean;
  notifyBotmuxFeishu: boolean;
  notifyOnSessionComplete: boolean;
  notifyOnWaitingInput: boolean;
  notifyOnDaemonDown: boolean;
  notifyOnTokenSpike: boolean;
  tokenSpikeThreshold10m: number;
  dailyDigestEnabled: boolean;
  dailyDigestHour: number;
  dailyDigestMinute: number;
  botmuxBotName: string;
  feishuReceiveId: string;
  feishuReceiveIdType: 'open_id' | 'email' | 'user_id';
  radarScheduleCron: string;
  radarTopics: string[];
  dailyLlmBudgetCalls: number;
}

export interface OverviewStats {
  runtimesOnline: number;
  runtimesTotal: number;
  sessionsRunning: number;
  sessionsTotal: number;
  waitingForYou: number;
  deliveredToday: number;
  servicesDown: number;
  tasksActive: number;
  tasksOverdueOrBlocked: number;
  tasksNeedsHuman: number;
  healsExecuted7d: number;
  diagnosticsLogged7d: number;
  pendingApprovals: number;
  skillsTotal: number;
  skillsConflicts: number;
  killSwitch: boolean;
  lastWatchdogRunAt: string | null;
}

export type InboxBucket = 'p0_alert' | 'p1_waiting' | 'p2_delivered' | 'p3_running';

export type InboxItemKind =
  | 'daemon_down'
  | 'token_spike'
  | 'error_loop'
  | 'l2_approval'
  | 'session_waiting'
  | 'session_stalled'
  | 'task_human'
  | 'session_completed'
  | 'session_running'
  | 'task_run'
  | 'remote_offline'
  | 'gpu_idle';

export interface InboxActionItem {
  id: string;
  bucket: InboxBucket;
  kind: InboxItemKind;
  priority: TaskPriority;
  runtime: RuntimeKind | 'system';
  hostId?: string;
  hostLabel?: string;
  title: string;
  summary: string;
  workspacePath: string | null;
  repoName: string | null;
  gitBranch: string | null;
  gitChangeSummary: string | null;
  model: string | null;
  tokensUsed: number;
  timestamp: string;
  durationSec: number | null;
  sessionId?: string;
  taskId?: string;
  healActionId?: string;
  runId?: string;
  resumeCommand?: string | null;
  openApp?: 'Terminal' | 'Orca' | 'Feishu' | 'Finder' | null;
  pendingQuestionCount?: number;
  concurrentRunning?: boolean;
  acked: boolean;
}

export interface InboxRuntimePill {
  id: RuntimeKind;
  name: string;
  health: RuntimeHealth;
  runningSessions: number;
  recentErrors1h: number;
  summary: string;
}

export type RemoteHostMode = 'auto' | 'ssh' | 'orca';

export type RemoteHostStatus = 'online' | 'degraded' | 'offline' | 'disabled' | 'unknown';

export interface RemoteHostConfig {
  id: string;
  label: string;
  mode: RemoteHostMode;
  sshHost: string;
  orcaEnvironment?: string;
  enabled: boolean;
  pollIntervalSec: number;
  watchGpu: boolean;
  alertOnGpuDrop: boolean;
  tags?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface RemoteGpuMetric {
  index: number;
  name: string;
  utilPercent: number;
  memUsedMb: number;
  memTotalMb: number;
  tempC: number | null;
}

export interface RemoteComputeProcess {
  pid: number;
  cpuPercent: number;
  memPercent: number;
  elapsed: string;
  gpuMemMb: number | null;
  command: string;
}

export interface RemoteRuntimeInfo {
  id: RuntimeKind;
  name: string;
  health: RuntimeHealth;
  processCount: number;
  cpuPercent: number;
  memoryMb: number;
  activeSessions: number;
  version: string | null;
  summary: string;
}

export interface RemoteHostSnapshot {
  config: RemoteHostConfig;
  status: RemoteHostStatus;
  channelUsed: 'ssh' | 'orca' | null;
  latencyMs: number | null;
  hostname: string | null;
  os: string | null;
  arch: string | null;
  uptimeSec: number | null;
  cpuCores: number | null;
  load1m: number | null;
  load5m: number | null;
  load15m: number | null;
  memTotalMb: number | null;
  memUsedMb: number | null;
  memUsagePercent: number | null;
  gpus: RemoteGpuMetric[];
  computeProcesses: RemoteComputeProcess[];
  runtimes: RemoteRuntimeInfo[];
  sessionsTotal: number;
  runningSessions: number;
  waitingSessions: number;
  consecutiveFailures: number;
  lastError: string | null;
  lastCheckedAt: string | null;
  lastOnlineAt: string | null;
}

export interface InboxHostPill {
  id: string;
  label: string;
  isLocal: boolean;
  status: RemoteHostStatus;
  channelUsed: 'local' | 'ssh' | 'orca' | null;
  runningSessions: number;
  waitingSessions: number;
  gpuSummary: string | null;
  maxGpuUtil: number | null;
  memUsagePercent: number | null;
  load1m: number | null;
  lastCheckedAt: string | null;
}

export interface DiscoveredRemoteCandidate {
  suggestedId: string;
  label: string;
  sshHost: string;
  orcaEnvironment?: string;
  sources: Array<'orca_env' | 'orca_ssh' | 'ssh_config'>;
  connected: boolean;
  alreadyAdded: boolean;
}

export interface ActionInboxSnapshot {
  generatedAt: string;
  kpis: {
    waitingForYou: number;
    runningNow: number;
    deliveredToday: number;
    commitsToday: number;
    servicesDown: number;
    alertsTotal: number;
    realHeals7d: number;
    todayTokens: number;
    cacheHitRate30d: number;
  };
  runtimes: InboxRuntimePill[];
  hosts?: InboxHostPill[];
  items: InboxActionItem[];
  ackedCount: number;
  lastWatchdogRunAt: string | null;
  lastDigestPushedDate: string | null;
  lastDigestPushedAt: string | null;
  killSwitch: boolean;
}

export interface DailyDigestRepoCommit {
  repoName: string;
  repoPath: string;
  branch: string;
  commitsToday: number;
  insertionsToday?: number;
  deletionsToday?: number;
  filesChangedToday?: number;
  latestCommits: Array<{
    hash: string;
    subject: string;
    time: string;
    insertions?: number;
    deletions?: number;
  }>;
  dirtyFiles: number;
  dirtyPreview?: string[];
}

export interface DailyDigestSessionItem {
  id: string;
  runtime: RuntimeKind;
  hostId?: string;
  hostLabel?: string;
  title: string;
  status: SessionStatus;
  conclusion: string;
  samplePrompt?: string | null;
  projectName?: string | null;
  workspacePath: string | null;
  model?: string | null;
  tokensUsed: number;
  tokensScope?: 'today' | 'lifetime';
  turnsToday?: number;
  durationMs?: number;
  isNew?: boolean;
  isFinalDay?: boolean;
  resumeCommand?: string | null;
  lowSignal?: boolean;
  noiseReason?: string | null;
  lastActivityAt: string;
}

export interface DailyDigestUnresolvedItem {
  id?: string;
  kind: string;
  title: string;
  reason: string;
  runtime: string;
  sourceTag?: string;
  priority?: TaskPriority;
  taskId?: string;
  sessionId?: string;
  hostLabel?: string;
  projectName?: string | null;
  ageDays?: number;
  isHistoricalBacklog?: boolean;
  resumeCommand?: string | null;
}

export interface DailyDigestWorkstream {
  id: string;
  name: string;
  status: 'shipped' | 'blocked' | 'in_progress' | 'review';
  hosts: string[];
  runtimes: string[];
  commitsCount: number;
  insertions: number;
  deletions: number;
  dirtyFiles: number;
  turnsCount: number;
  tokensToday: number;
  sessionCount: number;
  completedSessionCount: number;
  unresolvedCount: number;
  lastActivityAt: string;
  repoNames: string[];
  sessionIds: string[];
  unresolvedIndices: number[];
}

export interface DailyDigestComparison {
  prevDate: string | null;
  prevTurns: number;
  prevSessions: number;
  prevCommits: number;
  prevTokens: number;
  avg7dTurns: number;
  avg7dSessions: number;
  avg7dCommits: number;
  avg7dTokens: number;
  avg7dDays: number;
  currentStreakDays: number;
  longestStreakDays: number;
  paceLabel: string;
}

export interface DailyDigestReport {
  date: string;
  generatedAt: string;
  pushedAt: string | null;
  headline: string;
  metrics: {
    activeSessionsToday: number;
    completedSessionsToday: number;
    runningSessionsToday?: number;
    commitsToday: number;
    insertionsToday?: number;
    deletionsToday?: number;
    dirtyReposCount?: number;
    reposTouched: number;
    tasksDoneToday: number;
    completedTurnsToday?: number;
    failedTurnsToday?: number;
    activeDurationMsToday?: number;
    filteredNoiseCount?: number;
    pendingHumanCount: number;
    todayBlockersCount?: number;
    backlogBlockersCount?: number;
    ackedBlockersCount?: number;
    servicesDownCount: number;
    realHealsToday: number;
    todayTokens: number;
    todayEstimatedCostUsd: number;
    cacheHitRate30d: number;
  };
  byRuntime: Array<{
    runtime: RuntimeKind;
    sessions: number;
    completed: number;
    turns?: number;
    tokens: number;
  }>;
  byHost?: Array<{
    hostId: string;
    hostLabel: string;
    sessions: number;
    turns: number;
    tokens: number;
  }>;
  hourlyTurns?: number[];
  comparison?: DailyDigestComparison;
  workstreams?: DailyDigestWorkstream[];
  repoActivity: DailyDigestRepoCommit[];
  highlights: DailyDigestSessionItem[];
  lowSignalHighlights?: DailyDigestSessionItem[];
  unresolved: DailyDigestUnresolvedItem[];
  topTokenSessions: Array<{
    id: string;
    runtime: string;
    hostLabel?: string;
    title: string;
    tokens: number;
    turns?: number;
    sharePercent?: number;
    scope?: 'today' | 'lifetime';
    model: string;
  }>;
  markdownBody: string;
}

export interface UsageDailyPoint {
  date: string; // YYYY-MM-DD (Asia/Shanghai)
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  agyTokens: number;
  botmuxTokens: number;
  codexTokens: number;
  turns: number;
  estimatedCostUsd: number;
}

export interface UsageModelBreakdown {
  model: string;
  runtime: 'agy' | 'botmux' | 'codex';
  sessions: number;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface UsageRuntimeBreakdown {
  runtime: 'agy' | 'botmux' | 'codex';
  label: string;
  sessions: number;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  todayTokens: number;
  last7dTokens: number;
  estimatedCostUsd30d: number;
}

export interface UsageTopSession {
  id: string;
  runtime: 'agy' | 'botmux' | 'codex';
  title: string;
  model: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  turns: number;
  lastActivityAt: string;
}

export interface UsageSummary {
  generatedAt: string;
  timezone: string;
  todayTokens: number;
  todayTurns: number;
  todayEstimatedCostUsd: number;
  last7dTokens: number;
  last7dEstimatedCostUsd: number;
  last30dTokens: number;
  last30dEstimatedCostUsd: number;
  allTimeTokens: number;
  cacheHitRate30d: number;
  dailyBudgetTokens: number;
  dailySeries: UsageDailyPoint[];
  byRuntime: UsageRuntimeBreakdown[];
  byModel: UsageModelBreakdown[];
  topSessions: UsageTopSession[];
  dedupedBotmuxAgySessions: number;
}

export type TaskRunPermission = 'read-only' | 'workspace-write';

export type TaskRunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface TaskRunRecord {
  id: string;
  taskId: string;
  taskTitle: string;
  runtime: 'agy' | 'codex';
  workspacePath: string;
  permissionMode: TaskRunPermission;
  prompt: string;
  status: TaskRunStatus;
  pid: number | null;
  exitCode: number | null;
  outputSummary: string;
  logTail: string;
  notifyOnComplete: boolean;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  createdAt: string;
}

export interface AgentGraphNode {
  id: string;
  label: string;
  sublabel: string;
  kind: 'hub' | 'runtime' | 'subagent' | 'cloud';
  health: RuntimeHealth;
  activeSessions: number;
  runningDispatches: number;
  todayTokens: number;
  cpuPercent: number;
  memoryMb: number;
  summary: string;
}

export interface AgentInteractionEdge {
  id: string;
  source: string;
  target: string;
  label: string;
  kind: 'orchestrate' | 'delegate' | 'spawn' | 'sync' | 'notify';
  active: boolean;
  intensity: number; // 1..3
  metricText: string;
}

export interface AgentTrajectoryStep {
  id: string;
  label: string;
  status: 'done' | 'active' | 'failed' | 'pending';
  timestamp: string | null;
  detail: string;
}

export interface AgentTaskTrajectory {
  id: string;
  runtime: string;
  title: string;
  sourceKind: 'dispatch_run' | 'task' | 'session';
  status: string;
  model: string | null;
  workspacePath: string | null;
  startedAt: string;
  updatedAt: string;
  durationSec: number | null;
  tokensUsed: number;
  steps: AgentTrajectoryStep[];
  outputPreview: string;
  runId?: string;
}

export interface TelemetryPoint {
  ts: string;
  cpuTotal: number;
  memTotalMb: number;
  activeSessions: number;
  runningDispatches: number;
}

export interface TopologySnapshot {
  generatedAt: string;
  nodes: AgentGraphNode[];
  edges: AgentInteractionEdge[];
  trajectories: AgentTaskTrajectory[];
  telemetryHistory: TelemetryPoint[];
  codexSpawnEdgesTotal: number;
}

export type HistoryRangeKey = '7d' | '30d' | '90d' | '180d' | 'all';

export interface HistoryDailyPoint {
  date: string;
  activeSessions: number;
  newSessions: number;
  completedSessions: number;
  completedTurns: number;
  failedTurns: number;
  tasksDone: number;
  inboxAcked: number;
  gitCommits: number;
  tokensTotal: number;
  estimatedCostUsd: number;
  activeDurationMs: number;
  realHeals: number;
  byRuntime: Record<string, { sessions: number; turns: number; tokens: number }>;
  byHost: Record<string, { sessions: number; turns: number; tokens: number }>;
}

export interface HistoryHeatmapCell {
  date: string;
  activeSessions: number;
  completedTurns: number;
  gitCommits: number;
  tokensTotal: number;
}

export interface HistoryBreakdownRow {
  key: string;
  label: string;
  sessions: number;
  activeDays: number;
  completedTurns: number;
  failedTurns: number;
  tokensTotal: number;
  estimatedCostUsd: number;
  activeDurationMs: number;
}

export interface HistoryProjectRow {
  workspacePath: string;
  projectName: string;
  hostLabel: string;
  activeDays: number;
  sessions: number;
  completedTurns: number;
  tokensTotal: number;
  gitCommits: number;
  lastDate: string;
}

export interface HistorySessionDayItem {
  date: string;
  hostId: string;
  hostLabel: string;
  runtime: RuntimeKind;
  sessionId: string;
  title: string;
  workspacePath: string | null;
  projectName: string | null;
  model: string | null;
  isNew: boolean;
  isFinalDay: boolean;
  turnsCompleted: number;
  turnsFailed: number;
  tokensTotal: number;
  estimatedCostUsd: number;
  durationMs: number;
  samplePrompt: string | null;
  lastConclusion: string | null;
  lastActivityAt: string;
}

export interface HistorySyncStatus {
  syncing: boolean;
  lastLocalSyncAt: string | null;
  lastRemoteSyncAt: string | null;
  lastDurationMs: number | null;
  earliestDate: string | null;
  latestDate: string | null;
  totalRows: number;
  remoteErrors: Record<string, string>;
}

export interface HistoryOverviewResponse {
  generatedAt: string;
  timezone: string;
  range: HistoryRangeKey;
  startDate: string;
  endDate: string;
  hostId: string;
  runtime: string;
  availableHosts: Array<{ id: string; label: string; isLocal: boolean }>;
  availableRuntimes: Array<{ id: string; label: string }>;
  summary: {
    totalCompletedTurns: number;
    totalFailedTurns: number;
    successRatePercent: number;
    distinctSessions: number;
    sessionDays: number;
    newSessions: number;
    completedSessions: number;
    tasksDone: number;
    inboxAcked: number;
    gitCommits: number;
    tokensTotal: number;
    estimatedCostUsd: number;
    activeDurationMs: number;
    realHeals: number;
    activeDays: number;
    totalDays: number;
    avgTurnsPerActiveDay: number;
    avgSessionsPerActiveDay: number;
    currentStreakDays: number;
    longestStreakDays: number;
    peakDay: { date: string; completedTurns: number; activeSessions: number } | null;
  };
  dailySeries: HistoryDailyPoint[];
  heatmap: HistoryHeatmapCell[];
  hourlyDistribution: Array<{ hour: number; turns: number }>;
  byRuntime: HistoryBreakdownRow[];
  byHost: HistoryBreakdownRow[];
  topProjects: HistoryProjectRow[];
  syncStatus: HistorySyncStatus;
}

export interface HistoryDayDetailResponse {
  date: string;
  timezone: string;
  hostId: string;
  runtime: string;
  summary: {
    activeSessions: number;
    newSessions: number;
    completedSessions: number;
    completedTurns: number;
    failedTurns: number;
    tasksDone: number;
    inboxAcked: number;
    gitCommits: number;
    tokensTotal: number;
    estimatedCostUsd: number;
    activeDurationMs: number;
    realHeals: number;
  };
  sessions: HistorySessionDayItem[];
  commits: Array<{ repoName: string; hash: string; subject: string; time: string; author?: string }>;
  tasksDoneList: Array<{ id: string; title: string; priority: string; category: string; updatedAt: string }>;
  ackedCount: number;
  hourlyTurns?: number[];
}

export const ALLOWED_TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  Backlog: ['Queued', 'Running', 'NeedsHuman', 'Done', 'Archived'],
  Queued: ['Backlog', 'Running', 'Blocked', 'NeedsHuman', 'Done', 'Archived'],
  Running: ['Stalled', 'Blocked', 'NeedsHuman', 'Done', 'Queued', 'Archived'],
  Stalled: ['Running', 'Blocked', 'NeedsHuman', 'Done', 'Archived'],
  Blocked: ['Running', 'Queued', 'NeedsHuman', 'Done', 'Archived'],
  NeedsHuman: ['Running', 'Queued', 'Blocked', 'Done', 'Archived'],
  Done: ['Archived', 'Running', 'Backlog'],
  Archived: ['Backlog'],
};

export const L3_FORBIDDEN_ACTION_PATTERNS: RegExp[] = [
  /git\s+push\s+.*(--force|-f)/i,
  /rm\s+-rf\s+(\/|~|\$HOME|\/Users\/[^/\s]+\/?(\s|$)|\/home\/[^/\s]+\/?(\s|$))/i,
  /\b(kubectl\s+delete\s+namespace|terraform\s+destroy|helm\s+uninstall\s+.*prod|drop\s+(database|table))\b/i,
  /\.codex\/.*\.sqlite/i,
  /auto_message_colleague|send_group_chat_urge/i,
];
