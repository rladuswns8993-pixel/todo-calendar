import { firebaseConfig, MASTER_UID, GOOGLE_CLIENT_ID } from './firebase-config.js';
import { createGcal } from './gcal.js';

const FB = 'https://www.gstatic.com/firebasejs/10.14.1/';
const LOCAL_KEY = 'todo-calendar-local-v1';
const NOTE_KEY = 'todo-calendar-note-v1';
const NOTE_BACKUP = 'todo-calendar-note-backup-';   // + 사용자 id: 로그인 모드에서도 이 기기에 노트 사본을 보관
let noteBackupKey = NOTE_BACKUP + 'anon', noteSeq = 0;
const DOW = ['일','월','화','수','목','금','토'];
const MAX_TEXT = 500;

/* ── 날짜·문자 유틸 ── */
const pad = n => String(n).padStart(2, '0');
const fmt = d => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
const parse = s => { const [y,m,d] = s.split('-').map(Number); return new Date(y, m-1, d); };
const todayKey = () => fmt(new Date());
const md = s => { const d = parse(s); return `${d.getMonth()+1}/${d.getDate()}`; };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

/* 팀원 매일 할 일 (평일만). id를 날짜로 고정해서 여러 기기에서 열어도 한 번만 생겨요.
   출근은 그날 목록 맨 위, 퇴근은 미완료 중 맨 아래에 오도록 order를 정해요. */
const DAILY_SEEN = 'todo-calendar-daily-';
const DAILY = [
  { key: 'in',  text: '출근-업무일지', order: start => start },
  { key: 'out', text: '퇴근-업무일지', order: start => start + 864e5 - 1 },
];
/* 공휴일(대체·선거일 포함, 주말과 겹치는 날 생략)에는 업무일지를 넣지 않아요.
   출처: 한국천문연구원 월력 자료 + 인사혁신처 발표(2026 노동절·제헌절 공휴일). 2028년 이후·새 임시공휴일은 추가가 필요해요. */
const HOLIDAYS = new Set([
  // 2026
  '2026-01-01', '2026-02-16', '2026-02-17', '2026-02-18', '2026-03-02', '2026-05-01', '2026-05-05', '2026-05-25',
  '2026-06-03', '2026-07-17', '2026-08-17', '2026-09-24', '2026-09-25', '2026-10-05', '2026-10-09', '2026-12-25',
  // 2027
  '2027-01-01', '2027-02-08', '2027-02-09', '2027-03-01', '2027-05-03', '2027-05-05', '2027-05-13', '2027-07-19',
  '2027-08-16', '2027-09-14', '2027-09-15', '2027-09-16', '2027-10-04', '2027-10-11', '2027-12-27',
]);
function dailyMissing(list, now){
  const day = now.getDay();
  if (day === 0 || day === 6) return [];
  const k = fmt(now), start = parse(k).getTime();
  if (HOLIDAYS.has(k)) return [];
  return DAILY.map(d => ({ id: `daily-${k}-${d.key}`, text: d.text, date: k, done: false, order: d.order(start) }))
    .filter(t => !list.some(x => x.id === t.id));
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const $ = id => document.getElementById(id);

/* ── 상태 ── */
let tasks = [];
let sel = todayKey();
let view = (() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() }; })();
let lastToday = todayKey();
let syncState = 'connecting';
let backend = null;
let editing = false, dirty = false, drag = null, suppressClick = false;
let readOnly = false, isMaster = false, team = [], teamError = '', signupName = '';
// 구글 캘린더로 보내기 (마스터 본인 할 일만)
const gcal = createGcal({ clientId: GOOGLE_CLIENT_ID, onChange: () => { renderMenu(); requestRender(); } });

const SYNC_LABEL = {
  local: '이 기기에만 저장 중',
  connecting: '연결 중…',
  ok: '동기화됨',
  pending: '저장 중…',
  offline: '오프라인 · 연결되면 자동 동기화',
};

const find = id => tasks.find(t => t.id === id);
// 미완료가 먼저, 완료는 아래로 (같은 묶음 안에서는 추가한 순서대로)
const byDate = date => tasks.filter(t => t.date === date).sort((a, b) => (a.done - b.done) || (a.order - b.order));

function toast(msg){
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.remove('show'), 3200);
}

/* ════════ 저장소 ════════ */

/* Firebase 설정 전: 이 기기 브라우저에만 저장 */
function localBackend(){
  try { const v = JSON.parse(localStorage.getItem(LOCAL_KEY) || '[]'); tasks = Array.isArray(v) ? v : []; } catch (e) { tasks = []; }
  const persist = () => { try { localStorage.setItem(LOCAL_KEY, JSON.stringify(tasks)); } catch (e) {} requestRender(); };
  syncState = 'local';
  try { applyNote(localStorage.getItem(NOTE_KEY) || ''); } catch (e) { applyNote(''); }
  return {
    saveNote(text){ try { localStorage.setItem(NOTE_KEY, text); } catch (e) {} noteSaved(); },
    add(t){ tasks.push(t); persist(); },
    update(id, patch){ const t = find(id); if (t){ Object.assign(t, patch); persist(); } },
    remove(id){ tasks = tasks.filter(x => x.id !== id); persist(); },
    clear(){ tasks = []; persist(); },
    saveTheme(){},
    view(){}, viewMe(){}, viewing(){ return null; }, setStatus(){},
    signOut: null,
  };
}

/* Firebase 설정 후: 로그인 + 클라우드 동기화 (오프라인에서도 동작)
   · 팀원: 가입 → 마스터 승인 후 사용, 자기 캘린더만 보고 씀
   · 마스터: ☰ 메뉴로 팀원 승인과 팀원 캘린더 보기(보기 전용) */
