using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace AgentHubNotch
{
    public class HubClient : IDisposable
    {
        private readonly string _baseUrl;
        private readonly HttpClient _http;
        private readonly HttpClient _sseHttp;
        private readonly JavaScriptSerializer _json;
        private CancellationTokenSource _cts;
        private readonly string _settingsPath;

        public string BaseUrl { get { return _baseUrl; } }
        public ActionInboxSnapshot LatestSnapshot { get; private set; }
        public DailyDigestReport LatestDigest { get; private set; }
        public bool ServerOnline { get; private set; }
        public string LastError { get; private set; }
        public bool IncludeAcked { get; set; }

        public event Action<ActionInboxSnapshot, bool> SnapshotUpdated;
        public event Action<DailyDigestReport> DigestUpdated;
        public event Action<string> ToastRequested;

        public HubClient(int port)
        {
            _baseUrl = string.Format("http://127.0.0.1:{0}", port);
            _http = new HttpClient();
            _http.Timeout = TimeSpan.FromSeconds(5);
            _sseHttp = new HttpClient();
            _sseHttp.Timeout = Timeout.InfiniteTimeSpan;
            _json = new JavaScriptSerializer();
            _json.MaxJsonLength = 8 * 1024 * 1024;
            string dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".agenthub-pro");
            _settingsPath = Path.Combine(dataDir, "win-notch.json");
        }

        public NotchSettings LoadSettings()
        {
            try
            {
                if (File.Exists(_settingsPath))
                {
                    string raw = File.ReadAllText(_settingsPath, Encoding.UTF8);
                    NotchSettings s = _json.Deserialize<NotchSettings>(raw);
                    if (s != null) return s;
                }
            }
            catch { }
            return new NotchSettings();
        }

        public void SaveSettings(NotchSettings settings)
        {
            try
            {
                string dir = Path.GetDirectoryName(_settingsPath);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
                {
                    Directory.CreateDirectory(dir);
                }
                File.WriteAllText(_settingsPath, _json.Serialize(settings), Encoding.UTF8);
            }
            catch { }
        }

        public void Start()
        {
            Stop();
            _cts = new CancellationTokenSource();
            CancellationToken token = _cts.Token;
            Task.Run(delegate { return PollLoopAsync(token); });
            Task.Run(delegate { return SseLoopAsync(token); });
        }

        public void Stop()
        {
            if (_cts != null)
            {
                try { _cts.Cancel(); } catch { }
                _cts.Dispose();
                _cts = null;
            }
        }

        private async Task PollLoopAsync(CancellationToken token)
        {
            await RefreshInboxAsync(true);
            while (!token.IsCancellationRequested)
            {
                try
                {
                    await Task.Delay(8000, token);
                }
                catch (TaskCanceledException)
                {
                    break;
                }
                await RefreshInboxAsync(false);
            }
        }

        private async Task SseLoopAsync(CancellationToken token)
        {
            HashSet<string> relevant = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            {
                "watchdog_sweep",
                "inbox_updated",
                "heal_action",
                "task_updated",
                "task_run_update",
                "notification",
                "settings_updated",
                "runtimes_updated"
            };

            while (!token.IsCancellationRequested)
            {
                try
                {
                    using (HttpRequestMessage req = new HttpRequestMessage(HttpMethod.Get, _baseUrl + "/api/events"))
                    {
                        req.Headers.Add("Accept", "text/event-stream");
                        using (HttpResponseMessage resp = await _sseHttp.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, token))
                        {
                            if (resp.IsSuccessStatusCode)
                            {
                                using (Stream stream = await resp.Content.ReadAsStreamAsync())
                                using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                                {
                                    string lastEvent = "";
                                    while (!token.IsCancellationRequested && !reader.EndOfStream)
                                    {
                                        string line = await reader.ReadLineAsync();
                                        if (line == null) break;
                                        if (line.StartsWith("event:"))
                                        {
                                            lastEvent = line.Substring(6).Trim();
                                        }
                                        else if (line.StartsWith("data:"))
                                        {
                                            if (relevant.Contains(lastEvent))
                                            {
                                                await RefreshInboxAsync(false);
                                            }
                                            lastEvent = "";
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                catch { }

                try
                {
                    await Task.Delay(4000, token);
                }
                catch (TaskCanceledException)
                {
                    break;
                }
            }
        }

        public async Task RefreshInboxAsync(bool fresh)
        {
            try
            {
                List<string> q = new List<string>();
                if (IncludeAcked) q.Add("includeAcked=true");
                if (fresh) q.Add("fresh=1");
                string url = _baseUrl + "/api/inbox" + (q.Count > 0 ? "?" + string.Join("&", q.ToArray()) : "");
                HttpResponseMessage resp = await _http.GetAsync(url);
                if (!resp.IsSuccessStatusCode)
                {
                    MarkOffline("HTTP " + ((int)resp.StatusCode));
                    return;
                }
                string body = await resp.Content.ReadAsStringAsync();
                ActionInboxSnapshot snap = _json.Deserialize<ActionInboxSnapshot>(body);
                if (snap == null)
                {
                    MarkOffline("响应解析失败");
                    return;
                }
                if (snap.items == null) snap.items = new List<InboxActionItem>();
                if (snap.runtimes == null) snap.runtimes = new List<InboxRuntimePill>();
                if (snap.hosts == null) snap.hosts = new List<InboxHostPill>();
                if (snap.kpis == null) snap.kpis = new InboxKpis();

                LatestSnapshot = snap;
                ServerOnline = true;
                LastError = null;
                FireSnapshot(snap, true);
            }
            catch
            {
                MarkOffline("本地服务 :4310 未响应");
            }
        }

        public async Task RefreshDigestAsync()
        {
            try
            {
                HttpResponseMessage resp = await _http.GetAsync(_baseUrl + "/api/digest");
                if (!resp.IsSuccessStatusCode) return;
                string body = await resp.Content.ReadAsStringAsync();
                DailyDigestReport report = _json.Deserialize<DailyDigestReport>(body);
                if (report != null)
                {
                    LatestDigest = report;
                    Action<DailyDigestReport> handler = DigestUpdated;
                    if (handler != null) handler(report);
                }
            }
            catch { }
        }

        public async Task RunSweepAsync()
        {
            try
            {
                await PostJsonAsync("/api/watchdog/run", null, "POST");
                await RefreshInboxAsync(true);
                FireToast("巡检完成");
            }
            catch
            {
                FireToast("巡检失败，请确认服务在线");
            }
        }

        public async Task AckItemAsync(string id, string action)
        {
            try
            {
                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["id"] = id;
                payload["action"] = action;
                await PostJsonAsync("/api/inbox/ack", payload, "POST");
                await RefreshInboxAsync(false);
                FireToast(action == "ack" ? "已标记验收" : "已忽略该事项");
            }
            catch
            {
                FireToast("操作失败");
            }
        }

        public async Task UnackItemAsync(string id)
        {
            try
            {
                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["id"] = id;
                await PostJsonAsync("/api/inbox/unack", payload, "POST");
                await RefreshInboxAsync(false);
                FireToast("已恢复到收件箱");
            }
            catch
            {
                FireToast("恢复失败");
            }
        }

        public async Task AckAllDeliveredAsync()
        {
            try
            {
                await PostJsonAsync("/api/inbox/ack-delivered", null, "POST");
                await RefreshInboxAsync(false);
                FireToast("已批量验收完工会话");
            }
            catch
            {
                FireToast("批量验收失败");
            }
        }

        public async Task ToggleKillSwitchAsync()
        {
            bool next = LatestSnapshot == null ? true : !LatestSnapshot.killSwitch;
            try
            {
                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["killSwitch"] = next;
                await PostJsonAsync("/api/settings", payload, "PATCH");
                await RefreshInboxAsync(false);
                FireToast(next ? "已开启全局急停开关" : "已恢复自动巡检");
            }
            catch
            {
                FireToast("切换急停开关失败");
            }
        }

        public async Task OpenLocalTargetAsync(string kind, string workspacePath, string appName)
        {
            try
            {
                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["kind"] = kind;
                if (!string.IsNullOrEmpty(workspacePath)) payload["workspacePath"] = workspacePath;
                if (!string.IsNullOrEmpty(appName)) payload["appName"] = appName;
                await PostJsonAsync("/api/inbox/open", payload, "POST");
                FireToast(kind == "terminal" ? "已在终端打开目录" : (kind == "dir" ? "已打开文件夹" : "已拉起应用"));
            }
            catch
            {
                FireToast("打开目标失败");
            }
        }

        public void OpenDashboardInBrowser()
        {
            try
            {
                Process.Start(new ProcessStartInfo(_baseUrl) { UseShellExecute = true });
            }
            catch
            {
                FireToast("无法打开默认浏览器");
            }
        }

        public void RestartBackendServer()
        {
            try
            {
                string exeDir = AppDomain.CurrentDomain.BaseDirectory;
                // Expected layout: <repo>\packages\win-notch\dist\AgentHubNotch.exe
                string repoRoot = Path.GetFullPath(Path.Combine(exeDir, "..", "..", ".."));
                string scriptPath = Path.Combine(repoRoot, "scripts", "agenthub-win.ps1");
                if (!File.Exists(scriptPath))
                {
                    string envRepo = Environment.GetEnvironmentVariable("AGENTHUB_REPO_DIR");
                    if (!string.IsNullOrEmpty(envRepo))
                    {
                        scriptPath = Path.Combine(envRepo.Trim(), "scripts", "agenthub-win.ps1");
                    }
                }
                if (!File.Exists(scriptPath))
                {
                    FireToast("未找到 agenthub-win.ps1");
                    return;
                }
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = "powershell.exe";
                psi.Arguments = string.Format("-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \"{0}\" restart", scriptPath);
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                Process.Start(psi);
                FireToast("正在重启本地 AgentHub 服务...");
                Task.Run(async delegate
                {
                    await Task.Delay(2500);
                    await RefreshInboxAsync(true);
                });
            }
            catch
            {
                FireToast("触发重启失败");
            }
        }

        private async Task PostJsonAsync(string path, object payload, string method)
        {
            HttpRequestMessage req = new HttpRequestMessage(new HttpMethod(method), _baseUrl + path);
            if (payload != null)
            {
                string json = _json.Serialize(payload);
                req.Content = new StringContent(json, Encoding.UTF8, "application/json");
            }
            HttpResponseMessage resp = await _http.SendAsync(req);
            resp.EnsureSuccessStatusCode();
        }

        private void MarkOffline(string reason)
        {
            ServerOnline = false;
            LastError = reason;
            FireSnapshot(null, false);
        }

        private void FireSnapshot(ActionInboxSnapshot snap, bool online)
        {
            Action<ActionInboxSnapshot, bool> handler = SnapshotUpdated;
            if (handler != null) handler(snap, online);
        }

        private void FireToast(string msg)
        {
            Action<string> handler = ToastRequested;
            if (handler != null) handler(msg);
        }

        public void Dispose()
        {
            Stop();
            _http.Dispose();
            _sseHttp.Dispose();
        }
    }
}
