"""Turn an analysis (beat grid + vocal line + instrument notes + drum hits) into a playable chart.

Steps
  1. Put every sung syllable, instrument onset and drum hit on a 16th-note slot of the beat grid.
  2. Pick notes bar by bar, the tune first: the vocal line wherever someone sings (its syllables
     at the singer's timing), then the bar's melody instrument (guitar, piano or synth). Bass and
     drums only take the room the tune leaves: little where the voice and melody are busy, the
     whole bar where there is no tune or it thins out (intros, breaks, drops).
     The budget follows how loud/busy the song is.
  3. Decide long notes (held sung notes, sustained bass / instrument notes) and chords
     (crashes, drops, strong downbeats, strummed chords).
  4. Lay the notes out on lanes with the pattern library: evenly spaced runs
     become stairs / trills / rolls / ... ; isolated hits follow instrument roles
     (kick = left hand, snare = right hand, bass = lane by pitch).
  5. Enforce playability (no impossible jacks, nothing under a held long note).
"""
from __future__ import annotations

import random
from bisect import bisect_left

import numpy as np

from .patterns import FAMILIES, NAMES, Ctx, chord_shape, hand_of, hands, mirror

DIFFS = {
    #            notes/beat  max nps  16ths  hat w  metric^  thresh chord  gap(slots) run_min
    "easy":    dict(npb=0.95, max_nps=3.2, s16=None, w_hat=0.0, mpow=1.8, thr=0.30, chord=2, gap=4, run_min=4, adj=False, jack=False, jt=False),
    "normal":  dict(npb=1.55, max_nps=5.5, s16=0.80, w_hat=0.20, mpow=1.2, thr=0.22, chord=2, gap=2, run_min=4, adj=False, jack=False, jt=False),
    "hard":    dict(npb=2.35, max_nps=9.0, s16=0.0, w_hat=0.50, mpow=0.8, thr=0.15, chord=2, gap=2, run_min=4, adj=True, jack=True, jt=False),
    "extreme": dict(npb=3.30, max_nps=14.0, s16=0.0, w_hat=0.75, mpow=0.5, thr=0.10, chord=3, gap=2, run_min=4, adj=True, jack=True, jt=True),
}
# Long notes. Every picked note whose sound is held (a sung note, a sustained bass or instrument note)
# at least `beats` long can become one; the longest, strongest holds win, up to `share` of the
# chart's notes, with at most `at_once` held together. Hard is where holding starts to matter:
# short holds count, two at a time, taps going on in the other lanes.
LN = {
    "easy":    dict(beats=1.0, share=0.08, at_once=1),
    "normal":  dict(beats=0.75, share=0.14, at_once=1),
    "hard":    dict(beats=0.6, share=0.20, at_once=2),
    "extreme": dict(beats=0.6, share=0.16, at_once=2),
}
# The level each tier lands on, whatever the song: a quiet ballad's Hard is still a Hard. A chart
# outside its band is made denser or sparser (as far as the song has notes to give) until it fits.
BANDS = {"easy": (2.0, 4.0), "normal": (5.0, 7.0), "hard": (8.0, 11.0), "extreme": (12.0, 15.0)}
DIFFS["soeasy"] = DIFFS["easy"]   # its own generator (_soeasy); the entry only makes the name known
DIFF_ORDER = ["soeasy", "easy", "normal", "hard", "extreme"]
# the four a chart someone else made (osu!mania) can be matched to; So Easy is never one of them
TIER_ORDER = ["easy", "normal", "hard", "extreme"]
# melody (lead instrument) weight vs. drums/bass, and how much a busy melody raises density
MEL_W = {"easy": 0.75, "normal": 0.9, "hard": 1.0, "extreme": 1.0}
MEL_BOOST = {"easy": 0.15, "normal": 0.3, "hard": 0.35, "extreme": 0.4}
MEL_CODE = {"guitar": "g", "piano": "p", "other": "o", "vocals": "v"}
INSTR_W = {"guitar": 1.0, "piano": 1.0, "other": 0.85, "vocals": 0.9}
MELODIC_SRC = set(MEL_CODE.values())
METRIC = {"bar": 1.0, "beat": 0.85, "8th": 0.62, "16th": 0.42}
# vocal line: the backbone of the chart wherever someone sings
MIN_VOCAL_LEVEL = 0.06                                                     # vocal stem RMS / mix RMS
VOC_THR = {"easy": 0.3, "normal": 0.2, "hard": 0.12, "extreme": 0.1}      # weakest syllable that can become a note
VOC_16 = {"easy": None, "normal": 0.45, "hard": 0.0, "extreme": 0.0}       # off-8th syllables need this strength
# the voice comes first: from Normal up nearly every syllable is a note, and the instruments only
# fill what the voice leaves free
VOC_KEEP = {"easy": 0.5, "normal": 0.9, "hard": 1.0, "extreme": 1.0}       # share of the bar's syllables charted
VOC_MAX = {"easy": 1.0, "normal": 1.4, "hard": 2.2, "extreme": 2.6}        # vocal notes per bar, x the bar budget
# a high sung note (upper part of the song's vocal range) held this long goes first among the long
# notes: the climax of a line is held, so the player holds it too
HIGH_PN, HIGH_SEC = 0.55, 0.45
# a held voice the transcription cut into pieces: the next piece starts where the last stops (within
# VOC_TIE_GAP) on the same pitch without a strong new attack, or with hardly any attack at all (a
# slide). The pieces are one sung note, so they make one long note, held to the end of the last.
VOC_TIE_GAP, VOC_TIE_SAME, VOC_TIE_WEAK = 0.06, 0.75, 0.4
SNAP_VOC = 0.035                                                           # snap a syllable to the grid within this
SNAP_INS = 0.03                                                            # ... an instrument / drum hit
# analyses with "timing" 2 pin every note to its attack (within ~2 ms): a note goes where the sound
# is. A steady grid (one straight line fitted to the whole song) only absorbs measuring noise; a
# tracked grid (drifting tempo, 11.6 ms steps) none, the measured time is better than it.
TIMING = 2
SNAP_STEADY = 0.005
# what goes around the voice
FILL = {"easy": 0.1, "normal": 0.2, "hard": 0.35, "extreme": 0.55}        # extra notes in sung bars, x the budget
FLOOR = {"easy": 0.8, "normal": 0.7, "hard": 0.8, "extreme": 0.9}         # a sung bar has at least this x the budget
DRUM_W = {"easy": 0.45, "normal": 0.45, "hard": 0.5, "extreme": 0.55}     # drums rank below bass and instruments
SPACE = {"easy": 2, "normal": 1, "hard": 1, "extreme": 1}                 # min 16th slots between picked notes
SPACE_V = {"easy": 2, "normal": 2, "hard": 1, "extreme": 1}               # ... between a fill note and a sung note
# bass and drums follow the tune: the share of a bar's free room they may fill, from R_MIN when the
# voice and melody fill the bar to all of it when the tune covers less than a third of it
R_MIN = {"easy": 0.15, "normal": 0.15, "hard": 0.2, "extreme": 0.25}
R_SLOPE = 1.5


def pick_leads(an: dict, bar_t: np.ndarray, use_vocals: bool = True):
    """Per bar, the melodic stem that carries the tune (most onset energy), with
    hysteresis so the lead does not flip back and forth every bar."""
    mel = an.get("melody") or {}
    levels = an.get("melody_levels") or {}
    stems = [st for st in mel if (use_vocals or st != "vocals") and levels.get(st, 0) >= 0.04]
    leads = []
    prev = None
    edges = list(bar_t) + [float("inf")]
    times = {st: np.array([m["t"] for m in mel[st]]) for st in stems}
    stren = {st: np.array([m["s"] for m in mel[st]]) for st in stems}
    for a, z in zip(edges[:-1], edges[1:]):
        act = {}
        for st in stems:
            sel = (times[st] >= a) & (times[st] < z)
            act[st] = float(stren[st][sel].sum()) * INSTR_W.get(st, 1.0) * min(1.0, levels[st] / 0.12)
        best = max(act, key=act.get) if act else None
        if best is not None and prev in act and act[prev] >= 0.7 * act[best]:
            best = prev
        if best is not None and act[best] < 0.8:
            best = None
        leads.append(best)
        prev = best if best is not None else prev
    return leads


