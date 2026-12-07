import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  RadarCategory,
  RadarItem,
  RadarReport,
  TaskCategory,
  TaskRecord,
} from '@agenthub/shared';
import type { AppDatabase } from '../db/database.js';
import type { SkillCatalogService } from './skillService.js';
import type { TaskService } from './taskService.js';
import type { NotificationService } from './notificationService.js';
import { runExecFile } from '../utils/exec.js';

interface CandidateItem {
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
}

function getIsoWeekKey(date = new Date()): string {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function normalizeSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

const PAPER_KEYWORDS: Array<{ rx: RegExp; weight: number; tag: string }> = [
  { rx: /\b(vlm|vision.?language|multimodal)\b/i, weight: 28, tag: 'VLM / 多模态模型' },
  { rx: /\b(safety|moderation|guardrail|toxic|harmful|alignment)\b/i, weight: 26, tag: '内容安全审核' },
  { rx: /\b(drift|distribution shift|dynamic rule|adversarial|strategic)\b/i, weight: 24, tag: '动态规则/分布漂移' },
  { rx: /\b(agentic|reinforcement learning|rl|grpo|multi.?agent)\b/i, weight: 22, tag: 'AgenticRL / 多Agent' },
  { rx: /\b(self.?healing|autonomous|orchestrat|workflow|tool.?use)\b/i, weight: 20, tag: 'Agent 自治与自愈' },
  { rx: /\b(loop transformer|test.?time|reasoning|recurrent)\b/i, weight: 18, tag: '高效推理架构' },
];

export class RadarService {
  constructor(
    private readonly appDb: AppDatabase,
    private readonly skillService: SkillCatalogService,
    private readonly taskService: TaskService,
    private readonly notifier: NotificationService,
    private readonly options: {
      homeDir?: string;
      fetchImpl?: typeof fetch;
      execGh?: (args: string[]) => Promise<{ ok: boolean; stdout: string }>;
    } = {}
  ) {}

  private get homeDir(): string {
    return this.options.homeDir ?? os.homedir();
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  buildLocalInstalledInventory(): {
    installedNames: Set<string>;
    installedModels: Set<string>;
    blacklistedKeys: Set<string>;
  } {
    const installedNames = new Set<string>([
      'agy',
      'antigravity',
      'codex',
      'orca',
      'botmux',
      'cc-connect',
      'lark-cli',
      'gh',
      'agenthub-pro',
      'agenthub_pro',
    ]);

    for (const s of this.skillService.listSkills()) {
      installedNames.add(normalizeSlug(s.name));
      if (s.pluginName) installedNames.add(normalizeSlug(s.pluginName));
    }
    for (const m of this.skillService.listMcpServers()) {
      installedNames.add(normalizeSlug(m.name));
    }

    for (const dir of [
      path.join(this.homeDir, 'projects'),
      path.join(this.homeDir, 'Documents'),
    ]) {
      if (!fs.existsSync(dir)) continue;
      try {
        for (const entry of fs.readdirSync(dir)) {
          installedNames.add(normalizeSlug(entry));
        }
      } catch {
        // ignore
      }
    }

    const installedModels = new Set<string>();
    const modelsCachePath = path.join(this.homeDir, '.codex', 'models_cache.json');
    if (fs.existsSync(modelsCachePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(modelsCachePath, 'utf8')) as {
          models?: Array<{ slug?: string; id?: string; display_name?: string }>;
        };
        for (const m of parsed.models ?? []) {
          if (m.slug) installedModels.add(m.slug.toLowerCase());
          if (m.id) installedModels.add(m.id.toLowerCase());
          if (m.display_name) installedModels.add(m.display_name.toLowerCase());
        }
      } catch {
        // ignore
      }
    }

    const blacklistedKeys = new Set<string>();
    const rows = this.appDb.db
      .prepare('SELECT external_key FROM radar_blacklist')
      .all() as Array<{ external_key: string }>;
    for (const r of rows) {
      blacklistedKeys.add(r.external_key);
    }

    return { installedNames, installedModels, blacklistedKeys };
  }

  private async fetchNewModels(
    installedModels: Set<string>,
    blacklistedKeys: Set<string>
  ): Promise<{ status: string; items: CandidateItem[] }> {
    const items: CandidateItem[] = [];
    try {
      const resp = await this.fetchImpl(
        'https://huggingface.co/api/models?sort=trendingScore&direction=-1&limit=20',
        { signal: AbortSignal.timeout(10_000) }
      );
      if (!resp.ok) {
        return { status: `hf_http_${resp.status}`, items };
      }
      const models = (await resp.json()) as Array<{
        id?: string;
        modelId?: string;
        pipeline_tag?: string;
        likes?: number;
        downloads?: number;
        tags?: string[];
      }>;

      for (const m of models) {
        const modelId = m.id || m.modelId;
        if (!modelId) continue;
        const lower = modelId.toLowerCase();
        const extKey = `model:${lower}`;
        if (blacklistedKeys.has(extKey)) continue;
        // Skip models already cached locally
        const shortName = lower.split('/').pop() ?? lower;
        if (installedModels.has(lower) || installedModels.has(shortName)) continue;

        const tags = (m.tags ?? []).join(' ');
        const isRelevant =
          /text-generation|image-text-to-text|multimodal|vlm|code|reason|qwen|deepseek|llama|gemma|kimi|glm|claude|gemini|mistral/i.test(
            `${modelId} ${m.pipeline_tag ?? ''} ${tags}`
          );
        if (!isRelevant) continue;

        const likes = m.likes ?? 0;
        const downloads = m.downloads ?? 0;
        const isMultimodal = /image-text|vision|vl|multimodal/i.test(
          `${modelId} ${m.pipeline_tag ?? ''} ${tags}`
        );

        items.push({
          category: 'model',
          externalKey: extKey,
          title: modelId,
          url: `https://huggingface.co/${modelId}`,
          summary: `任务类型：${m.pipeline_tag ?? 'foundation-model'} · Likes ${likes} · Downloads ${downloads.toLocaleString()}`,
          whyRelevant: isMultimodal
            ? '多模态/视觉语言模型，与 VLM 安全审核与毕业论文实验高度相关'
            : 'HuggingFace 本周热门趋势模型，尚未出现在本机 Codex 模型缓存中',
          painPointSolved: isMultimodal
            ? '可作为多模态审核与视觉评测对比基线'
            : '补充本地/轻量 Agent 巡检或推理备选模型',
          adoptionCost: 'low',
          score: Math.min(98, 60 + Math.log10(likes + 10) * 12 + (isMultimodal ? 10 : 0)),
          metrics: { likes, downloads, pipelineTag: m.pipeline_tag ?? null },
        });
      }

      items.sort((a, b) => b.score - a.score);
      return { status: 'ok', items: items.slice(0, 6) };
    } catch (err) {
      return { status: `error:${err instanceof Error ? err.message : 'fetch_failed'}`, items };
    }
  }

  private async fetchTrendingPapers(
    blacklistedKeys: Set<string>
  ): Promise<{ status: string; items: CandidateItem[] }> {
    const items: CandidateItem[] = [];
    const seen = new Set<string>();

    // Source A: HuggingFace Daily Papers
    try {
      const resp = await this.fetchImpl('https://huggingface.co/api/daily_papers', {
        signal: AbortSignal.timeout(10_000),
      });
      if (resp.ok) {
        const list = (await resp.json()) as Array<{
          title?: string;
          summary?: string;
          paper?: { id?: string; title?: string; summary?: string; upvotes?: number };
        }>;
        for (const entry of list.slice(0, 40)) {
          const arxivId = entry.paper?.id;
          const title = (entry.paper?.title || entry.title || '').trim();
          const abstract = (entry.paper?.summary || entry.summary || '').trim();
          if (!arxivId || !title) continue;
          const extKey = `paper:${arxivId}`;
          if (blacklistedKeys.has(extKey) || seen.has(extKey)) continue;
          seen.add(extKey);

          const text = `${title} ${abstract}`;
          let score = 45 + Math.min(20, (entry.paper?.upvotes ?? 0) * 0.5);
          const matchedTags: string[] = [];
          for (const kw of PAPER_KEYWORDS) {
            if (kw.rx.test(text)) {
              score += kw.weight;
              matchedTags.push(kw.tag);
            }
          }
          if (matchedTags.length === 0 && (entry.paper?.upvotes ?? 0) < 25) continue;

          items.push({
            category: 'paper',
            externalKey: extKey,
            title,
            url: `https://huggingface.co/papers/${arxivId}`,
            summary: abstract.slice(0, 260) || 'HuggingFace Daily Paper 精选论文',
            whyRelevant:
              matchedTags.length > 0
                ? `命中你的关注领域：${matchedTags.join(' / ')}`
                : `社区高赞前沿论文 (Upvotes: ${entry.paper?.upvotes ?? 0})`,
            painPointSolved: matchedTags.some((t) => t.includes('VLM') || t.includes('安全'))
              ? '支撑多模态与安全对齐方向 Related Work / 方法对比'
              : '启发多 Agent 自治编排与工具调用演进',
            adoptionCost: 'low',
            score: Math.min(99, Math.round(score * 10) / 10),
            metrics: { arxivId, upvotes: entry.paper?.upvotes ?? 0, tags: matchedTags },
          });
        }
      }
    } catch {
      // fall through to arXiv
    }

    // Source B: arXiv recent papers if fewer than 6
    if (items.length < 6) {
      try {
        const query = encodeURIComponent(
          '(ti:multimodal OR ti:agent OR ti:safety OR ti:guardrail OR ti:reasoning) AND (cat:cs.AI OR cat:cs.CV OR cat:cs.MA)'
        );
        const resp = await this.fetchImpl(
          `https://export.arxiv.org/api/query?search_query=${query}&sortBy=submittedDate&sortOrder=descending&max_results=15`,
          { signal: AbortSignal.timeout(10_000) }
        );
        if (resp.ok) {
          const xml = await resp.text();
          const entries = xml.split('<entry>').slice(1);
          for (const chunk of entries) {
            const idMatch = chunk.match(/<id>([^<]+)<\/id>/);
            const titleMatch = chunk.match(/<title>([\s\S]*?)<\/title>/);
            const sumMatch = chunk.match(/<summary>([\s\S]*?)<\/summary>/);
            if (!idMatch || !titleMatch) continue;
            const url = idMatch[1].trim();
            const arxivId = url.split('/abs/').pop() ?? url;
            const extKey = `paper:${arxivId}`;
            if (blacklistedKeys.has(extKey) || seen.has(extKey)) continue;
            seen.add(extKey);

            const title = titleMatch[1].replace(/\s+/g, ' ').trim();
            const abstract = (sumMatch?.[1] ?? '').replace(/\s+/g, ' ').trim();
            let score = 50;
            const matchedTags: string[] = [];
            for (const kw of PAPER_KEYWORDS) {
              if (kw.rx.test(`${title} ${abstract}`)) {
                score += kw.weight;
                matchedTags.push(kw.tag);
              }
            }
            items.push({
              category: 'paper',
              externalKey: extKey,
              title,
              url,
              summary: abstract.slice(0, 260),
              whyRelevant:
                matchedTags.length > 0
                  ? `arXiv 最新提交 · 命中：${matchedTags.join(' / ')}`
                  : 'arXiv cs.AI / cs.CV 最新前沿论文',
              painPointSolved: '追踪最新科研动态，支持一键转入精读待办',
              adoptionCost: 'low',
              score: Math.min(95, score),
              metrics: { arxivId, source: 'arxiv', tags: matchedTags },
            });
          }
        }
      } catch (err) {
        if (items.length === 0) {
          return { status: `error:${err instanceof Error ? err.message : 'arxiv_failed'}`, items };
        }
      }
    }

    items.sort((a, b) => b.score - a.score);
    return { status: items.length > 0 ? 'ok' : 'empty', items: items.slice(0, 8) };
  }

  private async fetchUnusedGithubProjects(
    installedNames: Set<string>,
    blacklistedKeys: Set<string>
  ): Promise<{ status: string; items: CandidateItem[] }> {
    const items: CandidateItem[] = [];
    const seen = new Set<string>();
    const sinceDate = new Date(Date.now() - 45 * 86400_000).toISOString().slice(0, 10);

    const queries = [
      `topic:mcp-server stars:>120 pushed:>${sinceDate}`,
      `(agent-skills OR coding-agent OR ai-agent-cli) stars:>300 pushed:>${sinceDate}`,
    ];

    const execGh =
      this.options.execGh ??
      (async (args: string[]) => {
        const res = await runExecFile('gh', args, { timeoutMs: 10_000 });
        return { ok: res.ok, stdout: res.stdout };
      });

    for (const q of queries) {
      let repos: Array<{
        full_name?: string;
        name?: string;
        html_url?: string;
        description?: string;
        stargazers_count?: number;
        language?: string;
        topics?: string[];
        pushed_at?: string;
      }> = [];

      // Try authenticated gh CLI first
      const ghRes = await execGh([
        'api',
        '-X',
        'GET',
        'search/repositories',
        '-f',
        `q=${q}`,
        '-f',
        'sort=stars',
        '-f',
        'order=desc',
        '-f',
        'per_page=15',
      ]);

      if (ghRes.ok && ghRes.stdout.trim()) {
        try {
          const parsed = JSON.parse(ghRes.stdout) as { items?: typeof repos };
          repos = parsed.items ?? [];
        } catch {
          // fallback below
        }
      }

      if (repos.length === 0) {
        try {
          const resp = await this.fetchImpl(
            `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=15`,
            {
              headers: {
                Accept: 'application/vnd.github+json',
                'User-Agent': 'AgentHub_Pro/1.0',
              },
              signal: AbortSignal.timeout(10_000),
            }
          );
          if (resp.ok) {
            const parsed = (await resp.json()) as { items?: typeof repos };
            repos = parsed.items ?? [];
          }
        } catch {
          // ignore
        }
      }

      for (const repo of repos) {
        const fullName = repo.full_name;
        const repoName = repo.name ?? fullName?.split('/').pop() ?? '';
        if (!fullName || !repo.html_url) continue;

        const extKey = `github:${fullName.toLowerCase()}`;
        if (blacklistedKeys.has(extKey) || seen.has(extKey)) continue;

        // Core local diff filter: skip already installed repos/skills/CLIs
        const slugFull = normalizeSlug(fullName);
        const slugName = normalizeSlug(repoName);
        if (installedNames.has(slugFull) || installedNames.has(slugName)) {
          continue;
        }
        seen.add(extKey);

        const desc = repo.description ?? '暂无简介';
        const stars = repo.stargazers_count ?? 0;
        const isMcp = /mcp/i.test(`${fullName} ${desc} ${(repo.topics ?? []).join(' ')}`);
        const isCli = /cli|terminal|tmux|tui/i.test(`${fullName} ${desc}`);

        items.push({
          category: 'github',
          externalKey: extKey,
          title: fullName,
          url: repo.html_url,
          summary: desc.slice(0, 240),
          whyRelevant: `本机尚未安装 · ⭐ ${stars.toLocaleString()} · ${repo.language ?? 'Multi'} · 近期活跃维护`,
          painPointSolved: isMcp
            ? '可扩展 AGY/Codex 的 MCP 工具能力，减少重复手工操作'
            : isCli
              ? '强化本地终端/Agent 自动化工作流效率'
              : '补充多 Agent 编排、评测或上下文管理能力',
          adoptionCost: isMcp || isCli ? 'low' : 'medium',
          score: Math.min(98, 55 + Math.log10(stars + 10) * 11 + (isMcp ? 8 : 0)),
          metrics: {
            stars,
            language: repo.language ?? null,
            topics: repo.topics ?? [],
            pushedAt: repo.pushed_at ?? null,
          },
        });
      }
    }

    items.sort((a, b) => b.score - a.score);
    return { status: items.length > 0 ? 'ok' : 'empty', items: items.slice(0, 8) };
  }

  async runWeeklyScan(options: { pushToFeishu?: boolean } = {}): Promise<{
    report: RadarReport;
    items: RadarItem[];
  }> {
    const { installedNames, installedModels, blacklistedKeys } =
      this.buildLocalInstalledInventory();

    const [modelsRes, papersRes, githubRes] = await Promise.all([
      this.fetchNewModels(installedModels, blacklistedKeys),
      this.fetchTrendingPapers(blacklistedKeys),
      this.fetchUnusedGithubProjects(installedNames, blacklistedKeys),
    ]);

    const allCandidates = [...modelsRes.items, ...papersRes.items, ...githubRes.items];
    const reportId = `radar_${crypto.randomBytes(6).toString('hex')}`;
    const generatedAt = new Date().toISOString();
    const weekKey = getIsoWeekKey();
    const sourceStatus = {
      models: modelsRes.status,
      papers: papersRes.status,
      github: githubRes.status,
    };
    const summary = `本周雷达 (${weekKey}) 共发现 ${allCandidates.length} 条高价值未用情报：新模型 ${modelsRes.items.length} 条 · 前沿论文 ${papersRes.items.length} 篇 · GitHub 未装项目 ${githubRes.items.length} 个（已自动剔除本机已装与忽略项）。`;

    this.appDb.db
      .prepare(
        `INSERT INTO radar_reports (id, week_key, generated_at, summary, source_status_json, item_count, pushed_to_feishu_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`
      )
      .run(reportId, weekKey, generatedAt, summary, JSON.stringify(sourceStatus), allCandidates.length);

    const itemStmt = this.appDb.db.prepare(`
      INSERT INTO radar_items (
        id, report_id, category, external_key, title, url, summary, why_relevant,
        pain_point_solved, adoption_cost, score, metrics_json, status, converted_task_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', NULL, ?)
    `);

    for (const c of allCandidates) {
      const itemId = `ritem_${crypto.randomBytes(6).toString('hex')}`;
      itemStmt.run(
        itemId,
        reportId,
        c.category,
        c.externalKey,
        c.title,
        c.url,
        c.summary,
        c.whyRelevant,
        c.painPointSolved,
        c.adoptionCost,
        Math.round(c.score * 10) / 10,
        JSON.stringify(c.metrics),
        generatedAt
      );
    }

    const result = this.getReportWithItems(reportId)!;
    this.notifier.emitEvent('radar_report', result.report);

    if (options.pushToFeishu) {
      await this.pushReportToFeishu(reportId);
    }

    return this.getReportWithItems(reportId)!;
  }

  listReports(limit = 12): RadarReport[] {
    const rows = this.appDb.db
      .prepare('SELECT * FROM radar_reports ORDER BY generated_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      weekKey: String(r.week_key),
      generatedAt: String(r.generated_at),
      summary: String(r.summary ?? ''),
      sourceStatus: JSON.parse(String(r.source_status_json || '{}')) as Record<string, string>,
      itemCount: Number(r.item_count ?? 0),
      pushedToFeishuAt: (r.pushed_to_feishu_at as string | null) ?? null,
    }));
  }

  getReportWithItems(reportId: string): { report: RadarReport; items: RadarItem[] } | null {
    const r = this.appDb.db
      .prepare('SELECT * FROM radar_reports WHERE id = ?')
      .get(reportId) as Record<string, unknown> | undefined;
    if (!r) return null;

    const report: RadarReport = {
      id: String(r.id),
      weekKey: String(r.week_key),
      generatedAt: String(r.generated_at),
      summary: String(r.summary ?? ''),
      sourceStatus: JSON.parse(String(r.source_status_json || '{}')) as Record<string, string>,
      itemCount: Number(r.item_count ?? 0),
      pushedToFeishuAt: (r.pushed_to_feishu_at as string | null) ?? null,
    };

    const itemRows = this.appDb.db
      .prepare('SELECT * FROM radar_items WHERE report_id = ? ORDER BY score DESC')
      .all(reportId) as Array<Record<string, unknown>>;

    const items: RadarItem[] = itemRows.map((i) => ({
      id: String(i.id),
      reportId: String(i.report_id),
      category: i.category as RadarCategory,
      externalKey: String(i.external_key),
      title: String(i.title),
      url: String(i.url),
      summary: String(i.summary ?? ''),
      whyRelevant: String(i.why_relevant ?? ''),
      painPointSolved: (i.pain_point_solved as string | null) ?? null,
      adoptionCost: i.adoption_cost as RadarItem['adoptionCost'],
      score: Number(i.score ?? 0),
      metrics: JSON.parse(String(i.metrics_json || '{}')) as Record<string, unknown>,
      status: i.status as RadarItem['status'],
      convertedTaskId: (i.converted_task_id as string | null) ?? null,
      createdAt: String(i.created_at),
    }));

    return { report, items };
  }

  convertItemToTask(itemId: string): { item: RadarItem; task: TaskRecord } {
    const row = this.appDb.db
      .prepare('SELECT * FROM radar_items WHERE id = ?')
      .get(itemId) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Radar item not found: ${itemId}`);

    const cat = row.category as RadarCategory;
    const taskCategory: TaskCategory = cat === 'paper' ? '学术科研' : '个人效率';
    const prefix = cat === 'model' ? '评估新模型' : cat === 'paper' ? '精读论文' : '试用开源项目';

    const task = this.taskService.create({
      title: `${prefix}：${String(row.title)}`,
      description: `${String(row.why_relevant ?? '')}\n${String(row.summary ?? '')}`,
      priority: 'P2',
      status: 'Backlog',
      category: taskCategory,
      source: 'radar',
      ownerAgent: 'agy',
      acceptanceCriteria:
        cat === 'github'
          ? '完成本地试用评估，决定是否纳入常用 CLI/MCP/Skills 资产库'
          : '输出评估结论与是否集成到当前工作流',
      externalLinks: [String(row.url)],
      slaTimeoutMin: 1440,
    });

    this.appDb.db
      .prepare("UPDATE radar_items SET status = 'converted_task', converted_task_id = ? WHERE id = ?")
      .run(task.id, itemId);

    const updated = this.getReportWithItems(String(row.report_id))!.items.find(
      (i) => i.id === itemId
    )!;
    return { item: updated, task };
  }

  updateItemStatus(itemId: string, status: 'installed' | 'ignored'): RadarItem {
    const row = this.appDb.db
      .prepare('SELECT * FROM radar_items WHERE id = ?')
      .get(itemId) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Radar item not found: ${itemId}`);

    this.appDb.db.prepare('UPDATE radar_items SET status = ? WHERE id = ?').run(status, itemId);
    this.appDb.db
      .prepare(
        `INSERT INTO radar_blacklist (external_key, reason, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(external_key) DO UPDATE SET reason = excluded.reason`
      )
      .run(String(row.external_key), status, new Date().toISOString());

    return this.getReportWithItems(String(row.report_id))!.items.find((i) => i.id === itemId)!;
  }

  async pushReportToFeishu(reportId: string): Promise<{ ok: boolean; error?: string }> {
    const data = this.getReportWithItems(reportId);
    if (!data) return { ok: false, error: 'Report not found' };

    const topModels = data.items
      .filter((i) => i.category === 'model')
      .slice(0, 3)
      .map((i) => `- [${i.title}](${i.url})：${i.whyRelevant}`)
      .join('\n');
    const topPapers = data.items
      .filter((i) => i.category === 'paper')
      .slice(0, 3)
      .map((i) => `- [${i.title}](${i.url})：${i.whyRelevant}`)
      .join('\n');
    const topGithub = data.items
      .filter((i) => i.category === 'github')
      .slice(0, 3)
      .map((i) => `- [${i.title}](${i.url})：${i.painPointSolved ?? i.whyRelevant}`)
      .join('\n');

    const body = [
      data.report.summary,
      topModels ? `\n**🆕 新模型动态**\n${topModels}` : '',
      topPapers ? `\n**📄 前沿论文速递**\n${topPapers}` : '',
      topGithub ? `\n**🛠️ GitHub 好用未装项目**\n${topGithub}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const res = await this.notifier.sendBotmuxFeishuCard({
      dedupKey: `radar_weekly:${data.report.id}`,
      priority: 'P2',
      title: `每周技术雷达周报 (${data.report.weekKey})`,
      body,
      force: true,
    });

    if (res.ok) {
      this.appDb.db
        .prepare('UPDATE radar_reports SET pushed_to_feishu_at = ? WHERE id = ?')
        .run(new Date().toISOString(), reportId);
    }
    return res;
  }
}
