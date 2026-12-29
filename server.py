"""STEMRUSH on this PC: YouTube link -> stems (GPU) -> rhythm analysis -> charts.

The game itself is the web page (WEB_URL, GitHub Pages); it asks this program, at
http://127.0.0.1:8765, for songs and charts. Nothing here draws a screen."""
from __future__ import annotations

import argparse
import contextvars
import secrets
import os
import hashlib
import json
import math
import queue
import re
import shutil
import sys
import threading
import time
import traceback
import uuid
import webbrowser
import zlib
from pathlib import Path

import uvicorn
from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, PlainTextResponse, RedirectResponse, Response
import numpy as np
from PIL import Image
from fastapi.middleware.cors import CORSMiddleware
from starlette.concurrency import run_in_threadpool

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))

from rhythm import analyze, arena, chartgen, cover, fetch, mv, osu, separate, share, skins, store  # noqa: E402
from rhythm.store import audio_path, has_audio  # noqa: E402



def drive_named(label: str) -> Path | None:
    """the root of the plugged-in drive with this name (Windows: any letter; macOS: /Volumes/<name>)"""
    if os.name != "nt":
        p = Path("/Volumes") / label
        return p if p.is_dir() else None
    import ctypes
    k32 = ctypes.windll.kernel32
    k32.SetErrorMode(1)  # an empty card reader must not pop up "insert a disk"
    mask = k32.GetLogicalDrives()
    for i in range(26):
        if not mask >> i & 1:
            continue
        root = f"{chr(65 + i)}:\\"
        buf = ctypes.create_unicode_buffer(261)
        if k32.GetVolumeInformationW(root, buf, 261, None, None, None, None, 0) \
                and buf.value.casefold() == label.casefold():
            return Path(root)
    return None


def find_data_root() -> Path:
    """Where songs, charts, accounts and records are kept. data/ next to this program, unless
    storage.json beside it names a drive ({"label": "sing_note", "folder": "STEMRUSH"}): then that
    folder on the drive, found by the drive's name so its letter may change. Without the drive the
    program waits for it, so nothing is ever saved half here and half there."""
    if os.environ.get("STEMRUSH_DATA"):
        return Path(os.environ["STEMRUSH_DATA"])
    cfg = ROOT / "storage.json"
    if not cfg.exists():
        return ROOT / "data"
    c = json.loads(cfg.read_text(encoding="utf-8"))
    told = False
    while True:
        drive = drive_named(c["label"])
        if drive is not None:
            return drive / c.get("folder", "STEMRUSH")
        if not told:
            try:
                print(f"[STEMRUSH] 곡을 저장하는 USB '{c['label']}'가 안 보여요. 꽂으면 바로 시작해요.", flush=True)
            except Exception:  # noqa: BLE001
                pass
            told = True
        time.sleep(3)


DATA_ROOT = find_data_root()
DATA = DATA_ROOT / "songs"
DATA.mkdir(parents=True, exist_ok=True)
SKINS = DATA_ROOT / "skins"
# skins anyone signed in can pick: put there by whoever uploaded them (their ids start with "pub.")
SHARED_SKINS = DATA_ROOT / "skins_shared"
PUB = "pub."
# songs made for other computers: kept here only until they take them home (or a few hours)
GUEST_DATA = DATA_ROOT / "guest"
GUEST_KEEP = 6 * 3600
# music videos for the game's background, one per YouTube video, shared by every library (rhythm/mv.py)
MV_DIR = DATA_ROOT / "mv"
# audio no song folder holds any more, still played by others (rhythm/store.py)
AUDIO_DIR = DATA_ROOT / "audio"
# the game page; ?pc= tells it which port this program is on
WEB_URL = os.environ.get("STEMRUSH_WEB", "https://ljaegeon10.github.io/STEMRUSH/")
ANALYSIS_VERSION = 3
# the oldest game page (static/game.js PAGE_VERSION) that works with this program; older open pages reload
PAGE_VERSION = 7
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
IMPORT_RE = re.compile(r"^osu:(\d{1,12})$")

app = FastAPI(title="STEMRUSH")


class AnswerErrors:
    """a crash inside a request still answers (JSON 500) inside the CORS layer, so a page on another
    computer reads the real reason instead of the browser's bare "NetworkError" / "Failed to fetch" """
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        started, status, t0 = False, 0, time.time()

        async def snd(m):
            nonlocal started, status
            if m["type"] == "http.response.start":
                started, status = True, m["status"]
            await send(m)
        try:
            await self.app(scope, receive, snd)
            if status >= 500 or (status >= 400 and status not in (404, 409)):
                req_log(scope, status, t0)
        except Exception as e:
            req_log(scope, status or 500, t0, e)
            if started:
                raise
            import traceback
            traceback.print_exc()
            from starlette.responses import JSONResponse
            await JSONResponse({"detail": f"STEMRUSH 프로그램에서 오류가 났어요 ({type(e).__name__}: {str(e)[:160]})"},
                               status_code=500)(scope, receive, send)


def req_log(scope, status: int, t0: float, err: Exception | None = None):
    """failed requests, for finding out later why a page said "NetworkError" (data/logs/requests.log)"""
    try:
        d = DATA_ROOT / "logs"
        d.mkdir(parents=True, exist_ok=True)
        f = d / "requests.log"
        if f.exists() and f.stat().st_size > 2 * 1024 * 1024:
            f.replace(d / "requests.old.log")
        who = "guest" if scope.get("stemrush_guest") else "local"
        line = (f"{time.strftime('%Y-%m-%d %H:%M:%S')} {who} {scope.get('method')} {scope.get('path')} {status} "
                f"{time.time() - t0:.1f}s" + (f" {type(err).__name__}: {str(err)[:200]}" if err else ""))
        with f.open("a", encoding="utf-8") as fh:
            print(line, file=fh)
    except OSError:
        pass


app.add_middleware(AnswerErrors)   # innermost of ours: CORS and gzip wrap its answers too
from fastapi.middleware.gzip import GZipMiddleware  # noqa: E402
app.add_middleware(GZipMiddleware, minimum_size=2048)   # analysis and charts are big JSON; the tunnel is slow




# The game page can also be opened from the web (https://<name>.github.io): it then asks this program,
# on this PC, for everything. Only those pages (and this PC's own) may; nothing else on the web can.
WEB_ORIGINS = r"https://[A-Za-z0-9-]+\.github\.io|http://(127\.0\.0\.1|localhost)(:\d+)?"
# Chrome asks before a web page may reach a program on this PC (Private Network Access): say yes, to those pages only
app.add_middleware(CORSMiddleware, allow_origin_regex=WEB_ORIGINS, allow_methods=["*"], allow_headers=["*"],
                   allow_private_network=True, max_age=600)

STAGES = [
    ("probe", "영상 정보 확인"),
    ("download", "오디오 다운로드"),
    ("convert", "오디오 변환"),
    ("separate", "스템 분리 (6트랙)"),
    ("analyze", "리듬 분석"),
    ("chart", "채보 패턴 준비"),
]

OSU_STAGES = [("download", "채보 받기"), ("sync", "원곡에 싱크 맞추기"), ("save", "저장")]
OSU_WEIGHTS = {"download": 0.45, "sync": 0.5, "save": 0.05}

jobs: dict[str, dict] = {}
job_queue: "queue.Queue[str]" = queue.Queue()
chart_cache: dict[tuple, dict] = {}
analysis_cache: dict[str, dict] = {}
cover_lock = threading.Lock()
# other computers using this PC as their server (rhythm/share.py)
SHARE = share.Share(DATA_ROOT / "bin")


# ------------------------------------------------------------------ whose library
# Server mode: everyone signs in, and each account has its own library (songs and skins) on this
# computer, under data/users/<id>. This computer's own page (no account) uses data/songs as always.
USERS_DIR = DATA_ROOT / "users"
USER: contextvars.ContextVar = contextvars.ContextVar("stemrush_user", default=None)


def user_home(name: str) -> Path:
    return USERS_DIR / hashlib.sha1(name.lower().encode()).hexdigest()[:16]


def lib() -> Path:
    """the songs folder of whoever this request (or job) is for"""
    u = USER.get()
    if not u:
        return DATA
    d = user_home(u) / "songs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def skin_root() -> Path:
    u = USER.get()
    return user_home(u) / "skins" if u else SKINS


# ------------------------------------------------------------------ helpers
def song_dir(song_id: str) -> Path:
    if not ID_RE.match(song_id):
        raise HTTPException(400, "bad id")
    return lib() / song_id


def ck(sid: str) -> str:
    """cache key of a song: its folder (the same id can be in several libraries)"""
    return str(song_dir(sid))


def read_json(p: Path):
    return json.loads(p.read_text(encoding="utf-8"))


def write_json(p: Path, obj):
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8")
    tmp.replace(p)


def load_analysis(song_id: str) -> dict:
    key = ck(song_id)
    if key in analysis_cache:
        return analysis_cache[key]
    p = song_dir(song_id) / "analysis.json"
    if not p.exists():
        raise HTTPException(404, "not analyzed")
    an = read_json(p)
    analysis_cache[key] = an
    while len(analysis_cache) > 48:
        analysis_cache.pop(next(iter(analysis_cache)))
    retime_later(p.parent, an)
    return an


# ------------------------------------------------------------------ older analyses: notes onto the attacks
_retime_lock = threading.Lock()
_retime_seen: set[str] = set()


def stems_for(d: Path) -> Path | None:
    """the folder with this song's separated stems: its own, or the same song in another library"""
    need = ("drums.flac", "bass.flac")
    for o in [d, DATA / d.name, *USERS_DIR.glob(f"*/songs/{d.name}")]:
        if has_audio(o) and all((o / f).exists() for f in need):
            return o
    return None


def retime_later(d: Path, an: dict):
    """A song analysed before notes were pinned to their attacks (analysis "timing" < 2): analyse
    it again from its stems in the background (no separation; a minute or so) and keep everything
    else in the file. The next chart of it lands on the sound. Without stems anywhere it stays as is."""
    if an.get("timing", 1) >= chartgen.TIMING or an.get("version") != ANALYSIS_VERSION or str(d) in _retime_seen:
        return
    if an.get("chart_rules") == 1:   # kept on the previous rules: its charts stay exactly as they are
        return
    _retime_seen.add(str(d))

    def work():
        with _retime_lock:
            try:
                if any(j.get("dir") == str(d) and j["status"] in ("queued", "running") for j in list(jobs.values())):
                    _retime_seen.discard(str(d))   # being made again anyway
                    return
                src = stems_for(d)
                p = d / "analysis.json"
                old = read_json(p)
                if src is None or old.get("timing", 1) >= chartgen.TIMING:
                    return
                new = None
                if src != d:   # another library may have redone it already
                    try:
                        o = read_json(src / "analysis.json")
                        if o.get("timing", 1) >= chartgen.TIMING and o.get("version") == ANALYSIS_VERSION:
                            new = o
                    except Exception:  # noqa: BLE001
                        pass
                t0 = time.time()
                if new is None:
                    new = analyze.analyze(src, old.get("method", ""))
                write_json(p, {**old, **new, "version": ANALYSIS_VERSION, "timing": chartgen.TIMING})
                forget_song(d)
                mp = d / "meta.json"
                if mp.exists():
                    meta = read_json(mp)
                    meta["bpm"] = new["bpm"]
                    meta["levels6"] = {df: chartgen.generate(new, 6, df, seed=d.name)["meta"]["level"]
                                       for df in chartgen.DIFF_ORDER}
                    write_json(mp, meta)
                print(f"[timing] {d.name}: notes now on the attacks ({time.time() - t0:.0f}s)", flush=True)
            except Exception as e:  # noqa: BLE001
                print(f"[timing] {d.name}: {e}", flush=True)
    threading.Thread(target=work, daemon=True, name="retime").start()


def song_dirs() -> list[Path]:
    """every song folder on this computer (the guest area aside)"""
    bases = [DATA, *(u / "songs" for u in USERS_DIR.iterdir())] if USERS_DIR.exists() else [DATA]
    return [d for b in bases if b.is_dir() for d in b.iterdir() if d.is_dir()]


def release_audio(d: Path):
    try:
        store.release(d, song_dirs(), AUDIO_DIR)
    except Exception:  # noqa: BLE001
        traceback.print_exc()


def forget_song(d: Path):
    analysis_cache.pop(str(d), None)
    for k in [k for k in chart_cache if k[0] == str(d)]:
        chart_cache.pop(k, None)


def is_ready(d: Path) -> bool:
    p = d / "analysis.json"
    if not (p.exists() and has_audio(d) and (d / "meta.json").exists()):
        return False
    try:
        return read_json(p).get("version") == ANALYSIS_VERSION
    except Exception:  # noqa: BLE001
        return False


def is_stale(d: Path) -> bool:
    """Analysed by an older version (e.g. before melody notes) but the audio is still here."""
    p = d / "analysis.json"
    if not (p.exists() and has_audio(d) and (d / "meta.json").exists()):
        return False
    try:
        return read_json(p).get("version") != ANALYSIS_VERSION
    except Exception:  # noqa: BLE001
        return True


def ensure_cover(d: Path) -> bool:
    """Album cover for the disc UI: built once from the thumbnail (or kept from the file)."""
    c = d / "cover.jpg"
    if c.exists():
        return True
    with cover_lock:
        if c.exists():
            return True
        try:
            meta = read_json(d / "meta.json") if (d / "meta.json").exists() else {}
            th = d / "thumb.jpg"
            if meta.get("source") == "youtube":
                # older songs only had the 480px thumbnail: try the HD one first
                try:
                    small = not th.exists() or Image.open(th).width < 1000
                except Exception:  # noqa: BLE001
                    small = True
                if small:
                    hd = d / "thumb_hd.jpg"
                    if fetch.fetch_thumbnail(meta.get("id", d.name), "", hd):
                        if Image.open(hd).width > (Image.open(th).width if th.exists() else 0):
                            hd.replace(th)
                    hd.unlink(missing_ok=True)
            if th.exists():
                how = cover.from_image(th, c)
                print(f"[cover] {d.name}: {how}")
                return True
        except Exception as e:  # noqa: BLE001
            print(f"[cover] {d.name}: failed: {e}")
    return False


