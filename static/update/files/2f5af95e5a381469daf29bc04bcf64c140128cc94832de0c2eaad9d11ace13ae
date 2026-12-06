"""STEMRUSH chart maker: the only Python the game runs, and only while it makes or finds something.

The game (stemrush.exe, Rust) starts one of these per task and reads one JSON object per line from
stdout:  {"t": "progress", "stage": ..., "p": 0..1, "msg": ...}   then   {"t": "done", ...}
or       {"t": "error", "msg": ...}.  Everything else (yt-dlp, Demucs) goes to stderr.

    python -m rhythm.cli --data DATA add URL [--mv]      YouTube link -> song with every chart
    python -m rhythm.cli --data DATA upload FILE         a local audio file -> song
    python -m rhythm.cli --data DATA reanalyze SID
    python -m rhythm.cli --data DATA charts [SID]        (re)write charts.json (no SID: every song missing it)
    python -m rhythm.cli --data DATA search QUERY        YouTube search
    python -m rhythm.cli --data DATA mv SID              the music video, for the background
    python -m rhythm.cli --data DATA cover SID IMAGE
    python -m rhythm.cli --data DATA osu-search SID [QUERY] [--keys K] [--vocals 0|1]
    python -m rhythm.cli --data DATA osu-import SID SET_ID [--beatmaps 1,2] [--stars JSON] [--title T]
    python -m rhythm.cli --data DATA skin-import FILE    Quaver .qs
    python -m rhythm.cli status                          ffmpeg path, graphics card
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
import time
import zlib
from pathlib import Path

OUT = sys.stdout
sys.stdout = sys.stderr   # library chatter must not mix with the protocol

ANALYSIS_VERSION = 3
CHARTS_FORMAT = 2
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


class Fail(Exception):
    pass


# ------------------------------------------------------------------ protocol
_last = [0.0]


def emit(obj: dict) -> None:
    OUT.write(json.dumps(obj) + "\n")   # plain ASCII: whatever code page the pipe has
    OUT.flush()


class Progress:
    """weighted stages -> one overall fraction, at most ~12 lines a second"""

    def __init__(self, weights: dict[str, float]):
        self.w = weights
        self.done = {k: 0.0 for k in weights}

    def __call__(self, stage: str, p: float, msg: str | None = None, force: bool = False):
        self.done[stage] = max(0.0, min(1.0, p))
        total = sum(self.w[k] * self.done[k] for k in self.w)
        now = time.monotonic()
        if force or msg or p >= 1.0 or now - _last[0] > 0.08:
            _last[0] = now
            emit({"t": "progress", "stage": stage, "p": round(total, 4), **({"msg": msg} if msg else {})})

    def stage(self, name):
        return lambda p: self(name, p)


SONG_WEIGHTS = {"probe": 0.03, "download": 0.2, "convert": 0.04, "separate": 0.47, "analyze": 0.21, "chart": 0.05}


# ------------------------------------------------------------------ files
def read_json(p: Path):
    return json.loads(p.read_text(encoding="utf-8"))


def write_json(p: Path, obj) -> None:
    tmp = p.with_name(p.name + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(p)


def song_dir(data: Path, sid: str) -> Path:
    if not ID_RE.match(sid):
        raise Fail("곡 이름이 이상해요.")
    return data / "songs" / sid


def analysis_ok(d: Path) -> bool:
    try:
        return read_json(d / "analysis.json").get("version") == ANALYSIS_VERSION and (d / "audio.flac").exists()
    except Exception:  # noqa: BLE001
        return False


def charts_ok(d: Path) -> bool:
    try:
        c = read_json(d / "charts.json")
        return c.get("format") == CHARTS_FORMAT and c.get("analysis") == ANALYSIS_VERSION
    except Exception:  # noqa: BLE001
        return False


# ------------------------------------------------------------------ charts: every key mode, difficulty and vocals choice
def write_charts(d: Path, sid: str, an: dict | None = None) -> dict:
    """charts.json: the parts every chart shares once, then each chart's own notes"""
    from rhythm import chartgen

    an = an or read_json(d / "analysis.json")
    out = {"format": CHARTS_FORMAT, "analysis": ANALYSIS_VERSION, "diffs": chartgen.DIFF_ORDER, "charts": {}}
    shared_keys = ("bars", "beats", "energy")
    for v in (1, 0):
        for k in (4, 5, 6, 7):
            for df in chartgen.DIFF_ORDER:
                c = chartgen.generate(an, k, df, seed=sid, vocals=bool(v))
                if "bars" not in out:
                    for sk in shared_keys:
                        out[sk] = c[sk]
                fxk = f"fx{v}"
                if fxk not in out:
                    out[fxk] = c["fx"]
                out["charts"][f"{k}_{df}_{v}"] = {"meta": c["meta"], "notes": c["notes"], "callouts": c["callouts"],
                                                   "nps": round(chart_nps(c["notes"]), 4)}
    out["bpm"], out["duration"] = an["bpm"], an["duration"]
    write_json(d / "charts.json", out)
    # charts taken from osu! before this file existed: give them the level and density the game shows
    for p in (d / "imports").glob("*.json") if (d / "imports").exists() else ():
        try:
            rec = read_json(p)
            if "nps_avg" in rec and "nps" in rec:
                continue
            lv, avg, peak = chartgen._level(rec["notes"], an["duration"])
            rec.update(level=lv, nps=round(chart_nps(rec["notes"]), 2), nps_avg=round(avg, 2), nps_peak=round(peak, 2),
                       longs=sum(1 for n in rec["notes"] if n.get("e") is not None))
            write_json(p, rec)
        except Exception as e:  # noqa: BLE001
            print("import", p.name, e)
    return out


