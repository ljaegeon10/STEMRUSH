"""Builds dist/STEMRUSH-Setup.exe: one small file to send to friends.

    python installer/build.py

Uses the C# compiler that comes with Windows (.NET Framework 4.x), so nothing extra to install.
The setup file carries only the game's own code; Python, PyTorch and the rest are downloaded on
the friend's PC, matched to their graphics card. Songs in data/ are never included.

It also writes dist/update/ for the same code (see installer/publish.py), and builds the update
key's public half into STEMRUSH.exe, so copies installed from this file can be updated later.
"""
import io
import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import updates  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
INST = ROOT / "installer"
BUILD = ROOT / "build"
DIST = ROOT / "dist"
CSC = Path(os.environ.get("WINDIR", r"C:\Windows")) / "Microsoft.NET" / "Framework64" / "v4.0.30319" / "csc.exe"
REFS = ["System.dll", "System.Core.dll", "System.Drawing.dll", "System.Windows.Forms.dll", "System.Management.dll",
        "System.IO.Compression.dll", "System.IO.Compression.FileSystem.dll"]


def make_icon(path: Path):
    """a vinyl disc with a coloured label, the same disc the game spins"""
    from PIL import Image, ImageDraw
    S = 256
    img = Image.new("RGBA", (S * 4, S * 4), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    c, r = S * 2, S * 2 - 8
    d.ellipse([c - r, c - r, c + r, c + r], fill=(22, 22, 28, 255))
    for k in range(6):   # grooves
        rr = r - 40 - k * 46
        d.ellipse([c - rr, c - rr, c + rr, c + rr], outline=(60, 60, 72, 255), width=6)
    lr = int(r * 0.46)
    d.ellipse([c - lr, c - lr, c + lr, c + lr], fill=(255, 55, 95, 255))
    hr = int(r * 0.08)
    d.ellipse([c - hr, c - hr, c + hr, c + hr], fill=(22, 22, 28, 255))
    d.arc([c - r + 22, c - r + 22, c + r - 22, c + r - 22], 200, 290, fill=(255, 255, 255, 120), width=14)
    img = img.resize((S, S), Image.LANCZOS)
    img.save(path, sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])


def csc(out: Path, sources, icon: Path, resources=()):
    args = [str(CSC), "/nologo", "/target:winexe", "/platform:anycpu", "/optimize+", "/codepage:65001",
            f"/out:{out}", f"/win32icon:{icon}"]
    args += [f"/r:{r}" for r in REFS]
    args += [f"/resource:{p},{name}" for p, name in resources]
    args += [str(s) for s in sources]
    r = subprocess.run(args, capture_output=True, text=True, encoding="cp949", errors="replace")
    if r.returncode != 0:
        print(r.stdout, r.stderr)
        sys.exit(f"compile failed: {out.name}")
    warn = [l for l in r.stdout.splitlines() if "warning" in l]
    for w in warn:
        print("  ", w)


def payload(path: Path, launcher: Path, icon: Path, version: str, manifest: bytes):
    """the game's code (no songs), the launcher, the pinned versions and which update this is"""
    files = [("STEMRUSH.exe", launcher), ("stemrush.ico", icon)]
    files += [("app/" + rel, p) for rel, p in updates.app_files()]
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for name, p in files:
            z.write(p, name)
        z.writestr("app/version.txt", version)
        z.writestr("app/update-manifest.txt", manifest)
    return len(files) + 2


def main():
    if not CSC.exists():
        sys.exit(f"C# compiler not found: {CSC}")
    BUILD.mkdir(exist_ok=True)
    DIST.mkdir(exist_ok=True)
    print("constraints")
    subprocess.run([sys.executable, "-X", "utf8", str(INST / "make_constraints.py")], check=True)
    icon = BUILD / "stemrush.ico"
    make_icon(icon)
    key = updates.load_key()
    key_cs = BUILD / "UpdateKey.cs"
    key_cs.write_text(updates.key_cs(key), encoding="utf-8")
    url = json.loads((INST / "update.json").read_text(encoding="utf-8")).get("url", "")
    seq, label, body = updates.write_bundle(DIST / "update", updates.app_files(), key)
    print(f"update {label} (seq {seq}) -> {DIST / 'update'}" + ("" if url else "  [installer/update.json has no url: updates off]"))
    launcher = BUILD / "STEMRUSH.exe"
    print("launcher")
    csc(launcher, [INST / "Launcher.cs", INST / "Updater.cs", INST / "Common.cs", key_cs], icon)
    zp = BUILD / "payload.zip"
    n = payload(zp, launcher, icon, updates.version_txt(seq, label), body)
    print(f"payload: {n} files, {zp.stat().st_size // 1024} KB")
    setup = DIST / "STEMRUSH-Setup.exe"
    print("setup")
    csc(setup, [INST / "Setup.cs", INST / "Common.cs"], icon, [(zp, "payload.zip")])
    print(f"-> {setup}  ({setup.stat().st_size // 1024} KB)")


if __name__ == "__main__":
    main()