CLIENT_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")


def client_key(req: Request) -> str:
    """which other computer this is: the id its page keeps (X-Stemrush-Client), else its IP"""
    c = req.headers.get("x-stemrush-client", "")
    if CLIENT_RE.match(c):
        return "c:" + c
    ip = (req.headers.get("x-forwarded-for") or "").split(",")[0].strip()
    return "ip:" + (ip or (req.client.host if req.client else "?"))


def guest_room(req: Request) -> str:
    """for a job another computer starts: who it belongs to ('' for this computer). No limit on how
    many; they are made one after another."""
    if not is_guest(req):
        return ""
    sweep_guest()
    u = USER.get()
    return "u:" + u.lower() if u else client_key(req)


def sweep_guest():
    """songs other computers never came back for"""
    if not GUEST_DATA.exists():
        return
    busy = {j.get("dir") for j in list(jobs.values()) if j["status"] in ("queued", "running")}
    for d in GUEST_DATA.iterdir():
        try:
            if str(d) not in busy and time.time() - d.stat().st_mtime > GUEST_KEEP:
                shutil.rmtree(d, ignore_errors=True)
        except OSError:
            pass


def job_dir(job: dict, sid: str) -> Path:
    """where a job's song goes: the account's library (or this computer's); the guest area for
    other computers without an account"""
    if job.get("guest") and not job.get("user") and not is_ready(DATA / sid):
        return GUEST_DATA / sid
    return lib() / sid


SONG_FILES = ("meta.json", "analysis.json", "audio.flac", "cover.jpg", "thumb.jpg")

mv_queue: "queue.Queue[tuple[str, dict]]" = queue.Queue()
mv_waiting: set[str] = set()
mv_lock = threading.Lock()


def want_mv(vid: str, meta: dict) -> str:
    """the song's music video: 'video' (here to send), 'cover' (a still picture: the cover is used),
    'none' (can't be had), or 'pending' (being fetched; asked for now if it wasn't)"""
    i = mv.info(MV_DIR, vid)
    if i.get("kind") in ("video", "cover"):
        return i["kind"]
    if i.get("kind") == "error":
        return "none"
    with mv_lock:
        if vid not in mv_waiting:
            mv_waiting.add(vid)
            mv_queue.put((vid, {"artist": meta.get("artist", "")}))
    return "pending"


def mv_worker():
    while True:
        vid, meta = mv_queue.get()
        try:
            if not mv.info(MV_DIR, vid):
                mv.fetch_mv(MV_DIR, vid, meta)
            if mv.info(MV_DIR, vid).get("kind") == "video":
                mv.inspect(MV_DIR, vid)
                mv.make_low(MV_DIR, vid)
        except Exception:  # noqa: BLE001
            traceback.print_exc()
        finally:
            with mv_lock:
                mv_waiting.discard(vid)


threading.Thread(target=mv_worker, daemon=True, name="mv").start()


def mv_low_backfill():
    """the videos fetched before: black bars cut off, brightness noted, and the light copy made"""
    time.sleep(20)
    for p in sorted(MV_DIR.glob("*.mp4")) if MV_DIR.is_dir() else []:
        vid = p.name[:-4]
        if "." in vid:
            continue
        try:
            with mv_lock:
                busy = vid in mv_waiting
            if busy:
                continue   # the worker does it
            mv.inspect(MV_DIR, vid)
            if not mv.low_path(MV_DIR, vid).exists():
                mv.make_low(MV_DIR, vid)
        except Exception:  # noqa: BLE001
            traceback.print_exc()


threading.Thread(target=mv_low_backfill, daemon=True, name="mv-low").start()


COVERS_HD_DONE = DATA_ROOT / "covers_hd.done"


def covers_hd_upgrade():
    """Once per computer: every YouTube song gets the biggest thumbnail the video has, and its cover is
    made again from it at full size (covers used to be squeezed to 600px). A cover someone picked
    themselves is kept: it is told apart by not matching what the thumbnail gives."""
    if COVERS_HD_DONE.exists():
        return
    time.sleep(5)
    done = kept = 0
    for d in song_dirs():
        try:
            meta = read_json(d / "meta.json") if (d / "meta.json").exists() else {}
            if meta.get("source") != "youtube" or meta.get("cover") == "user":
                continue
            th, c = d / "thumb.jpg", d / "cover.jpg"
            with cover_lock:
                if c.exists() and th.exists():
                    check = d / "cover_check.jpg"
                    cover.from_image(th, check, size=Image.open(c).width)
                    a, b = Image.open(c).convert("L"), Image.open(check).convert("L")
                    diff = np.abs(np.asarray(a, np.int16) - np.asarray(b.resize(a.size), np.int16)).mean()
                    check.unlink(missing_ok=True)
                    if diff > 12:  # not made from this thumbnail: picked by hand
                        write_json(d / "meta.json", meta | {"cover": "user"})
                        kept += 1
                        continue
                hd = d / "thumb_hd.jpg"
                if fetch.fetch_thumbnail(meta.get("id", d.name), "", hd):
                    if Image.open(hd).width >= (Image.open(th).width if th.exists() else 0):
                        hd.replace(th)  # the old, smaller thumbnail goes
                    hd.unlink(missing_ok=True)
                if th.exists():
                    cover.from_image(th, c)
                    done += 1
        except Exception as e:  # noqa: BLE001
            print(f"[cover] {d.name}: hd upgrade failed: {e}")
    print(f"[cover] hd: {done} covers made again, {kept} picked by hand kept")
    COVERS_HD_DONE.write_text(str(time.time()))


threading.Thread(target=covers_hd_upgrade, daemon=True, name="covers-hd").start()


def song_mv_id(d: Path) -> tuple[str | None, dict]:
    """the YouTube video a song came from (None: uploaded from a file)"""
    try:
        meta = read_json(d / "meta.json")
    except Exception:  # noqa: BLE001
        return None, {}
    vid = meta.get("id") or d.name
    if meta.get("source") != "youtube" or not fetch.VIDEO_ID.match(vid):
        return None, meta
    return vid, meta


def copy_song(src: Path, d: Path) -> bool:
    """a song this computer already made, into an account's library: no need to separate it again
    (only what playing needs; the stems stay behind)"""
    if not is_ready(src) or is_ready(d):
        return False
    d.mkdir(parents=True, exist_ok=True)
    for f in SONG_FILES[1:]:
        if f == "audio.flac":
            a = audio_path(src)
            if GUEST_DATA in a.parents:   # the guest area is emptied after a while: a copy of its own
                shutil.copy2(a, d / f)
            else:
                store.point(d, a)
        elif (src / f).exists():
            shutil.copy2(src / f, d / f)
    m = read_json(src / "meta.json")
    m["created"] = time.time()
    write_json(d / "meta.json", m)
    return True


YT_ID_RE = re.compile(r"(?:youtu\.be/|[?&]v=|/shorts/|/embed/|/live/)([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])")


def made_copy(sid: str) -> Path | None:
    """a ready copy of this song that anyone on this computer already made: this computer's library,
    then every account's, then the guest area"""
    if not ID_RE.match(sid or ""):
        return None
    places = [DATA / sid]
    if USERS_DIR.exists():
        places += [u / "songs" / sid for u in USERS_DIR.iterdir()]
    places.append(GUEST_DATA / sid)
    return next((p for p in places if is_ready(p)), None)


def bring_made(sid: str, d: Path) -> bool:
    """someone already made this song: copy it into d instead of making it again"""
    src = made_copy(sid)
    return bool(src) and src.resolve() != d.resolve() and copy_song(src, d)


def ready_job(title: str, sid: str, d: Path, guest: str, msg: str) -> dict:
    """a job that is done from the start (the song was already there)"""
    job = new_job("noop", title=title, guest=guest, dir=str(d))
    job.update(status="done", song_id=sid, progress=1.0, message=msg, stages={k: 1.0 for k, _ in STAGES})
    return job


def new_job(kind: str, **kw) -> dict:
    jid = uuid.uuid4().hex[:12]
    job = {"id": jid, "kind": kind, "status": "queued", "stage": None, "progress": 0.0,
           "stages": {k: 0.0 for k, _ in STAGES}, "message": "대기 중…", "song_id": None,
           "title": kw.get("title"), "error": None, "created": time.time(), "user": USER.get(), **kw}
    jobs[jid] = job
    job_queue.put(jid)
    return job


def set_stage(job, stage, p=0.0, msg=None):
    job["stage"] = stage
    job["stages"][stage] = p
    if msg:
        job["message"] = msg
    weights = job.get("weights") or {"probe": 0.03, "download": 0.22, "convert": 0.05, "separate": 0.45,
                                     "analyze": 0.2, "chart": 0.05}
    job["progress"] = round(sum(w * job["stages"].get(k, 0) for k, w in weights.items()), 4)


# ------------------------------------------------------------------ pipeline
def run_job(job: dict):
    tok = USER.set(job.get("user"))   # the job works in its account's library
    try:
        return _run_job(job)
    finally:
        USER.reset(tok)


def _run_job(job: dict):
    if job["kind"] == "noop" or job["status"] == "done":
        return
    job["status"] = "running"
    if job["kind"] == "osu":
        return run_osu_import(job)
    if job["kind"] == "youtube":
        set_stage(job, "probe", 0.2, "영상 정보를 확인하는 중…")
        info = fetch.probe(job["url"])
        sid = info["id"]
        job["title"] = info["title"]
        d = job_dir(job, sid)
        job["dir"] = str(d)
        set_stage(job, "probe", 1.0)
        if d.parent != GUEST_DATA and fetch.VIDEO_ID.match(sid):   # a guest's song goes home: its PC gets it
            want_mv(sid, {"artist": info["uploader"]})
        if bring_made(sid, d):
            set_stage(job, "download", 1.0, "다른 사람이 이미 만든 곡이라 바로 불러왔어요")
        if is_ready(d):
            for k, _ in STAGES:
                set_stage(job, k, 1.0)
            job["song_id"] = sid
            job["message"] = "이미 분석된 곡이에요!"
            return
        d.mkdir(parents=True, exist_ok=True)
        if is_stale(d):
            job["kind"], job["song_id_hint"] = "reanalyze", sid
            return run_job_reanalyze(job)
        meta = {"id": sid, "title": info["title"], "artist": info["uploader"], "duration": info["duration"],
                "url": info["webpage_url"], "source": "youtube", "created": time.time(),
                "track": info.get("track", ""), "music_artist": info.get("artist", ""), "album": info.get("album", "")}
        write_json(d / "meta.json.partial", meta)
        set_stage(job, "download", 0.0, "오디오를 내려받는 중…")
        src = fetch.download(job["url"], d, progress=lambda p: set_stage(job, "download", p))
        set_stage(job, "download", 1.0)
        fetch.fetch_thumbnail(sid, info.get("thumbnail", ""), d / "thumb.jpg")
        (d / "cover.jpg").unlink(missing_ok=True)
        ensure_cover(d)
    elif job["kind"] == "reanalyze":
        return run_job_reanalyze(job)
    else:  # upload
        sid = job["song_id_hint"]
        d = Path(job["dir"]) if job.get("dir") else lib() / sid
        meta = read_json(d / "meta.json.partial")
        src = Path(job["src"])
        set_stage(job, "probe", 1.0)
        set_stage(job, "download", 1.0)

    set_stage(job, "convert", 0.3, "오디오를 변환하는 중…")
    fetch.to_flac(src, d / "audio.flac")
    if job["kind"] == "upload" and not (d / "cover.jpg").exists():
        how = cover.from_media(fetch.FFMPEG, src, d / "cover.jpg")
        if how:
            meta["cover"] = how
    try:
        src.unlink()
    except OSError:
        pass
    set_stage(job, "convert", 1.0)
    separate_and_analyze(job, d, sid, meta)


def run_job_reanalyze(job: dict):
    sid = job["song_id_hint"]
    d = Path(job["dir"]) if job.get("dir") else lib() / sid
    meta = read_json(d / "meta.json")
    job["title"] = meta.get("title")
    for k in ("probe", "download", "convert"):
        set_stage(job, k, 1.0)
    separate_and_analyze(job, d, sid, meta)


def separate_and_analyze(job: dict, d: Path, sid: str, meta: dict):
    st = separate.demucs_status()
    label = f"Demucs · {st.get('device_name')}" if st["available"] else "HPSS (간이 분리)"
    set_stage(job, "separate", 0.02, f"드럼 · 베이스 · 기타 · 피아노 · 보컬을 분리하는 중… ({label})")
    sep = separate.separate(audio_path(d), d, progress=lambda p: set_stage(job, "separate", p))
    set_stage(job, "separate", 1.0)

    set_stage(job, "analyze", 0.05, "비트 · 드럼 · 베이스 · 멜로디 라인을 분석하는 중…")
    an = analyze.analyze(d, sep["method"], progress=lambda p: set_stage(job, "analyze", p))
    an["version"] = ANALYSIS_VERSION
    an["timing"] = chartgen.TIMING
    write_json(d / "analysis.json", an)
    job["dir"] = str(d)
    forget_song(d)

    set_stage(job, "chart", 0.3, "인기 채보 패턴을 입히는 중…")
    levels = {}
    for diff in chartgen.DIFF_ORDER:
        c = chartgen.generate(an, 6, diff, seed=sid)
        levels[diff] = c["meta"]["level"]
    meta.update({"bpm": an["bpm"], "method": sep["method"], "device": sep.get("device"),
                 "duration": an["duration"], "levels6": levels,
                 "instruments": [k for k, v in (an.get("melody_levels") or {}).items()
                                 if v >= analyze.MIN_STEM_LEVEL and k in (an.get("melody") or {})]})
    write_json(d / "meta.json", meta)
    (d / "meta.json.partial").unlink(missing_ok=True)
    set_stage(job, "chart", 1.0, "완료!")
    job["song_id"] = sid
    job["status"] = "done"