def levels6(charts: dict) -> dict:
    return {df: charts["charts"][f"6_{df}_1"]["meta"]["level"] for df in charts["diffs"]}


# ------------------------------------------------------------------ making a song
def finish_song(d: Path, sid: str, meta: dict, prog: Progress) -> dict:
    from rhythm import analyze, separate

    st = separate.demucs_status()
    label = f"Demucs, {st.get('device_name')}" if st["available"] else "간이 분리"
    prog("separate", 0.02, f"악기별로 나누는 중 ({label})")
    sep = separate.separate(d / "audio.flac", d, progress=prog.stage("separate"))
    prog("separate", 1.0)
    prog("analyze", 0.05, "비트와 멜로디를 분석하는 중")
    an = analyze.analyze(d, sep["method"], progress=prog.stage("analyze"))
    an["version"] = ANALYSIS_VERSION
    write_json(d / "analysis.json", an)
    prog("chart", 0.3, "채보를 만드는 중")
    charts = write_charts(d, sid, an)
    meta.update({"bpm": an["bpm"], "method": sep["method"], "device": sep.get("device"), "duration": an["duration"],
                 "levels6": levels6(charts),
                 "instruments": [k for k, v in (an.get("melody_levels") or {}).items()
                                 if v >= analyze.MIN_STEM_LEVEL and k in (an.get("melody") or {})]})
    write_json(d / "meta.json", meta)
    (d / "meta.json.partial").unlink(missing_ok=True)
    prog("chart", 1.0, "완료")
    return meta


