"""Rhythm analysis of separated stems.

Produces a song-level description that chart generation works from:
  - a beat grid (tempo, beats, downbeat phase)
  - drum hits split into kick / snare / hat (+ crash flag) with strengths
  - bass notes with onset, end and pitch
  - per-beat energy curve and "impact" moments (section changes)
"""
from __future__ import annotations

from pathlib import Path

import numpy as np

SR = 22050
HOP = 256
FPS = SR / HOP  # frames per second (~86)


def _load(path: Path) -> np.ndarray:
    import librosa
    y, _ = librosa.load(str(path), sr=SR, mono=True)
    return y.astype(np.float32)


def _norm(env: np.ndarray, pct: float = 98.0) -> np.ndarray:
    nz = env[env > 1e-9]
    ref = np.percentile(nz, pct) if nz.size else 1.0
    return np.clip(env / (ref + 1e-9), 0, 3)


def _peaks(env: np.ndarray, wait: int, delta: float, floor: float) -> np.ndarray:
    import librosa
    if env.size < 32:
        return np.zeros(0, dtype=int)
    p = librosa.util.peak_pick(env, pre_max=3, post_max=3, pre_avg=12, post_avg=12,
                               delta=delta, wait=wait)
    p = np.asarray(p, dtype=int)
    return p[env[p] >= floor]


def _near(frames: np.ndarray, f: int, tol: int) -> int | None:
    if frames.size == 0:
        return None
    i = np.searchsorted(frames, f)
    best = None
    for j in (i - 1, i):
        if 0 <= j < frames.size and abs(frames[j] - f) <= tol:
            if best is None or abs(frames[j] - f) < abs(best - f):
                best = int(frames[j])
    return best


def _band(freqs: np.ndarray, lo: float, hi: float) -> np.ndarray:
    return (freqs >= lo) & (freqs < hi)


# ----------------------------------------------------------------- drums
HOP_D = 128                     # finer hop for transient timing (~5.8 ms)
FPS_D = SR / HOP_D
DRUM_BIAS = 0.0125              # flux peaks land ~12.5 ms before the attack (measured on synthetic drums)
ATTACK_BIAS = 0.002             # _attacks lands ~2 ms early (measured on synthetic stems)
KICK_SNAP = 0.035               # a bass attack this close to a kick is the same hit: separated bass
                                # smears its attack, the kick is the sharper reference (real songs)


def _attacks(y: np.ndarray, t0: np.ndarray) -> np.ndarray:
    """Pin each note's attack: the steepest rise of a short-window energy envelope (11.6 ms frames,
    1.45 ms hop) near the detected onset. Onset detection works on long windows (93 ms), whose peaks
    land anywhere from ~50 ms early to ~30 ms late, so the search looks both ways, up to halfway to the
    neighbouring notes. A note with no clear rise there (a slur) keeps its detected time.
    Returns (times, whether a rise was found)."""
    import librosa
    FH = 32
    e = librosa.feature.rms(y=y, frame_length=256, hop_length=FH, center=True)[0]
    d = np.diff(np.log(e + 1e-5), prepend=np.log(e[0] + 1e-5))
    d = np.convolve(d, np.ones(5) / 5, mode="same")
    out = np.array(t0, dtype=float)
    found = np.zeros(len(t0), bool)
    for i, t in enumerate(t0):
        a, z = t - 0.06, t + 0.08
        if i:
            a = max(a, (t0[i - 1] + t) / 2)
        if i + 1 < len(t0):
            z = min(z, (t0[i + 1] + t) / 2)
        ia, iz = max(0, int(a * SR / FH)), min(d.size, int(z * SR / FH))
        if iz - ia > 3 and d[ia:iz].max() > 0.02:
            out[i] = (ia + int(np.argmax(d[ia:iz]))) * FH / SR + ATTACK_BIAS
            found[i] = True
    return out, found


