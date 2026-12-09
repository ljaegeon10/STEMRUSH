"""Album cover extraction.

* Uploaded files: the artwork embedded in the file (ID3 / FLAC / MP4 cover).
* YouTube: lyric, "Topic" and fan videos usually show the square album art on top of a
  plain or blurred background, so we look for a sharp-edged square with a smooth
  surrounding. If there is none (a music video frame) we take the most detailed square
  of the frame, after trimming letterbox bars.
The result is always a square JPEG (cover.jpg).
"""
from __future__ import annotations

import re
import subprocess
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter, ImageOps

SIZE = 600       # the least a cover is made at (a smaller picture is enlarged to this)
MAX_SIZE = 1200  # and the most: a bigger picture keeps its own detail up to here


# ------------------------------------------------------------------ helpers
def _save(im: Image.Image, dst: Path, size: int | None = None) -> None:
    side = size or max(SIZE, min(MAX_SIZE, im.width, im.height))
    im = im.convert("RGB")
    if im.size != (side, side):
        im = im.resize((side, side), Image.LANCZOS)
    tmp = dst.with_suffix(".tmp.jpg")
    im.save(tmp, "JPEG", quality=93)
    tmp.replace(dst)


def _center_square(im: Image.Image) -> Image.Image:
    s = min(im.size)
    x, y = (im.width - s) // 2, (im.height - s) // 2
    return im.crop((x, y, x + s, y + s))


def trim_bars(im: Image.Image) -> Image.Image:
    """Remove black letterbox / pillarbox bars (uniform, dark rows or columns at the edges)."""
    a = np.asarray(im.convert("L"), dtype=np.float32)
    h, w = a.shape

    def bar(v):
        return v.std() < 6 and v.mean() < 28

    top, bottom, left, right = 0, h, 0, w
    while top < h // 3 and bar(a[top]):
        top += 1
    while bottom > h * 2 // 3 and bar(a[bottom - 1]):
        bottom -= 1
    while left < w // 3 and bar(a[top:bottom, left]):
        left += 1
    while right > w * 2 // 3 and bar(a[top:bottom, right - 1]):
        right -= 1
    if (right - left) < w * 0.3 or (bottom - top) < h * 0.3:
        return im
    return im.crop((left, top, right, bottom))


def find_square(im: Image.Image, work_w: int = 320):
    """Find a square picture-in-picture (album art) by its sharp border and smooth outside.
    Returns (x, y, size) in image coordinates or None."""
    sc = work_w / im.width
    sm = im.convert("RGB").resize((work_w, max(8, round(im.height * sc))), Image.BILINEAR)
    a = np.asarray(sm, dtype=np.float32)
    h, w = a.shape[:2]
    # 2-pixel differences catch a border wherever it falls between pixels
    gx = np.zeros((h, w), np.float32)
    gy = np.zeros((h, w), np.float32)
    gx[:, 1:-1] = np.abs(a[:, 2:] - a[:, :-2]).max(axis=2)
    gy[1:-1, :] = np.abs(a[2:] - a[:-2]).max(axis=2)
    ev = (gx > 8).astype(np.float32)           # vertical edge at column x
    eh = (gy > 8).astype(np.float32)           # horizontal edge at row y
    ev = np.maximum(ev, np.maximum(np.roll(ev, 1, 1), np.roll(ev, -1, 1)))
    eh = np.maximum(eh, np.maximum(np.roll(eh, 1, 0), np.roll(eh, -1, 0)))
    smooth = ((gx < 7) & (gy < 7)).astype(np.float32)
    cv = np.vstack([np.zeros((1, w)), np.cumsum(ev, 0)])        # column sums of ev
    ch = np.hstack([np.zeros((h, 1)), np.cumsum(eh, 1)])        # row sums of eh
    cs_v = np.vstack([np.zeros((1, w)), np.cumsum(smooth, 0)])
    cs_h = np.hstack([np.zeros((h, 1)), np.cumsum(smooth, 1)])

    best, best_sc = None, 0.0
    d = 3  # how far outside the border we test for a smooth background
    for s in range(int(h * 0.3), int(min(h, w) * 0.97)):
        ny, nx = h - s - 2 * d, w - s - 2 * d
        if ny < 1 or nx < 1:
            continue
        ys = np.arange(d, d + ny)[:, None]
        xs = np.arange(d, d + nx)[None, :]
        left = (cv[ys + s, xs] - cv[ys, xs]) / s
        right = (cv[ys + s, xs + s - 1] - cv[ys, xs + s - 1]) / s
        top = (ch[ys, xs + s] - ch[ys, xs]) / s
        bot = (ch[ys + s - 1, xs + s] - ch[ys + s - 1, xs]) / s
        edge = np.minimum(np.minimum(left, right), np.minimum(top, bot))
        o_l = (cs_v[ys + s, xs - d] - cs_v[ys, xs - d]) / s
        o_r = (cs_v[ys + s, xs + s - 1 + d] - cs_v[ys, xs + s - 1 + d]) / s
        o_t = (cs_h[ys - d, xs + s] - cs_h[ys - d, xs]) / s
        o_b = (cs_h[ys + s - 1 + d, xs + s] - cs_h[ys + s - 1 + d, xs]) / s
        outside = (o_l + o_r + o_t + o_b) / 4
        score = edge * np.clip(outside * 1.6, 0, 1) + 0.04 * s / h
        i = int(np.argmax(score))
        v = float(score.flat[i])
        if v > best_sc and float(edge.flat[i]) >= 0.7 and float(outside.flat[i]) >= 0.45:
            yy, xx = divmod(i, nx)
            best_sc, best = v, (xx + d, yy + d, s)
    if not best:
        return None
    x, y, s = best
    return round(x / sc), round(y / sc), round(s / sc)


