// STEMRUSH-Discord.exe: shows on Discord what is being played on the STEMRUSH page.
//
// A web page cannot set a Discord status; a program on the same PC can, through the Discord app's own local
// pipe. This one sits in the tray, takes "playing this song" from the game page over
// http://127.0.0.1:47615 and hands it to Discord. It keeps no account, no password and no log, and never
// goes on the internet itself.
//
//   STEMRUSH-Discord.exe                    start (asks once about starting with Windows)
//   STEMRUSH-Discord.exe --quiet            start without asking (how Windows starts it)
//   STEMRUSH-Discord.exe --autostart on|off only change that setting
//
// Built by installer/build_discord.py with the C# 5 compiler that ships with Windows.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("STEMRUSH 디스코드 연결")]
[assembly: AssemblyProduct("STEMRUSH")]
[assembly: AssemblyVersion("1.0.0.0")]

namespace StemrushDiscord
{
    static class Cfg
    {
        public const int Port = 47615;
        public const int Version = 1;
        public const string GameUrl = "https://ljaegeon10.github.io/STEMRUSH/";
        const string CoverUrl = "https://i.ytimg.com/vi/";
        // the pages that may talk to this program: the game on the web, the server's own copy of it, this PC's
        static readonly Regex Origins = new Regex(
            @"^(https://ljaegeon10\.github\.io|https://server-desktop\.tail6bdedb\.ts\.net:8443|http://(127\.0\.0\.1|localhost)(:\d+)?)$");

        public static bool OriginOk(string o) { return o != null && Origins.IsMatch(o); }

        // only links into the game and YouTube's cover pictures go out under the player's name
        public static string GameLink(string u) { return Https(u, GameUrl, 256); }
        public static string Cover(string u) { return Https(u, CoverUrl, 256); }

        static string Https(string u, string start, int max)
        {
            return u != null && u.Length <= max && u.StartsWith(start, StringComparison.Ordinal)
                && Regex.IsMatch(u, @"^[\x21-\x7e]+$") ? u : null;
        }
    }

    // what the page last said; read by the Discord thread
    static class Want
    {
        static readonly object Lock = new object();
        static string app, activity;
        static DateTime beat;
        const int KeepSec = 150;   // a hidden tab may speak only once a minute

        public static void Set(string appId, string activityJson)
        {
            lock (Lock) { app = appId; activity = activityJson; beat = DateTime.UtcNow; }
        }

        public static void Get(out string appId, out string activityJson)
        {
            lock (Lock)
            {
                if (activity != null && (DateTime.UtcNow - beat).TotalSeconds > KeepSec) activity = null;   // the page went away without a word
                appId = app; activityJson = activity;
            }
        }
    }

    // the Discord app's local pipe: a 4-byte opcode, a 4-byte length, JSON
    class DiscordPipe
    {
        NamedPipeClientStream pipe;
        readonly ManualResetEvent ready = new ManualResetEvent(false);
        public volatile bool Alive;
        public volatile string Error = "";
        public readonly string App;

        public DiscordPipe(string app) { App = app; }

        public bool Open()
        {
            for (int i = 0; i < 10 && pipe == null; i++)
            {
                var p = new NamedPipeClientStream(".", "discord-ipc-" + i, PipeDirection.InOut, PipeOptions.Asynchronous);
                try { p.Connect(150); pipe = p; }
                catch (Exception) { p.Dispose(); }
            }
            if (pipe == null) return false;
            Alive = true;
            var t = new Thread(Read);
            t.IsBackground = true;
            t.Start();
            Write(0, "{\"v\":1,\"client_id\":\"" + App + "\"}");
            if (ready.WaitOne(8000) && Alive) return true;
            Close();
            return false;
        }

        public void Activity(string json)
        {
            Write(1, "{\"cmd\":\"SET_ACTIVITY\",\"args\":{\"pid\":" + Process.GetCurrentProcess().Id
                + (json == null ? "" : ",\"activity\":" + json) + "},\"nonce\":\"" + Guid.NewGuid().ToString("N") + "\"}");
        }

        void Write(int op, string json)
        {
            try
            {
                byte[] body = Encoding.UTF8.GetBytes(json), all = new byte[8 + body.Length];
                BitConverter.GetBytes(op).CopyTo(all, 0);
                BitConverter.GetBytes(body.Length).CopyTo(all, 4);
                body.CopyTo(all, 8);
                lock (this) { pipe.Write(all, 0, all.Length); pipe.Flush(); }
            }
            catch (Exception) { Alive = false; }
        }

