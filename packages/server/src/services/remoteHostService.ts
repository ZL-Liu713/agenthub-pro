import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import type {
  AgentSession,
  DiscoveredRemoteCandidate,
  InboxHostPill,
  RemoteComputeProcess,
  RemoteGpuMetric,
  RemoteHostConfig,
  RemoteHostMode,
  RemoteHostSnapshot,
  RemoteRuntimeInfo,
  RuntimeHealth,
  RuntimeKind,
  SessionStatus,
} from '@agenthub/shared';
import type { AppDatabase } from '../db/database.js';
import type { SessionService } from './sessionService.js';
import type { NotificationService } from './notificationService.js';
import { getLocalHostLabel, resolveOrcaCliPath, runExecFile } from '../utils/exec.js';

const SAFE_HOST_RE = /^[a-zA-Z0-9._@:-]{1,128}$/;
const SAFE_ENV_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

export function isValidRemoteTarget(value: string, kind: 'ssh' | 'orca'): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('-')) return false;
  return kind === 'ssh' ? SAFE_HOST_RE.test(trimmed) : SAFE_ENV_RE.test(trimmed);
}

export function wrapCompressedPython(script: string): string {
  const b64 = deflateSync(Buffer.from(script, 'utf8'), { level: 6 }).toString('base64');
  return `import base64,zlib;exec(compile(zlib.decompress(base64.b64decode('${b64}')).decode('utf-8'),'<probe>','exec'))\n`;
}

export function computeRemoteProbeBackoffSec(consecutiveFailures: number): number {
  if (consecutiveFailures <= 1) return 30;
  if (consecutiveFailures === 2) return 60;
  return 120;
}

export function slugifyHostId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || `host-${Date.now().toString(36)}`;
}

function resolveOrcaBin(): string {
  return resolveOrcaCliPath();
}

