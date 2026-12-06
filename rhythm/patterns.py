"""Pattern library: the classic lane shapes vertical-scroll rhythm game charts are built from.

Every generator works in a *virtual* lane space 0..K-1 (lanes blocked by a held
long note are removed before calling) and returns one lane list per note, so a
generator may emit chords (e.g. jump trills).
"""
from __future__ import annotations

from dataclasses import dataclass, field
import random

NAMES = {
    "stairs":    ("계단", "STAIRS"),
    "roll":      ("롤", "ROLL"),
    "trill":     ("트릴", "TRILL"),
    "spread":    ("펼치기", "SPREAD"),
    "gather":    ("모으기", "GATHER"),
    "zigzag":    ("지그재그", "ZIGZAG"),
    "cross":     ("교차", "CROSS"),
    "jack":      ("연타", "JACK"),
    "jumptrill": ("점프트릴", "JUMP TRILL"),
    "hold":      ("롱잡고 치기", "HOLD & TAP"),
    "chord":     ("동시치기", "CHORDS"),
    "melody":    ("멜로디", "MELODY"),
}


def hands(K: int):
    """(left, center, right) lane groups."""
    if K % 2 == 0:
        return list(range(K // 2)), [], list(range(K // 2, K))
    return list(range(K // 2)), [K // 2], list(range(K // 2 + 1, K))


def hand_of(K: int, lane: int) -> str:
    L, C, R = hands(K)
    return "L" if lane in L else ("C" if lane in C else "R")


@dataclass
class Ctx:
    K: int
    n: int
    rng: random.Random
    direction: int = 0           # +1 rising (left->right), -1 falling, 0 unknown
    prev: int | None = None      # lane of the note just before the run
    srcs: list = field(default_factory=list)  # per note source: k/s/h/b
    allow_adjacent: bool = False  # same-hand trills etc. (harder)
    pitches: list = field(default_factory=list)  # per note 0..1 pitch position, None for drums


def _dir(ctx: Ctx) -> int:
    return ctx.direction if ctx.direction else (1 if ctx.rng.random() < 0.5 else -1)


def stairs(ctx: Ctx):
    K, d = ctx.K, _dir(ctx)
    if ctx.prev is not None:
        start = (ctx.prev + d) % K
    else:
        start = 0 if d > 0 else K - 1
    return [[(start + d * i) % K] for i in range(ctx.n)]


def roll(ctx: Ctx):
    K, d = ctx.K, _dir(ctx)
    if K < 2:
        return [[0]] * ctx.n
    period = 2 * K - 2
    seq = [i if i < K else period - i for i in range(period)]
    if d < 0:
        seq = [K - 1 - x for x in seq]
    off = 0
    if ctx.prev is not None and ctx.prev in seq:
        off = (seq.index(ctx.prev) + 1) % period
    return [[seq[(off + i) % period]] for i in range(ctx.n)]


def trill(ctx: Ctx):
    K, rng = ctx.K, ctx.rng
    L, C, R = hands(K)
    if ctx.allow_adjacent and rng.random() < 0.45:
        grp = L if rng.random() < 0.5 else R
        if len(grp) >= 2:
            i = rng.randrange(len(grp) - 1)
            a, b = grp[i], grp[i + 1]
        else:
            a, b = 0, 1
    else:
        a = rng.choice(L or [0])
        b = (K - 1 - a) if rng.random() < 0.6 else rng.choice(R or [K - 1])
    if ctx.prev == a:
        a, b = b, a
    return [[a if i % 2 == 0 else b] for i in range(ctx.n)]


def _center_out(K: int):
    if K % 2:
        m = K // 2
        order = [m]
        for k in range(1, m + 1):
            order += [m - k, m + k]
    else:
        m = K // 2
        order = []
        for k in range(m):
            order += [m - 1 - k, m + k]
    return order


def spread(ctx: Ctx):
    order = _center_out(ctx.K)
    return [[order[i % len(order)]] for i in range(ctx.n)]


def gather(ctx: Ctx):
    order = _center_out(ctx.K)[::-1]
    return [[order[i % len(order)]] for i in range(ctx.n)]


def zigzag(ctx: Ctx):
    K, d = ctx.K, _dir(ctx)
    pos = 0 if d > 0 else K - 1
    out = [pos]
    step_big, step_small = 2 * d, -d
    for i in range(1, ctx.n):
        step = step_big if i % 2 else step_small
        nxt = pos + step
        if not 0 <= nxt < K:
            d = -d
            step_big, step_small = 2 * d, -d
            nxt = pos + (step_big if i % 2 else step_small)
            nxt = max(0, min(K - 1, nxt))
        if nxt == pos:
            nxt = max(0, min(K - 1, pos + d))
        pos = nxt
        out.append(pos)
    return [[x] for x in out]


def cross(ctx: Ctx):
    """Hand alternation that follows the drums: kick -> left hand, snare -> right hand."""
    K, rng = ctx.K, ctx.rng
    L, C, R = hands(K)
    out, last = [], ctx.prev
    side = "L" if ctx.prev is None or hand_of(K, ctx.prev) != "L" else "R"
    ptr = {"L": 0, "R": 0}
    for i in range(ctx.n):
        src = ctx.srcs[i] if i < len(ctx.srcs) else ""
        if src == "k":
            side = "L"
        elif src == "s":
            side = "R"
        grp = (L if side == "L" else R) or [0]
        if C and src == "s" and rng.random() < 0.3:
            grp = C
        lane = grp[ptr.get(side, 0) % len(grp)]
        if lane == last and len(grp) > 1:
            ptr[side] = ptr.get(side, 0) + 1
            lane = grp[ptr[side] % len(grp)]
        ptr[side] = ptr.get(side, 0) + 1
        out.append([lane])
        last = lane
        side = "R" if side == "L" else "L"
    return out


def jack(ctx: Ctx):
    """Mini jacks: each lane hit twice in a row, stepping across the field."""
    K, d = ctx.K, _dir(ctx)
    lanes = list(range(K)) if d > 0 else list(range(K - 1, -1, -1))
    off = ctx.rng.randrange(K)
    return [[lanes[(off + i // 2) % K]] for i in range(ctx.n)]


def jumptrill(ctx: Ctx):
    K, rng = ctx.K, ctx.rng
    L, C, R = hands(K)
    if K >= 4 and rng.random() < 0.5:
        a = [L[0], R[0]] if L and R else [0, K - 1]
        b = [L[-1], R[-1]] if L and R else [1, K - 2]
    else:
        a = [L[0], L[-1]] if len(L) > 1 else [0, 1]
        b = [R[0], R[-1]] if len(R) > 1 else [K - 2, K - 1]
    a, b = sorted(set(a)), sorted(set(b))
    return [a if i % 2 == 0 else b for i in range(ctx.n)]


def melody(ctx: Ctx):
    """Lanes trace the tune: the run's pitch range is stretched over the whole field,
    so going up in pitch moves right and down moves left. Repeated notes step to a
    neighbouring lane instead of becoming a jack."""
    K = ctx.K
    ps = [p for p in ctx.pitches if p is not None]
    lo, hi = (min(ps), max(ps)) if ps else (0.0, 1.0)
    span = max(hi - lo, 1e-6)
    out, prev, last_p = [], ctx.prev, None
    for i in range(ctx.n):
        p = ctx.pitches[i] if i < len(ctx.pitches) else None
        if p is None:
            lane = (prev + 1) % K if prev is not None else ctx.rng.randrange(K)
        else:
            lane = int(round((p - lo) / span * (K - 1)))
            if prev is not None and lane == prev:
                if last_p is not None and p > last_p + 1e-6:
                    step = 1
                elif last_p is not None and p < last_p - 1e-6:
                    step = -1
                else:
                    step = 1 if (i % 2 == 0) else -1
                lane = prev + step if 0 <= prev + step < K else prev - step
            last_p = p
        lane = max(0, min(K - 1, lane))
        out.append([lane])
        prev = lane
    return out


FAMILIES = {
    "melody": melody,
    "stairs": stairs,
    "roll": roll,
    "trill": trill,
    "spread": spread,
    "gather": gather,
    "zigzag": zigzag,
    "cross": cross,
    "jack": jack,
    "jumptrill": jumptrill,
}


def chord_shape(K: int, size: int, rng: random.Random, kind: str = "") -> list[int]:
    """Lanes for a chord of `size` notes. kind: 'ks' kick+snare, 'impact', ''."""
    L, C, R = hands(K)
    size = max(1, min(size, K))
    if size == 1:
        return [rng.randrange(K)]
    if kind == "ks" and L and R:
        return [rng.choice(L), rng.choice(R)]
    if size == 2:
        if kind == "impact":
            i = 0 if rng.random() < 0.65 else min(1, K // 2 - 1)
            return sorted({i, K - 1 - i})
        if rng.random() < 0.55:
            i = rng.randrange(max(1, K // 2))
            return sorted({i, K - 1 - i})
        return sorted({rng.choice(L or [0]), rng.choice(R or [K - 1])})
    # size 3+
    base = {0, K - 1}
    if C:
        base.add(C[0])
    while len(base) < size:
        base.add(rng.randrange(K))
    return sorted(base)[:size] if len(base) > size else sorted(base)


def mirror(lanes_seq, K: int):
    return [[K - 1 - x for x in ls] for ls in lanes_seq]
