import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { McpServerAsset, SkillAsset, SkillSource } from '@agenthub/shared';
import type { AppDatabase } from '../db/database.js';

interface RawSkill {
  name: string;
  description: string;
  source: SkillSource;
  pluginName: string | null;
  filePath: string;
  contentHash: string;
  modifiedAt: string;
}

function parseFrontmatter(content: string, fallbackName: string): { name: string; description: string } {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) {
    return { name: fallbackName, description: content.slice(0, 180).replace(/\s+/g, ' ').trim() };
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
  return { name, description };
}

function scanSkillDir(
  baseDir: string,
  source: SkillSource,
  pluginName: string | null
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
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillMd = path.join(baseDir, entry.name, 'SKILL.md');
    if (!fs.existsSync(skillMd)) continue;
    try {
      const content = fs.readFileSync(skillMd, 'utf8');
      const stat = fs.statSync(skillMd);
      const { name, description } = parseFrontmatter(content, entry.name);
      const contentHash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
      results.push({
        name,
        description,
        source,
        pluginName,
        filePath: skillMd,
        contentHash,
        modifiedAt: stat.mtime.toISOString(),
      });
    } catch {
      // ignore unreadable skill
    }
  }
  return results;
}

export class SkillCatalogService {
  constructor(
    private readonly appDb: AppDatabase,
    private readonly homeDir = os.homedir()
  ) {}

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

  scanAll(): { skills: SkillAsset[]; mcpServers: McpServerAsset[] } {
    const rawSkills: RawSkill[] = [];
    const disabledPlugins = this.getDisabledAgyPlugins();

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

    // 2. ~/.gemini/antigravity-cli/builtin/skills
    rawSkills.push(
      ...scanSkillDir(
        path.join(this.homeDir, '.gemini', 'antigravity-cli', 'builtin', 'skills'),
        'agy-builtin',
        'builtin'
      )
    );

    // 3. ~/.codex/skills
    rawSkills.push(...scanSkillDir(path.join(this.homeDir, '.codex', 'skills'), 'codex', null));

    // 4. ~/.agents/skills
    rawSkills.push(
      ...scanSkillDir(path.join(this.homeDir, '.agents', 'skills'), 'agents-shared', null)
    );

    // 5. ~/.botmux/skills
    rawSkills.push(...scanSkillDir(path.join(this.homeDir, '.botmux', 'skills'), 'botmux', null));

    // Group by skill name to detect duplicates & content conflicts
    const byName = new Map<string, RawSkill[]>();
    for (const s of rawSkills) {
      const list = byName.get(s.name) ?? [];
      list.push(s);
      byName.set(s.name, list);
    }

    // Usage count heuristic from recent AGY history.jsonl (read-only)
    const usageMap = this.collectSkillUsage30d(Array.from(byName.keys()));

    const now = new Date().toISOString();
    this.appDb.db.exec('DELETE FROM skills_inventory');
    const insertStmt = this.appDb.db.prepare(`
      INSERT INTO skills_inventory (
        id, name, description, source, plugin_name, file_path, content_hash,
        modified_at, usage_count_30d, last_used_at, has_conflict, conflict_count, scanned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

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
      const usage = usageMap.get(s.name) ?? { count: 0, lastUsedAt: null };

      insertStmt.run(
        id,
        s.name,
        annotatedDescription,
        s.source,
        s.pluginName,
        s.filePath,
        s.contentHash,
        s.modifiedAt,
        usage.count,
        usage.lastUsedAt,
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
        usageCount30d: usage.count,
        lastUsedAt: usage.lastUsedAt,
        hasConflict,
        conflictCount,
      });
    }

    const mcpServers = this.scanMcpServers(now);
    return { skills, mcpServers };
  }

  private collectSkillUsage30d(
    skillNames: string[]
  ): Map<string, { count: number; lastUsedAt: string | null }> {
    const map = new Map<string, { count: number; lastUsedAt: string | null }>();
    const historyFile = path.join(this.homeDir, '.gemini', 'antigravity-cli', 'history.jsonl');
    if (!fs.existsSync(historyFile) || skillNames.length === 0) return map;

    try {
      const content = fs.readFileSync(historyFile, 'utf8');
      const lines = content.split('\n').slice(-500);
      for (const line of lines) {
        if (!line) continue;
        for (const name of skillNames) {
          if (name.length < 3) continue;
          if (line.includes(name)) {
            const prev = map.get(name) ?? { count: 0, lastUsedAt: null };
            prev.count += 1;
            prev.lastUsedAt = new Date().toISOString();
            map.set(name, prev);
          }
        }
      }
    } catch {
      // ignore
    }
    return map;
  }

  private scanMcpServers(now: string): McpServerAsset[] {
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
    return servers;
  }

  listSkills(filters: { q?: string; source?: SkillSource; conflictsOnly?: boolean } = {}): SkillAsset[] {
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
      .prepare(`SELECT * FROM skills_inventory ${where} ORDER BY has_conflict DESC, usage_count_30d DESC, name ASC`)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description ?? ''),
      source: r.source as SkillSource,
      pluginName: (r.plugin_name as string | null) ?? null,
      filePath: String(r.file_path),
      contentHash: String(r.content_hash),
      modifiedAt: String(r.modified_at),
      usageCount30d: Number(r.usage_count_30d ?? 0),
      lastUsedAt: (r.last_used_at as string | null) ?? null,
      hasConflict: Number(r.has_conflict ?? 0) === 1,
      conflictCount: Number(r.conflict_count ?? 0),
    }));
  }

  listMcpServers(): McpServerAsset[] {
    const rows = this.appDb.db
      .prepare('SELECT * FROM mcp_servers ORDER BY name ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      source: String(r.source),
      command: (r.command as string | null) ?? null,
      enabled: Number(r.enabled ?? 1) === 1,
      status: r.status as McpServerAsset['status'],
    }));
  }

  getSkillContent(id: string): { skill: SkillAsset; content: string; peers: SkillAsset[] } | null {
    const row = this.appDb.db
      .prepare('SELECT * FROM skills_inventory WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const skill: SkillAsset = {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description ?? ''),
      source: row.source as SkillSource,
      pluginName: (row.plugin_name as string | null) ?? null,
      filePath: String(row.file_path),
      contentHash: String(row.content_hash),
      modifiedAt: String(row.modified_at),
      usageCount30d: Number(row.usage_count_30d ?? 0),
      lastUsedAt: (row.last_used_at as string | null) ?? null,
      hasConflict: Number(row.has_conflict ?? 0) === 1,
      conflictCount: Number(row.conflict_count ?? 0),
    };
    const content = fs.existsSync(skill.filePath)
      ? fs.readFileSync(skill.filePath, 'utf8').slice(0, 16000)
      : '';
    const peers = this.listSkills({ q: '' }).filter((s) => s.name === skill.name && s.id !== skill.id);
    return { skill, content, peers };
  }
}
