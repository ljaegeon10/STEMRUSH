"""Afterbell (방과후 섬): a small real-time team battle for a class. Teams of three on a little island whose safe
circle keeps shrinking round the bell tower in the middle, and the last team standing wins.

Rooms live in one thread of their own that runs every room's world 30 times a second. Browsers come
in by a WebSocket (/api/arena/ws) through whichever port they used; each connection belongs to the
event loop of that port's server, so the world thread never touches a socket: it hands text to the
connection's loop (call_soon_threadsafe) and reads what came in from a lock-guarded inbox.

A player's own movement is theirs (sent about 15 times a second, held to their speed and kept out of
walls); everything else - shots, hits, the zone, who is down or out - is decided here.
"""
from __future__ import annotations

import asyncio
import json
import math
import random
import re
import threading
import time
import traceback

TICK = 1 / 30
SEND_EVERY = 2            # the world to browsers at 15 Hz
R_ISLAND = 34.0           # walkable island radius (m)
P_R = 0.45                # a player's body
MAX_ROOMS = 40
MAX_IN_ROOM = 30
TEAM_SIZE = 3
MAX_TEAMS = 10
CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ"
NAME_BAD = re.compile(r"[^0-9A-Za-z가-힣ㄱ-ㅎㅏ-ㅣ _.\-]")
ORIGINS = re.compile(r"https://[A-Za-z0-9-]+\.github\.io|http://(127\.0\.0\.1|localhost)(:\d+)?")
# set by the server: ACCOUNT(token) -> (account key, shown name) or None; RECORD(game, [(key, name, {board: +n})])
ACCOUNT = None
RECORD = None

# the characters. k: what a move does; cd: seconds before it can be used again. The fourth move (R) is the
# big one: it needs a full gauge (ULT), which fills slowly by itself and faster by hitting or healing.
CH = [
    {"name": "Aster", "hp": 120, "spd": 5.0, "kit": [
        {"k": "shot", "cd": 0.45, "dmg": 11, "spd": 18.0, "rng": 9.5, "r": 0.25},
        {"k": "lob", "cd": 7.0, "dmg": 26, "rng": 8.0, "r": 2.3, "fly": 0.6, "slow": 0.5, "slow_t": 1.5},
        {"k": "dash", "cd": 6.0, "dist": 5.0},
        {"k": "beam", "cd": 1.0, "dmg": 40, "rng": 12.0, "w": 0.9, "slow": 0.5, "slow_t": 1.2},
    ]},
    {"name": "Onyx", "hp": 165, "spd": 4.8, "kit": [
        {"k": "swing", "cd": 0.6, "dmg": 17, "rng": 2.4, "arc": 115},
        {"k": "charge", "cd": 8.0, "dist": 6.5, "dmg": 18, "push": 3.5},
        {"k": "guard", "cd": 12.0, "dur": 2.5, "cut": 0.6},
        {"k": "spin", "cd": 1.0, "dur": 3.0, "r": 2.8, "dmg": 11, "cut": 0.3},
    ]},
    {"name": "Sol", "hp": 110, "spd": 5.1, "kit": [
        {"k": "shot", "cd": 0.32, "dmg": 8, "spd": 22.0, "rng": 11.0, "r": 0.2},
        {"k": "puddle", "cd": 9.0, "rng": 7.0, "r": 2.6, "dur": 3.5, "dps": 8, "slow": 0.45},
        {"k": "heal", "cd": 14.0, "r": 4.5, "amt": 28},
        {"k": "rainbow", "cd": 1.0, "r": 9.0, "amt": 45, "dur": 3.0},
    ]},
    {"name": "Kestrel", "hp": 105, "spd": 5.3, "kit": [
        {"k": "shot", "cd": 0.5, "dmg": 13, "spd": 16.0, "rng": 7.5, "r": 0.28},
        {"k": "lob", "cd": 8.0, "dmg": 20, "rng": 7.0, "r": 1.7, "fly": 0.45, "root": 0.9},
        {"k": "haste", "cd": 10.0, "dur": 2.5},
        {"k": "fan", "cd": 1.0, "n": 5, "arc": 50, "dmg": 15, "spd": 17.0, "rng": 9.0, "r": 0.28},
    ]},
    {"name": "Marshal", "hp": 125, "spd": 4.9, "kit": [
        {"k": "shot", "cd": 0.5, "dmg": 10, "spd": 15.0, "rng": 9.0, "r": 0.32},
        {"k": "whistle", "cd": 9.0, "rng": 5.0, "arc": 100, "dmg": 8, "root": 0.8},
        {"k": "relay", "cd": 13.0, "r": 5.5, "dur": 3.0},
        {"k": "pull", "cd": 1.0, "r": 6.5, "dmg": 18, "slow": 0.5, "slow_t": 1.5},
    ]},
]
ULT = 100.0               # a full gauge
ULT_PER_S = 0.8           # by itself
ULT_PER_HP = 0.6          # for each point of damage dealt or health given
HASTE = 1.35              # faster for a while (Kestrel's E, Marshal's E, Sol's R)

# the safe circle: wait, then shrink to the next size (radius, seconds waiting, seconds shrinking, damage/s outside)
ZONE = [(36.0, 0, 0, 4), (24.0, 60, 20, 5), (14.0, 35, 20, 8), (7.0, 30, 15, 12), (0.0, 25, 15, 18)]
# things lying on the island: six materials (two make a piece of gear) and medkits (heal when picked up)
MATS = ["Alloy", "Coolant", "Weave", "Gel", "Coil", "Core"]
MILK = 6                  # a medkit
MILK_HEAL = 35
BAG = 6                   # materials a player can carry
SLOTS = ["Weapon", "Armor", "Boots"]
RECIPES = [               # slot -> what turns tier 0, 1, 2 into the next one (each material is in three recipes)
    [(0, 1), (4, 5), (1, 5)],
    [(2, 3), (2, 0), (3, 4)],
    [(3, 0), (1, 2), (4, 5)],
]
GEAR_DMG = [1.0, 1.12, 1.25, 1.4]
GEAR_HP = [0, 15, 35, 60]
GEAR_SPD = [1.0, 1.05, 1.1, 1.15]
REVIVE_T = 3.0            # a teammate standing by this long gets you up
DOWN_T = 18.0             # how long you can lie there before you're out
END_T = 9.0               # the results stay up this long, then back to the room


