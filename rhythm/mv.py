"""Music videos the server keeps and sends, so the background plays without YouTube's player (and its
ads). One file per YouTube video, shared by every library that has the song:

    <data>/mv/<id>.mp4    the video, no sound, up to 720p, ready to stream (moov first)
    <data>/mv/<id>.low.mp4  the same at 360p, a keyframe every 2 s: what plays blurred (a fraction of the
                          data, so a phone or a far connection keeps up, and quick to jump in)
    <data>/mv/<id>.json   {"kind": "video" | "cover" | "error", ...}

A video with black bars made into it (a wide film in a 16:9 frame, a 4:3 clip) is cut to its picture
once (inspect), so filling the screen doesn't fill it with the bars; how bright it is on the whole
("lum", 0-255) goes in the .json, so the game can light up a dark one.

"cover": the upload is a still picture (an album cover, an art track): the game shows the song's cover
instead, and nothing is kept. "error": it could not be had; tried again after a day.
"""
from __future__ import annotations

import json
import subprocess
import time
from pathlib import Path

import numpy as np

from rhythm import fetch

RETRY_AFTER = 24 * 3600
# frames looked at to tell a still picture from a video: one every SAMPLE_EVERY s, 32x18 grey
SAMPLE_EVERY, SAMPLE_W, SAMPLE_H = 4.0, 32, 18
# two looks apart differ by MOVE_DIFF (mean grey level, 0-255) or more: the picture moved. A video
# moves at MIN_MOVING of its looks at least; a cover with a lyric line or a small visualizer doesn't.
MOVE_DIFF, MIN_MOVING = 6.0, 0.25
FORMAT = ("bv*[height<=720][fps<=30][vcodec^=avc1][ext=mp4]/bv*[height<=720][vcodec^=avc1]"
          "/bv*[height<=720][ext=mp4]/bv*[height<=720]")


LOW_H = 360
LOW_CRF = 32
LOW_MAX = "450k"   # at most ~3.4 MB a minute, whatever moves on screen


# the picture is cut out when the bars take this much of the width or the height, or more
BAR_CUT = 0.05


def _flags(low=False):
    return getattr(subprocess, "CREATE_NO_WINDOW", 0) | (getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0) if low else 0)


def picture_box(path: Path) -> tuple[int, int, int, int, int, int] | None:
    """(w, h, x, y, W, H): the part of the frame that ever shows anything, over looks every 3 s (bars are
    black in every look; a dark scene only makes a look's box smaller, so the union of the looks is the
    picture)"""
    import re
    e = subprocess.run([fetch.FFMPEG, "-hide_banner", "-i", str(path), "-an", "-vf", "fps=1/3,cropdetect=limit=24:round=2:reset=1",
                        "-f", "null", "-"], capture_output=True, timeout=900, creationflags=_flags(True)).stderr.decode("utf-8", "replace")
    size = re.search(r"Video: .*?, (\d{2,5})x(\d{2,5})", e)
    boxes = [tuple(map(int, m)) for m in re.findall(r"crop=(\d+):(\d+):(\d+):(\d+)", e)]
    boxes = [b for b in boxes if b[0] >= 16 and b[1] >= 16]
    if not size or len(boxes) < 3:
        return None
    W, H = int(size.group(1)), int(size.group(2))
    x0, y0 = min(b[2] for b in boxes), min(b[3] for b in boxes)
    x1, y1 = max(b[2] + b[0] for b in boxes), max(b[3] + b[1] for b in boxes)
    x0, y0 = x0 // 2 * 2, y0 // 2 * 2
    w, h = (min(W, x1) - x0) // 2 * 2, (min(H, y1) - y0) // 2 * 2
    return w, h, x0, y0, W, H