def _false_start(att: np.ndarray, found: np.ndarray, i: int) -> bool:
    """An onset with no attack of its own right before one that has it: the sound changing as the
    previous note lets go, ~40 ms ahead of the real next note. The real one is the note."""
    return not found[i] and i + 1 < len(att) and found[i + 1] and att[i + 1] - att[i] < 0.08


def _refine(env: np.ndarray, f: int) -> float:
    """Sub-frame peak position by parabolic interpolation."""
    if 0 < f < env.size - 1:
        a, b, c = env[f - 1], env[f], env[f + 1]
        den = a - 2 * b + c
        if den < 0:
            return f + float(np.clip(0.5 * (a - c) / den, -0.5, 0.5))
    return float(f)


def analyze_drums(y: np.ndarray):
    """Returns (hits, beat-tracking envelope at HOP). Each hit: t, k, s, h (0..1), c (crash)."""
    import librosa
    S = np.abs(librosa.stft(y, n_fft=1024, hop_length=HOP_D))
    freqs = librosa.fft_frequencies(sr=SR, n_fft=1024)
    Lg = np.log1p(100.0 * S)
    flux = np.maximum(0.0, np.diff(Lg, axis=1, prepend=Lg[:, :1]))
    bands = {"k": (30, 160), "s": (180, 4000), "h": (6000, 11000)}
    env = {b: _norm(flux[_band(freqs, *r)].mean(0)) for b, r in bands.items()}
    total = env["k"] + env["s"] + 0.6 * env["h"]
    total_n = _norm(total)
    mag_h = S[_band(freqs, 6000, 11000)].mean(0)
    mag_h = np.convolve(mag_h, np.ones(5) / 5, mode="same")

    onsets = _peaks(total_n, wait=7, delta=0.06, floor=0.10)
    n = total_n.size
    # kick / snare strength from *linear* magnitude flux (log flux over-weights the
    # noise of snares in the low band); hats from log flux (they are quiet)
    lin = np.maximum(0.0, np.diff(S, axis=1, prepend=S[:, :1]))
    lin_k = lin[_band(freqs, 30, 160)].sum(0)
    lin_s = lin[_band(freqs, 180, 4000)].sum(0)
    src = {"k": lin_k, "s": lin_s, "h": env["h"]}
    vals = {b: np.array([src[b][max(0, f - 1):f + 4].max() for f in onsets]) if onsets.size else np.zeros(0)
            for b in src}
    ot = onsets / FPS_D

    def local_norm(v):
        if v.size < 5:
            return np.clip(v / (v.max() + 1e-9), 0, 1)
        g = np.percentile(v, 90) + 1e-9
        out = np.empty_like(v)
        for i in range(v.size):
            w = v[np.abs(ot - ot[i]) < 6.0]
            ref = max(0.45 * g, np.percentile(w, 90) if w.size >= 4 else g)
            out[i] = v[i] / ref
        return np.clip(out, 0, 1)
    nv = {b: local_norm(vals[b]) for b in vals}
    hits = []
    for i, f in enumerate(onsets):
        k, s, h = float(nv["k"][i]), float(nv["s"][i]), float(nv["h"][i])
        # leakage between bands: keep the dominant instrument(s)
        if k > 1.4 * s:
            s = 0.0 if s < 0.6 else s * 0.5
        elif s > 1.4 * k:
            k = 0.0 if k < 0.6 else k * 0.5
        if s >= 0.45:
            h = 0.0
        k = k if k >= 0.3 else 0.0
        s = s if s >= 0.3 else 0.0
        h = h if h >= 0.25 else 0.0
        if k == s == h == 0.0:
            continue
        crash = False
        if h > 0.5:
            a, z = f + int(0.08 * FPS_D), min(n, f + int(0.35 * FPS_D))
            if z > a and mag_h[a:z].min() > 0.4 * mag_h[f:f + 4].max():
                crash = True
        t = _refine(total_n, int(f)) / FPS_D + DRUM_BIAS
        hits.append({"t": t, "k": round(k, 3), "s": round(s, 3), "h": round(h, 3), "c": crash})
    m = total_n.size // 2
    beat_env = total_n[:2 * m].reshape(m, 2).max(1)
    return hits, _norm(beat_env)


