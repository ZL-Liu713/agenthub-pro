import React, { useEffect, useState } from 'react';
import { ShieldAlert, Bell, Save, CheckCircle2, XCircle, Play } from 'lucide-react';
import type { HealActionRecord, PlatformSettings } from '@agenthub/shared';
import { api, formatRelativeTime } from '../api/client';
import { Badge, SectionCard } from '../components/UiParts';

export function AuditSettingsPage({
  refreshSignal,
  onSettingsChanged,
}: {
  refreshSignal: number;
  onSettingsChanged: () => void;
}) {
  const [actions, setActions] = useState<HealActionRecord[]>([]);
  const [notifications, setNotifications] = useState<Array<Record<string, unknown>>>([]);
  const [settings, setSettings] = useState<PlatformSettings | null>(null);
  const [botmuxStatus, setBotmuxStatus] = useState<{
    configured: boolean;
    botName: string | null;
    defaultRecipientMasked: string | null;
  } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [includeDiagnostics, setIncludeDiagnostics] = useState(false);
  const [diagnosticsCount7d, setDiagnosticsCount7d] = useState(0);

  const load = async () => {
    const [aRes, sRes] = await Promise.all([
      api.getAudit(undefined, includeDiagnostics),
      api.getSettings(),
    ]);
    setActions(aRes.actions);
    setNotifications(aRes.notifications);
    setDiagnosticsCount7d(aRes.diagnosticsCount7d ?? 0);
    setSettings(sRes.settings);
    setBotmuxStatus(sRes.botmuxStatus);
  };

  useEffect(() => {
    void load();
  }, [refreshSignal, includeDiagnostics]);

  const saveSettings = async () => {
    if (!settings) return;
    await api.updateSettings(settings);
    setMsg('配置已保存并即时生效');
    onSettingsChanged();
    setTimeout(() => setMsg(null), 3500);
  };

  return (
    <div className="space-y-6">
      {/* Settings panel */}
      {settings && (
        <SectionCard
          title="自治策略、安全护栏与 Botmux 通知配置"
          subtitle="所有配置本地存储在 ~/.agenthub-pro/agenthub.db，Botmux 飞书凭据仅运行时内存读取、绝不落盘"
          action={
            <div className="flex items-center gap-2">
              <button
                onClick={async () => {
                  const res = await api.sendTestNotification();
                  setMsg(`测试通知已触发：${JSON.stringify(res.channels ?? res)}`);
                  await load();
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950/80 text-slate-100 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-900/90"
              >
                <Bell className="h-3.5 w-3.5" /> 发送测试通知
              </button>
              <button
                onClick={() => void saveSettings()}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
              >
                <Save className="h-3.5 w-3.5" /> 保存配置
              </button>
            </div>
          }
        >
          {msg && (
            <div className="mb-4 rounded-lg border border-emerald-500/35 bg-emerald-950/40 px-3 py-2 text-xs font-medium text-emerald-200">
              {msg}
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 md:grid-cols-3 text-xs">
            <label className="flex items-center justify-between rounded-lg border border-rose-500/40 bg-rose-950/25 p-3">
              <div>
                <div className="flex items-center gap-1 font-semibold text-rose-200">
                  <ShieldAlert className="h-4 w-4" /> 全局急停开关 (Kill Switch)
                </div>
                <div className="text-[11px] text-rose-300">开启后暂停一切自动自愈与催办</div>
              </div>
              <input
                type="checkbox"
                checked={settings.killSwitch}
                onChange={(e) => setSettings({ ...settings, killSwitch: e.target.checked })}
                className="h-4 w-4 accent-rose-600"
              />
            </label>

            <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3">
              <div>
                <div className="font-semibold text-slate-100">复用 Botmux 飞书机器人</div>
                <div className="text-[11px] text-slate-500">
                  {botmuxStatus?.configured
                    ? `已就绪 (${botmuxStatus.botName} → ${botmuxStatus.defaultRecipientMasked ?? 'auto'})`
                    : '未检测到 ~/.botmux/bots.json'}
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.notifyBotmuxFeishu}
                onChange={(e) =>
                  setSettings({ ...settings, notifyBotmuxFeishu: e.target.checked })
                }
                className="h-4 w-4 accent-indigo-600"
              />
            </label>

            <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3">
              <div>
                <div className="font-semibold text-slate-100">系统桌面通知（macOS / Windows）</div>
                <div className="text-[11px] text-slate-500">P0/P1 超时与熔断即时弹窗</div>
              </div>
              <input
                type="checkbox"
                checked={settings.notifyMacOs}
                onChange={(e) => setSettings({ ...settings, notifyMacOs: e.target.checked })}
                className="h-4 w-4 accent-indigo-600"
              />
            </label>

            <div>
              <label className="font-medium text-slate-300">巡检周期（秒）</label>
              <input
                type="number"
                min={30}
                value={settings.watchdogIntervalSec}
                onChange={(e) =>
                  setSettings({ ...settings, watchdogIntervalSec: Number(e.target.value) })
                }
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950/80 text-slate-100 px-3 py-1.5"
              />
            </div>

            <div>
              <label className="font-medium text-slate-300">L1 每小时最大重试（熔断阈值）</label>
              <input
                type="number"
                min={1}
                max={10}
                value={settings.maxL1RetriesPerHour}
                onChange={(e) =>
                  setSettings({ ...settings, maxL1RetriesPerHour: Number(e.target.value) })
                }
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950/80 text-slate-100 px-3 py-1.5"
              />
            </div>

            <div>
              <label className="font-medium text-slate-300">会话停滞判定阈值（分钟）</label>
              <input
                type="number"
                min={5}
                value={settings.stalledSessionThresholdMin}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    stalledSessionThresholdMin: Number(e.target.value),
                  })
                }
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950/80 text-slate-100 px-3 py-1.5"
              />
            </div>

            <div>
              <label className="font-medium text-slate-300">飞书接收人覆写（留空自动取 Botmux 用户）</label>
              <input
                value={settings.feishuReceiveId}
                onChange={(e) => setSettings({ ...settings, feishuReceiveId: e.target.value })}
                placeholder="如 ou_xxx 或 name@example.com"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950/80 text-slate-100 px-3 py-1.5"
              />
            </div>

            <div>
              <label className="font-medium text-slate-300">夜间免打扰时段（小时）</label>
              <div className="mt-1 flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  max={23}
                  value={settings.dndStartHour}
                  onChange={(e) =>
                    setSettings({ ...settings, dndStartHour: Number(e.target.value) })
                  }
                  className="w-20 rounded-lg border border-slate-700 bg-slate-950/80 text-slate-100 px-2 py-1.5"
                />
                <span>点 至</span>
                <input
                  type="number"
                  min={0}
                  max={23}
                  value={settings.dndEndHour}
                  onChange={(e) =>
                    setSettings({ ...settings, dndEndHour: Number(e.target.value) })
                  }
                  className="w-20 rounded-lg border border-slate-700 bg-slate-950/80 text-slate-100 px-2 py-1.5"
                />
                <span>点</span>
              </div>
            </div>

            <label className="flex items-center gap-2 pt-5">
              <input
                type="checkbox"
                checked={settings.p0BypassDnd}
                onChange={(e) => setSettings({ ...settings, p0BypassDnd: e.target.checked })}
              />
              <span>P0 紧急告警穿透免打扰</span>
            </label>
          </div>
        </SectionCard>
      )}

      {/* Audit table */}
      <SectionCard
        title={`真实自愈与安全拦截审计 (${actions.length})`}
        subtitle={
          diagnosticsCount7d > 0
            ? `默认隐藏了 ${diagnosticsCount7d} 条历史 L0 空转探活记录（已停止新增写入）`
            : '仅记录真实 L1/L2 自愈、L3 拦截与手动定时提醒'
        }
        action={
          <div className="flex flex-wrap items-center gap-2">
            {diagnosticsCount7d > 0 && (
              <>
                <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={includeDiagnostics}
                    onChange={(e) => setIncludeDiagnostics(e.target.checked)}
                  />
                  显示历史 L0 ({diagnosticsCount7d})
                </label>
                <button
                  onClick={async () => {
                    const res = await api.purgeDiagnostics();
                    setMsg(`已清理 ${res.removed} 条历史 L0 空转探活记录`);
                    await load();
                  }}
                  className="rounded-lg border border-amber-500/40 bg-amber-950/30 px-2.5 py-1.5 text-xs text-amber-200 hover:bg-amber-900/40"
                >
                  清理 L0 噪音
                </button>
              </>
            )}
            <button
              onClick={async () => {
                await api.runWatchdog();
                await load();
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-700"
            >
              <Play className="h-3.5 w-3.5" /> 立即巡检
            </button>
          </div>
        }
      >
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-800 text-left text-xs">
            <thead className="bg-slate-900/90 text-slate-500">
              <tr>
                <th className="px-3 py-2.5 font-medium">级别 / 状态</th>
                <th className="px-3 py-2.5 font-medium">动作与原因</th>
                <th className="px-3 py-2.5 font-medium">结果 / 输出</th>
                <th className="px-3 py-2.5 font-medium">时间</th>
                <th className="px-3 py-2.5 font-medium">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {actions.map((a) => (
                <tr key={a.id}>
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <Badge value={a.level} />
                      <Badge value={a.status} />
                    </div>
                  </td>
                  <td className="max-w-sm px-3 py-2.5">
                    <div className="font-semibold text-slate-100">{a.title}</div>
                    <div className="text-[11px] text-slate-500">{a.reason}</div>
                  </td>
                  <td className="max-w-sm px-3 py-2.5 text-slate-400">
                    {a.resultMessage ?? '—'}
                  </td>
                  <td className="px-3 py-2.5 text-slate-500 whitespace-nowrap">
                    {formatRelativeTime(a.createdAt)}
                  </td>
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    {a.status === 'pending_approval' ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          onClick={async () => {
                            await api.approveHeal(a.id);
                            await load();
                          }}
                          className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2 py-1 text-[11px] text-white"
                        >
                          <CheckCircle2 className="h-3 w-3" /> 批准
                        </button>
                        <button
                          onClick={async () => {
                            await api.rejectHeal(a.id);
                            await load();
                          }}
                          className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-950/80 text-slate-100 px-2 py-1 text-[11px] text-slate-300"
                        >
                          <XCircle className="h-3 w-3" /> 拒绝
                        </button>
                      </div>
                    ) : (
                      <span className="text-slate-400">#{a.attemptNumber}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SectionCard>

      {/* Recent notification log */}
      <SectionCard title={`通知投递记录 (${notifications.length})`}>
        <div className="max-h-60 overflow-auto text-xs">
          {notifications.length === 0 ? (
            <p className="text-slate-500">暂无通知记录。</p>
          ) : (
            <div className="divide-y divide-slate-800/70">
              {notifications.map((n) => (
                <div key={String(n.id)} className="flex items-center justify-between gap-2 py-2">
                  <div>
                    <span className="mr-2 font-mono text-[11px] text-slate-500">
                      [{String(n.channel)}]
                    </span>
                    <span className="font-medium text-slate-100">{String(n.title)}</span>
                    {n.error_message ? (
                      <span className="ml-2 text-rose-600">({String(n.error_message)})</span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Badge value={String(n.status) === 'sent' ? 'healthy' : 'degraded'} label={String(n.status)} />
                    <span className="text-[11px] text-slate-400">
                      {formatRelativeTime(String(n.created_at))}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </SectionCard>
    </div>
  );
}
