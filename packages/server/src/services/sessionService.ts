import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSession, RuntimeKind, SessionStatus } from '@agenthub/shared';
import type { AppDatabase } from '../db/database.js';
import { openReadOnlySqlite } from '../db/database.js';
import { getLocalHostLabel, listProcesses, readLogTail, runExecFile } from '../utils/exec.js';

export function normalizeWorkspaceUri(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('[')) {
    try {
      const arr = JSON.parse(cleaned) as string[];
      cleaned = arr[0] ?? '';
    } catch {
      // ignore
    }
  } else if (cleaned.includes(',')) {
    cleaned = cleaned.split(',')[0].trim();
  }
  if (cleaned.startsWith('file://')) {
    try {
      cleaned = decodeURIComponent(cleaned.replace(/^file:\/\//, ''));
    } catch {
      cleaned = cleaned.replace(/^file:\/\//, '');
    }
    // Windows file:///C:/Users/... -> C:\Users\...
    if (/^\/[A-Za-z]:[\\/]/.test(cleaned)) {
      cleaned = cleaned.slice(1);
    }
    if (process.platform === 'win32' && /^[A-Za-z]:\//.test(cleaned)) {
      cleaned = cleaned.replace(/\//g, '\\');
    }
  }
  return cleaned || null;
}

function stripRoutingWrapper(raw: string): string {
  // Decode HTML-escaped angle brackets first (e.g. &lt;botmux_routing&gt;)
  let text = raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  // Remove Botmux XML routing prompt blocks if present
  text = text.replace(/<botmux_routing>[\s\S]*?<\/botmux_routing>/gi, '').trim();
  text = text.replace(/^基础通信见\s*[。.,:：]?\s*/i, '').trim();
  if (/^<botmux_routing>/i.test(text)) {
    const afterTag = text.split(/\n{2,}/).slice(1).join(' ').trim();
    text = afterTag || '飞书 Botmux 托管会话';
  }
  return text.replace(/<\/?[a-z_]+>/gi, ' ').trim();
}

function cleanSnippet(raw: string, maxLen = 260): string {
  return stripRoutingWrapper(raw)
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/\[([^\]]+)\]\((?:file|https?):\/\/[^)]+\)/g, '$1')
    .replace(/[#>*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function isReplyAskingForInput(rawReply: string): boolean {
  const trimmed = rawReply.replace(/```[\s\S]*?```/g, '').trim();
  if (!trimmed) return false;
  const tailLines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-2);
  if (tailLines.length === 0) return false;
  const tail = tailLines.join(' ');
  // Exclude trailing URL query strings
  if (/https?:\/\/\S*\?\S*$/.test(tail)) return false;
  if (/[？?]\s*[)）"'”’*]*$/.test(tail) && tail.length >= 8) {
    return true;
  }
  return /(请确认|请选择|请回复|是否需要|是否继续|要我继续|需要我.*吗|告诉我你的|你希望先|哪一个方案|proceed\?|confirm\?)/i.test(
    tail
  );
}

interface OpenBgTaskInfo {
  fullId: string;
  shortId: string;
  startedAtMs: number | null;
  isSchedule: boolean;
  isOneShotTimer: boolean;
  timerDurationMs: number | null;
}

interface AgyTranscriptInsight {
  mtimeIso: string | null;
  lastReply: string | null;
  lastReplyRaw: string | null;
  activeTools: string[];
  askedQuestionTool: boolean;
  endedWithFinalReply: boolean;
  lastEntryType: string | null;
  hasRecentError: boolean;
  model: string | null;
  tokensUsed: number;
  openBgTasks: OpenBgTaskInfo[];
  finishedBgShortIds: string[];
  daemonBgShortIds?: string[];
}

interface PendingToolCallMeta {
  isDaemon: boolean;
  isSchedule: boolean;
  cmdKey: string;
}

function normalizeCmdKey(raw: string): string {
  let s = raw.trim();
  // AGY transcript.jsonl often stores tool args as JSON-encoded strings (double-quoted)
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') s = parsed;
    } catch {
      // keep raw
    }
  }
  return s.replace(/\s+/g, ' ').trim().slice(0, 64);
}

function parsePendingToolCalls(
  calls: Array<{
    name?: string;
    args?: Record<string, unknown>;
    arguments?: unknown;
    function?: { name?: string; arguments?: unknown };
  }>
): PendingToolCallMeta[] {
  return calls.map((c) => {
    const name = String(c.name || c.function?.name || '');
    const rawArgs = c.args ?? c.arguments ?? c.function?.arguments;
    let isDaemon = false;
    let cmdKey = '';
    if (rawArgs && typeof rawArgs === 'object') {
      const obj = rawArgs as Record<string, unknown>;
      const dv = obj.IsDaemon ?? obj.isDaemon;
      if (dv === true || (typeof dv === 'string' && dv.trim().toLowerCase() === 'true')) {
        isDaemon = true;
      }
      const cmd = obj.CommandLine ?? obj.commandLine ?? obj.command;
      if (typeof cmd === 'string') cmdKey = normalizeCmdKey(cmd);
    }
    if (!isDaemon && rawArgs) {
      const s = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
      if (/"IsDaemon"\s*:\s*(?:true|"true")/i.test(s)) {
        isDaemon = true;
      }
    }
    return {
      isDaemon,
      isSchedule: name === 'schedule',
      cmdKey,
    };
  });
}

const transcriptInsightCache = new Map<
  string,
  { mtimeMs: number; size: number; insight: AgyTranscriptInsight }
>();

function parseCreatedAtMs(txt: string): number | null {
  const m = txt.match(/Created At:\s*([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.+-Z]+)/);
  if (!m) return null;
  const ms = Date.parse(m[1]);
  return Number.isNaN(ms) ? null : ms;
}

function parseTimerDurationMs(txt: string): number | null {
  const m = txt.match(/Task Description:\s*Timer:\s*(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|h|hr|hrs)\b/i);
  if (!m) return null;
  const val = Number.parseFloat(m[1]);
  if (!Number.isFinite(val) || val < 0) return null;
  const unit = m[2].toLowerCase();
  if (unit.startsWith('h')) return Math.round(val * 3600_000);
  if (unit.startsWith('m')) return Math.round(val * 60_000);
  return Math.round(val * 1000);
}

function inspectAgyTranscript(transcriptPath: string): AgyTranscriptInsight | null {
  if (!fs.existsSync(transcriptPath)) return null;
  try {
    const stat = fs.statSync(transcriptPath);
    const cached = transcriptInsightCache.get(transcriptPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.insight;
    }

    const mtimeIso = stat.mtime.toISOString();
    const lines = readLogTail(transcriptPath, 100, 262_144);
    let lastReply: string | null = null;
    let lastReplyRaw: string | null = null;
    let activeTools: string[] = [];
    let askedQuestionTool = false;
    let endedWithFinalReply = false;
    let lastEntryType: string | null = null;
    let hasRecentError = false;
    let model: string | null = null;
    let tokensUsed = 0;
    const startedBg = new Map<string, OpenBgTaskInfo>();
    const finishedBg = new Set<string>();
    const finishedBgShort = new Set<string>();
    const daemonBgShort = new Set<string>();
    let pendingToolCalls: PendingToolCallMeta[] = [];

    for (const line of lines) {
      if (!line.startsWith('{')) continue;
      try {
        const obj = JSON.parse(line) as {
          type?: string;
          source?: string;
          status?: string;
          model?: string;
          content?: string;
          text?: string;
          input_tokens?: number;
          output_tokens?: number;
          cache_read_tokens?: number;
          tool_calls?: Array<{
            name?: string;
            args?: Record<string, unknown>;
            arguments?: unknown;
            function?: { name?: string; arguments?: unknown };
          }>;
        };
        const rawTxt = String(obj.content ?? obj.text ?? '');
        if (obj.model) model = obj.model;
        if (obj.type) lastEntryType = obj.type;

        // Track background task completions/cancellations across SYSTEM_MESSAGE / GENERIC entries
        if (obj.type === 'SYSTEM_MESSAGE' || obj.type === 'GENERIC') {
          for (const mEnd of rawTxt.matchAll(
            /Task id "([0-9a-f-]{8,}\/task-\d+)" finished|(?:Killed|Cancelled|Canceled|Stopped|Terminated)\s+task[: ]+"?([0-9a-f-]{8,}\/task-\d+)|task[: ]+"?([0-9a-f-]{8,}\/task-\d+)"?\s+(?:was |has been )?(?:killed|cancelled|canceled|stopped|terminated|finished|exited)/gi
          )) {
            const tid = mEnd[1] || mEnd[2] || mEnd[3];
            if (tid) {
              finishedBg.add(tid);
              finishedBgShort.add(tid.split('/').pop() ?? tid);
            }
          }
          // One-shot schedule timers emit SYSTEM_MESSAGE with sender=<cid>/task-<N> and custom Prompt (no "finished" text)
          if (obj.type === 'SYSTEM_MESSAGE' && !/\bstill running\b/i.test(rawTxt)) {
            for (const mSender of rawTxt.matchAll(/\bsender=([0-9a-f-]{8,}\/task-\d+)\b/gi)) {
              const tid = mSender[1];
              const info = startedBg.get(tid);
              if (info?.isOneShotTimer) {
                finishedBg.add(tid);
                finishedBgShort.add(info.shortId);
              }
            }
          }
          // Track active background task starts (only genuine RUNNING tool responses, excluding explicit daemons)
          if (obj.type === 'GENERIC' && obj.status === 'RUNNING') {
            const mStart = rawTxt.match(
              /Tool is running as a background task with task id:\s*([0-9a-f-]{8,}\/task-\d+)/i
            );
            if (mStart) {
              const fullId = mStart[1];
              const shortId = fullId.split('/').pop() ?? fullId;
              const descMatch = rawTxt.match(/Task Description:\s*([\s\S]*?)(?:\nTask logs|\nLog output|$)/i);
              const descNorm = descMatch ? descMatch[1].replace(/\s+/g, ' ').trim() : '';
              let matchedIdx = -1;
              if (descNorm) {
                matchedIdx = pendingToolCalls.findIndex(
                  (p) =>
                    p.cmdKey.length >= 12 &&
                    (descNorm.includes(p.cmdKey.slice(0, 40)) ||
                      p.cmdKey.includes(descNorm.slice(0, 40)))
                );
              }
              const matched =
                matchedIdx >= 0
                  ? pendingToolCalls.splice(matchedIdx, 1)[0]
                  : pendingToolCalls.shift();
              if (matched?.isDaemon) {
                finishedBg.add(fullId);
                finishedBgShort.add(shortId);
                daemonBgShort.add(shortId);
              } else {
                const isCron = /Task Description:\s*Cron\b/i.test(rawTxt);
                const timerDurationMs = parseTimerDurationMs(rawTxt);
                const isOneShotTimer =
                  !isCron && (timerDurationMs !== null || /Task Description:\s*Timer\b/i.test(rawTxt));
                startedBg.set(fullId, {
                  fullId,
                  shortId,
                  startedAtMs: parseCreatedAtMs(rawTxt),
                  isSchedule:
                    Boolean(matched?.isSchedule) ||
                    isCron ||
                    isOneShotTimer ||
                    /\b(cron|timer|schedule)\b/i.test(rawTxt),
                  isOneShotTimer,
                  timerDurationMs,
                });
              }
            }
          } else if (obj.type === 'GENERIC' && pendingToolCalls.length > 0) {
            // Completed synchronous GENERIC responses correspond to non-daemon tool calls;
            // keep any pending IsDaemon call intact for its subsequent RUNNING response.
            const nonDaemonIdx = pendingToolCalls.findIndex((p) => !p.isDaemon);
            if (nonDaemonIdx >= 0) pendingToolCalls.splice(nonDaemonIdx, 1);
            else pendingToolCalls.shift();
          }
        }

        if (obj.type === 'USER_INPUT' || obj.source === 'USER' || obj.type === 'GENERIC') {
          endedWithFinalReply = false;
          if (obj.type === 'USER_INPUT' || obj.source === 'USER') {
            pendingToolCalls = [];
          }
        }
        if (obj.type === 'PLANNER_RESPONSE') {
          tokensUsed +=
            Number(obj.input_tokens ?? 0) +
            Number(obj.output_tokens ?? 0) +
            Number(obj.cache_read_tokens ?? 0);
          const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
          const toolNames = calls
            .map((c) => c.name || c.function?.name || '')
            .filter(Boolean);
          pendingToolCalls = parsePendingToolCalls(calls);
          if (toolNames.length > 0) {
            activeTools = toolNames;
            askedQuestionTool = toolNames.includes('ask_question');
            endedWithFinalReply = false;
          } else {
            activeTools = [];
            askedQuestionTool = false;
          }
          const rawContent = rawTxt.trim();
          const isInternalSentinel =
            rawContent === 'BOTMUX_NOTHING_TO_SEND' || rawContent === 'NO_REPLY';
          if (rawContent && !isInternalSentinel) {
            lastReplyRaw = rawContent;
            lastReply = cleanSnippet(rawContent, 280);
          }
          if (toolNames.length === 0 && rawContent && obj.status !== 'RUNNING') {
            endedWithFinalReply = true;
          }
          if (obj.status && /ERROR|FAIL/i.test(obj.status)) {
            hasRecentError = true;
          } else {
            hasRecentError = false;
          }
        }
      } catch {
        // ignore malformed line
      }
    }

    const openBgTasks = Array.from(startedBg.values()).filter((t) => !finishedBg.has(t.fullId));

    const insight: AgyTranscriptInsight = {
      mtimeIso,
      lastReply,
      lastReplyRaw,
      activeTools,
      askedQuestionTool,
      endedWithFinalReply,
      lastEntryType,
      hasRecentError,
      model,
      tokensUsed,
      openBgTasks,
      finishedBgShortIds: Array.from(finishedBgShort),
      daemonBgShortIds: Array.from(daemonBgShort),
    };
    if (transcriptInsightCache.size > 240) {
      transcriptInsightCache.clear();
    }
    transcriptInsightCache.set(transcriptPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      insight,
    });
    return insight;
  } catch {
    return null;
  }
}