def cmd_add(a, data: Path):
    from rhythm import cover, fetch

    prog = Progress(SONG_WEIGHTS)
    prog("probe", 0.2, "영상 정보를 확인하는 중", force=True)
    info = fetch.probe(a.url)
    sid = info["id"]
    d = data / "songs" / sid
    prog("probe", 1.0, info["title"])
    emit({"t": "title", "title": info["title"], "song": sid})
    if analysis_ok(d) and charts_ok(d) and (d / "meta.json").exists():
        if a.mv and not any(d.glob("mv.*")):
            download_mv(d, sid, lambda p: None)
        emit({"t": "done", "song": sid, "title": info["title"], "already": True})
        return
    d.mkdir(parents=True, exist_ok=True)
    meta = {"id": sid, "title": info["title"], "artist": info["uploader"], "duration": info["duration"],
            "url": info["webpage_url"], "source": "youtube", "created": time.time(),
            "track": info.get("track", ""), "music_artist": info.get("artist", ""), "album": info.get("album", "")}
    if analysis_ok(d):   # analysed before, only the charts are missing
        charts = write_charts(d, sid)
        old = read_json(d / "meta.json") if (d / "meta.json").exists() else meta
        old["levels6"] = levels6(charts)
        write_json(d / "meta.json", old)
        emit({"t": "done", "song": sid, "title": info["title"]})
        return
    write_json(d / "meta.json.partial", meta)
    prog("download", 0.0, "노래를 내려받는 중")
    src = fetch.download(a.url, d, progress=prog.stage("download"))
    prog("download", 1.0)
    fetch.fetch_thumbnail(sid, info.get("thumbnail", ""), d / "thumb.jpg")
    if (d / "thumb.jpg").exists():
        try:
            cover.from_image(d / "thumb.jpg", d / "cover.jpg")
        except Exception as e:  # noqa: BLE001
            print("cover:", e)
    prog("convert", 0.3, "음원을 변환하는 중")
    fetch.to_flac(src, d / "audio.flac")
    src.unlink(missing_ok=True)
    prog("convert", 1.0)
    if a.mv:
        try:
            download_mv(d, sid, lambda p: None)
        except Fail as e:
            print("mv:", e)
    finish_song(d, sid, meta, prog)
    emit({"t": "done", "song": sid, "title": meta["title"]})


def cmd_upload(a, data: Path):
    from rhythm import cover, fetch

    src0 = Path(a.file)
    if not src0.is_file() or src0.stat().st_size < 1000:
        raise Fail("파일이 비어 있어요.")
    if src0.stat().st_size > 200 * 1024 * 1024:
        raise Fail("파일이 너무 커요 (200MB 이하).")
    h = hashlib.sha1()
    with src0.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    sid = "up_" + h.hexdigest()[:11]
    d = data / "songs" / sid
    title = src0.stem[:120] or "내 파일"
    prog = Progress(SONG_WEIGHTS)
    if analysis_ok(d) and charts_ok(d):
        emit({"t": "done", "song": sid, "title": title, "already": True})
        return
    d.mkdir(parents=True, exist_ok=True)
    meta = {"id": sid, "title": title, "artist": "내 파일", "duration": 0, "url": "", "source": "upload",
            "created": time.time()}
    write_json(d / "meta.json.partial", meta)
    prog("probe", 1.0)
    prog("download", 1.0)
    prog("convert", 0.3, "음원을 변환하는 중")
    fetch.to_flac(src0, d / "audio.flac")
    if not (d / "cover.jpg").exists():
        how = cover.from_media(fetch.FFMPEG, src0, d / "cover.jpg")
        if how:
            meta["cover"] = how
    prog("convert", 1.0)
    finish_song(d, sid, meta, prog)
    emit({"t": "done", "song": sid, "title": title})


def cmd_reanalyze(a, data: Path):
    d = song_dir(data, a.sid)
    if not (d / "audio.flac").exists() or not (d / "meta.json").exists():
        raise Fail("원본 음원이 없어요.")
    meta = read_json(d / "meta.json")
    prog = Progress(SONG_WEIGHTS)
    for k in ("probe", "download", "convert"):
        prog(k, 1.0)
    finish_song(d, a.sid, meta, prog)
    emit({"t": "done", "song": a.sid, "title": meta.get("title")})


def cmd_charts(a, data: Path):
    if a.sid:
        dirs = [song_dir(data, a.sid)]
    else:
        dirs = [d for d in sorted((data / "songs").glob("*")) if d.is_dir() and analysis_ok(d) and not charts_ok(d)]
    made = []
    for i, d in enumerate(dirs):
        if not analysis_ok(d):
            continue
        emit({"t": "progress", "stage": "chart", "p": round(i / max(1, len(dirs)), 4), "msg": d.name})
        charts = write_charts(d, d.name)
        if (d / "meta.json").exists():
            meta = read_json(d / "meta.json")
            meta["levels6"] = levels6(charts)
            write_json(d / "meta.json", meta)
        made.append(d.name)
    emit({"t": "done", "songs": made})


