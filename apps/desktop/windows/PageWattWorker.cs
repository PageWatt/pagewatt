// PageWatt desktop worker for Windows: a tray icon that runs the PageWatt worker page in the computer's own
// Microsoft Edge (headless, its own profile), with no window and no install.
//
// It serves http://127.0.0.1:47213/ as a same-origin proxy of https://overnight.pagewatt.com (the worker page
// and its scripts, unchanged), plus /__pw/* endpoints the page uses: info, conditions (keyboard/mouse idle
// time, battery, full-screen apps, the tray's pause and sign-in commands), state (for the tray), open (the
// member's browser, dashboard URLs only). Everything else is set on the dashboard (Computers page).
//
// Build: node apps/desktop/build.mjs (uses the C# compiler that ships with Windows, .NET Framework 4.x).
// C# 5 on purpose: no newer compiler needed.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyTitle("PageWatt worker")]
[assembly: System.Reflection.AssemblyProduct("PageWatt")]
[assembly: System.Reflection.AssemblyDescription("Runs PageWatt AI tasks in the background, within limits set on the dashboard")]
[assembly: System.Reflection.AssemblyCompany("PageWatt")]
[assembly: System.Reflection.AssemblyCopyright("Copyright 2026 PageWatt. Apache License 2.0.")]
[assembly: System.Reflection.AssemblyVersion("0.1.2.0")]
[assembly: System.Reflection.AssemblyFileVersion("0.1.2.0")]
[assembly: System.Reflection.AssemblyInformationalVersion("0.1.2")]

namespace PageWatt
{
    static class Program
    {
        public const string Version = "0.1.2";
        public const int Port = 47213;
        public const string Origin = "https://overnight.pagewatt.com";
        public const string Dashboard = "https://dashboard.pagewatt.com/";
        /// <summary>Set when installed from the Microsoft Store (an MSIX package), null for the plain .exe.</summary>
        public static readonly string Package = Native.PackageFamily();
        // A Store app keeps its files in its package's folder, which Windows deletes when it is uninstalled.
        public static readonly string DataDir = Package == null
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PageWatt", "Worker")
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Packages", Package, "LocalState", "Worker");

        [STAThread]
        static void Main()
        {
            bool first;
            using (var mutex = new Mutex(true, "Local\\PageWattWorker", out first))
            {
                if (!first) { MessageBox.Show("The PageWatt worker is already running: see its icon next to the clock.", "PageWatt"); return; }
                Directory.CreateDirectory(DataDir);
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072; // TLS 1.2
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                var app = new Tray();
                Application.Run(app);
            }
        }

        public static void Log(string line)
        {
            try
            {
                var f = Path.Combine(DataDir, "worker.log");
                if (File.Exists(f) && new FileInfo(f).Length > 1000000) File.Delete(f);
                File.AppendAllText(f, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + line + Environment.NewLine);
            }
            catch { }
        }
    }

    /// <summary>What the page reported last, and the tray's commands for it.</summary>
    static class Shared
    {
        public static readonly object Lock = new object();
        public static string State = "starting", Title = "Starting…", Detail = "", Org = null;
        public static long PausedUntil = 0; // ms since epoch, set from the tray
        public static string Command = null; // "signin" or "signout", read once by the page
    }

    class Tray : ApplicationContext
    {
        readonly NotifyIcon icon = new NotifyIcon();
        readonly ToolStripMenuItem title = new ToolStripMenuItem { Enabled = false };
        readonly ToolStripMenuItem detail = new ToolStripMenuItem { Enabled = false };
        readonly ToolStripMenuItem pause = new ToolStripMenuItem("Pause for 1 hour");
        readonly ToolStripMenuItem startup = new ToolStripMenuItem("Start with Windows");
        readonly ToolStripMenuItem sign = new ToolStripMenuItem("Sign out");
        readonly System.Windows.Forms.Timer refresh = new System.Windows.Forms.Timer { Interval = 2000 };
        readonly Browser browser = new Browser();
        string lastTitle = "";

