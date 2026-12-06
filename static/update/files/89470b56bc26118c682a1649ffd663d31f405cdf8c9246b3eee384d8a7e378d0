"""Charts made by people: osu!mania beatmaps from the community mirrors.

search()   -> mirror search (catboy.best, nerinyan as a fallback), 4-7 key mania only
download() -> the .osz archive (a zip: .osu chart text + the mapper's audio)
read_osz() -> parsed charts, without extracting anything to disk
sync()     -> map chart time onto *our* audio (the YouTube version):
              1. cross-correlate onset envelopes of the mapper's audio and ours
                 (finds intro differences, TV-size cuts, sped-up versions)
              2. fine-tune with the notes themselves against our drum/bass onsets
"""
from __future__ import annotations

import io
import json
import re
import subprocess
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

import numpy as np

UA = "STEMRUSH/0.2 (local rhythm game)"
SEARCH = [
    ("catboy.best", "https://catboy.best/api/v2/search", lambda q, n: {"q": q, "mode": 3, "limit": n}),
    ("nerinyan.moe", "https://api.nerinyan.moe/search", lambda q, n: {"q": q, "m": 3, "ps": n}),
]
DOWNLOAD = [
    "https://catboy.best/d/{id}n",                 # n = without video
    "https://catboy.best/d/{id}",
    "https://dl.nerinyan.moe/v2/d/{id}?noVideo=true",
]
MAX_OSZ = 120 * 1024 * 1024
KEYS = range(4, 8)
SR = 22050
HOP = 256


class OsuError(Exception):
    pass


def _get(url: str, timeout: int = 25) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


# ------------------------------------------------------------------ search
def search(q: str, limit: int = 40) -> list[dict]:
    last = None
    for name, base, params in SEARCH:
        try:
            data = json.loads(_get(base + "?" + urllib.parse.urlencode(params(q, limit))))
            if isinstance(data, dict):
                data = data.get("beatmapsets") or data.get("data") or []
            return [s for s in (_norm_set(x, name) for x in data) if s]
        except Exception as e:  # noqa: BLE001
            last = e
            continue
    raise OsuError(f"채보 사이트에 연결하지 못했어요 ({last})")


def _norm_set(s: dict, mirror: str) -> dict | None:
    maps = []
    for b in s.get("beatmaps") or []:
        mode = b.get("mode") if isinstance(b.get("mode"), str) else {3: "mania"}.get(b.get("mode_int"), "")
        if mode != "mania":
            continue
        k = int(round(float(b.get("cs") or 0)))
        if k not in KEYS:
            continue
        # in mania circles are taps and sliders are long notes; nerinyan spells the fields differently
        objs = [b.get(f) for f in ("count_circles", "count_sliders", "count_normal", "count_slider")]
        notes = sum(int(x) for x in objs if isinstance(x, (int, float))) or None
        maps.append({"id": b.get("id"), "version": b.get("version", ""), "keys": k,
                     "stars": round(float(b.get("difficulty_rating") or 0), 2),
                     "length": int(b.get("total_length") or 0), "drain": int(b.get("hit_length") or 0),
                     "notes": notes, "bpm": float(b.get("bpm") or s.get("bpm") or 0)})
    if not maps:
        return None
    covers = s.get("covers") or {}
    return {"set_id": s.get("id"), "title": s.get("title", ""), "title_unicode": s.get("title_unicode") or s.get("title", ""),
            "artist": s.get("artist", ""), "artist_unicode": s.get("artist_unicode") or s.get("artist", ""),
            "creator": s.get("creator", ""), "status": s.get("status", ""), "bpm": float(s.get("bpm") or 0),
            "cover": covers.get("list@2x") or covers.get("list") or covers.get("card") or "",
            "mirror": mirror, "beatmaps": sorted(maps, key=lambda m: (m["keys"], m["stars"]))}


# ------------------------------------------------------------------ download / parse
def download(set_id: int, progress=None) -> bytes:
    last = None
    for tpl in DOWNLOAD:
        url = tpl.format(id=int(set_id))
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=60) as r:
                total = int(r.headers.get("Content-Length") or 0)
                buf = io.BytesIO()
                while True:
                    chunk = r.read(1 << 16)
                    if not chunk:
                        break
                    buf.write(chunk)
                    if buf.tell() > MAX_OSZ:
                        raise OsuError("파일이 너무 커요")
                    if progress and total:
                        progress(min(0.99, buf.tell() / total))
            data = buf.getvalue()
            if data[:2] != b"PK":
                raise OsuError("채보 파일이 아니에요")
            return data
        except Exception as e:  # noqa: BLE001
            last = e
            continue
    raise OsuError(f"채보를 받지 못했어요 ({last})")


