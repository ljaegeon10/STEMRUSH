// STEMRUSH.exe: starts the game server in the background, opens the browser and sits in the
// notification area (tray) until you turn it off. Also the uninstaller (--uninstall).
//
//   STEMRUSH.exe            start (or, if already running, just open the game)
//   STEMRUSH.exe --lan      start so phones on the same Wi-Fi can join
//   STEMRUSH.exe --uninstall
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("STEMRUSH")]
[assembly: AssemblyProduct("STEMRUSH")]
[assembly: AssemblyDescription("STEMRUSH")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace Stemrush
{
    static class LauncherMain
    {
        [STAThread]
        static void Main(string[] args)
        {
            Util.DpiAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            string root = Path.GetDirectoryName(Application.ExecutablePath);
            bool lan = false, uninstall = false;
            foreach (string a in args)
            {
                if (a == "--lan") lan = true;
                if (a == "--uninstall") uninstall = true;
            }
            if (uninstall) { Uninstaller.Run(root); return; }
            if (!File.Exists(Util.PyExe(root)) || !File.Exists(Path.Combine(root, "app", "server.py")))
            {
                MessageBox.Show("설치가 끝나지 않았어요. 설치 파일(STEMRUSH-Setup.exe)을 다시 실행해 주세요.", "STEMRUSH", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            string home = Util.VenvHome(root);
            if (home != null && !File.Exists(Path.Combine(home, "python.exe")))
            {
                MessageBox.Show("STEMRUSH가 쓰던 이 PC의 파이썬이 지워졌거나 옮겨졌어요.\n설치 파일(STEMRUSH-Setup.exe)을 다시 실행하면 고쳐져요. 받은 곡은 그대로 남아요.",
                    "STEMRUSH", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            bool first;
            using (var m = new Mutex(true, "STEMRUSH-" + root.ToLowerInvariant().GetHashCode().ToString("x"), out first))
            {
                if (!first)
                {
                    // already running: ask it to show the game window
                    try { using (var ev = EventWaitHandle.OpenExisting(Tray.ShowEventName(root))) ev.Set(); }
                    catch
                    {
                        string port = Tray.ReadPort(root);
                        if (port != null) Tray.Open("http://127.0.0.1:" + port + "/");
                    }
                    return;
                }
                Application.Run(new Tray(root, lan));
                GC.KeepAlive(m);
            }
        }
    }

    class Tray : ApplicationContext
    {
        readonly string root, logDir;
        readonly NotifyIcon icon;
        readonly ToolStripMenuItem lanItem;
        Process server, win;
        DateTime winStarted;
        EventWaitHandle showEvent;
        int port;
        bool lan, quitting, restarting, ready, openWhenReady = true, toldOnce;
        StreamWriter log;
        readonly System.Windows.Forms.Timer poll = new System.Windows.Forms.Timer();
        readonly System.Windows.Forms.Timer updTimer = new System.Windows.Forms.Timer();
        DateTime startedAt;
        int polling, updating;

        public Tray(string root, bool lan)
        {
            this.root = root; this.lan = lan;
            marshal = MakeMarshal();
            logDir = Path.Combine(root, "logs");
            Directory.CreateDirectory(logDir);
            icon = new NotifyIcon();
            try { icon.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { icon.Icon = SystemIcons.Application; }
            icon.Text = "STEMRUSH 켜는 중";
            var menu = new ContextMenuStrip();
            var open = new ToolStripMenuItem("게임 열기", null, delegate { OpenGame(); });
            open.Font = new Font(open.Font, FontStyle.Bold);
            lanItem = new ToolStripMenuItem("휴대폰으로도 하기", null, delegate { ToggleLan(); });
            lanItem.Checked = lan;
            menu.Items.Add(open);
            menu.Items.Add(new ToolStripMenuItem("브라우저로 열기", null, delegate { if (ready) Open("http://127.0.0.1:" + port + "/"); }));
            menu.Items.Add(lanItem);
            menu.Items.Add(new ToolStripMenuItem("기록 보기 (문제가 생겼을 때)", null, delegate { ShowLog(); }));
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("STEMRUSH 끄기", null, delegate { Quit(); }));
            icon.ContextMenuStrip = menu;
            icon.DoubleClick += delegate { OpenGame(); };
            icon.Visible = true;
            poll.Interval = 400;
            poll.Tick += delegate { Poll(); };
            SystemEvents.SessionEnding += delegate { Quit(); };
            Application.ApplicationExit += delegate { StopServer(); };
            Balloon("STEMRUSH를 켜는 중이에요", "처음 켤 때는 30초쯤 걸릴 수 있어요.");
            updTimer.Interval = 3 * 60 * 1000;
            updTimer.Tick += delegate { UpdateTick(); };
            try
            {   // a second STEMRUSH.exe (desktop icon clicked again) signals this to bring the window up
                showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, ShowEventName(root));
                var w = new Thread(delegate () { while (showEvent.WaitOne()) { if (quitting) return; Ui(delegate { OpenGame(); }); } });
                w.IsBackground = true;
                w.Start();
            }
            catch { }
            var t = new Thread(delegate () { UpdateYtDlp(); UpdateAtStart(); Ui(delegate { StartServer(); }); });
            t.IsBackground = true;
            t.Start();
        }

        /* ---- game updates (see Updater.cs). Before the server starts, anything new goes in at once */
        void UpdateAtStart()
        {
            try
            {
                UpdatePlan p = Updater.Check(root, 8000);
                if (p == null) return;
                Updater.Apply(root, p, 30000);
                if (p.NeedsPip) Updater.Pip(root);
                Updater.Log(root, "updated to " + p.Version + " (" + p.Changed.Count + " files) at start");
            }
            catch (Exception e) { Updater.Log(root, "start: " + e.Message); }
        }

        /* while it runs: page files go in right away (the open page reloads itself on the song list);
           Python changes wait until no song is being made, then the server restarts on the same port */
        void UpdateTick()
        {
            if (!ready || restarting || quitting || Interlocked.Exchange(ref updating, 1) == 1) return;
            int p = port;
            ThreadPool.QueueUserWorkItem(delegate
            {
                UpdatePlan plan = null;
                try
                {
                    plan = Updater.Check(root, 15000);
                    if (plan != null && plan.NeedsRestart && ServerBusy(p)) plan = null;   // next round
                    if (plan != null)
                    {
                        Updater.Apply(root, plan, 60000);
                        Updater.Log(root, "updated to " + plan.Version + " (" + plan.Changed.Count + " files"
                            + (plan.NeedsRestart ? ", server restart" : "") + ")");
                    }
                }
                catch (Exception e) { plan = null; Updater.Log(root, "check: " + e.Message); }
                Interlocked.Exchange(ref updating, 0);
                if (plan != null && plan.NeedsRestart)
                {
                    bool pip = plan.NeedsPip;
                    Ui(delegate { RestartForUpdate(pip); });
                }
            });
        }

        static bool ServerBusy(int p)
        {
            try
            {
                var rq = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + p + "/api/version");
                rq.Timeout = 3000;
                rq.Proxy = null;
                using (var rs = (HttpWebResponse)rq.GetResponse())
                using (var r = new StreamReader(rs.GetResponseStream()))
                {
                    var m = System.Text.RegularExpressions.Regex.Match(r.ReadToEnd(), "\"busy\"\\s*:\\s*(\\d+)");
                    return m.Success && m.Groups[1].Value != "0";
                }
            }
            catch { return false; }
        }

        void RestartForUpdate(bool pip)
        {
            if (quitting || restarting) return;
            restarting = true;
            openWhenReady = false;
            StopServer();
            icon.Text = "STEMRUSH 업데이트 중";
            if (!pip) { StartServer(); return; }
            var t = new Thread(delegate ()
            {
                int rc = Updater.Pip(root);
                Updater.Log(root, "pip for the update: exit " + rc);
                Ui(delegate { StartServer(); });
            });
            t.IsBackground = true;
            t.Start();
        }

        /* YouTube changes often; keep the downloader fresh (at most every 3 days, before the server starts) */
        void UpdateYtDlp()
        {
            string stamp = Path.Combine(logDir, "yt-dlp-updated.txt");
            try
            {
                if (File.Exists(stamp) && (DateTime.Now - File.GetLastWriteTime(stamp)).TotalDays < 3) return;
                var psi = Util.PyInfo(root, "-m pip install -U --quiet \"yt-dlp[default]\"");
                int rc = Util.Run(psi, null, 120000, null);
                if (rc == 0) File.WriteAllText(stamp, DateTime.Now.ToString("s"));
            }
            catch { }
        }

        void StartServer()
        {
            if (quitting) return;
            port = FreePort(lan, port);   // a restart keeps the port, so open pages stay connected
            try { File.WriteAllText(Path.Combine(logDir, "port.txt"), port.ToString()); } catch { }
            string logPath = Path.Combine(logDir, "server.log");
            try
            {
                if (File.Exists(logPath)) File.Copy(logPath, Path.Combine(logDir, "server.prev.log"), true);
                log = new StreamWriter(logPath, false, new UTF8Encoding(false));
                log.AutoFlush = true;
            }
            catch { log = null; }
            var psi = Util.PyInfo(root, "-X utf8 \"" + Path.Combine(root, "app", "server.py") + "\" --no-browser --port " + port + (lan ? " --lan" : ""));
            server = new Process();
            server.StartInfo = psi;
            server.EnableRaisingEvents = true;
            server.OutputDataReceived += delegate (object s, DataReceivedEventArgs e) { Write(e.Data); };
            server.ErrorDataReceived += delegate (object s, DataReceivedEventArgs e) { Write(e.Data); };
            Process mine = server;
            server.Exited += delegate { Ui(delegate { Exited(mine); }); };
            try
            {
                server.Start();
                server.BeginOutputReadLine();
                server.BeginErrorReadLine();
            }
            catch (Exception e)
            {
                MessageBox.Show("게임을 켜지 못했어요: " + e.Message, "STEMRUSH", MessageBoxButtons.OK, MessageBoxIcon.Error);
                Quit();
                return;
            }
            ready = false;
            startedAt = DateTime.Now;
            poll.Start();
        }

        void Write(string line)
        {
            if (line == null) return;
            try { lock (this) if (log != null) log.WriteLine(line); } catch { }
        }

        // asks the server for the song list until it answers (off the UI thread)
        void Poll()
        {
            if (ready || Interlocked.Exchange(ref polling, 1) == 1) return;
            int p = port;
            ThreadPool.QueueUserWorkItem(delegate
            {
                bool ok = false;
                try
                {
                    var rq = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + p + "/api/songs");
                    rq.Timeout = 1500;
                    rq.Proxy = null;
                    using (var rs = (HttpWebResponse)rq.GetResponse()) ok = rs.StatusCode == HttpStatusCode.OK;
                }
                catch { }
                Interlocked.Exchange(ref polling, 0);
                Ui(delegate { Polled(ok); });
            });
        }

        void Polled(bool ok)
        {
            if (ready || quitting) return;
            if (ok)
            {
                ready = true;
                poll.Stop();
                restarting = false;
                if (!updTimer.Enabled) updTimer.Start();
                icon.Text = lan ? "STEMRUSH (휴대폰 접속 켜짐)" : "STEMRUSH";
                if (openWhenReady) OpenGame();
                openWhenReady = true;
                if (!toldOnce)
                {
                    toldOnce = true;
                    Balloon("STEMRUSH가 켜졌어요", "게임 창을 닫으면 꺼져요. 휴대폰 접속을 켜 두면 창을 닫아도 작업 표시줄 아이콘으로 남아 있어요.");
                }
                return;
            }
            if ((DateTime.Now - startedAt).TotalSeconds > 180)
            {
                poll.Stop();
                Fail("3분이 지나도 게임이 켜지지 않았어요.");
            }
        }

        void Exited(Process p)
        {
            if (p != server || quitting || restarting) return;
            poll.Stop();
            Fail(ready ? "게임 서버가 갑자기 꺼졌어요." : "게임 서버가 켜지다가 멈췄어요.");
        }

        void Fail(string why)
        {
            string tail = "";
            try
            {
                lock (this) { if (log != null) { log.Dispose(); log = null; } }
                string[] lines = File.ReadAllLines(Path.Combine(logDir, "server.log"));
                int from = Math.Max(0, lines.Length - 12);
                tail = string.Join("\n", lines, from, lines.Length - from);
            }
            catch { }
            MessageBox.Show(why + "\n\n" + tail + "\n\n기록 파일: " + Path.Combine(logDir, "server.log")
                + "\n문제가 계속되면 이 파일을 설치해 준 친구에게 보내 주세요.", "STEMRUSH", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Quit();
        }

        /* the game in its own window (app/window.py: pywebview on Edge WebView2); the browser only if
           that window can't start on this PC */
        void OpenGame()
        {
            if (!ready) { Balloon("아직 켜는 중이에요", "조금만 기다리면 게임 창이 열려요."); return; }
            string url = "http://127.0.0.1:" + port + "/";
            if (win != null && !win.HasExited)
            {
                Front(win);
                return;
            }
            try
            {
                var psi = Util.PyInfo(root, "-X utf8 \"" + Path.Combine(root, "app", "window.py") + "\" " + url);
                var p = new Process();
                p.StartInfo = psi;
                p.EnableRaisingEvents = true;
                var wlog = new StreamWriter(Path.Combine(logDir, "window.log"), false, new UTF8Encoding(false));
                wlog.AutoFlush = true;
                DataReceivedEventHandler w = delegate (object s, DataReceivedEventArgs e) { if (e.Data != null) try { lock (wlog) wlog.WriteLine(e.Data); } catch { } };
                p.OutputDataReceived += w;
                p.ErrorDataReceived += w;
                p.Exited += delegate { try { lock (wlog) wlog.Dispose(); } catch { } Ui(delegate { WindowClosed(p, url); }); };
                p.Start();
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
                win = p;
                winStarted = DateTime.Now;
            }
            catch { Open(url); }
        }

        void WindowClosed(Process p, string url)
        {
            if (p != win || quitting) return;
            win = null;
            int code = -1;
            try { code = p.ExitCode; } catch { }
            if (code != 0 && (DateTime.Now - winStarted).TotalSeconds < 45)   // window.py gives up after 30 s
            {   // the window didn't come up (no WebView2, a broken package): play in the browser
                Balloon("게임 창을 열지 못했어요", "브라우저로 열었어요. 기록: " + Path.Combine(logDir, "window.log"));
                Open(url);
                return;
            }
            if (restarting) return;
            int pt = port;
            ThreadPool.QueueUserWorkItem(delegate
            {
                bool busy = ServerBusy(pt);
                Ui(delegate
                {
                    if (quitting || win != null) return;
                    if (lan || busy)
                        Balloon("STEMRUSH는 계속 켜져 있어요", busy ? "곡을 만드는 중이라 뒤에서 마저 만들게요. 끌 때는 작업 표시줄 아이콘을 오른쪽 클릭하세요."
                            : "휴대폰 접속이 켜져 있어서 작업 표시줄 아이콘으로 남아 있어요. 끌 때는 아이콘을 오른쪽 클릭하세요.");
                    else Quit();
                });
            });
        }

        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);

        static void Front(Process p)
        {
            try
            {
                p.Refresh();
                IntPtr h = p.MainWindowHandle;
                if (h == IntPtr.Zero) return;
                if (IsIconic(h)) ShowWindow(h, 9);   // SW_RESTORE
                SetForegroundWindow(h);
            }
            catch { }
        }

        public static string ShowEventName(string root)
        {
            return "STEMRUSH-show-" + root.ToLowerInvariant().GetHashCode().ToString("x");
        }

        void ToggleLan()
        {
            if (restarting) { Balloon("잠깐만요", "게임을 다시 켜는 중이에요. 켜진 뒤에 다시 눌러 주세요."); return; }
            if (!lan && MessageBox.Show("같은 Wi-Fi에 있는 휴대폰에서도 들어올 수 있게 다시 켤게요.\n\n"
                + "Windows 방화벽 창이 뜨면 '개인 네트워크'를 허용해 주세요.\n같은 Wi-Fi의 누구나 접속할 수 있으니 집 Wi-Fi에서만 켜세요.\n\n"
                + "게임 화면 오른쪽 위 '휴대폰' 버튼을 누르면 주소와 QR 코드가 나와요.", "STEMRUSH", MessageBoxButtons.OKCancel, MessageBoxIcon.Information) != DialogResult.OK) return;
            lan = !lan;
            lanItem.Checked = lan;
            restarting = true;
            openWhenReady = lan;
            StopServer();
            icon.Text = "STEMRUSH 다시 켜는 중";
            StartServer();
        }

        void ShowLog()
        {
            try { Process.Start("notepad.exe", "\"" + Path.Combine(logDir, "server.log") + "\""); } catch { }
        }

        void StopServer()
        {
            poll.Stop();
            ready = false;
            Process p = server;
            if (p != null)
            {
                try { if (!p.HasExited) Util.KillTree(p.Id); } catch { }
            }
            lock (this) { if (log != null) { try { log.Dispose(); } catch { } log = null; } }
        }

        void Quit()
        {
            if (quitting) return;
            quitting = true;
            Process w = win;
            win = null;
            if (w != null) try { if (!w.HasExited) Util.KillTree(w.Id); } catch { }
            try { if (showEvent != null) showEvent.Set(); } catch { }
            StopServer();
            try { File.Delete(Path.Combine(logDir, "port.txt")); } catch { }
            icon.Visible = false;
            icon.Dispose();
            ExitThread();
        }

        void Balloon(string title, string text)
        {
            try { icon.ShowBalloonTip(4000, title, text, ToolTipIcon.Info); } catch { }
        }

        // made in the constructor, on the UI thread: a control belongs to the thread that creates its handle,
        // and BeginInvoke runs on that thread's message loop
        readonly Control marshal;
        static Control MakeMarshal() { var c = new Control(); c.CreateControl(); IntPtr h = c.Handle; return c; }
        void Ui(MethodInvoker f) { try { marshal.BeginInvoke(f); } catch { } }

        static int FreePort(bool lan, int prefer)
        {
            if (prefer > 0 && PortFree(lan, prefer)) return prefer;
            for (int p = Cfg.Port; p < Cfg.Port + 40; p++)
                if (PortFree(lan, p)) return p;
            return Cfg.Port;
        }

        static bool PortFree(bool lan, int p)
        {
            try
            {   // taken by anything, on any address (a second copy of the game, the source version on 0.0.0.0)
                foreach (IPEndPoint ep in IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners())
                    if (ep.Port == p) return false;
            }
            catch { }
            try
            {
                var l = new TcpListener(lan ? IPAddress.Any : IPAddress.Loopback, p);
                l.Start(); l.Stop();
                return true;
            }
            catch (SocketException) { return false; }
        }

        public static string ReadPort(string root)
        {
            try { return File.ReadAllText(Path.Combine(root, "logs", "port.txt")).Trim(); } catch { return null; }
        }

        public static void Open(string url)
        {
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
        }
    }

    static class Uninstaller
    {
        public static void Run(string root)
        {
            if (MessageBox.Show("STEMRUSH를 이 PC에서 지울까요?", "STEMRUSH 지우기", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
            string data = Path.Combine(root, "app", "data");
            bool keep = false;
            if (Directory.Exists(data))
            {
                var r = MessageBox.Show("받은 곡, 만든 채보, 가져온 osu 채보도 같이 지울까요?\n\n'아니요'를 누르면 아래 폴더는 남겨 둬요.\n" + data,
                    "STEMRUSH 지우기", MessageBoxButtons.YesNoCancel, MessageBoxIcon.Question);
                if (r == DialogResult.Cancel) return;
                keep = r == DialogResult.No;
            }
            Cursor.Current = Cursors.WaitCursor;
            Util.KillUnder(root, true);
            try { File.Delete(Util.DesktopLink); } catch { }
            try { if (Directory.Exists(Util.MenuDir)) Directory.Delete(Util.MenuDir, true); } catch { }
            try { Registry.CurrentUser.DeleteSubKeyTree(Cfg.UninstKey, false); } catch { }
            TryDelete(Path.Combine(root, "python"));
            TryDelete(Path.Combine(root, "logs"));
            string app = Path.Combine(root, "app");
            if (Directory.Exists(app))
            {
                foreach (string d in Directory.GetDirectories(app))
                    if (!(keep && string.Equals(Path.GetFileName(d), "data", StringComparison.OrdinalIgnoreCase))) TryDelete(d);
                foreach (string f in Directory.GetFiles(app)) try { File.Delete(f); } catch { }
            }
            string me = Application.ExecutablePath;
            foreach (string f in Directory.GetFiles(root))
                if (!string.Equals(f, me, StringComparison.OrdinalIgnoreCase)) try { File.Delete(f); } catch { }
            // this exe can't delete itself while running: a short-lived cmd finishes the job
            string tail = keep
                ? "del /f /q \"" + me + "\""
                : "del /f /q \"" + me + "\" & rmdir /s /q \"" + root + "\"";
            try
            {
                var psi = new ProcessStartInfo("cmd.exe", "/c ping -n 3 127.0.0.1 >nul & " + tail);
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                psi.WorkingDirectory = Path.GetTempPath();
                Process.Start(psi);
            }
            catch { }
            Cursor.Current = Cursors.Default;
            MessageBox.Show(keep ? "STEMRUSH를 지웠어요. 곡과 채보는 여기에 남겨 뒀어요:\n" + data : "STEMRUSH를 지웠어요.",
                "STEMRUSH 지우기", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        static void TryDelete(string dir)
        {
            for (int i = 0; i < 3; i++)
            {
                try { if (Directory.Exists(dir)) Directory.Delete(dir, true); return; }
                catch { Thread.Sleep(700); }
            }
        }
    }
}