# ------------------------------------------------------------------ finding songs
def cmd_search(a, data: Path):
    from rhythm import fetch

    items = fetch.search(a.query, 12)
    for it in items:
        d = data / "songs" / it["id"]
        it["have"] = analysis_ok(d) and charts_ok(d)
    emit({"t": "done", "query": a.query, "items": items})


def download_mv(d: Path, sid: str, progress) -> Path:
    """the music video without sound, small enough to decode smoothly behind the notes"""
    from rhythm import fetch
    from yt_dlp import YoutubeDL

    for old in d.glob("mv.*"):
        old.unlink(missing_ok=True)

    def hook(x):
        if x.get("status") == "downloading":
            total = x.get("total_bytes") or x.get("total_bytes_estimate") or 0
            if total:
                progress(min(1.0, x.get("downloaded_bytes", 0) / total))

    opts = fetch._ydl_opts({
        "format": "bv*[height<=720][fps<=30][vcodec^=avc1]/bv*[height<=720][vcodec^=avc1]/bv*[height<=720]/bv*",
        "outtmpl": str(d / "mv.%(ext)s"), "progress_hooks": [hook], "overwrites": True,
    })
    try:
        with YoutubeDL(opts) as ydl:
            ydl.extract_info(f"https://www.youtube.com/watch?v={sid}", download=True)
    except Exception as e:  # noqa: BLE001
        raise Fail(f"뮤직비디오를 받지 못했어요: {str(e)[:200]}") from e
    files = [p for p in d.glob("mv.*") if p.suffix not in (".part", ".ytdl")]
    if not files:
        raise Fail("뮤직비디오 파일이 없어요.")
    return files[0]


def cmd_mv(a, data: Path):
    d = song_dir(data, a.sid)
    meta = read_json(d / "meta.json")
    if meta.get("source") != "youtube":
        raise Fail("유튜브에서 받은 곡만 뮤직비디오가 있어요.")
    prog = Progress({"download": 1.0})
    prog("download", 0.0, "뮤직비디오를 받는 중", force=True)
    p = download_mv(d, a.sid, prog.stage("download"))
    emit({"t": "done", "song": a.sid, "file": p.name})


def cmd_cover(a, data: Path):
    from rhythm import cover

    d = song_dir(data, a.sid)
    raw = Path(a.image).read_bytes()
    if not 100 < len(raw) < 20 * 1024 * 1024:
        raise Fail("이미지 파일을 골라 주세요 (20MB 이하).")
    try:
        cover.from_user_image(raw, d / "cover.jpg")
    except Exception as e:  # noqa: BLE001
        raise Fail("이미지를 읽지 못했어요.") from e
    emit({"t": "done", "song": a.sid})


# ------------------------------------------------------------------ osu!mania charts made by people
def chart_nps(notes) -> float:
    if not notes:
        return 0.0
    ts = [n["t"] for n in notes]
    return len(notes) / max(30.0, max(ts) - min(ts))


def tier_stats(d: Path, sid: str, keys: int, vocals: int) -> dict:
    charts = read_json(d / "charts.json") if charts_ok(d) else write_charts(d, sid)
    out = {}
    for df in charts["diffs"]:
        c = charts["charts"][f"{keys}_{df}_{vocals}"]
        out[df] = {"level": c["meta"]["level"], "nps": chart_nps(c["notes"])}
    return out


def match_tier(stats: dict, nps: float, level: int | None = None) -> tuple[str, str]:
    order = list(stats)

    def dist(st):
        x = 6.0 * abs(math.log(max(nps, 1e-3) / max(st["nps"], 1e-3)))
        return x + (abs(level - st["level"]) if level is not None else 0.0)

    tier = min(order, key=lambda df: dist(stats[df]))
    lo, hi = stats[order[0]], stats[order[-1]]
    rel = ("harder" if tier == order[-1] and nps > hi["nps"] * 1.25
           else "easier" if tier == order[0] and nps < lo["nps"] * 0.75 else "similar")
    return tier, rel