# ------------------------------------------------------------------ charts made by people (osu!mania)
def run_osu_import(job: dict):
    sid = job["song_id_hint"]
    if job.get("dir"):   # another computer's song: its audio and analysis came with the job
        d = Path(job["dir"])
        if job.get("stash") and not has_audio(d):
            fetch.to_flac(Path(job["stash"]), d / "audio.flac")
        an = read_json(d / "analysis.json")
    else:
        d = song_dir(sid)
        an = load_analysis(sid)
    set_stage(job, "download", 0.02, "osu!mania 채보를 받는 중…")
    data = osu.download(job["set_id"], progress=lambda p: set_stage(job, "download", p))
    set_stage(job, "download", 1.0)
    charts, audio = osu.read_osz(data)
    del data
    want = set(int(x) for x in job.get("beatmap_ids") or [])
    if want:
        charts = [c for c in charts if c["beatmap_id"] in want] or charts
    if not charts:
        raise osu.OsuError("이 채보 묶음엔 4~7키 osu!mania 채보가 없어요.")
    set_stage(job, "sync", 0.05, "원곡 음원과 비교해서 싱크를 맞추는 중…")
    import librosa
    y, _ = librosa.load(str(audio_path(d)), sr=osu.SR, mono=True)
    ours = osu.onset_env(y)
    del y
    out = d / "imports"
    out.mkdir(exist_ok=True)
    syncs, saved = {}, []
    stars = {str(k): v for k, v in (job.get("stars") or {}).items()}
    for i, c in enumerate(charts):
        key = (c["audio"].lower(), round(c["bpm"], 2))
        if key not in syncs:
            syncs[key] = osu.sync(fetch.FFMPEG, audio.get(c["audio"].lower()), c, an, ours, an["bpm"])
        sy = syncs[key]
        notes = osu.build_import(c, sy, an, an["duration"])
        set_stage(job, "sync", (i + 1) / len(charts))
        if len(notes) < 20:
            continue
        iid = str(c["beatmap_id"] or (zlib.crc32(c["file"].encode()) % 10**9))
        rec = {"id": iid, "source": "osu", "set_id": c["set_id"] or job["set_id"], "beatmap_id": c["beatmap_id"],
               "title": c["title"], "artist": c["artist"], "creator": c["creator"], "version": c["version"],
               "keys": c["keys"], "od": c["od"], "stars": stars.get(iid), "bpm": round(c["bpm"], 2),
               "sync": {k: sy[k] for k in ("rate", "offset", "confidence", "method", "fine_ms", "onset_match")},
               "user_offset": 0, "created": time.time(), "notes": notes}
        write_json(out / f"{iid}.json", rec)
        saved.append(iid)
    if not saved:
        raise osu.OsuError("노래 길이에 맞는 채보를 만들지 못했어요.")
    forget_song(d)
    set_stage(job, "save", 1.0, f"채보 {len(saved)}개를 가져왔어요")
    job["song_id"] = sid
    job["imported"] = saved


def import_dir(sid: str) -> Path:
    return song_dir(sid) / "imports"


def chart_nps(notes) -> float:
    """notes per second over the part of the song the chart covers (a TV-size map is not 'easy')"""
    if not notes:
        return 0.0
    ts = [n["t"] for n in notes]
    return len(notes) / max(30.0, max(ts) - min(ts))


def tier_stats(sid: str, keys: int, vocals: bool = True) -> dict:
    """level, note count and density of this song's own four difficulties"""
    out = {}
    for diff in chartgen.TIER_ORDER:
        c = get_chart(sid, keys, diff, vocals)
        out[diff] = {"level": c["meta"]["level"], "notes": c["meta"]["notes"], "nps": chart_nps(c["notes"])}
    return out


def match_tier(stats: dict, nps: float, level: int | None = None) -> tuple[str, str]:
    """the difficulty a chart made by someone else sits next to: closest density (and level, when
    known). 'harder' / 'easier' when it is clearly past either end of the range."""
    def dist(st):
        d = 6.0 * abs(math.log(max(nps, 1e-3) / max(st["nps"], 1e-3)))
        return d + (abs(level - st["level"]) if level is not None else 0.0)
    tier = min(chartgen.TIER_ORDER, key=lambda df: dist(stats[df]))
    lo, hi = stats[chartgen.TIER_ORDER[0]], stats[chartgen.TIER_ORDER[-1]]
    rel = ("harder" if tier == chartgen.TIER_ORDER[-1] and nps > hi["nps"] * 1.25
           else "easier" if tier == chartgen.TIER_ORDER[0] and nps < lo["nps"] * 0.75 else "similar")
    return tier, rel


def list_imports(sid: str, vocals: bool | None = None) -> list[dict]:
    """vocals given: also link each chart to the song's own difficulty it is closest to"""
    d = import_dir(sid)
    out = []
    stats = {}
    if d.exists():
        for p in d.glob("*.json"):
            try:
                r = read_json(p)
            except Exception:  # noqa: BLE001
                continue
            notes = r.pop("notes", [])
            r["notes"] = len(notes)
            r["longs"] = sum(1 for n in notes if n.get("e") is not None)
            r["level"] = chartgen._level(notes, load_analysis(sid)["duration"])[0] if notes else 1
            if vocals is not None and notes:
                K = int(r["keys"])
                if K not in stats:
                    stats[K] = tier_stats(sid, K, vocals)
                r["nps"] = round(chart_nps(notes), 2)
                r["tier"], r["tier_rel"] = match_tier(stats[K], r["nps"], r["level"])
            out.append(r)
    out.sort(key=lambda r: (r["keys"], r["level"], r.get("created", 0)))
    return out


def build_import_chart(sid: str, iid: str) -> dict:
    p = import_dir(sid) / f"{iid}.json"
    if not p.exists():
        raise HTTPException(404, "가져온 채보가 없어요.")
    rec = read_json(p)
    an = load_analysis(sid)
    K = int(rec["keys"])
    base = get_chart(sid, K, "normal", True)  # beats, bars, energy, stem fx of the song
    return import_chart_from(rec, base, an)


def import_chart_from(rec: dict, base: dict, an: dict) -> dict:
    iid = str(rec.get("id"))
    K = int(rec["keys"])
    off = float(rec.get("user_offset", 0)) / 1000.0
    notes = [{"t": round(n["t"] + off, 4), "l": n["l"], "e": None if n["e"] is None else round(n["e"] + off, 4),
              "k": n["k"]} for n in rec["notes"]]
    level, nps_avg, nps_peak = chartgen._level(notes, an["duration"])
    taps = sum(1 for n in notes if n["e"] is None)
    ln = len(notes) - taps
    groups = {"k": "drums", "s": "drums", "h": "drums", "c": "drums", "b": "bass", "x": "other"}
    src = {"drums": 0, "bass": 0, "melody": 0, "other": 0}
    for n in notes:
        src[groups.get(n["k"], "melody")] += 1
    meta = dict(base["meta"]) | {
        "keys": K, "difficulty": f"osu:{iid}", "level": level, "notes": len(notes), "taps": taps, "longs": ln,
        "judgements": taps + 2 * ln, "nps_avg": round(nps_avg, 2), "nps_peak": round(nps_peak, 2), "patterns": {},
        "sources": src, "diff_name": rec.get("version") or "osu!mania", "creator": rec.get("creator", ""),
        "imported": True, "sync": rec.get("sync"), "user_offset": rec.get("user_offset", 0)}
    return base | {"meta": meta, "notes": notes, "callouts": []}


def default_query(meta: dict) -> str:
    if meta.get("track"):
        return f"{meta.get('music_artist', '')} {meta['track']}".strip()
    t = meta.get("title", "")
    t = re.sub(r"[\[【「(（][^\]】」)）]*(official|mv|m/v|lyric|audio|video|가사|자막|해석|発音|ost|cover|커버)[^\]】」)）]*[\]】」)）]",
               " ", t, flags=re.I)
    t = re.sub(r"(?i)\b(official\s*(music\s*)?video|mv|m/v|lyrics?)\b", " ", t)
    t = re.sub(r"[|｜/／×xX]+\s", " ", t)
    return re.sub(r"\s{2,}", " ", t).strip()[:80]


def worker():
    while True:
        jid = job_queue.get()
        job = jobs.get(jid)
        if not job:
            continue
        try:
            run_job(job)
            job["status"] = "done"
            job["progress"] = 1.0
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            job["status"] = "error"
            job["error"] = str(e)
            job["message"] = str(e)


threading.Thread(target=worker, daemon=True).start()


# ------------------------------------------------------------------ routes
@app.get("/")
def index(request: Request):
    """opened by hand: the game is the web page, pointed at this program. Through the public server
    (Funnel) it is this program's own copy of the page, for networks where GitHub is blocked."""
    if request.scope.get("stemrush_public"):
        # the page sits under whatever path the tunnel mounted us at (/, or /stemrush on port 443):
        # the browser knows that path, so it works out where the page is
        return HTMLResponse('<!DOCTYPE html><meta charset="utf-8"><title>STEMRUSH</title>'
                            '<script>location.replace(location.pathname.replace(/\\/?$/, "/") + "static/index.html")</script>')
    if is_guest(request):
        return RedirectResponse(share_info()["link"] or WEB_URL)
    return RedirectResponse(game_url(request.url.port or 8765))


@app.get("/static/{rel:path}")
def page_file(rel: str, request: Request):
    """the game page served by this program itself (http://127.0.0.1:8765/static/index.html): the same
    page as on the web, used on Macs, where Safari won't let an https page reach this program over http,
    and through the public server, where GitHub Pages is blocked (school networks)"""
    if is_guest(request) and not request.scope.get("stemrush_public"):
        raise HTTPException(404)
    base = (ROOT / "static").resolve()
    p = (base / (rel or "index.html")).resolve()
    if base not in p.parents or not p.is_file():
        raise HTTPException(404)
    return FileResponse(p, headers={"Cache-Control": "no-cache"})


def game_url(port: int) -> str:
    """where to open the game: the web page (Windows), or this program's own copy (Mac)"""
    if sys.platform == "darwin":
        return f"http://127.0.0.1:{port}/static/index.html"
    return f"{WEB_URL}?pc=127.0.0.1:{port}"


@app.get("/api/version")
def version():
    """which update is installed (app/version.txt, written by the launcher), and whether a song is
    being made right now (the launcher waits for that before restarting the server for an update)"""
    try:
        lines = (ROOT / "version.txt").read_text(encoding="utf-8").splitlines()
        v = {"seq": int(lines[0]), "version": lines[1] if len(lines) > 1 else ""}
    except (OSError, ValueError, IndexError):
        v = {"seq": 0, "version": "dev"}
    return v | {"busy": sum(1 for j in list(jobs.values()) if j["status"] in ("queued", "running")), "page": PAGE_VERSION}


@app.get("/api/status")
def status(request: Request):
    return {"demucs": separate.demucs_status(), "version": ANALYSIS_VERSION, "guest": is_guest(request)}


def is_guest(request: Request) -> bool:
    """came in from another computer, through the share tunnel"""
    return bool(request.scope.get("stemrush_guest"))


def is_local(request: Request) -> bool:
    host = request.client.host if request.client else ""
    return not is_guest(request) and host in ("127.0.0.1", "::1", "localhost")


# ------------------------------------------------------------------ other computers (server mode)
OPEN_PATHS = ("/", "/api/version", "/api/status")
HOST_ONLY = ("/api/public", "/api/share", "/api/users")


def guest_may(method: str, path: str, user: str | None) -> int:
    """other computers: 0 = come in. Without an account only the sign-in door and the version;
    with one, their own library (everything but turning the server on/off and managing accounts)."""
    if method == "OPTIONS" or path in OPEN_PATHS or path.startswith("/api/auth/"):
        return 0
    if method in ("GET", "HEAD") and GAME_BOARD_PATH.match(path):
        return 0   # the library's rankings: anyone may look
    if path == "/api/arena/ws" or (method in ("GET", "HEAD") and path == "/api/arena/map"):
        return 0   # Afterbell: classmates come in with just a name and a room code
    if method in ("GET", "HEAD") and path.startswith("/static/"):
        return 0   # the game page's own files: the same ones GitHub Pages hands to anyone
    if not user:
        return 401
    if any(path == h or path.startswith(h + "/") for h in HOST_ONLY):
        # an admin account looks after the accounts from anywhere (turning the server on and off stays here)
        if (path == "/api/users" or path.startswith("/api/users/")) and Accounts.is_admin(user):
            return 0
        return 403
    return 0 if path.startswith("/api/") else 403


async def refuse(scope, receive, send, msg: str, code: int = 403):
    resp = JSONResponse({"detail": msg}, code, headers={"Access-Control-Allow-Origin": "*"})
    await resp(scope, receive, send)


async def let_in(inner, scope, receive, send, path: str):
    """the account the request comes with (X-Stemrush-Token, or ?st= for pictures), then the gate"""
    user = Accounts.user_of(token_of(scope))
    code = guest_may(scope.get("method", "GET"), path, user)
    if code:
        return await refuse(scope, receive, send, "로그인해 주세요." if code == 401 else "서버 컴퓨터에서만 할 수 있어요.", code)
    tok = USER.set(user)
    try:
        await inner(dict(scope, path=path, raw_path=path.encode(), stemrush_guest=True), receive, send)
    finally:
        USER.reset(tok)


