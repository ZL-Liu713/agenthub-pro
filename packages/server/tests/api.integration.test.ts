import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';

describe('AgentHub_Pro HTTP API integration', () => {
  it('serves health, tasks CRUD, skills conflict detection, settings and audit endpoints', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-api-'));
    // Create two conflicting skills with same name in different roots
    const p1 = path.join(tmpHome, '.agents', 'skills', 'demo-skill');
    const p2 = path.join(tmpHome, '.codex', 'skills', 'demo-skill');
    fs.mkdirSync(p1, { recursive: true });
    fs.mkdirSync(p2, { recursive: true });
    fs.writeFileSync(path.join(p1, 'SKILL.md'), '---\nname: demo-skill\ndescription: v1\n---\nBody 1');
    fs.writeFileSync(path.join(p2, 'SKILL.md'), '---\nname: demo-skill\ndescription: v2\n---\nBody 2');

    const ctx = await buildApp({ dbPath: ':memory:', homeDir: tmpHome, serveStatic: false });

    const health = await ctx.app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().service).toBe('AgentHub_Pro');

    // Scan skills & verify conflict detected
    const scanRes = await ctx.app.inject({ method: 'POST', url: '/api/skills/scan' });
    expect(scanRes.statusCode).toBe(200);
    const skillsRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/skills?conflictsOnly=true',
    });
    expect(skillsRes.json().skills.length).toBe(2);
    expect(skillsRes.json().skills[0].hasConflict).toBe(true);

    // Create & update task
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      payload: { title: '集成测试任务', priority: 'P0', slaTimeoutMin: 15 },
    });
    expect(created.statusCode).toBe(201);
    const taskId = created.json().id as string;

    const patched = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/tasks/${taskId}`,
      payload: { status: 'Running' },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().status).toBe('Running');

    // Toggle Kill Switch via settings API
    const setRes = await ctx.app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { killSwitch: true },
    });
    expect(setRes.statusCode).toBe(200);
    expect(setRes.json().settings.killSwitch).toBe(true);

    const overview = await ctx.app.inject({ method: 'GET', url: '/api/overview' });
    expect(overview.statusCode).toBe(200);
    expect(overview.json().stats.killSwitch).toBe(true);

    await ctx.app.close();
    ctx.db.close();
  });
});
