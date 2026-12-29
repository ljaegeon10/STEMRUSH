"""Builds static/download/STEMRUSH-Discord.exe, the small tray program that shows on Discord what is
being played on the game page (see installer/Discord.cs).

    python installer/build_discord.py
"""
import build

build.REFS.append("System.Web.Extensions.dll")
icon = build.BUILD / "discord.ico"
build.BUILD.mkdir(exist_ok=True)
build.make_icon(icon)
out = build.ROOT / "static" / "download" / "STEMRUSH-Discord.exe"
build.csc(out, [build.INST / "Discord.cs"], icon)
print(f"-> {out}  ({out.stat().st_size // 1024} KB)")
