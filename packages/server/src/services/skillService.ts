import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ArchivedSkillItem,
  McpServerAsset,
  PluginAsset,
  RuntimeKind,
  RuntimeSkillToolSummary,
  SkillAsset,
  SkillSource,
  SkillToolsTelemetry,
  ToolCategory,
  ToolUsageMetric,
} from '@agenthub/shared';
import type { AppDatabase } from '../db/database.js';

interface RawSkill {
  name: string;
  dirName: string;
  description: string;
  source: SkillSource;
  pluginName: string | null;
  filePath: string;
  skillDir: string;
  sizeBytes: number;
  frontmatterChars: number;
  contentHash: string;
  modifiedAt: string;
  canArchive: boolean;
  protectedReason: string | null;
}

interface SkillUsageStats {
  count: number;
  sessions: Set<string>;
  runtimes: Set<RuntimeKind>;
  lastUsedMs: number;
}

interface ToolAccum {
  calls30d: number;
  calls7d: number;
  sessions: Set<string>;
  byRuntime: Partial<Record<RuntimeKind, number>>;
  lastUsedMs: number;
}

interface CollectedTelemetry {
  collectedAtMs: number;
  skillUsage: Map<string, SkillUsageStats>;
  toolUsage: Map<string, ToolAccum>;
  runtimeStats: Map<
    RuntimeKind,
    { toolCalls30d: number; skillCalls30d: number; pollingCalls30d: number; sessions: Set<string> }
  >;
  scannedSessions30d: number;
}

interface ArchiveManifest {
  version: number;
  items: ArchivedSkillItem[];
}

const POLLING_TOOLS = new Set(['wait', 'sleep', 'schedule', 'manage_task']);
const SHELL_TOOLS = new Set(['exec', 'run_command', 'Bash', 'shell', 'terminal', 'run_shell']);
const FILE_TOOLS = new Set([
  'read_file',
  'Read',
  'write_file',
  'Write',
  'list_dir',
  'find_by_name',
  'view_file',
  'LS',
  'list_resources',
  'read_resource',
]);
const EDIT_TOOLS = new Set([
  'edit_file',
  'Edit',
  'MultiEdit',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
  'NotebookEdit',
]);
const SEARCH_TOOLS = new Set(['grep_search', 'Grep', 'Glob', 'search_code', 'ToolSearch']);
const AGENT_TOOLS = new Set([
  'invoke_subagent',
  'send_message',
  'manage_subagents',
  'define_subagent',
  'run_workflow',
  'swarm',
  'Agent',
  'Task',
  'TaskStop',
  'spawn_agent',
  'wait_agent',
]);
const WEB_TOOLS = new Set(['search_web', 'WebSearch', 'WebFetch', 'read_url_content']);

const SKILL_PATH_RE = /([A-Za-z0-9._-]+)\/SKILL\.md/g;
const DOLLAR_SKILL_RE = /\$([a-z][a-z0-9_-]{2,40})/g;
const SAFE_PLUGIN_NAME_RE = /^[a-zA-Z0-9._-]{1,80}$/;

function parseFrontmatter(
  content: string,
  fallbackName: string
): { name: string; description: string; frontmatterChars: number } {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) {
    const desc = content.slice(0, 180).replace(/\s+/g, ' ').trim();
    return { name: fallbackName, description: desc, frontmatterChars: desc.length + fallbackName.length };
  }
  const fm = m[1];
  const nameMatch = fm.match(/^name:\s*["']?([^\n"']+)["']?/m);
  const descMatch = fm.match(/^description:\s*(?:>-?\s*\n\s*)?["']?([^\n"']+(?:\n\s+[^\n]+)*)["']?/m);
  const name = (nameMatch?.[1] ?? fallbackName).trim();
  const description = (descMatch?.[1] ?? '')
    .replace(/\n\s+/g, ' ')
    .replace(/^["']|["']$/g, '')
    .trim()
    .slice(0, 280);
  return { name, description, frontmatterChars: fm.length + 40 };
}

export function extractMcpServerName(toolName: string): string | null {
  if (toolName.startsWith('mcp__')) {
    const rest = toolName.slice(5);
    const idx = rest.indexOf('__');
    return idx > 0 ? rest.slice(0, idx) : rest || null;
  }
  if (toolName.startsWith('mcp_')) {
    const rest = toolName.slice(4);
    const idx = rest.indexOf('_');
    if (idx <= 0) return rest || null;
    const prefix = rest.slice(0, idx);
    // Preserve compound server names like codex-workflow_bytedcli or agy-fast_fast
    if (prefix.includes('-')) return prefix;
    return prefix;
  }
  return null;
}

export function classifyToolName(toolName: string): {
  category: ToolCategory;
  isPollingRisk: boolean;
  mcpServer: string | null;
} {
  if (POLLING_TOOLS.has(toolName)) {
    return { category: 'polling', isPollingRisk: true, mcpServer: null };
  }
  if (toolName.startsWith('mcp_') || toolName.startsWith('mcp__')) {
    return { category: 'mcp', isPollingRisk: false, mcpServer: extractMcpServerName(toolName) };
  }
  if (SHELL_TOOLS.has(toolName)) return { category: 'shell', isPollingRisk: false, mcpServer: null };
  if (FILE_TOOLS.has(toolName)) return { category: 'file', isPollingRisk: false, mcpServer: null };
  if (EDIT_TOOLS.has(toolName)) return { category: 'edit', isPollingRisk: false, mcpServer: null };
  if (SEARCH_TOOLS.has(toolName)) return { category: 'search', isPollingRisk: false, mcpServer: null };
  if (AGENT_TOOLS.has(toolName)) return { category: 'agent', isPollingRisk: false, mcpServer: null };
  if (WEB_TOOLS.has(toolName)) return { category: 'web', isPollingRisk: false, mcpServer: null };
  return { category: 'other', isPollingRisk: false, mcpServer: null };
}

function scanSkillDir(
  baseDir: string,
  source: SkillSource,
  pluginName: string | null,
  options: {
    protectedNames?: Set<string>;
    protectedReason?: string | null;
    allProtected?: boolean;
  } = {}
): RawSkill[] {
  if (!fs.existsSync(baseDir)) return [];
  const results: RawSkill[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillDir = path.join(baseDir, entry.name);
    const skillMd = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillMd)) continue;
    try {
      const content = fs.readFileSync(skillMd, 'utf8');
      const stat = fs.statSync(skillMd);
      const { name, description, frontmatterChars } = parseFrontmatter(content, entry.name);
      const contentHash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
      const isProtected =
        Boolean(options.allProtected) ||
        Boolean(options.protectedNames?.has(entry.name)) ||
        Boolean(options.protectedNames?.has(name));
      results.push({
        name,
        dirName: entry.name,
        description,
        source,
        pluginName,
        filePath: skillMd,
        skillDir,
        sizeBytes: stat.size,
        frontmatterChars,
        contentHash,
        modifiedAt: stat.mtime.toISOString(),
        canArchive: !isProtected,
        protectedReason: isProtected ? (options.protectedReason ?? '系统保护') : null,
      });
    } catch {
      // ignore unreadable skill
    }
  }
  return results;
}