def vocal_bars(an: dict, bar_t: np.ndarray, use_vocals: bool = True) -> list[bool]:
    """Per bar, whether someone is singing (a couple of clear syllables, not just bleed)."""
    mel = an.get("melody") or {}
    level = (an.get("melody_levels") or {}).get("vocals", 0)
    if not use_vocals or not mel.get("vocals") or level < MIN_VOCAL_LEVEL:
        return [False] * len(bar_t)
    ts = np.array([m["t"] for m in mel["vocals"]])
    ss = np.array([m["s"] for m in mel["vocals"]])
    edges = list(bar_t) + [float("inf")]
    out = []
    for a, z in zip(edges[:-1], edges[1:]):
        sel = (ts >= a) & (ts < z) & (ss >= 0.15)
        out.append(bool(sel.sum() >= 2 and ss[sel].sum() >= 0.6))
    return out


def generate(an: dict, keys: int = 6, difficulty: str = "normal", seed: str = "", vocals: bool = True,
             holds: bool = True) -> dict:
    K = int(keys)
    if an.get("chart_rules") == 1:   # a song kept on the previous rules: its charts stay as they were
        from . import chartgen_v1
        return chartgen_v1.generate(an, K, difficulty, seed=seed, vocals=vocals, holds=holds)
    if difficulty == "soeasy":
        return _soeasy(an, K, seed, vocals, holds)
    c = _generate(an, K, difficulty, seed, vocals, holds, 1.0)
    lo, hi = BANDS[difficulty]
    lv = c["meta"]["level_f"]
    if lo - 0.5 <= lv < hi + 0.5:
        return c
    # out of its band: find the density that brings it in (bisection; the level grows with density)
    want = lo if lv < lo else hi
    a, z = (1.0, 2.2) if lv < lo else (0.45, 1.0)
    best = c
    for _ in range(6):
        m = (a + z) / 2
        t = _generate(an, K, difficulty, seed, vocals, holds, m)
        tl = t["meta"]["level_f"]
        if abs(tl - want) < abs(best["meta"]["level_f"] - want):
            best = t
        if lo - 0.5 <= tl < hi + 0.5:
            best = t
            break
        if tl < want:
            a = m
        else:
            z = m
    return best