const MCP_OR_HELPER_CHILD_RE =
  /(?:^|[\s/])mcp(?:[-_ ]?server|\s+serve|\b)|-mcp\b|mcp\.m?js\b|context-mode.*server\.m?js|statusline|agy-watchdog/i;

function isRealTty(tty: string): boolean {
  return Boolean(tty) && tty !== '?' && tty !== '??' && tty !== '-';
}

export function isActiveAgyTaskChild(
  parent: { pid: number; tty: string },
  child: { pid: number; ppid: number; tty: string; stat: string; args: string }
): boolean {
  if (child.ppid !== parent.pid || child.pid === parent.pid) return false;
  if (child.stat.startsWith('Z')) return false;
  const parentHasTty = isRealTty(parent.tty);
  const childHasTty = isRealTty(child.tty);
  // run_command allocates a dedicated PTY distinct from its parent agy TTY, whereas MCP servers inherit the parent TTY
  if (childHasTty && (!parentHasTty || child.tty !== parent.tty)) {
    return true;
  }
  if (parentHasTty && child.tty === parent.tty) {
    return false;
  }
  return !MCP_OR_HELPER_CHILD_RE.test(child.args);
}

export function findAgyCidsWithTaskChildren(psStdout: string, lsofStdout: string): Set<string> {
  const result = new Set<string>();
  if (!psStdout || !lsofStdout) return result;
  interface ProcEntry {
    pid: number;
    ppid: number;
    tty: string;
    stat: string;
    args: string;
  }
  const byPid = new Map<number, ProcEntry>();
  const childrenByPpid = new Map<number, ProcEntry[]>();
  for (const raw of psStdout.split('\n')) {
    const m = raw.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const entry: ProcEntry = {
      pid: Number(m[1]),
      ppid: Number(m[2]),
      tty: m[3],
      stat: m[4],
      args: m[5],
    };
    byPid.set(entry.pid, entry);
    const list = childrenByPpid.get(entry.ppid);
    if (list) list.push(entry);
    else childrenByPpid.set(entry.ppid, [entry]);
  }

  const activeParentPids = new Set<number>();
  for (const [pid, parent] of byPid) {
    const kids = childrenByPpid.get(pid);
    if (!kids || kids.length === 0) continue;
    if (kids.some((child) => isActiveAgyTaskChild(parent, child))) {
      activeParentPids.add(pid);
    }
  }
  if (activeParentPids.size === 0) return result;

  let currentPid = -1;
  for (const line of lsofStdout.split('\n')) {
    if (line.startsWith('p')) {
      currentPid = Number(line.slice(1).trim());
    } else if (line.startsWith('n') && activeParentPids.has(currentPid)) {
      const lm = line.slice(1).trim().match(/\/presence\/([0-9a-f-]{8,})\.lock$/i);
      if (lm) result.add(lm[1]);
    }
  }
  return result;
}