        void Read()
        {
            try
            {
                while (true)
                {
                    byte[] head = Exactly(8);
                    int op = BitConverter.ToInt32(head, 0), len = BitConverter.ToInt32(head, 4);
                    if (len < 0 || len > 1 << 20) break;
                    string json = Encoding.UTF8.GetString(Exactly(len));
                    if (op == 3) Write(4, json);          // ping
                    else if (op == 2) { Error = Message(json); break; }   // Discord closed it (a wrong app id, for one)
                    else if (op == 1)
                    {
                        if (json.Contains("\"evt\":\"READY\"")) { Error = ""; ready.Set(); }
                        else Error = json.Contains("\"evt\":\"ERROR\"") ? Message(json) : "";
                    }
                }
            }
            catch (Exception) { }
            Alive = false;
            ready.Set();
        }

        static string Message(string json)
        {
            Match m = Regex.Match(json, "\"message\":\"((?:[^\"\\\\]|\\\\.)*)\"");
            return m.Success ? m.Groups[1].Value : "error";
        }

        byte[] Exactly(int n)
        {
            var b = new byte[n];
            for (int at = 0; at < n; )
            {
                int k = pipe.Read(b, at, n - at);
                if (k <= 0) throw new EndOfStreamException();
                at += k;
            }
            return b;
        }

        public void Close()
        {
            Alive = false;
            try { if (pipe != null) pipe.Dispose(); } catch (Exception) { }
        }
    }

    // keeps Discord showing what the page last said
    static class Presence
    {
        public static volatile string State = "idle";   // idle | on | nodiscord | error
        public static volatile string Error = "";
        static DiscordPipe pipe;

        public static void Run()
        {
            string sent = null;
            DateTime next = DateTime.MinValue, lastSend = DateTime.MinValue;
            while (true)
            {
                Thread.Sleep(300);
                string app, act;
                Want.Get(out app, out act);
                DateTime now = DateTime.UtcNow;
                if (pipe != null && (!pipe.Alive || (act != null && pipe.App != app)))
                {
                    pipe.Close(); pipe = null; sent = null;
                    next = now.AddSeconds(2);
                }
                if (pipe == null)
                {
                    if (act == null) { State = "idle"; Error = ""; continue; }
                    if (now < next) continue;
                    var p = new DiscordPipe(app);
                    if (!p.Open())
                    {
                        Error = p.Error;
                        State = p.Error != "" ? "error" : "nodiscord";
                        next = DateTime.UtcNow.AddSeconds(10);   // Discord turns away a program that knocks too often
                        continue;
                    }
                    pipe = p; sent = null; lastSend = DateTime.MinValue;
                }
                // Discord takes 5 changes in 20 seconds: the newest one, at most every 4 seconds
                if (act != sent && (now - lastSend).TotalSeconds >= 4)
                {
                    pipe.Activity(act);
                    sent = act; lastSend = now;
                    Thread.Sleep(300);   // its answer
                }
                Error = pipe.Error;
                State = Error != "" ? "error" : act == null ? "idle" : "on";
            }
        }

        // the program is closing: the status goes with the pipe
        public static void Stop() { if (pipe != null) pipe.Close(); }
    }

    // http://127.0.0.1:47615 for the game page: GET /hello, POST /activity, POST /clear
    static class Web
    {
        static TcpListener srv;
        static readonly JavaScriptSerializer Js = new JavaScriptSerializer();

        public static void Start()
        {
            srv = new TcpListener(IPAddress.Loopback, Cfg.Port);
            srv.ExclusiveAddressUse = true;
            srv.Start();
            var t = new Thread(delegate()
            {
                while (true)
                {
                    TcpClient c;
                    try { c = srv.AcceptTcpClient(); } catch (Exception) { return; }
                    ThreadPool.QueueUserWorkItem(delegate { try { Serve(c); } catch (Exception) { } finally { c.Close(); } });
                }
            });
            t.IsBackground = true;
            t.Start();
        }