# ----------------------------------------------------------------- bass
def analyze_bass(y: np.ndarray, kick_times: np.ndarray):
    import librosa
    S = np.abs(librosa.stft(y, n_fft=2048, hop_length=HOP_D))
    freqs = librosa.fft_frequencies(sr=SR, n_fft=2048)
    Lg = np.log1p(100.0 * S[_band(freqs, 30, 500)])
    env = _norm(librosa.onset.onset_strength(S=Lg, sr=SR, hop_length=HOP_D, lag=1, max_size=3))
    rms = librosa.feature.rms(y=y, frame_length=1024, hop_length=HOP_D)[0]
    rms_n = rms / (np.percentile(rms, 95) + 1e-9)
    f0 = librosa.yin(y, fmin=30, fmax=400, sr=SR, frame_length=2048, hop_length=HOP_D)
    midi = librosa.hz_to_midi(np.maximum(f0, 1.0))

    pk = _peaks(env, wait=14, delta=0.08, floor=0.15)
    n = min(env.size, rms_n.size, midi.size)
    pk = pk[pk < n]
    pk = pk[rms_n[np.minimum(n - 1, pk + 6)] >= 0.08]
    att, found = _attacks(y, pk / FPS_D)
    notes = []
    for i, f in enumerate(pk):
        if _false_start(att, found, i):
            continue
        t = float(att[i])
        if kick_times.size:  # on the kick: drum transients are the sharper timing reference
            j = int(np.argmin(np.abs(kick_times - t)))
            if abs(kick_times[j] - t) < KICK_SNAP:
                t = float(kick_times[j])
        a, z = f + 4, min(n, f + 18)
        voiced = rms_n[a:z] > 0.12
        pitch = float(np.median(midi[a:z][voiced])) if voiced.any() else None
        nxt = int(pk[i + 1]) if i + 1 < len(pk) else n
        peak = rms_n[f:min(n, f + 14)].max() if f < n else 0
        end = f + 1
        limit = min(nxt, f + int(4 * FPS_D), n)
        while end < limit and rms_n[end] > 0.35 * peak:
            end += 1
        if notes and t - notes[-1]["t"] < 0.06:
            continue
        notes.append({"t": t, "end": max(t + 0.05, end / FPS_D),
                      "s": float(min(1.0, 0.6 * env[f] + 0.4 * min(1.0, peak))),
                      "pitch": None if pitch is None else round(pitch, 2)})
    m = env.size // 2
    return notes, _norm(env[:2 * m].reshape(m, 2).max(1))


# ----------------------------------------------------------------- melody
MELODIC = ("guitar", "piano", "other", "vocals")
MIN_STEM_LEVEL = 0.04          # stem RMS / mix RMS below this = instrument not really there


