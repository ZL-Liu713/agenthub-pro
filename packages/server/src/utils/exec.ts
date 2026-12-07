import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export async function runExecFile(
  file: string,
  args: string[],
  options: { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<ExecResult> {
  const timeoutMs = options.timeoutMs ?? 6000;
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
    });
    return { ok: true, code: 0, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (err: unknown) {
    const e = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
      signal?: string;
      message?: string;
    };
    return {
      ok: false,
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? '',
      timedOut: Boolean(e.killed && e.signal === 'SIGTERM'),
    };
  }
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  cpuPercent: number;
  memoryMb: number;
  etimeSec: number;
  command: string;
}

export function parseEtimeToSeconds(etime: string): number {
  // Formats: mm:ss, hh:mm:ss, dd-hh:mm:ss
  const trimmed = etime.trim();
  let days = 0;
  let rest = trimmed;
  if (trimmed.includes('-')) {
    const [d, r] = trimmed.split('-');
    days = Number.parseInt(d, 10) || 0;
    rest = r ?? '0:0';
  }
  const parts = rest.split(':').map((n) => Number.parseInt(n, 10) || 0);
  if (parts.length === 3) {
    return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2) {
    return days * 86400 + parts[0] * 60 + parts[1];
  }
  return days * 86400 + (parts[0] || 0);
}

export function getLocalHostLabel(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return 'Windows 本机';
  if (platform === 'darwin') return 'Mac 本机';
  return 'Linux 本机';
}

export function resolveOrcaCliPath(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === 'win32') {
    const candidates = [
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe') : '',
      env.ProgramFiles ? path.join(env.ProgramFiles, 'Orca', 'resources', 'bin', 'orca.exe') : '',
      path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
    ].filter(Boolean);
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return 'orca.exe';
  }
  const appBin = '/Applications/Orca.app/Contents/Resources/bin/orca';
  if (fs.existsSync(appBin)) return appBin;
  return 'orca';
}

export function resolveAgyCliPath(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): string {
  if (process.platform === 'win32') {
    const candidates = [
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : '',
      path.join(homeDir, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
      path.join(homeDir, '.local', 'bin', 'agy.exe'),
    ].filter(Boolean);
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return 'agy.exe';
  }
  const agyBin = path.join(homeDir, '.local', 'bin', 'agy');
  return fs.existsSync(agyBin) ? agyBin : 'agy';
}

export function resolveCodexCliPath(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): string {
  const nodeBinDir = path.dirname(process.execPath);
  if (process.platform === 'win32') {
    const candidates = [
      env.APPDATA ? path.join(env.APPDATA, 'npm', 'codex.cmd') : '',
      path.join(homeDir, 'AppData', 'Roaming', 'npm', 'codex.cmd'),
      path.join(nodeBinDir, 'codex.cmd'),
      path.join(nodeBinDir, 'codex.exe'),
    ].filter(Boolean);
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return 'codex.cmd';
  }
  const codexBin = path.join(nodeBinDir, 'codex');
  return fs.existsSync(codexBin) ? codexBin : 'codex';
}

function parseWinDateMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  const msMatch = trimmed.match(/^\/Date\((\d+)(?:[+-]\d+)?\)\/$/);
  if (msMatch) {
    const ms = Number.parseInt(msMatch[1], 10);
    return Number.isFinite(ms) ? ms : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

export function parseWindowsProcessesJson(stdout: string, nowMs = Date.now()): ProcessInfo[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const items: ProcessInfo[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as {
      ProcessId?: number;
      ParentProcessId?: number;
      WorkingSetSize?: number;
      CreationDate?: string;
      Name?: string;
      ExecutablePath?: string;
      CommandLine?: string;
    };
    const pid = Number(r.ProcessId);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const ppid = Number(r.ParentProcessId) || 0;
    const wsBytes = Number(r.WorkingSetSize) || 0;
    const memoryMb = Math.round((wsBytes / (1024 * 1024)) * 10) / 10;
    const createdMs = parseWinDateMs(r.CreationDate);
    const etimeSec = createdMs !== null ? Math.max(0, Math.round((nowMs - createdMs) / 1000)) : 0;
    const command = String(r.CommandLine || r.ExecutablePath || r.Name || '').trim();
    items.push({
      pid,
      ppid,
      cpuPercent: 0,
      memoryMb,
      etimeSec,
      command,
    });
  }
  return items;
}

export async function listProcesses(): Promise<ProcessInfo[]> {
  if (process.platform === 'win32') {
    const psScript =
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,CreationDate,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress';
    const res = await runExecFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeoutMs: 8000 }
    );
    if (!res.ok) return [];
    return parseWindowsProcessesJson(res.stdout);
  }
  const res = await runExecFile('ps', ['-axo', 'pid=,ppid=,pcpu=,rss=,etime=,command='], {
    timeoutMs: 4000,
  });
  if (!res.ok) return [];
  const items: ProcessInfo[] = [];
  for (const line of res.stdout.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+([^\s]+)\s+(.*)$/);
    if (!m) continue;
    items.push({
      pid: Number.parseInt(m[1], 10),
      ppid: Number.parseInt(m[2], 10),
      cpuPercent: Number.parseFloat(m[3]) || 0,
      memoryMb: Math.round(((Number.parseInt(m[4], 10) || 0) / 1024) * 10) / 10,
      etimeSec: parseEtimeToSeconds(m[5]),
      command: m[6] ?? '',
    });
  }
  return items;
}