def token_of(scope) -> str:
    for k, v in scope.get("headers") or []:
        if k == b"x-stemrush-token":
            return v.decode("latin-1")
    from urllib.parse import parse_qs
    q = parse_qs((scope.get("query_string") or b"").decode("latin-1"))
    return (q.get("st") or [""])[0]


class Accounts:
    """names and passwords (scrypt) in data/users.json, signed-in browsers in data/sessions.json
    (only a hash of each token is kept)"""
    lock = threading.Lock()
    USERS_FILE = DATA_ROOT / "users.json"
    SESS_FILE = DATA_ROOT / "sessions.json"
    NAME_RE = re.compile(r"^[0-9A-Za-z가-힣_.-]{2,20}$")
    KEEP = 90 * 86400
    users: dict = {}
    sess: dict = {}
    fails: dict = {}
    _dirty = 0.0

    @classmethod
    def load(cls):
        for attr, f in (("users", cls.USERS_FILE), ("sess", cls.SESS_FILE)):
            try:
                setattr(cls, attr, read_json(f))
            except (OSError, ValueError):
                setattr(cls, attr, {})

    @classmethod
    def save(cls, sessions_only=False):
        if not sessions_only:
            write_json(cls.USERS_FILE, cls.users)
        write_json(cls.SESS_FILE, cls.sess)

    @staticmethod
    def _hash(pw: str, salt: bytes) -> str:
        return hashlib.scrypt(pw.encode(), salt=salt, n=2 ** 14, r=8, p=1, dklen=32).hex()

    @staticmethod
    def _th(token: str) -> str:
        return hashlib.sha256(token.encode()).hexdigest()

    @classmethod
    def user_of(cls, token: str) -> str | None:
        if not token or len(token) > 100:
            return None
        s = cls.sess.get(cls._th(token))
        if not s:
            return None
        now = time.time()
        u = cls.users.get(s["user"])
        if not u or now - s.get("last", 0) > cls.KEEP:
            return None
        if now - s.get("last", 0) > 600:   # last seen, written now and then
            s["last"] = u["last"] = now
            with cls.lock:
                cls.save()
        return u["name"]

    @classmethod
    def is_admin(cls, name: str | None) -> bool:
        """an account that may look after the others from any computer ("admin": true in users.json,
        set on the server computer: no page can give it)"""
        return bool(name) and bool(cls.users.get(name.lower(), {}).get("admin"))

    @classmethod
    def new_session(cls, key: str) -> str:
        token = secrets.token_urlsafe(32)
        now = time.time()
        cls.sess[cls._th(token)] = {"user": key, "created": now, "last": now}
        for h in [h for h, v in cls.sess.items() if now - v.get("last", 0) > cls.KEEP]:
            cls.sess.pop(h, None)
        cls.users[key]["last"] = now
        cls.save()
        return token

    @classmethod
    def check_rate(cls, who: str):
        now = time.time()
        t = [x for x in cls.fails.get(who, []) if now - x < 300]
        cls.fails[who] = t
        if len(t) >= 8:
            raise HTTPException(429, "비밀번호를 너무 많이 틀렸어요. 5분 뒤에 다시 해 주세요.")

    @classmethod
    def signup(cls, name: str, pw: str) -> tuple[str, str]:
        name = (name or "").strip()
        if not cls.NAME_RE.match(name):
            raise HTTPException(400, "이름은 2~20자, 한글·영문·숫자·_ . - 만 쓸 수 있어요.")
        if not 4 <= len(pw or "") <= 100:
            raise HTTPException(400, "비밀번호는 4자 이상으로 해 주세요.")
        key = name.lower()
        with cls.lock:
            if key in cls.users:
                raise HTTPException(409, "이미 있는 이름이에요. 다른 이름으로 해 주세요.")
            salt = secrets.token_bytes(16)
            cls.users[key] = {"name": name, "salt": salt.hex(), "hash": cls._hash(pw, salt),
                              "created": time.time(), "last": time.time()}
            return cls.new_session(key), name

    @classmethod
    def login(cls, name: str, pw: str, who: str) -> tuple[str, str]:
        cls.check_rate(who)
        key = (name or "").strip().lower()
        u = cls.users.get(key)
        ok = bool(u) and secrets.compare_digest(cls._hash(pw or "", bytes.fromhex(u["salt"])), u["hash"])
        if not ok:
            cls.fails.setdefault(who, []).append(time.time())
            raise HTTPException(401, "이름이나 비밀번호가 맞지 않아요.")
        with cls.lock:
            return cls.new_session(key), u["name"]

    @classmethod
    def logout(cls, token: str):
        with cls.lock:
            if cls.sess.pop(cls._th(token or ""), None):
                cls.save(sessions_only=True)

    @classmethod
    def remove(cls, name: str) -> bool:
        key = name.lower()
        with cls.lock:
            if key not in cls.users:
                return False
            cls.users.pop(key)
            for h in [h for h, v in cls.sess.items() if v["user"] == key]:
                cls.sess.pop(h, None)
            cls.save()
        for d in list((user_home(key) / "songs").glob("*")):
            release_audio(d)
        shutil.rmtree(user_home(key), ignore_errors=True)
        return True


Accounts.load()

from rhythm import discord  # noqa: E402
discord.setup(app, user_home, USER)   # what is being played, on the player's Discord status


@app.post("/api/auth/signup")
async def auth_signup(req: Request):
    b = await req.json()
    token, name = await run_in_threadpool(Accounts.signup, b.get("name"), b.get("password"))
    return {"token": token, "name": name, "admin": Accounts.is_admin(name)}


@app.post("/api/auth/login")
async def auth_login(req: Request):
    b = await req.json()
    token, name = await run_in_threadpool(Accounts.login, b.get("name"), b.get("password"), client_key(req))
    return {"token": token, "name": name, "admin": Accounts.is_admin(name)}


@app.post("/api/auth/logout")
def auth_logout(request: Request):
    Accounts.logout(request.headers.get("x-stemrush-token", ""))
    return {"ok": True}


class Scores:
    """Everyone's best clear of each song / key mode / difficulty (a clear = played to the end with C or
    better, not auto),
    in scores.json: {"<song>|<keys>|<difficulty>": {"<account key, or 'host'>": {...}}}. The song id is
    the same in every library (a YouTube id), so friends who made the same song share one board."""
    FILE = DATA_ROOT / "scores.json"
    lock = threading.Lock()
    data: dict | None = None
    RANKS = ("S+", "S", "A", "B", "C", "D")

    @classmethod
    def load(cls) -> dict:
        if cls.data is None:
            try:
                cls.data = read_json(cls.FILE) if cls.FILE.exists() else {}
            except Exception:  # noqa: BLE001
                cls.data = {}
            if cls.fold(cls.data):
                write_json(cls.FILE, cls.data)
        return cls.data

    @staticmethod
    def fold(data: dict) -> bool:
        """Records were once kept under the name as typed ("SHaKe") while accounts are kept under the
        lower-case key, so those players showed as "?". Put each under its account's key (the better
        clear wins when there are two) and give it the account's name."""
        changed = False
        for board in data.values():
            for w in [w for w in board if w != "host" and w != w.lower()]:
                r, k = board.pop(w), w.lower()
                if k not in board or board[k]["score"] < r["score"]:
                    board[k] = r
                changed = True
            for w, r in board.items():
                u = Accounts.users.get(w)
                if u and r.get("name") != u["name"]:
                    r["name"] = u["name"]
                    changed = True
        return changed

    @staticmethod
    def board_key(sid: str, keys: int, diff: str) -> str:
        if not ID_RE.match(sid) or keys not in (4, 5, 6, 7) \
                or (diff not in chartgen.DIFFS and not IMPORT_RE.match(diff)):
            raise HTTPException(400, "bad board")
        return f"{sid}|{keys}|{diff}"

    @staticmethod
    def who() -> str:
        return (USER.get() or "").lower() or "host"

    @staticmethod
    def name_of(who: str, saved: str) -> str:
        if who == "host":
            return "서버 주인"
        u = Accounts.users.get(who.lower())
        return u["name"] if u else saved

    @classmethod
    def board(cls, key: str, limit: int = 50) -> list:
        me = cls.who()
        with cls.lock:
            rows = [(w, dict(r)) for w, r in cls.load().get(key, {}).items()]
        rows.sort(key=lambda wr: (-wr[1]["score"], wr[1]["at"]))
        return [r | {"name": cls.name_of(w, r.get("name", "?")), "me": w == me} for w, r in rows[:limit]]

    # what the player had set for the clear, shown to everyone on the board: numbers clamped to the
    # ranges the game allows, switches as 0/1, the skin by its name
    SET_NUM = {"speed": (1.0, 10.0), "offset": (-300, 300), "voffset": (-300, 300), "yoff": (-300, 300)}
    SET_FLAG = ("tap", "yt", "persp", "mv")

    @classmethod
    def clean_set(cls, st) -> dict | None:
        if not isinstance(st, dict):
            return None
        out: dict = {}
        for k, (lo, hi) in cls.SET_NUM.items():
            v = st.get(k)
            if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v):
                v = min(hi, max(lo, float(v)))
                out[k] = round(v, 1) if k == "speed" else int(round(v))
        for k in cls.SET_FLAG:
            if k in st:
                out[k] = 1 if st.get(k) else 0
        if isinstance(st.get("skin"), str) and st["skin"].strip():
            out["skin"] = st["skin"].strip()[:40]
        return out or None

    @classmethod
    def add(cls, key: str, b: dict) -> bool:
        try:
            r = {"score": int(b["score"]), "rate": round(float(b["rate"]), 2), "rank": str(b["rank"]),
                 "fc": bool(b.get("fc")), "ap": bool(b.get("ap")), "combo": int(b.get("combo", 0)),
                 "at": time.time()}
        except (KeyError, TypeError, ValueError):
            raise HTTPException(400, "bad score") from None
        st = cls.clean_set(b.get("set"))
        if st:
            r["set"] = st
        for k in ("title", "artist"):   # so the ranking can name songs nobody here has any more
            if isinstance(b.get(k), str) and b[k].strip():
                r[k] = b[k].strip()[:160]
        if not (0 <= r["score"] <= 1_000_000 and 0 <= r["rate"] <= 100 and r["rank"] in cls.RANKS):
            raise HTTPException(400, "bad score")
        if r["rank"] == "D":   # played to the end, but not cleared
            return False
        who = cls.who()
        if who != "host":
            u = Accounts.users.get(who)
            r["name"] = u["name"] if u else "?"
        with cls.lock:
            board = cls.load().setdefault(key, {})
            old = board.get(who)
            if old and old["score"] >= r["score"]:
                return False
            board[who] = r
            write_json(cls.FILE, cls.data)
        return True


    @classmethod
    def ranking(cls, limit: int = 100, top: int = 30) -> list:
        """every player's clears added up: total of their best scores, how many clears, S or better,
        full combos; each with their best records (song, key mode, difficulty, settings)"""
        me = cls.who()
        with cls.lock:
            data = {k: {w: dict(r) for w, r in v.items()} for k, v in cls.load().items()}
        known = {m["id"]: m for m in all_made()}
        info: dict = {}

        def song(sid: str, r: dict) -> dict:
            if sid not in info:
                m = known.get(sid)
                if m is None:
                    d = made_copy(sid)
                    try:
                        m = read_json(d / "meta.json") if d else None
                    except Exception:  # noqa: BLE001
                        m = None
                info[sid] = {k: m.get(k) for k in ("title", "artist", "track", "music_artist")} if m else None
            if r.get("private"):
                return {"title": "직접 올린 곡", "artist": "", "private": True}
            t = info[sid] or named.get(sid)   # what a player's game called it, from any of its records
            return t or {"title": "알 수 없는 곡", "artist": ""}

        players: dict = {}
        named: dict = {}
        for key, board in data.items():
            parts = key.split("|", 2)
            if len(parts) != 3:
                continue
            sid, keys, diff = parts
            for w, r in board.items():
                r = r | {"sid": sid, "keys": int(keys), "diff": diff}
                if sid.startswith("up_") and w != me:   # someone's own file: not ours to name
                    r.pop("title", None); r.pop("artist", None); r["private"] = True
                elif r.get("title"):
                    named.setdefault(sid, {"title": r["title"], "artist": r.get("artist") or ""})
                players.setdefault(w, []).append(r)
        out = []
        for w, recs in players.items():
            recs.sort(key=lambda r: (-r["score"], r.get("at", 0)))
            last = max(recs, key=lambda r: r.get("at", 0))
            out.append({
                "name": cls.name_of(w, last.get("name", "?")), "me": w == me,
                "total": sum(r["score"] for r in recs), "clears": len(recs),
                "s": sum(r["rank"] in ("S+", "S") for r in recs), "fc": sum(bool(r.get("fc")) for r in recs),
                "ap": sum(bool(r.get("ap")) for r in recs),
                "rate": round(sum(r["rate"] for r in recs) / len(recs), 2), "at": last.get("at", 0),
                "recs": [{k: r[k] for k in ("sid", "keys", "diff", "score", "rate", "rank", "fc", "ap", "at") if k in r}
                         | {"set": r.get("set"), "song": song(r["sid"], r)} for r in recs[:top]],
            })
        out.sort(key=lambda p: (-p["total"], -p["clears"], p["name"]))
        return out[:limit]


@app.get("/api/ranking")
def ranking_get():
    return Scores.ranking()


@app.get("/api/scores/{sid}")
def scores_get(sid: str, keys: int = 6, diff: str = "normal"):
    return Scores.board(Scores.board_key(sid, keys, diff))


