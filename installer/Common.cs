// Shared by the installer (Setup.cs) and the launcher (Launcher.cs).
// Built with the C# 5 compiler that ships with Windows (.NET Framework 4.x), so no newer syntax.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace Stemrush
{
    static class Cfg
    {
        public const string AppName = "STEMRUSH";
        public const string Version = "1.1.0";
        // the game page; this PC's program does the work behind it
        public const string WebUrl = "https://ljaegeon10.github.io/STEMRUSH/";
        public const string PyVer = "3.14.8";
        public const string PyTag = "314";
        // a Python already on the PC is used (in a venv of the game's own) when it's 3.12 to 3.14, 64-bit:
        // the versions the pinned packages have wheels for
        public const int PyMinMinor = 12, PyMaxMinor = 14;
        public const string GetPipUrl = "https://bootstrap.pypa.io/get-pip.py";
        public const string TorchVer = "2.11.0";
        public const string TorchIndex = "https://download.pytorch.org/whl/";
        public const string VcUrl = "https://aka.ms/vs/17/release/vc_redist.x64.exe";
        public const string UninstKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\STEMRUSH";
        public const int Port = 8765;

        public static string PyUrl
        {
            get { return "https://www.python.org/ftp/python/" + PyVer + "/python-" + PyVer + "-embed-amd64.zip"; }
        }

        public static string DefaultRoot
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), AppName); }
        }
    }

    static class Util
    {
        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        public static void DpiAware()
        {
            try { SetProcessDPIAware(); } catch { }
        }

        // the game's python.exe: our own Python's, or the venv's made from a Python the PC already had
        public static string PyExe(string root)
        {
            string own = Path.Combine(root, "python", "python.exe");
            return File.Exists(own) ? own : Path.Combine(root, "python", "Scripts", "python.exe");
        }

        // the PC's Python folder a venv install runs on, or null for our own Python
        public static string VenvHome(string root)
        {
            try
            {
                foreach (string line in File.ReadAllLines(Path.Combine(root, "python", "pyvenv.cfg")))
                {
                    int i = line.IndexOf('=');
                    if (i > 0 && line.Substring(0, i).Trim().Equals("home", StringComparison.OrdinalIgnoreCase)) return line.Substring(i + 1).Trim();
                }
            }
            catch { }
            return null;
        }

        // python.exe with UTF-8 everywhere and no pip nagging
        public static ProcessStartInfo PyInfo(string root, string args)
        {
            var psi = new ProcessStartInfo(PyExe(root), args);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;
            psi.WorkingDirectory = Path.Combine(root, "app");
            if (!Directory.Exists(psi.WorkingDirectory)) psi.WorkingDirectory = root;
            var env = psi.EnvironmentVariables;
            env["PYTHONUTF8"] = "1";
            env["PYTHONIOENCODING"] = "utf-8";
            env["PYTHONUNBUFFERED"] = "1";
            env["PYTHONNOUSERSITE"] = "1";
            env["PIP_DISABLE_PIP_VERSION_CHECK"] = "1";
            env["PIP_NO_WARN_SCRIPT_LOCATION"] = "1";
            env.Remove("PYTHONHOME");   // set for some other Python on this PC, they'd point the game's at the wrong files
            env.Remove("PYTHONPATH");
            string pyDir = Path.Combine(root, "python");
            env["PATH"] = pyDir + ";" + Path.Combine(pyDir, "Scripts") + ";" + (env["PATH"] ?? "");
            return psi;
        }

        // runs a process, handing every output line (split on \r too, so progress bars come through) to onLine
        public static int Run(ProcessStartInfo psi, Action<string> onLine, int timeoutMs, Action<Process> started)
        {
            using (var p = Process.Start(psi))
            {
                if (started != null) started(p);
                var t1 = new Thread(delegate () { Pump(p.StandardOutput, onLine); });
                var t2 = new Thread(delegate () { Pump(p.StandardError, onLine); });
                t1.IsBackground = t2.IsBackground = true;
                t1.Start(); t2.Start();
                if (!p.WaitForExit(timeoutMs < 0 ? int.MaxValue : timeoutMs))
                {
                    KillTree(p.Id);
                    return -999;
                }
                p.WaitForExit();
                t1.Join(3000); t2.Join(3000);
                return p.ExitCode;
            }
        }

        static void Pump(StreamReader r, Action<string> onLine)
        {
            var sb = new StringBuilder();
            var buf = new char[4096];
            int n;
            try
            {
                while ((n = r.Read(buf, 0, buf.Length)) > 0)
                {
                    for (int i = 0; i < n; i++)
                    {
                        char c = buf[i];
                        if (c == '\r' || c == '\n')
                        {
                            if (sb.Length > 0 && onLine != null) onLine(sb.ToString());
                            sb.Length = 0;
                        }
                        else sb.Append(c);
                    }
                }
                if (sb.Length > 0 && onLine != null) onLine(sb.ToString());
            }
            catch { }
        }

        public static string Capture(ProcessStartInfo psi, int timeoutMs)
        {
            var sb = new StringBuilder();
            object lk = new object();
            int rc = Run(psi, delegate (string l) { lock (lk) sb.AppendLine(l); }, timeoutMs, null);
            lock (lk) return rc == 0 ? sb.ToString() : null;
        }

        public static void KillTree(int pid)
        {
            try
            {
                var psi = new ProcessStartInfo("taskkill", "/PID " + pid + " /T /F");
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                using (var p = Process.Start(psi)) p.WaitForExit(8000);
            }
            catch { }
        }

        // stop the game (launcher, server) if it runs from this folder, so its files can be replaced
        public static void KillUnder(string root, bool sparingSelf)
        {
            string pre = Path.GetFullPath(root).TrimEnd('\\') + "\\";
            int me = Process.GetCurrentProcess().Id;
            var pids = new List<int>();
            try
            {
                using (var s = new ManagementObjectSearcher("SELECT ProcessId, ExecutablePath FROM Win32_Process"))
                {
                    foreach (ManagementObject o in s.Get())
                    {
                        string path = o["ExecutablePath"] as string;
                        int pid = Convert.ToInt32(o["ProcessId"]);
                        if (path == null || (sparingSelf && pid == me)) continue;
                        if (path.StartsWith(pre, StringComparison.OrdinalIgnoreCase)) pids.Add(pid);
                    }
                }
            }
            catch { }
            foreach (int pid in pids)
            {
                try { Process.GetProcessById(pid).Kill(); } catch { }
            }
            if (pids.Count > 0) Thread.Sleep(800);
        }

        public static void Shortcut(string lnk, string target, string args, string icon, string desc)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(lnk));
            Type t = Type.GetTypeFromProgID("WScript.Shell");
            object sh = Activator.CreateInstance(t);
            object sc = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, sh, new object[] { lnk });
            Type st = sc.GetType();
            st.InvokeMember("TargetPath", BindingFlags.SetProperty, null, sc, new object[] { target });
            st.InvokeMember("Arguments", BindingFlags.SetProperty, null, sc, new object[] { args ?? "" });
            st.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, sc, new object[] { Path.GetDirectoryName(target) });
            st.InvokeMember("IconLocation", BindingFlags.SetProperty, null, sc, new object[] { icon + ",0" });
            st.InvokeMember("Description", BindingFlags.SetProperty, null, sc, new object[] { desc ?? "" });
            st.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
            Marshal.FinalReleaseComObject(sc);
            Marshal.FinalReleaseComObject(sh);
        }

        public static string DesktopLink
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "STEMRUSH.lnk"); }
        }

        public static string MenuDir
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "STEMRUSH"); }
        }

        public static string Mb(long bytes)
        {
            if (bytes >= 1L << 30) return (bytes / (double)(1L << 30)).ToString("0.00") + "GB";
            return (bytes / (double)(1L << 20)).ToString("0") + "MB";
        }
    }
}