function runCommandWithStdin(
  cmd: string,
  args: string[],
  stdinText: string,
  timeoutMs: number
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const child = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!settled) child.kill('SIGKILL');
      }, 800);
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 2_000_000) {
        stdout += chunk.toString('utf8');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 64_000) {
        stderr += chunk.toString('utf8');
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr: err.message, code: null, timedOut });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0 && !timedOut, stdout, stderr, code, timedOut });
    });

    child.stdin.on('error', () => {
      // ignore EPIPE if remote exits early
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

/**
 * Self-contained, strictly read-only Python 3 probe executed over stdin via SSH.
 * Writes ZERO files on the remote host and opens all SQLite stores read-only.
 */
export const REMOTE_PROBE_PY = String.raw`
import glob, html, json, os, platform, re, socket, sqlite3, subprocess, time
from datetime import datetime, timezone

NOW = time.time()
HOME = os.path.expanduser("~")

def iso(ts):
    try:
        return datetime.fromtimestamp(float(ts), tz=timezone.utc).isoformat().replace("+00:00", "Z")
    except Exception:
        return datetime.now(tz=timezone.utc).isoformat().replace("+00:00", "Z")

def parse_iso_ts(val):
    if not val:
        return None
    s = str(val).strip()
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return datetime.fromisoformat(s).timestamp()
    except Exception:
        return None

def clean_text(raw, max_len=260):
    if not raw:
        return ""
    t = html.unescape(str(raw))
    t = re.sub(r"<botmux_routing>[\s\S]*?</botmux_routing>", "", t, flags=re.I).strip()
    t = re.sub(r"^基础通信见\s*(?:<botmux_routing>[\s\S]*)?$", "", t, flags=re.I).strip()
    t = re.sub(r"^基础通信见\s*[。.]\s*", "", t, flags=re.I).strip()
    t = re.sub(r"\x60\x60\x60[\s\S]*?\x60\x60\x60", " [code] ", t)
    t = re.sub(r"</?[a-z_]+>", " ", t, flags=re.I)
    t = re.sub(r"\[([^\]]+)\]\((?:file|https?)://[^)]+\)", r"\1", t)
    t = re.sub(r"[#>*\x60]", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t[:max_len]

def asks_for_input(raw):
    if not raw:
        return False
    t = re.sub(r"\x60\x60\x60[\s\S]*?\x60\x60\x60", "", str(raw)).strip()
    lines = [ln.strip() for ln in t.splitlines() if ln.strip()][-2:]
    if not lines:
        return False
    tail = " ".join(lines)
    if re.search(r"https?://\S*\?\S*$", tail):
        return False
    if re.search(r"[？?]\s*[)）\"'”’*]*$", tail) and len(tail) >= 8:
        return True
    return bool(re.search(r"(请确认|请选择|请回复|是否需要|是否继续|要我继续|需要我.*吗|告诉我你的|你希望先|哪一个方案|proceed\?|confirm\?)", tail, re.I))

def read_tail_lines(path, max_lines=90, max_bytes=200000):
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            if size > max_bytes:
                f.seek(size - max_bytes)
                f.readline()
            data = f.read().decode("utf-8", errors="replace")
        return data.splitlines()[-max_lines:]
    except Exception:
        return []

def read_head_lines(path, max_lines=30, max_bytes=32000):
    try:
        with open(path, "rb") as f:
            data = f.read(max_bytes).decode("utf-8", errors="replace")
        return data.splitlines()[:max_lines]
    except Exception:
        return []

def run_cmd(argv, timeout=3.5):
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
        return r.returncode == 0, r.stdout or ""
    except Exception:
        return False, ""

def open_ro_sqlite(db_path):
    if not os.path.exists(db_path):
        return None
    for uri in (f"file:{db_path}?mode=ro", f"file:{db_path}?mode=ro&immutable=1"):
        try:
            conn = sqlite3.connect(uri, uri=True, timeout=1.2)
            conn.row_factory = sqlite3.Row
            return conn
        except Exception:
            continue
    return None

# 1. Host system stats
uptime_sec = None
try:
    with open("/proc/uptime", "r") as f:
        uptime_sec = int(float(f.read().split()[0]))
except Exception:
    pass

load1 = load5 = load15 = None
try:
    l1, l5, l15 = os.getloadavg()
    load1, load5, load15 = round(l1, 2), round(l5, 2), round(l15, 2)
except Exception:
    pass

mem_total_mb = mem_used_mb = mem_pct = None
try:
    mi = {}
    with open("/proc/meminfo", "r") as f:
        for ln in f:
            parts = ln.split()
            if len(parts) >= 2:
                mi[parts[0].rstrip(":")] = int(parts[1])
    if "MemTotal" in mi:
        total_kb = mi["MemTotal"]
        avail_kb = mi.get("MemAvailable", mi.get("MemFree", 0))
        used_kb = max(0, total_kb - avail_kb)
        mem_total_mb = round(total_kb / 1024.0, 1)
        mem_used_mb = round(used_kb / 1024.0, 1)
        mem_pct = round((used_kb / total_kb) * 100.0, 1) if total_kb > 0 else 0.0
except Exception:
    pass

# 2. GPUs & GPU compute apps
gpus = []
gpu_pid_mem = {}
ok, out = run_cmd(["nvidia-smi", "--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"], timeout=3.0)
if ok and out.strip():
    for ln in out.strip().splitlines():
        cols = [c.strip() for c in ln.split(",")]
        if len(cols) >= 5:
            try:
                gpus.append({
                    "index": int(cols[0]),
                    "name": cols[1],
                    "utilPercent": float(cols[2]) if cols[2] not in ("", "N/A", "[N/A]") else 0.0,
                    "memUsedMb": float(cols[3]) if cols[3] not in ("", "N/A", "[N/A]") else 0.0,
                    "memTotalMb": float(cols[4]) if cols[4] not in ("", "N/A", "[N/A]") else 0.0,
                    "tempC": float(cols[5]) if len(cols) > 5 and cols[5] not in ("", "N/A", "[N/A]") else None,
                })
            except Exception:
                pass
    ok2, out2 = run_cmd(["nvidia-smi", "--query-compute-apps=pid,used_gpu_memory", "--format=csv,noheader,nounits"], timeout=2.5)
    if ok2 and out2.strip():
        for ln in out2.strip().splitlines():
            cols = [c.strip() for c in ln.split(",")]
            if len(cols) >= 2:
                try:
                    pid = int(cols[0])
                    mb = float(cols[1]) if cols[1] not in ("", "N/A", "[N/A]") else 0.0
                    gpu_pid_mem[pid] = gpu_pid_mem.get(pid, 0.0) + mb
                except Exception:
                    pass

# 3. Process table
procs = []
my_pid = os.getpid()
ok, pout = run_cmd(["ps", "-eo", "pid,ppid,tty,stat,pcpu,pmem,rss,etime,comm,args", "--no-headers"], timeout=3.0)
if not ok:
    ok, pout = run_cmd(["ps", "-eo", "pid,ppid,tty,stat,pcpu,pmem,rss,etime,comm,args"], timeout=3.0)
if ok:
    for ln in pout.splitlines():
        s = ln.strip()
        if not s or s.startswith("PID"):
            continue
        parts = s.split(None, 9)
        if len(parts) < 9:
            continue
        try:
            pid = int(parts[0])
            if pid == my_pid:
                continue
            procs.append({
                "pid": pid,
                "ppid": int(parts[1]),
                "tty": parts[2],
                "stat": parts[3],
                "cpu": float(parts[4]),
                "memPct": float(parts[5]),
                "rssMb": round(int(parts[6]) / 1024.0, 1),
                "etime": parts[7],
                "comm": parts[8],
                "args": parts[9] if len(parts) > 9 else parts[8],
            })
        except Exception:
            pass

compute_procs = []
for p in procs:
    gmem = gpu_pid_mem.get(p["pid"])
    if gmem is not None or (p["cpu"] >= 40.0 and not re.search(r"\b(ps|nvidia-smi|sshd)\b", p["comm"])):
        compute_procs.append({
            "pid": p["pid"],
            "cpuPercent": round(p["cpu"], 1),
            "memPercent": round(p["memPct"], 1),
            "elapsed": p["etime"],
            "gpuMemMb": round(gmem, 1) if gmem is not None else None,
            "command": p["args"][:180],
        })
compute_procs.sort(key=lambda x: ((x["gpuMemMb"] or 0.0) * 10 + x["cpuPercent"]), reverse=True)
compute_procs = compute_procs[:8]

def summarize_rt_procs(predicate):
    matched = [p for p in procs if predicate(p)]
    return (
        len(matched),
        round(sum(p["cpu"] for p in matched), 1),
        round(sum(p["rssMb"] for p in matched), 1),
    )

brain_proc_cmds = [p["args"] for p in procs if "/antigravity-cli/brain/" in p["args"] and "mcp-server" not in p["args"]]

MCP_CHILD_RE = re.compile(r"(?:^|[\s/])mcp(?:[-_ ]?server|\s+serve|\b)|-mcp\b|mcp\.m?js\b|context-mode.*server\.m?js|statusline|agy-watchdog", re.I)

def _is_real_tty(t):
    return bool(t) and t not in ("?", "??", "-")

def _is_active_agy_task_child(parent, child):
    if child["ppid"] != parent["pid"] or child["pid"] == parent["pid"]:
        return False
    if str(child.get("stat") or "").startswith("Z"):
        return False
    p_tty = _is_real_tty(parent.get("tty"))
    c_tty = _is_real_tty(child.get("tty"))
    if c_tty and ((not p_tty) or child.get("tty") != parent.get("tty")):
        return True
    if p_tty and child.get("tty") == parent.get("tty"):
        return False
    return not bool(MCP_CHILD_RE.search(child.get("args") or ""))

children_by_ppid = {}
for p in procs:
    children_by_ppid.setdefault(p["ppid"], []).append(p)

agy_task_child_cids = set()
_presence_dir = os.path.join(HOME, ".gemini", "antigravity-cli", "presence")
_presence_real = (os.path.realpath(_presence_dir) + os.sep) if os.path.isdir(_presence_dir) else (_presence_dir + os.sep)
_presence_raw = _presence_dir + os.sep
for p in procs:
    comm_l = (p.get("comm") or "").lower()
    args_s = p.get("args") or ""
    if comm_l not in ("agy", "antigravity") and not re.search(r"(?:^|/)agy(?:\s|$)", args_s):
        continue
    if MCP_CHILD_RE.search(args_s):
        continue
    kids = children_by_ppid.get(p["pid"], [])
    if not any(_is_active_agy_task_child(p, c) for c in kids):
        continue
    fd_dir = f"/proc/{p['pid']}/fd"
    try:
        for fn in os.listdir(fd_dir):
            try:
                tgt = os.readlink(os.path.join(fd_dir, fn))
            except Exception:
                continue
            if tgt.endswith(".lock") and (tgt.startswith(_presence_real) or tgt.startswith(_presence_raw)):
                agy_task_child_cids.add(os.path.basename(tgt)[:-5])
    except Exception:
        pass

sessions = []
cutoff_36h = NOW - 36 * 3600

# 4. AGY sessions (with background task detection!)
agy_root = os.path.join(HOME, ".gemini", "antigravity-cli")
agy_brain = os.path.join(agy_root, "brain")
agy_meta = {}
agy_parents = {}
conn = open_ro_sqlite(os.path.join(agy_root, "conversation_summaries.db"))
if conn:
    try:
        for r in conn.execute("SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, agent_name, not_fully_idle, killed, last_user_input_time FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 200"):
            agy_meta[str(r["conversation_id"])] = dict(r)
        try:
            for pr in conn.execute("SELECT conversation_id, parent_id FROM conversation_parents"):
                agy_parents[str(pr["conversation_id"])] = str(pr["parent_id"])
        except Exception:
            pass
    except Exception:
        pass
    finally:
        conn.close()

agy_candidates = {}
if os.path.isdir(agy_brain):
    try:
        for cid in os.listdir(agy_brain):
            tp = os.path.join(agy_brain, cid, ".system_generated", "logs", "transcript.jsonl")
            if os.path.isfile(tp):
                mt = os.path.getmtime(tp)
                if mt >= cutoff_36h:
                    agy_candidates[cid] = (tp, mt)
    except Exception:
        pass

for cid, row in agy_meta.items():
    if cid in agy_candidates:
        continue
    ts = parse_iso_ts(row.get("last_modified_time")) or 0
    if ts >= cutoff_36h or row.get("not_fully_idle") == 1 or "RUNNING" in str(row.get("status") or "").upper():
        tp = os.path.join(agy_brain, cid, ".system_generated", "logs", "transcript.jsonl")
        mt = os.path.getmtime(tp) if os.path.isfile(tp) else 0
        agy_candidates[cid] = (tp, mt)

def _norm_cmd_key(raw):
    s = str(raw or "").strip()
    if len(s) >= 2 and s.startswith('"') and s.endswith('"'):
        try:
            u = json.loads(s)
            if isinstance(u, str):
                s = u
        except Exception:
            pass
    return re.sub(r"\s+", " ", s).strip()[:64]

def _parse_pending_calls(calls):
    out = []
    for c in calls:
        if not isinstance(c, dict):
            continue
        name = str(c.get("name") or (c.get("function") or {}).get("name") or "")
        raw_args = c.get("args")
        if raw_args is None:
            raw_args = c.get("arguments")
        if raw_args is None and isinstance(c.get("function"), dict):
            raw_args = c["function"].get("arguments")
        is_daemon = False
        cmd_key = ""
        if isinstance(raw_args, dict):
            dv = raw_args.get("IsDaemon")
            if dv is None:
                dv = raw_args.get("isDaemon")
            if dv is True or (isinstance(dv, str) and dv.strip().lower() == "true"):
                is_daemon = True
            cmd_v = raw_args.get("CommandLine") or raw_args.get("commandLine") or raw_args.get("command")
            if isinstance(cmd_v, str):
                cmd_key = _norm_cmd_key(cmd_v)
        if not is_daemon and raw_args is not None:
            s_args = raw_args if isinstance(raw_args, str) else json.dumps(raw_args)
            if re.search(r'"IsDaemon"\s*:\s*(?:true|"true")', s_args, re.I):
                is_daemon = True
        out.append((is_daemon, name == "schedule", cmd_key))
    return out

agy_sessions = []
for cid, (tp, tp_mt) in sorted(agy_candidates.items(), key=lambda kv: kv[1][1], reverse=True)[:40]:
    row = agy_meta.get(cid, {})
    killed = int(row.get("killed") or 0) == 1
    raw_status = str(row.get("status") or "").upper()
    not_fully_idle = (not killed) and (int(row.get("not_fully_idle") or 0) == 1)
    explicit_run = (not killed) and ("RUNNING" in raw_status or not_fully_idle)
    explicit_wait = (not killed) and ("WAIT" in raw_status)
    db_ts = parse_iso_ts(row.get("last_modified_time")) or 0

    lines = read_tail_lines(tp, 100, 220000) if tp and os.path.isfile(tp) else []
    last_reply = last_reply_raw = model = last_type = None
    first_user = None
    active_tools = []
    asked_q = ended_final = has_err = False
    tokens = 0
    started_bg = {}
    finished_bg = set()
    finished_short = set()
    pending_calls = []

    for ln in lines:
        if not ln.startswith("{"):
            continue
        try:
            obj = json.loads(ln)
        except Exception:
            continue
        t = obj.get("type")
        if t:
            last_type = t
        if obj.get("model"):
            model = obj.get("model")
        raw_txt = str(obj.get("content") or obj.get("text") or "")

        if t in ("SYSTEM_MESSAGE", "GENERIC"):
            for m in re.finditer(r'Task id "([0-9a-f-]{8,}/task-\d+)" finished|(?:Killed|Cancelled|Canceled|Stopped|Terminated)\s+task[: ]+"?([0-9a-f-]{8,}/task-\d+)|task[: ]+"?([0-9a-f-]{8,}/task-\d+)"?\s+(?:was |has been )?(?:killed|cancelled|canceled|stopped|terminated|finished|exited)', raw_txt, re.I):
                tid = m.group(1) or m.group(2) or m.group(3)
                if tid:
                    finished_bg.add(tid)
                    finished_short.add(tid.split("/")[-1])
            if t == "SYSTEM_MESSAGE" and not re.search(r"\bstill running\b", raw_txt, re.I):
                for sm in re.finditer(r"\bsender=([0-9a-f-]{8,}/task-\d+)\b", raw_txt, re.I):
                    tid = sm.group(1)
                    info = started_bg.get(tid)
                    if info and info[3]:
                        finished_bg.add(tid)
                        finished_short.add(info[0])
            if t == "GENERIC" and obj.get("status") == "RUNNING":
                ms = re.search(r"Tool is running as a background task with task id:\s*([0-9a-f-]{8,}/task-\d+)", raw_txt, re.I)
                if ms:
                    fid = ms.group(1)
                    sid_short = fid.split("/")[-1]
                    dm = re.search(r"Task Description:\s*([\s\S]*?)(?:\nTask logs|\nLog output|$)", raw_txt, re.I)
                    dnorm = re.sub(r"\s+", " ", dm.group(1)).strip() if dm else ""
                    m_idx = -1
                    if dnorm:
                        for idx_p, (_isd, _iss, ckey) in enumerate(pending_calls):
                            if len(ckey) >= 12 and (ckey[:40] in dnorm or dnorm[:40] in ckey):
                                m_idx = idx_p
                                break
                    matched = pending_calls.pop(m_idx) if m_idx >= 0 else (pending_calls.pop(0) if pending_calls else None)
                    if matched and matched[0]:
                        finished_bg.add(fid)
                        finished_short.add(sid_short)
                    else:
                        cm = re.search(r"Created At:\s*([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.+\-Z]+)", raw_txt)
                        is_cron = bool(re.search(r"Task Description:\s*Cron\b", raw_txt, re.I))
                        tm = re.search(r"Task Description:\s*Timer:\s*(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|h|hr|hrs)\b", raw_txt, re.I)
                        timer_sec = None
                        if tm:
                            tv = float(tm.group(1))
                            tu = tm.group(2).lower()
                            timer_sec = tv * 3600 if tu.startswith("h") else (tv * 60 if tu.startswith("m") else tv)
                        is_one_shot = (not is_cron) and (timer_sec is not None or bool(re.search(r"Task Description:\s*Timer\b", raw_txt, re.I)))
                        started_bg[fid] = (sid_short, parse_iso_ts(cm.group(1)) if cm else None, bool(matched and matched[1]) or is_cron or is_one_shot, is_one_shot, timer_sec)
            elif t == "GENERIC" and pending_calls:
                nd_idx = next((idx_p for idx_p, p_item in enumerate(pending_calls) if not p_item[0]), -1)
                pending_calls.pop(nd_idx if nd_idx >= 0 else 0)

        if t == "USER_INPUT" or obj.get("source") == "USER":
            ended_final = False
            pending_calls = []
            if not first_user:
                first_user = clean_text(raw_txt, 100)
        elif t == "GENERIC":
            ended_final = False
        elif t == "PLANNER_RESPONSE":
            tokens += int(obj.get("input_tokens") or 0) + int(obj.get("output_tokens") or 0) + int(obj.get("cache_read_tokens") or 0)
            calls = obj.get("tool_calls") if isinstance(obj.get("tool_calls"), list) else []
            tnames = [str(c.get("name") or (c.get("function") or {}).get("name") or "") for c in calls if isinstance(c, dict)]
            tnames = [x for x in tnames if x]
            pending_calls = _parse_pending_calls(calls)
            if tnames:
                active_tools = tnames
                asked_q = "ask_question" in tnames
                ended_final = False
            else:
                active_tools = []
                asked_q = False
            stripped = raw_txt.strip()
            if stripped and stripped not in ("BOTMUX_NOTHING_TO_SEND", "NO_REPLY"):
                last_reply_raw = stripped
                last_reply = clean_text(stripped, 280)
            if not tnames and stripped and obj.get("status") != "RUNNING":
                ended_final = True
            st_str = str(obj.get("status") or "")
            has_err = bool(re.search(r"ERROR|FAIL", st_str, re.I))

    open_bg = [v for k, v in started_bg.items() if k not in finished_bg]
    bg_ids = []
    bg_latest_mt = 0
    waiting_bg_child = False
    tdir = os.path.join(agy_brain, cid, ".system_generated", "tasks")
    lock_exists = os.path.exists(os.path.join(agy_root, "presence", f"{cid}.lock"))
    db_authoritative_idle = (
        ("IDLE" in raw_status)
        and (not not_fully_idle)
        and (not killed)
        and (db_ts > 0)
        and (tp_mt == 0 or db_ts >= tp_mt - 5.0)
    )
    if not killed:
        for short_id, st_ts, is_sched, is_one_shot, timer_sec in open_bg:
            lp = os.path.join(tdir, f"{short_id}.log")
            lmt = os.path.getmtime(lp) if os.path.isfile(lp) else 0
            lsz = os.path.getsize(lp) if os.path.isfile(lp) else 0
            if (not is_one_shot) and lsz > 0 and lmt > 0 and (NOW - lmt) <= 15 * 60:
                bg_ids.append(short_id)
                bg_latest_mt = max(bg_latest_mt, lmt)
            else:
                win_sec = ((timer_sec if timer_sec is not None else 15 * 60) + 90) if is_one_shot else ((65 if is_sched else 20) * 60)
                if lock_exists and (NOW - (st_ts or tp_mt or 0)) <= win_sec:
                    bg_ids.append(short_id)
                    bg_latest_mt = max(bg_latest_mt, lmt)
        if not bg_ids and open_bg:
            marker = f"brain/{cid}/"
            if any(marker in cmd for cmd in brain_proc_cmds):
                bg_ids = [x[0] for x in open_bg if not x[3]]
        if not bg_ids and cid in agy_task_child_cids:
            open_cmd_bg = [x[0] for x in open_bg if not x[2]]
            if open_cmd_bg:
                bg_ids = open_cmd_bg
            elif not_fully_idle:
                waiting_bg_child = True
        suppress_blind_log_scan = db_authoritative_idle and (not open_bg) and ended_final and (not active_tools)
        if (not bg_ids) and (not suppress_blind_log_scan) and os.path.isdir(tdir):
            try:
                for fn in os.listdir(tdir):
                    if re.match(r"^task-\d+\.log$", fn):
                        sid = fn[:-4]
                        if sid in finished_short:
                            continue
                        fp = os.path.join(tdir, fn)
                        st_obj = os.stat(fp)
                        if st_obj.st_size > 0 and (NOW - st_obj.st_mtime) <= 180:
                            bg_ids.append(sid)
                            bg_latest_mt = max(bg_latest_mt, st_obj.st_mtime)
            except Exception:
                pass

    eff_ts = max(db_ts, tp_mt, bg_latest_mt) or NOW
    age_min = (NOW - eff_ts) / 60.0
    tp_age = (NOW - tp_mt) if tp_mt > 0 else 1e9
    mid_turn = (not ended_final) and ((active_tools and tp_age <= 120) or (last_type in ("USER_INPUT", "GENERIC") and tp_age <= 120) or tp_age <= 20)

    status = "idle"
    if killed:
        status = "idle"
    elif bg_ids or waiting_bg_child:
        status = "running"
    elif has_err and age_min <= 180:
        status = "errored"
    elif explicit_wait or (asked_q and age_min <= 720):
        status = "waiting_input"
    elif explicit_run or mid_turn:
        status = "running" if age_min <= 15 else ("stalled" if age_min <= 120 else "idle")
    elif age_min <= 1440:
        if last_reply_raw and age_min <= 360 and asks_for_input(last_reply_raw):
            status = "waiting_input"
        elif last_reply or int(row.get("step_count") or 0) >= 2:
            status = "completed"

    ws = str(row.get("workspace_uris") or "").strip()
    if ws.startswith("["):
        try:
            ws = json.loads(ws)[0]
        except Exception:
            ws = ""
    elif "," in ws:
        ws = ws.split(",")[0].strip()
    if ws.startswith("file://"):
        ws = ws[7:]
    ws = ws or None

    title = clean_text(row.get("title") or first_user or row.get("preview") or cid, 120) or cid
    preview = (
        f"后台任务运行中 ({', '.join(bg_ids[:2])}) | {last_reply or clean_text(row.get('preview'), 180)}"
        if bg_ids else (
            f"等待后台子进程 | {last_reply or clean_text(row.get('preview'), 180)}"
            if waiting_bg_child else (
                f"正在调用 {', '.join(active_tools[:3])}"
                if (status == "running" and active_tools) else (last_reply or clean_text(row.get("preview"), 260))
            )
        )
    )
    agy_sessions.append({
        "runtime": "agy",
        "externalId": cid,
        "title": title,
        "preview": preview,
        "workspacePath": ws,
        "status": status,
        "model": model or str(row.get("agent_name") or "Antigravity"),
        "gitBranch": None,
        "stepCount": int(row.get("step_count") or len(lines)),
        "tokensUsed": tokens,
        "lastActivityAt": iso(eff_ts),
        "lastUserInputAt": iso(parse_iso_ts(row.get("last_user_input_time"))) if row.get("last_user_input_time") else None,
        "sourceMeta": {
            "lastReply": last_reply,
            "activeTools": active_tools,
            "activeBgTasks": bg_ids,
            "waitingChildProcess": waiting_bg_child,
            "transcriptPath": tp if os.path.isfile(tp) else None,
        },
    })

running_parents = {agy_parents[s["externalId"]] for s in agy_sessions if s["status"] == "running" and s["externalId"] in agy_parents}
for s in agy_sessions:
    if s["externalId"] in running_parents and s["status"] != "running":
        s["status"] = "running"
        s["preview"] = "子代理执行中 | " + s["preview"]
sessions.extend(agy_sessions)

# 5. Claude Code sessions (~/.claude/projects/**/*.jsonl)
claude_projects = os.path.join(HOME, ".claude", "projects")
claude_files = []
if os.path.isdir(claude_projects):
    for root, dirs, files in os.walk(claude_projects):
        depth = root[len(claude_projects):].count(os.sep)
        if depth > 2:
            dirs[:] = []
            continue
        for fn in files:
            if not fn.endswith(".jsonl") or fn.startswith("agent-"):
                continue
            fp = os.path.join(root, fn)
            try:
                st_obj = os.stat(fp)
                if st_obj.st_mtime >= cutoff_36h and st_obj.st_size > 100:
                    claude_files.append((fp, st_obj.st_mtime))
            except Exception:
                pass

claude_files.sort(key=lambda x: x[1], reverse=True)
for fp, mt in claude_files[:35]:
    ext_id = os.path.splitext(os.path.basename(fp))[0]
    head = read_head_lines(fp, 28, 32000)
    tail = read_tail_lines(fp, 200, 262144)
    custom_title = agent_name = ai_title = summary_title = first_user_title = None
    cwd = git_branch = model = last_reply = last_reply_raw = last_role = None
    active_tools = []
    asked_q = False
    ended_final = False
    thinking_active = False
    waiting_api = False
    last_msg_ts = None
    last_user_ts = None
    tokens = 0
    steps = 0
    seen_msg_ids = set()

    def extract_text_and_tools(msg):
        content = msg.get("content") if isinstance(msg, dict) else None
        texts, tools = [], []
        has_tool_result = False
        has_thinking = False
        if isinstance(content, str):
            texts.append(content)
        elif isinstance(content, list):
            for b in content:
                if not isinstance(b, dict):
                    continue
                bt = b.get("type")
                if bt == "text" and b.get("text"):
                    texts.append(str(b["text"]))
                elif bt == "tool_use" and b.get("name"):
                    tools.append(str(b["name"]))
                elif bt == "tool_result":
                    has_tool_result = True
                elif bt == "thinking":
                    has_thinking = True
        return "\n".join(texts).strip(), tools, has_tool_result, has_thinking

    def is_local_claude_meta(txt):
        s = (txt or "").lstrip()
        return s.startswith((
            "<command-name>",
            "<local-command-",
            "<system-reminder>",
            "This session is being continued from a previous conversation",
        ))

    cmeta = {
        "cwd": None,
        "git_branch": None,
        "custom_title": None,
        "agent_name": None,
        "ai_title": None,
        "summary_title": None,
    }

    def capture_claude_meta(o):
        if o.get("cwd"):
            cmeta["cwd"] = str(o["cwd"])
        if o.get("gitBranch"):
            cmeta["git_branch"] = str(o["gitBranch"])
        ot_m = o.get("type")
        if ot_m == "custom-title" and o.get("customTitle"):
            cmeta["custom_title"] = clean_text(o["customTitle"], 110)
        elif ot_m == "agent-name" and o.get("agentName"):
            cmeta["agent_name"] = clean_text(o["agentName"], 110)
        elif ot_m == "ai-title" and o.get("aiTitle"):
            cmeta["ai_title"] = clean_text(o["aiTitle"], 110)
        elif ot_m == "summary" and o.get("summary"):
            cmeta["summary_title"] = clean_text(o["summary"], 110)

    for ln in head:
        if not ln.startswith("{"):
            continue
        try:
            o = json.loads(ln)
        except Exception:
            continue
        capture_claude_meta(o)
        if o.get("type") == "user" and not first_user_title and not o.get("isMeta") and not o.get("isSidechain"):
            txt, _, _, _ = extract_text_and_tools(o.get("message") or {})
            if is_local_claude_meta(txt):
                continue
            cleaned = clean_text(txt, 110)
            cleaned = re.sub(r"^\[本条是话题内的回复[^\]]*\]\s*", "", cleaned).strip()
            if cleaned and not cleaned.startswith("tool_result"):
                first_user_title = cleaned

    for ln in tail:
        if not ln.startswith("{"):
            continue
        try:
            o = json.loads(ln)
        except Exception:
            continue
        capture_claude_meta(o)
        ot = o.get("type")
        if ot == "user":
            if o.get("isMeta") or o.get("isSidechain"):
                continue
            txt, _, has_tool_result, _ = extract_text_and_tools(o.get("message") or {})
            if (not has_tool_result) and (not txt or is_local_claude_meta(txt)):
                continue
            steps += 1
            last_role = "user"
            ended_final = False
            thinking_active = False
            waiting_api = False
            msg_ts = parse_iso_ts(o.get("timestamp"))
            if msg_ts is not None:
                last_msg_ts = max(last_msg_ts, msg_ts) if last_msg_ts is not None else msg_ts
                if not has_tool_result:
                    last_user_ts = max(last_user_ts, msg_ts) if last_user_ts is not None else msg_ts
        elif ot == "api-request":
            if not ended_final:
                waiting_api = True
                msg_ts = parse_iso_ts(o.get("timestamp"))
                if msg_ts is not None:
                    last_msg_ts = max(last_msg_ts, msg_ts) if last_msg_ts is not None else msg_ts
        elif ot == "assistant":
            if o.get("isSidechain"):
                continue
            steps += 1
            last_role = "assistant"
            msg = o.get("message") or {}
            stop_reason = str(msg.get("stop_reason") or "").strip()
            if msg.get("model") and (msg.get("model") != "<synthetic>" or not model):
                model = str(msg["model"])
            mid = str(msg.get("id") or "")
            u = msg.get("usage") or {}
            if u and (not mid or mid not in seen_msg_ids):
                if mid:
                    seen_msg_ids.add(mid)
                tokens += int(u.get("input_tokens") or 0) + int(u.get("output_tokens") or 0) + int(u.get("cache_read_input_tokens") or 0) + int(u.get("cache_creation_input_tokens") or 0)
            txt, tools, _, has_thinking = extract_text_and_tools(msg)
            msg_ts = parse_iso_ts(o.get("timestamp"))
            if msg_ts is not None:
                last_msg_ts = max(last_msg_ts, msg_ts) if last_msg_ts is not None else msg_ts
            if txt and txt not in ("BOTMUX_NOTHING_TO_SEND", "NO_REPLY"):
                last_reply_raw = txt
                last_reply = clean_text(txt, 280)
            if tools:
                active_tools = tools
                asked_q = ("AskUserQuestion" in tools) or ("ExitPlanMode" in tools)
                ended_final = False
                thinking_active = False
                waiting_api = False
            elif stop_reason == "tool_use" or (has_thinking and not txt and not stop_reason):
                ended_final = False
                thinking_active = True
                waiting_api = False
            else:
                active_tools = []
                asked_q = False
                waiting_api = False
                if txt or stop_reason in ("end_turn", "stop_sequence", "max_tokens"):
                    ended_final = True
                    thinking_active = False
                else:
                    ended_final = False
                    thinking_active = True
        elif ot == "system" and o.get("subtype") == "turn_duration":
            ended_final = True
            active_tools = []
            asked_q = False
            thinking_active = False
            waiting_api = False
            msg_ts = parse_iso_ts(o.get("timestamp"))
            if msg_ts is not None:
                last_msg_ts = max(last_msg_ts, msg_ts) if last_msg_ts is not None else msg_ts
        elif ot == "progress":
            if (not ended_final) and (active_tools or waiting_api):
                msg_ts = parse_iso_ts(o.get("timestamp"))
                if msg_ts is not None:
                    last_msg_ts = max(last_msg_ts, msg_ts) if last_msg_ts is not None else msg_ts

    cwd = cmeta["cwd"]
    git_branch = cmeta["git_branch"]
    title = cmeta["custom_title"] or cmeta["agent_name"] or cmeta["ai_title"] or cmeta["summary_title"] or first_user_title
    effective_ts = last_msg_ts
    age_sec = max(0.0, NOW - effective_ts) if effective_ts is not None else 1e9
    age_min = age_sec / 60.0
    status = "idle"
    if effective_ts is not None:
        if asked_q and age_min <= 720:
            status = "waiting_input"
        elif (not ended_final) and (
            (active_tools and age_sec <= 180)
            or (last_role == "user" and age_sec <= 120)
            or (waiting_api and age_sec <= 180)
            or (thinking_active and age_sec <= 90)
        ):
            status = "running"
        elif age_min <= 1440:
            if last_reply_raw and age_min <= 360 and asks_for_input(last_reply_raw):
                status = "waiting_input"
            elif last_reply or steps >= 2:
                status = "completed"

    sessions.append({
        "runtime": "claude",
        "externalId": ext_id,
        "title": title or (os.path.basename(cwd) if cwd else ext_id[:12]),
        "preview": (f"正在调用 {', '.join(active_tools[:3])}" if status == "running" and active_tools else (last_reply or "")),
        "workspacePath": cwd,
        "status": status,
        "model": model or "Claude Code",
        "gitBranch": git_branch,
        "stepCount": steps,
        "tokensUsed": tokens,
        "lastActivityAt": iso(effective_ts if effective_ts is not None else mt),
        "lastUserInputAt": iso(last_user_ts) if last_user_ts is not None else None,
        "sourceMeta": {
            "lastReply": last_reply,
            "activeTools": active_tools,
            "transcriptPath": fp,
            "transcriptFormat": "claude_jsonl",
        },
    })

def _fmt_codex_q_reply(raw):
    m = re.search(r"<send_user_message_question_reply>([\s\S]*?)</send_user_message_question_reply>", raw, flags=re.I)
    if not m:
        return None
    try:
        arr = json.loads(m.group(1).strip())
        if isinstance(arr, list):
            ans_list = []
            for it in arr:
                if isinstance(it, dict):
                    a = it.get("answer")
                    if isinstance(a, str) and a.strip():
                        ans_list.append(a.strip())
                    elif isinstance(a, list):
                        ans_list.append(", ".join(str(x) for x in a if x))
            if ans_list:
                return "已回答：" + " / ".join(ans_list)
    except Exception:
        pass
    return "已回答提问"

def clean_codex_text(raw, max_len=260):
    if not raw:
        return ""
    s = html.unescape(str(raw))
    if "<send_user_message_question_reply>" in s.lower():
        fr = _fmt_codex_q_reply(s)
        if fr:
            return clean_text(fr, max_len)
    um = re.search(r"<user_message>([\s\S]*?)</user_message>", s, flags=re.I)
    if um and um.group(1).strip():
        s = um.group(1)
    s = re.sub(r"<(?:session_id|botmux_formatting|botmux_reminder|message_location|sender|mentions|botmux_routing)>[\s\S]*?</(?:session_id|botmux_formatting|botmux_reminder|message_location|sender|mentions|botmux_routing)>", "", s, flags=re.I)
    return clean_text(s, max_len)

INJECTED_CODEX_USER_RE = re.compile(r"^\s*(?:<environment_context>|<permissions\b|<user_instructions>|<collaboration_mode>|#\s*AGENTS\.md\b|<turn_aborted>)", re.I)
CODEX_SYNC_Q_TOOLS = {"request_user_input", "ask_user", "ask_question", "request_permissions"}

def _norm_q_title(raw):
    return re.sub(r"\s+", " ", str(raw or "")).strip().lower()[:120]

def _extract_codex_q_items(raw_questions, call_id, is_async, fallback_title=None):
    cid = str(call_id or "q")
    out = []
    if isinstance(raw_questions, list):
        for idx, entry in enumerate(raw_questions):
            if not isinstance(entry, dict):
                continue
            rt = ""
            for k in ("title", "question", "prompt", "header"):
                v = entry.get(k)
                if isinstance(v, str) and v.strip():
                    rt = v
                    break
            tt = clean_text(rt, 180)
            if not tt:
                continue
            opts = []
            for opt in (entry.get("options") or []):
                if len(opts) >= 4:
                    break
                if isinstance(opt, str) and opt.strip():
                    opts.append(clean_text(opt, 50))
                elif isinstance(opt, dict):
                    lbl = opt.get("label") or opt.get("text") or opt.get("title") or ""
                    if isinstance(lbl, str) and lbl.strip():
                        opts.append(clean_text(lbl, 50))
            out.append({"key": f"{cid}:{idx}", "callId": cid, "title": tt, "normTitle": _norm_q_title(rt), "options": opts, "asyncDelivery": bool(is_async)})
    if not out and isinstance(fallback_title, str) and fallback_title.strip():
        tt = clean_text(fallback_title, 180)
        if tt:
            out.append({"key": f"{cid}:0", "callId": cid, "title": tt, "normTitle": _norm_q_title(fallback_title), "options": [], "asyncDelivery": bool(is_async)})
    return out

def _extract_codex_q_replies(raw_txt):
    ak, at = set(), set()
    if not raw_txt or "send_user_message_question_reply" not in raw_txt:
        return ak, at
    for m in re.finditer(r"<send_user_message_question_reply>([\s\S]*?)</send_user_message_question_reply>", raw_txt, flags=re.I):
        try:
            arr = json.loads(m.group(1).strip())
            if not isinstance(arr, list):
                continue
            for it in arr:
                if not isinstance(it, dict):
                    continue
                qid = it.get("questionItemId")
                if isinstance(qid, str) and qid.strip():
                    try:
                        tup = json.loads(qid)
                        if isinstance(tup, list) and len(tup) >= 2 and isinstance(tup[1], str):
                            qidx = int(tup[2]) if len(tup) >= 3 and isinstance(tup[2], (int, float)) else 0
                            ak.add(f"{tup[1]}:{qidx}")
                        else:
                            ak.add(qid.strip())
                    except Exception:
                        ak.add(qid.strip())
                qt = it.get("question")
                if isinstance(qt, str) and qt.strip():
                    at.add(_norm_q_title(qt))
        except Exception:
            pass
    return ak, at

def _apply_codex_q_replies(pmap, ak, at):
    for k in ak:
        pmap.pop(k, None)
    if at:
        for k in [kk for kk, vv in pmap.items() if vv["normTitle"] in at]:
            pmap.pop(k, None)

def _summarize_codex_pq(items):
    if not items:
        return None
    sync_it = [x for x in items if not x["asyncDelivery"]]
    chosen = sync_it[-1] if sync_it else items[-1]
    return {"id": chosen["key"], "callId": chosen["callId"], "count": len(items), "title": chosen["title"], "options": chosen["options"], "asyncDelivery": chosen["asyncDelivery"]}

def _find_codex_turn_pq(h_conn, tid, turn_id):
    pmap = {}
    all_ak, all_at = set(), set()
    rows = h_conn.execute(
        "SELECT item_id, item_type, item_json FROM thread_items WHERE thread_id = ? AND turn_id = ? AND item_type IN ('agentMessage', 'userMessage') ORDER BY rollout_ordinal ASC",
        (tid, turn_id),
    ).fetchall()
    for row in rows:
        raw_j = row["item_json"]
        if not raw_j:
            continue
        try:
            o = json.loads(raw_j)
        except Exception:
            continue
        itype = row["item_type"] or o.get("type") or ""
        if itype == "agentMessage" and isinstance(o.get("questions"), list) and o.get("questions"):
            cid = str(o.get("id") or row["item_id"] or "")
            is_async = o.get("delivery") != "sync"
            for q in _extract_codex_q_items(o.get("questions"), cid, is_async, o.get("text")):
                pmap[q["key"]] = q
        elif itype == "userMessage":
            parts = [o["text"]] if isinstance(o.get("text"), str) else []
            for c in (o.get("content") or []):
                if isinstance(c, dict) and isinstance(c.get("text"), str):
                    parts.append(c["text"])
            joined = "\n".join(parts)
            if "send_user_message_question_reply" in joined:
                ak, at = _extract_codex_q_replies(joined)
                all_ak |= ak
                all_at |= at
                _apply_codex_q_replies(pmap, ak, at)
    return list(pmap.values()), all_ak, all_at

def _sqlite_num_key(p):
    m = re.search(r"_(\d+)\.sqlite$", os.path.basename(p))
    return (int(m.group(1)) if m else 0, p)

def parse_codex_rollout_tail(fp):
    lines = read_tail_lines(fp, 100, 180000)
    last_reply_raw = last_reply = last_user = last_tool = None
    last_tool_ts = None
    turn_open = None
    sync_pending = {}
    async_pending = {}
    all_ak, all_at = set(), set()

    def _on_reply(txt):
        if txt and "send_user_message_question_reply" in txt:
            ak, at = _extract_codex_q_replies(txt)
            all_ak.update(ak)
            all_at.update(at)
            _apply_codex_q_replies(async_pending, ak, at)

    for ln in lines:
        if not ln.startswith("{"):
            continue
        try:
            o = json.loads(ln)
        except Exception:
            continue
        ot = o.get("type")
        p = o.get("payload") if isinstance(o.get("payload"), dict) else {}
        pt = p.get("type")
        if ot == "event_msg":
            if pt in ("task_started", "turn_started"):
                turn_open = True
                sync_pending.clear()
                async_pending.clear()
            elif pt in ("task_complete", "turn_complete", "turn_aborted"):
                turn_open = False
                sync_pending.clear()
                async_pending.clear()
                lam = p.get("last_agent_message")
                if isinstance(lam, str) and lam.strip():
                    last_reply_raw = lam.strip()
                    last_reply = clean_codex_text(lam, 240)
            elif pt == "agent_message":
                msg = p.get("message")
                if isinstance(msg, str) and msg.strip():
                    last_reply_raw = msg.strip()
                    last_reply = clean_codex_text(msg, 240)
            elif pt == "user_message":
                msg = p.get("message")
                if isinstance(msg, str) and msg.strip() and not INJECTED_CODEX_USER_RE.search(msg):
                    _on_reply(msg)
                    cleaned = clean_codex_text(msg, 220)
                    if cleaned:
                        last_user = cleaned
            elif pt == "item_completed" and isinstance(p.get("item"), dict):
                it = p["item"]
                it_txt = "\n".join(c["text"] for c in (it.get("content") or []) if isinstance(c, dict) and isinstance(c.get("text"), str) and c["text"].strip()).strip()
                if it.get("type") == "AgentMessage" and isinstance(it.get("questions"), list) and it.get("questions"):
                    cid = str(it.get("id") or "")
                    for q in _extract_codex_q_items(it.get("questions"), cid, it.get("delivery") != "sync", it_txt):
                        if q["key"] not in all_ak and q["normTitle"] not in all_at:
                            async_pending[q["key"]] = q
                elif it.get("type") == "UserMessage" and it_txt:
                    _on_reply(it_txt)
        elif ot == "response_item":
            if pt == "message":
                role = p.get("role")
                parts = []
                for c in (p.get("content") or []):
                    if isinstance(c, dict) and isinstance(c.get("text"), str) and c["text"].strip():
                        parts.append(c["text"])
                txt = "\n".join(parts).strip()
                if not txt:
                    continue
                if role == "assistant":
                    last_reply_raw = txt
                    last_reply = clean_codex_text(txt, 240)
                elif role == "user" and not INJECTED_CODEX_USER_RE.search(txt):
                    _on_reply(txt)
                    cleaned = clean_codex_text(txt, 220)
                    if cleaned:
                        last_user = cleaned
            elif pt in ("custom_tool_call", "function_call"):
                tn = str(p.get("name") or "").strip()
                if tn:
                    last_tool = tn
                    last_tool_ts = parse_iso_ts(o.get("timestamp"))
                    cid = str(p.get("call_id") or "")
                    if tn == "request_user_input_async" or tn in CODEX_SYNC_Q_TOOLS:
                        raw_arg = p.get("arguments") if p.get("arguments") is not None else p.get("input")
                        p_arg = None
                        if isinstance(raw_arg, str) and raw_arg.strip().startswith("{"):
                            try:
                                p_arg = json.loads(raw_arg)
                            except Exception:
                                p_arg = None
                        elif isinstance(raw_arg, dict):
                            p_arg = raw_arg
                        fb = (p_arg.get("reason") or p_arg.get("message") or p_arg.get("question")) if isinstance(p_arg, dict) else None
                        if not isinstance(fb, str) or not fb.strip():
                            fb = f"等待用户确认 ({tn})"
                        is_async = (tn == "request_user_input_async")
                        q_items = _extract_codex_q_items(p_arg.get("questions") if isinstance(p_arg, dict) else None, cid or tn, is_async, fb)
                        if is_async:
                            for q in q_items:
                                if q["key"] not in all_ak and q["normTitle"] not in all_at:
                                    async_pending[q["key"]] = q
                        elif cid:
                            sync_pending[cid] = q_items
            elif pt in ("function_call_output", "custom_tool_call_output"):
                cid = str(p.get("call_id") or "")
                if cid:
                    sync_pending.pop(cid, None)
    comb = list(async_pending.values()) + [x for lst in sync_pending.values() for x in lst]
    return last_reply_raw, last_reply, last_user, last_tool, last_tool_ts, turn_open, comb, all_ak, all_at

# 6. Codex sessions (strictly read-only SQLite + thread_turns + lock fds + rollout tail)
CODEX_HELPER_RE = re.compile(r"codex-code-mode|app-server", re.I)
codex_homes_seen = set()
codex_homes = []
def _add_codex_home(d):
    if not d or not os.path.isdir(d):
        return
    rp = os.path.realpath(d)
    if rp not in codex_homes_seen:
        codex_homes_seen.add(rp)
        codex_homes.append(rp)

_add_codex_home(os.environ.get("CODEX_HOME"))
_add_codex_home(os.path.join(HOME, ".codex"))

codex_locked_tids = set()
codex_task_child_tids = set()
codex_open_rollouts = {}
for p in procs:
    comm_l = (p.get("comm") or "").lower()
    args_s = p.get("args") or ""
    if comm_l != "codex" and not re.search(r"(?:^|/)codex(?:\s|$)", args_s):
        continue
    if "codex-code-mode" in args_s or MCP_CHILD_RE.search(args_s):
        continue
    kids = children_by_ppid.get(p["pid"], [])
    has_task_child = any(
        _is_active_agy_task_child(p, c) and not CODEX_HELPER_RE.search(c.get("args") or "")
        for c in kids
    )
    fd_dir = f"/proc/{p['pid']}/fd"
    try:
        for fn in os.listdir(fd_dir):
            try:
                tgt = os.readlink(os.path.join(fd_dir, fn))
            except Exception:
                continue
            lm = re.search(r"/thread-writer-locks/([0-9a-f-]{8,})\.lock$", tgt, re.I)
            if lm:
                tid = lm.group(1)
                codex_locked_tids.add(tid)
                if has_task_child:
                    codex_task_child_tids.add(tid)
                _add_codex_home(os.path.dirname(os.path.dirname(tgt)))
            elif tgt.endswith(".jsonl") and "/sessions/" in tgt:
                rm = re.search(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$", os.path.basename(tgt), re.I)
                if rm and os.path.isfile(tgt):
                    codex_open_rollouts[rm.group(1)] = tgt
            elif re.search(r"/state_\d+\.sqlite$", tgt):
                _add_codex_home(os.path.dirname(tgt))
    except Exception:
        pass

seen_codex_ids = set()
for chome in codex_homes:
    codex_last_prompt = {}
    hjsonl = os.path.join(chome, "history.jsonl")
    if os.path.isfile(hjsonl):
        for hln in read_tail_lines(hjsonl, 80, 65536):
            if not hln.startswith("{"):
                continue
            try:
                ho = json.loads(hln)
                sid = str(ho.get("session_id") or "")
                txt = clean_codex_text(ho.get("text") or "", 220)
                if sid and txt:
                    hts = float(ho["ts"]) if isinstance(ho.get("ts"), (int, float)) else 0.0
                    prev = codex_last_prompt.get(sid)
                    if not prev or hts >= prev[0]:
                        codex_last_prompt[sid] = (hts, txt)
            except Exception:
                pass

    codex_dbs = sorted(glob.glob(os.path.join(chome, "state_*.sqlite")), key=_sqlite_num_key, reverse=True)
    if not codex_dbs:
        continue
    c_conn = open_ro_sqlite(codex_dbs[0])
    if not c_conn:
        continue
    hist_dbs = sorted(glob.glob(os.path.join(chome, "thread_history_*.sqlite")), key=_sqlite_num_key, reverse=True)
    h_conn = open_ro_sqlite(hist_dbs[0]) if hist_dbs else None
    try:
        cols = {r[1] for r in c_conn.execute("PRAGMA table_info(threads)")}
        sel = [c for c in ("id", "name", "title", "preview", "first_user_message", "cwd", "model", "reasoning_effort", "git_branch", "tokens_used", "updated_at_ms", "updated_at", "rollout_path", "source", "archived") if c in cols]
        if "id" in sel and ("updated_at" in sel or "updated_at_ms" in sel):
            where_sql = "WHERE COALESCE(archived, 0) = 0" if "archived" in cols else ""
            order_sql = "COALESCE(updated_at_ms, updated_at * 1000)" if ("updated_at_ms" in cols and "updated_at" in cols) else ("updated_at_ms" if "updated_at_ms" in cols else "updated_at")
            q = f"SELECT {', '.join(sel)} FROM threads {where_sql} ORDER BY {order_sql} DESC LIMIT 50"
            for r in c_conn.execute(q):
                d = dict(r)
                tid = str(d["id"])
                if tid in seen_codex_ids or d.get("archived") == 1:
                    continue
                raw_ums = d.get("updated_at_ms")
                raw_u = d.get("updated_at")
                if isinstance(raw_ums, (int, float)) and raw_ums > 0:
                    db_ts = float(raw_ums) / 1000.0
                elif isinstance(raw_u, (int, float)):
                    db_ts = float(raw_u) / (1000.0 if raw_u > 1e12 else 1.0)
                else:
                    db_ts = parse_iso_ts(raw_u) or 0.0

                rp = codex_open_rollouts.get(tid)
                if not rp:
                    cand_rp = str(d.get("rollout_path") or "")
                    if cand_rp and os.path.isfile(cand_rp):
                        rp = cand_rp
                    elif cand_rp and "/sessions/" in cand_rp:
                        remapped = os.path.join(chome, "sessions", cand_rp.split("/sessions/", 1)[1])
                        if os.path.isfile(remapped):
                            rp = remapped
                rp_mt = os.path.getmtime(rp) if (rp and os.path.isfile(rp)) else 0.0
                eff_ts = max(db_ts, rp_mt)
                is_locked = tid in codex_locked_tids
                if eff_ts < cutoff_36h and not is_locked:
                    continue
                seen_codex_ids.add(tid)

                turn_id = None
                turn_status = None
                turn_started_at = None
                turn_completed_at = None
                if h_conn:
                    try:
                        tr = h_conn.execute(
                            "SELECT turn_id, status, started_at, completed_at FROM thread_turns WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1",
                            (tid,),
                        ).fetchone()
                        if tr:
                            turn_id = str(tr["turn_id"] or "") or None
                            turn_status = str(tr["status"] or "")
                            if tr["started_at"] is not None:
                                sa = float(tr["started_at"])
                                turn_started_at = sa / 1000.0 if sa > 1e12 else sa
                            if tr["completed_at"] is not None:
                                ca = float(tr["completed_at"])
                                turn_completed_at = ca / 1000.0 if ca > 1e12 else ca
                    except Exception:
                        pass

                last_reply_raw = last_reply = last_user = last_tool = None
                last_tool_ts = None
                turn_open = None
                tail_pq_items, tail_ak, tail_at = [], set(), set()
                if rp and ((NOW - eff_ts) <= 24 * 3600 or turn_status == "inProgress" or is_locked):
                    last_reply_raw, last_reply, last_user, last_tool, last_tool_ts, turn_open, tail_pq_items, tail_ak, tail_at = parse_codex_rollout_tail(rp)
                hist_entry = codex_last_prompt.get(tid)
                if not last_user and hist_entry:
                    last_user = hist_entry[1]

                age_min = max(0.0, (NOW - eff_ts) / 60.0)
                has_child = tid in codex_task_child_tids
                pending_q = None
                turn_active = turn_status == "inProgress" and turn_completed_at is None and (is_locked or age_min <= 15.0)
                if turn_active and h_conn and turn_id:
                    try:
                        db_items, db_ak, db_at = _find_codex_turn_pq(h_conn, tid, turn_id)
                        merged_pq = {}
                        for q in db_items:
                            if q["key"] not in tail_ak and q["normTitle"] not in tail_at:
                                merged_pq[q["key"]] = q
                        for q in tail_pq_items:
                            if q["key"] not in db_ak and q["normTitle"] not in db_at and q["key"] not in merged_pq:
                                merged_pq[q["key"]] = q
                        pending_q = _summarize_codex_pq(list(merged_pq.values()))
                    except Exception:
                        pending_q = _summarize_codex_pq(tail_pq_items)
                elif tail_pq_items and (turn_status == "inProgress" or (turn_status is None and turn_open is not False) or (turn_completed_at is not None and rp_mt > turn_completed_at + 3.0 and turn_open is True)):
                    pending_q = _summarize_codex_pq(tail_pq_items)

                st = "idle"
                if turn_active:
                    if pending_q and age_min <= 720.0:
                        st = "waiting_input"
                    elif age_min <= 15.0 or (is_locked and has_child):
                        st = "running"
                    elif age_min <= 120.0:
                        st = "stalled"
                    else:
                        st = "idle"
                elif turn_status == "failed" and age_min <= 180.0:
                    st = "errored"
                elif turn_status in ("completed", "interrupted"):
                    if turn_completed_at is not None and rp_mt > turn_completed_at + 3.0 and age_min <= 1.5 and turn_open is True:
                        st = "waiting_input" if pending_q else "running"
                    elif turn_status == "completed" and age_min <= 360.0 and last_reply_raw and asks_for_input(last_reply_raw):
                        st = "waiting_input"
                    elif age_min <= 1440.0:
                        st = "completed"
                else:
                    if turn_open is True and pending_q and (is_locked or age_min <= 180.0) and age_min <= 720.0:
                        st = "waiting_input"
                    elif turn_open is True and (is_locked or age_min <= 10.0) and age_min <= 15.0:
                        st = "running"
                    elif turn_open is False:
                        if age_min <= 360.0 and last_reply_raw and asks_for_input(last_reply_raw):
                            st = "waiting_input"
                        else:
                            st = "completed" if age_min <= 1440.0 else "idle"
                    elif pending_q and (is_locked or age_min <= 60.0):
                        st = "waiting_input"
                    elif age_min <= 3.0:
                        st = "running"
                    elif age_min <= 360.0 and last_reply_raw and asks_for_input(last_reply_raw):
                        st = "waiting_input"
                    elif age_min <= 1440.0:
                        st = "completed"

                t_name = clean_codex_text(d.get("name"), 120)
                t_fallback = clean_codex_text(d.get("title") or d.get("first_user_message") or d.get("preview") or tid, 120)
                t_str = t_name or t_fallback or tid
                base_preview = last_reply or last_user or clean_codex_text(d.get("preview") or d.get("first_user_message") or "", 240)
                recent_tool = last_tool if (last_tool and (last_tool_ts is None or (NOW - last_tool_ts) <= 600)) else None
                concurrent_running = bool(
                    st == "waiting_input"
                    and pending_q
                    and pending_q.get("asyncDelivery")
                    and (has_child or age_min <= 2.0 or (last_tool_ts is not None and last_tool != "request_user_input_async" and (NOW - last_tool_ts) <= 120.0))
                )
                pq_text = None
                if st == "waiting_input" and pending_q:
                    cnt_tag = f"待回答 ({pending_q['count']})" if pending_q["count"] > 1 else "待回答"
                    rt_show = recent_tool if (recent_tool and recent_tool != "request_user_input_async") else None
                    run_tag = (f" | 后台并行 {rt_show}" if rt_show else " | 后台并行中") if concurrent_running else ""
                    opt_tag = (" | 选项：" + " / ".join(pending_q["options"][:3])) if pending_q["options"] else ""
                    pq_text = f"{cnt_tag}{run_tag} | {pending_q['title']}{opt_tag}"[:280]
                if pq_text:
                    p_str = pq_text
                elif st == "running":
                    p_str = f"正在调用 {recent_tool} | {base_preview}" if recent_tool else (f"执行中 | {base_preview}" if base_preview else "正在执行中...")
                else:
                    p_str = base_preview

                mdl = d.get("model") or "Codex"
                if d.get("model") and d.get("reasoning_effort"):
                    mdl = f"{d['model']} ({d['reasoning_effort']})"

                user_input_ts = turn_started_at or (hist_entry[0] if hist_entry and hist_entry[0] > 0 else None)
                sessions.append({
                    "runtime": "codex",
                    "externalId": tid,
                    "title": t_str,
                    "preview": p_str[:260],
                    "workspacePath": d.get("cwd"),
                    "status": st,
                    "model": mdl,
                    "gitBranch": d.get("git_branch"),
                    "stepCount": 2,
                    "tokensUsed": int(d.get("tokens_used") or 0),
                    "lastActivityAt": iso(eff_ts),
                    "lastUserInputAt": iso(user_input_ts) if user_input_ts else None,
                    "sourceMeta": {
                        "readOnly": True,
                        "source": d.get("source") or "codex",
                        "turnStatus": turn_status,
                        "locked": is_locked,
                        "lastReply": last_reply,
                        "activeTools": [recent_tool] if ((st == "running" or concurrent_running) and recent_tool) else [],
                        "pendingQuestionId": pending_q["id"] if (st == "waiting_input" and pending_q) else None,
                        "pendingQuestion": pq_text,
                        "pendingQuestionCount": pending_q["count"] if (st == "waiting_input" and pending_q) else 0,
                        "pendingQuestionOptions": pending_q["options"] if (st == "waiting_input" and pending_q) else [],
                        "concurrentRunning": concurrent_running,
                        "transcriptPath": rp,
                        "transcriptFormat": "codex_jsonl" if rp else None,
                    },
                })
    except Exception:
        pass
    finally:
        c_conn.close()
        if h_conn:
            h_conn.close()

# 7. Botmux status & sessions (supports both 7-col and 8-col output)
botmux_bin = os.path.join(HOME, ".botmux", "bin", "botmux")
botmux_info = {"installed": os.path.isfile(botmux_bin), "wsConnected": False, "online": False, "version": None, "wrappers": 0, "summary": ""}
botmux_usage = {}
usage_dir = os.path.join(HOME, ".botmux", "usage")
if os.path.isdir(usage_dir):
    for uf in sorted(glob.glob(os.path.join(usage_dir, "*.jsonl")))[-3:]:
        try:
            with open(uf, "r", encoding="utf-8", errors="replace") as f:
                for ln in f:
                    if not ln.startswith("{"):
                        continue
                    try:
                        o = json.loads(ln)
                    except Exception:
                        continue
                    sid = o.get("sessionId")
                    ts = parse_iso_ts(o.get("ts"))
                    if not sid or not ts:
                        continue
                    tok = int(o.get("inputTokens") or 0) + int(o.get("outputTokens") or 0) + int(o.get("cacheReadTokens") or 0)
                    prev = botmux_usage.get(sid)
                    if not prev or ts >= prev["ts"]:
                        botmux_usage[sid] = {
                            "ts": ts,
                            "tokens": (prev["tokens"] if prev else 0) + tok,
                            "model": o.get("model") or (prev["model"] if prev else None),
                            "title": o.get("title") or (prev["title"] if prev else None),
                            "cliSessionId": o.get("cliSessionId") or (prev["cliSessionId"] if prev else None),
                        }
                    else:
                        prev["tokens"] += tok
        except Exception:
            pass

if botmux_info["installed"]:
    ok_s, st_out = run_cmd([botmux_bin, "status"], timeout=3.5)
    if ok_s:
        botmux_info["wsConnected"] = bool(re.search(r"connected", st_out, re.I))
        botmux_info["online"] = bool(re.search(r"(在线|online)", st_out, re.I))
        vm = re.search(r"\b(\d+\.\d+\.\d+)\b", st_out)
        if vm:
            botmux_info["version"] = vm.group(1)
    ok_l, ls_out = run_cmd([botmux_bin, "list", "--plain"], timeout=3.5)
    if ok_l:
        for ln in ls_out.splitlines():
            if "│" not in ln:
                continue
            cols = [c.strip() for c in ln.split("│")]
            if len(cols) < 7 or cols[0] in ("", "id"):
                continue
            if len(cols) >= 8:
                ext_id, bot_label, title, wdir, pid_s, uptime_s, st_s, target = cols[:8]
            else:
                ext_id, title, wdir, pid_s, uptime_s, st_s, target = cols[:7]
                bot_label = "bot"
            wrapper_online = bool(re.match(r"^online$", st_s, re.I))
            if wrapper_online:
                botmux_info["wrappers"] += 1
            u = botmux_usage.get(ext_id)
            age_min = (NOW - u["ts"]) / 60.0 if u else 1e9
            if not wrapper_online and age_min > 1440:
                continue
            st = "running" if (wrapper_online and age_min <= 1.0) else ("completed" if age_min <= 1440 else "idle")
            sessions.append({
                "runtime": "botmux",
                "externalId": ext_id,
                "title": clean_text((u["title"] if u and u.get("title") else title) or ext_id, 120),
                "preview": f"[{st_s}] {target} | uptime {uptime_s}",
                "workspacePath": wdir if wdir and not wdir.endswith("…") else None,
                "status": st,
                "model": (u["model"] if u and u.get("model") else f"botmux:{bot_label}"),
                "gitBranch": None,
                "stepCount": 1,
                "tokensUsed": u["tokens"] if u else 0,
                "lastActivityAt": iso(u["ts"]) if u else iso(NOW - 3600 * 12),
                "lastUserInputAt": None,
                "sourceMeta": {
                    "bot": bot_label,
                    "target": target,
                    "wrapperStatus": st_s,
                    "cliSessionId": u["cliSessionId"] if u else None,
                },
            })

# 8. Summarize runtimes
def count_running(rt_id):
    return sum(1 for s in sessions if s["runtime"] == rt_id and s["status"] == "running")

runtimes = []
for rt_id, label, pred, check_dir in [
    ("agy", "Antigravity (AGY)", lambda p: p["comm"] == "agy" or "/bin/agy" in p["args"], agy_root),
    ("claude", "Claude Code", lambda p: p["comm"] == "claude" or re.search(r"(^|/|\s)claude(\s|$)", p["args"]) is not None, claude_projects),
    ("codex", "Codex CLI", lambda p: p["comm"] == "codex" or "/codex" in p["args"], os.path.join(HOME, ".codex")),
]:
    cnt, cpu, mem = summarize_rt_procs(pred)
    active = count_running(rt_id)
    if cnt > 0 or os.path.isdir(check_dir):
        health = "busy" if active > 0 else ("healthy" if cnt > 0 else "unknown")
        runtimes.append({
            "id": rt_id,
            "name": label,
            "health": health,
            "processCount": cnt,
            "cpuPercent": cpu,
            "memoryMb": mem,
            "activeSessions": active,
            "version": None,
            "summary": f"{cnt} 进程" + (f" | {active} 活跃会话" if active > 0 else ""),
        })

if botmux_info["installed"]:
    cnt, cpu, mem = summarize_rt_procs(lambda p: "botmux" in p["comm"] or ".botmux/bin/botmux" in p["args"])
    active = count_running("botmux")
    if botmux_info["online"]:
        health = "busy" if active > 0 else ("healthy" if botmux_info["wsConnected"] else "degraded")
    else:
        health = "down"
    runtimes.append({
        "id": "botmux",
        "name": "Botmux Gateway",
        "health": health,
        "processCount": cnt,
        "cpuPercent": cpu,
        "memoryMb": mem,
        "activeSessions": active,
        "version": botmux_info["version"],
        "summary": f"{'WS 已连接' if botmux_info['wsConnected'] else 'WS 异常'} | {botmux_info['wrappers']} 个常驻会话壳" if botmux_info["online"] else "Botmux 守护进程离线",
    })

orcad_cnt, orcad_cpu, orcad_mem = summarize_rt_procs(lambda p: "orcad" in p["args"] or "orca serve" in p["args"])
if orcad_cnt > 0:
    runtimes.append({
        "id": "orca",
        "name": "Orca Remote Daemon",
        "health": "healthy",
        "processCount": orcad_cnt,
        "cpuPercent": orcad_cpu,
        "memoryMb": orcad_mem,
        "activeSessions": 0,
        "version": None,
        "summary": f"orcad 在线 ({orcad_cnt} 进程)",
    })

print(json.dumps({
    "ok": True,
    "hostname": socket.gethostname(),
    "os": f"{platform.system()} {platform.release()}",
    "arch": platform.machine(),
    "uptimeSec": uptime_sec,
    "cpuCores": os.cpu_count(),
    "load1m": load1,
    "load5m": load5,
    "load15m": load15,
    "memTotalMb": mem_total_mb,
    "memUsedMb": mem_used_mb,
    "memUsagePercent": mem_pct,
    "gpus": gpus,
    "computeProcesses": compute_procs,
    "runtimes": runtimes,
    "sessions": sessions,
}, ensure_ascii=False))
`;

/**
 * Tiny read-only Python tail reader for on-demand remote session drawer inspection.
 * Validates the path stays inside remote $HOME.
 */
const REMOTE_TRANSCRIPT_TAIL_PY = String.raw`
import html, json, os, re, sys
from datetime import datetime

req = json.loads(sys.stdin.read() or "{}")
raw_path = str(req.get("path") or "")
fmt = str(req.get("format") or "agy")
home = os.path.realpath(os.path.expanduser("~"))
target = os.path.realpath(raw_path) if raw_path else ""
if not target or not (target == home or target.startswith(home + os.sep)) or not os.path.isfile(target):
    print(json.dumps({"lines": []}))
    sys.exit(0)

def clean(s, n=320):
    t = html.unescape(str(s or ""))
    t = re.sub(r"<botmux_routing>[\s\S]*?</botmux_routing>", "", t, flags=re.I)
    t = re.sub(r"\x60\x60\x60[\s\S]*?\x60\x60\x60", " [code] ", t)
    t = re.sub(r"</?[a-z_]+>", " ", t, flags=re.I)
    t = re.sub(r"\s+", " ", t).strip()
    return t[:n]

def fmt_ts(val):
    if not val:
        return ""
    try:
        s = str(val).replace("Z", "+00:00")
        return datetime.fromisoformat(s).strftime("%H:%M:%S")
    except Exception:
        return ""

size = os.path.getsize(target)
with open(target, "rb") as f:
    if size > 150000:
        f.seek(size - 150000)
        f.readline()
    raw_lines = f.read().decode("utf-8", errors="replace").splitlines()[-70:]

out = []
for ln in raw_lines:
    if not ln.startswith("{"):
        continue
    try:
        o = json.loads(ln)
    except Exception:
        continue
    if fmt == "claude_jsonl":
        ot = o.get("type")
        ts = fmt_ts(o.get("timestamp"))
        msg = o.get("message") or {}
        content = msg.get("content")
        texts, tools = [], []
        if isinstance(content, str):
            texts.append(content)
        elif isinstance(content, list):
            for b in content:
                if isinstance(b, dict):
                    if b.get("type") == "text" and b.get("text"):
                        texts.append(str(b["text"]))
                    elif b.get("type") == "tool_use" and b.get("name"):
                        tools.append(str(b["name"]))
        joined = clean("\n".join(texts), 340)
        if ot == "user" and joined:
            out.append(f"[{ts} 你] {joined}")
        elif ot == "assistant":
            if joined:
                out.append(f"[{ts} 助手] {joined}")
            elif tools:
                out.append(f"[{ts} 工具] {', '.join(tools[:4])}")
    elif fmt == "codex_jsonl":
        ot = o.get("type")
        ts = fmt_ts(o.get("timestamp"))
        p = o.get("payload") if isinstance(o.get("payload"), dict) else {}
        pt = p.get("type")
        inj = re.compile(r"^\s*(?:<environment_context>|<permissions\b|<user_instructions>|<collaboration_mode>|#\s*AGENTS\.md\b|<turn_aborted>)", re.I)
        if ot == "event_msg":
            if pt == "user_message" and isinstance(p.get("message"), str) and not inj.search(p["message"]):
                txt = clean(p["message"], 280)
                if txt:
                    out.append(f"[{ts} 你] {txt}")
            elif pt in ("agent_message", "task_complete"):
                msg = p.get("message") or p.get("last_agent_message")
                if isinstance(msg, str):
                    txt = clean(msg, 340)
                    if txt:
                        out.append(f"[{ts} 助手] {txt}")
        elif ot == "response_item":
            if pt == "message":
                role = p.get("role")
                parts = [c["text"] for c in (p.get("content") or []) if isinstance(c, dict) and isinstance(c.get("text"), str) and c["text"].strip()]
                raw_m = "\n".join(parts).strip()
                if role == "user" and raw_m and not inj.search(raw_m):
                    txt = clean(raw_m, 280)
                    if txt:
                        out.append(f"[{ts} 你] {txt}")
                elif role == "assistant" and raw_m:
                    txt = clean(raw_m, 340)
                    if txt:
                        out.append(f"[{ts} 助手] {txt}")
            elif pt in ("custom_tool_call", "function_call") and p.get("name"):
                out.append(f"[{ts} 工具] {p['name']}")
    else:
        t = o.get("type")
        ts = fmt_ts(o.get("created_at") or o.get("timestamp"))
        if t == "USER_INPUT" or o.get("source") == "USER" or o.get("role") == "user":
            txt = clean(o.get("content") or o.get("text"), 280)
            if txt:
                out.append(f"[{ts} 你] {txt}")
        elif t == "PLANNER_RESPONSE":
            txt = clean(o.get("content") or o.get("text"), 360)
            calls = [str(c.get("name") or (c.get("function") or {}).get("name") or "") for c in (o.get("tool_calls") or []) if isinstance(c, dict)]
            calls = [x for x in calls if x]
            if txt and txt not in ("BOTMUX_NOTHING_TO_SEND", "NO_REPLY"):
                out.append(f"[{ts} 助手] {txt}")
            elif calls:
                out.append(f"[{ts} 工具] {', '.join(calls[:4])}")

deduped = []
for item in out:
    if not deduped or deduped[-1] != item:
        deduped.append(item)
print(json.dumps({"lines": deduped[-16:]}, ensure_ascii=False))
`;

interface ProbePayload {
  ok: boolean;
  hostname?: string | null;
  os?: string | null;
  arch?: string | null;
  uptimeSec?: number | null;
  cpuCores?: number | null;
  load1m?: number | null;
  load5m?: number | null;
  load15m?: number | null;
  memTotalMb?: number | null;
  memUsedMb?: number | null;
  memUsagePercent?: number | null;
  gpus?: RemoteGpuMetric[];
  computeProcesses?: RemoteComputeProcess[];
  runtimes?: RemoteRuntimeInfo[];
  sessions?: Array<{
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
    sourceMeta?: Record<string, unknown>;
  }>;
}

interface GpuTracker {
  highPolls: number;
  lowPolls: number;
  peakMemMb: number;
  alertedIdle: boolean;
}

export class RemoteHostService {
  private readonly homeDir: string;
  private readonly configPath: string;
  private readonly muxDir: string;
  private readonly snapshots = new Map<string, RemoteHostSnapshot>();
  private readonly nextPollAtMs = new Map<string, number>();
  private readonly inflight = new Set<string>();
  private readonly gpuTrackers = new Map<string, GpuTracker>();
  private readonly sshConsecutiveTimeouts = new Map<string, number>();
  private readonly lastSshSuccessAtMs = new Map<string, number>();
  private readonly compressedProbePy = wrapCompressedPython(REMOTE_PROBE_PY);
  private baselineSeeded = false;
  private onSessionsUpdated?: (sessions: AgentSession[]) => Promise<void> | void;

  constructor(
    private readonly deps: {
      db: AppDatabase;
      sessionService: SessionService;
      notifier: NotificationService;
    },
    options: { homeDir?: string; onSessionsUpdated?: (sessions: AgentSession[]) => Promise<void> | void } = {}
  ) {
    this.homeDir = options.homeDir ?? os.homedir();
    this.configPath = path.join(this.homeDir, '.agenthub-pro', 'remote-hosts.json');
    this.muxDir = path.join(this.homeDir, '.agenthub-pro', 'ssh-mux');
    this.onSessionsUpdated = options.onSessionsUpdated;
    this.hydrateSnapshotsFromConfig();
  }

  setOnSessionsUpdated(cb: (sessions: AgentSession[]) => Promise<void> | void): void {
    this.onSessionsUpdated = cb;
  }

  private ensureMuxDir(): void {
    if (!fs.existsSync(this.muxDir)) {
      fs.mkdirSync(this.muxDir, { recursive: true, mode: 0o700 });
    }
  }

  listConfigs(): RemoteHostConfig[] {
    if (!fs.existsSync(this.configPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as unknown;
      if (!Array.isArray(parsed)) return [];
      const out: RemoteHostConfig[] = [];
      for (const raw of parsed) {
        if (!raw || typeof raw !== 'object') continue;
        const r = raw as Partial<RemoteHostConfig>;
        const id = typeof r.id === 'string' && r.id.trim() ? slugifyHostId(r.id) : '';
        const label = typeof r.label === 'string' && r.label.trim() ? r.label.trim() : id;
        const sshHost = typeof r.sshHost === 'string' ? r.sshHost.trim() : '';
        const orcaEnvironment =
          typeof r.orcaEnvironment === 'string' && r.orcaEnvironment.trim()
            ? r.orcaEnvironment.trim()
            : undefined;
        if (!id || (!sshHost && !orcaEnvironment)) continue;
        const mode: RemoteHostMode =
          r.mode === 'ssh' || r.mode === 'orca' || r.mode === 'auto' ? r.mode : 'auto';
        out.push({
          id,
          label,
          mode,
          sshHost,
          orcaEnvironment,
          enabled: r.enabled !== false,
          pollIntervalSec: Math.max(15, Math.min(600, Number(r.pollIntervalSec ?? 30) || 30)),
          watchGpu: r.watchGpu !== false,
          alertOnGpuDrop: r.alertOnGpuDrop === true,
          tags: Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === 'string') : [],
          createdAt: typeof r.createdAt === 'string' ? r.createdAt : new Date().toISOString(),
          updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : new Date().toISOString(),
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  private saveConfigs(configs: RemoteHostConfig[]): void {
    const dir = path.dirname(this.configPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(this.configPath, `${JSON.stringify(configs, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  private createEmptySnapshot(config: RemoteHostConfig): RemoteHostSnapshot {
    return {
      config,
      status: config.enabled ? 'unknown' : 'disabled',
      channelUsed: null,
      latencyMs: null,
      hostname: null,
      os: null,
      arch: null,
      uptimeSec: null,
      cpuCores: null,
      load1m: null,
      load5m: null,
      load15m: null,
      memTotalMb: null,
      memUsedMb: null,
      memUsagePercent: null,
      gpus: [],
      computeProcesses: [],
      runtimes: [],
      sessionsTotal: 0,
      runningSessions: 0,
      waitingSessions: 0,
      consecutiveFailures: 0,
      lastError: null,
      lastCheckedAt: null,
      lastOnlineAt: null,
    };
  }

  private hydrateSnapshotsFromConfig(): void {
    const configs = this.listConfigs();
    const validIds = new Set(configs.map((c) => c.id));
    for (const key of Array.from(this.snapshots.keys())) {
      if (!validIds.has(key)) this.snapshots.delete(key);
    }
    for (const cfg of configs) {
      const existing = this.snapshots.get(cfg.id);
      if (existing) {
        existing.config = cfg;
        if (!cfg.enabled) existing.status = 'disabled';
      } else {
        this.snapshots.set(cfg.id, this.createEmptySnapshot(cfg));
      }
    }
  }

  listSnapshots(): RemoteHostSnapshot[] {
    this.hydrateSnapshotsFromConfig();
    return Array.from(this.snapshots.values());
  }

  getSnapshot(id: string): RemoteHostSnapshot | null {
    this.hydrateSnapshotsFromConfig();
    return this.snapshots.get(id) ?? null;
  }

  upsertConfig(input: {
    id?: string;
    label: string;
    mode?: RemoteHostMode;
    sshHost?: string;
    orcaEnvironment?: string;
    enabled?: boolean;
    pollIntervalSec?: number;
    watchGpu?: boolean;
    alertOnGpuDrop?: boolean;
    tags?: string[];
  }): RemoteHostConfig {
    const label = String(input.label ?? '').trim();
    const sshHost = String(input.sshHost ?? '').trim();
    const orcaEnvironment = input.orcaEnvironment?.trim() || undefined;
    const mode: RemoteHostMode =
      input.mode === 'ssh' || input.mode === 'orca' || input.mode === 'auto' ? input.mode : 'auto';

    if (!label) throw new Error('label is required');
    if (mode === 'ssh' && !sshHost) throw new Error('sshHost is required for ssh mode');
    if (mode === 'orca' && !orcaEnvironment) {
      throw new Error('orcaEnvironment is required for orca mode');
    }
    if (!sshHost && !orcaEnvironment) {
      throw new Error('请至少填写 SSH 主机别名或 Orca Environment 名称');
    }
    if (sshHost && !isValidRemoteTarget(sshHost, 'ssh')) {
      throw new Error(`非法的 sshHost 格式: ${sshHost}`);
    }
    if (orcaEnvironment && !isValidRemoteTarget(orcaEnvironment, 'orca')) {
      throw new Error(`非法的 orcaEnvironment 格式: ${orcaEnvironment}`);
    }

    const configs = this.listConfigs();
    const id = input.id?.trim() ? slugifyHostId(input.id) : slugifyHostId(sshHost || orcaEnvironment || label);
    const now = new Date().toISOString();
    const idx = configs.findIndex((c) => c.id === id);
    const prev = idx >= 0 ? configs[idx] : null;

    const next: RemoteHostConfig = {
      id,
      label,
      mode,
      sshHost,
      orcaEnvironment,
      enabled: input.enabled ?? prev?.enabled ?? true,
      pollIntervalSec: Math.max(
        15,
        Math.min(600, Number(input.pollIntervalSec ?? prev?.pollIntervalSec ?? 30) || 30)
      ),
      watchGpu: input.watchGpu ?? prev?.watchGpu ?? true,
      alertOnGpuDrop: input.alertOnGpuDrop ?? prev?.alertOnGpuDrop ?? false,
      tags: input.tags ?? prev?.tags ?? [],
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };

    if (idx >= 0) {
      configs[idx] = next;
    } else {
      configs.push(next);
    }
    this.saveConfigs(configs);
    this.hydrateSnapshotsFromConfig();
    if (!next.enabled) {
      this.deps.sessionService.demoteRemoteHostSessions(next.id);
    } else {
      this.nextPollAtMs.set(next.id, 0);
    }
    this.deps.notifier.emitEvent('inbox_updated', { source: 'remote_host_config', hostId: id });
    return next;
  }

  deleteConfig(id: string): boolean {
    const configs = this.listConfigs();
    const filtered = configs.filter((c) => c.id !== id);
    if (filtered.length === configs.length) return false;
    this.saveConfigs(filtered);
    this.snapshots.delete(id);
    this.nextPollAtMs.delete(id);
    this.gpuTrackers.delete(id);
    this.lastSshSuccessAtMs.delete(id);
    this.deps.sessionService.removeRemoteHostSessions(id);
    this.deps.notifier.emitEvent('inbox_updated', { source: 'remote_host_deleted', hostId: id });
    return true;
  }

  /**
   * Build compact host pills for Focus Inbox (Local Mac + enabled remote hosts).
   */
  getInboxHostPills(allSessions: AgentSession[]): InboxHostPill[] {
    const localRunning = allSessions.filter(
      (s) => (!s.hostId || s.hostId === 'local') && s.status === 'running'
    ).length;
    const localWaiting = allSessions.filter(
      (s) => (!s.hostId || s.hostId === 'local') && s.status === 'waiting_input'
    ).length;

    const pills: InboxHostPill[] = [
      {
        id: 'local',
        label: getLocalHostLabel(),
        isLocal: true,
        status: 'online',
        channelUsed: 'local',
        runningSessions: localRunning,
        waitingSessions: localWaiting,
        gpuSummary: null,
        maxGpuUtil: null,
        memUsagePercent: null,
        load1m: null,
        lastCheckedAt: new Date().toISOString(),
      },
    ];

    for (const snap of this.listSnapshots()) {
      if (!snap.config.enabled) continue;
      const hostSessions = allSessions.filter((s) => s.hostId === snap.config.id);
      const running = hostSessions.filter((s) => s.status === 'running').length;
      const waiting = hostSessions.filter((s) => s.status === 'waiting_input').length;

      let gpuSummary: string | null = null;
      let maxGpuUtil: number | null = null;
      if (snap.config.watchGpu && snap.gpus.length > 0) {
        maxGpuUtil = Math.round(Math.max(...snap.gpus.map((g) => g.utilPercent)));
        const shortModel = snap.gpus[0].name
          .replace(/^NVIDIA\s+/i, '')
          .replace(/\s+\d+GB.*$/i, '')
          .replace(/\s+HBM\d.*$/i, '')
          .trim();
        gpuSummary =
          snap.gpus.length > 1
            ? `${snap.gpus.length}x${shortModel} ${maxGpuUtil}%`
            : `${shortModel} ${maxGpuUtil}%`;
      }

      pills.push({
        id: snap.config.id,
        label: snap.config.label,
        isLocal: false,
        status: snap.status,
        channelUsed: snap.channelUsed,
        runningSessions: running,
        waitingSessions: waiting,
        gpuSummary,
        maxGpuUtil,
        memUsagePercent: snap.memUsagePercent,
        load1m: snap.load1m,
        lastCheckedAt: snap.lastCheckedAt,
      });
    }

    return pills;
  }

  private buildSshArgs(sshHost: string, remoteCmd: string[]): string[] {
    const baseArgs = [
      '-T',
      '-C',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=12',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
    ];
    // Windows OpenSSH does not support Unix-socket ControlMaster multiplexing
    if (process.platform !== 'win32') {
      this.ensureMuxDir();
      baseArgs.push(
        '-o',
        'ControlMaster=auto',
        '-o',
        'ControlPersist=300',
        '-o',
        `ControlPath=${path.join(this.muxDir, '%C')}`
      );
    }
    return [...baseArgs, '--', sshHost, ...remoteCmd];
  }

  private async resetSshMux(sshHost: string): Promise<void> {
    if (process.platform === 'win32' || !isValidRemoteTarget(sshHost, 'ssh')) return;
    try {
      this.ensureMuxDir();
      await runExecFile(
        'ssh',
        ['-O', 'exit', '-o', `ControlPath=${path.join(this.muxDir, '%C')}`, '--', sshHost],
        { timeoutMs: 2500 }
      );
    } catch {
      // ignore — stale socket may already be gone
    }
  }

  private async recordSshOutcome(sshHost: string, ok: boolean, timedOut: boolean): Promise<void> {
    if (ok) {
      this.sshConsecutiveTimeouts.set(sshHost, 0);
      return;
    }
    if (!timedOut) return;
    const count = (this.sshConsecutiveTimeouts.get(sshHost) ?? 0) + 1;
    if (count >= 2) {
      this.sshConsecutiveTimeouts.set(sshHost, 0);
      await this.resetSshMux(sshHost);
    } else {
      this.sshConsecutiveTimeouts.set(sshHost, count);
    }
  }

  private async probeViaSsh(
    sshHost: string
  ): Promise<{ ok: true; data: ProbePayload; latencyMs: number } | { ok: false; error: string }> {
    if (!isValidRemoteTarget(sshHost, 'ssh')) {
      return { ok: false, error: `非法 SSH 目标: ${sshHost}` };
    }
    const t0 = Date.now();
    const res = await runCommandWithStdin(
      'ssh',
      this.buildSshArgs(sshHost, ['python3', '-']),
      this.compressedProbePy,
      28_000
    );
    const latencyMs = Date.now() - t0;
    await this.recordSshOutcome(sshHost, res.ok, res.timedOut);
    if (!res.ok) {
      const msg = res.timedOut
        ? `SSH 探测超时 (${Math.round(latencyMs / 1000)}s)`
        : res.stderr.trim().split('\n').slice(-2).join(' | ') || `SSH exit=${res.code}`;
      return { ok: false, error: msg.slice(0, 220) };
    }
    const trimmed = res.stdout.trim();
    const jsonStart = trimmed.lastIndexOf('{"ok":');
    const jsonSlice = jsonStart >= 0 ? trimmed.slice(jsonStart) : trimmed;
    try {
      const data = JSON.parse(jsonSlice) as ProbePayload;
      if (!data.ok) return { ok: false, error: '远端探针返回 ok=false' };
      return { ok: true, data, latencyMs };
    } catch (err) {
      return {
        ok: false,
        error: `探针 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async probeViaOrca(
    envName: string
  ): Promise<{ ok: true; data: ProbePayload; latencyMs: number } | { ok: false; error: string }> {
    if (!isValidRemoteTarget(envName, 'orca')) {
      return { ok: false, error: `非法 Orca Environment: ${envName}` };
    }
    const orcaBin = resolveOrcaBin();
    const t0 = Date.now();
    const [psRes, memRes] = await Promise.all([
      runExecFile(orcaBin, ['worktree', 'ps', '--environment', envName, '--json'], { timeoutMs: 12_000 }),
      runExecFile(orcaBin, ['diagnostics', 'memory', '--environment', envName, '--json'], {
        timeoutMs: 12_000,
      }),
    ]);
    const latencyMs = Date.now() - t0;
    if (!psRes.ok) {
      return {
        ok: false,
        error: (psRes.stderr || 'Orca 远端环境不可达').trim().slice(0, 220),
      };
    }

    try {
      const psJson = JSON.parse(psRes.stdout) as {
        ok?: boolean;
        result?: {
          worktrees?: Array<{
            repo?: string;
            path?: string;
            branch?: string;
            displayName?: string;
            terminalPlatform?: string;
            lastOutputAt?: number;
            preview?: string;
            agents?: Array<{
              address?: string;
              agentType?: string;
              state?: string;
              title?: string | null;
              taskTitle?: string | null;
              conversationName?: string | null;
              lastAssistantMessage?: string | null;
              updatedAt?: number;
              programStatus?: { state?: string };
            }>;
          }>;
        };
      };
      if (!psJson.ok) return { ok: false, error: 'Orca worktree ps 返回失败' };

      const sessions: NonNullable<ProbePayload['sessions']> = [];
      let platformOs = 'linux';
      const nowMs = Date.now();
      for (const wt of psJson.result?.worktrees ?? []) {
        if (wt.terminalPlatform) platformOs = wt.terminalPlatform;
        const branch = wt.branch ? wt.branch.replace(/^refs\/heads\//, '') : null;
        for (const a of wt.agents ?? []) {
          const rawType = String(a.agentType ?? '').toLowerCase();
          const rt: RuntimeKind =
            rawType === 'antigravity'
              ? 'agy'
              : rawType === 'claude'
                ? 'claude'
                : rawType === 'codex'
                  ? 'codex'
                  : 'orca';
          const rawState = String(a.state ?? a.programStatus?.state ?? '').toLowerCase();
          const tsMs = Number(a.updatedAt || wt.lastOutputAt || nowMs);
          const ageMin = (nowMs - tsMs) / 60_000;
          let status: SessionStatus = 'idle';
          if (rawState === 'running' || rawState === 'working' || rawState === 'busy') {
            status = 'running';
          } else if (rawState === 'waiting' || rawState === 'needs_input' || rawState === 'approval') {
            status = 'waiting_input';
          } else if (rawState === 'error' || rawState === 'failed') {
            status = 'errored';
          } else if (ageMin <= 1440) {
            status = 'completed';
          }
          const extId = a.address || `${wt.displayName || 'wt'}-${rawType}`;
          sessions.push({
            runtime: rt,
            externalId: extId,
            title:
              a.taskTitle ||
              a.conversationName ||
              a.title ||
              `${wt.displayName || wt.repo || envName} (${rawType || 'agent'})`,
            preview: a.lastAssistantMessage || wt.preview || `Orca 远端终端 (${rawState || 'idle'})`,
            workspacePath: wt.path ?? null,
            status,
            model: rawType || 'Orca',
            gitBranch: branch,
            stepCount: 1,
            tokensUsed: 0,
            lastActivityAt: new Date(tsMs).toISOString(),
            lastUserInputAt: null,
            sourceMeta: {
              orcaEnvironment: envName,
              orcaTerminalHandle: a.address ?? null,
              channel: 'orca',
            },
          });
        }
      }

      let cpuCores: number | null = null;
      let load1m: number | null = null;
      let memTotalMb: number | null = null;
      let memUsedMb: number | null = null;
      let memUsagePercent: number | null = null;
      if (memRes.ok) {
        try {
          const mj = JSON.parse(memRes.stdout) as {
            result?: {
              host?: {
                totalMemory?: number;
                usedMemory?: number;
                memoryUsagePercent?: number;
                cpuCoreCount?: number;
                loadAverage1m?: number;
              };
            };
          };
          const h = mj.result?.host;
          if (h) {
            cpuCores = h.cpuCoreCount ?? null;
            load1m = typeof h.loadAverage1m === 'number' ? Math.round(h.loadAverage1m * 100) / 100 : null;
            memTotalMb = h.totalMemory ? Math.round(h.totalMemory / 1_048_576) : null;
            memUsedMb = h.usedMemory ? Math.round(h.usedMemory / 1_048_576) : null;
            memUsagePercent =
              typeof h.memoryUsagePercent === 'number'
                ? Math.round(h.memoryUsagePercent * 10) / 10
                : null;
          }
        } catch {
          // ignore
        }
      }

      const activeByRt = new Map<RuntimeKind, number>();
      for (const s of sessions) {
        if (s.status === 'running') {
          activeByRt.set(s.runtime, (activeByRt.get(s.runtime) ?? 0) + 1);
        }
      }

      return {
        ok: true,
        latencyMs,
        data: {
          ok: true,
          hostname: envName,
          os: platformOs,
          arch: null,
          uptimeSec: null,
          cpuCores,
          load1m,
          load5m: null,
          load15m: null,
          memTotalMb,
          memUsedMb,
          memUsagePercent,
          gpus: [],
          computeProcesses: [],
          runtimes: [
            {
              id: 'orca',
              name: 'Orca Remote Environment',
              health: 'healthy',
              processCount: sessions.length,
              cpuPercent: 0,
              memoryMb: 0,
              activeSessions: Array.from(activeByRt.values()).reduce((a, b) => a + b, 0),
              version: null,
              summary: `Orca 通道在线 | ${(psJson.result?.worktrees ?? []).length} 个 worktree`,
            },
          ],
          sessions,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: `Orca 响应解析失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async testConnection(input: {
    mode?: RemoteHostMode;
    sshHost?: string;
    orcaEnvironment?: string;
  }): Promise<{
    ok: boolean;
    channelUsed: 'ssh' | 'orca' | null;
    latencyMs: number | null;
    summary: string;
    error?: string;
  }> {
    const mode = input.mode ?? 'auto';
    if ((mode === 'ssh' || mode === 'auto') && input.sshHost?.trim()) {
      const r = await this.probeViaSsh(input.sshHost.trim());
      if (r.ok) {
        const gpus = r.data.gpus?.length ?? 0;
        const sess = r.data.sessions?.length ?? 0;
        return {
          ok: true,
          channelUsed: 'ssh',
          latencyMs: r.latencyMs,
          summary: `SSH 连通成功 (${r.latencyMs}ms) | ${r.data.cpuCores ?? '?'} 核 | ${gpus} GPU | ${sess} 近 36h 会话`,
        };
      }
      if (mode === 'ssh' || !input.orcaEnvironment?.trim()) {
        return { ok: false, channelUsed: null, latencyMs: null, summary: 'SSH 连通失败', error: r.error };
      }
    }
    if ((mode === 'orca' || mode === 'auto') && input.orcaEnvironment?.trim()) {
      const r = await this.probeViaOrca(input.orcaEnvironment.trim());
      if (r.ok) {
        return {
          ok: true,
          channelUsed: 'orca',
          latencyMs: r.latencyMs,
          summary: `Orca 通道连通成功 (${r.latencyMs}ms) | ${(r.data.sessions ?? []).length} 个托管终端`,
        };
      }
      return { ok: false, channelUsed: null, latencyMs: null, summary: 'Orca 连通失败', error: r.error };
    }
    return { ok: false, channelUsed: null, latencyMs: null, summary: '缺少连接参数', error: '请填写 sshHost 或 orcaEnvironment' };
  }

  async probeHost(
    id: string,
    options: { force?: boolean; silent?: boolean } = {}
  ): Promise<RemoteHostSnapshot | null> {
    this.hydrateSnapshotsFromConfig();
    const snap = this.snapshots.get(id);
    if (!snap) return null;
    const cfg = snap.config;
    if (!cfg.enabled && !options.force) {
      snap.status = 'disabled';
      return snap;
    }
    if (this.inflight.has(id)) return snap;
    this.inflight.add(id);

    const nowMs = Date.now();
    const checkedAt = new Date(nowMs).toISOString();

    try {
      let result:
        | { ok: true; data: ProbePayload; latencyMs: number; channel: 'ssh' | 'orca' }
        | { ok: false; error: string } = { ok: false, error: '未配置可用采集通道' };

      if ((cfg.mode === 'ssh' || cfg.mode === 'auto') && cfg.sshHost) {
        const r = await this.probeViaSsh(cfg.sshHost);
        if (r.ok) {
          result = { ...r, channel: 'ssh' };
        } else {
          result = r;
        }
      }

      if (!result.ok && (cfg.mode === 'orca' || cfg.mode === 'auto') && cfg.orcaEnvironment) {
        const r = await this.probeViaOrca(cfg.orcaEnvironment);
        if (r.ok) {
          result = { ...r, channel: 'orca' };
        } else if (cfg.mode === 'orca') {
          result = r;
        } else {
          result = { ok: false, error: `SSH: ${result.error} | Orca: ${r.error}`.slice(0, 260) };
        }
      }

      if (result.ok) {
        const d = result.data;
        if (result.channel === 'ssh') {
          this.lastSshSuccessAtMs.set(cfg.id, nowMs);
        }
        const lastSshMs = this.lastSshSuccessAtMs.get(cfg.id) ?? 0;
        const preserveCachedSsh =
          cfg.mode === 'auto' &&
          result.channel === 'orca' &&
          lastSshMs > 0 &&
          nowMs - lastSshMs <= 10 * 60_000;

        const rawSessions = d.sessions ?? [];
        const mappedSessions: AgentSession[] = rawSessions.map((s) => ({
          id: `remote:${cfg.id}:${s.runtime}:${s.externalId}`,
          runtime: s.runtime,
          externalId: s.externalId,
          title: s.title,
          preview: s.preview,
          workspacePath: s.workspacePath,
          status: s.status,
          model: s.model,
          gitBranch: s.gitBranch,
          stepCount: s.stepCount,
          tokensUsed: s.tokensUsed,
          lastActivityAt: s.lastActivityAt,
          lastUserInputAt: s.lastUserInputAt,
          linkedTaskId: null,
          hostId: cfg.id,
          hostLabel: cfg.label,
          sourceMeta: {
            ...(s.sourceMeta ?? {}),
            hostId: cfg.id,
            hostLabel: cfg.label,
            sshHost: cfg.sshHost || null,
            orcaEnvironment: cfg.orcaEnvironment || null,
            channel: result.channel,
            isRemote: true,
          },
        }));

        // Avoid wiping rich SSH GPU/session telemetry during a transient fallback to Orca
        const changed = preserveCachedSsh
          ? false
          : this.deps.sessionService.upsertRemoteSessions(cfg.id, cfg.label, mappedSessions);

        const effectiveRuntimes = preserveCachedSsh && snap.runtimes.length > 0 ? snap.runtimes : (d.runtimes ?? []);
        const effectiveGpus = cfg.watchGpu
          ? preserveCachedSsh && snap.gpus.length > 0
            ? snap.gpus
            : (d.gpus ?? [])
          : [];
        const hasDownRuntime = effectiveRuntimes.some((rt) => rt.health === 'down');
        const nextSnap: RemoteHostSnapshot = {
          config: cfg,
          status: hasDownRuntime ? 'degraded' : 'online',
          channelUsed: result.channel,
          latencyMs: result.latencyMs,
          hostname: d.hostname ?? (preserveCachedSsh ? snap.hostname : null),
          os: d.os ?? (preserveCachedSsh ? snap.os : null),
          arch: d.arch ?? (preserveCachedSsh ? snap.arch : null),
          uptimeSec: d.uptimeSec ?? (preserveCachedSsh ? snap.uptimeSec : null),
          cpuCores: d.cpuCores ?? (preserveCachedSsh ? snap.cpuCores : null),
          load1m: d.load1m ?? (preserveCachedSsh ? snap.load1m : null),
          load5m: d.load5m ?? (preserveCachedSsh ? snap.load5m : null),
          load15m: d.load15m ?? (preserveCachedSsh ? snap.load15m : null),
          memTotalMb: d.memTotalMb ?? (preserveCachedSsh ? snap.memTotalMb : null),
          memUsedMb: d.memUsedMb ?? (preserveCachedSsh ? snap.memUsedMb : null),
          memUsagePercent: d.memUsagePercent ?? (preserveCachedSsh ? snap.memUsagePercent : null),
          gpus: effectiveGpus,
          computeProcesses:
            preserveCachedSsh && snap.computeProcesses.length > 0
              ? snap.computeProcesses
              : (d.computeProcesses ?? []),
          runtimes: effectiveRuntimes,
          sessionsTotal: preserveCachedSsh ? snap.sessionsTotal : mappedSessions.length,
          runningSessions: preserveCachedSsh
            ? snap.runningSessions
            : mappedSessions.filter((s) => s.status === 'running').length,
          waitingSessions: preserveCachedSsh
            ? snap.waitingSessions
            : mappedSessions.filter((s) => s.status === 'waiting_input').length,
          consecutiveFailures: 0,
          lastError: preserveCachedSsh
            ? 'SSH 瞬时超时，已临时回退 Orca 保活（保留最近 SSH 指标）'
            : null,
          lastCheckedAt: checkedAt,
          lastOnlineAt: checkedAt,
        };
        this.snapshots.set(cfg.id, nextSnap);
        this.nextPollAtMs.set(cfg.id, nowMs + cfg.pollIntervalSec * 1000);

        if (changed) {
          this.deps.notifier.emitEvent('inbox_updated', {
            source: 'remote_probe',
            hostId: cfg.id,
          });
        }
        if (this.onSessionsUpdated && !options.silent && !preserveCachedSsh) {
          await this.onSessionsUpdated(this.deps.sessionService.list({ limit: 240 }));
        }
        if (
          !preserveCachedSsh &&
          cfg.alertOnGpuDrop &&
          cfg.watchGpu &&
          !options.silent &&
          this.baselineSeeded
        ) {
          await this.checkGpuDropAlerts(cfg, nextSnap.gpus);
        } else if (!preserveCachedSsh && cfg.watchGpu) {
          this.seedGpuTrackers(cfg.id, nextSnap.gpus);
        }
        return nextSnap;
      }

      // Failure path with gentler backoff (30s -> 60s -> 120s); require 3 consecutive failures before offline
      const failures = snap.consecutiveFailures + 1;
      const backoffSec = computeRemoteProbeBackoffSec(failures);
      const updatedSnap: RemoteHostSnapshot = {
        ...snap,
        config: cfg,
        status: failures >= 3 ? 'offline' : 'degraded',
        consecutiveFailures: failures,
        lastError: result.error,
        lastCheckedAt: checkedAt,
      };
      this.snapshots.set(cfg.id, updatedSnap);
      this.nextPollAtMs.set(cfg.id, nowMs + backoffSec * 1000);

      if (failures >= 3) {
        this.deps.sessionService.demoteRemoteHostSessions(cfg.id);
        this.deps.notifier.emitEvent('inbox_updated', {
          source: 'remote_offline',
          hostId: cfg.id,
        });
        const settings = this.deps.db.getSettings();
        if (
          this.baselineSeeded &&
          !options.silent &&
          !settings.killSwitch &&
          settings.notifyOnDaemonDown
        ) {
          await this.deps.notifier.notify({
            dedupKey: `remote_offline:${cfg.id}`,
            priority: 'P1',
            cardTemplate: 'orange',
            title: `远端设备失联：${cfg.label}`,
            body: `连续 ${failures} 次探测 **${cfg.label}** 失败，已自动退避至每 ${backoffSec}s 重试。\n**原因**：${result.error}`,
            cardFields: [
              { label: '设备', value: cfg.label },
              { label: '模式', value: cfg.mode.toUpperCase() },
            ],
          });
        }
      }

      return updatedSnap;
    } finally {
      this.inflight.delete(id);
    }
  }

  private seedGpuTrackers(hostId: string, gpus: RemoteGpuMetric[]): void {
    for (const g of gpus) {
      const key = `${hostId}:${g.index}`;
      const existing = this.gpuTrackers.get(key);
      if (!existing) {
        this.gpuTrackers.set(key, {
          highPolls: g.utilPercent >= 30 ? 1 : 0,
          lowPolls: 0,
          peakMemMb: g.memUsedMb,
          alertedIdle: false,
        });
      }
    }
  }

  private async checkGpuDropAlerts(cfg: RemoteHostConfig, gpus: RemoteGpuMetric[]): Promise<void> {
    const settings = this.deps.db.getSettings();
    if (settings.killSwitch) return;
    for (const g of gpus) {
      const key = `${cfg.id}:${g.index}`;
      const tr = this.gpuTrackers.get(key) ?? {
        highPolls: 0,
        lowPolls: 0,
        peakMemMb: 0,
        alertedIdle: false,
      };
      if (g.utilPercent >= 30) {
        tr.highPolls += 1;
        tr.lowPolls = 0;
        tr.peakMemMb = Math.max(tr.peakMemMb, g.memUsedMb);
        tr.alertedIdle = false;
      } else if (g.utilPercent <= 5) {
        tr.lowPolls += 1;
        const memDropped = tr.peakMemMb > 4000 && g.memUsedMb < tr.peakMemMb * 0.4;
        if (tr.highPolls >= 2 && tr.lowPolls >= 2 && memDropped && !tr.alertedIdle) {
          tr.alertedIdle = true;
          tr.highPolls = 0;
          await this.deps.notifier.notify({
            dedupKey: `gpu_idle:${cfg.id}:${g.index}`,
            priority: 'P2',
            cardTemplate: 'blue',
            title: `[${cfg.label}] GPU #${g.index} 已空闲（任务可能结束）`,
            body: `**${g.name}** 利用率降至 **${Math.round(g.utilPercent)}%**，显存从峰值 **${(tr.peakMemMb / 1024).toFixed(1)} GiB** 降至 **${(g.memUsedMb / 1024).toFixed(1)} GiB**。建议确认训练/评测任务是否正常收尾。`,
            cardFields: [
              { label: '设备', value: cfg.label },
              { label: 'GPU', value: `#${g.index} ${g.name}` },
            ],
          });
        }
      }
      this.gpuTrackers.set(key, tr);
    }
  }

  async probeDueHosts(options: { force?: boolean; silent?: boolean } = {}): Promise<RemoteHostSnapshot[]> {
    const configs = this.listConfigs().filter((c) => c.enabled);
    const nowMs = Date.now();
    const results: RemoteHostSnapshot[] = [];
    for (const cfg of configs) {
      const dueAt = this.nextPollAtMs.get(cfg.id) ?? 0;
      if (!options.force && nowMs < dueAt) continue;
      const snap = await this.probeHost(cfg.id, options);
      if (snap) results.push(snap);
    }
    if (!this.baselineSeeded) {
      this.baselineSeeded = true;
    }
    return results;
  }

  /**
   * Fetch recent transcript lines on demand for a remote session detail drawer.
   */
  async execSshPython(
    hostId: string,
    pythonScript: string,
    timeoutMs = 25_000
  ): Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }> {
    const cfg = this.listConfigs().find((c) => c.id === hostId);
    if (!cfg || !cfg.enabled) {
      return { ok: false, stdout: '', stderr: '', error: 'Host not found or disabled' };
    }
    const sshHost = cfg.sshHost?.trim() ?? '';
    if (!sshHost || !isValidRemoteTarget(sshHost, 'ssh')) {
      return { ok: false, stdout: '', stderr: '', error: 'No valid SSH host configured' };
    }
    const payload = pythonScript.length > 4096 ? wrapCompressedPython(pythonScript) : pythonScript;
    const res = await runCommandWithStdin(
      'ssh',
      this.buildSshArgs(sshHost, ['python3', '-']),
      payload,
      timeoutMs
    );
    await this.recordSshOutcome(sshHost, res.ok, res.timedOut);
    if (!res.ok) {
      return {
        ok: false,
        stdout: res.stdout,
        stderr: res.stderr,
        error: res.timedOut ? `SSH timed out after ${timeoutMs}ms` : res.stderr.trim().slice(0, 240) || `exit ${res.code}`,
      };
    }
    return { ok: true, stdout: res.stdout, stderr: res.stderr };
  }

  async fetchRemoteSessionTranscript(session: AgentSession): Promise<string[]> {
    const hostId = session.hostId;
    if (!hostId || hostId === 'local') return [];
    const cfg = this.listConfigs().find((c) => c.id === hostId);
    const meta = session.sourceMeta ?? {};
    const transcriptPath = typeof meta.transcriptPath === 'string' ? meta.transcriptPath : '';
    const format = typeof meta.transcriptFormat === 'string' ? meta.transcriptFormat : 'agy';
    const sshHost = cfg?.sshHost || (typeof meta.sshHost === 'string' ? meta.sshHost : '');

    if (transcriptPath && sshHost && isValidRemoteTarget(sshHost, 'ssh')) {
      const payload = JSON.stringify({ path: transcriptPath, format });
      const scriptB64 = Buffer.from(REMOTE_TRANSCRIPT_TAIL_PY, 'utf8').toString('base64');
      const res = await runCommandWithStdin(
        'ssh',
        this.buildSshArgs(sshHost, [
          'python3',
          '-c',
          `"import base64;exec(base64.b64decode('${scriptB64}'))"`,
        ]),
        payload,
        8000
      );
      if (res.ok) {
        try {
          const parsed = JSON.parse(res.stdout.trim()) as { lines?: string[] };
          if (Array.isArray(parsed.lines)) return parsed.lines;
        } catch {
          // fall through
        }
      }
    }

    const orcaEnv =
      cfg?.orcaEnvironment || (typeof meta.orcaEnvironment === 'string' ? meta.orcaEnvironment : '');
    const termHandle =
      typeof meta.orcaTerminalHandle === 'string' ? meta.orcaTerminalHandle : '';
    if (orcaEnv && termHandle && isValidRemoteTarget(orcaEnv, 'orca')) {
      const res = await runExecFile(
        resolveOrcaBin(),
        ['terminal', 'read', '--environment', orcaEnv, '--terminal', termHandle, '--screen', '--limit', '30', '--json'],
        { timeoutMs: 8000 }
      );
      if (res.ok) {
        try {
          const parsed = JSON.parse(res.stdout) as { result?: { terminal?: { tail?: string[] } } };
          return (parsed.result?.terminal?.tail ?? []).filter((l) => l.trim().length > 0).slice(-24);
        } catch {
          // ignore
        }
      }
    }

    return [];
  }

  /**
   * Discover candidate remote machines from Orca CLI environments/hosts and ~/.ssh/config (+ Includes).
   */
  async discoverCandidates(): Promise<DiscoveredRemoteCandidate[]> {
    const existing = this.listConfigs();
    const existingSet = new Set<string>();
    for (const c of existing) {
      existingSet.add(c.id.toLowerCase());
      if (c.sshHost) existingSet.add(c.sshHost.toLowerCase());
      if (c.orcaEnvironment) existingSet.add(c.orcaEnvironment.toLowerCase());
    }

    const map = new Map<string, DiscoveredRemoteCandidate>();
    const merge = (
      name: string,
      source: 'orca_env' | 'orca_ssh' | 'ssh_config',
      opts: { connected?: boolean; orcaEnv?: string } = {}
    ) => {
      const clean = name.trim();
      if (!clean || clean === 'local' || clean.includes('*') || clean.includes('?')) return;
      if (!isValidRemoteTarget(clean, 'ssh')) return;
      const key = clean.toLowerCase();
      const prev = map.get(key);
      if (prev) {
        if (!prev.sources.includes(source)) prev.sources.push(source);
        if (opts.connected) prev.connected = true;
        if (opts.orcaEnv) prev.orcaEnvironment = opts.orcaEnv;
        return;
      }
      const suggestedId = slugifyHostId(clean);
      map.set(key, {
        suggestedId,
        label: clean,
        sshHost: source === 'orca_env' ? '' : clean,
        orcaEnvironment: opts.orcaEnv,
        sources: [source],
        connected: Boolean(opts.connected),
        alreadyAdded: existingSet.has(key) || existingSet.has(suggestedId),
      });
    };

    // 1. Parse ~/.ssh/config and Include files (strictly Host lines only; never reads keys)
    const visited = new Set<string>();
    const parseSshFile = (filePath: string, depth = 0) => {
      if (depth > 3) return;
      const resolved = filePath.startsWith('~')
        ? path.join(this.homeDir, filePath.slice(1))
        : path.isAbsolute(filePath)
          ? filePath
          : path.join(this.homeDir, '.ssh', filePath);
      if (visited.has(resolved) || !fs.existsSync(resolved)) return;
      visited.add(resolved);
      try {
        const content = fs.readFileSync(resolved, 'utf8');
        for (const rawLine of content.split('\n')) {
          const line = rawLine.replace(/#.*$/, '').trim();
          if (!line) continue;
          const inc = line.match(/^Include\s+(.+)$/i);
          if (inc) {
            for (const pattern of inc[1].split(/\s+/)) {
              if (!pattern) continue;
              if (pattern.includes('*')) {
                const dir = path.dirname(
                  pattern.startsWith('~') ? path.join(this.homeDir, pattern.slice(1)) : pattern
                );
                if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
                  for (const entry of fs.readdirSync(dir)) {
                    parseSshFile(path.join(dir, entry), depth + 1);
                  }
                }
              } else {
                parseSshFile(pattern, depth + 1);
              }
            }
            continue;
          }
          const hm = line.match(/^Host\s+(.+)$/i);
          if (hm) {
            for (const token of hm[1].split(/\s+/)) {
              if (token && !token.startsWith('!') && !token.includes('*') && !token.includes('?')) {
                merge(token, 'ssh_config');
              }
            }
          }
        }
      } catch {
        // ignore unreadable ssh config file
      }
    };
    parseSshFile(path.join(this.homeDir, '.ssh', 'config'));

    // 2. Query Orca host list (if installed & running)
    const orcaBin = resolveOrcaBin();
    const hostRes = await runExecFile(orcaBin, ['host', 'list', '--json'], { timeoutMs: 3500 });
    if (hostRes.ok) {
      try {
        const parsed = JSON.parse(hostRes.stdout) as {
          result?: {
            hosts?: Array<{ kind?: string; name?: string; connected?: boolean }>;
          };
        };
        for (const h of parsed.result?.hosts ?? []) {
          if (!h.name) continue;
          if (h.kind === 'environment') {
            merge(h.name, 'orca_env', { connected: true, orcaEnv: h.name });
          } else if (h.kind === 'ssh') {
            merge(h.name, 'orca_ssh', { connected: Boolean(h.connected) });
          }
        }
      } catch {
        // ignore
      }
    }

    // Ensure sshHost populated when candidate also appeared in orca_ssh or ssh_config
    const list = Array.from(map.values()).map((c) => {
      if (!c.sshHost && (c.sources.includes('ssh_config') || c.sources.includes('orca_ssh'))) {
        return { ...c, sshHost: c.label };
      }
      return c;
    });

    // Sort: connected first, orca_env first, jump/proxy hosts last
    const isProxy = (name: string) => /(^jump|proxy|\.workspace\.)/i.test(name);
    list.sort((a, b) => {
      if (a.connected !== b.connected) return a.connected ? -1 : 1;
      const aEnv = a.sources.includes('orca_env');
      const bEnv = b.sources.includes('orca_env');
      if (aEnv !== bEnv) return aEnv ? -1 : 1;
      const aP = isProxy(a.label);
      const bP = isProxy(b.label);
      if (aP !== bP) return aP ? 1 : -1;
      return a.label.localeCompare(b.label);
    });
    return list;
  }
}
