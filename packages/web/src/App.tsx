import React, { useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  CalendarDays,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Cpu,
  FileText,
  Inbox,
  Layers,
  Play,
  Radar,
  Radio,
  Server,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { api } from './api/client';
import { InboxPage } from './pages/InboxPage';
import { DigestPage } from './pages/DigestPage';
import { HistoryPage } from './pages/HistoryPage';
import { RemoteHostsPage } from './pages/RemoteHostsPage';
import { OverviewPage } from './pages/OverviewPage';
import { TasksPage } from './pages/TasksPage';
import { AgentsSessionsPage } from './pages/AgentsSessionsPage';
import { SkillsPage } from './pages/SkillsPage';
import { RadarPage } from './pages/RadarPage';
import { UsagePage } from './pages/UsagePage';
import { AuditSettingsPage } from './pages/AuditSettingsPage';

const PRIMARY_NAV = [
  { id: 'inbox', label: '行动收件箱', icon: Inbox },
  { id: 'digest', label: '今日复盘', icon: FileText },
  { id: 'history', label: '历史战绩', icon: CalendarDays },
  { id: 'remote', label: '远端设备', icon: Server },
] as const;

const SECONDARY_NAV = [
  { id: 'agents', label: '全部会话', icon: Cpu },
  { id: 'tasks', label: '任务与提醒', icon: CheckSquare },
  { id: 'usage', label: '用量账单', icon: BarChart3 },
  { id: 'skills', label: 'Skills & MCP', icon: Layers },
  { id: 'radar', label: '每周技术雷达', icon: Radar },
  { id: 'overview', label: '拓扑与轨迹', icon: Activity },
  { id: 'audit', label: '审计与配置', icon: ShieldCheck },
] as const;

const ALL_NAV = [...PRIMARY_NAV, ...SECONDARY_NAV];

export function App() {
  const [activeTab, setActiveTab] = useState<string>('inbox');
  const [digestDate, setDigestDate] = useState<string | null>(null);
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const [attentionCount, setAttentionCount] = useState(0);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [sseConnected, setSseConnected] = useState(false);
  const [killSwitch, setKillSwitch] = useState(false);
  const [runningSweep, setRunningSweep] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = (message: string) => {
    setToast(message);
    setTimeout(() => {
      setToast((prev) => (prev === message ? null : prev));
    }, 3800);
  };

  const loadGlobalState = async () => {
    try {
      const [sRes, inboxRes] = await Promise.all([api.getSettings(), api.getInbox(false)]);
      setKillSwitch(sRes.settings.killSwitch);
      const attn = inboxRes.items.filter(
        (i) => !i.acked && (i.bucket === 'p0_alert' || i.bucket === 'p1_waiting')
      ).length;
      setAttentionCount(attn);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void loadGlobalState();
    const liveTick = setInterval(() => {
      setRefreshSignal((n) => n + 1);
    }, 15_000);

    const es = new EventSource('/api/events');
    es.addEventListener('connected', () => setSseConnected(true));
    es.onerror = () => setSseConnected(false);

    const onUpdate = () => setRefreshSignal((n) => n + 1);
    es.addEventListener('watchdog_sweep', onUpdate);
    es.addEventListener('heal_action', onUpdate);
    es.addEventListener('inbox_updated', onUpdate);
    es.addEventListener('task_updated', onUpdate);
    es.addEventListener('task_run_update', onUpdate);
    es.addEventListener('radar_report', onUpdate);
    es.addEventListener('history_updated', onUpdate);
    es.addEventListener('cloud_synced', onUpdate);
    es.addEventListener('notification', (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data) as {
          data?: { title?: string };
        };
        if (parsed.data?.title) {
          showToast(parsed.data.title);
        }
      } catch {
        // ignore
      }
      onUpdate();
    });

    return () => {
      clearInterval(liveTick);
      es.close();
    };
  }, []);

  const handleNavigate = (tab: string) => {
    setActiveTab(tab);
    if (SECONDARY_NAV.some((item) => item.id === tab)) {
      setToolsExpanded(true);
    }
  };

  const toggleKillSwitch = async () => {
    const next = !killSwitch;
    await api.updateSettings({ killSwitch: next });
    setKillSwitch(next);
    setRefreshSignal((n) => n + 1);
    showToast(next ? '已开启全局急停（暂停自动恢复与推送）' : '已恢复正常守护与推送');
  };

  const triggerSweep = async () => {
    setRunningSweep(true);
    try {
      await api.runWatchdog();
      setRefreshSignal((n) => n + 1);
      showToast('状态已刷新');
    } finally {
      setRunningSweep(false);
    }
  };

  const currentNav = ALL_NAV.find((n) => n.id === activeTab) ?? PRIMARY_NAV[0];

  return (
    <div className="mission-grid-bg flex min-h-screen text-slate-100">
      {/* Slim focused sidebar */}
      <aside className="flex w-52 shrink-0 flex-col border-r border-slate-800/80 bg-[#060911]/95">
        <div className="border-b border-slate-800/80 px-4 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-cyan-500 to-indigo-600 text-sm font-bold text-white">
              A
            </div>
            <div>
              <div className="text-sm font-bold tracking-tight text-white">AgentHub_Pro</div>
              <div className="text-[10px] text-slate-400">Focus Inbox</div>
            </div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 px-2.5 py-3">
          {PRIMARY_NAV.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => handleNavigate(item.id)}
                className={`flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-left text-xs font-medium transition ${
                  active
                    ? 'bg-slate-800/90 text-white ring-1 ring-slate-600/80'
                    : 'text-slate-400 hover:bg-slate-900 hover:text-slate-100'
                }`}
              >
                <span className="inline-flex items-center gap-2.5">
                  <Icon className={`h-4 w-4 ${active ? 'text-cyan-400' : ''}`} />
                  {item.label}
                </span>
                {item.id === 'inbox' && attentionCount > 0 && (
                  <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-300 ring-1 ring-amber-400/40">
                    {attentionCount}
                  </span>
                )}
              </button>
            );
          })}

          <div className="pt-3">
            <button
              onClick={() => setToolsExpanded((v) => !v)}
              className="flex w-full items-center justify-between px-3 py-1.5 text-[11px] font-medium text-slate-500 hover:text-slate-300"
            >
              <span>低频工具</span>
              {toolsExpanded ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
            </button>
            {toolsExpanded && (
              <div className="mt-1 space-y-0.5">
                {SECONDARY_NAV.map((item) => {
                  const Icon = item.icon;
                  const active = activeTab === item.id;
                  return (
                    <button
                      key={item.id}
                      onClick={() => handleNavigate(item.id)}
                      className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs transition ${
                        active
                          ? 'bg-slate-800/80 text-white'
                          : 'text-slate-400 hover:bg-slate-900/80 hover:text-slate-200'
                      }`}
                    >
                      <Icon className={`h-3.5 w-3.5 ${active ? 'text-indigo-300' : ''}`} />
                      {item.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </nav>

        <div className="border-t border-slate-800/80 px-4 py-3 text-[10px] text-slate-500">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5">
              <Radio
                className={`h-3 w-3 ${sseConnected ? 'text-emerald-400' : 'text-rose-400'}`}
              />
              {sseConnected ? '实时同步' : '重连中'}
            </span>
            <span className="font-mono">:4310</span>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 bg-[#080c14]/90 px-6 py-3 backdrop-blur-md">
          <h1 className="text-sm font-bold tracking-tight text-white">{currentNav.label}</h1>
          <div className="flex items-center gap-2">
            {toast && (
              <span className="rounded-lg bg-slate-800 px-3 py-1 text-xs font-medium text-cyan-200 ring-1 ring-cyan-500/35">
                {toast}
              </span>
            )}
            <button
              disabled={runningSweep}
              onClick={() => void triggerSweep()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-500 hover:bg-slate-800 disabled:opacity-50"
            >
              <Play className="h-3 w-3 text-cyan-400" /> {runningSweep ? '刷新中...' : '立即巡检'}
            </button>
            <button
              onClick={() => void toggleKillSwitch()}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                killSwitch
                  ? 'bg-rose-600 text-white hover:bg-rose-500'
                  : 'bg-emerald-500/10 text-emerald-300 ring-1 ring-emerald-500/30 hover:bg-emerald-500/20'
              }`}
            >
              {killSwitch ? (
                <>
                  <ShieldAlert className="h-3.5 w-3.5" /> 急停中
                </>
              ) : (
                <>
                  <ShieldCheck className="h-3.5 w-3.5" /> 守护正常
                </>
              )}
            </button>
          </div>
        </header>

        <main className="flex-1 p-5 md:p-6">
          {activeTab === 'inbox' && (
            <InboxPage
              refreshSignal={refreshSignal}
              onNavigate={handleNavigate}
              onToast={showToast}
              onAttentionCount={setAttentionCount}
            />
          )}
          {activeTab === 'digest' && (
            <DigestPage
              refreshSignal={refreshSignal}
              onToast={showToast}
              initialDate={digestDate}
            />
          )}
          {activeTab === 'history' && (
            <HistoryPage
              refreshSignal={refreshSignal}
              onToast={showToast}
              onOpenDigestDate={(d) => {
                setDigestDate(d);
                setActiveTab('digest');
              }}
            />
          )}
          {activeTab === 'remote' && (
            <RemoteHostsPage refreshSignal={refreshSignal} onToast={showToast} />
          )}
          {activeTab === 'overview' && (
            <OverviewPage refreshSignal={refreshSignal} onNavigate={handleNavigate} />
          )}
          {activeTab === 'tasks' && <TasksPage refreshSignal={refreshSignal} />}
          {activeTab === 'agents' && <AgentsSessionsPage refreshSignal={refreshSignal} />}
          {activeTab === 'usage' && <UsagePage refreshSignal={refreshSignal} />}
          {activeTab === 'skills' && <SkillsPage refreshSignal={refreshSignal} />}
          {activeTab === 'radar' && <RadarPage refreshSignal={refreshSignal} />}
          {activeTab === 'audit' && (
            <AuditSettingsPage
              refreshSignal={refreshSignal}
              onSettingsChanged={() => void loadGlobalState()}
            />
          )}
        </main>
      </div>
    </div>
  );
}