@app.post("/api/scores/{sid}")
async def scores_post(sid: str, request: Request):
    b = await request.json()
    key = Scores.board_key(sid, int(b.get("keys", 0)), str(b.get("diff", "")))
    best = await run_in_threadpool(Scores.add, key, b)
    return {"best": best, "board": Scores.board(key)}


@app.get("/api/auth/me")
def auth_me(request: Request):
    u = Accounts.user_of(request.headers.get("x-stemrush-token", ""))
    if not u:
        raise HTTPException(401, "로그인해 주세요.")
    return {"name": u, "admin": Accounts.is_admin(u)}


# ------------------------------------------------------------------ the other games (game library)
class GameBoards:
    """Rankings and saved progress for the games in the library (https://ljaegeon10.github.io/), with the
    same accounts as STEMRUSH. Each account's best per board in game_scores.json
    {game: {board: {account key: {...}}}}; each account's records for each game in its own file,
    game_saves/<account>/<game>.json (STEMRUSH's play records too), so they live here, not in the browser.
    The games run in the browser, so a score is what the page says: it is only kept within its range."""
    FILE = DATA_ROOT / "game_scores.json"
    SAVES = DATA_ROOT / "game_saves"
    lock = threading.Lock()
    data: dict | None = None
    # game -> board -> (is higher better, the most it can be)
    BOARDS = {
        "diorama": {"stars": (True, 36)},
        "fishing": {"species": (True, 120), "earned": (True, 100_000_000), "biggest": (True, 1000)},
        "well": {"time": (False, 24 * 3600)},
        # 방과후 섬: counted by the game's own world here (rhythm/arena.py), never sent by a page
        "afterschool": {"wins": (True, 10 ** 9), "kills": (True, 10 ** 9), "rounds": (True, 10 ** 9)},
    }
    KEPT_HERE = {"afterschool"}
    SAVE_GAMES = {"diorama", "fishing", "well", "stemrush"}
    SAVE_MAX = 512 * 1024

    @classmethod
    def load(cls) -> dict:
        if cls.data is None:
            try:
                cls.data = read_json(cls.FILE) if cls.FILE.exists() else {}
            except Exception:  # noqa: BLE001
                cls.data = {}
        return cls.data

    @classmethod
    def spec(cls, game: str, board: str):
        s = cls.BOARDS.get(game, {}).get(board)
        if not s:
            raise HTTPException(404, "그런 순위표는 없어요.")
        return s

    @staticmethod
    def account() -> str:
        who = USER.get()
        if not who:
            raise HTTPException(401, "로그인해 주세요.")
        return who.lower()

    @staticmethod
    def clean_extra(x) -> dict:
        """a few small things shown beside the score (which fish, how many pulls...)"""
        out: dict = {}
        if isinstance(x, dict):
            for k, v in list(x.items())[:6]:
                if not (isinstance(k, str) and re.match(r"^[a-z]{1,16}$", k)):
                    continue
                if isinstance(v, bool):
                    out[k] = v
                elif isinstance(v, (int, float)) and math.isfinite(v):
                    out[k] = round(v, 2)
                elif isinstance(v, str):
                    out[k] = v.strip()[:40]
        return out

    @classmethod
    def board(cls, game: str, board: str, limit: int = 20) -> dict:
        up, _ = cls.spec(game, board)
        me = (USER.get() or "").lower()
        with cls.lock:
            rows = [(w, dict(r)) for w, r in cls.load().get(game, {}).get(board, {}).items()]
        rows.sort(key=lambda wr: ((-wr[1]["value"]) if up else wr[1]["value"], wr[1]["at"]))
        out, mine = [], None
        for i, (w, r) in enumerate(rows):
            u = Accounts.users.get(w)
            row = {"rank": i + 1, "name": u["name"] if u else r.get("name", "?"), "value": r["value"],
                   "extra": r.get("extra") or {}, "at": r["at"], "me": w == me}
            if i < limit:
                out.append(row)
            if w == me:
                mine = row
        return {"rows": out, "mine": mine, "count": len(rows), "higher": up}

    @classmethod
    def add(cls, game: str, board: str, b: dict) -> bool:
        up, most = cls.spec(game, board)
        if game in cls.KEPT_HERE:
            raise HTTPException(403, "이 순위는 게임 서버가 직접 세요.")
        who = cls.account()
        v = b.get("value")
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or not 0 <= v <= most:
            raise HTTPException(400, "점수가 이상해요.")
        v = round(float(v), 2)
        r = {"value": int(v) if v.is_integer() else v, "at": time.time(), "name": Accounts.users.get(who, {}).get("name", who),
             "extra": cls.clean_extra(b.get("extra"))}
        with cls.lock:
            bd = cls.load().setdefault(game, {}).setdefault(board, {})
            old = bd.get(who)
            if old and (old["value"] >= r["value"] if up else old["value"] <= r["value"]):
                return False
            bd[who] = r
            write_json(cls.FILE, cls.data)
        return True

    @classmethod
    def bump(cls, game: str, rows: list):
        """adds to counts the game keeps itself: rows of (account key, name, {board: how many more})"""
        with cls.lock:
            g = cls.load().setdefault(game, {})
            for who, name, adds in rows:
                for board, n in adds.items():
                    if board not in cls.BOARDS.get(game, {}) or not n:
                        continue
                    old = g.setdefault(board, {}).get(who) or {}
                    g[board][who] = {"value": old.get("value", 0) + n, "at": time.time(), "name": name, "extra": {}}
            write_json(cls.FILE, cls.data)

    @classmethod
    def save_path(cls, game: str) -> Path:
        if game not in cls.SAVE_GAMES:
            raise HTTPException(404, "그런 게임은 없어요.")
        return cls.SAVES / hashlib.sha1(cls.account().encode()).hexdigest()[:16] / f"{game}.json"


def arena_account(token: str):
    name = Accounts.user_of(token)
    return (name.lower(), name) if name else None


arena.ACCOUNT = arena_account
arena.RECORD = GameBoards.bump


@app.get("/api/arena/map")
def arena_map():
    """the island, so the title screen can show it before anyone has a room"""
    return arena.MAP


@app.websocket("/api/arena/ws")
async def arena_ws(ws: WebSocket):
    """Afterbell (the class battle game on the site): rooms, teams and the world are in rhythm/arena.py"""
    await arena.serve(ws)


GAME_BOARD_PATH = re.compile(r"^/api/games/[a-z]{1,20}/board/[a-z]{1,20}$")


@app.get("/api/games/{game}/board/{board}")
def game_board(game: str, board: str, limit: int = 20):
    return GameBoards.board(game, board, max(1, min(100, limit)))


@app.post("/api/games/{game}/board/{board}")
async def game_board_add(game: str, board: str, request: Request):
    b = await request.json()
    best = await run_in_threadpool(GameBoards.add, game, board, b if isinstance(b, dict) else {})
    return {"best": best} | GameBoards.board(game, board)


@app.get("/api/games/{game}/save")
def game_save_get(game: str):
    p = GameBoards.save_path(game)
    try:
        return {"data": read_json(p)} if p.exists() else {"data": None}
    except Exception:  # noqa: BLE001
        return {"data": None}


@app.put("/api/games/{game}/save")
async def game_save_put(game: str, request: Request):
    raw = await request.body()
    if len(raw) > GameBoards.SAVE_MAX:
        raise HTTPException(413, "저장할 내용이 너무 커요.")
    try:
        data = json.loads(raw).get("data")
    except Exception:  # noqa: BLE001
        raise HTTPException(400, "저장할 내용이 이상해요.") from None
    p = GameBoards.save_path(game)
    p.parent.mkdir(parents=True, exist_ok=True)
    write_json(p, data)
    return {"ok": True}


def dir_size(d: Path) -> int:
    try:
        return sum(f.stat().st_size for f in d.rglob("*") if f.is_file())
    except OSError:
        return 0


@app.get("/api/users")
def users_list(request: Request):
    """the accounts on this server, for this computer's own page and an admin account's"""
    if not is_local(request) and not Accounts.is_admin(USER.get()):
        raise HTTPException(403, "서버 컴퓨터에서만 볼 수 있어요.")
    out = []
    for key, u in list(Accounts.users.items()):
        songs_d = user_home(key) / "songs"
        n = sum(1 for d in songs_d.iterdir() if is_ready(d)) if songs_d.exists() else 0
        out.append({"name": u["name"], "created": u.get("created", 0), "last": u.get("last", 0), "songs": n,
                    "mb": round(dir_size(user_home(key)) / 1048576, 1), "admin": bool(u.get("admin"))})
    out.sort(key=lambda x: x["last"], reverse=True)
    return out


@app.get("/api/users/{name}/songs")
def users_songs(name: str, request: Request):
    """what an account has put in its library: the songs it made or brought in, newest first"""
    if not is_local(request) and not Accounts.is_admin(USER.get()):
        raise HTTPException(403, "서버 컴퓨터에서만 볼 수 있어요.")
    if name.lower() not in Accounts.users:
        raise HTTPException(404, "없는 계정이에요.")
    songs_d = user_home(name) / "songs"
    out = []
    for d in songs_d.iterdir() if songs_d.exists() else []:
        if not d.is_dir() or not (d / "meta.json").exists():
            continue
        try:
            m = read_json(d / "meta.json")
        except Exception:  # noqa: BLE001
            continue
        out.append({"id": d.name, "title": m.get("title") or d.name, "artist": m.get("artist") or "",
                    "source": m.get("source") or "", "url": m.get("url") or "", "duration": m.get("duration") or 0,
                    "created": m.get("created") or 0, "ready": is_ready(d), "mb": round(dir_size(d) / 1048576, 1)})
    out.sort(key=lambda s: -s["created"])
    return out


@app.delete("/api/users/{name}")
def users_delete(name: str, request: Request):
    if not is_local(request) and not Accounts.is_admin(USER.get()):
        raise HTTPException(403, "서버 컴퓨터에서만 할 수 있어요.")
    if Accounts.is_admin(name):
        raise HTTPException(400, "관리자 계정은 지울 수 없어요.")
    if not Accounts.remove(name):
        raise HTTPException(404, "없는 계정이에요.")
    return {"ok": True}


@app.post("/api/account/import/{sid}")
async def account_import(sid: str, req: Request, part: str = ""):
    """a song this browser kept (before accounts), moved into the account: analysis, audio,
    cover, thumb, osu! charts, and meta last"""
    if not USER.get():
        raise HTTPException(401, "로그인해 주세요.")
    d = song_dir(sid)
    data = await req.body()
    if len(data) > 200 * 1024 * 1024:
        raise HTTPException(400, "too big")
    d.mkdir(parents=True, exist_ok=True)

    def work():
        if part == "analysis":
            an = json.loads(data)
            if an.get("version") != ANALYSIS_VERSION:
                raise HTTPException(409, "예전 방식으로 만든 곡이에요.")
            write_json(d / "analysis.json", an)
        elif part == "audio":
            src = d / "audio.import"
            src.write_bytes(data)
            try:
                fetch.to_flac(src, d / "audio.flac")
            finally:
                src.unlink(missing_ok=True)
        elif part in ("cover", "thumb"):
            (d / f"{part}.jpg").write_bytes(data)
        elif part == "imports":
            out = d / "imports"
            out.mkdir(exist_ok=True)
            for r in json.loads(data) or []:
                if isinstance(r, dict) and r.get("id") is not None:
                    write_json(out / f"{osu.slug(str(r['id']))}.json", r)
        elif part == "meta":
            m = json.loads(data)
            if not isinstance(m, dict):
                raise HTTPException(400, "meta")
            m = {k: v for k, v in m.items() if k not in ("has_cover", "has_thumb", "stale", "imports")}
            m["id"] = sid
            write_json(d / "meta.json", m)
            if not is_ready(d):
                raise HTTPException(400, "곡 파일이 다 오지 않았어요.")
        else:
            raise HTTPException(400, "part")
        forget_song(d)
    await run_in_threadpool(work)
    return {"ok": True}


class GuestGate:
    """The only door for other computers: the tunnel brings them to a port of their own, and every
    path there must start with /k/<access code>. Behind it they get the same game API, minus
    deleting things and turning sharing on or off."""

    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.inner(scope, receive, send)
        path = SHARE.open_for(scope["path"])
        if path is None:
            resp = PlainTextResponse("STEMRUSH: 접속 코드가 맞지 않거나 서버가 닫혀 있어요.", 403,
                                     headers={"Access-Control-Allow-Origin": "*"})
            return await resp(scope, receive, send)
        await let_in(self.inner, scope, receive, send, path)


class PublicGate:
    """Public server: anyone may come in, as a guest, while it is on. Tailscale Funnel brings
    https://<this pc>.ts.net:8443 to this port. Guests can't delete anything and only GUEST_JOBS
    of their songs are made at a time."""

    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.inner(scope, receive, send)
        if not PUBLIC["on"]:
            resp = PlainTextResponse("STEMRUSH: 이 서버는 지금 닫혀 있어요.", 403,
                                     headers={"Access-Control-Allow-Origin": "*"})
            return await resp(scope, receive, send)
        # Tailscale may hand on /stemrush/... as it came (port 443, next to another site): drop the mount
        path = scope["path"]
        if path == PUBLIC_MOUNT or path.startswith(PUBLIC_MOUNT + "/"):
            path = path[len(PUBLIC_MOUNT):] or "/"
        await let_in(self.inner, dict(scope, stemrush_public=True), receive, send, path)


PUBLIC_MOUNT = "/stemrush"   # https://<pc>.ts.net/stemrush on port 443 (Funnel --set-path)
PUBLIC_FILE = DATA_ROOT / "public.json"
PUBLIC = {"on": False, "port": int(os.environ.get("STEMRUSH_PUBLIC_PORT", "8775")), "listening": False}


