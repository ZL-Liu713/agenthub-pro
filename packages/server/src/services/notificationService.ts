import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TaskPriority } from '@agenthub/shared';
import type { AppDatabase } from '../db/database.js';
import { runExecFile } from '../utils/exec.js';

export interface NotificationPayload {
  dedupKey: string;
  priority: TaskPriority;
  title: string;
  body: string;
  cardFields?: Array<{ label: string; value: string }>;
  cardTemplate?: 'red' | 'orange' | 'blue' | 'green' | 'turquoise' | 'indigo';
  force?: boolean;
}

export interface NotificationDispatchResult {
  deduped: boolean;
  dndSuppressed: boolean;
  channels: {
    web: boolean;
    macOs: { attempted: boolean; ok: boolean; error?: string };
    botmuxFeishu: { attempted: boolean; ok: boolean; error?: string };
  };
}

interface BotmuxBotConfig {
  name?: string;
  larkAppId?: string;
  larkAppSecret?: string;
  allowedUsers?: string[];
}

interface CachedToken {
  token: string;
  baseUrl: string;
  expiresAtMs: number;
}

export type SseListener = (event: { type: string; data: unknown; timestamp: string }) => void;

export class NotificationService {
  private readonly listeners = new Set<SseListener>();
  private tokenCache: CachedToken | null = null;