def parse_osu(text: str) -> dict | None:
    sec, kv = None, {}
    timing, objs = [], []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("//"):
            continue
        if line.startswith("[") and line.endswith("]"):
            sec = line[1:-1]
            continue
        if sec in ("General", "Metadata", "Difficulty"):
            if ":" in line:
                k, v = line.split(":", 1)
                kv[k.strip()] = v.strip()
        elif sec == "TimingPoints":
            p = line.split(",")
            if len(p) >= 2:
                uninherited = len(p) < 7 or p[6].strip() == "1"
                timing.append((float(p[0]), float(p[1]), uninherited))
        elif sec == "HitObjects":
            objs.append(line)
    if kv.get("Mode", "0").strip() != "3":
        return None
    K = int(round(float(kv.get("CircleSize", 0) or 0)))
    if K not in KEYS:
        return None
    notes = []
    for o in objs:
        p = o.split(",")
        if len(p) < 5:
            continue
        x, t, typ = float(p[0]), float(p[2]), int(p[3])
        lane = min(K - 1, max(0, int(x * K / 512)))
        end = None
        if typ & 128 and len(p) >= 6:
            try:
                end = float(p[5].split(":")[0])
            except ValueError:
                end = None
            if end is not None and end - t < 30:
                end = None
        notes.append((t, lane, end))
    notes.sort()
    red = [(t, bl) for t, bl, u in timing if u and bl > 0]
    bpm = 60000.0 / red[0][1] if red else 0.0
    return {"title": kv.get("TitleUnicode") or kv.get("Title", ""), "artist": kv.get("ArtistUnicode") or kv.get("Artist", ""),
            "creator": kv.get("Creator", ""), "version": kv.get("Version", ""), "keys": K,
            "od": float(kv.get("OverallDifficulty", 8) or 8), "audio": kv.get("AudioFilename", ""),
            "beatmap_id": int(kv.get("BeatmapID", 0) or 0), "set_id": int(kv.get("BeatmapSetID", 0) or 0),
            "bpm": bpm, "notes": notes}


def read_osz(data: bytes) -> tuple[list[dict], dict[str, bytes]]:
    """Charts in the archive, plus the audio files they use (in memory)."""
    z = zipfile.ZipFile(io.BytesIO(data))
    charts, audio = [], {}
    names = {n.lower(): n for n in z.namelist()}
    for n in z.namelist():
        if not n.lower().endswith(".osu"):
            continue
        info = z.getinfo(n)
        if info.file_size > 8 * 1024 * 1024:
            continue
        c = parse_osu(z.read(n).decode("utf-8-sig", "replace"))
        if not c or not c["notes"]:
            continue
        c["file"] = n
        charts.append(c)
        a = names.get(c["audio"].lower())
        if a and a not in audio and z.getinfo(a).file_size < 60 * 1024 * 1024:
            audio[c["audio"].lower()] = z.read(a)
    return charts, audio


# ------------------------------------------------------------------ sync
def _decode(ffmpeg: str, data: bytes) -> np.ndarray:
    """Decode the mapper's audio. ffmpeg trims the MP3 encoder delay (gapless info),
    which is how osu! plays it too (checked against drum hits: keeping it put every
    note ~40 ms early)."""
    p = subprocess.run([ffmpeg, "-v", "error", "-i", "pipe:0", "-ac", "1", "-ar", str(SR), "-f", "f32le", "pipe:1"],
                       input=data, capture_output=True, timeout=180)
    y = np.frombuffer(p.stdout, dtype=np.float32)
    if len(y) < SR:
        raise OsuError("채보의 음원을 읽지 못했어요")
    return y


def onset_env(y: np.ndarray) -> np.ndarray:
    import librosa
    e = librosa.onset.onset_strength(y=y, sr=SR, hop_length=HOP, aggregate=np.median, n_mels=64)
    e = np.log1p(e)
    e = e - np.convolve(e, np.ones(32) / 32, mode="same")   # keep the transients, drop loudness swells
    e = np.maximum(e, 0)
    return (e - e.mean()) / (e.std() + 1e-9)