# The tunnel (Tailscale Funnel) keeps connections to us open and reuses them for up to 90 s. uvicorn
# closes an idle one after 5 s by default: a request the tunnel sends down it at that moment is lost,
# and the page (another site) sees an error without CORS headers, "서버 연결 끊김". So outlast the tunnel.
KEEP_ALIVE = 120


def listen(gate, port: int) -> bool:
    """another local port into the same game API, behind a gate"""
    server = uvicorn.Server(uvicorn.Config(gate, host="127.0.0.1", port=port, log_level="warning", lifespan="off",
                                           timeout_keep_alive=KEEP_ALIVE))
    threading.Thread(target=server.run, daemon=True).start()
    for _ in range(50):
        if server.started:
            return True
        time.sleep(0.1)
    return bool(server.started)


def set_public(on: bool) -> dict:
    if on and not PUBLIC["listening"]:
        PUBLIC["listening"] = listen(PublicGate(app), PUBLIC["port"])
    PUBLIC["on"] = bool(on and PUBLIC["listening"])
    write_json(PUBLIC_FILE, {"on": bool(on)})
    return {"on": PUBLIC["on"], "port": PUBLIC["port"],
            "msg": "" if PUBLIC["on"] or not on else f"{PUBLIC['port']}번 포트를 열지 못했어요."}


@app.get("/api/public")
def public_get(request: Request):
    if not is_local(request):
        raise HTTPException(403, "서버 컴퓨터에서만 볼 수 있어요.")
    return {"on": PUBLIC["on"], "port": PUBLIC["port"], "msg": ""}


@app.post("/api/public")
async def public_set(request: Request):
    if not is_local(request):
        raise HTTPException(403, "서버 컴퓨터에서만 바꿀 수 있어요.")
    on = bool((await request.json()).get("on"))
    return await run_in_threadpool(set_public, on)


_guest = {"port": 0}


def guest_port() -> int:
    """a second local port for guests with a share link (started the first time sharing is turned on)"""
    if not _guest["port"]:
        import socket
        with socket.socket() as so:
            so.bind(("127.0.0.1", 0))
            port = so.getsockname()[1]
        listen(GuestGate(app), port)
        _guest["port"] = port
    return _guest["port"]


def share_info() -> dict:
    i = SHARE.info()
    server = f"{i['url']}/k/{i['code']}" if i["url"] and i["code"] else ""
    return i | {"server": server, "link": f"{WEB_URL}?pc={server}" if server else ""}


@app.get("/api/share")
def share_get(request: Request):
    if not is_local(request):
        raise HTTPException(403, "서버 컴퓨터에서만 볼 수 있어요.")
    return share_info()


@app.post("/api/share")
async def share_set(request: Request):
    if not is_local(request):
        raise HTTPException(403, "서버 컴퓨터에서만 바꿀 수 있어요.")
    if (await request.json()).get("on"):
        SHARE.start(guest_port())
    else:
        SHARE.stop()
    return share_info()


_yt_cache: dict[str, tuple[float, list]] = {}


@app.get("/api/yt/search")
async def yt_search(request: Request, q: str = ""):
    """song search for the home screen: YouTube results, marked when the song is already in the library"""
    q = " ".join(q.split())[:120]
    if not q:
        return {"query": q, "items": []}
    key = q.lower()
    hit = _yt_cache.get(key)
    if hit and time.time() - hit[0] < 600:
        items = hit[1]
    else:
        try:
            items = await run_in_threadpool(fetch.search, q, 12)
        except fetch.FetchError as e:
            raise HTTPException(502, str(e)) from None
        _yt_cache[key] = (time.time(), items)
        while len(_yt_cache) > 60:
            _yt_cache.pop(next(iter(_yt_cache)))
    mine = not is_guest(request) or USER.get()
    out = []
    for it in items:
        have = bool(mine) and is_ready(lib() / it["id"])
        out.append(it | {"have": have, "made": not have and made_copy(it["id"]) is not None})
    return {"query": q, "items": out}


_made_cache: dict = {"t": 0.0, "list": []}


def all_made() -> list:
    """every YouTube song made on this computer (this computer's library and every account's), newest
    first; looked up at most every 20 s (only that the files are there: it is a list to show)"""
    if time.time() - _made_cache["t"] < 20:
        return _made_cache["list"]
    bases = [DATA] + ([u / "songs" for u in USERS_DIR.iterdir()] if USERS_DIR.exists() else [])
    seen: dict = {}
    for base in bases:
        if not base.is_dir():
            continue
        for d in base.iterdir():
            sid = d.name
            if sid in seen or sid.startswith("up_") or not ID_RE.match(sid):
                continue
            if not ((d / "meta.json").exists() and (d / "analysis.json").exists() and has_audio(d)):
                continue
            try:
                m = read_json(d / "meta.json")
            except Exception:  # noqa: BLE001
                continue
            if m.get("source") != "youtube":
                continue
            seen[sid] = {k: m.get(k) for k in ("id", "title", "artist", "track", "music_artist", "duration", "url")} \
                | {"id": sid, "created": m.get("created", 0)}
    _made_cache.update(t=time.time(), list=sorted(seen.values(), key=lambda s: -(s["created"] or 0)))
    return _made_cache["list"]


@app.get("/api/made")
def made_songs():
    """songs someone else already made that this library doesn't have: they load at once"""
    mine = lib()
    return [s for s in all_made() if not (mine / s["id"] / "analysis.json").exists()][:60]


@app.post("/api/analyze")
async def analyze_url(req: Request):
    body = await req.json()
    url = (body.get("url") or "").strip()
    if not re.match(r"^https?://", url):
        raise HTTPException(400, "유튜브 링크(https://…)를 넣어 주세요.")
    guest = guest_room(req)
    m = YT_ID_RE.search(url)
    if m:   # made already (here or by someone else): no download, no separating, right now
        sid = m.group(1)
        d = job_dir({"guest": guest, "user": USER.get()}, sid)
        mine = is_ready(d)
        if mine or bring_made(sid, d):
            title = read_json(d / "meta.json").get("title") or sid
            msg = "이미 분석된 곡이에요!" if mine else "다른 사람이 이미 만든 곡이라 바로 불러왔어요"
            return {"job_id": ready_job(title, sid, d, guest, msg)["id"]}
    job = new_job("youtube", url=url, guest=guest)
    return {"job_id": job["id"]}


@app.post("/api/upload")
async def upload(req: Request, name: str = "audio"):
    guest = guest_room(req)
    data = await req.body()
    if len(data) < 1000:
        raise HTTPException(400, "파일이 비어 있어요.")
    if len(data) > 200 * 1024 * 1024:
        raise HTTPException(400, "파일이 너무 커요 (200MB 이하).")
    h = hashlib.sha1(data).hexdigest()[:11]
    sid = f"up_{h}"
    if USER.get():
        d = lib() / sid
    else:
        d = DATA / sid if not guest or is_ready(DATA / sid) else GUEST_DATA / sid
    title = Path(name).stem[:120] or "Uploaded"
    if is_ready(d):
        return {"job_id": ready_job(title, sid, d, guest, "이미 분석된 곡이에요!")["id"]}
    if bring_made(sid, d):
        return {"job_id": ready_job(title, sid, d, guest, "다른 사람이 이미 만든 곡이라 바로 불러왔어요")["id"]}
    if is_stale(d):
        job = new_job("reanalyze", song_id_hint=sid, title=title, guest=guest, dir=str(d))
        return {"job_id": job["id"]}
    d.mkdir(parents=True, exist_ok=True)
    ext = re.sub(r"[^a-z0-9]", "", Path(name).suffix.lower())[:5] or "bin"
    src = d / f"source.{ext}"
    src.write_bytes(data)
    write_json(d / "meta.json.partial", {"id": sid, "title": title, "artist": "로컬 파일", "duration": 0,
                                         "url": "", "source": "upload", "created": time.time()})
    job = new_job("upload", title=title, src=str(src), song_id_hint=sid, guest=guest, dir=str(d))
    return {"job_id": job["id"]}


def my_job(jid: str, req: Request) -> dict:
    job = jobs.get(jid)
    owner = "u:" + USER.get().lower() if USER.get() else client_key(req)
    if not job or (is_guest(req) and job.get("guest") != owner):
        raise HTTPException(404, "no job")
    return job


GUEST_FILES = {"meta": "meta.json", "analysis": "analysis.json", "audio": "audio.flac", "cover": "cover.jpg",
               "thumb": "thumb.jpg"}


@app.get("/api/jobs/{jid}/files/{name}")
def job_file(jid: str, name: str, request: Request):
    """a finished song, piece by piece, for the computer that asked for it to keep"""
    job = my_job(jid, request)
    if job["status"] != "done" or not job.get("dir") or name not in GUEST_FILES:
        raise HTTPException(404)
    d = Path(job["dir"])
    if name == "meta":
        m = read_json(d / "meta.json")
        return m | {"has_thumb": (d / "thumb.jpg").exists(), "has_cover": ensure_cover(d)}
    if name == "audio":
        p = audio_path(d)
        if not p.exists():
            raise HTTPException(404)
        fmt = request.query_params.get("fmt", "opus")
        g = guest_audio(p, fmt)
        return FileResponse(g, media_type=GUEST_FORMATS.get(fmt, GUEST_FORMATS["opus"])[2] if g != p else "audio/flac")
    if name == "cover" and not ensure_cover(d):
        raise HTTPException(404)
    p = d / GUEST_FILES[name]
    if not p.exists():
        raise HTTPException(404)
    return FileResponse(p, media_type="application/json" if p.suffix == ".json" else "image/jpeg")


@app.delete("/api/jobs/{jid}/files")
def job_files_done(jid: str, request: Request):
    """the other computer has the song now: nothing of it stays here"""
    job = my_job(jid, request)
    d = Path(job["dir"]) if job.get("dir") else None
    if d and d.parent == GUEST_DATA and job["status"] in ("done", "error"):
        shutil.rmtree(d, ignore_errors=True)
        forget_song(d)
    if job.get("stash_dir") and Path(job["stash_dir"]).parent == GUEST_DATA:
        shutil.rmtree(job["stash_dir"], ignore_errors=True)
    return {"ok": True}


@app.get("/api/jobs/{jid}")
def job_status(jid: str, request: Request):
    job = my_job(jid, request)
    return {k: job[k] for k in ("id", "status", "stage", "progress", "stages", "message", "song_id", "title", "error")} \
        | {"stage_names": job.get("stage_names") or STAGES, "kind": job["kind"], "imported": job.get("imported")}


@app.get("/api/songs")
def songs(request: Request):
    if is_guest(request) and not USER.get():
        return []
    out = []
    for d in lib().iterdir():
        if d.is_dir() and (is_ready(d) or is_stale(d)):
            try:
                m = read_json(d / "meta.json")
            except Exception:  # noqa: BLE001
                continue
            m["has_thumb"] = (d / "thumb.jpg").exists()
            m["has_cover"] = (d / "cover.jpg").exists() or m["has_thumb"]
            m["stale"] = is_stale(d)
            m["imports"] = len(list((d / "imports").glob("*.json"))) if (d / "imports").exists() else 0
            out.append(m)
    out.sort(key=lambda m: m.get("created", 0), reverse=True)
    return out


@app.post("/api/songs/{sid}/reanalyze")
def reanalyze(sid: str, request: Request):
    d = song_dir(sid)
    if not has_audio(d) or not (d / "meta.json").exists():
        raise HTTPException(404, "원본 오디오가 없어요.")
    busy = [j for j in jobs.values() if j.get("song_id_hint") == sid and j["status"] in ("queued", "running")]
    if busy:
        return {"job_id": busy[0]["id"]}
    job = new_job("reanalyze", song_id_hint=sid, title=read_json(d / "meta.json").get("title"), guest=guest_room(request))
    return {"job_id": job["id"]}


@app.get("/api/songs/{sid}/levels")
def levels(sid: str, keys: int = 6, vocals: int = 1):
    if keys not in (4, 5, 6, 7):
        raise HTTPException(400, "keys")
    out = {}
    for diff in chartgen.DIFF_ORDER:
        c = get_chart(sid, keys, diff, bool(vocals))
        out[diff] = {k: c["meta"][k] for k in ("level", "notes", "longs", "nps_avg", "nps_peak", "patterns",
                                               "sources", "leads")}
    return out


chart_locks: dict = {}
chart_locks_lock = threading.Lock()


def get_chart(sid: str, keys: int, diff: str, vocals: bool = True, holds: bool = True) -> dict:
    m = IMPORT_RE.match(diff)
    if m:
        key = (ck(sid), "osu", m.group(1))
        if key not in chart_cache:
            chart_cache[key] = build_import_chart(sid, m.group(1))
        return chart_cache[key]
    key = (ck(sid), keys, diff, vocals) + (() if holds else ("taps",))
    c = chart_cache.get(key)
    if c is not None:
        return c
    # the same chart asked for again while it is being made (the page asks twice, a second tab, a tap on
    # Play while the list still loads) waits for that one: made side by side, each took many times longer
    with chart_locks_lock:
        lk = chart_locks.setdefault(key, threading.Lock())
    with lk:
        c = chart_cache.get(key)
        if c is None:
            an = load_analysis(sid)
            c = chart_cache[key] = chartgen.generate(an, keys, diff, seed=sid, vocals=vocals, holds=holds)
            while len(chart_cache) > 64:
                chart_cache.pop(next(iter(chart_cache)))
    with chart_locks_lock:
        if chart_locks.get(key) is lk and not lk.locked():
            del chart_locks[key]
    return c


_gen_an: dict[str, dict] = {}


