/* STEMRUSH piano mode (건반 모드): play the song's melody yourself on the computer keyboard,
   a MIDI keyboard or the screen. Loaded after game.js and uses its AudioSys, Clock, settings and
   look; a "건반 모드" button appears next to 플레이 in the song panel. */
'use strict';
/* STEMRUSH piano mode — the part with no screen: melody line out of the analysis, playability
   limits, and a pitch check against the song's own audio. Also loads in node for tests. */
(function (root) {
  const DIFFS = {
    easy:   { gap: 0.26, drop: 0.40, label: '쉬움' },
    normal: { gap: 0.15, drop: 0.15, label: '보통' },
    hard:   { gap: 0.10, drop: 0.0,  label: '전부' },
  };
  const STEM_ORDER = ['vocals', 'piano', 'guitar', 'other'];

  // which stem carries the tune: the singer if there is one, else the loudest melodic stem
  // the sung melody tracked on the vocal stem (rhythm/melody2.py), when this song has it
  const v2 = (an) => (an.melody_v2 && (an.melody_v2.vocals || []).length >= 16 ? an.melody_v2.vocals : null);

  function pickStem(an, want) {
    const mel = an.melody || {};
    if (want === 'vocals' && v2(an)) return 'vocals';
    if (want && (mel[want] || []).length) return want;
    if (v2(an) || (mel.vocals || []).length >= 16) return 'vocals';
    const lv = an.melody_levels || {};
    let best = null;
    for (const st of STEM_ORDER) if ((mel[st] || []).length >= 8 && (!best || (lv[st] || 0) > (lv[best] || 0))) best = st;
    return best;
  }

  const median = (a) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

  /* one note at a time, no octave jumps the singer did not make, no runs too fast for fingers.
     When unsure a note is left out: for someone with perfect pitch a missing note is better than a wrong one. */
  function buildMelody(an, stem, diff = 'normal') {
    const P = DIFFS[diff] || DIFFS.normal;
    const tracked = stem === 'vocals' && v2(an);
    let ns = (tracked || (an.melody || {})[stem] || []).map((n) => ({ t: n.t, end: n.end, p: Math.round(n.pitch), s: n.s ?? 0.5, poly: n.poly || 1 }))
      .filter((n) => n.p >= 24 && n.p <= 108).sort((a, b) => a.t - b.t);
    // the old onset notes: on a real song most notes with 2+ pitches at once were not the singer at all
    if (!tracked) ns = ns.filter((n) => n.poly <= (diff === 'hard' ? 2 : 1));
    if (!ns.length) return [];
    // octave errors: a note 10+ semitones away from everything around it is folded back towards them
    const raw = ns.map((n) => n.p);
    ns.forEach((n, i) => {
      const nb = [];
      for (let j = i - 1; j >= 0 && n.t - ns[j].t < 3; j--) nb.push(raw[j]);
      for (let j = i + 1; j < ns.length && ns[j].t - n.t < 3; j++) nb.push(raw[j]);
      if (nb.length < 3) return;
      const m = median(nb);
      while (n.p - m >= 10) n.p -= 12;
      while (m - n.p >= 10) n.p += 12;
    });
    // weakest syllables out first (easier levels); by rank, so equal strengths do not all stay
    if (P.drop > 0) {
      const order = ns.map((n, i) => i).sort((a, b) => ns[a].s - ns[b].s);
      const gone = new Set(order.slice(0, Math.floor(ns.length * P.drop)));
      ns = ns.filter((n, i) => !gone.has(i));
    }
    // minimum gap between presses: of two notes too close, the stronger one stays
    const beat = an.bpm > 0 ? 60 / an.bpm : 0.5;
    const gap = diff === 'easy' ? Math.max(P.gap, beat * 0.5) : P.gap;   // easy: at most one per half beat
    const out = [];
    for (const n of ns) {
      const last = out[out.length - 1];
      if (last && n.t - last.t < gap) {
        if (n.s > last.s * 1.15) out[out.length - 1] = n;
        continue;
      }
      out.push(n);
    }
    // isolated stray pitches (way outside the line's usual range) are dropped
    const ps = out.map((n) => n.p).sort((a, b) => a - b);
    const lo = ps[Math.floor(ps.length * 0.02)] - 3, hi = ps[Math.ceil(ps.length * 0.98) - 1] + 3;
    const keep = out.filter((n) => n.p >= lo && n.p <= hi);
    keep.forEach((n, i) => {
      const nx = keep[i + 1];
      // the analysis' ends are mostly "start + 50 ms"; draw the note held until close to the next one
      const room = nx ? nx.t - 0.04 : n.t + 0.6;
      n.end = tracked ? Math.max(n.t + 0.08, Math.min(room, n.end)) : Math.max(n.t + 0.08, Math.min(room, Math.max(n.end, n.t + 0.8)));
      n.i = i;
    });
    keep.tracked = !!tracked;
    return keep;
  }

  /* keys = the pitches this melody uses, low to high, one per key. With more pitches than keys, the row
     slides: each phrase (notes closer than 0.7 s) gets a window of K neighbouring pitches that holds it,
     the window moves as little and as rarely as it can. n.k = the key a note is on, n.w = the window then. */
  function layoutKeys(notes, K, fit = false, gapPhrase = 0.7) {
    // easy: rather than sliding, keep to the K pitches that cover most of the tune; a note outside
    // goes to the same pitch an octave over if that is inside, else it is left out
    if (fit) {
      const ps = [...new Set(notes.map((n) => n.p))].sort((a, b) => a - b);
      if (ps.length > K) {
        let best = 0, bc = -1;
        for (let i = 0; i + K <= ps.length; i++) {
          const inW = new Set(ps.slice(i, i + K));
          const c = notes.filter((n) => inW.has(n.p) || inW.has(n.p + 12) || inW.has(n.p - 12)).length;
          if (c > bc) { bc = c; best = i; }
        }
        const inW = new Set(ps.slice(best, best + K));
        // only when hardly anything moves an octave: a tune's high point played an octave down is not the tune
        const moved = notes.filter((n) => !inW.has(n.p)).length;
        if (moved <= notes.length * 0.06 && bc >= notes.length - moved) {
          for (const n of notes) if (!inW.has(n.p)) { n.p0 = n.p; n.p = inW.has(n.p + 12) ? n.p + 12 : inW.has(n.p - 12) ? n.p - 12 : null; }
          const kept = notes.filter((n) => n.p != null);
          notes.length = 0; notes.push(...kept);
        }
      }
    }
    const pitches = [...new Set(notes.map((n) => n.p))].sort((a, b) => a - b);
    const rank = new Map(pitches.map((p, i) => [p, i]));
    const P = pitches.length, maxW = Math.max(0, P - K);
    if (P <= K) { for (const n of notes) { n.w = 0; n.k = rank.get(n.p); } return { pitches, K, shifts: [] }; }
    /* fewest moves (Viterbi over the window position): a move needs a breath before the note
       (0.25 s at least, cheaper the longer the rest), and a small move is preferred to a big one */
    const W = maxW + 1, N = notes.length, INF = 1e9;
    const r = notes.map((n) => rank.get(n.p));
    const ok = (i, w) => r[i] >= w && r[i] < w + K;
    let cost = new Array(W).fill(0).map((_, w) => (ok(0, w) ? Math.abs(w - (maxW / 2)) * 0.001 : INF));
    const back = [];
    for (let i = 1; i < N; i++) {
      const gap = notes[i].t - notes[i - 1].t, bk = new Int16Array(W), nc = new Array(W).fill(INF);
      const moveC = gap < 0.25 ? INF : 1 + 1.5 * Math.max(0, 1 - gap / 1.2);
      for (let w = 0; w < W; w++) {
        if (!ok(i, w)) continue;
        let best = cost[w], bw = w;
        for (let v = 0; v < W; v++) {
          if (v === w || cost[v] >= INF) continue;
          const c = cost[v] + moveC + 0.04 * Math.abs(w - v);
          if (c < best) { best = c; bw = v; }
        }
        nc[w] = best; bk[w] = bw;
      }
      if (nc.every((c) => c >= INF)) {   // no breath to move in: move anyway, wherever it fits
        for (let w = 0; w < W; w++) if (ok(i, w)) { let bv = 0; for (let v = 1; v < W; v++) if (cost[v] < cost[bv]) bv = v; nc[w] = cost[bv] + 5; bk[w] = bv; }
      }
      back.push(bk); cost = nc;
    }
    let w = 0; for (let v = 1; v < W; v++) if (cost[v] < cost[w]) w = v;
    const ws = new Array(N); ws[N - 1] = w;
    for (let i = N - 1; i > 0; i--) { w = back[i - 1][w]; ws[i - 1] = w; }
    const shifts = [];
    notes.forEach((n, i) => { n.w = ws[i]; n.k = r[i] - ws[i]; if (i && ws[i] !== ws[i - 1]) shifts.push({ t: n.t, from: ws[i - 1], to: ws[i] }); });
    return { pitches, K, shifts };
  }
  const clampI = (x, a, b) => Math.max(a, Math.min(b, x));

  /* The analysis takes each note's pitch from the first ~90 ms after it starts. A singer who slides up
     into a note is caught on the way: the whole note comes out a semitone flat (measured: every note
     with a 120 ms scoop). Here the song itself is listened to again over the note's settled part, and
     the note moves one semitone only when the audio clearly agrees. */
  function goertzel(x, start, len, f, sr, win) {
    const w = 2 * Math.PI * f / sr, c = 2 * Math.cos(w);
    let s1 = 0, s2 = 0;
    for (let i = 0; i < len; i++) { const s0 = x[start + i] * win[i] + c * s1 - s2; s2 = s1; s1 = s0; }
    return s1 * s1 + s2 * s2 - c * s1 * s2;
  }
  const hz = (m) => 440 * Math.pow(2, (m - 69) / 12);
  const winCache = {};
  function hann(n) { return winCache[n] || (winCache[n] = Float32Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)))); }

  function pitchScore(x, sr, a, z, m) {
    // spread over the settled part of the note: up to three windows, harmonics 1..6
    const N = sr >= 40000 ? 8192 : 4096, win = hann(N);
    const span = z - a;
    if (span < N * 0.6) return null;
    const starts = span < N * 1.5 ? [a + Math.max(0, (span - N) >> 1)] : [a, a + ((span - N) >> 1), z - N];
    let sc = 0;
    for (const st of starts) {
      if (st < 0 || st + N > x.length) continue;
      for (let h = 1; h <= 6; h++) {
        const f = hz(m) * h;
        if (f > sr * 0.45) break;
        sc += Math.log1p(1e4 * goertzel(x, st, N, f, sr, win) / N) / Math.sqrt(h);
      }
    }
    return sc;
  }

  function refinePitches(notes, x, sr) {
    let moved = 0;
    // the analysis' note ends are often just "start + 50 ms", so listen up to the next note instead
    notes.forEach((n, i) => {
      const nx = notes[i + 1], stop = Math.min(nx ? nx.t - 0.02 : n.t + 0.6, n.t + 1.2);
      const dur = stop - n.t;
      const a = Math.round((n.t + Math.min(0.13, dur * 0.4)) * sr), z = Math.round(stop * sr);
      const s0 = pitchScore(x, sr, a, z, n.p);
      if (s0 == null) return;
      const up = pitchScore(x, sr, a, z, n.p + 1), dn = pitchScore(x, sr, a, z, n.p - 1);
      const best = up > dn ? [up, 1] : [dn, -1];
      if (best[0] > s0 * 1.06 + 0.5) { n.p0 = n.p; n.p += best[1]; moved++; }
    });
    return moved;
  }

  // the key, from how long each pitch class sounds (Krumhansl-Kessler profiles); for labels only
  const MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const MIN = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  function guessKey(notes) {
    const h = new Array(12).fill(0);
    for (const n of notes) h[((n.p % 12) + 12) % 12] += Math.min(1.5, n.end - n.t);
    let best = { r: -2 };
    for (let k = 0; k < 12; k++) for (const [prof, minor] of [[MAJ, false], [MIN, true]]) {
      const a = [], b = [];
      for (let i = 0; i < 12; i++) { a.push(h[(i + k) % 12]); b.push(prof[i]); }
      const ma = a.reduce((s, v) => s + v, 0) / 12, mb = b.reduce((s, v) => s + v, 0) / 12;
      let num = 0, da = 0, db = 0;
      for (let i = 0; i < 12; i++) { num += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; }
      const r = num / Math.sqrt(da * db + 1e-9);
      if (r > best.r) best = { r, tonic: k, minor };
    }
    return best;
  }

  function stats(notes) {
    if (notes.length < 2) return { count: notes.length, minGap: null, nps: 0, peak: 0 };
    let minGap = Infinity, peak = 0;
    for (let i = 1; i < notes.length; i++) minGap = Math.min(minGap, notes[i].t - notes[i - 1].t);
    for (let i = 0, j = 0; i < notes.length; i++) { while (notes[i].t - notes[j].t > 2) j++; peak = Math.max(peak, (i - j + 1) / 2); }
    const span = notes[notes.length - 1].t - notes[0].t;
    const ps = notes.map((n) => n.p);
    return { count: notes.length, minGap, nps: notes.length / Math.max(1, span), peak, lo: Math.min(...ps), hi: Math.max(...ps) };
  }

  const api = { DIFFS, pickStem, buildMelody, layoutKeys, refinePitches, guessKey, stats, hz };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PianoCore = api;
})(typeof window !== 'undefined' ? window : globalThis);

