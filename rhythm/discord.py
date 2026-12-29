"""What a player is playing, on their Discord status, set by this server: no program on the player's side.

Each player links their Discord account to their STEMRUSH account once (Discord's own sign-in page; we never
see a password). From then on the page tells this server what is on, and the server hands it to Discord with
the permission the player gave ("sdk.social_layer_presence"), through a "headless session": a status that
lives on Discord for 20 minutes unless renewed.

Discord does not document headless sessions. If they stop working, the status is simply not shown; the game
never waits for any of this. The player's Discord keys are kept in their own folder here (discord.json,
readable by this account only) and are revoked and deleted when they disconnect.

Set up in Discord's developer portal, for the application APP: Discord Social SDK > Getting Started (the
form), OAuth2 > Public Client on, OAuth2 > Redirects = REDIRECT.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fastapi import HTTPException, Request
from fastapi.responses import RedirectResponse
from starlette.concurrency import run_in_threadpool

APP = "1587288099841646634"   # public, like the page's address
API = os.environ.get("STEMRUSH_DISCORD_API", "https://discord.com/api/v10")
SIGN_IN = "https://discord.com/oauth2/authorize"
SCOPE = "openid sdk.social_layer_presence"
GAME = "https://ljaegeon10.github.io/STEMRUSH/"
LOGO = GAME + "icons/icon-512.png"
SERVER = "https://server-desktop.tail6bdedb.ts.net:8443"
REDIRECT = os.environ.get("STEMRUSH_DISCORD_REDIRECT", SERVER + "/api/auth/discord")
# where the player may be sent back to after Discord's page: the game's own pages
BACK = re.compile(r"^(https://ljaegeon10\.github\.io/STEMRUSH/|https://server-desktop\.tail6bdedb\.ts\.net(:8443)?/(stemrush/)?static/"
                  r"|http://(127\.0\.0\.1|localhost)(:\d+)?/)(index\.html)?$")

GONE = 150      # seconds without a word from the page (a hidden tab may speak only once a minute)
RENEW = 600     # a status lives 20 minutes on Discord
GAP = 4         # Discord takes 5 changes in 20 seconds
LEVELS = {"soeasy": "So Easy", "easy": "Easy", "normal": "Normal", "hard": "Hard", "extreme": "Extreme"}


class Refused(Exception):
    """Discord no longer takes this player's keys: they have to connect again"""


def call(path: str, body: dict, access: str | None = None, form: bool = False) -> tuple[int, dict]:
    """POST to Discord: (status, answer). Status 0: no answer at all"""
    head = {"User-Agent": "DiscordBot (web-game, 1.0)",
            "Content-Type": "application/x-www-form-urlencoded" if form else "application/json"}
    if access:
        head["Authorization"] = "Bearer " + access
    data = (urllib.parse.urlencode(body) if form else json.dumps(body)).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request(API + path, data, head), timeout=10) as r:
            code, raw = r.status, r.read()
    except urllib.error.HTTPError as e:
        code, raw = e.code, e.read()
    except (OSError, ValueError):
        return 0, {}
    try:
        out = json.loads(raw or b"{}")
    except ValueError:
        out = {}
    return code, out if isinstance(out, dict) else {}


def line(v, most: int = 128) -> str | None:
    """one line of the status: Discord refuses one shorter than 2 or longer than 128 characters"""
    v = re.sub(r"[\x00-\x1f\u200b]+", " ", v).strip() if isinstance(v, str) else ""
    if not v:
        return None
    if len(v.encode("utf-16-le")) // 2 > most:
        while len(v.encode("utf-16-le")) // 2 > most - 1:
            v = v[:-1]
        v = v.rstrip() + "…"
    return v if len(v) > 1 else v + "\u200b"