async def posted_analysis(req: Request) -> tuple[str, dict]:
    body = await req.body()
    if req.headers.get("x-stemrush-gzip") == "1":
        import gzip
        try:
            body = gzip.decompress(body)
        except OSError:
            raise HTTPException(400, "bad body")  # noqa: B904
    if not 100 < len(body) < 40 * 1024 * 1024:
        raise HTTPException(400, "bad analysis")
    h = hashlib.sha1(body).hexdigest()
    if h not in _gen_an:
        try:
            an = json.loads(body)
        except ValueError:
            raise HTTPException(400, "bad analysis")  # noqa: B904
        if an.get("version") != ANALYSIS_VERSION:
            raise HTTPException(409, "예전 방식으로 만든 곡이에요. 지우고 다시 만들어 주세요.")
        _gen_an[h] = an
        while len(_gen_an) > 16:
            _gen_an.pop(next(iter(_gen_an)))
    return h, _gen_an[h]


def gen_chart(h: str, an: dict, seed: str, keys: int, diff: str, vocals: bool, holds: bool = True) -> dict:
    key = ("gen", h, seed, keys, diff, vocals, holds)
    if key not in chart_cache:
        chart_cache[key] = chartgen.generate(an, keys, diff, seed=seed, vocals=vocals, holds=holds)
        while len(chart_cache) > 64:
            chart_cache.pop(next(iter(chart_cache)))
    return chart_cache[key]


async def posted_json(req: Request, limit: int = 60 * 1024 * 1024) -> dict:
    body = await req.body()
    if req.headers.get("x-stemrush-gzip") == "1":
        import gzip
        try:
            body = gzip.decompress(body)
        except OSError:
            raise HTTPException(400, "bad body")  # noqa: B904
    if len(body) > limit:
        raise HTTPException(400, "too big")
    try:
        obj = json.loads(body)
    except ValueError:
        raise HTTPException(400, "bad json")  # noqa: B904
    if not isinstance(obj, dict):
        raise HTTPException(400, "bad json")
    return obj


