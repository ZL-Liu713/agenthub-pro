using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows;

namespace AgentHubNotch
{
    public static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        private static Mutex _singleInstanceMutex;

        [STAThread]
        public static void Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch { }

            bool createdNew;
            _singleInstanceMutex = new Mutex(true, @"Local\AgentHubPro_WinNotch_Singleton", out createdNew);
            if (!createdNew)
            {
                return;
            }

            try
            {
                int port = 4310;
                string envPort = Environment.GetEnvironmentVariable("AGENTHUB_PORT");
                int parsed;
                if (!string.IsNullOrEmpty(envPort) && int.TryParse(envPort, out parsed) && parsed > 0)
                {
                    port = parsed;
                }

                Application app = new Application();
                app.ShutdownMode = ShutdownMode.OnExplicitShutdown;

                HubClient client = new HubClient(port);
                NotchWindow win = new NotchWindow(client);
                app.Exit += delegate
                {
                    win.Cleanup();
                    client.Dispose();
                };

                win.Show();
                client.Start();
                app.Run();
            }
            catch (Exception ex)
            {
                try
                {
                    string logDir = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                        ".agenthub-pro",
                        "logs"
                    );
                    Directory.CreateDirectory(logDir);
                    File.AppendAllText(
                        Path.Combine(logDir, "win-notch.err.log"),
                        string.Format("[{0:O}] FATAL: {1}{2}", DateTime.Now, ex, Environment.NewLine)
                    );
                }
                catch { }
            }
            finally
            {
                if (_singleInstanceMutex != null)
                {
                    try { _singleInstanceMutex.ReleaseMutex(); } catch { }
                    _singleInstanceMutex.Dispose();
                }
            }
        }
    }
}