def activity(b: dict) -> dict:
    """the page's words as Discord's. The link and the picture are put together here, so nothing but this
    game and YouTube's covers can go out under a player's name"""
    a = {"type": 0, "name": "STEMRUSH", "application_id": APP, "platform": "desktop"}
    if t := line(b.get("title")):
        a["details"] = t
    if t := line(b.get("state")):
        a["state"] = t
    at = b.get("at")
    if isinstance(at, (int, float)) and not isinstance(at, bool) and 0 <= at < 86400:
        a["timestamps"] = {"start": int((time.time() - at) * 1000)}
    a["assets"] = {"large_image": LOGO, "large_text": "STEMRUSH"}
    vid = b.get("video")
    if isinstance(vid, str) and re.fullmatch(r"[\w-]{11}", vid, re.A):
        a["assets"] = {"large_image": f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg", "small_image": LOGO, "small_text": "STEMRUSH"}
        if "details" in a:
            a["assets"]["large_text"] = a["details"]
        q = None
        if b.get("mode") == "piano":
            q = {"song": vid, "mode": "piano"}
        elif b.get("keys") in (4, 5, 6, 7) and b.get("diff") in LEVELS:
            q = {"song": vid, "keys": b["keys"], "diff": b["diff"]}
        if q:
            url = f"{GAME}?{urllib.parse.urlencode(q)}"
            a["buttons"] = [{"label": "이 곡 도전하기", "url": url}]
            if "details" in a:
                a["details_url"] = url
    return a


def same(a: dict | None, b: dict | None) -> bool:
    """nothing new to show: a clock that is off by a moment is the same clock"""
    if not a or not b:
        return a is b
    ta, tb = ((x.get("timestamps") or {}).get("start") for x in (a, b))
    if (ta is None) != (tb is None) or (ta is not None and abs(ta - tb) > 2500):
        return False
    return {k: v for k, v in a.items() if k != "timestamps"} == {k: v for k, v in b.items() if k != "timestamps"}


def as_labels(a: dict) -> dict:
    """the other way Discord writes buttons: which one it takes here is written nowhere, so both are tried"""
    return {**a, "buttons": [x["label"] for x in a["buttons"]], "metadata": {"button_urls": [x["url"] for x in a["buttons"]]}}


class Player:
    """one linked account, while its page is open"""
    labels = False   # the way that worked last, for everyone

    def __init__(self, name: str, file: Path):
        self.name, self.file = name, file
        self.lock = threading.Lock()   # one errand at Discord at a time: its keys change with every renewal
        self.want: dict | None = None
        self.beat = 0.0
        self.sent: dict | None = None
        self.sent_at = self.next = 0.0
        self.busy = False
        self.error = ""
        self.bye = secrets.token_urlsafe(16)

    # ---- the keys (discord.json)
    def keys(self) -> dict:
        try:
            return json.loads(self.file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise Refused from None

    def keep(self, k: dict):
        self.file.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.file.with_suffix(".tmp")
        tmp.unlink(missing_ok=True)
        with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as f:
            json.dump(k, f)
        tmp.replace(self.file)

    def take(self, answer: dict, k: dict | None = None):
        self.keep((k or {}) | {"access": answer["access_token"], "refresh": answer.get("refresh_token") or (k or {}).get("refresh"),
                               "until": time.time() + float(answer.get("expires_in") or 3600)})

    def access(self, renew: bool = False) -> str:
        k = self.keys()
        if renew or k["until"] - 300 < time.time():
            code, a = call("/oauth2/token", {"grant_type": "refresh_token", "refresh_token": k["refresh"], "client_id": APP}, form=True)
            if code in (400, 401):
                raise Refused
            if code != 200 or not a.get("access_token"):
                raise OSError(f"token {code}")
            self.take(a, k)
            return a["access_token"]
        return k["access"]

    def post(self, path: str, body: dict) -> tuple[int, dict]:
        code, a = call(path, body, self.access())
        if code == 401:
            code, a = call(path, body, self.access(renew=True))
            if code == 401:
                raise Refused
        return code, a

    def session(self, token: str | None):
        k = self.keys()
        if k.get("session") != token:   # kept over a restart of this server, so the old status is taken over, not left beside a new one
            self.keep({**k, "session": token})

    # ---- the status
    def show(self, a: dict):
        now, old = time.time(), self.keys().get("session")
        code, r = 0, {}
        for token in [old, None] if old else [None]:   # the session of before; if that has run out, a new one
            for labels in [Player.labels, not Player.labels] if "buttons" in a else [False]:
                code, r = self.post("/users/@me/headless-sessions", {"activities": [as_labels(a) if labels else a]} | ({"token": token} if token else {}))
                if code != 400:
                    break
            if code in (200, 201):
                if "buttons" in a:
                    Player.labels = labels
                break
            if not 400 <= code < 500 or code == 429:
                break
        if code in (200, 201) and r.get("token"):
            self.session(r["token"])
            self.sent, self.sent_at, self.next, self.error = a, now, now + GAP, ""
            return
        wait = r.get("retry_after")
        self.next = now + (min(float(wait), 600) if isinstance(wait, (int, float)) else 30)
        if code not in (0, 202, 429) and code < 500:
            self.error = str(r.get("message") or code)[:200]
            print(f"discord: {code} {json.dumps(r, ensure_ascii=False)[:500]}", flush=True)

    def clear(self):
        token = self.keys().get("session")
        if token:
            code, _ = self.post("/users/@me/headless-sessions/delete", {"token": token})
            if code in (0, 429) or code >= 500:
                raise OSError(f"delete {code}")   # tried again; it runs out by itself in 20 minutes anyway
            self.session(None)
        self.sent = None


class Board:
    """everyone with a page open, and the thread that keeps Discord up to date"""

    def __init__(self, home):
        self.home = home       # an account's folder here
        self.players: dict[str, Player] = {}
        self.lock = threading.Lock()
        self.pool = ThreadPoolExecutor(4, thread_name_prefix="discord")
        self.pending: dict[str, dict] = {}   # sign-ins under way at Discord
        threading.Thread(target=self.run, daemon=True).start()

    def of(self, name: str) -> Player:
        with self.lock:
            p = self.players.get(name.lower())
            if not p:
                p = self.players[name.lower()] = Player(name, self.home(name) / "discord.json")
            return p

    def linked(self, name: str) -> bool:
        return (self.home(name) / "discord.json").exists()

    def run(self):
        while True:
            time.sleep(0.5)
            now = time.time()
            with self.lock:
                for key in [k for k, p in self.players.items() if not p.busy and not p.sent and now - p.beat > 3600]:
                    del self.players[key]
                live = list(self.players.values())
            for p in live:
                if p.want and now - p.beat > GONE:
                    p.want = None   # the page went away without a word
                if p.busy or now < p.next:
                    continue
                if (p.sent if not p.want else not same(p.want, p.sent) or now - p.sent_at > RENEW):
                    p.busy = True
                    self.pool.submit(self.errand, p)

    def errand(self, p: Player):
        try:
            with p.lock:
                a = p.want
                if a:
                    p.show(a)
                else:
                    p.clear()
        except Refused:
            p.want = p.sent = None
            p.error = "relink"
            p.file.unlink(missing_ok=True)
        except Exception as e:  # noqa: BLE001 - the network, mostly: tried again in a while
            p.next = time.time() + 30
            print(f"discord: {type(e).__name__}: {e}", flush=True)
        finally:
            p.busy = False

    # ---- linking
    def begin(self, name: str, back: str) -> str:
        now = time.time()
        state, verifier = secrets.token_urlsafe(24), secrets.token_urlsafe(48)
        with self.lock:
            for s in [s for s, v in self.pending.items() if now - v["at"] > 900 or v["user"] == name.lower()]:
                del self.pending[s]
            self.pending[state] = {"user": name.lower(), "verifier": verifier, "back": back, "at": now, "code": ""}
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        return SIGN_IN + "?" + urllib.parse.urlencode({
            "client_id": APP, "response_type": "code", "redirect_uri": REDIRECT, "scope": SCOPE, "state": state,
            "code_challenge": challenge, "code_challenge_method": "S256"}, quote_via=urllib.parse.quote)

    def finish(self, name: str, state: str):
        """back on the game's page, signed in as the one who asked: a link sent to someone else connects nothing"""
        with self.lock:
            v = self.pending.get(state)
            if not v or v["user"] != name.lower() or not v["code"] or time.time() - v["at"] > 900:
                raise HTTPException(400, "연결 시간이 지났어요. 다시 연결해 주세요.")
            del self.pending[state]
        code, a = call("/oauth2/token", {"grant_type": "authorization_code", "code": v["code"], "redirect_uri": REDIRECT,
                                         "client_id": APP, "code_verifier": v["verifier"]}, form=True)
        if code != 200 or not a.get("access_token"):
            print(f"discord: link {code} {a.get('error')} {a.get('error_description')}", flush=True)
            raise HTTPException(502, "디스코드가 연결을 받아 주지 않았어요. 잠시 후 다시 해 주세요.")
        if "sdk.social_layer_presence" not in (a.get("scope") or "").split():
            raise HTTPException(400, "디스코드에서 상태 표시 권한을 받지 못했어요.")
        p = self.of(name)
        with p.lock:
            p.take(a)
            p.error, p.sent, p.next = "", None, 0

    def unlink(self, name: str):
        p = self.of(name)
        with p.lock:
            p.want = None
            try:
                p.clear()
                call("/oauth2/token/revoke", {"token": p.keys()["refresh"], "token_type_hint": "refresh_token", "client_id": APP}, form=True)
            except (Refused, OSError, KeyError):
                pass
            p.file.unlink(missing_ok=True)
            p.error = ""


def setup(app, home, user):
    """the addresses for the page. home(name): an account's folder; user: who is asking (a context variable)"""
    board = Board(home)

    def me() -> str:
        name = user.get()
        if not name:
            raise HTTPException(401, "로그인해 주세요.")
        return name

    def state(name: str) -> dict:
        p = board.players.get(name.lower())
        on = board.linked(name)
        return {"linked": on, "shown": bool(on and p and p.sent), "error": p.error if p else "", "bye": p.bye if p else ""}

    @app.get("/api/discord")
    def discord_state():
        return state(me())

    @app.post("/api/discord/link")
    async def discord_link(req: Request):
        back = str((await req.json()).get("back") or "")
        if not BACK.match(back):
            back = GAME
        return {"url": board.begin(me(), back)}

    # Discord sends the browser here. Under /api/auth/: open without signing in, as a plain link carries no session
    @app.get("/api/auth/discord")
    def discord_back(state: str = "", code: str = ""):
        v = board.pending.get(state)
        if not v:
            return RedirectResponse(GAME)
        v["code"] = code[:200]
        return RedirectResponse(f"{v['back']}?discord={state if code else 'no'}")

    @app.post("/api/discord/finish")
    async def discord_finish(req: Request):
        name, s = me(), str((await req.json()).get("state") or "")
        await run_in_threadpool(board.finish, name, s)
        return state(name)

    @app.post("/api/discord/unlink")
    def discord_unlink():
        name = me()
        board.unlink(name)
        return state(name)

    @app.post("/api/discord/now")
    async def discord_now(req: Request):
        name = me()
        if board.linked(name):
            raw = await req.body()
            if len(raw) > 4096:
                raise HTTPException(413)
            try:
                b = json.loads(raw)
                a = activity(b) if b else None
            except (ValueError, TypeError, AttributeError):
                raise HTTPException(400)  # noqa: B904
            p = board.of(name)
            p.beat = time.time()
            p.want = p.want if a and same(a, p.want) else a   # the same song: the clock as it was first told
        return state(name)

    # the page is closing: a beacon, which can carry no session, only the word it was given for this
    @app.post("/api/auth/discord/bye")
    async def discord_bye(req: Request):
        word = (await req.body())[:64].decode("latin-1")
        for p in list(board.players.values()):
            if word and secrets.compare_digest(p.bye, word):
                p.want = None
        return {"ok": True}

    return board