  constructor(
    private readonly appDb: AppDatabase,
    private readonly homeDir = os.homedir(),
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  subscribe(listener: SseListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emitEvent(type: string, data: unknown): void {
    const payload = { type, data, timestamp: new Date().toISOString() };
    for (const listener of this.listeners) {
      try {
        listener(payload);
      } catch {
        // ignore broken listener
      }
    }
  }

  isInDndWindow(now = new Date()): boolean {
    const s = this.appDb.getSettings();
    if (!s.dndEnabled) return false;
    const hour = now.getHours();
    if (s.dndStartHour === s.dndEndHour) return false;
    if (s.dndStartHour > s.dndEndHour) {
      return hour >= s.dndStartHour || hour < s.dndEndHour;
    }
    return hour >= s.dndStartHour && hour < s.dndEndHour;
  }

  private getCooldownMinutes(priority: TaskPriority): number {
    const s = this.appDb.getSettings();
    if (priority === 'P0') return s.cooldownMinP0;
    if (priority === 'P1') return s.cooldownMinP1;
    return s.cooldownMinP2;
  }

  private isInCooldown(dedupKey: string, priority: TaskPriority): boolean {
    const cooldownMin = this.getCooldownMinutes(priority);
    if (cooldownMin <= 0) return false;
    const sinceIso = new Date(Date.now() - cooldownMin * 60_000).toISOString();
    const row = this.appDb.db
      .prepare(
        `SELECT id FROM notification_log
         WHERE dedup_key = ? AND status = 'sent' AND created_at >= ?
         LIMIT 1`
      )
      .get(dedupKey, sinceIso);
    return Boolean(row);
  }

  private recordLog(
    dedupKey: string,
    channel: string,
    priority: TaskPriority,
    title: string,
    body: string,
    status: string,
    errorMessage: string | null = null
  ): void {
    this.appDb.db
      .prepare(
        `INSERT INTO notification_log (dedup_key, channel, priority, title, body, status, error_message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        dedupKey,
        channel,
        priority,
        title.slice(0, 200),
        body.slice(0, 1200),
        status,
        errorMessage ? errorMessage.slice(0, 300) : null,
        new Date().toISOString()
      );
  }

  async notify(payload: NotificationPayload, now = new Date()): Promise<NotificationDispatchResult> {
    const settings = this.appDb.getSettings();
    const result: NotificationDispatchResult = {
      deduped: false,
      dndSuppressed: false,
      channels: {
        web: true,
        macOs: { attempted: false, ok: false },
        botmuxFeishu: { attempted: false, ok: false },
      },
    };

    // Always broadcast to live web console
    this.emitEvent('notification', {
      priority: payload.priority,
      title: payload.title,
      body: payload.body,
      dedupKey: payload.dedupKey,
    });

    if (!payload.force && this.isInCooldown(payload.dedupKey, payload.priority)) {
      result.deduped = true;
      this.recordLog(
        payload.dedupKey,
        'all',
        payload.priority,
        payload.title,
        payload.body,
        'suppressed_cooldown'
      );
      return result;
    }

    if (
      !payload.force &&
      this.isInDndWindow(now) &&
      !(payload.priority === 'P0' && settings.p0BypassDnd)
    ) {
      result.dndSuppressed = true;
      this.recordLog(
        payload.dedupKey,
        'all',
        payload.priority,
        payload.title,
        payload.body,
        'suppressed_dnd'
      );
      return result;
    }

    if (settings.notifyMacOs) {
      result.channels.macOs.attempted = true;
      const macRes = await this.sendMacOsNotification(payload.title, payload.body);
      result.channels.macOs.ok = macRes.ok;
      result.channels.macOs.error = macRes.error;
      this.recordLog(
        payload.dedupKey,
        'macos',
        payload.priority,
        payload.title,
        payload.body,
        macRes.ok ? 'sent' : 'failed',
        macRes.error ?? null
      );
    }

    if (settings.notifyBotmuxFeishu) {
      result.channels.botmuxFeishu.attempted = true;
      const fsRes = await this.sendBotmuxFeishuCard(payload);
      result.channels.botmuxFeishu.ok = fsRes.ok;
      result.channels.botmuxFeishu.error = fsRes.error;
      this.recordLog(
        payload.dedupKey,
        'botmux_feishu',
        payload.priority,
        payload.title,
        payload.body,
        fsRes.ok ? 'sent' : 'failed',
        fsRes.error ?? null
      );
    }

    return result;
  }

  private async sendMacOsNotification(
    title: string,
    body: string
  ): Promise<{ ok: boolean; error?: string }> {
    const safeTitle = title.replace(/["\\'`]/g, ' ').slice(0, 100);
    const safeBody = body.replace(/["\\'`\n\r]/g, ' ').slice(0, 220);
    if (process.platform === 'win32') {
      const xmlEscape = (s: string) =>
        s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const toastScript = [
        '$ErrorActionPreference = "Stop"',
        '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
        '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
        `$xml = '<toast><visual><binding template="ToastText02"><text id="1">AgentHub_Pro · ${xmlEscape(safeTitle)}</text><text id="2">${xmlEscape(safeBody)}</text></binding></visual></toast>'`,
        '$doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
        '$doc.LoadXml($xml)',
        '$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)',
        "$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe')",
        '$notifier.Show($toast)',
      ].join('; ');
      const res = await runExecFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', toastScript],
        { timeoutMs: 5000 }
      );
      return res.ok ? { ok: true } : { ok: false, error: res.stderr || 'Windows Toast failed' };
    }
    if (process.platform !== 'darwin') {
      return { ok: false, error: 'Unsupported platform for desktop notification' };
    }
    const script = `display notification "${safeBody}" with title "AgentHub_Pro" subtitle "${safeTitle}"`;
    const res = await runExecFile('osascript', ['-e', script], { timeoutMs: 3000 });
    return res.ok ? { ok: true } : { ok: false, error: res.stderr || 'osascript failed' };
  }

  /**
   * Read Botmux bot credentials strictly in memory from ~/.botmux/bots.json.
   * NEVER persist or log appSecret or tenant_access_token.
   */
  private readBotmuxBotInMemory(): BotmuxBotConfig | null {
    const botsPath = path.join(this.homeDir, '.botmux', 'bots.json');
    if (!fs.existsSync(botsPath)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(botsPath, 'utf8')) as BotmuxBotConfig[];
      if (!Array.isArray(raw) || raw.length === 0) return null;
      const preferred = this.appDb.getSettings().botmuxBotName;
      return (
        raw.find((b) => b.name === preferred && b.larkAppId && b.larkAppSecret) ??
        raw.find((b) => b.larkAppId && b.larkAppSecret) ??
        null
      );
    } catch {
      return null;
    }
  }

  private async getFeishuToken(
    appId: string,
    appSecret: string
  ): Promise<{ token: string; baseUrl: string } | null> {
    if (this.tokenCache && this.tokenCache.expiresAtMs > Date.now() + 300_000) {
      return { token: this.tokenCache.token, baseUrl: this.tokenCache.baseUrl };
    }

    const baseUrls = ['https://open.feishu.cn', 'https://open.larkoffice.com'];
    for (const baseUrl of baseUrls) {
      try {
        const resp = await this.fetchImpl(
          `${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
            signal: AbortSignal.timeout(5000),
          }
        );
        const data = (await resp.json()) as {
          code?: number;
          tenant_access_token?: string;
          expire?: number;
        };
        if (data.code === 0 && data.tenant_access_token) {
          this.tokenCache = {
            token: data.tenant_access_token,
            baseUrl,
            expiresAtMs: Date.now() + (data.expire ?? 7200) * 1000,
          };
          return { token: data.tenant_access_token, baseUrl };
        }
      } catch {
        // try next endpoint
      }
    }
    return null;
  }

  async sendBotmuxFeishuCard(
    payload: NotificationPayload
  ): Promise<{ ok: boolean; error?: string }> {
    const bot = this.readBotmuxBotInMemory();
    if (!bot?.larkAppId || !bot.larkAppSecret) {
      return { ok: false, error: 'Botmux bots.json 未找到可用飞书机器人配置' };
    }

    const settings = this.appDb.getSettings();
    let receiveId = settings.feishuReceiveId.trim();
    let receiveIdType = settings.feishuReceiveIdType;

    if (!receiveId) {
      const firstAllowed = bot.allowedUsers?.[0]?.trim() ?? '';
      if (!firstAllowed) {
        return { ok: false, error: '未配置飞书接收人且 bots.json allowedUsers 为空' };
      }
      if (firstAllowed.startsWith('ou_')) {
        receiveId = firstAllowed;
        receiveIdType = 'open_id';
      } else if (firstAllowed.includes('@')) {
        receiveId = firstAllowed;
        receiveIdType = 'email';
      } else {
        const domain = process.env.AGENTHUB_FEISHU_EMAIL_DOMAIN?.trim();
        if (!domain) {
          return {
            ok: false,
            error:
              'Botmux allowedUsers[0] 不是完整邮箱或 open_id，请在设置中填写 feishuReceiveId 或配置 AGENTHUB_FEISHU_EMAIL_DOMAIN',
          };
        }
        receiveId = `${firstAllowed}@${domain.replace(/^@+/, '')}`;
        receiveIdType = 'email';
      }
    } else if (receiveId.startsWith('ou_')) {
      receiveIdType = 'open_id';
    } else if (receiveId.includes('@')) {
      receiveIdType = 'email';
    }

    const auth = await this.getFeishuToken(bot.larkAppId, bot.larkAppSecret);
    if (!auth) {
      return { ok: false, error: '无法通过 Botmux 机器人获取飞书 tenant_access_token' };
    }

    const templateColor =
      payload.cardTemplate ??
      (payload.priority === 'P0' ? 'red' : payload.priority === 'P1' ? 'orange' : 'blue');

    let cloudUrlNote = '';
    try {
      const syncCfgPath = path.join(this.homeDir, '.agenthub-pro', 'cloud-sync.json');
      if (fs.existsSync(syncCfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(syncCfgPath, 'utf8')) as {
          enabled?: boolean;
          baseUrl?: string;
        };
        if (parsed.enabled && parsed.baseUrl) {
          cloudUrlNote = ` | 云端: ${parsed.baseUrl.replace(/\/+$/, '')}`;
        }
      }
    } catch {
      // ignore
    }

    const elements: Array<Record<string, unknown>> = [
      {
        tag: 'markdown',
        content: payload.body,
      },
    ];

    if (payload.cardFields && payload.cardFields.length > 0) {
      elements.push({
        tag: 'div',
        fields: payload.cardFields.map((f) => ({
          is_short: true,
          text: {
            tag: 'lark_md',
            content: `**${f.label}**\n${f.value}`,
          },
        })),
      });
    }

    elements.push({
      tag: 'note',
      elements: [
        {
          tag: 'plain_text',
          content: `AgentHub_Pro (${bot.name ?? 'botmux'}) | 本地: http://127.0.0.1:4310${cloudUrlNote}`,
        },
      ],
    });

    const card = {
      config: { wide_screen_mode: true },
      header: {
        template: templateColor,
        title: {
          tag: 'plain_text',
          content: `[${payload.priority}] ${payload.title}`,
        },
      },
      elements,
    };

    try {
      const url = `${auth.baseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`;
      const resp = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${auth.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          receive_id: receiveId,
          msg_type: 'interactive',
          content: JSON.stringify(card),
        }),
        signal: AbortSignal.timeout(6000),
      });
      const data = (await resp.json()) as { code?: number; msg?: string };
      if (data.code === 0) {
        return { ok: true };
      }
      return { ok: false, error: `Feishu API code=${data.code} msg=${data.msg ?? 'unknown'}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  getBotmuxSafeStatus(): {
    configured: boolean;
    botName: string | null;
    defaultRecipientMasked: string | null;
  } {
    const bot = this.readBotmuxBotInMemory();
    if (!bot) return { configured: false, botName: null, defaultRecipientMasked: null };
    const u = this.appDb.getSettings().feishuReceiveId || bot.allowedUsers?.[0] || '';
    const masked = u ? `${u.slice(0, 3)}***${u.slice(-2)}` : null;
    return {
      configured: Boolean(bot.larkAppId && bot.larkAppSecret),
      botName: bot.name ?? 'default',
      defaultRecipientMasked: masked,
    };
  }

  listRecentLogs(limit = 50): Array<Record<string, unknown>> {
    return this.appDb.db
      .prepare('SELECT * FROM notification_log ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
  }
}
