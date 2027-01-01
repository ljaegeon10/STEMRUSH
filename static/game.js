'use strict';
/* STEMRUSH — client: library UI, audio clock, gameplay, effects, results. */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const lerp = (a, b, t) => a + (b - a) * t;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/* Which computer makes the songs (YouTube search, stems on the GPU, charts):
   'local'  the STEMRUSH program on this computer (http://127.0.0.1:8765)
   'server' the server computer: PUBLIC_SERVER, open to everyone, or another one from a share link
            (https://<name>.trycloudflare.com/k/<code>)
   Nothing chosen yet: this computer if its program is running, else the server computer.
   ?pc=... in a link picks one and is kept. Opened from the program itself (/static/), it is that program. */
const PUBLIC_SERVER = 'https://server-desktop.tail6bdedb.ts.net:8443';
// the server computer moved (2026-12): a browser that kept the old address goes to the new one
const OLD_SERVER = /^https:\/\/jaegeon-desktop\.tail90161f\.ts\.net(:\d+)?(\/|$)/;
try { if (OLD_SERVER.test(localStorage.getItem('stemrush.server') || '')) localStorage.setItem('stemrush.server', PUBLIC_SERVER); } catch (_) { /* private mode */ }
// raised when the page and the program must change together; the program says which page it needs
const PAGE_VERSION = 7;
// the page handed out by the public server itself (https://<server>/static/), for networks that block
// GitHub: that server is the one, always, whatever this browser chose before
// (under a path too: https://<server>/stemrush/static/, on port 443 for networks that block other ports)
const SELF_BASE = (location.pathname.match(/^(.*?)\/static\//) || [])[1];
const SELF_HOSTED = SELF_BASE !== undefined && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname);
/* A challenge link (the button on a player's Discord status, see Discord below):
   ?song=<YouTube id>&keys=4&diff=hard, and &mode=piano for the piano mode. Its song is on the public
   server, so this visit goes there, whatever this browser chose before (that choice is kept). */
const DARE = (() => {
  const u = new URL(location.href), q = u.searchParams;
  if (!q.has('song')) {   // back from connecting Discord: the challenge that was open before
    const kept = sessionStorage.getItem('stemrush.dare');
    sessionStorage.removeItem('stemrush.dare');
    if (!kept) return null;
    new URLSearchParams(kept).forEach((v, k) => q.set(k, v));
    return read(q);
  }
  const d = read(q);
  ['song', 'keys', 'diff', 'mode'].forEach((k) => q.delete(k));   // a refresh later is an ordinary visit
  history.replaceState(null, '', u.pathname + u.search + u.hash);
  return d;
  function read(q) {
    const d = { id: q.get('song') || '', keys: +q.get('keys'), diff: q.get('diff') || '', piano: q.get('mode') === 'piano' };
    if (!/^[\w-]{11}$/.test(d.id)) return null;
    if (![4, 5, 6, 7].includes(d.keys)) d.keys = 4;
    if (!['soeasy', 'easy', 'normal', 'hard', 'extreme'].includes(d.diff)) d.diff = 'normal';
    return d;
  }
})();
const PLACE = (() => {
  if (SELF_HOSTED) return { where: 'server', server: location.origin + SELF_BASE };
  const u = new URL(location.href), q = (u.searchParams.get('pc') || '').trim().replace(/\/+$/, '');
  if (q) {
    if (/^https:\/\//.test(q)) { localStorage.setItem('stemrush.server', q); localStorage.setItem('stemrush.where', 'server'); }
    else { localStorage.setItem('stemrush.pc', q.replace(/^http:\/\//, '')); localStorage.setItem('stemrush.where', 'local'); }
    u.searchParams.delete('pc');   // keep share codes out of the address bar and bookmarks
    history.replaceState(null, '', u.pathname + u.search + u.hash);
  }
  if (DARE) return { where: 'server', server: PUBLIC_SERVER };
  const w = localStorage.getItem('stemrush.where');
  return { where: w === 'server' || w === 'local' ? w : 'auto', server: localStorage.getItem('stemrush.server') || PUBLIC_SERVER };
})();
const LOCAL_API = (() => { const pc = localStorage.getItem('stemrush.pc') || '127.0.0.1:8765'; return /^https?:\/\//.test(pc) ? pc : 'http://' + pc; })();
let API = location.pathname.startsWith('/static/') && !SELF_HOSTED ? '' : PLACE.where === 'server' ? PLACE.server : LOCAL_API;
const ON_WEB = API !== '';
let ON_SERVER = ON_WEB && PLACE.where === 'server';
let pcProblem = '';
let PC_OK = false;   // the computer that makes the songs answered   // 'code': the server turned us down; 'wait': this computer's program never answered (permission prompt?)
const timeout = (ms) => {
  if (AbortSignal.timeout) return AbortSignal.timeout(ms);
  const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal;
};
// this computer's program picks the next free port when 8765 is taken: look at those too, all at once
async function findPc() {
  if (!ON_WEB) return true;
  const ask = (base, ms) => fetch(base + '/api/version', { signal: timeout(ms) })
    .then((r) => { if (r.status === 403) pcProblem = 'code'; return r.ok ? base : Promise.reject(); });
  const any = (list) => new Promise((res) => { let left = list.length; list.forEach((pr) => pr.then(res, () => { if (--left === 0) res(null); })); });
  if (PLACE.where === 'server') {   // a server from an old share link that is gone: the public one
    const server = await any([...new Set([API, PUBLIC_SERVER])].map((b) => ask(b, 10000)));
    if (server && server !== API) { API = server; localStorage.setItem('stemrush.server', server); }   // the library and the other games read it too
    return !!server;
  }
  const ports = [LOCAL_API, ...[8765, 8766, 8767, 8768, 8769].map((n) => 'http://127.0.0.1:' + n).filter((b) => b !== LOCAL_API)];
  const local = await any(ports.map((b) => ask(b, 2500)));
  if (local) {
    API = local;
    if (local !== LOCAL_API) localStorage.setItem('stemrush.pc', local.replace('http://', ''));
    return true;
  }
  // nothing running here: use the server computer. Also when 'this computer' was chosen: the program that
  // used to run on the old server PC is off since the move (2026-12), and a dead end helps no one
  {
    const server = await any([...new Set([PLACE.server, PUBLIC_SERVER])].map((b) => ask(b, 10000)));
    if (server) { API = server; ON_SERVER = true; return true; }
  }
  pcProblem = pcProblem || 'wait';
  return false;
}
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/* ------------------------------------------------------------------ settings */
const DEFAULTS = { speed: 4.0, offset: 0, voffset: 0, line: 0, music: 0.8, hit: 0.3, dim: 0.35, fx: 1, shake: 1, auto: 0, keys: 6, diff: 'normal', vocals: 1, mv: 1, mvblur: 16, ytp: 0, tap: -1, persp: 1, full: 1, glass: 1, gfx: 0, neon: 1, libList: 0, yt: 0, yoff: 0, picks: {}, skin: '', lpmv: 1, preview: 1, calm: 1 };
const S = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('stemrush.settings') || '{}'));
const saveSettings = () => localStorage.setItem('stemrush.settings', JSON.stringify(S));
// the music video behind the notes now comes from the server as a plain file (no YouTube player, which
// dropped frames), so it is on again, once, also for settings saved while it was off by default
if (!S.mvOnOnce) { S.mv = 1; S.mvOnOnce = 1; saveSettings(); }
const BEST = JSON.parse(localStorage.getItem('stemrush.best') || '{}');
const PIANO_BEST = JSON.parse(localStorage.getItem('stemrush.piano2.best') || '{}');   // piano.js's
const saveBest = () => Rec.changed();
/* Play records (best scores, the piano's bests) of a signed-in player are kept in the account's file on
   the server (game_saves/<account>/stemrush.json), not in the browser. The browser keeps them only for
   this computer's own program (no account), while signed out, or until a change has reached the server.
   Signing in puts this browser's and the account's together, best of each. */
const Rec = {
  on: false, sent: null, timer: 0,
  data() { return { best: BEST, piano: PIANO_BEST }; },
  keepHere() {
    try { localStorage.setItem('stemrush.best', JSON.stringify(BEST)); localStorage.setItem('stemrush.piano2.best', JSON.stringify(PIANO_BEST)); } catch (_) { /* full */ }
  },
  dropHere() { localStorage.removeItem('stemrush.best'); localStorage.removeItem('stemrush.piano2.best'); },
  changed() {
    this.keepHere();
    if (this.on) { clearTimeout(this.timer); this.timer = setTimeout(() => this.push(), 1500); }
  },
  async push() {
    const json = JSON.stringify(this.data());
    if (json === this.sent) { this.dropHere(); return; }
    try {
      const r = await net(API + '/api/games/stemrush/save', { method: 'PUT', headers: { ...Auth.headers(), 'Content-Type': 'application/json' }, body: JSON.stringify({ data: this.data() }) });
      if (r.ok) { this.sent = json; if (JSON.stringify(this.data()) === json) this.dropHere(); }
    } catch (_) { /* kept here; sent with the next change or visit */ }
  },
  async load() {
    if (!ON_SERVER || !Auth.token) return;
    try {
      const r = await net(API + '/api/games/stemrush/save', { headers: Auth.headers(), signal: timeout(10000) });
      if (!r.ok) return;
      const d = (await r.json()).data || {};
      for (const [k, v] of Object.entries(d.best || {})) if (v && (!BEST[k] || v.score > BEST[k].score)) BEST[k] = v;
      for (const [k, v] of Object.entries(d.piano || {})) if (v && (!PIANO_BEST[k] || v.acc > PIANO_BEST[k].acc)) PIANO_BEST[k] = v;
      this.on = true; this.sent = JSON.stringify({ best: d.best || {}, piano: d.piano || {} });
      await this.push();
      if (detailState.id) renderDetail();
    } catch (_) { /* the server is away: this browser's stay until the next visit */ }
  },
  // signing out: the account's records leave with it
  off() {
    if (!this.on) return;
    this.on = false; this.sent = null; clearTimeout(this.timer);
    for (const k of Object.keys(BEST)) delete BEST[k];
    for (const k of Object.keys(PIANO_BEST)) delete PIANO_BEST[k];
    this.dropHere();
  },
};
addEventListener('pagehide', () => { if (Rec.on) Rec.push(); });

const DEFAULT_KEYS = {
  4: ['KeyD', 'KeyF', 'KeyJ', 'KeyK'],
  5: ['KeyD', 'KeyF', 'Space', 'KeyJ', 'KeyK'],
  6: ['KeyS', 'KeyD', 'KeyF', 'KeyJ', 'KeyK', 'KeyL'],
  7: ['KeyS', 'KeyD', 'KeyF', 'Space', 'KeyJ', 'KeyK', 'KeyL'],
};
// S.keymaps holds the modes you changed; a mode never changed (or broken) uses the default
const keymap = (K) => { const m = S.keymaps && S.keymaps[K]; return Array.isArray(m) && m.length === K && new Set(m).size === K ? m : DEFAULT_KEYS[K]; };
const KEYMAPS = new Proxy({}, { get: (_, K) => keymap(+K) });
const KEY_NAMES = { Space: 'Space', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backslash: '\\', BracketLeft: '[', BracketRight: ']',
  Minus: '-', Equal: '=', Backquote: '`', ShiftLeft: 'L Shift', ShiftRight: 'R Shift', ControlLeft: 'L Ctrl', ControlRight: 'R Ctrl', AltLeft: 'L Alt', AltRight: 'R Alt',
  ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', CapsLock: 'Caps', Backspace: 'Back', IntlBackslash: '\\', Lang1: '한/영', Lang2: '한자' };
const keyName = (c) => KEY_NAMES[c] || c.replace(/^Key|^Digit/, '').replace(/^Numpad/, 'Num ');
const keyLabel = (c) => (c === 'Space' ? '␣' : keyName(c));
const FF = '"Pretendard Variable",Pretendard,-apple-system,"Apple SD Gothic Neo","Malgun Gothic",sans-serif';
const SRC = {
  k: { hi: '#c9efff', mid: '#64d2ff', lo: '#1f7fb0', name: '킥' },
  s: { hi: '#ffc4d1', mid: '#ff375f', lo: '#a3163a', name: '스네어' },
  h: { hi: '#ecd3fb', mid: '#bf5af2', lo: '#6b2a96', name: '하이햇' },
  b: { hi: '#ffe0b0', mid: '#ff9f0a', lo: '#a65e00', name: '베이스' },
  c: { hi: '#ffffff', mid: '#e5e5ea', lo: '#8e8e93', name: '심벌' },
  g: { hi: '#c8f5d4', mid: '#30d158', lo: '#13803a', name: '기타', mel: true },
  p: { hi: '#fffaf0', mid: '#ffe3a3', lo: '#b08a4e', name: '피아노', mel: true },
  o: { hi: '#d6d5ff', mid: '#7d7aff', lo: '#3634a3', name: '신스', mel: true },
  v: { hi: '#ffd5d2', mid: '#ff6961', lo: '#a8302a', name: '보컬', mel: true },
  x: { hi: '#f2f2f7', mid: '#aeaeb2', lo: '#58585e', name: '그 외' },
};
const STEM_SRC = { guitar: 'g', piano: 'p', other: 'o', vocals: 'v' };
const STEM_KO = { guitar: '기타', piano: '피아노', other: '신스와 그 밖의 악기', vocals: '보컬' };
const LEGEND = ['k', 's', 'h', 'b', 'g', 'p', 'o', 'v', 'x'];
let TOUCH = matchMedia('(pointer: coarse)').matches;
// a phone (not a tablet): touch screen whose short side is under 600 CSS px
const PHONE = matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 600;
addEventListener('pointerdown', (e) => { if (e.pointerType === 'touch') TOUCH = true; }, true);

/* Graphics quality (S.gfx): 0 automatic, 1 full, 2 light. Light turns off the liquid glass (an SVG filter
   per panel, redrawn whenever what is behind it moves), draws the playfield at a lower resolution and
   drops the blur layers and most particles while a song plays. Automatic starts light on a touch device
   with little memory or few cores, and switches to light for good on this device ('stemrush.perf') when
   frames keep coming late: while a song plays, or while a list is scrolled. */
const Perf = {
  auto: localStorage.getItem('stemrush.perf') === 'lite',
  get weak() {
    const mem = navigator.deviceMemory || 8, cores = navigator.hardwareConcurrency || 8;
    return matchMedia('(pointer: coarse)').matches && (mem <= 4 || cores <= 4);
  },
  get lite() { return S.gfx === 2 || (S.gfx !== 1 && (this.auto || this.weak)); },
  apply() {
    document.documentElement.classList.toggle('lite', this.lite);
    LiquidGlass.set(S.glass !== 0);   // only ever called after the page has loaded
    dispatchEvent(new Event('resize'));   // the playfield's resolution
  },
  // frame times: late frames (over 28 ms, under ~35 fps) in most of a stretch of 90 frames, twice in a row
  raf: 0, last: 0, n: 0, late: 0, strikes: 0, until: 0,
  watch(ms) {
    if (S.gfx !== 0 || this.lite) return;
    this.until = Math.max(this.until, performance.now() + ms);
    if (this.raf) return;
    const step = (ts) => {
      this.raf = 0;
      if (this.last && document.visibilityState === 'visible') {
        const d = ts - this.last;
        if (d < 250) { this.n++; if (d > 28) this.late++; }   // longer: the tab was away, not slow
      }
      this.last = ts;
      if (this.n >= 90) {
        this.strikes = this.late / this.n > 0.3 ? this.strikes + 1 : 0;
        this.n = this.late = 0;
        if (this.strikes >= 2) { this.goLite(); return; }
      }
      if (ts < this.until && !this.lite) this.raf = requestAnimationFrame(step);
      else { this.last = 0; this.n = this.late = 0; }
    };
    this.raf = requestAnimationFrame(step);
  },
  goLite() {
    this.auto = true; this.last = 0;
    localStorage.setItem('stemrush.perf', 'lite');
    this.apply();
    toast('이 기기에서 화면이 끊겨서 그래픽을 가볍게 바꿨어요. 설정 > 그래픽에서 바꿀 수 있어요', 4500);
  },
};
addEventListener('scroll', () => Perf.watch(1500), { capture: true, passive: true });
// how songs are played: 0 keyboard (the gear in the middle, song card beside it), 1 tap (the lanes
// across the whole screen, the song on one line at the top). Until picked: tap on touch screens.
if (S.tap !== 0 && S.tap !== 1) S.tap = TOUCH ? 1 : 0;

// "Song (Official MV) [가사/해석]" -> "Song"
function cleanTitle(t) {
  const junk = /(official|music\s*video|m\/?v|lyrics?|audio|visuali[sz]er|가사|자막|해석|발음|\bhd\b|\b4k\b)/i;
  let s = (t || '').replace(/[\[【「][^\]】」]*[\]】」]/g, (m) => (junk.test(m) ? ' ' : m))
    .replace(/[(（][^)）]*[)）]/g, (m) => (junk.test(m) ? ' ' : m));
  s = s.replace(/\s{2,}/g, ' ').trim();
  return s || t || '';
}
const songTitle = (s) => cleanTitle(s.track || s.title);
const songArtist = (s) => s.music_artist || s.artist || '';

// generated disc art when a song has no picture at all
function coverFallback(song, size = 256) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  let h = 7;
  for (const ch of song.title || '?') h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const h1 = h % 360, h2 = (h1 + 60 + ((h >> 9) % 100)) % 360;
  const lg = g.createLinearGradient(0, 0, size, size);
  lg.addColorStop(0, `hsl(${h1},70%,58%)`); lg.addColorStop(1, `hsl(${h2},65%,30%)`);
  g.fillStyle = lg; g.fillRect(0, 0, size, size);
  const rg = g.createRadialGradient(size * 0.3, size * 0.2, 0, size * 0.3, size * 0.2, size * 0.8);
  rg.addColorStop(0, 'rgba(255,255,255,0.35)'); rg.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = rg; g.fillRect(0, 0, size, size);
  g.globalAlpha = 0.92; g.fillStyle = '#fff';
  g.font = `800 ${Math.round(size * 0.3)}px ${FF}`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(cleanTitle(song.title || '?').trim().slice(0, 1).toUpperCase(), size / 2, size * 0.32);
  return c;
}
const coverVer = {};
// a YouTube song's own thumbnail: what is shown when the cover can't be had (the server restarting,
// the network), so the picture never turns into the drawn stand-in for a song that has one
const ytThumb = (s) => (s && (s.source === 'youtube' || /youtu/.test(s.url || '')) && /^[\w-]{11}$/.test(s.id)
  ? `https://i.ytimg.com/vi/${s.id}/hqdefault.jpg` : null);
// the pictures to try, best first: the cover, the thumbnail, the drawn one
const coverSrcs = (s) => [s.has_cover ? withAuth(`${API}/api/songs/${s.id}/cover?v=${coverVer[s.id] || 0}`) : null,
  ytThumb(s)].filter(Boolean);
const coverUrl = (s) => coverSrcs(s)[0] || coverFallback(s).toDataURL();
async function loadCover(song) {
  const list = coverSrcs(song);
  const twice = !!API && !!list[0]?.startsWith(API);
  if (twice) list.splice(1, 0, retryUrl(list[0]));   // the server's, once more after a moment
  for (const [i, src] of list.entries()) {
    if (twice && i === 1) await new Promise((r) => setTimeout(r, 1500));
    const img = new Image(); img.crossOrigin = 'anonymous'; img.referrerPolicy = 'no-referrer';
    img.src = src;
    try { await img.decode(); if (img.naturalWidth) return img; } catch (_) { /* the next one */ }
  }
  return coverFallback(song, 512);
}
// a cover from the server that didn't come (the tunnel dropped a moment) is asked once more before the next
const retryUrl = (u) => `${u}${u.includes('?') ? '&' : '?'}r=1`;
function discImg(img, song) {
  const first = coverUrl(song), next = [...coverSrcs(song).slice(1), coverFallback(song).toDataURL()];
  const tok = img.dataset.tok = String(Math.random());
  let again = !!API && first.startsWith(API);
  img.onerror = () => {
    if (again) { again = false; setTimeout(() => { if (img.dataset.tok === tok) img.src = retryUrl(first); }, 1500); return; }
    const u = next.shift(); if (!u) { img.onerror = null; return; } img.src = u;
  };
  img.src = first;
}
const DIFF_NAMES = { soeasy: 'So Easy', easy: 'Easy', normal: 'Normal', hard: 'Hard', extreme: 'Extreme' };
const DIFF_COLORS = { soeasy: '#ffd60a', easy: '#30d158', normal: '#64d2ff', hard: '#ff9f0a', extreme: '#ff375f' };
// charts made by people (osu!mania) are 'osu:<beatmap id>'; their name comes with the chart
const isImport = (d) => String(d).startsWith('osu:');
const diffName = (d, meta) => (isImport(d) ? (meta && meta.diff_name) || 'osu!mania' : DIFF_NAMES[d] || String(d));
const diffColor = (d) => (isImport(d) ? '#da8fff' : DIFF_COLORS[d] || '#ffffff');

/* charts made by people sit next to the song's own difficulty with the closest level and note
   density (the server works that out). Per song, key mode and difficulty you choose which one
   the play button plays: the generated chart or one of the linked imports. */
const pickKey = (sid, keys, tier) => `${sid}|${keys}|${tier}`;
const linkedImports = (imps, tier, keys = S.keys) => (imps || []).filter((r) => r.tier === tier && r.keys === keys);
function pickedImport(sid, imps, tier = S.diff) {
  const id = S.picks[pickKey(sid, S.keys, tier)];
  return id ? linkedImports(imps, tier).find((r) => String(r.id) === String(id)) || null : null;
}
const tierText = (r) => (r.tier_rel === 'harder' ? `${DIFF_NAMES[r.tier]}보다 어려움`
  : r.tier_rel === 'easier' ? `${DIFF_NAMES[r.tier]}보다 쉬움` : `${DIFF_NAMES[r.tier]}급`);
async function linkImported(sid, ids) {
  let imps;
  try { imps = await api.get(`${API}/api/songs/${sid}/imports?vocals=${S.vocals}`); } catch (_) { return; }
  const want = new Set(ids.map(String));
  const fresh = imps.filter((r) => want.has(String(r.id)) && r.tier);
  if (!fresh.length) return;
  for (const r of fresh) S.picks[pickKey(sid, r.keys, r.tier)] = String(r.id);
  const here = fresh.filter((r) => r.keys === S.keys);
  const show = here.find((r) => r.tier === S.diff) || here[0] || fresh[0];
  const keyNote = show.keys !== S.keys ? `${show.keys}K ` : '';
  S.keys = show.keys; S.diff = show.tier;
  saveSettings();
  if (selected && selected.id === sid) selectSong(sid);
  toast(fresh.length === 1 ? `"${show.version}" 채보를 ${keyNote}${DIFF_NAMES[show.tier]}에 연결`
    : `가져온 채보 ${fresh.length}개를 레벨이 비슷한 난이도에 연결`, 3500);
}
const icon = (id) => `<svg class="ic" aria-hidden="true"><use href="#i-${id}"/></svg>`;
const PAT_KO = { stairs: '계단', roll: '롤', trill: '트릴', spread: '펼치기', gather: '모으기', zigzag: '지그재그', cross: '교차', jack: '연타', jumptrill: '점프트릴', hold: '롱잡고 치기', chord: '동시치기', melody: '멜로디' };

const JUDGES = [
  { id: 'perfect', name: 'PERFECT', win: 0.042, val: 1.0, color: '#64d2ff' },
  { id: 'great', name: 'GREAT', win: 0.085, val: 0.7, color: '#30d158' },
  { id: 'good', name: 'GOOD', win: 0.13, val: 0.35, color: '#ffd60a' },
];
const MISS = { id: 'miss', name: 'MISS', val: 0, color: '#ff453a' };
const EARLY_MISS = 0.16;
const LEAD_IN = 2.6;
const LINE = { min: -18, max: 25 };   // how far the judgement line may be moved down / up, in hundredths of the screen's height
const fmtLine = (x) => (x > 0 ? '+' : '') + x;
const OFFSET_LIMIT = 300; // ms; Bluetooth headphones can need 150-250 ms
const fmtMs = (x) => `${x > 0 ? '+' : ''}${Math.round(x)}ms`;

/* ------------------------------------------------------------------ cover colour + wallpaper
   The UI tint is the liveliest colour of the selected cover, kept bright enough
   to read on dark glass. */
const DEFAULT_TINT = [10, 132, 255];
function pickTint(img) {
  const n = 28, c = document.createElement('canvas');
  c.width = c.height = n;
  const g = c.getContext('2d', { willReadFrequently: true });
  let d;
  try { g.drawImage(img, 0, 0, n, n); d = g.getImageData(0, 0, n, n).data; } catch (_) { return null; }
  const bins = Array.from({ length: 18 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i] / 255, gg = d[i + 1] / 255, b = d[i + 2] / 255;
    const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b), ch = mx - mn;
    const sat = mx ? ch / mx : 0;
    if (mx < 0.22 || sat < 0.28) continue;
    let h = mx === r ? ((gg - b) / ch) % 6 : mx === gg ? (b - r) / ch + 2 : (r - gg) / ch + 4;
    h = (h * 60 + 360) % 360;
    const bin = bins[Math.floor(h / 20)], w = sat * sat * mx;
    bin.w += w; bin.r += r * w; bin.g += gg * w; bin.b += b * w;
  }
  const best = bins.reduce((a, x) => (x.w > a.w ? x : a));
  if (best.w < 0.4) return null;
  let r = best.r / best.w, gg = best.g / best.w, b = best.b / best.w;
  // to HSL, clamp lightness / saturation, back to RGB
  const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
  let h = 0, sl = 0, l = (mx + mn) / 2;
  if (mx !== mn) {
    const ch = mx - mn;
    sl = ch / (1 - Math.abs(2 * l - 1));
    h = mx === r ? ((gg - b) / ch) % 6 : mx === gg ? (b - r) / ch + 2 : (r - gg) / ch + 4;
  }
  h = (h * 60 + 360) % 360; sl = clamp(sl, 0.55, 0.9); l = clamp(l, 0.56, 0.66);
  const k = (n2) => (n2 + h / 30) % 12, a = sl * Math.min(l, 1 - l);
  const f = (n2) => l - a * Math.max(-1, Math.min(k(n2) - 3, Math.min(9 - k(n2), 1)));
  return [f(0), f(8), f(4)].map((v) => Math.round(v * 255));
}
function applyTint(rgb) {
  const c = rgb || DEFAULT_TINT;
  const lum = (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
  document.documentElement.style.setProperty('--tint-rgb', c.join(','));
  document.documentElement.style.setProperty('--on-tint', lum > 0.62 ? '#1c1c1e' : '#ffffff');
}
const Wall = {
  els: [...document.querySelectorAll('#wall i')], cur: 0, key: null,
  set(song, url = song ? coverUrl(song) : null) {
    if (url === this.key) return;
    this.key = url;
    if (!url) { this.els.forEach((e) => e.classList.remove('on')); applyTint(null); return; }
    const img = new Image(); img.crossOrigin = 'anonymous';
    img.onload = async () => {
      if (this.key !== url) return;
      const baked = await this.bake(img);
      if (this.key !== url) { if (baked) URL.revokeObjectURL(baked); return; }
      this.cur ^= 1;
      const el = this.els[this.cur];
      if (el.dataset.blob) URL.revokeObjectURL(el.dataset.blob);
      el.dataset.blob = baked || '';
      el.style.backgroundImage = `url("${baked || url}")`;
      el.classList.toggle('baked', !!baked);
      el.classList.add('on');
      this.els[this.cur ^ 1].classList.remove('on');
      applyTint(pickTint(img));
    };
    // the cover not had this time: the next picture, for now (the song keeps its cover for next time;
    // it used to be marked as having none, and its cover was gone everywhere till a reload)
    img.onerror = () => {
      if (this.key !== url) return;
      const all = [...coverSrcs(song), coverFallback(song).toDataURL()], i = all.indexOf(url);
      if (i >= 0 && i + 1 < all.length) { this.key = null; this.set(song, all[i + 1]); }
    };
    img.src = url;
  },
  /* The wallpaper is the cover's colours, not the cover: the part of it a screen-shaped crop would show is
     averaged into a few patches (3 across, 2 down; turned on a tall screen), each a little greyer and half
     as bright (as #wall i's CSS filter did), and that handful of pixels is stretched over the screen, so
     the colours flow into each other with no shape of the picture left. Drawn once per song; nothing on
     the page blurs it again. null where the cover can't be read (the CSS blur of the cover does it then). */
  bake(img) {
    try {
      if (!img.naturalWidth) return Promise.resolve(null);
      const tall = innerHeight > innerWidth, C = tall ? 2 : 3, R = tall ? 3 : 2;
      const SW = C * 12, SH = R * 12;
      const a = document.createElement('canvas'); a.width = SW; a.height = SH;
      const ga = a.getContext('2d', { willReadFrequently: true });
      ga.imageSmoothingQuality = 'high';
      const iw = img.naturalWidth, ih = img.naturalHeight, want = innerWidth / innerHeight;
      let sw = iw, sh = ih;
      if (iw / ih > want) sw = ih * want; else sh = iw / want;   // background-size: cover
      ga.drawImage(img, (iw - sw) / 2, (ih - sh) / 2, sw, sh, 0, 0, SW, SH);
      const d = ga.getImageData(0, 0, SW, SH).data;
      const o = document.createElement('canvas'); o.width = C; o.height = R;
      const go = o.getContext('2d'), px = go.createImageData(C, R);
      for (let cy = 0; cy < R; cy++) for (let cx = 0; cx < C; cx++) {
        let r = 0, g = 0, b = 0;
        for (let y = cy * 12; y < cy * 12 + 12; y++) for (let x = cx * 12; x < cx * 12 + 12; x++) {
          const k = (y * SW + x) * 4; r += d[k]; g += d[k + 1]; b += d[k + 2];
        }
        r /= 144; g /= 144; b /= 144;
        const grey = 0.2126 * r + 0.7152 * g + 0.0722 * b, k = (cy * C + cx) * 4;
        px.data[k] = (grey + (r - grey) * 0.85) * 0.5;
        px.data[k + 1] = (grey + (g - grey) * 0.85) * 0.5;
        px.data[k + 2] = (grey + (b - grey) * 0.85) * 0.5;
        px.data[k + 3] = 255;
      }
      go.putImageData(px, 0, 0);
      // a size in between, smoothed, so the stretch to the screen is soft rather than straight-lined
      const m = document.createElement('canvas'); m.width = C * 8; m.height = R * 8;
      const gm = m.getContext('2d');
      gm.imageSmoothingQuality = 'high';
      gm.drawImage(o, 0, 0, m.width, m.height);
      return new Promise((done) => {
        try { m.toBlob((bl) => done(bl ? URL.createObjectURL(bl) : null), 'image/png'); } catch { done(null); }
      });
    } catch { return Promise.resolve(null); }   // a cover from elsewhere that can't be read
  },
};

/* ------------------------------------------------------------------ accounts (server computer)
   With a server computer everyone signs in, and each account's songs are kept on that computer:
   the same library from any browser. This computer's own program ("이 컴퓨터") needs no account. */
const CLIENT_ID = localStorage.getItem('stemrush.client') || (() => {
  const v = crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  localStorage.setItem('stemrush.client', v);
  return v;
})();
// WebKit (Safari, and every browser on iPhone / iPad) says "maybe" to Ogg Opus but can't always
// decode it in Web Audio: AAC there
const WEBKIT = /^((?!chrome|chromium|android|edg|firefox).)*safari/i.test(navigator.userAgent)
  || /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const AUDIO_FMT = !WEBKIT && /probably|maybe/.test(new Audio().canPlayType('audio/ogg; codecs="opus"')) ? 'opus' : 'm4a';
const Auth = {
  token: localStorage.getItem('stemrush.token') || '',
  name: localStorage.getItem('stemrush.user') || '',
  admin: false,   // may look after the other accounts (the server says so)
  waiters: [],
  headers() { return { 'X-Stemrush-Client': CLIENT_ID, ...(this.token ? { 'X-Stemrush-Token': this.token } : {}) }; },
  set(token, name) {
    this.token = token || ''; this.name = name || '';
    if (token) { localStorage.setItem('stemrush.token', token); localStorage.setItem('stemrush.user', name); }
    else { localStorage.removeItem('stemrush.token'); localStorage.removeItem('stemrush.user'); Rec.off(); }
  },
  // signed in (asks the server); otherwise shows the sign-in box and waits for it
  async ready() {
    if (this.token) {
      try {
        const r = await net(API + '/api/auth/me', { headers: this.headers(), signal: timeout(10000) });
        if (r.ok) { const j = await r.json(); this.name = j.name; this.admin = !!j.admin; Rec.load(); return true; }
        if (r.status !== 401) return true;   // the server is busy or odd: carry on, requests will say
      } catch (_) { return false; }
      this.set('', '');
    }
    return this.ask();
  },
  ask() {
    Start.set('login');
    $('#login-err').textContent = '';
    if (this.name) $('#login-name').value = this.name;
    return new Promise((res) => this.waiters.push(res));
  },
  async send(kind) {
    AudioSys.unlock();   // the tap that signs in also lets sound play (a new account goes straight to calibration)
    const name = $('#login-name').value.trim(), password = $('#login-pw').value;
    const err = $('#login-err'), btns = $$('#login button');
    if (!name || !password) { err.textContent = '이름과 비밀번호를 입력하세요'; return; }
    btns.forEach((b) => { b.disabled = true; });
    err.textContent = '';
    try {
      const r = await net(`${API}/api/auth/${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, password }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.detail || '로그인 실패');
      this.set(j.token, j.name);
      this.admin = !!j.admin;
      Rec.load();
      Full.auto();
      $('#login-pw').value = '';
      // not on Discord yet: the start screen stays, with the button for it
      Discord.ready = Discord.linked = false;
      await Discord.soon(Discord.load());
      const offer = Discord.offer, fresh = kind === 'signup';
      if (offer) {
        if (fresh) sessionStorage.setItem('stemrush.sync', '1');   // kept over the trip to Discord's page
        Start.set('go', j.name);
      } else Start.hide();
      if (fresh) {   // a new player: sync first, then songs
        toast(offer ? `가입 완료: ${j.name}` : `가입 완료: ${j.name}. 싱크 보정부터 합니다`, 3500);
        if (!offer) Calib.open('audio');
      } else toast(`${j.name} 로그인`);
      this.waiters.splice(0).forEach((f) => f(true));
    } catch (e) {
      err.textContent = e.message;
    } finally {
      btns.forEach((b) => { b.disabled = false; });
    }
  },
  async logout() {
    try { await net(API + '/api/auth/logout', { method: 'POST', headers: this.headers() }, false); } catch (_) { /* gone anyway */ }
    this.set('', '');
    location.reload();
  },
};
// pictures can't send headers: the session goes along in the address (?st=)
const withAuth = (url) => (ON_SERVER && Auth.token ? `${url}${url.includes('?') ? '&' : '?'}st=${encodeURIComponent(Auth.token)}` : url);
$('#login-form').addEventListener('submit', (e) => { e.preventDefault(); Auth.send($('#login-form').dataset.mode === 'signup' ? 'signup' : 'login'); });
// 로그인 / 새로 가입: one form, the tab says which
$$('.login-tabs button').forEach((b) => b.addEventListener('click', () => {
  const m = b.dataset.m, f = $('#login-form');
  f.dataset.mode = m;
  $$('.login-tabs button').forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-selected', x === b); });
  $('#login-go').textContent = m === 'signup' ? '가입하고 시작' : '로그인';
  $('#login-pw').autocomplete = m === 'signup' ? 'new-password' : 'current-password';
  $('#login-note').textContent = m === 'signup' ? '이름과 비밀번호를 정하세요. 가입하면 싱크 보정부터 합니다.' : '처음이면 위의 새로 가입을 누르세요.';
  $('#login-err').textContent = '';
  $('#login-name').focus();
}));

// fetch, once more if the connection dropped (the server computer is often far away, through a tunnel);
// still nothing: say so in words, not the browser's "NetworkError" / "Failed to fetch"
// requests to the server computer go out a few at a time: the tunnel (Tailscale Funnel) slowed to
// seconds and dropped some when a page asked for many at once (2026-12)
const Lane = { n: 0, max: 6, q: [] };
async function inLane(fn) {
  while (Lane.n >= Lane.max) await new Promise((r) => Lane.q.push(r));
  Lane.n++;
  let out = false;
  const free = () => { if (out) return; out = true; Lane.n--; const next = Lane.q.shift(); if (next) next(); };
  const t = setTimeout(free, 15000);   // one stuck in the tunnel doesn't hold the others back
  try { return await fn(); } finally { clearTimeout(t); free(); }
}
// The tunnel now and then drops its whole connection for 1-3 s, and every request on it with it (2026-12):
// a look (GET) is asked again for longer, the waits growing; anything else once, as before
async function net(url, opts = {}, again = true) {
  const method = (opts.method || 'GET').toUpperCase();
  const waits = !again ? [] : method === 'GET' || method === 'HEAD' ? [800, 1600, 3200, 6000] : [1200];
  for (let i = 0; ; i++) {
    try { return await (ON_SERVER && API && url.startsWith(API) ? inLane(() => fetch(url, opts)) : fetch(url, opts)); } catch (e) {
      if (e.name === 'AbortError' || e.name === 'TimeoutError') throw e;
      if (i < waits.length) { await new Promise((r) => setTimeout(r, waits[i])); continue; }
      throw netError();
    }
  }
}
// A whole file (sound, video), as a Blob. The tunnel also drops a connection halfway through a download
// (Firefox then says "Content-Length header of network response exceeds response Body"): the rest is
// asked for from where it broke off (Range), the waits growing like net's
async function netWhole(url, opts = {}, fail = '') {
  const parts = [], waits = [800, 1600, 3200, 6000];
  let got = 0, total = 0, type = '';
  for (let i = 0; ; i++) {
    const headers = new Headers(opts.headers || {});
    if (got) headers.set('Range', `bytes=${got}-`);
    const r = ON_SERVER ? await net(url, { ...opts, headers }) : await fetch(url, { ...opts, headers });
    if (got && r.status !== 206) { parts.length = 0; got = 0; total = 0; }   // the range was not kept: from the start
    if (!r.ok) throw new Error(fail || `HTTP ${r.status}`);
    if (!got) { total = +r.headers.get('Content-Length') || 0; type = r.headers.get('Content-Type') || ''; }
    try {
      if (!r.body || !r.body.getReader) { parts.push(await r.blob()); break; }
      const rd = r.body.getReader();
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        parts.push(value); got += value.length;
      }
      if (!total || got >= total) break;   // ended early without saying so: ask for the rest too
    } catch (e) {
      if (e.name === 'AbortError' || e.name === 'TimeoutError') throw e;
    }
    if (i >= waits.length) throw netError();
    await new Promise((res) => setTimeout(res, waits[i]));
  }
  return new Blob(parts, { type: type.split(';')[0] });
}
function netError() {
  return new Error(ON_SERVER
    ? '서버 컴퓨터 연결 끊김. 서버의 STEMRUSH가 켜져 있는지 확인하세요'
    : 'STEMRUSH 프로그램 연결 끊김. 프로그램이 켜져 있는지 확인하세요');
}

/* Before accounts, songs made with a server computer were kept in the browser (IndexedDB).
   Once signed in, they can be moved into the account; then the browser's copy goes. */
const Local = {
  db: null,
  open() {
    return this.db || (this.db = new Promise((res, rej) => {
      const r = indexedDB.open('stemrush', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('songs', { keyPath: 'id' }); r.result.createObjectStore('files'); };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
  },
  async run(store, mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode), q = fn(t.objectStore(store));
      t.oncomplete = () => res(q && 'result' in q ? q.result : undefined);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  },
  file(id, name) { return this.run('files', 'readonly', (st) => st.get(`${id}/${name}`)); },
  async list() { return (await this.run('songs', 'readonly', (st) => st.getAll())) || []; },
  async remove(id) {
    await this.run('songs', 'readwrite', (st) => st.delete(id));
    await this.run('files', 'readwrite', (st) => st.delete(IDBKeyRange.bound(`${id}/`, `${id}/\uffff`)));
  },
  async moveOne(m) {
    const put = async (part, body) => {
      if (body == null) return;
      const r = await net(`${API}/api/account/import/${encodeURIComponent(m.id)}?part=${part}`, { method: 'POST', headers: Auth.headers(), body });
      if (!r.ok) { let d = ''; try { d = (await r.json()).detail; } catch (_) { /* empty */ } throw new Error(d || `${part} ${r.status}`); }
    };
    const [an, audio, cover, thumb, imps] = await Promise.all(['analysis', 'audio', 'cover', 'thumb', 'imports'].map((n) => this.file(m.id, n)));
    if (!an || !audio) throw new Error('음원 또는 분석 정보 없음');
    await put('analysis', an);
    await put('audio', audio);
    await put('cover', cover);
    await put('thumb', thumb);
    if (imps && imps.length) await put('imports', JSON.stringify(imps));
    await put('meta', JSON.stringify(m));
    await this.remove(m.id);
  },
  // shown under the library while this browser still keeps songs
  async offer() {
    let list = [];
    try { if (window.indexedDB) list = await this.list(); } catch (_) { return; }
    let box = $('#local-move');
    if (!list.length) { if (box) box.remove(); return; }
    if (!box) {
      box = document.createElement('div');
      box.id = 'local-move'; box.className = 'local-move glass';
      $('#library').before(box);
    }
    box.innerHTML = `<span>이 브라우저에 저장된 곡 ${list.length}개. 계정으로 옮기면 다른 기기에서도 보입니다.</span><button type="button" class="primary">계정으로 옮기기</button>`;
    $('button', box).onclick = async (e) => {
      const b = e.currentTarget; b.disabled = true;
      let ok = 0; const bad = [];
      for (const m of list) {
        b.textContent = `옮기는 중 ${ok + bad.length + 1}/${list.length}`;
        try { await this.moveOne(m); ok++; } catch (err) { bad.push(`${songTitle(m)}: ${err.message}`); }
      }
      toast(bad.length ? `${ok}곡 이동, 실패: ${bad.join(', ')}` : `${ok}곡을 계정으로 이동`, bad.length ? 7000 : 3000);
      await loadLibrary();
      this.offer();
    };
  },
};

/* ------------------------------------------------------------------ api */
async function req(url, opts = {}) {
  if (ON_SERVER) opts = { ...opts, headers: { ...(opts.headers || {}), ...Auth.headers() } };
  // a new song or upload is not sent twice (it could start two jobs)
  const once = /\/api\/(analyze|upload)(\?|$)/.test(url) && (opts.method || 'GET').toUpperCase() === 'POST';
  const r = await net(url, opts, !once);
  if (!r.ok) {
    let msg = r.statusText;
    try { msg = (await r.json()).detail || msg; } catch (_) { /* empty */ }
    if (r.status === 401 && ON_SERVER) { Auth.set('', Auth.name); Auth.ask().then(() => loadLibrary()); }
    throw new Error(msg);
  }
  return r.json();
}
// the same look asked for again while the first is still on its way (a second tap, the list reloaded twice,
// a job watched twice) shares that answer instead of making the server work it out once more; each caller
// gets its own copy, so one changing it leaves the others' alone
const inflight = new Map();
const copyOf = (v) => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)));
const api = {
  get: (u, ms) => {
    let p = inflight.get(u);
    if (!p) {
      p = req(u, ms ? { signal: timeout(ms) } : {});
      inflight.set(u, p);
      const done = () => { if (inflight.get(u) === p) inflight.delete(u); };
      p.then(done, done);
    }
    return p.then(copyOf);
  },
  post: (u, body) => req(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  upload: (u, file) => req(u, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file }),
  del: (u) => req(u, { method: 'DELETE' }),
};

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}

function show(screen) {
  if (screen !== 'home') Preview.stop();
  $$('.screen').forEach((s) => s.classList.toggle('active', s.id === screen));
  if (screen === 'home') { setTimeout(() => Version.maybeReload(), 1500); Dare.run(); }
}

/* ------------------------------------------------------------------ updates
   An installed copy swaps in new files by itself (the launcher, see installer/Updater.cs). The page
   notices the new version and reloads, but only while it sits on the song list with nothing open,
   typed or being made, never in the middle of a song. */
const Version = {
  seq: null, pending: false, must: false,
  async check() {
    let v;
    try { v = await api.get(API + '/api/version'); } catch (_) { return; }
    if (this.seq == null) this.seq = v.seq;
    else if (v.seq !== this.seq) this.pending = true;
    // the program that makes the songs needs a newer page than this one: reload (it won't work as it is)
    if ((v.page || 0) > PAGE_VERSION) this.must = this.pending = true;
    this.maybeReload();
  },
  idle() {
    const open = ['settings', 'osu-modal'].some((id) => { const el = document.getElementById(id); return el && !el.classList.contains('hidden'); });
    const typing = document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
    return $('#home').classList.contains('active') && !open && !typing
      && !$('#jobs').children.length && $('#yt-results').classList.contains('hidden');
  },
  maybeReload() {
    if (!this.pending) return;
    if (this.must) {
      const tries = JSON.parse(sessionStorage.getItem('stemrush.reloads') || '[]').filter((t) => Date.now() - t < 600000);
      if (tries.length >= 2) { toast('새 버전 있음. Ctrl+F5 (휴대폰은 당겨서 새로고침)', 8000); this.pending = false; return; }
      if (!$('#home').classList.contains('active')) return;   // not in the middle of a song
      sessionStorage.setItem('stemrush.reloads', JSON.stringify([...tries, Date.now()]));
    } else if (!this.idle()) return;
    sessionStorage.setItem('stemrush.updated', '1');
    location.reload();
  },
};
setInterval(() => Version.check(), 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) Version.check(); });
setTimeout(() => {
  Version.check();
  if (sessionStorage.getItem('stemrush.updated')) { sessionStorage.removeItem('stemrush.updated'); toast('새 버전 적용됨'); }
}, 0);

/* ------------------------------------------------------------------ home */
let songs = [];
let selected = null;
let serverStatus = null;

async function loadEngine() {
  const b = $('#engine-badge');
  try {
    const s = await api.get(API + '/api/status', 15000);
    serverStatus = s;
    if (s.demucs.available) {
      const gpu = s.demucs.device === 'cuda' || s.demucs.device === 'mps';
      b.textContent = `${ON_SERVER ? '서버' : '스템 분리'} ${gpu ? 'GPU' : 'CPU'}`;
      b.title = `Demucs, ${gpu ? s.demucs.device_name : 'CPU'}`;
      b.className = 'badge ok';
    } else {
      b.textContent = '간이 분리 모드 (Demucs 없음)';
      b.className = 'badge warn';
    }
  } catch (e) {
    b.textContent = ON_SERVER ? '서버 연결 안 됨' : ON_WEB ? '내 PC 연결 안 됨' : '서버 연결 실패';
    b.className = 'badge warn';
  }
}

const IS_MAC = /Mac/.test(navigator.platform || '') || /Macintosh/.test(navigator.userAgent);
const MAC_CMD = 'curl -fsSL https://ljaegeon10.github.io/STEMRUSH/download/mac-install.sh | bash';
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-copy-mac]');
  if (!b) return;
  navigator.clipboard.writeText(MAC_CMD).then(() => toast('복사됨. 터미널에 붙여 넣으세요'), () => toast(MAC_CMD, 6000));
});

async function loadLibrary(selectId) {
  let offline = false;
  try { songs = await api.get(API + '/api/songs', 60000); } catch (e) { songs = []; offline = true; }
  if (ON_SERVER && !PC_OK && !songs.length) offline = true;
  const lib = $('#library');
  $('#lib-count').textContent = songs.length ? `${songs.length}곡` : '';
  if (offline && (ON_SERVER || PLACE.where === 'server')) {
    lib.innerHTML = `<div class="empty-lib">서버 컴퓨터에 연결할 수 없습니다. ${pcProblem === 'code' ? '서버가 닫혀 있거나 접속 코드가 다릅니다.' : '서버 컴퓨터가 꺼져 있을 수 있습니다.'}<br>
      잠시 후 새로고침하세요. 링크로 받은 서버는 공유를 켤 때마다 주소가 바뀌므로 새 링크가 필요합니다.<br>
      직접 만들려면 <a href="#" data-open-settings>설정</a>에서 <b>이 컴퓨터</b>를 선택하세요.</div>`;
  } else if (offline && ON_WEB) {
    lib.innerHTML = `<div class="empty-lib">이 컴퓨터의 STEMRUSH 프로그램에 연결할 수 없습니다. 곡 검색, 스템 분리, 채보 생성은 이 프로그램이 맡습니다.<br>
      주소창 왼쪽에 <b>로컬 네트워크 접근</b> 요청이 있으면 <b>허용</b>하세요.<br>
      ${IS_MAC ? `1. Mac: <b>터미널</b>에 아래 한 줄을 붙여 넣으세요. 설치 후 STEMRUSH가 실행되고, 이후에는 바탕화면의 <b>STEMRUSH</b>를 더블클릭하면 됩니다. 실행되면 게임 화면이 자동으로 열립니다 (Safari 지원).<br>
      <code class="mac-cmd">${MAC_CMD}</code> <button class="btn-find" data-copy-mac>복사</button><br>`
    : '1. STEMRUSH를 실행하세요. 없으면 <a href="download/STEMRUSH-Setup.exe" download>설치 파일 받기</a> (Windows, 설치 후 자동 실행)<br>'}
      2. 브라우저가 로컬 네트워크 접근을 물으면 <b>허용</b>하세요.<br>
      3. 이 페이지를 새로고침하세요 (Chrome 또는 Edge).<br>
      설치 없이 하려면 <a href="#" data-use-server>서버 컴퓨터로 하기</a>를 누르세요. 서버 컴퓨터의 GPU로 곡을 만듭니다.</div>`;
  } else if (!songs.length) {
    lib.innerHTML = '<div class="empty-lib">보관함이 비어 있습니다. 위에서 곡을 검색하거나 유튜브 링크를 넣으세요.</div>';
  } else {
    lib.innerHTML = songs.map((s, i) => `
      <button class="card" data-id="${esc(s.id)}" title="${esc(s.title)}">
        <span class="card-no"></span>
        <div class="card-art"><img alt="" loading="lazy" draggable="false">${s.stale ? '<span class="card-stale">멜로디 분석 전</span>' : ''}<span class="card-meta">${Math.round(s.bpm || 0)} BPM</span></div>
        <div class="card-text"><div class="card-title">${esc(songTitle(s))}</div>
        <div class="card-sub">${esc(songArtist(s) || fmtTime(s.duration || 0))}</div></div>
        <span class="card-len"><b>${Math.round(s.bpm || 0)} BPM</b><span>${s.stale ? '멜로디 분석 전' : fmtTime(s.duration || 0)}</span></span>
      </button>`).join('');
    libFind();
    $$('.card', lib).forEach((c, i) => {
      discImg($('img', c), songs[i]);
      c.addEventListener('click', () => {
        Preview.pick(c.dataset.id);
        selectSong(c.dataset.id);
        if (matchMedia('(max-width: 699px)').matches) $('#detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }
  if (!offline) Made.load();
  const id = selectId || (selected && selected.id);
  if (id && songs.find((s) => s.id === id)) selectSong(id);
  else if (songs.length) selectSong(songs[0].id);
  else { selected = null; renderDetailEmpty(); }
}

// songs someone else already made on the server computer: the second tab beside the library.
// One click and the song is in the library, without waiting for it to be made.
const Made = {
  list: [],
  tab: 'lib',
  async load() {
    let list = null;
    try { list = await api.get(API + '/api/made', 8000); } catch (_) { list = null; }
    // a look that failed (the server busy making a song, the network) keeps what was there: the tab
    // used to vanish with it
    if (!Array.isArray(list)) { if (this.list.length) return; list = []; }
    this.list = list;
    const box = $('#made-list'), tabBtn = $('#lib-tabs [data-t="made"]');
    // on a computer with its own program the list is that computer's: nobody else's songs are on it.
    // The tab stays, saying where they are
    const here = ON_WEB && !ON_SERVER;
    tabBtn.classList.toggle('hidden', !this.list.length && !here);
    $('#made-count').textContent = this.list.length ? `${this.list.length}곡` : '';
    box.innerHTML = !this.list.length ? (here ? `<div class="made-hint made-away">이 컴퓨터의 프로그램에 연결되어 있어서 이 컴퓨터에 있는 곡만 보입니다.
      다른 사람이 만든 곡은 서버 컴퓨터에 연결하면 바로 불러올 수 있습니다.
      <button type="button" class="primary" id="made-to-server">서버 컴퓨터로 연결</button></div>` : '')
      : '<p class="made-hint">분석이 끝난 곡이라 누르면 바로 보관함에 추가됩니다.</p>' + this.list.map((s, i) => `
      <button class="card" data-i="${i}" title="${esc(songTitle(s))}">
        <span class="card-no"></span>
        <div class="card-art"><img alt="" loading="lazy" draggable="false" referrerpolicy="no-referrer" src="https://i.ytimg.com/vi/${encodeURIComponent(s.id)}/mqdefault.jpg"><span class="card-meta">바로 불러오기</span></div>
        <div class="card-text"><div class="card-title">${esc(songTitle(s))}</div>
        <div class="card-sub">${esc(songArtist(s) || fmtTime(s.duration || 0))}</div></div>
        <span class="card-len"><b>${s.duration ? fmtTime(s.duration) : ''}</b><span>바로 불러오기</span></span>
      </button>`).join('');
    $('#made-to-server')?.addEventListener('click', () => Where.pick('server'));
    $$('.card', box).forEach((b) => b.addEventListener('click', () => {
      const s = this.list[+b.dataset.i];
      b.disabled = true; b.classList.add('busy');
      trackJob(api.post(API + '/api/analyze', { url: s.url || `https://www.youtube.com/watch?v=${s.id}` }), songTitle(s));
    }));
    if (!this.list.length && !here && this.tab === 'made') this.show('lib');
    else libFind();
  },
  show(t) {
    this.tab = t;
    $$('#lib-tabs button').forEach((b) => { const on = b.dataset.t === t; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); });
    $('#library').classList.toggle('hidden', t !== 'lib');
    $('#made-list').classList.toggle('hidden', t !== 'made');
    $('#rank-list').classList.toggle('hidden', t !== 'rank');
    // the ranking is people, not songs: nothing to search or lay out as cards
    $('#lib-find').classList.toggle('hidden', t === 'rank');
    $('#lib-view').classList.toggle('hidden', t === 'rank');
    $('#lib-find').placeholder = t === 'lib' ? '보관함에서 찾기' : '만든 곡에서 찾기';
    libFind();
    if (t === 'rank') Rank.load();
  },
};
$$('#lib-tabs button').forEach((b) => b.addEventListener('click', () => Made.show(b.dataset.t)));

// the search box over the list: hides the songs whose title and artist don't match, in whichever
// list (library or songs others made) is showing
function libFind() {
  const q = $('#lib-find').value.trim().toLowerCase(), byId = new Map(songs.map((s) => [s.id, s]));
  const match = (s) => !q || (!!s && `${songTitle(s)} ${songArtist(s)} ${s.title || ''}`.toLowerCase().includes(q));
  let n = 0, m = 0;
  $$('#library .card').forEach((c) => {
    const hit = match(byId.get(c.dataset.id));
    c.classList.toggle('hide', !hit);
    if (hit) n++;
  });
  $$('#made-list .card').forEach((c) => {
    const hit = match(Made.list[+c.dataset.i]);
    c.classList.toggle('hide', !hit);
    if (hit) m++;
  });
  if (songs.length) $('#lib-count').textContent = q ? `${n} / ${songs.length}곡` : `${songs.length}곡`;
  if (Made.list.length) $('#made-count').textContent = q ? `${m} / ${Made.list.length}곡` : `${Made.list.length}곡`;
  const onLib = Made.tab === 'lib', total = onLib ? songs.length : Made.list.length;
  let none = $('#lib-none');
  if (q && !(onLib ? n : m) && total && Made.tab !== 'rank') {
    if (!none) { none = document.createElement('div'); none.id = 'lib-none'; none.className = 'empty-lib'; }
    $(onLib ? '#library' : '#made-list').after(none);
    none.textContent = `"${$('#lib-find').value.trim()}" 검색 결과 없음. 위 검색창에서 유튜브로 찾을 수 있습니다.`;
  } else if (none) none.remove();
}
$('#lib-find').addEventListener('input', libFind);
$('#lib-find').addEventListener('keydown', (e) => { if (e.key === 'Escape' && e.target.value) { e.target.value = ''; libFind(); e.stopPropagation(); } });

function renderDetailEmpty() {
  Wall.set(null);
  $('#detail').innerHTML = '<div class="detail-empty"><p>곡을 선택하세요.</p></div>';
}

let detailState = { levels: null, imps: null };
let patsOpen = '';   // the song whose pattern list is opened all the way
/* the picked song's highlight, looping softly in the list until a game starts or another screen opens */
const Preview = {
  want: '', cur: null, cache: new Map(),
  // inside the tap: Safari opens the sound only there
  pick(id) {
    if (!(S.music > 0) || !S.preview) return;
    AudioSys.unlock();
    this.play(id);
  },
  async play(id) {
    if (this.want === id && this.cur) return;
    this.want = id;
    let buf = this.cache.get(id);
    if (!buf) {
      try {
        const url = `${API}/api/songs/${id}/preview`;
        const r = ON_SERVER ? await net(url, { headers: Auth.headers() }) : await fetch(url);
        if (!r.ok) return;
        const ab = await r.arrayBuffer();
        buf = await new Promise((res, rej) => {
          const p = AudioSys.ctx.decodeAudioData(ab, res, rej);
          if (p && p.then) p.then(res, rej);
        });
      } catch (_) { return; }
      this.cache.set(id, buf);
      while (this.cache.size > 6) this.cache.delete(this.cache.keys().next().value);
    }
    if (this.want !== id || !S.preview || !$('#home').classList.contains('active') || document.hidden
      || (window.PianoMode && PianoMode.open_)) return;
    this.stop(0.25);
    this.want = id;
    const ctx = AudioSys.ctx, now = ctx.currentTime;
    const src = ctx.createBufferSource(), g = ctx.createGain();
    src.buffer = buf; src.loop = true;
    g.gain.setValueAtTime(0, now);
    g.gain.linearRampToValueAtTime(S.music * 0.8, now + 0.7);
    src.connect(g).connect(ctx.destination);
    src.start(now);
    this.cur = { src, g };
  },
  stop(fade = 0.4) {
    this.want = '';
    const c = this.cur;
    if (!c) return;
    this.cur = null;
    const now = AudioSys.ctx.currentTime;
    try {
      c.g.gain.cancelScheduledValues(now);
      c.g.gain.setValueAtTime(c.g.gain.value, now);
      c.g.gain.linearRampToValueAtTime(0, now + fade);
      c.src.stop(now + fade + 0.05);
    } catch (_) { /* empty */ }
  },
};
document.addEventListener('visibilitychange', () => { if (document.hidden) Preview.stop(0.1); });

/* From a server computer the song's sound (4-5 MB) and video come through the tunnel, often for many
   seconds: a song picked in the list (and left picked a moment, not scrolled past) starts coming down
   then, the sound first, so the start button finds it here. */
const Ahead = {
  t: 0,
  want(song) {
    clearTimeout(this.t);
    if (!ON_SERVER || !song) return;
    this.t = setTimeout(async () => {
      if (selected?.id !== song.id) return;
      const vid = ytIdOf(song);
      await AudioSys.fetchRaw(song.id).catch(() => null);
      if (S.mv && vid && selected?.id === song.id) MvFile.prefetch(song);
    }, 700);
  },
};

async function selectSong(id) {
  selected = songs.find((s) => s.id === id);
  $$('.card').forEach((c) => c.classList.toggle('sel', c.dataset.id === id));
  if (!selected) return renderDetailEmpty();
  Wall.set(selected);
  const same = detailState.id === id;
  detailState = { id, levels: same ? detailState.levels : null, imps: same ? detailState.imps : null };
  renderDetail();
  Ahead.want(selected);
  const [lv, imps] = await Promise.all([
    api.get(`${API}/api/songs/${id}/levels?keys=${S.keys}&vocals=${S.vocals}`).catch((e) => { toast('채보 정보 불러오기 실패: ' + e.message); return null; }),
    api.get(`${API}/api/songs/${id}/imports?vocals=${S.vocals}`).catch(() => []),
  ]);
  if (!selected || selected.id !== id) return;
  detailState = { id, levels: lv, imps };
  renderDetail();
}

function importsBlock(s, imps) {
  const rows = (imps || []).map((r) => {
    const conf = r.sync ? r.sync.confidence : 0;
    const bk = BEST[`${s.id}|${r.keys}|osu:${r.id}`];
    const facts = [`${esc(r.creator || '알 수 없음')} 채보`, `${r.notes}노트`,
      conf < 0.5 ? '<span class="warn">싱크 확인 필요</span>' : `싱크 일치 ${Math.round(conf * 100)}%`];
    if (bk) facts.push(`최고 ${bk.score.toLocaleString()}`);
    const on = r.tier && S.picks[pickKey(s.id, r.keys, r.tier)] === String(r.id);
    const chip = r.tier ? `<button class="imp-tier ${on ? 'on' : ''}" data-act="tier" style="--c:${DIFF_COLORS[r.tier]}" title="${on ? `${r.keys}K ${DIFF_NAMES[r.tier]}에 연결됨` : `${r.keys}K ${DIFF_NAMES[r.tier]}에 연결`}">${tierText(r)}</button>` : '';
    return `<div class="imp" data-iid="${esc(r.id)}">
        <div class="imp-lv"><b>${r.level}</b><span>${r.keys}K</span></div>
        <div class="imp-info"><div class="imp-name" title="${esc(r.version)}">${chip}${esc(r.version)}</div><div class="imp-sub">${facts.join(', ')}</div></div>
        <div class="imp-act"><button class="primary" data-act="play" title="이 채보로 플레이" aria-label="이 채보로 플레이">${icon('play')}</button><button data-act="del" title="채보 지우기" aria-label="채보 지우기">${icon('trash')}</button></div>
        <div class="imp-tune" title="+ 쪽일수록 노트가 늦게 나옴">노트 타이밍<button data-act="off" data-d="-10" aria-label="10ms 빠르게">−</button><b>${fmtMs(r.user_offset || 0)}</b><button data-act="off" data-d="10" aria-label="10ms 늦게">+</button></div>
      </div>`;
  }).join('');
  const body = imps === null ? '<div class="imp-empty">불러오는 중</div>'
    : rows || '<div class="imp-empty">osu!mania의 같은 곡 채보를 받아 이 음원에 맞춰 넣을 수 있습니다.</div>';
  return `<div class="d-label">다른 사람 채보 <button class="btn-find" id="btn-find">${icon('search')}찾기</button></div><div class="imp-list">${body}</div>`;
}

/* Who has cleared the chosen difficulty: everyone's best on the server computer, best score first.
   A clear is a song played to the end with C (75%) or better, not auto; sent when the result comes up. */
const Board = {
  cache: new Map(),   // board key -> { at, list }
  shown: '',
  key: (sid, keys, diff) => `${sid}|${keys}|${diff}`,
  async show(sid, keys, diff) {
    const k = this.key(sid, keys, diff), box = $('#d-board');
    this.shown = k;
    if (!box) return;
    const c = this.cache.get(k);
    if (c) this.fill(box, c.list, diff);
    if (c && Date.now() - c.at < 30000) return;
    let list;
    try { list = await api.get(`${API}/api/scores/${encodeURIComponent(sid)}?keys=${keys}&diff=${encodeURIComponent(diff)}`, 8000); } catch (_) { return; }
    if (!Array.isArray(list)) return;
    this.cache.set(k, { at: Date.now(), list });
    if (this.shown === k && $('#d-board')) this.fill($('#d-board'), list, diff);
  },
  open: '',   // the row showing its settings: "<board key>|<name>"
  fill(box, list, diff) {
    const head = `<div class="d-label">이 난이도를 깬 사람 <small>${list.length ? `${list.length}명, 눌러서 설정 보기` : 'C 랭크(75%) 이상으로 완주하면 등록'}</small></div>`;
    if (!list.length) { box.innerHTML = `${head}<div class="board-empty">아직 기록 없음</div>`; return; }
    const at = (r) => `${this.shown}|${r.name}`;
    box.innerHTML = head + `<ol class="board">${list.map((r, i) => `<li class="${r.me ? 'me' : ''}">
      <button type="button" class="b-row" data-i="${i}" aria-expanded="${this.open === at(r)}">
      <span class="b-no">${i + 1}</span><span class="b-name">${esc(r.name)}${r.me ? ' <small>나</small>' : ''}</span>
      ${rankTag(r.rank)}
      <span class="b-score">${r.score.toLocaleString()}<small>${r.rate.toFixed(2)}%${r.ap ? ' · AP' : r.fc ? ' · FC' : ''}</small></span></button>
      <div class="b-set${this.open === at(r) ? '' : ' hidden'}">${setChips(r.set)}</div></li>`).join('')}</ol>`;
    $$('.b-row', box).forEach((b) => b.addEventListener('click', () => {
      const r = list[+b.dataset.i], on = b.getAttribute('aria-expanded') !== 'true';
      $$('.b-row', box).forEach((x) => { x.setAttribute('aria-expanded', 'false'); x.nextElementSibling.classList.add('hidden'); });
      b.setAttribute('aria-expanded', on); b.nextElementSibling.classList.toggle('hidden', !on);
      this.open = on ? at(r) : '';
    }));
  },
  async submit(sid, keys, diff, res) {
    try {
      const r = await api.post(`${API}/api/scores/${encodeURIComponent(sid)}`, { keys, diff, ...res });
      if (r && Array.isArray(r.board)) this.cache.set(this.key(sid, keys, diff), { at: Date.now(), list: r.board });
      Rank.at = 0;   // the next look at the ranking asks again
    } catch (_) { /* offline, or an older server program: the board just isn't there */ }
  },
};

const rankTag = (rank) => `<span class="b-rank r-${rank === 'S+' ? 'sp' : rank.toLowerCase()}">${rank}</span>`;
const diffLabel = (d) => (isImport(d) ? '가져온 채보' : DIFF_NAMES[d] || d);

/* What someone played a clear with, as the result screen sent it. Records from before this was kept
   have none. Keyboard play goes by the key delay, YouTube audio by its own sync. */
function setChips(st) {
  if (!st) return '<p class="set-none">설정 기록 없음 (설정을 저장하기 전에 깬 기록)</p>';
  const c = [['방식', st.tap ? '탭' : '키보드']];
  if (st.tap && st.persp != null) c.push(['원근', st.persp ? '켬' : '끔']);
  if (st.speed != null) c.push(['속도', st.speed.toFixed(1)]);
  c.push(['음원', st.yt ? '유튜브' : '내 PC']);
  if (st.yt) { if (st.yoff != null) c.push(['유튜브 싱크', fmtMs(st.yoff)]); }
  else if (st.offset != null) c.push(['키 딜레이', fmtMs(st.offset)]);
  if (st.voffset != null) c.push(['화면 싱크', fmtMs(st.voffset)]);
  c.push(['스킨', st.skin || '기본']);
  if (st.mv != null) c.push(['뮤비 배경', st.mv ? '켬' : '끔']);
  return `<dl class="set-chips">${c.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(String(v))}</dd></div>`).join('')}</dl>`;
}

/* The ranking tab: everyone on the server computer, by the sum of their best score on each chart they
   cleared. A player opens to the charts they cleared, best first, each with the settings it was played with. */
const Rank = {
  list: null, at: 0, open: '',
  note: (t) => `<p class="rank-note">${t}</p>`,
  async load() {
    const box = $('#rank-list');
    if (this.list) this.fill(); else box.innerHTML = this.note('불러오는 중…');
    if (this.list && Date.now() - this.at < 30000) return;
    let list;
    try { list = await api.get(API + '/api/ranking', 8000); } catch (e) {
      if (!this.list) box.innerHTML = this.note(/404|Not Found/i.test(e.message) ? '서버 프로그램이 예전 버전이라 랭킹이 없습니다. 서버를 업데이트하면 보입니다.' : `랭킹을 불러오지 못했습니다. ${esc(e.message)}`);
      return;
    }
    if (!Array.isArray(list)) return;
    this.list = list; this.at = Date.now();
    if (Made.tab === 'rank') this.fill();
  },
  fill() {
    const box = $('#rank-list'), L = this.list;
    if (!L.length) { box.innerHTML = this.note('아직 완주한 사람이 없습니다. C 랭크(75%) 이상으로 끝까지 치면 여기에 올라옵니다.'); return; }
    box.innerHTML = this.note('곡과 난이도마다 가장 높은 점수를 모두 더한 순서입니다. 이름을 누르면 깬 곡과 그때 쓴 설정이 보입니다.')
      + `<ol class="rk-players">${L.map((p, i) => {
        const on = this.open === p.name;
        return `<li class="${p.me ? 'me' : ''}">
        <button type="button" class="rk-row" data-i="${i}" aria-expanded="${on}">
          <span class="rk-no">${i + 1}</span>
          <span class="rk-who"><b>${esc(p.name)}${p.me ? ' <small>나</small>' : ''}</b>
            <span class="rk-stats">${p.clears}곡 완주, S 이상 ${p.s}, FC ${p.fc}${p.ap ? `, AP ${p.ap}` : ''}, 평균 ${p.rate.toFixed(2)}%</span></span>
          <span class="rk-total">${p.total.toLocaleString()}<small>합계 점수</small></span>
        </button>
        <div class="rk-recs${on ? '' : ' hidden'}">${on ? this.recs(p) : ''}</div></li>`;
      }).join('')}</ol>`;
    $$('.rk-row', box).forEach((b) => b.addEventListener('click', () => {
      const p = L[+b.dataset.i];
      this.open = this.open === p.name ? '' : p.name;
      const keep = box.scrollTop;
      this.fill();
      box.scrollTop = keep;
    }));
  },
  recs(p) {
    const more = p.clears > p.recs.length ? `<p class="rank-note">점수 높은 ${p.recs.length}곡만 표시</p>` : '';
    return `<ol class="rk-list">${p.recs.map((r) => `<li>
      <div class="rk-rec">
        <span class="rk-song"><b>${esc(r.song.track || r.song.title || '')}</b><small>${esc(r.song.music_artist || r.song.artist || '')}</small></span>
        <span class="rk-chart" style="--c:${DIFF_COLORS[r.diff] || '#bf5af2'}">${r.keys}K ${esc(diffLabel(r.diff))}</span>
        ${rankTag(r.rank)}
        <span class="b-score">${r.score.toLocaleString()}<small>${r.rate.toFixed(2)}%${r.ap ? ' · AP' : r.fc ? ' · FC' : ''}</small></span>
      </div>${setChips(r.set)}</li>`).join('')}</ol>${more}`;
  },
};

function renderDetail() {
  const s = selected;
  const d = $('#detail');
  const { levels, imps } = detailState;
  const keep = $('.d-scroll', d)?.scrollTop || 0;
  // the record slides out of the sleeve when a song is picked, not again on every change of key mode or level
  const fresh = d.dataset.sid !== s.id;
  d.dataset.sid = s.id;
  const pick = pickedImport(s.id, imps);
  const best = BEST[pick ? `${s.id}|${pick.keys}|osu:${pick.id}` : `${s.id}|${S.keys}|${S.diff}`];
  const lv = levels && levels[S.diff];
  const linked = linkedImports(imps, S.diff);
  const pats = lv ? Object.entries(lv.patterns).sort((a, b) => b[1] - a[1]) : [];
  const facts = [`<span><b>${Math.round(s.bpm || 0)}</b> BPM</span>`, `<span><b>${fmtTime(s.duration || 0)}</b></span>`,
    `<span>${s.method === 'demucs' ? 'Demucs 6트랙 분리' : '간이 분리'}</span>`];
  const showAll = patsOpen === s.id, PAT_FEW = 4;
  const patShown = showAll ? pats : pats.slice(0, PAT_FEW), patMore = pats.length - PAT_FEW;
  d.innerHTML = `
    <div class="d-scroll">
    <div class="d-head${fresh ? ' fresh' : ''}">
      <div class="d-art">
        <div class="d-rec" aria-hidden="true"><div class="d-rec-in"><img class="d-rec-label" alt=""></div></div>
        <div class="disc-wrap d-sleeve"><img id="d-disc" alt="">
          <label class="cover-edit" title="앨범 커버 바꾸기">${icon('pencil')}<input type="file" id="cover-file" accept="image/*"></label></div>
      </div>
      <div class="d-ttl"><div class="d-title" title="${esc(s.title)}">${esc(songTitle(s))}</div>
        <div class="d-artist" title="${esc(s.album || '')}">${esc(songArtist(s))}</div>
        <div class="d-facts">${facts.join('')}</div></div>
    </div>
    <div class="d-body">
      <div class="d-pair">
        <div><div class="d-label">플레이 방식</div>
          <div class="seg" id="tapseg"><button data-v="0" class="${S.tap ? '' : 'on'}">키보드</button><button data-v="1" class="${S.tap ? 'on' : ''}">탭</button></div></div>
        <div><div class="d-label">키 모드</div>
          <div class="seg" id="keyseg">${[4, 5, 6, 7].map((k) => `<button data-k="${k}" class="${k === S.keys ? 'on' : ''}">${k}K</button>`).join('')}</div></div>
      </div>
      ${S.tap ? '' : `<div class="d-keys">${KEYMAPS[S.keys].map((c) => `<kbd>${esc(keyName(c))}</kbd>`).join('')}</div>`}
      <div class="d-label">난이도 <small>음원 분석 채보</small></div>
      <div class="diffs">${['soeasy', 'easy', 'normal', 'hard', 'extreme'].map((df) => {
        const pk = pickedImport(s.id, imps, df), n = linkedImports(imps, df).length;
        const badge = pk ? '<i class="dlink on" title="다른 사람 채보 사용 중">osu</i>'
          : n ? `<i class="dlink" title="비슷한 다른 사람 채보 ${n}개">+${n}</i>` : '';
        return `
        <button class="diff ${df === S.diff ? 'on' : ''}" data-d="${df}">${badge}
          <span class="dn">${DIFF_NAMES[df]}</span>
          <span class="dl">${pk ? pk.level : levels && levels[df] ? levels[df].level : '–'}</span>
          <span class="dc">${pk ? pk.notes + '노트' : levels && levels[df] ? levels[df].notes + '노트' : '&nbsp;'}</span>
        </button>`;
      }).join('')}</div>
      ${linked.length ? `<div class="d-label">${DIFF_NAMES[S.diff]}에서 칠 채보 <small>레벨과 노트 수가 비슷한 채보</small></div>
      <div class="variants" style="--c:${DIFF_COLORS[S.diff]}">
        <button class="var ${pick ? '' : 'on'}" data-iid=""><span class="vn">자동 생성</span><span class="vs">${lv ? `Lv.${lv.level}, ${lv.notes}노트` : '음원 분석 채보'}</span></button>
        ${linked.map((r) => `<button class="var ${pick === r ? 'on' : ''}" data-iid="${esc(r.id)}" title="${esc(r.version)}"><span class="vn">${esc(r.version)}</span><span class="vs">Lv.${r.level}, ${r.notes}노트, ${esc(r.creator || 'osu!mania')}</span></button>`).join('')}
      </div>` : ''}
      ${s.stale ? '<div class="stale-box"><b>멜로디 노트 없음</b><span>드럼과 베이스만 분석된 예전 곡입니다. 다시 분석하면 기타, 피아노, 보컬 라인이 노트로 추가됩니다. 다운로드 없이 몇 초 걸립니다.</span><button class="primary" id="btn-reanalyze">멜로디 분석 추가</button></div>' : ''}
      ${pick ? `<div class="d-label">채보 정보</div>
      <div class="patterns"><span class="pat">만든 사람<b>${esc(pick.creator || '알 수 없음')}</b></span><span class="pat">롱노트<b>${pick.longs}</b></span><span class="pat">초당 노트<b>${pick.nps}</b></span></div>` : `
      ${lv && lv.sources ? sourceMix(lv) : ''}
      <div class="d-label">많이 나오는 패턴</div>
      <div class="patterns">${lv ? (pats.length ? patShown.map(([k, v]) => `<span class="pat">${PAT_KO[k] || k}<b>${v}</b></span>`).join('') : '<span class="muted">단순 리듬 위주</span>') : '<span class="muted">계산 중</span>'}
        ${lv ? `<span class="pat">롱노트<b>${lv.longs}</b></span><span class="pat">초당 노트<b>${lv.nps_avg}</b></span>` : ''}
        ${lv && patMore > 0 ? `<button type="button" class="pat pat-more" id="pat-more" aria-expanded="${showAll}">${showAll ? '접기' : `${patMore}개 더 보기`}</button>` : ''}</div>`}
      ${importsBlock(s, imps)}
      ${S.calibrated ? '' : '<div class="calib-hint"><span>싱크 보정 전</span><button id="btn-hint-calib">싱크 보정</button></div>'}
      <div class="d-best"><span>내 최고 기록</span>${best ? `<b>${best.score.toLocaleString()}</b><small>${best.rate.toFixed(2)}%, ${best.rank}${best.fc ? ', 풀 콤보' : ''}</small>` : '<b class="none">아직 없음</b>'}</div>
      <div class="d-board" id="d-board"></div>
    </div>
    </div>
    <div class="d-actions">
      <button class="primary" id="btn-play">${icon('play')}플레이</button>
      <button class="btn-del" id="btn-del" title="곡 삭제" aria-label="곡 삭제">${icon('trash')}</button>
    </div>`;
  $('.d-scroll', d).scrollTop = keep;
  const more = $('#pat-more', d);
  if (more) more.addEventListener('click', () => { patsOpen = showAll ? '' : s.id; renderDetail(); });
  Board.show(s.id, pick ? pick.keys : S.keys, pick ? `osu:${pick.id}` : S.diff);
  $$('#keyseg button', d).forEach((b) => b.addEventListener('click', () => { S.keys = +b.dataset.k; saveSettings(); selectSong(s.id); }));
  $$('#tapseg button', d).forEach((b) => b.addEventListener('click', () => { S.tap = +b.dataset.v; saveSettings(); renderDetail(); }));
  $$('.diff', d).forEach((b) => b.addEventListener('click', () => { S.diff = b.dataset.d; saveSettings(); renderDetail(); }));
  $$('.var', d).forEach((b) => b.addEventListener('click', () => {
    const k = pickKey(s.id, S.keys, S.diff);
    if (b.dataset.iid) S.picks[k] = b.dataset.iid; else delete S.picks[k];
    saveSettings(); renderDetail();
  }));
  $('#btn-play', d).addEventListener('click', () => {
    if (pick) game.open(s, pick.keys, 'osu:' + pick.id);
    else game.open(s, S.keys, isImport(S.diff) ? 'normal' : S.diff);
  });
  discImg($('#d-disc', d), s);
  discImg($('.d-rec-label', d), s);
  $('#cover-file', d).addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      await api.upload(`${API}/api/songs/${s.id}/cover`, f);
      s.has_cover = true;
      coverVer[s.id] = Date.now();
      discImg($('#d-disc', d), s);
      discImg($('.d-rec-label', d), s);
      const card = $(`.card[data-id="${CSS.escape(s.id)}"] img`);
      if (card) discImg(card, s);
      Wall.set(s);
      toast('앨범 커버 변경됨');
    } catch (err) { toast('커버 변경 실패: ' + err.message); }
  });
  const ra = $('#btn-reanalyze', d);
  if (ra) ra.addEventListener('click', () => { ra.disabled = true; reanalyze(s); });
  const hint = $('#btn-hint-calib', d);
  if (hint) hint.addEventListener('click', () => Calib.open('audio'));
  $('#btn-find', d).addEventListener('click', () => OsuSearch.open(s));
  $$('.imp', d).forEach((row) => {
    const r = (imps || []).find((x) => String(x.id) === row.dataset.iid);
    if (!r) return;
    $('[data-act=play]', row).addEventListener('click', () => game.open(s, r.keys, 'osu:' + r.id));
    const tier = $('[data-act=tier]', row);
    if (tier) tier.addEventListener('click', () => {
      const k = pickKey(s.id, r.keys, r.tier);
      const was = S.keys;
      if (S.picks[k] === String(r.id) && S.diff === r.tier && was === r.keys) delete S.picks[k];
      else { S.picks[k] = String(r.id); S.keys = r.keys; S.diff = r.tier; }
      saveSettings();
      if (was !== S.keys) selectSong(s.id); else renderDetail();
    });
    $('[data-act=del]', row).addEventListener('click', async () => {
      if (!confirm(`"${r.version}" 채보를 삭제할까요?`)) return;
      try { await api.del(`${API}/api/songs/${s.id}/imports/${encodeURIComponent(r.id)}`); } catch (err) { toast(err.message); return; }
      detailState.imps = detailState.imps.filter((x) => x !== r);
      renderDetail();
      toast('채보 삭제됨');
    });
    const setOff = async (ms) => {
      try {
        const o = await api.post(`${API}/api/songs/${s.id}/imports/${encodeURIComponent(r.id)}/offset`, { ms });
        r.user_offset = o.user_offset;
        renderDetail();
      } catch (err) { toast(err.message); }
    };
    $$('[data-act=off]', row).forEach((b) => b.addEventListener('click', () => setOff(clamp((r.user_offset || 0) + +b.dataset.d, -300, 300))));
    typeIn($('.imp-tune b', row), { get: () => r.user_offset || 0, set: setOff, min: -300, max: 300, label: '노트 타이밍 (ms)' });
  });
  $('#btn-del', d).addEventListener('click', async () => {
    if (!confirm(`"${songTitle(s)}"을(를) 보관함에서 삭제할까요? 분석 데이터와 가져온 채보도 함께 삭제됩니다.`)) return;
    try { await api.del(`${API}/api/songs/${s.id}`); } catch (err) { toast(err.message); return; }
    selected = null;
    loadLibrary();
  });
}

function sourceMix(lv) {
  const src = lv.sources, voc = src.vocals || 0, tot = Math.max(1, voc + src.melody + src.bass + src.drums);
  const parts = [['보컬', voc, SRC.v.mid], ['악기', src.melody, SRC.g.mid], ['베이스', src.bass, SRC.b.mid], ['드럼', src.drums, SRC.k.mid]];
  const seg = ([k, n, col]) => n ? `<i style="flex:${n};background:${col}" title="${k} ${n}"></i>` : '';
  const leg = ([k, n, col]) => n ? `<span><i style="background:${col}"></i>${k} ${Math.round(100 * n / tot)}%</span>` : '';
  const leads = (lv.leads || []).map((st) => `<span class="lead-chip" style="--c:${SRC[STEM_SRC[st]]?.mid || '#fff'}">${STEM_KO[st] || st}</span>`).join('');
  return `<div class="d-label">노트 구성</div>
    <div class="mix-bar">${parts.map(seg).join('')}</div>
    <div class="mix-legend">${parts.map(leg).join('')}</div>
    ${leads ? `<div class="leads">리드 파트 ${leads}</div>` : ''}`;
}

function reanalyze(s) {
  trackJob(api.post(`${API}/api/songs/${s.id}/reanalyze`, {}), s.title);
}

/* ------------------------------------------------------------------ jobs */
function jobCard(title) {
  const el = document.createElement('div');
  el.className = 'job glass';
  el.innerHTML = `<div class="job-head"><div class="job-title">${esc(title)}</div><div class="job-pct">0%</div></div>
    <div class="job-bar"><i></i></div><div class="job-stages"></div><div class="job-msg" style="margin-top:8px">대기 중</div>`;
  $('#jobs').prepend(el);
  return el;
}

async function trackJob(promise, title) {
  const el = jobCard(title);
  let jobId;
  try { ({ job_id: jobId } = await promise); } catch (e) {
    el.classList.add('error');
    $('.job-msg', el).textContent = e.message;
    setTimeout(() => el.remove(), 8000);
    return;
  }
  const done = async (j) => {
    toast(j.kind === 'osu' ? (j.message || '채보 가져오기 완료') : `"${j.title}" 채보 준비 완료`);
    await loadLibrary(j.song_id);
    if (j.kind === 'osu' && j.imported && j.imported.length) linkImported(j.song_id, j.imported);
    setTimeout(() => el.remove(), 3500);
  };
  const tick = async () => {
    let j;
    try { j = await api.get(API + '/api/jobs/' + jobId); } catch (e) { setTimeout(tick, 1500); return; }
    if (j.title) $('.job-title', el).textContent = j.title;
    $('.job-pct', el).textContent = Math.round(j.progress * 100) + '%';
    $('.job-bar i', el).style.width = (j.progress * 100).toFixed(1) + '%';
    $('.job-msg', el).textContent = j.message || '';
    $('.job-stages', el).innerHTML = j.stage_names.map(([k, name]) => {
      const p = j.stages[k];
      const cls = p >= 1 ? 'done' : (j.stage === k ? 'active' : '');
      return `<div class="job-stage ${cls}">${name}</div>`;
    }).join('');
    if (j.status === 'done') {
      $('.job-pct', el).textContent = '100%';
      $('.job-bar i', el).style.width = '100%';
      done(j);
    } else if (j.status === 'error') {
      el.classList.add('error');
      const x = document.createElement('button');
      x.textContent = '닫기';
      x.style.marginTop = '10px';
      x.onclick = () => el.remove();
      el.appendChild(x);
    } else setTimeout(tick, 600);
  };
  tick();
}

/* the one box takes a song name (searches YouTube) or a link (makes the chart right away) */
const isLink = (v) => /^https?:\/\//i.test(v) || /^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(v);
const YtSearch = {
  seq: 0,
  async run(q) {
    const box = $('#yt-results'), my = ++this.seq;
    box.classList.remove('hidden');
    box.innerHTML = '<div class="yt-note">유튜브에서 찾는 중</div>';
    let res;
    try { res = await api.get(`${API}/api/yt/search?q=${encodeURIComponent(q)}`); } catch (e) {
      if (my === this.seq) box.innerHTML = `<div class="yt-note">검색 실패: ${esc(e.message)}<br>잠시 후 다시 검색하거나 유튜브 링크를 넣으세요.</div>`;
      return;
    }
    if (my !== this.seq) return;
    const head = `<div class="yt-head"><span>"${esc(res.query)}" 검색 결과</span><button type="button" class="yt-close">닫기</button></div>`;
    if (!res.items.length) {
      box.innerHTML = head + `<div class="yt-note">검색 결과 없음. 가수 이름을 빼거나 원제목으로 검색하세요.</div>`;
    } else {
      box.innerHTML = head + res.items.map((it, i) => `<div class="yt-row" data-i="${i}">
        <div class="yt-thumb"><img src="${esc(it.thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">${it.duration ? `<span>${fmtTime(it.duration)}</span>` : ''}</div>
        <div class="yt-ttl"><div class="yt-title" title="${esc(it.title)}">${esc(it.title)}</div><div class="yt-ch">${esc(it.channel)}</div></div>
        ${it.have ? '<button type="button" class="yt-go" data-act="open">보관함에서 열기</button>'
          : it.made ? '<button type="button" class="primary yt-go" data-act="make" title="이미 분석된 곡이라 바로 추가됩니다">바로 불러오기</button>'
          : it.too_long ? '<button type="button" class="yt-go" disabled>12분 넘는 영상</button>'
          : '<button type="button" class="primary yt-go" data-act="make">채보 만들기</button>'}
      </div>`).join('');
    }
    $('.yt-close', box).addEventListener('click', () => this.close());
    $$('.yt-row', box).forEach((row) => {
      const it = res.items[+row.dataset.i], b = $('.yt-go', row);
      b.addEventListener('click', () => {
        if (b.dataset.act === 'open') {
          Preview.pick(it.id);
          selectSong(it.id);
          if (matchMedia('(max-width: 699px)').matches) $('#detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else if (b.dataset.act === 'make') {
          b.disabled = true;
          b.textContent = it.made ? '불러오는 중' : '만드는 중';
          trackJob(api.post(API + '/api/analyze', { url: it.url }), it.title);
        }
      });
    });
  },
  close() {
    this.seq++;
    const box = $('#yt-results');
    box.classList.add('hidden');
    box.innerHTML = '';
  },
};
// the results drop down over the library: a tap anywhere else puts them away
document.addEventListener('pointerdown', (e) => {
  if (!$('#yt-results').classList.contains('hidden') && !e.target.closest('.add')) YtSearch.close();
});
const syncAddButton = () => { $('#btn-analyze').textContent = isLink($('#url-input').value.trim()) ? '채보 만들기' : '검색'; };
$('#url-input').addEventListener('input', syncAddButton);
$('#url-input').addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#yt-results').classList.contains('hidden')) { YtSearch.close(); e.stopPropagation(); } });
$('#url-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('#url-input').value.trim();
  if (!v) return;
  if (isLink(v)) {
    trackJob(api.post(API + '/api/analyze', { url: /^https?:/i.test(v) ? v : 'https://' + v }), v);
    $('#url-input').value = '';
    syncAddButton();
    YtSearch.close();
  } else YtSearch.run(v);
});
$('#file-input').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (!f) return;
  trackJob(api.upload(`${API}/api/upload?name=${encodeURIComponent(f.name)}`, f), f.name);
  e.target.value = '';
});

/* ------------------------------------------------------------------ charts made by people (osu!mania) */
const OSU_STATUS = { ranked: '랭크', approved: '랭크', loved: '러브드', qualified: '랭크 대기', pending: '미등록', wip: '미등록', graveyard: '미등록' };
const OsuSearch = {
  song: null, sets: [],
  open(song) {
    this.song = song;
    $('#osu-q').value = '';
    $('#osu-modal').classList.remove('hidden');
    this.search('');
  },
  close() { $('#osu-modal').classList.add('hidden'); },
  async search(q) {
    const box = $('#osu-results'), sid = this.song.id;
    box.innerHTML = '<div class="osu-note">찾는 중</div>';
    let res;
    try { res = await api.get(`${API}/api/songs/${sid}/osu/search?q=${encodeURIComponent(q)}&keys=${S.keys}&vocals=${S.vocals}`); } catch (e) {
      box.innerHTML = `<div class="osu-note">검색 실패: ${esc(e.message)}<br>잠시 후 다시 하거나 검색어를 바꾸세요.</div>`;
      return;
    }
    if (!this.song || this.song.id !== sid) return;
    if (!q) $('#osu-q').value = res.query;
    this.tiers = res.tiers || null;
    // same BPM / length first, then the original artist over covers, then ranked sets
    const artist = songArtist(this.song).toLowerCase().trim();
    const rank = (st) => {
      const a = `${st.artist} ${st.artist_unicode}`.toLowerCase();
      const cover = /cover|covered|remix|nightcore|sped|speed up/i.test(`${st.artist} ${st.title}`);
      return st.match * 10 + (artist && a.includes(artist) && !cover ? 6 : 0) - (cover ? 4 : 0)
        + (['ranked', 'approved', 'loved'].includes(st.status) ? 2 : 0);
    };
    this.sets = res.sets.map((st, i) => [rank(st), -i, st]).sort((a, b) => b[0] - a[0] || b[1] - a[1]).map((x) => x[2]);
    res.sets = this.sets;
    if (!res.sets.length) {
      box.innerHTML = `<div class="osu-note">"${esc(res.query)}"에 맞는 4~7키 채보 없음.<br>원제목(일본어, 영어)이나 아티스트 이름만으로 검색하세요.</div>`;
      return;
    }
    const hint = this.tiers ? `<div class="osu-hint"><b style="color:${DIFF_COLORS[S.diff]}">${S.keys}K ${DIFF_NAMES[S.diff]}</b>와 노트 수가 가장 비슷한 채보를 미리 선택했습니다. 가져온 채보는 레벨이 비슷한 난이도에 자동 연결됩니다.</div>` : '';
    box.innerHTML = hint + res.sets.map((st, i) => this.row(st, i)).join('');
    $$('.oset', box).forEach((el) => {
      const st = this.sets[+el.dataset.i];
      const upd = () => {
        const n = $$('.omap.on', el).length;
        const go = $('.oset-go', el);
        go.disabled = !n;
        go.textContent = n > 1 ? `${n}개 가져오기` : '가져오기';
      };
      $$('.omap', el).forEach((b) => b.addEventListener('click', () => { b.classList.toggle('on'); upd(); }));
      $('.oset-go', el).addEventListener('click', () => {
        const ids = $$('.omap.on', el).map((b) => +b.dataset.id);
        if (ids.length) this.importSet(st, ids);
      });
      upd();
    });
  },
  row(st, i) {
    const maps = st.beatmaps;
    const pick = maps.filter((b) => b.bpm_match);
    let cands = pick.length ? pick : [maps.reduce((a, b) => (Math.abs((b.length_ratio || 9) - 1) < Math.abs((a.length_ratio || 9) - 1) ? b : a))];
    // of those, the one whose note density is closest to the difficulty chosen in the panel
    const goal = this.tiers && this.tiers[S.diff];
    if (goal && cands.some((b) => b.nps)) {
      const sameK = cands.filter((b) => b.keys === S.keys && b.nps);
      const pool = sameK.length ? sameK : cands.filter((b) => b.nps);
      const gap = (b) => Math.abs(Math.log(b.nps / goal));
      cands = [pool.reduce((a, b) => (gap(b) < gap(a) ? b : a))];
    }
    const on = new Set(cands.map((b) => b.id));
    const anyBpm = maps.some((b) => b.bpm_match);
    const anyLen = maps.some((b) => b.length_ratio && b.length_ratio > 0.85 && b.length_ratio < 1.15);
    const tags = [
      `<span class="tag">${OSU_STATUS[st.status] || esc(st.status)}</span>`,
      anyBpm ? '<span class="tag good">BPM 맞음</span>' : '<span class="tag meh">BPM 다름</span>',
      anyLen ? '<span class="tag good">길이 비슷</span>' : '<span class="tag meh">길이 다름</span>',
    ];
    if (/cover|covered|remix|nightcore|sped|speed up/i.test(`${st.artist} ${st.title}`)) tags.push('<span class="tag meh">다른 버전일 수 있음</span>');
    if (st.imported) tags.push('<span class="tag">가져옴</span>');
    const ver = (v) => (v.length > 26 ? v.slice(0, 25) + '…' : v);
    return `<div class="oset" data-i="${i}">
      <div class="oset-head"><div class="oset-ttl">
        <div class="oset-title" title="${esc(st.title)}">${esc(st.title_unicode || st.title)}</div>
        <div class="oset-sub">${esc(st.artist_unicode || st.artist)}, ${esc(st.creator)} 채보</div>
        <div class="oset-tags">${tags.join('')}</div></div>
        <button class="primary oset-go">가져오기</button></div>
      <div class="oset-maps">${maps.map((b) => `<button class="omap ${on.has(b.id) ? 'on' : ''} ${b.bpm_match ? 'bpm' : ''}" data-id="${b.id}" title="${esc(b.version)}${b.notes ? `, ${b.notes}노트` : ''}${b.tier ? `, ${tierText(b)}` : ''}${b.bpm_match ? ' (BPM 맞음)' : ''}"><b>${b.keys}K</b>${(b.stars || 0).toFixed(1)}★ ${esc(ver(b.version))}${b.tier ? `<span class="otier" style="--c:${DIFF_COLORS[b.tier]}">${tierText(b)}</span>` : ''}</button>`).join('')}</div>
    </div>`;
  },
  importSet(st, ids) {
    const stars = {};
    for (const b of st.beatmaps) if (ids.includes(b.id)) stars[b.id] = Math.round((b.stars || 0) * 100) / 100;
    const title = `${st.title_unicode || st.title} (${st.creator})`;
    trackJob(api.post(`${API}/api/songs/${this.song.id}/osu/import`, { set_id: st.set_id, title, stars, beatmap_ids: ids }), title);
    this.close();
    if (matchMedia('(max-width: 699px)').matches) $('#jobs').scrollIntoView({ behavior: 'smooth', block: 'center' });
  },
};
$('#osu-form').addEventListener('submit', (e) => { e.preventDefault(); OsuSearch.search($('#osu-q').value.trim()); });
$('#btn-osu-close').addEventListener('click', () => OsuSearch.close());
$('#osu-modal').addEventListener('click', (e) => { if (e.target.id === 'osu-modal') OsuSearch.close(); });
addEventListener('keydown', (e) => {
  // in the installed app window (pywebview) F11 is ours: full screen
  if (e.key === 'F11' && window.pywebview && window.pywebview.api) { e.preventDefault(); window.pywebview.api.fullscreen(); return; }
  if (e.key !== 'Escape') return;
  for (const id of ['osu-modal']) {
    if (!$('#' + id).classList.contains('hidden')) { $('#' + id).classList.add('hidden'); e.stopPropagation(); return; }
  }
  if (!$('#settings').classList.contains('hidden')) { closeSettings(); e.stopImmediatePropagation(); }   // not also the game's Esc (resume)
});

/* A number you can type: click (or Enter on) a value like +15ms and type the new one.
   Enter or clicking away keeps it, Esc puts the old one back. Keys typed here don't reach the
   game (R, Q, Esc in the pause screen) or close the settings. */
function typeIn(el, { get, set, min, max, step = 1, label = '' }) {
  if (!el || el.dataset.typein) return;
  el.dataset.typein = '1';
  el.classList.add('typein');
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  el.title = '눌러서 직접 입력';
  if (label) el.setAttribute('aria-label', `${label}, 눌러서 직접 입력`);
  const open = () => {
    if (el.querySelector('input')) return;
    const shown = el.textContent;
    const inp = document.createElement('input');
    inp.type = 'text'; inp.className = 'typein-box'; inp.autocomplete = 'off'; inp.spellcheck = false;
    inp.setAttribute('enterkeyhint', 'done');
    if (label) inp.setAttribute('aria-label', label);
    inp.value = String(get());
    el.textContent = ''; el.appendChild(inp);
    inp.focus(); inp.select();
    let done = false;
    const close = (keep) => {
      if (done) return;
      done = true;
      const m = String(inp.value).replace(',', '.').replace('−', '-').match(/[-+]?\d+(\.\d+)?/);
      el.textContent = shown;
      if (!keep || !m) return;
      const v = Math.round(parseFloat(m[0]) / step) * step;
      set(clamp(+v.toFixed(step < 1 ? 1 : 0), min, max));
    };
    inp.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); close(true); el.focus(); }
      else if (e.key === 'Escape') { e.preventDefault(); close(false); el.focus(); }
    });
    inp.addEventListener('keyup', (e) => e.stopPropagation());
    inp.addEventListener('blur', () => close(true));
  };
  el.addEventListener('click', open);
  el.addEventListener('keydown', (e) => {
    if (e.target === el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.stopPropagation(); open(); }
  });
}

/* ------------------------------------------------------------------ settings modal */
function bindRange(id, key, fmt, typed) {
  const el = $(id), v = $(id + '-v');
  if (!el) return;   // a page from before this setting (cached): the rest still runs
  el.value = S[key];
  const upd = () => { S[key] = +el.value; v.textContent = fmt(S[key]); saveSettings(); };
  el.addEventListener('input', upd);
  v.textContent = fmt(S[key]);
  if (typed) typeIn(v, { get: () => S[key], set: (x) => { el.value = x; upd(); }, min: +el.min, max: +el.max, step: +el.step || 1, label: typed });
}
function bindSeg(id, key) {
  const box = $(id);
  if (!box) return;   // a page from before this setting (cached): the rest still runs
  const upd = () => $$('button', box).forEach((b) => b.classList.toggle('on', +b.dataset.v === S[key]));
  $$('button', box).forEach((b) => b.addEventListener('click', () => {
    S[key] = +b.dataset.v; saveSettings(); upd();
    $('#skin-preview').dispatchEvent(new Event('skin'));   // the skin preview shows the new setting
  }));
  upd();
}
bindRange('#set-speed', 'speed', (x) => x.toFixed(1), '스크롤 속도');
bindRange('#set-offset', 'offset', fmtMs, '키 딜레이 (ms)');
bindRange('#set-voffset', 'voffset', fmtMs, '화면 싱크 (ms)');
bindRange('#set-line', 'line', fmtLine, '판정선 높이');
if ($('#set-line')) $('#set-line').addEventListener('input', () => SkinPreview.size());
bindRange('#set-music', 'music', (x) => Math.round(x * 100) + '%');
bindRange('#set-hit', 'hit', (x) => Math.round(x * 100) + '%');
bindRange('#set-dim', 'dim', (x) => Math.round(x * 100) + '%');
bindSeg('#set-fx', 'fx');
bindSeg('#set-shake', 'shake');
bindSeg('#set-calm', 'calm');
bindSeg('#set-auto', 'auto');
bindSeg('#set-vocals', 'vocals');
bindSeg('#set-mv', 'mv');
bindSeg('#set-preview', 'preview');
$$('#set-preview button').forEach((b) => b.addEventListener('click', () => { if (!S.preview) Preview.stop(0.2); }));
bindSeg('#set-full', 'full');
bindSeg('#set-persp', 'persp');
bindSeg('#set-glass', 'glass');
bindSeg('#set-neon', 'neon');
// the library as cards (covers) or as a numbered list
bindSeg('#lib-view', 'libList');
const libLook = () => ['#library', '#made-list'].forEach((s) => $(s).classList.toggle('list', !!S.libList));
$$('#lib-view button').forEach((b) => b.addEventListener('click', libLook));
libLook();
$$('#set-glass button').forEach((b) => b.addEventListener('click', () => LiquidGlass.set(!!S.glass)));
bindSeg('#set-gfx', 'gfx');
$$('#set-gfx button').forEach((b) => b.addEventListener('click', () => {
  if (S.gfx === 1) { Perf.auto = false; localStorage.removeItem('stemrush.perf'); }   // full picked: start over
  Perf.apply();
}));
bindRange('#set-mvblur', 'mvblur', (x) => (x > 0 ? `${x}px` : '선명'));
$('#set-mvblur').addEventListener('input', () => Tube.look());
/* skins: pick one, add a .qs file, remove one */
// built-in looks of the STEMRUSH gear; their ids start with @, which an imported skin's id never does
const GEARS = { '@v2': '버전 2' };
const SkinUI = {
  async fill() {
    const list = await Skins.refresh();
    if (S.skin && !GEARS[S.skin] && !list.some((m) => m.id === S.skin)) { S.skin = ''; saveSettings(); }
    // just the names: who made each one is in the credits on the start screen
    const opt = (m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`;
    const own = list.filter((m) => !m.shared), pub = list.filter((m) => m.shared);
    $('#set-skin').innerHTML = '<option value="">기본</option>'
      + Object.entries(GEARS).map(([id, name]) => `<option value="${id}">${name}</option>`).join('')
      + (own.length ? `<optgroup label="내 스킨">${own.map(opt).join('')}</optgroup>` : '')
      + (pub.length ? `<optgroup label="공유 스킨 (${pub.length})">${pub.map(opt).join('')}</optgroup>` : '');
    $('#set-skin').value = S.skin;
    this.info();
  },
  info() {
    $('#skin-preview').dispatchEvent(new Event('skin'));
    const m = Skins.list.find((x) => x.id === S.skin), box = $('#skin-info');
    $('#skin-del').classList.toggle('hidden', !m || (m.shared && !m.mine));
    $('#skin-del').textContent = m && m.shared ? '공유에서 내리기' : '이 스킨 지우기';
    // one of mine that isn't shared yet (the shared copy keeps the same id after "pub.")
    $('#skin-share').classList.toggle('hidden', !m || m.shared || Skins.list.some((x) => x.id === 'pub.' + m.id));
    box.classList.toggle('hidden', !m && S.skin !== '@v2');
    if (S.skin === '@v2') {
      box.innerHTML = '<div><b>버전 2</b>기본 기어에 판정선 아래 정사각형 유리 키 추가. 누르면 곡 색으로 점등.</div>';
      return;
    }
    if (!m) return;
    const modes = m.modes || [];
    const other = modes.includes(7) ? '5K, 6K는 7K 그래픽 사용.' : '다른 키 수는 4K 그래픽 사용.';
    box.innerHTML = `${m.preview ? `<img alt="" src="${esc(withAuth(`${API}/api/skins/${encodeURIComponent(m.id)}/f/${m.preview}`))}">` : ''}
      <div><b>${esc(m.name)}</b>${modes.map((k) => `${k}K`).join(', ')} 포함. ${other}</div>`;
  },
  async add(file) {
    const btn = $('.btn-file');
    btn.classList.add('busy');
    toast('스킨을 불러오는 중…', 8000);
    try {
      const m = await api.upload(API + '/api/skins', file);
      Skins.forget(m.id);
      S.skin = m.id; saveSettings();
      await this.fill();
      toast(`"${m.name}" 스킨 적용. 다음 판부터 반영`, 3500);
    } catch (e) {
      toast(e.message, 4500);
    } finally {
      btn.classList.remove('busy');
    }
  },
  // put one of mine in the shared folder: everyone signed in to this server can pick it
  async share() {
    const m = Skins.list.find((x) => x.id === S.skin);
    if (!m || m.shared) return;
    try {
      const p = await api.post(`${API}/api/skins/${encodeURIComponent(m.id)}/share`, {});
      S.skin = p.id; saveSettings();
      await this.fill();
      toast(`"${m.name}" 공유 폴더에 올림. 이 서버의 모두가 쓸 수 있음`, 3500);
    } catch (e) { toast(e.message, 4000); }
  },
  async remove() {
    const m = Skins.list.find((x) => x.id === S.skin);
    const ask = m && m.shared ? `"${m.name}" 스킨을 공유 폴더에서 내릴까요? 다른 사람도 더 이상 쓸 수 없습니다.`
      : `"${m && m.name}" 스킨을 삭제할까요? 같은 .qs 파일로 다시 불러올 수 있습니다.`;
    if (!m || !confirm(ask)) return;
    try {
      await api.del(`${API}/api/skins/${encodeURIComponent(m.id)}`);
      Skins.forget(m.id);
      S.skin = ''; saveSettings();
      await this.fill();
      toast('스킨 삭제됨. 기본 기어 사용');
    } catch (e) { toast(e.message, 4000); }
  },
};
$('#set-skin').addEventListener('change', (e) => { S.skin = e.target.value; saveSettings(); SkinUI.info(); });
$('#skin-file').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) SkinUI.add(f); });
$('#skin-del').addEventListener('click', () => SkinUI.remove());
$('#skin-share').addEventListener('click', () => SkinUI.share());

const RESERVED = new Set(['Escape', 'Enter', 'NumpadEnter', 'Tab', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12', 'MetaLeft', 'MetaRight', 'ContextMenu']);
const KeyBind = {
  wait: null,
  fill() {
    $('#keybind').innerHTML = [4, 5, 6, 7].map((K) => `<div class="kb-row"><b>${K}K</b><div class="kb-keys">${keymap(K).map((c, i) =>
      `<button type="button" class="kb-key" data-k="${K}" data-i="${i}" aria-label="${K}키 ${i + 1}번 레인: ${esc(keyName(c))}">${esc(keyName(c))}</button>`).join('')}</div></div>`).join('')
      + `<div class="kb-foot"><span>칸을 누른 뒤 새 키를 입력하세요. Esc로 취소.</span><button type="button" id="kb-reset">기본값으로</button></div>`;
    $$('.kb-key').forEach((b) => b.addEventListener('click', () => this.listen(b)));
    $('#kb-reset').addEventListener('click', () => { S.keymaps = {}; saveSettings(); this.fill(); if (selected) selectSong(selected.id); toast('키 설정 초기화됨'); });
  },
  listen(b) {
    this.stop();
    this.wait = { K: +b.dataset.k, i: +b.dataset.i };
    const el = $(`.kb-key[data-k="${this.wait.K}"][data-i="${this.wait.i}"]`);
    el.classList.add('on'); el.textContent = '키 입력';
  },
  stop() { if (this.wait) { this.wait = null; this.fill(); } },
  key(e) {
    if (!this.wait) return false;
    e.preventDefault(); e.stopPropagation();
    if (e.code === 'Escape') { this.stop(); return true; }
    if (RESERVED.has(e.code) || !e.code) { toast(`${e.code || e.key} 키는 게임 조작용이라 레인 키로 쓸 수 없습니다`); return true; }
    const { K, i } = this.wait, map = [...keymap(K)], j = map.indexOf(e.code);
    if (j >= 0 && j !== i) map[j] = map[i];   // already on another lane: the two swap
    map[i] = e.code;
    S.keymaps = Object.assign({}, S.keymaps, { [K]: map });
    saveSettings();
    this.wait = null; this.fill();
    if (selected) selectSong(selected.id);
    return true;
  },
};
addEventListener('keydown', (e) => { KeyBind.key(e); }, true);

const Where = {
  timer: 0,
  fill() {
    $('#where').classList.toggle('hidden', !ON_WEB || SELF_HOSTED);
    const where = ON_SERVER ? 'server' : 'local';
    $$('#set-where button').forEach((b) => b.classList.toggle('on', b.dataset.v === where));
    $('#where-server').classList.toggle('hidden', where !== 'server');
    $('#set-server').value = ON_SERVER ? API : '';
    // this computer makes the songs with the STEMRUSH program: where to get it
    $('#where-local').classList.toggle('hidden', where !== 'local');
    $('#where-local-note').textContent = PC_OK ? '이 컴퓨터의 프로그램에 연결됨. 다른 컴퓨터에도 같은 파일로 설치'
      : '이 컴퓨터로 곡을 만들려면 프로그램 설치 필요. 설치 후 자동 실행';
    $('#dl-mac').classList.toggle('hidden', !IS_MAC);
    // reached this computer's own program: it can be opened to other computers
    const host = !ON_SERVER && serverStatus && !serverStatus.guest;
    $('#where-account').classList.toggle('hidden', !ON_SERVER || !Auth.name);
    $('#acct-name').textContent = Auth.name ? `${Auth.name} 로그인 중. 곡은 이 계정에 저장` : '';
    // the accounts: on the server computer itself, or signed in there as an admin
    const admin = ON_SERVER && Auth.admin;
    $('#where-users').classList.toggle('hidden', !host && !admin);
    if (host || admin) this.users();
    $('#where-public').classList.toggle('hidden', !host);
    $('#where-share').classList.toggle('hidden', !host);
    if (!host) $('#share-info').classList.add('hidden');
    else { this.poll(); api.get(API + '/api/public', 5000).then((i) => this.showPublic(i), () => $('#where-public').classList.add('hidden')); }
  },
  showInstall() {
    const row = $('#where-local');
    row.classList.remove('hidden', 'flash');
    void row.offsetWidth;   // restart the highlight
    row.classList.add('flash');
    row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  },
  async users() {
    const box = $('#users-list');
    let list;
    try { list = await api.get(API + '/api/users', 5000); } catch (_) { box.innerHTML = ''; return; }
    const ago = (t) => { const m = Math.round((Date.now() / 1000 - t) / 60); return !t ? '' : m < 2 ? '방금' : m < 60 ? `${m}분 전` : m < 1440 ? `${Math.round(m / 60)}시간 전` : `${Math.round(m / 1440)}일 전`; };
    const made = (t) => { if (!t) return ''; const d = new Date(t * 1000), p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} 가입`; };
    box.innerHTML = list.length ? list.map((u) => `<div class="user-item" data-name="${esc(u.name)}"><div class="user-row">
      <button type="button" class="user-open" aria-expanded="false"><b>${esc(u.name)}</b>${u.admin ? '<i class="user-admin">관리자</i>' : ''}</button>
      <span>${[made(u.created), `곡 ${u.songs}개`, `${u.mb}MB`, u.last ? `${ago(u.last)} 접속` : ''].filter(Boolean).join(', ')}</span>
      ${u.admin ? '' : '<button type="button" class="btn-del-user">지우기</button>'}</div><div class="user-songs hidden"></div></div>`).join('')
      : '<p class="muted">가입한 계정 없음</p>';
    // an account opened: the songs it put in its library, newest first
    $$('.user-open', box).forEach((b) => b.addEventListener('click', async () => {
      const item = b.closest('.user-item'), out = $('.user-songs', item), open = b.getAttribute('aria-expanded') !== 'true';
      b.setAttribute('aria-expanded', open);
      out.classList.toggle('hidden', !open);
      if (!open) return;
      out.innerHTML = '<p class="muted">불러오는 중</p>';
      let got;
      try { got = await api.get(`${API}/api/users/${encodeURIComponent(item.dataset.name)}/songs`, 10000); } catch (e) { out.innerHTML = `<p class="muted">${esc(e.message)}</p>`; return; }
      const day = (t) => { if (!t) return ''; const d = new Date(t * 1000), p = (n) => String(n).padStart(2, '0');
        return `${d.getMonth() + 1}.${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
      out.innerHTML = got.length ? got.map((x) => `<div class="user-song"><time>${day(x.created)}</time>
        ${/^https:\/\//.test(x.url) ? `<a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">${esc(songTitle(x))}</a>` : `<b>${esc(songTitle(x))}</b>`}
        <span>${[x.source === 'upload' ? '파일' : '', x.duration ? fmtTime(x.duration) : '', `${x.mb}MB`, x.ready ? '' : '만드는 중'].filter(Boolean).join(', ')}</span></div>`).join('')
        : '<p class="muted">곡 없음</p>';
    }));
    $$('.btn-del-user', box).forEach((b) => b.addEventListener('click', async () => {
      const name = b.closest('.user-item').dataset.name;
      if (!confirm(`${name} 계정과 곡을 모두 삭제할까요? 되돌릴 수 없습니다.`)) return;
      try { await api.del(`${API}/api/users/${encodeURIComponent(name)}`); toast(`${name} 계정 삭제됨`); } catch (e) { toast(e.message); }
      this.users();
    }));
  },
  pick(v) {
    if (v === (ON_SERVER ? 'server' : 'local')) { if (v === 'local') this.showInstall(); return; }
    if (v === 'server') localStorage.setItem('stemrush.server', PUBLIC_SERVER);
    else sessionStorage.setItem('stemrush.install', '1');   // after the reload: show where to get the program
    localStorage.setItem('stemrush.where', v);
    location.reload();
  },
  async connect() {
    let v = $('#set-server').value.trim();
    try { const q = new URL(v).searchParams.get('pc'); if (q) v = q; } catch (_) { /* not a link: an address */ }
    v = v.replace(/\/+$/, '');
    if (!/^https:\/\/[^/\s]+(\/k\/[a-z0-9]+)?$/i.test(v)) { toast('서버 링크 또는 주소(https://…)를 입력하세요', 4000); return; }
    const btn = $('#btn-server-go');
    btn.disabled = true; btn.textContent = '확인 중';
    try {
      const r = await fetch(v + '/api/version', { signal: timeout(10000) });
      if (r.status === 403) throw new Error('서버가 닫혀 있거나 접속 코드가 다릅니다');
      if (!r.ok) throw new Error('서버 컴퓨터 응답 없음');
    } catch (e) {
      toast(e instanceof TypeError || e.name === 'TimeoutError' || e.name === 'AbortError' ? '서버 컴퓨터 연결 실패. 주소를 확인하세요' : e.message, 4000);
      btn.disabled = false; btn.textContent = '연결';
      return;
    }
    localStorage.setItem('stemrush.server', v);
    localStorage.setItem('stemrush.where', 'server');
    location.reload();
  },
  showPublic(i) {
    $$('#set-public button').forEach((b) => b.classList.toggle('on', b.dataset.v === (i.on ? '1' : '0')));
    if (i.msg) toast(i.msg, 4000);
  },
  async setPublic(on) {
    try { this.showPublic(await api.post(API + '/api/public', { on })); } catch (e) { toast(e.message); }
  },
  async poll() {
    try { this.show(await api.get(API + '/api/share', 5000)); } catch (e) { $('#where-share').classList.add('hidden'); }
  },
  async set(on) {
    try { this.show(await api.post(API + '/api/share', { on })); } catch (e) { toast(e.message); }
  },
  show(i) {
    const on = i.state === 'on' || i.state === 'starting';
    $$('#set-share button').forEach((b) => b.classList.toggle('on', b.dataset.v === (on ? '1' : '0')));
    const box = $('#share-info');
    box.classList.toggle('hidden', i.state === 'off');
    if (i.state === 'on') {
      box.innerHTML = `<p>이 링크로 들어온 사람은 이 컴퓨터로 곡을 검색하고 만듭니다. 링크를 아는 누구나 접속할 수 있으니 신뢰하는 사람에게만 공유하세요. 끄면 링크도 차단됩니다.</p>
        <div class="share-link"><input readonly value="${esc(i.link)}" aria-label="공유 링크"><button type="button" id="share-copy">링크 복사</button></div>
        <p class="share-sub">주소만 넣을 때: <span>${esc(i.server)}</span></p>`;
      $('#share-copy').addEventListener('click', () => navigator.clipboard.writeText(i.link).then(() => toast('링크 복사됨'), () => toast('복사 실패. 링크를 직접 선택해 복사하세요')));
    } else if (i.state === 'starting') {
      box.innerHTML = `<p>${esc(i.msg || '준비 중')}…</p>`;
    } else if (i.state === 'error') {
      box.innerHTML = `<p class="share-err">${esc(i.msg)}</p>`;
    }
    clearTimeout(this.timer);
    if (i.state === 'starting' && !$('#settings').classList.contains('hidden')) this.timer = setTimeout(() => this.poll(), 1000);
  },
  stop() { clearTimeout(this.timer); },
};
$('#btn-logout').addEventListener('click', () => Auth.logout());
document.addEventListener('click', (e) => { if (e.target.closest('[data-use-local]')) { e.preventDefault(); Where.pick('local'); } });
$$('#set-public button').forEach((b) => b.addEventListener('click', () => Where.setPublic(b.dataset.v === '1')));
$$('#set-where button').forEach((b) => b.addEventListener('click', () => Where.pick(b.dataset.v)));
$$('#set-share button').forEach((b) => b.addEventListener('click', () => Where.set(b.dataset.v === '1')));
$('#btn-server-go').addEventListener('click', () => Where.connect());
$('#set-server').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); Where.connect(); } });
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-open-settings]');
  if (a) { e.preventDefault(); $('#btn-settings').click(); }
  if (e.target.closest('[data-use-server]')) { e.preventDefault(); Where.pick('server'); }
});

let vocalsAtOpen = S.vocals;
$('#btn-settings').addEventListener('click', () => {
  SkinUI.fill();
  ['speed', 'offset', 'voffset', 'line', 'music', 'hit', 'dim', 'mvblur'].forEach((k) => { if (!$('#set-' + k)) return; $('#set-' + k).value = S[k]; $('#set-' + k).dispatchEvent(new Event('input')); });
  vocalsAtOpen = S.vocals;
  KeyBind.fill();
  Where.fill();
  Discord.fill();
  $('#settings').classList.remove('hidden');
});
function closeSettings() {
  KeyBind.stop();
  Where.stop();
  $('#settings').classList.add('hidden');
  if (game.running) { game.applySettings(); return; }   // opened from the pause screen
  if (S.vocals !== vocalsAtOpen && selected) selectSong(selected.id);
  vocalsAtOpen = S.vocals;
}
$('#btn-settings-close').addEventListener('click', closeSettings);
$('#settings').addEventListener('click', (e) => { if (e.target.id === 'settings') closeSettings(); });

/* ------------------------------------------------------------------ audio */
const AudioSys = {
  ctx: null, music: null, sfx: null, analyser: null, freq: null, buffers: new Map(), hitBuf: null,
  init() {
    if (this.ctx) return;
    const ctx = (this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' }));
    this.music = ctx.createGain();
    this.sfx = ctx.createGain();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.72;
    this.freq = new Uint8Array(this.analyser.frequencyBinCount);
    this.music.connect(this.analyser);
    this.analyser.connect(ctx.destination);
    this.sfx.connect(ctx.destination);
    const sr = ctx.sampleRate, n = Math.floor(sr * 0.045);
    const b = ctx.createBuffer(1, n, sr), d = b.getChannelData(0);
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      d[i] = (Math.sin(2 * Math.PI * 2200 * t) * 0.45 + (Math.random() * 2 - 1) * 0.35) * Math.exp(-t * 110);
    }
    this.hitBuf = b;                      // plain click until the hi-hat below is rendered
    this.makeHat(sr).then((hat) => { this.hitBuf = hat; }).catch(() => {});
  },
  /* Safari only lets sound start inside a tap or a key press, and a resume() asked for anywhere
     else can stay pending forever. unlock() runs inside one (the first of the page, and Play);
     wake() never waits more than a moment. */
  unlock() {
    this.init();
    const ctx = this.ctx;
    if (ctx.state !== 'running') { try { const p = ctx.resume(); if (p && p.catch) p.catch(() => {}); } catch (_) { /* empty */ } }
    if (!this.unlocked) {   // iPhone: a sound started inside the tap opens the audio for good
      try {
        const s = ctx.createBufferSource();
        s.buffer = ctx.createBuffer(1, 1, 22050);
        s.connect(ctx.destination);
        s.start(0);
        this.unlocked = true;
      } catch (_) { /* empty */ }
    }
  },
  // "running" is not yet playing: the sound device can take a moment to start (Bluetooth, a phone
  // waking its audio). Waits (a little at most) until the sound's clock really moves.
  async flowing(ms = 1500) {
    const ctx = this.ctx, t0 = ctx.currentTime, end = performance.now() + ms;
    while (ctx.currentTime === t0 && performance.now() < end) await new Promise((r) => setTimeout(r, 25));
  },
  wake(ms = 1500) {
    this.init();
    if (this.ctx.state === 'running') return Promise.resolve();
    let p;
    try { p = Promise.resolve(this.ctx.resume()).catch(() => {}); } catch (_) { p = Promise.resolve(); }
    return Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
  },
  /* closed hi-hat, 808 style: six square waves at inharmonic pitches (the metallic ring)
     plus noise, band-passed around 10 kHz, with a short tick-and-sizzle envelope */
  async makeHat(sr) {
    const len = Math.floor(sr * 0.085);
    const oc = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, len, sr);
    const mix = oc.createGain();
    for (const f of [205.3, 304.4, 369.6, 522.7, 540, 800]) {
      const o = oc.createOscillator(), og = oc.createGain();
      o.type = 'square'; o.frequency.value = f * 1.5; og.gain.value = 0.12;
      o.connect(og).connect(mix); o.start(0);
    }
    const nb = oc.createBuffer(1, len, sr), nd = nb.getChannelData(0);
    for (let i = 0; i < len; i++) nd[i] = Math.random() * 2 - 1;
    const ns = oc.createBufferSource(), ng = oc.createGain();
    ns.buffer = nb; ng.gain.value = 0.5;
    ns.connect(ng).connect(mix); ns.start(0);
    const bp = oc.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 10500; bp.Q.value = 0.9;
    const hp = oc.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 7200; hp.Q.value = 0.7;
    const env = oc.createGain();
    env.gain.setValueAtTime(0, 0);
    env.gain.linearRampToValueAtTime(1, 0.0008);
    env.gain.exponentialRampToValueAtTime(0.28, 0.014);
    env.gain.exponentialRampToValueAtTime(0.001, 0.07);
    mix.connect(bp).connect(hp).connect(env).connect(oc.destination);
    const buf = await oc.startRendering();
    const d = buf.getChannelData(0);
    let pk = 0;
    for (let i = 0; i < d.length; i++) pk = Math.max(pk, Math.abs(d[i]));
    if (pk > 0) for (let i = 0; i < d.length; i++) d[i] *= 0.9 / pk;
    return buf;
  },
  // the file as it came (Opus or AAC from a server computer: compressed), kept for the last few songs,
  // and fetched ahead while a song is picked in the list (Ahead), so pressing start doesn't wait for the tunnel
  raw: new Map(),
  fetchRaw(id) {
    if (!this.raw.has(id)) {
      const p = (async () => {
        const url = ON_SERVER ? `${API}/api/songs/${id}/audio?fmt=${AUDIO_FMT}` : `${API}/api/songs/${id}/audio`;
        return (await netWhole(url, ON_SERVER ? { headers: Auth.headers() } : {}, '음원 다운로드 실패')).arrayBuffer();
      })();
      this.raw.set(id, p);
      p.catch(() => { if (this.raw.get(id) === p) this.raw.delete(id); });
      while (this.raw.size > 3) this.raw.delete(this.raw.keys().next().value);
    }
    return this.raw.get(id);
  },
  async load(id) {
    if (this.buffers.has(id)) return this.buffers.get(id);
    const ab = (await this.fetchRaw(id)).slice(0);   // decoding takes the bytes away: a copy, the kept one stays
    // the callback form too: older Safari has no promise from decodeAudioData
    const buf = await new Promise((res, rej) => {
      const p = this.ctx.decodeAudioData(ab, res, rej);
      if (p && p.then) p.then(res, rej);
    }).catch(() => { throw new Error('음원 디코딩 실패'); });
    this.buffers.set(id, buf);
    while (this.buffers.size > 3) this.buffers.delete(this.buffers.keys().next().value);
    return buf;
  },
  hit() {
    if (S.hit <= 0) return;
    const s = this.ctx.createBufferSource();
    s.buffer = this.hitBuf;
    s.playbackRate.value = 0.97 + Math.random() * 0.06;   // a real drummer never hits twice the same
    const g = this.ctx.createGain();
    g.gain.value = S.hit;
    s.connect(g).connect(this.sfx);
    s.start();
  },
};

/* ------------------------------------------------------------------ youtube
   The song's video through YouTube's own embedded player (IFrame API). It lies blurred
   behind the field as a music-video backdrop; in YouTube mode it is also where the sound
   comes from, so only the chart has to come from this PC. */
const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);
function ytIdOf(song) {
  if (!song) return null;
  const m = /(?:[?&]v=|youtu\.be\/|\/shorts\/|\/embed\/)([\w-]{11})/.exec(song.url || '');
  if (m) return m[1];
  return song.source === 'youtube' && /^[\w-]{11}$/.test(song.id) ? song.id : null;
}
const Tube = {
  api: null, player: null, vid: null, waiter: null, failed: new Map(), onError: null,
  loadApi() {
    if (this.api) return this.api;
    this.api = new Promise((res, rej) => {
      if (window.YT && window.YT.Player) { res(); return; }
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { if (prev) prev(); res(); };
      const sc = document.createElement('script');
      sc.src = 'https://www.youtube.com/iframe_api';
      sc.onerror = () => { this.api = null; rej(new Error('유튜브 연결 실패')); };
      document.head.appendChild(sc);
    });
    return this.api;
  },
  // cue a video at 0, paused; resolves once it can play
  async prepare(vid, muted) {
    if (this.failed.has(vid)) throw new Error(this.failed.get(vid));
    await withTimeout(this.loadApi(), 12000, '유튜브 연결 실패');
    const ready = new Promise((res, rej) => { this.waiter = { res, rej }; });
    if (!this.player) {
      this.vid = vid;
      this.player = new YT.Player('mv-player', {
        videoId: vid, width: 640, height: 360,
        playerVars: { autoplay: 0, controls: 0, disablekb: 1, fs: 0, iv_load_policy: 3, playsinline: 1, rel: 0, origin: location.origin },
        events: {
          onReady: () => {
            const f = this.player.getIframe();
            f.tabIndex = -1; f.setAttribute('aria-hidden', 'true');
            this.settle(true);
          },
          onStateChange: (e) => { if (e.data === 5) this.settle(true); },
          onError: (e) => this.settle(false, e.data),
        },
      });
    } else if (this.vid !== vid) {
      this.vid = vid;
      this.player.cueVideoById(vid);
    } else {
      this.player.pauseVideo();
      this.player.seekTo(0, true);
      this.settle(true);
    }
    await withTimeout(ready, 15000, '유튜브 영상 불러오기 실패');
    if (muted) this.player.mute(); else this.player.unMute();
    this.player.setVolume(Math.round(S.music * 100));
  },
  /* Before the song: start the video, then load it again at once, so it begins without the ad
     YouTube puts before it. While it still plays something that is not the video (playing, but the
     video's clock stays at 0), it is loaded again, up to 3 times. Once the video itself moves it
     goes back to 0, paused, and the song and the video start together. A player that will not
     start on its own (no autoplay) is left as is. With Premium on (S.ytp) there is no ad: it only
     starts the video once and goes back to 0. */
  async warm(maxMs = 45000) {
    const p = this.player;
    if (!p) return;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const t0 = performance.now();
    let moving = false, told = false, reloads = 0, stuck = 0;
    const reload = () => { reloads++; stuck = performance.now(); p.loadVideoById({ videoId: this.vid, startSeconds: 0 }); };
    const skipAds = !S.ytp;   // Premium: no ads, so no reloads
    p.playVideo();
    await wait(300);
    if (skipAds) reload();
    while (performance.now() - t0 < maxMs) {
      await wait(150);
      const st = this.state(), now = performance.now();
      if (st === 1 && this.time() > 0.25) { moving = true; break; }
      if (now - t0 > 5000 && st !== 1 && st !== 3) break;   // it never started
      if (skipAds && st === 1 && now - stuck > 1500 && reloads < 4) reload();   // playing, the video not: an ad
      if (!told && now - t0 > 2500) { told = true; $('#loading-text').textContent = '유튜브 영상 준비 중…'; }
    }
    p.pauseVideo();
    p.seekTo(0, true);
    for (let i = 0; i < 20 && moving && (this.state() === 1 || this.time() > 0.1); i++) await wait(50);
  },
  settle(ok, code) {
    if (!ok) {
      const why = [101, 150, 153].includes(code) ? '외부 재생이 막힌 영상'
        : code === 100 ? '영상 없음 (비공개 또는 삭제)' : '유튜브 영상 재생 불가';
      this.failed.set(this.vid, why);
      if (!this.waiter && this.onError) this.onError(why);
    }
    const w = this.waiter;
    if (!w) return;
    this.waiter = null;
    if (ok) w.res(); else w.rej(new Error(this.failed.get(this.vid)));
  },
  play() { this.player?.playVideo?.(); },
  pause() { this.player?.pauseVideo?.(); },
  seek(t) { this.player?.seekTo?.(Math.max(0, t), true); },
  time() { return this.player?.getCurrentTime?.() || 0; },
  state() { return this.player?.getPlayerState?.() ?? -1; },
  show(on, file = false) {
    this.look();
    $('#mv').classList.toggle('on', !!on);
    $('#mv').classList.toggle('file', !!file);
    $('#game').classList.toggle('mv', !!on);
    if (!on || !file) MvFile.pause();
  },
  // how blurred the video is (S.mvblur, in screen px): the more blur, the smaller it plays (up to 1/4)
  look() {
    const b = Math.max(0, +S.mvblur || 0), r = b > 0 ? clamp(b / 4, 1, 4) : 1, el = $('#mv');
    el.style.setProperty('--mvr', r.toFixed(2));
    el.style.setProperty('--mvb', (b / r).toFixed(2) + 'px');
    el.classList.toggle('sharp', b === 0);
  },
};

/* The music video from the computer that runs the game (it fetches it once per song: no YouTube
   player, so no ads). A muted <video> in the same layer as the YouTube player, with the same handles.
   prepare() says what the song has: 'video' (ready to play), 'cover' (a still picture: the blurred
   cover stays), 'pending' (still on its way), 'none', or 'old' (a program from before this). */
/* The video is taken whole into memory (the light copy is a few MB) and played from there: streamed
   through the tunnel it stalled now and then, and the game, waiting for it, froze the picture. Not here
   in time for the start, it streams first and is changed for the whole one when that has come. */
/* Music videos kept in this browser (Cache Storage) once they have come: the next time the game or the
   turntable wants one it is taken from here, not downloaded again. All of them are kept (the browser's
   own room is the only limit); a video cut again has a new "v" in its address, so it comes again and the
   old copy goes. No Cache Storage (a plain http page) or no room left: it comes over the network, as before. */
const MvKeep = {
  NAME: 'stemrush-mv',
  key(src) { const u = new URL(src, location.href); u.searchParams.delete('st'); return u.href; },   // not the sign-in token
  async get(src) {
    try {
      const r = await (await caches.open(this.NAME)).match(this.key(src));
      return r ? await r.blob() : null;
    } catch (_) { return null; }
  },
  async put(src, blob) {
    try {
      const c = await caches.open(this.NAME);
      const key = this.key(src), same = key.replace(/([?&])v=\d+&?/, '$1');
      // the same video's older cut (another "v") is not needed any more
      for (const k of await c.keys()) if (k.url !== key && k.url.replace(/([?&])v=\d+&?/, '$1') === same) await c.delete(k);
      await c.put(key, new Response(blob, { headers: { 'Content-Type': blob.type || 'video/mp4' } }));
    } catch (_) { /* see above */ }
  },
};
const MvFile = {
  el: null,
  whole: null,   // {src, url}: the last video taken whole (one is kept: a retry needs no new download)
  dl: null,      // {src, p}: the one coming
  fetchWhole(src) {
    if (this.whole?.src === src) return Promise.resolve(this.whole.url);
    if (this.dl?.src === src) return this.dl.p;
    const p = (async () => {
      let b = await MvKeep.get(src);
      if (!b) {
        b = await netWhole(src, ON_SERVER ? { headers: Auth.headers() } : {});
        if (!b.type) b = new Blob([b], { type: 'video/mp4' });
        MvKeep.put(src, b);
      }
      const old = this.whole;
      this.whole = { src, url: URL.createObjectURL(b) };
      // the one before goes, unless it is still on screen (then when it is changed)
      if (old && this.el?.dataset.cur !== old.url) URL.revokeObjectURL(old.url);
      return this.whole.url;
    })();
    this.dl = { src, p };
    p.catch(() => null).then(() => { if (this.dl?.p === p) this.dl = null; });
    return p;
  },
  make(src, cur) {
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.tabIndex = -1;
    v.setAttribute('playsinline', ''); v.setAttribute('aria-hidden', 'true');
    v.dataset.src = src; v.dataset.cur = cur; v.src = cur;
    return v;
  },
  // the streamed video changed for the whole one where it is, without a gap: the new one is set to the
  // same place under the old, and takes its place once it shows that frame
  swapIn(url, src) {
    const old = this.el;
    if (!old || old.dataset.src !== src || old.dataset.cur === url) return;
    const v = this.make(src, url);
    old.before(v);
    let done = false;
    const drop = () => { if (!done) { done = true; v.remove(); } };
    const take = () => {
      if (done) return;
      done = true;
      if (this.el !== old || old.dataset.src !== src) { v.remove(); return; }
      if (old.paused) v.pause();
      this.el = v;
      old.pause(); old.removeAttribute('src'); old.load(); old.remove();
      if (old.dataset.cur.startsWith('blob:') && old.dataset.cur !== this.whole?.url) URL.revokeObjectURL(old.dataset.cur);
    };
    setTimeout(drop, 15000);
    v.addEventListener('loadeddata', () => {
      if (done || this.el !== old) { drop(); return; }
      v.addEventListener('seeked', () => {
        if (done || this.el !== old) { drop(); return; }
        if (old.paused) { take(); return; }
        v.playbackRate = old.playbackRate;
        v.play().then(() => {
          v.currentTime = old.currentTime + 0.02;   // the old one moved on while this one started
          v.addEventListener('seeked', take, { once: true });
        }, drop);
      }, { once: true });
      v.currentTime = old.currentTime + (old.paused ? 0 : 0.3);
    }, { once: true });
  },
  srcOf(song, got) {
    const q = [(+S.mvblur || 0) >= 4 ? 'q=low' : '', got.v ? `v=${got.v}` : ''].filter(Boolean).join('&');
    return withAuth(`${API}/api/songs/${song.id}/mv.mp4${q ? `?${q}` : ''}`);
  },
  // while the song is picked in the list: its video comes down ahead too (after the sound)
  async prefetch(song) {
    const got = await api.get(`${API}/api/songs/${song.id}/mv`, 8000).catch(() => null);
    if (got?.state === 'video' && selected?.id === song.id) this.fetchWhole(this.srcOf(song, got)).catch(() => null);
  },
  async prepare(song) {
    let st, got;
    try { got = await api.get(`${API}/api/songs/${song.id}/mv`, 15000); st = got.state; } catch (_) { return 'old'; }
    if (st !== 'video') return st;
    // a dark video (a night scene, a black stage) under the blur and the shade came out all black:
    // lit up so its mean comes near a normal one's (at most 2.4 times)
    const lift = got.lum > 0 ? clamp(88 / got.lum, 1, 2.4) : 1;
    $('#mv').style.setProperty('--mvbr', (0.78 * lift).toFixed(2));
    $('#mv').style.setProperty('--mvbs', (0.85 * Math.min(lift, 1.8)).toFixed(2));
    const src = this.srcOf(song, got);
    // the whole video, if it comes while the song loads; else streamed for now
    const whole = this.fetchWhole(src);
    const url = await withTimeout(whole, ON_SERVER ? 20000 : 10000, '').catch(() => null);
    // through the tunnel the video is never streamed: its range requests, dropped and asked again at
    // every seek and reload, choked the tunnel for everyone (2026-12). Not here in time: this game has the
    // cover behind it, and the download goes on for the next one
    if (!url && ON_SERVER) return 'pending';
    const cur = url || src;
    if (!this.el) { this.el = this.make(src, cur); $('#mv').appendChild(this.el); }
    const v = this.el;
    if (v.dataset.cur !== cur) {
      const was = v.dataset.cur;
      v.dataset.src = src; v.dataset.cur = cur; v.src = cur;
      if (was?.startsWith('blob:') && was !== this.whole?.url) URL.revokeObjectURL(was);   // the last song's
    }
    if (!url) whole.then((u) => this.swapIn(u, src), () => null);
    v.pause();
    v.currentTime = 0;
    await withTimeout(new Promise((res, rej) => {
      if (v.readyState >= 3) { res(); return; }
      v.oncanplay = () => res();
      v.onerror = () => rej(new Error('뮤비 불러오기 실패'));
    }), 20000, '뮤비 불러오기 시간 초과');
    return 'video';
  },
  // a phone in power saving lets a video start only from a tap or a key: then it waits for the next one
  play() { this.el?.play().then(() => { this.blocked = false; }, () => { this.blocked = true; }); },
  pause() { if (this.el) { this.el.pause(); this.el.playbackRate = 1; } },
  rate(r) { if (this.el && Math.abs(this.el.playbackRate - r) > 0.005) this.el.playbackRate = r; },
  seek(t) { if (this.el) this.el.currentTime = Math.max(0, t); },
  time() { return this.el?.currentTime || 0; },
  // the download broke (the tunnel dropped a moment, the server computer restarted): the element stays
  // broken for good, so it is loaded again (and set to the song's place by the tick)
  broken() { const v = this.el; return !!v && (!!v.error || v.networkState === 3); },
  reload() {
    const v = this.el;
    if (!v || !v.dataset.src) return;
    const src = v.dataset.src;
    if (ON_SERVER && this.whole?.src !== src) return;   // not streamed through the tunnel (see prepare)
    v.dataset.cur =this.whole?.src === src ? this.whole.url : `${src}${src.includes('?') ? '&' : '?'}r=${Date.now() % 1e7}`;
    v.src = v.dataset.cur;
    v.load();
    if (!v.dataset.cur.startsWith('blob:')) this.fetchWhole(src).then((u) => this.swapIn(u, src), () => null);
  },
  // the stretch t .. t + s is already loaded
  has(t, s) {
    const b = this.el?.buffered;
    for (let i = 0; b && i < b.length; i++) if (b.start(i) <= t + 0.05 && b.end(i) >= t + s) return true;
    return false;
  },
  // the YouTube player's numbers: 1 playing, 2 paused, 3 waiting for data, 0 over
  state() {
    const v = this.el;
    if (!v) return -1;
    if (v.ended) return 0;
    if (v.paused) return 2;
    return v.readyState < 3 ? 3 : 1;
  },
};

/* ------------------------------------------------------------------ clock
   Maps performance.now()-style timestamps (rAF, key events) onto AudioContext time
   *as heard* (getOutputTimestamp already accounts for the output latency the browser
   knows about). The two user offsets then cover what it can't know:
     S.offset  (키 딜레이)  -> shifts judgement: input time - offset
     S.voffset (화면 싱크)  -> shifts drawing:   note positions use time - voffset   */
const Clock = {
  diff: null,
  reset() { this.diff = null; },
  sync() {
    const ctx = AudioSys.ctx;
    const est = ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0) - performance.now() / 1000;
    let s = est;
    if (ctx.getOutputTimestamp) {
      const ts = ctx.getOutputTimestamp();
      // a fresh stamp only, and one that agrees with the sound's own clock: just after the sound wakes up
      // (or while it is stuck) the stamp can be an old one, which put the song seconds ahead of its music:
      // notes already down and missed, no sound yet
      if (ts.contextTime > 0 && ts.performanceTime > 0 && performance.now() - ts.performanceTime < 500) {
        const st = ts.contextTime - ts.performanceTime / 1000;
        if (Math.abs(st - est) < 0.35) s = st;
      }
    }
    if (this.diff === null || Math.abs(s - this.diff) > 0.04) this.diff = s;
    else this.diff += (s - this.diff) * 0.03;
  },
  at(perfMs) { if (this.diff === null) this.sync(); return perfMs / 1000 + this.diff; },
};

/* Fullscreen. Playing on a touch screen goes fullscreen by itself and comes back out after the song;
   the toolbar button (touch screens) makes the whole site fullscreen and keeps it so between screens.
   iPhone Safari can't make a page fullscreen: the button explains the home-screen app instead,
   which opens without the browser bars (manifest.webmanifest). */
const Full = {
  user: false,    // the player turned it on with the button: leaving a song keeps it
  get el() { return document.fullscreenElement || document.webkitFullscreenElement || null; },
  get api() { return !!(document.fullscreenEnabled || document.webkitFullscreenEnabled); },
  get app() { return matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches || navigator.standalone === true; },
  enter(byUser) {
    if (this.el || !this.api) return;
    const de = document.documentElement;
    const go = de.requestFullscreen ? de.requestFullscreen({ navigationUI: 'hide' }) : de.webkitRequestFullscreen && de.webkitRequestFullscreen();
    if (byUser) this.user = true;
    if (go && go.then) go.then(() => this.lockEsc(), () => { if (byUser) this.user = false; });
  },
  // in fullscreen the browser takes Esc for itself; where it can, keep it for pause (leaving = hold Esc)
  lockEsc() {
    const kb = navigator.keyboard;
    if (kb && kb.lock) kb.lock(['Escape']).catch(() => {});
  },
  // automatic fullscreen (setting, on by default): asked for on a tap that starts something
  auto() { if (S.full && !this.app) this.enter(true); },
  exit(byUser) {
    if (!byUser && this.user) return;
    if (!this.el) return;
    const go = document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen && document.webkitExitFullscreen();
    if (go && go.catch) go.catch(() => {});
  },
  toggle() {
    if (this.el) { this.user = false; this.exit(true); } else if (this.api) this.enter(true);
    else $('#full-hint').classList.remove('hidden');
  },
  sync() {
    const b = $('#btn-full');
    // a touch screen in a browser tab; the home-screen app is fullscreen already, the PC has F11
    b.classList.toggle('hidden', !(TOUCH || this.api) || this.app);
    $('use', b).setAttribute('href', this.el ? '#i-shrink' : '#i-expand');
    b.title = this.el ? '전체화면 끄기' : '전체화면';
    b.setAttribute('aria-label', b.title);
    if (!this.el) this.user = false;   // left with the system's back / swipe
  },
};
$('#btn-full').addEventListener('click', () => Full.toggle());
// the first taps or keys of the page wake the sound, until it runs
const FIRST_TAP = ['pointerdown', 'touchend', 'click', 'keydown'];
function wakeOnFirstTap() {
  if (typeof game !== 'undefined' && game && game.paused) return;   // a paused song keeps its sound asleep
  AudioSys.unlock();
  // done once the browser really let it run (Firefox may not count a pointerdown, only the click)
  if (AudioSys.ctx.state === 'running') FIRST_TAP.forEach((ev) => removeEventListener(ev, wakeOnFirstTap, true));
}
FIRST_TAP.forEach((ev) => addEventListener(ev, wakeOnFirstTap, true));
$('#btn-full-hint-close').addEventListener('click', () => $('#full-hint').classList.add('hidden'));
$('#full-hint').addEventListener('click', (e) => { if (e.target.id === 'full-hint') e.currentTarget.classList.add('hidden'); });
['fullscreenchange', 'webkitfullscreenchange'].forEach((ev) => document.addEventListener(ev, () => Full.sync()));
Full.sync();
function exitFull() { Full.exit(false); }

/* ------------------------------------------------------------------ game */
/* ------------------------------------------------------------------ skins (Quaver .qs)
   A skin replaces the gear: stage, notes, receptors, lighting, judgement, combo and score
   pictures, laid out from its skin.ini (Quaver's 1366x768 units, scaled to the window height).
   Quaver skins come in 4K and 7K; 5K and 6K borrow the 7K pictures (4K ones if that is all
   there is). Everything else (song card, instrument flow, background effects) stays. */
function tintImage(img, color) {
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  const g = c.getContext('2d');
  g.drawImage(img, 0, 0);
  g.globalCompositeOperation = 'multiply'; g.fillStyle = color; g.fillRect(0, 0, c.width, c.height);
  g.globalCompositeOperation = 'destination-in'; g.drawImage(img, 0, 0);
  return c;
}
function laneCols(K, N) {
  if (K === N) return Array.from({ length: K }, (_, i) => i + 1);
  const fixed = { '7>6': [1, 2, 3, 5, 6, 7], '7>5': [2, 3, 4, 5, 6], '7>4': [2, 3, 5, 6], '4>5': [1, 2, 2, 3, 4], '4>6': [1, 2, 1, 4, 3, 4], '4>7': [1, 2, 1, 2, 4, 3, 4] };
  return fixed[`${N}>${K}`] || Array.from({ length: K }, (_, i) => 1 + Math.round(i * (N - 1) / (K - 1)));
}
const Skins = {
  list: [], metas: {}, sets: {},
  async refresh() { try { this.list = await api.get(API + '/api/skins'); } catch (_) { this.list = []; } return this.list; },
  forget(id) {
    delete this.metas[id];
    for (const k of Object.keys(this.sets)) if (k.startsWith(id + '|')) delete this.sets[k];
  },
  forKeys(id, K) {
    const k = `${id}|${K}`;
    if (!this.sets[k]) this.sets[k] = this.build(id, K).catch((e) => { delete this.sets[k]; throw e; });
    return this.sets[k];
  },
  async build(id, K) {
    const m = this.metas[id] || (this.metas[id] = await api.get(`${API}/api/skins/${encodeURIComponent(id)}`));
    const files = new Set(m.files);
    const modes = (m.modes || []).filter((n) => files.has(`${n}k/hitobjects/note-hitobject-1.png`));
    if (!modes.length) throw new Error('이 스킨에 노트 그래픽 없음');
    const N = modes.includes(K) ? K : K <= 4 ? (modes.includes(4) ? 4 : 7) : (modes.includes(7) ? 7 : 4);
    const dir = `${N}k`, ini = m.ini[dir] || {}, cols = laneCols(K, N);
    const base = `${API}/api/skins/${encodeURIComponent(id)}/f/`;
    const load = (p) => (p && files.has(p) ? new Promise(async (res) => {
      const im = new Image(); im.crossOrigin = 'anonymous';
      im.onload = () => res(im); im.onerror = () => res(null);
      im.src = withAuth(base + p + (m.rev ? `?v=${encodeURIComponent(m.rev)}` : ''));   // rev: the skin's pictures were redrawn (a day's cache)
    }) : Promise.resolve(null));
    // a picture or a sprite sheet ("name@ROWSxCOLS.png")
    const sheet = async (prefix) => {
      const f = m.files.find((x) => x.startsWith(prefix) && /^(@\d+x\d+)?\.(png|jpe?g)$/.test(x.slice(prefix.length)));
      const img = f && await load(f);
      if (!img) return null;
      const mm = f.match(/@(\d+)x(\d+)\./), rows = mm ? +mm[1] : 1, cs = mm ? +mm[2] : 1;
      return { img, rows, cols: cs, n: rows * cs };
    };
    const per = (fn) => Promise.all(cols.map((c) => load(fn(c))));
    const num = (k, d) => { const v = parseFloat(ini[k]); return Number.isFinite(v) ? v : d; };
    const flag = (k, d) => (ini[k] == null ? d : /^true$/i.test(String(ini[k]).trim()));
    const rgb = (k, d) => {
      const p = String(ini[k] || '').split(',').map((x) => parseInt(x, 10));
      return p.length >= 3 && p.slice(0, 3).every(Number.isFinite) ? `rgb(${p[0]},${p[1]},${p[2]})` : d;
    };
    const ho = `${dir}/hitobjects/`;
    const [note, lnHead, lnBody, lnEnd, recUp, recDown, bg, left, right, hitpos, timing, colImg, hit, hold, hbBg, hbFg] = await Promise.all([
      per((c) => `${ho}note-hitobject-${c}.png`), per((c) => `${ho}note-holdhitobject-${c}.png`),
      per((c) => `${ho}note-holdbody-${c}.png`), per((c) => `${ho}note-holdend-${c}.png`),
      per((c) => `${dir}/receptors/receptor-up-${c}.png`), per((c) => `${dir}/receptors/receptor-down-${c}.png`),
      load(`${dir}/stage/stage-bgmask.png`), load(`${dir}/stage/stage-left-border.png`), load(`${dir}/stage/stage-right-border.png`),
      load(`${dir}/stage/stage-hitposition-overlay.png`), load(`${dir}/stage/stage-timingbar.png`),
      load(`${dir}/lighting/column-lighting.png`), sheet(`${dir}/lighting/hitlighting`), sheet(`${dir}/lighting/holdlighting`),
      load('health/health-background.png'), load('health/health-foreground.png'),
    ]);
    const judges = {};
    await Promise.all(['marv', 'perf', 'great', 'good', 'okay', 'miss'].map(async (k) => { judges[k] = await sheet(`judgements/judge-${k}`); }));
    const digits = async (p) => {
      const a = await Promise.all(Array.from({ length: 10 }, (_, i) => load(`numbers/${p}-${i}.png`)));
      return a.every(Boolean) ? a : null;
    };
    const [combo, score] = await Promise.all([digits('combo'), digits('score')]);
    if (score) [score.dot, score.pct] = await Promise.all([load('numbers/score-decimal.png'), load('numbers/score-percent.png')]);
    const colColor = cols.map((c) => rgb(`columncolor${c}`, 'rgb(255,255,255)'));
    const tinted = {};   // the grey column light, coloured per column
    const colLight = colColor.map((c) => (colImg ? (tinted[c] || (tinted[c] = tintImage(colImg, c))) : null));
    return {
      name: m.name, N, cols, note, lnHead, lnBody, lnEnd, recUp, recDown, bg, left, right, hitpos, timing, colLight, colColor,
      hit, hold, judges, combo, score, hbBg, hbFg,
      colSize: num('columnsize', N === 4 ? 85 : 60), hitPos: num('hitposoffsety', 0), recOff: num('receptorposoffsety', 0),
      wNote: num('widthfornoteheightscale', 0),
      notePad: num('notepadding', 0), recOver: flag('receptorsoverhitobjects', true), drawEnd: flag('drawlongnoteend', true),
      bgAlpha: clamp(num('bgmaskalpha', 1), 0, 1), colLightScale: num('columnlightingscale', 1), colLightOff: num('columnlightingoffsety', 0),
      hlX: num('hitlightingx', 0), hlY: num('hitlightingy', 0), hlFps: num('hitlightingfps', 60) || 60, hlScale: num('hitlightingscale', 100),
      holdFps: num('holdlightingfps', 60) || 60, holdScale: num('holdlightingscale', 100),
      burstY: num('judgementburstposy', 0), burstScale: num('judgementhitburstscale', 150), burstFps: num('judgementhitburstfps', 60) || 60,
      comboX: num('comboposx', 0), comboY: num('comboposy', 0), comboScale: num('combodisplayscale', 100),
      scoreX: num('scoredisplayposx', 10), scoreY: num('scoredisplayposy', 5), scoreScale: num('scoredisplayscale', 100),
      accX: num('accuracydisplayposx', -10), accY: num('accuracydisplayposy', 5), accScale: num('accuracydisplayscale', 100),
      hbType: ini.healthbartype || 'Vertical', hbAlign: ini.healthbarkeysalignment || 'LeftStage',
      hbX: num('healthbarposoffsetx', 0), hbY: num('healthbarposoffsety', 0), hbScale: num('healthbarscale', 100),
      timingPx: num('timingbarpixelsize', 2), timingColor: rgb('timinglinecolor', 'rgb(255,255,255)'),
      progA: rgb('songtimeprogressactivecolor', 'rgb(255,255,255)'), progI: rgb('songtimeprogressinactivecolor', 'rgb(90,90,90)'),
    };
  },
};

/* Glows in the game, made once through an SVG filter and then only copied. The canvas's shadowBlur
   blurred the combo, the judgement word and the disc's halo again on every frame; now a picture is
   blurred when what it shows changes (a new combo number, another song's colour) and drawn as it is
   otherwise. Browsers whose canvas has no filter make the same picture once with shadowBlur. */
const Glow = {
  pics: new Map(), ids: new Map(), MAX: 48,
  svg: typeof CanvasRenderingContext2D !== 'undefined' && 'filter' in CanvasRenderingContext2D.prototype,
  // the filter for a halo of this colour and blur (in pixels of the picture); keep: the shape stays on top
  filter(sd, color, keep) {
    const k = `${sd}|${color}|${keep}`;
    let id = this.ids.get(k);
    if (!id) {
      id = `glow-${this.ids.size + 1}`;
      $('#fx-defs').insertAdjacentHTML('beforeend', `<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%" color-interpolation-filters="sRGB">
        <feFlood flood-color="${color}" result="c"/><feComposite in="c" in2="SourceAlpha" operator="in" result="s"/>
        <feGaussianBlur in="s" stdDeviation="${sd}" result="b"/>
        ${keep ? '<feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>' : ''}</filter>`);
      this.ids.set(k, id);
    }
    return id;
  },
  // what draw() puts in a w x h box (CSS pixels), with a halo like shadowBlur = blur in that colour
  make(key, w, h, dpr, blur, color, draw, keep = true) {
    let c = this.pics.get(key);
    if (c) { this.pics.delete(key); this.pics.set(key, c); return c; }   // kept: last used goes last
    const pad = Math.ceil(blur * 1.5) + 2, W = Math.max(1, Math.ceil((w + pad * 2) * dpr)), H = Math.max(1, Math.ceil((h + pad * 2) * dpr));
    const a = document.createElement('canvas'); a.width = W; a.height = H;
    const ag = a.getContext('2d');
    ag.scale(dpr, dpr); ag.translate(pad, pad); draw(ag);
    c = document.createElement('canvas'); c.width = W; c.height = H;
    const cg = c.getContext('2d');
    if (this.svg) {
      cg.filter = `url(#${this.filter(+(blur * dpr / 2).toFixed(1), color, keep)})`;
      cg.drawImage(a, 0, 0);
      cg.filter = 'none';
    } else {
      cg.shadowColor = color; cg.shadowBlur = blur * dpr;
      if (keep) cg.drawImage(a, 0, 0);
      else { cg.shadowOffsetX = W; cg.drawImage(a, -W, 0); }   // the halo alone
    }
    c.pad = pad; c.cw = W / dpr; c.ch = H / dpr;
    this.pics.set(key, c);
    if (this.pics.size > this.MAX) this.pics.delete(this.pics.keys().next().value);
    return c;
  },
  // a picture from make(), its box's corner at x, y
  put(g, c, x, y) { g.drawImage(c, x - c.pad, y - c.pad, c.cw, c.ch); },
};

class Game {
  // a line of text centred on (0, 0) of its baseline, with a glow; fill: a colour, or (ctx, width) => a gradient
  glowText(g, text, size, font, fill, color, blur) {
    g.font = font;
    const tw = g.measureText(text).width, fk = typeof fill === 'string' ? fill : fill.key;
    const c = Glow.make(`t|${font}|${fk}|${color}|${blur}|${this.dpr}|${text}`, tw, size * 1.3, this.dpr, blur, color, (x) => {
      x.font = font; x.textBaseline = 'alphabetic';
      x.fillStyle = typeof fill === 'string' ? fill : fill(x, tw);
      x.fillText(text, 0, size);
    });
    Glow.put(g, c, -tw / 2, -size);
  }

  // the combo: a halo per digit, made once each, and the number written over them. A picture per number
  // was a new pair of canvases and a blur on every hit
  glowDigits(g, text, font, size, fill, color, blur) {
    g.font = font;
    let x = -g.measureText(text).width / 2;
    for (const ch of text) {
      const w = g.measureText(ch).width;
      Glow.put(g, Glow.make(`n|${font}|${color}|${blur}|${this.dpr}|${ch}`, w, size * 1.3, this.dpr, blur, color, (c) => {
        c.font = font; c.textBaseline = 'alphabetic'; c.fillStyle = '#fff';
        c.fillText(ch, 0, size);
      }, false), x, -size);
      x += w;
    }
    g.fillStyle = fill;
    g.fillText(text, 0, 0);
  }

  // the settings this play ran with, kept with a clear so others can see them on the board
  playSet() {
    const skin = GEARS[S.skin] || (this.sk ? (Skins.list.find((m) => m.id === S.skin)?.name || '사용자 스킨') : '');
    return { speed: S.speed, offset: S.offset, voffset: S.voffset, yoff: S.yoff, tap: S.tap > 0 ? 1 : 0,
      yt: this.yt ? 1 : 0, persp: this.persp ? 1 : 0, mv: this.mvOn ? 1 : 0, skin };
  }

  constructor() {
    this.cv = $('#game-canvas');
    this.g = this.cv.getContext('2d');
    this.keyBox = $('#gear-keys');   // the glass key tiles under the judgement line (built-in gear only)
    this.keyEls = [];
    this.keyOn = [];
    this.bg = document.createElement('canvas');
    this.thumb = null;
    this.running = false;
    this.paused = false;
    this.raf = 0;
    addEventListener('resize', () => this.resize());
    addEventListener('keydown', (e) => this.onKeyDown(e));
    addEventListener('keyup', (e) => this.onKeyUp(e));
    addEventListener('blur', () => { if (this.running && (!this.paused || this.cd) && !this.finished) this.pause(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden && this.running && (!this.paused || this.cd) && !this.finished) this.pause(); });
    // touch / pen / mouse: every lane is a touch pad over its whole height
    this.ptrLane = new Map();
    this.ptrPos = new Map();   // pointer -> where it last was, to tell a real finger from a lost one
    for (const [ev, kind] of [['pointerdown', 'down'], ['pointermove', 'move'], ['pointerup', 'up'], ['pointercancel', 'up'], ['lostpointercapture', 'up']]) {
      this.cv.addEventListener(ev, (e) => this.onPointer(e, kind), { passive: false });
    }
    // a finger lifted anywhere lets go of its lane, wherever the lift was sent
    for (const ev of ['pointerup', 'pointercancel']) addEventListener(ev, (e) => this.ptrUp(e.pointerId, e.timeStamp), true);
    // no finger left on the glass: nothing can still be held by touch; more fingers held than there
    // are on the glass: the ones far from every real finger were lifted without a word
    for (const ev of ['touchstart', 'touchend', 'touchcancel']) {
      addEventListener(ev, (e) => { if (!e.touches.length) this.ptrAllUp(e.timeStamp); else this.ptrHeal(e.touches, e.timeStamp); }, true);
    }
    this.cv.addEventListener('contextmenu', (e) => e.preventDefault());
    $('#btn-pause').addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); if (this.running && !this.finished) (this.paused && !this.cd ? this.resume() : this.pause()); });
    $$('#pause-overlay [data-act]').forEach((b) => b.addEventListener('click', () => this.action(b.dataset.act)));
    $('#yt-tap').addEventListener('click', () => { Tube.play(); $('#yt-tap').classList.add('hidden'); });
    Tube.onError = (why) => {
      if (!this.running) return;
      toast(why, 4000);
      if (this.yt) this.quit(); else if (this.bgv === Tube) { this.mvOn = false; Tube.show(false); }
    };
    $$('#pause-tap button').forEach((b) => b.addEventListener('click', () => { S.tap = +b.dataset.v; saveSettings(); this.applySettings(); }));
    $$('#pause-overlay [data-tune]').forEach((b) => b.addEventListener('click', () => {
      const k = b.dataset.tune, d = +b.dataset.d;
      if (k === 'speed') S.speed = clamp(+(S.speed + d).toFixed(1), 1, 10);
      else if (k === 'line') { this.moveLine(S.line + d); return; }
      else S[k] = clamp(S[k] + d, -OFFSET_LIMIT, OFFSET_LIMIT);
      saveSettings(); this.tuneInfo();
    }));
    // the numbers between − and + take typing too
    const tuned = { speed: ['#pause-speed', 1, 10, 0.1, '스크롤 속도'], offset: ['#pause-offset', -OFFSET_LIMIT, OFFSET_LIMIT, 1, '키 딜레이 (ms)'],
      voffset: ['#pause-voffset', -OFFSET_LIMIT, OFFSET_LIMIT, 1, '화면 싱크 (ms)'], yoff: ['#pause-yoffset', -OFFSET_LIMIT, OFFSET_LIMIT, 1, '유튜브 싱크 (ms)'], line: ['#pause-line', LINE.min, LINE.max, 1, '판정선 높이'] };
    for (const [k, [sel, min, max, step, label]] of Object.entries(tuned)) {
      if (!$(sel)) continue;
      typeIn($(sel), { get: () => S[k], set: (x) => { if (k === 'line') { this.moveLine(x); return; } S[k] = x; saveSettings(); this.tuneInfo(); }, min, max, step, label });
    }
  }

  async open(song, keys, diff) {
    Preview.stop(0.2);
    this.song = song; this.keys = keys; this.diff = diff;
    // the sound first, while the Play tap is fresh: Firefox spends the tap on the fullscreen below,
    // and Safari / Firefox leave a resume() asked for after that pending for good
    AudioSys.unlock();
    if (S.full) Full.auto(); else if (TOUCH) Full.enter(false);
    if (document.activeElement) document.activeElement.blur();
    show('game');
    $('#loading-overlay').classList.remove('hidden');
    $('#pause-overlay').classList.add('hidden');
    const vid = ytIdOf(song);
    // every song plays from the files the server downloaded (sound and video), never YouTube's player;
    // an old "YouTube" setting left in a browser is ignored
    const useYt = false, wantMv = !!(S.mv && vid);
    $('#loading-text').textContent = useYt ? '채보와 유튜브 영상을 불러오는 중…' : '채보와 음원을 불러오는 중…';
    Tube.show(false);
    $('#mv').style.removeProperty('--mvbr'); $('#mv').style.removeProperty('--mvbs');
    try {
      await AudioSys.wake();
      let tubeErr = null;
      const viaTube = () => Tube.prepare(vid, !useYt).then(() => Tube.warm()).then(() => true, (e) => { tubeErr = e.message; return false; });
      const tube = useYt ? viaTube() : Promise.resolve(false);
      // behind the notes: 'file' (the server's video), 'tube' (YouTube's player), or the cover
      const back = !wantMv ? Promise.resolve(null)
        : useYt ? tube.then((ok) => (ok ? 'tube' : null))
          : MvFile.prepare(song).then(
            (st) => (st === 'old' ? 'slow' : st === 'video' ? 'file' : st),
            (e) => { tubeErr = e.message; return 'fail'; });
      const [chart, buf, tubeOk, skin, bgKind] = await Promise.all([
        api.get(`${API}/api/songs/${song.id}/chart?keys=${keys}&difficulty=${encodeURIComponent(diff)}&vocals=${S.vocals}`),
        useYt ? Promise.resolve(null) : withTimeout(AudioSys.load(song.id), 120000, '음원 다운로드 시간 초과. 다시 시도하세요'),
        tube,
        S.skin && !GEARS[S.skin] ? Skins.forKeys(S.skin, keys).catch((e) => { toast(`스킨 불러오기 실패, 기본 기어 사용: ${e.message}`, 3500); return null; }) : null,
        back,
      ]);
      this.chart = chart;
      this.sk = skin;
      this.gearV = S.skin === '@v2' ? 2 : 1;
      this.buffer = buf;
      this.yt = useYt && tubeOk;
      if (useYt && !tubeOk) {   // YouTube said no: play the file on this PC instead
        toast(`${tubeErr}. 이번 판은 내 PC 음원으로 재생`, 4500);
        this.buffer = await AudioSys.load(song.id);
      } else if (bgKind === 'fail') {
        toast(`뮤비 배경 재생 실패: ${tubeErr}`, 3500);
      } else if (bgKind === 'pending') {
        toast('뮤비 받는 중. 다음 판부터 영상 배경', 3000);
      } else if (bgKind === 'cover') {
        toast('이 곡 영상은 멈춘 그림(앨범 커버, 가사 영상)이라 커버로 배경', 3500);
      } else if (bgKind === 'slow') {
        toast('서버가 뮤비 상태에 답하지 않아 이번 판은 커버로 배경', 3000);
      } else if (bgKind === 'none') {
        toast('이 곡 뮤비를 받지 못해 커버로 배경', 3000);
      }
      this.bgv = bgKind === 'file' ? MvFile : Tube;
      this.mvOn = bgKind === 'file' || bgKind === 'tube';
      this.dur = this.buffer ? this.buffer.duration : (chart.meta.duration || song.duration || 0);
      this.cover = await loadCover(song);
      this.tint = pickTint(this.cover) || DEFAULT_TINT;
      this.dName = diffName(diff, chart.meta);
      this.disc = null;
      this.thumb = null;
      if (song.has_thumb) {
        const img = new Image(); img.crossOrigin = 'anonymous';
        img.src = withAuth(`${API}/api/songs/${song.id}/thumb`);
        await img.decode().catch(() => null);
        if (img.naturalWidth) this.thumb = img;
      }
    } catch (e) {
      toast('불러오기 실패: ' + e.message, 4000);
      show('home');
      return;
    }
    // the sound is still asleep (Safari wanted a tap of its own): one tap starts the song
    if (!this.yt && AudioSys.ctx.state !== 'running') await this.tapToStart();
    // the song (music fetched ahead comes back at once) starts only once the sound is really playing
    if (!this.yt) await AudioSys.flowing();
    $('#loading-overlay').classList.add('hidden');
    this.resize();
    this.start();
  }
  tapToStart() {
    const ov = $('#loading-overlay');
    $('#loading-text').textContent = '화면을 탭하면 시작';
    ov.classList.add('tap');
    return new Promise((res) => {
      // click / touchend / keydown: what Safari and Firefox count as a tap that may start sound
      const evs = [[ov, 'click'], [ov, 'touchend'], [window, 'keydown']];
      const go = (e) => {
        if (e.type === 'keydown' && (e.repeat || e.key === 'Escape')) return;
        evs.forEach(([t, ev]) => t.removeEventListener(ev, go, true));
        AudioSys.unlock();
        ov.classList.remove('tap');
        AudioSys.wake().then(res);
      };
      evs.forEach(([t, ev]) => t.addEventListener(ev, go, true));
    });
  }

  /* ---------------- setup */
  build() {
    const K = this.keys;
    this.notes = this.chart.notes.map((n, i) => ({ id: i, t: n.t, lane: n.l, end: n.e, src: n.k, state: 0, res: null }));
    this.lanes = Array.from({ length: K }, () => []);
    for (const n of this.notes) this.lanes[n.lane].push(n);
    this.ptr = new Array(K).fill(0);
    this.laneHold = new Array(K).fill(0);
    this.ptrLane.clear();
    this.drawStart = 0;
    this.total = this.chart.meta.judgements || 1;
    this.counts = { perfect: 0, great: 0, good: 0, miss: 0 };
    this.sum = 0; this.judged = 0;
    this.combo = 0; this.maxCombo = 0;
    this.fast = 0; this.slow = 0;
    this.timeline = [];
    this.pressed = new Array(K).fill(false);
    this.beam = new Array(K).fill(0);
    this.laneFlash = new Array(K).fill(0);
    this.holding = new Array(K).fill(null);
    this.skHit = new Array(K).fill(null);
    this.particles = [];
    this.rings = [];
    this.pillars = [];
    this.glows = [];
    this.judgeFx = null;
    this.comboT = -9;
    this.groove = { gauge: 0, level: 1, flash: 0 };
    this.shake = 0; this.pulse = 0; this.flash = 0; this.bassGlow = 0; this.bassHue = 30; this.zoom = 0;
    this.spec = new Float32Array(40); this.mvZ = 0;
    this.fxPtr = { drums: 0, bass: 0, impacts: 0, callouts: 0, beats: 0, melody: 0, leads: 0 };
    this.melTrail = []; this.lead = null; this.leadT = -9;
    this.callout = null;
    this.milestone = null;
    this.fcShow = null;
    this.displayScore = 0;
    this.lastNoteEnd = this.notes.reduce((m, n) => Math.max(m, n.end ?? n.t), 0);
    this.finished = false;
    this.auto = !!S.auto;
    this.now = -LEAD_IN;
    this.view = -LEAD_IN;
    this.drawBackground();
  }

  start() {
    this.build();
    this.stopSource();
    Clock.reset();
    $('#yt-tap').classList.add('hidden');
    if (this.yt) {
      // the video is the clock: count in on our own, then follow the player
      Tube.player.setVolume(Math.round(S.music * 100));
      Tube.seek(0);
      const now = performance.now();
      this.yc = { mode: 'lead', lead0: now, t: -LEAD_IN, perf: now, played: false, wait0: 0, kick: 0, pausedAt: 0, reseek: 0 };
    } else {
      const ctx = AudioSys.ctx;
      AudioSys.music.gain.value = S.music;
      const src = ctx.createBufferSource();
      src.buffer = this.buffer;
      src.connect(AudioSys.music);
      this.startCtx = ctx.currentTime + LEAD_IN;
      src.start(this.startCtx);
      this.source = src;
      if (this.mvOn) { this.bgv.seek(0); this.mvs = { kick: 0, check: 0, seek: 0, hold: false, vt: 0, moved: performance.now(), lead: 0.75, good: performance.now(), reload: 0 }; }
    }
    Tube.show(this.mvOn, this.bgv === MvFile);
    this.running = true;
    this.paused = false;
    this.ctxT = null; this.ctxMoved = performance.now();
    if (!this.raf) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  stopSource() {
    if (this.source) { try { this.source.stop(); } catch (_) { /* empty */ } this.source.disconnect(); this.source = null; }
    if (this.yt) Tube.pause();
    if (this.mvOn) this.bgv.pause();
  }

  /* ---------------- song time: judgement clock (키 딜레이) and display clock (화면 싱크).
     YouTube mode adds 유튜브 싱크 to both: it moves the whole song, as heard. */
  baseTime(perfMs) {
    if (!this.yt) return Clock.at(perfMs) - this.startCtx;
    const c = this.yc;
    if (c.mode === 'lead') return Math.min(0, -LEAD_IN + (perfMs - c.lead0) / 1000);
    if (c.mode === 'run') return c.t + (perfMs - c.perf) / 1000;
    return c.t;   // waiting for the video (buffering, ad, paused)
  }
  ytShift() { return this.yt ? S.yoff : 0; }
  songTime(perfMs) { return this.baseTime(perfMs) - (S.offset + this.ytShift()) / 1000; }
  viewTime(perfMs) { return this.baseTime(perfMs) - (S.voffset + this.ytShift()) / 1000; }

  /* The player only reports its position every so often (and extrapolates in between), so
     the game keeps its own smooth clock and steers it toward the video a few ms per frame,
     the whole song long. A big gap (seek, stall) snaps straight to the video. */
  ytTick(perf) {
    const c = this.yc, st = Tube.state();
    if (c.mode === 'lead') {
      const t = -LEAD_IN + (perf - c.lead0) / 1000;
      if (!c.played && t >= -0.3) { Tube.play(); c.played = true; c.wait0 = perf; }
      // still where the last play left it (the seek to the start not done yet): taken as the song's time,
      // that put every note in the past, all missed at once, then jumped back to the start
      if (c.played && st === 1 && Tube.time() > 2.5 && perf - c.reseek > 800) { c.reseek = perf; Tube.seek(0); return; }
      if (c.played && st === 1 && Tube.time() > 0.02 && Tube.time() <= 2.5) this.ytAnchor(perf, Tube.time() - (performance.now() - perf) / 1000);
      else if (c.played && perf - c.wait0 > 3500 && st !== 3) $('#yt-tap').classList.remove('hidden');
      return;
    }
    if (c.mode === 'hold') {
      if (st === 1) this.ytAnchor(perf, Tube.time() - (performance.now() - perf) / 1000);
      else if (st === 2 && perf - c.kick > 1500) { c.kick = perf; Tube.play(); }
      if (st !== 1 && st !== 3 && perf - c.perf > 3500) $('#yt-tap').classList.remove('hidden');
      return;
    }
    const est = c.t + (perf - c.perf) / 1000;
    c.perf = perf;
    if (st === 3 || st === 2 || st === -1) { c.t = est; c.mode = 'hold'; return; }
    if (st === 0) { c.t = est; return; }   // the video is over: let the clock run out
    // the player extrapolates its time to the moment we ask, a little after this frame began
    const vt = Tube.time() - (performance.now() - perf) / 1000;
    const err = vt - est;
    c.err = err;
    c.t = Math.abs(err) > 0.25 ? vt : est + clamp(err * 0.06, -0.004, 0.004);
  }
  ytAnchor(perf, t) {
    const c = this.yc;
    c.t = t; c.perf = perf; c.mode = 'run';
    $('#yt-tap').classList.add('hidden');
  }
  // file mode with the video as a backdrop: the sound is the clock, the video follows loosely
  mvTick(t, perf) {
    const m = this.mvs, v = this.bgv, st = v.state();
    if (t < 0) return;
    if (v === MvFile) { this.mvFileTick(t, perf, st); return; }
    if (st !== 1 && st !== 3) {
      if (st !== 0 && perf - m.kick > 1200) { m.kick = perf; v.seek(t + 0.2); v.play(); }
      return;
    }
    if (st === 1 && perf - m.check > 400) {
      m.check = perf;
      if (Math.abs(v.time() - t) > 0.3 && perf - m.seek > 2500) { m.seek = perf; v.seek(t + 0.15); }
    }
  }

  /* The server's video file under the song. It catches up by playing a little faster, and waits (still)
     when it is ahead. When it falls far behind or its picture stops (the data came too slowly, over a
     phone or a far connection), it jumps ahead of the song by about the time the data takes to come,
     longer each time that was not enough, and waits there for the song: so a slow connection shows a
     few still moments, never a video stuck jumping to where it can't load in time. */
  mvFileTick(t, perf, st) {
    const m = this.mvs, v = MvFile;
    const dur = v.el.duration || 0;
    if (st === 0 && t >= dur - 0.5) return;   // the video is over
    // broken, over too early, or not playing right for a long while with nothing coming in (a download
    // still under way is left to finish: loading again would only start it over): load it again
    const idle = v.el.networkState !== 2 && !v.blocked;   // (a phone waiting for a tap to play is not stuck)
    if (v.broken() || st === 0 || (idle && perf - (m.good || perf) > 8000)) {
      if (perf - (m.reload || 0) > 4000) {
        m.reload = perf; m.good = perf; m.hold = false; m.moved = perf; m.kick = 0; m.lead = Math.max(m.lead, 1.5);
        v.reload();
      }
      return;
    }
    const vt = v.time(), err = vt - t;
    // playing along with the song (or waiting for it on purpose): all is well
    if (m.hold || (st === 1 && Math.abs(err) < 1.5)) m.good = perf;
    if (m.hold) {   // ahead of the song: still until it catches up
      if (err <= 0.03 || err > 6) { m.hold = false; m.moved = perf; v.play(); }
      return;
    }
    if (st === 2) {   // paused, not by us (the browser, power saving): again, where the song is
      if (perf - m.kick > 1200) { m.kick = perf; m.moved = perf; v.seek(t + 0.03); v.play(); }
      return;
    }
    if (Math.abs(vt - m.vt) > 0.01) { m.vt = vt; m.moved = perf; }
    if (perf - m.check < 200) return;
    m.check = perf;
    if (err > 0.35) { m.hold = true; v.pause(); return; }
    if (err < -2.5 || perf - m.moved > 1500) {
      if (perf - m.seek > 2500) {
        const ready = v.has(t, 1);
        m.lead = ready ? 0.75 : Math.min(6, m.lead * 1.6);
        m.seek = perf; m.moved = perf;
        v.seek(t + (ready ? 0.03 : m.lead));
      }
      return;
    }
    // behind: one steady faster rate until it is level again. A new rate five times a second, for a few
    // hundredths behind a blurred picture, made the browser set its video up again and again
    if (err < -0.12) m.fast = true; else if (err > -0.02) m.fast = false;
    if (st === 1) v.rate(!m.fast ? 1 : err < -0.6 ? 1.5 : 1.15);
  }

  /* ---------------- input */
  onKeyDown(e) {
    if (!$('#settings').classList.contains('hidden')) return;   // settings over the pause screen: keys are theirs
    if (!$('#game').classList.contains('active')) {
      if ($('#result').classList.contains('active')) {
        if (e.code === 'KeyR') { e.preventDefault(); this.retry(); }
        if (e.code === 'Enter' || e.code === 'Escape') { e.preventDefault(); this.backToList(); }
      }
      return;
    }
    if (!this.running) return;
    if (e.code === 'Escape') { e.preventDefault(); this.paused && !this.cd ? this.resume() : this.pause(); return; }
    if (e.shiftKey && (e.code === 'F3' || e.code === 'F4')) { e.preventDefault(); this.moveLine(S.line + (e.code === 'F4' ? 1 : -1)); return; }   // the judgement line down / up
    if (e.code === 'F3' || e.code === 'F4') { e.preventDefault(); S.speed = clamp(+(S.speed + (e.code === 'F4' ? 0.1 : -0.1)).toFixed(1), 1, 10); saveSettings(); this.tuneInfo(); return; }
    if (e.code === 'F7' || e.code === 'F8') {  // F7/F8 키 딜레이, Shift 화면 싱크, Ctrl 유튜브 싱크
      e.preventDefault();
      const k = e.shiftKey ? 'voffset' : e.ctrlKey && this.yt ? 'yoff' : 'offset';
      S[k] = clamp(S[k] + (e.code === 'F8' ? 5 : -5), -OFFSET_LIMIT, OFFSET_LIMIT);
      saveSettings(); this.tuneInfo(); return;
    }
    if (this.paused) {
      if (e.code === 'KeyR') this.action('restart');
      if (e.code === 'KeyQ') this.action('quit');
      return;
    }
    if (e.code === 'Enter' && this.notesDone()) { e.preventDefault(); this.finish(); return; }
    const lane = KEYMAPS[this.keys].indexOf(e.code);
    if (lane < 0) return;
    e.preventDefault();
    if (e.repeat) return;
    this.laneDown(lane, e.timeStamp);
  }
  onKeyUp(e) {
    if (!this.running || !this.notes) return;
    const lane = KEYMAPS[this.keys].indexOf(e.code);
    if (lane < 0) return;
    this.laneUp(lane, e.timeStamp);
  }

  laneAt(x) { return clamp(Math.floor((x - this.fieldX) / this.laneW), 0, this.keys - 1); }
  onPointer(e, kind) {
    if (!this.running || !this.notes) return;
    e.preventDefault();
    if (kind === 'down') {
      if (e.pointerType !== 'mouse') TOUCH = true;
      if (this.paused) return;
      if (this.notesDone() && !this.finished && this.now > this.lastNoteEnd + 1) { this.finish(); return; }
      try { this.cv.setPointerCapture(e.pointerId); } catch (_) { /* empty */ }
      this.ptrUp(e.pointerId, e.timeStamp);   // this id's last lift was lost: let go of that lane first
      const l = this.laneAt(e.clientX);
      this.ptrLane.set(e.pointerId, l);
      this.ptrPos.set(e.pointerId, { x: e.clientX, y: e.clientY, touch: e.pointerType === 'touch' });
      this.laneDown(l, e.timeStamp);
    } else if (kind === 'move') {
      const old = this.ptrLane.get(e.pointerId);
      if (old === undefined || this.paused) return;
      const l = this.laneAt(e.clientX);
      const pp = this.ptrPos.get(e.pointerId);
      if (pp) { pp.x = e.clientX; pp.y = e.clientY; }
      if (l === old) return;
      // sliding a finger onto the next lane taps it (rolls / trills on glass)
      this.ptrLane.set(e.pointerId, l);
      this.laneUp(old, e.timeStamp);
      this.laneDown(l, e.timeStamp);
    } else this.ptrUp(e.pointerId, e.timeStamp);
  }
  ptrUp(id, ts) {
    if (!this.ptrLane) return;
    const l = this.ptrLane.get(id);
    if (l === undefined) return;
    this.ptrLane.delete(id);
    this.ptrPos.delete(id);
    this.laneUp(l, ts);
  }
  ptrHeal(touches, ts) {
    if (!this.ptrLane) return;
    const ids = [...this.ptrLane.keys()].filter((id) => (this.ptrPos.get(id) || {}).touch);
    let extra = ids.length - touches.length;
    if (extra <= 0) return;
    const gone = ids.map((id) => {
      const p = this.ptrPos.get(id);
      let d = Infinity;
      for (const t of touches) d = Math.min(d, (t.clientX - p.x) ** 2 + (t.clientY - p.y) ** 2);
      return [d, id];
    }).sort((a, b) => b[0] - a[0]);
    for (const [, id] of gone) { if (extra-- <= 0) break; this.ptrUp(id, ts); }
  }
  ptrAllUp(ts) {
    if (!this.ptrLane) return;
    for (const id of [...this.ptrLane.keys()]) this.ptrUp(id, ts);
  }
  laneDown(lane, ts) {
    this.laneHold[lane]++;
    this.pressed[lane] = true;
    this.beam[lane] = 1;
    AudioSys.hit();
    if (this.auto) return;
    Clock.sync();
    this.press(lane, this.songTime(ts || performance.now()));
  }
  laneUp(lane, ts) {
    this.laneHold[lane] = Math.max(0, this.laneHold[lane] - 1);
    if (this.laneHold[lane] > 0) return;  // another finger / key still on this lane
    this.pressed[lane] = false;
    if (this.auto || this.paused) return;
    const n = this.holding[lane];
    if (n) this.release(n, lane, this.songTime(ts || performance.now()));
  }

  press(lane, t) {
    const list = this.lanes[lane];
    let i = this.ptr[lane];
    while (i < list.length && list[i].state === 2) i++;
    let best = null, bd = 1e9;
    for (let j = i; j < Math.min(list.length, i + 3); j++) {
      const n = list[j];
      if (n.state !== 0) continue;
      const d = t - n.t;
      if (Math.abs(d) < Math.abs(bd)) { best = n; bd = d; }
    }
    if (!best || bd < -EARLY_MISS || bd > JUDGES[2].win) return; // ghost tap
    const jd = JUDGES.find((J) => Math.abs(bd) <= J.win) || MISS;
    this.judge(jd, bd, best, lane);
    if (best.end != null && jd !== MISS) { best.state = 1; this.holding[lane] = best; }
    else {
      best.state = 2;
      if (best.end != null) this.judge(MISS, 0, best, lane, true);
    }
  }

  release(n, lane, t) {
    this.holding[lane] = null;
    n.state = 2;
    const d = t - n.end;
    if (d >= -0.09) this.judge(JUDGES[0], 0, n, lane, true);
    else if (d >= -0.2) this.judge(JUDGES[1], 0, n, lane, true);
    else this.judge(MISS, 0, n, lane, true);
  }

  judge(jd, d, note, lane, tail = false) {
    this.counts[jd.id]++;
    this.sum += jd.val;
    this.judged++;
    if (jd === MISS) {
      this.combo = 0;
      this.groove.gauge = 0;
      if (this.groove.level > 1) { this.groove.level = 1; this.groove.flash = -1; }
      this.shakeBy(3);
    } else {
      this.combo++;
      this.maxCombo = Math.max(this.maxCombo, this.combo);
      this.comboT = this.now;
      this.groove.gauge += jd.id === 'perfect' ? 0.045 : jd.id === 'great' ? 0.028 : 0.01;
      if (this.groove.gauge >= 1) {
        this.groove.gauge = 0;
        if (this.groove.level < 5) { this.groove.level++; this.groove.flash = 1; this.grooveUp(); }
      }
      if (!tail && jd.id !== 'perfect') { if (d < 0) this.fast++; else this.slow++; }
      this.hitFx(lane, note, jd, tail);
      if (this.combo > 0 && this.combo % 100 === 0) this.milestone = { n: this.combo, t: this.now };
    }
    if (!tail) this.timeline.push([note.t, jd === MISS ? null : d]);
    this.judgeFx = { jd, d, t: this.now, tail };
    // the last note, and not one missed: said on the field right away, not only on the results
    if (this.notesDone() && !this.fcShow && !this.auto && this.counts.miss === 0) {
      this.fcShow = { t: this.now, ap: this.counts.great === 0 && this.counts.good === 0 };
      this.flash = 1;
    }
  }

  notesDone() { return this.notes && this.judged >= this.total; }

  /* ---------------- pause / flow */
  pause() {
    if (!this.running) return;
    if (this.cd) { this.cdStop(); this.tuneInfo(); $('#pause-overlay').classList.remove('hidden'); return; }   // during the countdown
    if (this.paused) return;
    this.paused = true;
    AudioSys.ctx.suspend();
    if (this.yt) {
      const now = performance.now(), c = this.yc;
      if (c.mode === 'lead') c.pausedAt = now;
      else { c.t = this.baseTime(now); c.perf = now; c.mode = 'hold'; }
    }
    if (this.yt) Tube.pause();
    if (this.mvOn) this.bgv.pause();
    this.pressed.fill(false);
    this.laneHold.fill(0);
    this.ptrLane.clear();
    this.tuneInfo();
    $('#pause-overlay').classList.remove('hidden');
  }
  // 계속하기: 3, 2, 1 over the frozen field, then the song moves again
  resume() {
    if (!this.paused || this.cd) return;
    $('#pause-overlay').classList.add('hidden');
    const el = $('#countdown'), num = $('b', el);
    let n = 3;
    const tick = () => {
      if (n === 0) { this.cdStop(); this.resumeNow(); return; }
      num.textContent = n--;
      num.style.animation = 'none'; void num.offsetWidth; num.style.animation = '';   // the pop again
      this.cd = setTimeout(tick, 1000);
    };
    el.classList.remove('hidden');
    tick();
  }
  cdStop() {
    clearTimeout(this.cd);
    this.cd = 0;
    $('#countdown').classList.add('hidden');
  }
  resumeNow() {
    if (!this.paused) return;
    for (let l = 0; l < this.keys; l++) {
      const n = this.holding[l];
      if (n) { this.holding[l] = null; n.state = 2; this.judge(MISS, 0, n, l, true); }
    }
    AudioSys.ctx.resume().then(() => {
      this.paused = false;
      Clock.reset();
      this.ctxT = null; this.ctxMoved = performance.now();
      if (this.yt) {
        const c = this.yc;
        if (c.mode === 'lead') { c.lead0 += performance.now() - c.pausedAt; if (c.played) Tube.play(); }
        else { c.perf = performance.now(); Tube.play(); }   // the clock waits until the video moves again
      } else if (this.mvOn) Object.assign(this.mvs, { kick: 0, hold: false, moved: performance.now(), good: performance.now() });
    });
  }
  tuneInfo() {
    if (this.song) $('#pause-song').textContent = `${songTitle(this.song)}  ${fmtTime(clamp(this.now || 0, 0, this.dur || 0))} / ${fmtTime(this.dur || 0)}`;
    $('#pause-speed').textContent = S.speed.toFixed(1);
    $('#pause-offset').textContent = fmtMs(S.offset);
    $('#pause-voffset').textContent = fmtMs(S.voffset);
    $('#pause-yoffset').textContent = fmtMs(S.yoff);
    if ($('#pause-line')) $('#pause-line').textContent = fmtLine(S.line);
    $$('#pause-tap button').forEach((b) => b.classList.toggle('on', +b.dataset.v === S.tap));
    $('#tune-yt').classList.toggle('hidden', !this.yt);
    this.tuneT = this.now;
  }
  action(a) {
    if (a === 'settings') { $('#btn-settings').click(); return; }
    if (a === 'resume') this.resume();
    if (a === 'restart') { this.cdStop(); $('#pause-overlay').classList.add('hidden'); AudioSys.ctx.resume(); this.start(); }
    if (a === 'quit') { this.quit(); }
  }
  // the player's own height for the judgement line; the field is laid out again at once, also behind the pause screen
  moveLine(x) { S.line = clamp(Math.round(x), LINE.min, LINE.max); saveSettings(); this.resize(); this.tuneInfo(); }
  // settings changed on the pause screen: the look and sound now; chart, vocals, skin and video next song
  applySettings() {
    this.resize();
    Tube.look();
    if (AudioSys.music) AudioSys.music.gain.value = S.music;
    if (this.yt && Tube.player) Tube.player.setVolume(Math.round(S.music * 100));
    this.tuneInfo();
  }
  quit() {
    this.cdStop();
    this.running = false;
    this.stopSource();
    Tube.show(false);
    AudioSys.ctx.resume();
    $('#pause-overlay').classList.add('hidden');
    exitFull();
    show('home');
    if (selected) selectSong(selected.id);
  }
  retry() { show('game'); this.resize(); AudioSys.ctx.resume(); this.start(); }
  backToList() { Tube.show(false); exitFull(); show('home'); if (selected) selectSong(selected.id); }

  /* ---------------- frame */
  frame(ts) {
    this.raf = 0;
    if (!this.running) return;
    if (!this.paused) {
      if (this.yt) this.ytTick(ts); else Clock.sync();
      const t = this.songTime(ts);
      // the clock went back (it had run ahead of the music): a judgement shown "in the future" would
      // otherwise swell to fill the screen and stay there until the song caught up
      if (t < this.now - 0.3) { this.judgeFx = null; this.comboT = -9; }
      // the sound stopped under the song (the phone took the sound away, a Bluetooth device dropped,
      // the sound never really started): stop on the pause screen instead of a song that won't go
      if (!this.yt && !this.finished) {
        const ctx = AudioSys.ctx, ct = ctx.currentTime;
        if (ct !== this.ctxT) { this.ctxT = ct; this.ctxMoved = ts; }
        if (ctx.state !== 'running' || ts - this.ctxMoved > 1500) {
          this.pause();
          toast('소리가 멈춰서 일시정지했어요. 계속하기를 누르세요', 3500);
        }
      }
      const dt = clamp(t - this.now, 0, 0.1);
      this.now = t;
      this.view = this.viewTime(ts);
      this.update(t, dt);
      this.updateVisual(this.view);
      if (this.mvOn && !this.yt) this.mvTick(this.view, ts);
    }
    this.render(this.view);
    // a song well under way (not its first seconds, which load and decode): are frames on time?
    if (!this.paused && this.now > 3 && !Perf.raf) Perf.watch(4000);
    if (this.running) this.raf = requestAnimationFrame((x) => this.frame(x));
  }

  update(t, dt) {
    const K = this.keys;
    const lateWin = JUDGES[2].win;
    for (let l = 0; l < K; l++) {
      const list = this.lanes[l];
      if (this.auto) {
        // press every note that is due (frames can be late, e.g. in a background tab)
        for (let i = this.ptr[l]; i < list.length; i++) {
          const n = list[i];
          if (n.t > t) break;
          if (n.state === 0) { this.beam[l] = 1; this.press(l, n.t); }
          if (n.state === 1 && t >= n.end) { this.holding[l] = null; n.state = 2; this.judge(JUDGES[0], 0, n, l, true); }
        }
      }
      const h = this.holding[l];
      if (h) {
        if (t >= h.end) { this.holding[l] = null; h.state = 2; this.judge(JUDGES[0], 0, h, l, true); }
        else if (S.fx > 0 && !this.sk && Math.random() < 0.6) this.spark(l, SRC[h.src]?.mid || '#fff', 1);
        if (this.auto) this.beam[l] = 1;
      }
      for (let i = this.ptr[l]; i < list.length; i++) {
        const n = list[i];
        if (n.state === 2) continue;
        if (n.state === 0 && t - n.t > lateWin) {
          n.state = 2;
          this.judge(MISS, lateWin, n, l);
          if (n.end != null) this.judge(MISS, 0, n, l, true);
          continue;
        }
        break;
      }
      while (this.ptr[l] < list.length && list[this.ptr[l]].state === 2) this.ptr[l]++;
      if (!this.pressed[l] && !(this.auto && this.holding[l])) this.beam[l] = Math.max(0, this.beam[l] - dt * 7);
      this.laneFlash[l] = Math.max(0, this.laneFlash[l] - dt * 4);
    }

    const p = this.fxPtr;
    const co = this.chart.callouts;
    while (p.callouts < co.length && co[p.callouts].t - 0.5 <= t) this.callout = { ...co[p.callouts++], shown: t };

    this.pulse = Math.max(0, this.pulse - dt * 5);
    this.zoom = Math.max(0, this.zoom - dt * 3.5);
    this.flash = Math.max(0, this.flash - dt * 4);
    this.bassGlow = Math.max(0, this.bassGlow - dt * 1.6);
    if (this.yt) for (let i = 0; i < 40; i++) this.spec[i] = Math.max(0, this.spec[i] - dt * 1.7);
    this.shake = Math.max(0, this.shake - dt * 18);
    if (this.groove.flash > 0) this.groove.flash = Math.max(0, this.groove.flash - dt * 1.2);
    if (this.groove.flash < 0) this.groove.flash = Math.min(0, this.groove.flash + dt * 1.5);
    const target = Math.floor(1e6 * this.sum / this.total);
    this.displayScore = this.displayScore + (target - this.displayScore) * Math.min(1, dt * 12);

    // particles
    for (const q of this.particles) {
      q.life -= dt; q.x += q.vx * dt; q.y += q.vy * dt; q.vy += q.g * dt; q.vx *= 0.985;
    }
    this.particles = this.particles.filter((q) => q.life > 0);
    const pcap = Perf.lite ? 60 : 400;
    if (this.particles.length > pcap) this.particles.splice(0, this.particles.length - pcap);
    for (const r of this.rings) { r.life -= dt; r.r += r.vr * dt; }
    this.rings = this.rings.filter((r) => r.life > 0);
    for (const e of this.pillars) e.life -= dt;
    this.pillars = this.pillars.filter((e) => e.life > 0);
    for (const e of this.glows) e.life -= dt;
    this.glows = this.glows.filter((e) => e.life > 0);

    if (!this.finished) {
      const dur = this.dur;
      // a full combo's banner is seen out before the results come
      if (t > dur + 0.3 || (this.notesDone() && t > this.lastNoteEnd + (this.fcShow ? 3 : 1.5) && t > dur - 0.1)) this.finish();
    }
  }

  // music-driven effects from the extracted stems, on the display clock so they
  // line up with what is heard/seen (화면 싱크)
  updateVisual(t) {
    const fx = this.chart.fx, p = this.fxPtr, shakeOn = S.shake && S.fx > 0;
    while (p.drums < fx.drums.length && fx.drums[p.drums].t <= t) {
      const h = fx.drums[p.drums++];
      if (t - h.t > 0.2) continue;
      if (this.yt) {
        if (h.k > 0.2) this.specHit(0, 7, h.k);
        if (h.s > 0.2) this.specHit(9, 22, h.s * 0.85);
        if (h.h > 0.2) this.specHit(25, 40, h.h * 0.6);
        if (h.c) this.specHit(16, 40, 0.8);
      }
      if (h.k > 0.3) { this.pulse = Math.max(this.pulse, h.k); this.zoom = Math.max(this.zoom, h.k * 0.6); if (shakeOn) this.shake = Math.max(this.shake, h.k * 2.2 * (S.fx === 2 ? 1.6 : 1)); }
      if (h.s > 0.3) this.flash = Math.max(this.flash, h.s * 0.55);
      if (h.c) this.flash = Math.max(this.flash, 0.9);
    }
    while (p.bass < fx.bass.length && fx.bass[p.bass].t <= t) {
      const b = fx.bass[p.bass++];
      this.bassGlow = Math.max(this.bassGlow, b.s);
      if (this.yt) this.specHit(2, 10, b.s * 0.9);
      if (b.pitch != null) {
        const [lo, hi] = fx.pitch_range;
        this.bassHue = 200 + clamp((b.pitch - lo) / (hi - lo + 1e-6), 0, 1) * 160;
      }
    }
    while (p.impacts < fx.impacts.length && fx.impacts[p.impacts] <= t) {
      const it = fx.impacts[p.impacts++];
      if (t - it < 0.2) this.impact();
    }
    // lead melody: ribbons on the field edges at the note's pitch height
    const mel = fx.melody || [], lds = fx.leads || [];
    while (p.leads < lds.length && lds[p.leads].t <= t) {
      const ld = lds[p.leads++];
      if (ld.stem !== this.lead) { this.lead = ld.stem; this.leadT = t; }
    }
    while (p.melody < mel.length && mel[p.melody].t <= t) {
      const m = mel[p.melody++];
      if (this.yt) { const c = 12 + Math.round(m.pn * 16); this.specHit(c - 3, c + 4, m.s * 0.8); }
      if (t - m.t > 0.2 || S.fx === 0) continue;
      this.melTrail.push({ pn: m.pn, src: m.src, s: m.s, t0: m.t, end: Math.max(m.end, m.t + 0.25) });
    }
    if (this.melTrail.length) this.melTrail = this.melTrail.filter((r) => t < r.end + 0.4).slice(-24);
    // 눈 편하게: nothing moves or lights the whole screen on the beat. The eyes follow the notes for minutes,
    // and a field that jumps or a background that blinks makes them refocus every time
    if (S.calm) { this.pulse = this.zoom = this.flash = this.shake = 0; this.bassGlow = 0.25; }
  }

  // YouTube mode can't read the sound, so the side bars are rebuilt from the song's analysis
  specHit(lo, hi, v) {
    for (let i = Math.max(0, lo); i < Math.min(40, hi); i++) this.spec[i] = Math.max(this.spec[i], v * (0.7 + 0.3 * Math.random()));
  }

  drawMelody(g, t) {
    if (!this.melTrail.length) return;
    const H = this.H, x0 = this.edgeL - 3, x1 = this.edgeR + 3;
    g.save();
    g.globalCompositeOperation = 'lighter';
    for (const r of this.melTrail) {
      const age = t - r.t0, fade = t <= r.end ? 1 : clamp(1 - (t - r.end) / 0.4, 0, 1);
      const y = H * 0.14 + (1 - r.pn) * H * 0.56;
      const len0 = (34 + 90 * clamp(r.s, 0, 1)) * (S.fx === 2 ? 1.3 : 1) * clamp(age / 0.08, 0.25, 1);
      const col = SRC[r.src] || SRC.o;
      const th = 2 + (age < 0.1 ? 3 * (1 - age / 0.1) : 0);
      for (const [xa, dir] of [[x0, -1], [x1, 1]]) {
        const len = dir > 0 && this.panel ? Math.min(len0, 44) : len0;  // keep clear of the song panel
        const lg = g.createLinearGradient(xa, 0, xa + dir * len, 0);
        lg.addColorStop(0, col.hi); lg.addColorStop(0.35, col.mid); lg.addColorStop(1, 'rgba(0,0,0,0)');
        g.globalAlpha = 0.85 * fade;
        g.fillStyle = lg;
        g.fillRect(Math.min(xa, xa + dir * len), y - th / 2, len, th);
        if (age < 0.12) { g.globalAlpha = (1 - age / 0.12) * 0.9; g.fillStyle = col.hi; g.beginPath(); g.arc(xa, y, 5, 0, 7); g.fill(); }
      }
    }
    g.restore();
  }

  /* ---------------- effects */
  shakeBy(a) { if (S.shake && S.fx > 0) this.shake = Math.max(this.shake, a); }
  laneX(l) { return this.fieldX + l * this.laneW; }
  spark(l, color, n = 1) {
    const x = this.laneX(l) + this.laneW / 2, y = this.judgeY;
    for (let i = 0; i < n; i++) {
      this.particles.push({ x: x + (Math.random() - 0.5) * this.laneW * 0.6, y, vx: (Math.random() - 0.5) * 60, vy: -180 - Math.random() * 260, g: 300, life: 0.35 + Math.random() * 0.25, max: 0.6, size: 1.5 + Math.random() * 2, color });
    }
  }
  hitFx(l, note, jd, tail) {
    if (this.sk) { this.laneFlash[l] = 1; this.skHit[l] = this.now; return; }   // the skin's hit lighting
    const lvl = S.fx, soft = S.calm ? 0.5 : 1;
    const col = SRC[note.src] || SRC.c;
    const x = this.laneX(l) + this.laneW / 2, y = this.judgeY;
    this.laneFlash[l] = soft;
    const n = soft * [6, 14, 26][lvl] * (jd.id === 'perfect' ? 1 : 0.6) * (tail ? 0.6 : 1) * (1 + (this.groove.level - 1) * 0.15);
    for (let i = 0; i < n; i++) {
      const a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.1;
      const sp = 220 + Math.random() * 520 * (lvl === 2 ? 1.3 : 1);
      this.particles.push({ x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, g: 900, life: 0.35 + Math.random() * 0.35, max: 0.7, size: 1.5 + Math.random() * 2.8, color: Math.random() < 0.3 ? '#ffffff' : col.mid });
    }
    if (lvl > 0) this.rings.push({ x, y, r: this.ts * 0.25, vr: this.ts * (lvl === 2 ? 4.2 : 3), life: 0.32, max: 0.32, color: jd.id === 'perfect' ? col.hi : jd.color, w: 3 });
    if (lvl === 2 && jd.id === 'perfect' && !tail) this.rings.push({ x, y, r: 4, vr: this.ts * 1.6, life: 0.22, max: 0.22, color: '#ffffff', w: 6 });
    const perfect = jd.id === 'perfect';
    // bloom at the hit point, a column of light up the lane, a flat shock wave along the line, fast streaks
    this.glows.push({ x, y, r: this.ts * (perfect ? 1.3 : 0.95), life: 0.2, max: 0.2, color: perfect ? col.hi : jd.color, a: (tail ? 0.5 : 0.9) * soft });
    if (lvl > 0 && !tail) this.pillars.push({ l, life: 0.3, max: 0.3, color: perfect ? col.mid : jd.color, a: (perfect ? 1 : 0.6) * soft });
    if (S.calm) return;
    if (lvl > 0 && !tail) this.rings.push({ x, y, r: this.ts * 0.3, vr: this.ts * (perfect ? 6 : 4), life: 0.26, max: 0.26, color: perfect ? '#ffffff' : jd.color, w: 2.5, flat: 0.22 });
    if (lvl > 0) {
      const ns = Math.round((perfect ? 7 : 4) * (lvl === 2 ? 1.5 : 1) * (tail ? 0.5 : 1));
      for (let i = 0; i < ns; i++) {
        const a = -Math.PI / 2 + (Math.random() - 0.5) * 0.9;
        const sp = 600 + Math.random() * 700;
        this.particles.push({ x: x + (Math.random() - 0.5) * this.laneW * 0.5, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, g: 1400,
          life: 0.16 + Math.random() * 0.14, max: 0.3, size: 1.5 + Math.random() * 1.5, color: Math.random() < 0.5 ? '#ffffff' : col.hi, streak: true });
      }
    }
  }
  impact() {
    const x = this.fieldX + this.fieldW / 2, y = this.judgeY;
    this.flash = 1;
    this.zoom = 1.2;
    this.shakeBy(7);
    if (S.fx === 0 || this.sk || S.calm) return;
    this.rings.push({ x, y, r: 10, vr: this.H * 1.6, life: 0.6, max: 0.6, color: '#ffffff', w: 10 });
    this.rings.push({ x, y, r: 10, vr: this.H * 1.1, life: 0.7, max: 0.7, color: this.tc(1), w: 5 });
    const n = S.fx === 2 ? 90 : 40;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, sp = 300 + Math.random() * 900;
      this.particles.push({ x, y: this.H * 0.45, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, g: 200, life: 0.6 + Math.random() * 0.5, max: 1.1, size: 2 + Math.random() * 3, color: i % 2 ? '#ffffff' : this.tc(1) });
    }
  }
  grooveUp() {
    if (S.fx === 0 || this.sk) return;
    const x = this.fieldX + this.fieldW / 2;
    this.rings.push({ x, y: this.H * 0.3, r: 20, vr: Math.min(this.fieldW, 560) * 2.2, life: 0.5, max: 0.5, color: this.tc(1), w: 6 });
  }

  /* ---------------- layout */
  // where the line goes: y is the layout's own place for it, S.line moves it up (+) or down (-), never past `low`.
  // The reading time stays the same wherever it is, since the scroll speed is measured against the lane above it
  lineAt(y, H, low) {
    this.lineBase = y;
    return S.line ? Math.round(clamp(y - H * S.line / 100, Math.min(y, H * 0.4), Math.max(y, low))) : y;
  }
  // a skin sets the lane width, the receptors at the bottom and the hit position above them
  skinLayout(W, H, K) {
    const sk = this.sk, s = H / 768;
    this.laneW = Math.max(TOUCH ? 44 : 20, Math.round(Math.min(sk.colSize * s, (W - 12) / K)));
    this.fieldW = this.laneW * K;
    this.fieldX = Math.round((W - this.fieldW) / 2);
    const ref = sk.note.find(Boolean), rec = sk.recUp.find(Boolean);
    // WidthForNoteHeightScale, when the skin sets it, sizes note heights instead of the lane width
    this.noteHW = sk.wNote > 0 ? sk.wNote * s : 0;
    this.noteH = ref ? Math.max(4, Math.round((this.noteHW || this.laneW) * ref.height / ref.width)) : Math.max(12, Math.round(this.laneW * 0.24));
    this.recH = rec ? Math.round(this.laneW * rec.height / rec.width) : 0;
    this.recTop = H - this.recH - sk.recOff * s;
    // tap mode: the skin's line at the same height as the built-in gear's (at the screen's foot the
    // thumbs hid it and the keys were a thin strip); touch pads fill the room under the keys
    const recTop0 = this.recTop;
    if (S.tap) this.recTop = Math.min(this.recTop, Math.round(H * (W > H ? 0.76 : 0.72) - sk.hitPos * s));
    // down: as far as the receptors stay on the screen
    if (this.lineAt(this.recTop + sk.hitPos * s, H, H - this.recH + sk.hitPos * s) !== this.lineBase) this.recTop = this.lineAt(this.lineBase, H, H - this.recH + sk.hitPos * s) - sk.hitPos * s;
    // the skin's combo, judgement and rate rise with the line, the room above it squeezed evenly (lowY)
    this.tapK = Math.min(1, (this.recTop + sk.hitPos * s) / (recTop0 + sk.hitPos * s));
    // the hit line, as Quaver places it: a due note's BOTTOM edge sits on it, the hit-position
    // picture sits right above it, bar lines cross it
    this.hitY = Math.round(this.recTop + sk.hitPos * s);
    this.judgeY = this.hitY - this.noteH / 2;        // a due note's centre
    this.topH = 0;
    this.skPx = this.laneW / (ref || rec || { width: this.laneW }).width;   // skin picture px -> screen px
    // a 1×1 placeholder border would stretch to a square as tall as the screen and push the HUD off it
    const bw = (im) => (im && im.width > 4 && im.height > 4 ? Math.min(this.fieldW, Math.round(im.width * H / im.height)) : 0);
    this.edgeL = this.fieldX - bw(sk.left);
    this.edgeR = this.fieldX + this.fieldW + bw(sk.right);
  }

  resize(W = innerWidth, H = innerHeight) {   // a size of its own: the skin preview in the settings
    // the playfield is redrawn whole every frame: light quality draws it at about 1.6 MP, full at up to 4.5
    const budget = Perf.lite ? 1.6e6 : 4.5e6, raw = Math.min(Perf.lite ? 1.25 : 2, devicePixelRatio || 1);
    const dpr = Math.max(1, Math.min(raw, Math.sqrt(budget / Math.max(1, W * H))));
    this.W = W; this.H = H; this.dpr = dpr;
    this.cv.width = Math.round(W * dpr);
    this.cv.height = Math.round(H * dpr);
    const K = this.keys || 6;
    // phones held upright get a wide, thumb-sized field and a compact HUD; sideways phones and
    // tablets get the computer's layout
    // tap mode: that layout on every screen, the lanes from edge to edge
    this.compact = !!S.tap || (W < 760 && H > W);
    this.tight = !this.compact && PHONE;   // a phone held sideways
    if (this.compact) {
      const fw = S.tap || W <= H ? W - 12 : Math.min(W * 0.62, 640);
      this.laneW = Math.floor(fw / K);
      this.judgeY = Math.round(H * (W > H ? (S.tap ? 0.76 : 0.7) : 0.72));
    } else if (this.tight) {
      this.laneW = Math.floor(Math.min(W * 0.5, 560) / K);
      this.judgeY = Math.round(H * 0.67);
    } else {
      const f = { 4: 0.105, 5: 0.094, 6: 0.086, 7: 0.077 }[K] || 0.086;
      this.laneW = Math.round(clamp(H * f, 48, 112));
      // judgement line well up the screen; under it only the deck with the score
      this.judgeY = Math.round(H * 0.7);
    }
    this.judgeY = this.lineAt(this.judgeY, H, H * 0.92);
    this.fieldW = this.laneW * K;
    this.fieldX = Math.round((W - this.fieldW) / 2);
    this.topH = this.compact ? 0 : Math.round(clamp(H * 0.082, 74, 100));
    this.ts = Math.min(this.laneW, 96, Math.round(H * 0.2));   // what text, notes and glows scale with
    this.noteH = Math.max(12, Math.round(this.ts * (S.tap ? 0.46 : 0.24)));   // tap mode: thick notes, easy to see on a phone
    this.edgeL = this.fieldX; this.edgeR = this.fieldX + this.fieldW;   // outer edges of the gear
    if (this.sk) { this.skinLayout(W, H, K); this.ts = Math.min(this.laneW, 96, Math.round(H * 0.2)); }
    // "now playing" panel right of the gear: disc next to the lanes, info under it
    const margin = W - this.edgeR;
    if (this.tight) {
      this.panel = margin >= 160 ? { x: this.edgeR + 50, w: Math.min(210, margin - 66) } : null;
      this.discR = Math.round(clamp(H * 0.075, 20, 30));
    } else if (this.compact) {
      // tap mode on a wide screen with a narrower gear (a skin's column size): the room it leaves on the
      // left holds the song card at full size (the score stays top right), instead of the small corner notes
      this.panel = W > H && this.edgeL >= 250 ? { x: 34, y: 84, w: Math.min(380, this.edgeL - 68) } : null;
      this.discR = this.panel ? Math.round(clamp(Math.min(this.panel.w * 0.3, H * 0.12), 34, 110)) : 20;
    } else {
      this.panel = margin >= 260 ? { x: this.edgeR + 56, w: Math.min(340, margin - 84) } : null;
      this.discR = this.panel ? Math.round(clamp(Math.min(this.panel.w * 0.36, H * 0.135), 46, 118)) : 20;
    }
    this.disc = null;
    this.layoutPersp(W, H);
    this.drawBackground();
    this.layoutKeys();
  }

  /* Tap mode (S.persp): the lanes lean back into the screen, narrowing toward the top, so a short phone
     screen still shows a long stretch of lane. The field is drawn flat on a taller canvas (Hv long, as long
     as the computer's lanes read) and laid onto the screen row by row in perspective: full width and full
     size at the judgement line (where the thumbs are, so the touch lanes stay where they were), SMIN of the
     width at the far end. Notes take as long to come down as in keyboard mode. */
  layoutPersp(W, H) {
    this.persp = null;
    if (!(S.tap && S.persp && this.compact && !this.sk)) return;
    // the far end stays under the song info at the top (title, score, progress: 84px), clear of its glass
    const SMIN = 0.24, jy = this.judgeY, yTop = Math.round(Math.max(92, H * 0.1));
    const D = (jy - yTop) / (1 - SMIN);          // eye distance: rows near the line keep their size
    const Hv = Math.round((jy - yTop) / SMIN);   // the flat field's length above the line
    const r = Math.min(this.dpr, 1.5), h = Hv + (H - jy);
    const P = this.persp = { yTop, D, Hv, r, h, cx: this.fieldX + this.fieldW / 2, cv: this.pcv || document.createElement('canvas') };
    this.pcv = P.cv;
    P.cv.width = Math.round(W * r); P.cv.height = Math.round(h * r);
    P.g = P.cv.getContext('2d');
  }
  // the field's two outer edges, straight on the screen (drawn through the bands they would come out stepped)
  perspEdges(g) {
    const P = this.persp, jy = this.judgeY, cx = P.cx, sc = 1 - (jy - P.yTop) / P.D, gl = this.groove.level;
    const xl = this.fieldX, xr = this.fieldX + this.fieldW;
    const neon = !!S.neon && S.fx > 0, a = clamp(0.6 + this.pulse * 0.4 + (gl >= 3 ? 0.2 : 0), 0, 1);
    const edge = (w, style) => {
      g.lineWidth = w; g.strokeStyle = style; g.beginPath();
      g.moveTo(xl, jy); g.lineTo(cx - (cx - xl) * sc, P.yTop);
      g.moveTo(xr, jy); g.lineTo(cx + (xr - cx) * sc, P.yTop);
      g.stroke();
    };
    g.lineCap = 'round';
    if (neon) {
      g.globalCompositeOperation = 'lighter';
      edge(14, this.tc(0.12 * a)); edge(6, this.tc(0.3 * a));
      g.globalCompositeOperation = 'source-over';
      edge(3, this.tc(0.95 * a)); edge(1, `rgba(255,255,255,${0.8 * a})`);
    } else {
      const c = gl >= 3 ? this.tc(1) : gl === 2 ? 'rgba(255,255,255,0.75)' : 'rgba(255,255,255,0.3)';
      g.globalAlpha = 0.6 + this.pulse * 0.4; edge(3, c); g.globalAlpha = 1;
    }
  }
  // the flat field onto the screen: each band of rows shrunk toward the middle as it lies farther away
  warpField(g) {
    const P = this.persp, jy = this.judgeY, W = this.W, H = this.H, r = P.r, cx = P.cx;
    const src = (y) => P.Hv - P.D * ((jy - y) / P.D) / (1 - (jy - y) / P.D);   // screen row -> flat row
    const step = 2;
    for (let y1 = jy; y1 > P.yTop; y1 -= step) {
      const y0 = Math.max(P.yTop, y1 - step), v0 = Math.max(0, src(y0)), v1 = src(y1);
      if (v1 <= v0) continue;
      const sc = 1 - (jy - (y0 + y1) / 2) / P.D;
      g.drawImage(P.cv, 0, v0 * r, W * r, (v1 - v0) * r, cx - cx * sc, y0, W * sc, y1 - y0);
    }
    g.drawImage(P.cv, 0, P.Hv * r, W * r, (H - jy) * r, 0, jy, W, H - jy);   // under the line: as it is
  }

  // the judgement word: about a third down, but always clear of the combo (short screens: sideways phones)
  judgeTextY() {
    const cs = Math.round(this.ts * 0.7), top = this.compact ? 84 : this.topH;
    return Math.max(this.H * 0.31, top + 26 + Math.round(cs * 0.76) + Math.round(this.ts * 0.25) + 14);
  }

  // design version 2: square glass keys floating under the judgement line, one per lane. Page elements over
  // the canvas so the browser can blur what is behind them (the lane light, the video) like real glass
  layoutKeys() {
    const box = this.keyBox, K = this.keys;
    if (this.sk || this.gearV !== 2 || !K || !this.laneW) { box.classList.add('hidden'); return; }
    const map = KEYMAPS[K] || [];
    if (this.keyEls.length !== K) {
      box.innerHTML = Array.from({ length: K }, () => '<div class="gkey"><b></b></div>').join('');
      this.keyEls = [...box.children];
      this.keyOn = new Array(K).fill(false);
    }
    const lw = this.laneW, room = this.H - this.judgeY;
    const gap = Math.round(clamp(room * 0.16, 12, 56));
    const pad = Math.max(4, Math.round(lw * 0.09));
    const ks = Math.max(16, Math.min(lw - pad * 2, room - gap - 12));
    this.keyEls.forEach((el, l) => {
      el.style.cssText = `left:${this.laneX(l) + (lw - ks) / 2}px;top:${this.judgeY + gap}px;width:${ks}px;height:${ks}px;--r:${Math.round(ks * 0.24)}px`;
      el.firstChild.textContent = TOUCH || ks < 34 ? '' : keyLabel(map[l] || '');
      el.classList.remove('on');
      this.keyOn[l] = false;
    });
    box.classList.remove('hidden');
  }

  drawBackground() {
    const W = this.W || innerWidth, H = this.H || innerHeight;
    const b = this.bg;
    b.width = Math.round(W / 2); b.height = Math.round(H / 2);
    const g = b.getContext('2d');
    g.fillStyle = '#05050b'; g.fillRect(0, 0, b.width, b.height);
    if (this.thumb) {
      const img = this.thumb;
      const sc = Math.max(b.width / img.naturalWidth, b.height / img.naturalHeight) * 1.15;
      const w = img.naturalWidth * sc, h = img.naturalHeight * sc;
      g.filter = 'blur(26px) saturate(.9) brightness(.72)';
      g.drawImage(img, (b.width - w) / 2, (b.height - h) / 2, w, h);
      g.filter = 'none';
    } else {
      const grd = g.createRadialGradient(b.width / 2, b.height / 2, 10, b.width / 2, b.height / 2, b.width * 0.7);
      grd.addColorStop(0, '#2a2c3a'); grd.addColorStop(1, '#0c0c10');
      g.fillStyle = grd; g.fillRect(0, 0, b.width, b.height);
    }
  }

  /* ---------------- render */
  render(t) {
    const g = this.g, W = this.W, H = this.H, K = this.keys;
    const fxl = S.fx;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.save();
    if (this.shake > 0.05) g.translate((Math.random() - 0.5) * this.shake * 2, (Math.random() - 0.5) * this.shake * 2);

    // background: the blurred music video (a layer under the canvas), or the blurred cover
    const z = 1.04 + this.zoom * 0.025 * (fxl ? 1 : 0);
    const shade = 1 - S.dim * (0.75 + this.pulse * 0.25 * (fxl ? 1 : 0));
    // a video the phone won't start yet stays on its first picture (most often black): the cover till it plays
    const mvShown = this.mvOn && !(this.bgv === MvFile && MvFile.blocked);
    if (mvShown) {
      g.save(); g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, this.cv.width, this.cv.height); g.restore();
      if (Math.abs(z - this.mvZ) > (Perf.lite ? 0.02 : 0.002)) { this.mvZ = z; $('#mv').style.setProperty('--mvz', z.toFixed(3)); }
    } else {
      g.save();
      g.translate(W / 2, H / 2); g.scale(z, z); g.translate(-W / 2, -H / 2);
      g.globalAlpha = 1;
      g.drawImage(this.bg, -20, -20, W + 40, H + 40);
      g.restore();
    }
    g.fillStyle = `rgba(3,3,8,${mvShown ? shade * (S.calm ? 0.75 : 0.42) : shade})`;   // a music video stays visible under it
    g.fillRect(-20, -20, W + 40, H + 40);
    if (fxl) {
      const cx = this.fieldX + this.fieldW / 2;
      const rg = g.createRadialGradient(cx, this.judgeY, 20, cx, this.judgeY, H * (0.6 + this.bassGlow * 0.4));
      rg.addColorStop(0, this.tc(0.03 + this.bassGlow * 0.1));
      rg.addColorStop(1, 'hsla(0,0%,0%,0)');
      g.fillStyle = rg;
      g.fillRect(0, 0, W, H);
    }
    this.drawSpectrum(g);

    if (this.sk) this.renderSkin(g, t); else this.renderGear(g, t);

    // flash overlay
    if (this.flash > 0.02 && fxl) {
      g.fillStyle = `rgba(255,255,255,${this.flash * (fxl === 2 ? 0.16 : 0.09)})`;
      g.fillRect(-20, -20, W + 40, H + 40);
    }
    g.restore();

    this.drawHud(g, t);
  }

  // the built-in gear: lanes, notes, judgement line and particle effects
  renderGear(g, t) {
    if (this.persp) {
      const P = this.persp;
      P.g.setTransform(P.r, 0, 0, P.r, 0, 0);
      P.g.clearRect(0, 0, this.W, P.h);
      this.drawField(P.g, t, P.Hv, P.Hv, P.h);
      this.warpField(g);
      this.perspEdges(g);
    } else this.drawField(g, t, this.judgeY, this.judgeY - this.topH, this.H);
    this.drawLine(g, t);
  }

  // above the judgement line: lanes, their light and the notes. jy: the line, len: how much lane the
  // notes cross before it (the reading time stays the same whatever it is), bottom: the lowest row drawn
  drawField(g, t, jy, len, bottom) {
    const H = this.H, K = this.keys, fxl = S.fx;
    const fx0 = this.fieldX, fw = this.fieldW, lw = this.laneW;
    const neon = !!S.neon && fxl > 0;   // neon setting: the lanes light up like tubes in the theme colour
    // over a music video the lanes are lighter, lightest when they fill the screen (tap mode)
    const see = this.mvOn ? (this.compact ? 0.36 : 0.55) + (S.calm ? 0.3 : 0) : 1;
    g.fillStyle = neon ? `rgba(5,5,12,${0.84 * see})` : `rgba(14,14,18,${0.74 * see})`;
    g.fillRect(fx0, 0, fw, jy);
    const gl = this.groove.level;
    if (neon) {
      // the floor of the lanes glows up from the judgement line, stronger on the bass
      const fh = jy * 0.5, fl = g.createLinearGradient(0, jy, 0, jy - fh);
      fl.addColorStop(0, this.tc(0.18 + this.bassGlow * 0.16)); fl.addColorStop(1, this.tc(0));
      g.fillStyle = fl; g.fillRect(fx0, jy - fh, fw, fh);
      const ra = clamp(0.6 + this.pulse * 0.4 + (gl >= 3 ? 0.2 : 0), 0, 1);
      if (!this.persp) { this.neonV(g, fx0 - 1.5, 0, jy, ra); this.neonV(g, fx0 + fw + 1.5, 0, jy, ra); }
    } else if (!this.persp) {
      const edge = gl >= 3 ? this.tc(1) : gl === 2 ? 'rgba(255,255,255,0.75)' : 'rgba(255,255,255,0.3)';
      g.fillStyle = edge;
      g.globalAlpha = 0.6 + this.pulse * 0.4;
      g.fillRect(fx0 - 3, 0, 3, jy); g.fillRect(fx0 + fw, 0, 3, jy);
      g.globalAlpha = 1;
    }
    if (fxl && !this.compact) this.drawMelody(g, t);
    if (neon) {   // dividers: thin tinted lines, brighter near the judgement line
      const dv = g.createLinearGradient(0, 0, 0, jy);
      dv.addColorStop(0, this.tc(0.04)); dv.addColorStop(1, this.tc(0.3));
      g.fillStyle = dv;
      for (let l = 1; l < K; l++) g.fillRect(fx0 + l * lw - 0.5, 0, 1, jy);
    } else for (let l = 1; l < K; l++) { g.fillStyle = 'rgba(255,255,255,0.055)'; g.fillRect(fx0 + l * lw, 0, 1, jy); }

    // beams + lane flashes
    for (let l = 0; l < K; l++) {
      const a = Math.max(this.beam[l] * 0.9, this.laneFlash[l] * 0.6);
      if (a <= 0.01) continue;
      const x = this.laneX(l);
      if (neon) {
        const bh = H * 0.6, lg = g.createLinearGradient(0, jy, 0, jy - bh);
        lg.addColorStop(0, this.tc(0.5 * a)); lg.addColorStop(0.5, this.tc(0.14 * a)); lg.addColorStop(1, this.tc(0));
        g.globalCompositeOperation = 'lighter';
        g.fillStyle = lg;
        g.fillRect(x + 1, jy - bh, lw - 1, bh);
        const eg = g.createLinearGradient(0, jy, 0, jy - bh * 0.7);
        eg.addColorStop(0, `rgba(255,255,255,${(S.calm ? 0.35 : 0.85) * a})`); eg.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = eg;
        g.fillRect(x + 1, jy - bh * 0.7, 1.5, bh * 0.7); g.fillRect(x + lw - 1.5, jy - bh * 0.7, 1.5, bh * 0.7);
        g.globalCompositeOperation = 'source-over';
        continue;
      }
      const lg = g.createLinearGradient(0, jy, 0, jy - H * 0.55);
      lg.addColorStop(0, `rgba(255,255,255,${0.3 * a})`);
      lg.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = lg;
      g.fillRect(x + 1, jy - H * 0.55, lw - 1, H * 0.55);
    }

    // light pillars: a hit shoots a column of light up its lane
    for (const pl of this.pillars) {
      const k = clamp(pl.life / pl.max, 0, 1), x = this.laneX(pl.l), ph = jy * (0.35 + 0.4 * (1 - k)) * pl.a;
      const pg = g.createLinearGradient(0, jy, 0, jy - ph);
      pg.addColorStop(0, pl.color); pg.addColorStop(1, 'rgba(0,0,0,0)');
      g.globalCompositeOperation = 'lighter';
      g.globalAlpha = k * 0.55 * pl.a;
      g.fillStyle = pg;
      const inset = lw * 0.5 * (1 - k);
      g.fillRect(x + 1 + inset * 0.5, jy - ph, lw - 1 - inset, ph);
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';
    }

    // bar lines
    // scroll speed is measured against the visible lane (judge line up to the score cap), so the reading time stays put
    const pps = S.speed * len * (0.3 / 0.82);
    const yOf = (tt) => jy - (tt - t) * pps;
    g.fillStyle = neon ? this.tc(0.26) : 'rgba(255,255,255,0.14)';
    for (const bt of this.chart.bars) {
      const y = yOf(bt);
      if (y > jy) continue;
      if (y < -10) break;
      g.fillRect(fx0, Math.round(y), fw, 1);
    }

    // notes
    this.drawNotes(g, t, yOf, jy, bottom);
  }

  // the judgement line, the keys under it and the hit effects, on the screen as it is
  drawLine(g, t) {
    const H = this.H, K = this.keys, fxl = S.fx;
    const fx0 = this.fieldX, fw = this.fieldW, lw = this.laneW, jy = this.judgeY;
    const neon = !!S.neon && fxl > 0;
    const beatPh = S.calm ? 0.5 : this.beatPhase(t);
    if (neon) {
      const jp = 0.55 + 0.45 * (1 - beatPh), jh = 20;
      const jg = g.createLinearGradient(0, jy - jh, 0, jy + jh);
      jg.addColorStop(0, this.tc(0)); jg.addColorStop(0.5, this.tc(0.6 * jp)); jg.addColorStop(1, this.tc(0));
      g.globalCompositeOperation = 'lighter';
      g.fillStyle = jg;
      g.fillRect(fx0 - 8, jy - jh, fw + 16, jh * 2);
      g.globalCompositeOperation = 'source-over';
      g.fillStyle = this.tc(1);
      g.fillRect(fx0, jy - 3, fw, 6);
    } else if (fxl) {
      const jg = g.createLinearGradient(0, jy - 12, 0, jy + 12);
      jg.addColorStop(0, this.tc(0)); jg.addColorStop(0.5, this.tc(0.5)); jg.addColorStop(1, this.tc(0));
      g.fillStyle = jg;
      g.globalAlpha = 0.35 + 0.65 * (1 - beatPh);
      g.fillRect(fx0, jy - 12, fw, 24);
    }
    g.fillStyle = '#ffffff';
    g.globalAlpha = 0.92;
    g.fillRect(fx0, jy - 1.5, fw, 3);
    g.globalAlpha = 1;
    if (fxl) {   // the hit lane's piece of the line flares
      g.globalCompositeOperation = 'lighter';
      for (let l = 0; l < K; l++) {
        const f = this.laneFlash[l];
        if (f <= 0.02) continue;
        const x = this.laneX(l);
        const lg2 = g.createLinearGradient(0, jy - 16, 0, jy + 16);
        lg2.addColorStop(0, 'rgba(255,255,255,0)'); lg2.addColorStop(0.5, `rgba(255,255,255,${0.75 * f})`); lg2.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = lg2;
        g.fillRect(x - lw * 0.15 * f, jy - 16, lw * (1 + 0.3 * f), 32);
      }
      g.globalCompositeOperation = 'source-over';
    }

    // under the line: see-through (the video or cover shows) with the glass keys floating in it
    // (page elements, see layoutKeys). A pressed lane glows down into it, blurred by the glass
    if (this.compact) {   // phones: faint dividers so the touch lanes stay readable
      for (let l = 1; l < K; l++) { g.fillStyle = 'rgba(255,255,255,0.04)'; g.fillRect(fx0 + l * lw, jy + 2, 1, H - jy - 2); }
    }
    if (TOUCH && this.gearV !== 2) this.drawPads(g);
    else if (this.gearV !== 2) this.drawDeck(g);
    for (let l = 0; l < K; l++) {
      const on = !!(this.pressed[l] || (this.auto && this.beam[l] > 0.6));
      if (on !== this.keyOn[l] && this.keyEls[l]) { this.keyOn[l] = on; this.keyEls[l].classList.toggle('on', on); }
      const a = on ? 1 : this.beam[l] * 0.5;
      if (a <= 0.02) continue;
      const x = this.laneX(l), dh = Math.min(90, (H - jy) * 0.5);
      const dg = g.createLinearGradient(0, jy, 0, jy + dh);
      dg.addColorStop(0, `rgba(255,255,255,${0.34 * a})`);
      dg.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = dg;
      g.fillRect(x + 1, jy + 2, lw - 1, dh);
    }

    // particles + rings (additive)
    g.globalCompositeOperation = 'lighter';
    for (const gl of this.glows) {
      const k = clamp(gl.life / gl.max, 0, 1), r = gl.r * (1.25 - 0.25 * k);
      const rg2 = g.createRadialGradient(gl.x, gl.y, 0, gl.x, gl.y, r);
      rg2.addColorStop(0, gl.color); rg2.addColorStop(0.35, gl.color); rg2.addColorStop(1, 'rgba(0,0,0,0)');
      g.globalAlpha = k * gl.a;
      g.fillStyle = rg2;
      g.fillRect(gl.x - r, gl.y - r, r * 2, r * 2);
    }
    if (fxl) {   // a held long note keeps glowing at the line
      for (let l = 0; l < K; l++) {
        if (!this.holding[l]) continue;
        const x = this.laneX(l) + lw / 2, c = (SRC[this.holding[l].src] || SRC.c).mid;
        const r = this.ts * (0.75 + (S.calm ? 0 : 0.12 * Math.sin(this.now * 30 + l)));
        const rg3 = g.createRadialGradient(x, jy, 0, x, jy, r);
        rg3.addColorStop(0, c); rg3.addColorStop(1, 'rgba(0,0,0,0)');
        g.globalAlpha = 0.55;
        g.fillStyle = rg3;
        g.fillRect(x - r, jy - r, r * 2, r * 2);
      }
    }
    for (const r of this.rings) {
      g.globalAlpha = clamp(r.life / r.max, 0, 1);
      g.strokeStyle = r.color; g.lineWidth = r.w * (r.life / r.max) + 0.5;
      g.beginPath();
      if (r.flat) g.ellipse(r.x, r.y, r.r, r.r * r.flat, 0, 0, Math.PI * 2);
      else g.arc(r.x, r.y, r.r, 0, Math.PI * 2);
      g.stroke();
    }
    for (const q of this.particles) {
      g.globalAlpha = clamp(q.life / q.max, 0, 1);
      if (q.streak) {
        g.strokeStyle = q.color; g.lineWidth = q.size;
        g.beginPath(); g.moveTo(q.x, q.y); g.lineTo(q.x - q.vx * 0.035, q.y - q.vy * 0.035); g.stroke();
      } else {
        g.fillStyle = q.color;
        g.fillRect(q.x - q.size / 2, q.y - q.size / 2, q.size, q.size);
      }
    }
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
  }

  // the gear drawn from a skin
  renderSkin(g, t) {
    const sk = this.sk, H = this.H, K = this.keys, fx0 = this.fieldX, fw = this.fieldW, lw = this.laneW, jy = this.judgeY, s = H / 768;
    if (sk.bg) { g.globalAlpha = sk.bgAlpha; g.drawImage(sk.bg, fx0, 0, fw, H); g.globalAlpha = 1; }
    if (sk.left) g.drawImage(sk.left, this.edgeL, 0, fx0 - this.edgeL, H);
    if (sk.right) g.drawImage(sk.right, fx0 + fw, 0, this.edgeR - fx0 - fw, H);
    if (S.fx && !this.compact) this.drawMelody(g, t);
    // a pressed lane lights up above its receptor, in the skin's column colour
    for (let l = 0; l < K; l++) {
      const c = sk.colLight[l];
      const a = this.pressed[l] || (this.auto && this.beam[l] > 0.6) ? 1 : this.beam[l];
      if (!c || a <= 0.01) continue;
      const h = c.height * lw / c.width * sk.colLightScale, bot = this.recTop - sk.colLightOff * s;
      g.globalAlpha = a;
      g.drawImage(c, this.laneX(l), bot - h, lw, h);
    }
    g.globalAlpha = 1;
    const pps = S.speed * jy * (0.3 / 0.82);
    const yOf = (tt) => jy - (tt - t) * pps;
    // bar lines: the skin's timing bar picture (a see-through one turns them off)
    const th = Math.max(1, Math.round(sk.timingPx * s * 0.5)), down = this.noteH / 2;
    if (!sk.timing) { g.fillStyle = sk.timingColor; g.globalAlpha = 0.35; }
    for (const bt of this.chart.bars) {
      const y = yOf(bt) + down;   // on the hit line when due, like a note's bottom edge
      if (y > this.hitY) continue;
      if (y < -10) break;
      if (sk.timing) g.drawImage(sk.timing, fx0, Math.round(y - th / 2), fw, th);
      else g.fillRect(fx0, Math.round(y - th / 2), fw, th);
    }
    g.globalAlpha = 1;
    if (sk.hitpos) { const oh = sk.hitpos.height * fw / sk.hitpos.width; g.drawImage(sk.hitpos, fx0, this.hitY - oh, fw, oh); }
    // no receptors and no hit-position picture (Quaver would lend its own): a plain line marks where to hit
    if (!sk.hitpos && !sk.recUp.some(Boolean)) {
      g.fillStyle = 'rgba(255,255,255,0.55)'; g.fillRect(fx0, this.hitY - 1, fw, 2);
      for (let l = 0; l < K; l++) {
        if (!(this.pressed[l] || (this.auto && this.beam[l] > 0.6))) continue;
        g.fillStyle = this.tc(0.95); g.fillRect(this.laneX(l), this.hitY - 2, lw, 4);
      }
    }
    if (!sk.recOver) this.drawReceptors(g);
    this.drawSkinNotes(g, t, yOf);
    if (sk.recOver) this.drawReceptors(g);
    if (S.tap) this.drawPads(g, this.recTop + this.recH + 8);
    // hit lighting plays once per hit; hold lighting loops while a long note is held
    for (let l = 0; l < K; l++) {
      const cx = this.laneX(l) + lw / 2 + sk.hlX * s, cy = this.recTop + this.recH / 2 + sk.hlY * s;
      if (this.holding[l] && sk.hold) this.drawFrame(g, sk.hold, Math.floor(this.now * sk.holdFps) % sk.hold.n, cx, cy, sk.holdScale);
      else if (sk.hit && this.skHit[l] != null) {
        const f = Math.floor((this.now - this.skHit[l]) * sk.hlFps);
        if (f >= 0 && f < sk.hit.n) this.drawFrame(g, sk.hit, f, cx, cy, sk.hlScale);
      }
    }
  }
  // keyboard: a low key under each lane with its key on it; it lights in the song's colour when pressed
  drawDeck(g) {
    const K = this.keys, lw = this.laneW, jy = this.judgeY, H = this.H, map = KEYMAPS[K] || [];
    const top = jy + 16, h = Math.min(38, Math.round((H - jy) * 0.3));
    if (h < 20) return;
    g.textAlign = 'center';
    g.font = `700 ${Math.round(clamp(h * 0.38, 11, 14))}px ${FF}`;
    for (let l = 0; l < K; l++) {
      const on = !!(this.pressed[l] || (this.auto && this.beam[l] > 0.6));
      const x = this.laneX(l) + 5, w = lw - 10, y = top + (on ? 2 : 0), r = Math.min(10, h / 2);
      this.rrect(g, x, y, w, h, r);
      g.fillStyle = on ? this.tc(0.32) : 'rgba(255,255,255,0.05)'; g.fill();
      g.lineWidth = 1;
      g.strokeStyle = on ? this.tc(0.95) : 'rgba(255,255,255,0.13)'; g.stroke();
      g.fillStyle = on ? '#fff' : 'rgba(255,255,255,0.45)';
      if (map[l]) g.fillText(keyLabel(map[l]), x + w / 2, y + h / 2 + 4.5);
    }
  }

  // touch screens: a pad under each lane where the thumb goes; it sinks and lights up when pressed
  drawPads(g, top = this.judgeY + 10) {
    const K = this.keys, lw = this.laneW, H = this.H;
    const h = Math.min(H - top - 12, Math.round(lw * 1.7));
    if (h < 28) return;
    for (let l = 0; l < K; l++) {
      const on = !!(this.pressed[l] || (this.auto && this.beam[l] > 0.6));
      const a = on ? 1 : this.beam[l] * 0.5;
      const x = this.laneX(l) + 4, w = lw - 8, y = top + (on ? 2 : 0), r = Math.min(16, w * 0.3);
      const fill = g.createLinearGradient(0, y, 0, y + h);
      fill.addColorStop(0, `rgba(255,255,255,${0.11 + 0.2 * a})`);
      fill.addColorStop(1, `rgba(255,255,255,${0.025 + 0.07 * a})`);
      g.fillStyle = fill;
      this.rrect(g, x, y, w, h, r); g.fill();
      g.lineWidth = 1;
      g.strokeStyle = `rgba(255,255,255,${0.14 + 0.36 * a})`;
      g.stroke();
      // light along the top edge, like the rim of a glass key
      const rim = g.createLinearGradient(x, 0, x + w, 0);
      rim.addColorStop(0, 'rgba(255,255,255,0)'); rim.addColorStop(0.5, `rgba(255,255,255,${0.35 + 0.5 * a})`); rim.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = rim;
      g.fillRect(x + r * 0.6, y + 1, w - r * 1.2, 1);
      // the lane's mark: a short bar in the theme colour
      g.fillStyle = this.tc(0.45 + 0.55 * a);
      this.rrect(g, x + w * 0.32, y + Math.min(14, h * 0.2), w * 0.36, 3, 1.5); g.fill();
    }
  }

  drawReceptors(g) {
    const sk = this.sk;
    for (let l = 0; l < this.keys; l++) {
      const down = this.pressed[l] || (this.auto && this.beam[l] > 0.6);
      const im = (down && sk.recDown[l]) || sk.recUp[l];
      if (im) g.drawImage(im, this.laneX(l), this.recTop, this.laneW, this.recH);
    }
  }
  drawFrame(g, sh, f, cx, cy, scale) {
    const fw = sh.img.width / sh.cols, fh = sh.img.height / sh.rows;
    const w = fw * this.skPx * scale / 100, h = fh * this.skPx * scale / 100;
    g.drawImage(sh.img, (f % sh.cols) * fw, Math.floor(f / sh.cols) * fh, fw, fh, cx - w / 2, cy - h / 2, w, h);
  }
  drawSkinNotes(g, t, yOf) {
    const sk = this.sk, lw = this.laneW, nh = this.noteH, jy = this.judgeY, H = this.H;
    const pad = sk.notePad * H / 768, w = lw - pad;
    const notes = this.notes;
    while (this.drawStart < notes.length && notes[this.drawStart].state === 2 && (notes[this.drawStart].end ?? notes[this.drawStart].t) < t - 1) this.drawStart++;
    for (let i = this.drawStart; i < notes.length; i++) {
      const n = notes[i];
      const yh = yOf(n.t);
      if (yh < -nh * 2) break;
      if (n.state === 2 && n.res !== 'held') continue;
      const l = n.lane, x = this.laneX(l) + pad / 2;
      if (n.end != null) {
        const ye = yOf(n.end), holding = n.state === 1, headY = holding ? jy : yh;
        if (ye > jy) continue;
        const top = Math.max(-10, ye), bot = Math.min(headY, H);
        if (bot > top) {
          const body = sk.lnBody[l];
          if (body) g.drawImage(body, x, top, w, bot - top);
          else { g.globalAlpha = 0.6; g.fillStyle = sk.colColor[l]; g.fillRect(x + w * 0.2, top, w * 0.6, bot - top); g.globalAlpha = 1; }
        }
        const end = sk.lnEnd[l];
        if (sk.drawEnd && end) { const eh = end.height * w / end.width; g.drawImage(end, x, ye + nh / 2 - eh, w, eh); }
        if (!holding && yh > jy + nh) continue;
        this.skinCap(g, sk.lnHead[l] || sk.note[l], x, headY, w, n);
      } else {
        if (yh > H + nh) continue;
        this.skinCap(g, sk.note[l], x, yh, w, n);
      }
    }
  }
  skinCap(g, im, x, y, w, n) {
    if (!im) { this.drawCap(g, this.laneX(n.lane), y, this.laneW, this.noteH, SRC[n.src] || SRC.c, 1); return; }
    // y is the note's centre on the track; like Quaver the picture stands on its bottom edge, so a
    // taller head or note still touches the hit line when due
    const h = im.height * (this.noteHW || w) / im.width;
    g.drawImage(im, x, y + this.noteH / 2 - h, w, h);
  }

  tc(a) { const c = this.tint || DEFAULT_TINT; return `rgba(${c[0]},${c[1]},${c[2]},${a})`; }
  glassCard(g, x, y, w, h, r) {
    g.save();
    this.rrect(g, x, y, w, h, r);
    const lg = g.createLinearGradient(0, y, 0, y + h);
    lg.addColorStop(0, 'rgba(255,255,255,0.13)'); lg.addColorStop(1, 'rgba(255,255,255,0.05)');
    g.fillStyle = lg; g.fill();
    const rim = g.createLinearGradient(x, y, x + w * 0.7, y + h);
    rim.addColorStop(0, 'rgba(255,255,255,0.55)'); rim.addColorStop(0.35, 'rgba(255,255,255,0.08)'); rim.addColorStop(1, 'rgba(255,255,255,0.24)');
    g.strokeStyle = rim; g.lineWidth = 1; g.stroke();
    g.restore();
  }

  beatPhase(t) {
    const b = this.chart.beats, p = this.fxPtr;
    while (p.beats + 1 < b.length && b[p.beats + 1] <= t) p.beats++;
    while (p.beats > 0 && b[p.beats] > t) p.beats--;
    const a = b[p.beats], c = b[p.beats + 1] ?? a + 0.5;
    return t < a ? 1 : clamp((t - a) / (c - a), 0, 1);
  }

  rrect(g, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    g.beginPath();
    g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }

  drawNotes(g, t, yOf, jy = this.judgeY, bottom = this.H) {
    const lw = this.laneW, nh = this.noteH;
    // tap mode in perspective: lying back, a far row comes out squeezed in height twice as much as in width
    // (height by the square of the shrink). Far notes are drawn that much thicker on the flat field, so on
    // the screen they shrink only as the lane narrows and stay as plump as they are at the line.
    const P = this.persp && g === this.persp.g ? this.persp : null;
    const nhAt = (y) => (P ? nh * clamp(1 + (jy - y) / P.D, 1, 5) : nh);
    const notes = this.notes;
    while (this.drawStart < notes.length && notes[this.drawStart].state === 2 && (notes[this.drawStart].end ?? notes[this.drawStart].t) < t - 1) this.drawStart++;
    for (let i = this.drawStart; i < notes.length; i++) {
      const n = notes[i];
      const yh = yOf(n.t);
      if (yh < -nhAt(yh)) break;
      if (n.state === 2 && n.res !== 'held') continue;
      const c = SRC[n.src] || SRC.c;
      const x = this.laneX(n.lane);
      if (n.end != null) {
        const ye = yOf(n.end);
        const holding = n.state === 1;
        const headY = holding ? jy : yh;
        if (ye > jy) continue;
        const bw = lw * 0.62, bx = x + (lw - bw) / 2;
        const top = Math.max(-10, ye), bot = Math.min(headY, bottom);
        if (bot > top) {
          const lg = g.createLinearGradient(0, top, 0, bot);
          lg.addColorStop(0, holding ? c.hi : c.mid);
          lg.addColorStop(1, c.lo);
          g.globalAlpha = holding ? 0.75 + (S.calm ? 0 : Math.sin(t * 40) * 0.12) : 0.45;
          g.fillStyle = lg;
          g.fillRect(bx, top, bw, bot - top);
          g.globalAlpha = 0.9;
          g.fillStyle = c.hi;
          g.fillRect(bx, top, 2, bot - top); g.fillRect(bx + bw - 2, top, 2, bot - top);
          g.globalAlpha = 1;
        }
        this.drawCap(g, x, ye, lw, Math.max(6, nhAt(ye) * 0.45), c, 0.8);
        if (!holding && yh > jy + nh) continue;
        this.drawCap(g, x, headY, lw, nhAt(headY), c, 1);
      } else {
        if (yh > bottom + nh) continue;
        this.drawCap(g, x, yh, lw, nhAt(yh), c, 1);
      }
    }
  }

  // a vertical neon tube: a wide soft glow, a coloured body and a white-hot core
  neonV(g, x, y0, y1, a) {
    const gw = 14, hg = g.createLinearGradient(x - gw, 0, x + gw, 0);
    hg.addColorStop(0, this.tc(0)); hg.addColorStop(0.5, this.tc(0.5 * a)); hg.addColorStop(1, this.tc(0));
    g.globalCompositeOperation = 'lighter';
    g.fillStyle = hg; g.fillRect(x - gw, y0, gw * 2, y1 - y0);
    g.globalCompositeOperation = 'source-over';
    g.fillStyle = this.tc(0.95 * a); g.fillRect(x - 1.5, y0, 3, y1 - y0);
    g.fillStyle = `rgba(255,255,255,${0.8 * a})`; g.fillRect(x - 0.5, y0, 1, y1 - y0);
  }

  drawCap(g, x, y, lw, h, c, a) {
    const px = x + 3, w = lw - 6, top = y - h / 2;
    const r = Math.min(h / 2, 9);
    if (S.fx > 0 && S.neon && !this.sk) {   // neon: a soft halo in the note's own colour
      g.globalCompositeOperation = 'lighter';
      g.fillStyle = c.mid;
      g.globalAlpha = 0.16 * a; this.rrect(g, px - 9, top - 8, w + 18, h + 16, r + 8); g.fill();
      g.globalAlpha = 0.3 * a; this.rrect(g, px - 4, top - 4, w + 8, h + 8, r + 4); g.fill();
      g.globalCompositeOperation = 'source-over';
    } else if (S.fx > 0) {
      g.globalAlpha = 0.16 * a;
      g.fillStyle = c.mid;
      this.rrect(g, px - 2, top - 2, w + 4, h + 4, r + 2); g.fill();
    }
    g.globalAlpha = a;
    const lg = g.createLinearGradient(0, top, 0, top + h);
    lg.addColorStop(0, c.hi); lg.addColorStop(0.45, c.mid); lg.addColorStop(1, c.lo);
    g.fillStyle = lg;
    this.rrect(g, px, top, w, h, r); g.fill();
    g.fillStyle = 'rgba(255,255,255,0.7)';
    g.fillRect(px + r, top + 1.5, w - 2 * r, 1.5);
    if (c.mel && h >= 10) {
      const cx = x + lw / 2, cy = y + 1, r = Math.min(h * 0.32, 6);
      g.fillStyle = 'rgba(10,12,30,0.55)';
      g.beginPath(); g.moveTo(cx, cy - r); g.lineTo(cx + r, cy); g.lineTo(cx, cy + r); g.lineTo(cx - r, cy); g.closePath(); g.fill();
    }
    g.globalAlpha = 1;
  }

  drawSpectrum(g) {
    const an = AudioSys.analyser, f = AudioSys.freq;
    if (this.yt) for (let i = 0; i < 40; i++) f[Math.floor(Math.pow(i / 40, 1.9) * 220) + 2] = this.spec[i] * 255;
    else an.getByteFrequencyData(f);
    const H = this.H, n = 40, gap = 4;
    const side = Math.min(this.edgeL - 40, 420);
    if (side < 80) return;
    const bw = (side - gap * n) / n;
    g.globalCompositeOperation = 'lighter';
    for (let i = 0; i < n; i++) {
      const bin = Math.floor(Math.pow(i / n, 1.9) * 220) + 2;
      const v = f[bin] / 255;
      const h = v * v * H * 0.32;
      g.fillStyle = `rgba(255,255,255,${(0.04 + v * 0.12) * (S.calm ? 0.5 : 1)})`;
      const xl = this.edgeL - 24 - (i + 1) * (bw + gap);
      const xr = this.edgeR + 24 + i * (bw + gap);
      g.fillRect(xl, H - h, bw, h);
      g.fillRect(xr, H - h, bw, h);
    }
    g.globalCompositeOperation = 'source-over';
  }

  drawHud(g, t) {
    const W = this.W, H = this.H, fx0 = this.fieldX, fw = this.fieldW, cx = fx0 + fw / 2;
    const song = this.chart.song || this.song;
    const dur = this.dur;

    const sk = this.sk;
    if (!this.compact) { if (sk) this.drawSkinScore(g); else this.drawTopPlate(g); }
    // progress: along the top of the gear (PC), across the screen (phones)
    const px0 = this.compact ? 0 : fx0, pw = this.compact ? W : fw, ph = this.compact ? 3 : 4;
    g.fillStyle = sk ? sk.progI : 'rgba(255,255,255,0.12)'; g.fillRect(px0, 0, pw, ph);
    g.fillStyle = sk ? sk.progA : this.compact ? 'rgba(255,255,255,0.85)' : this.tc(1); g.fillRect(px0, 0, pw * clamp(t / dur, 0, 1), ph);

    g.textBaseline = 'alphabetic';
    if (!this.disc) this.makeDisc();
    if (this.compact) this.drawCompactHud(g, t);
    else if (this.panel) this.drawSongPanel(g, t);
    else {
      // title block (tablets): next to the pause button
      g.textAlign = 'left';
      g.fillStyle = '#fff'; g.font = `800 20px ${FF}`;
      const tw0 = Math.max(120, fx0 - 86);
      g.fillText(this.fit(g, songTitle(song), tw0), 70, 36);
      g.font = `700 14px ${FF}`;
      g.fillStyle = diffColor(this.diff);
      const dtag = this.fit(g, `${this.keys}K ${this.dName} Lv.${this.chart.meta.level}`, tw0);
      g.fillText(dtag, 70, 58);
      g.fillStyle = 'rgba(255,255,255,0.5)';
      g.fillText(`${Math.round(this.chart.meta.bpm)} BPM   ${fmtTime(Math.max(0, t))} / ${fmtTime(dur)}`, 70, 78);
      if (this.auto) { g.fillStyle = '#fff'; g.fillText('오토 플레이', 70, 98); }
    }


    // combo
    if (sk && sk.combo) this.drawSkinCombo(g);
    else if (this.combo >= 3) {
      const age = Math.max(0, this.now - this.comboT);
      const bump = 1 + Math.max(0, 0.18 - age) * (S.calm ? 0.4 : 1.6);
      g.save();
      // right under the score plate (phones: under the header), the "COMBO" label above the number
      const cs = Math.round(this.ts * 0.7), top = this.compact ? 84 : this.topH;
      g.translate(cx, top + 26 + Math.round(cs * 0.76));
      g.scale(bump, bump);
      g.textAlign = 'center';
      g.font = `700 ${cs}px ${FF}`;
      g.fillStyle = this.groove.level >= 3 ? this.tc(1) : '#ffffff';
      g.globalAlpha = 0.95;
      if (S.fx > 0) this.glowDigits(g, String(this.combo), g.font, cs, g.fillStyle, this.groove.level >= 2 ? this.tc(0.8) : 'rgba(0,0,0,0.35)', 16);
      else g.fillText(String(this.combo), 0, 0);
      g.font = `700 12px ${FF}`;
      g.fillStyle = 'rgba(255,255,255,0.55)';
      if ('letterSpacing' in g) g.letterSpacing = '3px';
      g.fillText('COMBO', 0, -Math.round(cs * 0.76) - 6);
      if ('letterSpacing' in g) g.letterSpacing = '0px';
      g.restore();
    }

    // judgement
    const j = this.judgeFx;
    if (j && this.now - j.t < 0.5 && !(sk && this.drawSkinJudge(g, j))) {
      const age = Math.max(0, this.now - j.t);
      const sc = age < 0.06 ? 1.2 - age * 10 / 3 : 1;
      g.save();
      g.translate(cx, this.judgeTextY());
      g.scale(sc, sc);
      g.globalAlpha = clamp(1 - (age - 0.32) / 0.18, 0, 1);
      g.textAlign = 'center';
      const js = Math.round(this.ts * 0.25);
      g.font = `800 ${js}px ${FF}`;
      g.fillStyle = j.jd.color;
      if (S.fx > 0) this.glowText(g, j.jd.name, js, g.font, j.jd.color, 'rgba(0,0,0,0.35)', 12);
      else g.fillText(j.jd.name, 0, 0);
      if (j.jd !== MISS && j.jd.id !== 'perfect' && !j.tail) {
        g.font = `700 12px ${FF}`;
        g.fillStyle = j.d < 0 ? '#64d2ff' : '#ff9f0a';
        g.fillText(`${j.d < 0 ? 'FAST' : 'SLOW'} ${Math.round(Math.abs(j.d) * 1000)}ms`, 0, 17);
      }
      g.restore();
    }

    // groove meter (phones: a thin bar under the header)
    const fill = this.groove.level >= 5 ? 1 : this.groove.gauge;
    if (this.compact) {
      const by = 62;
      g.fillStyle = 'rgba(255,255,255,0.14)'; g.fillRect(fx0, by, fw, 3);
      g.fillStyle = this.tc(1); g.fillRect(fx0, by, fw * fill, 3);
      g.textAlign = 'right'; g.font = `700 10px ${FF}`;
      g.fillStyle = this.groove.level >= 3 ? this.tc(1) : 'rgba(255,255,255,0.6)';
      g.fillText(`GROOVE ×${this.groove.level}`, fx0 + fw, by + 15);
    } else if (sk && sk.hbBg) {
      this.drawSkinHealth(g, fill);
    } else {
    const gx = fx0 + fw + 10, gy = H * 0.1, gh = this.judgeY - gy;
    g.fillStyle = 'rgba(255,255,255,0.12)'; this.rrect(g, gx, gy, 6, gh, 3); g.fill();
    g.fillStyle = this.tc(1);
    if (fill > 0.01) { this.rrect(g, gx, gy + gh * (1 - fill), 6, gh * fill, 3); g.fill(); }
    g.save();
    g.translate(gx + 22, gy + gh);
    g.rotate(-Math.PI / 2);
    g.textAlign = 'left';
    g.font = `700 13px ${FF}`;
    g.fillStyle = this.groove.level >= 3 ? this.tc(1) : 'rgba(255,255,255,0.7)';
    g.fillText(`GROOVE ×${this.groove.level}`, 0, 0);
    g.restore();
    }
    if (this.groove.flash > 0 && S.fx > 0) {
      const a = this.groove.flash;
      g.save();
      g.textAlign = 'center';
      g.globalAlpha = a;
      g.font = `800 ${Math.round(28 + (1 - a) * 20)}px ${FF}`;
      g.fillStyle = this.tc(1);
      g.fillText(`GROOVE ×${this.groove.level}`, cx, Math.max(H * 0.4, this.judgeTextY() + 26));   // under the combo and judgement
      g.restore();
    }

    // pattern callout
    const co = this.callout;
    if (co) {
      const age = this.now - co.shown;
      if (age < 2.2) {
        const slide = clamp(age / 0.18, 0, 1), fade = clamp((2.2 - age) / 0.4, 0, 1);
        // left of the field on PC (song card and instrument flow are on the right), centred on phones
        const bw = this.tight ? Math.min(200, this.edgeL - 36) : 200, right = !this.compact;
        const bx = right ? this.edgeL - 28 - bw - (1 - slide) * 40 : cx - bw / 2, by = this.compact ? 84 : H * 0.36;
        g.save();
        g.globalAlpha = fade * slide * (this.compact ? 0.8 : 1);
        this.glassCard(g, bx, by, bw, 64, 22);
        g.textAlign = right ? 'right' : 'left';
        const tx = right ? bx + bw - 20 : bx + 20;
        g.fillStyle = '#fff';
        g.font = `800 ${this.tight ? 19 : 24}px ${FF}`;
        g.fillText(this.tight ? this.fit(g, co.ko, bw - 36) : co.ko, tx, by + 30);
        g.font = `700 13px ${FF}`;
        g.fillStyle = 'rgba(255,255,255,0.6)';
        g.fillText(co.en, tx, by + 52);
        g.restore();
      }
    }

    this.drawStemMonitor(g, t);

    // milestone
    const m = this.milestone;
    if (m && this.now - m.t < 1.1 && S.fx > 0) {
      const age = this.now - m.t, a = clamp(1 - age / 1.1, 0, 1);
      g.save();
      g.globalAlpha = a;
      g.textAlign = 'center';
      g.font = `800 ${Math.round(40 + age * 30)}px ${FF}`;
      g.strokeStyle = 'rgba(255,255,255,0.6)'; g.lineWidth = 1;
      g.strokeText(`${m.n} COMBO`, cx, Math.max(H * 0.15, this.topH + 56));
      g.restore();
    }

    // full combo / all perfect, from the last note till the results
    const fcs = this.fcShow;
    if (fcs) {
      const age = this.now - fcs.t;
      const pop = clamp(age / 0.22, 0, 1), a = clamp((3.2 - age) / 0.5, 0, 1);
      if (a > 0) {
        const big = Math.min(64, fw * 0.13, W * 0.12);
        const y = H * 0.42;
        g.save();
        g.textAlign = 'center';
        g.globalAlpha = a * pop;
        g.translate(cx, y);
        const sc = 1.35 - 0.35 * (1 - (1 - pop) ** 3);
        g.scale(sc, sc);
        const bs = Math.round(big), stops = fcs.ap ? ['#ffe58a', '#fff', '#ffc24d'] : ['#7dffb0', '#fff', '#5ee0ff'];
        const grad = (x, tw) => {
          const gr = x.createLinearGradient(0, 0, tw, 0);
          stops.forEach((s, i) => gr.addColorStop(i / 2, s));
          return gr;
        };
        grad.key = stops.join();
        this.glowText(g, fcs.ap ? 'ALL PERFECT' : 'FULL COMBO', bs, `900 ${bs}px ${FF}`, grad,
          fcs.ap ? 'rgba(255,200,80,0.8)' : 'rgba(80,255,170,0.7)', 24);
        g.font = `800 ${Math.round(big * 0.38)}px ${FF}`;
        g.fillStyle = 'rgba(255,255,255,0.85)';
        g.fillText(fcs.ap ? '올 퍼펙트' : '풀 콤보', 0, big * 0.62);
        g.restore();
      }
    }

    // lead-in
    if (t < 0) {
      g.save();
      g.textAlign = 'center';
      const a = clamp(-t / 0.3, 0, 1);
      g.globalAlpha = a;
      g.font = `800 46px ${FF}`;
      g.fillStyle = '#fff';
      g.fillText(t > -0.8 ? 'GO!' : 'READY', cx, H * 0.43);
      g.font = `600 14px ${FF}`;
      g.fillStyle = 'rgba(255,255,255,0.65)';
      g.fillText(TOUCH ? '레인을 터치해서 플레이, 일시정지는 왼쪽 위 버튼'
        : `${KEYMAPS[this.keys].map(keyLabel).join('  ')}      Esc 일시정지      F3 F4 속도`, cx, H * 0.5);
      const used = new Set(this.notes.map((n) => n.src));
      const items = LEGEND.filter((k) => used.has(k));
      g.font = `700 12px ${FF}`;
      const widths = items.map((k) => g.measureText(SRC[k].name).width + 30);
      const rows = [[]];
      let rw = 0;
      items.forEach((k, i) => { if (rw + widths[i] > W - 32 && rows.at(-1).length) { rows.push([]); rw = 0; } rows.at(-1).push(i); rw += widths[i]; });
      g.textAlign = 'left';
      rows.forEach((row, r) => {
        let lx = cx - row.reduce((a, i) => a + widths[i], 0) / 2;
        const ly = H * 0.545 + r * 20;
        for (const i of row) {
          const c = SRC[items[i]];
          g.fillStyle = c.mid; this.rrect(g, lx, ly - 6, 16, 12, 3); g.fill();
          g.fillStyle = 'rgba(255,255,255,0.8)'; g.fillText(c.name, lx + 21, ly + 4);
          lx += widths[i];
        }
      });
      g.restore();
    }
    if (this.tuneT !== undefined && this.now - this.tuneT < 1.5 && !this.paused) {
      g.textAlign = 'center'; g.font = `700 15px ${FF}`; g.fillStyle = '#ffffff';
      g.fillText(`속도 ${S.speed.toFixed(1)}    키 딜레이 ${fmtMs(S.offset)}    화면 싱크 ${fmtMs(S.voffset)}${S.line ? `    판정선 ${fmtLine(S.line)}` : ''}`, cx, H * 0.55);
    }
    if (this.notesDone() && !this.finished && t > this.lastNoteEnd + 1) {
      g.textAlign = 'center'; g.font = `600 15px ${FF}`; g.fillStyle = 'rgba(255,255,255,0.75)';
      g.fillText(TOUCH ? '탭해서 결과 보기' : 'Enter 키로 결과 보기', cx, H * 0.55);
    }
  }

  /* ---------------- skin HUD: numbers and judgements from the skin's pictures */
  drawDigits(g, set, text, x, y, h, align) {
    const pics = [...text].map((ch) => (ch === '.' ? set.dot : ch === '%' ? set.pct : set[+ch])).filter(Boolean);
    const ws = pics.map((im) => im.width * h / im.height);
    const total = ws.reduce((a, b) => a + b, 0);
    let x0 = align === 'right' ? x - total : align === 'center' ? x - total / 2 : x;
    pics.forEach((im, i) => { g.drawImage(im, x0, y, ws[i], h); x0 += ws[i]; });
  }
  // a skin x (Quaver's 1366-wide screen, stage in the middle) on this gear: scaled with the
  // stage, so a 6K gear on 7K pictures keeps the score and rate on the gear
  skX(xv) {
    const wv = this.sk.N * this.sk.colSize;
    return this.fieldX + (xv - (683 - wv / 2)) * (this.fieldW / wv);
  }
  // tap mode lifts the skin's line off the screen's foot; a combo or rate the skin put low on the
  // screen goes up with it (or it would sit on the touch pads), keeping its order with the rest
  lowY(y) { return y * (this.tapK || 1); }
  drawSkinScore(g) {
    // Quaver places the score from the top left and the accuracy from the top right
    const sk = this.sk, s = this.H / 768;
    const rate = this.judged ? (100 * this.sum / this.judged) : 100;
    const score = String(Math.round(this.displayScore)).padStart(7, '0');
    if (!sk.score) {
      g.textAlign = 'right'; g.font = `700 26px ${FF}`; g.fillStyle = '#fff';
      g.fillText(score, this.W - 24, 40);
      g.font = `700 13px ${FF}`; g.fillStyle = 'rgba(255,255,255,0.65)';
      g.fillText(`${rate.toFixed(2)}%`, this.W - 24, 60);
      return;
    }
    const dh = sk.score[0].height;
    this.drawDigits(g, sk.score, score, this.skX(sk.scoreX), sk.scoreY * s, dh * sk.scoreScale / 100 * s, 'left');
    this.drawDigits(g, sk.score, `${rate.toFixed(2)}%`, this.skX(1366 + sk.accX), this.lowY(sk.accY * s), dh * sk.accScale / 100 * s, 'right');
  }
  drawSkinCombo(g) {
    if (this.combo < 1) return;
    const sk = this.sk, s = this.H / 768, h = sk.combo[0].height * sk.comboScale / 100 * s;
    const age = Math.max(0, this.now - this.comboT), bump = 1 + Math.max(0, 0.12 - age) * (S.calm ? 0.4 : 1.2);
    g.save();
    g.translate(this.skX(683 + sk.comboX), this.lowY(this.H / 2 + sk.comboY * s));
    g.scale(bump, bump);
    this.drawDigits(g, sk.combo, String(this.combo), 0, -h / 2, h, 'center');
    g.restore();
  }
  // our perfect (42 ms) is split the way Quaver splits it: within 18 ms is its best picture
  drawSkinJudge(g, j) {
    const sk = this.sk, a = Math.abs(j.d || 0) * 1000;
    const want = j.jd === MISS ? 'miss' : j.jd.id === 'perfect' ? (a <= 18 ? 'marv' : 'perf') : j.jd.id === 'great' ? (a <= 76 ? 'great' : 'good') : 'okay';
    const chain = { marv: ['marv', 'perf'], perf: ['perf', 'marv'], great: ['great', 'perf'], good: ['good', 'great'], okay: ['okay', 'good'], miss: ['miss'] }[want];
    const sh = chain.map((k) => sk.judges[k]).find(Boolean);
    if (!sh) return false;
    const s = this.H / 768, age = Math.max(0, this.now - j.t);
    const fw = sh.img.width / sh.cols, fh = sh.img.height / sh.rows, h = sk.burstScale * s, w = fw * h / fh;
    const f = sh.n > 1 ? Math.min(sh.n - 1, Math.floor(age * sk.burstFps)) : 0;
    const sc = age < 0.05 ? 1.12 - age * 2.4 : 1;
    const cx = this.fieldX + this.fieldW / 2, cy = this.lowY(this.H / 2 + sk.burstY * s);
    g.save();
    g.globalAlpha = clamp(1 - (age - 0.3) / 0.2, 0, 1);
    g.translate(cx, cy); g.scale(sc, sc);
    g.drawImage(sh.img, (f % sh.cols) * fw, Math.floor(f / sh.cols) * fh, fw, fh, -w / 2, -h / 2, w, h);
    if (j.jd !== MISS && j.jd.id !== 'perfect' && !j.tail) {
      g.textAlign = 'center'; g.font = `700 12px ${FF}`;
      g.fillStyle = j.d < 0 ? '#64d2ff' : '#ff9f0a';
      g.fillText(`${j.d < 0 ? 'FAST' : 'SLOW'} ${Math.round(Math.abs(j.d) * 1000)}ms`, 0, h * 0.1 + 14);
    }
    g.restore();
    return true;
  }
  // the groove gauge in the skin's health bar pictures
  drawSkinHealth(g, fill) {
    const sk = this.sk, s = this.H / 768, bg = sk.hbBg, fg = sk.hbFg || bg;
    const k = sk.hbScale / 100 * s, w = bg.width * k, h = bg.height * k;
    const al = String(sk.hbAlign).toLowerCase();
    const x = al === 'rightstage' ? this.fieldX + this.fieldW + sk.hbX * s : al === 'leftstage' ? this.fieldX - w - sk.hbX * s : sk.hbX * s;
    const y = al.endsWith('stage') ? this.H - h + sk.hbY * s : sk.hbY * s;
    g.drawImage(bg, x, y, w, h);
    if (fill <= 0.002) return;
    if (/horizontal/i.test(sk.hbType)) g.drawImage(fg, 0, 0, fg.width * fill, fg.height, x, y, w * fill, h);
    else g.drawImage(fg, 0, fg.height * (1 - fill), fg.width, fg.height * fill, x, y + h * (1 - fill), w, h * fill);
  }

  /* ---------------- score cap on top of the gear (PC): notes come out from under it */
  drawTopPlate(g) {
    const fx0 = this.fieldX, fw = this.fieldW, cx = fx0 + fw / 2, h = this.topH;
    const rate = this.judged ? (100 * this.sum / this.judged) : 100;
    const score = Math.round(this.displayScore).toLocaleString('en-US');
    g.fillStyle = '#08080c';
    g.fillRect(fx0, 0, fw, h);
    g.fillStyle = 'rgba(255,255,255,0.14)';
    g.fillRect(fx0, h - 1, fw, 1);
    const small = Math.round(clamp(h * 0.12, 10, 12));
    const big = Math.round(clamp(h * 0.4, 26, 40));
    const yL = 12 + small, yD = yL + big * 0.92 + 4;
    g.textBaseline = 'alphabetic';
    g.font = `700 ${small}px ${FF}`;
    if ('letterSpacing' in g) g.letterSpacing = '2px';
    g.fillStyle = 'rgba(255,255,255,0.42)';
    g.textAlign = 'center'; g.fillText('SCORE', cx, yL);
    g.textAlign = 'left'; g.fillText('SPEED', fx0 + 14, yL);
    g.textAlign = 'right'; g.fillText(this.auto ? 'AUTO' : 'RATE', fx0 + fw - 14, yL);
    if ('letterSpacing' in g) g.letterSpacing = '0px';
    const mid = Math.round(clamp(big * 0.5, 14, 19));
    g.font = `800 ${mid}px ${FF}`;
    g.fillStyle = 'rgba(255,255,255,0.85)';
    g.textAlign = 'left'; g.fillText(S.speed.toFixed(1), fx0 + 14, yD - 4);
    g.textAlign = 'right'; g.fillText(`${rate.toFixed(2)}%`, fx0 + fw - 14, yD - 4);
    // fixed-width digits so the number doesn't wobble while it counts up
    g.font = `800 ${big}px ${FF}`;
    g.fillStyle = '#fff';
    g.textAlign = 'center';
    const dw = g.measureText('0').width, cw = g.measureText(',').width;
    let x = cx - [...score].reduce((a, ch) => a + (ch === ',' ? cw : dw), 0) / 2;
    for (const ch of score) {
      const w = ch === ',' ? cw : dw;
      g.fillText(ch, x + w / 2, yD);
      x += w;
    }
  }

  /* ---------------- now playing: spinning album cover + song info */
  fit(g, text, maxW) {
    if (g.measureText(text).width <= maxW) return text;
    let s = text;
    while (s.length > 1 && g.measureText(s + '…').width > maxW) s = s.slice(0, -1);
    return s + '…';
  }
  wrap(g, text, maxW, maxLines) {
    const out = [];
    let line = '';
    for (const ch of text) {
      if (g.measureText(line + ch).width > maxW && line) {
        out.push(line);
        line = '';
        if (out.length === maxLines) break;
      }
      line += ch;
    }
    if (out.length < maxLines) out.push(line);
    else out[maxLines - 1] = this.fit(g, out[maxLines - 1] + line + '…', maxW);
    return out.map((l) => l.trim());
  }
  makeDisc() {
    if (!this.cover) return;
    const px = Math.ceil(this.discR * 2 * this.dpr);
    const c = document.createElement('canvas');
    c.width = c.height = px;
    const g = c.getContext('2d');
    const src = this.cover, iw = src.naturalWidth || src.width, ih = src.naturalHeight || src.height, s = Math.min(iw, ih);
    g.save();
    g.beginPath(); g.arc(px / 2, px / 2, px / 2, 0, Math.PI * 2); g.clip();
    g.drawImage(src, (iw - s) / 2, (ih - s) / 2, s, s, 0, 0, px, px);
    g.restore();
    // spindle hole
    g.fillStyle = 'rgba(28,28,32,0.95)';
    g.beginPath(); g.arc(px / 2, px / 2, px * 0.075, 0, Math.PI * 2); g.fill();
    g.strokeStyle = 'rgba(255,255,255,0.4)'; g.lineWidth = Math.max(1, px * 0.01);
    g.beginPath(); g.arc(px / 2, px / 2, px * 0.075, 0, Math.PI * 2); g.stroke();
    this.disc = c;
  }
  drawDisc(g, cx, cy, R, t, mini = false) {
    if (!this.disc) return;
    const dur = this.dur, bpm = this.chart.meta.bpm || 120;
    const ang = Math.max(0, t) * Math.PI * 2 * (bpm / 60) / 16;   // one turn every 4 bars
    const sc = 1 + (S.fx ? this.pulse * (mini ? 0.04 : 0.025) : 0);
    g.save();
    if (S.fx && !mini) {   // the halo in the song's colour, breathing with the beat and the bass
      const r = Math.round(R), halo = Glow.make(`disc|${r}|${this.tc(1)}|${this.dpr}`, r * 2, r * 2, this.dpr, 38, this.tc(1), (x) => {
        x.fillStyle = '#000'; x.beginPath(); x.arc(r, r, r, 0, Math.PI * 2); x.fill();
      }, false);
      const hs = sc * (0.96 + this.pulse * 0.1);
      g.save();
      g.globalAlpha = clamp(0.3 + this.bassGlow * 0.4, 0, 1);
      g.translate(cx, cy); g.scale(hs, hs);
      Glow.put(g, halo, -r, -r);
      g.restore();
    }
    g.fillStyle = '#000';
    g.beginPath(); g.arc(cx, cy, R * sc, 0, Math.PI * 2); g.fill();
    g.translate(cx, cy); g.rotate(ang); g.scale(sc, sc);
    g.drawImage(this.disc, -R, -R, R * 2, R * 2);
    g.restore();
    // fixed light: the cover turns under it
    const sh = g.createLinearGradient(cx - R, cy - R, cx + R, cy + R);
    sh.addColorStop(0, 'rgba(255,255,255,0.2)'); sh.addColorStop(0.42, 'rgba(255,255,255,0)'); sh.addColorStop(1, 'rgba(0,0,0,0.25)');
    g.fillStyle = sh;
    g.beginPath(); g.arc(cx, cy, R * sc, 0, Math.PI * 2); g.fill();
    // progress ring
    const pr = clamp(t / dur, 0, 1), rr = R + (mini ? 4 : 10), a0 = -Math.PI / 2;
    g.lineWidth = mini ? 2 : 3;
    g.strokeStyle = 'rgba(255,255,255,0.14)';
    g.beginPath(); g.arc(cx, cy, rr, 0, Math.PI * 2); g.stroke();
    if (pr > 0) {
      g.strokeStyle = 'rgba(255,255,255,0.9)'; g.lineCap = 'round';
      g.beginPath(); g.arc(cx, cy, rr, a0, a0 + pr * Math.PI * 2); g.stroke();
      g.lineCap = 'butt';
      if (!mini) {
        const ea = a0 + pr * Math.PI * 2;
        g.fillStyle = '#fff';
        g.beginPath(); g.arc(cx + Math.cos(ea) * rr, cy + Math.sin(ea) * rr, 3.5, 0, Math.PI * 2); g.fill();
      }
    }
  }
  drawSongPanel(g, t) {
    // a glass card right of the field: spinning cover, then the song and chart
    const P = this.panel, song = this.chart.song || this.song, m = this.chart.meta;
    const R = this.discR, x0 = P.x, cy = (P.y || 64) + R, pad = 18;
    g.font = `800 19px ${FF}`;
    const lines = this.wrap(g, songTitle(song), P.w, 2);
    const lead = this.lead ? SRC[STEM_SRC[this.lead]] : null;
    const creator = m.imported && m.creator ? `${m.creator} 채보` : '';
    const h = 2 * R + 44 + lines.length * 25 + 30 + 30 + 24 + (creator ? 20 : 0) + (lead ? 22 : 0) + (this.auto ? 20 : 0) + 2 * pad - 8;
    this.glassCard(g, x0 - pad, cy - R - pad - 4, P.w + 2 * pad, h, 26);
    this.cardBottom = cy - R - pad - 4 + h;
    this.drawDisc(g, x0 + R + 10, cy, R, t);
    let y = cy + R + 44;
    g.textAlign = 'left';
    g.fillStyle = '#fff';
    for (const line of lines) { g.fillText(line, x0, y); y += 25; }
    g.font = `500 13px ${FF}`;
    g.fillStyle = 'rgba(255,255,255,0.6)';
    g.fillText(this.fit(g, songArtist(song), P.w), x0, y); y += 30;
    // chart pill
    g.font = `700 13px ${FF}`;
    const col = diffColor(this.diff);
    const tag = this.fit(g, `${this.keys}K  ${this.dName}  Lv.${m.level}`, P.w - 26);
    const tw = g.measureText(tag).width + 26;
    g.fillStyle = col + '2e'; this.rrect(g, x0, y - 16, tw, 24, 12); g.fill();
    g.fillStyle = col; g.fillText(tag, x0 + 13, y + 1); y += 30;
    g.font = `600 12px ${FF}`;
    g.fillStyle = 'rgba(255,255,255,0.55)';
    g.fillText(`${Math.round(m.bpm)} BPM     ${fmtTime(Math.max(0, t))} / ${fmtTime(this.dur)}`, x0, y); y += 24;
    if (creator) { g.fillText(this.fit(g, creator, P.w), x0, y - 4); y += 20; }
    if (lead) {
      const fresh = clamp(1 - (t - this.leadT) / 0.6, 0, 1);
      g.globalAlpha = 0.75 + fresh * 0.25;
      g.fillStyle = lead.mid;
      g.beginPath(); g.arc(x0 + 4, y - 4, 3.5 + fresh * 2, 0, Math.PI * 2); g.fill();
      g.fillText(`리드 ${lead.name}`, x0 + 15, y);
      g.globalAlpha = 1;
      y += 22;
    }
    if (this.auto) { g.fillStyle = '#fff'; g.fillText('오토 플레이', x0, y); }
  }
  drawCompactHud(g, t) {
    const W = this.W, H = this.H, song = this.chart.song || this.song, m = this.chart.meta;
    const rate = this.judged ? (100 * this.sum / this.judged) : 100;
    // portrait: the turning cover sits on the right edge, the score just left of it
    const portrait = !(W > H && this.fieldX >= 110);
    const R = 19, dcx = W - 18 - R, dcy = 31, sx = portrait ? dcx - R - 14 : W - 14;
    if (portrait) this.drawDisc(g, dcx, dcy, R, t, true);
    g.textAlign = 'right';
    g.font = `700 23px ${FF}`;
    g.fillStyle = '#fff';
    const score = Math.round(this.displayScore).toLocaleString();
    g.fillText(score, sx, 32);
    const sw = Math.max(g.measureText('0,000,000').width, g.measureText(score).width);
    g.font = `600 11px ${FF}`;
    g.fillStyle = 'rgba(255,255,255,0.6)';
    g.fillText(`${rate.toFixed(2)}%`, sx, 48);
    const dtag = `${this.keys}K ${this.dName} Lv.${m.level}`;
    const side = this.edgeL;
    if (!portrait && this.panel) { this.drawSongPanel(g, t); return; }
    if (!portrait) {
      // landscape phone: cover + info stacked in the left margin, clear of the lanes
      const R = Math.round(clamp(side * 0.2, 20, 34)), x0 = 14, mw = side - 26;
      this.drawDisc(g, x0 + R + 4, 64 + R, R, t, true);
      let y = 64 + 2 * R + 26;
      g.textAlign = 'left';
      g.fillStyle = '#fff';
      g.font = `800 13px ${FF}`;
      for (const line of this.wrap(g, songTitle(song), mw, 2)) { g.fillText(line, x0, y); y += 17; }
      g.font = `500 11px ${FF}`;
      g.fillStyle = 'rgba(255,255,255,0.55)';
      g.fillText(this.fit(g, songArtist(song), mw), x0, y); y += 19;
      g.font = `700 11px ${FF}`;
      g.fillStyle = diffColor(this.diff);
      g.fillText(this.fit(g, dtag, mw), x0, y);
      if (this.auto) { g.fillStyle = '#fff'; g.fillText('오토 플레이', x0, y + 16); }
      return;
    }
    // portrait phone: one header row, title next to the pause button
    const tx = 66, maxW = sx - sw - 12 - tx;
    g.textAlign = 'left';
    g.fillStyle = '#fff';
    g.font = `800 14px ${FF}`;
    g.fillText(this.fit(g, songTitle(song), maxW), tx, 28);
    g.font = `700 11px ${FF}`;
    g.fillStyle = diffColor(this.diff);
    const dt = this.fit(g, dtag, maxW - (this.auto ? 40 : 0));
    g.fillText(dt, tx, 45);
    if (this.auto) { g.fillStyle = '#fff'; g.fillText('오토', tx + g.measureText(dt).width + 8, 45); }
  }

  drawStemMonitor(g, t) {
    // right of the gear, under the song card (same column)
    const H = this.H;
    const x = this.panel ? this.panel.x - 18 : this.fieldX + this.fieldW + 40;
    const w = this.panel ? this.panel.w + 36 : Math.min(320, this.W - x - 28);
    const h = 148, y = H - h - 28;
    if (this.compact || w < 160 || y < (this.cardBottom || 0) + 12) return;
    const win = 2.0;
    g.save();
    this.glassCard(g, x, y, w, h, 22);
    g.font = `600 11px ${FF}`;
    g.textAlign = 'left';
    g.fillStyle = 'rgba(255,255,255,0.55)';
    g.fillText('악기별 흐름', x + 14, y + 17);
    const lx = x + 62, lw2 = w - 74;
    const nowX = lx + lw2 * 0.35;
    const xOf = (tt) => nowX + (tt - t) / win * lw2 * 0.65;
    const rowD = y + 44, rowB = y + 84, rowM = y + 124;
    g.font = `700 11px ${FF}`;
    g.fillStyle = SRC.k.mid; g.fillText('드럼', x + 14, rowD + 4);
    g.fillStyle = SRC.b.mid; g.fillText('베이스', x + 14, rowB + 4);
    const lead = this.lead ? SRC[STEM_SRC[this.lead]] : null;
    g.fillStyle = lead ? lead.mid : 'rgba(255,255,255,0.35)';
    g.fillText('멜로디', x + 14, rowM);
    g.font = `600 10px ${FF}`;
    g.globalAlpha = lead ? clamp(0.55 + (1 - (t - this.leadT)) * 0.45, 0.55, 1) : 0.6;
    g.fillText(lead ? lead.name : '없음', x + 14, rowM + 13);
    g.globalAlpha = 1;
    g.font = `700 10px ${FF}`;

    g.save();
    g.beginPath(); g.rect(lx, y + 22, lw2, h - 28); g.clip();
    g.fillStyle = 'rgba(0,0,0,0.16)';
    this.rrect(g, lx, rowD - 14, lw2, 28, 8); g.fill(); this.rrect(g, lx, rowB - 14, lw2, 28, 8); g.fill(); this.rrect(g, lx, rowM - 14, lw2, 28, 8); g.fill();
    // drums
    const dr = this.chart.fx.drums;
    let i0 = this.lowerBound(dr, t - win * 0.6);
    for (let i = i0; i < dr.length; i++) {
      const d = dr[i];
      if (d.t > t + win) break;
      const xx = xOf(d.t);
      const past = d.t <= t;
      const near = Math.abs(d.t - t) < 0.08;
      if (d.k > 0) { g.fillStyle = SRC.k.mid; g.globalAlpha = past ? 0.35 : 0.95; g.beginPath(); g.arc(xx, rowD + 6, 3 + d.k * 4 + (near ? 3 : 0), 0, 7); g.fill(); }
      if (d.s > 0) { g.fillStyle = SRC.s.mid; g.globalAlpha = past ? 0.35 : 0.95; g.fillRect(xx - 3, rowD - 10, 6, 8 + (near ? 3 : 0)); }
      if (d.h > 0) { g.fillStyle = SRC.h.mid; g.globalAlpha = past ? 0.3 : 0.8; g.fillRect(xx - 1, rowD - 13, 2, 4); }
    }
    // bass
    const bs = this.chart.fx.bass, [lo, hi] = this.chart.fx.pitch_range;
    i0 = this.lowerBound(bs, t - win * 2.5);
    for (let i = i0; i < bs.length; i++) {
      const b = bs[i];
      if (b.t > t + win) break;
      const x1 = xOf(b.t), x2 = Math.max(x1 + 3, xOf(b.end));
      const py = b.pitch == null ? 0.5 : clamp((b.pitch - lo) / (hi - lo + 1e-6), 0, 1);
      const yy = rowB + 10 - py * 20;
      const active = b.t <= t && t <= b.end;
      g.globalAlpha = b.end < t ? 0.3 : active ? 1 : 0.8;
      g.fillStyle = SRC.b.mid;
      g.fillRect(x1, yy - 2, x2 - x1, active ? 5 : 4);
    }
    // melody (lead instrument only)
    const ms = this.chart.fx.melody || [];
    i0 = this.lowerBound(ms, t - win * 2.5);
    for (let i = i0; i < ms.length; i++) {
      const m = ms[i];
      if (m.t > t + win) break;
      const x1 = xOf(m.t), x2 = Math.max(x1 + 3, xOf(m.end));
      const yy = rowM + 10 - m.pn * 20;
      const active = m.t <= t && t <= m.end;
      g.globalAlpha = m.end < t ? 0.3 : active ? 1 : 0.8;
      g.fillStyle = (SRC[m.src] || SRC.o).mid;
      g.fillRect(x1, yy - 2, x2 - x1, active ? 5 : 3);
    }
    g.globalAlpha = 1;
    g.restore();
    g.fillStyle = 'rgba(255,255,255,0.7)';
    g.fillRect(nowX, y + 24, 1.5, h - 32);
    g.restore();
  }

  lowerBound(arr, t) {
    let a = 0, b = arr.length;
    while (a < b) { const m = (a + b) >> 1; if (arr[m].t < t) a = m + 1; else b = m; }
    return a;
  }

  /* ---------------- results */
  finish() {
    if (this.finished) return;
    this.finished = true;
    this.running = false;
    this.stopSource();
    // anything still pending counts as a miss
    for (const n of this.notes) {
      if (n.state === 0) { this.judge(MISS, 0, n, n.lane); if (n.end != null) this.judge(MISS, 0, n, n.lane, true); }
      else if (n.state === 1) this.judge(JUDGES[0], 0, n, n.lane, true);
      n.state = 2;
    }
    const score = Math.floor(1e6 * this.sum / this.total);
    const rate = 100 * this.sum / this.total;
    const rank = rate >= 98.5 ? 'S+' : rate >= 96 ? 'S' : rate >= 92 ? 'A' : rate >= 85 ? 'B' : rate >= 75 ? 'C' : 'D';
    const fc = this.counts.miss === 0;
    const ap = fc && this.counts.great === 0 && this.counts.good === 0;
    const key = `${this.song.id}|${this.keys}|${this.diff}`;
    const prev = BEST[key];
    let newBest = false;
    if (!this.auto && (!prev || score > prev.score)) { BEST[key] = { score, rate, rank, fc }; saveBest(); newBest = true; }
    if (!this.auto && rank !== 'D') {
      Board.submit(this.song.id, this.keys, this.diff, { score, rate, rank, fc, ap, combo: this.maxCombo,
        set: this.playSet(), title: songTitle(this.song), artist: songArtist(this.song) });
    }

    $('#res-rank').textContent = rank;
    $('#res-rank').style.animation = 'none'; void $('#res-rank').offsetWidth; $('#res-rank').style.animation = '';
    const badge = $('#res-badge');
    badge.className = 'res-badge' + (ap ? ' ap' : fc ? ' fc' : '');
    badge.textContent = this.auto ? '오토 플레이' : ap ? '올 퍼펙트' : fc ? '풀 콤보' : '';
    $('#res-song').textContent = songTitle(this.song);
    discImg($('#res-cover'), this.song);
    $('#res-chart').textContent = `${this.keys}K ${this.dName}, Lv.${this.chart.meta.level}, ${this.chart.meta.notes}노트`;
    $('#res-best').textContent = newBest && prev ? '최고 기록' : newBest ? '첫 기록' : prev ? `최고 ${prev.score.toLocaleString()}` : '';
    $('#res-rate').textContent = rate.toFixed(2) + '%';
    for (const k of ['perfect', 'great', 'good', 'miss']) $('#res-' + k).textContent = this.counts[k];
    $('#res-bar').innerHTML = ['perfect', 'great', 'good', 'miss'].map((k) => this.counts[k] ? `<i class="${k}" style="flex:${this.counts[k]}"></i>` : '').join('');
    $('#res-combo').textContent = this.maxCombo;
    $('#res-fastslow').textContent = `${this.fast} / ${this.slow}`;
    show('result');
    const el = $('#res-score'), t0 = performance.now();
    const roll = (now) => {
      const p = clamp((now - t0) / 900, 0, 1);
      el.textContent = Math.round(score * (1 - Math.pow(1 - p, 3))).toLocaleString();
      if (p < 1) requestAnimationFrame(roll);
    };
    requestAnimationFrame(roll);
    this.drawGraph();
    this.showTiming();
  }

  /* average hit timing of this play -> offer to fold it into 키 딜레이 */
  showTiming() {
    const box = $('#res-timing');
    const ds = this.timeline.filter((x) => x[1] !== null).map((x) => x[1] * 1000);
    if (this.auto || ds.length < 20) { box.innerHTML = ds.length && !this.auto ? '<span>타이밍 분석은 20타 이상부터 표시</span>' : ''; return; }
    const sorted = [...ds].sort((a, b) => a - b), med = sorted[sorted.length >> 1];
    const kept = ds.filter((d) => Math.abs(d - med) <= 60);
    const mean = kept.reduce((a, b) => a + b, 0) / kept.length;
    const sd = Math.sqrt(kept.reduce((a, b) => a + (b - mean) ** 2, 0) / kept.length);
    const adj = Math.round(mean);
    const how = adj > 2 ? '늦게 치는 편' : adj < -2 ? '빠르게 치는 편' : '정확';
    box.innerHTML = `<span>평균 타이밍 <b>${fmtMs(mean)}</b> (${how}), 흔들림 ±${Math.round(sd)}ms</span>`;
    if (Math.abs(adj) >= 4) {
      const key = this.yt ? 'yoff' : 'offset', label = this.yt ? '유튜브 싱크' : '키 딜레이';
      const next = clamp(S[key] + adj, -OFFSET_LIMIT, OFFSET_LIMIT);
      const b = document.createElement('button');
      b.textContent = `${label} ${fmtMs(S[key])} → ${fmtMs(next)} 로 보정`;
      b.onclick = () => {
        S[key] = next; if (!this.yt) S.calibrated = 1; saveSettings();
        b.disabled = true; b.textContent = `${label} ${fmtMs(next)} 적용됨`;
        toast('다음 판부터 적용. 다시 하기(R)로 확인');
      };
      box.appendChild(b);
    }
  }

  drawGraph() {
    const cv = $('#res-graph'), g = cv.getContext('2d');
    const W = cv.width, H = cv.height, dur = this.dur, lim = JUDGES[2].win;
    g.clearRect(0, 0, W, H);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fillRect(0, H / 2 - (JUDGES[0].win / lim) * (H / 2 - 6), W, 2 * (JUDGES[0].win / lim) * (H / 2 - 6));
    g.fillStyle = 'rgba(255,255,255,0.2)'; g.fillRect(0, H / 2, W, 1);
    for (const [t, d] of this.timeline) {
      const x = (t / dur) * W;
      if (d === null) { g.fillStyle = 'rgba(255,69,58,0.8)'; g.fillRect(x, 0, 1.5, H); continue; }
      const y = H / 2 + clamp(d / lim, -1, 1) * (H / 2 - 6);
      const a = Math.abs(d);
      g.fillStyle = a <= JUDGES[0].win ? JUDGES[0].color : a <= JUDGES[1].win ? JUDGES[1].color : JUDGES[2].color;
      g.fillRect(x - 1, y - 1, 2.5, 2.5);
    }
    g.fillStyle = 'rgba(255,255,255,0.45)'; g.font = `10px ${FF}`;
    g.fillText('빠름', 8, 14); g.fillText('느림', 8, H - 6);
  }
}

/* ------------------------------------------------------------------ calibration
   ① 소리 싱크: tap to a metronome you only hear -> the average lag (keyboard +
      audio output + you) becomes the judgement offset S.offset.
   ② 화면 싱크: tap when silent notes touch the judge line -> S.voffset is set so
      that playing by eye lands on the same judgement as playing by ear:
      a note is drawn on the line at raw time T + voffset, the player hits it
      at T + voffset + b (b = measured bias vs. the visual), and judgement wants
      that to equal T + offset  =>  voffset = offset - b.                       */
const Calib = {
  BPM: 90, COUNTIN: 4, MEASURE: { audio: 28, visual: 24 },
  step: 'audio', state: 'idle', taps: [], nodes: [], raf: 0, flashT: -1e9,

  open(step = 'audio') {
    $('#settings').classList.add('hidden');
    if (document.activeElement) document.activeElement.blur();
    show('calib');
    this.setStep(step);
    if (!this.raf) this.raf = requestAnimationFrame(() => this.frame());
  },
  close() { this.stop(); this.state = 'idle'; show('home'); },

  setStep(step) {
    this.stop();
    this.step = step;
    this.state = 'idle';
    this.taps = [];
    this.applied = false;
    $$('#calib-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.step === step));
    $('#calib-desc').innerHTML = step === 'audio'
      ? '메트로놈 <b>소리에 맞춰</b> 아무 키나 누르세요 (휴대폰은 화면 터치). 화면을 보지 말고 <b>소리만 듣고</b> 치는 것이 가장 정확합니다. 처음 4박은 준비 박자입니다.<br>측정한 평균값이 <b>키 딜레이(판정 오프셋)</b>가 됩니다. 키보드, 블루투스 이어폰, 오디오 출력 지연이 모두 포함됩니다.'
      : '이번에는 <b>소리 없이</b> 노트만 내려옵니다 (처음 4박만 소리로 안내). 노트가 판정선에 <b>닿는 순간</b> 키를 누르거나 화면을 터치하세요.<br>측정값으로 <b>화면 싱크</b>를 맞춰, 화면을 보고 쳐도 소리에 맞춰 칠 때와 같은 판정이 나오게 합니다. <b>소리 싱크를 먼저</b> 하는 것을 권장합니다.';
    this.renderStats();
  },

  start() {
    AudioSys.init();
    AudioSys.ctx.resume();
    this.stop();
    const ctx = AudioSys.ctx;
    Clock.reset();
    this.iv = 60 / this.BPM;
    this.total = this.COUNTIN + this.MEASURE[this.step];
    this.t0 = ctx.currentTime + 1.2;
    this.voff0 = S.voffset;
    this.center = this.step === 'audio' ? S.offset : 0; // where taps are expected (ms), for beat matching
    this.taps = [];
    this.applied = false;
    this.state = 'running';
    for (let k = 0; k < this.total; k++) {
      if (this.step === 'audio' || k < this.COUNTIN) this.click(this.t0 + k * this.iv, k % 4 === 0);
    }
    this.renderStats();
  },

  click(at, accent) {
    const ctx = AudioSys.ctx, o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'sine';
    o.frequency.value = accent ? 1760 : 1175;
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(0.5, at + 0.002);
    g.gain.exponentialRampToValueAtTime(0.001, at + 0.09);
    o.connect(g).connect(ctx.destination);
    o.start(at);
    o.stop(at + 0.1);
    this.nodes.push(o);
  },

  stop() {
    for (const o of this.nodes) { try { o.stop(); } catch (_) { /* empty */ } }
    this.nodes = [];
  },

  onKey(e) {
    if (!$('#calib').classList.contains('active')) return false;
    if (e.code === 'Escape') { e.preventDefault(); this.close(); return true; }
    if (e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.code === 'Tab' || /^F\d+$/.test(e.code)) return true;
    e.preventDefault();
    if (this.state !== 'running') {
      if (e.code === 'Space' || e.code === 'Enter') this.start();
      return true;
    }
    this.tap(e.timeStamp || performance.now());
    return true;
  },

  tap(ts) {
    this.flashT = performance.now();
    Clock.sync();
    const tc = Clock.at(ts);
    const shift = (this.step === 'audio' ? this.center : this.voff0) / 1000;
    const k = Math.round((tc - shift - this.t0) / this.iv);
    if (k < this.COUNTIN || k >= this.total) return;
    let dev = (tc - (this.t0 + k * this.iv)) * 1000;     // ms vs. the click / note time
    if (this.step === 'visual') dev -= this.voff0;        // vs. the moment it was drawn on the line
    if (Math.abs(dev - (this.step === 'audio' ? this.center : 0)) > this.iv * 450) return;
    if (this.taps.some((x) => x.k === k)) return;
    this.taps.push({ k, dev });
    this.renderStats();
  },

  stats() {
    const d = this.taps.map((x) => x.dev);
    if (d.length < 3) return null;
    const sorted = [...d].sort((a, b) => a - b), med = sorted[sorted.length >> 1];
    const kept = d.filter((x) => Math.abs(x - med) <= 70);
    const mean = kept.reduce((a, b) => a + b, 0) / kept.length;
    const sd = Math.sqrt(kept.reduce((a, b) => a + (b - mean) ** 2, 0) / kept.length);
    return { n: d.length, kept: kept.length, mean, sd };
  },

  suggestion() {
    const st = this.stats();
    if (!st) return null;
    const v = this.step === 'audio' ? st.mean : S.offset - st.mean;
    return clamp(Math.round(v), -OFFSET_LIMIT, OFFSET_LIMIT);
  },

  apply() {
    const v = this.suggestion();
    if (v === null || this.state !== 'done') return;
    const key = this.step === 'audio' ? 'offset' : 'voffset';
    S[key] = v;
    S.calibrated = 1;
    saveSettings();
    this.applied = true;
    toast(`${this.step === 'audio' ? '키 딜레이' : '화면 싱크'} ${fmtMs(v)} 적용`);
    this.renderStats();
  },

  renderStats() {
    const st = this.stats(), sug = this.suggestion();
    const need = this.MEASURE[this.step];
    const cur = this.step === 'audio' ? S.offset : S.voffset;
    const label = this.step === 'audio' ? '키 딜레이' : '화면 싱크';
    let note = '';
    if (this.state === 'done') {
      if (!st || st.n < 8) note = '<div class="note warn">탭이 너무 적습니다. 다시 측정하세요.</div>';
      else if (st.sd > 30) note = `<div class="note warn">흔들림이 큽니다 (±${Math.round(st.sd)}ms). 한 번 더 측정하면 더 정확해집니다.</div>`;
      else note = `<div class="note ok">${st.sd < 15 ? '매우 안정적.' : '안정적.'} ${this.applied ? '적용 완료.' : '추천값을 적용하세요.'}</div>`;
    } else if (this.state === 'running') {
      note = '<div class="note">측정 중. 끝나면 추천값 표시. <kbd>Esc</kbd>로 취소</div>';
    }
    $('#calib-stats').innerHTML = `
      <div class="cs"><span>현재 ${label}</span><b>${fmtMs(cur)}</b></div>
      <div class="cs"><span>탭</span><b>${this.taps.length} / ${need}</b></div>
      <div class="cs"><span>${this.step === 'audio' ? '평균 지연' : '판정선 대비 평균'}과 흔들림</span><b>${st ? `${fmtMs(st.mean)} <small style="font-size:14px;color:var(--muted)">±${Math.round(st.sd)}</small>` : '—'}</b></div>
      <div class="cs sugg"><span>추천 ${label}</span><b>${sug === null ? '—' : fmtMs(sug)}</b></div>
      ${note}`;
    $('#calib-start').innerHTML = `${this.state === 'idle' && !this.taps.length ? '시작' : '다시 측정'} <kbd>Space</kbd>`;
    $('#calib-apply').disabled = !(this.state === 'done' && st && st.n >= 8) || this.applied;
  },

  frame() {
    this.raf = 0;
    if (!$('#calib').classList.contains('active')) return;
    const cv = $('#calib-canvas'), dpr = Math.min(2, devicePixelRatio || 1);
    const W = cv.clientWidth, H = cv.clientHeight;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);

    let now = null;
    if (this.state !== 'idle' && AudioSys.ctx) { Clock.sync(); now = Clock.at(performance.now()); }
    if (this.state === 'running' && now > this.t0 + (this.total - 1) * this.iv + 0.6) {
      this.state = 'done';
      this.renderStats();
    }
    const beat = now === null ? null : (now - this.t0) / this.iv;
    const flash = clamp(1 - (performance.now() - this.flashT) / 250, 0, 1);
    const cx = W / 2;

    g.textAlign = 'center';
    g.textBaseline = 'middle';
    if (this.step === 'audio') {
      // metronome face: deliberately does NOT pulse on the beat (listen, don't watch)
      const r = 78;
      g.lineWidth = 3;
      g.strokeStyle = 'rgba(255,255,255,0.12)';
      g.beginPath(); g.arc(cx, 140, r, 0, Math.PI * 2); g.stroke();
      if (flash > 0) {
        g.strokeStyle = `rgba(255,255,255,${flash})`;
        g.lineWidth = 3 + flash * 4;
        g.beginPath(); g.arc(cx, 140, r + (1 - flash) * 40, 0, Math.PI * 2); g.stroke();
      }
      this.centerText(g, cx, 140, beat);
    } else {
      this.drawLane(g, cx, now, flash);
    }
    this.drawAxis(g, W, H);
    this.raf = requestAnimationFrame(() => this.frame());
  },

  centerText(g, x, y, beat) {
    g.fillStyle = '#fff';
    if (this.state === 'idle') {
      g.font = `700 30px ${FF}`; g.fillText(TOUCH ? '탭' : 'Space', x, y - 10);
      g.font = `600 14px ${FF}`; g.fillStyle = 'rgba(255,255,255,0.6)'; g.fillText('눌러서 시작', x, y + 22);
    } else if (this.state === 'running') {
      if (beat < this.COUNTIN) {
        g.font = `700 54px ${FF}`;
        g.fillText(beat < 0 ? '…' : String(this.COUNTIN - Math.floor(beat)), x, y - 6);
        g.font = `600 13px ${FF}`; g.fillStyle = 'rgba(255,255,255,0.6)';
        g.fillText('준비 박자', x, y + 32);
      } else {
        g.font = `700 50px ${FF}`;
        g.fillText(String(this.taps.length), x, y - 8);
        g.font = `700 13px ${FF}`; g.fillStyle = 'rgba(255,255,255,0.5)';
        g.fillText(`/ ${this.MEASURE[this.step]}번`, x, y + 30);
      }
    } else {
      const sug = this.suggestion();
      g.font = `700 44px ${FF}`; g.fillStyle = '#ffffff';
      g.fillText(sug === null ? '—' : fmtMs(sug), x, y - 8);
      g.font = `600 13px ${FF}`; g.fillStyle = 'rgba(255,255,255,0.6)';
      g.fillText('추천값', x, y + 30);
    }
  },

  drawLane(g, cx, now, flash) {
    const lw = 120, top = 16, jy = 236, x0 = cx - lw / 2;
    g.fillStyle = 'rgba(0,0,0,0.3)'; g.fillRect(x0, top, lw, jy - top + 30);
    g.fillStyle = 'rgba(255,255,255,0.25)'; g.fillRect(x0 - 1, top, 1, jy - top + 30); g.fillRect(x0 + lw, top, 1, jy - top + 30);
    if (flash > 0) {
      const lg = g.createLinearGradient(0, jy, 0, jy - 160);
      lg.addColorStop(0, `rgba(255,255,255,${0.35 * flash})`); lg.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = lg; g.fillRect(x0, jy - 160, lw, 160);
    }
    if (this.state === 'running' && now !== null) {
      const vt = now - this.t0 - this.voff0 / 1000;   // drawn with the current 화면 싱크
      const pps = clamp(S.speed * 70, 160, 600);
      for (let k = 0; k < this.total; k++) {
        const y = jy - (k * this.iv - vt) * pps;
        if (y < top - 20 || vt - k * this.iv > 0.12) continue;
        const c = k < this.COUNTIN ? SRC.b : SRC.k;
        const lg = g.createLinearGradient(0, y - 9, 0, y + 9);
        lg.addColorStop(0, c.hi); lg.addColorStop(0.5, c.mid); lg.addColorStop(1, c.lo);
        g.fillStyle = lg;
        g.fillRect(x0 + 6, y - 9, lw - 12, 18);
      }
    }
    g.fillStyle = '#ffffff'; g.fillRect(x0, jy - 1.5, lw, 3);
    const sx = cx + lw / 2 + 90;
    g.textAlign = 'center';
    if (this.state === 'running') {
      const beat = (now - this.t0 - this.voff0 / 1000) / this.iv;
      g.font = `700 34px ${FF}`; g.fillStyle = '#fff';
      g.fillText(beat < this.COUNTIN ? (beat < 0 ? '…' : String(this.COUNTIN - Math.floor(beat))) : String(this.taps.length), sx, 120);
      g.font = `600 12px ${FF}`; g.fillStyle = 'rgba(255,255,255,0.55)';
      g.fillText(beat < this.COUNTIN ? '준비 박자 (소리 있음)' : `/ ${this.MEASURE.visual}번 (소리 없음)`, sx, 150);
    } else if (this.state === 'done') {
      const sug = this.suggestion();
      g.font = `700 34px ${FF}`; g.fillStyle = '#ffffff';
      g.fillText(sug === null ? '—' : fmtMs(sug), sx, 120);
      g.font = `600 12px ${FF}`; g.fillStyle = 'rgba(255,255,255,0.55)'; g.fillText('추천 화면 싱크', sx, 150);
    } else {
      g.font = `700 22px ${FF}`; g.fillStyle = '#fff'; g.fillText(TOUCH ? '탭' : 'Space', sx, 120);
      g.font = `600 12px ${FF}`; g.fillStyle = 'rgba(255,255,255,0.55)'; g.fillText('눌러서 시작', sx, 150);
    }
  },

  drawAxis(g, W, H) {
    const st = this.stats();
    const span = Math.max(150, Math.ceil((Math.max(...this.taps.map((x) => Math.abs(x.dev)), Math.abs(S.offset), 0) + 30) / 50) * 50);
    const x0 = 70, x1 = W - 70, y = H - 58;
    const X = (ms) => x0 + (clamp(ms, -span, span) + span) / (2 * span) * (x1 - x0);
    g.textAlign = 'center'; g.textBaseline = 'alphabetic';
    g.fillStyle = 'rgba(255,255,255,0.07)';
    g.fillRect(X(-42), y - 34, X(42) - X(-42), 44);
    g.fillStyle = 'rgba(255,255,255,0.25)'; g.fillRect(x0, y, x1 - x0, 1);
    g.font = `600 11px ${FF}`;
    for (let ms = -span; ms <= span; ms += 50) {
      g.fillStyle = ms === 0 ? 'rgba(255,255,255,0.8)' : 'rgba(255,255,255,0.3)';
      g.fillRect(X(ms), y - (ms === 0 ? 34 : 5), 1, ms === 0 ? 39 : 10);
      g.fillStyle = 'rgba(255,255,255,0.45)';
      g.fillText(ms === 0 ? '0' : `${ms > 0 ? '+' : ''}${ms}`, X(ms), y + 20);
    }
    g.font = `600 12px ${FF}`;
    g.textAlign = 'left'; g.fillStyle = '#64d2ff'; g.fillText('빠르게 침', x0, y + 40);
    g.textAlign = 'right'; g.fillStyle = '#ff9f0a'; g.fillText('늦게 침', x1, y + 40);
    // target marker: in step ② taps should land where step ① put the judgement
    const target = S.offset;
    if (this.step === 'visual' || target !== 0) {
      g.strokeStyle = 'rgba(255,255,255,0.6)'; g.setLineDash([4, 4]);
      g.beginPath(); g.moveTo(X(target), y - 40); g.lineTo(X(target), y + 4); g.stroke(); g.setLineDash([]);
      g.textAlign = 'center'; g.fillStyle = 'rgba(255,255,255,0.8)'; g.font = `600 11px ${FF}`;
      g.fillText(this.step === 'audio' ? '현재 키 딜레이' : '목표(키 딜레이)', X(target), y - 44);
    }
    this.taps.forEach((tp, i) => {
      const a = 0.35 + 0.65 * ((i + 1) / this.taps.length);
      const ad = Math.abs(tp.dev - (st ? st.mean : 0));
      g.fillStyle = ad < 15 ? JUDGES[0].color : ad < 35 ? JUDGES[1].color : JUDGES[2].color;
      g.globalAlpha = a;
      g.fillRect(X(tp.dev) - 1.5, y - 8 - (i % 4) * 6, 3, 5);
    });
    g.globalAlpha = 1;
    if (st) {
      g.fillStyle = '#ffffff';
      g.fillRect(X(st.mean) - 1, y - 34, 3, 38);
      g.textAlign = 'center'; g.font = `700 12px ${FF}`;
      g.fillText(`평균 ${fmtMs(st.mean)}`, X(st.mean), y - 40 - (this.step === 'visual' || S.offset !== 0 ? 14 : 0));
    }
  },
};

$('#btn-calib').addEventListener('click', () => Calib.open('audio'));
$('#btn-open-calib').addEventListener('click', () => Calib.open('audio'));
$$('#calib-tabs button').forEach((b) => b.addEventListener('click', (e) => { e.currentTarget.blur(); Calib.setStep(b.dataset.step); }));
$('#calib-start').addEventListener('click', (e) => { e.currentTarget.blur(); Calib.start(); });
$('#calib-apply').addEventListener('click', (e) => { e.currentTarget.blur(); Calib.apply(); });
$('#calib-close').addEventListener('click', () => Calib.close());
addEventListener('keydown', (e) => { Calib.onKey(e); }, true);
$('#calib-canvas').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  if (Calib.state === 'running') Calib.tap(e.timeStamp);
  else if (Calib.state === 'idle') Calib.start();
});

const game = new Game();

/* the gear with the chosen skin, playing a short loop by itself in the settings: the real game's drawing
   on a game of its own (no song, no sound), sized to the settings panel */
const SkinPreview = {
  box: $('#skin-preview'),
  p: null, raf: 0, seen: false, last: 0, want: '', T: 4,
  // two bars at 120 BPM: stairs, chords, a long note, a trill; three copies so the lane is full when it loops
  chart(K) {
    const L = (i) => ((i % K) + K) % K, n = [], T = this.T, srcs = 'kshbgpov';
    const one = [[0.5, 0], [0.75, 1], [1, 2], [1.25, 3], [1.5, 0, 0, K - 1], [2, 1, 2.75], [2, K - 2], [2.25, K - 1], [2.5, K - 2],
      [2.75, K - 1], [3, Math.floor(K / 2) - 1, 0, Math.ceil(K / 2)], [3.25, K - 1], [3.5, 0], [3.625, 1], [3.75, 2], [3.875, 3]];
    for (let c = 0; c < 3; c++) {
      one.forEach(([t, l, e, l2], i) => {
        const k = srcs[i % srcs.length];
        n.push({ t: t + c * T, l: L(l), e: e ? e + c * T : null, k });
        if (l2 != null) n.push({ t: t + c * T, l: L(l2), e: null, k });
      });
    }
    n.sort((a, b) => a.t - b.t || a.l - b.l);
    const beats = Array.from({ length: 3 * T * 2 }, (_, i) => i * 0.5);
    return { notes: n, beats, bars: beats.filter((_, i) => i % 4 === 0), callouts: [], meta: { judgements: n.length },
      fx: { drums: [], bass: [], impacts: [], melody: [], leads: [] } };
  },
  async show() {
    const id = S.skin, K = S.keys || 4;
    this.want = id + '|' + K;
    let sk = null;
    if (id && !GEARS[id]) {
      try { sk = await Skins.forKeys(id, K); } catch { sk = null; }
    }
    if (this.want !== id + '|' + K) return;   // picked another one meanwhile
    const cv = this.box.querySelector('canvas');
    const p = Object.create(Game.prototype);
    Object.assign(p, { cv, g: cv.getContext('2d'), keyBox: this.box.querySelector('.gear-keys'), keyEls: [], keyOn: [],
      bg: document.createElement('canvas'), thumb: null, ptrLane: new Map(), ptrPos: new Map(), keys: K, sk, gearV: id === '@v2' ? 2 : 1,
      chart: this.chart(K), tint: DEFAULT_TINT, mvOn: false, yt: false, running: false, paused: false });
    p.drawHud = () => {}; p.drawSpectrum = () => {};
    p.build();
    p.auto = true;
    this.p = p;
    this.size();
    this.box.querySelector('small').textContent = `${K}K 미리보기${sk ? '' : id === '@v2' ? ' · 버전 2' : ''}`;
    this.go();
  },
  size() {
    const p = this.p;
    if (!p) return;
    const W = this.box.clientWidth || 360, H = Math.round(clamp(W * 0.56, 220, 340));
    this.box.style.height = H + 'px';
    p.resize(W, H);
    p.cv.style.width = W + 'px'; p.cv.style.height = H + 'px';
    const grip = this.box.querySelector('.line-grip');
    if (grip) grip.style.top = this.lineY() + 'px';
  },
  lineY() { return this.p.sk ? this.p.hitY : this.p.judgeY; },
  // the line in the preview can be taken hold of and dragged
  drag() {
    const grip = this.box.querySelector('.line-grip'), el = $('#set-line');
    if (!grip || !el) return;
    let off = null;
    grip.addEventListener('pointerdown', (e) => {
      if (!this.p) return;
      e.preventDefault(); grip.setPointerCapture(e.pointerId);
      off = this.lineY() - (e.clientY - this.box.getBoundingClientRect().top);
    });
    grip.addEventListener('pointermove', (e) => {
      if (off == null || !this.p) return;
      const y = e.clientY - this.box.getBoundingClientRect().top + off;
      el.value = clamp(Math.round((this.p.lineBase - y) / this.p.H * 100), LINE.min, LINE.max);
      el.dispatchEvent(new Event('input'));
    });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) grip.addEventListener(ev, () => { off = null; });
  },
  go() { if (!this.raf && this.seen && this.p) { this.last = performance.now(); this.raf = requestAnimationFrame((x) => this.frame(x)); } },
  frame(now) {
    this.raf = 0;
    const p = this.p;
    if (!p || !this.seen) return;
    const dt = Math.min(0.1, (now - this.last) / 1000), T = this.T;
    this.last = now;
    const t = T + ((now / 1000) % T);
    if (p.now > t || t - p.now > 0.3) {   // looped (the notes come back), or first shown / back on screen
      for (const n of p.notes) n.state = n.t < t ? 2 : 0;
      p.holding.fill(null);
    }
    p.now = p.view = t;
    for (let l = 0; l < p.keys; l++) {
      for (const n of p.lanes[l]) {
        if (n.t > t) break;
        if (n.state === 0) {
          p.beam[l] = 1;
          p.hitFx(l, n, JUDGES[0], false);
          if (n.end != null) { n.state = 1; p.holding[l] = n; } else n.state = 2;
        }
        if (n.state === 1 && t >= n.end) { n.state = 2; p.holding[l] = null; p.hitFx(l, n, JUDGES[0], true); }
      }
      if (!p.holding[l]) p.beam[l] = Math.max(0, p.beam[l] - dt * 7);
      p.laneFlash[l] = Math.max(0, p.laneFlash[l] - dt * 4);
    }
    p.pulse = Math.max(0, p.pulse - dt * 5);
    for (const q of p.particles) { q.life -= dt; q.x += q.vx * dt; q.y += q.vy * dt; q.vy += q.g * dt; q.vx *= 0.985; }
    p.particles = p.particles.filter((q) => q.life > 0);
    for (const r of p.rings) { r.life -= dt; r.r += r.vr * dt; }
    p.rings = p.rings.filter((r) => r.life > 0);
    for (const e of p.pillars) e.life -= dt;
    p.pillars = p.pillars.filter((e) => e.life > 0);
    for (const e of p.glows) e.life -= dt;
    p.glows = p.glows.filter((e) => e.life > 0);
    try { p.render(t); } catch (e) { console.warn('skin preview', e); return; }
    this.raf = requestAnimationFrame((x) => this.frame(x));
  },
};
SkinPreview.drag();
SkinPreview.box.addEventListener('skin', () => SkinPreview.show());
// draws only while it is on the screen
// (shown again: rebuilt, the key count or tap mode may have changed meanwhile)
new IntersectionObserver(([e]) => { SkinPreview.seen = e.isIntersecting; if (e.isIntersecting) SkinPreview.show(); })
  .observe(SkinPreview.box);
addEventListener('resize', () => SkinPreview.size());
['pointerdown', 'keydown'].forEach((ev) => addEventListener(ev, () => {
  if (MvFile.blocked && game.mvOn && game.bgv === MvFile && !game.paused) MvFile.play();
}, { capture: true, passive: true }));
$('#btn-retry').addEventListener('click', () => game.retry());
$('#btn-back').addEventListener('click', () => game.backToList());

/* ------------------------------------------------------------------ liquid glass edges
   Glass surfaces bend what is behind them like a slab of thick glass with a rounded bevel.
   Each element gets an SVG filter used as its backdrop-filter:
   - a displacement map (made per size and corner radius) from a ray sent straight down
     through a round bevel of glass (index 1.5): the picture is pulled inward and stretched
     across the bevel, the way content smears toward the rim of Apple's Liquid Glass
   - red, green and blue bend by slightly different amounts, which leaves the thin colour
     fringe real glass has at its edge
   - a light map puts a bright glint on the rim facing the light (top left) and a weaker
     bounce on the opposite side
   On the bevel the bent picture stays fairly sharp; the flat middle gets the frost.
   SVG backdrop filters only work in Chromium (Chrome, Edge, Android); other browsers
   keep the plain blur from style.css. */
const LiquidGlass = {
  // not the pause button: it sits over the playfield, which redraws every frame
  SEL: '.glass, button.primary, .btn-del, .imp-act button, .omap.on, .cover-edit, .seg button.on, .diff.on, .var.on',
  BIG: 150000,   // px²: sheets this large skip the colour fringe (three bends instead of one, for a fringe too thin to see)
  on: false, defs: null, made: new Map(), mapCache: new Map(), raf: 0, rt: 0, lut: null,
  ok: false, ready: false,
  init() {
    const ua = navigator.userAgentData;
    this.ok = !!(ua && ua.brands && ua.brands.some((b) => /Chromium/.test(b.brand)))
      && !matchMedia('(prefers-reduced-transparency: reduce)').matches;
    this.set(S.glass !== 0);
  },
  // the see-through UI setting (S.glass): off turns every panel solid and drops the blur
  set(see) {
    document.documentElement.classList.toggle('solid', !see);
    this.on = see && this.ok && !Perf.lite;
    document.documentElement.classList.toggle('lg', this.on);
    if (!this.on) {
      for (const el of document.querySelectorAll('[data-lg]')) { el.style.backdropFilter = ''; delete el.dataset.lg; el.lgSig = ''; }
      return;
    }
    if (this.ready) { this.queue(); return; }
    this.ready = true;
    this.defs = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.defs.setAttribute('width', '0'); this.defs.setAttribute('height', '0');
    this.defs.setAttribute('aria-hidden', 'true');
    this.defs.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
    document.body.appendChild(this.defs);
    new MutationObserver((ms) => { if (ms.some((m) => this.counts(m.target))) this.queue(); })
      .observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    addEventListener('resize', () => { clearTimeout(this.rt); this.rt = setTimeout(() => this.queue(), 120); });
    if (document.fonts) document.fonts.ready.then(() => this.queue());
    this.queue();
  },
  // Changes that can't touch any glass don't start a scan: the filters themselves, the lane keys
  // lighting up under the fingers, and anything on the playfield while a song is playing
  // (a scan reads sizes and styles, which costs a layout in the middle of a frame).
  counts(t) {
    if (!t || t === this.defs || this.defs.contains(t)) return false;
    if (!t.closest || t.closest('.gear-keys')) return false;
    if (typeof game !== 'undefined' && game.running && !game.paused && !game.finished
      && t.closest('#game') && !t.closest('#pause-overlay')) return false;
    return true;
  },
  queue() { if (this.on && !this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.scan(); }); },
  scan() {
    const t0 = performance.now();
    let later = false;
    const els = new Set(document.querySelectorAll(this.SEL));
    for (const el of document.querySelectorAll('[data-lg]')) {
      if (!els.has(el)) { el.style.backdropFilter = ''; delete el.dataset.lg; el.lgSig = ''; }
    }
    for (const el of els) {
      const w = el.offsetWidth, h = el.offsetHeight;
      if (w < 12 || h < 12) continue;
      // same size and classes as last time: same filter, no need to read its style again
      const sig = `${w}x${h} ${el.className}`;
      if (el.lgSig === sig && el.dataset.lg) continue;
      el.lgSig = sig;
      const cs = getComputedStyle(el);
      const num = (k, d) => { const v = parseFloat(cs.getPropertyValue(k)); return Number.isFinite(v) ? v : d; };
      const r = Math.min(parseFloat(cs.borderTopLeftRadius) || 0, w / 2, h / 2);
      const band = Math.round(Math.min(num('--lg-rim', 16), Math.min(w, h) / 2));
      const blur = num('--lg-blur', 4);
      const p = [w, h, Math.round(r), blur, num('--lg-soft', Math.max(0.6, blur / 6)), band,
        num('--lg-bend', 0.7), w * h > this.BIG ? 0 : num('--lg-disp', 0), num('--lg-spec', 0.6), num('--lg-sat', 1.6)];
      const key = p.map((v) => Math.round(v * 100) / 100).join('_').replace(/\./g, 'p');
      if (el.dataset.lg === key) continue;
      // a new shape costs a few ms (its maps are drawn and encoded): past 4 ms in this frame the
      // rest wait for the next one, keeping the plain blur meanwhile, so the page never stalls
      if (!this.made.has(key)) {
        if (performance.now() - t0 > 4) { el.lgSig = ''; later = true; continue; }
        this.made.set(key, this.filter(key, ...p));
      }
      el.dataset.lg = key;
      el.style.backdropFilter = `url(#lg${key})`;
    }
    if (later) this.queue();
    if (this.made.size > 48) {   // drop filters for sizes no element has any more
      const used = new Set([...document.querySelectorAll('[data-lg]')].map((e) => e.dataset.lg));
      for (const [k, node] of this.made) if (!used.has(k)) { node.remove(); this.made.delete(k); }
    }
    if (this.mapCache.size > 64) this.mapCache.clear();
  },
  filter(key, w, h, r, blur, soft, band, bend, disp, spec, sat) {
    const m = this.maps(w, h, r, band, spec);
    const scale = 2 * band * bend;   // the map spans -1..1, so a pixel moves at most scale/2
    const dm = (src, k, res) => `<feDisplacementMap in="${src}" in2="map" scale="${(scale * k).toFixed(2)}" xChannelSelector="R" yChannelSelector="G" result="${res}"/>`;
    const only = ['1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 0 1', '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 0 1', '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 0 1'];
    // Blue bends a touch more than red, as in real glass. The channels are split on an opaque
    // copy (screen-adding see-through layers would thicken them), then given back the alpha.
    const bent = disp > 0 ? `
      <feColorMatrix in="soft" type="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 0 1" result="solid"/>
      ${dm('solid', 1 - disp, 'dr')}<feColorMatrix in="dr" type="matrix" values="${only[0]}" result="cr"/>
      ${dm('solid', 1, 'dg')}<feColorMatrix in="dg" type="matrix" values="${only[1]}" result="cg"/>
      ${dm('solid', 1 + disp, 'db')}<feColorMatrix in="db" type="matrix" values="${only[2]}" result="cb"/>
      <feBlend in="cr" in2="cg" mode="screen" result="crg"/>
      <feBlend in="crg" in2="cb" mode="screen" result="rgb"/>
      <feComposite in="rgb" in2="soft" operator="in" result="bent"/>` : dm('soft', 1, 'bent');
    const light = m.spec ? `
      <feImage href="${m.spec}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="spec"/>
      <feComposite in="spec" in2="glass" operator="over"/>` : '';
    this.defs.insertAdjacentHTML('beforeend', `<filter id="lg${key}" x="0" y="0" width="${w}" height="${h}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
      <feGaussianBlur in="SourceGraphic" stdDeviation="${blur}" edgeMode="duplicate" result="frost"/>
      <feGaussianBlur in="SourceGraphic" stdDeviation="${soft}" edgeMode="duplicate" result="soft"/>
      <feImage href="${m.map}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="map"/>${bent}
      <feColorMatrix in="map" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0" result="rim"/>
      <feComposite in="bent" in2="rim" operator="in" result="edge"/>
      <feComposite in="frost" in2="rim" operator="out" result="flat"/>
      <feComposite in="edge" in2="flat" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="mix"/>
      <feColorMatrix in="mix" type="saturate" values="${sat}" result="glass"/>${light}
    </filter>`);
    return this.defs.lastElementChild;
  },
  // How far a ray going straight down is bent by a round glass bevel (index 1.5), from the
  // outer edge (x = 0) to where the top goes flat (x = 1). 1 = the strongest bend.
  lens() {
    if (this.lut) return this.lut;
    const N = 256, out = new Float32Array(N + 1), top = (x) => Math.sqrt(1 - (1 - x) ** 2);
    let mx = 0;
    for (let i = 0; i <= N; i++) {
      const x = Math.min(Math.max(i / N, 0.003), 1);
      const ti = Math.atan((1 - x) / top(x)), tt = Math.asin(Math.sin(ti) / 1.5);
      out[i] = Math.tan(ti - tt) * (top(x) + 0.3);   // + 0.3: the glass floats a little above the page
      mx = Math.max(mx, out[i]);
    }
    for (let i = 0; i <= N; i++) out[i] /= mx;
    return (this.lut = out);
  },
  // map: R,G = where to sample (128 = here), B = how much of the bent picture shows.
  // spec: white with the rim light in alpha.
  // Made once per shape (size, corner, bevel, light): filters that differ only in frost or
  // colour share it. Only the bevel ring is worked out pixel by pixel; the flat middle of the
  // map is one fill, so a big panel costs about what its outline does.
  maps(w, h, r, band, spec) {
    const ck = `${w}_${h}_${r}_${band}_${spec}`;
    let got = this.mapCache.get(ck);
    if (!got) { got = this.drawMaps(w, h, r, band, spec); this.mapCache.set(ck, got); }
    return got;
  },
  drawMaps(w, h, r, band, spec) {
    const lut = this.lens(), hx = w / 2, hy = h / 2, ix = hx - r, iy = hy - r;
    const sdf = (x, y) => {   // signed distance to the rounded rectangle, negative inside
      const qx = Math.abs(x - hx) - ix, qy = Math.abs(y - hy) - iy, ox = Math.max(qx, 0), oy = Math.max(qy, 0);
      return Math.sqrt(ox * ox + oy * oy) + Math.min(Math.max(qx, qy), 0) - r;
    };
    const canvas = () => {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d'); return { c, g, img: g.createImageData(w, h) };
    };
    const M = canvas(), md = M.img.data, S = spec > 0 ? canvas() : null, sd = S && S.img.data;
    const lx = -0.6, ly = -0.8;   // light from above and a little to the left
    new Uint32Array(md.buffer).fill(0xff008080);   // R 128, G 128 (no shift), B 0 (frost), opaque: the flat middle
    // rows within the corners or the bevel are worked out whole; in the rows between, the
    // edge is straight, so only the bevel's width at each side
    const edge = Math.min(Math.ceil(Math.max(band, r)) + 1, Math.ceil(hy)), side = Math.min(band + 1, Math.ceil(hx));
    for (let y = 0; y < h; y++) {
      const whole = y < edge || y >= h - edge;
      for (let x = 0; x < w; x++) {
        if (!whole && x === side && w - side > side) x = w - side;
        const i = (y * w + x) * 4, px = x + 0.5, py = y + 0.5;
        // distance in from the rounded rectangle's edge, and the edge's outward normal there
        const sx = px < hx ? -1 : 1, sy = py < hy ? -1 : 1;
        const qx = (px - hx) * sx - ix, qy = (py - hy) * sy - iy;
        let nx, ny, dist;
        if (qx > 0 && qy > 0) { const l = Math.sqrt(qx * qx + qy * qy); dist = r - l; nx = sx * qx / l; ny = sy * qy / l; }
        else if (Math.abs(qx - qy) < 1 && qx < 1 && qy < 1) {   // where the two sides meet: the normal is a blend, measured
          dist = -sdf(px, py);
          const gx = sdf(px + 0.5, py) - sdf(px - 0.5, py), gy = sdf(px, py + 0.5) - sdf(px, py - 0.5), gl = Math.sqrt(gx * gx + gy * gy) || 1;
          nx = gx / gl; ny = gy / gl;
        } else if (qx > qy) { dist = r - qx; nx = sx; ny = 0; }
        else { dist = r - qy; nx = 0; ny = sy; }
        let dx = 0, dy = 0, m = 0;
        if (dist < band) {
          const t = clamp(dist / band, 0, 1), f = lut[Math.round(t * 256)];
          dx = -nx * f; dy = -ny * f;
          const s = clamp((t - 0.68) / 0.32, 0, 1);
          m = 1 - s * s * (3 - 2 * s);
          if (sd) {
            const d0 = Math.max(dist, 0), facing = nx * lx + ny * ly;
            const fall = Math.exp(-d0 / 1.4) + 0.22 * Math.exp(-d0 / (band * 0.3));
            const v = (Math.max(0, facing) ** 2 + 0.45 * Math.max(0, -facing) ** 2) * fall * spec;
            sd[i] = sd[i + 1] = sd[i + 2] = 255; sd[i + 3] = Math.min(1, v) * 255;
          }
        }
        md[i] = 128 + dx * 127; md[i + 1] = 128 + dy * 127; md[i + 2] = m * 255; md[i + 3] = 255;
      }
    }
    M.g.putImageData(M.img, 0, 0);
    if (S) S.g.putImageData(S.img, 0, 0);
    return { map: M.c.toDataURL(), spec: S ? S.c.toDataURL() : '' };
  },
};

/* ------------------------------------------------------------------ start screen
   The title over the six stems a song is split into (each line in its notes' colour), then: 시작, or
   signing in on a server computer. Its tap also lets the page play sound. */
/* The title's halo, drawn once per colour instead of by the #neon-title filter on every frame (see
   .start-glow in style.css). Same recipe as the filter: the letters in the colour at .34, blurred by
   32, 15 and 5 px, laid on each other, inside the filter's own region (30% of the width to each
   side, 60% of the height above and below). Drawn at half the resolution: it is all blur. Each
   letter goes where the page put it, stretched to its width, so the halo sits on the letters even
   where a canvas can't stretch the font. Until it's drawn (the font still loading) the filter stays. */
const Neon = {
  COLORS: ['#ff6961', '#ff9f0a', '#30d158', '#64d2ff', '#7d7aff'],
  BLURS: [32, 15, 5], Q: 0.5,
  baked: false, size: '', busy: false, waiting: false, rt: 0,
  async bake() {
    const h1 = $('.start-mark'), logo = $('.start-logo');
    if (this.busy || !h1 || !logo || !$('#start').offsetWidth) return;
    const box = h1.getBoundingClientRect(), size = `${Math.round(box.width)}x${Math.round(box.height)}`;
    if (this.baked && size === this.size) return;
    const fam = '"Anybody Variable"';
    if (!document.fonts || !document.fonts.check(`900 40px ${fam}`)) {   // not in yet: once it is
      if (document.fonts && !this.waiting) {
        this.waiting = true;
        document.fonts.addEventListener('loadingdone', () => { this.waiting = false; this.bake(); }, { once: true });
      }
      return;
    }
    this.busy = true;
    try {
      await document.fonts.load(`900 40px ${fam}`);
      this.draw(h1, logo, h1.getBoundingClientRect());
      this.size = size;
    } catch { /* the filter stays */ }
    this.busy = false;
  },
  draw(h1, logo, box) {
    const cs = getComputedStyle(h1), px = parseFloat(cs.fontSize), ls = parseFloat(cs.letterSpacing) || 0;
    const padX = 0.3 * box.width, padY = 0.6 * box.height, Q = this.Q;
    const W = Math.ceil((box.width + 2 * padX) * Q), H = Math.ceil((box.height + 2 * padY) * Q);
    if (!W || !H || W * H > 4e6) return;
    // the letters, white, where the page put them
    const mask = document.createElement('canvas'); mask.width = W; mask.height = H;
    const m = mask.getContext('2d');
    m.font = `900 ${px}px ${cs.fontFamily}`;
    if ('fontStretch' in m) m.fontStretch = 'ultra-expanded';
    m.fillStyle = '#fff';
    const text = h1.firstChild, range = document.createRange();
    if (!text || text.nodeType !== 3) return;
    for (let i = 0; i < text.length; i++) {
      const ch = text.data[i];
      if (ch === ' ') continue;
      range.setStart(text, i); range.setEnd(text, i + 1);
      const r = range.getBoundingClientRect(), tm = m.measureText(ch);
      const asc = tm.fontBoundingBoxAscent || r.height * 0.8, sx = tm.width ? (r.width - ls) / tm.width : 1;
      m.setTransform(Q * sx, 0, 0, Q, (r.left - box.left + padX) * Q, (r.top - box.top + padY + asc) * Q);
      m.fillText(ch, 0, 0);
    }
    // per colour: three blurred copies (a canvas shadow is a Gaussian blur of half its size),
    // cast from a copy drawn off to the left so only the shadow lands
    const off = W + 64, wrap = document.createElement('div');
    wrap.className = 'start-glow';
    wrap.setAttribute('aria-hidden', 'true');
    wrap.style.cssText = `left:${-padX}px;top:${-padY}px;width:${box.width + 2 * padX}px;height:${box.height + 2 * padY}px`;
    this.COLORS.forEach((hex, i) => {
      const c = document.createElement('canvas'); c.width = W; c.height = H;
      c.style.setProperty('--i', i);
      const g = c.getContext('2d'), n = parseInt(hex.slice(1), 16);
      g.shadowColor = `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},.34)`;
      g.shadowOffsetX = off;
      for (const s of this.BLURS) { g.shadowBlur = 2 * s * Q; g.drawImage(mask, -off, 0); }
      wrap.appendChild(c);
    });
    logo.querySelector('.start-glow')?.remove();
    logo.prepend(wrap);
    logo.classList.add('baked');
    this.baked = true;
    $('#fx-defs').pauseAnimations?.();
  },
};
addEventListener('resize', () => {
  clearTimeout(Neon.rt);
  Neon.rt = setTimeout(() => { if (Start.shown) Neon.bake(); }, 200);
});

const Start = {
  raf: 0, t0: 0,
  STEMS: [['v', 'Vocals'], ['g', 'Guitar'], ['p', 'Piano'], ['o', 'Synth'], ['b', 'Bass'], ['k', 'Drums']],
  get shown() { return !$('#start').classList.contains('gone'); },
  set(state, who) {
    const el = $('#start');
    el.dataset.state = state;
    el.classList.remove('gone');
    document.documentElement.classList.add('start-up');
    $('#start-who').innerHTML = who ? `<b>${esc(who)}</b> 계정으로 시작합니다. <a href="#" id="start-switch">다른 계정으로 로그인</a>` : '';
    Dare.card(state);
    if (state === 'login') setTimeout(() => (Auth.name ? $('#login-pw') : $('#login-name')).focus(), 50);
    if (state === 'go') setTimeout(() => $('#start-go').focus(), 50);
    this.run();
  },
  hide() {
    document.documentElement.classList.remove('start-up');   // the page under it, seen as it fades
    $('#start').classList.add('gone');
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    $('#fx-defs').pauseAnimations?.();   // the title's colour drift
  },
  go() {
    AudioSys.unlock(); Full.auto(); this.hide();
    if (sessionStorage.getItem('stemrush.sync')) { sessionStorage.removeItem('stemrush.sync'); Calib.open('audio'); }   // a new player: sync first
    else Dare.run();
  },
  run() {
    if (this.raf) return;
    if (!this.t0) this.t0 = performance.now();
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const defs = $('#fx-defs');
    if (still || Neon.baked) { defs.pauseAnimations?.(); defs.setCurrentTime?.(0); } else defs.unpauseAnimations?.();
    Neon.bake();
    const step = (now) => {
      this.draw((now - this.t0) / 1000, still);
      this.raf = still || !this.shown ? 0 : requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  },
  // one line per stem, drawn in once from the left, then drifting slowly; each moves the way its part does
  draw(t, still) {
    const cv = $('#start-stems'), dpr = Math.min(2, devicePixelRatio || 1);
    const W = cv.clientWidth, H = cv.clientHeight;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const n = this.STEMS.length, top = H * 0.12, gap = (H * 0.8) / (n - 1);
    const reveal = still ? 1 : clamp((t - 0.15) / 1.4, 0, 1), ph = still ? 0 : t * 0.9;
    const xEnd = W * (1 - Math.pow(1 - reveal, 3));
    g.font = `500 10px ${FF}`;
    g.textAlign = 'right';
    this.STEMS.forEach(([k, name], i) => {
      const y0 = top + gap * i, col = SRC[k].mid, a = Math.min(gap * 0.34, 34);
      g.beginPath();
      for (let x = 0; x <= xEnd; x += 3) {
        const u = x / W;
        let y;
        if (k === 'k') {   // drums: a hit every beat, ringing out
          const b = (u * 16 + ph * 0.5) % 1;
          y = -Math.exp(-b * 9) * Math.sin(b * 70) * a;
        } else if (k === 'b') {   // bass: slow and deep
          y = Math.sin(u * 9 + ph * 0.6) * a * 0.8;
        } else if (k === 'p') {   // piano: struck notes fading
          const b = (u * 7 + ph * 0.2) % 1;
          y = Math.exp(-b * 4) * Math.sin(u * 90) * a * 0.7;
        } else {   // voice, guitar, synth: phrases that swell and rest
          const f = { v: 34, g: 58, o: 22 }[k], env = Math.max(0, Math.sin(u * { v: 5, g: 8, o: 3.5 }[k] + ph * 0.3 + i));
          y = Math.sin(u * f + ph * (k === 'o' ? 0.4 : 1.1)) * env * a;
        }
        if (x === 0) g.moveTo(x, y0 + y); else g.lineTo(x, y0 + y);
      }
      g.strokeStyle = col;
      g.globalAlpha = 0.5;
      g.lineWidth = 1.6;
      g.stroke();
      g.globalAlpha = 0.55 * reveal;
      g.fillStyle = col;
      g.fillText(name, W - 16, y0 - a - 4);
    });
    g.globalAlpha = 1;
  },
};
$('#start-go').addEventListener('click', () => Start.go());
document.addEventListener('click', (e) => {
  if (e.target.id !== 'start-switch') return;
  e.preventDefault();
  Auth.set('', Auth.name);   // keeps the name typed in; the next request asks again
  Auth.ask().then(() => loadLibrary());
});
addEventListener('keydown', (e) => {
  if (Start.shown && $('#start').dataset.state === 'go' && (e.key === 'Enter' || e.key === ' ') && e.target.tagName !== 'BUTTON') {
    e.preventDefault(); Start.go();
  }
});

/* The computer that makes the songs was off or unreachable when the page opened, or went away later:
   keep looking for it, and when it answers, load everything again without a refresh. */
const Reconnect = {
  timer: 0, busy: false, misses: 0,
  arm() {
    clearInterval(this.timer);
    if (!ON_WEB) return;
    this.timer = setInterval(() => this.tick(), 15000);
  },
  async tick() {
    if (this.busy || document.hidden) return;
    this.busy = true;
    try {
      if (PC_OK) {   // connected: notice when it stops answering
        const ok = await fetch(API + '/api/version', { signal: timeout(8000) }).then((r) => r.ok, () => false);
        this.misses = ok ? 0 : this.misses + 1;
        if (this.misses >= 2 && $('#home').classList.contains('active')) {
          PC_OK = false;
          const b = $('#engine-badge');
          b.textContent = ON_SERVER ? '서버 연결 안 됨' : '내 PC 연결 안 됨';
          b.className = 'badge warn';
        }
        return;
      }
      pcProblem = '';
      if (!(await findPc().catch(() => false))) return;
      PC_OK = true; this.misses = 0;
      loadEngine();
      toast(ON_SERVER ? '서버에 다시 연결됨' : '내 PC에 다시 연결됨');
      if (ON_SERVER) { await Auth.ready(); Discord.load(); }   // may wait for the player to log in, like when the page opens
      if (Start.shown) Start.set('go', ON_SERVER ? Auth.name : '');
      if ($('#home').classList.contains('active')) loadLibrary();
    } finally { this.busy = false; }
  },
};
addEventListener('online', () => Reconnect.tick());
document.addEventListener('visibilitychange', () => { if (!document.hidden && !PC_OK) Reconnect.tick(); });

/* Listening mode: three taps on the wordmark with a song picked. The song plays whole on a turntable,
   no notes: the record turns while it plays and the arm moves in toward the label as the song goes on. */
const Listen = {
  song: null, audio: null, url: '', dragging: false,
  el: $('#listen'),
  async open(song) {
    if (!song) { toast('곡을 먼저 고르세요'); return; }
    if (!this.el.classList.contains('hidden')) return;
    Preview.stop(0.2);
    const el = this.el;
    this.song = song;
    el.setAttribute('aria-label', `감상 모드: ${songTitle(song)}`);   // no name on screen: for screen readers
    discImg($('.ls-sleeve', el), song);
    el.classList.remove('ui');
    discImg($('.ls-label', el), song);
    this.setArm(4, false);
    this.show(0, 0);
    el.classList.remove('hidden', 'playing', 'in', 'mv');
    el.classList.add('loading');
    const t0 = performance.now();
    this.mvWait = true;
    const mvP = this.mvLoad(song);   // the video comes alongside the sound
    $('.ls-now', el).textContent = '-:--';
    this.bar(0);
    this.lcd('LOADING...');
    requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('in')));
    $('.ls-arm', el).focus({ preventScroll: true });   // Space plays and pauses from the start (not the hidden close button)
    const a = this.audio || (this.audio = this.makeAudio());
    a.volume = S.music > 0 ? Math.min(1, S.music) : 0.8;
    let ab;
    try { ab = await AudioSys.fetchRaw(song.id); } catch (_) {
      if (this.song === song) { $('.ls-now', el).textContent = '-:--'; this.lcd('NO SIGNAL'); toast('음원을 받지 못했어요. 잠시 후 다시 해 보세요.'); el.classList.remove('loading'); this.showUi(8000); }
      return;
    }
    if (this.song !== song || el.classList.contains('hidden')) return;
    const type = ON_WEB && ON_SERVER ? (AUDIO_FMT === 'm4a' ? 'audio/mp4' : '') : 'audio/flac';
    this.url = URL.createObjectURL(new Blob([ab], type ? { type } : {}));
    a.src = this.url;
    el.classList.remove('loading');
    this.lcdText = [songArtist(song), songTitle(song)].filter(Boolean).join(' - ');
    this.lcd(this.lcdText);
    this.mediaInfo(song);
    // with a video: the cover is seen a moment, opens on the video, and then the song starts. One not
    // here within a few seconds opens the cover later, wherever the song is by then
    const hasMv = await withTimeout(mvP, 5000, '').catch(() => false);
    if (this.song !== song || el.classList.contains('hidden')) return;
    this.mvWait = false;
    if (hasMv && S.lpmv) {
      const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
      await new Promise((r) => setTimeout(r, Math.max(0, 900 - (performance.now() - t0))));   // the cover first
      if (this.song !== song || el.classList.contains('hidden')) return;
      this.mvSync(true);   // opens
      await new Promise((r) => setTimeout(r, still ? 300 : 950));
      if (this.song !== song || el.classList.contains('hidden')) return;
    }
    this.play();
  },
  /* The song's music video on the sleeve, when it has one (the light 360p copy, the one the game takes too):
     cut square by the sleeve, under an old-TV look (style.css). Muted; the sound is the clock and the video
     follows it. Not where the sleeve isn't shown (phones), nor with videos off in the settings. */
  mv: null,   // {v: the <video>, t: last scrub}
  mvWait: false,   // while open() holds the song for the cover to open
  // true once the video can show its first frame
  async mvLoad(song) {
    if (!S.mv || !ytIdOf(song) || getComputedStyle($('.ls-sleeve', this.el)).display === 'none') return false;
    const got = await api.get(`${API}/api/songs/${song.id}/mv`, 8000).catch(() => null);
    if (got?.state !== 'video' || this.song !== song) return false;
    const src = withAuth(`${API}/api/songs/${song.id}/mv.mp4?q=low${got.v ? `&v=${got.v}` : ''}`);
    const url = await MvFile.fetchWhole(src).catch(() => null);   // whole, as in the game (never streamed through the tunnel)
    if (!url || this.song !== song || this.mv) return false;
    const v = MvFile.make(src, url);
    v.addEventListener('ended', () => this.mvSync());
    $('.ls-mv', this.el).appendChild(v);
    this.mv = { v, t: 0 };
    const ok = await new Promise((res) => {
      if (v.readyState >= 2) { res(true); return; }
      v.addEventListener('loadeddata', () => res(true), { once: true });
      v.addEventListener('error', () => res(false), { once: true });
    });
    if (!ok || this.mv?.v !== v) return false;
    this.mvSync(true);   // (nothing while open() holds the song: it opens the cover itself)
    return true;
  },
  // same place as the sound, playing when it plays; set again only when it drifts off. Past the video's
  // end (a song longer than its video) the cover shows again
  mvSync(force) {
    const m = this.mv, a = this.audio;
    if (!m || !a || this.mvWait) return;
    const v = m.v, t = a.currentTime, dur = v.duration || 0, inside = dur > 0 && t < dur - 0.05, ready = v.readyState >= 2;
    this.el.classList.toggle('mv', inside && ready && !!S.lpmv);
    const btn = $('.ls-cover', this.el);
    btn.hidden = !(inside && ready);
    btn.setAttribute('aria-pressed', S.lpmv ? 'true' : 'false');
    if (!inside || !S.lpmv) { if (!v.paused) v.pause(); return; }   // shut: nothing to play under it
    if (force || Math.abs(v.currentTime - t) > 0.3) v.currentTime = t;
    if (a.paused) { if (!v.paused) v.pause(); } else if (v.paused) v.play().catch(() => null);
  },
  // the record turned by hand: the picture goes along with it (a few times a second)
  mvScrub(t) {
    const m = this.mv, now = performance.now();
    if (!m || now - m.t < 120) return;
    m.t = now;
    const v = m.v;
    if (!v.paused) v.pause();
    if (v.duration && t < v.duration) { if (v.fastSeek) v.fastSeek(t); else v.currentTime = t; }
  },
  // the cover tapped: shut over the video, or opened on it again (kept for the next songs too)
  mvToggle() {
    S.lpmv = S.lpmv ? 0 : 1;
    saveSettings();
    this.mvSync(true);
  },
  mvDrop() {
    const m = this.mv;
    this.mv = null;
    this.el.classList.remove('mv');
    $('.ls-cover', this.el).hidden = true;
    if (m) { m.v.pause(); m.v.removeAttribute('src'); m.v.load(); m.v.remove(); }   // the file stays with MvFile (one is kept)
  },
  makeAudio() {
    const a = new Audio();
    a.preload = 'auto';
    a.addEventListener('loadedmetadata', () => this.show(a.currentTime, a.duration));
    a.addEventListener('timeupdate', () => { if (!this.dragging) this.show(a.currentTime, a.duration); this.mvSync(); });
    a.addEventListener('play', () => { this.state(true); this.mvSync(true); });
    a.addEventListener('pause', () => { this.state(false); this.mvSync(); });
    a.addEventListener('seeked', () => this.mvSync(true));
    a.addEventListener('ended', () => { a.currentTime = 0; this.state(false); this.show(0, a.duration); });
    return a;
  },
  // the green display under the record: the text goes by at an even speed, a few dots at a time
  async lcd(text) {
    const run = $('.ls-lcd-run', this.el), spans = run.querySelectorAll('span');
    spans.forEach((s) => { s.textContent = text; });
    try { await document.fonts.load('12px Galmuri11', text); } catch (_) { /* the fallback font, then */ }
    const w = spans[0].offsetWidth;
    if (!w || spans[0].textContent !== text) return;
    run.style.setProperty('--lcd-dur', (w / 34).toFixed(2) + 's');
    run.style.setProperty('--lcd-steps', Math.max(1, Math.round(w / 3)));
    run.style.animation = 'none'; void run.offsetWidth; run.style.animation = '';   // from the start
  },
  // a phone may want one more tap: the display says where (there is no play button: the arm is it)
  lcdText: '', asked: false,
  play() { this.audio?.play().catch(() => { this.state(false); this.asked = true; this.lcd('톤암을 눌러 재생'); }); },
  // the segment bar on the display: its value and how much of it is lit
  bar(v) { const s = $('.ls-seek', this.el); s.value = v; s.style.setProperty('--p', (v / 10).toFixed(1) + '%'); },
  // the play bar and the close button: up on a tap, down again after a few quiet seconds
  uiT: 0,
  showUi(ms = 3000) {
    this.el.classList.add('ui');
    clearTimeout(this.uiT);
    this.uiT = setTimeout(() => { if (this.dragging) this.showUi(ms); else this.el.classList.remove('ui'); }, ms);
  },
  hideUi() { clearTimeout(this.uiT); this.el.classList.remove('ui'); },
  toggle() { const a = this.audio; if (!a || !a.src) return; if (a.paused) this.play(); else a.pause(); },
  state(on) {
    this.el.classList.toggle('playing', on);
    if (on && this.asked) { this.asked = false; this.lcd(this.lcdText); }
    const a = this.audio;
    if (this.el.classList.contains('drag')) { /* the hand has the arm */ }
    else if (on) this.setArm(25 + 25 * (a.duration ? a.currentTime / a.duration : 0), false);
    else this.setArm(4, false);
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = on ? 'playing' : 'paused';
  },
  // arm: outer groove (25deg) at the start, by the label (50deg) at the end; resting at 4deg
  setArm(deg, track) {
    this.el.classList.toggle('track', track);
    $('.ls-arm', this.el).style.setProperty('--arm', deg.toFixed(2) + 'deg');
  },
  show(t, d) {
    const el = this.el;
    $('.ls-now', el).textContent = fmtTime(t || 0);
    $('.ls-len', el).textContent = d ? fmtTime(d) : '0:00';
    if (!this.dragging) this.bar(d ? Math.round((t / d) * 1000) : 0);
    if (el.classList.contains('playing') && d) this.setArm(25 + 25 * (t / d), true);
  },
  mediaInfo(song) {
    if (!('mediaSession' in navigator)) return;
    try {
      const art = coverSrcs(song)[0];
      navigator.mediaSession.metadata = new MediaMetadata({ title: songTitle(song), artist: songArtist(song), album: 'STEMRUSH', artwork: art ? [{ src: art }] : [] });
      navigator.mediaSession.setActionHandler('play', () => this.play());
      navigator.mediaSession.setActionHandler('pause', () => this.audio?.pause());
    } catch (_) { /* older browsers */ }
  },
  close() {
    const el = this.el;
    if (el.classList.contains('hidden')) return;
    this.song = null;
    const a = this.audio;
    if (a) { a.pause(); a.removeAttribute('src'); a.load(); }
    this.mvDrop();
    this.mvWait = false;
    if (this.url) { URL.revokeObjectURL(this.url); this.url = ''; }
    if ('mediaSession' in navigator) { try { navigator.mediaSession.metadata = null; } catch (_) { /* empty */ } }
    el.classList.remove('in', 'playing');
    this.hideUi();
    setTimeout(() => { if (!this.song) el.classList.add('hidden'); }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 350);
    $('.wordmark')?.focus?.({ preventScroll: true });
  },
};
(() => {
  const el = Listen.el, seek = $('.ls-seek', el);
  $('.ls-close', el).addEventListener('click', () => Listen.close());
  $('.ls-cover', el).addEventListener('click', () => Listen.mvToggle());
  seek.addEventListener('input', () => {
    const a = Listen.audio;
    Listen.dragging = true;
    Listen.bar(+seek.value);
    if (a && a.duration) $('.ls-now', el).textContent = fmtTime((seek.value / 1000) * a.duration);
  });
  seek.addEventListener('change', () => {
    const a = Listen.audio;
    Listen.dragging = false;
    if (a && a.duration) { a.currentTime = (seek.value / 1000) * a.duration; Listen.show(a.currentTime, a.duration); }
    Listen.showUi();
  });
  // a tap anywhere brings the bar up, another tap (not on the bar or the arm) puts it away
  // the record: turned by hand it moves through the song, one turn = 10 seconds, clockwise forward.
  // A tap on it (no turn) is a tap on the screen. The sound waits while the hand has it.
  const platter = $('.ls-platter', el), turnEl = $('.ls-turn', el);
  const SEC_PER_TURN = 10;
  let turned = 0, spin = null;
  const angleOn = (e) => {
    const r = platter.getBoundingClientRect();
    return Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2)) * 180 / Math.PI;
  };
  platter.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    e.preventDefault();
    platter.setPointerCapture(e.pointerId);
    const a = Listen.audio;
    spin = { x: e.clientX, y: e.clientY, last: angleOn(e), moved: false, was: !!(a && a.src && !a.paused), t: a ? a.currentTime : 0 };
  });
  platter.addEventListener('pointermove', (e) => {
    if (!spin) return;
    const a = Listen.audio;
    if (!spin.moved) {
      if (Math.hypot(e.clientX - spin.x, e.clientY - spin.y) < 6 || !a?.src || !a.duration) return;
      spin.moved = true; spin.t = a.currentTime;   // the turn counts from where the finger came down
      el.classList.add('drag', 'spin');
      Listen.dragging = true;
      a.pause();
    }
    const ang = angleOn(e);
    let d = ang - spin.last;
    if (d > 180) d -= 360; else if (d < -180) d += 360;   // across the ±180 line
    spin.last = ang;
    turned += d;
    turnEl.style.setProperty('--turn', turned.toFixed(1) + 'deg');
    spin.t = clamp(spin.t + (d / 360) * SEC_PER_TURN, 0, a.duration - 0.05);
    $('.ls-now', el).textContent = fmtTime(spin.t);
    Listen.bar(Math.round((spin.t / a.duration) * 1000));
    Listen.setArm(25 + 25 * (spin.t / a.duration), false);
    Listen.mvScrub(spin.t);
  });
  const letGo = () => {
    if (!spin) return;
    const s = spin; spin = null;
    if (!s.moved) { if (el.classList.contains('ui')) Listen.hideUi(); else Listen.showUi(); return; }
    const a = Listen.audio;
    el.classList.remove('drag', 'spin');
    Listen.dragging = false;
    a.currentTime = s.t;
    if (s.was) Listen.play();
    else { Listen.state(false); Listen.show(a.currentTime, a.duration); }
  };
  platter.addEventListener('pointerup', letGo);
  platter.addEventListener('pointercancel', letGo);
  el.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.ls-arm, .ls-platter, .ls-cover')) return;
    if (e.target.closest('.ls-lcd-bar, .ls-close')) { Listen.showUi(); return; }
    if (el.classList.contains('ui')) Listen.hideUi(); else Listen.showUi();
  });
  // the tonearm: a tap plays or pauses; dragged onto the record it plays from that groove, off it, it stops
  const arm = $('.ls-arm', el);
  let drag = null;
  const angleAt = (e) => {
    const r = $('.ls-pivot', el).getBoundingClientRect();
    const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
    return clamp(Math.atan2(-dx, dy) * 180 / Math.PI, 0, 52);
  };
  arm.addEventListener('pointerdown', (e) => {
    if (e.button > 0 || !Listen.audio?.src) return;
    e.preventDefault();
    arm.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, moved: false, was: !Listen.audio.paused };
  });
  arm.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
    if (!drag.moved) { drag.moved = true; el.classList.add('drag'); Listen.dragging = true; Listen.audio.pause(); }
    const deg = angleAt(e), a = Listen.audio;
    Listen.setArm(deg, false);
    el.classList.add('drag');
    if (deg >= 22 && a.duration) $('.ls-now', el).textContent = fmtTime(clamp((deg - 25) / 25, 0, 1) * a.duration);
  });
  const drop = (e) => {
    if (!drag) return;
    const d = drag; drag = null;
    el.classList.remove('drag');
    Listen.dragging = false;
    if (!d.moved) { Listen.toggle(); return; }
    const deg = angleAt(e), a = Listen.audio;
    if (deg >= 22 && a.duration) {   // on the record: from that groove
      a.currentTime = clamp((deg - 25) / 25, 0, 0.995) * a.duration;
      Listen.play();
    } else { Listen.state(false); Listen.show(a.currentTime, a.duration); }
  };
  arm.addEventListener('pointerup', drop);
  arm.addEventListener('pointercancel', (e) => { if (drag) { drag.moved = true; drop(e); } });
  arm.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); Listen.toggle(); } });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); Listen.close(); return; }
    Listen.showUi(5000);   // moving around with the keyboard: the close button has to be there
    if (e.key === ' ' && e.target !== seek && e.target.tagName !== 'BUTTON') { e.preventDefault(); Listen.toggle(); }   // the arm too
  });
  // three taps on the wordmark, each within half a second of the last
  let taps = 0, last = 0;
  $('.wordmark').addEventListener('click', () => {
    const now = performance.now();
    taps = now - last < 500 ? taps + 1 : 1;
    last = now;
    if (taps < 3) return;
    taps = 0;
    if ($('#home').classList.contains('active')) { AudioSys.unlock(); Listen.open(selected); }
  });
})();

/* ------------------------------------------------------------------ challenge links, Discord */
const Dare = {
  want: DARE, lib: null, named: false,
  // the song on the start screen, over the button (or over the sign-in box)
  card(state) {
    const el = $('#start-dare');
    if (!el || !this.want) return;
    const { id, keys, diff, piano } = this.want;
    el.classList.remove('hidden');
    $('#start-go').textContent = '이 곡 도전하기';
    if (state === 'login') $('#login-note').textContent = '로그인하면 바로 도전합니다. 처음이면 위의 새로 가입을 누르세요.';
    if (this.named) return;
    this.named = true;
    $('img', el).src = `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
    $('span', el).textContent = piano ? '건반 모드' : `${keys}K ${DIFF_NAMES[diff]}`;
    fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}`, { referrerPolicy: 'no-referrer' })
      .then((r) => r.json()).then((j) => { $('b', el).textContent = songTitle({ title: String(j.title || '') }) || '도전할 곡'; }, () => { /* the picture says it */ });
  },
  find() { return songs.find((s) => s.id === this.want.id || ytIdOf(s) === this.want.id); },
  // once, when the start screen is gone, the library is here and the song list is showing
  async run() {
    if (!this.want || !this.lib || this.busy || Start.shown || !$('#home').classList.contains('active')) return;
    this.busy = true;
    const { id, keys, diff, piano } = this.want;
    try {
      await this.lib;
      let song = this.find();
      if (!song) {   // not in this player's library yet: made by the challenger, so it comes at once
        toast('도전할 곡을 보관함에 넣는 중');
        const { job_id: job } = await api.post(API + '/api/analyze', { url: 'https://www.youtube.com/watch?v=' + id });
        let j = null;
        for (let i = 0; i < 12 && !(j && j.status !== 'queued' && j.status !== 'running'); i++) {
          if (i) await new Promise((r) => setTimeout(r, 500));
          j = await api.get(API + '/api/jobs/' + job).catch(() => null);
        }
        if (!j || j.status !== 'done') {   // gone from the server: made again, which takes minutes
          this.want = null;
          trackJob(Promise.resolve({ job_id: job }), (j && j.title) || '도전할 곡');
          if (!j || j.status !== 'error') toast('서버에 없는 곡이라 새로 만드는 중입니다. 끝나면 목록에서 플레이하세요.', 5000);
          return;
        }
        await loadLibrary(j.song_id);
        song = songs.find((s) => s.id === j.song_id);
        if (!song) throw new Error('곡을 보관함에서 찾을 수 없습니다');
      }
      this.want = null;
      selectSong(song.id);
      if (!$('#home').classList.contains('active')) return;   // went somewhere else meanwhile
      if (piano && window.PianoMode) window.PianoMode.open(song);
      else game.open(song, keys, diff);
    } catch (e) {
      this.want = null;
      toast('도전할 곡 불러오기 실패: ' + e.message, 5000);
    } finally { this.busy = false; }
  },
};

/* What is being played, on the player's Discord status, with a button that opens the same song and
   difficulty here. The server computer sets it (rhythm/discord.py): the player connects their Discord to
   their account once, in the settings, and from then on this page only tells the server what is on. */
const Discord = {
  ready: false, linked: false, shown: false, error: '', bye: '',
  sent: '', idle: true, last: 0, start: 0, busy: false, wait: 2000,
  // back from Discord's own page: ?discord=<word>, or 'no' when the player said no there
  back: (() => {
    const u = new URL(location.href), w = u.searchParams.get('discord');
    if (w === null) return '';
    u.searchParams.delete('discord');
    history.replaceState(null, '', u.pathname + u.search + u.hash);
    return w;
  })(),
  get able() { return ON_SERVER && !!Auth.token && (API === PUBLIC_SERVER || SELF_HOSTED); },
  get offer() { return this.able && this.ready && !this.linked; },   // the start screen shows the button until it is connected
  soon(p) { return Promise.race([p, new Promise((r) => setTimeout(r, 1200))]); },   // a slow answer never holds the page
  take(j) { this.ready = true; this.linked = !!j.linked; this.shown = !!j.shown; this.error = j.error || ''; this.bye = j.bye || ''; this.fill(); },
  async load() {
    if (!this.able) return;
    const w = this.back;
    this.back = '';
    try {
      if (w && w !== 'no') { this.take(await api.post(API + '/api/discord/finish', { state: w })); toast('디스코드 연결 완료. 이제 하는 곡이 디스코드에 표시됩니다', 4000); return; }
      if (w) toast('디스코드 연결을 취소했습니다');
    } catch (e) { toast('디스코드 연결 실패: ' + e.message, 5000); }
    try { this.take(await api.get(API + '/api/discord')); } catch (_) { /* an older server: the setting stays hidden */ }
  },
  // a song's place in the challenge link is its YouTube id: one made from a file has none, and no button
  song(song, state, at, keys, diff, piano) {
    const by = songArtist(song);
    return { title: by ? `${songTitle(song)} - ${by}` : songTitle(song), state, video: ytIdOf(song) || undefined, at,
      ...(piano ? { mode: 'piano' } : { keys, diff }) };
  },
  // what this page is showing now; at: seconds since the song began
  now() {
    const P = window.PianoMode, on = (id) => $(id).classList.contains('active');
    if (P && P.open_ && P.song) return this.song(P.song, P.playing ? '건반 모드' : '건반 모드, 쉬는 중', P.playing ? P.now() : undefined, 0, '', true);
    if (Listen.song) return this.song(Listen.song, '감상 모드', undefined, S.keys, S.diff);
    if ((on('#game') || on('#result')) && game.song) {
      // someone else's chart isn't in the other player's library: the link opens ours, at the same level
      const own = isImport(game.diff) ? S.diff : game.diff;
      const what = `${game.keys}K ${isImport(game.diff) ? 'osu! 채보' : DIFF_NAMES[game.diff] || game.diff}`;
      const say = (state, at) => this.song(game.song, state, at, game.keys, own);
      if (on('#result')) return say(`${what}, ${$('#res-rank').textContent} ${$('#res-rate').textContent}`);
      if (game.auto && game.running) return say(`${what}, 오토 플레이`);
      if (game.paused) return say(`${what}, 일시정지`);
      return say(what, game.running ? game.now : undefined);
    }
    return { title: '곡 고르는 중' };
  },
  async tick() {
    if (!this.linked || !this.able || this.busy) return;
    const a = this.now(), t = Date.now(), idle = !a.state;
    if (document.hidden && idle && this.idle) return;   // another tab may be the one playing
    // the clock on the status starts over only when the song really moved (a restart, a pause)
    const start = a.at === undefined ? 0 : t - Math.max(0, a.at) * 1000, moved = Math.abs(start - this.start) > 2500;
    const key = JSON.stringify({ ...a, at: undefined });
    if (key === this.sent && !moved && t - this.last < 45000) return;
    if (t - this.last < this.wait) return;
    if (moved) this.start = start;
    if (a.at !== undefined) a.at = (t - this.start) / 1000;
    this.busy = true; this.last = t;
    try {
      const r = await net(API + '/api/discord/now', { method: 'POST', headers: { ...Auth.headers(), 'Content-Type': 'application/json' }, body: JSON.stringify(a), signal: timeout(10000) }, false);
      if (!r.ok) throw new Error(r.status);
      this.sent = key; this.idle = idle; this.wait = 2000; this.take(await r.json());
    } catch (_) { this.wait = Math.min(60000, this.wait * 2); /* told again in a while, less and less often */ } finally { this.busy = false; }
  },
  leave() {
    if (this.sent && this.bye) navigator.sendBeacon?.(API + '/api/auth/discord/bye', this.bye);
    this.sent = ''; this.idle = true;
  },
  async connect(b) {
    b.disabled = true;
    try {
      const { url } = await api.post(API + '/api/discord/link', { back: location.origin + location.pathname });
      const w = Dare.want;
      if (w) sessionStorage.setItem('stemrush.dare', new URLSearchParams({ song: w.id, keys: w.keys, diff: w.diff, mode: w.piano ? 'piano' : '' }));
      location.href = url;
    } catch (err) { toast('디스코드 연결 실패: ' + err.message, 4000); } finally { b.disabled = false; }
  },
  fill() {
    $('#start-discord').classList.toggle('hidden', !this.offer);
    const row = $('#discord-row');
    if (!row) return;
    row.classList.toggle('hidden', !this.able || !this.ready);
    $('#discord-note').textContent = this.linked ? (this.error ? `디스코드가 받지 않음: ${this.error}` : '연결됨. 하는 곡과 도전 버튼을 표시. 도전 버튼은 다른 사람에게만 보임')
      : this.error === 'relink' ? '디스코드에서 연결이 끊김. 다시 연결하세요' : '한 번 연결하면 STEMRUSH를 할 때마다 하는 곡과 도전 버튼을 표시';
    $('#btn-discord').textContent = this.linked ? '연결 끊기' : '디스코드 연결';
  },
};
$('#btn-discord')?.addEventListener('click', async (e) => {
  const b = e.currentTarget;
  if (!Discord.linked) { Discord.connect(b); return; }
  b.disabled = true;
  try { Discord.take(await api.post(API + '/api/discord/unlink', {})); Discord.sent = ''; toast('디스코드 연결을 끊었습니다'); }
  catch (err) { toast('디스코드 연결 끊기 실패: ' + err.message, 4000); } finally { b.disabled = false; }
});
$('#start-discord button').addEventListener('click', (e) => Discord.connect(e.currentTarget));
setInterval(() => Discord.tick(), 1000);
addEventListener('pagehide', () => Discord.leave());

/* ------------------------------------------------------------------ boot */
document.documentElement.classList.toggle('lite', Perf.lite);
LiquidGlass.init();
// this copy of the page belongs to the server that handed it out: no switching to this computer's program
if (SELF_HOSTED) $$('.start-local').forEach((el) => el.classList.add('hidden'));
Start.set('wait');
findPc().catch(() => false).then(async (ok) => {
  PC_OK = !!ok;
  loadEngine();
  let linked = null;
  if (ON_SERVER && PC_OK) { await Auth.ready(); Local.offer(); linked = Discord.load(); }
  Dare.lib = loadLibrary();
  if (Start.shown && linked) await Discord.soon(linked);   // the button is there from the start, not pushed in later
  if (Start.shown) Start.set('go', ON_SERVER ? Auth.name : '');
  Dare.run();   // just signed in: the start screen is gone already
  // just switched to 이 컴퓨터 and its program is not there yet: the settings, at the installer
  if (sessionStorage.getItem('stemrush.install')) {
    sessionStorage.removeItem('stemrush.install');
    if (!PC_OK && ON_WEB) { $('#btn-settings').click(); Where.showInstall(); }
  }
  Reconnect.arm();
});