        static void Serve(TcpClient c)
        {
            c.ReceiveTimeout = c.SendTimeout = 3000;
            NetworkStream s = c.GetStream();
            var buf = new byte[24 * 1024];
            int n = 0, end = -1;
            while (end < 0)
            {
                if (n == buf.Length) return;
                int k = s.Read(buf, n, buf.Length - n);
                if (k <= 0) return;
                n += k;
                end = Encoding.ASCII.GetString(buf, 0, n).IndexOf("\r\n\r\n", StringComparison.Ordinal);
            }
            string[] lines = Encoding.ASCII.GetString(buf, 0, end).Split(new[] { "\r\n" }, StringSplitOptions.None);
            string[] req = lines[0].Split(' ');
            if (req.Length < 2) return;
            var h = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 1; i < lines.Length; i++)
            {
                int at = lines[i].IndexOf(':');
                if (at > 0) h[lines[i].Substring(0, at).Trim()] = lines[i].Substring(at + 1).Trim();
            }
            string origin, host, len;
            h.TryGetValue("Origin", out origin);
            h.TryGetValue("Host", out host);
            // any other site the browser has open gets nothing, whatever name it reached this address by
            if (!Cfg.OriginOk(origin) || (host != "127.0.0.1:" + Cfg.Port && host != "localhost:" + Cfg.Port)) { Say(s, 403, null, "{}"); return; }
            if (req[0] == "OPTIONS") { Say(s, 204, origin, ""); return; }
            if (req[0] == "GET" && req[1] == "/hello") { Say(s, 200, origin, Hello()); return; }
            if (req[0] != "POST") { Say(s, 404, origin, "{}"); return; }
            int size = 0;
            if (h.TryGetValue("Content-Length", out len)) int.TryParse(len, out size);
            int from = end + 4;
            if (size < 0 || size > buf.Length - from) { Say(s, 413, origin, "{}"); return; }
            while (n < from + size)
            {
                int k = s.Read(buf, n, buf.Length - n);
                if (k <= 0) return;
                n += k;
            }
            if (req[1] == "/clear") Want.Set(null, null);
            else if (req[1] == "/activity")
            {
                try
                {
                    var d = Js.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(buf, from, size));
                    string app = Str(d, "app");
                    if (app == null || !Regex.IsMatch(app, @"^\d{17,20}$")) throw new ArgumentException();
                    Want.Set(app, Activity(d));
                }
                catch (Exception) { Say(s, 400, origin, "{}"); return; }
            }
            else { Say(s, 404, origin, "{}"); return; }
            Say(s, 200, origin, Hello());
        }

        static string Hello()
        {
            return Js.Serialize(new Dictionary<string, object> {
                { "app", "stemrush-discord" }, { "v", Cfg.Version }, { "state", Presence.State }, { "error", Presence.Error } });
        }

        static string Activity(Dictionary<string, object> d)
        {
            var a = new Dictionary<string, object> { { "type", 0 }, { "instance", false } };
            string details = Text(Str(d, "details"), 128), state = Text(Str(d, "state"), 128);
            string link = Cfg.GameLink(Str(d, "url")), cover = Cfg.Cover(Str(d, "image")), label = Text(Str(d, "label"), 32);
            if (details != null) a["details"] = details;
            if (state != null) a["state"] = state;
            object start;
            if (d.TryGetValue("start", out start) && start != null) a["timestamps"] = new Dictionary<string, object> { { "start", Convert.ToInt64(start) } };
            if (cover != null)
            {
                var pic = new Dictionary<string, object> { { "large_image", cover } };
                if (details != null) pic["large_text"] = details;
                a["assets"] = pic;
            }
            if (link != null && label != null)
            {
                a["buttons"] = new object[] { new Dictionary<string, object> { { "label", label }, { "url", link } } };
                if (details != null) a["details_url"] = link;   // the song's name is a link too
            }
            return Js.Serialize(a);
        }

        static string Str(Dictionary<string, object> d, string k)
        {
            object v;
            return d.TryGetValue(k, out v) ? v as string : null;
        }

        // Discord refuses a line shorter than 2 or longer than max characters
        static string Text(string t, int max)
        {
            if (t == null) return null;
            t = Regex.Replace(t, @"[\x00-\x1f\u200b]+", " ").Trim();
            if (t.Length == 0) return null;
            if (t.Length > max)
            {
                int cut = max - 1;
                if (char.IsHighSurrogate(t[cut - 1])) cut--;
                t = t.Substring(0, cut).TrimEnd() + "\u2026";
            }
            return t.Length < 2 ? t + "\u200b" : t;
        }

        static void Say(NetworkStream s, int code, string origin, string body)
        {
            byte[] b = Encoding.UTF8.GetBytes(body);
            var head = new StringBuilder("HTTP/1.1 " + code + " " + (code < 300 ? "OK" : "No") + "\r\n");
            if (origin != null)
            {
                head.Append("Access-Control-Allow-Origin: " + origin + "\r\nVary: Origin\r\n");
                head.Append("Access-Control-Allow-Methods: GET, POST\r\nAccess-Control-Allow-Headers: Content-Type\r\n");
                head.Append("Access-Control-Allow-Private-Network: true\r\nAccess-Control-Allow-Local-Network: true\r\n");
            }
            head.Append("Content-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: " + b.Length + "\r\n\r\n");
            byte[] hb = Encoding.ASCII.GetBytes(head.ToString());
            s.Write(hb, 0, hb.Length);
            s.Write(b, 0, b.Length);
            s.Flush();
        }
    }

    // starting with Windows, for this account only: a copy in the user's own folder, so a tidied Downloads
    // folder doesn't break it
    static class Autostart
    {
        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run", OwnKey = @"Software\STEMRUSH\Discord", Name = "STEMRUSH-Discord";

        static string Copy
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), Name, Name + ".exe"); }
        }

        public static bool On
        {
            get { using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey)) return k != null && k.GetValue(Name) != null; }
        }

        public static bool Asked
        {
            get { using (RegistryKey k = Registry.CurrentUser.OpenSubKey(OwnKey)) return k != null && k.GetValue("asked") != null; }
            set { using (RegistryKey k = Registry.CurrentUser.CreateSubKey(OwnKey)) k.SetValue("asked", 1); }
        }

        public static void Set(bool on)
        {
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunKey))
            {
                if (!on) { k.DeleteValue(Name, false); return; }
                string me = Application.ExecutablePath;
                if (!string.Equals(me, Copy, StringComparison.OrdinalIgnoreCase))
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(Copy));
                    File.Copy(me, Copy, true);
                }
                k.SetValue(Name, "\"" + Copy + "\" --quiet");
            }
        }
    }

    static class Program
    {
        const string Title = "STEMRUSH 디스코드 연결";

        [STAThread]
        static int Main(string[] args)
        {
            if (args.Length == 2 && args[0] == "--autostart") { Autostart.Set(args[1] == "on"); return 0; }
            bool quiet = args.Length > 0 && args[0] == "--quiet", first;
            Application.EnableVisualStyles();
            using (var one = new Mutex(true, @"Local\STEMRUSH-Discord", out first))
            {
                if (!first)
                {
                    if (!quiet) MessageBox.Show("이미 켜져 있어요. 작업 표시줄 오른쪽 아이콘에서 볼 수 있어요.", Title);
                    return 0;
                }
                try { Web.Start(); }
                catch (SocketException)
                {
                    if (!quiet) MessageBox.Show("다른 프로그램이 " + Cfg.Port + "번 포트를 쓰고 있어서 켤 수 없어요.", Title);
                    return 1;
                }
                var t = new Thread(Presence.Run);
                t.IsBackground = true;
                t.Start();
                Tray(quiet);
                Presence.Stop();
                GC.KeepAlive(one);
            }
            return 0;
        }

        static void Tray(bool quiet)
        {
            var status = new ToolStripMenuItem("STEMRUSH 페이지를 기다리는 중") { Enabled = false };
            var auto = new ToolStripMenuItem("Windows를 켤 때 같이 켜기") { Checked = Autostart.On };
            var menu = new ContextMenuStrip();
            menu.Items.Add(status);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("STEMRUSH 열기", null, delegate { Open(); });
            menu.Items.Add(auto);
            menu.Items.Add("끝내기", null, delegate { Application.Exit(); });
            auto.Click += delegate { SetAuto(!auto.Checked); auto.Checked = Autostart.On; };
            menu.Opening += delegate { status.Text = Say(); };
            using (var icon = new NotifyIcon { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath), Text = Title, ContextMenuStrip = menu, Visible = true })
            {
                icon.DoubleClick += delegate { Open(); };
                if (!quiet && !Autostart.Asked)
                {
                    Autostart.Asked = true;
                    if (MessageBox.Show("켰어요. 이제 STEMRUSH 설정에서 '디스코드에 표시'를 켜면 됩니다.\n\nWindows를 켤 때 이 프로그램도 같이 켤까요?\n(작업 표시줄 오른쪽 아이콘에서 언제든 바꿀 수 있어요)",
                        Title, MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes) SetAuto(true);
                    auto.Checked = Autostart.On;
                }
                Application.Run();
                icon.Visible = false;
            }
        }

        static void SetAuto(bool on)
        {
            try { Autostart.Set(on); }
            catch (Exception e) { MessageBox.Show("바꾸지 못했어요: " + e.Message, Title); }
        }

        static void Open()
        {
            try { Process.Start(new ProcessStartInfo(Cfg.GameUrl) { UseShellExecute = true }); } catch (Exception) { }
        }

        static string Say()
        {
            switch (Presence.State)
            {
                case "on": return "디스코드에 표시 중";
                case "nodiscord": return "디스코드 앱이 꺼져 있어요";
                case "error": return "디스코드가 받지 않았어요: " + Presence.Error;
                default: return "STEMRUSH 페이지를 기다리는 중";
            }
        }
    }
}