function walkJsonlFiles(baseDir: string, cutoffMs: number, maxDepth = 4): Array<{ filePath: string; mtimeMs: number; size: number }> {
  const out: Array<{ filePath: string; mtimeMs: number; size: number }> = [];
  if (!fs.existsSync(baseDir)) return out;
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(fp, depth + 1);
      } else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(fp);
          if (st.mtimeMs >= cutoffMs && st.size > 0 && st.size <= 180_000_000) {
            out.push({ filePath: fp, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch {
          // ignore
        }
      }
    }
  };
  walk(baseDir, 0);
  return out;
}

function isPathInsideDir(targetPath: string, parentDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function moveDirSafe(srcDir: string, destDir: string): void {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  try {
    fs.renameSync(srcDir, destDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EXDEV') {
      fs.cpSync(srcDir, destDir, { recursive: true });
      fs.rmSync(srcDir, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

export class SkillCatalogService {
  private telemetryCache: { builtAtMs: number; data: SkillToolsTelemetry } | null = null;
  private rawSkillMeta = new Map<
    string,
    {
      dirName: string;
      sizeBytes: number;
      frontmatterChars: number;
      canArchive: boolean;
      protectedReason: string | null;
    }
  >();
  private lastCollected: CollectedTelemetry | null = null;

  constructor(
    private readonly appDb: AppDatabase,
    private readonly homeDir = os.homedir()
  ) {}

  invalidateTelemetryCache(): void {
    this.telemetryCache = null;
    this.lastCollected = null;
  }

  private getArchiveRootDir(): string {
    return path.join(this.homeDir, '.agenthub-pro', 'archived-skills');
  }

  private getArchiveManifestPath(): string {
    return path.join(this.getArchiveRootDir(), 'manifest.json');
  }

  private readArchiveManifest(): ArchiveManifest {
    const mp = this.getArchiveManifestPath();
    if (!fs.existsSync(mp)) return { version: 1, items: [] };
    try {
      const parsed = JSON.parse(fs.readFileSync(mp, 'utf8')) as Partial<ArchiveManifest>;
      const items = Array.isArray(parsed.items)
        ? parsed.items.filter(
            (it): it is ArchivedSkillItem =>
              Boolean(it && typeof it.id === 'string' && typeof it.archiveDir === 'string' && fs.existsSync(it.archiveDir))
          )
        : [];
      return { version: 1, items };
    } catch {
      return { version: 1, items: [] };
    }
  }

  private writeArchiveManifest(manifest: ArchiveManifest): void {
    const root = this.getArchiveRootDir();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(this.getArchiveManifestPath(), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }

  private getOrcaManagedSkillNames(): Set<string> {
    const set = new Set<string>();
    const digestDir = path.join(this.homeDir, '.agents', '.orca-skill-digests');
    if (!fs.existsSync(digestDir)) return set;
    try {
      for (const name of fs.readdirSync(digestDir)) {
        if (name && !name.startsWith('.')) set.add(name);
      }
    } catch {
      // ignore
    }
    return set;
  }

  private getDisabledAgyPlugins(): Set<string> {
    const disabled = new Set<string>();
    const configPath = path.join(this.homeDir, '.gemini', 'config', 'config.json');
    if (!fs.existsSync(configPath)) return disabled;
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
        plugins?: Record<string, { enabled?: boolean }>;
      };
      if (parsed.plugins && typeof parsed.plugins === 'object') {
        for (const [name, cfg] of Object.entries(parsed.plugins)) {
          if (cfg && typeof cfg === 'object' && cfg.enabled === false) {
            disabled.add(name);
          }
        }
      }
    } catch {
      // ignore malformed config
    }
    return disabled;
  }

  private getAllowedArchiveRoots(): string[] {
    const roots = [
      path.join(this.homeDir, '.codex', 'skills'),
      path.join(this.homeDir, '.claude', 'skills'),
      path.join(this.homeDir, '.agents', 'skills'),
      path.join(this.homeDir, '.botmux', 'skills'),
    ];
    const pluginsDir = path.join(this.homeDir, '.gemini', 'config', 'plugins');
    if (fs.existsSync(pluginsDir)) {
      try {
        for (const p of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
          if (!p.isDirectory()) continue;
          roots.push(path.join(pluginsDir, p.name, 'skills'));
          roots.push(path.join(pluginsDir, p.name, '.claude', 'skills'));
        }
      } catch {
        // ignore
      }
    }
    return roots;
  }

  private isAllowedArchivableSkillDir(skillDir: string): boolean {
    const resolved = path.resolve(skillDir);
    const builtinRoot = path.join(this.homeDir, '.gemini', 'antigravity-cli', 'builtin', 'skills');
    const codexSystemRoot = path.join(this.homeDir, '.codex', 'skills', '.system');
    if (isPathInsideDir(resolved, builtinRoot) || isPathInsideDir(resolved, codexSystemRoot)) {
      return false;
    }
    return this.getAllowedArchiveRoots().some((root) => {
      if (!isPathInsideDir(resolved, root)) return false;
      // Must be an immediate child directory of the skill root
      return path.resolve(path.dirname(resolved)) === path.resolve(root);
    });
  }

  private collectRawSkills(): RawSkill[] {
    const rawSkills: RawSkill[] = [];
    const disabledPlugins = this.getDisabledAgyPlugins();
    const orcaManaged = this.getOrcaManagedSkillNames();

    // 1. ~/.gemini/config/plugins/*/skills & .claude/skills (skip disabled plugins)
    const pluginsDir = path.join(this.homeDir, '.gemini', 'config', 'plugins');
    if (fs.existsSync(pluginsDir)) {
      try {
        for (const p of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
          if (!p.isDirectory()) continue;
          if (disabledPlugins.has(p.name)) continue;
          const pDir = path.join(pluginsDir, p.name);
          rawSkills.push(...scanSkillDir(path.join(pDir, 'skills'), 'agy-plugin', p.name));
          rawSkills.push(...scanSkillDir(path.join(pDir, '.claude', 'skills'), 'agy-plugin', p.name));
        }
      } catch {
        // ignore
      }
    }

    // 2. ~/.gemini/antigravity-cli/builtin/skills (protected)
    rawSkills.push(
      ...scanSkillDir(
        path.join(this.homeDir, '.gemini', 'antigravity-cli', 'builtin', 'skills'),
        'agy-builtin',
        'builtin',
        { allProtected: true, protectedReason: 'AGY 系统内置' }
      )
    );

    // 3. ~/.codex/skills (user skills) & ~/.codex/skills/.system (protected)
    rawSkills.push(...scanSkillDir(path.join(this.homeDir, '.codex', 'skills'), 'codex', null));
    rawSkills.push(
      ...scanSkillDir(path.join(this.homeDir, '.codex', 'skills', '.system'), 'codex', '.system', {
        allProtected: true,
        protectedReason: 'Codex 系统内置',
      })
    );

    // 4. ~/.claude/skills
    rawSkills.push(...scanSkillDir(path.join(this.homeDir, '.claude', 'skills'), 'claude', null));

    // 5. ~/.agents/skills (protect Orca-managed skills)
    rawSkills.push(
      ...scanSkillDir(path.join(this.homeDir, '.agents', 'skills'), 'agents-shared', null, {
        protectedNames: orcaManaged,
        protectedReason: 'Orca 托管技能',
      })
    );

    // 6. ~/.botmux/skills
    rawSkills.push(...scanSkillDir(path.join(this.homeDir, '.botmux', 'skills'), 'botmux', null));

    return rawSkills;
  }

  private collectSkillsAndToolsUsage30d(
    aliasToCanonical: Map<string, string>,
    force = false
  ): CollectedTelemetry {
    const nowMs = Date.now();
    if (!force && this.lastCollected && nowMs - this.lastCollected.collectedAtMs < 60_000) {
      return this.lastCollected;
    }

    const cutoff30dMs = nowMs - 30 * 86_400_000;
    const cutoff7dMs = nowMs - 7 * 86_400_000;

    const skillUsage = new Map<string, SkillUsageStats>();
    const toolUsage = new Map<string, ToolAccum>();
    const runtimeStats = new Map<
      RuntimeKind,
      { toolCalls30d: number; skillCalls30d: number; pollingCalls30d: number; sessions: Set<string> }
    >();
    const allScannedSessions = new Set<string>();

    const getRt = (rt: RuntimeKind) => {
      let bucket = runtimeStats.get(rt);
      if (!bucket) {
        bucket = { toolCalls30d: 0, skillCalls30d: 0, pollingCalls30d: 0, sessions: new Set() };
        runtimeStats.set(rt, bucket);
      }
      return bucket;
    };

    const recordTool = (rt: RuntimeKind, rawName: string, tsMs: number, sessionId: string) => {
      if (!rawName || rawName === '?') return;
      const toolName = rawName.trim();
      if (!toolName) return;
      const is7d = tsMs >= cutoff7dMs;
      const acc = toolUsage.get(toolName) ?? {
        calls30d: 0,
        calls7d: 0,
        sessions: new Set<string>(),
        byRuntime: {},
        lastUsedMs: 0,
      };
      acc.calls30d += 1;
      if (is7d) acc.calls7d += 1;
      acc.sessions.add(sessionId);
      acc.byRuntime[rt] = (acc.byRuntime[rt] ?? 0) + 1;
      if (tsMs > acc.lastUsedMs) acc.lastUsedMs = tsMs;
      toolUsage.set(toolName, acc);

      const rtB = getRt(rt);
      rtB.toolCalls30d += 1;
      if (POLLING_TOOLS.has(toolName)) rtB.pollingCalls30d += 1;
      rtB.sessions.add(sessionId);
      allScannedSessions.add(sessionId);
    };

    const recordSkill = (rt: RuntimeKind, candidate: string, tsMs: number, sessionId: string) => {
      const canonical = aliasToCanonical.get(candidate) ?? aliasToCanonical.get(candidate.toLowerCase());
      if (!canonical) return;
      const rec = skillUsage.get(canonical) ?? {
        count: 0,
        sessions: new Set<string>(),
        runtimes: new Set<RuntimeKind>(),
        lastUsedMs: 0,
      };
      rec.count += 1;
      rec.sessions.add(sessionId);
      rec.runtimes.add(rt);
      if (tsMs > rec.lastUsedMs) rec.lastUsedMs = tsMs;
      skillUsage.set(canonical, rec);

      const rtB = getRt(rt);
      rtB.skillCalls30d += 1;
      rtB.sessions.add(sessionId);
      allScannedSessions.add(sessionId);
    };

    // 1. AGY transcripts (~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl)
    const agyBrain = path.join(this.homeDir, '.gemini', 'antigravity-cli', 'brain');
    if (fs.existsSync(agyBrain)) {
      try {
        for (const cid of fs.readdirSync(agyBrain)) {
          const tp = path.join(agyBrain, cid, '.system_generated', 'logs', 'transcript.jsonl');
          if (!fs.existsSync(tp)) continue;
          let st: fs.Stats;
          try {
            st = fs.statSync(tp);
          } catch {
            continue;
          }
          if (st.mtimeMs < cutoff30dMs || st.size === 0 || st.size > 150_000_000) continue;
          const sid = `agy:${cid.slice(0, 12)}`;
          allScannedSessions.add(sid);
          let content = '';
          try {
            content = fs.readFileSync(tp, 'utf8');
          } catch {
            continue;
          }
          for (const line of content.split('\n')) {
            if (!line || !line.includes('"PLANNER_RESPONSE"') || !line.includes('"tool_calls"')) continue;
            try {
              const o = JSON.parse(line) as {
                type?: string;
                created_at?: string;
                tool_calls?: Array<{
                  name?: string;
                  tool_name?: string;
                  args?: Record<string, unknown> | string;
                  arguments?: Record<string, unknown> | string;
                }>;
              };
              if (o.type !== 'PLANNER_RESPONSE' || !Array.isArray(o.tool_calls)) continue;
              const parsedTs = o.created_at ? Date.parse(o.created_at) : NaN;
              const tsMs = Number.isNaN(parsedTs) ? st.mtimeMs : parsedTs;
              if (tsMs < cutoff30dMs) continue;

              for (const tc of o.tool_calls) {
                let tname = tc?.name || tc?.tool_name || '';
                const args = tc?.args ?? tc?.arguments;
                if (tname === 'call_mcp_tool' && args && typeof args === 'object') {
                  const srv = String((args as Record<string, unknown>).ServerName ?? '').trim();
                  const sub = String((args as Record<string, unknown>).ToolName ?? '').trim();
                  if (srv && sub) {
                    tname = `mcp_${srv}_${sub}`;
                  }
                }
                if (tname) recordTool('agy', tname, tsMs, sid);

                const argsStr = typeof args === 'string' ? args : args ? JSON.stringify(args) : '';
                if (argsStr.includes('SKILL.md')) {
                  SKILL_PATH_RE.lastIndex = 0;
                  let m: RegExpExecArray | null;
                  while ((m = SKILL_PATH_RE.exec(argsStr)) !== null) {
                    recordSkill('agy', m[1], tsMs, sid);
                  }
                }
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

    // 2. Codex rollouts (~/.codex/sessions/**/*.jsonl) — ONLY function_call / custom_tool_call payloads!
    const codexSessDir = path.join(this.homeDir, '.codex', 'sessions');
    const codexFiles = walkJsonlFiles(codexSessDir, cutoff30dMs, 4);
    for (const f of codexFiles) {
      const sid = `codex:${path.basename(f.filePath).slice(-20, -6)}`;
      allScannedSessions.add(sid);
      let content = '';
      try {
        content = fs.readFileSync(f.filePath, 'utf8');
      } catch {
        continue;
      }
      for (const line of content.split('\n')) {
        if (!line) continue;
        if (!line.includes('"function_call"') && !line.includes('"custom_tool_call"')) continue;
        // Fast timestamp + tool name extraction; full JSON.parse only if SKILL.md is referenced
        const nameMatch = line.match(/"name"\s*:\s*"([^"]+)"/);
        const tsMatch = line.match(/"timestamp"\s*:\s*"([^"]+)"/);
        const parsedTs = tsMatch ? Date.parse(tsMatch[1]) : NaN;
        const tsMs = Number.isNaN(parsedTs) ? f.mtimeMs : parsedTs;
        if (tsMs < cutoff30dMs) continue;
        if (nameMatch?.[1]) {
          recordTool('codex', nameMatch[1], tsMs, sid);
        }
        if (line.includes('SKILL.md')) {
          try {
            const o = JSON.parse(line) as {
              payload?: { type?: string; arguments?: string; input?: string };
            };
            const p = o.payload;
            if (p && (p.type === 'function_call' || p.type === 'custom_tool_call')) {
              const argsStr = String(p.arguments ?? p.input ?? '');
              if (argsStr.includes('SKILL.md')) {
                SKILL_PATH_RE.lastIndex = 0;
                let m: RegExpExecArray | null;
                while ((m = SKILL_PATH_RE.exec(argsStr)) !== null) {
                  recordSkill('codex', m[1], tsMs, sid);
                }
              }
            }
          } catch {
            // ignore
          }
        }
      }
    }

    // 2b. Codex explicit $skill mentions in ~/.codex/history.jsonl
    const codexHistory = path.join(this.homeDir, '.codex', 'history.jsonl');
    if (fs.existsSync(codexHistory)) {
      try {
        const lines = fs.readFileSync(codexHistory, 'utf8').split('\n').slice(-2000);
        for (const line of lines) {
          if (!line || !line.includes('$')) continue;
          try {
            const o = JSON.parse(line) as { ts?: number; text?: string; session_id?: string };
            const tsMs = Number(o.ts ?? 0) * 1000;
            if (tsMs < cutoff30dMs) continue;
            const txt = String(o.text ?? '');
            DOLLAR_SKILL_RE.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = DOLLAR_SKILL_RE.exec(txt)) !== null) {
              recordSkill('codex', m[1], tsMs, `codex:${String(o.session_id ?? 'prompt').slice(0, 10)}`);
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }

    // 3. Claude Code JSONLs (~/.claude/projects/**/*.jsonl) — ONLY assistant tool_use blocks!
    const claudeProjDir = path.join(this.homeDir, '.claude', 'projects');
    const claudeFiles = walkJsonlFiles(claudeProjDir, cutoff30dMs, 3);
    for (const f of claudeFiles) {
      const sid = `claude:${path.basename(f.filePath, '.jsonl').slice(0, 12)}`;
      allScannedSessions.add(sid);
      let content = '';
      try {
        content = fs.readFileSync(f.filePath, 'utf8');
      } catch {
        continue;
      }
      for (const line of content.split('\n')) {
        if (!line || !line.includes('"tool_use"')) continue;
        if (!line.includes('"type":"assistant"') && !line.includes('"type": "assistant"')) continue;
        try {
          const o = JSON.parse(line) as {
            type?: string;
            timestamp?: string;
            message?: {
              content?: Array<{ type?: string; name?: string; input?: Record<string, unknown> }>;
            };
          };
          if (o.type !== 'assistant') continue;
          const parsedTs = o.timestamp ? Date.parse(o.timestamp) : NaN;
          const tsMs = Number.isNaN(parsedTs) ? f.mtimeMs : parsedTs;
          if (tsMs < cutoff30dMs) continue;
          const blocks = o.message?.content;
          if (!Array.isArray(blocks)) continue;
          for (const b of blocks) {
            if (!b || b.type !== 'tool_use') continue;
            if (b.name) recordTool('claude', b.name, tsMs, sid);
            if (b.name === 'Skill' && b.input && typeof b.input.skill === 'string') {
              recordSkill('claude', b.input.skill, tsMs, sid);
            }
            const inpStr = b.input ? JSON.stringify(b.input) : '';
            if (inpStr.includes('SKILL.md')) {
              SKILL_PATH_RE.lastIndex = 0;
              let m: RegExpExecArray | null;
              while ((m = SKILL_PATH_RE.exec(inpStr)) !== null) {
                recordSkill('claude', m[1], tsMs, sid);
              }
            }
          }
        } catch {
          // ignore
        }
      }
    }

    const collected: CollectedTelemetry = {
      collectedAtMs: nowMs,
      skillUsage,
      toolUsage,
      runtimeStats,
      scannedSessions30d: allScannedSessions.size,
    };
    this.lastCollected = collected;
    return collected;
  }

  private scanPlugins(skillUsage: Map<string, SkillUsageStats>): PluginAsset[] {
    const pluginsDir = path.join(this.homeDir, '.gemini', 'config', 'plugins');
    if (!fs.existsSync(pluginsDir)) return [];
    const disabled = this.getDisabledAgyPlugins();
    const out: PluginAsset[] = [];
    try {
      for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const pDir = path.join(pluginsDir, entry.name);
        const skillNames = new Set<string>();
        for (const sub of ['skills', path.join('.claude', 'skills')]) {
          const sp = path.join(pDir, sub);
          if (!fs.existsSync(sp)) continue;
          try {
            for (const d of fs.readdirSync(sp, { withFileTypes: true })) {
              if (!d.isDirectory() || d.name.startsWith('.')) continue;
              const smd = path.join(sp, d.name, 'SKILL.md');
              if (fs.existsSync(smd)) {
                const { name } = parseFrontmatter(fs.readFileSync(smd, 'utf8'), d.name);
                skillNames.add(name);
              }
            }
          } catch {
            // ignore
          }
        }
        let usedSkills30d = 0;
        for (const sn of skillNames) {
          if ((skillUsage.get(sn)?.count ?? 0) > 0) usedSkills30d += 1;
        }
        const hasMcp =
          fs.existsSync(path.join(pDir, 'mcp_config.json')) ||
          fs.existsSync(path.join(pDir, '.mcp.json')) ||
          fs.existsSync(path.join(pDir, 'mcp.json'));
        const hasRules = fs.existsSync(path.join(pDir, 'rules'));
        const hasHooks =
          fs.existsSync(path.join(pDir, 'hooks')) || fs.existsSync(path.join(pDir, 'hooks.json'));
        out.push({
          name: entry.name,
          enabled: !disabled.has(entry.name),
          skillsCount: skillNames.size,
          usedSkills30d,
          hasMcp,
          hasRules,
          hasHooks,
        });
      }
    } catch {
      // ignore
    }
    return out.sort((a, b) => Number(b.enabled) - Number(a.enabled) || b.skillsCount - a.skillsCount || a.name.localeCompare(b.name));
  }

  scanAll(): { skills: SkillAsset[]; mcpServers: McpServerAsset[] } {
    this.invalidateTelemetryCache();
    const rawSkills = this.collectRawSkills();

    // Group by skill name to detect duplicates & content conflicts + build alias map
    const byName = new Map<string, RawSkill[]>();
    const aliasToCanonical = new Map<string, string>();
    for (const s of rawSkills) {
      const list = byName.get(s.name) ?? [];
      list.push(s);
      byName.set(s.name, list);
      aliasToCanonical.set(s.name, s.name);
      aliasToCanonical.set(s.name.toLowerCase(), s.name);
      aliasToCanonical.set(s.dirName, s.name);
      aliasToCanonical.set(s.dirName.toLowerCase(), s.name);
    }

    const collected = this.collectSkillsAndToolsUsage30d(aliasToCanonical, true);

    const now = new Date().toISOString();
    this.appDb.db.exec('DELETE FROM skills_inventory');
    const insertStmt = this.appDb.db.prepare(`
      INSERT INTO skills_inventory (
        id, name, description, source, plugin_name, file_path, content_hash,
        modified_at, usage_count_30d, last_used_at, has_conflict, conflict_count, scanned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.rawSkillMeta.clear();
    const skills: SkillAsset[] = [];
    for (const s of rawSkills) {
      const peers = byName.get(s.name) ?? [];
      const distinctHashes = new Set(peers.map((p) => p.contentHash));
      const hasVersionDrift = distinctHashes.size > 1;
      const agyLoadedCount = peers.filter(
        (p) => p.source === 'agy-plugin' || p.source === 'agy-builtin' || p.source === 'agents-shared'
      ).length;
      const sourceCounts = new Map<SkillSource, number>();
      for (const p of peers) {
        sourceCounts.set(p.source, (sourceCounts.get(p.source) ?? 0) + 1);
      }
      const hasSameSourceDup = Array.from(sourceCounts.values()).some((c) => c > 1);
      const hasSameRuntimeDup = agyLoadedCount > 1 || hasSameSourceDup;
      // Cross-runtime identical-hash mirrors (e.g. agy-plugin + codex with identical content) are benign.
      const hasConflict = hasVersionDrift || hasSameRuntimeDup;
      const conflictCount = hasConflict ? peers.length : 0;
      const conflictTag = hasVersionDrift
        ? ' [内容存在版本差异]'
        : hasSameRuntimeDup
          ? ' [同运行时重复加载]'
          : '';
      const annotatedDescription = `${s.description}${conflictTag}`;
      const id = crypto
        .createHash('sha1')
        .update(`${s.source}:${s.filePath}`)
        .digest('hex')
        .slice(0, 16);
      const usage = collected.skillUsage.get(s.name);
      const usageCount30d = usage?.count ?? 0;
      const lastUsedAt = usage && usage.lastUsedMs > 0 ? new Date(usage.lastUsedMs).toISOString() : null;
      const runtimes30d = usage ? Array.from(usage.runtimes).sort() : [];
      const sessions30d = usage ? usage.sessions.size : 0;

      this.rawSkillMeta.set(id, {
        dirName: s.dirName,
        sizeBytes: s.sizeBytes,
        frontmatterChars: s.frontmatterChars,
        canArchive: s.canArchive,
        protectedReason: s.protectedReason,
      });

      insertStmt.run(
        id,
        s.name,
        annotatedDescription,
        s.source,
        s.pluginName,
        s.filePath,
        s.contentHash,
        s.modifiedAt,
        usageCount30d,
        lastUsedAt,
        hasConflict ? 1 : 0,
        conflictCount,
        now
      );

      skills.push({
        id,
        name: s.name,
        description: annotatedDescription,
        source: s.source,
        pluginName: s.pluginName,
        filePath: s.filePath,
        contentHash: s.contentHash,
        modifiedAt: s.modifiedAt,
        usageCount30d,
        lastUsedAt,
        hasConflict,
        conflictCount,
        sizeBytes: s.sizeBytes,
        sessions30d,
        runtimes30d,
        canArchive: s.canArchive,
        protectedReason: s.protectedReason,
      });
    }

    const mcpServers = this.scanMcpServers(now, collected.toolUsage);
    return { skills, mcpServers };
  }

  private enrichMcpWithUsage(servers: McpServerAsset[], toolUsage: Map<string, ToolAccum>): McpServerAsset[] {
    return servers.map((srv) => {
      let calls30d = 0;
      let activeTools30d = 0;
      const normSrv = srv.name.toLowerCase();
      for (const [toolName, acc] of toolUsage.entries()) {
        if (!toolName.startsWith('mcp_') && !toolName.startsWith('mcp__')) continue;
        const tLower = toolName.toLowerCase();
        const extracted = (extractMcpServerName(toolName) ?? '').toLowerCase();
        if (
          extracted === normSrv ||
          tLower.startsWith(`mcp_${normSrv}_`) ||
          tLower.startsWith(`mcp__${normSrv}__`) ||
          tLower.includes(`_${normSrv}_`)
        ) {
          calls30d += acc.calls30d;
          if (acc.calls30d > 0) activeTools30d += 1;
        }
      }
      return { ...srv, calls30d, activeTools30d };
    });
  }

  private scanMcpServers(now: string, toolUsage?: Map<string, ToolAccum>): McpServerAsset[] {
    const servers: McpServerAsset[] = [];
    const agyMcpDir = path.join(this.homeDir, '.gemini', 'antigravity-cli', 'mcp');
    if (fs.existsSync(agyMcpDir)) {
      try {
        for (const entry of fs.readdirSync(agyMcpDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          servers.push({
            id: `agy-mcp:${entry.name}`,
            name: entry.name,
            source: 'antigravity-cli',
            command: null,
            enabled: true,
            status: 'configured',
          });
        }
      } catch {
        // ignore
      }
    }

    const codexConfig = path.join(this.homeDir, '.codex', 'config.toml');
    if (fs.existsSync(codexConfig)) {
      try {
        const text = fs.readFileSync(codexConfig, 'utf8');
        const matches = text.matchAll(/^\[mcp_servers\.([a-zA-Z0-9_-]+)\]/gm);
        for (const m of matches) {
          const name = m[1];
          servers.push({
            id: `codex-mcp:${name}`,
            name,
            source: 'codex-config',
            command: null,
            enabled: true,
            status: 'configured',
          });
        }
      } catch {
        // ignore
      }
    }

    this.appDb.db.exec('DELETE FROM mcp_servers');
    const stmt = this.appDb.db.prepare(
      `INSERT INTO mcp_servers (id, name, source, command, enabled, status, scanned_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    for (const s of servers) {
      stmt.run(s.id, s.name, s.source, s.command, s.enabled ? 1 : 0, s.status, now);
    }
    return toolUsage ? this.enrichMcpWithUsage(servers, toolUsage) : servers;
  }

  private enrichSkillRow(r: Record<string, unknown>): SkillAsset {
    const id = String(r.id);
    const name = String(r.name);
    const source = r.source as SkillSource;
    const filePath = String(r.file_path);
    const meta = this.rawSkillMeta.get(id);
    const usage = this.lastCollected?.skillUsage.get(name);
    const skillDir = path.dirname(filePath);
    const orcaManaged = this.getOrcaManagedSkillNames();
    const isProtectedFallback =
      source === 'agy-builtin' ||
      (source === 'codex' && String(r.plugin_name ?? '') === '.system') ||
      (source === 'agents-shared' && (orcaManaged.has(name) || orcaManaged.has(path.basename(skillDir))));
    const canArchive = meta ? meta.canArchive : !isProtectedFallback && this.isAllowedArchivableSkillDir(skillDir);
    const protectedReason = meta
      ? meta.protectedReason
      : isProtectedFallback
        ? source === 'agy-builtin'
          ? 'AGY 系统内置'
          : source === 'codex'
            ? 'Codex 系统内置'
            : 'Orca 托管技能'
        : null;

    return {
      id,
      name,
      description: String(r.description ?? ''),
      source,
      pluginName: (r.plugin_name as string | null) ?? null,
      filePath,
      contentHash: String(r.content_hash),
      modifiedAt: String(r.modified_at),
      usageCount30d: usage ? usage.count : Number(r.usage_count_30d ?? 0),
      lastUsedAt:
        usage && usage.lastUsedMs > 0
          ? new Date(usage.lastUsedMs).toISOString()
          : ((r.last_used_at as string | null) ?? null),
      hasConflict: Number(r.has_conflict ?? 0) === 1,
      conflictCount: Number(r.conflict_count ?? 0),
      sizeBytes: meta?.sizeBytes,
      sessions30d: usage ? usage.sessions.size : 0,
      runtimes30d: usage ? Array.from(usage.runtimes).sort() : [],
      canArchive,
      protectedReason,
    };
  }

  listSkills(filters: { q?: string; source?: SkillSource; conflictsOnly?: boolean } = {}): SkillAsset[] {
    // Ensure telemetry has been collected at least once so runtimes30d/sessions30d are populated
    if (!this.lastCollected) {
      this.getTelemetry();
    }
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filters.source) {
      clauses.push('source = ?');
      params.push(filters.source);
    }
    if (filters.conflictsOnly) {
      clauses.push('has_conflict = 1');
    }
    if (filters.q && filters.q.trim()) {
      clauses.push('(name LIKE ? OR description LIKE ? OR file_path LIKE ?)');
      const like = `%${filters.q.trim()}%`;
      params.push(like, like, like);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.appDb.db
      .prepare(`SELECT * FROM skills_inventory ${where} ORDER BY usage_count_30d DESC, has_conflict DESC, name ASC`)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => this.enrichSkillRow(r));
  }

  listMcpServers(): McpServerAsset[] {
    if (!this.lastCollected) {
      this.getTelemetry();
    }
    const rows = this.appDb.db
      .prepare('SELECT * FROM mcp_servers ORDER BY name ASC')
      .all() as Array<Record<string, unknown>>;
    const base: McpServerAsset[] = rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      source: String(r.source),
      command: (r.command as string | null) ?? null,
      enabled: Number(r.enabled ?? 1) === 1,
      status: r.status as McpServerAsset['status'],
    }));
    return this.lastCollected ? this.enrichMcpWithUsage(base, this.lastCollected.toolUsage) : base;
  }

  getTelemetry(opts: { force?: boolean } = {}): SkillToolsTelemetry {
    const nowMs = Date.now();
    if (!opts.force && this.telemetryCache && nowMs - this.telemetryCache.builtAtMs < 60_000) {
      return this.telemetryCache.data;
    }

    const rawSkills = this.collectRawSkills();
    const aliasToCanonical = new Map<string, string>();
    let totalFrontmatterChars = 0;
    for (const s of rawSkills) {
      aliasToCanonical.set(s.name, s.name);
      aliasToCanonical.set(s.name.toLowerCase(), s.name);
      aliasToCanonical.set(s.dirName, s.name);
      aliasToCanonical.set(s.dirName.toLowerCase(), s.name);
      totalFrontmatterChars += s.frontmatterChars;
      const id = crypto
        .createHash('sha1')
        .update(`${s.source}:${s.filePath}`)
        .digest('hex')
        .slice(0, 16);
      this.rawSkillMeta.set(id, {
        dirName: s.dirName,
        sizeBytes: s.sizeBytes,
        frontmatterChars: s.frontmatterChars,
        canArchive: s.canArchive,
        protectedReason: s.protectedReason,
      });
    }

    const collected = this.collectSkillsAndToolsUsage30d(aliasToCanonical, Boolean(opts.force));

    const tools: ToolUsageMetric[] = Array.from(collected.toolUsage.entries())
      .map(([name, acc]) => {
        const cls = classifyToolName(name);
        return {
          name,
          category: cls.category,
          calls30d: acc.calls30d,
          calls7d: acc.calls7d,
          sessions30d: acc.sessions.size,
          byRuntime: acc.byRuntime,
          lastUsedAt: acc.lastUsedMs > 0 ? new Date(acc.lastUsedMs).toISOString() : null,
          isPollingRisk: cls.isPollingRisk,
          mcpServer: cls.mcpServer,
        };
      })
      .sort((a, b) => b.calls30d - a.calls30d || a.name.localeCompare(b.name))
      .slice(0, 80);

    let totalToolCalls30d = 0;
    let totalToolCalls7d = 0;
    let pollingCalls30d = 0;
    let activeMcpTools30d = 0;
    for (const [name, acc] of collected.toolUsage.entries()) {
      totalToolCalls30d += acc.calls30d;
      totalToolCalls7d += acc.calls7d;
      if (POLLING_TOOLS.has(name)) pollingCalls30d += acc.calls30d;
      if ((name.startsWith('mcp_') || name.startsWith('mcp__')) && acc.calls30d > 0) {
        activeMcpTools30d += 1;
      }
    }

    const byRuntime: RuntimeSkillToolSummary[] = Array.from(collected.runtimeStats.entries())
      .map(([runtime, st]) => ({
        runtime,
        toolCalls30d: st.toolCalls30d,
        skillCalls30d: st.skillCalls30d,
        pollingCalls30d: st.pollingCalls30d,
        sessions30d: st.sessions.size,
      }))
      .sort((a, b) => b.toolCalls30d - a.toolCalls30d);

    let usedSkills30d = 0;
    let unusedSkills30d = 0;
    let archivableUnusedCount = 0;
    for (const s of rawSkills) {
      const cnt = collected.skillUsage.get(s.name)?.count ?? 0;
      if (cnt > 0) {
        usedSkills30d += 1;
      } else {
        unusedSkills30d += 1;
        if (s.canArchive) archivableUnusedCount += 1;
      }
    }

    const plugins = this.scanPlugins(collected.skillUsage);
    const archivedSkills = this.readArchiveManifest().items.sort((a, b) =>
      b.archivedAt.localeCompare(a.archivedAt)
    );

    const data: SkillToolsTelemetry = {
      generatedAt: new Date(nowMs).toISOString(),
      windowDays: 30,
      summary: {
        totalSkills: rawSkills.length,
        usedSkills30d,
        unusedSkills30d,
        archivableUnusedCount,
        archivedSkillsCount: archivedSkills.length,
        estimatedPromptTokens: Math.round(totalFrontmatterChars / 3.2),
        totalToolCalls30d,
        totalToolCalls7d,
        pollingCalls30d,
        pollingSharePct:
          totalToolCalls30d > 0 ? Math.round((pollingCalls30d / totalToolCalls30d) * 1000) / 10 : 0,
        activeMcpTools30d,
        scannedSessions30d: collected.scannedSessions30d,
      },
      tools,
      byRuntime,
      plugins,
      archivedSkills,
    };

    this.telemetryCache = { builtAtMs: nowMs, data };
    return data;
  }

  archiveSkill(id: string): { ok: boolean; archived?: ArchivedSkillItem; error?: string } {
    const row = this.appDb.db
      .prepare('SELECT * FROM skills_inventory WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return { ok: false, error: 'Skill 不存在，请先重新扫描' };
    const skill = this.enrichSkillRow(row);
    if (!skill.canArchive) {
      return { ok: false, error: `受保护技能禁止归档 (${skill.protectedReason ?? '系统内置'})` };
    }
    const originalDir = path.dirname(skill.filePath);
    if (!this.isAllowedArchivableSkillDir(originalDir)) {
      return { ok: false, error: '该路径不在允许归档的 Skill 目录范围内' };
    }
    if (!fs.existsSync(originalDir)) {
      return { ok: false, error: '原 Skill 目录不存在或已被移除' };
    }

    const archiveId = crypto.createHash('sha1').update(originalDir).digest('hex').slice(0, 14);
    const dirSlug = path.basename(originalDir).replace(/[^a-zA-Z0-9._-]/g, '_');
    const archiveDir = path.join(this.getArchiveRootDir(), `${archiveId}__${dirSlug}`);
    try {
      if (fs.existsSync(archiveDir)) {
        fs.rmSync(archiveDir, { recursive: true, force: true });
      }
      moveDirSafe(originalDir, archiveDir);
      const manifest = this.readArchiveManifest();
      const item: ArchivedSkillItem = {
        id: archiveId,
        name: skill.name,
        source: skill.source,
        pluginName: skill.pluginName,
        originalDir,
        archiveDir,
        archivedAt: new Date().toISOString(),
      };
      manifest.items = manifest.items.filter((x) => x.id !== archiveId && x.originalDir !== originalDir);
      manifest.items.push(item);
      this.writeArchiveManifest(manifest);
      this.scanAll();
      return { ok: true, archived: item };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  archiveUnusedSkills(opts: { ids?: string[]; source?: SkillSource } = {}): {
    ok: boolean;
    archivedCount: number;
    skippedCount: number;
    archivedNames: string[];
  } {
    const all = this.listSkills({ source: opts.source });
    const idSet = opts.ids && opts.ids.length > 0 ? new Set(opts.ids) : null;
    const candidates = all.filter(
      (s) => s.usageCount30d === 0 && (!idSet || idSet.has(s.id))
    );
    let archivedCount = 0;
    let skippedCount = 0;
    const archivedNames: string[] = [];
    for (const c of candidates) {
      if (!c.canArchive) {
        skippedCount += 1;
        continue;
      }
      const res = this.archiveSkill(c.id);
      if (res.ok) {
        archivedCount += 1;
        archivedNames.push(c.name);
      } else {
        skippedCount += 1;
      }
    }
    return { ok: true, archivedCount, skippedCount, archivedNames };
  }

  restoreArchivedSkill(archiveId: string): { ok: boolean; restoredName?: string; error?: string } {
    const manifest = this.readArchiveManifest();
    const entry = manifest.items.find((x) => x.id === archiveId);
    if (!entry) return { ok: false, error: '归档记录不存在' };
    if (!isPathInsideDir(entry.archiveDir, this.getArchiveRootDir())) {
      return { ok: false, error: '非法归档目录路径' };
    }
    if (!this.isAllowedArchivableSkillDir(entry.originalDir)) {
      return { ok: false, error: '目标还原路径不在允许的 Skill 目录范围内' };
    }
    if (!fs.existsSync(entry.archiveDir)) {
      return { ok: false, error: '归档目录文件已丢失' };
    }
    if (fs.existsSync(entry.originalDir)) {
      return { ok: false, error: '原路径已存在同名目录，请先处理冲突' };
    }
    try {
      moveDirSafe(entry.archiveDir, entry.originalDir);
      manifest.items = manifest.items.filter((x) => x.id !== archiveId);
      this.writeArchiveManifest(manifest);
      this.scanAll();
      return { ok: true, restoredName: entry.name };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  toggleAgyPlugin(pluginName: string, enabled: boolean): { ok: boolean; pluginName?: string; enabled?: boolean; error?: string } {
    if (!SAFE_PLUGIN_NAME_RE.test(pluginName)) {
      return { ok: false, error: '非法插件名称' };
    }
    const pluginDir = path.join(this.homeDir, '.gemini', 'config', 'plugins', pluginName);
    if (!fs.existsSync(pluginDir)) {
      return { ok: false, error: `插件目录不存在: ${pluginName}` };
    }
    const configPath = path.join(this.homeDir, '.gemini', 'config', 'config.json');
    try {
      let cfg: Record<string, unknown> = {};
      if (fs.existsSync(configPath)) {
        cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
      }
      const plugins =
        cfg.plugins && typeof cfg.plugins === 'object'
          ? (cfg.plugins as Record<string, Record<string, unknown>>)
          : {};
      plugins[pluginName] = { ...(plugins[pluginName] ?? {}), enabled };
      cfg.plugins = plugins;
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
      this.scanAll();
      return { ok: true, pluginName, enabled };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  getSkillContent(id: string): { skill: SkillAsset; content: string; peers: SkillAsset[] } | null {
    const row = this.appDb.db
      .prepare('SELECT * FROM skills_inventory WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const skill = this.enrichSkillRow(row);
    const content = fs.existsSync(skill.filePath)
      ? fs.readFileSync(skill.filePath, 'utf8').slice(0, 16000)
      : '';
    const peers = this.listSkills({ q: '' }).filter((s) => s.name === skill.name && s.id !== skill.id);
    return { skill, content, peers };
  }
}