        public Tray()
        {
            icon.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            icon.Text = "PageWatt worker";
            var menu = new ContextMenuStrip();
            menu.Items.Add(title);
            menu.Items.Add(detail);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Open the dashboard", null, delegate { Open(Program.Dashboard + "computers"); });
            menu.Items.Add(pause);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(startup);
            menu.Items.Add(sign);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("What is this?", null, delegate { Open("https://pagewatt.com/download/"); });
            menu.Items.Add("Quit", null, delegate { Quit(); });
            icon.ContextMenuStrip = menu;
            icon.DoubleClick += delegate { Open(Program.Dashboard + "computers"); };
            pause.Click += delegate
            {
                lock (Shared.Lock) Shared.PausedUntil = Shared.PausedUntil > Now() ? 0 : Now() + 3600000;
                Render();
            };
            if (Program.Package != null)
            {
                // Windows manages the startup of Store apps: the menu opens its settings page.
                startup.Text = "Start with Windows (settings)…";
                startup.Click += delegate { Open("ms-settings:startupapps"); };
            }
            else
            {
                startup.Checked = Autostart.Enabled;
                startup.Click += delegate { Autostart.Set(!Autostart.Enabled); startup.Checked = Autostart.Enabled; };
            }
            sign.Click += delegate
            {
                lock (Shared.Lock) Shared.Command = Shared.State == "signed-out" ? "signin" : "signout";
            };
            icon.Visible = true;
            new Server().Start();
            browser.Start();
            refresh.Tick += delegate { Render(); };
            refresh.Start();
            Render();
            icon.ShowBalloonTip(5000, "PageWatt worker is running", "It works in the background, within the limits you set on the dashboard. Right-click this icon for the menu.", ToolTipIcon.Info);
        }

        static long Now() { return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds; }

        void Render()
        {
            string t, d, s;
            long paused;
            lock (Shared.Lock) { t = Shared.Title; d = Shared.Detail; s = Shared.State; paused = Shared.PausedUntil; }
            if (paused > Now()) { t = "Paused from this menu"; d = "Until " + DateTime.Now.AddMilliseconds(paused - Now()).ToShortTimeString(); }
            title.Text = Trim(t, 80);
            detail.Text = Trim(d, 80);
            detail.Visible = d.Length > 0;
            pause.Text = paused > Now() ? "Resume now" : "Pause for 1 hour";
            sign.Text = s == "signed-out" ? "Sign in…" : "Sign out";
            icon.Text = Trim("PageWatt: " + t, 63);
            if (s == "signin" && t != lastTitle) icon.ShowBalloonTip(8000, "Connect this computer", "Approve it in the browser page that opened. If none did, choose \"Sign in\" in this icon's menu.", ToolTipIcon.Info);
            lastTitle = t;
        }

        static string Trim(string s, int n) { return s.Length <= n ? s : s.Substring(0, n - 1) + "…"; }

        public static void Open(string url)
        {
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch (Exception e) { Program.Log("open: " + e.Message); }
        }

        void Quit()
        {
            refresh.Stop();
            browser.Stop();
            icon.Visible = false;
            ExitThread();
        }
    }

    /// <summary>The headless Edge (or Chrome) that runs the worker page. Restarted if it exits; killed with us.</summary>
    class Browser
    {
        Process proc;
        volatile bool stopping;
        readonly IntPtr job = Native.KillOnCloseJob();

        public void Start() { new Thread(Run) { IsBackground = true }.Start(); }