def analyze_melodic(y: np.ndarray, mix: np.ndarray):
    """Notes of one melodic stem (guitar / piano / synth / vocals).

    Each note: t, end, pitch (MIDI of the strongest harmonic series), poly (how many
    clearly separate pitches sound together, 1-3), s (strength 0..1).
    Returns (notes, level) where level = stem RMS / mix RMS.
    """
    import librosa
    level = float(np.sqrt(np.mean(y ** 2)) / (np.sqrt(np.mean(mix ** 2)) + 1e-9))
    if level < MIN_STEM_LEVEL:
        return [], level
    S = np.abs(librosa.stft(y, n_fft=2048, hop_length=HOP_D))
    freqs = librosa.fft_frequencies(sr=SR, n_fft=2048)
    Lg = np.log1p(100.0 * S[_band(freqs, 80, 6000)])
    # superflux with a wide frequency max-filter: ignores vibrato / slides, keeps new notes
    env = _norm(librosa.onset.onset_strength(S=Lg, sr=SR, hop_length=HOP_D, lag=2, max_size=5))
    rms = librosa.feature.rms(y=y, frame_length=1024, hop_length=HOP_D)[0]
    rms_mix = librosa.feature.rms(y=mix, frame_length=1024, hop_length=HOP_D)[0]
    rms_n = rms / (np.percentile(rms, 95) + 1e-9)
    CH = 512
    C = np.abs(librosa.cqt(y, sr=SR, hop_length=CH, fmin=librosa.note_to_hz("C2"),
                           n_bins=72, bins_per_octave=12))
    # harmonic sum so the fundamental wins over its overtones
    Hs = C.copy()
    for shift, w in ((12, 0.5), (19, 0.33), (24, 0.25)):
        Hs[:-shift] += w * C[shift:]

    pk = _peaks(env, wait=10, delta=0.08, floor=0.14)
    n = min(env.size, rms_n.size, rms_mix.size)
    pk = pk[pk < n]
    g_ = np.minimum(n - 1, pk + 6)
    pk = pk[(rms_n[g_] >= 0.12) & (rms[g_] >= 0.12 * rms_mix[g_])]   # too quiet, or just bleed
    att, found = _attacks(y, pk / FPS_D)
    notes = []
    for i, f in enumerate(pk):
        if _false_start(att, found, i):
            continue
        t = float(att[i])
        ca = int(t * SR / CH) + 1
        cz = min(C.shape[1], ca + 4)
        if cz <= ca:
            continue
        spec = C[:, ca:cz].mean(1)
        hs = Hs[:, ca:cz].mean(1)
        b = int(np.argmax(hs))
        pitch = 36.0 + b
        # polyphony: other strong peaks that are not overtones of the main note
        poly = 1
        thr = 0.5 * spec.max()
        for k in np.argsort(-spec)[:8]:
            if spec[k] < thr:
                break
            d = abs(int(k) - b)
            if d >= 2 and d not in (12, 19, 24, 28, 31, 36):
                poly += 1
            if poly >= 3:
                break
        nxt = int(pk[i + 1]) if i + 1 < len(pk) else n
        peak = rms_n[f:min(n, f + 14)].max()
        end = f + 1
        limit = min(nxt, f + int(4 * FPS_D), n)
        while end < limit and rms_n[end] > 0.35 * peak:
            end += 1
        if notes and t - notes[-1]["t"] < 0.05:
            continue
        notes.append({"t": t, "end": max(t + 0.05, end / FPS_D), "pitch": round(pitch, 1), "poly": poly,
                      "s": float(min(1.0, 0.6 * env[f] + 0.4 * min(1.0, peak)))})
    return notes, level