def _xcorr(a: np.ndarray, b: np.ndarray):
    """Correlation of a (ours) against b (theirs) for every lag; lag L means b[i] ~ a[i + L]."""
    n = 1 << int(np.ceil(np.log2(len(a) + len(b))))
    c = np.fft.irfft(np.fft.rfft(a, n) * np.conj(np.fft.rfft(b, n)), n)
    lags = np.concatenate([np.arange(0, len(a)), np.arange(-len(b) + 1, 0)])
    vals = np.concatenate([c[:len(a)], c[n - len(b) + 1:]])
    # normalise by the overlap so partial overlaps (TV size) are not favoured or punished
    ov = np.minimum(len(a), lags + len(b)) - np.maximum(0, lags)
    ok = ov > min(len(a), len(b)) * 0.3
    r = np.where(ok, vals / np.maximum(ov, 1), -np.inf)
    return lags, r


def _stretch(e: np.ndarray, k: float) -> np.ndarray:
    """Envelope of audio played k times longer."""
    n = int(len(e) * k)
    return np.interp(np.arange(n) / k, np.arange(len(e)), e)


def audio_offset(ours: np.ndarray, theirs: np.ndarray, rates) -> dict:
    fr = SR / HOP
    best = None
    for k in rates:
        b = _stretch(theirs, k) if abs(k - 1) > 1e-4 else theirs
        lags, r = _xcorr(ours, b)
        i = int(np.argmax(r))
        if not np.isfinite(r[i]):
            continue
        # sub-frame peak
        d = 0.0
        if 0 < i < len(r) - 1 and np.isfinite(r[i - 1]) and np.isfinite(r[i + 1]):
            den = r[i - 1] - 2 * r[i] + r[i + 1]
            if den < 0:
                d = 0.5 * (r[i - 1] - r[i + 1]) / den
        # how much the peak stands out from the rest
        fin = r[np.isfinite(r)]
        z = (r[i] - np.median(fin)) / (fin.std() + 1e-9)
        cand = {"rate": k, "offset": (lags[i] + d) / fr, "score": float(r[i]), "z": float(z)}
        if best is None or cand["z"] > best["z"]:
            best = cand
    return best


def fine_tune(notes_t: np.ndarray, onsets: np.ndarray, win: float = 0.05):
    """Median distance from chart notes to our nearest detected onsets."""
    if len(onsets) < 10 or len(notes_t) < 10:
        return 0.0, 0.0
    idx = np.clip(np.searchsorted(onsets, notes_t), 1, len(onsets) - 1)
    near = np.where(np.abs(onsets[idx] - notes_t) < np.abs(onsets[idx - 1] - notes_t), onsets[idx], onsets[idx - 1])
    d = near - notes_t
    m = np.abs(d) < win
    if m.sum() < max(10, 0.1 * len(notes_t)):
        return 0.0, float(m.mean())
    # mode of the residuals (robust when some notes follow other instruments)
    h, e = np.histogram(d[m], bins=np.arange(-win, win + 0.0026, 0.0025))
    c = int(np.argmax(np.convolve(h, [1, 2, 3, 2, 1], mode="same")))
    near_mode = d[m][np.abs(d[m] - (e[c] + 0.00125)) < 0.01]
    return float(np.median(near_mode)), float(m.mean())


def our_onsets(an: dict) -> np.ndarray:
    """Reference onsets for fine-tuning: strong kicks and snares are the sharpest
    and best-timed things we detect (bass / melody onsets are too soft)."""
    dr = an.get("drums", [])
    ts = [h["t"] for h in dr if h.get("k", 0) > 0.5 or h.get("s", 0) > 0.5]
    if len(ts) < 30:
        ts = [h["t"] for h in dr]
    return np.unique(np.round(np.array(sorted(ts), dtype=float), 4))