        void Run()
        {
            int wait = 5;
            while (!stopping)
            {
                var exe = Find();
                if (exe == null)
                {
                    lock (Shared.Lock) { Shared.State = "error"; Shared.Title = "Microsoft Edge not found"; Shared.Detail = "Install Edge or Chrome, then restart."; }
                    Thread.Sleep(60000);
                    continue;
                }
                var profile = Path.Combine(Program.DataDir, "profile");
                var args = "--headless=new --user-data-dir=\"" + profile + "\" --no-first-run --no-default-browser-check --disable-extensions --disable-sync " +
                           "--mute-audio --disable-background-networking --disable-component-update --disable-features=CalculateNativeWinOcclusion " +
                           "http://127.0.0.1:" + Program.Port + "/desktop/";
                try
                {
                    var started = DateTime.Now;
                    proc = Process.Start(new ProcessStartInfo(exe, args) { UseShellExecute = false, CreateNoWindow = true });
                    Native.Assign(job, proc);
                    Program.Log("browser started: " + exe);
                    proc.WaitForExit();
                    Program.Log("browser exited: " + proc.ExitCode);
                    wait = (DateTime.Now - started).TotalMinutes > 5 ? 5 : Math.Min(wait * 2, 300);
                }
                catch (Exception e) { Program.Log("browser: " + e.Message); }
                if (!stopping) Thread.Sleep(wait * 1000);
            }
        }

        public void Stop()
        {
            stopping = true;
            try { if (proc != null && !proc.HasExited) proc.Kill(); } catch { }
            Native.CloseJob(job); // ends Edge's child processes too
        }