# ----------------------------------------------------------------- beats
def _beat_grid(env: np.ndarray, duration: float, hits: list[dict]):
    """Beat grid. Tries a straight-line (constant tempo) grid fitted to the drum hits
    first; falls back to the beat tracker's beats for songs with a drifting tempo."""
    import librosa
    tempo, beats = librosa.beat.beat_track(onset_envelope=env, sr=SR, hop_length=HOP,
                                           start_bpm=120, tightness=100, units="time")
    tempo = float(np.atleast_1d(tempo)[0]) if np.size(tempo) else 120.0
    beats = np.asarray(beats, dtype=float)
    T = float(np.median(np.diff(beats))) if beats.size >= 8 else 60.0 / (tempo or 120.0)

    ht = np.array([h["t"] for h in hits if h["k"] + h["s"] > 0.3])
    hw = np.array([h["k"] + h["s"] for h in hits if h["k"] + h["s"] > 0.3])
    # keep the chart tempo in a playable range
    while 60.0 / T < 78:
        if beats.size > 1:
            beats = np.sort(np.concatenate([beats, beats[:-1] + np.diff(beats) / 2]))
        T /= 2
    while 60.0 / T > 190:
        if beats.size > 1:
            sc = [hw[np.abs(ht - b) < 0.04].sum() if ht.size else 0 for b in beats]
            beats = beats[0::2] if sum(sc[0::2]) >= sum(sc[1::2]) else beats[1::2]
        T *= 2

    if ht.size >= 24:
        def fit(cands):
            best = (-1.0, cands[0], 0.0)
            for Tc in cands:
                z = np.sum(hw * np.exp(2j * np.pi * ht / (Tc / 2)))
                R = abs(z) / hw.sum()
                if R > best[0]:
                    best = (R, Tc, float(np.angle(z)))
            return best
        R, Tb, _ = fit(np.linspace(T * 0.97, T * 1.03, 241))
        R, Tb, ang = fit(np.linspace(Tb * 0.9993, Tb * 1.0007, 141))
        half = Tb / 2
        a = ang / (2 * np.pi) * half

        def on_beats(a0):
            ph = (ht - a0) / Tb
            d = np.abs(ph - np.round(ph)) * Tb
            return float(np.sum(hw * np.exp(-(d ** 2) / (2 * 0.02 ** 2))))
        if on_beats(a + half) > on_beats(a):
            a += half
        ph = (ht - a) / half
        dev = np.abs(ph - np.round(ph)) * half
        order = np.argsort(ht)
        seg = [float(np.median(dev[s])) for s in np.array_split(order, 8) if s.size >= 4]
        steady = R > 0.45 and seg and max(seg) < 0.022
        if steady:
            k0 = int(np.floor((-Tb - a) / Tb))
            k1 = int(np.ceil((duration + Tb - a) / Tb))
            grid = a + Tb * np.arange(k0, k1 + 1)
            return grid, 60.0 / Tb, True

    if beats.size < 8:
        grid = np.arange(0, duration + T, T)
        return grid, 60.0 / T, False
    ibi = np.diff(beats)
    first = np.arange(beats[0] - T, -T, -T)[::-1]
    last_T = float(np.median(ibi[-8:])) if ibi.size >= 8 else T
    tail = np.arange(beats[-1] + last_T, duration + last_T, last_T)
    grid = np.concatenate([first, beats, tail])
    return grid, 60.0 / T, False


def _downbeat_phase(beats: np.ndarray, hits: list[dict], bass: list[dict]) -> int:
    scores = np.zeros(4)
    ht = np.array([h["t"] for h in hits]) if hits else np.zeros(0)
    bt = np.array([b["t"] for b in bass]) if bass else np.zeros(0)
    for i, b in enumerate(beats):
        p = i % 4
        if ht.size:
            j = np.argmin(np.abs(ht - b))
            if abs(ht[j] - b) < 0.05:
                h = hits[j]
                scores[p] += h["k"] + (1.5 if h["c"] else 0) - 0.6 * h["s"]
        if bt.size:
            j = np.argmin(np.abs(bt - b))
            if abs(bt[j] - b) < 0.05:
                scores[p] += 0.8 * bass[j]["s"]
    return int(np.argmax(scores))