def source_of(t: float, an: dict, cache: dict) -> str:
    """Which instrument a chart note lands on (for the note colour)."""
    if "dr" not in cache:
        cache["dr"] = an.get("drums", [])
        cache["drt"] = np.array([h["t"] for h in cache["dr"]])
        cache["bt"] = np.array([b["t"] for b in an.get("bass", [])])
        mel = []
        for st, ns in (an.get("melody") or {}).items():
            code = {"guitar": "g", "piano": "p", "other": "o", "vocals": "v"}.get(st, "o")
            mel += [(m["t"], code, m.get("s", 0)) for m in ns]
        mel.sort()
        cache["mt"] = np.array([m[0] for m in mel])
        cache["mc"] = [m[1] for m in mel]

    def nearest(arr, x):
        if len(arr) == 0:
            return -1, 9.0
        i = int(np.clip(np.searchsorted(arr, x), 1, len(arr) - 1)) if len(arr) > 1 else 0
        j = i if len(arr) == 1 or abs(arr[i] - x) < abs(arr[i - 1] - x) else i - 1
        return j, abs(arr[j] - x)

    j, d = nearest(cache["drt"], t)
    if d < 0.035:
        h = cache["dr"][j]
        if h.get("c"):
            return "c"
        return max((("k", h.get("k", 0)), ("s", h.get("s", 0)), ("h", h.get("h", 0) * 0.6)), key=lambda x: x[1])[0]
    j, d = nearest(cache["bt"], t)
    if d < 0.035:
        return "b"
    j, d = nearest(cache["mt"], t)
    if d < 0.04:
        return cache["mc"][j]
    return "x"


def sync(ffmpeg: str, audio_bytes: bytes | None, chart: dict, an: dict, ours_env: np.ndarray, our_bpm: float) -> dict:
    """Returns {'rate','offset','confidence','method'}: our_time = chart_time * rate + offset."""
    notes_t = np.array([n[0] for n in chart["notes"]]) / 1000.0
    rates = {1.0}
    if chart["bpm"] > 0 and our_bpm > 0:
        for mult in (1.0, 2.0, 0.5):
            k = (chart["bpm"] * mult) / our_bpm   # their song k times faster -> stretch by k
            if 0.7 < k < 1.4 and abs(k - 1) > 0.01:
                rates.add(round(k, 4))
    res = None
    if audio_bytes:
        theirs = onset_env(_decode(ffmpeg, audio_bytes))
        res = audio_offset(ours_env, theirs, sorted(rates))
        if res:
            res["method"] = "audio"
    if not res or res["z"] < 6:
        # no usable audio: line the note train up with our onset envelope instead
        fr = SR / HOP
        train = np.zeros(int(notes_t.max() * fr) + 8)
        np.add.at(train, (notes_t * fr).astype(int), 1.0)
        train = np.convolve(train, np.hanning(5), mode="same")
        train = (train - train.mean()) / (train.std() + 1e-9)
        alt = audio_offset(ours_env, train, sorted(rates))
        if alt and (not res or alt["z"] > res["z"]):
            res = alt
            res["method"] = "notes"
    if not res:
        raise OsuError("싱크를 맞추지 못했어요")
    t = notes_t * res["rate"] + res["offset"]
    fine, hit = fine_tune(t, our_onsets(an))
    res["offset"] += fine
    res["fine_ms"] = round(fine * 1000, 1)
    res["onset_match"] = round(hit, 3)
    # confidence 0..1: how well the two recordings matched (or how clearly the note train
    # lined up), plus how many notes sit on our kicks / snares
    if res["method"] == "audio":
        base = np.clip((res["score"] - 0.2) / 0.5, 0, 1)
    else:
        base = np.clip((res["z"] - 5) / 10, 0, 1)
    res["confidence"] = round(float(0.7 * base + 0.3 * np.clip(hit / 0.4, 0, 1)), 3)
    res["offset"] = float(res["offset"])
    return res


def build_import(chart: dict, s: dict, an: dict, duration: float) -> dict:
    """Chart notes on our timeline, coloured by the instrument they land on."""
    cache: dict = {}
    out, last_end = [], {}
    for t_ms, lane, end_ms in chart["notes"]:
        t = t_ms / 1000.0 * s["rate"] + s["offset"]
        e = None if end_ms is None else end_ms / 1000.0 * s["rate"] + s["offset"]
        if t < 0.05 or t > duration - 0.05:
            continue
        if lane in last_end and t < last_end[lane] + 0.02:   # overlapping in one lane -> drop
            continue
        last_end[lane] = e if e is not None else t
        out.append({"t": round(t, 4), "l": lane, "e": None if e is None else round(min(e, duration), 4),
                    "k": source_of(t, an, cache)})
    return out


def slug(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "_", s)[:40]