export function detectActiveAgyBackgroundTask(params: {
  homeDir: string;
  extId: string;
  insight: AgyTranscriptInsight | null;
  transcriptStatMs: number;
  nowMs: number;
  stalledMin: number;
  liveProcCommands?: string[];
  hasLiveTaskChild?: boolean;
  notFullyIdle?: boolean;
  dbAuthoritativeIdle?: boolean;
}): { active: boolean; taskIds: string[]; latestLogMs: number; waitingChildProcess: boolean } {
  const {
    homeDir,
    extId,
    insight,
    transcriptStatMs,
    nowMs,
    stalledMin,
    liveProcCommands,
    hasLiveTaskChild,
    notFullyIdle,
    dbAuthoritativeIdle,
  } = params;
  const agyRoot = path.join(homeDir, '.gemini', 'antigravity-cli');
  const tasksDir = path.join(agyRoot, 'brain', extId, '.system_generated', 'tasks');
  const lockPath = path.join(agyRoot, 'presence', `${extId}.lock`);
  const finishedSet = new Set([
    ...(insight?.finishedBgShortIds ?? []),
    ...(insight?.daemonBgShortIds ?? []),
  ]);
  const activeIds = new Set<string>();
  let latestLogMs = 0;
  let waitingChildProcess = false;

  const logActiveWindowMs = Math.max(stalledMin, 15) * 60_000;
  const openTasks = insight?.openBgTasks ?? [];

  // 1. Check log mtime or fresh start for explicitly tracked open background tasks
  if (openTasks.length > 0) {
    const hasPresenceLock = fs.existsSync(lockPath);
    for (const t of openTasks) {
      const logPath = path.join(tasksDir, `${t.shortId}.log`);
      let logMtimeMs = 0;
      let logSize = 0;
      try {
        if (fs.existsSync(logPath)) {
          const st = fs.statSync(logPath);
          logMtimeMs = st.mtimeMs;
          logSize = st.size;
        }
      } catch {
        // ignore
      }
      if (!t.isOneShotTimer && logSize > 0 && logMtimeMs > 0 && nowMs - logMtimeMs <= logActiveWindowMs) {
        activeIds.add(t.shortId);
        if (logMtimeMs > latestLogMs) latestLogMs = logMtimeMs;
        continue;
      }
      // Freshly launched background task or schedule timer while session lock is held
      const refStartMs = t.startedAtMs ?? transcriptStatMs;
      const startWindowMs = t.isOneShotTimer
        ? (t.timerDurationMs ?? 15 * 60_000) + 90_000
        : t.isSchedule
          ? 65 * 60_000
          : 20 * 60_000;
      if (hasPresenceLock && refStartMs > 0 && nowMs - refStartMs <= startWindowMs) {
        activeIds.add(t.shortId);
        if (logMtimeMs > latestLogMs) latestLogMs = logMtimeMs;
      }
    }

    // 2. Fallback to live process inspection when available (handles quiet >15m commands)
    if (activeIds.size === 0 && liveProcCommands && liveProcCommands.length > 0) {
      const brainMarker = `brain/${extId}/`.toLowerCase();
      const hasLiveChild = liveProcCommands.some(
        (cmd) => cmd.replace(/\\/g, '/').toLowerCase().includes(brainMarker) && !/mcp-server/.test(cmd)
      );
      if (hasLiveChild) {
        for (const t of openTasks) {
          if (!t.isOneShotTimer) activeIds.add(t.shortId);
        }
      }
    }
  }

  // 2b. Live agy process holding presence/<id>.lock has an active non-MCP child process (e.g. silent ssh/sleep poll)
  if (activeIds.size === 0 && hasLiveTaskChild) {
    const openCmdTasks = openTasks.filter((t) => !t.isSchedule);
    if (openCmdTasks.length > 0) {
      for (const t of openCmdTasks) activeIds.add(t.shortId);
    } else if (notFullyIdle) {
      waitingChildProcess = true;
    }
  }

  // 3. Even if the start event scrolled past the transcript tail, actively written task-*.log (<= 3m) means running.
  // Skip this blind directory scan when AGY explicitly flushed CASCADE_RUN_STATUS_IDLE + not_fully_idle=0 after
  // the final reply and no non-daemon openBgTasks remain (prevents scrolled-out IsDaemon servers from locking running).
  const suppressBlindLogScan =
    Boolean(dbAuthoritativeIdle) &&
    openTasks.length === 0 &&
    Boolean(insight?.endedWithFinalReply) &&
    (insight?.activeTools?.length ?? 0) === 0;
  if (activeIds.size === 0 && !suppressBlindLogScan && fs.existsSync(tasksDir)) {
    try {
      const entries = fs.readdirSync(tasksDir);
      for (const name of entries) {
        if (!/^task-\d+\.log$/.test(name)) continue;
        const shortId = name.slice(0, -4);
        if (finishedSet.has(shortId)) continue;
        try {
          const st = fs.statSync(path.join(tasksDir, name));
          if (st.size > 0 && nowMs - st.mtimeMs <= 3 * 60_000) {
            activeIds.add(shortId);
            if (st.mtimeMs > latestLogMs) latestLogMs = st.mtimeMs;
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  return {
    active: activeIds.size > 0 || waitingChildProcess,
    taskIds: Array.from(activeIds),
    latestLogMs,
    waitingChildProcess,
  };
}

interface BotmuxUsageMeta {
  lastTsIso: string;
  lastTsMs: number;
  tokensUsed: number;
  model: string | null;
  title: string | null;
  cliSessionId: string | null;
}

function readRecentBotmuxUsage(homeDir: string): Map<string, BotmuxUsageMeta> {
  const map = new Map<string, BotmuxUsageMeta>();
  const usageDir = path.join(homeDir, '.botmux', 'usage');
  if (!fs.existsSync(usageDir)) return map;
  try {
    const files = fs
      .readdirSync(usageDir)
      .filter((f) => f.endsWith('.jsonl'))
      .sort()
      .slice(-3);
    for (const f of files) {
      const content = fs.readFileSync(path.join(usageDir, f), 'utf8');
      for (const line of content.split('\n')) {
        if (!line.startsWith('{')) continue;
        try {
          const obj = JSON.parse(line) as {
            ts?: string;
            sessionId?: string;
            cliSessionId?: string;
            title?: string;
            model?: string;
            inputTokens?: number;
            outputTokens?: number;
            cacheReadTokens?: number;
          };
          if (!obj.sessionId || !obj.ts) continue;
          const tsMs = Date.parse(obj.ts);
          if (Number.isNaN(tsMs)) continue;
          const tokens =
            Number(obj.inputTokens ?? 0) +
            Number(obj.outputTokens ?? 0) +
            Number(obj.cacheReadTokens ?? 0);
          const prev = map.get(obj.sessionId);
          if (!prev) {
            map.set(obj.sessionId, {
              lastTsIso: new Date(tsMs).toISOString(),
              lastTsMs: tsMs,
              tokensUsed: tokens,
              model: obj.model ?? null,
              title: obj.title ?? null,
              cliSessionId: obj.cliSessionId ?? null,
            });
          } else {
            prev.tokensUsed += tokens;
            if (tsMs >= prev.lastTsMs) {
              prev.lastTsMs = tsMs;
              prev.lastTsIso = new Date(tsMs).toISOString();
              if (obj.model) prev.model = obj.model;
              if (obj.title) prev.title = obj.title;
              if (obj.cliSessionId) prev.cliSessionId = obj.cliSessionId;
            }
          }
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
  return map;
}

const CODEX_HELPER_CHILD_RE = /codex-code-mode|app-server/i;
const INJECTED_CODEX_USER_RE =
  /^\s*(?:<environment_context>|<permissions\b|<user_instructions>|<collaboration_mode>|#\s*AGENTS\.md\b|<turn_aborted>)/i;

function formatCodexQuestionReplyText(raw: string): string | null {
  const m = raw.match(/<send_user_message_question_reply>([\s\S]*?)<\/send_user_message_question_reply>/i);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1].trim()) as unknown;
    if (Array.isArray(parsed)) {
      const answers = parsed
        .map((item) => {
          if (item && typeof item === 'object' && 'answer' in item) {
            const ans = (item as { answer?: unknown }).answer;
            if (typeof ans === 'string' && ans.trim()) return ans.trim();
            if (Array.isArray(ans)) return ans.map(String).filter(Boolean).join(', ');
          }
          return '';
        })
        .filter(Boolean);
      if (answers.length > 0) return `已回答：${answers.join(' / ')}`;
    }
  } catch {
    // ignore malformed reply JSON
  }
  return '已回答提问';
}

function cleanCodexSnippet(raw: string, maxLen = 260): string {
  if (!raw) return '';
  let s = raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  if (/<send_user_message_question_reply>/i.test(s)) {
    const formatted = formatCodexQuestionReplyText(s);
    if (formatted) return cleanSnippet(formatted, maxLen);
  }
  const um = s.match(/<user_message>([\s\S]*?)<\/user_message>/i);
  if (um && um[1].trim()) {
    s = um[1];
  }
  s = s.replace(
    /<(?:session_id|botmux_formatting|botmux_reminder|message_location|sender|mentions|botmux_routing)>[\s\S]*?<\/(?:session_id|botmux_formatting|botmux_reminder|message_location|sender|mentions|botmux_routing)>/gi,
    ''
  );
  return cleanSnippet(s, maxLen);
}

const CODEX_SYNC_QUESTION_TOOLS = new Set([
  'request_user_input',
  'ask_user',
  'ask_question',
  'request_permissions',
]);

export interface CodexPendingQuestion {
  id: string;
  callId: string;
  count: number;
  title: string;
  options: string[];
  asyncDelivery: boolean;
}

interface CodexPendingQuestionItem {
  key: string;
  callId: string;
  title: string;
  normTitle: string;
  options: string[];
  asyncDelivery: boolean;
}

function normalizeQuestionTitle(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 120);
}

function extractCodexQuestionItems(
  rawQuestions: unknown,
  callId: string,
  asyncDelivery: boolean,
  fallbackTitle?: string
): CodexPendingQuestionItem[] {
  const safeCallId = callId || `q_${Date.now()}`;
  const out: CodexPendingQuestionItem[] = [];
  if (Array.isArray(rawQuestions)) {
    rawQuestions.forEach((entry, idx) => {
      if (!entry || typeof entry !== 'object') return;
      const obj = entry as {
        title?: unknown;
        question?: unknown;
        prompt?: unknown;
        header?: unknown;
        options?: unknown;
      };
      const rawTitle =
        typeof obj.title === 'string' && obj.title.trim()
          ? obj.title
          : typeof obj.question === 'string' && obj.question.trim()
            ? obj.question
            : typeof obj.prompt === 'string' && obj.prompt.trim()
              ? obj.prompt
              : typeof obj.header === 'string' && obj.header.trim()
                ? obj.header
                : '';
      const title = cleanSnippet(rawTitle, 180);
      if (!title) return;
      const options: string[] = [];
      if (Array.isArray(obj.options)) {
        for (const opt of obj.options) {
          if (options.length >= 4) break;
          if (typeof opt === 'string' && opt.trim()) {
            options.push(cleanSnippet(opt, 50));
          } else if (opt && typeof opt === 'object') {
            const o = opt as { label?: unknown; text?: unknown; title?: unknown };
            const lbl =
              typeof o.label === 'string'
                ? o.label
                : typeof o.text === 'string'
                  ? o.text
                  : typeof o.title === 'string'
                    ? o.title
                    : '';
            if (lbl.trim()) options.push(cleanSnippet(lbl, 50));
          }
        }
      }
      out.push({
        key: `${safeCallId}:${idx}`,
        callId: safeCallId,
        title,
        normTitle: normalizeQuestionTitle(rawTitle),
        options,
        asyncDelivery,
      });
    });
  }
  if (out.length === 0 && fallbackTitle && fallbackTitle.trim()) {
    const title = cleanSnippet(fallbackTitle, 180);
    if (title) {
      out.push({
        key: `${safeCallId}:0`,
        callId: safeCallId,
        title,
        normTitle: normalizeQuestionTitle(fallbackTitle),
        options: [],
        asyncDelivery,
      });
    }
  }
  return out;
}

function extractCodexQuestionReplies(rawText: string): {
  answeredKeys: Set<string>;
  answeredTitles: Set<string>;
} {
  const answeredKeys = new Set<string>();
  const answeredTitles = new Set<string>();
  if (!rawText.includes('send_user_message_question_reply')) {
    return { answeredKeys, answeredTitles };
  }
  const re = /<send_user_message_question_reply>([\s\S]*?)<\/send_user_message_question_reply>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawText)) !== null) {
    try {
      const parsed = JSON.parse(m[1].trim()) as unknown;
      if (!Array.isArray(parsed)) continue;
      for (const entry of parsed) {
        if (!entry || typeof entry !== 'object') continue;
        const obj = entry as { questionItemId?: unknown; question?: unknown };
        if (typeof obj.questionItemId === 'string' && obj.questionItemId.trim()) {
          try {
            const tuple = JSON.parse(obj.questionItemId) as unknown;
            if (Array.isArray(tuple) && tuple.length >= 2 && typeof tuple[1] === 'string') {
              const idx = typeof tuple[2] === 'number' && Number.isFinite(tuple[2]) ? tuple[2] : 0;
              answeredKeys.add(`${tuple[1]}:${idx}`);
            } else {
              answeredKeys.add(obj.questionItemId.trim());
            }
          } catch {
            answeredKeys.add(obj.questionItemId.trim());
          }
        }
        if (typeof obj.question === 'string' && obj.question.trim()) {
          answeredTitles.add(normalizeQuestionTitle(obj.question));
        }
      }
    } catch {
      // ignore malformed JSON reply block
    }
  }
  return { answeredKeys, answeredTitles };
}

function applyCodexQuestionReplies(
  pending: Map<string, CodexPendingQuestionItem>,
  answeredKeys: Set<string>,
  answeredTitles: Set<string>
): void {
  for (const key of answeredKeys) {
    pending.delete(key);
  }
  if (answeredTitles.size > 0) {
    for (const [key, item] of pending) {
      if (answeredTitles.has(item.normTitle)) {
        pending.delete(key);
      }
    }
  }
}

function summarizePendingQuestions(
  items: CodexPendingQuestionItem[]
): CodexPendingQuestion | null {
  if (items.length === 0) return null;
  const syncItems = items.filter((i) => !i.asyncDelivery);
  const chosen = syncItems.length > 0 ? syncItems[syncItems.length - 1] : items[items.length - 1];
  return {
    id: chosen.key,
    callId: chosen.callId,
    count: items.length,
    title: chosen.title,
    options: chosen.options,
    asyncDelivery: chosen.asyncDelivery,
  };
}

export function findCodexTurnPendingQuestions(
  rows: Array<{ item_id?: string | null; item_type?: string | null; item_json?: string | null }>
): {
  pending: CodexPendingQuestion | null;
  pendingItems: CodexPendingQuestionItem[];
  answeredKeys: Set<string>;
  answeredTitles: Set<string>;
} {
  const pendingMap = new Map<string, CodexPendingQuestionItem>();
  const allAnsweredKeys = new Set<string>();
  const allAnsweredTitles = new Set<string>();

  for (const row of rows) {
    if (!row.item_json) continue;
    try {
      const obj = JSON.parse(row.item_json) as {
        id?: string;
        type?: string;
        delivery?: string;
        text?: string;
        questions?: unknown;
        content?: Array<{ text?: string }>;
      };
      const itype = row.item_type || obj.type || '';
      if (itype === 'agentMessage' && Array.isArray(obj.questions) && obj.questions.length > 0) {
        const callId = String(obj.id || row.item_id || '');
        const asyncDelivery = obj.delivery === 'async' || !obj.delivery;
        for (const q of extractCodexQuestionItems(obj.questions, callId, asyncDelivery, obj.text)) {
          pendingMap.set(q.key, q);
        }
      } else if (itype === 'userMessage') {
        const parts: string[] = [];
        if (typeof obj.text === 'string') parts.push(obj.text);
        if (Array.isArray(obj.content)) {
          for (const c of obj.content) {
            if (typeof c?.text === 'string') parts.push(c.text);
          }
        }
        const joined = parts.join('\n');
        if (joined.includes('send_user_message_question_reply')) {
          const { answeredKeys, answeredTitles } = extractCodexQuestionReplies(joined);
          for (const k of answeredKeys) allAnsweredKeys.add(k);
          for (const t of answeredTitles) allAnsweredTitles.add(t);
          applyCodexQuestionReplies(pendingMap, answeredKeys, answeredTitles);
        }
      }
    } catch {
      // ignore malformed item_json
    }
  }
  const pendingItems = Array.from(pendingMap.values());
  return {
    pending: summarizePendingQuestions(pendingItems),
    pendingItems,
    answeredKeys: allAnsweredKeys,
    answeredTitles: allAnsweredTitles,
  };
}

export function formatCodexPendingQuestion(
  q: CodexPendingQuestion,
  options: { concurrentRunning?: boolean; recentTool?: string | null } = {}
): string {
  const countTag = q.count > 1 ? `待回答 (${q.count})` : '待回答';
  const runTag = options.concurrentRunning
    ? options.recentTool
      ? ` | 后台并行 ${options.recentTool}`
      : ' | 后台并行中'
    : '';
  const optTag = q.options.length > 0 ? ` | 选项：${q.options.slice(0, 3).join(' / ')}` : '';
  return `${countTag}${runTag} | ${q.title}${optTag}`.slice(0, 280);
}

export function findCodexLockStates(
  psStdout: string,
  lsofStdout: string
): { lockedTids: Set<string>; taskChildTids: Set<string> } {
  const lockedTids = new Set<string>();
  const taskChildTids = new Set<string>();
  if (!lsofStdout) return { lockedTids, taskChildTids };

  const activeParentPids = new Set<number>();
  if (psStdout) {
    interface ProcEntry {
      pid: number;
      ppid: number;
      tty: string;
      stat: string;
      args: string;
    }
    const byPid = new Map<number, ProcEntry>();
    const childrenByPpid = new Map<number, ProcEntry[]>();
    for (const raw of psStdout.split('\n')) {
      const m = raw.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
      if (!m) continue;
      const entry: ProcEntry = {
        pid: Number(m[1]),
        ppid: Number(m[2]),
        tty: m[3],
        stat: m[4],
        args: m[5],
      };
      byPid.set(entry.pid, entry);
      const list = childrenByPpid.get(entry.ppid);
      if (list) list.push(entry);
      else childrenByPpid.set(entry.ppid, [entry]);
    }
    for (const [pid, parent] of byPid) {
      const kids = childrenByPpid.get(pid);
      if (!kids || kids.length === 0) continue;
      if (
        kids.some(
          (child) => isActiveAgyTaskChild(parent, child) && !CODEX_HELPER_CHILD_RE.test(child.args)
        )
      ) {
        activeParentPids.add(pid);
      }
    }
  }

  let currentPid = -1;
  for (const line of lsofStdout.split('\n')) {
    if (line.startsWith('p')) {
      currentPid = Number(line.slice(1).trim());
    } else if (line.startsWith('n') && currentPid > 0) {
      const lm = line.slice(1).trim().match(/\/thread-writer-locks\/([0-9a-f-]{8,})\.lock$/i);
      if (lm) {
        lockedTids.add(lm[1]);
        if (activeParentPids.has(currentPid)) {
          taskChildTids.add(lm[1]);
        }
      }
    }
  }
  return { lockedTids, taskChildTids };
}

export interface CodexRolloutTail {
  lastReply: string | null;
  lastReplyRaw: string | null;
  lastUser: string | null;
  lastTool: string | null;
  lastToolMs: number | null;
  turnOpen: boolean | null;
  pendingQuestion: CodexPendingQuestion | null;
  pendingItems: CodexPendingQuestionItem[];
  answeredKeys: Set<string>;
  answeredTitles: Set<string>;
}

export function parseCodexRolloutTail(lines: string[]): CodexRolloutTail {
  let lastReply: string | null = null;
  let lastReplyRaw: string | null = null;
  let lastUser: string | null = null;
  let lastTool: string | null = null;
  let lastToolMs: number | null = null;
  let turnOpen: boolean | null = null;
  const syncPending = new Map<string, CodexPendingQuestionItem[]>();
  const asyncPending = new Map<string, CodexPendingQuestionItem>();
  const allAnsweredKeys = new Set<string>();
  const allAnsweredTitles = new Set<string>();

  const handleReplyText = (txt: string) => {
    if (!txt.includes('send_user_message_question_reply')) return;
    const { answeredKeys, answeredTitles } = extractCodexQuestionReplies(txt);
    for (const k of answeredKeys) allAnsweredKeys.add(k);
    for (const t of answeredTitles) allAnsweredTitles.add(t);
    applyCodexQuestionReplies(asyncPending, answeredKeys, answeredTitles);
  };

  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line) as {
        timestamp?: string;
        type?: string;
        payload?: {
          type?: string;
          role?: string;
          name?: string;
          call_id?: string;
          arguments?: string | Record<string, unknown>;
          input?: string | Record<string, unknown>;
          message?: string;
          last_agent_message?: string;
          content?: Array<{ text?: string }>;
          item?: {
            type?: string;
            id?: string;
            delivery?: string;
            questions?: unknown;
            content?: Array<{ text?: string }>;
          };
        };
      };
      const ot = obj.type;
      const p = obj.payload;
      if (!p || typeof p !== 'object') continue;
      const pt = p.type;
      if (ot === 'event_msg') {
        if (pt === 'task_started' || pt === 'turn_started') {
          turnOpen = true;
          syncPending.clear();
          asyncPending.clear();
        } else if (pt === 'task_complete' || pt === 'turn_complete' || pt === 'turn_aborted') {
          turnOpen = false;
          syncPending.clear();
          asyncPending.clear();
          if (typeof p.last_agent_message === 'string' && p.last_agent_message.trim()) {
            lastReplyRaw = p.last_agent_message.trim();
            lastReply = cleanCodexSnippet(p.last_agent_message, 240);
          }
        } else if (pt === 'agent_message' && typeof p.message === 'string' && p.message.trim()) {
          lastReplyRaw = p.message.trim();
          lastReply = cleanCodexSnippet(p.message, 240);
        } else if (
          pt === 'user_message' &&
          typeof p.message === 'string' &&
          p.message.trim() &&
          !INJECTED_CODEX_USER_RE.test(p.message)
        ) {
          handleReplyText(p.message);
          const cleaned = cleanCodexSnippet(p.message, 220);
          if (cleaned) lastUser = cleaned;
        } else if (pt === 'item_completed' && p.item && typeof p.item === 'object') {
          const it = p.item;
          const itTxt = Array.isArray(it.content)
            ? it.content
                .map((c) => (typeof c?.text === 'string' ? c.text : ''))
                .filter((t) => t.trim().length > 0)
                .join('\n')
                .trim()
            : '';
          if (it.type === 'AgentMessage' && Array.isArray(it.questions) && it.questions.length > 0) {
            const cid = String(it.id || '');
            for (const q of extractCodexQuestionItems(it.questions, cid, it.delivery !== 'sync', itTxt)) {
              if (!allAnsweredKeys.has(q.key) && !allAnsweredTitles.has(q.normTitle)) {
                asyncPending.set(q.key, q);
              }
            }
          } else if (it.type === 'UserMessage' && itTxt) {
            handleReplyText(itTxt);
          }
        }
      } else if (ot === 'response_item') {
        if (pt === 'message' && Array.isArray(p.content)) {
          const rawTxt = p.content
            .map((c) => (typeof c?.text === 'string' ? c.text : ''))
            .filter((t) => t.trim().length > 0)
            .join('\n')
            .trim();
          if (!rawTxt) continue;
          if (p.role === 'assistant') {
            lastReplyRaw = rawTxt;
            lastReply = cleanCodexSnippet(rawTxt, 240);
          } else if (p.role === 'user' && !INJECTED_CODEX_USER_RE.test(rawTxt)) {
            handleReplyText(rawTxt);
            const cleaned = cleanCodexSnippet(rawTxt, 220);
            if (cleaned) lastUser = cleaned;
          }
        } else if ((pt === 'custom_tool_call' || pt === 'function_call') && p.name) {
          const toolName = String(p.name).trim();
          lastTool = toolName;
          const parsedTs = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
          lastToolMs = Number.isNaN(parsedTs) ? null : parsedTs;
          const callId = typeof p.call_id === 'string' ? p.call_id : '';
          if (toolName === 'request_user_input_async' || CODEX_SYNC_QUESTION_TOOLS.has(toolName)) {
            let parsedArgs: Record<string, unknown> | null = null;
            const rawArg = p.arguments ?? p.input;
            if (typeof rawArg === 'string' && rawArg.trim().startsWith('{')) {
              try {
                parsedArgs = JSON.parse(rawArg) as Record<string, unknown>;
              } catch {
                parsedArgs = null;
              }
            } else if (rawArg && typeof rawArg === 'object') {
              parsedArgs = rawArg as Record<string, unknown>;
            }
            const fallback =
              typeof parsedArgs?.reason === 'string'
                ? parsedArgs.reason
                : typeof parsedArgs?.message === 'string'
                  ? parsedArgs.message
                  : typeof parsedArgs?.question === 'string'
                    ? parsedArgs.question
                    : `等待用户确认 (${toolName})`;
            const isAsync = toolName === 'request_user_input_async';
            const qItems = extractCodexQuestionItems(
              parsedArgs?.questions,
              callId || `${toolName}_${parsedTs || 0}`,
              isAsync,
              fallback
            );
            if (isAsync) {
              for (const q of qItems) {
                if (!allAnsweredKeys.has(q.key) && !allAnsweredTitles.has(q.normTitle)) {
                  asyncPending.set(q.key, q);
                }
              }
            } else if (callId) {
              syncPending.set(callId, qItems);
            }
          }
        } else if (
          (pt === 'function_call_output' || pt === 'custom_tool_call_output') &&
          typeof p.call_id === 'string' &&
          p.call_id
        ) {
          syncPending.delete(p.call_id);
        }
      }
    } catch {
      // ignore malformed lines
    }
  }

  const combinedItems: CodexPendingQuestionItem[] = [
    ...Array.from(asyncPending.values()),
    ...Array.from(syncPending.values()).flat(),
  ];
  return {
    lastReply,
    lastReplyRaw,
    lastUser,
    lastTool,
    lastToolMs,
    turnOpen,
    pendingQuestion: summarizePendingQuestions(combinedItems),
    pendingItems: combinedItems,
    answeredKeys: allAnsweredKeys,
    answeredTitles: allAnsweredTitles,
  };
}