def brightness(path: Path) -> float:
    """the mean grey level of the video (0-255), over looks every 4 s"""
    cmd = [fetch.FFMPEG, "-v", "error", "-i", str(path), "-an",
           "-vf", f"fps=1/{SAMPLE_EVERY},scale={SAMPLE_W}:{SAMPLE_H},format=gray", "-f", "rawvideo", "-"]
    raw = subprocess.run(cmd, capture_output=True, timeout=900, creationflags=_flags(True)).stdout
    n = len(raw) // (SAMPLE_W * SAMPLE_H)
    if not n:
        return 0.0
    return float(np.frombuffer(raw[: n * SAMPLE_W * SAMPLE_H], np.uint8).mean())


def _swap_in(tmp: Path, out: Path) -> bool:
    """put the new file in place; a phone may be reading the old one this moment (Windows keeps it locked)"""
    for _ in range(40):
        try:
            tmp.replace(out)
            return True
        except PermissionError:
            time.sleep(3)
    tmp.unlink(missing_ok=True)
    return False


def inspect(root: Path, vid: str, log=print) -> dict:
    """once per video: cut off black bars made into it, and note how bright it is"""
    i = info(root, vid)
    src = root / f"{vid}.mp4"
    if i.get("kind") != "video" or i.get("looked") or not src.exists():
        return i
    box = picture_box(src)
    cut = None
    if box:
        w, h, x, y, W, H = box
        if w < W * (1 - BAR_CUT) or h < H * (1 - BAR_CUT):
            tmp = root / f"{vid}.cut.part.mp4"
            r = subprocess.run([fetch.FFMPEG, "-v", "error", "-y", "-i", str(src), "-an", "-vf", f"crop={w}:{h}:{x}:{y}",
                                "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
                                "-movflags", "+faststart", "-threads", "2", str(tmp)],
                               capture_output=True, timeout=3600, creationflags=_flags(True))
            if r.returncode != 0 or not tmp.exists():
                tmp.unlink(missing_ok=True)
                log(f"[mv] {vid}: cutting the bars failed: {r.stderr.decode(errors='replace')[-200:]}")
                return i
            if not _swap_in(tmp, src):
                return i   # tried again at the next start
            low_path(root, vid).unlink(missing_ok=True)   # made again from the cut picture
            cut = [w, h, x, y]
            log(f"[mv] {vid}: black bars cut off ({W}x{H} -> {w}x{h})")
    lum = brightness(src)
    more = {k: v for k, v in i.items() if k not in ("kind", "t")}
    return _save(root, vid, "video", **more, looked=1, lum=round(lum, 1), **({"cut": cut} if cut else {}))


def low_path(root: Path, vid: str) -> Path:
    return root / f"{vid}.low.mp4"


def make_low(root: Path, vid: str, log=print) -> bool:
    """the light copy of a video (once); runs below normal priority, so a song being made comes first"""
    src, out = root / f"{vid}.mp4", low_path(root, vid)
    if out.exists():
        return True
    if not src.exists():
        return False
    tmp = root / f"{vid}.low.part.mp4"
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0)
    r = subprocess.run([fetch.FFMPEG, "-v", "error", "-y", "-i", str(src), "-an", "-vf", f"scale=-2:{LOW_H}",
                        "-c:v", "libx264", "-preset", "veryfast", "-crf", str(LOW_CRF), "-maxrate", LOW_MAX, "-bufsize", LOW_MAX,
                        "-g", "48",
                        "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-threads", "2", str(tmp)],
                       capture_output=True, timeout=3600, creationflags=flags)
    if r.returncode != 0 or not tmp.exists():
        tmp.unlink(missing_ok=True)
        log(f"[mv] {vid}: light copy failed: {r.stderr.decode(errors='replace')[-200:]}")
        return False
    tmp.replace(out)
    log(f"[mv] {vid}: light copy {out.stat().st_size / 1e6:.1f} MB (from {src.stat().st_size / 1e6:.1f} MB)")
    return True


def info(root: Path, vid: str) -> dict:
    p = root / f"{vid}.json"
    try:
        i = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if i.get("kind") == "video" and not (root / f"{vid}.mp4").exists():
        return {}
    if i.get("kind") == "error" and time.time() - i.get("t", 0) > RETRY_AFTER:
        return {}
    return i


