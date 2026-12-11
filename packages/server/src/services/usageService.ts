import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  UsageDailyPoint,
  UsageModelBreakdown,
  UsageRuntimeBreakdown,
  UsageSummary,
  UsageTopSession,
} from '@agenthub/shared';
import { openReadOnlySqlite } from '../db/database.js';

const TZ = 'Asia/Shanghai';
const DEFAULT_DAILY_BUDGET_TOKENS = 50_000_000;

function formatShanghaiDate(tsMs: number): string {
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${day}`;
}

const MINI_MODEL_RE = /(?:^|[^a-z])mini(?:$|[^a-z])/;
const MAX_CODEX_ROLLOUT_BYTES = 100_000_000;

export interface CodexRolloutDayUsage {
  date: string;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  events: number;
  lastTsMs: number;
  estimatedCostUsd: number;
}

export interface CodexRolloutParseResult {
  days: Map<string, CodexRolloutDayUsage>;
  eventCount: number;
}

/**
 * Reference pay-as-you-go API cost estimation in USD (per 1M tokens).
 * Keeps full floating-point precision so callers accumulate cleanly before rounding on display.
 */
export function estimateModelCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens = 0,
  options?: { singleCallContextTokens?: number }
): number {
  const m = (model || '').toLowerCase();
  const singleCtx = options?.singleCallContextTokens ?? 0;

  // Default flagship coding-model tier (Codex / GPT-5 / GPT-6.2 / o3)
  let inRate = singleCtx > 272_000 ? 5.0 : 2.5;
  let cwRate = inRate;
  let crRate = singleCtx > 272_000 ? 0.5 : 0.25;
  let outRate = singleCtx > 272_000 ? 22.5 : 15.0;

  if (
    m.includes('flash-lite') ||
    m.includes('flash_lite') ||
    MINI_MODEL_RE.test(m) ||
    m.includes('haiku')
  ) {
    inRate = 0.25;
    cwRate = 0.3125;
    crRate = 0.05;
    outRate = 1.0;
  } else if (m.includes('flash')) {
    inRate = 0.5;
    cwRate = 0.625;
    crRate = 0.1;
    outRate = 2.0;
  } else if (m.includes('opus')) {
    inRate = 5.0;
    cwRate = 6.25;
    crRate = 0.5;
    outRate = 25.0;
  } else if (m.includes('sonnet')) {
    inRate = 3.0;
    cwRate = 3.75;
    crRate = 0.3;
    outRate = 15.0;
  } else if (m.includes('gemini') || m.includes('neon') || m.includes('antigravity')) {
    if (singleCtx > 200_000) {
      inRate = 4.0;
      cwRate = 4.0;
      crRate = 0.4;
      outRate = 18.0;
    } else {
      inRate = 2.0;
      cwRate = 2.0;
      crRate = 0.2;
      outRate = 12.0;
    }
  }

  const usd =
    (Math.max(0, inputTokens) * inRate +
      Math.max(0, cacheWriteTokens) * cwRate +
      Math.max(0, cacheReadTokens) * crRate +
      Math.max(0, outputTokens) * outRate) /
    1_000_000;
  return Number.isFinite(usd) && usd > 0 ? usd : 0;
}

/**
 * Parse incremental per-Shanghai-day token & cost deltas from a Codex rollout JSONL file.
 * Uses `last_token_usage` on the first `token_count` event to eliminate parent counter inheritance
 * on forked/subagent threads, then diffs `total_token_usage` on subsequent events.
 */
export function parseCodexRolloutDailyUsage(
  rolloutPath: string,
  model: string,
  maxBytes = MAX_CODEX_ROLLOUT_BYTES
): CodexRolloutParseResult | null {
  if (!rolloutPath) return null;
  let st: fs.Stats;
  try {
    st = fs.statSync(rolloutPath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;

  let content: string;
  try {
    content = fs.readFileSync(rolloutPath, 'utf8');
  } catch {
    return null;
  }

  const days = new Map<string, CodexRolloutDayUsage>();
  let eventCount = 0;
  let prevTotal: { inT: number; crT: number; cwT: number; outT: number } | null = null;

  for (const line of content.split('\n')) {
    if (!line || !line.includes('"token_count"')) continue;
    try {
      const obj = JSON.parse(line) as {
        timestamp?: string;
        payload?: {
          type?: string;
          info?: {
            total_token_usage?: {
              input_tokens?: number;
              cached_input_tokens?: number;
              cache_write_input_tokens?: number;
              output_tokens?: number;
              total_tokens?: number;
            };
            last_token_usage?: {
              input_tokens?: number;
              cached_input_tokens?: number;
              cache_write_input_tokens?: number;
              output_tokens?: number;
              total_tokens?: number;
            };
          } | null;
        };
      };
      if (obj.payload?.type !== 'token_count') continue;
      const info = obj.payload.info;
      if (!info) continue;
      const curRaw = info.total_token_usage;
      const lastRaw = info.last_token_usage;
      if (!curRaw && !lastRaw) continue;

      const cur = curRaw
        ? {
            inT: Math.max(0, Number(curRaw.input_tokens ?? 0) || 0),
            crT: Math.max(0, Number(curRaw.cached_input_tokens ?? 0) || 0),
            cwT: Math.max(0, Number(curRaw.cache_write_input_tokens ?? 0) || 0),
            outT: Math.max(0, Number(curRaw.output_tokens ?? 0) || 0),
          }
        : null;
      const last = lastRaw
        ? {
            inT: Math.max(0, Number(lastRaw.input_tokens ?? 0) || 0),
            crT: Math.max(0, Number(lastRaw.cached_input_tokens ?? 0) || 0),
            cwT: Math.max(0, Number(lastRaw.cache_write_input_tokens ?? 0) || 0),
            outT: Math.max(0, Number(lastRaw.output_tokens ?? 0) || 0),
          }
        : null;

      let dIn = 0;
      let dCr = 0;
      let dCw = 0;
      let dOut = 0;

      if (!prevTotal) {
        if (last && last.inT + last.outT > 0) {
          dIn = last.inT;
          dCr = last.crT;
          dCw = last.cwT;
          dOut = last.outT;
        } else if (cur && cur.inT + cur.outT > 0) {
          dIn = cur.inT;
          dCr = cur.crT;
          dCw = cur.cwT;
          dOut = cur.outT;
        }
        if (cur) prevTotal = cur;
      } else if (cur) {
        if (
          cur.inT === prevTotal.inT &&
          cur.crT === prevTotal.crT &&
          cur.cwT === prevTotal.cwT &&
          cur.outT === prevTotal.outT
        ) {
          continue;
        }
        if (cur.inT >= prevTotal.inT && cur.outT >= prevTotal.outT) {
          dIn = cur.inT - prevTotal.inT;
          dCr = Math.max(0, cur.crT - prevTotal.crT);
          dCw = Math.max(0, cur.cwT - prevTotal.cwT);
          dOut = cur.outT - prevTotal.outT;
        } else if (last && last.inT + last.outT > 0) {
          dIn = last.inT;
          dCr = last.crT;
          dCw = last.cwT;
          dOut = last.outT;
        } else {
          dIn = cur.inT;
          dCr = cur.crT;
          dCw = cur.cwT;
          dOut = cur.outT;
        }
        prevTotal = cur;
      } else if (last) {
        dIn = last.inT;
        dCr = last.crT;
        dCw = last.cwT;
        dOut = last.outT;
      }

      const dCrClamped = Math.min(dCr, dIn);
      const dCwClamped = Math.min(dCw, Math.max(0, dIn - dCrClamped));
      const dUncached = Math.max(0, dIn - dCrClamped - dCwClamped);
      const dTot = dUncached + dCwClamped + dCrClamped + dOut;
      if (dTot <= 0) continue;

      const parsedMs = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
      const tsMs = Number.isNaN(parsedMs) ? st.mtimeMs : parsedMs;
      const dateStr = formatShanghaiDate(tsMs);
      if (!dateStr) continue;

      const stepCtx =
        last && last.inT > 0 && last.inT + last.outT <= dTot * 1.1 ? last.inT : dIn;
      const stepCost = estimateModelCostUsd(model, dUncached, dOut, dCrClamped, dCwClamped, {
        singleCallContextTokens: stepCtx,
      });

      eventCount += 1;
      const existing = days.get(dateStr) ?? {
        date: dateStr,
        inputTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        events: 0,
        lastTsMs: 0,
        estimatedCostUsd: 0,
      };
      existing.inputTokens += dUncached;
      existing.cacheWriteTokens += dCwClamped;
      existing.cacheReadTokens += dCrClamped;
      existing.outputTokens += dOut;
      existing.totalTokens += dTot;
      existing.events += 1;
      if (tsMs > existing.lastTsMs) existing.lastTsMs = tsMs;
      existing.estimatedCostUsd += stepCost;
      days.set(dateStr, existing);
    } catch {
      // ignore malformed JSONL line
    }
  }

  return { days, eventCount };
}

function findLatestCodexStateDb(codexDir: string): string {
  const fallback = path.join(codexDir, 'state_5.sqlite');
  if (!fs.existsSync(codexDir)) return fallback;
  try {
    const candidates = fs
      .readdirSync(codexDir)
      .filter((f) => /^state_\d+\.sqlite$/.test(f))
      .sort((a, b) => {
        const na = Number(a.match(/_(\d+)\.sqlite$/)?.[1] ?? 0);
        const nb = Number(b.match(/_(\d+)\.sqlite$/)?.[1] ?? 0);
        return nb - na;
      });
    if (candidates.length > 0) return path.join(codexDir, candidates[0]);
  } catch {
    // ignore
  }
  return fallback;
}

interface SessionAgg {
  id: string;
  runtime: 'agy' | 'botmux' | 'codex';
  title: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  turns: number;
  lastActivityMs: number;
}

export class UsageService {
  private cached: UsageSummary | null = null;
  private cachedAtMs = 0;

  constructor(private readonly homeDir = os.homedir()) {}

  getSummary(options: { forceRefresh?: boolean; cacheTtlMs?: number } = {}): UsageSummary {
    const ttl = options.cacheTtlMs ?? 60_000;
    if (!options.forceRefresh && this.cached && Date.now() - this.cachedAtMs < ttl) {
      return this.cached;
    }
    const summary = this.collectAll();
    this.cached = summary;
    this.cachedAtMs = Date.now();
    return summary;
  }

  private collectAll(): UsageSummary {
    const nowMs = Date.now();
    const todayStr = formatShanghaiDate(nowMs);
    const cutoff7dStr = formatShanghaiDate(nowMs - 6 * 86_400_000);
    const cutoff30dStr = formatShanghaiDate(nowMs - 29 * 86_400_000);

    // Pre-populate last 14 days in Asia/Shanghai
    const dailyMap = new Map<string, UsageDailyPoint>();
    for (let i = 13; i >= 0; i -= 1) {
      const date = formatShanghaiDate(nowMs - i * 86_400_000);
      dailyMap.set(date, {
        date,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        agyTokens: 0,
        botmuxTokens: 0,
        codexTokens: 0,
        turns: 0,
        estimatedCostUsd: 0,
      });
    }

    const runtimeMap = new Map<'agy' | 'botmux' | 'codex', UsageRuntimeBreakdown>([
      [
        'agy',
        {
          runtime: 'agy',
          label: 'Antigravity (直连)',
          sessions: 0,
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 0,
          cacheHitRate: 0,
          todayTokens: 0,
          last7dTokens: 0,
          estimatedCostUsd30d: 0,
        },
      ],
      [
        'botmux',
        {
          runtime: 'botmux',
          label: 'Botmux (飞书托管)',
          sessions: 0,
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 0,
          cacheHitRate: 0,
          todayTokens: 0,
          last7dTokens: 0,
          estimatedCostUsd30d: 0,
        },
      ],
      [
        'codex',
        {
          runtime: 'codex',
          label: 'Codex (CLI & App)',
          sessions: 0,
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 0,
          cacheHitRate: 0,
          todayTokens: 0,
          last7dTokens: 0,
          estimatedCostUsd30d: 0,
        },
      ],
    ]);

    const modelMap = new Map<string, UsageModelBreakdown>();
    const sessionAggs: SessionAgg[] = [];

    let todayTokens = 0;
    let todayTurns = 0;
    let todayEstimatedCostUsd = 0;
    let last7dTokens = 0;
    let last7dEstimatedCostUsd = 0;
    let last30dTokens = 0;
    let last30dEstimatedCostUsd = 0;
    let allTimeTokens = 0;
    let total30dInput = 0;
    let total30dCacheRead = 0;

    const addBucket = (params: {
      runtime: 'agy' | 'botmux' | 'codex';
      model: string;
      dateStr: string;
      inputTokens: number;
      cacheWriteTokens?: number;
      outputTokens: number;
      cacheReadTokens: number;
      totalTokens: number;
      turns: number;
      singleCallContextTokens?: number;
      costUsdOverride?: number;
    }) => {
      const {
        runtime,
        model,
        dateStr,
        inputTokens,
        cacheWriteTokens = 0,
        outputTokens,
        cacheReadTokens,
        totalTokens,
        turns,
        singleCallContextTokens,
        costUsdOverride,
      } = params;
      if (totalTokens <= 0) return;
      const nonCacheInputTokens = inputTokens + cacheWriteTokens;
      const cost =
        costUsdOverride !== undefined
          ? costUsdOverride
          : estimateModelCostUsd(model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, {
              singleCallContextTokens,
            });

      allTimeTokens += totalTokens;

      const rt = runtimeMap.get(runtime)!;
      rt.turns += turns;
      rt.inputTokens += nonCacheInputTokens;
      rt.outputTokens += outputTokens;
      rt.cacheReadTokens += cacheReadTokens;
      rt.totalTokens += totalTokens;

      if (dateStr >= cutoff30dStr) {
        last30dTokens += totalTokens;
        last30dEstimatedCostUsd += cost;
        rt.estimatedCostUsd30d += cost;
        total30dInput += nonCacheInputTokens;
        total30dCacheRead += cacheReadTokens;
      }
      if (dateStr >= cutoff7dStr) {
        last7dTokens += totalTokens;
        last7dEstimatedCostUsd += cost;
        rt.last7dTokens += totalTokens;
      }
      if (dateStr === todayStr) {
        todayTokens += totalTokens;
        todayTurns += turns;
        todayEstimatedCostUsd += cost;
        rt.todayTokens += totalTokens;
      }

      const dp = dailyMap.get(dateStr);
      if (dp) {
        dp.totalTokens += totalTokens;
        dp.inputTokens += nonCacheInputTokens;
        dp.outputTokens += outputTokens;
        dp.cacheReadTokens += cacheReadTokens;
        dp.turns += turns;
        dp.estimatedCostUsd += cost;
        if (runtime === 'agy') dp.agyTokens += totalTokens;
        else if (runtime === 'botmux') dp.botmuxTokens += totalTokens;
        else dp.codexTokens += totalTokens;
      }

      const modelKey = `${runtime}:${model}`;
      const existingModel = modelMap.get(modelKey) ?? {
        model,
        runtime,
        sessions: 0,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
      };
      existingModel.turns += turns;
      existingModel.inputTokens += nonCacheInputTokens;
      existingModel.outputTokens += outputTokens;
      existingModel.cacheReadTokens += cacheReadTokens;
      existingModel.totalTokens += totalTokens;
      existingModel.estimatedCostUsd += cost;
      modelMap.set(modelKey, existingModel);
    };

    // 1. Botmux managed usage first — capture cliSessionIds to avoid double counting with AGY brain/
    const botmuxCliSessionIds = new Set<string>();
    const botmuxSessionMeta = new Map<string, { title: string }>();
    const botmuxUsageDir = path.join(this.homeDir, '.botmux', 'usage');
    if (fs.existsSync(botmuxUsageDir)) {
      try {
        const files = fs.readdirSync(botmuxUsageDir).sort();
        // Parse state-*.json to know cliSessionId mapping
        for (const f of files) {
          if (!f.startsWith('state-') || !f.endsWith('.json')) continue;
          try {
            const st = JSON.parse(fs.readFileSync(path.join(botmuxUsageDir, f), 'utf8')) as {
              sessions?: Record<string, { cliSessionId?: string }>;
            };
            for (const sess of Object.values(st.sessions ?? {})) {
              if (sess.cliSessionId) botmuxCliSessionIds.add(sess.cliSessionId);
            }
          } catch {
            // ignore
          }
        }

        const botmuxAggMap = new Map<string, SessionAgg>();
        const botmuxModelsSeen = new Set<string>();
        for (const f of files) {
          if (!f.startsWith('usage-') || !f.endsWith('.jsonl')) continue;
          const lines = fs
            .readFileSync(path.join(botmuxUsageDir, f), 'utf8')
            .split('\n')
            .filter(Boolean);
          for (const line of lines) {
            try {
              const rec = JSON.parse(line) as {
                kind?: string;
                ts?: string;
                sessionId?: string;
                cliSessionId?: string;
                title?: string;
                model?: string;
                inputTokens?: number;
                outputTokens?: number;
                cacheReadTokens?: number;
                cacheCreateTokens?: number;
              };
              if (rec.cliSessionId) botmuxCliSessionIds.add(rec.cliSessionId);
              if (rec.sessionId && rec.title) {
                botmuxSessionMeta.set(rec.sessionId, { title: rec.title });
              }
              if (rec.kind === 'ownership') continue;
              const inputTok = Number(rec.inputTokens ?? 0);
              const cacheWriteTok = Number(rec.cacheCreateTokens ?? 0);
              const outputTok = Number(rec.outputTokens ?? 0);
              const cacheReadTok = Number(rec.cacheReadTokens ?? 0);
              const totalTok = inputTok + cacheWriteTok + outputTok + cacheReadTok;
              if (totalTok <= 0) continue;

              const tsMs = rec.ts ? new Date(rec.ts).getTime() : nowMs;
              const dateStr = formatShanghaiDate(tsMs);
              const model = rec.model || 'gemini-4-neon';
              addBucket({
                runtime: 'botmux',
                model,
                dateStr,
                inputTokens: inputTok,
                cacheWriteTokens: cacheWriteTok,
                outputTokens: outputTok,
                cacheReadTokens: cacheReadTok,
                totalTokens: totalTok,
                turns: 1,
              });

              const sid = rec.sessionId || rec.cliSessionId || 'botmux-unknown';
              const prev = botmuxAggMap.get(sid) ?? {
                id: `botmux:${sid}`,
                runtime: 'botmux',
                title: rec.title || botmuxSessionMeta.get(sid)?.title || sid.slice(0, 12),
                model,
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                totalTokens: 0,
                turns: 0,
                lastActivityMs: tsMs,
              };
              prev.inputTokens += inputTok + cacheWriteTok;
              prev.outputTokens += outputTok;
              prev.cacheReadTokens += cacheReadTok;
              prev.totalTokens += totalTok;
              prev.turns += 1;
              prev.model = model;
              if (tsMs > prev.lastActivityMs) prev.lastActivityMs = tsMs;
              botmuxAggMap.set(sid, prev);
              botmuxModelsSeen.add(`botmux:${model}:${sid}`);
            } catch {
              // ignore malformed line
            }
          }
        }
        runtimeMap.get('botmux')!.sessions = botmuxAggMap.size;
        for (const agg of botmuxAggMap.values()) sessionAggs.push(agg);
        for (const mk of botmuxModelsSeen) {
          const [rt, m] = mk.split(':');
          const mb = modelMap.get(`${rt}:${m}`);
          if (mb) mb.sessions += 1;
        }
      } catch {
        // ignore
      }
    }

    // 2. Antigravity (AGY) direct transcripts (excluding sessions already counted under Botmux)
    const agyTitles = new Map<string, string>();
    const agySummaryDb = openReadOnlySqlite(
      path.join(this.homeDir, '.gemini', 'antigravity-cli', 'conversation_summaries.db')
    );
    if (agySummaryDb) {
      try {
        const rows = agySummaryDb
          .prepare('SELECT conversation_id, title, preview FROM conversation_summaries')
          .all() as Array<{ conversation_id: string; title: string; preview: string }>;
        for (const r of rows) {
          agyTitles.set(r.conversation_id, (r.title || r.preview || r.conversation_id).slice(0, 80));
        }
      } catch {
        // ignore
      } finally {
        agySummaryDb.close();
      }
    }

    let dedupedBotmuxAgySessions = 0;
    const brainDir = path.join(this.homeDir, '.gemini', 'antigravity-cli', 'brain');
    if (fs.existsSync(brainDir)) {
      try {
        const dirs = fs.readdirSync(brainDir);
        const agyModelsSeen = new Set<string>();
        for (const convId of dirs) {
          if (botmuxCliSessionIds.has(convId)) {
            dedupedBotmuxAgySessions += 1;
            continue;
          }
          const tf = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
          if (!fs.existsSync(tf)) continue;
          let content = '';
          try {
            content = fs.readFileSync(tf, 'utf8');
          } catch {
            continue;
          }

          let sInput = 0;
          let sOutput = 0;
          let sCache = 0;
          let sTurns = 0;
          let sModel = 'gemini-4-neon';
          let lastMs = 0;

          for (const line of content.split('\n')) {
            if (!line || (!line.includes('input_tokens') && !line.includes('output_tokens'))) {
              continue;
            }
            try {
              const rec = JSON.parse(line) as {
                model?: string;
                input_tokens?: number;
                output_tokens?: number;
                cache_read_tokens?: number;
                created_at?: string;
              };
              const inTok = Number(rec.input_tokens ?? 0);
              const outTok = Number(rec.output_tokens ?? 0);
              const cacheTok = Number(rec.cache_read_tokens ?? 0);
              const tot = inTok + outTok + cacheTok;
              if (tot <= 0) continue;

              const tsMs = rec.created_at ? new Date(rec.created_at).getTime() : nowMs;
              const dateStr = formatShanghaiDate(tsMs);
              const model = rec.model || 'gemini-4-neon';

              addBucket({
                runtime: 'agy',
                model,
                dateStr,
                inputTokens: inTok,
                outputTokens: outTok,
                cacheReadTokens: cacheTok,
                totalTokens: tot,
                turns: 1,
                singleCallContextTokens: inTok + cacheTok,
              });

              sInput += inTok;
              sOutput += outTok;
              sCache += cacheTok;
              sTurns += 1;
              sModel = model;
              if (tsMs > lastMs) lastMs = tsMs;
              agyModelsSeen.add(`agy:${model}:${convId}`);
            } catch {
              // ignore bad line
            }
          }

          if (sTurns > 0) {
            runtimeMap.get('agy')!.sessions += 1;
            sessionAggs.push({
              id: `agy:${convId}`,
              runtime: 'agy',
              title: agyTitles.get(convId) ?? convId.slice(0, 12),
              model: sModel,
              inputTokens: sInput,
              outputTokens: sOutput,
              cacheReadTokens: sCache,
              totalTokens: sInput + sOutput + sCache,
              turns: sTurns,
              lastActivityMs: lastMs || nowMs,
            });
          }
        }
        for (const mk of agyModelsSeen) {
          const [rt, m] = mk.split(':');
          const mb = modelMap.get(`${rt}:${m}`);
          if (mb) mb.sessions += 1;
        }
      } catch {
        // ignore
      }
    }

    // 3. Codex read-only SQLite threads + rollout JSONL exact token_count deltas
    const codexDir = path.join(this.homeDir, '.codex');
    const codexDb = openReadOnlySqlite(findLatestCodexStateDb(codexDir));
    if (codexDb) {
      try {
        const colRows = codexDb.prepare('PRAGMA table_info(threads)').all() as Array<{
          name: string;
        }>;
        const cols = new Set(colRows.map((c) => c.name));
        const wanted = [
          'id',
          'name',
          'title',
          'first_user_message',
          'model',
          'tokens_used',
          'updated_at_ms',
          'updated_at',
          'created_at',
          'rollout_path',
          'source',
          'archived',
        ].filter((c) => cols.has(c));
        const whereParts = ['tokens_used > 0'];
        if (cols.has('archived')) whereParts.push('COALESCE(archived, 0) = 0');
        const rows = codexDb
          .prepare(`SELECT ${wanted.join(', ')} FROM threads WHERE ${whereParts.join(' AND ')}`)
          .all() as Array<Record<string, unknown>>;

        for (const r of rows) {
          const tid = String(r.id ?? '');
          if (!tid || botmuxCliSessionIds.has(tid)) continue;
          const tot = Number(r.tokens_used ?? 0) || 0;
          if (tot <= 0) continue;
          const rawUpdatedMs =
            Number(r.updated_at_ms || 0) ||
            Number(r.updated_at || r.created_at || 0) * 1000 ||
            nowMs;
          const model = String(r.model || 'codex');
          const title = String(r.name || r.title || r.first_user_message || tid).slice(0, 80);
          const sourceStr = String(r.source ?? '').toLowerCase();
          const isSubagent = sourceStr.includes('subagent');
          const rawRollout = typeof r.rollout_path === 'string' ? r.rollout_path.trim() : '';
          const resolvedRollout = rawRollout
            ? path.isAbsolute(rawRollout)
              ? rawRollout
              : path.join(codexDir, rawRollout)
            : '';

          const rollout = resolvedRollout
            ? parseCodexRolloutDailyUsage(resolvedRollout, model)
            : null;

          if (rollout && rollout.eventCount > 0) {
            let sInput = 0;
            let sOutput = 0;
            let sCache = 0;
            let sTotal = 0;
            let sTurns = 0;
            let maxDateStr = '';
            let maxLastTs = rawUpdatedMs;

            for (const day of rollout.days.values()) {
              addBucket({
                runtime: 'codex',
                model,
                dateStr: day.date,
                inputTokens: day.inputTokens,
                cacheWriteTokens: day.cacheWriteTokens,
                outputTokens: day.outputTokens,
                cacheReadTokens: day.cacheReadTokens,
                totalTokens: day.totalTokens,
                turns: day.events,
                costUsdOverride: day.estimatedCostUsd,
              });
              sInput += day.inputTokens + day.cacheWriteTokens;
              sOutput += day.outputTokens;
              sCache += day.cacheReadTokens;
              sTotal += day.totalTokens;
              sTurns += day.events;
              if (day.date > maxDateStr) maxDateStr = day.date;
              if (day.lastTsMs > maxLastTs) maxLastTs = day.lastTsMs;
            }

            if (sTotal > 0) {
              runtimeMap.get('codex')!.sessions += 1;
              const mb = modelMap.get(`codex:${model}`);
              if (mb) mb.sessions += 1;

              if (maxDateStr >= cutoff30dStr) {
                sessionAggs.push({
                  id: `codex:${tid}`,
                  runtime: 'codex',
                  title,
                  model,
                  inputTokens: sInput,
                  outputTokens: sOutput,
                  cacheReadTokens: sCache,
                  totalTokens: sTotal,
                  turns: Math.max(1, sTurns),
                  lastActivityMs: maxLastTs,
                });
              }
            }
            continue;
          }

          // Rollout missing/pruned or had 0 token_count events: guard against forked parent counter inheritance
          if (
            (isSubagent && tot > 100_000_000) ||
            (rollout && rollout.eventCount === 0 && tot > 100_000_000)
          ) {
            continue;
          }

          const dateStr = formatShanghaiDate(rawUpdatedMs);
          // Empirically calibrated Codex cache mix when rollout JSONL is unavailable (96% cache, 3% input, 1% output)
          const estOutput = Math.round(tot * 0.01);
          const estCache = Math.round(tot * 0.96);
          const estInput = Math.max(0, tot - estOutput - estCache);

          addBucket({
            runtime: 'codex',
            model,
            dateStr,
            inputTokens: estInput,
            outputTokens: estOutput,
            cacheReadTokens: estCache,
            totalTokens: tot,
            turns: 1,
          });
          runtimeMap.get('codex')!.sessions += 1;
          const mb = modelMap.get(`codex:${model}`);
          if (mb) mb.sessions += 1;

          // Include recent 30d codex threads in topSessions candidate pool
          if (dateStr >= cutoff30dStr) {
            sessionAggs.push({
              id: `codex:${tid}`,
              runtime: 'codex',
              title,
              model,
              inputTokens: estInput,
              outputTokens: estOutput,
              cacheReadTokens: estCache,
              totalTokens: tot,
              turns: 1,
              lastActivityMs: rawUpdatedMs,
            });
          }
        }
      } catch {
        // ignore
      } finally {
        codexDb.close();
      }
    }

    // Finalize rates & round USD
    const byRuntime = Array.from(runtimeMap.values()).map((rt) => {
      const denom = rt.inputTokens + rt.cacheReadTokens;
      return {
        ...rt,
        cacheHitRate: denom > 0 ? Math.round((rt.cacheReadTokens / denom) * 1000) / 10 : 0,
        estimatedCostUsd30d: Math.round(rt.estimatedCostUsd30d * 100) / 100,
      };
    });

    const byModel = Array.from(modelMap.values())
      .map((m) => ({
        ...m,
        estimatedCostUsd: Math.round(m.estimatedCostUsd * 100) / 100,
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 15);

    const dailySeries = Array.from(dailyMap.values()).map((d) => ({
      ...d,
      estimatedCostUsd: Math.round(d.estimatedCostUsd * 100) / 100,
    }));

    const topSessions: UsageTopSession[] = sessionAggs
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 12)
      .map((s) => ({
        id: s.id,
        runtime: s.runtime,
        title: s.title,
        model: s.model,
        totalTokens: s.totalTokens,
        inputTokens: s.inputTokens,
        outputTokens: s.outputTokens,
        cacheReadTokens: s.cacheReadTokens,
        turns: s.turns,
        lastActivityAt: new Date(s.lastActivityMs).toISOString(),
      }));

    const denom30 = total30dInput + total30dCacheRead;
    const cacheHitRate30d = denom30 > 0 ? Math.round((total30dCacheRead / denom30) * 1000) / 10 : 0;

    return {
      generatedAt: new Date(nowMs).toISOString(),
      timezone: TZ,
      todayTokens,
      todayTurns,
      todayEstimatedCostUsd: Math.round(todayEstimatedCostUsd * 100) / 100,
      last7dTokens,
      last7dEstimatedCostUsd: Math.round(last7dEstimatedCostUsd * 100) / 100,
      last30dTokens,
      last30dEstimatedCostUsd: Math.round(last30dEstimatedCostUsd * 100) / 100,
      allTimeTokens,
      cacheHitRate30d,
      dailyBudgetTokens: DEFAULT_DAILY_BUDGET_TOKENS,
      dailySeries,
      byRuntime,
      byModel,
      topSessions,
      dedupedBotmuxAgySessions,
    };
  }
}