# ----------------------------------------------------------------------------------- the island
def make_map() -> dict:
    """the same island every round (learnable): a school, a gym, a shop, a playground, trees and rocks"""
    rnd = random.Random(20261210)
    boxes = [  # x, z, half width, half depth, height, kind
        (0.0, -15.0, 7.0, 2.6, 5.0, "school"),
        (15.0, 7.0, 4.0, 3.2, 4.2, "gym"),
        (-15.0, 6.5, 2.2, 1.7, 2.6, "shop"),
        (-3.5, 12.5, 0.6, 2.4, 1.2, "wall"),
        (4.5, 13.5, 2.4, 0.6, 1.2, "wall"),
        (-22.0, -8.0, 0.6, 3.0, 1.2, "wall"),
        (23.0, -9.0, 2.5, 0.6, 1.2, "wall"),
        (0.0, 3.0, 1.4, 1.4, 2.4, "slide"),
        (-6.0, -4.0, 1.0, 1.0, 1.6, "box"),
        (7.0, -5.0, 1.0, 1.0, 1.6, "box"),
    ]
    circles: list = []

    def free(x, z, r):
        if math.hypot(x, z) > R_ISLAND - r - 1.0:
            return False
        for bx, bz, hw, hd, _, _ in boxes:
            if abs(x - bx) < hw + r + 1.6 and abs(z - bz) < hd + r + 1.6:
                return False
        for cx, cz, cr, _ in circles:
            if math.hypot(x - cx, z - cz) < r + cr + 1.8:
                return False
        return math.hypot(x, z - 3) > 5.5   # the playground stays open

    for kind, n, rmin, rmax in (("tree", 46, 0.55, 0.8), ("rock", 16, 0.5, 1.0)):
        tries = 0
        while n and tries < 4000:
            tries += 1
            a, d = rnd.random() * math.tau, math.sqrt(rnd.random()) * (R_ISLAND - 2)
            x, z, r = math.cos(a) * d, math.sin(a) * d, rnd.uniform(rmin, rmax)
            if free(x, z, r):
                circles.append((round(x, 2), round(z, 2), round(r, 2), kind))
                n -= 1
    return {"R": R_ISLAND, "b": [list(b) for b in boxes], "c": [list(c) for c in circles]}


MAP = make_map()
BOXES = [tuple(b) for b in MAP["b"]]
CIRCLES = [tuple(c) for c in MAP["c"]]


def resolve(x: float, z: float, r: float = P_R) -> tuple[float, float]:
    """push a body of radius r out of walls, trees and the sea"""
    for _ in range(2):
        for bx, bz, hw, hd, _, _ in BOXES:
            nx, nz = min(max(x, bx - hw), bx + hw), min(max(z, bz - hd), bz + hd)
            dx, dz = x - nx, z - nz
            d2 = dx * dx + dz * dz
            if d2 < r * r:
                if d2 > 1e-9:
                    d = math.sqrt(d2)
                    x, z = x + dx / d * (r - d), z + dz / d * (r - d)
                else:   # inside: out by the nearest side
                    opts = [(x - (bx - hw), -1, 0), ((bx + hw) - x, 1, 0), (z - (bz - hd), 0, -1), ((bz + hd) - z, 0, 1)]
                    pen, sx, sz = min(opts)
                    x, z = x + sx * (pen + r), z + sz * (pen + r)
        for cx, cz, cr, _ in CIRCLES:
            dx, dz = x - cx, z - cz
            d = math.hypot(dx, dz)
            if d < cr + r:
                if d < 1e-6:
                    dx, dz, d = 1.0, 0.0, 1.0
                x, z = cx + dx / d * (cr + r), cz + dz / d * (cr + r)
    d, lim = math.hypot(x, z), R_ISLAND - r
    if d > lim:
        x, z = x * lim / d, z * lim / d
    return x, z


def blocked(x: float, z: float, r: float = 0.0) -> bool:
    """is this point inside something solid (shots stop there)"""
    for bx, bz, hw, hd, _, _ in BOXES:
        if abs(x - bx) < hw + r and abs(z - bz) < hd + r:
            return True
    for cx, cz, cr, _ in CIRCLES:
        if (x - cx) ** 2 + (z - cz) ** 2 < (cr + r) ** 2:
            return True
    return False


# ----------------------------------------------------------------------------------- connections
class Conn:
    def __init__(self, ws, loop):
        self.ws, self.loop = ws, loop
        self.q: asyncio.Queue = asyncio.Queue()
        self.room: Room | None = None
        self.pid = 0
        self.closed = False

    def send(self, text: str):
        """from any thread"""
        if not self.closed:
            try:
                self.loop.call_soon_threadsafe(self._put, text)
            except RuntimeError:
                self.closed = True

    def _put(self, text):
        if self.q.qsize() > 60:   # a slow line: skip ahead (the next world message says where everyone is)
            while not self.q.empty():
                self.q.get_nowait()
        self.q.put_nowait(text)

    async def writer(self):
        try:
            while True:
                text = await self.q.get()
                await self.ws.send_text(text)
        except Exception:   # gone
            self.closed = True


class P:
    def __init__(self, pid: int, name: str, conn: Conn | None):
        self.id, self.name, self.conn = pid, name, conn
        self.team, self.ch = 0, 0
        self.x = self.z = self.f = 0.0
        self.hp = 100.0
        self.state = "alive"          # alive, down, out, spec
        self.down_hp = 100.0
        self.cd = [0.0, 0.0, 0.0, 0.0]
        self.ult = 0.0
        self.slow_until, self.slow_f = 0.0, 1.0
        self.guard_until, self.guard_cut = 0.0, 0.0
        self.root_until = self.haste_until = self.spin_until = 0.0
        self.acct = None               # (account key, name) when signed in: wins count for the ranking
        self.hkills = 0                # people (not bots) put out this round
        self.snap = 0                  # moved by the world (dash, push): their own idea of where they are is old
        self.pt = 0.0
        self.revive = 0.0
        self.kills, self.dealt = 0, 0.0
        self.hurt_t = -9.0
        self.mats: list[int] = []
        self.gear = [0, 0, 0]
        self.item_t = 0.0
        # bots
        self.bot = conn is None
        self.think_t, self.goal, self.stuck_t, self.turn = 0.0, None, 0.0, 0.0

    @property
    def kit(self):
        return CH[self.ch]["kit"]

    @property
    def maxhp(self) -> float:
        return CH[self.ch]["hp"] + GEAR_HP[self.gear[1]]

    def speed(self, t: float) -> float:
        s = CH[self.ch]["spd"] * GEAR_SPD[self.gear[2]]
        if t < self.root_until:
            return 0.0
        if t < self.slow_until:
            s *= self.slow_f
        if t < self.haste_until:
            s *= HASTE
        if self.state == "down":
            s *= 0.35
        return s


