"""YouTube audio download (yt-dlp) and conversion to a sample-exact FLAC (ffmpeg)."""
from __future__ import annotations

import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import imageio_ffmpeg

FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()
MAX_DURATION = 12 * 60  # seconds

# yt-dlp needs a JS runtime (deno) for YouTube. The pip "deno" package puts deno.exe in
# the Scripts folder: next to python.exe in a venv, under it in the installed (embedded) Python.
for _scripts in (os.path.dirname(sys.executable), os.path.join(os.path.dirname(sys.executable), "Scripts")):
    if os.path.isdir(_scripts) and _scripts not in os.environ.get("PATH", ""):
        os.environ["PATH"] = _scripts + os.pathsep + os.environ.get("PATH", "")


class FetchError(RuntimeError):
    pass


def extract(opts: dict, url: str, tries: int = 4) -> dict:
    """Download with yt-dlp. YouTube sometimes answers a stream link with 403 partway
    through; a fresh extraction gets a new link, which usually goes through."""
    from yt_dlp import YoutubeDL

    for i in range(tries):
        try:
            with YoutubeDL(opts) as ydl:
                return ydl.extract_info(url, download=True)
        except Exception as e:  # noqa: BLE001
            if i == tries - 1 or "403" not in str(e):
                raise
            time.sleep(1.5 * (i + 1))


def _ydl_opts(extra: dict | None = None) -> dict:
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "ffmpeg_location": FFMPEG,
    }
    if extra:
        opts.update(extra)
    return opts


def probe(url: str) -> dict:
    """Return basic metadata without downloading."""
    from yt_dlp import YoutubeDL

    try:
        with YoutubeDL(_ydl_opts({"skip_download": True})) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as e:  # noqa: BLE001
        raise FetchError(f"영상 정보를 가져오지 못했어요: {e}") from e
    if info.get("_type") == "playlist":
        entries = [e for e in (info.get("entries") or []) if e]
        if not entries:
            raise FetchError("재생목록이 비어 있어요.")
        info = entries[0]
    if info.get("is_live"):
        raise FetchError("라이브 방송은 지원하지 않아요.")
    dur = info.get("duration") or 0
    if dur and dur > MAX_DURATION:
        raise FetchError(f"영상이 너무 길어요 ({int(dur // 60)}분). {MAX_DURATION // 60}분 이하만 지원해요.")
    return {
        "id": safe_id(info.get("id") or "unknown"),
        "title": info.get("title") or "Unknown",
        "uploader": info.get("uploader") or info.get("channel") or "",
        "duration": float(dur or 0),
        "webpage_url": info.get("webpage_url") or url,
        "thumbnail": info.get("thumbnail") or "",
        # YouTube Music metadata (present on most official / "Topic" uploads)
        "track": info.get("track") or "",
        "artist": info.get("artist") or info.get("creator") or "",
        "album": info.get("album") or "",
    }


VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")


def search(query: str, n: int = 12) -> list[dict]:
    """YouTube search without downloading anything: one request, the result page only."""
    from yt_dlp import YoutubeDL

    q = " ".join(query.split())[:120]
    if not q:
        return []
    try:
        with YoutubeDL(_ydl_opts({"skip_download": True, "extract_flat": "in_playlist", "noplaylist": False})) as ydl:
            info = ydl.extract_info(f"ytsearch{n}:{q}", download=False)
    except Exception as e:  # noqa: BLE001
        msg = re.sub(r"\x1b\[[0-9;]*m", "", str(e)).replace("ERROR: ", "")
        raise FetchError(msg[:200]) from e
    out = []
    for e in info.get("entries") or []:
        vid = (e or {}).get("id") or ""
        if not VIDEO_ID.match(vid) or e.get("live_status") in ("is_live", "is_upcoming", "post_live"):
            continue
        dur = float(e.get("duration") or 0)
        out.append({
            "id": safe_id(vid), "title": e.get("title") or "", "channel": e.get("channel") or e.get("uploader") or "",
            "duration": dur, "url": f"https://www.youtube.com/watch?v={vid}",
            "thumb": f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg", "too_long": dur > MAX_DURATION,
        })
    return out


def safe_id(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "_", s)[:64]


def download(url: str, out_dir: Path, progress=None) -> Path:
    """Download best audio stream into out_dir/source.*; returns the file path."""

    out_dir.mkdir(parents=True, exist_ok=True)

    def hook(d):
        if progress and d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            if total:
                progress(min(1.0, d.get("downloaded_bytes", 0) / total))

    opts = _ydl_opts({
        "format": "bestaudio/best",
        "outtmpl": str(out_dir / "source.%(ext)s"),
        "progress_hooks": [hook],
        "overwrites": True,
    })
    try:
        extract(opts, url)
    except Exception as e:  # noqa: BLE001
        raise FetchError(f"다운로드 실패: {e}") from e
    files = [p for p in out_dir.glob("source.*") if p.suffix not in (".part", ".ytdl")]
    if not files:
        raise FetchError("다운로드한 오디오 파일을 찾을 수 없어요.")
    return files[0]


def to_flac(src: Path, dst: Path, sr: int = 44100) -> Path:
    """Decode anything ffmpeg can read into stereo FLAC. The browser plays this
    exact file, so analysis timestamps line up sample-for-sample."""
    cmd = [FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-i", str(src),
           "-vn", "-ac", "2", "-ar", str(sr), "-sample_fmt", "s16", str(dst)]
    r = subprocess.run(cmd, capture_output=True, text=True,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if r.returncode != 0 or not dst.exists():
        raise FetchError(f"오디오 변환 실패: {r.stderr.strip()[:300]}")
    return dst


def fetch_thumbnail(video_id: str, url_hint: str, dst: Path) -> bool:
    """the biggest thumbnail the video has: 1280x720, else 640x480 (many older videos), else smaller"""
    candidates = [f"https://i.ytimg.com/vi/{video_id}/maxresdefault.jpg",
                  f"https://i.ytimg.com/vi/{video_id}/sddefault.jpg"]
    if url_hint and url_hint.endswith((".jpg", ".jpeg", ".png")):
        candidates.append(url_hint)
    candidates += [f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
                   f"https://i.ytimg.com/vi/{video_id}/mqdefault.jpg"]
    for u in candidates:
        try:
            req = urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=10) as r:
                data = r.read()
            if len(data) > 1000:
                dst.write_bytes(data)
                return True
        except Exception:  # noqa: BLE001
            continue
    return False
