// One account for every game on this site: the STEMRUSH account.
// It is kept where STEMRUSH keeps it (stemrush.token / stemrush.user in this site's storage), so whoever
// signed in to STEMRUSH is signed in here too, and signing in here signs in to STEMRUSH.
// The accounts, rankings and saved progress live on the STEMRUSH server computer.
const PUBLIC_SERVER = 'https://server-desktop.tail6bdedb.ts.net:8443';
// the server computer moved (2026-12): the old address kept in this browser goes to the new one
try { if (/^https:\/\/jaegeon-desktop\.tail90161f\.ts\.net(:\d+)?(\/|$)/.test(localStorage.getItem('stemrush.server') || '')) localStorage.setItem('stemrush.server', PUBLIC_SERVER); } catch (_) { /* private mode */ }
const K = { token: 'stemrush.token', user: 'stemrush.user', server: 'stemrush.server', client: 'stemrush.client' };
const get = (k) => { try { return localStorage.getItem(k) || ''; } catch (_) { return ''; } };
const put = (k, v) => { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch (_) { /* private mode */ } };

const clientId = () => {
  let v = get(K.client);
  if (!v) { v = crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 12); put(K.client, v); }
  return v;
};
const listeners = new Set();
const tell = () => listeners.forEach((fn) => { try { fn(Account); } catch (_) { /* a listener's own problem */ } });