export function readLogTail(filePath: string, maxLines = 80, maxBytes = 65536): string[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const stat = fs.statSync(filePath);
    const size = stat.size;
    if (size === 0) return [];
    const readBytes = Math.min(size, maxBytes);
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(readBytes);
      fs.readSync(fd, buf, 0, readBytes, size - readBytes);
      const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
      return lines.slice(-maxLines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

function parseLogLineTimestampMs(line: string, nowMs: number): number | null {
  // 1. ISO-8601 / logfmt time=2026-12-06T13:14:39.820+08:00
  const isoMatch = line.match(
    /(?:^|\btime=)(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/
  );
  if (isoMatch) {
    const ms = Date.parse(isoMatch[1].replace(' ', 'T'));
    if (!Number.isNaN(ms)) return ms;
  }

  // 2. glog format: I1206 16:25:38.798246 ... / E1206 16:25:39.700398 ...
  const glogMatch = line.match(/^[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/);
  if (glogMatch) {
    const now = new Date(nowMs);
    const month = Number.parseInt(glogMatch[1], 10) - 1;
    const day = Number.parseInt(glogMatch[2], 10);
    const hour = Number.parseInt(glogMatch[3], 10);
    const min = Number.parseInt(glogMatch[4], 10);
    const sec = Number.parseInt(glogMatch[5], 10);
    let dt = new Date(now.getFullYear(), month, day, hour, min, sec);
    // Handle year boundary (e.g. Dec line seen in early Jan)
    if (dt.getTime() - nowMs > 7 * 86400_000) {
      dt = new Date(now.getFullYear() - 1, month, day, hour, min, sec);
    }
    return dt.getTime();
  }

  return null;
}

const BENIGN_LOG_PATTERNS = [
  /Failed to close MCP instance.*signal:\s*terminated/i,
  /shutting down/i,
  /context canceled/i,
  /graceful shutdown/i,
];

export function countRecentErrorLines(
  lines: string[],
  withinMinutes = 60,
  nowMs = Date.now()
): number {
  const cutoffMs = nowMs - withinMinutes * 60_000;
  let count = 0;

  for (const line of lines) {
    if (!line || BENIGN_LOG_PATTERNS.some((rx) => rx.test(line))) continue;

    // Respect line timestamps when present so stale historical logs never keep alarms stuck
    const tsMs = parseLogLineTimestampMs(line, nowMs);
    if (tsMs !== null && tsMs < cutoffMs) continue;

    // Structured logfmt level check: ignore INFO/WARN/DEBUG even if a field is named `error="..."`
    const levelMatch = line.match(/\blevel=([A-Z]+)\b/i);
    if (levelMatch) {
      const lvl = levelMatch[1].toUpperCase();
      if (lvl === 'ERROR' || lvl === 'FATAL' || lvl === 'PANIC') {
        count += 1;
      }
      continue;
    }

    // glog severity prefix: only E (error) / F (fatal)
    if (/^[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}/.test(line)) {
      if (line.startsWith('E') || line.startsWith('F')) {
        count += 1;
      }
      continue;
    }

    // Fallback for unstructured logs
    if (/\b(ERROR|FATAL|UnhandledPromise|ECONNREFUSED|panic|crash)\b/.test(line)) {
      count += 1;
    }
  }

  return count;
}