class Room:
    def __init__(self, code: str):
        self.code = code
        self.lock = threading.Lock()
        self.inbox: list = []
        self.players: dict[int, P] = {}
        self.host = 0
        self.phase = "lobby"
        self.t = 0.0
        self.tick = 0
        self.next_id = 1
        self.shots: list = []
        self.lobs: list = []
        self.puddles: list = []
        self.events: list = []
        self.zone: dict = {}
        self.out_order: list = []      # teams in the order they went out
        self.end_at = 0.0
        self.dirty = True
        self.empty_since = None
        self.round = 0
        self.items: dict[int, tuple] = {}

    # ---------------------------------------------------------------- messages
    def post(self, conn, m):
        with self.lock:
            self.inbox.append((conn, m))

    def humans(self):
        return [p for p in self.players.values() if not p.bot]

    def send_all(self, msg):
        text = msg if isinstance(msg, str) else json.dumps(msg, ensure_ascii=False, separators=(",", ":"))
        for p in self.players.values():
            if p.conn:
                p.conn.send(text)

    def room_msg(self):
        return {"t": "room", "code": self.code, "host": self.host, "phase": self.phase, "round": self.round,
                "players": [[p.id, p.name, p.team, p.ch, 1 if p.bot else 0, p.state] for p in self.players.values()]}

    def team_counts(self):
        n = [0] * MAX_TEAMS
        for p in self.players.values():
            if p.state != "spec" and 0 <= p.team < MAX_TEAMS:
                n[p.team] += 1
        return n

    def free_team(self, prefer_with_people=True):
        n = self.team_counts()
        if prefer_with_people:   # fill up teams that already have someone first
            open_ = [i for i in range(MAX_TEAMS) if 0 < n[i] < TEAM_SIZE]
            if open_:
                return min(open_, key=lambda i: (-n[i], i))
        empty = [i for i in range(MAX_TEAMS) if n[i] == 0]
        return empty[0] if empty else -1

    def handle(self, conn, m):
        t = m.get("t")
        if t == "join":
            if len(self.humans()) >= MAX_IN_ROOM:
                conn.room = None
                conn.send(json.dumps({"t": "err", "msg": "방이 꽉 찼어요 (30명)."}, ensure_ascii=False))
                return
            if len(self.players) >= MAX_IN_ROOM:   # a person in, a bot out
                bots = [p for p in self.players.values() if p.bot]
                if bots:
                    del self.players[bots[-1].id]
            p = P(self.next_id, m["name"], conn)
            p.acct = m.get("acct")
            self.next_id += 1
            p.ch = random.randrange(len(CH))
            if self.phase == "lobby":
                p.team = self.free_team()
            else:
                p.state, p.team = "spec", -1
            self.players[p.id] = p
            conn.room, conn.pid = self, p.id
            if not self.host or self.host not in self.players or self.players[self.host].bot:
                self.host = p.id
            conn.send(json.dumps({"t": "hi", "you": p.id, "code": self.code, "map": MAP,
                                  "ch": CH, "zone": ZONE, "team_size": TEAM_SIZE, "ult": ULT, "haste": HASTE,
                                  "signed": bool(p.acct),
                                  "items": {"mats": MATS, "bag": BAG, "slots": SLOTS, "recipes": RECIPES,
                                            "dmg": GEAR_DMG, "hp": GEAR_HP, "spd": GEAR_SPD}}, ensure_ascii=False, separators=(",", ":")))
            if self.phase != "lobby":
                conn.send(json.dumps(self.go_msg(), ensure_ascii=False, separators=(",", ":")))
            self.dirty = True
            return
        p = self.players.get(conn.pid) if conn else None
        if not p:
            return
        if t == "bye":
            self.leave(p)
        elif t == "team" and self.phase == "lobby":
            k = m.get("team")
            if isinstance(k, int) and 0 <= k < MAX_TEAMS and k != p.team and self.team_counts()[k] < TEAM_SIZE:
                p.team = k
                self.dirty = True
        elif t == "pick" and self.phase == "lobby":
            k = m.get("ch")
            if isinstance(k, int) and 0 <= k < len(CH):
                p.ch = k
                self.dirty = True
        elif t == "bots" and self.phase == "lobby" and p.id == self.host:
            self.set_bots(m.get("n"))
        elif t == "kick" and self.phase == "lobby" and p.id == self.host:
            q = self.players.get(m.get("id"))
            if q and q.bot:
                del self.players[q.id]
                self.dirty = True
        elif t == "start" and self.phase == "lobby" and p.id == self.host:
            teams = {q.team for q in self.players.values() if q.state != "spec"}
            if len(teams) >= 2:
                self.start()
            else:
                conn.send(json.dumps({"t": "err", "msg": "두 팀 이상 있어야 시작할 수 있어요. 봇을 넣어 보세요."}, ensure_ascii=False))
        elif t == "p" and self.phase == "play":
            self.moved(p, m)
        elif t == "c" and self.phase == "play":
            self.cast(p, m)
        elif t == "craft" and self.phase == "play":
            self.craft(p, m.get("slot"))

    def set_bots(self, n):
        if not isinstance(n, int):
            return
        bots = [p for p in self.players.values() if p.bot]
        if n > 0:
            for _ in range(min(n, MAX_IN_ROOM - len(self.players))):
                team = self.free_team()
                if team < 0:
                    break
                b = P(self.next_id, f"Bot {self.next_id}", None)
                self.next_id += 1
                b.team, b.ch = team, random.randrange(len(CH))
                self.players[b.id] = b
        else:
            for b in bots[::-1][: -n]:
                del self.players[b.id]
        self.dirty = True

    def leave(self, p: P):
        if self.phase == "play" and p.state in ("alive", "down"):
            self.out(p, None, quiet=False)
        self.players.pop(p.id, None)
        if p.id == self.host:
            hs = self.humans()
            self.host = hs[0].id if hs else 0
        self.dirty = True
        if self.phase == "play":
            self.check_end()

    # ---------------------------------------------------------------- a round
    def go_msg(self):
        return {"t": "go", "round": self.round, "zone": self.zone_view(),
                "players": [[p.id, p.name, p.team, p.ch, 1 if p.bot else 0, p.state] for p in self.players.values()],
                "pos": [[p.id, round(p.x, 2), round(p.z, 2), p.snap] for p in self.players.values()],
                "items": [[i, k, x, z] for i, (k, x, z) in self.items.items()]}

    def start(self):
        self.phase = "play"
        self.round += 1
        self.shots, self.lobs, self.puddles, self.out_order = [], [], [], []
        teams = sorted({p.team for p in self.players.values() if p.state != "spec"})
        off = random.random() * math.tau
        for i, team in enumerate(teams):   # teams around the island, members side by side
            a = off + i / len(teams) * math.tau
            bx, bz = math.cos(a) * 25, math.sin(a) * 25
            members = [p for p in self.players.values() if p.team == team and p.state != "spec"]
            for j, p in enumerate(members):
                px, pz = resolve(bx + (j - 1) * 1.3 * math.sin(a), bz - (j - 1) * 1.3 * math.cos(a))
                p.x, p.z, p.f = px, pz, math.atan2(-px, -pz)
                p.mats, p.gear = [], [0, 0, 0]
                p.hp = p.maxhp
                p.state, p.down_hp, p.revive = "alive", 100.0, 0.0
                p.cd = [0.0, 0.0, 0.0, 0.0]
                p.ult = 0.0
                p.slow_until = p.guard_until = p.root_until = p.haste_until = p.spin_until = 0.0
                p.kills, p.dealt, p.hkills = 0, 0.0, 0
                p.snap += 1
                p.pt = self.t
                p.goal = None
        r0 = ZONE[0][0]
        self.zone = {"i": 0, "mode": "wait", "t0": self.t, "cx": 0.0, "cz": 0.0, "r": r0,
                     "fx": 0.0, "fz": 0.0, "fr": r0, "tx": 0.0, "tz": 0.0, "tr": r0}
        self.next_zone()
        self.spawn_items(min(130, 24 + 4 * len([p for p in self.players.values() if p.state != "spec"])))
        self.send_all(self.go_msg())
        for p in self.players.values():
            self.send_inv(p)
        self.dirty = True

    def next_zone(self):
        z = self.zone
        i = z["i"] + 1
        if i >= len(ZONE):
            z["mode"] = "done"
            return
        r1 = ZONE[i][0]
        # the next circle sits wholly inside this one, somewhere on land
        for _ in range(30):
            a, d = random.random() * math.tau, random.random() * max(0.0, z["r"] - r1)
            tx, tz = z["cx"] + math.cos(a) * d, z["cz"] + math.sin(a) * d
            if math.hypot(tx, tz) <= R_ISLAND - 4 or r1 > 10:
                break
        z.update({"i": i, "mode": "wait", "t0": self.t, "fx": z["cx"], "fz": z["cz"], "fr": z["r"], "tx": tx, "tz": tz, "tr": r1})

    def zone_view(self):
        z = self.zone
        if not z:
            return None
        i = z["i"]
        left = 0.0
        if z["mode"] == "wait":
            left = ZONE[i][1] - (self.t - z["t0"])
        elif z["mode"] == "shrink":
            left = ZONE[i][2] - (self.t - z["t0"])
        mode = {"wait": 0, "shrink": 1, "done": 2}[z["mode"]]
        return [round(z["cx"], 2), round(z["cz"], 2), round(z["r"], 2), round(z["tx"], 2), round(z["tz"], 2), round(z["tr"], 2),
                round(max(0.0, left), 1), mode, i]

    def step_zone(self):
        z = self.zone
        i = z["i"]
        if z["mode"] == "wait" and self.t - z["t0"] >= ZONE[i][1]:
            z["mode"], z["t0"] = "shrink", self.t
        elif z["mode"] == "shrink":
            k = min(1.0, (self.t - z["t0"]) / ZONE[i][2])
            z["cx"] = z["fx"] + (z["tx"] - z["fx"]) * k
            z["cz"] = z["fz"] + (z["tz"] - z["fz"]) * k
            z["r"] = z["fr"] + (z["tr"] - z["fr"]) * k
            if k >= 1.0:
                self.next_zone()
        if self.tick % 15 == 0:   # outside it: hurt twice a second
            dps = ZONE[min(i, len(ZONE) - 1)][3] if z["mode"] != "done" else ZONE[-1][3]
            for p in list(self.players.values()):
                if p.state in ("alive", "down") and math.hypot(p.x - z["cx"], p.z - z["cz"]) > z["r"]:
                    self.hurt(None, p, dps * 0.5, kind="zone")

    # ---------------------------------------------------------------- movement
    def moved(self, p: P, m):
        if p.state not in ("alive", "down") or m.get("s") != p.snap:
            return
        try:
            nx, nz, f = float(m["x"]), float(m["z"]), float(m.get("f", p.f))
        except (KeyError, TypeError, ValueError):
            return
        if not (math.isfinite(nx) and math.isfinite(nz) and math.isfinite(f)):
            return
        dt = max(self.t - p.pt, TICK)
        lim = p.speed(self.t) * 1.35 * dt + (0.6 if self.t >= p.root_until else 0.08)
        dx, dz = nx - p.x, nz - p.z
        d = math.hypot(dx, dz)
        if d > lim:
            nx, nz = p.x + dx * lim / d, p.z + dz * lim / d
        nx, nz = resolve(nx, nz)
        p.x, p.z, p.f, p.pt = nx, nz, f, self.t
        if d > lim + 3.0:   # far off (a stall, or something odd): tell them where they really are
            self.snap_to(p, p.x, p.z)

    def snap_to(self, p: P, x, z):
        p.x, p.z = x, z
        p.snap += 1
        p.pt = self.t
        self.events.append(["snap", p.id, round(x, 2), round(z, 2), p.snap])

    # ---------------------------------------------------------------- moves
    def cast(self, p: P, m):
        k = m.get("k")
        if p.state != "alive" or k not in (0, 1, 2, 3):
            return
        a = p.kit[k]
        if self.t < p.cd[k] - 0.12 or (k == 3 and p.ult < ULT):
            return
        try:
            ax, az = float(m["ax"]), float(m["az"])
        except (KeyError, TypeError, ValueError):
            return
        if not (math.isfinite(ax) and math.isfinite(az)):
            return
        p.cd[k] = self.t + a["cd"]
        if k == 3:
            p.ult = 0.0
        self.do(p, k, ax, az)

    def do(self, p: P, k: int, ax: float, az: float):
        a = p.kit[k]
        kind = a["k"]
        dx, dz = ax - p.x, az - p.z
        d = math.hypot(dx, dz)
        if d < 1e-3:
            ux, uz = math.sin(p.f), math.cos(p.f)
        else:
            ux, uz = dx / d, dz / d
        p.f = math.atan2(ux, uz)
        if kind == "shot":
            self.shoot(p, ux, uz, a)
        elif kind == "fan":   # Kestrel's R: a handful at once, spread out
            n = a["n"]
            for i in range(n):
                ang = math.radians(a["arc"]) * (i / (n - 1) - 0.5)
                ca, sa = math.cos(ang), math.sin(ang)
                self.shoot(p, ux * ca - uz * sa, ux * sa + uz * ca, a, big=1)
        elif kind == "beam":  # Aster's R: a straight line of water through everyone in it, stopped by walls
            x0, z0 = p.x + ux * 0.5, p.z + uz * 0.5
            L = 0.0
            while L < a["rng"] and not blocked(x0 + ux * (L + 0.25), z0 + uz * (L + 0.25)):
                L += 0.25
            x1, z1 = x0 + ux * L, z0 + uz * L
            self.events.append(["beam", p.id, round(x0, 2), round(z0, 2), round(x1, 2), round(z1, 2), a["w"]])
            for q in self.foes(p):
                u = max(0.0, min(L, (q.x - x0) * ux + (q.z - z0) * uz))
                if math.hypot(x0 + ux * u - q.x, z0 + uz * u - q.z) <= a["w"] + P_R:
                    self.hurt(p, q, a["dmg"])
                    q.slow_until, q.slow_f = self.t + a["slow_t"], a["slow"]
        elif kind == "spin":  # Onyx's R: pillows all round for a few seconds (hurts in sim), and takes less
            p.spin_until = self.t + a["dur"]
            p.guard_until, p.guard_cut = max(p.guard_until, self.t + a["dur"]), max(a["cut"], p.guard_cut if self.t < p.guard_until else 0)
            self.events.append(["spin", p.id, a["dur"], a["r"]])
        elif kind == "rainbow":   # Sol's R: the team around gets health and goes faster
            self.events.append(["rainbow", p.id, round(p.x, 2), round(p.z, 2), a["r"]])
            for q in self.players.values():
                if q.team == p.team and q.state == "alive" and math.hypot(q.x - p.x, q.z - p.z) <= a["r"]:
                    self.give(p, q, a["amt"])
                    q.haste_until = self.t + a["dur"]
        elif kind == "haste":
            p.haste_until = self.t + a["dur"]
            self.events.append(["haste", p.id, a["dur"]])
        elif kind == "relay":     # Marshal's E: everyone of the team nearby goes faster
            self.events.append(["relay", p.id, round(p.x, 2), round(p.z, 2), a["r"]])
            for q in self.players.values():
                if q.team == p.team and q.state == "alive" and math.hypot(q.x - p.x, q.z - p.z) <= a["r"]:
                    q.haste_until = self.t + a["dur"]
        elif kind == "whistle":   # Marshal's Q: a blast in front that holds them where they stand
            self.events.append(["whistle", p.id, round(p.f, 3), a["rng"], a["arc"]])
            for q in self.foes(p):
                qx, qz = q.x - p.x, q.z - p.z
                qd = math.hypot(qx, qz)
                if qd <= a["rng"] + P_R and (qd < 0.6 or (qx * ux + qz * uz) / qd >= math.cos(math.radians(a["arc"] / 2))):
                    self.hurt(p, q, a["dmg"])
                    if q.state == "alive":
                        q.root_until = self.t + a["root"]
        elif kind == "pull":      # Marshal's R: "everyone here!" - those around are pulled in close
            self.events.append(["pull", p.id, round(p.x, 2), round(p.z, 2), a["r"]])
            for q in self.foes(p):
                qx, qz = q.x - p.x, q.z - p.z
                qd = math.hypot(qx, qz)
                if qd > a["r"] + P_R:
                    continue
                self.hurt(p, q, a["dmg"])
                q.slow_until, q.slow_f = self.t + a["slow_t"], a["slow"]
                if qd > 1.3:
                    gx, gz = q.x, q.z
                    for _ in range(int(min(3.5, qd - 1.2) / 0.25)):
                        nx, nz = gx - qx / qd * 0.25, gz - qz / qd * 0.25
                        if blocked(nx, nz, P_R * 0.8):
                            break
                        gx, gz = nx, nz
                    gx, gz = resolve(gx, gz)
                    self.snap_to(q, gx, gz)
        elif kind == "swing":
            self.events.append(["swing", p.id, round(p.f, 3)])
            for q in self.foes(p):
                qx, qz = q.x - p.x, q.z - p.z
                qd = math.hypot(qx, qz)
                if qd <= a["rng"] + P_R and (qd < 0.6 or (qx * ux + qz * uz) / qd >= math.cos(math.radians(a["arc"] / 2))):
                    self.hurt(p, q, a["dmg"])
        elif kind == "lob":
            if d > a["rng"]:
                ax, az = p.x + ux * a["rng"], p.z + uz * a["rng"]
            self.lobs.append({"o": p, "x": ax, "z": az, "at": self.t + a["fly"], "a": a})
            self.events.append(["lob", p.id, round(p.x, 2), round(p.z, 2), round(ax, 2), round(az, 2), a["fly"], a["r"]])
        elif kind in ("dash", "charge"):
            x0, z0 = p.x, p.z
            x, z = p.x, p.z
            hit = None
            steps = int(a["dist"] / 0.25)
            for _ in range(steps):
                nx, nz = x + ux * 0.25, z + uz * 0.25
                if blocked(nx, nz, P_R * 0.8) or math.hypot(nx, nz) > R_ISLAND - P_R:
                    break
                x, z = nx, nz
                if kind == "charge":
                    hit = next((q for q in self.foes(p) if math.hypot(q.x - x, q.z - z) < 1.0), None)
                    if hit:
                        break
            x, z = resolve(x, z)
            self.snap_to(p, x, z)
            self.events.append([kind, p.id, round(x0, 2), round(z0, 2), round(x, 2), round(z, 2)])
            if hit:
                self.hurt(p, hit, a["dmg"])
                hx, hz = hit.x, hit.z
                for _ in range(int(a["push"] / 0.25)):
                    nx, nz = hx + ux * 0.25, hz + uz * 0.25
                    if blocked(nx, nz, P_R * 0.8) or math.hypot(nx, nz) > R_ISLAND - P_R:
                        break
                    hx, hz = nx, nz
                hx, hz = resolve(hx, hz)
                self.snap_to(hit, hx, hz)
                hit.slow_until, hit.slow_f = self.t + 0.6, 0.3
        elif kind == "guard":
            p.guard_until, p.guard_cut = self.t + a["dur"], a["cut"]
            self.events.append(["guard", p.id, a["dur"]])
        elif kind == "puddle":
            if d > a["rng"]:
                ax, az = p.x + ux * a["rng"], p.z + uz * a["rng"]
            pid = self.next_id
            self.next_id += 1
            self.puddles.append({"id": pid, "o": p, "x": ax, "z": az, "until": self.t + a["dur"], "a": a})
            self.events.append(["puddle", pid, p.id, round(ax, 2), round(az, 2), a["r"], a["dur"]])
        elif kind == "heal":
            self.events.append(["heal", p.id, round(p.x, 2), round(p.z, 2), a["r"]])
            for q in self.players.values():
                if q.team == p.team and q.state == "alive" and math.hypot(q.x - p.x, q.z - p.z) <= a["r"]:
                    self.give(p, q, a["amt"])
        self.events.append(["cast", p.id, k])

    def shoot(self, p: P, ux: float, uz: float, a: dict, big=0):
        sid = self.next_id
        self.next_id += 1
        x, z = p.x + ux * 0.6, p.z + uz * 0.6
        self.shots.append({"id": sid, "o": p, "x": x, "z": z, "vx": ux * a["spd"], "vz": uz * a["spd"], "left": a["rng"], "a": a})
        self.events.append(["shot", sid, p.id, round(x, 2), round(z, 2), round(ux * a["spd"], 2), round(uz * a["spd"], 2), a["rng"], big])

    def give(self, src: P, q: P, amt: float):
        got = min(amt, q.maxhp - q.hp)
        if got > 0:
            q.hp += got
            src.ult = min(ULT, src.ult + got * ULT_PER_HP)
            self.events.append(["hp", q.id, round(got)])

    def foes(self, p: P):
        return [q for q in self.players.values() if q.team != p.team and q.state in ("alive", "down")]

    # ---------------------------------------------------------------- hurting
    def hurt(self, src: P | None, q: P, dmg: float, kind: str = ""):
        if src:
            dmg *= GEAR_DMG[src.gear[0]]
        if q.state == "alive":
            if self.t < q.guard_until:
                dmg *= 1 - q.guard_cut
            q.hp -= dmg
            q.hurt_t = self.t
            if src:
                src.dealt += dmg
                src.ult = min(ULT, src.ult + dmg * ULT_PER_HP)
            self.events.append(["dmg", q.id, round(dmg), src.id if src else 0])
            if q.hp <= 0:
                q.hp = 0
                self.knock(q, src)
        elif q.state == "down":
            q.down_hp -= dmg * 1.6
            self.events.append(["dmg", q.id, round(dmg), src.id if src else 0])
            if q.down_hp <= 0:
                self.out(q, src)

    def knock(self, q: P, src: P | None):
        mates = [m for m in self.players.values() if m.team == q.team and m.id != q.id and m.state == "alive"]
        q.spin_until = q.haste_until = q.root_until = 0.0
        if mates:
            q.state, q.down_hp, q.revive = "down", 100.0, 0.0
            self.events.append(["down", q.id, src.id if src else 0])
        else:
            self.out(q, src)

    def out(self, q: P, src: P | None, quiet=False):
        if q.state not in ("alive", "down"):
            return
        q.state = "out"
        self.drop(q)
        if src and src.team != q.team:
            src.kills += 1
            if not q.bot:
                src.hkills += 1
        self.events.append(["out", q.id, src.id if src else 0])
        if not any(m.team == q.team and m.state == "alive" for m in self.players.values()):
            for m in list(self.players.values()):   # nobody left standing to pick them up
                if m.team == q.team and m.state == "down":
                    self.out(m, None)
        if not any(m.team == q.team and m.state in ("alive", "down") for m in self.players.values()):
            if q.team not in self.out_order:
                self.out_order.append(q.team)
                self.events.append(["team_out", q.team])

    def check_end(self):
        left = {p.team for p in self.players.values() if p.state in ("alive", "down")}
        if self.phase == "play" and len(left) <= 1:
            winner = next(iter(left), -1)
            order = ([winner] if winner >= 0 else []) + self.out_order[::-1]
            teams = sorted({p.team for p in self.players.values() if p.team >= 0 and p.state != "spec"} | set(self.out_order))
            order += [t for t in teams if t not in order]
            rows = []
            for place, team in enumerate(order, 1):
                ms = [p for p in self.players.values() if p.team == team]
                rows.append([team, place, [[p.id, p.name, p.kills, round(p.dealt)] for p in ms]])
            self.phase = "end"
            self.end_at = self.t + END_T
            ranked = self.record(winner)
            self.send_all({"t": "end", "winner": winner, "rows": rows, "back": END_T, "ranked": ranked})
            self.dirty = True

    def record(self, winner: int) -> bool:
        """the ranking (wins, people put out) counts rounds with at least two teams of people in them, for
        signed-in players; written away from the world thread"""
        played = [p for p in self.players.values() if not p.bot and p.state != "spec" and p.team >= 0]
        if len({p.team for p in played}) < 2:
            return False
        rows: dict = {}
        for p in played:
            if p.acct:
                r = rows.setdefault(p.acct[0], [p.acct[1], 0, 0])
                r[1] = max(r[1], 1 if p.team == winner else 0)
                r[2] += p.hkills
        if rows and RECORD:
            out = [(k, n, {"wins": w, "kills": kk, "rounds": 1}) for k, (n, w, kk) in rows.items()]
            threading.Thread(target=RECORD, args=("afterschool", out), daemon=True).start()
        return True

    def to_lobby(self):
        self.phase = "lobby"
        self.shots, self.lobs, self.puddles = [], [], []
        self.items = {}
        self.zone = {}
        for p in self.players.values():
            if p.state == "spec":
                p.team = -1
            p.state = "alive"
        for p in self.players.values():
            if p.team < 0:
                p.team = self.free_team()
        self.dirty = True

    # ---------------------------------------------------------------- things on the ground, gear
    def add_item(self, kind: int, x: float, z: float, quiet=False):
        iid = self.next_id
        self.next_id += 1
        self.items[iid] = (kind, round(x, 2), round(z, 2))
        if not quiet:
            self.events.append(["item+", iid, kind, round(x, 2), round(z, 2)])

    def spawn_items(self, n: int):
        self.items = {}
        milk = max(3, n // 8)
        kinds = [MILK] * milk + [i % len(MATS) for i in range(n - milk)]
        random.shuffle(kinds)
        tries = 0
        while kinds and tries < 5000:
            tries += 1
            a, d = random.random() * math.tau, math.sqrt(random.random()) * (R_ISLAND - 2.5)
            x, z = math.cos(a) * d, math.sin(a) * d
            if not blocked(x, z, 0.7):
                self.add_item(kinds.pop(), x, z, quiet=True)

    def drop(self, q: P):
        """out: what they carried spills around them"""
        n = len(q.mats)
        for i, kind in enumerate(q.mats):
            a = i / max(1, n) * math.tau
            x, z = resolve(q.x + math.cos(a) * 1.2, q.z + math.sin(a) * 1.2, 0.3)
            self.add_item(kind, x, z)
        q.mats = []
        self.send_inv(q)

    def pickups(self):
        if not self.items:
            return
        for p in self.players.values():
            if p.state != "alive":
                continue
            for iid, (kind, x, z) in list(self.items.items()):
                dx, dz = x - p.x, z - p.z
                if dx * dx + dz * dz > 1.0:
                    continue
                if kind == MILK:
                    if p.hp >= p.maxhp - 1:
                        continue
                    got = min(MILK_HEAL, p.maxhp - p.hp)
                    p.hp += got
                    self.events.append(["hp", p.id, round(got)])
                elif len(p.mats) >= BAG:
                    continue
                else:
                    p.mats.append(kind)
                    self.send_inv(p)
                del self.items[iid]
                self.events.append(["item-", iid, p.id, kind])

    def craft(self, p: P, slot) -> bool:
        if p.state != "alive" or slot not in (0, 1, 2) or p.gear[slot] >= 3:
            return False
        tier = p.gear[slot]
        a, b = RECIPES[slot][tier]
        left = list(p.mats)
        for need in (a, b):
            if need not in left:
                return False
            left.remove(need)
        p.mats = left
        p.gear[slot] = tier + 1
        if slot == 1:   # a better coat: the extra health comes filled
            p.hp += GEAR_HP[tier + 1] - GEAR_HP[tier]
        self.events.append(["craft", p.id, slot, tier + 1])
        self.send_inv(p)
        return True

    def send_inv(self, p: P):
        if p.conn:
            p.conn.send(json.dumps({"t": "inv", "m": p.mats, "g": p.gear}))

    # ---------------------------------------------------------------- the world
    def sim(self):
        t = self.t
        self.step_zone()
        # shots
        keep = []
        for s in self.shots:
            step = TICK
            nx, nz = s["x"] + s["vx"] * step, s["z"] + s["vz"] * step
            s["left"] -= math.hypot(s["vx"], s["vz"]) * step
            hit = None
            for q in self.foes(s["o"]):
                # nearest approach of the segment to q
                sx, sz = nx - s["x"], nz - s["z"]
                l2 = sx * sx + sz * sz or 1e-9
                u = max(0.0, min(1.0, ((q.x - s["x"]) * sx + (q.z - s["z"]) * sz) / l2))
                if math.hypot(s["x"] + sx * u - q.x, s["z"] + sz * u - q.z) < P_R + s["a"]["r"]:
                    hit = q
                    break
            s["x"], s["z"] = nx, nz
            if hit:
                self.hurt(s["o"], hit, s["a"]["dmg"])
                self.events.append(["hit", s["id"], round(nx, 2), round(nz, 2), 1])
            elif blocked(nx, nz) or math.hypot(nx, nz) > R_ISLAND + 3:
                self.events.append(["hit", s["id"], round(nx, 2), round(nz, 2), 0])
            elif s["left"] > 0:
                keep.append(s)
        self.shots = keep
        # water balloons landing
        keep = []
        for b in self.lobs:
            if t >= b["at"]:
                a = b["a"]
                self.events.append(["boom", round(b["x"], 2), round(b["z"], 2), a["r"]])
                for q in self.foes(b["o"]):
                    if math.hypot(q.x - b["x"], q.z - b["z"]) <= a["r"] + P_R:
                        self.hurt(b["o"], q, a["dmg"])
                        if "slow" in a:
                            q.slow_until, q.slow_f = t + a["slow_t"], a["slow"]
                        if "root" in a and q.state == "alive":
                            q.root_until = t + a["root"]
            else:
                keep.append(b)
        self.lobs = keep
        # paint puddles
        self.puddles = [u for u in self.puddles if t < u["until"]]
        for u in self.puddles:
            a = u["a"]
            for q in self.foes(u["o"]):
                if math.hypot(q.x - u["x"], q.z - u["z"]) <= a["r"]:
                    q.slow_until, q.slow_f = t + 0.25, a["slow"]
                    if self.tick % 15 == 0:
                        self.hurt(u["o"], q, a["dps"] * 0.5)
        for p in list(self.players.values()):
            if p.state != "alive":
                continue
            p.ult = min(ULT, p.ult + ULT_PER_S * TICK)
            if t < p.spin_until and self.tick % 15 == 0:
                a = p.kit[3]
                for q in self.foes(p):
                    if math.hypot(q.x - p.x, q.z - p.z) <= a["r"] + P_R:
                        self.hurt(p, q, a["dmg"])
        # lying down: losing time; a teammate close by picks you up
        for p in list(self.players.values()):
            if p.state != "down":
                continue
            p.down_hp -= 100 / DOWN_T * TICK
            if p.down_hp <= 0:
                self.out(p, None)
                continue
            near = any(m.team == p.team and m.state == "alive" and math.hypot(m.x - p.x, m.z - p.z) < 1.9
                       for m in self.players.values())
            p.revive = p.revive + TICK if near else max(0.0, p.revive - TICK * 2)
            if p.revive >= REVIVE_T:
                p.state, p.hp, p.revive = "alive", p.maxhp * 0.35, 0.0
                self.events.append(["up", p.id])
        if self.tick % 3 == 0:
            self.pickups()
        for p in list(self.players.values()):
            if p.bot and p.state in ("alive", "down"):
                try:
                    self.bot(p)
                except Exception:   # a bot's bad idea must not stop the round
                    traceback.print_exc()
        self.check_end()

    def state_msg(self):
        ps = []
        for p in self.players.values():
            code = {"alive": 0, "down": 1, "out": 2, "spec": 3}[p.state]
            flags = ((1 if self.t < p.slow_until else 0) | (2 if self.t < p.guard_until else 0) | (4 if self.t < p.root_until else 0)
                     | (8 if self.t < p.haste_until else 0) | (16 if self.t < p.spin_until else 0))
            extra = round(p.down_hp) if p.state == "down" else 0
            ps.append([p.id, round(p.x, 2), round(p.z, 2), round(p.f, 2), round(p.hp), code, flags, extra,
                       round(p.revive / REVIVE_T * 100) if p.state == "down" else 0, round(p.maxhp), int(p.ult)])
        return {"t": "s", "tm": round(self.t, 3), "p": ps, "z": self.zone_view()}

    def step(self):
        with self.lock:
            inbox, self.inbox = self.inbox, []
        for conn, m in inbox:
            try:
                self.handle(conn, m)
            except Exception:
                traceback.print_exc()
        self.t += TICK
        self.tick += 1
        if self.phase == "play":
            self.sim()
        elif self.phase == "end" and self.t >= self.end_at:
            self.to_lobby()
        if self.events:
            self.send_all({"t": "ev", "e": self.events})
            self.events = []
        if self.phase == "play" and self.tick % SEND_EVERY == 0:
            self.send_all(self.state_msg())
        if self.dirty:
            self.dirty = False
            self.send_all(self.room_msg())

    # ---------------------------------------------------------------- bots
    def bot(self, b: P):
        t = self.t
        z = self.zone
        spd = b.speed(t)
        mx = mz = 0.0
        face = None
        if t < b.root_until:
            return
        if b.state == "alive" and self.tick % 20 == b.id % 20:
            for slot in (0, 1, 2):
                if self.craft(b, slot):
                    break
        if b.state == "down":   # crawl to the nearest teammate
            m = min((m for m in self.players.values() if m.team == b.team and m.state == "alive"),
                    key=lambda m: math.hypot(m.x - b.x, m.z - b.z), default=None)
            if m and math.hypot(m.x - b.x, m.z - b.z) > 1.2:
                mx, mz = m.x - b.x, m.z - b.z
        else:
            foes = self.foes(b)
            tgt = min(foes, key=lambda q: math.hypot(q.x - b.x, q.z - b.z), default=None)
            td = math.hypot(tgt.x - b.x, tgt.z - b.z) if tgt else 99.0
            a0 = b.kit[0]
            rng = a0["rng"]
            downed = min((m for m in self.players.values() if m.team == b.team and m.state == "down"),
                         key=lambda m: math.hypot(m.x - b.x, m.z - b.z), default=None)
            if z and math.hypot(b.x - z["cx"], b.z - z["cz"]) > z["r"] - 1.5:
                mx, mz = z["cx"] - b.x, z["cz"] - b.z           # get back inside
            elif downed and (td > 7 or not tgt) and math.hypot(downed.x - b.x, downed.z - b.z) < 14:
                if math.hypot(downed.x - b.x, downed.z - b.z) > 1.0:
                    mx, mz = downed.x - b.x, downed.z - b.z
            elif tgt and td < 13:
                want = rng * 0.7 if a0["k"] == "shot" else 1.2
                ux, uz = (tgt.x - b.x) / max(td, 1e-3), (tgt.z - b.z) / max(td, 1e-3)
                side = 1 if (b.id + int(t / 2.5)) % 2 else -1
                k = 1.0 if td > want + 0.5 else (-0.6 if td < want - 1.5 else 0.0)
                mx, mz = ux * k + -uz * side * 0.6, uz * k + ux * side * 0.6
                face = math.atan2(ux, uz)
                if t >= b.think_t:
                    b.think_t = t + random.uniform(0.15, 0.3)
                    err = random.uniform(-0.18, 0.18)
                    ca, sa = math.cos(err), math.sin(err)
                    ax, az = b.x + (ux * ca - uz * sa) * td, b.z + (ux * sa + uz * ca) * td
                    if td <= rng * 0.95 and t >= b.cd[0]:
                        b.cd[0] = t + a0["cd"] * 1.15
                        self.do(b, 0, ax, az)
                    u = b.kit[3]
                    hurt_mate = any(m.team == b.team and m.state == "alive" and m.hp < m.maxhp * 0.55 and math.hypot(m.x - b.x, m.z - b.z) < u.get("r", 0)
                                    for m in self.players.values())
                    if b.ult >= ULT and random.random() < 0.5 and (
                            (u["k"] == "beam" and td <= u["rng"] - 1) or (u["k"] == "spin" and td <= u["r"]) or
                            (u["k"] == "fan" and td <= u["rng"] - 1.5) or (u["k"] == "pull" and td <= u["r"] - 0.5) or
                            (u["k"] == "rainbow" and hurt_mate)):
                        b.ult = 0.0
                        self.do(b, 3, ax, az)
                    for k2 in (1, 2):
                        a = b.kit[k2]
                        if t < b.cd[k2] or random.random() > 0.35:
                            continue
                        kind = a["k"]
                        use = ((kind in ("lob", "puddle") and td <= a["rng"]) or
                               (kind == "charge" and td <= a["dist"]) or
                               (kind == "whistle" and td <= a["rng"]) or
                               (kind == "relay" and td <= 9) or
                               (kind == "haste" and (6 < td < 12 or b.hp < b.maxhp * 0.4)) or
                               (kind == "guard" and t - b.hurt_t < 0.6) or
                               (kind == "heal" and b.hp < b.maxhp * 0.6) or
                               (kind == "dash" and b.hp < b.maxhp * 0.4))
                        if use:
                            b.cd[k2] = t + a["cd"]
                            if kind == "dash":   # away
                                ax, az = b.x - ux * 5, b.z - uz * 5
                            self.do(b, k2, ax, az)
                            break
            else:   # pick things up on the way; wander toward the next circle
                if t >= b.item_t:
                    b.item_t = t + 0.5
                    want = [(x, z) for (k, x, z) in self.items.values()
                            if (k != MILK and len(b.mats) < BAG) or (k == MILK and b.hp < b.maxhp - 20)]
                    near = min(want, key=lambda q: math.hypot(q[0] - b.x, q[1] - b.z), default=None)
                    if near and math.hypot(near[0] - b.x, near[1] - b.z) < 12:
                        b.goal = near
                        b.stuck_t = t
                if b.goal is None or math.hypot(b.goal[0] - b.x, b.goal[1] - b.z) < 1.5 or t > b.stuck_t + 6:
                    cx, cz, r = (z["tx"], z["tz"], max(2.0, z["tr"] * 0.8)) if z else (0.0, 0.0, 20.0)
                    a, d = random.random() * math.tau, math.sqrt(random.random()) * r
                    b.goal = (cx + math.cos(a) * d, cz + math.sin(a) * d)
                    b.stuck_t = t
                mx, mz = b.goal[0] - b.x, b.goal[1] - b.z
        n = math.hypot(mx, mz)
        if n < 1e-3:
            return
        mx, mz = mx / n, mz / n
        if t < b.turn:   # stuck on something just now: go round it
            mx, mz = mx * 0.5 - mz * 0.87, mz * 0.5 + mx * 0.87
        nx, nz = resolve(b.x + mx * spd * TICK, b.z + mz * spd * TICK)
        if math.hypot(nx - b.x, nz - b.z) < spd * TICK * 0.3 and t >= b.turn:
            b.turn = t + 0.7
        b.x, b.z = nx, nz
        b.f = face if face is not None else math.atan2(mx, mz)


# ----------------------------------------------------------------------------------- rooms
ROOMS: dict[str, Room] = {}
ROOMS_LOCK = threading.Lock()
_started = {"on": False}


def world():
    nxt = time.perf_counter()
    while True:
        nxt += TICK
        with ROOMS_LOCK:
            rooms = list(ROOMS.values())
        now = time.monotonic()
        for r in rooms:
            try:
                r.step()
            except Exception:
                traceback.print_exc()
            if r.humans():
                r.empty_since = None
            elif r.empty_since is None:
                r.empty_since = now
            elif now - r.empty_since > 60:
                with ROOMS_LOCK:
                    ROOMS.pop(r.code, None)
        lag = nxt - time.perf_counter()
        if lag > 0:
            time.sleep(lag)
        elif lag < -0.5:
            nxt = time.perf_counter()


def start_world():
    if not _started["on"]:
        _started["on"] = True
        threading.Thread(target=world, daemon=True, name="arena").start()


def new_code() -> str:
    while True:
        c = "".join(random.choice(CODE_CHARS) for _ in range(4))
        if c not in ROOMS:
            return c


def clean_name(s) -> str:
    s = NAME_BAD.sub("", str(s or "")).strip()[:12]
    return s or "이름없음"


async def serve(ws):
    """one browser: GET /api/arena/ws (a WebSocket)"""
    origin = ws.headers.get("origin", "")
    if origin and not ORIGINS.fullmatch(origin):
        await ws.close(code=1008)
        return
    await ws.accept()
    start_world()
    conn = Conn(ws, asyncio.get_running_loop())
    writer = asyncio.create_task(conn.writer())
    window, count = time.monotonic(), 0
    try:
        while True:
            msg = await ws.receive()
            if msg.get("type") == "websocket.disconnect":
                break
            text = msg.get("text")
            if not text or len(text) > 600:
                continue
            now = time.monotonic()
            if now - window > 1.0:
                window, count = now, 0
            count += 1
            if count > 80:   # more than anyone needs
                continue
            try:
                m = json.loads(text)
            except ValueError:
                continue
            if not isinstance(m, dict):
                continue
            t = m.get("t")
            if t == "ping":
                conn.send(json.dumps({"t": "pong", "c": m.get("c")}))
                continue
            if conn.room is None:
                if t != "hello":
                    continue
                name = clean_name(m.get("name"))
                acct = None
                if ACCOUNT and isinstance(m.get("token"), str) and m["token"]:
                    try:
                        acct = await asyncio.to_thread(ACCOUNT, m["token"])
                    except Exception:   # the ranking is a bonus: play on without it
                        acct = None
                with ROOMS_LOCK:
                    room, err = None, "그런 방이 없어요. 코드를 확인해 주세요."
                    if m.get("make"):
                        if len(ROOMS) >= MAX_ROOMS:
                            err = "지금은 방을 더 만들 수 없어요. 잠시 후 다시 해 보세요."
                        else:
                            code = new_code()
                            room = ROOMS[code] = Room(code)
                    else:
                        room = ROOMS.get(str(m.get("code") or "").upper().strip())
                if not room:
                    conn.send(json.dumps({"t": "err", "msg": err}, ensure_ascii=False))
                    continue
                conn.room = room
                room.post(conn, {"t": "join", "name": name, "acct": acct})
                continue
            conn.room.post(conn, m)
    except Exception:
        pass
    finally:
        conn.closed = True
        if conn.room:
            conn.room.post(conn, {"t": "bye"})
        writer.cancel()