'use strict';
/* STEMRUSH piano mode: play the song's melody yourself.
   The keys are the pitches the melody actually uses, low to high, laid on the computer keyboard
   row by row (ㅋ row lowest, then ㅁ row, then ㅂ row); each key always sounds its pitch, in the
   song's own octave. Easy uses one row, normal two, hard three. When a tune uses more pitches than
   there are keys, the row slides up or down in a rest before the part that needs it.
   A MIDI keyboard / digital piano plays the real pitches. Uses the page's AudioSys / Clock /
   settings (S.offset = key delay, S.voffset = screen sync). Needs piano-core.js. */
(function () {
  const C = window.PianoCore;
  const JUDGE = [
    { id: 'perfect', name: 'PERFECT', win: 0.06, val: 1, color: '#64d2ff' },
    { id: 'great', name: 'GREAT', win: 0.11, val: 0.8, color: '#30d158' },
    { id: 'good', name: 'GOOD', win: 0.19, val: 0.5, color: '#ffd60a' },
  ];
  const LATE = 0.19;          // a note not played this long after its time is missed
  const WRONG_NEAR = 0.16;    // a press this close to a note, on another key, counts as wrong

  const ROWS = {
    z: ['KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM', 'Comma', 'Period', 'Slash'],
    a: ['KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK', 'KeyL', 'Semicolon', 'Quote'],
    q: ['KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU', 'KeyI', 'KeyO', 'KeyP', 'BracketLeft', 'BracketRight'],
  };
  const LABEL = {
    KeyZ: 'ㅋ', KeyX: 'ㅌ', KeyC: 'ㅊ', KeyV: 'ㅍ', KeyB: 'ㅠ', KeyN: 'ㅜ', KeyM: 'ㅡ', Comma: ',', Period: '.', Slash: '/',
    KeyA: 'ㅁ', KeyS: 'ㄴ', KeyD: 'ㅇ', KeyF: 'ㄹ', KeyG: 'ㅎ', KeyH: 'ㅗ', KeyJ: 'ㅓ', KeyK: 'ㅏ', KeyL: 'ㅣ', Semicolon: ';', Quote: "'",
    KeyQ: 'ㅂ', KeyW: 'ㅈ', KeyE: 'ㄷ', KeyR: 'ㄱ', KeyT: 'ㅅ', KeyY: 'ㅛ', KeyU: 'ㅕ', KeyI: 'ㅑ', KeyO: 'ㅐ', KeyP: 'ㅔ', BracketLeft: '[', BracketRight: ']',
  };
  // eight keys, like a rhythm game: left hand A S D F, right hand J K L ;
  const KEYS8 = ['KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyJ', 'KeyK', 'KeyL', 'Semicolon'];
  // one hand, like at a piano: the whole home row A..' as eleven keys side by side
  const KEYS11 = ['KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK', 'KeyL', 'Semicolon', 'Quote'];
  const LAYOUTS = { solfa: { keys: [], label: '계이름 건반', split: 0 }, two: { keys: KEYS8, label: '양손 8키', split: 4 },
    one: { keys: KEYS11, label: '한손 11키', split: 0 }, midi: { keys: [], label: '디지털 피아노', split: 0 } };
  // 계이름 건반: a 49-key piano; the computer keys are note names (A 도, S 레 ... the row above the
  // sharps), and a note name matches that note in any octave
  const SOLFA = { KeyA: 0, KeyW: 1, KeyS: 2, KeyE: 3, KeyD: 4, KeyF: 5, KeyT: 6, KeyG: 7, KeyY: 8, KeyH: 9, KeyU: 10, KeyJ: 11,
    KeyK: 12, KeyO: 13, KeyL: 14, KeyP: 15, Semicolon: 16, Quote: 17 };
  const SOLFA_LO = 36, SOLFA_HI = 84;   // 49 keys, 도2 ~ 도6
  const PC_KEY = Object.fromEntries(Object.entries(SOLFA).filter(([, o]) => o < 12).map(([code, o]) => [o, code]));
  const pcLetter = (p) => KEY_LETTER[PC_KEY[((p % 12) + 12) % 12]] || '';
  const KEY_LETTER = { KeyA: 'A', KeyW: 'W', KeyS: 'S', KeyE: 'E', KeyD: 'D', KeyF: 'F', KeyT: 'T', KeyG: 'G', KeyY: 'Y', KeyH: 'H',
    KeyU: 'U', KeyJ: 'J', KeyK: 'K', KeyO: 'O', KeyL: 'L', KeyP: 'P', Semicolon: ';', Quote: "'" };
  // the keyboards a digital piano comes in: lowest and highest key (MIDI numbers; 60 = 도4, middle C)
  const RANGES = { 49: [36, 84], 61: [36, 96], 88: [21, 108] };
  const NOTE_KO = ['도', '도#', '레', '레#', '미', '파', '파#', '솔', '솔#', '라', '라#', '시'];
  const noteName = (p) => `${NOTE_KO[((p % 12) + 12) % 12]}${Math.floor(p / 12) - 1}`;
  const isBlack = (p) => [1, 3, 6, 8, 10].includes(((p % 12) + 12) % 12);
  const DIFF_LABEL = { easy: '쉬움', normal: '보통', hard: '전부' };

  const P = Object.assign({ diff: 'easy', src: 'game', hands: 'two', easy: 1, range: 49, wait: 0, speed: 1, tone: 0.55, stems: {} },
    JSON.parse(localStorage.getItem('stemrush.piano2') || '{}'));
  if (!DIFF_LABEL[P.diff]) P.diff = 'easy';
  if (!LAYOUTS[P.hands]) P.hands = 'solfa';
  if (!P.v) { P.v = 2; if (P.hands === 'two') P.hands = 'solfa'; }   // the note-name keys are the default now
  if (!RANGES[P.range]) P.range = 49;
  if (!P.easyV) { P.easy = 1; P.easyV = 1; }   // every song starts in the easy key (once; the switch still works)
  const saveP = () => localStorage.setItem('stemrush.piano2', JSON.stringify(P));
  const BESTP = PIANO_BEST;   // game.js keeps it: in the account's records file when signed in
  const FONT = typeof FF !== 'undefined' ? FF : 'sans-serif';

  /* ------------------------------------------------------------- styles + screen
     the site's own look: its blurred album-cover wallpaper (#wall) behind, its .glass panels,
     .seg switches and buttons */
  const css = `
#pn{position:fixed;inset:0;z-index:60;display:none;color:var(--label,#fff);font-family:var(--font,sans-serif);user-select:none;-webkit-user-select:none;background:rgba(0,0,0,.18)}
#pn.on{display:block}
#pn canvas{position:absolute;inset:0;width:100%;height:100%;touch-action:none}
#pn .pn-bar{position:absolute;left:12px;right:12px;top:12px;display:flex;gap:8px;align-items:center;padding:7px 8px 7px 16px;border-radius:999px;z-index:2;flex-wrap:wrap}
#pn .pn-bar .t{font-weight:800;font-size:15px;margin-right:4px;max-width:28vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#pn .pn-bar .seg{flex:0 0 auto}
#pn .pn-bar .seg button{flex:0 0 auto;padding:6px 12px;font-size:13px;white-space:nowrap}
#pn .pn-bar > button{padding:7px 13px;font-size:13px;white-space:nowrap}
#pn .pn-bar > button.on{background:rgba(var(--tint-rgb),.38);color:#fff}
#pn .sp{flex:1}
#pn .midi{font-size:12px;color:var(--label-3)}
#pn .midi.ok{color:var(--great,#30d158)}
#pn .pn-mid{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;z-index:3;pointer-events:none}
#pn .pn-card{pointer-events:auto;max-width:min(560px,92vw);text-align:center;align-items:stretch}
#pn .pn-card p{margin:4px 0;color:var(--label-2);font-size:14px;line-height:1.55}
#pn .pn-card .big{font-size:44px;font-weight:800;margin:4px 0}
#pn .pn-card .row{display:flex;gap:8px;justify-content:center;margin-top:12px;flex-wrap:wrap}
#pn .pn-card .row button{min-width:110px;padding:12px 20px;font-weight:600}
#pn .pn-card table{margin:6px auto 0;border-collapse:collapse;font-size:14px}
#pn .pn-card td{padding:3px 10px;text-align:left}
#pn .pn-card td+td{text-align:right;font-weight:700}
#pn .pn-card .warn{color:var(--good,#ffd60a);font-size:13px}
#pn .pn-skip{position:absolute;left:50%;top:38%;transform:translateX(-50%);z-index:3;padding:14px 26px;font-size:17px;font-weight:700;display:none}
#pn .pn-skip.on{display:inline-flex}
#pn kbd{background:rgba(255,255,255,.14);border-radius:5px;padding:1px 6px;font:inherit;font-size:12px}
#btn-piano{flex:0 0 auto;font-size:15px;padding:15px 18px;font-weight:700}
`;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
  const root = document.createElement('div');
  root.id = 'pn';
  root.innerHTML = `<canvas></canvas>
  <div class="pn-bar glass toolbar">
    <span class="t" id="pn-title"></span>
    <span class="seg" id="pn-stem" title="어느 소리의 멜로디를 칠지"></span>
    <span class="seg" id="pn-src" title="노래 음을 딴 방법"></span>
    <span class="seg" id="pn-easy" title="치는 건반만 다장조(단조 곡은 가단조) 자리로 옮겨요. 노래와 소리는 원래 그대로: 반음(#)이 거의 없어져요"><button data-v="0">원래 조</button><button data-v="1">쉬운 조</button></span>
    <span class="seg" id="pn-hands">${Object.entries(LAYOUTS).map(([k, v]) => `<button data-v="${k}">${v.label}</button>`).join('')}</span>
    <span class="seg" id="pn-range" title="디지털 피아노의 건반 수">${Object.keys(RANGES).map((k) => `<button data-v="${k}">${k}건반</button>`).join('')}</span>
    <span class="seg" id="pn-diff">${Object.entries(DIFF_LABEL).map(([k, v]) => `<button data-v="${k}">${v}</button>`).join('')}</span>
    <button id="pn-wait" title="맞는 건반을 칠 때까지 노래 정지">기다리기</button>
    <span class="sp"></span>
    <span class="midi" id="pn-midi"></span>
    <button id="pn-close">닫기 <kbd>Esc</kbd></button>
  </div>
  <button class="pn-skip primary" id="pn-skip">간주 건너뛰기 <kbd>Enter</kbd></button>
  <div class="pn-mid" id="pn-mid"></div>`;
  document.body.appendChild(root);
  const cv = root.querySelector('canvas'), g = cv.getContext('2d');
  const $p = (s) => root.querySelector(s);

  /* ------------------------------------------------------------- sound of a key */
  const Tone = {
    voices: new Map(),
    on(m) {
      if (P.tone <= 0 || !AudioSys.ctx || m == null) return;
      this.off(m, 0.03);
      const ctx = AudioSys.ctx, t = ctx.currentTime, f = C.hz(m);
      const out = ctx.createGain();
      out.gain.setValueAtTime(0, t);
      out.gain.linearRampToValueAtTime(P.tone * 0.32, t + 0.004);
      out.gain.exponentialRampToValueAtTime(P.tone * 0.11, t + 0.35);
      out.gain.exponentialRampToValueAtTime(0.0008, t + 2.6);
      const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.setValueAtTime(Math.min(12000, f * 9), t);
      lp.frequency.exponentialRampToValueAtTime(Math.min(8000, f * 3), t + 0.6);
      const oscs = [[1, 1], [2, 0.42], [3, 0.2], [4, 0.1], [5, 0.05]].map(([h, a]) => {
        const o = ctx.createOscillator(), og = ctx.createGain();
        o.frequency.value = f * h * (1 + 0.0004 * h * h); og.gain.value = a;
        o.connect(og).connect(lp); o.start(t); o.stop(t + 2.7);
        return o;
      });
      lp.connect(out).connect(AudioSys.sfx);
      this.voices.set(m, { out, oscs });
    },
    off(m, rel = 0.18) {
      const v = this.voices.get(m);
      if (!v) return;
      this.voices.delete(m);
      const t = AudioSys.ctx.currentTime;
      v.out.gain.cancelScheduledValues(t);
      v.out.gain.setTargetAtTime(0, t, rel / 3);
      v.oscs.forEach((o) => { try { o.stop(t + rel + 0.05); } catch (_) { /* already stopped */ } });
    },
  };

  /* ------------------------------------------------------------- the mode */
  const Pn = {
    song: null, an: null, buf: null, corr: null, stem: null, notes: [], open_: false,
    src: null, t0: 0, playing: false, pausedAt: 0, ended: false, waitingFor: null, paused: false,
    held: new Set(), T: 0, sounding: new Map(), flash: new Map(), fx: [], judge: null,
    codes: ROWS.a, pitches: [], shifts: [], start0: 0, stat: null, raf: 0, midi: null,

    async open(song) {
      this.song = song;
      this.open_ = true;
      if (typeof Preview !== 'undefined') Preview.stop(0.2);   // the list's highlight loop: not under the keys
      root.classList.add('on');
      // the song list goes away; the site's blurred album-cover wallpaper stays behind the keys
      this.hid = [...document.querySelectorAll('.screen.active')];
      this.hid.forEach((el) => { el.style.visibility = 'hidden'; });
      $p('#pn-title').textContent = song.title || song.id;
      this.stem = null; this.corr = null; this.T = 0;
      this.card('<h2>멜로디 불러오는 중</h2><p>처음 여는 곡은 보컬 음 추출에 몇 초 더 걸립니다.</p>');
      this.syncBar();
      this.connectMidi();
      try {
        AudioSys.unlock();        // inside the tap that opened the piano; Safari may still say no:
        await AudioSys.wake();    // never wait on it (the Start tap wakes it again)
        this.an = await api.get(`${API}/api/songs/${encodeURIComponent(song.id)}/analysis`, 30000);
        if (!this.an || !this.an.beats) throw new Error('분석 정보 불러오기 실패');
        this.buf = await AudioSys.load(song.id);
        if (!this.open_) return;
        this.prepare(P.stems[song.id]);
      } catch (e) {
        this.card(`<h2>건반 모드 실행 실패</h2><p>${esc(e.message || String(e))}</p><div class="row"><button class="primary" data-a="close">닫기</button></div>`);
      }
    },

    mono() {
      const b = this.buf;
      if (b.numberOfChannels === 1) return b.getChannelData(0);
      const l = b.getChannelData(0), r = b.getChannelData(1), x = new Float32Array(l.length);
      for (let i = 0; i < l.length; i++) x[i] = 0.5 * (l[i] + r[i]);
      return x;
    },

    prepare(want) {
      this.stop();
      const stem = C.pickStem(this.an, want);
      if (!stem) {
        this.card('<h2>멜로디 없음</h2><p>멜로디 분석 전에 만든 곡이라 음높이 정보가 없습니다. 곡 화면에서 다시 분석한 뒤 여세요.</p><div class="row"><button class="primary" data-a="close">닫기</button></div>');
        return;
      }
      // the sung melody: GAME's notes (AI) or the pitch-tracked ones; the old onset notes are the last resort
      const ok = (m) => m && (m.vocals || []).length >= 16;
      const pick = P.src === 'game' ? (ok(this.an.melody_game) ? this.an.melody_game : this.an.melody_v2)
        : (ok(this.an.melody_v2) ? this.an.melody_v2 : this.an.melody_game);
      // neither (songs made here): the analysis' own note onsets, checked against the audio
      this.srcUsed = !ok(pick) ? 'onset' : pick === this.an.melody_game ? 'game' : 'pyin';
      const an = Object.assign({}, this.an, { melody_v2: ok(pick) ? pick : null });
      const tracked = stem === 'vocals' && ok(pick);
      if (!tracked && (stem !== this.stem || !this.corr)) {
        const full = C.buildMelody(an, stem, 'hard');
        C.refinePitches(full, this.mono(), this.buf.sampleRate);
        this.corr = new Map(full.map((n) => [n.t, n.p]));
      }
      this.stem = stem; this.tracked = tracked;
      const notes = C.buildMelody(an, stem, P.diff);
      if (!tracked && this.corr) for (const n of notes) if (this.corr.has(n.t)) n.p = this.corr.get(n.t);
      /* 쉬운 조: the song's key from its whole melody; only what is played moves to C major (A minor for a
         minor key), the key with no sharps or flats. The song is left as it is and every key sounds its
         original pitch (key - T), like a transposing instrument, so nothing heard clashes with the song */
      const keySrc = C.buildMelody(an, stem, 'hard');
      if (!tracked && this.corr) for (const n of keySrc) if (this.corr.has(n.t)) n.p = this.corr.get(n.t);
      this.key = C.guessKey(keySrc);
      const T = (((this.key.minor ? 9 : 0) - this.key.tonic) % 12 + 18) % 12 - 6;   // -6..+5: the smaller move
      this.T = 0;
      if (P.easy && T) { this.T = T; for (const n of notes) n.p += T; }
      if (P.hands === 'midi' || P.hands === 'solfa') return this.prepareMidi(notes, stem, tracked);
      this.codes = LAYOUTS[P.hands].keys;
      const K = this.codes.length;
      const L = C.layoutKeys(notes, K, P.diff === 'easy');
      this.notes = notes; this.pitches = L.pitches; this.shifts = L.shifts;
      // a tune with fewer pitches than keys sits in the middle of the eight
      this.start0 = L.pitches.length < K ? Math.floor((K - L.pitches.length) / 2) : 0;
      this.syncBar();
      this.layout();
      this.reset();
      this.loop();
      const s = C.stats(this.notes);
      const best = BESTP[this.bestKey()];
      this.card(`<h2>${esc(typeof cleanTitle === 'function' ? cleanTitle(this.song.title || '') : this.song.title || '')}</h2>
        <p>${STEM_KO[stem] || stem} 멜로디 ${s.count}음 · 초당 ${s.nps.toFixed(1)}음 (가장 빠른 곳 ${s.peak.toFixed(1)})</p>
        <p>이 곡에 나오는 음 ${this.pitches.length}개를 낮은 음부터 ${P.hands === 'one' ? "<kbd>A</kbd> ~ <kbd>'</kbd> (한 손)" : '<kbd>A</kbd><kbd>S</kbd><kbd>D</kbd><kbd>F</kbd> <kbd>J</kbd><kbd>K</kbd><kbd>L</kbd><kbd>;</kbd>'}에 배치. ${{ game: 'GAME 모델로 추출한 멜로디.', pyin: '음높이 추적으로 추출한 멜로디.', onset: '분리한 소리에서 추출해 원곡으로 다시 맞춘 멜로디.' }[this.srcUsed]}</p>
        ${this.shifts.length ? `<p>음이 건반보다 많아 쉬는 구간에서 배열이 ${this.shifts.length}번 이동합니다 (미리 선으로 표시).</p>` : ''}
        ${this.midi && this.midi.size ? '<p>디지털 피아노는 원래 음 그대로 연주.</p>' : ''}
        ${!tracked && stem === 'vocals' ? '<p class="warn">보컬 정밀 분석이 없는 곡이라 음이 부정확할 수 있습니다.</p>' : ''}
        ${this.keyLine()}
        ${best ? `<p>최고 기록 ${best.acc.toFixed(1)}%</p>` : ''}
        <div class="row"><button class="primary" data-a="start">시작 <kbd>Space</kbd></button><button data-a="close">닫기</button></div>`);
    },

    /* the digital piano: real pitches. The whole tune moves by octaves (all together, so no interval
       changes) to where most of it is on the keyboard; a note still off the keyboard is left out. */
    prepareMidi(all, stem, tracked) {
      const solfa = P.hands === 'solfa';
      const [lo, hi] = solfa ? [SOLFA_LO, SOLFA_HI] : RANGES[P.range];
      let shift = 0, most = -1;
      for (const o of [0, -12, 12, -24, 24, -36, 36]) {
        const c = all.filter((n) => n.p + o >= lo && n.p + o <= hi).length;
        if (c > most) { most = c; shift = o; }
      }
      // 계이름 건반: a note off the 49 keys keeps its name (도 stays 도) and moves by an octave onto them
      let folded = 0;
      if (solfa) {
        for (const n of all) {
          let p = n.p + shift;
          while (p < lo) p += 12;
          while (p > hi) p -= 12;
          if (p !== n.p + shift) folded++;
          n.fold = p - (n.p + shift);
        }
      }
      const notes = all.filter((n) => solfa || (n.p + shift >= lo && n.p + shift <= hi));
      notes.forEach((n, i) => { n.p0 = n.p; n.p += shift + (n.fold || 0); n.i = i; n.w = 0; n.k = 0; });
      this.notes = notes; this.shifts = []; this.start0 = 0; this.codes = [];
      this.pitches = [...new Set(notes.map((n) => n.p))].sort((a, b) => a - b);
      this.syncBar(); this.layout(); this.reset(); this.loop();
      const s = C.stats(notes), best = BESTP[this.bestKey()], out = all.length - notes.length;
      if (solfa) {
        this.card(`<h2>${esc(typeof cleanTitle === 'function' ? cleanTitle(this.song.title || '') : this.song.title || '')}</h2>
          <p>${STEM_KO[stem] || stem} 멜로디 ${s.count}음, 49건반(도2 ~ 도6)에 원래 높이로 배치.</p>
          <p>컴퓨터 키는 계이름. <kbd>A</kbd> 도 <kbd>S</kbd> 레 <kbd>D</kbd> 미 <kbd>F</kbd> 파 <kbd>G</kbd> 솔 <kbd>H</kbd> 라 <kbd>J</kbd> 시,
          윗줄 <kbd>W</kbd> <kbd>E</kbd> <kbd>T</kbd> <kbd>Y</kbd> <kbd>U</kbd> 는 반음(#). 옥타브 무관, <kbd>A</kbd>는 모든 높이의 도.</p>
          ${shift ? `<p>건반 범위에 맞춰 멜로디 전체를 ${Math.abs(shift / 12)}옥타브 ${shift > 0 ? '올림' : '내림'}.</p>` : ''}
          ${folded ? `<p>49건반 밖의 ${folded}음은 계이름 유지, 옥타브만 이동.</p>` : ''}
          ${this.midi && this.midi.size ? '<p>디지털 피아노는 화면의 높이 그대로 연주.</p>' : ''}
          ${!tracked && stem === 'vocals' ? '<p class="warn">보컬 정밀 분석이 없는 곡이라 음이 부정확할 수 있습니다.</p>' : ''}
          ${this.keyLine()}
          ${best ? `<p>최고 기록 ${best.acc.toFixed(1)}%</p>` : ''}
          <div class="row"><button class="primary" data-a="start">시작 <kbd>Space</kbd></button><button data-a="close">닫기</button></div>`);
        return;
      }
      const midiOn = this.midi && this.midi.size;
      const lowN = this.pitches.length ? noteName(this.pitches[0]) : '', highN = this.pitches.length ? noteName(this.pitches[this.pitches.length - 1]) : '';
      this.card(`<h2>${esc(typeof cleanTitle === 'function' ? cleanTitle(this.song.title || '') : this.song.title || '')}</h2>
        <p>${STEM_KO[stem] || stem} 멜로디 ${s.count}음을 ${P.range}건반(${noteName(lo)} ~ ${noteName(hi)}) 피아노에 원래 음 그대로 배치. 음역 ${lowN} ~ ${highN}, 음 ${this.pitches.length}개.</p>
        ${shift ? `<p>건반 범위에 맞춰 멜로디 전체를 ${Math.abs(shift / 12)}옥타브 ${shift > 0 ? '올림' : '내림'}. 음정 간격 유지.</p>` : ''}
        ${out ? `<p>건반 밖의 음 ${out}개 제외.</p>` : ''}
        <p>${midiOn ? `${esc([...this.midi].join(', '))} 연결됨. 내려오는 건반을 그대로 연주하세요.` : '연결된 디지털 피아노 없음. USB로 연결하면 바로 인식합니다 (Chrome, Edge. Safari는 MIDI 미지원). 화면 건반도 입력됩니다.'}</p>
        ${!tracked && stem === 'vocals' ? '<p class="warn">보컬 정밀 분석이 없는 곡이라 음이 부정확할 수 있습니다.</p>' : ''}
        ${this.keyLine()}
        ${best ? `<p>최고 기록 ${best.acc.toFixed(1)}%</p>` : ''}
        <div class="row"><button class="primary" data-a="start">시작 <kbd>Space</kbd></button><button data-a="close">닫기</button></div>`);
    },

    keyLine() {
      if (!P.easy || !this.key) return '';
      const K = ['다', '올림다', '라', '내림마', '마', '바', '올림바', '사', '내림가', '가', '내림나', '나'];
      const to = this.key.minor ? '가단조' : '다장조';
      return this.T ? `<p>치는 건반만 ${to} 자리로 옮김 (원래 ${K[this.key.tonic]}${this.key.minor ? '단조' : '장조'}, ${Math.abs(this.T)}반음). 노래와 건반 소리는 원래 그대로.</p>`
        : `<p>원래 ${to}라 그대로.</p>`;
    },
    bestKey() { return `${this.song.id}|${this.stem}|${this.srcUsed}|${P.hands}${P.hands === 'midi' ? P.range : P.hands === 'solfa' ? '49' : ''}|${P.diff}${P.easy ? '|easy' : ''}`; },

    reset() {
      for (const n of this.notes) { n.hit = null; n.miss = false; }
      this.stat = { perfect: 0, great: 0, good: 0, miss: 0, wrong: 0, combo: 0, maxCombo: 0, score: 0, devs: [] };
      this.pausedAt = 0; this.ended = false; this.waitingFor = null; this.judge = null; this.fx = [];
    },

    syncBar() {
      const mel = (this.an && this.an.melody) || {};
      $p('#pn-stem').innerHTML = ['vocals', 'piano', 'guitar', 'other'].filter((k) => (mel[k] || []).length >= 8 || (k === 'vocals' && this.an && this.an.melody_v2))
        .map((k) => `<button data-v="${k}" class="${k === this.stem ? 'on' : ''}">${{ vocals: '보컬', piano: '피아노', guitar: '기타', other: '신스' }[k]}</button>`).join('');
      const both = this.an && this.an.melody_game && this.an.melody_v2;
      $p('#pn-src').innerHTML = both ? `<button data-v="game" class="${this.srcUsed === 'game' ? 'on' : ''}">정밀 추출</button><button data-v="pyin" class="${this.srcUsed === 'pyin' ? 'on' : ''}">기존</button>` : '';
      $p('#pn-src').style.display = both ? '' : 'none';
      root.querySelectorAll('#pn-hands button').forEach((b) => b.classList.toggle('on', b.dataset.v === P.hands));
      root.querySelectorAll('#pn-easy button').forEach((b) => b.classList.toggle('on', +b.dataset.v === (P.easy ? 1 : 0)));
      root.querySelectorAll('#pn-range button').forEach((b) => b.classList.toggle('on', +b.dataset.v === P.range));
      $p('#pn-range').style.display = P.hands === 'midi' ? '' : 'none';
      root.querySelectorAll('#pn-diff button').forEach((b) => b.classList.toggle('on', b.dataset.v === P.diff));
      $p('#pn-wait').classList.toggle('on', !!P.wait);
    },

    card(html) { $p('#pn-mid').innerHTML = html ? `<div class="pn-card pause-box glass">${html}</div>` : ''; },

    /* --------------------------------------------------------- song clock */
    now(perf = performance.now()) { return this.playing ? Clock.at(perf) - this.t0 : this.pausedAt; },
    play(from) {
      const ctx = AudioSys.ctx;
      this.stopSrc();
      const lead = from < 0 ? -from : 0, off = Math.max(0, from);
      const when = ctx.currentTime + 0.06 + lead;
      const s = ctx.createBufferSource();
      s.buffer = this.buf; s.connect(AudioSys.music);
      AudioSys.music.gain.value = S.music;
      s.start(when, off);
      s.onended = () => { if (this.src === s && this.playing && this.now() >= this.buf.duration - 0.05) this.finish(); };
      this.src = s;
      Clock.reset(); Clock.sync();
      // Clock.at() is the context time being heard; position p is heard at when + (p - off)
      this.t0 = when - off;
      this.playing = true;
    },
    stopSrc() { if (this.src) { try { this.src.onended = null; this.src.stop(); } catch (_) { /* fine */ } this.src = null; } },
    pause() { if (!this.playing) return; this.pausedAt = this.now(); this.playing = false; this.stopSrc(); },
    stop() { this.pause(); this.playing = false; },

    start() {
      this.card(''); this.paused = false;
      this.reset();
      AudioSys.unlock();   // inside the Start tap / key
      const first = this.notes[0] ? this.notes[0].t : 0;
      this.play(Math.min(0, first - 2.5));   // a lead-in when the tune starts right away
      this.loop();
    },
    togglePause() {
      if (this.ended || !this.notes.length) return;
      if (this.playing) {
        this.pause(); this.paused = true;
        this.card('<h2>일시정지</h2><div class="row"><button class="primary" data-a="resume">계속 <kbd>Space</kbd></button><button data-a="restart">처음부터</button><button data-a="close">닫기</button></div>');
      } else if (this.paused) { this.paused = false; this.card(''); this.play(this.pausedAt - 1.5); }
    },

    finish() {
      if (this.ended) return;
      this.ended = true; this.playing = false; this.stopSrc();
      const s = this.stat, n = this.notes.length;
      const acc = n ? 100 * s.score / n : 0;
      const key = this.bestKey(), prev = BESTP[key];
      if (!prev || acc > prev.acc) { BESTP[key] = { acc, at: Date.now() }; Rec.changed(); }
      const dv = s.devs.length ? s.devs.reduce((a, b) => a + b, 0) / s.devs.length * 1000 : 0;
      this.card(`<h2>결과</h2><div class="big">${acc.toFixed(1)}%</div>
        <table><tr><td style="color:#64d2ff">PERFECT</td><td>${s.perfect}</td></tr><tr><td style="color:#30d158">GREAT</td><td>${s.great}</td></tr>
        <tr><td style="color:#ffd60a">GOOD</td><td>${s.good}</td></tr><tr><td style="color:#ff453a">놓침</td><td>${s.miss}</td></tr>
        <tr><td>틀린 건반</td><td>${s.wrong}</td></tr><tr><td>최대 콤보</td><td>${s.maxCombo}</td></tr>
        <tr><td>평균 타이밍</td><td>${dv >= 0 ? '+' : ''}${dv.toFixed(0)}ms ${Math.abs(dv) > 15 ? (dv > 0 ? '(늦게)' : '(일찍)') : ''}</td></tr></table>
        ${prev && acc > prev.acc ? '<p>최고 기록 갱신</p>' : ''}
        <div class="row"><button class="primary" data-a="restart">다시 <kbd>Enter</kbd></button><button data-a="close">닫기</button></div>`);
    },

    close() {
      this.open_ = false; this.stop(); this.paused = false;
      cancelAnimationFrame(this.raf); this.raf = 0;
      for (const m of [...Tone.voices.keys()]) Tone.off(m);
      root.classList.remove('on');
      (this.hid || []).forEach((el) => { el.style.visibility = ''; });
    },

    /* --------------------------------------------------------- keys */
    col(n) { return this.start0 + n.k; },                 // the key a note is on
    windowAt(t) {                                         // the window in force at song time t
      let w = this.notes.length ? this.notes[0].w : 0;
      for (const s of this.shifts) { if (s.t - 0.25 <= t) w = s.to; else break; }
      return w;
    },
    pitchOfKey(i, t) { const p = this.pitches[this.windowAt(t) + i - this.start0]; return p == null ? null : p; },

    // i: key index (computer keys / screen), or null with a MIDI pitch m
    press(i, m, perf, how) {
      const id = how === 'midi' ? 'm' + m : how === 'solfa' ? 's' + m : 'k' + i;
      if (this.held.has(id)) return;
      this.held.add(id); if (i != null) this.flash.set(i, performance.now());
      const n = this.judgePress(i, m, perf, how);
      const snd = n ? n.p : m != null ? m : this.pitchOfKey(i, this.now(perf));
      this.sounding.set(id, snd);
      Tone.on(snd == null ? snd : snd - this.T);   // heard at the song's own pitch
    },
    release(i, m, how) {
      const id = how === 'midi' ? 'm' + m : how === 'solfa' ? 's' + m : 'k' + i;
      this.held.delete(id);
      const snd = this.sounding.get(id); this.sounding.delete(id);
      if (snd != null) Tone.off(snd - this.T);
    },
    matches(n, i, m, how) {
      if (how === 'solfa') return ((n.p - m) % 12 + 12) % 12 === 0;   // the same name, any octave
      return m != null ? n.p === m : this.col(n) === i;
    },
    judgePress(i, m, perf, how) {
      if (!this.notes.length || this.ended) return null;
      if (this.waitingFor) {
        const n = this.waitingFor;
        if (this.matches(n, i, m, how)) { this.waitingFor = null; this.grade(n, 0); this.play(n.t); return n; }
        this.stat.wrong++; this.stat.combo = 0;
        this.judge = { text: `${this.keyName(n)} 입력`, color: '#ff9f0a', at: performance.now() };
        return null;
      }
      if (!this.playing) return null;
      const t = this.now(perf) - S.offset / 1000;
      let best = null, near = null;
      for (const n of this.notes) {
        if (n.t - t > 0.4) break;
        if (n.hit || n.miss) continue;
        const d = Math.abs(n.t - t);
        if (d <= LATE && this.matches(n, i, m, how) && (!best || d < Math.abs(best.t - t))) best = n;
        if (d <= WRONG_NEAR && (!near || d < Math.abs(near.t - t))) near = n;
      }
      if (best) { this.grade(best, t - best.t); return best; }
      if (near) { this.stat.wrong++; this.stat.combo = 0; this.judge = { text: '틀림', color: '#ff453a', at: performance.now() }; }
      return null;
    },
    grade(n, dt) {
      const j = JUDGE.find((x) => Math.abs(dt) <= x.win) || JUDGE[2];
      n.hit = j.id;
      const s = this.stat;
      s[j.id]++; s.score += j.val; s.combo++; s.maxCombo = Math.max(s.maxCombo, s.combo);
      if (!P.wait) s.devs.push(dt);
      this.judge = { text: j.name, color: j.color, at: performance.now() };
      this.fx.push({ i: this.col(n), p: n.p, at: performance.now(), color: j.color });
    },

    /* --------------------------------------------------------- input */
    connectMidi() {
      const el = $p('#pn-midi');
      if (this.midi) return this.showMidi();
      if (!navigator.requestMIDIAccess) { el.textContent = ''; return; }
      navigator.requestMIDIAccess().then((acc) => {
        const bind = () => {
          this.midi = new Set();
          acc.inputs.forEach((inp) => { inp.onmidimessage = (e) => this.onMidi(e); this.midi.add(inp.name); });
          this.showMidi();
          if (this.midi.size && !this.autoMidi) {
            this.autoMidi = true;
            if (P.hands !== 'midi') { P.hands = 'midi'; saveP(); if (this.an && this.buf && this.open_ && !this.playing) this.prepare(this.stem); }
          }
        };
        acc.onstatechange = bind; bind();
      }, () => { el.textContent = ''; });
    },
    showMidi() {
      const el = $p('#pn-midi');
      el.classList.toggle('ok', !!(this.midi && this.midi.size));
      el.textContent = this.midi && this.midi.size ? `MIDI 연결됨: ${[...this.midi].join(', ')}` : '';
    },
    onMidi(e) {
      if (!this.open_) return;
      const [stt, d1, d2] = e.data, cmd = stt & 0xf0;
      const ts = e.timeStamp || performance.now();   // on the performance.now() clock, like key events
      if (cmd === 0x90 && d2 > 0) this.press(null, d1, ts, 'midi');
      else if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) this.release(null, d1, 'midi');
    },
    onKey(e, down) {
      if (!this.open_) return;
      if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
      e.stopPropagation();
      if (P.hands === 'solfa' && SOLFA[e.code] != null && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const m = 60 + SOLFA[e.code];
        if (down && !e.repeat) this.press(null, m, e.timeStamp, 'solfa');
        if (!down) this.release(null, m, 'solfa');
        return;
      }
      const i = this.codes.indexOf(e.code);
      const cardUp = !!$p('#pn-mid').innerHTML;
      if (i >= 0 && !(cardUp && !this.waitingFor && !this.playing && down && e.code === 'Enter')) {
        e.preventDefault();
        if (down && !e.repeat) this.press(i, null, e.timeStamp, 'key');
        if (!down) this.release(i, null, 'key');
        return;
      }
      if (!down) return;
      if (e.code === 'Escape') { e.preventDefault(); if (this.playing) this.togglePause(); else this.close(); }
      else if (e.code === 'Enter' && this.skipTarget() != null) { e.preventDefault(); this.skip(); }
      else if (e.code === 'Space' || e.code === 'Enter') {
        e.preventDefault();
        const go = $p('[data-a=start],[data-a=resume],[data-a=restart]');
        if (go && (e.code === 'Space' || this.ended)) go.click(); else if (e.code === 'Space') this.togglePause();
      } else if (e.code === 'F3' || e.code === 'F4') { e.preventDefault(); P.speed = clamp(+(P.speed + (e.code === 'F4' ? 0.1 : -0.1)).toFixed(1), 0.4, 3); saveP(); }
    },

    /* --------------------------------------------------------- 간주 점프: a long stretch with nothing to play
       (intro, instrumental break) can be skipped to 2 s before the next note */
    skipTarget() {
      if (!this.playing || this.ended || this.waitingFor) return null;
      const t = this.now() - S.offset / 1000;
      const next = this.notes.find((n) => !n.hit && !n.miss && n.t > t);
      if (!next || next.t - t < 5) return null;
      const prev = [...this.notes].reverse().find((n) => n.t <= t);
      if (prev && t - prev.t < 0.6) return null;   // just played something: wait a moment
      return next.t - 2;
    },
    skip() {
      const to = this.skipTarget();
      if (to == null) return;
      this.play(to);
      this.judge = { text: '간주 점프', color: '#fff', at: performance.now() };
    },

    /* --------------------------------------------------------- drawing */
    layout() {
      const dpr = Math.min(2, devicePixelRatio || 1);
      const W = innerWidth, H = innerHeight;
      cv.width = W * dpr; cv.height = H * dpr;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (P.hands === 'midi' || P.hands === 'solfa') {   // a piano keyboard: white keys side by side, black keys between them
        const solfa = P.hands === 'solfa';
        const [lo, hi] = solfa ? [SOLFA_LO, SOLFA_HI] : RANGES[P.range];
        let whites = 0;
        for (let p = lo; p <= hi; p++) if (!isBlack(p)) whites++;
        const ww = Math.min(44, (W - 24) / whites), x0 = (W - ww * whites) / 2;
        const keys = new Map();
        let wi = 0;
        for (let p = lo; p <= hi; p++) {
          if (isBlack(p)) keys.set(p, { x: x0 + wi * ww - ww * 0.3, w: ww * 0.6, black: true });
          else { keys.set(p, { x: x0 + wi * ww, w: ww, black: false }); wi++; }
        }
        const kb = Math.min(150, Math.max(80, H * 0.16));
        this.L = { W, H, piano: true, solfa, keys, kb, hitY: H - kb, fl: x0, fr: x0 + ww * whites };
        return;
      }
      const split = LAYOUTS[P.hands].split, gap = split ? 26 : 0;
      const K = this.codes.length;
      const kw = Math.min(110, (W - 40 - gap) / K);
      let x = (W - (kw * K + gap)) / 2;
      const keys = [];
      this.codes.forEach((code, i) => {
        if (split && i === split) x += gap;         // left hand | right hand
        keys.push({ x, w: kw, code }); x += kw;
      });
      const kb = Math.min(150, Math.max(90, H * 0.17));
      this.L = { W, H, kw, keys, kb, hitY: H - kb };
    },

    loop() {
      cancelAnimationFrame(this.raf);
      const tick = () => {
        if (!this.open_) return;
        if (this.playing) Clock.sync();
        this.update();
        this.draw();
        this.raf = requestAnimationFrame(tick);
      };
      this.raf = requestAnimationFrame(tick);
    },

    update() {
      if (!this.playing || this.ended) return;
      const t = this.now() - S.offset / 1000;
      for (const n of this.notes) {
        if (n.t > t) break;
        if (n.hit || n.miss) continue;
        if (P.wait) {   // stop the song on the note until it is played
          this.pause(); this.pausedAt = n.t; this.waitingFor = n;
          return;
        }
        if (t - n.t > LATE) { n.miss = true; this.stat.miss++; this.stat.combo = 0; this.judge = { text: 'MISS', color: '#ff453a', at: performance.now() }; }
      }
      const last = this.notes[this.notes.length - 1];
      if (last && t > last.t + 2.5) this.finish();
    },

    draw() {
      const L = this.L; if (!L) return;
      if (L.piano) return this.drawPiano();
      const { W, H, keys, hitY, kb } = L;
      const now = performance.now();
      const t = this.now() - S.voffset / 1000;
      const pps = 220 * P.speed;
      const tint = (getComputedStyle(document.documentElement).getPropertyValue('--tint-rgb') || '10,132,255').trim();
      g.clearRect(0, 0, W, H);
      const fl = keys[0].x, fr = keys[keys.length - 1].x + keys[keys.length - 1].w;
      g.fillStyle = 'rgba(0,0,0,0.38)'; g.fillRect(fl, 0, fr - fl, hitY);
      // key columns; keys with no pitch right now are dim
      const wNow = this.windowAt(t);
      keys.forEach((k, i) => {
        const has = this.pitches[wNow + i - this.start0] != null;
        g.fillStyle = has ? (i % 2 ? 'rgba(255,255,255,0.03)' : 'rgba(255,255,255,0.055)') : 'rgba(0,0,0,0.35)';
        g.fillRect(k.x, 0, k.w, hitY);
      });
      // bar lines (downbeats only, faint)
      if (this.an && this.an.beats) {
        const ph = this.an.downbeat_phase || 0;
        this.an.beats.forEach((b, i) => {
          if ((i - ph) % 4) return;
          const y = hitY - (b - t) * pps;
          if (y >= 0 && y <= hitY) { g.fillStyle = 'rgba(255,255,255,0.07)'; g.fillRect(fl, y, fr - fl, 1); }
        });
      }
      // where the row slides: a line coming down, with the direction
      g.textAlign = 'center'; g.textBaseline = 'middle';
      for (const s of this.shifts) {
        const y = hitY - (s.t - 0.25 - t) * pps;
        if (y < -20 || y > hitY + 2) continue;
        g.fillStyle = 'rgba(255,214,10,0.85)'; g.fillRect(fl, y - 1, fr - fl, 3);
        g.font = `800 15px ${FONT}`; g.fillStyle = '#ffd60a';
        const up = s.to > s.from;
        g.fillText(up ? `▲ 배열이 ${s.to - s.from}칸 위로` : `▼ 배열이 ${s.from - s.to}칸 아래로`, (fl + fr) / 2, y - 14);
      }
      // notes
      const next = this.notes.find((n) => !n.hit && !n.miss);
      for (const n of this.notes) {
        const yTop = hitY - (n.end - t) * pps, yBot = hitY - (n.t - t) * pps;
        if (yBot < -10) break;
        if (yTop > hitY + 4) continue;
        const k = keys[this.col(n)]; if (!k) continue;
        const x = k.x + 3, w = k.w - 6, h = Math.max(14, yBot - yTop), r = Math.min(7, w / 3);
        g.fillStyle = n.hit ? 'rgba(255,255,255,0.14)' : n.miss ? 'rgba(255,69,58,0.45)' : `rgba(${tint},1)`;
        roundRect(g, x, yBot - h, w, h, r); g.fill();
        if (!n.hit && !n.miss) { g.fillStyle = 'rgba(255,255,255,0.45)'; g.fillRect(x, yBot - 4, w, 4); }
        if (n === next) { g.strokeStyle = '#fff'; g.lineWidth = 2; roundRect(g, x, yBot - h, w, h, r); g.stroke(); }
      }
      g.fillStyle = 'rgba(255,255,255,0.55)'; g.fillRect(fl, hitY - 1, fr - fl, 2);
      // keyboard: one key per pitch, labelled with its computer key; rows told apart by shade
      keys.forEach((k, i) => {
        const has = this.pitches[wNow + i - this.start0] != null;
        const down = this.held.has('k' + i), fa = this.flash.get(i), age = fa ? (now - fa) / 250 : 9;
        const target = next && this.col(next) === i && next.t - t < 0.9;
        let col = 'rgba(245,245,248,0.94)';
        if (!has) col = 'rgba(120,120,128,0.35)';
        if (target) col = `rgba(${tint},0.4)`;
        if (down || age < 1) col = `rgba(${tint},0.8)`;
        g.fillStyle = col;
        if (P.hands === 'one') {   // piano keys: side by side, a thin line between them
          roundRect(g, k.x + 0.5, hitY + 1, k.w - 1, kb - 2, 4); g.fill();
          g.fillStyle = 'rgba(0,0,0,0.25)'; g.fillRect(k.x, hitY + 1, 1, kb - 2);
        } else { roundRect(g, k.x + 1.5, hitY + 2, k.w - 3, kb - 4, 7); g.fill(); }
        g.fillStyle = has ? 'rgba(0,0,0,0.62)' : 'rgba(255,255,255,0.35)';
        g.font = `800 ${Math.max(12, Math.min(24, k.w * 0.34))}px ${FONT}`;
        g.fillText(LABEL[k.code], k.x + k.w / 2, hitY + kb * 0.6);
      });
      // hit flashes
      this.fx = this.fx.filter((f) => now - f.at < 350);
      for (const f of this.fx) {
        const k = keys[f.i]; if (!k) continue;
        const a = 1 - (now - f.at) / 350;
        g.globalAlpha = a; g.fillStyle = f.color;
        g.fillRect(k.x - 3, hitY - 40 * a - 4, k.w + 6, 6);
        g.globalAlpha = 1;
      }
      this.drawHud(W, hitY, fl, fr, now, tint);
    },

    // judgement, combo, accuracy, progress
    drawHud(W, hitY, fl, fr, now, tint) {
      const s = this.stat;
      g.textAlign = 'center'; g.textBaseline = 'middle';
      if (this.judge && now - this.judge.at < 700) {
        g.globalAlpha = 1 - Math.max(0, (now - this.judge.at - 400) / 300);
        g.fillStyle = this.judge.color; g.font = `800 30px ${FONT}`;
        g.fillText(this.judge.text, W / 2, hitY * 0.42);
        g.globalAlpha = 1;
      }
      if (s && (this.playing || this.paused || this.waitingFor || this.ended)) {
        const done = s.perfect + s.great + s.good + s.miss;
        g.textAlign = 'right'; g.fillStyle = '#fff'; g.font = `700 20px ${FONT}`;
        g.fillText(`${done ? (100 * s.score / done).toFixed(1) : '100.0'}%`, W - 22, 96);
        g.font = `600 13px ${FONT}`; g.fillStyle = 'rgba(235,235,245,0.6)';
        g.fillText(`콤보 ${s.combo} · 틀림 ${s.wrong} · 속도 ${P.speed.toFixed(1)} (F3/F4)`, W - 22, 120);
        g.textAlign = 'center';
        if (s.combo >= 5) { g.fillStyle = 'rgba(255,255,255,0.85)'; g.font = `800 44px ${FONT}`; g.fillText(s.combo, W / 2, hitY * 0.3); }
      }
      $p('#pn-skip').classList.toggle('on', this.skipTarget() != null);
      if (this.waitingFor) {
        g.fillStyle = '#ff9f0a'; g.font = `700 17px ${FONT}`;
        g.fillText(`기다리는 중: ${this.keyName(this.waitingFor)}`, W / 2, hitY * 0.55);
      }
      if (this.buf) {
        const pr = clamp(this.now() / this.buf.duration, 0, 1);
        g.fillStyle = 'rgba(255,255,255,0.12)'; g.fillRect(fl, hitY - 4, fr - fl, 2);
        g.fillStyle = `rgba(${tint},0.9)`; g.fillRect(fl, hitY - 4, (fr - fl) * pr, 2);
      }
    },

    // the key a note is played on, in words: its computer key, or its note name on a piano
    keyName(n) {
      if (P.hands === 'solfa') return `${NOTE_KO[n.p % 12]} (${pcLetter(n.p)})`;
      return P.hands === 'midi' ? noteName(n.p) : LABEL[this.codes[this.col(n)]] || '';
    },

    /* the digital piano: the keyboard's white and black keys at the bottom, notes falling onto them */
    drawPiano() {
      const L = this.L, { W, H, keys, hitY, kb, fl, fr } = L;
      const now = performance.now();
      const t = this.now() - S.voffset / 1000;
      const pps = 220 * P.speed;
      const tint = (getComputedStyle(document.documentElement).getPropertyValue('--tint-rgb') || '10,132,255').trim();
      g.clearRect(0, 0, W, H);
      g.fillStyle = 'rgba(0,0,0,0.38)'; g.fillRect(fl, 0, fr - fl, hitY);
      // the song's pitches, as faint columns; a line at every C
      const inSong = new Set(this.pitches);
      for (const p of inSong) { const k = keys.get(p); if (k) { g.fillStyle = k.black ? 'rgba(255,255,255,0.03)' : 'rgba(255,255,255,0.05)'; g.fillRect(k.x, 0, k.w, hitY); } }
      for (const [p, k] of keys) if (p % 12 === 0) { g.fillStyle = 'rgba(255,255,255,0.09)'; g.fillRect(k.x, 0, 1, hitY); }
      if (this.an && this.an.beats) {
        const ph = this.an.downbeat_phase || 0;
        this.an.beats.forEach((b, i) => {
          if ((i - ph) % 4) return;
          const y = hitY - (b - t) * pps;
          if (y >= 0 && y <= hitY) { g.fillStyle = 'rgba(255,255,255,0.07)'; g.fillRect(fl, y, fr - fl, 1); }
        });
      }
      g.textAlign = 'center'; g.textBaseline = 'middle';
      const next = this.notes.find((n) => !n.hit && !n.miss);
      for (const n of this.notes) {
        const yTop = hitY - (n.end - t) * pps, yBot = hitY - (n.t - t) * pps;
        if (yBot < -10) break;
        if (yTop > hitY + 4) continue;
        const k = keys.get(n.p); if (!k) continue;
        const x = k.x + 1, w = k.w - 2, h = Math.max(12, yBot - yTop), r = Math.min(5, w / 3);
        g.fillStyle = n.hit ? 'rgba(255,255,255,0.14)' : n.miss ? 'rgba(255,69,58,0.45)' : `rgba(${tint},${k.black ? 0.78 : 1})`;
        roundRect(g, x, yBot - h, w, h, r); g.fill();
        if (!n.hit && !n.miss) {
          g.fillStyle = 'rgba(255,255,255,0.5)'; g.fillRect(x, yBot - 3, w, 3);
          if (w >= 14 && h >= 18) { g.fillStyle = 'rgba(255,255,255,0.92)'; g.font = `700 ${Math.round(Math.min(12, w * 0.45))}px ${FONT}`; g.fillText(NOTE_KO[n.p % 12], x + w / 2, yBot - 11); }
        }
        if (n === next) { g.strokeStyle = '#fff'; g.lineWidth = 2; roundRect(g, x, yBot - h, w, h, r); g.stroke(); }
      }
      g.fillStyle = 'rgba(255,255,255,0.55)'; g.fillRect(fl, hitY - 1, fr - fl, 2);
      // the keyboard: lit where held (a digital piano or the screen), tinted where the next note is
      const held = new Set([...this.held].filter((id) => id[0] === 'm').map((id) => +id.slice(1)));
      for (const [id, p] of this.sounding) if (id[0] === 's') held.add(p);   // a note-name key lights what it played
      const target = next && next.t - t < 0.9 ? next.p : null;
      for (const [p, k] of keys) {
        if (k.black) continue;
        g.fillStyle = held.has(p) ? `rgba(${tint},0.85)` : p === target ? `rgba(${tint},0.45)` : inSong.has(p) ? 'rgba(246,246,250,0.96)' : 'rgba(196,196,204,0.6)';
        roundRect(g, k.x + 0.5, hitY + 1, k.w - 1, kb - 2, 3); g.fill();
        if (L.solfa && k.w >= 10) {   // its note name (도 with its octave), and the computer key for that name
          g.fillStyle = p % 12 === 0 ? 'rgba(0,0,0,0.85)' : 'rgba(0,0,0,0.68)';
          g.font = `800 ${Math.round(Math.min(18, k.w * (p % 12 === 0 ? 0.3 : 0.36)))}px ${FONT}`;
          g.fillText(p % 12 === 0 ? noteName(p) : NOTE_KO[p % 12], k.x + k.w / 2, hitY + kb - 34);
          if (k.w >= 18) {
            g.fillStyle = 'rgba(0,0,0,0.4)'; g.font = `700 ${Math.round(Math.min(13, k.w * 0.3))}px ${FONT}`;
            g.fillText(pcLetter(p), k.x + k.w / 2, hitY + kb - 14);
          }
        } else if (p % 12 === 0 && k.w >= 12) {
          g.fillStyle = 'rgba(0,0,0,0.5)'; g.font = `700 ${Math.round(Math.min(12, k.w * 0.45))}px ${FONT}`;
          g.fillText(noteName(p), k.x + k.w / 2, hitY + kb - 12);
        }
      }
      for (const [p, k] of keys) {
        if (!k.black) continue;
        g.fillStyle = held.has(p) ? `rgba(${tint},1)` : p === target ? `rgba(${tint},0.7)` : inSong.has(p) ? '#3a3a46' : '#18181e';
        roundRect(g, k.x, hitY + 1, k.w, kb * 0.62, 2.5); g.fill();
        if (L.solfa && k.w >= 14) {
          g.fillStyle = 'rgba(255,255,255,0.72)'; g.font = `700 ${Math.round(Math.min(12, k.w * 0.42))}px ${FONT}`;
          g.fillText(pcLetter(p), k.x + k.w / 2, hitY + kb * 0.62 - 10);
        }
      }
      this.fx = this.fx.filter((f) => now - f.at < 350);
      for (const f of this.fx) {
        const k = keys.get(f.p); if (!k) continue;
        const a = 1 - (now - f.at) / 350;
        g.globalAlpha = a; g.fillStyle = f.color;
        g.fillRect(k.x - 2, hitY - 36 * a - 4, k.w + 4, 5);
        g.globalAlpha = 1;
      }
      this.drawHud(W, hitY, fl, fr, now, tint);
    },

    keyAt(x, y) {
      const L = this.L; if (!L || y < L.hitY) return -1;
      if (L.piano) return -1;
      return L.keys.findIndex((k) => x >= k.x && x < k.x + k.w);
    },
    pitchAt(x, y) {
      const L = this.L; if (!L || !L.piano || y < L.hitY) return null;
      if (y < L.hitY + L.kb * 0.62) for (const [p, k] of L.keys) if (k.black && x >= k.x && x < k.x + k.w) return p;
      for (const [p, k] of L.keys) if (!k.black && x >= k.x && x < k.x + k.w) return p;
      return null;
    },
  };

  function roundRect(c, x, y, w, h, r) {
    c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
  }

  /* ------------------------------------------------------------- wiring */
  addEventListener('keydown', (e) => Pn.onKey(e, true), true);
  addEventListener('keyup', (e) => Pn.onKey(e, false), true);
  addEventListener('resize', () => { if (Pn.open_) Pn.layout(); });
  const ptr = new Map();
  // pointer -> { i } (a computer-key column) or { m } (a piano key's pitch)
  const let_go = (o) => (o.m != null ? Pn.release(null, o.m, 'midi') : Pn.release(o.i, null, 'key'));
  cv.addEventListener('pointerdown', (e) => {
    const m = Pn.pitchAt(e.clientX, e.clientY), i = m == null ? Pn.keyAt(e.clientX, e.clientY) : -1;
    if (m == null && i < 0) return;
    if (ptr.has(e.pointerId)) up(e);   // this id's last lift was lost
    try { cv.setPointerCapture(e.pointerId); } catch (_) { /* not everywhere */ }
    if (m != null) { ptr.set(e.pointerId, { m }); Pn.press(null, m, e.timeStamp, 'midi'); } else { ptr.set(e.pointerId, { i }); Pn.press(i, null, e.timeStamp, 'key'); }
  });
  const up = (e) => { const o = ptr.get(e.pointerId); if (o) { ptr.delete(e.pointerId); let_go(o); } };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up); cv.addEventListener('lostpointercapture', up);
  // a lift sent somewhere else, or lost: no key stays down
  addEventListener('pointerup', up, true); addEventListener('pointercancel', up, true);
  ['touchend', 'touchcancel'].forEach((ev) => addEventListener(ev, (e) => {
    if (e.touches.length) return;
    for (const [id, o] of [...ptr]) { ptr.delete(id); let_go(o); }
  }, true));
  root.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const a = b.dataset.a;
    if (a === 'start' || a === 'restart') Pn.start();
    else if (a === 'resume') Pn.togglePause();
    else if (b.id === 'pn-skip') Pn.skip();
    else if (a === 'close' || b.id === 'pn-close') Pn.close();
    else if (b.parentElement.id === 'pn-stem') { P.stems[Pn.song.id] = b.dataset.v; saveP(); Pn.prepare(b.dataset.v); }
    else if (b.parentElement.id === 'pn-src') { P.src = b.dataset.v; saveP(); Pn.prepare(Pn.stem); }
    else if (b.parentElement.id === 'pn-easy') { P.easy = +b.dataset.v; saveP(); Pn.prepare(Pn.stem); }
    else if (b.parentElement.id === 'pn-hands') { P.hands = b.dataset.v; saveP(); Pn.prepare(Pn.stem); }
    else if (b.parentElement.id === 'pn-range') { P.range = +b.dataset.v; saveP(); Pn.prepare(Pn.stem); }
    else if (b.parentElement.id === 'pn-diff') { P.diff = b.dataset.v; saveP(); Pn.prepare(Pn.stem); }
    else if (b.id === 'pn-wait') { P.wait = P.wait ? 0 : 1; saveP(); Pn.syncBar(); }
    b.blur();
  });

  // a "건반으로" button next to 플레이 in the song panel
  const detail = document.getElementById('detail');
  const addButton = () => {
    const bar = detail && detail.querySelector('.d-actions');
    if (!bar || bar.querySelector('#btn-piano') || typeof selected === 'undefined' || !selected) return;
    const b = document.createElement('button');
    b.id = 'btn-piano'; b.textContent = '건반 모드'; b.title = '멜로디를 건반으로 연주';
    b.addEventListener('click', () => Pn.open(selected));
    bar.insertBefore(b, bar.querySelector('#btn-del') || null);
  };
  if (detail) { new MutationObserver(addButton).observe(detail, { childList: true, subtree: true }); addButton(); }
  window.PianoMode = Pn;
})();

