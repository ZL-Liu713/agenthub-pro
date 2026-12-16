import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import type {
  HistoryBreakdownRow,
  HistoryDailyPoint,
  HistoryDayDetailResponse,
  HistoryHeatmapCell,
  HistoryOverviewResponse,
  HistoryProjectRow,
  HistoryRangeKey,
  HistorySessionDayItem,
  HistorySyncStatus,
  RuntimeKind,
} from '@agenthub/shared';
import { openReadOnlySqlite, type AppDatabase } from '../db/database.js';
import { runExecFile } from '../utils/exec.js';
import type { RemoteHostService } from './remoteHostService.js';
import { estimateModelCostUsd, parseCodexRolloutDailyUsage } from './usageService.js';

const TZ = 'Asia/Shanghai';
const SHANGHAI_OFFSET_MS = 8 * 3600_000;
const DAY_MS = 86_400_000;

const RUNTIME_LABELS: Record<string, string> = {
  agy: 'Antigravity (AGY)',
  codex: 'Codex',
  claude: 'Claude Code',
  botmux: 'Botmux',
  orca: 'Orca',
  'cc-connect': 'cc-connect',
};

const INJECTED_CODEX_USER_RE =
  /^\s*(?:<environment_context>|<permissions\b|<user_instructions>|<collaboration_mode>|#\s*AGENTS\.md\b|<turn_aborted>)/i;

export function toShanghaiDate(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
  return new Date(tsMs + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function toShanghaiHour(tsMs: number): number {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return 0;
  return new Date(tsMs + SHANGHAI_OFFSET_MS).getUTCHours();
}

function addDays(dateStr: string, delta: number): string {
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(ms)) return dateStr;
  return new Date(ms + delta * DAY_MS).toISOString().slice(0, 10);
}

function enumerateDates(startDate: string, endDate: string): string[] {
  if (!startDate || !endDate || startDate > endDate) return [];
  const out: string[] = [];
  let cur = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  let guard = 0;
  while (cur <= end && guard < 1200) {
    out.push(new Date(cur).toISOString().slice(0, 10));
    cur += DAY_MS;
    guard += 1;
  }
  return out;
}

function estimateBlendedCostUsd(model: string, totalTokens: number): number {
  if (!Number.isFinite(totalTokens) || totalTokens <= 0) return 0;
  // Empirically calibrated coding-agent cache mix when only aggregate totalTokens is available (96% cache, 3% input, 1% output)
  return estimateModelCostUsd(model, totalTokens * 0.03, totalTokens * 0.01, totalTokens * 0.96);
}

function cleanText(raw: unknown, maxLen = 200): string {
  if (!raw) return '';
  let s = String(raw).slice(0, 4000)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  const um = s.match(/<user_message>([\s\S]*?)<\/user_message>/i);
  if (um && um[1].trim()) {
    s = um[1];
  }
  s = s
    .replace(
      /<(?:session_id|botmux_formatting|botmux_reminder|message_location|sender|mentions|botmux_routing|system_message)>[\s\S]*?<\/(?:session_id|botmux_formatting|botmux_reminder|message_location|sender|mentions|botmux_routing|system_message)>/gi,
      ' '
    )
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/<\/?[a-z_]+[^>]*>/gi, ' ')
    .replace(/\[([^\]]+)\]\((?:file|https?):\/\/[^)]+\)/g, '$1')
    .replace(/[#>*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.slice(0, maxLen);
}

function normalizeWorkspaceUri(raw: string): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed) as unknown[];
      if (Array.isArray(arr) && typeof arr[0] === 'string') {
        candidate = arr[0];
      }
    } catch {
      // ignore
    }
  } else if (trimmed.includes(',')) {
    candidate = trimmed.split(',')[0].trim();
  }
  if (candidate.startsWith('file://')) {
    candidate = candidate.slice(7);
  }
  try {
    candidate = decodeURIComponent(candidate);
  } catch {
    // ignore
  }
  candidate = candidate.replace(/\/+$/, '');
  return candidate || null;
}

function deriveProjectName(workspacePath: string | null): string | null {
  if (!workspacePath) return null;
  const cleaned = workspacePath.replace(/\/+$/, '');
  if (!cleaned || cleaned === '/') return null;
  const base = path.basename(cleaned);
  return base || cleaned;
}

