// Keeps app/ current from a signed update bundle (made by installer/publish.py, format in
// installer/updates.py). A bundle is used only if its signature matches the public key built into
// this exe and it is newer than what is installed; every file is checked against its SHA-256
// before anything in app/ is touched. Songs in app/data are never part of it.
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Cache;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Stemrush
{
    class UpdateFile
    {
        public string Sha, Path;
        public long Size;
    }

    class UpdatePlan
    {
        public long Seq;
        public string Version = "";
        public byte[] Body;
        public readonly List<UpdateFile> All = new List<UpdateFile>();
        public readonly List<UpdateFile> Changed = new List<UpdateFile>();
        public readonly List<string> Removed = new List<string>();
        public bool NeedsRestart, NeedsPip;
    }

    static class Updater
    {
        // the only places an update may write to, all under app/
        static readonly Regex SafePath = new Regex(@"^(server\.py|window\.py|requirements\.txt|constraints\.txt|README\.md|update\.json|(rhythm|static)(/[A-Za-z0-9_][A-Za-z0-9_.-]*)+)$");
        static readonly Regex Hex = new Regex("^[0-9a-f]{64}$");

        static Updater()
        {
            try { ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12; } catch { }
        }

        public static string BaseUrl(string root)
        {
            try
            {
                string j = File.ReadAllText(System.IO.Path.Combine(root, "app", "update.json"));
                Match m = Regex.Match(j, "\"url\"\\s*:\\s*\"([^\"]*)\"");
                string u = m.Success ? m.Groups[1].Value.Trim().TrimEnd('/') : "";
                if (u.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
                    || u.StartsWith("http://127.0.0.1:", StringComparison.OrdinalIgnoreCase)
                    || u.StartsWith("http://localhost:", StringComparison.OrdinalIgnoreCase)) return u;
            }
            catch { }
            return null;
        }

        public static long LocalSeq(string root)
        {
            try { return long.Parse(File.ReadAllLines(System.IO.Path.Combine(root, "app", "version.txt"))[0].Trim()); }
            catch { return 0; }
        }

        static byte[] Get(string url, int timeoutMs, long max)
        {
            var rq = (HttpWebRequest)WebRequest.Create(url);
            rq.Timeout = timeoutMs;
            rq.ReadWriteTimeout = timeoutMs;
            rq.UserAgent = "STEMRUSH-updater";
            rq.CachePolicy = new RequestCachePolicy(RequestCacheLevel.NoCacheNoStore);
            rq.AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate;
            using (var rs = (HttpWebResponse)rq.GetResponse())
            using (var s = rs.GetResponseStream())
            using (var ms = new MemoryStream())
            {
                var buf = new byte[65536];
                int n;
                while ((n = s.Read(buf, 0, buf.Length)) > 0)
                {
                    ms.Write(buf, 0, n);
                    if (ms.Length > max) throw new IOException("받은 파일이 예상보다 커요: " + url);
                }
                return ms.ToArray();
            }
        }

        static bool Verify(byte[] body, byte[] sig)
        {
            var csp = new CspParameters(24);   // PROV_RSA_AES, the provider that does SHA-256
            csp.Flags = CspProviderFlags.CreateEphemeralKey;
            using (var rsa = new RSACryptoServiceProvider(csp))
            {
                rsa.PersistKeyInCsp = false;
                rsa.FromXmlString(UpdateKey.Xml);
                return rsa.VerifyData(body, CryptoConfig.MapNameToOID("SHA256"), sig);
            }
        }

        static string Hash(Stream s)
        {
            using (var h = SHA256.Create()) return BitConverter.ToString(h.ComputeHash(s)).Replace("-", "").ToLowerInvariant();
        }

        static string HashBytes(byte[] b)
        {
            using (var ms = new MemoryStream(b)) return Hash(ms);
        }

        static string HashFile(string p)
        {
            try { using (var f = File.OpenRead(p)) return Hash(f); }
            catch { return null; }
        }

        static string Local(string app, string rel)
        {
            return System.IO.Path.Combine(app, rel.Replace('/', '\\'));
        }

        static void Parse(byte[] body, UpdatePlan plan)
        {
            string[] lines = Encoding.ASCII.GetString(body).Split('\n');
            if (lines.Length < 3 || lines[0] != "STEMRUSH-UPDATE 1") throw new InvalidDataException("모르는 업데이트 형식이에요");
            foreach (string line in lines)
            {
                if (line.StartsWith("seq ")) plan.Seq = long.Parse(line.Substring(4));
                else if (line.StartsWith("version ")) plan.Version = line.Substring(8);
                else if (line.StartsWith("file "))
                {
                    string[] p = line.Split(new char[] { ' ' }, 4);
                    if (p.Length != 4 || !Hex.IsMatch(p[1]) || !SafePath.IsMatch(p[3]) || p[3].Contains(".."))
                        throw new InvalidDataException("업데이트에 이상한 파일 이름이 있어요: " + line);
                    plan.All.Add(new UpdateFile { Sha = p[1], Size = long.Parse(p[2]), Path = p[3] });
                }
            }
            if (plan.Seq <= 0 || plan.All.Count == 0) throw new InvalidDataException("비어 있는 업데이트예요");
        }

        static List<string> Listed(byte[] body)
        {
            var o = new List<string>();
            foreach (string line in Encoding.ASCII.GetString(body).Split('\n'))
            {
                string[] p = line.Split(new char[] { ' ' }, 4);
                if (p.Length == 4 && p[0] == "file" && SafePath.IsMatch(p[3]) && !p[3].Contains("..")) o.Add(p[3]);
            }
            return o;
        }

        static bool NeedsServer(string rel)
        {
            return rel.EndsWith(".py", StringComparison.OrdinalIgnoreCase) || rel == "requirements.txt" || rel == "constraints.txt";
        }

        /* reads the bundle and works out what would change; null when there is nothing newer
           (or updates are off because update.json has no address) */
        public static UpdatePlan Check(string root, int timeoutMs)
        {
            string url = BaseUrl(root);
            if (url == null) return null;
            byte[] raw = Get(url + "/latest.txt?t=" + DateTime.UtcNow.Ticks, timeoutMs, 1 << 20);
            int nl = Array.IndexOf(raw, (byte)'\n');
            if (nl < 0) throw new InvalidDataException("업데이트 파일이 이상해요");
            byte[] sig = Convert.FromBase64String(Encoding.ASCII.GetString(raw, 0, nl).Trim());
            var plan = new UpdatePlan();
            plan.Body = new byte[raw.Length - nl - 1];
            Buffer.BlockCopy(raw, nl + 1, plan.Body, 0, plan.Body.Length);
            if (!Verify(plan.Body, sig)) throw new InvalidDataException("서명이 맞지 않는 업데이트라 쓰지 않았어요");
            Parse(plan.Body, plan);
            if (plan.Seq <= LocalSeq(root)) return null;
            string app = System.IO.Path.Combine(root, "app");
            var now = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (UpdateFile f in plan.All)
            {
                now.Add(f.Path);
                if (HashFile(Local(app, f.Path)) != f.Sha) plan.Changed.Add(f);
            }
            try
            {   // files the installed version had and this one doesn't
                foreach (string rel in Listed(File.ReadAllBytes(System.IO.Path.Combine(app, "update-manifest.txt"))))
                    if (!now.Contains(rel) && File.Exists(Local(app, rel))) plan.Removed.Add(rel);
            }
            catch { }
            foreach (UpdateFile f in plan.Changed)
            {
                if (NeedsServer(f.Path)) plan.NeedsRestart = true;
                if (f.Path == "requirements.txt" || f.Path == "constraints.txt") plan.NeedsPip = true;
            }
            foreach (string rel in plan.Removed) if (NeedsServer(rel)) plan.NeedsRestart = true;
            return plan;
        }

        /* downloads every changed file and checks it, and only then copies them into app/ */
        public static void Apply(string root, UpdatePlan plan, int timeoutMs)
        {
            string url = BaseUrl(root);
            if (url == null) throw new InvalidOperationException("업데이트 주소가 없어요");
            string app = System.IO.Path.Combine(root, "app"), stage = System.IO.Path.Combine(root, "update-staging");
            try { if (Directory.Exists(stage)) Directory.Delete(stage, true); } catch { }
            Directory.CreateDirectory(stage);
            try
            {
                foreach (UpdateFile f in plan.Changed)
                {
                    string got = System.IO.Path.Combine(stage, f.Sha);
                    if (File.Exists(got)) continue;
                    byte[] b = Get(url + "/files/" + f.Sha, timeoutMs, f.Size);
                    if (b.LongLength != f.Size || HashBytes(b) != f.Sha) throw new InvalidDataException("받은 파일이 손상됐어요: " + f.Path);
                    File.WriteAllBytes(got, b);
                }
                foreach (UpdateFile f in plan.Changed)
                {
                    string dest = Local(app, f.Path);
                    Directory.CreateDirectory(System.IO.Path.GetDirectoryName(dest));
                    File.Copy(System.IO.Path.Combine(stage, f.Sha), dest, true);
                }
                foreach (string rel in plan.Removed)
                    try { File.Delete(Local(app, rel)); } catch { }
                File.WriteAllBytes(System.IO.Path.Combine(app, "update-manifest.txt"), plan.Body);
                File.WriteAllText(System.IO.Path.Combine(app, "version.txt"), plan.Seq + "\n" + plan.Version + "\n");
            }
            finally
            {
                try { Directory.Delete(stage, true); } catch { }
            }
        }

        /* new Python packages the update asks for (only while the game server is off: Windows locks
           the files of packages in use) */
        public static int Pip(string root)
        {
            var psi = Util.PyInfo(root, "-m pip install --quiet -r requirements.txt -c constraints.txt");
            return Util.Run(psi, null, 20 * 60 * 1000, null);
        }

        public static void Log(string root, string msg)
        {
            try
            {
                string dir = System.IO.Path.Combine(root, "logs");
                Directory.CreateDirectory(dir);
                File.AppendAllText(System.IO.Path.Combine(dir, "update.log"), DateTime.Now.ToString("s") + "  " + msg + "\r\n", Encoding.UTF8);
            }
            catch { }
        }
    }
}