def default_query(meta: dict) -> str:
    if meta.get("track"):
        return f"{meta.get('music_artist', '')} {meta['track']}".strip()
    t = meta.get("title", "")
    t = re.sub(r"[\[【「(（][^\]】」)）]*(official|mv|m/v|lyric|audio|video|가사|자막|해석|発音|ost|cover|커버)[^\]】」)）]*[\]】」)）]",
               " ", t, flags=re.I)
    t = re.sub(r"(?i)\b(official\s*(music\s*)?video|mv|m/v|lyrics?)\b", " ", t)
    t = re.sub(r"[|｜/／×xX]+\s", " ", t)
    return re.sub(r"\s{2,}", " ", t).strip()[:80]


def cmd_osu_search(a, data: Path):
    from rhythm import osu

    d = song_dir(data, a.sid)
    meta = read_json(d / "meta.json")
    an = read_json(d / "analysis.json")
    q = (a.query.strip() or default_query(meta))[:120]
    try:
        sets = osu.search(q)
    except osu.OsuError as e:
        raise Fail(str(e)) from e
    dur, bpm = an["duration"], an["bpm"]
    have = set()
    if (d / "imports").exists():
        for p in (d / "imports").glob("*.json"):
            try:
                have.add(read_json(p).get("set_id"))
            except Exception:  # noqa: BLE001
                pass
    stats = tier_stats(d, a.sid, a.keys if a.keys in (4, 5, 6, 7) else 6, a.vocals)
    for st in sets:
        best = 0
        for b in st["beatmaps"]:
            if b.get("notes"):
                b["nps"] = round(b["notes"] / max(30.0, b.get("drain") or b["length"] or dur), 2)
                b["tier"], b["tier_rel"] = match_tier(stats, b["nps"])
            bb = b["bpm"] or st["bpm"]
            b["bpm_match"] = any(abs(bb * k / bpm - 1) < 0.02 for k in (1, 2, 0.5)) if bb and bpm else False
            b["length_ratio"] = round(b["length"] / dur, 2) if dur else None
            score = (2 if b["bpm_match"] else 0) + (1 if b["length_ratio"] and 0.8 < b["length_ratio"] < 1.15 else 0)
            best = max(best, score)
        st["match"] = best
        st["imported"] = st["set_id"] in have
    sets.sort(key=lambda st: -st["match"])
    emit({"t": "done", "query": q, "sets": sets, "song": {"bpm": bpm, "duration": dur},
          "tiers": {df: round(v["nps"], 2) for df, v in stats.items()}})


def cmd_osu_import(a, data: Path):
    from rhythm import chartgen, fetch, osu

    d = song_dir(data, a.sid)
    if not analysis_ok(d):
        raise Fail("먼저 곡을 분석해 주세요.")
    an = read_json(d / "analysis.json")
    prog = Progress({"download": 0.45, "sync": 0.5, "save": 0.05})
    prog("download", 0.02, "osu!mania 채보를 받는 중", force=True)
    raw = osu.download(int(a.set_id), progress=prog.stage("download"))
    prog("download", 1.0)
    charts, audio = osu.read_osz(raw)
    del raw
    want = {int(x) for x in (a.beatmaps or "").split(",") if x.strip().isdigit()}
    if want:
        charts = [c for c in charts if c["beatmap_id"] in want] or charts
    if not charts:
        raise Fail("이 채보 묶음엔 4~7키 osu!mania 채보가 없어요.")
    prog("sync", 0.05, "원곡과 비교해서 싱크를 맞추는 중")
    import librosa

    y, _ = librosa.load(str(d / "audio.flac"), sr=osu.SR, mono=True)
    ours = osu.onset_env(y)
    del y
    out = d / "imports"
    out.mkdir(exist_ok=True)
    stars = json.loads(a.stars) if a.stars else {}
    syncs, saved = {}, []
    for i, c in enumerate(charts):
        key = (c["audio"].lower(), round(c["bpm"], 2))
        if key not in syncs:
            syncs[key] = osu.sync(fetch.FFMPEG, audio.get(c["audio"].lower()), c, an, ours, an["bpm"])
        sy = syncs[key]
        notes = osu.build_import(c, sy, an, an["duration"])
        prog("sync", (i + 1) / len(charts))
        if len(notes) < 20:
            continue
        iid = str(c["beatmap_id"] or (zlib.crc32(c["file"].encode()) % 10**9))
        level, nps_avg, nps_peak = chartgen._level(notes, an["duration"])
        rec = {"id": iid, "source": "osu", "set_id": c["set_id"] or int(a.set_id), "beatmap_id": c["beatmap_id"],
               "title": c["title"], "artist": c["artist"], "creator": c["creator"], "version": c["version"],
               "keys": c["keys"], "od": c["od"], "stars": stars.get(iid), "bpm": round(c["bpm"], 2),
               "level": level, "nps": round(chart_nps(notes), 2), "nps_avg": round(nps_avg, 2),
               "nps_peak": round(nps_peak, 2), "longs": sum(1 for n in notes if n.get("e") is not None),
               "sync": {k: sy[k] for k in ("rate", "offset", "confidence", "method", "fine_ms", "onset_match")},
               "user_offset": 0, "created": time.time(), "notes": notes}
        write_json(out / f"{iid}.json", rec)
        saved.append(iid)
    if not saved:
        raise Fail("노래 길이에 맞는 채보를 만들지 못했어요.")
    prog("save", 1.0, f"채보 {len(saved)}개를 가져왔어요")
    emit({"t": "done", "song": a.sid, "imported": saved})