async function call(path, { method = 'GET', body, ms = 10000 } = {}) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(Account.server() + path, {
      method, signal: ctl.signal,
      headers: { 'X-Stemrush-Client': clientId(), ...(Account.token ? { 'X-Stemrush-Token': Account.token } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let j = null;
    try { j = await r.json(); } catch (_) { /* no body */ }
    if (r.status === 401 && Account.token && !path.startsWith('/api/auth/login') && !path.startsWith('/api/auth/signup')) Account.set('', '');
    if (!r.ok) { const e = new Error((j && j.detail) || '서버가 받아 주지 않았어요.'); e.status = r.status; throw e; }
    return j;
  } catch (e) {
    if (e.status) throw e;
    const off = new Error('STEMRUSH 서버에 연결할 수 없어요. 서버 컴퓨터가 꺼져 있을 수 있어요.');
    off.status = 0;
    throw off;
  } finally { clearTimeout(t); }
}

export const Account = {
  token: get(K.token),
  name: get(K.user),
  // the server STEMRUSH uses in this browser (a share link may have picked another one); one on this computer too
  server() { const s = get(K.server); return /^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$)/.test(s) ? s.replace(/\/+$/, '') : PUBLIC_SERVER; },
  get signedIn() { return !!this.token; },
  set(token, name) {
    this.token = token || ''; this.name = token ? name || '' : '';
    put(K.token, this.token); put(K.user, this.name);
    tell();
  },
  onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  /** checks the saved sign-in with the server: the name, or '' when signed out; null when the server can't be reached */
  async check() {
    if (!this.token) return '';
    try { const j = await call('/api/auth/me'); if (j.name !== this.name) this.set(this.token, j.name); return j.name; }
    catch (e) { return e.status === 401 ? '' : null; }
  },
  async login(name, password) { const j = await call('/api/auth/login', { method: 'POST', body: { name, password } }); this.set(j.token, j.name); return j.name; },
  async signup(name, password) { const j = await call('/api/auth/signup', { method: 'POST', body: { name, password } }); this.set(j.token, j.name); return j.name; },
  async logout() { try { await call('/api/auth/logout', { method: 'POST', body: {} }); } catch (_) { /* signed out here anyway */ } this.set('', ''); },
  /** a game's ranking: { rows: [{ rank, name, value, extra, me }], mine, count } */
  board(game, board, limit = 20) { return call(`/api/games/${game}/board/${board}?limit=${limit}`); },
  /** puts a score on the board if it beats this account's best; quietly does nothing when signed out */
  async submit(game, board, value, extra = {}) {
    if (!this.token) return null;
    try { return await call(`/api/games/${game}/board/${board}`, { method: 'POST', body: { value, extra } }); } catch (_) { return null; }
  },
  /** STEMRUSH's own ranking (signed in only) */
  stemrushRanking() { return call('/api/ranking'); },
  /** a game's progress kept with the account (null when there is none, or when signed out) */
  async load(game) { if (!this.token) return null; try { return (await call(`/api/games/${game}/save`)).data; } catch (_) { return null; } },
  async save(game, data) { if (!this.token) return false; try { await call(`/api/games/${game}/save`, { method: 'PUT', body: { data } }); return true; } catch (_) { return false; } },
  /** the sign-in box; resolves with the name, or '' if closed */
  open(mode = 'login') { return openDialog(mode); },
};

// another tab signing in or out
addEventListener('storage', (e) => {
  if (e.key !== K.token && e.key !== K.user) return;
  Account.token = get(K.token); Account.name = Account.token ? get(K.user) : '';
  tell();
});

// ------------------------------------------------------------------ the sign-in box (looks the same in every game)
const CSS = `
.acct-back { position: fixed; inset: 0; z-index: 9999; display: grid; place-items: center; padding: 20px; background: rgba(14, 18, 24, .55);
  font-family: "Pretendard Variable", Pretendard, -apple-system, "Apple SD Gothic Neo", "Malgun Gothic", "Segoe UI", sans-serif; }
.acct-box { width: min(380px, 100%); padding: 26px 24px 20px; border-radius: 20px; background: #fbfaf7; color: #1d2228; box-shadow: 0 24px 70px rgba(0, 0, 0, .35); }
.acct-box h2 { margin: 0 0 4px; font-size: 22px; font-weight: 800; letter-spacing: -.02em; }
.acct-box p { margin: 0 0 18px; font-size: 13.5px; line-height: 1.55; color: #5d6670; }
.acct-tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; padding: 4px; margin-bottom: 16px; border-radius: 12px; background: #eceae4; }
.acct-tabs button { padding: 9px; border: 0; border-radius: 9px; background: none; font: inherit; font-size: 14px; font-weight: 700; color: #5d6670; cursor: pointer; }
.acct-tabs button[aria-selected="true"] { background: #fff; color: #1d2228; box-shadow: 0 1px 3px rgba(0, 0, 0, .12); }
.acct-box label { display: block; margin-bottom: 12px; font-size: 13px; font-weight: 700; color: #3a434c; }
.acct-box input { display: block; width: 100%; margin-top: 6px; padding: 12px 13px; border: 1px solid #d9d6cf; border-radius: 11px; background: #fff; font: inherit; font-size: 15px; color: #1d2228; box-sizing: border-box; }
.acct-box input:focus { outline: 2px solid #4a7dff; outline-offset: 1px; border-color: transparent; }
.acct-err { min-height: 20px; margin: 2px 0 8px; font-size: 13px; color: #c63b32; }
.acct-go { width: 100%; padding: 13px; border: 0; border-radius: 12px; background: #1d2228; color: #fff; font: inherit; font-size: 15px; font-weight: 800; cursor: pointer; }
.acct-go:disabled { opacity: .5; cursor: default; }
.acct-close { display: block; margin: 12px auto 0; padding: 6px 10px; border: 0; background: none; font: inherit; font-size: 13px; color: #5d6670; cursor: pointer; }
`;
function openDialog(mode) {
  if (!document.getElementById('acct-css')) {
    const st = document.createElement('style'); st.id = 'acct-css'; st.textContent = CSS; document.head.appendChild(st);
  }
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'acct-back';
    back.innerHTML = `<form class="acct-box" role="dialog" aria-modal="true" aria-labelledby="acct-h">
      <h2 id="acct-h">게임 계정</h2>
      <p>STEMRUSH 계정과 같은 계정이에요. 이미 STEMRUSH 계정이 있다면 그대로 로그인하세요.</p>
      <div class="acct-tabs" role="tablist"><button type="button" role="tab" data-m="login">로그인</button><button type="button" role="tab" data-m="signup">새로 만들기</button></div>
      <label>이름<input name="name" autocomplete="username" maxlength="20" required></label>
      <label>비밀번호<input name="password" type="password" maxlength="100" required></label>
      <div class="acct-err" role="alert"></div>
      <button class="acct-go" type="submit"></button>
      <button class="acct-close" type="button">닫기</button>
    </form>`;
    document.body.appendChild(back);
    const form = back.querySelector('form'), err = back.querySelector('.acct-err'), go = back.querySelector('.acct-go');
    const nameIn = form.querySelector('input[name="name"]'), pwIn = form.querySelector('input[name="password"]');
    const setMode = (m) => {
      mode = m;
      back.querySelectorAll('[data-m]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.m === m)));
      go.textContent = m === 'login' ? '로그인' : '계정 만들기';
      pwIn.autocomplete = m === 'login' ? 'current-password' : 'new-password';
      err.textContent = '';
    };
    const done = (name) => { back.remove(); removeEventListener('keydown', esc); resolve(name); };
    const esc = (e) => { if (e.key === 'Escape') done(''); };
    addEventListener('keydown', esc);
    back.querySelectorAll('[data-m]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.m)));
    back.querySelector('.acct-close').addEventListener('click', () => done(''));
    back.addEventListener('pointerdown', (e) => { if (e.target === back) done(''); });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      go.disabled = true; err.textContent = '';
      try { done(await Account[mode](nameIn.value.trim(), pwIn.value)); }
      catch (x) { err.textContent = x.message; go.disabled = false; }
    });
    setMode(mode);
    setTimeout(() => nameIn.focus(), 30);
  });
}