        static string Find()
        {
            foreach (var name in new[] { "msedge.exe", "chrome.exe" })
            {
                foreach (var root in new[] { Registry.CurrentUser, Registry.LocalMachine })
                {
                    using (var k = root.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\" + name))
                    {
                        var p = k == null ? null : k.GetValue(null) as string;
                        if (!string.IsNullOrEmpty(p) && File.Exists(p.Trim('"'))) return p.Trim('"');
                    }
                }
            }
            foreach (var p in new[] {
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86) + @"\Microsoft\Edge\Application\msedge.exe",
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles) + @"\Microsoft\Edge\Application\msedge.exe" })
                if (File.Exists(p)) return p;
            return null;
        }
    }

    /// <summary>127.0.0.1 only: the worker page (proxied, unchanged) and the /__pw endpoints.</summary>
    class Server
    {
        readonly JavaScriptSerializer json = new JavaScriptSerializer();

        public void Start()
        {
            var listener = new TcpListener(IPAddress.Loopback, Program.Port);
            try { listener.Start(); }
            catch (Exception e)
            {
                Program.Log("port: " + e.Message);
                lock (Shared.Lock) { Shared.State = "error"; Shared.Title = "Port " + Program.Port + " is in use"; Shared.Detail = "Another program uses it; close it and restart."; }
                return;
            }
            new Thread(delegate ()
            {
                while (true)
                {
                    TcpClient c;
                    try { c = listener.AcceptTcpClient(); } catch { return; }
                    ThreadPool.QueueUserWorkItem(delegate { Handle(c); });
                }
            }) { IsBackground = true }.Start();
        }

        void Handle(TcpClient client)
        {
            using (client)
            {
                try
                {
                    client.ReceiveTimeout = 30000;
                    var stream = client.GetStream();
                    string method, path; Dictionary<string, string> headers; byte[] body;
                    if (!Read(stream, out method, out path, out headers, out body)) return;
                    // Only this origin: blocks other local pages and DNS rebinding.
                    string host;
                    if (!headers.TryGetValue("host", out host) || host != "127.0.0.1:" + Program.Port) { Send(stream, 403, "text/plain", Encoding.UTF8.GetBytes("forbidden"), null); return; }
                    if (path.StartsWith("/__pw/")) { Local(stream, method, path, headers, body); return; }
                    if (method != "GET" && method != "HEAD") { Send(stream, 405, "text/plain", Encoding.UTF8.GetBytes("GET only"), null); return; }
                    Proxy(stream, method, path);
                }
                catch (Exception e) { Program.Log("request: " + e.Message); }
            }
        }

        void Local(NetworkStream s, string method, string path, Dictionary<string, string> headers, byte[] body)
        {
            // Writes only from the page itself (a cross-site form can't set this content type without a preflight we don't answer).
            string ct;
            if (method == "POST" && (!headers.TryGetValue("content-type", out ct) || !ct.StartsWith("application/json"))) { Send(s, 415, "text/plain", Encoding.UTF8.GetBytes("json only"), null); return; }
            object reply = null;
            switch (path)
            {
                case "/__pw/info":
                    reply = new Dictionary<string, object> { { "version", Program.Version }, { "host", Environment.MachineName }, { "os", Native.WindowsName() } };
                    break;
                case "/__pw/conditions":
                    lock (Shared.Lock)
                    {
                        reply = new Dictionary<string, object> {
                            { "idleSeconds", Native.IdleSeconds() }, { "onBattery", SystemInformation.PowerStatus.PowerLineStatus == PowerLineStatus.Offline },
                            { "fullscreen", Native.FullScreenBusy() }, { "pausedUntil", Shared.PausedUntil }, { "command", Shared.Command } };
                        Shared.Command = null;
                    }
                    break;
                case "/__pw/state":
                    if (method != "POST") break;
                    var st = json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(body));
                    lock (Shared.Lock)
                    {
                        Shared.State = Str(st, "state", "waiting"); Shared.Title = Str(st, "title", ""); Shared.Detail = Str(st, "detail", ""); Shared.Org = Str(st, "org", null);
                    }
                    reply = new Dictionary<string, object> { { "ok", true } };
                    break;
                case "/__pw/open":
                    if (method != "POST") break;
                    var o = json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(body));
                    var url = Str(o, "url", "");
                    if (!url.StartsWith(Program.Dashboard)) { Send(s, 400, "text/plain", Encoding.UTF8.GetBytes("dashboard URLs only"), null); return; }
                    Tray.Open(url);
                    reply = new Dictionary<string, object> { { "ok", true } };
                    break;
            }
            if (reply == null) { Send(s, 404, "text/plain", Encoding.UTF8.GetBytes("not found"), null); return; }
            Send(s, 200, "application/json", Encoding.UTF8.GetBytes(json.Serialize(reply)), "no-store");
        }

        static string Str(Dictionary<string, object> d, string k, string dflt)
        {
            object v;
            return d != null && d.TryGetValue(k, out v) && v is string ? (string)v : dflt;
        }

        static void Proxy(NetworkStream s, string method, string path)
        {
            var req = (HttpWebRequest)WebRequest.Create(Program.Origin + path);
            req.Method = method;
            req.UserAgent = "PageWattWorker/" + Program.Version;
            req.AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate;
            req.Timeout = 60000;
            HttpWebResponse res;
            try { res = (HttpWebResponse)req.GetResponse(); }
            catch (WebException e)
            {
                res = e.Response as HttpWebResponse;
                if (res == null) { Send(s, 502, "text/plain", Encoding.UTF8.GetBytes("PageWatt is unreachable"), null); return; }
            }
            using (res)
            using (var ms = new MemoryStream())
            {
                if (method == "GET") res.GetResponseStream().CopyTo(ms);
                Send(s, (int)res.StatusCode, res.ContentType ?? "application/octet-stream", ms.ToArray(), res.Headers["Cache-Control"]);
            }
        }

        static bool Read(NetworkStream s, out string method, out string path, out Dictionary<string, string> headers, out byte[] body)
        {
            method = path = null; headers = new Dictionary<string, string>(); body = new byte[0];
            var head = new List<byte>();
            int b;
            while ((b = s.ReadByte()) != -1)
            {
                head.Add((byte)b);
                int n = head.Count;
                if (n >= 4 && head[n - 4] == 13 && head[n - 3] == 10 && head[n - 2] == 13 && head[n - 1] == 10) break;
                if (n > 32768) return false;
            }
            var lines = Encoding.ASCII.GetString(head.ToArray()).Split(new[] { "\r\n" }, StringSplitOptions.None);
            var first = lines[0].Split(' ');
            if (first.Length < 3) return false;
            method = first[0]; path = first[1];
            for (int i = 1; i < lines.Length; i++)
            {
                int c = lines[i].IndexOf(':');
                if (c > 0) headers[lines[i].Substring(0, c).Trim().ToLowerInvariant()] = lines[i].Substring(c + 1).Trim();
            }
            string len;
            if (headers.TryGetValue("content-length", out len))
            {
                int n = Math.Min(int.Parse(len), 65536), got = 0;
                body = new byte[n];
                while (got < n) { int r = s.Read(body, got, n - got); if (r <= 0) break; got += r; }
            }
            return true;
        }

        static void Send(NetworkStream s, int status, string type, byte[] body, string cache)
        {
            var h = new StringBuilder();
            h.Append("HTTP/1.1 ").Append(status).Append(status == 200 ? " OK" : " Status").Append("\r\n");
            h.Append("Content-Type: ").Append(type).Append("\r\n");
            h.Append("Content-Length: ").Append(body.Length).Append("\r\n");
            if (cache != null) h.Append("Cache-Control: ").Append(cache).Append("\r\n");
            h.Append("X-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n");
            var hb = Encoding.ASCII.GetBytes(h.ToString());
            s.Write(hb, 0, hb.Length);
            s.Write(body, 0, body.Length);
        }
    }

    static class Autostart
    {
        const string Key = @"Software\Microsoft\Windows\CurrentVersion\Run";
        public static bool Enabled
        {
            get { using (var k = Registry.CurrentUser.OpenSubKey(Key)) return k != null && k.GetValue("PageWattWorker") != null; }
        }
        public static void Set(bool on)
        {
            using (var k = Registry.CurrentUser.CreateSubKey(Key))
            {
                if (on) k.SetValue("PageWattWorker", "\"" + Application.ExecutablePath + "\"");
                else k.DeleteValue("PageWattWorker", false);
            }
        }
    }

    static class Native
    {
        [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
        [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
        /// <summary>"Windows 11 (build 22631)": Environment.OSVersion says 6.2 to programs without a manifest.</summary>
        public static string WindowsName()
        {
            try
            {
                object b = Microsoft.Win32.Registry.GetValue(@"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion", "CurrentBuildNumber", null);
                int build;
                if (b != null && int.TryParse(b.ToString(), out build)) return (build >= 22000 ? "Windows 11" : "Windows 10") + " (build " + build + ")";
            }
            catch (Exception) { }
            return "Windows";
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern int GetCurrentPackageFamilyName(ref uint length, StringBuilder name);
        /// <summary>The MSIX package this program runs from, or null.</summary>
        public static string PackageFamily()
        {
            try
            {
                uint n = 256;
                var name = new StringBuilder((int)n);
                return GetCurrentPackageFamilyName(ref n, name) == 0 ? name.ToString() : null;
            }
            catch (EntryPointNotFoundException) { return null; } // Windows 7
        }

        [DllImport("shell32.dll")] static extern int SHQueryUserNotificationState(out int state);

        public static int IdleSeconds()
        {
            var i = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO)) };
            if (!GetLastInputInfo(ref i)) return 0;
            return (int)(((uint)Environment.TickCount - i.dwTime) / 1000);
        }

        /// <summary>A full-screen app, game (Direct3D) or presentation is running.</summary>
        public static bool FullScreenBusy()
        {
            int s;
            if (SHQueryUserNotificationState(out s) != 0) return false;
            return s == 2 || s == 3 || s == 4; // QUNS_BUSY, QUNS_RUNNING_D3D_FULL_SCREEN, QUNS_PRESENTATION_MODE
        }

        // A job object that kills Edge and its child processes when the launcher exits, even if it crashes.
        [StructLayout(LayoutKind.Sequential)]
        struct BASIC { public long a, b; public uint LimitFlags; public UIntPtr c, d; public uint e; public UIntPtr f; public uint g, h; }
        [StructLayout(LayoutKind.Sequential)]
        struct IO { public ulong a, b, c, d, e, f; }
        [StructLayout(LayoutKind.Sequential)]
        struct EXTENDED { public BASIC Basic; public IO Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr a, string name);
        [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int cls, ref EXTENDED info, uint len);
        [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

        public static IntPtr KillOnCloseJob()
        {
            var job = CreateJobObject(IntPtr.Zero, null);
            var info = new EXTENDED();
            info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(typeof(EXTENDED)));
            return job;
        }
        public static void Assign(IntPtr job, Process p) { try { AssignProcessToJobObject(job, p.Handle); } catch { } }
        public static void CloseJob(IntPtr job) { CloseHandle(job); }
    }
}