export function classifyCodexSessionStatus(params: {
  ageMin: number;
  stalledMin: number;
  turnStatus: string | null;
  turnCompletedMs: number | null;
  rolloutMtimeMs: number;
  rolloutTurnOpen: boolean | null;
  isLocked: boolean;
  hasLiveTaskChild: boolean;
  hasPendingQuestion?: boolean;
  lastReplyRaw?: string | null;
}): SessionStatus {
  const {
    ageMin,
    stalledMin,
    turnStatus,
    turnCompletedMs,
    rolloutMtimeMs,
    rolloutTurnOpen,
    isLocked,
    hasLiveTaskChild,
    hasPendingQuestion = false,
    lastReplyRaw = null,
  } = params;
  const activeWin = Math.max(stalledMin, 15);
  if (turnStatus === 'inProgress' && turnCompletedMs === null && (isLocked || ageMin <= activeWin)) {
    if (hasPendingQuestion && ageMin <= 720) return 'waiting_input';
    if (ageMin <= activeWin || (isLocked && hasLiveTaskChild)) return 'running';
    if (ageMin <= 120) return 'stalled';
    return 'idle';
  }
  if (turnStatus === 'failed' && ageMin <= 180) {
    return 'errored';
  }
  if (turnStatus === 'completed' || turnStatus === 'interrupted') {
    if (
      turnCompletedMs !== null &&
      rolloutMtimeMs > turnCompletedMs + 3000 &&
      ageMin <= 1.5 &&
      rolloutTurnOpen === true
    ) {
      return hasPendingQuestion ? 'waiting_input' : 'running';
    }
    if (
      turnStatus === 'completed' &&
      ageMin <= 360 &&
      lastReplyRaw &&
      isReplyAskingForInput(lastReplyRaw)
    ) {
      return 'waiting_input';
    }
    return ageMin <= 1440 ? 'completed' : 'idle';
  }
  if (rolloutTurnOpen === true && hasPendingQuestion && (isLocked || ageMin <= 180) && ageMin <= 720) {
    return 'waiting_input';
  }
  if (rolloutTurnOpen === true && (isLocked || ageMin <= 10) && ageMin <= activeWin) {
    return 'running';
  }
  if (rolloutTurnOpen === false) {
    if (ageMin <= 360 && lastReplyRaw && isReplyAskingForInput(lastReplyRaw)) {
      return 'waiting_input';
    }
    return ageMin <= 1440 ? 'completed' : 'idle';
  }
  if (hasPendingQuestion && (isLocked || ageMin <= 60)) return 'waiting_input';
  if (ageMin <= 3) return 'running';
  if (ageMin <= 360 && lastReplyRaw && isReplyAskingForInput(lastReplyRaw)) return 'waiting_input';
  return ageMin <= 1440 ? 'completed' : 'idle';
}

