/* 구글 캘린더로 보내기 — 마스터 본인 할 일만, 앱 → 구글 한 방향.
   · 구글 로그인 창(Google Identity Services)에서 받은 접근 토큰은 메모리에만 두고 어디에도 저장하지 않아요.
   · 권한은 calendar.app.created 하나: 이 앱이 만든 "투두 캘린더"에만 일정을 쓰고, 다른 캘린더는 읽지도 쓰지도 못해요.
   · 일정 id를 할 일 id로 정해서(같은 할 일 = 같은 일정) 여러 기기에서 보내도 겹치지 않아요. */
const GIS_SRC = 'https://accounts.google.com/gsi/client';
const SCOPE = 'https://www.googleapis.com/auth/calendar.app.created';
const API = 'https://www.googleapis.com/calendar/v3';
const CAL_NAME = '투두 캘린더';
const PAST_DAYS = 30;                       // 오늘 기준 30일 전부터의 할 일을 맞춰요 (그보다 오래된 일정은 그대로 둬요)
const LINK_KEY = 'todo-calendar-gcal-linked-';
const CAL_KEY = 'todo-calendar-gcal-cal-';

const pad = n => String(n).padStart(2, '0');
const fmt = d => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
const parse = s => { const [y,m,d] = s.split('-').map(Number); return new Date(y, m-1, d); };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const enc = encodeURIComponent;
const ls = {
  get(k){ try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v){ try { localStorage.setItem(k, v); } catch (e) {} },
  del(k){ try { localStorage.removeItem(k); } catch (e) {} },
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 구글 일정 id는 0-9, a-v 만 쓸 수 있어서 할 일 id를 16진수로 바꿔 써요.
export function eventId(taskId){
  return 'td' + Array.from(new TextEncoder().encode(taskId), b => b.toString(16).padStart(2, '0')).join('');
}
export function eventFor(t){
  const text = String(t.text || '');
  const first = text.split('\n')[0].trim().slice(0, 200) || '할 일';
  return {
    summary: (t.done ? '[완료] ' : '') + (t.imp ? '[중요] ' : '') + first,
    description: (text.includes('\n') || text.length > 200) ? text : '',
    start: { date: t.date },
    end: { date: fmt(addDays(parse(t.date), 1)) },
    transparency: 'transparent',             // 바쁨으로 표시하지 않아요 (회의 잡을 때 방해 안 되게)
    reminders: { useDefault: false },        // 알림 없음
    extendedProperties: { private: { taskId: String(t.id) } },
    status: 'confirmed',
  };
}
const same = (ev, body) => ev.summary === body.summary
  && (ev.description || '') === body.description
  && ev.start && ev.start.date === body.start.date;

export function createGcal({ clientId, onChange = () => {} }){
  let uid = null, linked = false, token = null, tokenExp = 0, tokenClient = null, gisReady = false;
  let calId = null, ownTasks = null, running = false, again = false, timer = null;
  let lastSync = 0, error = '', connecting = false;
  const configured = !!clientId;
  const ready = () => !!token && Date.now() < tokenExp;
  const notify = () => { try { onChange(); } catch (e) { console.error(e); } };

  function loadGis(){
    const g = globalThis.google;
    if (g && g.accounts && g.accounts.oauth2) return Promise.resolve();
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = GIS_SRC; s.async = true;
      s.onload = res; s.onerror = rej;
      document.head.appendChild(s);
    });
  }
  function initClient(){
    if (tokenClient || !configured) return;
    tokenClient = globalThis.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: onToken,
      error_callback: err => {
        connecting = false;
        error = err && err.type === 'popup_failed_to_open' ? '구글 로그인 창이 막혔어요 · 팝업을 허용해 주세요'
          : err && err.type === 'popup_closed' ? '' : '구글 연결에 실패했어요';
        notify();
      },
    });
  }
  function onToken(resp){
    connecting = false;
    if (!resp || resp.error){
      error = resp && resp.error === 'access_denied' ? '구글에서 허용하지 않았어요' : '구글 연결에 실패했어요 (' + ((resp && resp.error) || '알 수 없음') + ')';
      notify(); return;
    }
    if (!globalThis.google.accounts.oauth2.hasGrantedAllScopes(resp, SCOPE)){
      error = '캘린더 권한에 체크해야 보낼 수 있어요 · 다시 연결해 주세요';
      notify(); return;
    }
    token = resp.access_token;
    tokenExp = Date.now() + Math.max(60, (Number(resp.expires_in) || 3600) - 120) * 1000;
    linked = true; error = '';
    if (uid) ls.set(LINK_KEY + uid, '1');
    run();
  }

  async function api(method, path, body, query){
    for (let attempt = 0; ; attempt++){
      if (!ready()) throw Object.assign(new Error('token'), { status: 401 });
      const url = API + path + (query ? '?' + new URLSearchParams(query) : '');
      const res = await fetch(url, {
        method,
        headers: Object.assign({ Authorization: 'Bearer ' + token }, body ? { 'Content-Type': 'application/json' } : {}),
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.ok) return res.status === 204 ? null : res.json();
      let msg = '', reason = '';
      try { const j = await res.json(); msg = j.error.message || ''; reason = (j.error.errors && j.error.errors[0] && j.error.errors[0].reason) || ''; } catch (e) {}
      if (res.status === 401){ token = null; }
      const retry = res.status === 429 || res.status >= 500 || (res.status === 403 && /rate/i.test(reason + msg));
      if (retry && attempt < 4){ await sleep(800 * 2 ** attempt); continue; }
      throw Object.assign(new Error(msg || String(res.status)), { status: res.status });
    }
  }

  // "투두 캘린더"를 찾고, 없으면 만들어요.
  async function ensureCal(){
    if (!calId) calId = ls.get(CAL_KEY + uid);
    if (calId){
      try { await api('GET', `/calendars/${enc(calId)}`); return calId; }
      catch (e){ if (e.status !== 404) throw e; calId = null; ls.del(CAL_KEY + uid); }
    }
    try {
      const r = await api('GET', '/users/me/calendarList', null, { minAccessRole: 'owner', maxResults: '250' });
      const hit = (r.items || []).find(c => c.summary === CAL_NAME);
      if (hit) calId = hit.id;
    } catch (e){ if (e.status === 401) throw e; }   // 목록을 못 읽는 권한이면 새로 만들어요
    if (!calId){
      const c = await api('POST', '/calendars', {
        summary: CAL_NAME,
        description: '투두 캘린더 앱에서 보낸 내 할 일이에요. 앱에서 바꾸면 여기도 따라 바뀌어요.',
        timeZone: 'Asia/Seoul',
      });
      calId = c.id;
    }
    ls.set(CAL_KEY + uid, calId);
    return calId;
  }

  async function insert(cal, id, body){
    try { await api('POST', `/calendars/${enc(cal)}/events`, Object.assign({ id }, body)); }
    catch (e){
      if (e.status !== 409) throw e;                 // 같은 id가 이미 있으면(지웠던 일정 포함) 내용을 덮어써요
      await api('PUT', `/calendars/${enc(cal)}/events/${id}`, body);
    }
  }
  async function pool(jobs, n){
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, async () => { while (i < jobs.length) await jobs[i++](); }));
  }

  async function syncOnce(){
    const cal = await ensureCal();
    const from = fmt(addDays(new Date(), -PAST_DAYS));
    const want = new Map();
    for (const t of ownTasks) if (t && t.id && typeof t.date === 'string' && t.date >= from && t.text) want.set(eventId(t.id), eventFor(t));
    const have = new Map();
    let pageToken = '';
    do {
      const q = { timeMin: from + 'T00:00:00+09:00', maxResults: '2500', singleEvents: 'true', showDeleted: 'false',
        fields: 'items(id,summary,description,start),nextPageToken' };
      if (pageToken) q.pageToken = pageToken;
      const r = await api('GET', `/calendars/${enc(cal)}/events`, null, q);
      (r.items || []).forEach(ev => { if (ev.id && ev.id.startsWith('td')) have.set(ev.id, ev); });
      pageToken = r.nextPageToken || '';
    } while (pageToken);
    const jobs = [];
    for (const [id, body] of want){
      const ev = have.get(id);
      if (!ev) jobs.push(() => insert(cal, id, body));
      else if (!same(ev, body)) jobs.push(() => api('PUT', `/calendars/${enc(cal)}/events/${id}`, body));
    }
    for (const id of have.keys()) if (!want.has(id)){
      jobs.push(() => api('DELETE', `/calendars/${enc(cal)}/events/${id}`).catch(e => { if (e.status !== 404 && e.status !== 410) throw e; }));
    }
    await pool(jobs, 4);
    return jobs.length;
  }

  async function run(){
    if (running){ again = true; return; }
    if (!uid || !ready() || !ownTasks){ notify(); return; }
    running = true; error = ''; notify();
    try {
      do { again = false; await syncOnce(); } while (again && ready());
      lastSync = Date.now();
    } catch (e){
      console.error(e);
      if (e.status === 401){ token = null; error = ''; }
      else if (e.status === 404 && calId){ calId = null; ls.del(CAL_KEY + uid); error = '투두 캘린더를 찾지 못했어요 · 지금 보내기를 눌러 주세요'; }
      else error = '구글 캘린더로 보내지 못했어요 (' + (e.message || e.status) + ')';
    }
    running = false; notify();
  }

  return {
    // 마스터로 로그인하면 uid, 로그아웃·팀원이면 null
    setUser(nextUid){
      if (nextUid === uid) return;
      uid = nextUid || null; token = null; tokenExp = 0; calId = null; ownTasks = null; error = ''; lastSync = 0;
      clearTimeout(timer);
      linked = !!(uid && ls.get(LINK_KEY + uid));
      if (uid && configured){
        loadGis().then(() => { gisReady = true; initClient(); notify(); })
          .catch(() => { error = '구글 로그인 도구를 불러오지 못했어요'; notify(); });
      }
      notify();
    },
    // 서버에서 받은 내 할 일 목록 (바뀔 때마다)
    setTasks(list){
      if (!uid) return;
      ownTasks = list;
      clearTimeout(timer);
      timer = setTimeout(run, 2000);
    },
    // 버튼을 누를 때만 불러요 (구글 로그인 창은 사용자가 누른 동작에서만 열려요)
    connect(){
      if (!configured || !uid) return;
      if (!gisReady || !tokenClient){ error = '구글 로그인 준비 중이에요 · 잠시 후 다시 눌러 주세요'; notify(); return; }
      connecting = true; error = ''; notify();
      tokenClient.requestAccessToken({ prompt: linked ? '' : 'consent' });
    },
    syncNow(){ if (ready()) run(); else this.connect(); },
    disconnect(){
      const g = globalThis.google;
      if (token && g && g.accounts && g.accounts.oauth2) try { g.accounts.oauth2.revoke(token, () => {}); } catch (e) {}
      token = null; tokenExp = 0; linked = false; error = ''; lastSync = 0;
      if (uid) ls.del(LINK_KEY + uid);
      notify();
    },
    status(){ return { configured, enabled: !!uid, linked, ready: ready(), running, connecting, lastSync, error }; },
  };
}