def _save(root: Path, vid: str, kind: str, **more) -> dict:
    i = {"kind": kind, "t": time.time(), **more}
    tmp = root / f"{vid}.json.tmp"
    tmp.write_text(json.dumps(i, ensure_ascii=False), encoding="utf-8")
    tmp.replace(root / f"{vid}.json")
    return i


def is_art_track(meta: dict) -> bool:
    """YouTube's own uploads of an album track ("<artist> - Topic"): always a still cover"""
    return str(meta.get("artist", "")).endswith(" - Topic")


def moving_share(path: Path) -> float:
    """how much of the video moves: the share of looks (one every SAMPLE_EVERY s) that differ from the last"""
    cmd = [fetch.FFMPEG, "-v", "error", "-i", str(path), "-an",
           "-vf", f"fps=1/{SAMPLE_EVERY},scale={SAMPLE_W}:{SAMPLE_H},format=gray", "-f", "rawvideo", "-"]
    raw = subprocess.run(cmd, capture_output=True, timeout=600, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
    n = len(raw) // (SAMPLE_W * SAMPLE_H)
    if n < 3:
        return 0.0
    f = np.frombuffer(raw[: n * SAMPLE_W * SAMPLE_H], np.uint8).reshape(n, -1).astype(np.float32)
    d = np.abs(np.diff(f, axis=0)).mean(axis=1)
    return float((d >= MOVE_DIFF).mean())


def fetch_mv(root: Path, vid: str, meta: dict, log=print) -> dict:
    """get the video of a song (or find it is a still picture) and remember which"""
    root.mkdir(parents=True, exist_ok=True)
    if is_art_track(meta):
        return _save(root, vid, "cover", why="art track")
    from yt_dlp import YoutubeDL

    work = root / f"{vid}.part"
    work.mkdir(exist_ok=True)
    try:
        opts = fetch._ydl_opts({"format": FORMAT, "outtmpl": str(work / "v.%(ext)s"), "overwrites": True, "noprogress": True})
        with YoutubeDL(opts) as ydl:
            ydl.extract_info(f"https://www.youtube.com/watch?v={vid}", download=True)
        got = [p for p in work.glob("v.*") if p.suffix not in (".part", ".ytdl")]
        if not got:
            raise RuntimeError("no file")
        share = moving_share(got[0])
        if share < MIN_MOVING:
            log(f"[mv] {vid}: still picture ({share:.0%} moving): the cover instead")
            return _save(root, vid, "cover", why="still", moving=round(share, 3))
        out = root / f"{vid}.mp4"
        tmp = work / "out.mp4"
        r = subprocess.run([fetch.FFMPEG, "-v", "error", "-y", "-i", str(got[0]), "-an", "-c", "copy",
                            "-movflags", "+faststart", str(tmp)], capture_output=True, timeout=600,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if r.returncode != 0 or not tmp.exists():
            # not an mp4 stream (VP9 / AV1 in webm): browsers want mp4 here, so make one
            r = subprocess.run([fetch.FFMPEG, "-v", "error", "-y", "-i", str(got[0]), "-an", "-c:v", "libx264",
                                "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
                                str(tmp)], capture_output=True, timeout=3600,
                               creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            if r.returncode != 0 or not tmp.exists():
                raise RuntimeError(r.stderr.decode(errors="replace")[-200:])
        tmp.replace(out)
        mb = out.stat().st_size / 1e6
        log(f"[mv] {vid}: video, {mb:.0f} MB ({share:.0%} moving)")
        _save(root, vid, "video", mb=round(mb, 1), moving=round(share, 3))
        return inspect(root, vid, log)
    except Exception as e:  # noqa: BLE001
        log(f"[mv] {vid}: failed: {e}")
        return _save(root, vid, "error", msg=str(e)[:200])
    finally:
        for p in work.glob("*"):
            p.unlink(missing_ok=True)
        try:
            work.rmdir()
        except OSError:
            pass