async function firebaseBackend(){
  const [{ initializeApp }, A, F] = await Promise.all([
    import(FB + 'firebase-app.js'), import(FB + 'firebase-auth.js'), import(FB + 'firebase-firestore.js'),
  ]);
  const app = initializeApp(firebaseConfig);
  const auth = A.getAuth(app);
  const db = F.initializeFirestore(app, {
    localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }),
  });
  let me = null, viewId = null, started = false;
  let unsub = null, noteUnsub = null, memberUnsub = null, teamUnsub = null, prefsUnsub = null;
  const myCol = () => F.collection(db, 'users', me.uid, 'tasks');
  const noteRef = uid => F.doc(db, 'users', uid, 'meta', 'note');
  const prefsRef = () => F.doc(db, 'users', me.uid, 'meta', 'prefs');
  const memberRef = uid => F.doc(db, 'members', uid);
  const fail = e => { console.error(e); toast('저장하지 못했어요 (' + (e.code || e.message) + ')'); };
  const off = f => { if (f) f(); return null; };

  function stopData(){ unsub = off(unsub); noteUnsub = off(noteUnsub); }

  // 캘린더 데이터 구독: 내 것(쓰기 가능) 또는 마스터가 고른 팀원 것(보기 전용)
  function watchData(uid){
    flushNote();
    stopData();
    viewId = uid;
    const mine = uid === me.uid;
    setReadOnly(!mine, mine ? '' : memberName(uid));
    tasks = []; applyNote('', true); syncState = 'connecting'; render();

    const backupKey = NOTE_BACKUP + uid;
    const backup = () => { if (!mine) return ''; try { return localStorage.getItem(backupKey) || ''; } catch (e) { return ''; } };
    if (mine) noteBackupKey = backupKey;
    setNoteStatus('');
    noteUnsub = F.onSnapshot(noteRef(uid), snap => {
      if (viewId !== uid) return;
      if (snap.exists()){
        const text = snap.data().text || '';
        applyNote(text, !mine);
        if (mine && !snap.metadata.hasPendingWrites) try { localStorage.setItem(backupKey, text); } catch (e) {}
      } else if (backup()){
        // 서버에 노트가 없는데 이 기기에 백업이 있으면 백업을 보여주고, 서버 응답이면 올려요
        applyNote(backup());
        if (!snap.metadata.fromCache) F.setDoc(noteRef(uid), { text: backup(), updatedAt: Date.now() }).catch(() => {});
      } else applyNote('', !mine);
    }, e => {
      console.error(e);
      if (viewId !== uid) return;
      applyNote(backup(), !mine);
      setNoteStatus(mine ? '서버 연결 안 됨 · 이 기기에만 보관 중' : '노트를 볼 수 없어요');
    });
    unsub = F.onSnapshot(F.collection(db, 'users', uid, 'tasks'), { includeMetadataChanges: true }, snap => {
      if (viewId !== uid) return;
      tasks = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      syncState = !navigator.onLine ? 'offline'
        : snap.metadata.hasPendingWrites ? 'pending'
        : snap.metadata.fromCache ? 'connecting' : 'ok';
      if (mine) { serverSynced = !snap.metadata.fromCache; ensureDaily(); }
      if (mine && isMaster && !snap.metadata.fromCache) gcal.setTasks(tasks.slice());
      requestRender();
    }, e => {
      console.error(e);
      toast(e.code === 'permission-denied' ? '캘린더를 볼 권한이 없어요' : '불러오지 못했어요 (' + (e.code || e.message) + ')');
    });
  }

  // 팀원(관리자 제외): 평일마다 "출근-업무일지"·"퇴근-업무일지"를 자동으로 넣어요.
  // 서버 목록을 받은 뒤에만, 기기마다 하루 한 번만 확인해요 → 지운 항목이 계속 되살아나지 않아요.
  let serverSynced = false;
  function ensureDaily(){
    if (!me || isMaster || !started || viewId !== me.uid || !serverSynced) return;
    const k = todayKey(), seenKey = DAILY_SEEN + me.uid;
    try { if (localStorage.getItem(seenKey) === k) return; } catch (e) {}
    const add = dailyMissing(tasks, new Date());
    try { localStorage.setItem(seenKey, k); } catch (e) {}
    add.forEach(({ id, ...data }) => F.setDoc(F.doc(myCol(), id), data).catch(fail));
  }
  // 앱을 켜 둔 채 날짜가 바뀌어도 챙기도록: 화면으로 돌아올 때와 10분마다 확인
  document.addEventListener('visibilitychange', () => { if (!document.hidden) ensureDaily(); });
  setInterval(ensureDaily, 10 * 60 * 1000);

  function startApp(){
    if (started) return;
    started = true;
    showScreen('app');
    watchData(me.uid);
    prefsUnsub = F.onSnapshot(prefsRef(), snap => {
      if (snap.exists() && !snap.metadata.hasPendingWrites) applyTheme(snap.data().theme, true);
    }, () => {});
  }
  function stopApp(){
    if (started) flushNote();
    started = false;
    stopData(); prefsUnsub = off(prefsUnsub);
    tasks = []; applyNote('', true);
  }

  // 마스터: 팀원 목록 실시간 구독 (끊기면 잠시 후 다시 연결)
  let teamRetry = null, seenPending = null;
  function watchTeam(){
    clearTimeout(teamRetry);
    teamUnsub = off(teamUnsub);
    const uid = me && me.uid;
    teamUnsub = F.onSnapshot(F.collection(db, 'members'), snap => {
      team = snap.docs.map(d => ({ uid: d.id, ...d.data() }));
      teamError = '';
      const pending = team.filter(m => m.status === 'pending');
      if (seenPending){
        const fresh = pending.filter(m => !seenPending.has(m.uid));
        if (fresh.length) toast(`새 가입 신청: ${fresh.map(m => m.name || m.email).join(', ')} · ☰ 메뉴에서 승인해 주세요`);
      } else if (pending.length && !snap.metadata.fromCache) toast(`승인 대기 중인 가입 신청이 ${pending.length}건 있어요 · ☰ 메뉴`);
      if (!snap.metadata.fromCache || seenPending) seenPending = new Set(pending.map(m => m.uid));
      renderMenu();
    }, e => {
      console.error(e);
      teamUnsub = null;
      teamError = e.code === 'permission-denied'
        ? 'Firebase 보안 규칙을 새로 게시해야 팀원 목록이 보여요.'
        : '팀원 목록을 불러오지 못했어요 (' + (e.code || e.message) + ') · 다시 연결하는 중…';
      renderMenu();
      teamRetry = setTimeout(() => { if (me && me.uid === uid && isMaster) watchTeam(); }, 15000);
    });
  }

  // 팀원: 가입 신청 기록 만들기 (로그인 토큰의 이메일을 그대로 써서 보안 규칙과 정확히 맞춰요)
  let joining = false, joinError = '';
  async function requestJoin(user){
    joining = true; joinError = '';
    try {
      const tok = await user.getIdTokenResult();
      const email = tok.claims.email || user.email;
      const name = (signupName || email.split('@')[0]).slice(0, 20);
      await F.setDoc(memberRef(user.uid), { email, name, status: 'pending', createdAt: Date.now() });
    } catch (e) {
      console.error(e);
      joinError = e.code || e.message || 'unknown';
      if (me === user){
        showWait('setup', user.email, joinError);
        // 잠깐의 연결 문제일 수 있으니 30초 뒤 다시 확인해요
        memberRetry = setTimeout(() => { if (me === user){ joinError = ''; watchMember(user); } }, 30000);
      }
    } finally { joining = false; }
  }

  // 팀원: 승인 상태를 실시간으로 확인 (승인되면 바로 열리고, 막히면 바로 닫혀요)
  let memberRetry = null;
  function watchMember(user){
    clearTimeout(memberRetry);
    memberUnsub = off(memberUnsub);
    memberUnsub = F.onSnapshot(memberRef(user.uid), snap => {
      if (!snap.exists()){
        stopApp();
        if (joinError) { showWait('setup', user.email, joinError); return; }
        showWait('pending', user.email);
        if (!snap.metadata.fromCache && !joining) requestJoin(user);
        return;
      }
      joinError = '';
      const st = snap.data().status;
      if (st === 'approved') startApp();
      else { stopApp(); showWait(st === 'rejected' ? 'rejected' : 'pending', user.email); }
    }, e => {
      console.error(e);
      memberUnsub = null;
      stopApp();
      showWait('setup', user.email, e.code || e.message);
      memberRetry = setTimeout(() => { if (me === user) watchMember(user); }, 15000);
    });
  }

  setupLogin(A, auth);

  A.onAuthStateChanged(auth, user => {
    stopApp();
    memberUnsub = off(memberUnsub); teamUnsub = off(teamUnsub);
    clearTimeout(teamRetry); clearTimeout(memberRetry);
    seenPending = null; joinError = '';
    team = []; teamError = ''; setMaster(false); closeMenu(); gcal.setUser(null);
    if (!user){ me = null; showScreen('login'); return; }
    me = user;

    if (user.uid === MASTER_UID){
      setMaster(true);
      gcal.setUser(user.uid);
      startApp();
      watchTeam();
      return;
    }

    // 팀원: 승인 상태를 실시간으로 확인 (승인되면 바로 열리고, 막히면 바로 닫혀요)
    showWait('loading', user.email);
    watchMember(user);
  });

  return {
    saveNote(text){
      if (readOnly || !me) return;
      // 먼저 이 기기에 백업 → 서버가 저장을 확인해야 "저장됨"
      try { localStorage.setItem(noteBackupKey, text); } catch (e) {}
      setNoteStatus('이 기기에 저장됨 · 동기화 중…');
      const seq = ++noteSeq;
      F.setDoc(noteRef(me.uid), { text, updatedAt: Date.now() })
        .then(() => { if (seq === noteSeq && !readOnly) noteSaved(); })
        .catch(e => {
          console.error(e);
          if (seq === noteSeq && !readOnly) setNoteStatus('동기화 실패 · 이 기기에만 보관 중');
          toast(e.code === 'permission-denied' ? '노트 동기화가 막혀 있어요. Firebase 보안 규칙을 게시해 주세요.' : '노트를 동기화하지 못했어요 (' + (e.code || e.message) + ')');
        });
    },
    add(t){ if (readOnly) return; const { id, ...data } = t; F.setDoc(F.doc(myCol(), id), data).catch(fail); },
    update(id, patch){ if (readOnly) return; F.updateDoc(F.doc(myCol(), id), patch).catch(fail); },
    remove(id){ if (readOnly) return; F.deleteDoc(F.doc(myCol(), id)).catch(fail); },
    clear(){
      if (readOnly) return;
      for (let i = 0; i < tasks.length; i += 400){
        const b = F.writeBatch(db);
        tasks.slice(i, i + 400).forEach(t => b.delete(F.doc(myCol(), t.id)));
        b.commit().catch(fail);
      }
    },
    saveTheme(theme){
      if (!me || !started) return;
      F.setDoc(prefsRef(), { theme, updatedAt: Date.now() }).catch(e => console.error(e));
    },
    view(uid){ if (me && started) watchData(uid); },
    viewMe(){ if (me && started) watchData(me.uid); },
    viewing(){ return viewId; },
    setStatus(uid, status){
      if (status !== 'approved' && viewId === uid) watchData(me.uid);
      F.updateDoc(memberRef(uid), { status })
        .then(() => toast(status === 'approved' ? '승인했어요' : '접근을 막았어요'))
        .catch(e => { console.error(e); toast('변경하지 못했어요 (' + (e.code || e.message) + ')'); });
    },
    signOut(){ flushNote(); A.signOut(auth); },
  };
}