def detail_square(im: Image.Image) -> Image.Image:
    """The square window with the most detail, gently biased toward the centre."""
    s = min(im.size)
    if im.width == im.height:
        return im
    g = np.asarray(im.convert("L").filter(ImageFilter.FIND_EDGES), dtype=np.float32)
    horizontal = im.width > im.height
    prof = g.sum(axis=0) if horizontal else g.sum(axis=1)
    c = np.concatenate([[0], np.cumsum(prof)])
    span = len(prof) - s
    pos = np.arange(span + 1)
    energy = (c[pos + s] - c[pos]) / max(1.0, c[-1])
    prior = 1 - 0.35 * np.abs(pos - span / 2) / max(1, span / 2)
    p = int(np.argmax(energy * prior))
    box = (p, 0, p + s, s) if horizontal else (0, p, s, p + s)
    return im.crop(box)


# ------------------------------------------------------------------ entry points
def from_image(src: Path, dst: Path, size: int | None = None) -> str:
    """Thumbnail / video frame -> cover, as big as the picture allows (or `size`). Returns how it was found."""
    im = ImageOps.exif_transpose(Image.open(src)).convert("RGB")
    im = trim_bars(im)
    if abs(im.width - im.height) <= 0.04 * max(im.size):
        _save(im, dst, size)
        return "square"
    sq = find_square(im)
    if sq:
        x, y, s = sq
        k = max(1, round(s * 0.012))  # drop the art's own outline / anti-aliased edge
        _save(im.crop((x + k, y + k, x + s - k, y + s - k)), dst, size)
        return "album-art"
    _save(detail_square(im), dst, size)
    return "crop"


def from_user_image(data: bytes, dst: Path) -> None:
    from io import BytesIO
    im = ImageOps.exif_transpose(Image.open(BytesIO(data))).convert("RGB")
    _save(_center_square(trim_bars(im)), dst)


def from_media(ffmpeg: str, src: Path, dst: Path) -> str | None:
    """Embedded artwork of an audio file, or a frame of a video file."""
    try:
        info = subprocess.run([ffmpeg, "-hide_banner", "-i", str(src)], capture_output=True, text=True,
                              encoding="utf-8", errors="replace", timeout=30).stderr
    except Exception:  # noqa: BLE001
        return None
    streams = re.findall(r"Stream #0:(\d+)[^:]*: Video: ([^\n]*)", info)
    if not streams:
        return None
    raw = dst.with_name("cover_src.png")
    attached = [i for i, desc in streams if "attached pic" in desc]
    try:
        if attached:
            cmd = [ffmpeg, "-y", "-v", "error", "-i", str(src), "-map", f"0:{attached[0]}", "-frames:v", "1", str(raw)]
        else:
            m = re.search(r"Duration: (\d+):(\d+):([\d.]+)", info)
            dur = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3)) if m else 0
            cmd = [ffmpeg, "-y", "-v", "error", "-ss", f"{dur * 0.3:.2f}", "-i", str(src), "-map", f"0:{streams[0][0]}",
                   "-frames:v", "1", str(raw)]
        subprocess.run(cmd, capture_output=True, timeout=60)
        if not raw.exists():
            return None
        if attached:
            im = Image.open(raw).convert("RGB")
            _save(_center_square(trim_bars(im)), dst)
            return "embedded"
        return from_image(raw, dst)
    except Exception:  # noqa: BLE001
        return None
    finally:
        raw.unlink(missing_ok=True)