# ------------------------------------------------------------------ skins
def cmd_skin_import(a, data: Path):
    from rhythm import skins

    raw = Path(a.file).read_bytes()
    if not raw:
        raise Fail("파일이 비어 있어요.")
    if len(raw) > 200 * 1024 * 1024:
        raise Fail("스킨 파일이 너무 커요 (200MB 이하).")
    try:
        meta = skins.import_qs(raw, data / "skins")
    except skins.SkinError as e:
        raise Fail(str(e)) from e
    emit({"t": "done", "skin": meta})


def cmd_status(a, data: Path):
    from rhythm import fetch, separate

    emit({"t": "done", "ffmpeg": fetch.FFMPEG, "demucs": separate.demucs_status(), "python": sys.executable})


# ------------------------------------------------------------------
def main() -> int:
    for s in (sys.stderr,):
        try:
            s.reconfigure(errors="replace")
        except Exception:  # noqa: BLE001
            pass
    ap = argparse.ArgumentParser(prog="rhythm.cli")
    ap.add_argument("--data", default=str(Path(__file__).resolve().parent.parent / "data"))
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("add"); p.add_argument("url"); p.add_argument("--mv", action="store_true")
    p = sub.add_parser("upload"); p.add_argument("file")
    p = sub.add_parser("reanalyze"); p.add_argument("sid")
    p = sub.add_parser("charts"); p.add_argument("sid", nargs="?")
    p = sub.add_parser("search"); p.add_argument("query")
    p = sub.add_parser("mv"); p.add_argument("sid")
    p = sub.add_parser("cover"); p.add_argument("sid"); p.add_argument("image")
    p = sub.add_parser("osu-search"); p.add_argument("sid"); p.add_argument("query", nargs="?", default="")
    p.add_argument("--keys", type=int, default=6); p.add_argument("--vocals", type=int, default=1)
    p = sub.add_parser("osu-import"); p.add_argument("sid"); p.add_argument("set_id")
    p.add_argument("--beatmaps", default=""); p.add_argument("--stars", default=""); p.add_argument("--title", default="")
    p = sub.add_parser("skin-import"); p.add_argument("file")
    sub.add_parser("status")
    a = ap.parse_args()
    data = Path(a.data)
    (data / "songs").mkdir(parents=True, exist_ok=True)
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    fn = globals()["cmd_" + a.cmd.replace("-", "_")]
    try:
        fn(a, data)
        return 0
    except Fail as e:
        emit({"t": "error", "msg": str(e)})
    except Exception as e:  # noqa: BLE001
        import traceback

        traceback.print_exc()
        msg = re.sub(r"\x1b\[[0-9;]*m", "", str(e)).replace("ERROR: ", "")
        emit({"t": "error", "msg": msg[:300] or type(e).__name__})
    return 1


if __name__ == "__main__":
    sys.exit(main())