/* ════════ 로그인 화면 ════════ */
const AUTH_MSG = {
  'auth/invalid-credential': '이메일 또는 비밀번호가 맞지 않아요',
  'auth/wrong-password': '이메일 또는 비밀번호가 맞지 않아요',
  'auth/user-not-found': '이메일 또는 비밀번호가 맞지 않아요',
  'auth/invalid-email': '이메일 형식이 올바르지 않아요',
  'auth/email-already-in-use': '이미 있는 계정이에요. 로그인해 주세요',
  'auth/weak-password': '비밀번호는 6자 이상이어야 해요',
  'auth/admin-restricted-operation': '새 계정 만들기가 막혀 있어요',
  'auth/operation-not-allowed': 'Firebase에서 이메일 로그인이 꺼져 있어요',
  'auth/too-many-requests': '시도가 너무 많아요. 잠시 후 다시 해 주세요',
  'auth/network-request-failed': '인터넷 연결을 확인해 주세요',
};
function setupLogin(A, auth){
  let signup = false;
  $('modeBtn').onclick = () => {
    signup = !signup;
    $('loginBtn').textContent = signup ? '계정 만들기' : '로그인';
    $('modeBtn').textContent = signup ? '이미 계정이 있어요 · 로그인' : '처음이에요 · 계정 만들기';
    $('pw').autocomplete = signup ? 'new-password' : 'current-password';
    $('name').hidden = !signup; $('name').required = signup;
    $('loginErr').textContent = '';
  };
  $('loginForm').onsubmit = async e => {
    e.preventDefault();
    const email = $('email').value.trim(), pw = $('pw').value;
    $('loginBtn').disabled = true; $('loginErr').textContent = '';
    try {
      if (signup){
        signupName = $('name').value.trim().slice(0, 20);
        await A.createUserWithEmailAndPassword(auth, email, pw);
      } else await A.signInWithEmailAndPassword(auth, email, pw);
      $('pw').value = '';
    } catch (err) {
      $('loginErr').textContent = AUTH_MSG[err.code] || ('로그인하지 못했어요 (' + err.code + ')');
    } finally { $('loginBtn').disabled = false; }
  };
}

/* 화면 전환: 로그인 / 승인 대기 / 앱 */
function showScreen(name){
  $('login').hidden = name !== 'login';
  $('wait').hidden = name !== 'wait';
  $('app').hidden = name !== 'app';
  if (name === 'app') render();
}
const WAIT_TEXT = {
  loading: ['확인 중…', '잠시만 기다려 주세요.'],
  pending: ['승인 대기 중', '가입 신청이 접수됐어요. 관리자가 승인하면 이 화면이 자동으로 캘린더로 바뀌어요.'],
  rejected: ['사용 권한이 없어요', '이 계정은 아직 사용할 수 없어요. 관리자에게 문의해 주세요.'],
  setup: ['준비 중이에요', '관리자가 팀 사용 설정을 아직 마치지 않았어요. 관리자에게 알려 주세요.'],
};
function showWait(kind, email, code){
  const [t, m] = WAIT_TEXT[kind] || WAIT_TEXT.pending;
  $('waitTitle').textContent = t;
  $('waitMsg').textContent = code ? `${m} (오류: ${code})` : m;
  $('waitEmail').textContent = email || '';
  showScreen('wait');
}

/* 마스터·보기 전용 상태 */
function setMaster(on){
  isMaster = on;
  document.body.classList.toggle('is-master', on);
  if (!on){ team = []; renderMenu(); }
}
function memberName(uid){
  const m = team.find(x => x.uid === uid);
  return m ? (m.name || m.email) : '팀원';
}
function setReadOnly(on, name){
  readOnly = on;
  document.body.classList.toggle('readonly', on);
  $('viewBanner').hidden = !on;
  $('viewName').textContent = name || '';
  noteEl.contentEditable = on ? 'false' : 'true';
  if (on){ $('addInput').blur(); noteEl.blur(); }
  renderMenu();
}

