import React, { useEffect, useState } from 'react';
import {
  Bell,
  BellOff,
  CheckCircle2,
  Copy,
  Cpu,
  HardDrive,
  Plus,
  Power,
  Radar,
  RefreshCw,
  Server,
  Trash2,
  Wifi,
  WifiOff,
  Zap,
} from 'lucide-react';
import type {
  DiscoveredRemoteCandidate,
  RemoteHostMode,
  RemoteHostSnapshot,
} from '@agenthub/shared';
import { api, formatRelativeTime } from '../api/client';
import { SectionCard } from '../components/UiParts';

function fmtMemGib(mb: number | null): string {
  if (mb == null) return '—';
  if (mb >= 1024 * 1024) return `${(mb / (1024 * 1024)).toFixed(2)} TiB`;
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GiB`;
  return `${Math.round(mb)} MiB`;
}

function fmtUptime(sec: number | null): string {
  if (sec == null || sec <= 0) return '—';
  const days = Math.floor(sec / 86400);
  const hours = Math.floor((sec % 86400) / 3600);
  if (days > 0) return `${days}d ${hours}h`;
  const mins = Math.floor((sec % 3600) / 60);
  return `${hours}h ${mins}m`;
}

const STATUS_STYLE: Record<string, { label: string; cls: string; dot: string }> = {
  online: {
    label: '在线',
    cls: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/35',
    dot: 'bg-emerald-400',
  },
  degraded: {
    label: '降级',
    cls: 'bg-amber-500/15 text-amber-300 ring-amber-500/35',
    dot: 'bg-amber-400',
  },
  offline: {
    label: '离线',
    cls: 'bg-rose-500/15 text-rose-300 ring-rose-500/35',
    dot: 'bg-rose-500',
  },
  disabled: {
    label: '已停用',
    cls: 'bg-slate-700/40 text-slate-400 ring-slate-600/50',
    dot: 'bg-slate-500',
  },
  unknown: {
    label: '待探测',
    cls: 'bg-slate-700/40 text-slate-300 ring-slate-600/50',
    dot: 'bg-slate-400',
  },
};

export function RemoteHostsPage({
  refreshSignal,
  onToast,
}: {
  refreshSignal: number;
  onToast: (msg: string) => void;
}) {
  const [hosts, setHosts] = useState<RemoteHostSnapshot[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [probingAll, setProbingAll] = useState(false);

  // Discovery drawer state
  const [showDiscover, setShowDiscover] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [candidates, setCandidates] = useState<DiscoveredRemoteCandidate[]>([]);

  // Add form state
  const [showAdd, setShowAdd] = useState(false);
  const [label, setLabel] = useState('');
  const [mode, setMode] = useState<RemoteHostMode>('auto');
  const [sshHost, setSshHost] = useState('');
  const [orcaEnv, setOrcaEnv] = useState('');
  const [pollIntervalSec, setPollIntervalSec] = useState(30);
  const [watchGpu, setWatchGpu] = useState(true);
  const [alertOnGpuDrop, setAlertOnGpuDrop] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const load = async () => {
    try {
      const res = await api.getRemoteHosts();
      setHosts(res.items);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [refreshSignal]);

  const handleDiscover = async () => {
    setShowDiscover(true);
    setDiscovering(true);
    try {
      const res = await api.discoverRemoteHosts();
      setCandidates(res.items);
    } catch (err) {
      onToast(`扫描失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDiscovering(false);
    }
  };

  const handleImportCandidate = async (c: DiscoveredRemoteCandidate) => {
    setBusyId(`import:${c.suggestedId}`);
    try {
      await api.addRemoteHost({
        id: c.suggestedId,
        label: c.label,
        mode: c.sshHost && c.orcaEnvironment ? 'auto' : c.sshHost ? 'ssh' : 'orca',
        sshHost: c.sshHost || undefined,
        orcaEnvironment: c.orcaEnvironment,
        watchGpu: true,
        alertOnGpuDrop: false,
        probeNow: true,
      });
      onToast(`已接入远端设备 ${c.label}，正在后台首次探测...`);
      await Promise.all([load(), handleDiscover()]);
    } catch (err) {
      onToast(`接入失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testRemoteHost({
        mode,
        sshHost: sshHost.trim() || undefined,
        orcaEnvironment: orcaEnv.trim() || undefined,
      });
      setTestResult({
        ok: res.ok,
        text: res.ok ? res.summary : `${res.summary}：${res.error ?? '请检查 SSH 免密配置'}`,
      });
    } catch (err) {
      setTestResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!label.trim() && !sshHost.trim() && !orcaEnv.trim()) return;
    setBusyId('create');
    try {
      const finalLabel = label.trim() || sshHost.trim() || orcaEnv.trim();
      await api.addRemoteHost({
        label: finalLabel,
        mode,
        sshHost: sshHost.trim() || undefined,
        orcaEnvironment: orcaEnv.trim() || undefined,
        pollIntervalSec,
        watchGpu,
        alertOnGpuDrop,
        probeNow: true,
      });
      setShowAdd(false);
      setLabel('');
      setSshHost('');
      setOrcaEnv('');
      setTestResult(null);
      onToast(`已添加远端设备 ${finalLabel}，正在首次探测...`);
      await load();
    } catch (err) {
      onToast(`添加失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleProbe = async (id: string, name: string) => {
    setBusyId(`probe:${id}`);
    try {
      const snap = await api.probeRemoteHost(id);
      await load();
      onToast(
        snap.status === 'online' || snap.status === 'degraded'
          ? `${name} 探测完成 (${snap.latencyMs ?? 0}ms | ${snap.channelUsed?.toUpperCase()})`
          : `${name} 探测失败：${snap.lastError ?? '不可达'}`
      );
    } catch (err) {
      onToast(`探测失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleProbeAll = async () => {
    setProbingAll(true);
    try {
      await api.probeAllRemoteHosts();
      await load();
      onToast('已完成全部已启用远端设备探测');
    } finally {
      setProbingAll(false);
    }
  };

  const handleToggleEnabled = async (snap: RemoteHostSnapshot) => {
    const next = !snap.config.enabled;
    setBusyId(`toggle:${snap.config.id}`);
    try {
      await api.updateRemoteHost(snap.config.id, { enabled: next, probeNow: next });
      await load();
      onToast(next ? `已启用 ${snap.config.label}` : `已停用 ${snap.config.label}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleGpuAlert = async (snap: RemoteHostSnapshot) => {
    const next = !snap.config.alertOnGpuDrop;
    setBusyId(`gpu:${snap.config.id}`);
    try {
      await api.updateRemoteHost(snap.config.id, { alertOnGpuDrop: next });
      await load();
      onToast(
        next
          ? `已开启 ${snap.config.label} GPU 归零提醒`
          : `已关闭 ${snap.config.label} GPU 归零提醒`
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (snap: RemoteHostSnapshot) => {
    if (!window.confirm(`确认移除远端设备「${snap.config.label}」及其缓存会话？`)) return;
    setBusyId(`del:${snap.config.id}`);
    try {
      await api.deleteRemoteHost(snap.config.id);
      await load();
      onToast(`已移除远端设备 ${snap.config.label}`);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      {/* Header action bar */}
      <div className="glass-panel flex flex-wrap items-center justify-between gap-3 rounded-xl px-5 py-4">
        <div>
          <div className="flex items-center gap-2 text-sm font-bold text-white">
            <Server className="h-4 w-4 text-violet-400" />
            <span>远端设备与算力节点监控</span>
            <span className="rounded-full bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-slate-300">
              {hosts.filter((h) => h.status === 'online' || h.status === 'degraded').length} /{' '}
              {hosts.length} 在线
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            通过 SSH ControlMaster 无状态只读 Python3 探针（零文件落地、零常驻进程）与 Orca 配对通道自动采集远端 AGY / Claude Code / Codex / Botmux 与 GPU 状态。配置保存于本机{' '}
            <code className="font-mono text-slate-300">~/.agenthub-pro/remote-hosts.json</code>（不入 Git）。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            disabled={discovering}
            onClick={() => void handleDiscover()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/40 bg-violet-500/10 px-3 py-1.5 text-xs font-medium text-violet-200 hover:bg-violet-500/20 disabled:opacity-50"
          >
            <Radar className="h-3.5 w-3.5" /> {discovering ? '扫描中...' : '发现 Orca / SSH 主机'}
          </button>
          <button
            onClick={() => setShowAdd((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            <Plus className="h-3.5 w-3.5" /> 手动添加
          </button>
          <button
            disabled={probingAll || hosts.length === 0}
            onClick={() => void handleProbeAll()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-cyan-500 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${probingAll ? 'animate-spin' : ''}`} />
            {probingAll ? '探测中...' : '全部立即探测'}
          </button>
        </div>
      </div>

      {/* Auto-discover candidates panel */}
      {showDiscover && (
        <SectionCard
          title="发现的可接入主机（Orca / ~/.ssh/config）"
          subtitle="仅读取 Host 别名与 Orca 配对状态，绝不读取私钥内容"
          action={
            <button
              onClick={() => setShowDiscover(false)}
              className="text-xs text-slate-400 hover:text-white"
            >
              收起
            </button>
          }
        >
          {discovering ? (
            <div className="py-6 text-center text-xs text-slate-400">正在扫描本机 SSH 配置与 Orca 节点...</div>
          ) : candidates.length === 0 ? (
            <div className="py-6 text-center text-xs text-slate-400">未发现可用主机别名，请点击「手动添加」。</div>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {candidates.map((c) => (
                <div
                  key={c.suggestedId}
                  className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          c.connected ? 'bg-emerald-400' : 'bg-slate-600'
                        }`}
                      />
                      <span className="truncate font-mono font-semibold text-slate-100">
                        {c.label}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1 text-[10px] text-slate-400">
                      {c.sources.map((s) => (
                        <span
                          key={s}
                          className="rounded bg-slate-800/90 px-1.5 py-0.5 font-mono text-slate-300"
                        >
                          {s === 'orca_env' ? 'Orca Env' : s === 'orca_ssh' ? 'Orca SSH' : 'SSH'}
                        </span>
                      ))}
                      {c.connected && (
                        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300">
                          已连接
                        </span>
                      )}
                    </div>
                  </div>
                  {c.alreadyAdded ? (
                    <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-emerald-400">
                      <CheckCircle2 className="h-3.5 w-3.5" /> 已接入
                    </span>
                  ) : (
                    <button
                      disabled={busyId === `import:${c.suggestedId}`}
                      onClick={() => void handleImportCandidate(c)}
                      className="shrink-0 rounded-lg bg-violet-600/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-violet-500 disabled:opacity-50"
                    >
                      一键接入
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </SectionCard>
      )}

      {/* Manual add form */}
      {showAdd && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="glass-panel space-y-3 rounded-xl border-cyan-500/30 p-5 text-xs"
        >
          <h3 className="text-sm font-semibold text-white">手动添加远端设备</h3>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div>
              <label className="text-slate-400">显示名称</label>
              <input
                required
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="例：gpu-server-01"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950/90 px-3 py-2 text-slate-100"
              />
            </div>
            <div>
              <label className="text-slate-400">SSH Host 别名（~/.ssh/config 或 user@host）</label>
              <input
                value={sshHost}
                onChange={(e) => setSshHost(e.target.value)}
                placeholder="例：gpu-server-01"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950/90 px-3 py-2 font-mono text-slate-100"
              />
            </div>
            <div>
              <label className="text-slate-400">Orca Environment（可选降级通道）</label>
              <input
                value={orcaEnv}
                onChange={(e) => setOrcaEnv(e.target.value)}
                placeholder="例：my_remote_env"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950/90 px-3 py-2 font-mono text-slate-100"
              />
            </div>
            <div>
              <label className="text-slate-400">采集模式</label>
              <select
                value={mode}
                onChange={(e) => setMode(e.target.value as RemoteHostMode)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950/90 px-3 py-2 text-slate-100"
              >
                <option value="auto">Auto（优先 SSH 探针，失败降级 Orca）</option>
                <option value="ssh">仅 SSH 无状态探针</option>
                <option value="orca">仅 Orca 配对通道</option>
              </select>
            </div>
            <div>
              <label className="text-slate-400">轮询周期（秒，最低 15）</label>
              <input
                type="number"
                min={15}
                max={600}
                value={pollIntervalSec}
                onChange={(e) => setPollIntervalSec(Number(e.target.value) || 30)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950/90 px-3 py-2 font-mono text-slate-100"
              />
            </div>
            <div className="flex flex-col justify-end gap-1.5 pb-1">
              <label className="inline-flex items-center gap-2 text-slate-300">
                <input
                  type="checkbox"
                  checked={watchGpu}
                  onChange={(e) => setWatchGpu(e.target.checked)}
                  className="accent-cyan-500"
                />
                采集 GPU 指标 (nvidia-smi)
              </label>
              <label className="inline-flex items-center gap-2 text-slate-400">
                <input
                  type="checkbox"
                  checked={alertOnGpuDrop}
                  onChange={(e) => setAlertOnGpuDrop(e.target.checked)}
                  className="accent-amber-500"
                />
                GPU 利用率归零提醒（默认关闭）
              </label>
            </div>
          </div>

          {testResult && (
            <div
              className={`rounded-lg px-3 py-2 text-xs ${
                testResult.ok
                  ? 'border border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                  : 'border border-rose-500/30 bg-rose-500/10 text-rose-200'
              }`}
            >
              {testResult.text}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={testing}
              onClick={() => void handleTest()}
              className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-slate-200 hover:bg-slate-800 disabled:opacity-50"
            >
              {testing ? '测试连通中...' : '测试连通性'}
            </button>
            <button
              type="button"
              onClick={() => setShowAdd(false)}
              className="rounded-lg border border-slate-700 px-3 py-1.5 text-slate-400 hover:text-white"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={busyId === 'create'}
              className="rounded-lg bg-cyan-600 px-4 py-1.5 font-semibold text-white hover:bg-cyan-500 disabled:opacity-50"
            >
              保存并探测
            </button>
          </div>
        </form>
      )}

      {/* Host cards */}
      {loading ? (
        <div className="py-12 text-center text-xs text-slate-400">正在加载远端设备状态...</div>
      ) : hosts.length === 0 ? (
        <div className="glass-panel rounded-xl px-6 py-12 text-center">
          <Server className="mx-auto h-8 w-8 text-slate-600" />
          <div className="mt-3 text-sm font-semibold text-slate-200">尚未接入任何远端设备</div>
          <p className="mt-1 text-xs text-slate-400">
            点击右上角「发现 Orca / SSH 主机」一键导入已配置的 Linux / GPU 服务器。
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {hosts.map((snap) => {
            const st = STATUS_STYLE[snap.status] ?? STATUS_STYLE.unknown;
            const cfg = snap.config;
            const isBusy = busyId?.endsWith(`:${cfg.id}`);
            return (
              <div
                key={cfg.id}
                className="glass-panel space-y-4 rounded-xl border border-slate-800/90 p-5"
              >
                {/* Top row */}
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ring-1 ring-inset ${st.cls}`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />
                        {st.label}
                      </span>
                      <h3 className="font-mono text-base font-bold text-white">{cfg.label}</h3>
                      {snap.channelUsed && (
                        <span className="inline-flex items-center gap-1 rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-cyan-300">
                          {snap.status === 'offline' ? (
                            <WifiOff className="h-3 w-3 text-rose-400" />
                          ) : (
                            <Wifi className="h-3 w-3" />
                          )}
                          {snap.channelUsed.toUpperCase()}
                          {snap.latencyMs != null ? ` ${snap.latencyMs}ms` : ''}
                        </span>
                      )}
                      {snap.runningSessions > 0 && (
                        <span className="inline-flex items-center gap-1 rounded bg-cyan-500/15 px-2 py-0.5 font-mono text-[10px] text-cyan-300 ring-1 ring-cyan-500/30">
                          <Zap className="h-3 w-3" /> {snap.runningSessions} 在跑
                        </span>
                      )}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-3 font-mono text-[11px] text-slate-400">
                      {snap.os && <span>{snap.os}</span>}
                      {snap.arch && <span>{snap.arch}</span>}
                      {snap.uptimeSec != null && <span>up {fmtUptime(snap.uptimeSec)}</span>}
                      <span>周期 {cfg.pollIntervalSec}s</span>
                      <span>
                        上次探测 {snap.lastCheckedAt ? formatRelativeTime(snap.lastCheckedAt) : '尚未'}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <button
                      disabled={Boolean(isBusy)}
                      onClick={() => void handleProbe(cfg.id, cfg.label)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-200 hover:bg-slate-800 disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3 w-3 ${busyId === `probe:${cfg.id}` ? 'animate-spin' : ''}`}
                      />
                      立即探测
                    </button>
                    {cfg.sshHost && (
                      <button
                        onClick={async () => {
                          await navigator.clipboard.writeText(`ssh ${cfg.sshHost}`);
                          onToast(`已复制 ssh ${cfg.sshHost}`);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-300 hover:text-white"
                      >
                        <Copy className="h-3 w-3" /> SSH
                      </button>
                    )}
                    {cfg.watchGpu && (
                      <button
                        title="当 GPU 利用率从 >=30% 连续掉至 <=5% 且显存显著下降时发送提醒"
                        disabled={Boolean(isBusy)}
                        onClick={() => void handleToggleGpuAlert(snap)}
                        className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 ${
                          cfg.alertOnGpuDrop
                            ? 'border-amber-500/40 bg-amber-500/15 text-amber-200'
                            : 'border-slate-800 bg-slate-900/60 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {cfg.alertOnGpuDrop ? (
                          <Bell className="h-3 w-3" />
                        ) : (
                          <BellOff className="h-3 w-3" />
                        )}
                        GPU 归零提醒
                      </button>
                    )}
                    <button
                      disabled={Boolean(isBusy)}
                      onClick={() => void handleToggleEnabled(snap)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-300 hover:text-white"
                    >
                      <Power className="h-3 w-3" /> {cfg.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      disabled={Boolean(isBusy)}
                      onClick={() => void handleDelete(snap)}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2 py-1.5 text-rose-300 hover:bg-rose-500/20"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>

                {snap.lastError && (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 font-mono text-[11px] text-rose-200">
                    连续失败 {snap.consecutiveFailures} 次：{snap.lastError}
                  </div>
                )}

                {/* System CPU / RAM / Sessions summary */}
                {(snap.cpuCores != null || snap.memTotalMb != null) && (
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                    <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-xs">
                      <div className="flex items-center justify-between text-slate-400">
                        <span className="inline-flex items-center gap-1">
                          <Cpu className="h-3.5 w-3.5 text-cyan-400" /> CPU / Load
                        </span>
                        <span className="font-mono text-slate-200">{snap.cpuCores ?? '—'} 核</span>
                      </div>
                      <div className="mt-1.5 font-mono text-sm font-semibold text-white">
                        {snap.load1m != null
                          ? `${snap.load1m} / ${snap.load5m ?? '—'} / ${snap.load15m ?? '—'}`
                          : '—'}
                      </div>
                    </div>

                    <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-xs">
                      <div className="flex items-center justify-between text-slate-400">
                        <span className="inline-flex items-center gap-1">
                          <HardDrive className="h-3.5 w-3.5 text-indigo-400" /> 内存
                        </span>
                        <span className="font-mono text-slate-200">
                          {snap.memUsagePercent != null ? `${snap.memUsagePercent}%` : '—'}
                        </span>
                      </div>
                      <div className="mt-1.5 font-mono text-xs text-slate-300">
                        {fmtMemGib(snap.memUsedMb)} / {fmtMemGib(snap.memTotalMb)}
                      </div>
                      {snap.memUsagePercent != null && (
                        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                          <div
                            className="h-full rounded-full bg-indigo-400"
                            style={{ width: `${Math.min(100, snap.memUsagePercent)}%` }}
                          />
                        </div>
                      )}
                    </div>

                    <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-xs">
                      <div className="text-slate-400">近 36h 会话</div>
                      <div className="mt-1.5 flex items-baseline gap-3 font-mono">
                        <span className="text-lg font-bold text-white">{snap.sessionsTotal}</span>
                        <span className="text-[11px] text-cyan-300">
                          {snap.runningSessions} 在跑
                        </span>
                        {snap.waitingSessions > 0 && (
                          <span className="text-[11px] text-amber-300">
                            {snap.waitingSessions} 等拍板
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {/* GPU strip */}
                {snap.gpus.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                      GPU ({snap.gpus.length})
                    </div>
                    <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                      {snap.gpus.map((g) => {
                        const memPct =
                          g.memTotalMb > 0 ? Math.round((g.memUsedMb / g.memTotalMb) * 100) : 0;
                        const utilPct = Math.round(g.utilPercent);
                        return (
                          <div
                            key={g.index}
                            className="rounded-lg border border-emerald-500/20 bg-slate-950/75 p-3 text-xs"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate font-mono font-semibold text-slate-100">
                                #{g.index} {g.name}
                              </span>
                              <span className="shrink-0 font-mono text-[11px] text-slate-400">
                                {g.tempC != null ? `${Math.round(g.tempC)}°C` : ''}
                              </span>
                            </div>
                            <div className="mt-2 grid grid-cols-2 gap-3 font-mono text-[11px]">
                              <div>
                                <div className="flex justify-between text-slate-400">
                                  <span>算力</span>
                                  <span
                                    className={
                                      utilPct >= 80
                                        ? 'text-emerald-300'
                                        : utilPct >= 20
                                          ? 'text-cyan-300'
                                          : 'text-slate-400'
                                    }
                                  >
                                    {utilPct}%
                                  </span>
                                </div>
                                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-slate-800">
                                  <div
                                    className={`h-full rounded-full ${
                                      utilPct >= 80 ? 'bg-emerald-400' : 'bg-cyan-400'
                                    }`}
                                    style={{ width: `${Math.min(100, utilPct)}%` }}
                                  />
                                </div>
                              </div>
                              <div>
                                <div className="flex justify-between text-slate-400">
                                  <span>显存</span>
                                  <span className="text-violet-300">
                                    {(g.memUsedMb / 1024).toFixed(1)}/{(g.memTotalMb / 1024).toFixed(0)}G
                                  </span>
                                </div>
                                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-slate-800">
                                  <div
                                    className="h-full rounded-full bg-violet-400"
                                    style={{ width: `${Math.min(100, memPct)}%` }}
                                  />
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Remote Runtimes */}
                {snap.runtimes.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] font-medium text-slate-500">远端运行态</span>
                    {snap.runtimes.map((rt) => {
                      const dot =
                        rt.health === 'down'
                          ? 'bg-rose-500'
                          : rt.health === 'degraded'
                            ? 'bg-amber-400'
                            : rt.activeSessions > 0
                              ? 'bg-cyan-400 animate-pulse'
                              : rt.health === 'healthy'
                                ? 'bg-emerald-400'
                                : 'bg-slate-500';
                      return (
                        <div
                          key={rt.id}
                          title={rt.summary}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-1 text-[11px] text-slate-300"
                        >
                          <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
                          <span className="font-medium text-slate-100">{rt.name}</span>
                          {rt.version && (
                            <span className="font-mono text-[10px] text-slate-500">v{rt.version}</span>
                          )}
                          <span className="font-mono text-[10px] text-slate-400">
                            {rt.processCount}p
                          </span>
                          {rt.activeSessions > 0 && (
                            <span className="font-mono text-cyan-300">{rt.activeSessions}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* High-load / GPU compute processes */}
                {snap.computeProcesses.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                      活跃计算 / GPU 进程 ({snap.computeProcesses.length})
                    </div>
                    <div className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950/60">
                      <table className="w-full text-left font-mono text-[11px]">
                        <thead className="border-b border-slate-800 text-slate-500">
                          <tr>
                            <th className="px-3 py-1.5">PID</th>
                            <th className="px-3 py-1.5">GPU 显存</th>
                            <th className="px-3 py-1.5">CPU</th>
                            <th className="px-3 py-1.5">运行时长</th>
                            <th className="px-3 py-1.5">命令</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-800/60 text-slate-300">
                          {snap.computeProcesses.map((p) => (
                            <tr key={p.pid}>
                              <td className="px-3 py-1.5 text-slate-400">{p.pid}</td>
                              <td className="px-3 py-1.5 text-violet-300">
                                {p.gpuMemMb != null ? `${(p.gpuMemMb / 1024).toFixed(1)} GiB` : '—'}
                              </td>
                              <td className="px-3 py-1.5 text-cyan-300">{p.cpuPercent}%</td>
                              <td className="px-3 py-1.5 text-slate-400">{p.elapsed}</td>
                              <td className="max-w-md truncate px-3 py-1.5 text-slate-200">
                                {p.command}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
