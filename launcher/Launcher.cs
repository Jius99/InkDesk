using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Cache;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("拾墨")]
[assembly: AssemblyDescription("拾墨 · 本地写作台")]
[assembly: AssemblyProduct("拾墨")]
[assembly: AssemblyVersion("1.1.0.0")]

namespace InkDesk
{
    internal static class Launcher
    {
        internal const string Address = "http://127.0.0.1:43761/";
        private const string Instance = @"Local\InkDesk-v1-43761";

        [STAThread]
        private static void Main()
        {
            try
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                bool first;
                // A second launch tells the tray to open the existing service.
                using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, Instance + "-Show"))
                using (var gate = new Mutex(true, Instance, out first))
                {
                    if (!first)
                    {
                        show.Set();
                        return;
                    }
                    try
                    {
                        if (LocalService.IsReady())
                        {
                            // A server started separately must keep its own lifecycle.
                            OpenDesk();
                            return;
                        }
                        using (var service = new LocalService())
                        {
                            service.Start();
                            using (var tray = new TrayContext(service, show))
                            {
                                show.Reset();
                                OpenDesk();
                                Application.Run(tray);
                            }
                        }
                    }
                    finally { gate.ReleaseMutex(); }
                }
            }
            catch (Exception error) { Warn(error.Message); }
        }

        internal static void Warn(string message)
        {
            MessageBox.Show(message, "拾墨", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        private static void Open(string path)
        {
            try
            {
                using (Process launched = Process.Start(new ProcessStartInfo(path) { UseShellExecute = true })) { }
            }
            catch (Exception error)
            {
                Warn("无法自动打开，请手动访问\r\n" + path + "\r\n\r\n" + error.Message);
            }
        }

        internal static void OpenDesk() { Open(Address); }

        internal static void OpenData()
        {
            try
            {
                string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                if (String.IsNullOrEmpty(local)) throw new IOException("未找到当前用户的本地应用数据目录。");
                string folder = Path.Combine(local, "InkDesk", "data");
                Directory.CreateDirectory(folder);
                Open(folder);
            }
            catch (Exception error) { Warn(error.Message); }
        }
    }

    internal sealed class LocalService : IDisposable
    {
        private readonly string root = AppDomain.CurrentDomain.BaseDirectory;
        private Process child;
        private string token;
        private readonly StringBuilder errors = new StringBuilder();

        private static HttpWebRequest Request(string path)
        {
            var request = (HttpWebRequest)WebRequest.Create(Launcher.Address + path);
            request.Proxy = null;
            request.AllowAutoRedirect = false;
            request.KeepAlive = false;
            request.Timeout = 700;
            request.ReadWriteTimeout = 700;
            request.CachePolicy = new RequestCachePolicy(RequestCacheLevel.NoCacheNoStore);
            return request;
        }

        internal static bool IsReady()
        {
            try
            {
                var request = Request("api/ping");
                using (var response = (HttpWebResponse)request.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                {
                    if (response.StatusCode != HttpStatusCode.OK) return false;
                    var buffer = new char[4096];
                    int count = reader.ReadBlock(buffer, 0, buffer.Length);
                    return new string(buffer, 0, count).Contains("inkdesk-v1");
                }
            }
            catch (WebException error)
            {
                if (error.Response != null) error.Response.Close();
                return false;
            }
            catch (IOException) { return false; }
        }

        private string LocateNode()
        {
            string local = Path.Combine(root, "runtime", "node.exe");
            if (File.Exists(local)) return local;
            string path = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string entry in path.Split(Path.PathSeparator))
            {
                string folder = entry.Trim().Trim('"');
                try
                {
                    if (!Path.IsPathRooted(folder)) continue;
                    string file = Path.Combine(folder, "node.exe");
                    if (File.Exists(file)) return file;
                }
                catch (ArgumentException) { }
            }
            throw new FileNotFoundException("未找到 Node.js。请检查拾墨目录中的 runtime\\node.exe 是否完整，或使用已加入 PATH 的 Node.js。");
        }

        internal void Start()
        {
            if (!File.Exists(Path.Combine(root, "server.js")))
                throw new FileNotFoundException("未找到 server.js。请将拾墨完整解压到同一文件夹后再打开。");
            var bytes = new byte[32];
            using (var rng = new RNGCryptoServiceProvider()) rng.GetBytes(bytes);
            token = Convert.ToBase64String(bytes);
            var start = new ProcessStartInfo(LocateNode(), "server.js");
            start.WorkingDirectory = root;
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.RedirectStandardError = true;
            start.StandardErrorEncoding = Encoding.UTF8;
            start.EnvironmentVariables["INKDESK_SHUTDOWN"] = token;
            var process = new Process { StartInfo = start };
            process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e)
            {
                if (e.Data == null) return;
                lock (errors)
                {
                    if (errors.Length < 1100)
                        errors.AppendLine(e.Data.Substring(0, Math.Min(e.Data.Length, 1100 - errors.Length)));
                }
            };
            try { process.Start(); }
            catch { process.Dispose(); throw; }
            child = process;
            child.BeginErrorReadLine();
            var timer = Stopwatch.StartNew();
            while (timer.ElapsedMilliseconds < 20000)
            {
                if (child.HasExited) throw new InvalidOperationException(ExitMessage());
                if (IsReady() && !child.HasExited) return;
                child.WaitForExit(120);
            }
            throw new TimeoutException("拾墨未能在 20 秒内启动。请检查本机端口 43761 是否已被占用。");
        }

        internal bool HasExited { get { return child.HasExited; } }
        internal int ExitCode { get { return child.ExitCode; } }

        internal string ExitMessage()
        {
            lock (errors)
            {
                string details = errors.ToString().Trim().Replace(token, "****");
                if (details.Contains("EADDRINUSE")) return "本机端口 43761 已被其他程序占用，拾墨无法启动。";
                return "拾墨服务已停止，退出码为 " + ExitCode + "。\r\n\r\n" + details;
            }
        }

        private void Shutdown()
        {
            if (child.HasExited) return;
            if (IsReady() && !child.HasExited)
            {
                var request = Request("api/shutdown");
                request.Method = "POST";
                request.ContentLength = 0;
                request.Headers["X-Shutdown-Token"] = token;
                request.Timeout = 1800;
                try { using (var response = request.GetResponse()) { } }
                catch (WebException error)
                {
                    if (error.Response != null) error.Response.Close();
                }
            }
            // Never look up or terminate a process by port, name or an external PID.
            if (!child.WaitForExit(5000) && !child.HasExited)
            {
                try { child.Kill(); }
                catch (InvalidOperationException) { if (!child.HasExited) throw; }
                child.WaitForExit(2000);
            }
        }

        public void Dispose()
        {
            if (child == null) return;
            try { Shutdown(); }
            finally { child.Dispose(); child = null; }
        }
    }

    internal sealed class TrayContext : ApplicationContext
    {
        private readonly NotifyIcon tray = new NotifyIcon();
        private readonly ContextMenuStrip menu = new ContextMenuStrip();
        private readonly Icon icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        private readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();

        internal TrayContext(LocalService service, EventWaitHandle show)
        {
            menu.Items.Add("打开写作台", null, delegate { Launcher.OpenDesk(); });
            menu.Items.Add("打开数据目录", null, delegate { Launcher.OpenData(); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出拾墨", null, delegate { ExitThread(); });
            tray.Text = "拾墨 · 双击打开写作台";
            tray.Icon = icon;
            tray.ContextMenuStrip = menu;
            tray.MouseDoubleClick += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left) Launcher.OpenDesk();
            };
            tray.Visible = true;
            timer.Interval = 350;
            timer.Tick += delegate
            {
                if (service.HasExited)
                {
                    timer.Stop();
                    if (service.ExitCode != 0) Launcher.Warn(service.ExitMessage());
                    ExitThread();
                }
                else if (show.WaitOne(0)) Launcher.OpenDesk();
            };
            timer.Start();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                timer.Dispose();
                tray.Visible = false;
                tray.Dispose();
                menu.Dispose();
                icon.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