/* 알림 표시: ☰ 버튼의 빨간 숫자 + 브라우저 탭 제목 + (설치한 앱이면) 앱 아이콘 숫자 */
const BASE_TITLE = document.title;
function setAlert(n){
  document.querySelectorAll('.menu-badge').forEach(b => { b.hidden = !n; b.textContent = n > 99 ? '99+' : n; });
  document.querySelectorAll('.menu-btn').forEach(b => b.classList.toggle('alert', !!n));
  document.title = n ? `(${n}) ${BASE_TITLE}` : BASE_TITLE;
  try {
    if (n && navigator.setAppBadge) navigator.setAppBadge(n).catch(() => {});
    else if (!n && navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
  } catch (e) {}
}

/* ☰ 메뉴 (마스터 전용): 내 캘린더 · 팀원 캘린더 보기 · 가입 승인 */
function openMenu(){ if (!isMaster) return; renderMenu(); $('menuWrap').hidden = false; }
function closeMenu(){ $('menuWrap').hidden = true; }
function renderMenu(){
  const pending = team.filter(m => m.status === 'pending');
  const approved = team.filter(m => m.status === 'approved');
  const blocked = team.filter(m => m.status === 'rejected');
  setAlert(isMaster ? pending.length : 0);
  if ($('menuWrap').hidden && !isMaster) return;
  const viewing = backend && backend.viewing ? backend.viewing() : null;
  const byName = (a, b) => (a.name || a.email).localeCompare(b.name || b.email, 'ko');
  const who = m => `<span class="mi-txt"><b>${esc(m.name || m.email)}</b><small>${esc(m.email)}</small></span>`;
  const row = (m, btns, viewable) => `<div class="mi${viewable && viewing === m.uid ? ' on' : ''}"${viewable ? ` data-act="view" data-uid="${esc(m.uid)}" role="button" tabindex="0"` : ''}>${who(m)}<span class="mi-btns">${btns}</span></div>`;
  const btn = (uid, status, label, cls = '') => `<button class="mb ${cls}" data-act="member-status" data-uid="${esc(uid)}" data-status="${status}">${label}</button>`;
  let h = `<div class="mi${!readOnly ? ' on' : ''}" data-act="view-me" role="button" tabindex="0"><span class="mi-txt"><b>내 캘린더</b><small>마스터</small></span></div>`;
  if (teamError) h += `<p class="menu-err">${esc(teamError)}</p>`;
  if (pending.length){
    h += `<div class="menu-sec">승인 대기 <em class="hot">${pending.length}</em></div>`;
    h += pending.sort(byName).map(m => row(m, btn(m.uid, 'approved', '승인', 'pri') + btn(m.uid, 'rejected', '거절', 'ghost'))).join('');
  }
  h += `<div class="menu-sec">팀원 <em>${approved.length}</em></div>`;
  h += approved.length ? approved.sort(byName).map(m => row(m, btn(m.uid, 'rejected', '접근 막기', 'ghost'), true)).join('')
    : `<p class="menu-empty">아직 승인된 팀원이 없어요</p>`;
  if (blocked.length){
    h += `<div class="menu-sec">막힌 계정 <em>${blocked.length}</em></div>`;
    h += blocked.sort(byName).map(m => row(m, btn(m.uid, 'approved', '다시 승인', 'ghost'))).join('');
  }
  h += gcalMenuHTML();
  h += `<p class="menu-foot">팀원은 자기 캘린더만 볼 수 있어요. 팀원 캘린더는 보기만 할 수 있어요.</p>`;
  $('menuBody').innerHTML = h;
}

/* ☰ 메뉴의 구글 캘린더 칸 (내 할 일만 보내요) */
function gcalMenuHTML(){
  const s = gcal.status();
  const b = (act, label, cls = 'ghost') => `<button class="mb ${cls}" data-act="${act}">${label}</button>`;
  const hm = t => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  let msg, btns = '';
  if (!s.configured) msg = '구글 클라우드 연결 설정이 아직 없어요.';
  else if (!s.linked){ msg = '내 할 일만 구글 캘린더의 "투두 캘린더"로 보내요. 팀원 할 일은 보내지 않아요.'; btns = b('gcal-connect', '연결하기', 'pri'); }
  else if (s.running || s.connecting) msg = '구글 캘린더로 보내는 중…';
  else if (s.ready){ msg = s.lastSync ? `연결됨 · ${hm(s.lastSync)}에 보냈어요` : '연결됨'; btns = b('gcal-sync', '지금 보내기') + b('gcal-off', '연결 끊기'); }
  else { msg = '연결이 잠시 끊겼어요. 다시 연결하면 이어서 보내요.'; btns = b('gcal-connect', '다시 연결', 'pri') + b('gcal-off', '연결 끊기'); }
  return `<div class="menu-sec">구글 캘린더</div><div class="gc"><p class="gc-msg">${esc(msg)}</p>`
    + (s.error ? `<p class="menu-err">${esc(s.error)}</p>` : '')
    + (btns ? `<span class="mi-btns">${btns}</span>` : '') + `</div>`;
}
/* 사이드 아래: 연결이 끊겼을 때만 다시 연결 버튼 (마스터) */
function gcalFootHTML(){
  const s = gcal.status();
  if (!isMaster || !s.enabled || !s.configured || !s.linked) return '';
  if (s.running || s.connecting) return `<span class="gc-foot">구글 보내는 중…</span>`;
  if (!s.ready) return `<button data-act="gcal-connect" class="gc-foot-btn" title="구글 캘린더로 다시 보내기">구글 캘린더 다시 연결</button>`;
  return '';
}

/* ════════ 렌더 ════════ */
function requestRender(){
  if (editing || (drag && drag.on)){ dirty = true; return; }
  render();
}
function render(){ dirty = false; renderGrid(); renderSide(); }

function pillHTML(t, o = {}){
  return `<div class="pill${t.done ? ' done' : ''}${t.imp ? ' imp' : ''}${o.lg ? ' lg' : ''}" data-id="${esc(t.id)}">`
    + `<span class="cb" data-act="toggle" title="완료 체크"></span>`
    + `<span class="tx">${esc(t.text)}</span>`
    + (o.tag ? `<span class="tag">${o.tag}</span>` : '')
    + (o.actions || '') + `</div>`;
}

function renderGrid(){
  const { y, m } = view, t = todayKey();
  $('title').innerHTML = `${m+1}월<span class="yr">${y}</span>`;
  const first = new Date(y, m, 1);
  const start = new Date(y, m, 1 - first.getDay());
  const rows = Math.ceil((first.getDay() + new Date(y, m+1, 0).getDate()) / 7);
  let h = '';
  for (let i = 0; i < rows * 7; i++){
    const d = new Date(start); d.setDate(start.getDate() + i);
    const k = fmt(d), list = byDate(k);
    const cls = ['cell'];
    if (d.getMonth() !== m) cls.push('out');
    if (k === t) cls.push('today');
    if (k === sel) cls.push('sel');
    let items = list.map(x => pillHTML(x)).join('');
    if (list.length) items += `<div class="more" hidden></div>`;
    const dots = list.slice(0, 4).map(x => `<i class="${x.done ? 'd' : x.imp ? 'imp' : ''}"></i>`).join('');
    const left = list.filter(x => !x.done).length;
    h += `<div class="${cls.join(' ')}" data-date="${k}"><div class="dn"><b>${d.getDate()}</b>`
      + (left ? `<span class="left" title="${left}개 남음">${left}<small>개 남음</small></span>` : '')
      + `<button class="add" data-act="add" title="할 일 추가">+</button></div>`
      + `<div class="items">${items}</div><div class="dots">${dots}</div></div>`;
  }
  const g = $('grid');
  g.style.gridTemplateRows = `repeat(${rows}, minmax(var(--rowh), 1fr))`;
  g.innerHTML = h;
  fitCells();
}

/* 칸 높이에 들어가는 만큼만 보여주고 나머지는 "외 N개" */
function fitCells(){
  for (const cell of $('grid').children){
    const items = cell.querySelector('.items');
    if (!items || !items.firstChild) continue;
    if (!items.offsetParent) return;                 // 폰 화면(점 표시)에서는 생략
    const pills = [...items.querySelectorAll('.pill')];
    const more = items.querySelector('.more');
    pills.forEach(p => { p.hidden = false; });
    more.hidden = true;
    const limit = cell.getBoundingClientRect().bottom - 8;
    if (pills[pills.length - 1].getBoundingClientRect().bottom <= limit) continue;
    more.hidden = false; more.textContent = '외 00개';
    const need = more.getBoundingClientRect().height + 4;
    let n = 0;
    while (n < pills.length && pills[n].getBoundingClientRect().bottom + need <= limit) n++;
    pills.forEach((p, i) => { p.hidden = i >= n; });
    more.textContent = `외 ${pills.length - n}개`;
  }
}
new ResizeObserver(() => { if (!(drag && drag.on)) fitCells(); }).observe($('grid'));

function renderSide(){
  const t = todayKey(), d = parse(sel);
  const diff = Math.round((d - parse(t)) / 864e5);
  const title = diff === 0 ? '오늘' : diff === 1 ? '내일' : diff === -1 ? '어제' : `${d.getMonth()+1}월 ${d.getDate()}일`;
  const sub = `${d.getFullYear()}년 ${d.getMonth()+1}월 ${d.getDate()}일 ${DOW[d.getDay()]}요일`;
  const list = byDate(sel), done = list.filter(x => x.done).length;
  const late = tasks.filter(x => !x.done && x.date < t).sort((a, b) => a.date.localeCompare(b.date) || a.order - b.order);
  const del = `<button class="act x" data-act="del" title="삭제">×</button>`;
  // 빨간 동그라미 버튼: 누르면 중요 표시 / 다시 누르면 해제
  const imp = x => `<button class="act imp-btn${x.imp ? ' on' : ''}" data-act="imp" title="${x.imp ? '중요 해제' : '중요 표시'}" aria-label="${x.imp ? '중요 해제' : '중요 표시'}"><i></i></button>`;

  // 입력칸(addForm)은 index.html에 고정돼 있고 다시 그리지 않아요 → 동기화 중에도 키보드·입력 내용 유지
  $('sideHead').innerHTML = `<h2>${title}</h2><div class="sub">${sub}</div>`
    + (list.length ? `<div class="prog"><span><i style="width:${Math.round(done / list.length * 100)}%"></i></span>${done} / ${list.length}</div>` : '');
  $('daySec').dataset.date = sel;
  $('dayCnt').textContent = list.length;
  $('dayList').innerHTML = list.map(x => pillHTML(x, { lg: 1, actions: imp(x) + del })).join('');
  $('lateCnt').textContent = late.length;
  $('lateList').innerHTML = late.length
    ? late.map(x => pillHTML(x, { lg: 1, tag: md(x.date), actions: imp(x) + `<button class="act" data-act="to-today" title="오늘로 옮기기">오늘로</button>` })).join('')
    : `<div class="empty">밀린 일이 없어요</div>`;
  $('sideFoot').innerHTML = `<span class="sync s-${syncState}">${SYNC_LABEL[syncState]}</span>`
    + `<span>${gcalFootHTML()}${backend && backend.signOut ? `<button data-act="logout">로그아웃</button>` : ''}<button data-act="clear">모두 지우기</button></span>`;
}

function select(date, focusInput){
  sel = date;
  const d = parse(date);
  if (d.getFullYear() !== view.y || d.getMonth() !== view.m) view = { y: d.getFullYear(), m: d.getMonth() };
  render();
  if (focusInput) $('addInput').focus();
}
function shiftMonth(n){ const d = new Date(view.y, view.m + n, 1); view = { y: d.getFullYear(), m: d.getMonth() }; renderGrid(); }

/* ════════ 조작 ════════ */
const isTouchUI = () => matchMedia('(hover: none)').matches;

document.addEventListener('click', e => {
  if (suppressClick){ suppressClick = false; return; }
  if (!e.target.closest('.theme')) $('themePop').hidden = true;     // 색상 창 바깥을 누르면 닫기
  if (!backend) return;
  const actEl = e.target.closest('[data-act]');
  const pillEl = e.target.closest('.pill[data-id]');
  const task = pillEl && find(pillEl.dataset.id);
  if (actEl){
    const a = actEl.dataset.act;
    const write = !readOnly;                                         // 팀원 캘린더 보기 중에는 바꾸지 못해요
    if (a === 'toggle' && task && write) backend.update(task.id, { done: !task.done });
    else if (a === 'del' && task && write) backend.remove(task.id);
    else if (a === 'imp' && task && write) backend.update(task.id, { imp: !task.imp });
    else if (a === 'to-today' && task && write) backend.update(task.id, { date: todayKey(), order: Date.now() });
    else if (a === 'add') select(actEl.closest('.cell').dataset.date, write);
    else if (a === 'prev') shiftMonth(-1);
    else if (a === 'next') shiftMonth(1);
    else if (a === 'goto-today') select(todayKey());
    else if (a === 'logout'){ if (confirm('로그아웃할까요?')) backend.signOut(); }
    else if (a === 'logout-now') backend.signOut && backend.signOut();
    else if (a === 'clear' && write){ if (confirm('모든 할 일을 지울까요? 되돌릴 수 없어요.')) backend.clear(); }
    else if (a === 'theme') toggleThemePop();
    else if (a === 'theme-pick') pickTheme(actEl.dataset.theme);
    else if (a === 'bg-pick') pickBg(actEl.dataset.bg);
    else if (a === 'menu') openMenu();
    else if (a === 'menu-close') closeMenu();
    else if (a === 'view'){ backend.view(actEl.dataset.uid); closeMenu(); }
    else if (a === 'view-me'){ backend.viewMe(); closeMenu(); }
    else if (a === 'gcal-connect') gcal.connect();
    else if (a === 'gcal-sync') gcal.syncNow();
    else if (a === 'gcal-off'){ if (confirm('구글 캘린더로 보내기를 멈출까요? 이미 보낸 일정과 "투두 캘린더"는 구글 캘린더에 남아 있어요.')) gcal.disconnect(); }
    else if (a === 'member-status'){
      const m = team.find(x => x.uid === actEl.dataset.uid), st = actEl.dataset.status;
      const label = m ? (m.name || m.email) : '이 계정';
      if (st === 'approved' || confirm(`${label} 님의 접근을 막을까요? 다시 승인하면 다시 쓸 수 있어요.`)) backend.setStatus(actEl.dataset.uid, st);
    }
    return;
  }
  const tx = e.target.closest('.side .pill.lg .tx');
  if (tx){ if (!tx.isContentEditable && !readOnly) startEdit(tx); return; }
  const cell = e.target.closest('.cell[data-date]');
  if (cell) select(cell.dataset.date);
});

/* 추가: 폼 제출 방식 → PC Enter, 아이폰·안드로이드 키보드의 완료/리턴, 동그라미 버튼 모두 동작 */
$('addForm').addEventListener('submit', e => {
  e.preventDefault();
  if (!backend || readOnly) return;
  const inp = $('addInput');
  const v = inp.value.trim().slice(0, MAX_TEXT);
  if (!v){ inp.focus(); return; }
  inp.value = '';
  autoGrow(inp);
  backend.add({ id: uid(), text: v, date: sel, done: false, order: Date.now() });
  inp.focus();   // 동그라미를 눌러 추가해도 키보드가 닫히지 않게
});

/* 여러 줄 입력칸: 내용에 맞춰 높이 자동 조절 */
function autoGrow(el){ el.style.height = 'auto'; el.style.height = el.scrollHeight + 'px'; }
$('addInput').addEventListener('input', e => autoGrow(e.target));

/* ── 노트: 날짜와 상관없이 항상 보이는 메모, 입력을 멈추면 자동 저장 · 굵게 지원 ── */
const noteEl = $('noteInput');
const NOTE_MAX = 20000;
let noteTimer = null, noteRange = null;
function setNoteStatus(s){ $('noteSt').textContent = s; }
function noteSaved(){ setNoteStatus('저장됨'); }

// 저장·불러오기 때 허용하는 것: 글자, 줄바꿈, 줄(div), 굵게(b) — 그 외 태그·속성은 모두 버려요
function cleanInto(src, dst){
  for (const n of src.childNodes){
    if (n.nodeType === 3){ dst.append(n.data); continue; }
    if (n.nodeType !== 1) continue;
    const tag = n.tagName;
    if (/^(SCRIPT|STYLE|TEMPLATE|TITLE|HEAD)$/.test(tag)) continue;
    if (tag === 'BR'){ dst.append(document.createElement('br')); continue; }
    let el = null;
    if (tag === 'B' || tag === 'STRONG' || (tag === 'SPAN' && /bold|[6-9]00/.test(n.style && n.style.fontWeight || ''))) el = document.createElement('b');
    else if (tag === 'DIV' || tag === 'P' || tag === 'LI') el = document.createElement('div');
    if (el){ cleanInto(n, el); dst.append(el); } else cleanInto(n, dst);
  }
}
// 저장된 노트를 화면용으로 바꿀 때 브라우저 HTML 해석기를 쓰지 않고 직접 읽어요 (허용 태그 외에는 실행·로드될 틈이 없게)
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };
function parseNote(html){
  const box = document.createElement('div');
  const stack = [box];
  const re = /<(\/?)([a-zA-Z]+)\b[^>]*>|[^<]+|</g;
  let m;
  while ((m = re.exec(html))){
    const top = stack[stack.length - 1];
    if (!m[2]){ top.append(m[0].replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, k) => ENT[k])); continue; }
    const tag = m[2].toLowerCase(), close = !!m[1];
    const kind = tag === 'br' ? 'br' : (tag === 'b' || tag === 'strong') ? 'b' : (tag === 'div' || tag === 'p') ? 'div' : null;
    if (!kind) continue;                                   // 그 외 태그는 버림
    if (kind === 'br'){ if (!close) top.append(document.createElement('br')); continue; }
    if (!close){ const el = document.createElement(kind); top.append(el); stack.push(el); continue; }
    for (let i = stack.length - 1; i > 0; i--){            // 닫는 태그: 짝이 맞는 곳까지 닫기
      if (stack[i].tagName.toLowerCase() === kind){ stack.length = i; break; }
    }
  }
  return box;
}
function cleanHTML(node){ const box = document.createElement('div'); cleanInto(node, box); return box; }
function escapeHTML(s){ return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function noteToHTML(text){
  if (/<(b|br|div|strong)\b/i.test(text)) return text;            // 굵게 지원 이후 저장된 노트
  return escapeHTML(text).replace(/\n/g, '<br>');                    // 예전 일반 글 노트
}
function serializeNote(){
  if (!noteEl.textContent.trim()) return '';
  return cleanHTML(noteEl).innerHTML;
}
function applyNote(text, force){
  // 내가 쓰는 중일 때는 다른 기기 내용으로 덮어쓰지 않아요
  if (!force && (document.activeElement === noteEl || noteTimer)) return;
  const box = parseNote(noteToHTML(text || ''));
  if (noteEl.innerHTML !== box.innerHTML) noteEl.replaceChildren(...box.childNodes);
}
function flushNote(){
  if (!noteTimer) return;
  clearTimeout(noteTimer); noteTimer = null;
  const html = serializeNote();
  if (html.length > NOTE_MAX){ setNoteStatus('노트가 너무 길어 저장하지 못했어요'); return; }
  if (backend) backend.saveNote(html);
}
noteEl.addEventListener('input', () => {
  // 다 지웠을 때 남는 빈 줄바꿈을 치워서 안내 문구가 다시 보이게
  if (!noteEl.textContent && noteEl.querySelectorAll('br').length <= 1 && !noteEl.querySelector('div')) noteEl.replaceChildren();
  setNoteStatus('입력 중…');
  clearTimeout(noteTimer);
  noteTimer = setTimeout(flushNote, 700);
});
// 붙여넣기·끌어넣기는 글자만 (다른 곳의 서식·이미지는 안 들어와요)
noteEl.addEventListener('paste', e => {
  e.preventDefault();
  document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
});
noteEl.addEventListener('drop', e => e.preventDefault());
noteEl.addEventListener('blur', flushNote);
addEventListener('pagehide', flushNote);
document.addEventListener('visibilitychange', () => { if (document.hidden) flushNote(); });

// 굵게 버튼 (PC는 Ctrl+B / ⌘+B 도 돼요)
const boldBtn = $('noteBold');
document.addEventListener('selectionchange', () => {
  const s = getSelection();
  const inNote = s.rangeCount && noteEl.contains(s.anchorNode);
  if (inNote) noteRange = s.getRangeAt(0).cloneRange();
  boldBtn.classList.toggle('on', !!inNote && document.queryCommandState('bold'));
});
boldBtn.addEventListener('pointerdown', e => e.preventDefault());   // 버튼을 눌러도 글 선택이 풀리지 않게
boldBtn.addEventListener('mousedown', e => e.preventDefault());
boldBtn.addEventListener('click', () => {
  const s = getSelection();
  if (!(s.rangeCount && noteEl.contains(s.anchorNode))){
    noteEl.focus();
    s.removeAllRanges();
    if (noteRange && noteEl.contains(noteRange.startContainer)) s.addRange(noteRange);
    else { const r = document.createRange(); r.selectNodeContents(noteEl); r.collapse(false); s.addRange(r); }
  }
  document.execCommand('bold');
  boldBtn.classList.toggle('on', document.queryCommandState('bold'));
});

/* 줄바꿈 넣기 (Alt+Enter용) */
function insertNewline(el){
  if (el.isContentEditable){ document.execCommand('insertText', false, '\n'); return; }
  el.setRangeText('\n', el.selectionStart, el.selectionEnd, 'end');
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

/* Enter 처리: PC는 Enter=완료, Shift/Alt+Enter=줄바꿈 · 폰은 리턴=줄바꿈 (등록은 동그라미 버튼) */
function enterAction(e){
  if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return 'none';
  if (e.altKey){ e.preventDefault(); insertNewline(e.target); return 'none'; }
  if (e.shiftKey || isTouchUI()) return 'none';
  e.preventDefault();
  return 'submit';
}

document.addEventListener('keydown', e => {
  if (e.key === 'Escape'){ closeMenu(); $('themePop').hidden = true; }
  if (!backend) return;
  if (e.target.id === 'addInput'){
    if (enterAction(e) === 'submit') $('addForm').requestSubmit();
    else if (e.key === 'Escape') e.target.blur();
    return;
  }
  if (e.target.isContentEditable || /INPUT|TEXTAREA/.test(e.target.tagName) || $('app').hidden) return;
  if (e.key === 'ArrowLeft') shiftMonth(-1);
  else if (e.key === 'ArrowRight') shiftMonth(1);
  else if (e.key === 't' || e.key === 'T') select(todayKey());
  else if ((e.key === 'n' || e.key === 'N') && !readOnly){ e.preventDefault(); $('addInput').focus(); }
});

/* 수정: 사이드바의 할 일 글자를 누르면 바로 수정 (끝내기: Enter 또는 다른 곳 클릭, 취소: Esc) */
function startEdit(tx){
  const task = find(tx.closest('.pill').dataset.id);
  if (!task) return;
  editing = true;
  try { tx.contentEditable = 'plaintext-only'; } catch (err) { tx.contentEditable = 'true'; }
  if (!tx.isContentEditable) tx.contentEditable = 'true';
  tx.spellcheck = false;
  tx.focus();
  const r = document.createRange(); r.selectNodeContents(tx); r.collapse(false);   // 커서를 글 끝에
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  let cancelled = false, finished = false;
  tx.onkeydown = ev => {
    if (enterAction(ev) === 'submit') tx.blur();
    else if (ev.key === 'Escape'){ cancelled = true; tx.blur(); }
  };
  tx.onblur = () => {
    if (finished) return; finished = true;
    editing = false;
    const v = tx.innerText.replace(/ /g, ' ').trim().slice(0, MAX_TEXT);
    if (!cancelled && v && v !== task.text) backend.update(task.id, { text: v });
    render();
  };
}

/* 드래그로 날짜 이동: 마우스는 바로, 터치는 길게 눌러서 */
document.addEventListener('pointerdown', e => {
  if (e.button !== 0 || !backend || readOnly) return;
  const p = e.target.closest('.pill[data-id]');
  if (!p || e.target.closest('[data-act]') || e.target.isContentEditable) return;
  const r = p.getBoundingClientRect();
  drag = { id: p.dataset.id, el: p, sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY,
           ox: e.clientX - r.left, oy: e.clientY - r.top, w: r.width, on: false, target: null,
           touch: e.pointerType !== 'mouse' };
  if (drag.touch){
    const d = drag;
    d.timer = setTimeout(() => {
      if (drag !== d || d.on) return;
      startDrag(); moveDrag();
      if (navigator.vibrate) navigator.vibrate(12);
    }, 380);
  }
});
document.addEventListener('pointermove', e => {
  if (!drag) return;
  drag.x = e.clientX; drag.y = e.clientY;
  if (!drag.on){
    const dist = Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy);
    if (drag.touch){ if (dist > 8){ clearTimeout(drag.timer); drag = null; } return; }
    if (dist < 5) return;
    startDrag();
  }
  moveDrag();
});
document.addEventListener('touchmove', e => { if (drag && drag.on) e.preventDefault(); }, { passive: false });
document.addEventListener('contextmenu', e => { if (e.target.closest('.pill[data-id]')) e.preventDefault(); });
document.addEventListener('pointerup', () => endDrag(true));
document.addEventListener('pointercancel', () => endDrag(false));

function startDrag(){
  drag.on = true;
  const c = drag.el.cloneNode(true);
  c.classList.add('lifted', 'floating');
  c.style.width = drag.w + 'px';
  document.body.appendChild(c);
  drag.clone = c;
  drag.el.classList.add('ghost');
  document.body.classList.add('dragging');
  getSelection().removeAllRanges();
  requestAnimationFrame(autoScroll);
}
function moveDrag(){
  drag.clone.style.left = (drag.x - drag.ox) + 'px';
  drag.clone.style.top = (drag.y - drag.oy) + 'px';
  const under = document.elementFromPoint(drag.x, drag.y);
  const t = under && under.closest('.cell[data-date], [data-drop][data-date]');
  if (t !== drag.target){
    if (drag.target) drag.target.classList.remove('drop');
    if (t) t.classList.add('drop');
    drag.target = t;
  }
  placeInsertLine(t && t.id === 'daySec');
}

/* 사이드바 할 일 목록 안에서 놓을 자리 계산 + 가로선 표시 */
function placeInsertLine(on){
  const list = $('dayList');
  const pills = on ? [...list.querySelectorAll('.pill[data-id]')].filter(p => p.dataset.id !== drag.id) : [];
  if (!on || !pills.length){
    drag.before = undefined;
    if (drag.line) drag.line.hidden = true;
    return;
  }
  let i = pills.findIndex(p => { const r = p.getBoundingClientRect(); return drag.y < r.top + r.height / 2; });
  if (i < 0) i = pills.length;
  drag.before = i < pills.length ? pills[i].dataset.id : null;        // null = 맨 끝
  const lr = list.getBoundingClientRect();
  const y = i < pills.length ? pills[i].getBoundingClientRect().top - 3 : pills[pills.length - 1].getBoundingClientRect().bottom + 3;
  if (!drag.line){ drag.line = document.createElement('div'); drag.line.className = 'ins-line'; document.body.appendChild(drag.line); }
  Object.assign(drag.line.style, { left: lr.left + 'px', width: lr.width + 'px', top: (y - 1) + 'px' });
  drag.line.hidden = false;
}

/* 놓은 자리에 맞는 순서값: 같은 묶음(미완료/완료) 안에서 앞뒤 항목 사이 */
function orderAt(task, date, beforeId){
  const shown = byDate(date).filter(x => x.id !== task.id);
  const idx = beforeId == null ? shown.length : shown.findIndex(x => x.id === beforeId);
  const at = idx < 0 ? shown.length : idx;
  const group = shown.filter(x => x.done === task.done);
  const k = shown.slice(0, at).filter(x => x.done === task.done).length;
  const prev = group[k - 1], next = group[k];
  if (prev && next) return (prev.order + next.order) / 2;
  if (prev) return prev.order + 1;
  if (next) return next.order - 1;
  return Date.now();
}
function autoScroll(){
  if (!drag || !drag.on) return;
  const H = innerHeight, edge = 70;
  const v = drag.y < edge ? -(edge - drag.y) / 4 : drag.y > H - edge ? (drag.y - (H - edge)) / 4 : 0;
  if (v){ scrollBy(0, v); moveDrag(); }
  requestAnimationFrame(autoScroll);
}
function endDrag(commit){
  const d = drag; drag = null;
  if (!d) return;
  clearTimeout(d.timer);
  if (!d.on) return;
  suppressClick = true; setTimeout(() => { suppressClick = false; }, 0);
  d.clone.remove(); d.el.classList.remove('ghost');
  document.body.classList.remove('dragging');
  if (d.target) d.target.classList.remove('drop');
  if (d.line) d.line.remove();
  const task = find(d.id);
  if (commit && d.target && task){
    const date = d.target.dataset.date;
    if (d.before !== undefined){
      // 사이드바 목록 위에 놓음: 그 자리로 (다른 날짜에서 왔으면 날짜도 바꿈)
      const order = orderAt(task, date, d.before);
      if (task.date !== date || order !== task.order) backend.update(task.id, task.date !== date ? { date, order } : { order });
    } else if (task.date !== date){
      backend.update(task.id, { date, order: Date.now() });
    }
  }
  render();
}

/* 자정이 지나면 오늘·밀린 일 갱신, 온라인 상태 변화 반영 */
setInterval(() => {
  const t = todayKey();
  if (t !== lastToday){ if (sel === lastToday) sel = t; lastToday = t; requestRender(); }
}, 60000);
addEventListener('online', () => { if (syncState === 'offline') syncState = 'connecting'; requestRender(); });
addEventListener('offline', () => { if (syncState !== 'local') syncState = 'offline'; requestRender(); });

/* ════════ 색상 테마 (10가지) ════════
   배경(어둡게·흰색·연한 색)과 색 계열을 고를 수 있어요. 사람마다 따로 저장돼요. */
const THEME_KEY = 'todo-calendar-theme';
const THEMES = [
  { id: 'graphite', name: '그라파이트', h: 225, s: 12, bs: 4 },
  { id: 'slate',    name: '슬레이트',   h: 212, s: 38, bs: 10 },
  { id: 'blue',     name: '블루',       h: 218, s: 70, bs: 14 },
  { id: 'indigo',   name: '인디고',     h: 238, s: 66, bs: 14 },
  { id: 'purple',   name: '퍼플',       h: 268, s: 58, bs: 13 },
  { id: 'pink',     name: '핑크',       h: 330, s: 62, bs: 12 },
  { id: 'coral',    name: '코랄',       h: 8,   s: 70, bs: 11 },
  { id: 'amber',    name: '앰버',       h: 36,  s: 72, bs: 11 },
  { id: 'green',    name: '그린',       h: 140, s: 38, bs: 9 },
  { id: 'teal',     name: '틸',         h: 176, s: 46, bs: 11 },
];
let themeId = 'graphite', bgId = 'dark';
/* 배경 3가지: 어둡게 · 흰색 · 연한 색(고른 색 계열이 살짝 비치는 밝은 배경) */
const BGS = [
  { id: 'dark',  name: '어둡게' },
  { id: 'white', name: '흰색' },
  { id: 'soft',  name: '연한 색' },
];
function themeVars(t, bg){
  const { h, s, bs } = t, hs = (sat, l, a) => a == null ? `hsl(${h} ${sat}% ${l}%)` : `hsl(${h} ${sat}% ${l}% / ${a})`;
  if (bg === 'dark') return {
    '--bg': hs(bs, 9), '--side': hs(bs + 1, 7.5), '--cell': hs(bs, 11.8), '--cell-hover': hs(bs + 1, 13.6), '--cell-out': hs(bs, 9.8),
    '--line': hs(bs, 16.4), '--line2': hs(bs, 24.5), '--pill': hs(bs + 1, 17.4), '--pill-hover': hs(bs + 1, 21), '--pill-done': hs(bs, 13),
    '--accent': hs(s, 71), '--accent-soft': hs(s, 71, .38), '--drop': hs(bs + 8, 15.5),
    '--today-bg': hs(Math.round(s * .75), 86), '--today-fg': hs(bs, 9),
    '--text': '#e4e4e7', '--muted': '#8c8c94', '--faint': '#5d5d65', '--strong': '#f1f2f4',
    '--danger': '#d6a3a3', '--toast': '#2a2a2f', '--toast-fg': '#e4e4e7', '--shadow': 'rgba(0,0,0,.55)', '--imp': '#f26b6b', '--scheme': 'dark',
  };
  // 밝은 배경: 흰색은 거의 무채색, 연한 색은 고른 색 계열을 조금 더 입혀요
  const soft = bg === 'soft', tint = soft ? Math.min(bs * 3 + 10, 45) : Math.round(bs * 1.5);
  // 흰색: 흰 바탕 위에 아주 옅은 회색 칸 / 연한 색: 옅게 물든 바탕 위에 밝은 칸
  const L = soft
    ? { bg: 95, side: 93, cell: 98.5, hover: 97, out: 96, line: 88, line2: 80, pill: 92, pillH: 88.5, done: 95.5 }
    : { bg: 100, side: 98, cell: 97, hover: 94.5, out: 98.6, line: 90, line2: 82, pill: 91.5, pillH: 87.5, done: 94 };
  const as = Math.max(s, 18);
  return {
    '--bg': hs(tint, L.bg), '--side': hs(tint, L.side), '--cell': hs(tint, L.cell), '--cell-hover': hs(tint + 6, L.hover), '--cell-out': hs(tint, L.out),
    '--line': hs(tint, L.line), '--line2': hs(tint, L.line2), '--pill': hs(tint + 8, L.pill), '--pill-hover': hs(tint + 10, L.pillH), '--pill-done': hs(tint, L.done),
    '--accent': hs(as, 44), '--accent-soft': hs(as, 44, .35), '--drop': hs(as, 92),
    '--today-bg': hs(Math.round(Math.max(s, 14) * .8), 30), '--today-fg': '#ffffff',
    '--text': hs(Math.min(bs, 14), 13), '--muted': hs(Math.min(bs, 10), 42), '--faint': hs(Math.min(bs, 8), 63), '--strong': hs(Math.min(bs, 14), 5),
    '--danger': '#b4474a', '--toast': hs(Math.min(bs, 14), 16), '--toast-fg': '#f4f4f5', '--shadow': 'rgba(20,22,40,.16)', '--imp': '#d92d2d', '--scheme': 'light',
  };
}
function applyTheme(value, fromServer){
  const [cid, bid] = String(value || '').split('.');
  const t = THEMES.find(x => x.id === cid) || THEMES[0];
  const b = BGS.find(x => x.id === bid) || BGS[0];
  themeId = t.id; bgId = b.id;
  const root = document.documentElement, vars = themeVars(t, b.id);
  Object.entries(vars).forEach(([k, v]) => root.style.setProperty(k, v));
  root.style.colorScheme = vars['--scheme'];
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = getComputedStyle(root).getPropertyValue('--bg').trim() || '#161618';
  try { localStorage.setItem(THEME_KEY, themeValue()); } catch (e) {}
  if (!$('themePop').hidden) renderThemePop();
  return t;
}
// 저장 형식: "blue" (어두운 배경) 또는 "blue.white" — 보안 규칙(20자 이하)을 바꾸지 않아도 돼요
function themeValue(){ return bgId === 'dark' ? themeId : `${themeId}.${bgId}`; }
function renderThemePop(){
  const cur = THEMES.find(x => x.id === themeId) || THEMES[0];
  const sw = t => bgId === 'dark' ? `hsl(${t.h} ${t.s}% 71%)` : `hsl(${t.h} ${Math.max(t.s, 18)}% 44%)`;
  const bgSw = { dark: '#1d1d20', white: '#ffffff', soft: `hsl(${cur.h} ${Math.min(cur.bs * 3 + 10, 45)}% 92%)` };
  $('themePop').innerHTML = `<div class="tp-h">배경</div><div class="tp-grid tp-bg">`
    + BGS.map(b => `<button class="tp${b.id === bgId ? ' on' : ''}" data-act="bg-pick" data-bg="${b.id}" title="${b.name}">`
      + `<i class="sq" style="background:${bgSw[b.id]}"></i><span>${b.name}</span></button>`).join('')
    + `</div><div class="tp-h">색상</div><div class="tp-grid">`
    + THEMES.map(t => `<button class="tp${t.id === themeId ? ' on' : ''}" data-act="theme-pick" data-theme="${t.id}" title="${t.name}">`
      + `<i style="background:${sw(t)}"></i><span>${t.name}</span></button>`).join('')
    + `</div>`;
}
function toggleThemePop(){
  const p = $('themePop');
  if (p.hidden) renderThemePop();
  p.hidden = !p.hidden;
}
function pickTheme(id){
  applyTheme(`${id}.${bgId}`);
  if (backend && backend.saveTheme) backend.saveTheme(themeValue());
}
function pickBg(id){
  applyTheme(`${themeId}.${id}`);
  if (backend && backend.saveTheme) backend.saveTheme(themeValue());
}
try { applyTheme(localStorage.getItem(THEME_KEY) || 'graphite'); } catch (e) { applyTheme('graphite'); }

/* ════════ 시작 ════════ */
if ('serviceWorker' in navigator && location.protocol.startsWith('http')){
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
// 개발용: 내 PC(localhost)에서 ?local 을 붙이면 Firebase 없이 화면만 테스트
const devLocal = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && new URLSearchParams(location.search).has('local');
const configured = !devLocal && firebaseConfig && firebaseConfig.apiKey && !firebaseConfig.apiKey.startsWith('YOUR');
// 개발용(내 PC ?local 에서만): 화면 점검용 손잡이
if (devLocal) window.__dev = { gcal, gcalMenuHTML, dailyMissing, setMaster, setReadOnly, renderMenu, showWait, showScreen, setTeam: t => { team = t; renderMenu(); } };
(async () => {
  if (!configured){ backend = localBackend(); showScreen('app'); return; }
  try { backend = await firebaseBackend(); }
  catch (e) {
    console.error(e);
    showScreen('login');
    $('loginErr').textContent = '서버에 연결하지 못했어요. 인터넷 연결 후 다시 열어 주세요.';
    $('loginBtn').disabled = true;
  }
})();