function findLatestNumericSqlite(dir: string, prefix: string): string | null {
  if (!fs.existsSync(dir)) return null;
  try {
    const re = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`);
    const found = fs
      .readdirSync(dir)
      .map((name) => {
        const m = name.match(re);
        return m ? { name, num: Number(m[1]) } : null;
      })
      .filter((x): x is { name: string; num: number } => x !== null)
      .sort((a, b) => b.num - a.num);
    return found.length > 0 ? path.join(dir, found[0].name) : null;
  } catch {
    return null;
  }
}

export function computeStreaks(
  sortedActiveDates: string[],
  todayDate: string
): { currentStreakDays: number; longestStreakDays: number } {
  if (sortedActiveDates.length === 0) {
    return { currentStreakDays: 0, longestStreakDays: 0 };
  }
  const unique = Array.from(new Set(sortedActiveDates)).sort();
  let longest = 1;
  let run = 1;
  for (let i = 1; i < unique.length; i += 1) {
    if (addDays(unique[i - 1], 1) === unique[i]) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 1;
    }
  }

  const activeSet = new Set(unique);
  const yesterday = addDays(todayDate, -1);
  let anchor = activeSet.has(todayDate) ? todayDate : activeSet.has(yesterday) ? yesterday : '';
  let current = 0;
  while (anchor && activeSet.has(anchor)) {
    current += 1;
    anchor = addDays(anchor, -1);
  }
  return { currentStreakDays: current, longestStreakDays: longest };
}

interface RawSessionDayRow {
  date: string;
  hostId: string;
  hostLabel: string;
  runtime: string;
  sessionId: string;
  title: string;
  workspacePath: string | null;
  model: string | null;
  turnsCompleted: number;
  turnsFailed: number;
  tokensTotal: number;
  estimatedCostUsd: number;
  durationMs: number;
  samplePrompt: string | null;
  lastConclusion: string | null;
  lastActivityAt: string;
}

interface RawHourlyRow {
  date: string;
  hostId: string;
  runtime: string;
  hour: number;
  turns: number;
}

/**
 * Strictly read-only remote history collector executed via stdin over multiplexed SSH.
 * Note: contains NO literal backticks and NO template interpolations.
 */
const REMOTE_HISTORY_PY_BODY = String.raw`
import base64, glob, gzip, html, json, os, re, sqlite3, sys, time
from datetime import datetime, timezone, timedelta

SH_TZ = timezone(timedelta(hours=8))
NOW = time.time()
HOME = os.path.expanduser("~")
MAX_AGE_DAYS = 365
HARD_MIN_TS = NOW - MAX_AGE_DAYS * 86400

def sh_date(ts):
    try:
        t = float(ts)
        if t <= 0:
            return ""
        return datetime.fromtimestamp(t, tz=SH_TZ).strftime("%Y-%m-%d")
    except Exception:
        return ""

def sh_hour(ts):
    try:
        return datetime.fromtimestamp(float(ts), tz=SH_TZ).hour
    except Exception:
        return 0

def iso_utc(ts):
    try:
        return datetime.fromtimestamp(float(ts), tz=timezone.utc).isoformat().replace("+00:00", "Z")
    except Exception:
        return datetime.now(tz=timezone.utc).isoformat().replace("+00:00", "Z")

def parse_ts(val):
    if val is None or val == "":
        return None
    if isinstance(val, (int, float)):
        v = float(val)
        if v <= 0:
            return None
        return v / 1000.0 if v > 1e12 else v
    s = str(val).strip()
    if s.startswith("0001-"):
        return None
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return datetime.fromisoformat(s).timestamp()
    except Exception:
        return None

def clean(raw, n=200):
    if not raw:
        return ""
    s = html.unescape(str(raw)[:4000])
    um = re.search(r"<user_message>([\s\S]*?)</user_message>", s, flags=re.I)
    if um and um.group(1).strip():
        s = um.group(1)
    s = re.sub(r"<(?:session_id|botmux_formatting|botmux_reminder|message_location|sender|mentions|botmux_routing|system_message)>[\s\S]*?</(?:session_id|botmux_formatting|botmux_reminder|message_location|sender|mentions|botmux_routing|system_message)>", " ", s, flags=re.I)
    s = re.sub(r"\x60\x60\x60[\s\S]*?\x60\x60\x60", " [code] ", s)
    s = re.sub(r"</?[a-z_]+[^>]*>", " ", s, flags=re.I)
    s = re.sub(r"\[([^\]]+)\]\((?:file|https?)://[^)]+\)", r"\1", s)
    s = re.sub(r"[#>*\x60]", "", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s[:n]

MINI_RE = re.compile(r"(?:^|[^a-z])mini(?:$|[^a-z])")

def est_cost(model, inp, outp, cache, cw=0.0, single_call_ctx=0):
    m = (model or "").lower()
    ir = 5.0 if single_call_ctx > 272000 else 2.5
    cwr = ir
    cr = 0.5 if single_call_ctx > 272000 else 0.25
    or_ = 22.5 if single_call_ctx > 272000 else 15.0
    if "flash-lite" in m or "flash_lite" in m or MINI_RE.search(m) or "haiku" in m:
        ir, cwr, cr, or_ = 0.25, 0.3125, 0.05, 1.0
    elif "flash" in m:
        ir, cwr, cr, or_ = 0.5, 0.625, 0.1, 2.0
    elif "opus" in m:
        ir, cwr, cr, or_ = 5.0, 6.25, 0.5, 25.0
    elif "sonnet" in m:
        ir, cwr, cr, or_ = 3.0, 3.75, 0.3, 15.0
    elif any(k in m for k in ("gemini", "neon", "antigravity")):
        if single_call_ctx > 200000:
            ir, cwr, cr, or_ = 4.0, 4.0, 0.4, 18.0
        else:
            ir, cwr, cr, or_ = 2.0, 2.0, 0.2, 12.0
    usd = (max(0.0, inp) * ir + max(0.0, cw) * cwr + max(0.0, cache) * cr + max(0.0, outp) * or_) / 1000000.0
    return usd if usd > 0 else 0.0

def est_blended(model, total):
    if not total or total <= 0:
        return 0.0
    return est_cost(model, total * 0.03, total * 0.01, total * 0.96)

def parse_codex_rollout_daily(rp, model, max_bytes=100000000):
    if not rp or not os.path.isfile(rp):
        return None
    try:
        st = os.stat(rp)
        if st.st_size <= 0 or st.st_size > max_bytes:
            return None
        if SINCE_TS > 0 and st.st_mtime < SINCE_TS:
            return ({}, -1)
    except Exception:
        return None
    days = {}
    ev_cnt = 0
    prev = None
    try:
        with open(rp, "rb") as f:
            for raw_ln in f:
                if b'"token_count"' not in raw_ln:
                    continue
                try:
                    o = json.loads(raw_ln.decode("utf-8", "replace"))
                except Exception:
                    continue
                pl = o.get("payload")
                if not isinstance(pl, dict) or pl.get("type") != "token_count":
                    continue
                info = pl.get("info")
                if not isinstance(info, dict):
                    continue
                cur_r = info.get("total_token_usage")
                last_r = info.get("last_token_usage")
                if not cur_r and not last_r:
                    continue
                cur = (
                    max(0, int(cur_r.get("input_tokens") or 0)),
                    max(0, int(cur_r.get("cached_input_tokens") or 0)),
                    max(0, int(cur_r.get("cache_write_input_tokens") or 0)),
                    max(0, int(cur_r.get("output_tokens") or 0)),
                ) if isinstance(cur_r, dict) else None
                last = (
                    max(0, int(last_r.get("input_tokens") or 0)),
                    max(0, int(last_r.get("cached_input_tokens") or 0)),
                    max(0, int(last_r.get("cache_write_input_tokens") or 0)),
                    max(0, int(last_r.get("output_tokens") or 0)),
                ) if isinstance(last_r, dict) else None
                d_in = d_cr = d_cw = d_out = 0
                if prev is None:
                    if last and (last[0] + last[3]) > 0:
                        d_in, d_cr, d_cw, d_out = last
                    elif cur and (cur[0] + cur[3]) > 0:
                        d_in, d_cr, d_cw, d_out = cur
                    if cur is not None:
                        prev = cur
                elif cur is not None:
                    if cur == prev:
                        continue
                    if cur[0] >= prev[0] and cur[3] >= prev[3]:
                        d_in = cur[0] - prev[0]
                        d_cr = max(0, cur[1] - prev[1])
                        d_cw = max(0, cur[2] - prev[2])
                        d_out = cur[3] - prev[3]
                    elif last and (last[0] + last[3]) > 0:
                        d_in, d_cr, d_cw, d_out = last
                    else:
                        d_in, d_cr, d_cw, d_out = cur
                    prev = cur
                elif last is not None:
                    d_in, d_cr, d_cw, d_out = last
                d_cr_c = min(d_cr, d_in)
                d_cw_c = min(d_cw, max(0, d_in - d_cr_c))
                d_unc = max(0, d_in - d_cr_c - d_cw_c)
                d_tot = d_unc + d_cw_c + d_cr_c + d_out
                if d_tot <= 0:
                    continue
                ts = parse_ts(o.get("timestamp")) or st.st_mtime
                if ts < HARD_MIN_TS:
                    continue
                d = sh_date(ts)
                if not d:
                    continue
                step_ctx = last[0] if (last and last[0] > 0 and (last[0] + last[3]) <= d_tot * 1.1) else d_in
                step_cost = est_cost(model, d_unc, d_out, d_cr_c, d_cw_c, step_ctx)
                ev_cnt += 1
                rec = days.get(d)
                if rec is None:
                    days[d] = [d_tot, step_cost, ts]
                else:
                    rec[0] += d_tot
                    rec[1] += step_cost
                    if ts > rec[2]:
                        rec[2] = ts
    except Exception:
        return None
    return (days, ev_cnt)

def open_ro(db_path):
    if not os.path.exists(db_path):
        return None
    for uri in (f"file:{db_path}?mode=ro", f"file:{db_path}?mode=ro&immutable=1"):
        try:
            con = sqlite3.connect(uri, uri=True, timeout=1.5)
            con.row_factory = sqlite3.Row
            return con
        except Exception:
            continue
    return None

def sqlite_num_key(p):
    m = re.search(r"_(\d+)\.sqlite$", os.path.basename(p))
    return (int(m.group(1)) if m else 0, p)

def norm_ws(raw):
    s = str(raw or "").strip()
    if not s:
        return None
    if s.startswith("["):
        try:
            arr = json.loads(s)
            if isinstance(arr, list) and arr and isinstance(arr[0], str):
                s = arr[0]
        except Exception:
            pass
    elif "," in s:
        s = s.split(",", 1)[0].strip()
    if s.startswith("file://"):
        s = s[7:]
    s = s.rstrip("/")
    return s or None

since_date = sh_date(SINCE_TS) if SINCE_TS > 0 else ""
session_days = {}
hourly = {}

def add_hour(d, rt, h, n=1):
    if not d or n <= 0:
        return
    if since_date and d < since_date:
        return
    k = (d, rt, int(h) % 24)
    hourly[k] = hourly.get(k, 0) + n

def get_bucket(d, rt, sid, title, ws=None, model=None):
    k = (d, rt, sid)
    b = session_days.get(k)
    if b is None:
        b = {
            "date": d,
            "runtime": rt,
            "sessionId": sid,
            "title": title or sid,
            "workspacePath": ws,
            "model": model,
            "turnsCompleted": 0,
            "turnsFailed": 0,
            "tokensTotal": 0,
            "estimatedCostUsd": 0.0,
            "durationMs": 0,
            "samplePrompt": None,
            "lastConclusion": None,
            "lastTs": 0.0,
        }
        session_days[k] = b
    else:
        if title and (not b["title"] or b["title"] == sid):
            b["title"] = title
        if ws and not b["workspacePath"]:
            b["workspacePath"] = ws
        if model:
            b["model"] = model
    return b

# 1. Botmux usage files (collect cliSessionId for dedup; cluster <=180s LLM steps into 1 logical request)
botmux_cli_ids = set()
bmx_last_ts = {}
bmx_dir = os.path.join(HOME, ".botmux", "usage")
if os.path.isdir(bmx_dir):
    for uf in sorted(glob.glob(os.path.join(bmx_dir, "*.jsonl"))):
        try:
            with open(uf, "r", encoding="utf-8", errors="replace") as f:
                for ln in f:
                    if not ln.startswith("{"):
                        continue
                    try:
                        o = json.loads(ln)
                    except Exception:
                        continue
                    cid = o.get("cliSessionId") or o.get("cli_session_id")
                    if cid:
                        botmux_cli_ids.add(str(cid))
                    ts = parse_ts(o.get("ts") or o.get("timestamp"))
                    if not ts or ts < HARD_MIN_TS:
                        continue
                    d = sh_date(ts)
                    if not d or (since_date and d < since_date):
                        continue
                    sid = str(o.get("sessionId") or o.get("session_id") or cid or "botmux")
                    mdl = str(o.get("model") or "botmux")
                    raw_inp = int(o.get("inputTokens") or o.get("input_tokens") or 0)
                    cw = int(o.get("cacheCreateTokens") or o.get("cache_create_tokens") or 0)
                    outp = int(o.get("outputTokens") or o.get("output_tokens") or 0)
                    cache = int(o.get("cacheReadTokens") or o.get("cache_read_tokens") or 0)
                    tot = int(o.get("totalTokens") or o.get("total_tokens") or (raw_inp + cw + outp + cache))
                    ttl = clean(o.get("title") or sid, 120) or sid
                    b = get_bucket(d, "botmux", sid, ttl, norm_ws(o.get("workingDir") or o.get("cwd") or o.get("workspace")), mdl)
                    prev_t = bmx_last_ts.get((d, sid))
                    if prev_t is None or abs(ts - prev_t) > 180:
                        b["turnsCompleted"] += 1
                        add_hour(d, "botmux", sh_hour(ts), 1)
                    bmx_last_ts[(d, sid)] = max(prev_t or 0.0, ts)
                    b["tokensTotal"] += tot
                    b["estimatedCostUsd"] += est_cost(mdl, raw_inp, outp, cache, cw)
                    dur = int(o.get("durationMs") or o.get("duration_ms") or 0)
                    if dur > 0:
                        b["durationMs"] += dur
                    if ts > b["lastTs"]:
                        b["lastTs"] = ts
        except Exception:
            pass

# 2. AGY sessions + per-turn transcript splitting
agy_root = os.path.join(HOME, ".gemini", "antigravity-cli")
agy_meta = {}
aconn = open_ro(os.path.join(agy_root, "conversation_summaries.db"))
if aconn:
    try:
        for r in aconn.execute("SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, agent_name FROM conversation_summaries"):
            agy_meta[str(r["conversation_id"])] = dict(r)
    except Exception:
        pass
    finally:
        aconn.close()

seen_agy_with_tp = set()
agy_brain = os.path.join(agy_root, "brain")
if os.path.isdir(agy_brain):
    try:
        for cid in os.listdir(agy_brain):
            if cid in botmux_cli_ids:
                continue
            tp = os.path.join(agy_brain, cid, ".system_generated", "logs", "transcript.jsonl")
            if not os.path.isfile(tp):
                continue
            seen_agy_with_tp.add(cid)
            try:
                st = os.stat(tp)
                if SINCE_TS > 0 and st.st_mtime < SINCE_TS:
                    continue
                if st.st_size > 60_000_000:
                    continue
            except Exception:
                continue
            meta = agy_meta.get(cid, {})
            ws = norm_ws(meta.get("workspace_uris"))
            base_title = clean(meta.get("title") or meta.get("preview") or "", 120)
            model = str(meta.get("agent_name") or "Antigravity")
            pending_user = False
            pending_date = ""
            had_asst = False
            first_user_title = ""
            with open(tp, "r", encoding="utf-8", errors="replace") as f:
                for ln in f:
                    if not ln.startswith("{"):
                        continue
                    try:
                        o = json.loads(ln)
                    except Exception:
                        continue
                    ot = o.get("type")
                    ts = parse_ts(o.get("created_at") or o.get("timestamp")) or st.st_mtime
                    if ts < HARD_MIN_TS:
                        continue
                    d = sh_date(ts)
                    if not d:
                        continue
                    if o.get("model"):
                        model = str(o["model"])
                    raw_txt = str(o.get("content") or o.get("text") or "")
                    if (ot == "USER_INPUT" or o.get("source") == "USER") and "<SYSTEM_MESSAGE>" not in raw_txt:
                        prompt = clean(raw_txt, 180)
                        if not prompt:
                            continue
                        if not first_user_title:
                            first_user_title = prompt[:110]
                        if pending_user and had_asst and pending_date:
                            if not since_date or pending_date >= since_date:
                                pb = get_bucket(pending_date, "agy", cid, base_title or first_user_title or cid, ws, model)
                                pb["turnsCompleted"] += 1
                        pending_user = True
                        pending_date = d
                        had_asst = False
                        if not since_date or d >= since_date:
                            b = get_bucket(d, "agy", cid, base_title or first_user_title or cid, ws, model)
                            if not b["samplePrompt"]:
                                b["samplePrompt"] = prompt
                            if ts > b["lastTs"]:
                                b["lastTs"] = ts
                            add_hour(d, "agy", sh_hour(ts), 1)
                    elif ot == "PLANNER_RESPONSE":
                        inp = int(o.get("input_tokens") or 0)
                        outp = int(o.get("output_tokens") or 0)
                        cache = int(o.get("cache_read_tokens") or 0)
                        tot = inp + outp + cache
                        calls = o.get("tool_calls") if isinstance(o.get("tool_calls"), list) else []
                        stripped = raw_txt.strip()
                        has_real_txt = bool(stripped) and stripped not in ("BOTMUX_NOTHING_TO_SEND", "NO_REPLY")
                        st_str = str(o.get("status") or "")
                        is_err = bool(re.search(r"ERROR|FAIL", st_str, re.I))
                        if not since_date or d >= since_date:
                            b = get_bucket(d, "agy", cid, base_title or first_user_title or cid, ws, model)
                            b["tokensTotal"] += tot
                            b["estimatedCostUsd"] += est_cost(model, inp, outp, cache, 0.0, inp + cache)
                            if ts > b["lastTs"]:
                                b["lastTs"] = ts
                            if has_real_txt:
                                b["lastConclusion"] = clean(stripped, 220)
                            if is_err:
                                b["turnsFailed"] += 1
                            elif (not calls) and has_real_txt and st_str != "RUNNING" and pending_user:
                                b["turnsCompleted"] += 1
                        if is_err:
                            pending_user = False
                            had_asst = False
                        elif (not calls) and has_real_txt and st_str != "RUNNING":
                            pending_user = False
                            had_asst = False
                        elif has_real_txt or calls:
                            had_asst = True
            if pending_user and had_asst and pending_date and (not since_date or pending_date >= since_date):
                pb = get_bucket(pending_date, "agy", cid, base_title or first_user_title or cid, ws, model)
                pb["turnsCompleted"] += 1
    except Exception:
        pass

for cid, meta in agy_meta.items():
    if cid in seen_agy_with_tp or cid in botmux_cli_ids:
        continue
    if int(meta.get("step_count") or 0) < 2:
        continue
    ts = parse_ts(meta.get("last_modified_time"))
    if not ts or ts < HARD_MIN_TS:
        continue
    d = sh_date(ts)
    if not d or (since_date and d < since_date):
        continue
    b = get_bucket(d, "agy", cid, clean(meta.get("title") or meta.get("preview") or cid, 120), norm_ws(meta.get("workspace_uris")), str(meta.get("agent_name") or "Antigravity"))
    b["turnsCompleted"] = max(b["turnsCompleted"], 1)
    b["lastTs"] = max(b["lastTs"], ts)
    add_hour(d, "agy", sh_hour(ts), 1)

# 3. Codex sessions (strictly read-only SQLite + thread_history turns)
codex_home = os.path.realpath(os.environ.get("CODEX_HOME") or os.path.join(HOME, ".codex"))
state_dbs = sorted(glob.glob(os.path.join(codex_home, "state_*.sqlite")), key=sqlite_num_key, reverse=True)
if state_dbs:
    cconn = open_ro(state_dbs[0])
    hist_dbs = sorted(glob.glob(os.path.join(codex_home, "thread_history_*.sqlite")), key=sqlite_num_key, reverse=True)
    hconn = open_ro(hist_dbs[0]) if hist_dbs else None
    try:
        if cconn:
            cols = {r[1] for r in cconn.execute("PRAGMA table_info(threads)")}
            sel = [c for c in ("id", "name", "title", "preview", "first_user_message", "cwd", "model", "reasoning_effort", "tokens_used", "rollout_path", "source", "created_at", "updated_at", "updated_at_ms", "archived") if c in cols]
            where_sql = "WHERE COALESCE(archived, 0) = 0" if "archived" in cols else ""
            threads = {}
            for r in cconn.execute(f"SELECT {', '.join(sel)} FROM threads {where_sql}"):
                rd = dict(r)
                tid = str(rd["id"])
                if tid in botmux_cli_ids:
                    continue
                threads[tid] = rd

            turns_by_tid = {}
            if hconn:
                try:
                    t_rows = hconn.execute("SELECT thread_id, status, started_at, completed_at, duration_ms FROM thread_turns")
                    for tr in t_rows:
                        tid = str(tr["thread_id"])
                        if tid not in threads:
                            continue
                        st_v = str(tr["status"] or "")
                        ts = parse_ts(tr["completed_at"] if tr["completed_at"] is not None else tr["started_at"])
                        if not ts or ts < HARD_MIN_TS:
                            continue
                        d = sh_date(ts)
                        if not d:
                            continue
                        dur = int(tr["duration_ms"] or 0)
                        if dur < 0 or dur > 12 * 3600 * 1000:
                            dur = 0
                        turns_by_tid.setdefault(tid, []).append((d, st_v, ts, dur))
                except Exception:
                    pass

            for tid, rd in threads.items():
                ttl = clean(rd.get("name"), 120) or clean(rd.get("title") or rd.get("first_user_message") or rd.get("preview") or tid, 120) or tid
                ws = norm_ws(rd.get("cwd"))
                mdl = str(rd.get("model") or "Codex")
                if rd.get("model") and rd.get("reasoning_effort"):
                    mdl = f"{rd['model']} ({rd['reasoning_effort']})"
                total_tok = int(rd.get("tokens_used") or 0)
                first_prompt = clean(rd.get("first_user_message") or rd.get("preview") or "", 180) or None
                src_str = str(rd.get("source") or "").lower()
                is_subagent = "subagent" in src_str
                uts = parse_ts(rd.get("updated_at_ms") or rd.get("updated_at") or rd.get("created_at"))
                raw_rp = str(rd.get("rollout_path") or "").strip()
                rp = raw_rp if (not raw_rp or os.path.isabs(raw_rp)) else os.path.join(codex_home, raw_rp)
                should_scan_rp = bool(rp) and (
                    SINCE_TS > 0
                    or total_tok >= 50000000
                    or (uts is not None and uts >= NOW - 60 * 86400)
                )
                rollout_res = parse_codex_rollout_daily(rp, mdl) if should_scan_rp else None
                if rollout_res is not None and rollout_res[1] == -1:
                    continue
                rollout_days = rollout_res[0] if (rollout_res and rollout_res[1] > 0) else None

                tlist = turns_by_tid.get(tid)
                day_stats = {}
                total_turns = 0
                if tlist:
                    for d, st_v, ts, dur in tlist:
                        if st_v not in ("completed", "failed", "interrupted"):
                            continue
                        ds = day_stats.setdefault(d, [0, 0, 0, 0.0, []])
                        if st_v == "completed":
                            ds[0] += 1
                            ds[4].append(sh_hour(ts))
                        else:
                            ds[1] += 1
                        ds[2] += dur
                        if ts > ds[3]:
                            ds[3] = ts
                        total_turns += 1

                if rollout_days:
                    all_dates = set(day_stats.keys()) | set(rollout_days.keys())
                    for d in all_dates:
                        if since_date and d < since_date:
                            continue
                        ds = day_stats.get(d)
                        rday = rollout_days.get(d)
                        if not ds and (not rday or rday[0] <= 0):
                            continue
                        b = get_bucket(d, "codex", tid, ttl, ws, mdl)
                        if ds:
                            comp, fail, dur, lts, hrs = ds
                            b["turnsCompleted"] += comp
                            b["turnsFailed"] += fail
                            b["durationMs"] += dur
                            if lts > b["lastTs"]:
                                b["lastTs"] = lts
                            for h in hrs:
                                add_hour(d, "codex", h, 1)
                        elif rday and rday[0] > 0:
                            b["turnsCompleted"] = max(b["turnsCompleted"], 1)
                            if rday[2] > 0:
                                add_hour(d, "codex", sh_hour(rday[2]), 1)
                        if rday:
                            b["tokensTotal"] += int(rday[0])
                            b["estimatedCostUsd"] += float(rday[1])
                            if rday[2] > b["lastTs"]:
                                b["lastTs"] = rday[2]
                        if not b["samplePrompt"] and first_prompt:
                            b["samplePrompt"] = first_prompt
                    continue

                # Guard against parent counter inheritance on forked/subagent threads when rollout is absent or empty
                eff_total_tok = total_tok
                if (
                    (is_subagent and total_tok > 100000000)
                    or (rollout_res is not None and rollout_res[1] == 0 and total_tok > 100000000)
                    or (total_tok / float(max(1, total_turns)) > 250000000)
                ):
                    eff_total_tok = 0

                if total_turns > 0:
                    for d, (comp, fail, dur, lts, hrs) in day_stats.items():
                        if since_date and d < since_date:
                            continue
                        share = (comp + fail) / float(total_turns)
                        dtok = int(round(eff_total_tok * share))
                        b = get_bucket(d, "codex", tid, ttl, ws, mdl)
                        b["turnsCompleted"] += comp
                        b["turnsFailed"] += fail
                        b["tokensTotal"] += dtok
                        b["estimatedCostUsd"] += est_blended(mdl, dtok)
                        b["durationMs"] += dur
                        if not b["samplePrompt"] and first_prompt:
                            b["samplePrompt"] = first_prompt
                        if lts > b["lastTs"]:
                            b["lastTs"] = lts
                        for h in hrs:
                            add_hour(d, "codex", h, 1)
                else:
                    if not uts or uts < HARD_MIN_TS:
                        continue
                    d = sh_date(uts)
                    if not d or (since_date and d < since_date):
                        continue
                    if eff_total_tok <= 0 and not first_prompt:
                        continue
                    b = get_bucket(d, "codex", tid, ttl, ws, mdl)
                    b["turnsCompleted"] += 1
                    b["tokensTotal"] += eff_total_tok
                    b["estimatedCostUsd"] += est_blended(mdl, eff_total_tok)
                    b["samplePrompt"] = first_prompt
                    b["lastTs"] = max(b["lastTs"], uts)
                    add_hour(d, "codex", sh_hour(uts), 1)
    except Exception:
        pass
    finally:
        if cconn:
            cconn.close()
        if hconn:
            hconn.close()

# 4. Claude Code sessions (~/.claude/projects/*/*.jsonl)
claude_dir = os.path.join(HOME, ".claude", "projects")
if os.path.isdir(claude_dir):
    for fp in glob.glob(os.path.join(claude_dir, "*", "*.jsonl")):
        try:
            st = os.stat(fp)
            if st.st_size == 0 or st.st_size > 120_000_000:
                continue
            if SINCE_TS > 0 and st.st_mtime < SINCE_TS:
                continue
            sid = os.path.basename(fp)[:-6]
            if sid in botmux_cli_ids:
                continue
            ws = None
            first_user = ""
            model = "Claude"
            pending = False
            pending_date = ""
            with open(fp, "r", encoding="utf-8", errors="replace") as f:
                for ln in f:
                    if not ln.startswith("{"):
                        continue
                    # Fast string pre-filter skips progress/snapshot/giant tool_result lines without json.loads
                    if '"type":"user"' not in ln and '"type":"assistant"' not in ln and '"type": "user"' not in ln and '"type": "assistant"' not in ln:
                        continue
                    if len(ln) > 200_000:
                        if '"tool_result"' in ln[:2048]:
                            continue
                        tm_m = re.search(r'"timestamp"\s*:\s*"([^"]+)"', ln[:1024])
                        ts = parse_ts(tm_m.group(1)) if tm_m else st.st_mtime
                        if ts and ts >= HARD_MIN_TS:
                            d = sh_date(ts)
                            if d and (not since_date or d >= since_date):
                                b = get_bucket(d, "claude", sid, first_user or sid, ws, model)
                                b["lastTs"] = max(b["lastTs"], ts)
                        continue
                    try:
                        o = json.loads(ln)
                    except Exception:
                        continue
                    if not ws and o.get("cwd"):
                        ws = norm_ws(o.get("cwd"))
                    ot = o.get("type")
                    ts = parse_ts(o.get("timestamp"))
                    if ts is None or ts < HARD_MIN_TS:
                        continue
                    d = sh_date(ts)
                    if not d:
                        continue
                    msg = o.get("message") if isinstance(o.get("message"), dict) else {}
                    if msg.get("model"):
                        model = str(msg["model"])
                    content = msg.get("content")
                    texts = []
                    has_tool_use = False
                    if isinstance(content, str):
                        if content.strip():
                            texts.append(content)
                    elif isinstance(content, list):
                        for blk in content:
                            if isinstance(blk, dict):
                                bt = blk.get("type")
                                if bt == "text" and isinstance(blk.get("text"), str) and blk["text"].strip():
                                    texts.append(blk["text"])
                                elif bt == "tool_use":
                                    has_tool_use = True
                    raw_joined = "\n".join(texts).strip()
                    joined = clean(raw_joined, 200)
                    is_local_cmd = raw_joined.lstrip().startswith((
                        "<command-name>",
                        "<local-command-",
                        "<system-reminder>",
                        "This session is being continued from a previous conversation",
                    ))
                    if ot == "user" and joined and not o.get("isMeta") and not o.get("isSidechain") and not is_local_cmd:
                        if not first_user:
                            first_user = joined[:110]
                        pending = True
                        pending_date = d
                        if not since_date or d >= since_date:
                            b = get_bucket(d, "claude", sid, first_user or sid, ws, model)
                            if not b["samplePrompt"]:
                                b["samplePrompt"] = joined
                            b["lastTs"] = max(b["lastTs"], ts)
                            add_hour(d, "claude", sh_hour(ts), 1)
                    elif ot == "assistant":
                        u = msg.get("usage") if isinstance(msg.get("usage"), dict) else {}
                        raw_inp = int(u.get("input_tokens") or 0)
                        cw = int(u.get("cache_creation_input_tokens") or 0)
                        outp = int(u.get("output_tokens") or 0)
                        cache = int(u.get("cache_read_input_tokens") or 0)
                        tot = raw_inp + cw + outp + cache
                        if not since_date or d >= since_date:
                            b = get_bucket(d, "claude", sid, first_user or sid, ws, model)
                            b["tokensTotal"] += tot
                            b["estimatedCostUsd"] += est_cost(model, raw_inp, outp, cache, cw)
                            b["lastTs"] = max(b["lastTs"], ts)
                            if joined:
                                b["lastConclusion"] = joined
                            if joined and (not has_tool_use) and pending:
                                b["turnsCompleted"] += 1
                        if joined and (not has_tool_use) and pending:
                            pending = False
            if pending and pending_date and (not since_date or pending_date >= since_date):
                b = get_bucket(pending_date, "claude", sid, first_user or sid, ws, model)
                if b["lastConclusion"] or b["tokensTotal"] > 0:
                    b["turnsCompleted"] = max(b["turnsCompleted"], 1)
        except Exception:
            pass

out_days = []
for b in session_days.values():
    if b["turnsCompleted"] == 0 and b["turnsFailed"] == 0 and b["tokensTotal"] == 0:
        continue
    out_days.append({
        "date": b["date"],
        "runtime": b["runtime"],
        "sessionId": b["sessionId"],
        "title": (b["title"] or b["sessionId"])[:120],
        "workspacePath": b["workspacePath"],
        "model": b["model"],
        "turnsCompleted": b["turnsCompleted"],
        "turnsFailed": b["turnsFailed"],
        "tokensTotal": b["tokensTotal"],
        "estimatedCostUsd": round(b["estimatedCostUsd"], 4),
        "durationMs": b["durationMs"],
        "samplePrompt": b["samplePrompt"],
        "lastConclusion": b["lastConclusion"],
        "lastActivityAt": iso_utc(b["lastTs"] or NOW),
    })

out_hourly = [
    [d, rt, h, n]
    for (d, rt, h), n in hourly.items()
    if n > 0
]
raw_json = json.dumps({"ok": True, "sessionDays": out_days, "hourly": out_hourly}, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
sys.stdout.write("GZIP:" + base64.b64encode(gzip.compress(raw_json, compresslevel=6)).decode("ascii") + "\n")
sys.stdout.flush()
`;

export function buildRemoteHistoryScript(sinceTsSec: number): string {
  const safeTs = Number.isFinite(sinceTsSec) && sinceTsSec > 0 ? Math.floor(sinceTsSec) : 0;
  return `SINCE_TS = ${safeTs}\n${REMOTE_HISTORY_PY_BODY}`;
}

export class HistoryService {
  private syncing = false;
  private inflightPromise: Promise<HistorySyncStatus> | null = null;
  private lastLocalSyncAt: string | null = null;
  private lastRemoteSyncAt: string | null = null;
  private lastDurationMs: number | null = null;
  private remoteErrors: Record<string, string> = {};

  constructor(
    private readonly db: AppDatabase,
    private readonly homeDir = os.homedir(),
    private readonly remoteHosts?: RemoteHostService
  ) {
    this.loadMetaFromKv();
  }

  private loadMetaFromKv(): void {
    try {
      const row = this.db.db
        .prepare('SELECT value_json FROM state_kv WHERE key = ?')
        .get('history_sync_meta') as { value_json: string } | undefined;
      if (row) {
        const parsed = JSON.parse(row.value_json) as {
          lastLocalSyncAt?: string | null;
          lastRemoteSyncAt?: string | null;
          lastDurationMs?: number | null;
          remoteErrors?: Record<string, string>;
        };
        this.lastLocalSyncAt = parsed.lastLocalSyncAt ?? null;
        this.lastRemoteSyncAt = parsed.lastRemoteSyncAt ?? null;
        this.lastDurationMs = parsed.lastDurationMs ?? null;
        this.remoteErrors = parsed.remoteErrors ?? {};
      }
    } catch {
      // ignore
    }
  }

  private saveMetaToKv(): void {
    try {
      const now = new Date().toISOString();
      const payload = JSON.stringify({
        lastLocalSyncAt: this.lastLocalSyncAt,
        lastRemoteSyncAt: this.lastRemoteSyncAt,
        lastDurationMs: this.lastDurationMs,
        remoteErrors: this.remoteErrors,
      });
      this.db.db
        .prepare(
          `INSERT INTO state_kv (key, value_json, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
        )
        .run('history_sync_meta', payload, now);
    } catch {
      // ignore
    }
  }

  hasAnyHistory(): boolean {
    const row = this.db.db.prepare('SELECT COUNT(*) AS c FROM history_session_days').get() as {
      c: number;
    };
    return (row?.c ?? 0) > 0;
  }

  getSyncStatus(): HistorySyncStatus {
    const agg = this.db.db
      .prepare(
        'SELECT COUNT(*) AS c, MIN(date) AS min_d, MAX(date) AS max_d FROM history_session_days'
      )
      .get() as { c: number; min_d: string | null; max_d: string | null };
    return {
      syncing: this.syncing,
      lastLocalSyncAt: this.lastLocalSyncAt,
      lastRemoteSyncAt: this.lastRemoteSyncAt,
      lastDurationMs: this.lastDurationMs,
      earliestDate: agg?.min_d ?? null,
      latestDate: agg?.max_d ?? null,
      totalRows: agg?.c ?? 0,
      remoteErrors: { ...this.remoteErrors },
    };
  }

  async syncAll(
    options: { full?: boolean; includeRemote?: boolean; includeGit?: boolean } = {}
  ): Promise<HistorySyncStatus> {
    if (this.inflightPromise) return this.inflightPromise;
    const isEmpty = !this.hasAnyHistory();
    const full = options.full ?? isEmpty;
    const includeRemote = options.includeRemote !== false;
    const includeGit = options.includeGit !== false;

    this.syncing = true;
    const startedMs = Date.now();

    const run = async (): Promise<HistorySyncStatus> => {
      try {
        const sinceDate = full ? '' : toShanghaiDate(Date.now() - 2 * DAY_MS);
        const { sessionDays, hourly } = this.collectLocalHistory(sinceDate);
        this.persistHostBatch('local', sessionDays, hourly, sinceDate, full);
        if (includeGit) {
          await this.syncLocalGitCommits(full ? 180 : 3);
        }
        this.lastLocalSyncAt = new Date().toISOString();

        if (includeRemote && this.remoteHosts) {
          const configs = this.remoteHosts
            .listConfigs()
            .filter((c) => c.enabled && c.sshHost && c.sshHost.trim().length > 0);
          const nextErrors: Record<string, string> = {};
          let anyRemoteOk = false;
          for (const cfg of configs) {
            const hostHasRows =
              ((
                this.db.db
                  .prepare('SELECT COUNT(*) AS c FROM history_session_days WHERE host_id = ?')
                  .get(cfg.id) as { c: number }
              )?.c ?? 0) > 0;
            const hostFull = full || !hostHasRows;
            const hostSinceTs = hostFull ? 0 : Math.floor((Date.now() - 2.5 * DAY_MS) / 1000);
            const hostSinceDate = hostFull ? '' : toShanghaiDate(hostSinceTs * 1000);
            try {
              const script = buildRemoteHistoryScript(hostSinceTs);
              const res = await this.remoteHosts.execSshPython(
                cfg.id,
                script,
                hostFull ? 60_000 : 30_000
              );
              if (!res.ok) {
                nextErrors[cfg.id] = res.error || 'SSH backfill failed';
                continue;
              }
              const trimmedOut = res.stdout.trim();
              const jsonText = trimmedOut.startsWith('GZIP:')
                ? gunzipSync(Buffer.from(trimmedOut.slice(5).trim(), 'base64')).toString('utf8')
                : trimmedOut;
              const parsed = JSON.parse(jsonText) as {
                ok?: boolean;
                sessionDays?: Array<Omit<RawSessionDayRow, 'hostId' | 'hostLabel'>>;
                hourly?: Array<
                  Omit<RawHourlyRow, 'hostId'> | [string, string, number, number]
                >;
              };
              if (!parsed.ok || !Array.isArray(parsed.sessionDays)) {
                nextErrors[cfg.id] = 'Invalid remote history payload';
                continue;
              }
              const rDays: RawSessionDayRow[] = parsed.sessionDays.map((row) => ({
                ...row,
                hostId: cfg.id,
                hostLabel: cfg.label,
              }));
              const rHourly: RawHourlyRow[] = (parsed.hourly ?? []).map((row) =>
                Array.isArray(row)
                  ? { date: row[0], runtime: row[1], hour: row[2], turns: row[3], hostId: cfg.id }
                  : { ...row, hostId: cfg.id }
              );
              this.persistHostBatch(cfg.id, rDays, rHourly, hostSinceDate, hostFull);
              anyRemoteOk = true;
            } catch (err) {
              nextErrors[cfg.id] = err instanceof Error ? err.message.slice(0, 200) : String(err);
            }
          }
          this.remoteErrors = nextErrors;
          if (anyRemoteOk || configs.length === 0) {
            this.lastRemoteSyncAt = new Date().toISOString();
          }
        }
        this.lastDurationMs = Date.now() - startedMs;
        this.saveMetaToKv();
        this.syncing = false;
        return this.getSyncStatus();
      } finally {
        this.syncing = false;
        this.inflightPromise = null;
      }
    };

    this.inflightPromise = run();
    return this.inflightPromise;
  }

  private persistHostBatch(
    hostId: string,
    sessionDays: RawSessionDayRow[],
    hourly: RawHourlyRow[],
    sinceDate: string,
    full: boolean
  ): void {
    const nowIso = new Date().toISOString();
    const db = this.db.db;
    db.exec('BEGIN');
    try {
      // Clear hourly rows in the overwritten window so counts never drift upward on resync
      if (full) {
        db.prepare('DELETE FROM history_hourly_turns WHERE host_id = ?').run(hostId);
      } else if (sinceDate) {
        db.prepare('DELETE FROM history_hourly_turns WHERE host_id = ? AND date >= ?').run(
          hostId,
          sinceDate
        );
      }

      const upsertDay = db.prepare(`
        INSERT INTO history_session_days (
          date, host_id, host_label, runtime, session_id, title, workspace_path, model,
          is_new, is_final_day, turns_completed, turns_failed, tokens_total,
          estimated_cost_usd, duration_ms, sample_prompt, last_conclusion, last_activity_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(date, host_id, runtime, session_id) DO UPDATE SET
          host_label = excluded.host_label,
          title = CASE WHEN excluded.title != '' THEN excluded.title ELSE history_session_days.title END,
          workspace_path = COALESCE(excluded.workspace_path, history_session_days.workspace_path),
          model = COALESCE(excluded.model, history_session_days.model),
          turns_completed = excluded.turns_completed,
          turns_failed = excluded.turns_failed,
          tokens_total = excluded.tokens_total,
          estimated_cost_usd = excluded.estimated_cost_usd,
          duration_ms = excluded.duration_ms,
          sample_prompt = COALESCE(excluded.sample_prompt, history_session_days.sample_prompt),
          last_conclusion = COALESCE(excluded.last_conclusion, history_session_days.last_conclusion),
          last_activity_at = excluded.last_activity_at,
          updated_at = excluded.updated_at
      `);

      for (const r of sessionDays) {
        if (!r.date || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) continue;
        upsertDay.run(
          r.date,
          r.hostId,
          r.hostLabel,
          r.runtime,
          r.sessionId,
          (r.title || r.sessionId).slice(0, 140),
          r.workspacePath,
          r.model,
          Math.max(0, Math.round(r.turnsCompleted)),
          Math.max(0, Math.round(r.turnsFailed)),
          Math.max(0, Math.round(r.tokensTotal)),
          Math.max(0, Number(r.estimatedCostUsd) || 0),
          Math.max(0, Math.round(r.durationMs)),
          r.samplePrompt ? r.samplePrompt.slice(0, 240) : null,
          r.lastConclusion ? r.lastConclusion.slice(0, 260) : null,
          r.lastActivityAt || nowIso,
          nowIso
        );
      }

      const upsertHour = db.prepare(`
        INSERT INTO history_hourly_turns (date, host_id, runtime, hour, turns)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(date, host_id, runtime, hour) DO UPDATE SET turns = excluded.turns
      `);
      for (const h of hourly) {
        if (!h.date || h.turns <= 0) continue;
        upsertHour.run(h.date, h.hostId, h.runtime, h.hour, Math.round(h.turns));
      }

      // Recompute accurate is_new & is_final_day flags for this host (handles resumed multi-day threads)
      db.prepare(`
        WITH bounds AS (
          SELECT runtime, session_id, MIN(date) AS min_d, MAX(date) AS max_d
          FROM history_session_days
          WHERE host_id = ?
          GROUP BY runtime, session_id
        )
        UPDATE history_session_days
        SET
          is_new = CASE
            WHEN date = (
              SELECT min_d FROM bounds
              WHERE bounds.runtime = history_session_days.runtime
                AND bounds.session_id = history_session_days.session_id
            ) THEN 1 ELSE 0 END,
          is_final_day = CASE
            WHEN date = (
              SELECT max_d FROM bounds
              WHERE bounds.runtime = history_session_days.runtime
                AND bounds.session_id = history_session_days.session_id
            ) THEN 1 ELSE 0 END
        WHERE host_id = ?
      `).run(hostId, hostId);

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  private collectLocalHistory(sinceDate: string): {
    sessionDays: RawSessionDayRow[];
    hourly: RawHourlyRow[];
  } {
    const nowMs = Date.now();
    const hardMinMs = nowMs - 365 * DAY_MS;
    const sinceMs = sinceDate ? Date.parse(`${sinceDate}T00:00:00+08:00`) : 0;
    const hostId = 'local';
    const hostLabel = 'Mac 本机';

    const dayMap = new Map<string, RawSessionDayRow & { lastTsMs: number }>();
    const hourMap = new Map<string, number>();

    const addHour = (date: string, runtime: string, hour: number, n = 1) => {
      if (!date || n <= 0) return;
      if (sinceDate && date < sinceDate) return;
      const key = `${date}|${runtime}|${((hour % 24) + 24) % 24}`;
      hourMap.set(key, (hourMap.get(key) ?? 0) + n);
    };

    const getBucket = (
      date: string,
      runtime: string,
      sessionId: string,
      title: string,
      workspacePath: string | null = null,
      model: string | null = null
    ) => {
      const key = `${date}|${runtime}|${sessionId}`;
      let cur = dayMap.get(key);
      if (!cur) {
        cur = {
          date,
          hostId,
          hostLabel,
          runtime,
          sessionId,
          title: title || sessionId,
          workspacePath,
          model,
          turnsCompleted: 0,
          turnsFailed: 0,
          tokensTotal: 0,
          estimatedCostUsd: 0,
          durationMs: 0,
          samplePrompt: null,
          lastConclusion: null,
          lastActivityAt: new Date(nowMs).toISOString(),
          lastTsMs: 0,
        };
        dayMap.set(key, cur);
      } else {
        if (title && (!cur.title || cur.title === sessionId)) cur.title = title;
        if (workspacePath && !cur.workspacePath) cur.workspacePath = workspacePath;
        if (model) cur.model = model;
      }
      return cur;
    };

    // 1. Botmux usage JSONLs (always scan cliSessionIds to keep Botmux<->AGY/Codex dedup accurate;
    // cluster consecutive LLM API step records <= 180s apart into 1 logical user request)
    const botmuxCliIds = new Set<string>();
    const botmuxLastTs = new Map<string, number>();
    const botmuxUsageDir = path.join(this.homeDir, '.botmux', 'usage');
    if (fs.existsSync(botmuxUsageDir)) {
      try {
        const files = fs
          .readdirSync(botmuxUsageDir)
          .filter((f) => f.endsWith('.jsonl'))
          .sort();
        for (const fn of files) {
          const fp = path.join(botmuxUsageDir, fn);
          let content = '';
          try {
            content = fs.readFileSync(fp, 'utf8');
          } catch {
            continue;
          }
          for (const line of content.split('\n')) {
            if (!line.startsWith('{')) continue;
            try {
              const o = JSON.parse(line) as Record<string, unknown>;
              const cliId = o.cliSessionId ?? o.cli_session_id;
              if (typeof cliId === 'string' && cliId) {
                botmuxCliIds.add(cliId);
              }
              const rawTs = o.ts ?? o.timestamp;
              const tsMs =
                typeof rawTs === 'number'
                  ? rawTs > 1e12
                    ? rawTs
                    : rawTs * 1000
                  : typeof rawTs === 'string'
                    ? Date.parse(rawTs)
                    : NaN;
              if (Number.isNaN(tsMs) || tsMs < hardMinMs) continue;
              const d = toShanghaiDate(tsMs);
              if (!d || (sinceDate && d < sinceDate)) continue;
              const sid = String(o.sessionId ?? o.session_id ?? cliId ?? 'botmux');
              const model = String(o.model ?? 'botmux');
              const rawInp = Number(o.inputTokens ?? o.input_tokens ?? 0) || 0;
              const cw = Number(o.cacheCreateTokens ?? o.cache_create_tokens ?? 0) || 0;
              const outp = Number(o.outputTokens ?? o.output_tokens ?? 0) || 0;
              const cache = Number(o.cacheReadTokens ?? o.cache_read_tokens ?? 0) || 0;
              const tot = Number(o.totalTokens ?? o.total_tokens ?? rawInp + cw + outp + cache) || 0;
              const ttl = cleanText(o.title ?? sid, 120) || sid;
              const ws = normalizeWorkspaceUri(String(o.workingDir ?? o.cwd ?? o.workspace ?? ''));
              const b = getBucket(d, 'botmux', sid, ttl, ws, model);
              const bKey = `${d}|${sid}`;
              const prevTs = botmuxLastTs.get(bKey);
              if (prevTs === undefined || Math.abs(tsMs - prevTs) > 180_000) {
                b.turnsCompleted += 1;
                addHour(d, 'botmux', toShanghaiHour(tsMs), 1);
              }
              botmuxLastTs.set(bKey, Math.max(prevTs ?? 0, tsMs));
              b.tokensTotal += tot;
              b.estimatedCostUsd += estimateModelCostUsd(model, rawInp, outp, cache, cw);
              const dur = Number(o.durationMs ?? o.duration_ms ?? 0) || 0;
              if (dur > 0 && dur < 12 * 3600_000) b.durationMs += dur;
              if (tsMs > b.lastTsMs) {
                b.lastTsMs = tsMs;
                b.lastActivityAt = new Date(tsMs).toISOString();
              }
            } catch {
              // ignore malformed line
            }
          }
        }
      } catch {
        // ignore
      }
    }

    // 2. Local AGY (conversation_summaries.db + per-turn transcript.jsonl)
    const agyRoot = path.join(this.homeDir, '.gemini', 'antigravity-cli');
    const agyMeta = new Map<string, Record<string, unknown>>();
    const agyRo = openReadOnlySqlite(path.join(agyRoot, 'conversation_summaries.db'));
    if (agyRo) {
      try {
        const rows = agyRo
          .prepare(
            'SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, agent_name FROM conversation_summaries'
          )
          .all() as Array<Record<string, unknown>>;
        for (const r of rows) {
          agyMeta.set(String(r.conversation_id), r);
        }
      } catch {
        // ignore
      } finally {
        agyRo.close();
      }
    }

    const seenAgyTranscript = new Set<string>();
    const brainDir = path.join(agyRoot, 'brain');
    if (fs.existsSync(brainDir)) {
      try {
        for (const cid of fs.readdirSync(brainDir)) {
          if (botmuxCliIds.has(cid)) continue;
          const tp = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
          if (!fs.existsSync(tp)) continue;
          seenAgyTranscript.add(cid);
          let st: fs.Stats;
          try {
            st = fs.statSync(tp);
          } catch {
            continue;
          }
          if (sinceMs > 0 && st.mtimeMs < sinceMs) continue;
          if (st.size === 0 || st.size > 60_000_000) continue;

          let content = '';
          try {
            content = fs.readFileSync(tp, 'utf8');
          } catch {
            continue;
          }
          const meta = agyMeta.get(cid);
          const ws = normalizeWorkspaceUri(String(meta?.workspace_uris ?? ''));
          const baseTitle = cleanText(meta?.title || meta?.preview || '', 120);
          let model = String(meta?.agent_name || 'Antigravity');
          let pendingUser = false;
          let pendingDate = '';
          let hadAsst = false;
          let firstUserTitle = '';

          for (const line of content.split('\n')) {
            if (!line.startsWith('{')) continue;
            try {
              const o = JSON.parse(line) as {
                type?: string;
                source?: string;
                status?: string;
                model?: string;
                created_at?: string;
                timestamp?: string;
                content?: string;
                text?: string;
                input_tokens?: number;
                output_tokens?: number;
                cache_read_tokens?: number;
                tool_calls?: unknown[];
              };
              const rawTs = o.created_at ?? o.timestamp;
              const parsedMs = rawTs ? Date.parse(rawTs) : NaN;
              const tsMs = Number.isNaN(parsedMs) ? st.mtimeMs : parsedMs;
              if (tsMs < hardMinMs) continue;
              const d = toShanghaiDate(tsMs);
              if (!d) continue;
              if (o.model) model = String(o.model);
              const rawTxt = String(o.content ?? o.text ?? '');

              if (
                (o.type === 'USER_INPUT' || o.source === 'USER') &&
                !rawTxt.includes('<SYSTEM_MESSAGE>')
              ) {
                const prompt = cleanText(rawTxt, 180);
                if (!prompt) continue;
                if (!firstUserTitle) firstUserTitle = prompt.slice(0, 110);
                if (pendingUser && hadAsst && pendingDate && (!sinceDate || pendingDate >= sinceDate)) {
                  const pb = getBucket(
                    pendingDate,
                    'agy',
                    cid,
                    baseTitle || firstUserTitle || cid,
                    ws,
                    model
                  );
                  pb.turnsCompleted += 1;
                }
                pendingUser = true;
                pendingDate = d;
                hadAsst = false;
                if (!sinceDate || d >= sinceDate) {
                  const b = getBucket(d, 'agy', cid, baseTitle || firstUserTitle || cid, ws, model);
                  if (!b.samplePrompt) b.samplePrompt = prompt;
                  if (tsMs > b.lastTsMs) {
                    b.lastTsMs = tsMs;
                    b.lastActivityAt = new Date(tsMs).toISOString();
                  }
                  addHour(d, 'agy', toShanghaiHour(tsMs), 1);
                }
              } else if (o.type === 'PLANNER_RESPONSE') {
                const inp = Number(o.input_tokens ?? 0) || 0;
                const outp = Number(o.output_tokens ?? 0) || 0;
                const cache = Number(o.cache_read_tokens ?? 0) || 0;
                const tot = inp + outp + cache;
                const hasCalls = Array.isArray(o.tool_calls) && o.tool_calls.length > 0;
                const stripped = rawTxt.trim();
                const hasRealTxt =
                  stripped.length > 0 &&
                  stripped !== 'BOTMUX_NOTHING_TO_SEND' &&
                  stripped !== 'NO_REPLY';
                const stStr = String(o.status ?? '');
                const isErr = /ERROR|FAIL/i.test(stStr);

                if (!sinceDate || d >= sinceDate) {
                  const b = getBucket(d, 'agy', cid, baseTitle || firstUserTitle || cid, ws, model);
                  b.tokensTotal += tot;
                  b.estimatedCostUsd += estimateModelCostUsd(model, inp, outp, cache, 0, {
                    singleCallContextTokens: inp + cache,
                  });
                  if (tsMs > b.lastTsMs) {
                    b.lastTsMs = tsMs;
                    b.lastActivityAt = new Date(tsMs).toISOString();
                  }
                  if (hasRealTxt) b.lastConclusion = cleanText(stripped, 220);
                  if (isErr) {
                    b.turnsFailed += 1;
                  } else if (!hasCalls && hasRealTxt && stStr !== 'RUNNING' && pendingUser) {
                    b.turnsCompleted += 1;
                  }
                }
                if (isErr) {
                  pendingUser = false;
                  hadAsst = false;
                } else if (!hasCalls && hasRealTxt && stStr !== 'RUNNING') {
                  pendingUser = false;
                  hadAsst = false;
                } else if (hasRealTxt || hasCalls) {
                  hadAsst = true;
                }
              }
            } catch {
              // ignore malformed line
            }
          }
          if (pendingUser && hadAsst && pendingDate && (!sinceDate || pendingDate >= sinceDate)) {
            const pb = getBucket(
              pendingDate,
              'agy',
              cid,
              baseTitle || firstUserTitle || cid,
              ws,
              model
            );
            pb.turnsCompleted += 1;
          }
        }
      } catch {
        // ignore
      }
    }

    for (const [cid, meta] of agyMeta) {
      if (seenAgyTranscript.has(cid) || botmuxCliIds.has(cid)) continue;
      if ((Number(meta.step_count ?? 0) || 0) < 2) continue;
      const rawTime = String(meta.last_modified_time ?? '');
      if (!rawTime || rawTime.startsWith('0001-')) continue;
      const tsMs = Date.parse(rawTime);
      if (Number.isNaN(tsMs) || tsMs < hardMinMs) continue;
      const d = toShanghaiDate(tsMs);
      if (!d || (sinceDate && d < sinceDate)) continue;
      const b = getBucket(
        d,
        'agy',
        cid,
        cleanText(meta.title || meta.preview || cid, 120) || cid,
        normalizeWorkspaceUri(String(meta.workspace_uris ?? '')),
        String(meta.agent_name || 'Antigravity')
      );
      b.turnsCompleted = Math.max(b.turnsCompleted, 1);
      if (tsMs > b.lastTsMs) {
        b.lastTsMs = tsMs;
        b.lastActivityAt = new Date(tsMs).toISOString();
      }
      addHour(d, 'agy', toShanghaiHour(tsMs), 1);
    }

    // 3. Local Codex (strictly read-only SQLite: state_*.sqlite + thread_history_*.sqlite)
    const codexDir = path.join(this.homeDir, '.codex');
    const statePath =
      findLatestNumericSqlite(codexDir, 'state') ?? path.join(codexDir, 'state_5.sqlite');
    const cRo = openReadOnlySqlite(statePath);
    if (cRo) {
      const histPath = findLatestNumericSqlite(codexDir, 'thread_history');
      const hRo = histPath ? openReadOnlySqlite(histPath) : null;
      try {
        const colRows = cRo.prepare('PRAGMA table_info(threads)').all() as Array<{ name: string }>;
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
          'rollout_path',
          'source',
          'created_at',
          'updated_at',
          'updated_at_ms',
          'archived',
        ].filter((c) => cols.has(c));
        const whereSql = cols.has('archived') ? 'WHERE COALESCE(archived, 0) = 0' : '';
        const tRows = cRo
          .prepare(`SELECT ${wanted.join(', ')} FROM threads ${whereSql}`)
          .all() as Array<Record<string, unknown>>;

        const threads = new Map<string, Record<string, unknown>>();
        for (const r of tRows) {
          const tid = String(r.id);
          if (botmuxCliIds.has(tid)) continue;
          threads.set(tid, r);
        }

        type TurnTuple = { date: string; status: string; tsMs: number; durMs: number };
        const turnsByTid = new Map<string, TurnTuple[]>();
        if (hRo) {
          try {
            const allTurns = hRo
              .prepare(
                'SELECT thread_id, status, started_at, completed_at, duration_ms FROM thread_turns'
              )
              .all() as Array<{
              thread_id: string;
              status: string;
              started_at: number | null;
              completed_at: number | null;
              duration_ms: number | null;
            }>;
            for (const tr of allTurns) {
              const tid = String(tr.thread_id);
              if (!threads.has(tid)) continue;
              const rawT = tr.completed_at ?? tr.started_at;
              if (typeof rawT !== 'number' || rawT <= 0) continue;
              const tsMs = rawT > 1e12 ? rawT : rawT * 1000;
              if (tsMs < hardMinMs) continue;
              const d = toShanghaiDate(tsMs);
              if (!d) continue;
              const rawDur = typeof tr.duration_ms === 'number' ? tr.duration_ms : 0;
              const durMs = rawDur > 0 && rawDur < 12 * 3600_000 ? rawDur : 0;
              const arr = turnsByTid.get(tid);
              const item: TurnTuple = { date: d, status: String(tr.status ?? ''), tsMs, durMs };
              if (arr) arr.push(item);
              else turnsByTid.set(tid, [item]);
            }
          } catch {
            // ignore if table schema differs
          }
        }

        for (const [tid, r] of threads) {
          const cleanName = typeof r.name === 'string' ? cleanText(r.name, 120) : '';
          const title =
            cleanName ||
            cleanText(r.title || r.first_user_message || r.preview || tid, 120) ||
            tid;
          const ws = normalizeWorkspaceUri(String(r.cwd ?? ''));
          const baseModel = r.model ? String(r.model) : 'Codex';
          const model =
            r.model && r.reasoning_effort
              ? `${baseModel} (${String(r.reasoning_effort)})`
              : baseModel;
          const totalTok = Number(r.tokens_used ?? 0) || 0;
          const rawPrompt = String(r.first_user_message || r.preview || '');
          const firstPrompt =
            rawPrompt && !INJECTED_CODEX_USER_RE.test(rawPrompt)
              ? cleanText(rawPrompt, 180) || null
              : null;
          const isSubagent = String(r.source ?? '')
            .toLowerCase()
            .includes('subagent');
          const rawRp = typeof r.rollout_path === 'string' ? r.rollout_path.trim() : '';
          const resolvedRp = rawRp
            ? path.isAbsolute(rawRp)
              ? rawRp
              : path.join(codexDir, rawRp)
            : '';
          const rollout = resolvedRp ? parseCodexRolloutDailyUsage(resolvedRp, model) : null;
          const rolloutDays = rollout && rollout.eventCount > 0 ? rollout.days : null;

          const tlist = turnsByTid.get(tid);
          const perDay = new Map<
            string,
            { comp: number; fail: number; dur: number; lastTs: number; hours: number[] }
          >();
          let totalTurns = 0;
          if (tlist && tlist.length > 0) {
            for (const t of tlist) {
              if (t.status !== 'completed' && t.status !== 'failed' && t.status !== 'interrupted') {
                continue;
              }
              let ds = perDay.get(t.date);
              if (!ds) {
                ds = { comp: 0, fail: 0, dur: 0, lastTs: 0, hours: [] };
                perDay.set(t.date, ds);
              }
              if (t.status === 'completed') {
                ds.comp += 1;
                ds.hours.push(toShanghaiHour(t.tsMs));
              } else {
                ds.fail += 1;
              }
              ds.dur += t.durMs;
              if (t.tsMs > ds.lastTs) ds.lastTs = t.tsMs;
              totalTurns += 1;
            }
          }

          if (rolloutDays) {
            const allDates = new Set<string>([...perDay.keys(), ...rolloutDays.keys()]);
            for (const d of allDates) {
              if (sinceDate && d < sinceDate) continue;
              const ds = perDay.get(d);
              const rday = rolloutDays.get(d);
              if (!ds && (!rday || rday.totalTokens <= 0)) continue;
              const b = getBucket(d, 'codex', tid, title, ws, model);
              if (ds) {
                b.turnsCompleted += ds.comp;
                b.turnsFailed += ds.fail;
                b.durationMs += ds.dur;
                if (ds.lastTs > b.lastTsMs) {
                  b.lastTsMs = ds.lastTs;
                  b.lastActivityAt = new Date(ds.lastTs).toISOString();
                }
                for (const h of ds.hours) addHour(d, 'codex', h, 1);
              } else if (rday && rday.totalTokens > 0) {
                b.turnsCompleted = Math.max(b.turnsCompleted, 1);
                if (rday.lastTsMs > 0) addHour(d, 'codex', toShanghaiHour(rday.lastTsMs), 1);
              }
              if (rday) {
                b.tokensTotal += rday.totalTokens;
                b.estimatedCostUsd += rday.estimatedCostUsd;
                if (rday.lastTsMs > b.lastTsMs) {
                  b.lastTsMs = rday.lastTsMs;
                  b.lastActivityAt = new Date(rday.lastTsMs).toISOString();
                }
              }
              if (!b.samplePrompt && firstPrompt) b.samplePrompt = firstPrompt;
            }
            continue;
          }

          // Guard against inherited parent token counters on forked/subagent threads without a rollout
          const effectiveTotalTok =
            (isSubagent && totalTok > 100_000_000) ||
            (rollout && rollout.eventCount === 0 && totalTok > 100_000_000) ||
            totalTok / Math.max(1, totalTurns) > 250_000_000
              ? 0
              : totalTok;

          if (totalTurns > 0) {
            for (const [d, ds] of perDay) {
              if (sinceDate && d < sinceDate) continue;
              const dtok = Math.round((effectiveTotalTok * (ds.comp + ds.fail)) / totalTurns);
              const b = getBucket(d, 'codex', tid, title, ws, model);
              b.turnsCompleted += ds.comp;
              b.turnsFailed += ds.fail;
              b.tokensTotal += dtok;
              b.estimatedCostUsd += estimateBlendedCostUsd(model, dtok);
              b.durationMs += ds.dur;
              if (!b.samplePrompt && firstPrompt) b.samplePrompt = firstPrompt;
              if (ds.lastTs > b.lastTsMs) {
                b.lastTsMs = ds.lastTs;
                b.lastActivityAt = new Date(ds.lastTs).toISOString();
              }
              for (const h of ds.hours) addHour(d, 'codex', h, 1);
            }
          } else {
            const rawU = Number(r.updated_at_ms || 0) || Number(r.updated_at || r.created_at || 0) * 1000;
            if (!rawU || rawU < hardMinMs) continue;
            const d = toShanghaiDate(rawU);
            if (!d || (sinceDate && d < sinceDate)) continue;
            if (effectiveTotalTok <= 0 && !firstPrompt) continue;
            const b = getBucket(d, 'codex', tid, title, ws, model);
            b.turnsCompleted += 1;
            b.tokensTotal += effectiveTotalTok;
            b.estimatedCostUsd += estimateBlendedCostUsd(model, effectiveTotalTok);
            b.samplePrompt = firstPrompt;
            if (rawU > b.lastTsMs) {
              b.lastTsMs = rawU;
              b.lastActivityAt = new Date(rawU).toISOString();
            }
            addHour(d, 'codex', toShanghaiHour(rawU), 1);
          }
        }
      } catch {
        // ignore
      } finally {
        cRo.close();
        hRo?.close();
      }
    }

    // 4. Local Claude Code (~/.claude/projects/*/*.jsonl)
    const claudeProjects = path.join(this.homeDir, '.claude', 'projects');
    if (fs.existsSync(claudeProjects)) {
      try {
        for (const proj of fs.readdirSync(claudeProjects)) {
          const pdir = path.join(claudeProjects, proj);
          let pstat: fs.Stats;
          try {
            pstat = fs.statSync(pdir);
          } catch {
            continue;
          }
          if (!pstat.isDirectory()) continue;
          for (const fn of fs.readdirSync(pdir)) {
            if (!fn.endsWith('.jsonl')) continue;
            const sid = fn.slice(0, -6);
            if (botmuxCliIds.has(sid)) continue;
            const fp = path.join(pdir, fn);
            let fstat: fs.Stats;
            try {
              fstat = fs.statSync(fp);
            } catch {
              continue;
            }
            if (fstat.size === 0 || fstat.size > 60_000_000) continue;
            if (sinceMs > 0 && fstat.mtimeMs < sinceMs) continue;
            let content = '';
            try {
              content = fs.readFileSync(fp, 'utf8');
            } catch {
              continue;
            }
            let ws: string | null = null;
            let customTitle = '';
            let aiTitle = '';
            let firstUser = '';
            let model = 'Claude';
            let pending = false;
            let pendingDate = '';
            const seenMsgIds = new Set<string>();
            for (const line of content.split('\n')) {
              if (!line.startsWith('{')) continue;
              if (
                !line.includes('"type":"user"') &&
                !line.includes('"type":"assistant"') &&
                !line.includes('"type":"custom-title"') &&
                !line.includes('"type":"ai-title"') &&
                !line.includes('"type": "user"') &&
                !line.includes('"type": "assistant"') &&
                !line.includes('"type": "custom-title"') &&
                !line.includes('"type": "ai-title"')
              ) {
                continue;
              }
              if (line.length > 200_000) continue;
              try {
                const o = JSON.parse(line) as {
                  type?: string;
                  cwd?: string;
                  customTitle?: string;
                  aiTitle?: string;
                  isMeta?: boolean;
                  isSidechain?: boolean;
                  timestamp?: string;
                  message?: {
                    id?: string;
                    model?: string;
                    content?: string | Array<{ type?: string; text?: string }>;
                    usage?: {
                      input_tokens?: number;
                      output_tokens?: number;
                      cache_read_input_tokens?: number;
                      cache_creation_input_tokens?: number;
                    };
                  };
                };
                if (o.type === 'custom-title' && o.customTitle?.trim()) {
                  customTitle = cleanText(o.customTitle, 110);
                  continue;
                }
                if (o.type === 'ai-title' && o.aiTitle?.trim()) {
                  aiTitle = cleanText(o.aiTitle, 110);
                  continue;
                }
                if (!ws && o.cwd) ws = normalizeWorkspaceUri(o.cwd);
                const parsedMs = o.timestamp ? Date.parse(o.timestamp) : NaN;
                if (Number.isNaN(parsedMs) || parsedMs < hardMinMs) continue;
                const tsMs = parsedMs;
                const d = toShanghaiDate(tsMs);
                if (!d) continue;
                const msg = o.message;
                if (msg?.model && (msg.model !== '<synthetic>' || model === 'Claude')) {
                  model = msg.model;
                }
                const texts: string[] = [];
                let hasToolUse = false;
                if (typeof msg?.content === 'string') {
                  if (msg.content.trim()) texts.push(msg.content);
                } else if (Array.isArray(msg?.content)) {
                  for (const blk of msg.content) {
                    if (blk?.type === 'text' && blk.text?.trim()) texts.push(blk.text);
                    else if (blk?.type === 'tool_use') hasToolUse = true;
                  }
                }
                const rawJoined = texts.join('\n').trim();
                const joined = cleanText(rawJoined, 200);
                const isLocalCmd = /^(?:<command-name>|<local-command-|<system-reminder>|This session is being continued from a previous conversation)/i.test(
                  rawJoined
                );
                const bestTitle = customTitle || aiTitle || firstUser || sid;
                if (o.type === 'user' && joined && !o.isMeta && !o.isSidechain && !isLocalCmd) {
                  if (!firstUser) firstUser = joined.slice(0, 110);
                  pending = true;
                  pendingDate = d;
                  if (!sinceDate || d >= sinceDate) {
                    const b = getBucket(d, 'claude', sid, customTitle || aiTitle || firstUser || sid, ws, model);
                    if (!b.samplePrompt) b.samplePrompt = joined;
                    if (tsMs > b.lastTsMs) {
                      b.lastTsMs = tsMs;
                      b.lastActivityAt = new Date(tsMs).toISOString();
                    }
                    addHour(d, 'claude', toShanghaiHour(tsMs), 1);
                  }
                } else if (o.type === 'assistant') {
                  const u = msg?.usage;
                  const msgId = typeof msg?.id === 'string' ? msg.id : '';
                  const countUsage = Boolean(u) && (!msgId || !seenMsgIds.has(msgId));
                  if (countUsage && msgId) seenMsgIds.add(msgId);
                  const rawInp = countUsage ? Number(u?.input_tokens ?? 0) || 0 : 0;
                  const cw = countUsage ? Number(u?.cache_creation_input_tokens ?? 0) || 0 : 0;
                  const outp = countUsage ? Number(u?.output_tokens ?? 0) || 0 : 0;
                  const cache = countUsage ? Number(u?.cache_read_input_tokens ?? 0) || 0 : 0;
                  const tot = rawInp + cw + outp + cache;
                  if (!sinceDate || d >= sinceDate) {
                    const b = getBucket(d, 'claude', sid, bestTitle, ws, model);
                    b.tokensTotal += tot;
                    b.estimatedCostUsd += estimateModelCostUsd(model, rawInp, outp, cache, cw);
                    if (tsMs > b.lastTsMs) {
                      b.lastTsMs = tsMs;
                      b.lastActivityAt = new Date(tsMs).toISOString();
                    }
                    if (joined) b.lastConclusion = joined;
                    if (joined && !hasToolUse && pending) {
                      b.turnsCompleted += 1;
                    }
                  }
                  if (joined && !hasToolUse && pending) pending = false;
                }
              } catch {
                // ignore
              }
            }
            if (customTitle || aiTitle) {
              const preferred = customTitle || aiTitle;
              for (const b of dayMap.values()) {
                if (b.runtime === 'claude' && b.sessionId === sid) {
                  b.title = preferred;
                }
              }
            }
            if (pending && pendingDate && (!sinceDate || pendingDate >= sinceDate)) {
              const b = getBucket(pendingDate, 'claude', sid, customTitle || aiTitle || firstUser || sid, ws, model);
              if (b.lastConclusion || b.tokensTotal > 0) {
                b.turnsCompleted = Math.max(b.turnsCompleted, 1);
              }
            }
          }
        }
      } catch {
        // ignore
      }
    }

    const sessionDays: RawSessionDayRow[] = [];
    for (const b of dayMap.values()) {
      if (b.turnsCompleted === 0 && b.turnsFailed === 0 && b.tokensTotal === 0) continue;
      sessionDays.push({
        date: b.date,
        hostId: b.hostId,
        hostLabel: b.hostLabel,
        runtime: b.runtime,
        sessionId: b.sessionId,
        title: b.title,
        workspacePath: b.workspacePath,
        model: b.model,
        turnsCompleted: b.turnsCompleted,
        turnsFailed: b.turnsFailed,
        tokensTotal: b.tokensTotal,
        estimatedCostUsd: Math.round(b.estimatedCostUsd * 10000) / 10000,
        durationMs: b.durationMs,
        samplePrompt: b.samplePrompt,
        lastConclusion: b.lastConclusion,
        lastActivityAt: b.lastActivityAt,
      });
    }

    const hourly: RawHourlyRow[] = [];
    for (const [key, turns] of hourMap) {
      if (turns <= 0) continue;
      const [date, runtime, hourStr] = key.split('|');
      hourly.push({ date, hostId, runtime, hour: Number(hourStr), turns });
    }
    return { sessionDays, hourly };
  }

  private async syncLocalGitCommits(lookbackDays: number): Promise<void> {
    const wsRows = this.db.db
      .prepare(
        `SELECT DISTINCT workspace_path AS wp FROM (
           SELECT workspace_path FROM history_session_days WHERE host_id = 'local' AND workspace_path IS NOT NULL
           UNION
           SELECT workspace_path FROM sessions WHERE id NOT LIKE 'remote:%' AND workspace_path IS NOT NULL
         ) LIMIT 60`
      )
      .all() as Array<{ wp: string }>;

    const homeResolved = path.resolve(this.homeDir);
    const candidateDirs = new Set<string>();
    for (const row of wsRows) {
      if (row.wp) candidateDirs.add(row.wp);
    }
    // Also discover direct Git repos under ~/projects (handles sessions started from $HOME)
    const projectsDir = path.join(this.homeDir, 'projects');
    if (fs.existsSync(projectsDir)) {
      try {
        for (const name of fs.readdirSync(projectsDir)) {
          const full = path.join(projectsDir, name);
          if (fs.existsSync(path.join(full, '.git'))) {
            candidateDirs.add(full);
          }
        }
      } catch {
        // ignore
      }
    }

    const repoRoots = new Set<string>();
    for (const dir of candidateDirs) {
      if (!dir || !fs.existsSync(dir)) continue;
      const topRes = await runExecFile('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
        timeoutMs: 1800,
      });
      if (!topRes.ok || !topRes.stdout.trim()) continue;
      const root = path.resolve(topRes.stdout.trim());
      if (root === '/' || root === homeResolved) continue;
      repoRoots.add(root);
      if (repoRoots.size >= 40) break;
    }
    if (repoRoots.size === 0) return;

    const sinceStr = `${addDays(toShanghaiDate(Date.now()), -Math.max(1, lookbackDays))} 00:00:00`;
    const upsertCommit = this.db.db.prepare(`
      INSERT OR REPLACE INTO history_git_commits (
        date, host_id, repo_name, repo_path, commit_hash, subject, committed_at, author
      ) VALUES (?, 'local', ?, ?, ?, ?, ?, ?)
    `);

    const collected: Array<[string, string, string, string, string, string, string]> = [];
    const rootsArr = Array.from(repoRoots);
    const batchSize = 4;
    for (let i = 0; i < rootsArr.length; i += batchSize) {
      const slice = rootsArr.slice(i, i + batchSize);
      await Promise.all(
        slice.map(async (root) => {
          const emailRes = await runExecFile('git', ['-C', root, 'config', 'user.email'], {
            timeoutMs: 1200,
          });
          const authorEmail = emailRes.ok ? emailRes.stdout.trim() : '';
          const args = [
            '-C',
            root,
            'log',
            `--since=${sinceStr}`,
            '--no-merges',
            '--pretty=format:%h\x1f%aI\x1f%an\x1f%s',
            '-n',
            '600',
          ];
          if (authorEmail) {
            args.push(`--author=${authorEmail}`);
          }
          const logRes = await runExecFile('git', args, { timeoutMs: 3000 });
          if (!logRes.ok || !logRes.stdout.trim()) return;
          const repoName = path.basename(root);
          for (const ln of logRes.stdout.split('\n')) {
            const parts = ln.split('\x1f');
            if (parts.length < 4) continue;
            const [hash, isoTime, author, subject] = parts;
            const ms = Date.parse(isoTime);
            if (!hash || Number.isNaN(ms)) continue;
            const date = toShanghaiDate(ms);
            if (!date) continue;
            collected.push([
              date,
              repoName,
              root,
              hash.trim(),
              subject.trim().slice(0, 200),
              isoTime.trim(),
              author.trim().slice(0, 80),
            ]);
          }
        })
      );
    }

    if (collected.length === 0) return;
    this.db.db.exec('BEGIN');
    try {
      for (const c of collected) {
        upsertCommit.run(...c);
      }
      this.db.db.exec('COMMIT');
    } catch (err) {
      this.db.db.exec('ROLLBACK');
      throw err;
    }
  }

  getOverview(params: {
    range?: string;
    hostId?: string;
    runtime?: string;
  } = {}): HistoryOverviewResponse {
    const validRanges: HistoryRangeKey[] = ['7d', '30d', '90d', '180d', 'all'];
    const range: HistoryRangeKey = validRanges.includes(params.range as HistoryRangeKey)
      ? (params.range as HistoryRangeKey)
      : '30d';
    const hostId = params.hostId && params.hostId !== 'all' ? params.hostId : 'all';
    const runtime = params.runtime && params.runtime !== 'all' ? params.runtime : 'all';

    const today = toShanghaiDate(Date.now());
    const bounds = this.db.db
      .prepare('SELECT MIN(date) AS min_d, MAX(date) AS max_d FROM history_session_days')
      .get() as { min_d: string | null; max_d: string | null };

    const endDate = today;
    let startDate = addDays(today, -29);
    if (range === '7d') startDate = addDays(today, -6);
    else if (range === '30d') startDate = addDays(today, -29);
    else if (range === '90d') startDate = addDays(today, -89);
    else if (range === '180d') startDate = addDays(today, -179);
    else if (range === 'all') {
      startDate = bounds?.min_d && bounds.min_d <= today ? bounds.min_d : addDays(today, -29);
    }

    // Available hosts & runtimes (from full persisted dataset + configured remote hosts)
    const hostLabelMap = new Map<string, string>([['local', 'Mac 本机']]);
    for (const cfg of this.remoteHosts?.listConfigs() ?? []) {
      hostLabelMap.set(cfg.id, cfg.label);
    }
    const dbHosts = this.db.db
      .prepare('SELECT DISTINCT host_id, host_label FROM history_session_days ORDER BY host_id')
      .all() as Array<{ host_id: string; host_label: string }>;
    for (const h of dbHosts) {
      if (!hostLabelMap.has(h.host_id)) hostLabelMap.set(h.host_id, h.host_label);
    }
    const availableHosts = Array.from(hostLabelMap.entries())
      .map(([id, label]) => ({ id, label, isLocal: id === 'local' }))
      .sort((a, b) => (a.isLocal ? -1 : b.isLocal ? 1 : a.label.localeCompare(b.label)));

    const dbRuntimes = this.db.db
      .prepare('SELECT DISTINCT runtime FROM history_session_days ORDER BY runtime')
      .all() as Array<{ runtime: string }>;
    const availableRuntimes = dbRuntimes.map((r) => ({
      id: r.runtime,
      label: RUNTIME_LABELS[r.runtime] ?? r.runtime,
    }));

    const filterClauses: string[] = [];
    const filterArgs: Array<string | number> = [];
    if (hostId !== 'all') {
      filterClauses.push('host_id = ?');
      filterArgs.push(hostId);
    }
    if (runtime !== 'all') {
      filterClauses.push('runtime = ?');
      filterArgs.push(runtime);
    }
    const baseWhere = filterClauses.length > 0 ? `WHERE ${filterClauses.join(' AND ')}` : '';
    const rangeWhere = `WHERE date >= ? AND date <= ?${
      filterClauses.length > 0 ? ` AND ${filterClauses.join(' AND ')}` : ''
    }`;
    const rangeArgs: Array<string | number> = [startDate, endDate, ...filterArgs];

    // Daily rows in selected range
    const rawRows = this.db.db
      .prepare(
        `SELECT date, host_id, host_label, runtime, session_id, workspace_path,
                is_new, is_final_day, turns_completed, turns_failed,
                tokens_total, estimated_cost_usd, duration_ms
         FROM history_session_days
         ${rangeWhere}`
      )
      .all(...rangeArgs) as Array<{
      date: string;
      host_id: string;
      host_label: string;
      runtime: string;
      session_id: string;
      workspace_path: string | null;
      is_new: number;
      is_final_day: number;
      turns_completed: number;
      turns_failed: number;
      tokens_total: number;
      estimated_cost_usd: number;
      duration_ms: number;
    }>;

    const allDates = enumerateDates(startDate, endDate);
    const dailyMap = new Map<string, HistoryDailyPoint>();
    for (const d of allDates) {
      dailyMap.set(d, {
        date: d,
        activeSessions: 0,
        newSessions: 0,
        completedSessions: 0,
        completedTurns: 0,
        failedTurns: 0,
        tasksDone: 0,
        inboxAcked: 0,
        gitCommits: 0,
        tokensTotal: 0,
        estimatedCostUsd: 0,
        activeDurationMs: 0,
        realHeals: 0,
        byRuntime: {},
        byHost: {},
      });
    }

    const distinctSessionKeys = new Set<string>();
    const rtAgg = new Map<
      string,
      {
        sessions: Set<string>;
        days: Set<string>;
        turns: number;
        failed: number;
        tokens: number;
        cost: number;
        dur: number;
      }
    >();
    const hostAgg = new Map<
      string,
      {
        label: string;
        sessions: Set<string>;
        days: Set<string>;
        turns: number;
        failed: number;
        tokens: number;
        cost: number;
        dur: number;
      }
    >();
    const projAgg = new Map<
      string,
      {
        workspacePath: string;
        projectName: string;
        hostLabel: string;
        days: Set<string>;
        sessions: Set<string>;
        turns: number;
        tokens: number;
        lastDate: string;
      }
    >();

    let totalCompletedTurns = 0;
    let totalFailedTurns = 0;
    let newSessions = 0;
    let completedSessions = 0;
    let tokensTotal = 0;
    let estimatedCostUsd = 0;
    let activeDurationMs = 0;

    for (const r of rawRows) {
      const pt = dailyMap.get(r.date);
      if (!pt) continue;
      const skey = `${r.host_id}:${r.runtime}:${r.session_id}`;
      distinctSessionKeys.add(skey);

      pt.activeSessions += 1;
      pt.newSessions += r.is_new;
      pt.completedSessions += r.is_final_day;
      pt.completedTurns += r.turns_completed;
      pt.failedTurns += r.turns_failed;
      pt.tokensTotal += r.tokens_total;
      pt.estimatedCostUsd = Math.round((pt.estimatedCostUsd + r.estimated_cost_usd) * 1000) / 1000;
      pt.activeDurationMs += r.duration_ms;

      const rtSlot = pt.byRuntime[r.runtime] ?? { sessions: 0, turns: 0, tokens: 0 };
      rtSlot.sessions += 1;
      rtSlot.turns += r.turns_completed;
      rtSlot.tokens += r.tokens_total;
      pt.byRuntime[r.runtime] = rtSlot;

      const hSlot = pt.byHost[r.host_id] ?? { sessions: 0, turns: 0, tokens: 0 };
      hSlot.sessions += 1;
      hSlot.turns += r.turns_completed;
      hSlot.tokens += r.tokens_total;
      pt.byHost[r.host_id] = hSlot;

      totalCompletedTurns += r.turns_completed;
      totalFailedTurns += r.turns_failed;
      newSessions += r.is_new;
      completedSessions += r.is_final_day;
      tokensTotal += r.tokens_total;
      estimatedCostUsd += r.estimated_cost_usd;
      activeDurationMs += r.duration_ms;

      let ra = rtAgg.get(r.runtime);
      if (!ra) {
        ra = { sessions: new Set(), days: new Set(), turns: 0, failed: 0, tokens: 0, cost: 0, dur: 0 };
        rtAgg.set(r.runtime, ra);
      }
      ra.sessions.add(skey);
      ra.days.add(r.date);
      ra.turns += r.turns_completed;
      ra.failed += r.turns_failed;
      ra.tokens += r.tokens_total;
      ra.cost += r.estimated_cost_usd;
      ra.dur += r.duration_ms;

      let ha = hostAgg.get(r.host_id);
      if (!ha) {
        ha = {
          label: hostLabelMap.get(r.host_id) ?? r.host_label,
          sessions: new Set(),
          days: new Set(),
          turns: 0,
          failed: 0,
          tokens: 0,
          cost: 0,
          dur: 0,
        };
        hostAgg.set(r.host_id, ha);
      }
      ha.sessions.add(skey);
      ha.days.add(r.date);
      ha.turns += r.turns_completed;
      ha.failed += r.turns_failed;
      ha.tokens += r.tokens_total;
      ha.cost += r.estimated_cost_usd;
      ha.dur += r.duration_ms;

      if (r.workspace_path) {
        const pName = deriveProjectName(r.workspace_path) ?? r.workspace_path;
        const pKey = `${r.host_id}::${r.workspace_path}`;
        let pa = projAgg.get(pKey);
        if (!pa) {
          pa = {
            workspacePath: r.workspace_path,
            projectName: pName,
            hostLabel: hostLabelMap.get(r.host_id) ?? r.host_label,
            days: new Set(),
            sessions: new Set(),
            turns: 0,
            tokens: 0,
            lastDate: r.date,
          };
          projAgg.set(pKey, pa);
        }
        pa.days.add(r.date);
        pa.sessions.add(skey);
        pa.turns += r.turns_completed;
        pa.tokens += r.tokens_total;
        if (r.date > pa.lastDate) pa.lastDate = r.date;
      }
    }

    // Git commits (local)
    const commitsByRepoPath = new Map<string, number>();
    let gitCommitsTotal = 0;
    if ((hostId === 'all' || hostId === 'local') && runtime === 'all') {
      const cRows = this.db.db
        .prepare(
          `SELECT date, repo_path, COUNT(*) AS c
           FROM history_git_commits
           WHERE date >= ? AND date <= ?
           GROUP BY date, repo_path`
        )
        .all(startDate, endDate) as Array<{ date: string; repo_path: string; c: number }>;
      for (const cr of cRows) {
        const pt = dailyMap.get(cr.date);
        if (pt) pt.gitCommits += cr.c;
        gitCommitsTotal += cr.c;
        commitsByRepoPath.set(cr.repo_path, (commitsByRepoPath.get(cr.repo_path) ?? 0) + cr.c);
      }
    }

    // Tasks Done, Inbox Acked, Real Heals (global/local control-plane metrics)
    let tasksDoneTotal = 0;
    let inboxAckedTotal = 0;
    let realHealsTotal = 0;
    if (hostId === 'all' || hostId === 'local') {
      const tdRows = this.db.db
        .prepare(
          `SELECT substr(datetime(updated_at, '+8 hours'), 1, 10) AS d, COUNT(*) AS c
           FROM tasks
           WHERE status = 'Done'
           GROUP BY d`
        )
        .all() as Array<{ d: string; c: number }>;
      for (const r of tdRows) {
        const pt = dailyMap.get(r.d);
        if (pt) {
          pt.tasksDone += r.c;
          tasksDoneTotal += r.c;
        }
      }

      const ackRows = this.db.db
        .prepare(
          `SELECT substr(datetime(created_at, '+8 hours'), 1, 10) AS d, COUNT(*) AS c
           FROM inbox_acks
           GROUP BY d`
        )
        .all() as Array<{ d: string; c: number }>;
      for (const r of ackRows) {
        const pt = dailyMap.get(r.d);
        if (pt) {
          pt.inboxAcked += r.c;
          inboxAckedTotal += r.c;
        }
      }

      const healRows = this.db.db
        .prepare(
          `SELECT substr(datetime(created_at, '+8 hours'), 1, 10) AS d, COUNT(*) AS c
           FROM heal_actions
           WHERE level IN ('L1','L2')
             AND action_kind NOT IN ('probe_stalled_session', 'diagnose_runtime_logs')
             AND status IN ('executed','approved')
           GROUP BY d`
        )
        .all() as Array<{ d: string; c: number }>;
      for (const r of healRows) {
        const pt = dailyMap.get(r.d);
        if (pt) {
          pt.realHeals += r.c;
          realHealsTotal += r.c;
        }
      }
    }

    const dailySeries = allDates.map((d) => dailyMap.get(d)!);
    let activeDays = 0;
    let peakDay: { date: string; completedTurns: number; activeSessions: number } | null = null;
    for (const pt of dailySeries) {
      if (pt.activeSessions > 0 || pt.completedTurns > 0 || pt.gitCommits > 0) {
        activeDays += 1;
      }
      if (
        pt.completedTurns > 0 &&
        (!peakDay ||
          pt.completedTurns > peakDay.completedTurns ||
          (pt.completedTurns === peakDay.completedTurns && pt.activeSessions > peakDay.activeSessions))
      ) {
        peakDay = {
          date: pt.date,
          completedTurns: pt.completedTurns,
          activeSessions: pt.activeSessions,
        };
      }
    }

    // 180-day heatmap (always spans 180 days so user can click any historical day)
    const heatStart = addDays(today, -179);
    const heatDates = enumerateDates(heatStart, today);
    const heatMap = new Map<string, HistoryHeatmapCell>();
    for (const d of heatDates) {
      heatMap.set(d, { date: d, activeSessions: 0, completedTurns: 0, gitCommits: 0, tokensTotal: 0 });
    }
    const heatRows = this.db.db
      .prepare(
        `SELECT date, COUNT(*) AS sess, SUM(turns_completed) AS turns, SUM(tokens_total) AS tok
         FROM history_session_days
         WHERE date >= ? AND date <= ?${
           filterClauses.length > 0 ? ` AND ${filterClauses.join(' AND ')}` : ''
         }
         GROUP BY date`
      )
      .all(heatStart, today, ...filterArgs) as Array<{
      date: string;
      sess: number;
      turns: number;
      tok: number;
    }>;
    for (const hr of heatRows) {
      const cell = heatMap.get(hr.date);
      if (cell) {
        cell.activeSessions = hr.sess || 0;
        cell.completedTurns = hr.turns || 0;
        cell.tokensTotal = hr.tok || 0;
      }
    }
    if ((hostId === 'all' || hostId === 'local') && runtime === 'all') {
      const hcRows = this.db.db
        .prepare(
          `SELECT date, COUNT(*) AS c FROM history_git_commits WHERE date >= ? AND date <= ? GROUP BY date`
        )
        .all(heatStart, today) as Array<{ date: string; c: number }>;
      for (const cr of hcRows) {
        const cell = heatMap.get(cr.date);
        if (cell) cell.gitCommits = cr.c || 0;
      }
    }

    // Streaks over all persisted history (matching current host/runtime filter)
    const streakRows = this.db.db
      .prepare(
        `SELECT DISTINCT date FROM history_session_days ${baseWhere} ORDER BY date ASC`
      )
      .all(...filterArgs) as Array<{ date: string }>;
    const streaks = computeStreaks(
      streakRows.map((r) => r.date),
      today
    );

    // 24h distribution in selected range
    const hourlyBuckets = Array.from({ length: 24 }, (_, hour) => ({ hour, turns: 0 }));
    const hRows = this.db.db
      .prepare(
        `SELECT hour, SUM(turns) AS t
         FROM history_hourly_turns
         ${rangeWhere}
         GROUP BY hour`
      )
      .all(...rangeArgs) as Array<{ hour: number; t: number }>;
    for (const hr of hRows) {
      if (hr.hour >= 0 && hr.hour < 24) {
        hourlyBuckets[hr.hour].turns = hr.t || 0;
      }
    }

    const byRuntime: HistoryBreakdownRow[] = Array.from(rtAgg.entries())
      .map(([key, v]) => ({
        key,
        label: RUNTIME_LABELS[key] ?? key,
        sessions: v.sessions.size,
        activeDays: v.days.size,
        completedTurns: v.turns,
        failedTurns: v.failed,
        tokensTotal: v.tokens,
        estimatedCostUsd: Math.round(v.cost * 100) / 100,
        activeDurationMs: v.dur,
      }))
      .sort((a, b) => b.completedTurns - a.completedTurns || b.sessions - a.sessions);

    const byHost: HistoryBreakdownRow[] = Array.from(hostAgg.entries())
      .map(([key, v]) => ({
        key,
        label: v.label,
        sessions: v.sessions.size,
        activeDays: v.days.size,
        completedTurns: v.turns,
        failedTurns: v.failed,
        tokensTotal: v.tokens,
        estimatedCostUsd: Math.round(v.cost * 100) / 100,
        activeDurationMs: v.dur,
      }))
      .sort((a, b) => b.completedTurns - a.completedTurns || b.sessions - a.sessions);

    const topProjects: HistoryProjectRow[] = Array.from(projAgg.values())
      .map((p) => {
        let commits = 0;
        for (const [rpath, cnt] of commitsByRepoPath) {
          if (p.workspacePath === rpath || p.workspacePath.startsWith(rpath + path.sep)) {
            commits += cnt;
          }
        }
        return {
          workspacePath: p.workspacePath,
          projectName: p.projectName,
          hostLabel: p.hostLabel,
          activeDays: p.days.size,
          sessions: p.sessions.size,
          completedTurns: p.turns,
          tokensTotal: p.tokens,
          gitCommits: commits,
          lastDate: p.lastDate,
        };
      })
      .sort((a, b) => b.completedTurns - a.completedTurns || b.sessions - a.sessions)
      .slice(0, 12);

    const attempts = totalCompletedTurns + totalFailedTurns;
    const successRatePercent =
      attempts > 0 ? Math.round((totalCompletedTurns / attempts) * 1000) / 10 : 100;

    return {
      generatedAt: new Date().toISOString(),
      timezone: TZ,
      range,
      startDate,
      endDate,
      hostId,
      runtime,
      availableHosts,
      availableRuntimes,
      summary: {
        totalCompletedTurns,
        totalFailedTurns,
        successRatePercent,
        distinctSessions: distinctSessionKeys.size,
        sessionDays: rawRows.length,
        newSessions,
        completedSessions,
        tasksDone: tasksDoneTotal,
        inboxAcked: inboxAckedTotal,
        gitCommits: gitCommitsTotal,
        tokensTotal,
        estimatedCostUsd: Math.round(estimatedCostUsd * 100) / 100,
        activeDurationMs,
        realHeals: realHealsTotal,
        activeDays,
        totalDays: allDates.length,
        avgTurnsPerActiveDay:
          activeDays > 0 ? Math.round((totalCompletedTurns / activeDays) * 10) / 10 : 0,
        avgSessionsPerActiveDay:
          activeDays > 0 ? Math.round((rawRows.length / activeDays) * 10) / 10 : 0,
        currentStreakDays: streaks.currentStreakDays,
        longestStreakDays: streaks.longestStreakDays,
        peakDay,
      },
      dailySeries,
      heatmap: heatDates.map((d) => heatMap.get(d)!),
      hourlyDistribution: hourlyBuckets,
      byRuntime,
      byHost,
      topProjects,
      syncStatus: this.getSyncStatus(),
    };
  }

  getDayDetail(
    dateStr: string,
    params: { hostId?: string; runtime?: string } = {}
  ): HistoryDayDetailResponse {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : toShanghaiDate(Date.now());
    const hostId = params.hostId && params.hostId !== 'all' ? params.hostId : 'all';
    const runtime = params.runtime && params.runtime !== 'all' ? params.runtime : 'all';

    const clauses = ['date = ?'];
    const args: Array<string> = [date];
    if (hostId !== 'all') {
      clauses.push('host_id = ?');
      args.push(hostId);
    }
    if (runtime !== 'all') {
      clauses.push('runtime = ?');
      args.push(runtime);
    }

    const rows = this.db.db
      .prepare(
        `SELECT date, host_id, host_label, runtime, session_id, title, workspace_path, model,
                is_new, is_final_day, turns_completed, turns_failed, tokens_total,
                estimated_cost_usd, duration_ms, sample_prompt, last_conclusion, last_activity_at
         FROM history_session_days
         WHERE ${clauses.join(' AND ')}
         ORDER BY turns_completed DESC, tokens_total DESC, last_activity_at DESC`
      )
      .all(...args) as Array<{
      date: string;
      host_id: string;
      host_label: string;
      runtime: RuntimeKind;
      session_id: string;
      title: string;
      workspace_path: string | null;
      model: string | null;
      is_new: number;
      is_final_day: number;
      turns_completed: number;
      turns_failed: number;
      tokens_total: number;
      estimated_cost_usd: number;
      duration_ms: number;
      sample_prompt: string | null;
      last_conclusion: string | null;
      last_activity_at: string;
    }>;

    const sessions: HistorySessionDayItem[] = rows.map((r) => ({
      date: r.date,
      hostId: r.host_id,
      hostLabel: r.host_label,
      runtime: r.runtime,
      sessionId: r.host_id === 'local' ? `${r.runtime}:${r.session_id}` : `remote:${r.host_id}:${r.runtime}:${r.session_id}`,
      title: r.title,
      workspacePath: r.workspace_path,
      projectName: deriveProjectName(r.workspace_path),
      model: r.model,
      isNew: r.is_new === 1,
      isFinalDay: r.is_final_day === 1,
      turnsCompleted: r.turns_completed,
      turnsFailed: r.turns_failed,
      tokensTotal: r.tokens_total,
      estimatedCostUsd: Math.round(r.estimated_cost_usd * 1000) / 1000,
      durationMs: r.duration_ms,
      samplePrompt: r.sample_prompt,
      lastConclusion: r.last_conclusion,
      lastActivityAt: r.last_activity_at,
    }));

    const commits =
      hostId === 'all' || hostId === 'local'
        ? (
            this.db.db
              .prepare(
                `SELECT repo_name, commit_hash, subject, committed_at, author
                 FROM history_git_commits
                 WHERE date = ?
                 ORDER BY committed_at DESC
                 LIMIT 80`
              )
              .all(date) as Array<{
              repo_name: string;
              commit_hash: string;
              subject: string;
              committed_at: string;
              author: string | null;
            }>
          ).map((c) => {
            const ms = Date.parse(c.committed_at);
            const time = Number.isNaN(ms)
              ? ''
              : new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(11, 16);
            return {
              repoName: c.repo_name,
              hash: c.commit_hash,
              subject: c.subject,
              time,
              author: c.author ?? undefined,
            };
          })
        : [];

    const tasksDoneList =
      hostId === 'all' || hostId === 'local'
        ? (
            this.db.db
              .prepare(
                `SELECT id, title, priority, category, updated_at
                 FROM tasks
                 WHERE status = 'Done' AND substr(datetime(updated_at, '+8 hours'), 1, 10) = ?
                 ORDER BY updated_at DESC`
              )
              .all(date) as Array<{
              id: string;
              title: string;
              priority: string;
              category: string;
              updated_at: string;
            }>
          ).map((t) => ({
            id: t.id,
            title: t.title,
            priority: t.priority,
            category: t.category,
            updatedAt: t.updated_at,
          }))
        : [];

    const ackedCount =
      hostId === 'all' || hostId === 'local'
        ? ((
            this.db.db
              .prepare(
                `SELECT COUNT(*) AS c FROM inbox_acks WHERE substr(datetime(created_at, '+8 hours'), 1, 10) = ?`
              )
              .get(date) as { c: number }
          )?.c ?? 0)
        : 0;

    const realHeals =
      hostId === 'all' || hostId === 'local'
        ? ((
            this.db.db
              .prepare(
                `SELECT COUNT(*) AS c FROM heal_actions
                 WHERE level IN ('L1','L2')
                   AND action_kind NOT IN ('probe_stalled_session', 'diagnose_runtime_logs')
                   AND status IN ('executed','approved')
                   AND substr(datetime(created_at, '+8 hours'), 1, 10) = ?`
              )
              .get(date) as { c: number }
          )?.c ?? 0)
        : 0;

    const hourlyTurns = new Array<number>(24).fill(0);
    const hrRows = this.db.db
      .prepare(
        `SELECT hour, SUM(turns) AS turns
         FROM history_hourly_turns
         WHERE ${clauses.join(' AND ')}
         GROUP BY hour`
      )
      .all(...args) as Array<{ hour: number; turns: number }>;
    for (const hr of hrRows) {
      if (hr.hour >= 0 && hr.hour < 24) {
        hourlyTurns[hr.hour] = Number(hr.turns ?? 0);
      }
    }

    return {
      date,
      timezone: TZ,
      hostId,
      runtime,
      summary: {
        activeSessions: sessions.length,
        newSessions: sessions.filter((s) => s.isNew).length,
        completedSessions: sessions.filter((s) => s.isFinalDay).length,
        completedTurns: sessions.reduce((s, x) => s + x.turnsCompleted, 0),
        failedTurns: sessions.reduce((s, x) => s + x.turnsFailed, 0),
        tasksDone: tasksDoneList.length,
        inboxAcked: ackedCount,
        gitCommits: commits.length,
        tokensTotal: sessions.reduce((s, x) => s + x.tokensTotal, 0),
        estimatedCostUsd:
          Math.round(sessions.reduce((s, x) => s + x.estimatedCostUsd, 0) * 100) / 100,
        activeDurationMs: sessions.reduce((s, x) => s + x.durationMs, 0),
        realHeals,
      },
      sessions,
      commits,
      tasksDoneList,
      ackedCount,
      hourlyTurns,
    };
  }

  /**
   * Build a compact, payload-friendly snapshot for outbound cloud-console sync:
   * full all-time overview (client-sliceable across 7d/30d/90d/180d/all) plus
   * trimmed single-day drill-downs for the most recent active days.
   */
  buildCloudSnapshot(maxRecentDays = 21): {
    overview: HistoryOverviewResponse;
    recentDays: Record<string, HistoryDayDetailResponse>;
  } {
    const overview = this.getOverview({ range: 'all' });
    const recentActiveDates = [...overview.dailySeries]
      .filter((d) => d.activeSessions > 0 || d.completedTurns > 0 || d.gitCommits > 0)
      .slice(-maxRecentDays)
      .map((d) => d.date);

    const recentDays: Record<string, HistoryDayDetailResponse> = {};
    for (const date of recentActiveDates) {
      const detail = this.getDayDetail(date);
      recentDays[date] = {
        ...detail,
        sessions: detail.sessions.slice(0, 15).map((s) => ({
          ...s,
          title: s.title.slice(0, 100),
          samplePrompt: s.samplePrompt ? s.samplePrompt.slice(0, 120) : null,
          lastConclusion: s.lastConclusion ? s.lastConclusion.slice(0, 150) : null,
        })),
        commits: detail.commits.slice(0, 15).map((c) => ({
          ...c,
          subject: c.subject.slice(0, 120),
        })),
      };
    }
    return { overview, recentDays };
  }
}