def _generate(an: dict, K: int, difficulty: str, seed: str, vocals: bool, holds: bool, dens: float) -> dict:
    P0 = DIFFS[difficulty]
    P = dict(P0)
    if K <= 4:   # two hands, four keys: at most two notes at once
        P["chord"] = min(P["chord"], 2)
    LNP = LN[difficulty]
    if dens != 1.0:   # a denser or sparser version of the tier, to land it in its band
        P["npb"] *= dens
        P["max_nps"] *= dens
        P["thr"] *= min(1.0, 1.0 / dens)
    rng = random.Random(f"{seed}|{K}|{difficulty}")
    beats = np.asarray(an["beats"], dtype=float)
    energy = np.asarray(an["energy"], dtype=float)
    phase = int(an["downbeat_phase"])
    dur = float(an["duration"])
    nb = len(beats)

    # ---------------------------------------------------------------- 1. slots
    st = []
    for i in range(nb - 1):
        a, b = beats[i], beats[i + 1]
        st += [a + (b - a) * s / 4 for s in range(4)]
    st.append(beats[-1])
    st = np.asarray(st)
    NS = st.size
    sbeat = np.minimum(np.arange(NS) // 4, nb - 1)
    ssub = np.arange(NS) % 4
    beat_len = np.diff(beats, append=beats[-1] + (beats[-1] - beats[-2]))
    slot_len = beat_len[sbeat] / 4
    metric = np.where(ssub == 0, np.where((sbeat - phase) % 4 == 0, METRIC["bar"], METRIC["beat"]),
                      np.where(ssub == 2, METRIC["8th"], METRIC["16th"]))
    E = energy[np.minimum(sbeat, energy.size - 1)]
    if an.get("timing", 1) >= TIMING:
        snap_v = snap_i = SNAP_STEADY if an.get("steady") else 0.0
    else:   # older analyses: their onsets are less exact than the grid
        snap_v, snap_i = SNAP_VOC, SNAP_INS

    def snap(t: float) -> int:
        i = int(np.searchsorted(st, t))
        if i <= 0:
            return 0
        if i >= NS:
            return NS - 1
        return i if abs(st[i] - t) < abs(st[i - 1] - t) else i - 1

    kick = np.zeros(NS); snare = np.zeros(NS); hat = np.zeros(NS); crash = np.zeros(NS, bool)
    bass_s = np.zeros(NS); bass_p = np.full(NS, np.nan); bass_end = np.zeros(NS)
    exact = np.full(NS, np.nan)  # audio-exact time of the strongest event in the slot
    exact_w = np.zeros(NS)
    for h in an["drums"]:
        j = snap(h["t"])
        kick[j] = max(kick[j], h["k"]); snare[j] = max(snare[j], h["s"]); hat[j] = max(hat[j], h["h"])
        crash[j] |= h["c"]
        w = h["k"] + h["s"] + 0.3 * h["h"]
        if w > exact_w[j]:
            exact_w[j], exact[j] = w, h["t"]
    for b in an["bass"]:
        j = snap(b["t"])
        if b["s"] > bass_s[j]:
            bass_s[j] = b["s"]; bass_end[j] = b["end"]
            if b["pitch"] is not None:
                bass_p[j] = b["pitch"]
        if np.isnan(exact[j]) or exact_w[j] < 0.3:
            exact[j] = b["t"]
    impact_slots = {snap(t) for t in an.get("impacts", [])}

    pitches = bass_p[~np.isnan(bass_p)]
    pmin, pmax = (np.percentile(pitches, 8), np.percentile(pitches, 92)) if pitches.size > 4 else (36.0, 52.0)
    if pmax - pmin < 5:
        pmin, pmax = pmin - 3, pmax + 3

    # bars, and who carries the tune in each: the voice where someone sings, otherwise
    # the strongest instrument (which also plays under the voice as fill)
    bar_idx = [b for b in range(phase % 4, nb, 4)]
    bar_t = np.array([beats[b] for b in bar_idx]) if bar_idx else np.array([0.0])
    if bar_t[0] > 0:
        bar_t = np.concatenate([[min(0.0, bar_t[0] - 4 * (60.0 / an["bpm"]))], bar_t])
    nbar = len(bar_t)
    vbar = vocal_bars(an, bar_t, vocals)
    leads = pick_leads(an, bar_t, use_vocals=False)
    shown_leads = ["vocals" if v else ld for v, ld in zip(vbar, leads)]
    mel = an.get("melody") or {}
    mel_range = {}
    for stname, notes in mel.items():
        ps = np.array([m["pitch"] for m in notes])
        lo, hi = (np.percentile(ps, 8), np.percentile(ps, 92)) if ps.size > 4 else (55.0, 79.0)
        if hi - lo < 7:
            lo, hi = lo - 4, hi + 4
        mel_range[stname] = (float(lo), float(hi))
    lead_notes = []

    # vocal line: syllables of sung bars, plus the pickup notes just before a phrase starts
    voc_s = np.zeros(NS); voc_pn = np.full(NS, np.nan); voc_end = np.zeros(NS); voc_t = np.full(NS, np.nan)
    voc_held = np.zeros(NS)   # where the voice that starts here is still held (its tied pieces included)
    tie_end: dict = {}
    vs = sorted(mel.get("vocals") or [], key=lambda m: m["t"])
    for i in range(len(vs) - 1, -1, -1):
        m, e = vs[i], vs[i]["end"]
        if i + 1 < len(vs):
            n = vs[i + 1]
            dp = abs(n["pitch"] - m["pitch"]) % 12
            same = min(dp, 12 - dp) <= 1.0   # an octave slip of the pitch tracker is the same note
            if n["t"] - m["end"] <= VOC_TIE_GAP and ((same and n["s"] < VOC_TIE_SAME) or n["s"] < VOC_TIE_WEAK):
                e = max(e, tie_end[id(n)])
        tie_end[id(m)] = e
    if any(vbar):
        lo, hi = mel_range["vocals"]
        for m in mel["vocals"]:
            bi = int(np.searchsorted(bar_t, m["t"], side="right")) - 1
            if not 0 <= bi < nbar:
                continue
            nxt = bar_t[bi + 1] if bi + 1 < nbar else dur + 1
            if not (vbar[bi] or (bi + 1 < nbar and vbar[bi + 1] and m["t"] >= (bar_t[bi] + nxt) / 2)):
                continue
            pn = float(np.clip((m["pitch"] - lo) / (hi - lo), 0, 1))
            lead_notes.append({"t": m["t"], "end": m["end"], "s": m["s"], "pn": round(pn, 3), "src": "v"})
            j = snap(m["t"])
            if m["s"] > voc_s[j]:
                voc_s[j] = m["s"]; voc_pn[j] = pn; voc_end[j] = m["end"]; voc_t[j] = m["t"]
                voc_held[j] = tie_end.get(id(m), m["end"])

    # instruments: the bar's strongest melodic instrument
    ins_s = np.zeros(NS); ins_pn = np.full(NS, np.nan); ins_end = np.zeros(NS); ins_t = np.full(NS, np.nan)
    ins_src = np.full(NS, "", dtype=object); ins_poly = np.zeros(NS, int)
    for bi, lead in enumerate(leads):
        if lead is None:
            continue
        a, z = bar_t[bi], (bar_t[bi + 1] if bi + 1 < nbar else dur + 1)
        lo, hi = mel_range[lead]
        for m in mel[lead]:
            if not a <= m["t"] < z:
                continue
            pn = float(np.clip((m["pitch"] - lo) / (hi - lo), 0, 1))
            if not vbar[bi]:
                lead_notes.append({"t": m["t"], "end": m["end"], "s": m["s"], "pn": round(pn, 3),
                                   "src": MEL_CODE.get(lead, "o")})
            j = snap(m["t"])
            if m["s"] > ins_s[j]:
                ins_s[j] = m["s"]; ins_pn[j] = pn; ins_end[j] = m["end"]; ins_t[j] = m["t"]
                ins_src[j] = MEL_CODE.get(lead, "o"); ins_poly[j] = m.get("poly", 1)

    # ---------------------------------------------------------------- 2. score & select
    in_song = (st > 0.25) & (st < dur - 0.15)
    # vocal syllables: strength first, beat position only a little (the voice sets the rhythm)
    long_voc = (voc_end - st) > beat_len[sbeat] * 0.9
    v_rank = (voc_s + 0.15 * long_voc * (voc_s > 0)) * metric ** (0.35 * P["mpow"])
    v16 = VOC_16[difficulty]
    v_ok = (ssub % 2 == 0) | ((voc_s >= v16) if v16 is not None else np.zeros(NS, bool))
    v_valid = v_ok & in_song & (voc_s >= VOC_THR[difficulty])

    # the melody: the bar's lead instrument, next after the voice
    long_ins = (ins_end - st) > beat_len[sbeat] * 0.9
    i_sc = MEL_W[difficulty] * ins_s + 0.12 * long_ins * (ins_s > 0)
    m_rank = i_sc * metric ** (0.6 * P["mpow"]) * (0.7 + 0.3 * E)
    m_ok = (ssub % 2 == 0) | ((ins_s >= P["s16"]) if P["s16"] is not None else np.zeros(NS, bool))
    m_valid = m_ok & in_song & (ins_s >= P["thr"])

    # bass and drums: the groove, in whatever room the tune leaves
    drum_sc = np.maximum.reduce([kick, 0.95 * snare, P["w_hat"] * hat, crash.astype(float)])
    drum_sc = drum_sc + 0.2 * (kick + snare + P["w_hat"] * hat - drum_sc)
    long_bass = (bass_end - st) > beat_len[sbeat] * 0.9
    b_sc = 0.85 * bass_s + 0.15 * long_bass * (bass_s > 0)
    d_sc = DRUM_W[difficulty] * drum_sc
    score = np.maximum(d_sc, b_sc) + 0.2 * np.minimum(d_sc, b_sc)
    score *= metric ** P["mpow"]
    score *= 0.55 + 0.45 * E
    impact = np.zeros(NS, bool)
    for j in impact_slots:   # a section change, if something sounds there (not the silence before a song)
        if 0 <= j < NS and (kick[j] + snare[j] + hat[j] + bass_s[j] + ins_s[j] + voc_s[j] > 0 or crash[j]):
            score[j] = max(score[j], 0.9)
            impact[j] = True
    allowed = (ssub % 2 == 0)
    if P["s16"] is not None:
        allowed = allowed | (score >= P["s16"])
    f_valid = allowed & in_song & (score >= P["thr"])

    v_sel = np.zeros(NS, bool)
    m_sel = np.zeros(NS, bool)
    selected = np.zeros(NS, bool)
    bar_starts = [s for s in range(0, NS, 4) if (sbeat[s] - phase) % 4 == 0 and ssub[s] == 0]
    bounds = [0] + bar_starts + [NS]
    sp, sp_v = SPACE[difficulty], SPACE_V[difficulty]
    for a, z in zip(bounds[:-1], bounds[1:]):
        if z <= a:
            continue
        idx = np.arange(a, z)
        vc = idx[v_valid[idx]]
        fc = idx[f_valid[idx]]
        mc = idx[m_valid[idx]]
        # a bar with only the melody (an intro on the piano or guitar, before the drums and the voice
        # come in) is charted from the melody: it used to be left empty
        if vc.size == 0 and fc.size == 0 and mc.size == 0:
            continue
        bar_beats = (z - a) / 4
        e_bar = float(E[idx].mean())
        bar_sec = float(st[min(z, NS - 1)] - st[a]) or bar_beats * 0.5
        tune = np.maximum(voc_s[idx], ins_s[idx])
        mel_act = float(np.mean(tune > 0.2)) * 4  # ~share of 8th notes where the tune moves
        cap = max(1, int(P["max_nps"] * bar_sec))
        shape = bar_beats * (0.35 + 0.85 * e_bar) * (1 + MEL_BOOST[difficulty] * min(1.0, mel_act))
        target = max(1, int(round(min(P["npb"] * shape, cap))))
        # the voice's share is the tier's own: a chart made sparser to fit its band loses
        # instrument notes, never syllables
        vcap = max(cap, int(P0["max_nps"] * bar_sec))
        vtarget = max(target, int(round(min(P0["npb"] * shape, vcap))))
        taken: list[int] = []
        if vc.size:
            # 1) the vocal line, strongest syllables first, kept playable
            nv = min(vcap, max(1, int(round(vc.size * VOC_KEEP[difficulty]))),
                     max(1, int(round(vtarget * VOC_MAX[difficulty]))))
            for j in vc[np.argsort(-v_rank[vc], kind="stable")]:
                if len(taken) >= nv:
                    break
                if all(abs(int(j) - k) >= sp for k in taken):
                    taken.append(int(j))
            v_sel[taken] = True
            # the voice leads: only a little around it, more when the voice holds a long note
            total = min(cap, max(int(round(FLOOR[difficulty] * target)),
                                 len(taken) + int(round(FILL[difficulty] * target))))
        else:
            total = target
        def fits(j):
            return not v_sel[j] and all(abs(j - k) >= (sp_v if v_sel[k] else sp) for k in taken)

        # 2) a section change is always played (it becomes a crash chord)
        for j in idx[impact[idx] & f_valid[idx]]:
            if fits(int(j)):
                taken.append(int(j))
        # 3) the melody instrument (guitar / piano / synth), strongest notes first
        for j in mc[np.argsort(-m_rank[mc], kind="stable")]:
            if len(taken) >= total:
                break
            j = int(j)
            if fits(j):
                taken.append(j)
                m_sel[j] = True
        # 4) bass and drums: a little where the tune fills the bar, all the room where it thins out
        tune_n = int(v_sel[idx].sum() + m_sel[idx].sum())
        frac = float(np.clip(R_SLOPE * (1.0 - tune_n / max(1, total)), R_MIN[difficulty], 1.0))
        r_room = int(round(max(0, total - len(taken)) * frac))
        r_goal = len(taken) + r_room
        for j in fc[np.argsort(-score[fc], kind="stable")]:
            if len(taken) >= r_goal:
                break
            j = int(j)
            if not m_sel[j] and fits(j) and j not in taken:
                taken.append(j)
        selected[taken] = True

    sel = np.nonzero(selected)[0]

    # ---------------------------------------------------------------- 3. events, LN, chords
    def sung_at(t: float) -> bool:
        bi = int(np.searchsorted(bar_t, t, side="right")) - 1
        return 0 <= bi < nbar and bool(vbar[bi])

    events = []
    for j in sel:
        t = float(st[j])
        bpn = None if np.isnan(bass_p[j]) else float(np.clip((bass_p[j] - pmin) / (pmax - pmin), 0, 1))
        if v_sel[j]:
            src, pn = "v", float(voc_pn[j])
            if abs(voc_t[j] - t) > snap_v:
                t = float(voc_t[j])  # sung off the grid (syncopation, rubato): follow the singer
        else:
            srcs = {"k": kick[j] * DRUM_W[difficulty], "s": snare[j] * 0.95 * DRUM_W[difficulty],
                    "h": hat[j] * P["w_hat"] * DRUM_W[difficulty], "b": b_sc[j]}
            src = "m" if m_sel[j] else max(srcs, key=srcs.get)
            if src == "m":
                src = ins_src[j] or "o"
                pn = None if np.isnan(ins_pn[j]) else float(ins_pn[j])
                when = ins_t[j]
            else:
                pn = bpn if src == "b" else None
                when = exact[j]
            if not np.isnan(when) and abs(when - t) > snap_i:
                t = float(when)  # grid disagrees with the audio here: trust the audio
        ev = {"slot": int(j), "t": t, "src": src, "size": 1, "end": None, "pn": pn, "kind": "",
              "E": float(E[j])}
        # long-note candidates: a held sung note, a sustained bass note, a held instrument note.
        # Which of them become long notes is decided below, over the whole song.
        bl = float(beat_len[sbeat[j]])
        hold_end, hold_w = None, 0.0
        if src == "v":
            hold_end, hold_w = max(voc_end[j], voc_held[j]), 0.5 + float(voc_s[j])
            if not np.isnan(voc_pn[j]) and voc_pn[j] >= HIGH_PN and hold_end - st[j] >= max(HIGH_SEC, 0.75 * bl):
                hold_w += 1.0   # the held high note of a line
        # where someone sings, only the voice is held; bass and instruments hold where nobody does
        elif src == "b" and bass_s[j] > 0.2 and not sung_at(t):
            hold_end, hold_w = bass_end[j], 0.8 * (0.5 + float(bass_s[j]))
        elif src in MELODIC_SRC and not sung_at(t):
            hold_end, hold_w = ins_end[j], 0.7 * (0.5 + float(ins_s[j]))
        if holds and hold_end is not None and hold_end - st[j] >= LNP["beats"] * bl:
            ej = snap(hold_end)
            if ej - j >= 2:
                ev["hold"] = (float(st[ej]), hold_w * (st[ej] - st[j]) / bl, (st[ej] - st[j]) / bl)
        # chords
        size = 1
        # crash chords only where the song really hits: a section change, or a crash on beat 1
        # (rock songs flag ride / cymbal wash as "crash" on a third of all hits)
        if j in impact_slots or (crash[j] and metric[j] == METRIC["bar"]):
            size, ev["kind"] = 2, "impact"
            if P["chord"] >= 3 and E[j] > 0.65:
                size = 3
        elif src in ("k", "s", "h") and kick[j] > 0.55 and snare[j] > 0.55 and difficulty != "easy" \
                and (metric[j] >= METRIC["beat"] or difficulty == "extreme" or (difficulty == "hard" and metric[j] >= METRIC["8th"])):
            size, ev["kind"] = 2, "ks"
        elif difficulty in ("hard", "extreme") and metric[j] == 1.0 and kick[j] > 0.5 \
                and (bass_s[j] > 0.4 or src == "v") and rng.random() < (0.35 if difficulty == "hard" else 0.6):
            size = 2  # a downbeat where the band hits with the voice
        elif difficulty in ("normal", "hard", "extreme") and src in ("g", "p", "o") and ins_poly[j] >= 2 \
                and ins_s[j] > 0.55 and metric[j] >= METRIC["beat"] \
                and rng.random() < {"normal": 0.25, "hard": 0.45, "extreme": 0.6}[difficulty]:
            size = 3 if (difficulty == "extreme" and ins_poly[j] >= 3 and E[j] > 0.6) else 2  # strummed / played chord
        # a slow song has too few 16ths to make its Extreme hard enough: there the band's hits
        # (a kick or snare with the bass, or the voice on the beat) become chords as well
        if size == 1 and dens > 1.0 and difficulty in ("hard", "extreme") and metric[j] >= METRIC["8th"] \
                and max(kick[j], snare[j]) > 0.4 and (bass_s[j] > 0.3 or src == "v" or kick[j] + snare[j] > 1.0) \
                and rng.random() < min(0.85, 0.6 * (dens - 1.0)):
            size = 3 if (P["chord"] >= 3 and E[j] > 0.7 and metric[j] == METRIC["bar"]) else 2
        if difficulty == "easy" and ev["kind"] != "impact":
            size = 1
        ev["size"] = min(size, P["chord"])
        events.append(ev)

    # long notes: the longest, strongest holds first, up to the tier's share of the notes and never
    # more than `at_once` held together. A voice held a beat or more is held whatever the share: the
    # long note lasts as long as the singer holds, and the pieces sung inside it are part of it.
    # A section-change hit stays a hit.
    cands = sorted((e for e in events if "hold" in e and e["kind"] != "impact"),
                   key=lambda e: -e["hold"][1])
    room = int(round(LNP["share"] * sum(e["size"] for e in events)))
    spans: list = []
    at_once = max(1, min(LNP["at_once"], K // 3))   # 4 and 5 keys: one hold at a time
    for e in cands:
        if e.get("gone"):
            continue
        a, z = e["t"], e["hold"][0]
        if len(spans) >= room and not (e["src"] == "v" and e["hold"][2] >= 1.0):
            continue
        inside = [sp for sp in spans if sp[2]["src"] == "v" and e["src"] == "v" and a < sp[2]["t"] < z - 1e-6]
        if sum(1 for sp in spans if sp[0] < z and a < sp[1] and sp not in inside) >= at_once:
            continue
        for sp in inside:   # a piece of this held voice was picked first: the whole hold replaces it
            spans.remove(sp)
            sp[2]["end"] = None
        # a long note gets the start of a lane to itself: no chord on its head
        e["end"], e["size"] = z, 1
        spans.append((a - 0.1, z + 0.1, e))   # a little room: chords are merged a hair earlier later on
        if e["src"] == "v":
            for o in events:
                if o is not e and o["src"] == "v" and o["end"] is None and a < o["t"] < z - 1e-6:
                    o["gone"] = True
    events = [e for e in events if not e.get("gone")]

    # ---------------------------------------------------------------- 4. lanes
    L, C, R = hands(K)
    free_at = [-1e9] * K
    ln_until = [-1e9] * K
    last_lane = None
    gptr = {"L": 0, "C": 0, "R": 0}
    out_notes = []
    callouts = []
    memo: dict = {}
    memo_uses: dict = {}
    prev_family = None
    fam_count: dict = {}

    def gap_for(j):
        return P["gap"] * float(slot_len[min(j, NS - 1)]) - 0.004

    def avail(l, t):
        return free_at[l] <= t + 1e-6 and ln_until[l] <= t + 1e-6

    def place(lanes, ev):
        """Commit lanes (fixing collisions); returns the lanes actually used."""
        nonlocal last_lane
        t = ev["t"]
        used = []
        for want in lanes:
            lane = want
            if lane in used or not avail(lane, t):
                h = hand_of(K, want)
                opts = [l for l in range(K) if l not in used and avail(l, t)]
                if not opts:
                    continue
                opts.sort(key=lambda l: (hand_of(K, l) != h, abs(l - want)))
                lane = opts[0]
            used.append(lane)
        for n, lane in enumerate(used):
            if ev["end"] is not None:
                ln_until[lane] = ev["end"] + gap_for(ev["slot"])
                free_at[lane] = ev["end"] + gap_for(ev["slot"])
            else:
                free_at[lane] = t + gap_for(ev["slot"])
            src = ev["src"]
            if ev["kind"] == "ks":
                src = "k" if hand_of(K, lane) == "L" else "s"
            elif ev["kind"] == "impact" and (n > 0 or src not in MELODIC_SRC):
                src = "c"  # the extra lanes of a crash chord; a sung / played note keeps its colour
            out_notes.append({"t": round(t, 4), "l": lane,
                              "e": None if ev["end"] is None else round(ev["end"], 4), "k": src,
                              "f": ev.get("fam") or ("chord" if len(used) > 1 else None)})
        if used:
            last_lane = used[-1]
        return used

    def free_hand_chord(lanes, t):
        """a chord while a hand holds a long note goes to the free fingers (the thumb first, then the
        outer fingers of the free hand)"""
        busy = {hand_of(K, l) for l in range(K) if ln_until[l] > t} - {"C"}
        if not busy:
            return lanes
        free = [l for l in range(K) if hand_of(K, l) not in busy and avail(l, t)]
        if len(free) < len(lanes):
            return lanes
        thumb = [l for l in free if hand_of(K, l) == "C"]
        fingers = [l for l in free if hand_of(K, l) != "C"]
        order = thumb + ([fingers[0], fingers[-1]] if len(fingers) > 1 else fingers) + fingers[1:-1]
        return sorted(order[:len(lanes)])

    def group_lane(side):
        grp = {"L": L, "C": C, "R": R}[side] or (L + C + R)
        lane = grp[gptr[side] % len(grp)]
        if lane == last_lane and len(grp) > 1:
            gptr[side] += 1
            lane = grp[gptr[side] % len(grp)]
        gptr[side] += 1
        return lane

    def role_lane(ev):
        src = ev["src"]
        if (src == "b" or src in MELODIC_SRC) and ev["pn"] is not None:
            lane = int(round(ev["pn"] * (K - 1)))  # higher note -> further right
            if lane == last_lane:
                lane = lane + (1 if lane < K / 2 else -1)
            return max(0, min(K - 1, lane))
        if src == "k":
            return group_lane("L")
        if src == "s":
            backbeat = (sbeat[ev["slot"]] - phase) % 2 == 1
            if C and backbeat and rng.random() < 0.55:
                return C[0]
            return group_lane("R")
        side = "R" if last_lane is not None and hand_of(K, last_lane) == "L" else "L"
        return group_lane(side)

    def add_callout(t, fam, arrow=""):
        ko, en = NAMES[fam]
        if callouts:
            last = callouts[-1]
            if t - last["t"] < 2.0 or (last["id"] == fam and t - last["t"] < 6.0):
                return
        callouts.append({"t": round(t, 3), "id": fam, "ko": ko, "en": en + arrow})

    def pick_family(run, one_hand=False):
        n = len(run)
        srcs = [e["src"] for e in run]
        ps = [e["pn"] for e in run if e["pn"] is not None]
        direction = 0
        if len(ps) >= 3:
            slope = np.polyfit(np.arange(len(ps)), ps, 1)[0]
            direction = 1 if slope > 0.03 else (-1 if slope < -0.03 else 0)
        mel_share = sum(1 for x in srcs if x in MELODIC_SRC) / n
        alt = sum(1 for a, b in zip(srcs, srcs[1:]) if {a, b} == {"k", "s"}) / max(1, n - 1)
        hats = srcs.count("h") / n
        spacing = run[1]["t"] - run[0]["t"]
        w = {"stairs": 2.0, "roll": 1.4, "spread": 1.0, "gather": 1.0, "cross": 1.0, "trill": 1.0}
        if P["adj"]:
            w["zigzag"] = 1.0
        if P["jack"] and spacing >= 0.17 and difficulty != "easy":
            w["jack"] = 0.5
        if P["jt"] and np.mean([e["E"] for e in run]) > 0.6 and spacing >= 0.12:
            w["jumptrill"] = 0.8
        if direction:
            w["stairs"] += 3.0
            w["roll"] += 1.0
            w["spread" if direction > 0 else "gather"] += 1.5
        if alt >= 0.5:
            w["cross"] += 3.0
            w["trill"] += 1.5
        if hats >= 0.6:
            w["trill"] += 2.5
            w["zigzag"] = w.get("zigzag", 0) + 1.0
        if mel_share >= 0.6 and len(ps) >= 0.6 * n and np.ptp(ps) > 0.15:
            w["melody"] = 4.0 + 3.0 * mel_share  # the notes follow the tune itself
        if prev_family in w and prev_family != "melody":
            w[prev_family] *= 0.3
        if one_hand:   # the other hand holds a long note: what one hand plays easily, rolls and trills
            w = {"roll": 2.0 + (1.0 if direction else 0.0), "trill": 1.5 + (1.5 if hats >= 0.6 else 0.0)}
        fams = list(w)
        fam = rng.choices(fams, weights=[w[f] for f in fams])[0]
        return fam, direction, srcs

    # find runs: consecutive single taps with equal slot spacing (16th/8th/quarter) ->
    # "tight" runs; or loosely spaced single taps (gaps <= 1 beat) -> "phrases"
    i = 0
    N = len(events)
    while i < N:
        ev = events[i]
        run = [ev]
        if ev["size"] == 1 and ev["end"] is None:
            d = None
            k = i + 1
            while k < N:
                e2 = events[k]
                if e2["size"] != 1 or e2["end"] is not None:
                    break
                dd = e2["slot"] - run[-1]["slot"]
                if dd not in (1, 2, 4) or (d is not None and dd != d):
                    break
                d = dd
                run.append(e2)
                k += 1
                if len(run) >= 16:
                    break
            if len(run) < P["run_min"]:
                phrase = [ev]
                k = i + 1
                while k < N and len(phrase) < 12:
                    e2 = events[k]
                    if e2["size"] != 1 or e2["end"] is not None or e2["slot"] - phrase[-1]["slot"] > 4:
                        break
                    phrase.append(e2)
                    k += 1
                if len(phrase) >= 6 and rng.random() < 0.55:
                    run = phrase
        if len(run) >= P["run_min"]:
            t0, t1 = run[0]["t"], run[-1]["t"]
            blocked = [l for l in range(K) if ln_until[l] > t0]
            one_hand = False
            if blocked and min(ln_until[l] for l in blocked) >= t1:
                # a hand holding a long note through the whole run plays nothing else in it; the run goes
                # to the other fingers (4K: the other hand's two keys, a trill or a roll)
                busy = {hand_of(K, l) for l in blocked} - {"C"}
                rest = [l for l in range(K) if hand_of(K, l) not in busy]
                if len(rest) >= (3 if K >= 6 else 2):
                    blocked = [l for l in range(K) if l not in rest]
                    one_hand = True
            virt = [l for l in range(K) if l not in blocked] or list(range(K))
            Kv = len(virt)
            sig = (tuple(e["slot"] - run[0]["slot"] for e in run), (sbeat[run[0]["slot"]] - phase) % 4,
                   ssub[run[0]["slot"]], tuple(e["src"] for e in run), Kv)
            if sig in memo:
                fam, seqv = memo[sig]
                memo_uses[sig] += 1
                if memo_uses[sig] % 2 == 0 and fam not in ("cross",):
                    seqv = mirror(seqv, Kv)
            else:
                fam, direction, srcs = pick_family(run, one_hand)
                prev_v = virt.index(last_lane) if last_lane in virt else None
                ctx = Ctx(K=Kv, n=len(run), rng=rng, direction=direction, prev=prev_v,
                          srcs=srcs, allow_adjacent=P["adj"], pitches=[e["pn"] for e in run])
                seqv = FAMILIES[fam](ctx)
                memo[sig] = (fam, seqv)
                memo_uses[sig] = 1
            arrow = ""
            if fam in ("stairs", "roll", "zigzag") and len(seqv) >= 2:
                arrow = " ↗" if seqv[1][0] > seqv[0][0] else " ↘"
            if fam == "jumptrill":
                for e in run:
                    e["kind"] = "jt"
            if len(run) >= (4 if difficulty == "easy" else 6):
                add_callout(t0, fam, arrow)
            fam_count[fam] = fam_count.get(fam, 0) + 1
            prev_family = fam
            for e, lv in zip(run, seqv):
                e["fam"] = fam
                place([virt[x % Kv] for x in lv], e)
            i += len(run)
            continue

        # single event / chord / long note
        if ev["size"] > 1:
            lanes = chord_shape(K, ev["size"], rng, ev["kind"])
            lanes = free_hand_chord(lanes, ev["t"])
            place(lanes, ev)
        else:
            lanes = place([role_lane(ev)], ev)
            if ev["end"] is not None and lanes:
                inside = sum(1 for e in events[i + 1:i + 24] if ev["t"] < e["t"] < ev["end"])
                if inside >= 3:
                    add_callout(ev["t"], "hold")
                    fam_count["hold"] = fam_count.get("hold", 0) + 1
        i += 1

    # no flams: notes a hair apart in different lanes read as a broken staircase
    out_notes = _tidy(out_notes, beats, P["chord"])
    out_notes = _ergo(out_notes, K, difficulty)
    out_notes = _free_hold_hand(out_notes, K, difficulty)
    out_notes = _cap_chords(out_notes, K, P["chord"])
    out_notes = clear_holds(out_notes, K, difficulty)
    for nt in out_notes:
        nt.pop("f", None)

    # chord streams callout
    from collections import Counter
    tc = Counter(n["t"] for n in out_notes)
    chord_ts = sorted(t for t, c in tc.items() if c > 1)
    for a in range(len(chord_ts) - 3):
        if chord_ts[a + 3] - chord_ts[a] < 3.0 and all(abs(c["t"] - chord_ts[a]) > 2.0 for c in callouts):
            ko, en = NAMES["chord"]
            callouts.append({"t": round(chord_ts[a], 3), "id": "chord", "ko": ko, "en": en})
            fam_count["chord"] = fam_count.get("chord", 0) + 1
    callouts.sort(key=lambda c: c["t"])
    out_notes.sort(key=lambda n: (n["t"], n["l"]))

    # ---------------------------------------------------------------- 5. stats
    groups = {"k": "drums", "s": "drums", "h": "drums", "c": "drums", "b": "bass", "v": "vocals"}
    src_counts = {"vocals": 0, "melody": 0, "bass": 0, "drums": 0}
    for nt in out_notes:
        src_counts[groups.get(nt["k"], "melody")] += 1
    lead_names = sorted({ld for ld in shown_leads if ld}, key=lambda x: -sum(1 for y in shown_leads if y == x))
    lead_notes.sort(key=lambda m: m["t"])
    level_f, nps_avg, nps_peak = _level_f(out_notes, dur)
    level = int(max(1, min(15, round(level_f))))
    bars = [round(float(beats[b]), 4) for b in range(phase, nb, 4) if 0 <= beats[b] <= dur]
    tap = sum(1 for n in out_notes if n["e"] is None)
    ln = len(out_notes) - tap
    return {
        "meta": {
            "keys": K, "difficulty": difficulty, "level": level, "level_f": round(level_f, 2),
            "notes": len(out_notes), "taps": tap, "longs": ln,
            "judgements": tap + 2 * ln,
            "nps_avg": round(nps_avg, 2), "nps_peak": round(nps_peak, 2),
            "bpm": an["bpm"], "duration": dur, "patterns": fam_count,
            "sources": src_counts, "leads": lead_names,
        },
        "notes": out_notes,
        "bars": bars,
        "beats": [round(float(b), 4) for b in beats if 0 <= b <= dur],
        "energy": [round(float(e), 3) for e, b in zip(energy, beats) if 0 <= b <= dur],
        "callouts": callouts,
        "fx": {
            "drums": an["drums"],
            "bass": an["bass"],
            "impacts": an.get("impacts", []),
            "pitch_range": [round(float(pmin), 2), round(float(pmax), 2)],
            "melody": lead_notes,
            "leads": [{"t": round(float(max(0.0, bar_t[i])), 3), "stem": ld} for i, ld in enumerate(shown_leads)
                      if i == 0 or ld != shown_leads[i - 1]],
        },
    }


def _soeasy(an: dict, K: int, seed: str, vocals: bool, holds: bool) -> dict:
    """So Easy, for someone's very first song: only the bass's root notes, as taps. One at the start
    of every bar the bass plays in, and one mid-bar where the chord changes. The root of each half bar
    is the pitch class the bass dwells on most there, and the same root always lands in the same lane,
    so the chart follows the song's chords. (The rest of the chart, beats, bars and effects, is Easy's.)"""
    base = generate(an, K, "easy", seed=seed, vocals=vocals, holds=holds)
    beats = np.asarray(an["beats"], dtype=float)
    phase, dur, nb = int(an["downbeat_phase"]), float(an["duration"]), len(an["beats"])
    bass = sorted((b for b in an["bass"] if b.get("pitch") is not None and b["s"] >= 0.12), key=lambda b: b["t"])
    bt = np.array([b["t"] for b in bass]) if bass else np.zeros(0)

    def root_of(a: float, z: float):
        """the half bar's root: pitch class weighted by strength (an onset on the beat counts double)"""
        i, j = int(np.searchsorted(bt, a - 0.06)), int(np.searchsorted(bt, z - 0.06))
        if i >= j:
            return None, None
        w = np.zeros(12)
        for b in bass[i:j]:
            w[int(round(b["pitch"])) % 12] += b["s"] * (2.0 if abs(b["t"] - a) < 0.06 else 1.0)
        first = bass[i]["t"] if abs(bass[i]["t"] - a) < 0.06 else None
        return int(np.argmax(w)), first

    notes, prev = [], None
    for b in range(phase, nb - 1, 2):            # beats 1 and 3 of each bar
        a = float(beats[b]); z = float(beats[min(b + 2, nb - 1)])
        if a < 0.3 or a > dur - 0.3:
            continue
        pc, onset = root_of(a, z)
        bar_start = (b - phase) % 4 == 0
        if pc is None:
            prev = None
            continue
        if not bar_start and pc == prev:
            continue                              # same chord through the bar: one note is enough
        t = onset if onset is not None and abs(onset - a) <= 0.04 else a
        notes.append({"t": round(t, 4), "l": pc * K // 12, "e": None, "k": "b"})
        prev = pc
    # a song with hardly any bass (acoustic, a cappella): the downbeats of Easy's own notes instead
    if len(notes) < 12:
        downs = {round(float(beats[b]), 2) for b in range(phase, nb, 4)}
        seen, notes = set(), []
        for n in base["notes"]:
            key = round(n["t"], 2)
            if key in downs and key not in seen:
                seen.add(key)
                notes.append({"t": n["t"], "l": n["l"], "e": None, "k": n["k"]})
    else:
        # a bar the bass sits out (an intro on the piano, a break): one note of Easy's, which follows
        # the melody there, so the chart doesn't stop
        have = np.array(sorted(n["t"] for n in notes))
        et = sorted(base["notes"], key=lambda n: n["t"])
        ets = np.array([n["t"] for n in et]) if et else np.zeros(0)
        for b in range(phase, nb, 4):
            a = float(beats[b]); z = float(beats[b + 4]) if b + 4 < nb else dur
            if a > dur - 0.3:
                break
            lo_, hi_ = a - 0.05, z - 0.05
            if have.size and np.any((have >= lo_) & (have < hi_)):
                continue
            i = int(np.searchsorted(ets, lo_))
            if i < len(et) and et[i]["t"] < hi_:
                n = et[i]
                if have.size and np.min(np.abs(have - n["t"])) < 0.3:
                    continue   # too close to a bass note of the next bar
                notes.append({"t": n["t"], "l": n["l"], "e": None, "k": n["k"]})
        notes.sort(key=lambda n: n["t"])
    level, nps_avg, nps_peak = _level(notes, dur)
    meta = dict(base["meta"], difficulty="soeasy", level=level, notes=len(notes), taps=len(notes), longs=0,
                judgements=len(notes), nps_avg=round(nps_avg, 2), nps_peak=round(nps_peak, 2), patterns={},
                sources={"vocals": 0, "melody": 0, "bass": sum(1 for n in notes if n["k"] == "b"),
                         "drums": sum(1 for n in notes if n["k"] in ("k", "s", "h", "c"))})
    return dict(base, meta=meta, notes=notes, callouts=[])


# ---------------------------------------------------------------- hands (6K / 7K)
# Played on a keyboard, one finger per lane (SDF JKL, 7K with the thumb on the middle lane). The loose
# notes (single notes and the melody) move to a lane the fingers take easily; the shaped patterns
# (stairs, trills, rolls, jacks...), chords and long notes stay as they are.
ERGO_FREE = (None, "melody", "cross")
ERGO_FAST = 0.2                                                         # s: notes this close are played in one motion
ERGO_JACK = {"easy": 0.45, "normal": 0.32, "hard": 0.22, "extreme": 0.16}  # the same finger again sooner: too fast
ERGO_W = dict(jack=10.0, hold=4.0, same_hand=1.2, twist=3.0, run=3.0, chord_hand=2.0, thumb=1.5)


def _ergo(notes: list, K: int, difficulty: str) -> list:
    """Move each loose single note to the lane that is easiest after what came before it:
    - not the finger that just played (a jack faster than the tier allows), nor one about to;
    - not the other fingers of a hand holding a long note;
    - fast notes alternate hands: no hand plays more than three fast notes alone, and inside a hand
      the fingers roll one way (S D F) rather than turning back (S F D);
    - the 7K thumb (middle lane) does not take two fast notes in a row.
    A note keeps its lane when that is fine; otherwise it goes to the cheapest lane, the same finger of
    the other hand first, so the shape of the line stays."""
    from rhythm.patterns import hand_of
    hand = [hand_of(K, l) for l in range(K)]
    half = K // 2
    mid = half if K % 2 else None
    jack_t = ERGO_JACK.get(difficulty, 0.2)
    notes = sorted(notes, key=lambda n: (n["t"], n["l"]))
    times = sorted({n["t"] for n in notes})
    at: dict = {}
    for n in notes:
        at.setdefault(n["t"], []).append(n)
    # the fixed notes ahead, per lane, to keep a moved note from making a jack with them
    fixed_next: dict = {}
    for n in notes:
        if not (len(at[n["t"]]) == 1 and n["e"] is None and n.get("f") in ERGO_FREE):
            fixed_next.setdefault(n["l"], []).append(n["t"])
    free_at = [-1e9] * K       # when each finger is free again (after a tap, or a long note's end)
    held: list = []            # (end, lane) of long notes being held
    prev: list = []            # recent single taps [(t, lane)] of the current fast stretch
    last_t, last_lanes = None, []

    def mirror(o):
        if mid is not None and o == mid:
            return None
        return o + half + (1 if mid is not None else 0) if o < half else o - half - (1 if mid is not None else 0)

    for t in times:
        grp = at[t]
        held = [h for h in held if h[0] > t + 1e-6]
        n = grp[0]
        movable = len(grp) == 1 and n["e"] is None and n.get("f") in ERGO_FREE
        if movable:
            fast = [(pt, pl) for pt, pl in prev if t - pt < ERGO_FAST * 3]
            close = last_t is not None and t - last_t < ERGO_FAST
            k = times.index(t) + 1
            nxt = [x["l"] for x in at[times[k]]] if k < len(times) and times[k] - t < ERGO_FAST and len(at[times[k]]) > 1 else []

            def cost(l):
                c = 0.0
                if free_at[l] > t - jack_t + 1e-6 or any(h[1] == l for h in held):
                    c += ERGO_W["jack"]
                ahead = fixed_next.get(l, [])
                if any(t < x < t + jack_t for x in ahead):
                    c += ERGO_W["jack"]
                if hand[l] != "C" and any(hand[h[1]] == hand[l] and h[1] != l for h in held):
                    c += ERGO_W["hold"]
                if nxt and hand[l] != "C" and sum(1 for q in nxt if hand[q] == hand[l]) >= 2:
                    c += ERGO_W["chord_hand"]
                if close:
                    if len(last_lanes) == 1:
                        pl = last_lanes[0]
                        if hand[pl] == hand[l]:
                            c += ERGO_W["same_hand"] if hand[l] != "C" else ERGO_W["thumb"]
                            # the stretch this hand has played alone, ending with the last note
                            run = []
                            for pt, q in reversed(fast):
                                if hand[q] != hand[l]:
                                    break
                                run.append(q)
                            run.reverse()
                            if len(run) >= 3:
                                c += ERGO_W["run"]
                            if len(run) >= 2:
                                a, b = run[-2], run[-1]
                                if (b - a) * (l - b) < 0 and a != l:
                                    c += ERGO_W["twist"]
                    elif sum(1 for q in last_lanes if hand[q] == hand[l]) >= 2 and hand[l] != "C":
                        c += ERGO_W["chord_hand"]
                return c

            o = n["l"]
            base = cost(o)
            if base >= 1.0:
                m = mirror(o)

                def moved(l):
                    if l == o:
                        return 0.0
                    if l == m:
                        return 0.5
                    if hand[l] == hand[o]:
                        return 0.6 * abs(l - o)
                    return 1.0 + 0.3 * abs((l - (half + (1 if mid is not None else 0)) if l >= half else l)
                                           - (o - (half + (1 if mid is not None else 0)) if o >= half else o))

                best = min(range(K), key=lambda l: (cost(l) + moved(l), abs(l - o)))
                if cost(best) + moved(best) < base:
                    n["l"] = best
        if len(grp) > 1 and all(x["e"] is None and x.get("f") == "chord" for x in grp):
            def ccost(ls):
                c = 0.0
                for l in ls:
                    if free_at[l] > t - jack_t + 1e-6 or any(h[1] == l for h in held):
                        c += ERGO_W["jack"]
                    if hand[l] != "C" and any(hand[h[1]] == hand[l] and h[1] != l for h in held):
                        c += ERGO_W["hold"]
                if last_t is not None and t - last_t < ERGO_FAST:
                    for hd in ("L", "R"):
                        if sum(1 for l in ls if hand[l] == hd) >= 2 and any(hand[q] == hd for q in last_lanes):
                            c += ERGO_W["chord_hand"]
                return c
            mine = [x["l"] for x in grp]
            flip = [K - 1 - l for l in mine]
            if ccost(flip) + 0.5 < ccost(mine):
                for x, l in zip(grp, flip):
                    x["l"] = l
        lanes = [x["l"] for x in grp]
        for x in grp:
            if x["e"] is not None:
                free_at[x["l"]] = x["e"]
                held.append((x["e"], x["l"]))
            else:
                free_at[x["l"]] = t
        if len(grp) == 1 and grp[0]["e"] is None:
            if last_t is not None and t - last_t < ERGO_FAST:
                prev.append((t, grp[0]["l"]))
            else:
                prev = [(t, grp[0]["l"])]
        else:
            prev = []
        last_t, last_lanes = t, lanes
    notes.sort(key=lambda n: (n["t"], n["l"]))
    return notes


def _cap_chords(notes: list, K: int, cap: int) -> list:
    """No more notes at one time than the tier's chord size (4K: two). Long notes stay first, then one
    note per hand."""
    from rhythm.patterns import hand_of
    at: dict = {}
    for n in notes:
        at.setdefault(n["t"], []).append(n)
    out = []
    for t in sorted(at):
        grp = at[t]
        if len(grp) > cap:
            grp = sorted(grp, key=lambda n: n["e"] is None)
            keep, hands_used = [], set()
            for n in grp:   # long notes, then a note for each hand not yet used
                if n["e"] is not None or hand_of(K, n["l"]) not in hands_used:
                    keep.append(n)
                    hands_used.add(hand_of(K, n["l"]))
            for n in grp:
                if n not in keep:
                    keep.append(n)
            grp = keep[:cap]
        out.extend(grp)
    out.sort(key=lambda n: (n["t"], n["l"]))
    return out


def _free_hold_hand(notes: list, K: int, difficulty: str) -> list:
    """The hand holding a long note taps nothing else until it lets go (4K: holding F, no taps on D).
    A tap that would need it moves to a free finger of the other hand (or the 5K / 7K thumb) where that
    makes no jack. When there is none, it becomes a long note too and the hand holds both (D and F),
    letting go of them together (or of it before the next note on its lane). Only when even that is too
    short does the first long note end just before the tap."""
    import bisect
    from rhythm.patterns import hand_of
    hand = [hand_of(K, l) for l in range(K)]
    half = K // 2
    mid = half if K % 2 else None
    jack_t = ERGO_JACK.get(difficulty, 0.2)
    gap, min_len = 0.1, 0.22          # s: let go this long before the note; a shorter long note is a tap
    notes = sorted(notes, key=lambda n: (n["t"], n["l"]))
    lane_t: dict = {l: [] for l in range(K)}      # per lane, sorted start times
    for n in notes:
        lane_t[n["l"]].append(n["t"])

    def busy_lane(l, t, me):
        """a note on lane l near t (a jack), or a long note on l over t"""
        ts = lane_t[l]
        i = bisect.bisect_left(ts, t - jack_t)
        if i < len(ts) and ts[i] < t + jack_t:
            return True
        return any(x is not me and x["l"] == l and x["e"] is not None and x["t"] <= t <= x["e"] + gap for x in holds)

    def mirror(o):
        if mid is not None and o == mid:
            return o
        return o + half + (1 if mid is not None else 0) if o < half else o - half - (1 if mid is not None else 0)

    holds = [n for n in notes if n["e"] is not None]
    for n in notes:
        t = n["t"]
        if n["e"] is not None:   # a long note beside a long note: the hand holds both
            continue
        for h in holds:
            if h is n or h["e"] is None or not (h["t"] < t - 1e-6 and t < h["e"] - 1e-6):
                continue
            if h["l"] == n["l"] or hand[h["l"]] == "C" or hand[n["l"]] != hand[h["l"]]:
                continue
            # the hands busy at t: every long note still held then
            busy = {hand[x["l"]] for x in holds if x is not n and x["e"] is not None and x["t"] < t - 1e-6 and t < x["e"] - 1e-6} - {"C"}
            moved = False
            if n["e"] is None:
                m = mirror(n["l"])
                cands = sorted((l for l in range(K) if hand[l] not in busy and l != n["l"]),
                               key=lambda l: (l != m, abs(l - m)))
                for l in cands:
                    if not busy_lane(l, t, n):
                        ts = lane_t[n["l"]]
                        ts.pop(bisect.bisect_left(ts, t))
                        bisect.insort(lane_t[l], t)
                        n["l"] = l
                        moved = True
                        break
            if not moved:   # hold both: the tap becomes a long note let go with the other one
                ts = lane_t[n["l"]]
                i = bisect.bisect_right(ts, t + 1e-6)
                end = h["e"] if i >= len(ts) else min(h["e"], ts[i] - gap)
                if end - t >= min_len:
                    n["e"] = round(end, 4)
                    holds.append(n)
                    moved = True
            if not moved:   # let go of the long note before this one
                end = t - gap
                h["e"] = round(end, 4) if end - h["t"] >= min_len else None
            break
    notes = [n for n in notes]
    notes.sort(key=lambda n: (n["t"], n["l"]))
    # two notes landed on one lane at one time (a moved note onto a chord): keep one
    out, seen = [], set()
    for n in notes:
        k = (n["t"], n["l"])
        if k not in seen:
            seen.add(k)
            out.append(n)
    return out


def clear_holds(notes: list, K: int, difficulty: str) -> list:
    """The last word on long notes, after every other pass: while a long note is held, nothing else
    comes on its lane (nor in the moment after it is let go), and the fingers of the hand holding it
    play nothing (the other hand, and the 5K / 7K thumb, still do). A note in the way moves to a free
    lane of a free hand where it makes no jack; a note beside the long note on the same hand is held
    with it when there is room; otherwise the long note is let go before it (or becomes a tap)."""
    import bisect
    from rhythm.patterns import hand_of
    hand = [hand_of(K, l) for l in range(K)]
    half = K // 2
    mid = half if K % 2 else None
    jack_t = ERGO_JACK.get(difficulty, 0.2)
    gap, min_len, eps = 0.1, 0.22, 1e-3
    notes = sorted(notes, key=lambda n: (n["t"], n["l"]))
    lane_t: dict = {l: [] for l in range(K)}
    for n in notes:
        lane_t[n["l"]].append(n["t"])

    def mirror_of(o):
        if mid is not None and o == mid:
            return o
        return o + half + (1 if mid is not None else 0) if o < half else o - half - (1 if mid is not None else 0)

    holds = [n for n in notes if n["e"] is not None]

    def held(t, me=None):
        """the long notes being held at t (or let go only just before it)"""
        return [h for h in holds if h is not me and h["e"] is not None and h["t"] < t - eps and t < h["e"] + gap - eps]

    def lane_free(l, t, me):
        ts = lane_t[l]
        i = bisect.bisect_left(ts, t - jack_t)
        if i < len(ts) and ts[i] < t + jack_t:
            return False
        return not any(h["l"] == l for h in held(t, me))

    def clash(h, n):
        if h["l"] == n["l"]:
            return True
        if n["e"] is not None:   # a long note beside a long note: the hand holds both
            return False
        return hand[h["l"]] != "C" and hand[h["l"]] == hand[n["l"]] and n["t"] < h["e"] - eps

    def one_pass(both: bool) -> bool:
        changed = False
        for n in notes:
            for _ in range(4):   # a long note let go early can leave another one in the way
                t = n["t"]
                hs = [h for h in held(t, n) if clash(h, n)]
                if not hs:
                    break
                changed = True
                h = hs[0]
                if n["e"] is None:
                    busy = {hand[x["l"]] for x in held(t, n) if t < x["e"] - eps} - {"C"}
                    m = mirror_of(n["l"])
                    cands = sorted((l for l in range(K) if l != n["l"] and hand[l] not in busy),
                                   key=lambda l: (l != m, abs(l - m)))
                    to = next((l for l in cands if lane_free(l, t, n)), None)
                    if to is not None:
                        ts = lane_t[n["l"]]
                        ts.pop(bisect.bisect_left(ts, t))
                        bisect.insort(lane_t[to], t)
                        n["l"] = to
                        continue
                    if both and h["l"] != n["l"] and t < h["e"] - eps:   # beside it on the same hand: hold both
                        ts = lane_t[n["l"]]
                        i = bisect.bisect_right(ts, t + eps)
                        end = h["e"] if i >= len(ts) else min(h["e"], ts[i] - gap)
                        if end - t >= min_len and not any(x is not h and x["l"] == n["l"] for x in held(t, n)):
                            n["e"] = round(end, 4)
                            holds.append(n)
                            continue
                end = t - gap   # let go of the long note before this one
                h["e"] = round(end, 4) if end - h["t"] >= min_len else None
        return changed

    # a long note let go early, or turned back into a tap, can put a note before it in the way again:
    # passes until nothing changes (the last ones only shorten long notes, so they come to an end)
    for k in range(40):
        if not one_pass(k < 3):
            break
    out, seen = [], set()
    for n in sorted(notes, key=lambda n: (n["t"], n["l"])):
        k = (n["t"], n["l"])
        if k not in seen:
            seen.add(k)
            out.append(n)
    return out


def _tidy(notes: list, beats, cap: int) -> list:
    """Notes closer together than about a 32nd (0.15 beat) that are not a chord came from two parts
    hitting a hair apart (a sung onset just after the bass on the grid, say). They become one chord
    at the first note's time; when the chord is full, the lane is taken or still held, the later
    one goes."""
    if len(notes) < 2:
        return notes
    bt = np.asarray(beats, dtype=float)
    bl = np.diff(bt) if bt.size > 1 else np.array([0.5])

    def beat_len(t):
        i = int(np.clip(np.searchsorted(bt, t) - 1, 0, bl.size - 1))
        return float(bl[i])

    out: list = []
    free: dict = {}      # lane -> when it is free again
    was: dict = {}       # id(note) -> its lane's free time before it
    chord_t, chord = None, []
    for n in sorted(notes, key=lambda x: (x["t"], x["l"])):
        if chord_t is not None and 0 < n["t"] - chord_t < 0.15 * beat_len(chord_t) and n["k"] == "v"                 and all(o["k"] != "v" and o["e"] is None for o in chord):
            # a syllable just after an instrument hit: the voice keeps its own timing, the hit goes
            for o in chord:
                out.remove(o)
                free[o["l"]] = was.pop(id(o))
            chord_t, chord = None, []
        if chord_t is not None and 0 < n["t"] - chord_t < 0.15 * beat_len(chord_t):
            if len(chord) >= cap or any(o["l"] == n["l"] for o in chord):
                continue
            n = dict(n, t=chord_t)
            if n["e"] is not None and n["e"] - n["t"] < 0.15:
                n["e"] = None
        if free.get(n["l"], -1.0) > n["t"] + 1e-6:
            continue
        if n["t"] != chord_t:
            chord_t, chord = n["t"], []
        chord.append(n)
        out.append(n)
        was[id(n)] = free.get(n["l"], -1.0)
        free[n["l"]] = (n["e"] if n["e"] is not None else n["t"]) + 0.03
    return out


def _level(notes, dur):
    lv, avg, peak = _level_f(notes, dur)
    return int(max(1, min(15, round(lv)))), avg, peak


def _level_f(notes, dur):
    """how hard a chart is, unrounded: note density (average and the busy parts), chords, and long
    notes, weighted by how long they are held while the other hand keeps tapping"""
    if not notes:
        return 1.0, 0.0, 0.0
    ts = np.array(sorted(n["t"] for n in notes))
    win = 4.0
    counts = [np.sum((ts >= a) & (ts < a + win)) for a in np.arange(0, max(win, dur - win), 1.0)]
    counts = np.array(counts, dtype=float) / win
    active = counts[counts > 0]
    avg = float(active.mean()) if active.size else 0.0
    peak = float(np.percentile(active, 95)) if active.size else 0.0
    chords = len(notes) - len({n["t"] for n in notes})
    lns = [n for n in notes if n["e"] is not None]
    held = 0.0     # taps played while something is held: the long note's real cost
    if lns:
        starts = np.array([n["t"] for n in notes])
        for n in lns:
            held += int(np.sum((starts > n["t"] + 1e-6) & (starts < n["e"] - 1e-6)))
    lv = (0.5 + 0.75 * avg + 0.55 * peak + 3.0 * chords / len(notes) + 1.5 * len(lns) / len(notes)
          + 1.5 * held / len(notes))
    return float(lv), avg, peak