def analysis_of(obj: dict) -> tuple[str, dict]:
    an = obj.get("analysis")
    if not isinstance(an, dict) or "duration" not in an:
        raise HTTPException(400, "bad analysis")
    if an.get("version") != ANALYSIS_VERSION:
        raise HTTPException(409, "예전 방식으로 만든 곡이에요. 지우고 다시 만들어 주세요.")
    h = hashlib.sha1(json.dumps(an, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()
    if h not in _gen_an:
        _gen_an[h] = an
        while len(_gen_an) > 16:
            _gen_an.pop(next(iter(_gen_an)))
    return h, _gen_an[h]


def gen_tier_stats(h: str, an: dict, seed: str, keys: int, vocals: bool) -> dict:
    out = {}
    for diff in chartgen.TIER_ORDER:
        c = gen_chart(h, an, seed, keys, diff, vocals)
        out[diff] = {"level": c["meta"]["level"], "notes": c["meta"]["notes"], "nps": chart_nps(c["notes"])}
    return out


def import_summary(r: dict, duration: float) -> dict:
    notes = r.get("notes") or []
    out = {k: v for k, v in r.items() if k != "notes"}
    out["notes"] = len(notes)
    out["longs"] = sum(1 for n in notes if n.get("e") is not None)
    out["level"] = chartgen._level(notes, duration)[0] if notes else 1
    out["nps"] = round(chart_nps(notes), 2)
    return out


@app.post("/api/gen/imports")
async def gen_imports(req: Request, seed: str, vocals: int = 1):
    """the osu! charts another computer keeps for a song, linked to the song's own difficulties"""
    if not ID_RE.match(seed):
        raise HTTPException(400, "seed")
    obj = await posted_json(req)
    h, an = analysis_of(obj)

    def work():
        out, stats = [], {}
        for r in obj.get("recs") or []:
            if not isinstance(r, dict) or r.get("keys") not in (4, 5, 6, 7):
                continue
            x = import_summary(r, an["duration"])
            if r.get("notes"):
                K = int(r["keys"])
                if K not in stats:
                    stats[K] = gen_tier_stats(h, an, seed, K, bool(vocals))
                x["tier"], x["tier_rel"] = match_tier(stats[K], x["nps"], x["level"])
            out.append(x)
        out.sort(key=lambda r: (r["keys"], r["level"], r.get("created", 0)))
        return out
    return await run_in_threadpool(work)


@app.post("/api/gen/import_chart")
async def gen_import_chart(req: Request, seed: str):
    """a kept osu! chart, ready to play: its notes over the song's own beats, bars and effects"""
    if not ID_RE.match(seed):
        raise HTTPException(400, "seed")
    obj = await posted_json(req)
    h, an = analysis_of(obj)
    rec = obj.get("rec")
    if not isinstance(rec, dict) or rec.get("keys") not in (4, 5, 6, 7) or not rec.get("notes"):
        raise HTTPException(400, "bad chart")

    def work():
        K = int(rec["keys"])
        base = gen_chart(h, an, seed, K, "normal", True)
        return import_chart_from(rec, base, an)
    return await run_in_threadpool(work)


@app.post("/api/gen/osu/search")
async def gen_osu_search(req: Request, seed: str, q: str = "", keys: int = 6, vocals: int = 1):
    if not ID_RE.match(seed):
        raise HTTPException(400, "seed")
    obj = await posted_json(req)
    h, an = analysis_of(obj)
    meta = obj.get("meta") if isinstance(obj.get("meta"), dict) else {}
    have = set(obj.get("have") or [])
    q = (q.strip() or default_query(meta))[:120]

    def work():
        try:
            sets = osu.search(q)
        except osu.OsuError as e:
            raise HTTPException(502, str(e))  # noqa: B904
        stats = gen_tier_stats(h, an, seed, keys if keys in (4, 5, 6, 7) else 6, bool(vocals))
        return rank_osu_sets(sets, an, stats, have, q)
    return await run_in_threadpool(work)


@app.post("/api/gen/stash")
async def gen_stash(req: Request):
    """another computer's audio for one job (an osu! import syncs against it); gone with the job"""
    data = await req.body()
    if not 1000 < len(data) < 200 * 1024 * 1024:
        raise HTTPException(400, "음원 파일이 비었거나 너무 커요.")
    d = GUEST_DATA / ("stash_" + uuid.uuid4().hex[:16])
    d.mkdir(parents=True, exist_ok=True)
    (d / "audio.bin").write_bytes(data)
    return {"stash": d.name}


@app.post("/api/gen/osu/import")
async def gen_osu_import(req: Request):
    guest = guest_room(req)
    obj = await posted_json(req)
    h, an = analysis_of(obj)
    seed = str(obj.get("seed") or "")
    stash = str(obj.get("stash") or "")
    if not ID_RE.match(seed) or not re.match(r"^stash_[0-9a-f]{16}$", stash) or not (GUEST_DATA / stash / "audio.bin").exists():
        raise HTTPException(400, "음원을 먼저 보내 주세요.")
    try:
        set_id = int(obj.get("set_id"))
    except (TypeError, ValueError):
        raise HTTPException(400, "set_id")  # noqa: B904
    d = GUEST_DATA / ("osu_" + uuid.uuid4().hex[:16])
    d.mkdir(parents=True, exist_ok=True)
    write_json(d / "analysis.json", an)
    job = new_job("osu", song_id_hint=seed, set_id=set_id, title=str(obj.get("title") or f"osu! #{set_id}")[:120],
                  stars=obj.get("stars") or {}, beatmap_ids=obj.get("beatmap_ids") or [], guest=guest,
                  dir=str(d), stash=str(GUEST_DATA / stash / "audio.bin"), stash_dir=str(GUEST_DATA / stash),
                  stage_names=OSU_STAGES, weights=OSU_WEIGHTS, stages={k: 0.0 for k, _ in OSU_STAGES})
    return {"job_id": job["id"]}


@app.get("/api/jobs/{jid}/imports")
def job_imports(jid: str, request: Request):
    """the osu! charts an import job made, whole, for the computer that keeps the song"""
    job = my_job(jid, request)
    if job["status"] != "done" or not job.get("dir"):
        raise HTTPException(404)
    d = Path(job["dir"]) / "imports"
    return [read_json(d / f"{iid}.json") for iid in job.get("imported") or [] if (d / f"{iid}.json").exists()]


@app.post("/api/gen/skin")
async def gen_skin(req: Request):
    """a Quaver skin unpacked for another computer to keep: its pictures and settings, nothing stays here"""
    data = await req.body()
    if not data:
        raise HTTPException(400, "파일이 비어 있어요.")
    if len(data) > 200 * 1024 * 1024:
        raise HTTPException(400, "스킨 파일이 너무 커요 (200MB 이하).")

    def work():
        import base64
        tmp = GUEST_DATA / ("skin_" + uuid.uuid4().hex[:16])
        tmp.mkdir(parents=True, exist_ok=True)
        try:
            summ = skins.import_qs(data, tmp)
            meta = skins.load_meta(tmp, summ["id"])
            files = {}
            for rel in meta.get("files") or []:
                fp = skins.file_path(tmp, summ["id"], rel)
                if fp:
                    files[rel] = base64.b64encode(fp.read_bytes()).decode()
            return {"summary": summ, "meta": meta, "files": files}
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
    try:
        return await run_in_threadpool(work)
    except skins.SkinError as e:
        raise HTTPException(400, str(e))  # noqa: B904


@app.post("/api/gen/levels")
async def gen_levels(req: Request, seed: str, keys: int = 6, vocals: int = 1):
    if keys not in (4, 5, 6, 7) or not ID_RE.match(seed):
        raise HTTPException(400, "keys")
    h, an = await posted_analysis(req)

    def work():
        out = {}
        for diff in chartgen.DIFF_ORDER:
            c = gen_chart(h, an, seed, keys, diff, bool(vocals))
            out[diff] = {k: c["meta"][k] for k in ("level", "notes", "longs", "nps_avg", "nps_peak", "patterns",
                                                   "sources", "leads")}
        return out
    return await run_in_threadpool(work)


@app.post("/api/gen/chart")
async def gen_chart_ep(req: Request, seed: str, keys: int = 6, difficulty: str = "normal", vocals: int = 1,
                       holds: int = 1):
    if keys not in (4, 5, 6, 7) or difficulty not in chartgen.DIFFS or not ID_RE.match(seed):
        raise HTTPException(400, "bad chart request")
    h, an = await posted_analysis(req)
    return await run_in_threadpool(gen_chart, h, an, seed, keys, difficulty, bool(vocals), bool(holds))


@app.get("/api/songs/{sid}/chart")
def chart(sid: str, keys: int = 6, difficulty: str = "normal", vocals: int = 1, holds: int = 1):
    if keys not in (4, 5, 6, 7) or (difficulty not in chartgen.DIFFS and not IMPORT_RE.match(difficulty)):
        raise HTTPException(400, "bad chart request")
    c = get_chart(sid, keys, difficulty, bool(vocals), bool(holds))
    meta = read_json(song_dir(sid) / "meta.json")
    return JSONResponse(c | {"song": meta})


@app.get("/api/songs/{sid}/osu/search")
def osu_search(sid: str, q: str = "", keys: int = 6, vocals: int = 1):
    d = song_dir(sid)
    if not (d / "meta.json").exists():
        raise HTTPException(404)
    meta = read_json(d / "meta.json")
    an = load_analysis(sid)
    q = (q.strip() or default_query(meta))[:120]
    try:
        sets = osu.search(q)
    except osu.OsuError as e:
        raise HTTPException(502, str(e))  # noqa: B904
    have = {r.get("set_id") for r in list_imports(sid)}
    # note counts barely change with the key mode, so one set of our levels serves every map
    stats = tier_stats(sid, keys if keys in (4, 5, 6, 7) else 6, bool(vocals))
    return rank_osu_sets(sets, an, stats, have, q)


def rank_osu_sets(sets: list, an: dict, stats: dict, have: set, q: str) -> dict:
    dur, bpm = an["duration"], an["bpm"]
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
    return {"query": q, "sets": sets, "song": {"bpm": bpm, "duration": dur},
            "tiers": {df: round(v["nps"], 2) for df, v in stats.items()}}


@app.post("/api/songs/{sid}/osu/import")
async def osu_import(sid: str, req: Request):
    d = song_dir(sid)
    if not (d / "analysis.json").exists():
        raise HTTPException(404, "먼저 곡을 분석해 주세요.")
    body = await req.json()
    try:
        set_id = int(body.get("set_id"))
    except (TypeError, ValueError):
        raise HTTPException(400, "set_id")  # noqa: B904
    job = new_job("osu", song_id_hint=sid, set_id=set_id, guest=guest_room(req), title=str(body.get("title") or f"osu! #{set_id}")[:120],
                  stars=body.get("stars") or {}, beatmap_ids=body.get("beatmap_ids") or [],
                  stage_names=OSU_STAGES, weights=OSU_WEIGHTS, stages={k: 0.0 for k, _ in OSU_STAGES})
    return {"job_id": job["id"]}


@app.get("/api/songs/{sid}/imports")
def imports(sid: str, vocals: int = 1):
    return list_imports(sid, bool(vocals))


@app.post("/api/songs/{sid}/imports/{iid}/offset")
async def import_offset(sid: str, iid: str, req: Request):
    p = import_dir(sid) / f"{osu.slug(iid)}.json"
    if not p.exists():
        raise HTTPException(404)
    body = await req.json()
    rec = read_json(p)
    rec["user_offset"] = int(max(-300, min(300, float(body.get("ms", 0)))))
    write_json(p, rec)
    chart_cache.pop((ck(sid), "osu", iid), None)
    return {"user_offset": rec["user_offset"]}


@app.delete("/api/songs/{sid}/imports/{iid}")
def delete_import(sid: str, iid: str, request: Request):
    if not is_local(request) and not USER.get():
        raise HTTPException(403, "삭제는 서버 컴퓨터에서만 할 수 있어요.")
    (import_dir(sid) / f"{osu.slug(iid)}.json").unlink(missing_ok=True)
    chart_cache.pop((ck(sid), "osu", iid), None)
    return {"ok": True}


guest_audio_lock = threading.Lock()


GUEST_FORMATS = {"opus": ("ogg", ["-c:a", "libopus", "-b:a", "160k"], "audio/ogg"),
                 # Safari (iPhone, Mac) can't always open Opus: AAC there. The encoder delay is in the
                 # file's edit list, which browsers honour, so the start stays exact.
                 "m4a": ("m4a", ["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"], "audio/mp4")}


def guest_audio(p: Path, fmt: str = "opus") -> Path:
    """Other computers get the song compressed (about 1/7 of the FLAC, so it starts in seconds over the
    tunnel instead of half a minute)."""
    ext, args, _ = GUEST_FORMATS.get(fmt, GUEST_FORMATS["opus"])
    out = p.with_name(f"{p.stem}.guest.{ext}")
    if out.exists() and out.stat().st_mtime >= p.stat().st_mtime:
        return out   # made before: no waiting behind someone else's song being compressed
    with guest_audio_lock:
        if not out.exists() or out.stat().st_mtime < p.stat().st_mtime:
            import subprocess
            part = out.with_name(f"{p.stem}.guest.part.{ext}")
            r = subprocess.run([fetch.FFMPEG, "-v", "error", "-y", "-i", str(p), *args, str(part)],
                               capture_output=True, timeout=300, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            if r.returncode != 0 or not part.exists():
                part.unlink(missing_ok=True)
                return p
            part.replace(out)
    return out


@app.get("/api/songs/{sid}/analysis")
def analysis_json(sid: str):
    """the song's analysis (beats, melody lines) for the piano mode, which builds its notes itself"""
    p = song_dir(sid) / "analysis.json"
    if not p.exists():
        raise HTTPException(404, "이 곡의 분석 정보가 없어요")
    return FileResponse(p, media_type="application/json")


@app.get("/api/songs/{sid}/audio")
def audio(sid: str, request: Request):
    p = audio_path(song_dir(sid))
    if not p.exists():
        raise HTTPException(404)
    if is_guest(request):   # compressed for the trip (Opus, or AAC for Safari: ?fmt=m4a)
        fmt = request.query_params.get("fmt", "opus")
        fmt = fmt if fmt in GUEST_FORMATS else "opus"
        g = guest_audio(p, fmt)
        if g != p:
            return FileResponse(g, media_type=GUEST_FORMATS[fmt][2])
    return FileResponse(p, media_type="audio/flac")


PREVIEW_LEN = 20.0                 # s: the highlight played when a song is picked in the list
preview_lock = threading.Lock()


def highlight_start(an: dict) -> float:
    """Where the song is at its height: the bar line (or section-change hit) starting the loudest
    PREVIEW_LEN seconds, an early one preferred (most often the first chorus, not the last one)."""
    import bisect
    beats, energy = an.get("beats") or [], an.get("energy") or []
    dur = float(an.get("duration") or 0)
    n = min(len(beats), len(energy))
    if n < 8 or dur < PREVIEW_LEN + 10:
        return max(0.0, dur * 0.3)
    lo, hi = max(5.0, dur * 0.1), dur - PREVIEW_LEN - 2

    def loud(t):
        i, j = bisect.bisect_left(beats, t, 0, n), bisect.bisect_left(beats, t + PREVIEW_LEN, 0, n)
        return sum(energy[i:j]) / max(1, j - i)

    # every bar line can start it; a section-change hit on one counts a little extra, and so does an early
    # place (the first chorus rather than the last)
    ph = int(an.get("downbeat_phase") or 0)
    hits = an.get("impacts") or []
    starts = [beats[k] for k in range(n) if (k - ph) % 4 == 0 and lo <= beats[k] <= hi]
    starts += [x for x in hits if lo <= x <= hi]
    if not starts:
        return max(0.0, dur * 0.3)

    def score(t):
        hit = any(abs(t - x) < 0.3 for x in hits)
        return loud(t) * (1.0 - 0.25 * t / dur) * (1.06 if hit else 1.0)

    return max(0.0, max(starts, key=score) - 0.15)


def preview_clip(d: Path) -> Path | None:
    """the highlight as a small AAC file (every browser plays it), cut once and kept with the song"""
    src = audio_path(d)
    if not src.exists():
        return None
    out = d / "preview.m4a"
    an_p = d / "analysis.json"
    newest = max(src.stat().st_mtime, an_p.stat().st_mtime if an_p.exists() else 0)
    with preview_lock:
        if out.exists() and out.stat().st_mtime >= newest:
            return out
        try:
            an = json.loads(an_p.read_text(encoding="utf-8")) if an_p.exists() else {}
        except (OSError, ValueError):
            an = {}
        t0 = highlight_start(an)
        import subprocess
        part = d / "preview.part.m4a"
        fade = f"afade=t=in:d=0.6,afade=t=out:st={PREVIEW_LEN - 1.5:.2f}:d=1.5"
        r = subprocess.run([fetch.FFMPEG, "-v", "error", "-y", "-ss", f"{t0:.3f}", "-t", f"{PREVIEW_LEN:.1f}", "-i", str(src),
                            "-vn", "-af", fade, "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", str(part)],
                           capture_output=True, timeout=120, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if r.returncode != 0 or not part.exists():
            part.unlink(missing_ok=True)
            return None
        part.replace(out)
    return out


@app.get("/api/songs/{sid}/preview")
def song_preview(sid: str):
    """the song's highlight, about 20 s, for the song list"""
    p = preview_clip(song_dir(sid))
    if not p:
        raise HTTPException(404, "미리듣기를 만들지 못했어요")
    return FileResponse(p, media_type="audio/mp4")


@app.get("/api/songs/{sid}/cover")
def cover_img(sid: str):
    d = song_dir(sid)
    if not d.exists() or not ensure_cover(d):
        raise HTTPException(404)
    return FileResponse(d / "cover.jpg", media_type="image/jpeg", headers={"Cache-Control": "no-cache"})


@app.get("/api/songs/{sid}/mv")
def song_mv(sid: str):
    """what plays behind the notes: {"state": "video" | "cover" | "pending" | "none"}; with a video, how
    bright it is ("lum", 0-255: a dark one is lit up) and its version ("v": changes when it is cut again)"""
    d = song_dir(sid)
    vid, meta = song_mv_id(d)
    if not vid:
        return {"state": "none"}
    st = want_mv(vid, meta)
    if st != "video":
        return {"state": st}
    i = mv.info(MV_DIR, vid)
    out = {"state": st, "lum": i.get("lum")}
    for name in (f"{vid}.low.mp4", f"{vid}.mp4"):
        try:
            out["v"] = int((MV_DIR / name).stat().st_mtime)
            break
        except OSError:
            pass
    return out


@app.get("/api/songs/{sid}/mv.mp4")
def song_mv_file(sid: str, q: str = ""):
    """the video; q=low: the light copy (when it is ready), for playing blurred"""
    vid, _ = song_mv_id(song_dir(sid))
    p = MV_DIR / f"{vid}.mp4" if vid else None
    if p and q == "low" and mv.low_path(MV_DIR, vid).exists():
        p = mv.low_path(MV_DIR, vid)
    if not p or not p.exists():
        raise HTTPException(404)
    return FileResponse(p, media_type="video/mp4", headers={"Cache-Control": "max-age=86400"})


@app.post("/api/songs/{sid}/cover")
async def set_cover(sid: str, req: Request):
    d = song_dir(sid)
    if not (d / "meta.json").exists():
        raise HTTPException(404)
    data = await req.body()
    if not 100 < len(data) < 20 * 1024 * 1024:
        raise HTTPException(400, "이미지 파일을 올려 주세요 (20MB 이하).")
    try:
        cover.from_user_image(data, d / "cover.jpg")
    except Exception:  # noqa: BLE001
        raise HTTPException(400, "이미지를 읽지 못했어요.")  # noqa: B904
    try:  # picked by hand: a later thumbnail refresh leaves it alone
        write_json(d / "meta.json", read_json(d / "meta.json") | {"cover": "user"})
    except Exception:  # noqa: BLE001
        pass
    return {"ok": True}


@app.get("/api/songs/{sid}/thumb")
def thumb(sid: str):
    p = song_dir(sid) / "thumb.jpg"
    if not p.exists():
        raise HTTPException(404)
    return FileResponse(p, media_type="image/jpeg")


@app.delete("/api/songs/{sid}")
def delete_song(sid: str, request: Request):
    if not is_local(request) and not USER.get():
        raise HTTPException(403, "곡 삭제는 서버 컴퓨터에서만 할 수 있어요.")
    d = song_dir(sid)
    if d.exists():
        release_audio(d)
        shutil.rmtree(d, ignore_errors=True)
    forget_song(d)
    return {"ok": True}


# ------------------------------------------------------------------ skins (Quaver .qs)
def skin_loc(sid: str) -> tuple[Path, str]:
    """a shared skin ("pub.<id>") or one of this library's own"""
    return (SHARED_SKINS, sid[len(PUB):]) if sid.startswith(PUB) else (skin_root(), sid)


def skin_who(request: Request) -> str:
    return USER.get() or ("" if is_guest(request) else "서버 컴퓨터")


def shared_view(m: dict, request: Request) -> dict:
    me = skin_who(request)
    mine = is_local(request) or bool(me and (m.get("by") or "").lower() == me.lower())
    return dict(m, id=PUB + m["id"], shared=True, mine=mine)


def check_skin_size(data: bytes) -> None:
    if not data:
        raise HTTPException(400, "파일이 비어 있어요.")
    if len(data) > 200 * 1024 * 1024:
        raise HTTPException(400, "스킨 파일이 너무 커요 (200MB 이하).")


@app.get("/api/skins")
def skins_list(request: Request):
    if is_guest(request) and not USER.get():   # this computer's skins stay here
        return []
    own = skins.list_skins(skin_root())
    return own + [shared_view(m, request) for m in skins.list_skins(SHARED_SKINS)]


@app.post("/api/skins")
async def skins_add(req: Request, share: int = 0):
    """a .qs file into this library, or (share=1) straight into the shared folder"""
    data = await req.body()
    check_skin_size(data)
    try:
        if not share:
            return await run_in_threadpool(skins.import_qs, data, skin_root())
        m = await run_in_threadpool(skins.import_qs, data, SHARED_SKINS)
        return shared_view(skins.set_by(SHARED_SKINS, m["id"], skin_who(req)), req)
    except skins.SkinError as e:
        raise HTTPException(400, str(e))  # noqa: B904


@app.post("/api/skins/{sid}/share")
def skins_share(sid: str, request: Request):
    """one of this library's skins, copied into the shared folder for everyone"""
    if sid.startswith(PUB):
        raise HTTPException(400, "이미 공유된 스킨이에요.")
    try:
        skins.copy_skin(skin_root(), SHARED_SKINS, sid)
        return shared_view(skins.set_by(SHARED_SKINS, sid, skin_who(request)), request)
    except skins.SkinError as e:
        raise HTTPException(400, str(e))  # noqa: B904


@app.get("/api/skins/{sid}")
def skins_meta(sid: str):
    try:
        meta = skins.load_meta(*skin_loc(sid))
    except skins.SkinError:
        meta = None
    if not meta:
        raise HTTPException(404, "스킨이 없어요.")
    return meta


@app.get("/api/skins/{sid}/f/{rel:path}")
def skins_file(sid: str, rel: str):
    root, real = skin_loc(sid)
    try:
        p = skins.file_path(root, real, rel)
    except skins.SkinError:
        p = None
    if not p:
        raise HTTPException(404)
    return FileResponse(p, headers={"Cache-Control": "max-age=86400"})


@app.delete("/api/skins/{sid}")
def skins_delete(sid: str, request: Request):
    if not is_local(request) and not USER.get():
        raise HTTPException(403, "스킨 삭제는 서버 컴퓨터에서만 할 수 있어요.")
    root, real = skin_loc(sid)
    try:
        if root == SHARED_SKINS:   # a shared skin: whoever put it there, or this computer
            meta = skins.load_meta(root, real) or {}
            if not shared_view(meta | {"id": real}, request)["mine"]:
                raise HTTPException(403, "공유 스킨은 올린 사람만 지울 수 있어요.")
        skins.delete_skin(root, real)
    except skins.SkinError:
        raise HTTPException(400, "bad skin id")  # noqa: B904
    return {"ok": True}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-browser", action="store_true")
    a = ap.parse_args()
    for stream in (sys.stdout, sys.stderr):  # Windows consoles may not be UTF-8
        try:
            stream.reconfigure(errors="replace")
        except Exception:  # noqa: BLE001
            pass
    url = game_url(a.port)
    print(f"\n  STEMRUSH (이 PC의 계산 담당)  ->  http://127.0.0.1:{a.port}")
    print(f"  게임 화면  ->  {url}\n")
    if not a.no_browser:
        threading.Timer(1.2, lambda: webbrowser.open(url)).start()
    import atexit
    atexit.register(SHARE.stop)
    try:
        if read_json(PUBLIC_FILE).get("on"):   # public server stays on across restarts
            threading.Timer(1.5, lambda: set_public(True)).start()
    except Exception:  # noqa: BLE001
        pass
    threading.Thread(target=separate.preload, daemon=True).start()   # STEMRUSH_KEEP_GPU=1: model stays on the GPU
    uvicorn.run(app, host="127.0.0.1", port=a.port, log_level="warning", timeout_keep_alive=KEEP_ALIVE)


if __name__ == "__main__":
    main()
