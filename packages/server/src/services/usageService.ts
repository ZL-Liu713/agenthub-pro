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

/** Reference cost estimation in USD (per 1M tokens) — clearly labeled as estimate in UI. */
function estimateCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number
): number {
  const m = model.toLowerCase();
  let inRate = 2.5;
  let outRate = 10.0;
  let cacheRate = 0.25;
  if (m.includes('flash-lite') || m.includes('flash_lite') || m.includes('mini')) {
    inRate = 0.2;
    outRate = 0.8;
    cacheRate = 0.05;
  } else if (m.includes('flash')) {
    inRate = 0.5;
    outRate = 2.0;
    cacheRate = 0.1;
  } else if (m.includes('xhigh') || m.includes('6.2') || m.includes('opus')) {
    inRate = 5.0;
    outRate = 20.0;
    cacheRate = 0.5;
  } else if (m.includes('gemini') || m.includes('neon')) {
    inRate = 2.0;
    outRate = 12.0;
    cacheRate = 0.2;
  }
  const usd =
    (inputTokens * inRate + outputTokens * outRate + cacheReadTokens * cacheRate) / 1_000_000;
  return Math.round(usd * 1000) / 1000;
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
      outputTokens: number;
      cacheReadTokens: number;
      totalTokens: number;
      turns: number;
    }) => {
      const {
        runtime,
        model,
        dateStr,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        totalTokens,
        turns,
      } = params;
      if (totalTokens <= 0) return;
      const cost = estimateCostUsd(model, inputTokens, outputTokens, cacheReadTokens);

      allTimeTokens += totalTokens;

      const rt = runtimeMap.get(runtime)!;
      rt.turns += turns;
      rt.inputTokens += inputTokens;
      rt.outputTokens += outputTokens;
      rt.cacheReadTokens += cacheReadTokens;
      rt.totalTokens += totalTokens;

      if (dateStr >= cutoff30dStr) {
        last30dTokens += totalTokens;
        last30dEstimatedCostUsd += cost;
        rt.estimatedCostUsd30d += cost;
        total30dInput += inputTokens;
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
        dp.inputTokens += inputTokens;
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
      existingModel.inputTokens += inputTokens;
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
              const outputTok = Number(rec.outputTokens ?? 0);
              const cacheTok = Number(rec.cacheReadTokens ?? 0) + Number(rec.cacheCreateTokens ?? 0);
              const totalTok = inputTok + outputTok + cacheTok;
              if (totalTok <= 0) continue;

              const tsMs = rec.ts ? new Date(rec.ts).getTime() : nowMs;
              const dateStr = formatShanghaiDate(tsMs);
              const model = rec.model || 'gemini-4-neon';
              addBucket({
                runtime: 'botmux',
                model,
                dateStr,
                inputTokens: inputTok,
                outputTokens: outputTok,
                cacheReadTokens: cacheTok,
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
              prev.inputTokens += inputTok;
              prev.outputTokens += outputTok;
              prev.cacheReadTokens += cacheTok;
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

    // 3. Codex read-only SQLite threads.tokens_used
    const codexDb = openReadOnlySqlite(path.join(this.homeDir, '.codex', 'state_5.sqlite'));
    if (codexDb) {
      try {
        const rows = codexDb
          .prepare(
            `SELECT id, title, first_user_message, COALESCE(model, 'codex') as model,
                    tokens_used, COALESCE(updated_at_ms, updated_at * 1000) as updated_ms
             FROM threads
             WHERE tokens_used > 0`
          )
          .all() as Array<{
          id: string;
          title: string;
          first_user_message: string;
          model: string;
          tokens_used: number;
          updated_ms: number;
        }>;

        for (const r of rows) {
          const tot = Number(r.tokens_used ?? 0);
          if (tot <= 0) continue;
          const tsMs = Number(r.updated_ms || nowMs);
          const dateStr = formatShanghaiDate(tsMs);
          const model = r.model || 'codex';
          // Codex threads table records aggregate tokens_used (estimate 85% input/cache, 15% output)
          const estOutput = Math.round(tot * 0.12);
          const estCache = Math.round(tot * 0.65);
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
              id: `codex:${r.id}`,
              runtime: 'codex',
              title: (r.title || r.first_user_message || r.id).slice(0, 80),
              model,
              inputTokens: estInput,
              outputTokens: estOutput,
              cacheReadTokens: estCache,
              totalTokens: tot,
              turns: 1,
              lastActivityMs: tsMs,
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
