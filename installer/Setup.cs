// STEMRUSH installer. Unpacks the game, uses the PC's own Python and PyTorch when they fit (through a venv),
// else sets up its own Python (python.org embeddable build) and the PyTorch build that suits this PC's
// graphics card (CUDA for NVIDIA, else CPU),
// then the rest at the exact versions the game was tested with. Per user, no admin needed.
//
//   STEMRUSH-Setup.exe [/dir=PATH] [/auto] [/noshortcuts] [/snapshot=FILE.png] [/probe=TESTDIR]
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Management;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("STEMRUSH 설치")]
[assembly: AssemblyProduct("STEMRUSH")]
[assembly: AssemblyDescription("STEMRUSH 설치")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace Stemrush
{
    class InstallError : Exception
    {
        public InstallError(string msg) : base(msg) { }
    }

    class GpuInfo
    {
        public string Name = "";
        public string Driver = "";
        public double Cc;
        public bool Nvidia;
        public List<string> All = new List<string>();
        public string[] Flavors = new string[] { "cpu" };

        public static GpuInfo Detect()
        {
            var g = new GpuInfo();
            try
            {
                using (var s = new ManagementObjectSearcher("SELECT Name FROM Win32_VideoController"))
                    foreach (ManagementObject o in s.Get())
                    {
                        string n = (Convert.ToString(o["Name"]) ?? "").Trim();
                        if (n.Length > 0 && n.IndexOf("Basic Display", StringComparison.OrdinalIgnoreCase) < 0
                            && n.IndexOf("Remote", StringComparison.OrdinalIgnoreCase) < 0) g.All.Add(n);
                    }
            }
            catch { }
            string smi = null;
            foreach (string c in new string[] {
                Path.Combine(Environment.SystemDirectory, "nvidia-smi.exe"),
                @"C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe" })
                if (File.Exists(c)) { smi = c; break; }
            if (smi != null)
            {
                string o = Query(smi, "--query-gpu=name,driver_version,compute_cap --format=csv,noheader");
                if (o == null || o.IndexOf("Field", StringComparison.OrdinalIgnoreCase) >= 0)
                    o = Query(smi, "--query-gpu=name,driver_version --format=csv,noheader");
                if (!string.IsNullOrEmpty(o))
                {
                    string[] p = o.Split('\n')[0].Split(',');
                    g.Name = p[0].Trim();
                    if (p.Length > 1) g.Driver = p[1].Trim();
                    if (p.Length > 2) double.TryParse(p[2].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out g.Cc);
                    g.Nvidia = g.Name.Length > 0;
                }
            }
            if (!g.Nvidia)
                foreach (string n in g.All)
                    if (n.IndexOf("NVIDIA", StringComparison.OrdinalIgnoreCase) >= 0) { g.Nvidia = true; g.Name = n; }
            if (g.Nvidia)
                // CUDA 12.8 builds start at Turing (RTX 20, GTX 16); older cards get 12.6, then the CPU
                g.Flavors = g.Cc > 0 && g.Cc < 7.5 ? new string[] { "cu126", "cpu" } : new string[] { "cu128", "cu126", "cpu" };
            return g;
        }

        static string Query(string exe, string args)
        {
            try
            {
                var psi = new ProcessStartInfo(exe, args);
                psi.UseShellExecute = false; psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true; psi.RedirectStandardError = true;
                using (var p = Process.Start(psi))
                {
                    string o = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(8000);
                    return p.ExitCode == 0 ? o.Trim() : null;
                }
            }
            catch { return null; }
        }

        public string Describe()
        {
            if (Nvidia) return Name + "  (그래픽카드로 음원을 나눠요)";
            string other = All.Count > 0 ? All[0] : "그래픽카드를 찾지 못함";
            return other + "  (NVIDIA가 아니라서 CPU로 나눠요. 곡마다 몇 분 더 걸려요)";
        }

        public string DownloadSize
        {
            get { return (Nvidia ? "약 3.6GB" : "약 700MB") + " (이 PC에 파이썬과 PyTorch가 있으면 그걸 써서 약 300MB)"; }
        }
    }

    // the actual work, on a background thread; reports through the two callbacks
    class Installer
    {
        public string Root;
        public bool Shortcuts = true;
        public GpuInfo Gpu;
        public Action<string> Log;
        public Action<double, string> Progress;
        public string ResultDevice = "";
        public volatile Process Child;
        public volatile bool Cancelled;

        string PyDir { get { return Path.Combine(Root, "python"); } }
        string App { get { return Path.Combine(Root, "app"); } }
        StreamWriter logFile;
        string pcTorch;          // the version of the PC's own PyTorch the game uses, when it does
        public bool ProbeOnly;   // /probe: only look for the PC's Python and PyTorch, download nothing

        void Say(string s)
        {
            if (Log != null) Log(s);
            try { if (logFile != null) { logFile.WriteLine(DateTime.Now.ToString("HH:mm:ss ") + s); logFile.Flush(); } } catch { }
        }

        string lastKey = "";
        int lastTick;

        // progress comes in thousands of tiny steps while downloading: pass on a few per second
        void Step(double p, string s)
        {
            if (Progress == null) return;
            int i = s.IndexOf("  ");
            string key = i > 0 ? s.Substring(0, i) : s;
            int now = Environment.TickCount;
            if (key == lastKey && now - lastTick < 120 && p < 1) return;
            lastKey = key; lastTick = now;
            Progress(p, s);
        }

        public void Run()
        {
            Directory.CreateDirectory(Root);
            Directory.CreateDirectory(Path.Combine(Root, "logs"));
            logFile = new StreamWriter(Path.Combine(Root, "logs", "install.log"), true, new UTF8Encoding(false));
            try
            {
                Say("STEMRUSH " + Cfg.Version + " 설치 시작: " + Root);
                Say("그래픽카드: " + (Gpu.Nvidia ? Gpu.Name + " (드라이버 " + Gpu.Driver + ", CC " + Gpu.Cc + ")" : string.Join(", ", Gpu.All.ToArray())));
                Unpack(0.00, 0.03);
                VcRuntime(0.03, 0.06);
                bool onPc = Python(0.06, 0.12);
                try
                {
                    Torch(0.12, 0.70);
                    Packages(0.70, 0.90);
                    if (onPc) Check(0.90, 0.90);
                }
                catch (InstallError e)
                {
                    // the PC's Python didn't take the game's packages: go the usual way, with a Python of our own
                    if (!onPc || Cancelled) throw;
                    Say("이 PC의 파이썬으로는 안 돼서 STEMRUSH용 파이썬을 따로 설치할게요 (" + e.Message + ")");
                    DropPython();
                    OwnPython(0.06, 0.12);
                    Torch(0.12, 0.70);
                    Packages(0.70, 0.90);
                }
                Model(0.90, 0.97);
                Check(0.97, 0.99);
                if (Shortcuts) Register();
                Step(1.0, "다 됐어요");
                Say("설치 완료");
            }
            finally
            {
                try { logFile.Dispose(); } catch { }
            }
        }

        // /probe=DIR: the Python and PyTorch search and the venv, in DIR, without downloading anything (for testing)
        public void Probe()
        {
            ProbeOnly = true;
            Directory.CreateDirectory(Path.Combine(Root, "logs"));
            Directory.CreateDirectory(App);
            logFile = new StreamWriter(Path.Combine(Root, "logs", "install.log"), true, new UTF8Encoding(false));
            try
            {
                bool onPc = Python(0, 1);
                Say("RESULT python " + (onPc ? "pc" : "own") + " " + Util.PyExe(Root) + " torch " + (pcTorch ?? "-") + " home " + Util.VenvHome(Root));
                if (pcTorch != null) { Torch(0, 1); Say("RESULT device " + ResultDevice); }
                Say("RESULT path " + Util.Capture(Util.PyInfo(Root, "-c \"import sys; print(sys.executable); print(sys.prefix); print([p for p in sys.path if 'site-packages' in p or p.endswith('app')])\""), 60000));
            }
            catch (InstallError e) { Say("RESULT error " + e.Message); }
            finally { try { logFile.Dispose(); } catch { } }
        }

        /* ---------- 1. game files */
        void Unpack(double p0, double p1)
        {
            Step(p0, "게임 파일을 푸는 중");
            Util.KillUnder(Root, true);
            using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"))
            using (var zip = new ZipArchive(s, ZipArchiveMode.Read))
            {
                int i = 0;
                foreach (ZipArchiveEntry e in zip.Entries)
                {
                    i++;
                    if (e.FullName.EndsWith("/")) continue;
                    string dest = Path.GetFullPath(Path.Combine(Root, e.FullName.Replace('/', '\\')));
                    if (!dest.StartsWith(Path.GetFullPath(Root), StringComparison.OrdinalIgnoreCase)) continue;
                    Directory.CreateDirectory(Path.GetDirectoryName(dest));
                    e.ExtractToFile(dest, true);
                    if (i % 10 == 0) Step(p0 + (p1 - p0) * i / zip.Entries.Count, "게임 파일을 푸는 중");
                }
                Say("게임 파일 " + zip.Entries.Count + "개를 풀었어요");
            }
        }

        /* ---------- 2. Microsoft C++ runtime (PyTorch needs it; most PCs already have it) */
        void VcRuntime(double p0, double p1)
        {
            string sys = Environment.SystemDirectory;
            if (File.Exists(Path.Combine(sys, "msvcp140.dll")) && File.Exists(Path.Combine(sys, "vcruntime140_1.dll"))) return;
            Step(p0, "Microsoft C++ 런타임을 받는 중");
            string exe = Path.Combine(Path.GetTempPath(), "stemrush_vc_redist.x64.exe");
            Download(Cfg.VcUrl, exe, p0, p0 + (p1 - p0) * 0.6, "Microsoft C++ 런타임");
            Step(p0 + (p1 - p0) * 0.6, "Microsoft C++ 런타임 설치 중 (권한을 물어보면 '예'를 눌러 주세요)");
            try
            {
                var psi = new ProcessStartInfo(exe, "/install /quiet /norestart");
                psi.UseShellExecute = true;
                psi.Verb = "runas";
                using (var p = Process.Start(psi)) p.WaitForExit();
                Say("Microsoft C++ 런타임을 설치했어요");
            }
            catch (Exception e)
            {
                Say("Microsoft C++ 런타임 설치를 건너뛰었어요: " + e.Message);
            }
        }

        /* ---------- 3. Python. One the PC already has (3.12 to 3.14, 64-bit) is used through a venv in the
           install folder, along with its PyTorch when that computes here; otherwise one of our own.
           Returns true when the game runs on the PC's Python. */
        bool Python(double p0, double p1)
        {
            string mark = Path.Combine(PyDir, ".stemrush-python");
            string had = File.Exists(mark) ? File.ReadAllText(mark).Trim() : "";
            if (had == Cfg.PyVer && File.Exists(Path.Combine(PyDir, "python.exe")) && File.Exists(Path.Combine(PyDir, "Scripts", "pip.exe")))
            {
                Say("파이썬 " + Cfg.PyVer + "은 이미 있어요");
                return false;
            }
            if (had.StartsWith("pc ") && Runs("-c \"import sys\""))
            {
                string tm = Path.Combine(PyDir, ".stemrush-torch");
                string t = File.Exists(tm) ? File.ReadAllText(tm).Trim() : "";
                if (t.StartsWith("pc ")) pcTorch = t.Substring(3);
                Say("이 PC의 파이썬을 계속 써요: " + had.Substring(3));
                return true;
            }
            if (Directory.Exists(PyDir)) Step(p0, "예전 파이썬을 지우는 중");
            DropPython();
            PcPython pc = FindPcPython(p0, p0 + (p1 - p0) * 0.6);
            if (pc != null && Venv(pc, p0 + (p1 - p0) * 0.6)) return true;
            if (ProbeOnly) throw new InstallError("probe: 쓸 수 있는 파이썬이 없어요");
            OwnPython(p0, p1);
            return false;
        }

        void DropPython()
        {
            pcTorch = null;
            if (Directory.Exists(PyDir)) Directory.Delete(PyDir, true);
        }

        class PcPython
        {
            public string Exe, Base, Ver, TorchDir, TorchVer, Dev;
            public int Minor, Bits;
            public bool TorchOk;
        }

        // reports what a Python is; with an argument (cuda or cpu) also whether its PyTorch computes
        const string ProbePy =
            "import sys, struct, os\n" +
            "print('PROBE ver', '%d.%d.%d' % sys.version_info[:3])\n" +
            "print('PROBE bits', struct.calcsize('P') * 8)\n" +
            "print('PROBE base', getattr(sys, '_base_executable', '') or sys.executable)\n" +
            "try:\n" +
            "    import importlib.util, importlib.metadata\n" +
            "    s = importlib.util.find_spec('torch')\n" +
            "    if s and s.origin:\n" +
            "        print('PROBE torchdir', os.path.dirname(os.path.dirname(s.origin)))\n" +
            "        print('PROBE torch', importlib.metadata.version('torch'))\n" +
            "except Exception:\n" +
            "    pass\n" +
            "if len(sys.argv) > 1:\n" +
            "    import torch\n" +
            "    ok = sys.argv[1] == 'cuda' and torch.cuda.is_available()\n" +
            "    x = torch.ones(64, device='cuda' if ok else 'cpu')\n" +
            "    print('PROBE dev', torch.cuda.get_device_name(0) if ok else 'CPU', float((x * 2).sum()))\n";

        PcPython FindPcPython(double p0, double p1)
        {
            Step(p0, "이 PC에 있는 파이썬을 찾는 중");
            string script = Path.Combine(Root, "logs", "pyprobe.py");
            File.WriteAllText(script, ProbePy, new UTF8Encoding(false));
            try
            {
                var found = new List<PcPython>();
                var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (string exe in PcPythonPaths())
                {
                    if (Cancelled) throw new InstallError("설치를 멈췄어요");
                    PcPython c = ProbePython(exe, script, null, 30000);
                    if (c == null) continue;
                    if (c.Bits != 64 || c.Minor < Cfg.PyMinMinor || c.Minor > Cfg.PyMaxMinor)
                    {
                        Say("  " + exe + ": 파이썬 " + c.Ver + " (" + c.Bits + "비트, 게임과 안 맞아요)");
                        continue;
                    }
                    if (!seen.Add(c.Base + "|" + c.TorchDir)) continue;
                    Say("  " + exe + ": 파이썬 " + c.Ver + (c.TorchVer != null ? ", PyTorch " + c.TorchVer : ""));
                    found.Add(c);
                }
                if (found.Count == 0)
                {
                    Say("이 PC에 게임과 맞는 파이썬이 없어서 STEMRUSH용 파이썬을 받을게요");
                    return null;
                }
                // the newest Python first; the first PyTorch that really computes here (on the graphics card, for NVIDIA) wins
                found.Sort(delegate (PcPython a, PcPython b) { return b.Minor.CompareTo(a.Minor); });
                int tried = 0;
                foreach (PcPython c in found)
                {
                    if (c.TorchVer == null || tried >= 3) continue;
                    if (!TorchNewEnough(c.TorchVer)) { Say("  PyTorch " + c.TorchVer + "는 너무 옛날 버전이라 안 써요"); continue; }
                    tried++;
                    Step(p0 + (p1 - p0) * 0.5, "이 PC의 PyTorch " + c.TorchVer + "가 되는지 확인하는 중");
                    PcPython t = ProbePython(c.Exe, script, Gpu.Nvidia ? "cuda" : "cpu", 180000);
                    if (t != null && t.Dev != null && (!Gpu.Nvidia || t.Dev != "CPU"))
                    {
                        c.TorchOk = true;
                        c.Dev = t.Dev;
                        return c;
                    }
                    Say("  PyTorch " + c.TorchVer + "는 " + (t == null || t.Dev == null ? "이 PC에서 실행이 안 돼요" : "그래픽카드를 못 써요"));
                }
                return found[0];
            }
            finally { try { File.Delete(script); } catch { } }
        }

        // Pythons this PC already has: registered ones (python.org, Anaconda ...), on PATH, conda's own folders,
        // and the venv the game makes when run from its source folder
        List<string> PcPythonPaths()
        {
            var list = new List<string>();
            foreach (RegistryHive hive in new RegistryHive[] { RegistryHive.CurrentUser, RegistryHive.LocalMachine })
            {
                try
                {
                    using (RegistryKey bk = RegistryKey.OpenBaseKey(hive, RegistryView.Registry64))
                    using (RegistryKey py = bk.OpenSubKey(@"Software\Python"))
                    {
                        if (py == null) continue;
                        foreach (string company in py.GetSubKeyNames())
                        {
                            if (company == "PyLauncher") continue;
                            using (RegistryKey c = py.OpenSubKey(company))
                                foreach (string tag in c.GetSubKeyNames())
                                    using (RegistryKey ip = c.OpenSubKey(tag + @"\InstallPath"))
                                    {
                                        if (ip == null) continue;
                                        string exe = ip.GetValue("ExecutablePath") as string;
                                        string dir = ip.GetValue("") as string;
                                        if (string.IsNullOrEmpty(exe) && !string.IsNullOrEmpty(dir)) exe = Path.Combine(dir, "python.exe");
                                        if (!string.IsNullOrEmpty(exe)) list.Add(exe);
                                    }
                        }
                    }
                }
                catch { }
            }
            string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            list.Add(Path.Combine(home, @".stemrush\venv\Scripts\python.exe"));
            foreach (string d in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
                if (d.Trim().Length > 0) list.Add(Path.Combine(d.Trim(), "python.exe"));
            foreach (string b in new string[] { home, Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData) })
                foreach (string conda in new string[] { "anaconda3", "miniconda3", "miniforge3", "mambaforge" })
                {
                    string cd = Path.Combine(b, conda);
                    if (!Directory.Exists(cd)) continue;
                    list.Add(Path.Combine(cd, "python.exe"));
                    try { foreach (string env in Directory.GetDirectories(Path.Combine(cd, "envs"))) list.Add(Path.Combine(env, "python.exe")); }
                    catch { }
                }
            string ours = Path.GetFullPath(Root).TrimEnd('\\') + "\\";
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var outp = new List<string>();
            foreach (string p in list)
            {
                string f;
                try { f = Path.GetFullPath(Environment.ExpandEnvironmentVariables(p.Trim('"'))); }
                catch { continue; }
                // the Microsoft Store Python (and its WindowsApps aliases) keeps what it writes in its own sandbox
                if (f.IndexOf(@"\WindowsApps\", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                if (f.StartsWith(ours, StringComparison.OrdinalIgnoreCase)) continue;
                if (File.Exists(f) && seen.Add(f)) outp.Add(f);
                if (outp.Count >= 16) break;
            }
            return outp;
        }

        static PcPython ProbePython(string exe, string script, string test, int timeoutMs)
        {
            var psi = new ProcessStartInfo(exe, "-E -X utf8 \"" + script + "\"" + (test != null ? " " + test : ""));
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;
            psi.WorkingDirectory = Path.GetDirectoryName(script);
            string o;
            try { o = Util.Capture(psi, timeoutMs); }
            catch { return null; }
            if (o == null) return null;
            var c = new PcPython { Exe = exe };
            foreach (string raw in o.Split('\n'))
            {
                string l = raw.TrimEnd('\r');
                if (!l.StartsWith("PROBE ")) continue;
                l = l.Substring(6);
                int sp = l.IndexOf(' ');
                if (sp < 0) continue;
                string k = l.Substring(0, sp), v = l.Substring(sp + 1).Trim();
                if (k == "ver") c.Ver = v;
                else if (k == "bits") int.TryParse(v, out c.Bits);
                else if (k == "base") c.Base = v;
                else if (k == "torchdir") c.TorchDir = v;
                else if (k == "torch") c.TorchVer = v;
                else if (k == "dev") { int j = v.LastIndexOf(' '); c.Dev = j > 0 ? v.Substring(0, j) : v; }
            }
            string[] parts = (c.Ver ?? "").Split('.');
            if (parts.Length < 2 || parts[0] != "3" || !int.TryParse(parts[1], out c.Minor)) return null;
            if (string.IsNullOrEmpty(c.Base) || !File.Exists(c.Base)) c.Base = exe;
            return c;
        }

        // 2.4 and newer: built for NumPy 2, which the game's pinned packages use
        static bool TorchNewEnough(string v)
        {
            Match m = Regex.Match(v, @"^(\d+)\.(\d+)");
            if (!m.Success) return false;
            int a = int.Parse(m.Groups[1].Value), b = int.Parse(m.Groups[2].Value);
            return a > 2 || (a == 2 && b >= 4);
        }

        // a venv of the game's own on the PC's Python: the game's packages go in it, the PC's Python stays as it was.
        // The PC's PyTorch comes in through a .pth line, after the venv's own packages
        bool Venv(PcPython pc, double p0)
        {
            Step(p0, "이 PC의 파이썬 " + pc.Ver + "으로 게임 환경을 만드는 중");
            var psi = Util.PyInfo(Root, "-E -m venv \"" + PyDir + "\"");
            psi.FileName = pc.Base;
            int rc;
            try { rc = Util.Run(psi, Say, 600000, SetChild); }
            catch (Exception e) { Say(e.Message); rc = -1; }
            if (rc != 0 || !File.Exists(Path.Combine(PyDir, "Scripts", "python.exe")))
            {
                Say("이 PC의 파이썬으로 게임 환경을 만들지 못했어요 (코드 " + rc + ")");
                DropPython();
                return false;
            }
            WritePth(pc.TorchOk ? pc.TorchDir : null);
            if (!Runs("-m pip --version"))
            {
                Say("이 PC의 파이썬에 pip이 없어요");
                DropPython();
                return false;
            }
            pcTorch = pc.TorchOk ? pc.TorchVer : null;
            File.WriteAllText(Path.Combine(PyDir, ".stemrush-python"), "pc " + pc.Ver + " " + pc.Base);
            Say("이 PC의 파이썬 " + pc.Ver + "을 써요: " + pc.Base);
            return true;
        }

        void WritePth(string torchDir)
        {
            File.WriteAllText(Path.Combine(PyDir, "Lib", "site-packages", "stemrush.pth"),
                App + "\r\n" + (torchDir != null ? torchDir + "\r\n" : ""), new UTF8Encoding(false));
        }

        bool Runs(string args)
        {
            try { return Util.Capture(Util.PyInfo(Root, args), 120000) != null; }
            catch { return false; }
        }

        // python.org's embeddable build in the install folder
        void OwnPython(double p0, double p1)
        {
            string mark = Path.Combine(PyDir, ".stemrush-python");
            string zipPath = Path.Combine(Path.GetTempPath(), "stemrush-python-" + Cfg.PyVer + ".zip");
            Download(Cfg.PyUrl, zipPath, p0, p0 + (p1 - p0) * 0.4, "파이썬 " + Cfg.PyVer);
            ZipFile.ExtractToDirectory(zipPath, PyDir);
            try { File.Delete(zipPath); } catch { }
            // the embeddable build reads its search path from python3XX._pth: let it see site-packages and the game
            File.WriteAllText(Path.Combine(PyDir, "python" + Cfg.PyTag + "._pth"),
                "python" + Cfg.PyTag + ".zip\r\n.\r\nLib\\site-packages\r\n..\\app\r\nimport site\r\n", new UTF8Encoding(false));
            string getPip = Path.Combine(PyDir, "get-pip.py");
            Download(Cfg.GetPipUrl, getPip, p0 + (p1 - p0) * 0.45, p0 + (p1 - p0) * 0.6, "pip");
            Step(p0 + (p1 - p0) * 0.65, "pip 설치 중");
            int rc = Util.Run(Util.PyInfo(Root, "\"" + getPip + "\" --no-warn-script-location"), Say, 600000, SetChild);
            if (rc != 0) throw new InstallError("pip을 설치하지 못했어요 (코드 " + rc + ")");
            File.WriteAllText(mark, Cfg.PyVer);
            Say("파이썬 " + Cfg.PyVer + " 준비 완료");
        }

        /* ---------- 4. PyTorch: CUDA for NVIDIA cards (newest build first), CPU otherwise */
        void Torch(double p0, double p1)
        {
            string mark = Path.Combine(PyDir, ".stemrush-torch");
            if (pcTorch != null)
            {
                Step(p0, "이 PC에 있는 PyTorch를 확인하는 중");
                string dev = TorchWorks(Gpu.Nvidia ? "cuda" : "cpu");
                if (dev != null && (!Gpu.Nvidia || dev != "CPU"))
                {
                    File.WriteAllText(mark, "pc " + pcTorch);
                    ResultDevice = dev;
                    Say("이 PC에 있는 PyTorch " + pcTorch + "를 그대로 써요: " + dev);
                    return;
                }
                Say("이 PC에 있는 PyTorch를 게임에서 못 써서 새로 받을게요");
                WritePth(null);
                pcTorch = null;
                try { File.Delete(mark); } catch { }
            }
            if (File.Exists(mark))
            {
                string had = File.ReadAllText(mark).Trim();
                if (had.StartsWith(Cfg.TorchVer + "+") && Array.IndexOf(Gpu.Flavors, had.Substring(Cfg.TorchVer.Length + 1)) >= 0)
                {
                    string fl0 = had.Substring(Cfg.TorchVer.Length + 1);
                    string dev0 = TorchWorks(fl0);
                    if (dev0 != null && (fl0 == "cpu" || dev0 != "CPU"))
                    {
                        ResultDevice = dev0;
                        Say("PyTorch " + had + "은 이미 있어요: " + dev0);
                        return;
                    }
                }
            }
            if (ProbeOnly) throw new InstallError("probe: PyTorch를 받아야 해요");
            for (int i = 0; i < Gpu.Flavors.Length; i++)
            {
                string fl = Gpu.Flavors[i];
                string label = fl == "cpu" ? "PyTorch (CPU용)" : "PyTorch (NVIDIA CUDA " + fl.Substring(2, 2) + "." + fl.Substring(4) + "용)";
                Step(p0, label + " 받는 중");
                double big = 0;
                int rc = Pip("install --progress-bar raw torch==" + Cfg.TorchVer + "+" + fl + " --index-url " + Cfg.TorchIndex + fl,
                    delegate (long done, long total)
                    {
                        if (total < 50L << 20) return;   // the big wheel is what takes time
                        big = done / (double)total;
                        Step(p0 + (p1 - p0) * 0.95 * big, label + " 받는 중  " + Util.Mb(done) + " / " + Util.Mb(total));
                    }, null);
                if (rc != 0)
                {
                    Say(label + " 설치 실패 (코드 " + rc + ")" + (i + 1 < Gpu.Flavors.Length ? ", 다음 걸로 해 볼게요" : ""));
                    continue;
                }
                Step(p0 + (p1 - p0) * 0.97, "그래픽카드로 계산되는지 확인하는 중");
                string dev = TorchWorks(fl);
                if (dev == null || (fl != "cpu" && dev == "CPU"))
                {
                    Say(label + "이 이 PC에서 그래픽카드를 못 써요" + (i + 1 < Gpu.Flavors.Length ? ", 다음 걸로 해 볼게요" : ""));
                    continue;
                }
                File.WriteAllText(mark, Cfg.TorchVer + "+" + fl);
                ResultDevice = dev;
                Say("PyTorch 준비 완료: " + dev);
                return;
            }
            throw new InstallError("PyTorch를 설치하지 못했어요. 인터넷 연결을 확인하고 다시 설치해 주세요.");
        }

        // "NVIDIA GeForce ..." when CUDA computes, "CPU" when only the CPU does, null when torch fails to load
        string TorchWorks(string fl)
        {
            string code = fl == "cpu"
                ? "import torch; print('DEV', 'CPU', float(torch.ones(4).sum()))"
                : "import torch; ok=torch.cuda.is_available(); x=torch.ones(64, device='cuda') if ok else torch.ones(64); "
                  + "print('DEV', torch.cuda.get_device_name(0) if ok else 'CPU', float((x*2).sum()))";
            string o = Util.Capture(Util.PyInfo(Root, "-c \"" + code + "\""), 180000);
            if (o == null) return null;
            foreach (string line in o.Split('\n'))
                if (line.StartsWith("DEV ")) { string s = line.Substring(4).Trim(); int k = s.LastIndexOf(' '); return k > 0 ? s.Substring(0, k) : s; }
            return null;
        }

        /* ---------- 5. everything else, pinned */
        void Packages(double p0, double p1)
        {
            string req = Path.Combine(App, "requirements.txt"), con = Path.Combine(App, "constraints.txt");
            string mark = Path.Combine(PyDir, ".stemrush-packages");
            string hash = Hash(File.ReadAllText(req) + File.ReadAllText(con));
            if (File.Exists(mark) && File.ReadAllText(mark).Trim() == hash)
            {
                Say("나머지 패키지는 이미 맞춰져 있어요");
                return;
            }
            Step(p0, "음원 분석 패키지 받는 중");
            int seen = 0;
            Action<string> count = delegate (string l)
            {
                if (l.StartsWith("Downloading") || l.StartsWith("Using cached") || l.StartsWith("Collecting"))
                {
                    seen++;
                    Step(p0 + (p1 - p0) * Math.Min(0.9, seen / 120.0), "음원 분석 패키지 받는 중 (" + Math.Min(seen / 2, 56) + "/56)");
                }
            };
            int rc = Pip("install --progress-bar raw -r \"" + req + "\" -c \"" + con + "\"", null, count);
            if (rc != 0) throw new InstallError("패키지를 설치하지 못했어요 (코드 " + rc + "). 인터넷 연결을 확인하고 다시 설치해 주세요.");
            // Demucs itself without its dependency list (it asks for torchaudio, which the game doesn't use)
            var pins = new List<string>();
            foreach (string line in File.ReadAllLines(con))
                foreach (string n in new string[] { "demucs==", "openunmix==", "dora-search==" })
                    if (line.Trim().StartsWith(n)) pins.Add(line.Trim());
            Step(p0 + (p1 - p0) * 0.92, "Demucs 설치 중");
            rc = Pip("install --no-deps " + string.Join(" ", pins.ToArray()), null, null);
            if (rc != 0) throw new InstallError("Demucs를 설치하지 못했어요 (코드 " + rc + ")");
            File.WriteAllText(mark, hash);
            Say("패키지 준비 완료");
        }

        /* ---------- 6. the stem separation model (about 80MB), so the first song doesn't wait for it */
        void Model(double p0, double p1)
        {
            Step(p0, "음원 분리 모델 받는 중 (약 80MB)");
            int rc = Util.Run(Util.PyInfo(Root, "-c \"from demucs.pretrained import get_model; get_model('htdemucs_6s'); print('model ok')\""),
                delegate (string l) { if (l.IndexOf('%') < 0) Say(l); }, 900000, SetChild);
            if (rc != 0) Say("모델은 첫 곡을 만들 때 받을게요");
        }

        /* ---------- 7. does the game import? */
        void Check(double p0, double p1)
        {
            Step(p0, "마지막 확인 중");
            string o = Util.Capture(Util.PyInfo(Root,
                "-c \"import fastapi, uvicorn, yt_dlp, librosa, soundfile, imageio_ffmpeg, PIL, segno, numba, webview, demucs.pretrained; "
                + "import numpy, torch; torch.from_numpy(numpy.ones(4)).sum(); "
                + "import rhythm.analyze, rhythm.chartgen, rhythm.fetch; print('READY')\""), 300000);
            if (o == null || o.IndexOf("READY") < 0) throw new InstallError("설치는 됐는데 게임이 시작되지 않아요. logs\\install.log를 보내 주세요.");
            Say("게임 모듈 확인 완료");
        }

        /* ---------- shortcuts and the Apps list entry */
        void Register()
        {
            string exe = Path.Combine(Root, "STEMRUSH.exe");
            try
            {
                Util.Shortcut(Util.DesktopLink, exe, "", exe, "유튜브 노래로 채보를 만들어 치는 리듬게임");
                Util.Shortcut(Path.Combine(Util.MenuDir, "STEMRUSH.lnk"), exe, "", exe, "유튜브 노래로 채보를 만들어 치는 리듬게임");
                Util.Shortcut(Path.Combine(Util.MenuDir, "STEMRUSH 휴대폰으로도 하기.lnk"), exe, "--lan", exe, "같은 Wi-Fi의 휴대폰에서도 접속할 수 있게 켜기");
            }
            catch (Exception e) { Say("바로가기를 만들지 못했어요: " + e.Message); }
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(Cfg.UninstKey))
            {
                k.SetValue("DisplayName", "STEMRUSH");
                k.SetValue("DisplayVersion", Cfg.Version);
                k.SetValue("Publisher", "STEMRUSH");
                k.SetValue("DisplayIcon", exe);
                k.SetValue("InstallLocation", Root);
                k.SetValue("UninstallString", "\"" + exe + "\" --uninstall");
                k.SetValue("NoModify", 1, RegistryValueKind.DWord);
                k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                k.SetValue("EstimatedSize", (int)(DirSize(Root) / 1024), RegistryValueKind.DWord);
            }
            Say("바로가기와 앱 목록 등록 완료");
        }

        static long DirSize(string d)
        {
            long n = 0;
            try { foreach (string f in Directory.EnumerateFiles(d, "*", SearchOption.AllDirectories)) try { n += new FileInfo(f).Length; } catch { } }
            catch { }
            return n;
        }

        /* ---------- helpers */
        void SetChild(Process p) { Child = p; }

        static readonly Regex Raw = new Regex(@"^Progress (\d+) of (\d+)");

        int Pip(string args, Action<long, long> onBytes, Action<string> onLine)
        {
            if (Cancelled) throw new InstallError("설치를 멈췄어요");
            Action<string> handle = delegate (string l)
            {
                Match m = Raw.Match(l);
                if (m.Success) { if (onBytes != null) onBytes(long.Parse(m.Groups[1].Value), long.Parse(m.Groups[2].Value)); return; }
                Say(l);
                if (onLine != null) onLine(l);
            };
            int rc = Util.Run(Util.PyInfo(Root, "-m pip " + args), handle, -1, SetChild);
            if (rc == 2 && args.Contains("--progress-bar raw"))   // an old pip without the raw progress option
                rc = Util.Run(Util.PyInfo(Root, "-m pip " + args.Replace("--progress-bar raw", "")), handle, -1, SetChild);
            if (Cancelled) throw new InstallError("설치를 멈췄어요");
            return rc;
        }

        void Download(string url, string path, double p0, double p1, string label)
        {
            if (Cancelled) throw new InstallError("설치를 멈췄어요");
            Say(label + " 받는 중: " + url);
            Exception err = null;
            using (var done = new ManualResetEvent(false))
            using (var wc = new WebClient())
            {
                wc.Headers.Add("User-Agent", "STEMRUSH-Setup/" + Cfg.Version);
                wc.DownloadProgressChanged += delegate (object s, DownloadProgressChangedEventArgs e)
                {
                    if (e.TotalBytesToReceive > 0)
                        Step(p0 + (p1 - p0) * e.BytesReceived / (double)e.TotalBytesToReceive,
                            label + " 받는 중  " + Util.Mb(e.BytesReceived) + " / " + Util.Mb(e.TotalBytesToReceive));
                };
                wc.DownloadFileCompleted += delegate (object s, System.ComponentModel.AsyncCompletedEventArgs e) { err = e.Error; done.Set(); };
                wc.DownloadFileAsync(new Uri(url), path + ".part");
                while (!done.WaitOne(300))
                    if (Cancelled) { wc.CancelAsync(); }
            }
            if (Cancelled) throw new InstallError("설치를 멈췄어요");
            if (err != null) throw new InstallError(label + "을(를) 받지 못했어요: " + err.Message);
            if (File.Exists(path)) File.Delete(path);
            File.Move(path + ".part", path);
        }

        static string Hash(string s)
        {
            using (var h = SHA256.Create())
                return BitConverter.ToString(h.ComputeHash(Encoding.UTF8.GetBytes(s))).Replace("-", "").Substring(0, 16);
        }
    }

    /* ------------------------------------------------------------------ window */
    class SetupForm : Form
    {
        static readonly Color Bg = Color.FromArgb(20, 20, 26), Card = Color.FromArgb(32, 32, 40),
            Text1 = Color.FromArgb(242, 242, 247), Text2 = Color.FromArgb(160, 160, 172), Accent = Color.FromArgb(255, 55, 95);

        readonly GpuInfo gpu;
        string root;
        readonly bool auto, shortcutsAllowed;
        Label pathLbl, statusLbl, gpuLbl, sizeLbl;
        ProgressBar bar;
        TextBox logBox;
        Button goBtn, closeBtn, pathBtn;
        CheckBox deskChk;
        Installer job;
        bool running, finished;
        public int ExitCode = 0;

        public SetupForm(GpuInfo g, string dir, bool auto, bool shortcutsAllowed)
        {
            gpu = g; root = dir; this.auto = auto; this.shortcutsAllowed = shortcutsAllowed;
            Text = "STEMRUSH 설치";
            Font = new Font("Malgun Gothic", 9.5f);
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96f, 96f);
            ClientSize = new Size(620, 520);
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Bg; ForeColor = Text1;
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            var title = new Label { Text = "STEMRUSH", Font = new Font("Segoe UI", 24f, FontStyle.Bold), AutoSize = true, Location = new Point(28, 22), ForeColor = Text1 };
            var sub = new Label { Text = "유튜브 노래를 악기별로 나눠서 채보를 만들고 바로 치는 리듬게임", AutoSize = true, Location = new Point(31, 70), ForeColor = Text2 };
            Controls.Add(title); Controls.Add(sub);

            var card = new Panel { Location = new Point(28, 104), Size = new Size(564, 128), BackColor = Card };
            Controls.Add(card);
            card.Controls.Add(Key("그래픽카드", 14));
            gpuLbl = Val(gpu.Describe(), 14); card.Controls.Add(gpuLbl);
            card.Controls.Add(Key("설치 위치", 50));
            pathLbl = Val(root, 50); pathLbl.Width = 360; pathLbl.AutoEllipsis = true; card.Controls.Add(pathLbl);
            pathBtn = Flat("바꾸기", new Point(478, 45), new Size(70, 28), Color.FromArgb(52, 52, 62));
            pathBtn.Click += delegate { PickDir(); };
            card.Controls.Add(pathBtn);
            card.Controls.Add(Key("받을 용량", 86));
            sizeLbl = Val(gpu.DownloadSize, 86); card.Controls.Add(sizeLbl);

            deskChk = new CheckBox { Text = "바탕화면에 바로가기 만들기", Checked = true, AutoSize = true, Location = new Point(30, 246), ForeColor = Text1, Visible = shortcutsAllowed };
            Controls.Add(deskChk);

            statusLbl = new Label { Text = "설치를 누르면 필요한 것들을 받아서 이 PC에 맞게 설치해요. 관리자 권한은 필요 없어요.", Location = new Point(28, 280), Size = new Size(564, 22), ForeColor = Text2, AutoEllipsis = true };
            Controls.Add(statusLbl);
            bar = new ProgressBar { Location = new Point(28, 306), Size = new Size(564, 10), Maximum = 1000, Style = ProgressBarStyle.Continuous };
            Controls.Add(bar);
            logBox = new TextBox
            {
                Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical, WordWrap = false,
                Location = new Point(28, 328), Size = new Size(564, 120), BackColor = Color.FromArgb(12, 12, 16), ForeColor = Text2,
                BorderStyle = BorderStyle.None, Font = new Font("Consolas", 8.5f)
            };
            Controls.Add(logBox);

            goBtn = Flat(File.Exists(Util.PyExe(root)) ? "업데이트" : "설치", new Point(436, 466), new Size(156, 38), Accent);
            goBtn.Font = new Font("Malgun Gothic", 10.5f, FontStyle.Bold);
            goBtn.Click += delegate { if (finished) Launch(); else Start(); };
            closeBtn = Flat("닫기", new Point(328, 466), new Size(96, 38), Color.FromArgb(52, 52, 62));
            closeBtn.Click += delegate { Close(); };
            Controls.Add(goBtn); Controls.Add(closeBtn);
            AcceptButton = goBtn;

            FormClosing += OnClosing;
            if (auto) Shown += delegate { Start(); };
        }

        Label Key(string t, int y) { return new Label { Text = t, Location = new Point(16, y + 3), AutoSize = true, ForeColor = Text2 }; }
        Label Val(string t, int y) { return new Label { Text = t, Location = new Point(110, y + 3), Size = new Size(440, 20), ForeColor = Text1, AutoEllipsis = true }; }

        static Button Flat(string text, Point at, Size size, Color bg)
        {
            var b = new Button { Text = text, Location = at, Size = size, FlatStyle = FlatStyle.Flat, BackColor = bg, ForeColor = Color.White, Cursor = Cursors.Hand };
            b.FlatAppearance.BorderSize = 0;
            return b;
        }

        void PickDir()
        {
            using (var d = new FolderBrowserDialog())
            {
                d.Description = "STEMRUSH를 설치할 폴더를 고르세요. 안에 STEMRUSH 폴더를 만들어요.";
                if (d.ShowDialog(this) != DialogResult.OK) return;
                string p = d.SelectedPath;
                if (!p.TrimEnd('\\').EndsWith("STEMRUSH", StringComparison.OrdinalIgnoreCase)) p = Path.Combine(p, "STEMRUSH");
                if (p.Length > 80)
                {
                    MessageBox.Show(this, "폴더 경로가 너무 길어요. PyTorch 파일 이름이 길어서 Windows 경로 길이 제한에 걸릴 수 있어요.\n더 짧은 곳을 골라 주세요.", "STEMRUSH 설치");
                    return;
                }
                root = p;
                pathLbl.Text = root;
                goBtn.Text = File.Exists(Util.PyExe(root)) ? "업데이트" : "설치";
            }
        }

        void Start()
        {
            if (running) return;
            running = true;
            goBtn.Enabled = pathBtn.Enabled = deskChk.Enabled = false;
            closeBtn.Text = "멈추기";
            job = new Installer
            {
                Root = root, Gpu = gpu, Shortcuts = shortcutsAllowed,
                Log = delegate (string s) { Ui(delegate { AppendLog(s); }); },
                Progress = delegate (double p, string s) { Ui(delegate { bar.Value = (int)Math.Max(0, Math.Min(1000, p * 1000)); statusLbl.Text = s; }); },
            };
            bool desk = deskChk.Checked;
            var t = new Thread(delegate ()
            {
                string fail = null;
                try { job.Run(); }
                catch (InstallError e) { fail = e.Message; }
                catch (Exception e) { fail = "설치 중 문제가 생겼어요: " + e.Message; job.Log(e.ToString()); }
                if (fail == null && !desk) try { File.Delete(Util.DesktopLink); } catch { }
                Ui(delegate { Done(fail); });
            });
            t.IsBackground = true;
            t.Start();
        }

        void Done(string fail)
        {
            running = false;
            closeBtn.Text = "닫기";
            if (fail != null)
            {
                ExitCode = 1;
                statusLbl.Text = fail;
                statusLbl.ForeColor = Color.FromArgb(255, 214, 10);
                AppendLog("실패: " + fail);
                goBtn.Text = "다시 시도";
                goBtn.Enabled = pathBtn.Enabled = deskChk.Enabled = true;
                if (auto) Close();
                return;
            }
            finished = true;
            bar.Value = 1000;
            statusLbl.ForeColor = Text1;
            statusLbl.Text = job.ResultDevice != "" && job.ResultDevice != "CPU"
                ? "설치를 마쳤어요. 음원은 " + job.ResultDevice + "로 나눠요."
                : "설치를 마쳤어요. 음원은 CPU로 나눠요 (곡마다 몇 분 걸려요).";
            goBtn.Text = "STEMRUSH 열기";
            goBtn.Enabled = true;
            if (auto) Close();
        }

        void Launch()
        {
            try { Process.Start(new ProcessStartInfo(Path.Combine(root, "STEMRUSH.exe")) { UseShellExecute = true, WorkingDirectory = root }); } catch { }
            Close();
        }

        void AppendLog(string s)
        {
            if (logBox.TextLength > 60000) logBox.Text = logBox.Text.Substring(30000);
            logBox.AppendText(s + "\r\n");
        }

        void Ui(MethodInvoker f)
        {
            if (IsDisposed) return;
            try { BeginInvoke(f); } catch { }
        }

        void OnClosing(object sender, FormClosingEventArgs e)
        {
            if (!running) return;
            if (!auto && MessageBox.Show(this, "설치를 멈출까요? 다음에 다시 실행하면 이어서 설치해요.", "STEMRUSH 설치", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
            {
                e.Cancel = true;
                return;
            }
            job.Cancelled = true;
            Process c = job.Child;
            if (c != null) try { Util.KillTree(c.Id); } catch { }
            ExitCode = 2;
        }

        public void Snapshot(string png)
        {
            // drawn off screen, for checking the layout without anyone watching
            StartPosition = FormStartPosition.Manual;
            Location = new Point(-4000, -4000);
            ShowInTaskbar = false;
            Show();
            Application.DoEvents();
            AppendLog("STEMRUSH 1.0.0 설치 시작");
            Application.DoEvents();
            using (var bmp = new Bitmap(Width, Height))
            {
                DrawToBitmap(bmp, new Rectangle(0, 0, Width, Height));
                bmp.Save(png);
            }
        }
    }

    static class SetupMain
    {
        [STAThread]
        static int Main(string[] args)
        {
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12 | (SecurityProtocolType)12288;   // TLS 1.2 + 1.3
            Util.DpiAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            string dir = null, snap = null, probe = null;
            bool auto = false, shortcuts = true;
            foreach (string a in args)
            {
                if (a.StartsWith("/dir=", StringComparison.OrdinalIgnoreCase)) dir = a.Substring(5).Trim('"');
                else if (a.Equals("/auto", StringComparison.OrdinalIgnoreCase)) auto = true;
                else if (a.Equals("/noshortcuts", StringComparison.OrdinalIgnoreCase)) shortcuts = false;
                else if (a.StartsWith("/snapshot=", StringComparison.OrdinalIgnoreCase)) snap = a.Substring(10).Trim('"');
                else if (a.StartsWith("/probe=", StringComparison.OrdinalIgnoreCase)) probe = a.Substring(7).Trim('"');
            }
            if (dir == null)
            {
                try
                {
                    using (RegistryKey k = Registry.CurrentUser.OpenSubKey(Cfg.UninstKey))
                        if (k != null) dir = k.GetValue("InstallLocation") as string;
                }
                catch { }
            }
            if (probe != null)
            {
                new Installer { Root = Path.GetFullPath(probe), Gpu = GpuInfo.Detect() }.Probe();
                return 0;
            }
            if (string.IsNullOrEmpty(dir)) dir = Cfg.DefaultRoot;
            var form = new SetupForm(GpuInfo.Detect(), Path.GetFullPath(dir), auto, shortcuts);
            if (snap != null) { form.Snapshot(snap); return 0; }
            Application.Run(form);
            return form.ExitCode;
        }
    }
}