function findLatestNumericSqlite(dir: string, prefix: string): string | null {
  if (!fs.existsSync(dir)) return null;
  try {
    const re = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`);
    const matches = fs
      .readdirSync(dir)
      .map((name) => {
        const m = name.match(re);
        return m ? { name, num: Number(m[1]) } : null;
      })
      .filter((x): x is { name: string; num: number } => x !== null)
      .sort((a, b) => b.num - a.num);
    return matches.length > 0 ? path.join(dir, matches[0].name) : null;
  } catch {
    return null;
  }
}

const CLAUDE_LOCAL_META_PREFIX_RE =
  /^(?:<command-name>|<local-command-|<system-reminder>|This session is being continued from a previous conversation)/i;

function readFileHeadLines(filePath: string, maxLines = 24, maxBytes = 32_768): string[] {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
      if (bytesRead <= 0) return [];
      const text = buf.subarray(0, bytesRead).toString('utf8');
      const lines = text.split('\n');
      if (bytesRead === maxBytes && lines.length > 1) {
        lines.pop();
      }
      return lines.slice(0, maxLines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

export interface ClaudeTranscriptInsight {
  title: string | null;
  cwd: string | null;
  gitBranch: string | null;
  model: string | null;
  apiProvider: string | null;
  lastReply: string | null;
  lastReplyRaw: string | null;
  lastRole: 'user' | 'assistant' | null;
  activeTools: string[];
  askedQuestionTool: boolean;
  pendingQuestion: string | null;
  pendingQuestionId: string | null;
  endedFinal: boolean;
  thinkingActive: boolean;
  waitingForApi: boolean;
  lastMsgMs: number | null;
  lastUserMs: number | null;
  tokensUsed: number;
  steps: number;
}

const claudeInsightCache = new Map<
  string,
  { mtimeMs: number; size: number; insight: ClaudeTranscriptInsight }
>();

function extractClaudeMessageParts(msg: Record<string, unknown> | null | undefined): {
  text: string;
  tools: Array<{ id: string; name: string; input?: Record<string, unknown> }>;
  hasToolResult: boolean;
  hasThinking: boolean;
} {
  const content = msg?.content;
  const texts: string[] = [];
  const tools: Array<{ id: string; name: string; input?: Record<string, unknown> }> = [];
  let hasToolResult = false;
  let hasThinking = false;
  if (typeof content === 'string') {
    if (content.trim()) texts.push(content);
  } else if (Array.isArray(content)) {
    for (const blk of content) {
      if (!blk || typeof blk !== 'object') continue;
      const b = blk as Record<string, unknown>;
      const bt = b.type;
      if (bt === 'text' && typeof b.text === 'string' && b.text.trim()) {
        texts.push(b.text);
      } else if (bt === 'tool_use' && typeof b.name === 'string' && b.name) {
        tools.push({
          id: typeof b.id === 'string' ? b.id : '',
          name: b.name,
          input: b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : undefined,
        });
      } else if (bt === 'tool_result') {
        hasToolResult = true;
      } else if (bt === 'thinking') {
        hasThinking = true;
      }
    }
  }
  return { text: texts.join('\n').trim(), tools, hasToolResult, hasThinking };
}

function extractClaudePendingQuestion(
  tool: { name: string; input?: Record<string, unknown> }
): string | null {
  const inp = tool.input;
  if (!inp) return tool.name === 'ExitPlanMode' ? '计划已就绪，等待你确认执行' : null;
  if (Array.isArray(inp.questions) && inp.questions.length > 0) {
    const qs = inp.questions
      .map((q) => (q && typeof q === 'object' ? String((q as Record<string, unknown>).question ?? '') : ''))
      .filter(Boolean);
    if (qs.length > 0) return cleanSnippet(qs.join(' / '), 260);
  }
  if (typeof inp.question === 'string' && inp.question.trim()) {
    return cleanSnippet(inp.question, 260);
  }
  if (typeof inp.plan === 'string' && inp.plan.trim()) {
    return cleanSnippet(inp.plan, 260);
  }
  return tool.name === 'ExitPlanMode' ? '计划已就绪，等待你确认执行' : null;
}

export function inspectClaudeTranscript(filePath: string): ClaudeTranscriptInsight | null {
  if (!fs.existsSync(filePath)) return null;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  const cached = claudeInsightCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.insight;
  }

  const head = readFileHeadLines(filePath, 28, 32_768);
  const tail = readLogTail(filePath, 200, 262_144);

  let customTitle: string | null = null;
  let agentName: string | null = null;
  let aiTitle: string | null = null;
  let summaryTitle: string | null = null;
  let firstUserTitle: string | null = null;
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let model: string | null = null;
  let apiProvider: string | null = null;
  let lastReply: string | null = null;
  let lastReplyRaw: string | null = null;
  let lastRole: 'user' | 'assistant' | null = null;
  let activeTools: string[] = [];
  let askedQuestionTool = false;
  let pendingQuestion: string | null = null;
  let pendingQuestionId: string | null = null;
  let endedFinal = false;
  let thinkingActive = false;
  let waitingForApi = false;
  let lastMsgMs: number | null = null;
  let lastUserMs: number | null = null;
  let tokensUsed = 0;
  let steps = 0;
  const seenMsgIds = new Set<string>();

  const captureMeta = (o: Record<string, unknown>) => {
    if (typeof o.cwd === 'string' && o.cwd) cwd = normalizeWorkspaceUri(o.cwd);
    if (typeof o.gitBranch === 'string' && o.gitBranch) gitBranch = o.gitBranch;
    const ot = o.type;
    if (ot === 'custom-title' && typeof o.customTitle === 'string' && o.customTitle.trim()) {
      customTitle = cleanSnippet(o.customTitle, 110);
    } else if (ot === 'agent-name' && typeof o.agentName === 'string' && o.agentName.trim()) {
      agentName = cleanSnippet(o.agentName, 110);
    } else if (ot === 'ai-title' && typeof o.aiTitle === 'string' && o.aiTitle.trim()) {
      aiTitle = cleanSnippet(o.aiTitle, 110);
    } else if (ot === 'summary' && typeof o.summary === 'string' && o.summary.trim()) {
      summaryTitle = cleanSnippet(o.summary, 110);
    } else if (ot === 'api-request-route' && typeof o.provider === 'string' && o.provider.trim()) {
      apiProvider = o.provider.trim();
    }
  };

  for (const line of head) {
    if (!line.startsWith('{')) continue;
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      captureMeta(o);
      if (o.type === 'user' && !firstUserTitle && !o.isMeta && !o.isSidechain) {
        const { text } = extractClaudeMessageParts(o.message as Record<string, unknown> | undefined);
        if (text && !CLAUDE_LOCAL_META_PREFIX_RE.test(text.trimStart())) {
          const cleaned = cleanSnippet(text, 110)
            .replace(/^\[本条是话题内的回复[^\]]*\]\s*/, '')
            .trim();
          if (cleaned && !cleaned.startsWith('tool_result')) {
            firstUserTitle = cleaned;
          }
        }
      }
    } catch {
      // ignore malformed head line
    }
  }

  for (const line of tail) {
    if (!line.startsWith('{')) continue;
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      captureMeta(o);
      const ot = o.type;
      const rawTs = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN;
      const msgMs = Number.isNaN(rawTs) ? null : rawTs;

      if (ot === 'user') {
        if (o.isMeta || o.isSidechain) continue;
        const { text, hasToolResult } = extractClaudeMessageParts(
          o.message as Record<string, unknown> | undefined
        );
        if (!hasToolResult && (!text || CLAUDE_LOCAL_META_PREFIX_RE.test(text.trimStart()))) {
          continue;
        }
        if (!firstUserTitle && !hasToolResult && text) {
          const cleaned = cleanSnippet(text, 110)
            .replace(/^\[本条是话题内的回复[^\]]*\]\s*/, '')
            .trim();
          if (cleaned) firstUserTitle = cleaned;
        }
        steps += 1;
        lastRole = 'user';
        endedFinal = false;
        thinkingActive = false;
        waitingForApi = false;
        if (hasToolResult) {
          askedQuestionTool = false;
          pendingQuestion = null;
          pendingQuestionId = null;
        }
        if (msgMs !== null) {
          lastMsgMs = lastMsgMs === null ? msgMs : Math.max(lastMsgMs, msgMs);
          if (!hasToolResult) {
            lastUserMs = lastUserMs === null ? msgMs : Math.max(lastUserMs, msgMs);
          }
        }
      } else if (ot === 'api-request') {
        if (!endedFinal) {
          waitingForApi = true;
          if (msgMs !== null) {
            lastMsgMs = lastMsgMs === null ? msgMs : Math.max(lastMsgMs, msgMs);
          }
        }
      } else if (ot === 'assistant') {
        if (o.isSidechain) continue;
        steps += 1;
        lastRole = 'assistant';
        const msg = (o.message && typeof o.message === 'object'
          ? o.message
          : {}) as Record<string, unknown>;
        const stopReason = typeof msg.stop_reason === 'string' ? msg.stop_reason.trim() : '';
        if (typeof msg.model === 'string' && msg.model && (msg.model !== '<synthetic>' || !model)) {
          model = msg.model;
        }
        const msgId = typeof msg.id === 'string' && msg.id ? msg.id : '';
        const u = (msg.usage && typeof msg.usage === 'object'
          ? msg.usage
          : null) as Record<string, unknown> | null;
        if (u && (!msgId || !seenMsgIds.has(msgId))) {
          if (msgId) seenMsgIds.add(msgId);
          tokensUsed +=
            (Number(u.input_tokens ?? 0) || 0) +
            (Number(u.output_tokens ?? 0) || 0) +
            (Number(u.cache_read_input_tokens ?? 0) || 0) +
            (Number(u.cache_creation_input_tokens ?? 0) || 0);
        }
        const { text, tools, hasThinking } = extractClaudeMessageParts(msg);
        if (msgMs !== null) {
          lastMsgMs = lastMsgMs === null ? msgMs : Math.max(lastMsgMs, msgMs);
        }
        if (text && text !== 'BOTMUX_NOTHING_TO_SEND' && text !== 'NO_REPLY') {
          lastReplyRaw = text;
          lastReply = cleanSnippet(text, 280);
        }
        if (tools.length > 0) {
          activeTools = tools.map((t) => t.name);
          const qTool = tools.find((t) => t.name === 'AskUserQuestion' || t.name === 'ExitPlanMode');
          askedQuestionTool = Boolean(qTool);
          if (qTool) {
            pendingQuestion = extractClaudePendingQuestion(qTool);
            pendingQuestionId = qTool.id || `${qTool.name}:${msgMs ?? stat.mtimeMs}`;
          } else {
            pendingQuestion = null;
            pendingQuestionId = null;
          }
          endedFinal = false;
          thinkingActive = false;
          waitingForApi = false;
        } else if (stopReason === 'tool_use' || (hasThinking && !text && !stopReason)) {
          // Claude Code v2.1 often writes the thinking block as its own assistant entry right before tool_use
          endedFinal = false;
          thinkingActive = true;
          waitingForApi = false;
        } else {
          activeTools = [];
          askedQuestionTool = false;
          pendingQuestion = null;
          pendingQuestionId = null;
          waitingForApi = false;
          if (text || ['end_turn', 'stop_sequence', 'max_tokens'].includes(stopReason)) {
            endedFinal = true;
            thinkingActive = false;
          } else {
            endedFinal = false;
            thinkingActive = true;
          }
        }
      } else if (ot === 'system' && o.subtype === 'turn_duration') {
        endedFinal = true;
        activeTools = [];
        askedQuestionTool = false;
        pendingQuestion = null;
        pendingQuestionId = null;
        thinkingActive = false;
        waitingForApi = false;
        if (msgMs !== null) {
          lastMsgMs = lastMsgMs === null ? msgMs : Math.max(lastMsgMs, msgMs);
        }
      } else if (ot === 'progress') {
        if (!endedFinal && (activeTools.length > 0 || waitingForApi) && msgMs !== null) {
          lastMsgMs = lastMsgMs === null ? msgMs : Math.max(lastMsgMs, msgMs);
        }
      }
    } catch {
      // ignore malformed tail line
    }
  }

  const insight: ClaudeTranscriptInsight = {
    title: customTitle || agentName || aiTitle || summaryTitle || firstUserTitle,
    cwd,
    gitBranch,
    model,
    apiProvider,
    lastReply,
    lastReplyRaw,
    lastRole,
    activeTools,
    askedQuestionTool,
    pendingQuestion,
    pendingQuestionId,
    endedFinal,
    thinkingActive,
    waitingForApi,
    lastMsgMs,
    lastUserMs,
    tokensUsed,
    steps,
  };
  if (claudeInsightCache.size > 200) {
    claudeInsightCache.clear();
  }
  claudeInsightCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    insight,
  });
  return insight;
}

const CLAUDE_HELPER_CHILD_RE =
  /orca_entry\.py|claude-agent-view|mcp(?:[-_ ]?server|\s+serve|\b)|-mcp\b|mcp\.m?js\b|statusline|context-mode.*server\.m?js/i;

export function findClaudeLiveTaskChildSessionIds(psOutput: string, sessionsDir: string): Set<string> {
  const result = new Set<string>();
  if (!psOutput || !fs.existsSync(sessionsDir)) return result;

  const pidToSid = new Map<number, string>();
  try {
    for (const fn of fs.readdirSync(sessionsDir)) {
      if (!fn.endsWith('.json')) continue;
      try {
        const obj = JSON.parse(fs.readFileSync(path.join(sessionsDir, fn), 'utf8')) as {
          pid?: number;
          sessionId?: string;
        };
        if (typeof obj.pid === 'number' && typeof obj.sessionId === 'string' && obj.sessionId) {
          pidToSid.set(obj.pid, obj.sessionId);
        }
      } catch {
        // ignore
      }
    }
  } catch {
    return result;
  }
  if (pidToSid.size === 0) return result;

  type SimplePsRow = { pid: number; ppid: number; tty: string; stat: string; args: string };
  const childrenByPpid = new Map<number, SimplePsRow[]>();
  const procsByPid = new Map<number, SimplePsRow>();
  for (const line of psOutput.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const row: SimplePsRow = {
      pid: Number(m[1]),
      ppid: Number(m[2]),
      tty: m[3],
      stat: m[4],
      args: m[5].trim(),
    };
    procsByPid.set(row.pid, row);
    const list = childrenByPpid.get(row.ppid);
    if (list) list.push(row);
    else childrenByPpid.set(row.ppid, [row]);
  }

  for (const [pid, sid] of pidToSid) {
    const parent = procsByPid.get(pid);
    if (!parent) continue;
    const kids = childrenByPpid.get(pid) ?? [];
    const hasTaskChild = kids.some(
      (c) =>
        !/^[ZT]/i.test(c.stat) &&
        !CLAUDE_HELPER_CHILD_RE.test(c.args) &&
        isActiveAgyTaskChild(parent, c)
    );
    if (hasTaskChild) result.add(sid);
  }
  return result;
}

export class SessionService {
  private lastRefreshMs = 0;
  private lastFingerprint = '';
  private cachedLiveProcCommands: string[] = [];
  private cachedLiveTaskChildCids = new Set<string>();
  private cachedCodexLockedTids = new Set<string>();
  private cachedCodexTaskChildTids = new Set<string>();
  private cachedClaudeTaskChildSids = new Set<string>();

  constructor(
    private readonly appDb: AppDatabase,
    private readonly homeDir = os.homedir()
  ) {}

  getLastRefreshMs(): number {
    return this.lastRefreshMs;
  }

  /**
   * Persist sessions collected from a remote host without touching local sessions.
   */
  upsertRemoteSessions(hostId: string, hostLabel: string, sessions: AgentSession[]): boolean {
    const linkedRows = this.appDb.db
      .prepare('SELECT id, linked_session_id FROM tasks WHERE linked_session_id IS NOT NULL')
      .all() as Array<{ id: string; linked_session_id: string }>;
    const taskBySession = new Map(linkedRows.map((r) => [r.linked_session_id, r.id]));

    const now = new Date().toISOString();
    const stmt = this.appDb.db.prepare(`
      INSERT INTO sessions (
        id, runtime, external_id, title, preview, workspace_path, status, model,
        git_branch, step_count, tokens_used, last_activity_at, last_user_input_at,
        linked_task_id, source_meta_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        preview = excluded.preview,
        workspace_path = excluded.workspace_path,
        status = excluded.status,
        model = excluded.model,
        git_branch = excluded.git_branch,
        step_count = excluded.step_count,
        tokens_used = excluded.tokens_used,
        last_activity_at = excluded.last_activity_at,
        last_user_input_at = excluded.last_user_input_at,
        linked_task_id = COALESCE(excluded.linked_task_id, sessions.linked_task_id),
        source_meta_json = excluded.source_meta_json,
        updated_at = excluded.updated_at
    `);

    const prefix = `remote:${hostId}:`;
    const collectedIds = new Set<string>();
    for (const s of sessions) {
      const id = s.id.startsWith(prefix) ? s.id : `${prefix}${s.runtime}:${s.externalId}`;
      collectedIds.add(id);
      const linkedTaskId = taskBySession.get(id) ?? s.linkedTaskId ?? null;
      const meta: Record<string, unknown> = {
        ...s.sourceMeta,
        hostId,
        hostLabel,
        isRemote: true,
      };
      stmt.run(
        id,
        s.runtime,
        s.externalId,
        s.title,
        s.preview,
        s.workspacePath,
        s.status,
        s.model,
        s.gitBranch,
        s.stepCount,
        s.tokensUsed,
        s.lastActivityAt,
        s.lastUserInputAt,
        linkedTaskId,
        JSON.stringify(meta),
        now
      );
    }

    const activeForHost = this.appDb.db
      .prepare(
        "SELECT id FROM sessions WHERE id LIKE ? AND status IN ('running', 'stalled', 'waiting_input')"
      )
      .all(`${prefix}%`) as Array<{ id: string }>;
    const demoteStmt = this.appDb.db.prepare(
      "UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?"
    );
    for (const row of activeForHost) {
      if (!collectedIds.has(row.id)) {
        demoteStmt.run(now, row.id);
      }
    }

    const fp = this.computeFingerprint(this.list({ limit: 240 }));
    const changed = fp !== this.lastFingerprint;
    this.lastFingerprint = fp;
    return changed;
  }

  demoteRemoteHostSessions(hostId: string): void {
    const now = new Date().toISOString();
    this.appDb.db
      .prepare(
        "UPDATE sessions SET status = 'idle', updated_at = ? WHERE id LIKE ? AND status IN ('running', 'stalled')"
      )
      .run(now, `remote:${hostId}:%`);
  }

  removeRemoteHostSessions(hostId: string): void {
    this.appDb.db.prepare('DELETE FROM sessions WHERE id LIKE ?').run(`remote:${hostId}:%`);
  }

  private computeFingerprint(sessions: AgentSession[]): string {
    return sessions
      .filter((s) => s.status !== 'idle')
      .map((s) => `${s.id}|${s.status}|${s.lastActivityAt}|${s.preview.slice(0, 40)}`)
      .sort()
      .join('\n');
  }

  private persistCollected(collected: AgentSession[], demoteRuntimes?: RuntimeKind[]): boolean {
    const linkedRows = this.appDb.db
      .prepare('SELECT id, linked_session_id FROM tasks WHERE linked_session_id IS NOT NULL')
      .all() as Array<{ id: string; linked_session_id: string }>;
    const taskBySession = new Map(linkedRows.map((r) => [r.linked_session_id, r.id]));

    const now = new Date().toISOString();
    const stmt = this.appDb.db.prepare(`
      INSERT INTO sessions (
        id, runtime, external_id, title, preview, workspace_path, status, model,
        git_branch, step_count, tokens_used, last_activity_at, last_user_input_at,
        linked_task_id, source_meta_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        preview = excluded.preview,
        workspace_path = excluded.workspace_path,
        status = excluded.status,
        model = excluded.model,
        git_branch = excluded.git_branch,
        step_count = excluded.step_count,
        tokens_used = excluded.tokens_used,
        last_activity_at = excluded.last_activity_at,
        last_user_input_at = excluded.last_user_input_at,
        linked_task_id = COALESCE(excluded.linked_task_id, sessions.linked_task_id),
        source_meta_json = excluded.source_meta_json,
        updated_at = excluded.updated_at
    `);

    const collectedIds = new Set<string>();
    for (const s of collected) {
      collectedIds.add(s.id);
      const linkedTaskId = taskBySession.get(s.id) ?? s.linkedTaskId ?? null;
      s.linkedTaskId = linkedTaskId;
      stmt.run(
        s.id,
        s.runtime,
        s.externalId,
        s.title,
        s.preview,
        s.workspacePath,
        s.status,
        s.model,
        s.gitBranch,
        s.stepCount,
        s.tokensUsed,
        s.lastActivityAt,
        s.lastUserInputAt,
        linkedTaskId,
        JSON.stringify(s.sourceMeta),
        now
      );
    }

    // Demote stale LOCAL DB rows no longer freshly collected so ghost "running" counts never linger
    // (remote:* rows are owned by RemoteHostService and must NEVER be demoted by local scans)
    const activeInDb = this.appDb.db
      .prepare(
        "SELECT id, runtime FROM sessions WHERE id NOT LIKE 'remote:%' AND status IN ('running', 'stalled', 'waiting_input')"
      )
      .all() as Array<{ id: string; runtime: RuntimeKind }>;
    const demoteStmt = this.appDb.db.prepare(
      "UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?"
    );
    const scope = demoteRuntimes ? new Set(demoteRuntimes) : null;
    for (const row of activeInDb) {
      if (scope && !scope.has(row.runtime)) continue;
      if (!collectedIds.has(row.id)) {
        demoteStmt.run(now, row.id);
      }
    }

    // If running fast scan without botmux CLI, expire stale local botmux 'running' rows (>1 min quiet)
    if (scope && !scope.has('botmux')) {
      const cutoffIso = new Date(Date.now() - 60_000).toISOString();
      this.appDb.db
        .prepare(
          "UPDATE sessions SET status = 'completed', updated_at = ? WHERE id NOT LIKE 'remote:%' AND runtime = 'botmux' AND status = 'running' AND last_activity_at < ?"
        )
        .run(now, cutoffIso);
    }

    this.lastRefreshMs = Date.now();
    const fp = this.computeFingerprint(this.list({ limit: 240 }));
    const changed = fp !== this.lastFingerprint;
    this.lastFingerprint = fp;
    return changed;
  }

  /**
   * Lightweight, zero-subprocess session refresh (~5-20ms).
   * Reads only local read-only SQLite DBs & mtime-cached AGY transcripts.
   */
  refreshFast(): { sessions: AgentSession[]; changed: boolean; durationMs: number } {
    const startMs = Date.now();
    const settings = this.appDb.getSettings();
    const stalledMin = Math.max(settings.stalledSessionThresholdMin, 10);
    const collected: AgentSession[] = [
      ...this.collectAgySessions(stalledMin),
      ...this.collectCodexSessions(stalledMin),
      ...this.collectClaudeSessions(),
      ...this.collectOrcaWorkspaces(),
    ];
    const changed = this.persistCollected(collected, ['agy', 'codex', 'claude', 'orca']);
    return {
      sessions: this.list(),
      changed,
      durationMs: Date.now() - startMs,
    };
  }

  async refreshAll(): Promise<AgentSession[]> {
    const settings = this.appDb.getSettings();
    const stalledMin = Math.max(settings.stalledSessionThresholdMin, 10);
    const presenceDir = path.join(this.homeDir, '.gemini', 'antigravity-cli', 'presence');
    const codexLockDir = path.join(this.homeDir, '.codex', 'thread-writer-locks');
    let lockFiles: string[] = [];
    for (const dir of [presenceDir, codexLockDir]) {
      try {
        if (fs.existsSync(dir)) {
          const found = fs
            .readdirSync(dir)
            .filter((f) => f.endsWith('.lock') && !f.startsWith('.'))
            .slice(0, 150)
            .map((f) => path.join(dir, f));
          lockFiles = lockFiles.concat(found);
        }
      } catch {
        // ignore
      }
    }
    if (process.platform === 'win32') {
      const [botmuxSessions, procs] = await Promise.all([
        this.collectBotmuxSessions(),
        listProcesses(),
      ]);
      this.cachedLiveProcCommands = procs
        .map((p) => p.command)
        .filter((cmd) => cmd.replace(/\\/g, '/').toLowerCase().includes('/antigravity-cli/brain/'));
      this.cachedLiveTaskChildCids = new Set<string>();
      this.cachedCodexLockedTids = new Set<string>();
      this.cachedCodexTaskChildTids = new Set<string>();
      this.cachedClaudeTaskChildSids = new Set<string>();
      const collected: AgentSession[] = [
        ...this.collectAgySessions(stalledMin),
        ...this.collectCodexSessions(stalledMin),
        ...this.collectClaudeSessions(),
        ...botmuxSessions,
        ...this.collectOrcaWorkspaces(),
      ];
      this.persistCollected(collected);
      return this.list();
    }

    const [botmuxSessions, psRes, lsofRes] = await Promise.all([
      this.collectBotmuxSessions(),
      runExecFile('ps', ['-eo', 'pid,ppid,tty,stat,command'], { timeoutMs: 2500 }),
      lockFiles.length > 0
        ? runExecFile('lsof', ['-F', 'pn', '--', ...lockFiles], { timeoutMs: 2500 })
        : Promise.resolve({ ok: true, stdout: '', stderr: '', code: 0 }),
    ]);
    if (psRes.ok && psRes.stdout) {
      this.cachedLiveProcCommands = psRes.stdout
        .split('\n')
        .filter((l) => l.includes('/antigravity-cli/brain/'));
      this.cachedLiveTaskChildCids = lsofRes.stdout
        ? findAgyCidsWithTaskChildren(psRes.stdout, lsofRes.stdout)
        : new Set<string>();
      const codexLocks = lsofRes.stdout
        ? findCodexLockStates(psRes.stdout, lsofRes.stdout)
        : { lockedTids: new Set<string>(), taskChildTids: new Set<string>() };
      this.cachedCodexLockedTids = codexLocks.lockedTids;
      this.cachedCodexTaskChildTids = codexLocks.taskChildTids;
      this.cachedClaudeTaskChildSids = findClaudeLiveTaskChildSessionIds(
        psRes.stdout,
        path.join(this.homeDir, '.claude', 'sessions')
      );
    }
    const collected: AgentSession[] = [
      ...this.collectAgySessions(stalledMin),
      ...this.collectCodexSessions(stalledMin),
      ...this.collectClaudeSessions(),
      ...botmuxSessions,
      ...this.collectOrcaWorkspaces(),
    ];
    this.persistCollected(collected);
    return this.list();
  }

  private collectAgySessions(stalledMin: number): AgentSession[] {
    const dbPath = path.join(this.homeDir, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
    const ro = openReadOnlySqlite(dbPath);
    if (!ro) return [];
    const results: AgentSession[] = [];
    const nowMs = Date.now();
    try {
      const rows = ro
        .prepare(
          `SELECT conversation_id, title, preview, step_count, last_modified_time,
                  workspace_uris, status, source, project_id, agent_name,
                  not_fully_idle, killed, last_user_input_time
           FROM conversation_summaries
           ORDER BY last_modified_time DESC
           LIMIT 240`
        )
        .all() as Array<Record<string, unknown>>;

      const parentByChild = new Map<string, string>();
      try {
        const pRows = ro
          .prepare('SELECT conversation_id, parent_id FROM conversation_parents')
          .all() as Array<{ conversation_id: string; parent_id: string }>;
        for (const pr of pRows) {
          parentByChild.set(String(pr.conversation_id), String(pr.parent_id));
        }
      } catch {
        // table may not exist on older AGY versions
      }

      for (const r of rows) {
        const extId = String(r.conversation_id);
        const dbLastMs = r.last_modified_time ? Date.parse(String(r.last_modified_time)) : nowMs;
        const safeDbLastMs = Number.isNaN(dbLastMs) ? nowMs : dbLastMs;
        const lastUserInputAt = r.last_user_input_time
          ? new Date(String(r.last_user_input_time)).toISOString()
          : null;
        const killed = Number(r.killed ?? 0) === 1;
        const rawStatus = String(r.status ?? '').toUpperCase();
        const notFullyIdle = Number(r.not_fully_idle ?? 0) === 1 && !killed;
        const isExplicitRunning =
          !killed && (rawStatus.includes('RUNNING') || notFullyIdle);
        const isExplicitWaiting = !killed && rawStatus.includes('WAIT');

        const transcriptPath = path.join(
          this.homeDir,
          '.gemini',
          'antigravity-cli',
          'brain',
          extId,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        );

        // Always stat transcript.jsonl first (fast!) so stale DB mtime never hides live running runs
        let transcriptStatMs = 0;
        try {
          if (fs.existsSync(transcriptPath)) {
            transcriptStatMs = fs.statSync(transcriptPath).mtimeMs;
          }
        } catch {
          // ignore
        }
        const preEffectiveMs = Math.max(safeDbLastMs, transcriptStatMs);
        const roughAgeHours = (nowMs - preEffectiveMs) / 3600_000;
        const insight =
          roughAgeHours <= 36 || isExplicitRunning || isExplicitWaiting
            ? inspectAgyTranscript(transcriptPath)
            : null;

        const dbAuthoritativeIdle =
          rawStatus.includes('IDLE') &&
          !notFullyIdle &&
          !killed &&
          safeDbLastMs > 0 &&
          (transcriptStatMs === 0 || safeDbLastMs >= transcriptStatMs - 5_000);

        const bgCheck =
          !killed && (roughAgeHours <= 24 || (insight?.openBgTasks.length ?? 0) > 0 || notFullyIdle)
            ? detectActiveAgyBackgroundTask({
                homeDir: this.homeDir,
                extId,
                insight,
                transcriptStatMs,
                nowMs,
                stalledMin,
                liveProcCommands: this.cachedLiveProcCommands,
                hasLiveTaskChild: this.cachedLiveTaskChildCids.has(extId),
                notFullyIdle,
                dbAuthoritativeIdle,
              })
            : { active: false, taskIds: [], latestLogMs: 0, waitingChildProcess: false };

        const transcriptMs = insight?.mtimeIso ? Date.parse(insight.mtimeIso) : transcriptStatMs;
        const effectiveMs = Math.max(
          safeDbLastMs,
          Number.isNaN(transcriptMs) ? 0 : transcriptMs,
          bgCheck.latestLogMs
        );
        const lastActivityAt = new Date(effectiveMs).toISOString();
        const ageMin = (nowMs - effectiveMs) / 60_000;
        // Zero tail drag: if transcript already ends with a final assistant text reply (no tool_calls)
        // AND no background task is actively running, flip immediately to completed/waiting_input.
        const transcriptAgeMs = transcriptStatMs > 0 ? nowMs - transcriptStatMs : Infinity;
        const transcriptMidTurn =
          Boolean(insight) &&
          !insight!.endedWithFinalReply &&
          ((insight!.activeTools.length > 0 && transcriptAgeMs <= 120_000) ||
            ((insight!.lastEntryType === 'USER_INPUT' || insight!.lastEntryType === 'GENERIC') &&
              transcriptAgeMs <= 120_000) ||
            transcriptAgeMs <= 20_000);
        const transcriptFreshRunning = transcriptStatMs > 0 && transcriptMidTurn;

        let status: SessionStatus = 'idle';
        if (killed) {
          status = 'idle';
        } else if (bgCheck.active) {
          status = 'running';
        } else if (insight?.hasRecentError && ageMin <= 180) {
          status = 'errored';
        } else if (isExplicitWaiting || (insight?.askedQuestionTool && ageMin <= 720)) {
          status = 'waiting_input';
        } else if (isExplicitRunning || transcriptFreshRunning) {
          if (ageMin <= stalledMin) {
            status = 'running';
          } else if (ageMin <= 120) {
            status = 'stalled';
          } else {
            status = 'idle';
          }
        } else if (ageMin <= 1440) {
          // Recently idle within 24h: distinguish waiting-for-user question vs completed delivery
          if (insight?.lastReplyRaw && ageMin <= 360 && isReplyAskingForInput(insight.lastReplyRaw)) {
            status = 'waiting_input';
          } else if (insight?.lastReply || Number(r.step_count ?? 0) >= 2) {
            status = 'completed';
          } else {
            status = 'idle';
          }
        }

        const activeBgText = bgCheck.active
          ? bgCheck.taskIds.length > 0
            ? `后台任务运行中 (${bgCheck.taskIds.slice(0, 2).join(', ')}) | ${insight?.lastReply ?? cleanSnippet(String(r.preview || ''), 200)}`
            : `等待后台子进程 | ${insight?.lastReply ?? cleanSnippet(String(r.preview || ''), 200)}`
          : null;
        const activeToolText =
          status === 'running' && insight?.activeTools.length
            ? `正在调用 ${insight.activeTools.slice(0, 3).join(', ')}`
            : null;
        const preview =
          activeBgText ??
          activeToolText ??
          insight?.lastReply ??
          cleanSnippet(String(r.preview || ''), 280);

        results.push({
          id: `agy:${extId}`,
          runtime: 'agy',
          externalId: extId,
          title: String(r.title || r.preview || extId).slice(0, 120),
          preview,
          workspacePath: normalizeWorkspaceUri(String(r.workspace_uris || '')),
          status,
          model: insight?.model || String(r.agent_name || 'Antigravity'),
          gitBranch: null,
          stepCount: Number(r.step_count ?? 0),
          tokensUsed: insight?.tokensUsed ?? 0,
          lastActivityAt,
          lastUserInputAt,
          linkedTaskId: null,
          hostId: 'local',
          hostLabel: getLocalHostLabel(),
          sourceMeta: {
            source: r.source ?? 'cli',
            rawStatus,
            projectId: r.project_id ?? '',
            killed,
            lastReply: insight?.lastReply ?? null,
            activeTools: insight?.activeTools ?? [],
            activeBgTasks: bgCheck.taskIds,
            waitingChildProcess: bgCheck.waitingChildProcess,
            askedQuestionTool: insight?.askedQuestionTool ?? false,
            transcriptPath,
          },
        });
      }

      // If any child subagent is actively running, keep its parent session marked running
      const runningParents = new Set<string>();
      for (const s of results) {
        if (s.status === 'running') {
          const parentId = parentByChild.get(s.externalId);
          if (parentId) runningParents.add(parentId);
        }
      }
      if (runningParents.size > 0) {
        for (const s of results) {
          if (runningParents.has(s.externalId) && s.status !== 'running') {
            s.status = 'running';
            s.preview = `子代理执行中 | ${s.preview}`;
          }
        }
      }
    } catch {
      // ignore read errors
    } finally {
      ro.close();
    }
    return results;
  }

  private collectCodexSessions(stalledMin = 15): AgentSession[] {
    const codexDir = path.join(this.homeDir, '.codex');
    const dbPath =
      findLatestNumericSqlite(codexDir, 'state') ?? path.join(codexDir, 'state_5.sqlite');
    const ro = openReadOnlySqlite(dbPath);
    if (!ro) return [];
    const histPath = findLatestNumericSqlite(codexDir, 'thread_history');
    const histRo = histPath ? openReadOnlySqlite(histPath) : null;
    const histStmt = (() => {
      if (!histRo) return null;
      try {
        return histRo.prepare(
          'SELECT turn_id, status, started_at, completed_at FROM thread_turns WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1'
        );
      } catch {
        return null;
      }
    })();
    const histItemsStmt = (() => {
      if (!histRo) return null;
      try {
        return histRo.prepare(
          "SELECT item_id, item_type, item_json FROM thread_items WHERE thread_id = ? AND turn_id = ? AND item_type IN ('agentMessage', 'userMessage') ORDER BY rollout_ordinal ASC"
        );
      } catch {
        return null;
      }
    })();

    const lastPromptBySid = new Map<string, { tsMs: number; text: string }>();
    const historyJsonl = path.join(codexDir, 'history.jsonl');
    if (fs.existsSync(historyJsonl)) {
      for (const hline of readLogTail(historyJsonl, 80, 65_536)) {
        if (!hline.startsWith('{')) continue;
        try {
          const ho = JSON.parse(hline) as { session_id?: string; ts?: number; text?: string };
          if (!ho.session_id || !ho.text) continue;
          const txt = cleanCodexSnippet(ho.text, 220);
          if (!txt) continue;
          const tsMs = typeof ho.ts === 'number' ? (ho.ts > 1e12 ? ho.ts : ho.ts * 1000) : 0;
          const prev = lastPromptBySid.get(ho.session_id);
          if (!prev || tsMs >= prev.tsMs) {
            lastPromptBySid.set(ho.session_id, { tsMs, text: txt });
          }
        } catch {
          // ignore
        }
      }
    }

    const results: AgentSession[] = [];
    const nowMs = Date.now();
    try {
      const colRows = ro.prepare('PRAGMA table_info(threads)').all() as Array<{ name: string }>;
      const cols = new Set(colRows.map((c) => c.name));
      const wanted = [
        'id',
        'name',
        'title',
        'preview',
        'first_user_message',
        'cwd',
        'model',
        'reasoning_effort',
        'tokens_used',
        'git_branch',
        'updated_at_ms',
        'updated_at',
        'rollout_path',
        'source',
        'archived',
      ].filter((c) => cols.has(c));
      if (!wanted.includes('id')) return [];
      const whereSql = cols.has('archived') ? 'WHERE COALESCE(archived, 0) = 0' : '';
      const orderSql =
        cols.has('updated_at_ms') && cols.has('updated_at')
          ? 'COALESCE(updated_at_ms, updated_at * 1000)'
          : cols.has('updated_at_ms')
            ? 'updated_at_ms'
            : 'updated_at';
      const rows = ro
        .prepare(`SELECT ${wanted.join(', ')} FROM threads ${whereSql} ORDER BY ${orderSql} DESC LIMIT 120`)
        .all() as Array<Record<string, unknown>>;

      for (const r of rows) {
        const extId = String(r.id);
        const dbMs = Number(r.updated_at_ms || Number(r.updated_at || 0) * 1000) || nowMs;
        let rolloutPath: string | null = null;
        if (typeof r.rollout_path === 'string' && r.rollout_path) {
          if (fs.existsSync(r.rollout_path)) {
            rolloutPath = r.rollout_path;
          } else {
            const idx = r.rollout_path.indexOf('/sessions/');
            if (idx !== -1) {
              const remapped = path.join(codexDir, r.rollout_path.slice(idx + 1));
              if (fs.existsSync(remapped)) rolloutPath = remapped;
            }
          }
        }
        let rolloutMtimeMs = 0;
        if (rolloutPath) {
          try {
            rolloutMtimeMs = fs.statSync(rolloutPath).mtimeMs;
          } catch {
            // ignore
          }
        }
        const effectiveMs = Math.max(dbMs, rolloutMtimeMs);
        const lastActivityAt = new Date(effectiveMs).toISOString();
        const ageMin = Math.max(0, (nowMs - effectiveMs) / 60_000);
        const isLocked = this.cachedCodexLockedTids.has(extId);
        const hasLiveTaskChild = this.cachedCodexTaskChildTids.has(extId);

        let turnId: string | null = null;
        let turnStatus: string | null = null;
        let turnStartedMs: number | null = null;
        let turnCompletedMs: number | null = null;
        if (histStmt && (ageMin <= 36 * 60 || isLocked)) {
          try {
            const tr = histStmt.get(extId) as
              | {
                  turn_id?: string | null;
                  status?: string;
                  started_at?: number | null;
                  completed_at?: number | null;
                }
              | undefined;
            if (tr) {
              turnId = tr.turn_id ? String(tr.turn_id) : null;
              turnStatus = tr.status ? String(tr.status) : null;
              if (typeof tr.started_at === 'number') {
                turnStartedMs = tr.started_at > 1e12 ? tr.started_at : tr.started_at * 1000;
              }
              if (typeof tr.completed_at === 'number') {
                turnCompletedMs = tr.completed_at > 1e12 ? tr.completed_at : tr.completed_at * 1000;
              }
            }
          } catch {
            // ignore
          }
        }

        let tail: CodexRolloutTail | null = null;
        if (rolloutPath && (ageMin <= 24 * 60 || turnStatus === 'inProgress' || isLocked)) {
          tail = parseCodexRolloutTail(readLogTail(rolloutPath, 100, 180_000));
        }

        // Authoritative turn-level pending question detection (survives 400KB+ parallel exec tool logs)
        let pendingQuestion: CodexPendingQuestion | null = null;
        const turnActive =
          turnStatus === 'inProgress' &&
          turnCompletedMs === null &&
          (isLocked || ageMin <= Math.max(stalledMin, 15));
        if (turnActive && histItemsStmt && turnId) {
          try {
            const itemRows = histItemsStmt.all(extId, turnId) as Array<{
              item_id?: string | null;
              item_type?: string | null;
              item_json?: string | null;
            }>;
            const dbQ = findCodexTurnPendingQuestions(itemRows);
            const merged = new Map<string, CodexPendingQuestionItem>();
            for (const q of dbQ.pendingItems) {
              if (
                tail &&
                (tail.answeredKeys.has(q.key) || tail.answeredTitles.has(q.normTitle))
              ) {
                continue;
              }
              merged.set(q.key, q);
            }
            if (tail) {
              for (const q of tail.pendingItems) {
                if (dbQ.answeredKeys.has(q.key) || dbQ.answeredTitles.has(q.normTitle)) {
                  continue;
                }
                if (!merged.has(q.key)) merged.set(q.key, q);
              }
            }
            pendingQuestion = summarizePendingQuestions(Array.from(merged.values()));
          } catch {
            pendingQuestion = tail?.pendingQuestion ?? null;
          }
        } else if (
          tail?.pendingQuestion &&
          (turnStatus === 'inProgress' ||
            (turnStatus === null && tail.turnOpen !== false) ||
            (turnCompletedMs !== null &&
              rolloutMtimeMs > turnCompletedMs + 3000 &&
              tail.turnOpen === true))
        ) {
          pendingQuestion = tail.pendingQuestion;
        }

        const histPrompt = lastPromptBySid.get(extId);
        const lastUser = tail?.lastUser ?? histPrompt?.text ?? null;

        const status = classifyCodexSessionStatus({
          ageMin,
          stalledMin,
          turnStatus,
          turnCompletedMs,
          rolloutMtimeMs,
          rolloutTurnOpen: tail?.turnOpen ?? null,
          isLocked,
          hasLiveTaskChild,
          hasPendingQuestion: Boolean(pendingQuestion),
          lastReplyRaw: tail?.lastReplyRaw ?? null,
        });

        const cleanName = typeof r.name === 'string' ? cleanCodexSnippet(r.name, 120) : '';
        const rawTitle = String(r.title || r.first_user_message || r.preview || extId);
        const title = (cleanName || cleanCodexSnippet(rawTitle, 110) || 'Codex 会话').slice(0, 120);
        const basePreview =
          tail?.lastReply ||
          lastUser ||
          cleanCodexSnippet(String(r.preview || r.first_user_message || ''), 240);
        const recentTool =
          tail?.lastTool && (tail.lastToolMs === null || nowMs - tail.lastToolMs <= 10 * 60_000)
            ? tail.lastTool
            : null;
        const concurrentRunning = Boolean(
          status === 'waiting_input' &&
            pendingQuestion?.asyncDelivery &&
            (hasLiveTaskChild ||
              ageMin <= 2 ||
              (tail?.lastToolMs !== null &&
                tail?.lastToolMs !== undefined &&
                tail.lastTool !== 'request_user_input_async' &&
                nowMs - tail.lastToolMs <= 120_000))
        );
        const pendingQuestionText =
          status === 'waiting_input' && pendingQuestion
            ? formatCodexPendingQuestion(pendingQuestion, {
                concurrentRunning,
                recentTool:
                  recentTool && recentTool !== 'request_user_input_async' ? recentTool : null,
              })
            : null;
        const preview =
          pendingQuestionText ??
          (status === 'running'
            ? recentTool
              ? `正在调用 ${recentTool} | ${basePreview}`
              : basePreview
                ? `执行中 | ${basePreview}`
                : '正在执行中...'
            : basePreview);
        const userInputMs = turnStartedMs ?? (histPrompt && histPrompt.tsMs > 0 ? histPrompt.tsMs : effectiveMs);

        results.push({
          id: `codex:${extId}`,
          runtime: 'codex',
          externalId: extId,
          title,
          preview: preview.slice(0, 280),
          workspacePath: (r.cwd as string | null) ?? null,
          status,
          model: r.model
            ? `${String(r.model)}${r.reasoning_effort ? ` (${String(r.reasoning_effort)})` : ''}`
            : 'Codex',
          gitBranch: (r.git_branch as string | null) ?? null,
          stepCount: 2,
          tokensUsed: Number(r.tokens_used ?? 0),
          lastActivityAt,
          lastUserInputAt: new Date(userInputMs).toISOString(),
          linkedTaskId: null,
          sourceMeta: {
            source: r.source ?? 'codex',
            readOnly: true,
            turnStatus,
            locked: isLocked,
            lastReply: tail?.lastReply ?? null,
            activeTools:
              (status === 'running' || concurrentRunning) && recentTool ? [recentTool] : [],
            pendingQuestionId: status === 'waiting_input' ? (pendingQuestion?.id ?? null) : null,
            pendingQuestion: pendingQuestionText,
            pendingQuestionCount: status === 'waiting_input' ? (pendingQuestion?.count ?? 0) : 0,
            pendingQuestionOptions:
              status === 'waiting_input' ? (pendingQuestion?.options ?? []) : [],
            concurrentRunning,
            transcriptPath: rolloutPath,
            transcriptFormat: rolloutPath ? 'codex_jsonl' : null,
          },
        });
      }
    } catch {
      // ignore
    } finally {
      ro.close();
      histRo?.close();
    }
    return results;
  }

  private async collectBotmuxSessions(): Promise<AgentSession[]> {
    const botmuxBin = path.join(this.homeDir, '.botmux', 'bin', 'botmux');
    if (!fs.existsSync(botmuxBin)) return [];
    const res = await runExecFile(botmuxBin, ['list', '--plain'], { timeoutMs: 4000 });
    if (!res.ok) return [];

    const usageMap = readRecentBotmuxUsage(this.homeDir);
    const nowMs = Date.now();
    const results: AgentSession[] = [];

    for (const line of res.stdout.split('\n')) {
      if (!line.includes('│') || line.trim().startsWith('id ')) continue;
      const cols = line.split('│').map((c) => c.trim());
      if (cols.length < 7) continue;

      // Support actual 8-column format: id | bot | title | working dir | pid | uptime | status | target
      let extId = '';
      let botLabel = 'bot';
      let title = '';
      let workingDir = '';
      let pidStr = '';
      let uptime = '';
      let statusStr = '';
      let target = '';
      if (cols.length >= 8) {
        [extId, botLabel, title, workingDir, pidStr, uptime, statusStr, target] = cols;
      } else {
        [extId, title, workingDir, pidStr, uptime, statusStr, target] = cols;
      }
      if (!extId || extId === 'id') continue;

      const wrapperOnline = /^online$/i.test(statusStr);
      const usage = usageMap.get(extId);
      const ageMin = usage ? (nowMs - usage.lastTsMs) / 60_000 : Infinity;
      let status: SessionStatus = 'idle';
      if (wrapperOnline && ageMin <= 1) {
        status = 'running';
      } else if (usage && ageMin <= 1440) {
        status = 'completed';
      }

      const resolvedTitle = (usage?.title || title || extId).slice(0, 120);
      const cleanWorkingDir = workingDir && !workingDir.includes('…') ? workingDir : null;
      const lastActivityAt = usage
        ? usage.lastTsIso
        : new Date(nowMs - 48 * 3600_000).toISOString();

      results.push({
        id: `botmux:${extId}`,
        runtime: 'botmux',
        externalId: extId,
        title: resolvedTitle,
        preview: `${botLabel} · ${wrapperOnline ? '常驻在线' : '休眠'} (${uptime})`,
        workspacePath: cleanWorkingDir,
        status,
        model: usage?.model || botLabel,
        gitBranch: null,
        stepCount: 0,
        tokensUsed: usage?.tokensUsed ?? 0,
        lastActivityAt,
        lastUserInputAt: usage?.lastTsIso ?? null,
        linkedTaskId: null,
        sourceMeta: {
          bot: botLabel,
          pid: Number.parseInt(pidStr, 10) || null,
          uptime,
          target,
          wrapperOnline,
          rawWorkingDir: workingDir,
          cliSessionId: usage?.cliSessionId ?? null,
        },
      });
    }
    return results;
  }

  private collectOrcaWorkspaces(): AgentSession[] {
    const wsDir = path.join(this.homeDir, 'orca', 'workspaces');
    if (!fs.existsSync(wsDir)) return [];
    const results: AgentSession[] = [];
    const nowMs = Date.now();
    try {
      for (const entry of fs.readdirSync(wsDir)) {
        if (entry.startsWith('.')) continue;
        const full = path.join(wsDir, entry);
        const st = fs.statSync(full);
        if (!st.isDirectory()) continue;
        const lastActivityAt = st.mtime.toISOString();
        const ageMin = (nowMs - st.mtimeMs) / 60_000;
        results.push({
          id: `orca:${entry}`,
          runtime: 'orca',
          externalId: entry,
          title: `Orca Workspace: ${entry}`,
          preview: full,
          workspacePath: full,
          status: ageMin <= 1 ? 'running' : 'idle',
          model: 'Orca',
          gitBranch: null,
          stepCount: 0,
          tokensUsed: 0,
          lastActivityAt,
          lastUserInputAt: null,
          linkedTaskId: null,
          sourceMeta: { workspaceDir: full },
        });
      }
    } catch {
      // ignore
    }
    return results;
  }

  private collectClaudeSessions(): AgentSession[] {
    const projectsDir = path.join(this.homeDir, '.claude', 'projects');
    if (!fs.existsSync(projectsDir)) return [];

    const nowMs = Date.now();
    const cutoffMs = nowMs - 72 * 3600_000;
    const candidates: Array<{ fp: string; extId: string; mtimeMs: number }> = [];

    try {
      for (const proj of fs.readdirSync(projectsDir)) {
        const pdir = path.join(projectsDir, proj);
        let pst: fs.Stats;
        try {
          pst = fs.statSync(pdir);
        } catch {
          continue;
        }
        if (!pst.isDirectory()) continue;
        for (const fn of fs.readdirSync(pdir)) {
          if (!fn.endsWith('.jsonl') || fn.startsWith('agent-')) continue;
          const fp = path.join(pdir, fn);
          try {
            const st = fs.statSync(fp);
            if (st.isFile() && st.size > 100 && st.mtimeMs >= cutoffMs) {
              candidates.push({ fp, extId: fn.slice(0, -6), mtimeMs: st.mtimeMs });
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      return [];
    }

    // Also include live PID->cwd map from ~/.claude/sessions/*.json as workspace fallback
    const liveSessionCwd = new Map<string, string>();
    const sessionsDir = path.join(this.homeDir, '.claude', 'sessions');
    if (fs.existsSync(sessionsDir)) {
      try {
        for (const fn of fs.readdirSync(sessionsDir)) {
          if (!fn.endsWith('.json')) continue;
          try {
            const obj = JSON.parse(fs.readFileSync(path.join(sessionsDir, fn), 'utf8')) as {
              sessionId?: string;
              cwd?: string;
            };
            if (obj.sessionId && obj.cwd) {
              liveSessionCwd.set(obj.sessionId, normalizeWorkspaceUri(obj.cwd) ?? obj.cwd);
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const results: AgentSession[] = [];
    for (const item of candidates.slice(0, 40)) {
      const ins = inspectClaudeTranscript(item.fp);
      if (!ins) continue;
      const effectiveMs = ins.lastMsgMs;
      const ageSec = effectiveMs !== null ? Math.max(0, (nowMs - effectiveMs) / 1000) : Infinity;
      const ageMin = ageSec / 60;
      const hasLiveChild = this.cachedClaudeTaskChildSids.has(item.extId);

      let status: SessionStatus = 'idle';
      if (effectiveMs !== null) {
        if (ins.askedQuestionTool && ageMin <= 720) {
          status = 'waiting_input';
        } else if (
          !ins.endedFinal &&
          ((ins.activeTools.length > 0 && (ageSec <= 180 || hasLiveChild)) ||
            (ins.lastRole === 'user' && ageSec <= 120) ||
            (ins.waitingForApi && ageSec <= 180) ||
            (ins.thinkingActive && ageSec <= 90))
        ) {
          status = 'running';
        } else if (ageMin <= 1440) {
          if (ins.lastReplyRaw && ageMin <= 360 && isReplyAskingForInput(ins.lastReplyRaw)) {
            status = 'waiting_input';
          } else if (ins.lastReply || ins.steps >= 2) {
            status = 'completed';
          }
        }
      }

      const workspacePath = ins.cwd || liveSessionCwd.get(item.extId) || null;
      const title =
        ins.title || (workspacePath ? path.basename(workspacePath) : item.extId.slice(0, 12));
      const modelLabel = ins.model || 'Claude Code';
      let preview = ins.lastReply || '';
      if (status === 'waiting_input' && ins.pendingQuestion) {
        preview = `待回答: ${ins.pendingQuestion}`;
      } else if (status === 'running' && ins.activeTools.length > 0) {
        preview = `正在调用 ${ins.activeTools.slice(0, 3).join(', ')}`;
      } else if (status === 'running' && (ins.waitingForApi || ins.thinkingActive)) {
        preview = `模型推理中 (${modelLabel})`;
      }

      results.push({
        id: `claude:${item.extId}`,
        runtime: 'claude',
        externalId: item.extId,
        title,
        preview,
        workspacePath,
        status,
        model: modelLabel,
        gitBranch: ins.gitBranch,
        stepCount: ins.steps,
        tokensUsed: ins.tokensUsed,
        lastActivityAt: new Date(effectiveMs ?? item.mtimeMs).toISOString(),
        lastUserInputAt: ins.lastUserMs ? new Date(ins.lastUserMs).toISOString() : null,
        linkedTaskId: null,
        sourceMeta: {
          lastReply: ins.lastReply,
          activeTools: ins.activeTools,
          pendingQuestion: ins.pendingQuestion,
          pendingQuestionId: ins.pendingQuestionId,
          waitingChildProcess: hasLiveChild,
          apiProvider: ins.apiProvider,
          transcriptPath: item.fp,
          transcriptFormat: 'claude_jsonl',
        },
      });
    }
    return results;
  }

  list(filters: {
    runtime?: RuntimeKind;
    status?: SessionStatus;
    q?: string;
    limit?: number;
  } = {}): AgentSession[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filters.runtime) {
      clauses.push('runtime = ?');
      params.push(filters.runtime);
    }
    if (filters.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }
    if (filters.q && filters.q.trim()) {
      clauses.push('(title LIKE ? OR preview LIKE ? OR workspace_path LIKE ?)');
      const like = `%${filters.q.trim()}%`;
      params.push(like, like, like);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filters.limit ?? 100, 1), 300);
    params.push(limit);

    const rows = this.appDb.db
      .prepare(`SELECT * FROM sessions ${where} ORDER BY last_activity_at DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((row) => {
      const sourceMeta = JSON.parse(String(row.source_meta_json || '{}')) as Record<string, unknown>;
      const hostId = typeof sourceMeta.hostId === 'string' && sourceMeta.hostId ? sourceMeta.hostId : 'local';
      const hostLabel =
        typeof sourceMeta.hostLabel === 'string' && sourceMeta.hostLabel
          ? sourceMeta.hostLabel
          : getLocalHostLabel();
      return {
        id: String(row.id),
        runtime: row.runtime as RuntimeKind,
        externalId: String(row.external_id),
        title: String(row.title),
        preview: String(row.preview ?? ''),
        workspacePath: (row.workspace_path as string | null) ?? null,
        status: row.status as SessionStatus,
        model: (row.model as string | null) ?? null,
        gitBranch: (row.git_branch as string | null) ?? null,
        stepCount: Number(row.step_count ?? 0),
        tokensUsed: Number(row.tokens_used ?? 0),
        lastActivityAt: String(row.last_activity_at),
        lastUserInputAt: (row.last_user_input_at as string | null) ?? null,
        linkedTaskId: (row.linked_task_id as string | null) ?? null,
        hostId,
        hostLabel,
        sourceMeta,
      };
    });
  }

  getDetail(sessionId: string): { session: AgentSession; recentTranscript: string[] } | null {
    const row = this.appDb.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;

    const sourceMeta = JSON.parse(String(row.source_meta_json || '{}')) as Record<string, unknown>;
    const session: AgentSession = {
      id: String(row.id),
      runtime: row.runtime as RuntimeKind,
      externalId: String(row.external_id),
      title: String(row.title),
      preview: String(row.preview ?? ''),
      workspacePath: (row.workspace_path as string | null) ?? null,
      status: row.status as SessionStatus,
      model: (row.model as string | null) ?? null,
      gitBranch: (row.git_branch as string | null) ?? null,
      stepCount: Number(row.step_count ?? 0),
      tokensUsed: Number(row.tokens_used ?? 0),
      lastActivityAt: String(row.last_activity_at),
      lastUserInputAt: (row.last_user_input_at as string | null) ?? null,
      linkedTaskId: (row.linked_task_id as string | null) ?? null,
      hostId: typeof sourceMeta.hostId === 'string' && sourceMeta.hostId ? sourceMeta.hostId : 'local',
      hostLabel:
        typeof sourceMeta.hostLabel === 'string' && sourceMeta.hostLabel
          ? sourceMeta.hostLabel
          : getLocalHostLabel(),
      sourceMeta,
    };

    const recentTranscript: string[] = [];
    const transcriptPath = session.sourceMeta.transcriptPath;
    if (
      session.hostId === 'local' &&
      typeof transcriptPath === 'string' &&
      fs.existsSync(transcriptPath)
    ) {
      const lines = readLogTail(transcriptPath, 60, 150_000);
      const isCodexJsonl = session.sourceMeta.transcriptFormat === 'codex_jsonl';
      const isClaudeJsonl = session.sourceMeta.transcriptFormat === 'claude_jsonl';
      for (const line of lines) {
        if (!line.startsWith('{')) continue;
        try {
          if (isClaudeJsonl) {
            const cl = JSON.parse(line) as Record<string, unknown>;
            const ot = cl.type;
            if ((ot !== 'user' && ot !== 'assistant') || cl.isMeta || cl.isSidechain) continue;
            const timeTag =
              typeof cl.timestamp === 'string'
                ? new Date(cl.timestamp).toLocaleTimeString('zh-CN', { hour12: false })
                : '';
            const { text, tools, hasToolResult } = extractClaudeMessageParts(
              cl.message as Record<string, unknown> | undefined
            );
            if (ot === 'user') {
              if (!hasToolResult && text && !CLAUDE_LOCAL_META_PREFIX_RE.test(text.trimStart())) {
                const txt = cleanSnippet(text, 280);
                if (txt) recentTranscript.push(`[${timeTag} 你] ${txt}`);
              }
            } else if (ot === 'assistant') {
              if (text) {
                recentTranscript.push(`[${timeTag} 助手] ${cleanSnippet(text, 360)}`);
              } else if (tools.length > 0) {
                recentTranscript.push(`[${timeTag} 工具] ${tools.map((t) => t.name).join(', ')}`);
              }
            }
            continue;
          }
          if (isCodexJsonl) {
            const co = JSON.parse(line) as {
              timestamp?: string;
              type?: string;
              payload?: {
                type?: string;
                role?: string;
                name?: string;
                message?: string;
                last_agent_message?: string;
                content?: Array<{ text?: string }>;
              };
            };
            const timeTag = co.timestamp
              ? new Date(co.timestamp).toLocaleTimeString('zh-CN', { hour12: false })
              : '';
            const p = co.payload;
            if (!p || typeof p !== 'object') continue;
            if (co.type === 'event_msg') {
              if (
                p.type === 'user_message' &&
                typeof p.message === 'string' &&
                !INJECTED_CODEX_USER_RE.test(p.message)
              ) {
                const txt = cleanCodexSnippet(p.message, 280);
                if (txt) recentTranscript.push(`[${timeTag} 你] ${txt}`);
              } else if (p.type === 'agent_message' || p.type === 'task_complete') {
                const msg = p.message || p.last_agent_message;
                if (typeof msg === 'string') {
                  const txt = cleanCodexSnippet(msg, 340);
                  if (txt) recentTranscript.push(`[${timeTag} 助手] ${txt}`);
                }
              }
            } else if (co.type === 'response_item') {
              if (p.type === 'message' && Array.isArray(p.content)) {
                const rawTxt = p.content
                  .map((c) => (typeof c?.text === 'string' ? c.text : ''))
                  .filter((t) => t.trim().length > 0)
                  .join('\n')
                  .trim();
                if (p.role === 'user' && rawTxt && !INJECTED_CODEX_USER_RE.test(rawTxt)) {
                  const txt = cleanCodexSnippet(rawTxt, 280);
                  if (txt) recentTranscript.push(`[${timeTag} 你] ${txt}`);
                } else if (p.role === 'assistant' && rawTxt) {
                  const txt = cleanCodexSnippet(rawTxt, 340);
                  if (txt) recentTranscript.push(`[${timeTag} 助手] ${txt}`);
                }
              } else if ((p.type === 'custom_tool_call' || p.type === 'function_call') && p.name) {
                recentTranscript.push(`[${timeTag} 工具] ${p.name}`);
              }
            }
            continue;
          }
          const obj = JSON.parse(line) as {
            role?: string;
            source?: string;
            type?: string;
            content?: string;
            text?: string;
            created_at?: string;
            tool_calls?: Array<{ name?: string; function?: { name?: string } }>;
          };
          const timeTag = obj.created_at
            ? new Date(obj.created_at).toLocaleTimeString('zh-CN', { hour12: false })
            : '';
          if (obj.type === 'USER_INPUT' || obj.source === 'USER' || obj.role === 'user') {
            const txt = cleanSnippet(String(obj.content || obj.text || ''), 280);
            if (txt) recentTranscript.push(`[${timeTag} 你] ${txt}`);
          } else if (obj.type === 'PLANNER_RESPONSE') {
            const calls = (obj.tool_calls ?? [])
              .map((c) => c.name || c.function?.name || '')
              .filter(Boolean);
            const txt = cleanSnippet(String(obj.content || obj.text || ''), 360);
            if (txt) {
              recentTranscript.push(`[${timeTag} 助手] ${txt}`);
            } else if (calls.length > 0) {
              recentTranscript.push(`[${timeTag} 工具] ${calls.join(', ')}`);
            }
          }
        } catch {
          // ignore
        }
      }
    }

    const dedupedTranscript: string[] = [];
    for (const line of recentTranscript) {
      if (dedupedTranscript.length === 0 || dedupedTranscript[dedupedTranscript.length - 1] !== line) {
        dedupedTranscript.push(line);
      }
    }
    return { session, recentTranscript: dedupedTranscript.slice(-16) };
  }
}