# ----------------------------------------------------------------- main
def analyze(song_dir: Path, method: str, progress=None) -> dict:
    import librosa

    def prog(x):
        if progress:
            progress(x)

    from rhythm.store import audio_path

    mix = _load(audio_path(song_dir))
    drums = _load(song_dir / "drums.flac")
    bass = _load(song_dir / "bass.flac")
    n = min(mix.size, drums.size, bass.size)
    mix, drums, bass = mix[:n], drums[:n], bass[:n]
    duration = n / SR
    prog(0.1)

    hits, drum_env = analyze_drums(drums)
    prog(0.35)
    kick_times = np.array([h["t"] for h in hits if h["k"] > 0.25])
    bass_notes, bass_env = analyze_bass(bass, kick_times)
    prog(0.5)

    melody, mel_levels = {}, {}
    present = [st for st in MELODIC if (song_dir / f"{st}.flac").exists()]
    for i, st in enumerate(present):
        y = _load(song_dir / f"{st}.flac")[:n]
        if y.size < n:
            y = np.pad(y, (0, n - y.size))
        notes, lvl = analyze_melodic(y, mix)
        mel_levels[st] = round(lvl, 4)
        if notes:
            melody[st] = notes
        prog(0.5 + 0.15 * (i + 1) / max(1, len(present)))
    prog(0.65)

    drum_level = float(np.sqrt(np.mean(drums ** 2)) / (np.sqrt(np.mean(mix ** 2)) + 1e-9))
    m = min(drum_env.size, bass_env.size)
    if drum_level < 0.08:
        mix_env = _norm(librosa.onset.onset_strength(y=mix, sr=SR, hop_length=HOP))
        m = min(m, mix_env.size)
        beat_env = mix_env[:m] + 0.4 * bass_env[:m]
    else:
        beat_env = drum_env[:m] + 0.5 * bass_env[:m]
    beats, bpm, steady = _beat_grid(beat_env, duration, hits)
    prog(0.75)

    phase = _downbeat_phase(beats, hits, bass_notes)

    # energy per beat
    rms = librosa.feature.rms(y=mix, frame_length=2048, hop_length=512)[0]
    rt = librosa.frames_to_time(np.arange(rms.size), sr=SR, hop_length=512)
    db = 20 * np.log10(rms + 1e-6)
    ht = np.array([h["t"] for h in hits]) if hits else np.zeros(0)
    hw = np.array([h["k"] + h["s"] + 0.4 * h["h"] for h in hits]) if hits else np.zeros(0)
    e_rms, e_den = [], []
    for i in range(len(beats) - 1):
        a, z = beats[i], beats[i + 1]
        sel = (rt >= a) & (rt < z)
        e_rms.append(float(db[sel].mean()) if sel.any() else -60.0)
        e_den.append(float(hw[(ht >= a) & (ht < z)].sum()) if ht.size else 0.0)
    e_rms = np.array(e_rms + [e_rms[-1] if e_rms else -60.0])
    e_den = np.array(e_den + [e_den[-1] if e_den else 0.0])
    lo, hi = np.percentile(e_rms, 10), np.percentile(e_rms, 97)
    r_n = np.clip((e_rms - lo) / (hi - lo + 1e-6), 0, 1)
    d_n = np.clip(e_den / (np.percentile(e_den, 95) + 1e-6), 0, 1)
    energy = 0.6 * r_n + 0.4 * d_n
    energy = np.convolve(energy, np.ones(4) / 4, mode="same")
    prog(0.9)

    # impacts: bar starts where the energy jumps up, or a crash lands on a downbeat
    impacts = []
    crash_t = np.array([h["t"] for h in hits if h["c"]])
    for i in range(phase, len(beats), 4):
        prev = energy[max(0, i - 8):i]
        nxt = energy[i:i + 4]
        jump = (nxt.mean() - prev.mean()) if prev.size and nxt.size else 0
        crash = crash_t.size and np.min(np.abs(crash_t - beats[i])) < 0.05
        if (jump > 0.22) or (crash and energy[i] > 0.5):
            if not impacts or beats[i] - impacts[-1] > 4 * (60.0 / bpm):
                impacts.append(float(beats[i]))

    r4 = lambda x: round(float(x), 4)  # noqa: E731
    out = {
        "version": 3,
        "timing": 2,   # notes pinned to their attacks (chartgen.TIMING)
        "duration": r4(duration),
        "method": method,
        "bpm": round(bpm, 2),
        "steady": steady,
        "downbeat_phase": phase,
        "beats": [r4(b) for b in beats],
        "energy": [round(float(e), 3) for e in energy],
        "drums": [{"t": r4(h["t"]), "k": round(float(h["k"]), 3), "s": round(float(h["s"]), 3),
                   "h": round(float(h["h"]), 3), "c": bool(h["c"])} for h in hits],
        "bass": [{"t": r4(b["t"]), "end": r4(b["end"]), "s": round(float(b["s"]), 3),
                  "pitch": None if b["pitch"] is None else float(b["pitch"])} for b in bass_notes],
        "impacts": [r4(t) for t in impacts],
        "melody": {st: [{"t": r4(m["t"]), "end": r4(m["end"]), "pitch": float(m["pitch"]), "poly": int(m["poly"]),
                         "s": round(float(m["s"]), 3)} for m in notes] for st, notes in melody.items()},
        "melody_levels": mel_levels,
    }
    prog(1.0)
    return out
