/* KSH 프로그램 보드 — 화면 로직 (서버 버전). client.js가 로그인·데이터 로드 후 이 파일을 불러온다. */
/* ============ data & state ============ */
const BASE = window.KSH_DATA;
const PEOPLE = new Map(BASE.people.map(p => [p.id, p]));
let SESSIONS = [];
let SMAP = new Map();
const ROLE_KO = { lecture: '강의', panel: '패널', judge: '심사', heading: '', chair: '좌장', organizer: '담당' };
const STATUS_KO = { confirmed: '확정', pending: '미정', replaced: '교체됨', declined: '거절' };
let EDITS = { slots: {}, notes: {}, people: {}, log: [], cases: {}, pedits: {}, records: [], plog: [] };
let db = null, dbDoc = null, dbMode = 'connecting';
let addedCounter = 0;

function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function T(t) { return esc(t).replace(/\s*\[Eng\]/gi, ' <span class="eng">ENG</span>'); }
function person(pid) { return PEOPLE.get(pid) || null; }
const BASEP = BASE.people.map(p => p);
function councilLabel(p) { const a = p.council_from, b = p.council_to; return '평의원' + (a || b ? ` ${a || ''}–${b || ''}` : ''); }
function computeTags(p) { const t = []; if (p.officer) t.push('임원'); if ((p.committees || []).length) t.push('위원회'); if ((p.working_groups || []).length) t.push('연구회임원'); if (p.winter_school) t.push(`WS${p.winter_school.기수}기`); if (p.council) t.push('평의원'); if (p.elder) t.push('원로'); return t; }
function applyPeople() {
  PEOPLE.clear(); const recs = {};
  (EDITS.records || []).forEach(r => { if (r.kind !== 'decline') (recs[r.pid] = recs[r.pid] || []).push({ src: '직접 입력', event: r.event, date: r.date, session: r.session, role: r.role, title: r.title, _rid: r.id, _by: r.by }); });
  for (const m of MEETINGS.values()) {
    if (m.status !== 'archived') continue; const src = m.type === 'spring' ? '춘계' : '추계';
    const add = (pid, role, s, title, time) => { if (pid) (recs[pid] = recs[pid] || []).push({ src, event: m.short, date: (m.days.find(d => d.n === s.day) || {}).date || '', session: s.title, role, title: title || '', room: s.room, time: time || '' }); };
    for (const s of m.sessions || []) {
      add(s.organizer_pid, '담당', s); (s.chairs || []).forEach(c => { if (c.status === 'confirmed') add(c.pid, '좌장', s); });
      (s.items || []).forEach(it => { const role = { lecture: '강의', panel: '패널', judge: '심사' }[it.type]; if (role) (it.speakers || []).forEach(sp => { if (sp.status === 'confirmed') add(sp.pid, role, s, role === '강의' ? it.title : '', it.time_start ? `${it.time_start}-${it.time_end}` : ''); }); });
    }
  }
  for (const p of [...BASEP, ...Object.values(EDITS.people || {})]) {
    const e = { ...p, ...((EDITS.pedits || {})[p.id] || {}) };
    e.history = [...(recs[p.id] || []), ...(p.history || [])].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    e.tags = computeTags(e); if ((p.declines || []).length) e.tags.push('거절이력');
    PEOPLE.set(e.id, e);
  }
}
function personLabel(p) { return p ? `${p.name}${p.aff ? '(' + p.aff + ')' : ''}` : ''; }
function slotKey(sid, i) { return `${sid}__${i}`; }

/* effective speakers for a slot (base or edited) */
function slotSpeakers(s, i) { return i === 'c' ? (s.chairs || []) : ((s.items[i] || {}).speakers || []); }
function isEdited() { return false; }

/* current load per person, from effective state */
let LOAD = new Map();
function rebuildLoad() {
  applyPeople();
  LOAD = new Map();
  const push = (pid, e) => { if (!pid) return; if (!LOAD.has(pid)) LOAD.set(pid, []); LOAD.get(pid).push(e); };
  for (const s of SESSIONS) {
    if (s.organizer_pid) push(s.organizer_pid, { sid: s.id, role: '담당', session: s.title, day: s.day, room: s.room, time: `${s.time_start}-${s.time_end}`, status: 'confirmed' });
    slotSpeakers(s, 'c').forEach(c => push(c.pid, { sid: s.id, role: '좌장', session: s.title, day: s.day, room: s.room, time: `${s.time_start}-${s.time_end}`, status: c.status }));
    s.items.forEach((it, i) => slotSpeakers(s, i).forEach(sp => push(sp.pid, { sid: s.id, role: ROLE_KO[it.type] || it.type, session: s.title, title: it.title, day: s.day, room: s.room, time: it.time_start ? `${it.time_start}-${it.time_end}` : `${s.time_start}-${s.time_end}`, status: sp.status })));
  }
}
function activeLoad(pid) { return (LOAD.get(pid) || []).filter(l => l.status !== 'replaced' && l.status !== 'declined'); }

/* ============ persistence (db capability) ============ */
function setSync(mode, text) { text = text.replace('이 세션에서만 유지', '서버 연결 안 됨'); dbMode = mode; const el = document.getElementById('sync'); el.className = 'sync ' + (mode === 'ok' ? 'ok' : mode === 'local' ? 'local' : ''); el.querySelector('span').textContent = text; }
let dbMeet = false;
async function initDb() {
  db = window.KSH_STORE || null;  // client.js가 만든 서버 저장소
  if (!db) { setSync('local', '저장 안 됨 · 이 세션에서만 유지'); return; }
  dbDoc = db.doc('program/edits');
  dbDoc.onSnapshot(snap => {
    if (snap.exists) { const d = JSON.parse(JSON.stringify(snap.data())); EDITS = { ...d, slots: d.slots || {}, notes: d.notes || {}, people: d.people || {}, log: d.log || [], cases: d.cases || {}, pedits: d.pedits || {}, records: d.records || [], plog: d.plog || [] }; }
    setSync('ok', snap.metadata.hasPendingWrites ? '저장 중…' : '공유 저장됨');
    refreshMeetings(); rebuildLoad(); render();
  }, err => { setSync('local', '저장 불가 (' + err.code + ')'); });
  db.collection('meetings').onSnapshot(snap => {
    MDOCS = new Map(snap.docs.map(d => [d.id, JSON.parse(JSON.stringify(d.data()))]));
    refreshMeetings(); rebuildLoad(); render();
  }, err => { setSync('local', '저장 불가 (' + err.code + ')'); });
}
/* 학회(프로그램·거절 건) 저장 */
async function persist(logText) {
  if (RO()) { toast('종료된 학회는 수정할 수 없습니다 (학회 탭에서 ‘다시 열기’)'); refreshMeetings(); rebuildLoad(); render(); return; }
  return saveMeeting(M, logText);
}
/* 연자 명단(전체 공통) 저장 */
async function persistG(logText) {
  if (logText) { EDITS.plog = EDITS.plog || []; EDITS.plog.unshift({ t: new Date().toISOString(), text: logText }); if (EDITS.plog.length > 300) EDITS.plog.length = 300; }
  rebuildLoad(); render();
  if (!dbDoc) { toast('변경됨 (이 화면에서만 유지)'); return; }
  try { await dbDoc.set(JSON.parse(JSON.stringify(EDITS))); toast('저장됨'); } catch (e) { toast(saveError(e)); }
}
function saveError(e) { return e && e.code === 'conflict' ? '다른 사람이 방금 같은 내용을 수정했습니다. 최신 상태로 바꿨으니 다시 한 번 해 주세요.' : '저장 실패: ' + ((e && (e.message || e.code)) || ''); }
let toastT;
function toast(msg) { let t = document.querySelector('.toast'); if (!t) { t = document.createElement('div'); t.className = 'toast'; document.body.appendChild(t); } t.textContent = msg; clearTimeout(toastT); toastT = setTimeout(() => t.remove(), msg.length > 30 ? 4500 : 1800); }

/* ============ routing ============ */
function go(h) { location.hash = h; }
window.addEventListener('hashchange', render);
function route() {
  const h = location.hash || '#/dash';
  const p = h.replace(/^#\/?/, '').split('/');
  return { view: p[0] || 'dash', a: p[1], b: p[2] };
}
let curDay = 1, baseView = 'dash', baseHash = '#/dash', lastBase = null, lastSheet = null, sheetStack = [];
function closeSheet() { sheetStack.pop(); go(sheetStack.length ? sheetStack[sheetStack.length - 1] : baseHash); }
function render() {
  hidePeek();
  const r = route();
  const isSheet = r.view === 'session' || r.view === 'person';
  const m = document.getElementById('main'), sheet = document.getElementById('sheet');
  const sb = sheet.querySelector('.sheet-body'); const prevScroll = sb ? sb.scrollTop : 0;
  if (isSheet) {
    const h = location.hash; const k = sheetStack.indexOf(h);
    if (k >= 0) sheetStack.length = k + 1; else sheetStack.push(h);
    if (r.view === 'session' && baseView === 'program' && sheetStack.length === 1 && k < 0) { const s = SMAP.get(r.a); if (s) { curDay = s.day; baseHash = '#/program/' + curDay; } }
  } else {
    sheetStack = [];
    baseView = ['dash', 'people', 'log', 'meetings'].includes(r.view) ? r.view : 'program';
    if (baseView === 'program' && r.a) curDay = +r.a;
    baseHash = baseView === 'program' ? '#/program/' + curDay : '#/' + baseView;
  }
  document.querySelectorAll('.tabs button').forEach(b => b.classList.remove('on'));
  const tb = document.getElementById('tab-' + baseView); if (tb) tb.classList.add('on');
  paintBrand();
  m.innerHTML = (RO() && baseView !== 'meetings' && baseView !== 'people' ? `<div class="banner">과거 학회 <b>${esc(M.name)}</b>을(를) 보는 중입니다 · 읽기 전용${activeMeetings().length ? ` <button class="btn small" style="margin-left:8px" onclick="switchMeeting('${activeMeetings()[0].id}')">진행 중 학회(${esc(activeMeetings()[0].name)})로 전환</button>` : ` <button class="btn small" style="margin-left:8px" onclick="go('#/meetings')">학회 목록</button>`}</div>` : '') + (baseView === 'meetings' ? renderMeetings() : baseView === 'dash' ? renderDash() : baseView === 'people' ? renderPeople() : baseView === 'log' ? renderLog() : renderProgram(curDay));
  { const n = RO() ? 0 : cases().filter(c => STATE_INFO[caseState(c)].who === ROLE).length; const bd = document.getElementById('bd-dash'); bd.hidden = !n; bd.textContent = n; }
  if (isSheet) {
    const key = location.hash;
    sheet.innerHTML = `<div class="sheet-bg" onclick="if(event.target===this)closeSheet()"><div class="sheet" role="dialog" aria-modal="true"><button class="sheet-x" onclick="closeSheet()" aria-label="닫기">✕</button><div class="sheet-body">${r.view === 'session' ? renderSession(r.a) : renderPerson(r.a)}</div></div></div>`;
    const fresh = lastSheet !== key;
    sheet.querySelector('.sheet-body').scrollTop = fresh ? 0 : prevScroll; lastSheet = key;
    if (fresh && r.view === 'session' && !RO() && canStruct()) { const ps = SMAP.get(r.a); if (ps && ps.title === TBD_TITLE) setTimeout(() => { if (location.hash === key && !document.getElementById('overlay').innerHTML) editSession(ps.id); }, 0); }
    document.body.style.overflow = 'hidden';
  } else { sheet.innerHTML = ''; lastSheet = null; document.body.style.overflow = ''; }
  if (lastBase !== baseView) window.scrollTo({ top: 0 });
  lastBase = baseView;
}
/* Esc: 맨 위에 떠 있는 창부터 하나씩 닫는다 (계정 창 → 메뉴 → 입력 창 → 세션·연자 창) */
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.isComposing) return;
  const acct = document.getElementById('acct'), ov = document.getElementById('overlay');
  if (acct && acct.innerHTML) { acct.innerHTML = ''; }
  else if (document.querySelector('.menu')) { closeMenu(); }
  else if (ov && ov.innerHTML) { closePicker(); }
  else if (sheetStack.length) { closeSheet(); }
  else return;
  e.preventDefault(); hidePeek();
});

/* ---- hover preview ---- */
let peekEl = null, peekT = null, peekHideT = null, peekSid = null;
function hidePeek() { clearTimeout(peekT); clearTimeout(peekHideT); if (peekEl) { peekEl.remove(); peekEl = null; } peekSid = null; }
function peekNames(sps) { return sps.length ? sps.map(sp => `<span class="${sp.status}">${esc(sp.name)}<span class="muted">${sp.aff ? '(' + esc(sp.aff) + ')' : ''}</span></span>`).join(', ') : ''; }
function peekHtml(s) {
  const dl = dayInfo(s.day).label; const org = s.organizer_pid ? person(s.organizer_pid) : null;
  let h = `<h4>${T(s.title)}</h4><div class="pm num">${dl} ${s.time_start}–${s.time_end} · ${esc(s.room)}${org ? ' · 담당 ' + esc(org.name) : ''}</div>`;
  const ch = slotSpeakers(s, 'c'); if (ch.length) h += `<div class="pr"><div class="lab">좌장</div><div class="pn">${peekNames(ch)}</div></div>`;
  let n = 0;
  s.items.forEach((it, i) => {
    const sps = slotSpeakers(s, i); const lab = it.type === 'lecture' ? `연자${++n}` : it.type === 'panel' ? '패널' : it.type === 'judge' ? '심사' : '';
    const tm = it.time_start ? `<span class="num">${it.time_start}</span>` : '';
    const names = peekNames(sps) || (it.type === 'lecture' ? '<span class="tbd">공석</span>' : '');
    h += `<div class="pr"><div class="lab">${lab}${tm}</div><div>${it.type === 'panel' && /^panel discussion$/i.test(it.title) ? '' : `<div class="pt">${esc(it.title)}</div>`}${names ? `<div class="pn">${names}</div>` : ''}</div></div>`;
  });
  if (!ch.length && !s.items.length) h += `<div class="pr"><div class="lab"></div><div class="muted">등록된 강의·연자 없음</div></div>`;
  return h + `<div class="hint">클릭하면 세션 창이 열립니다</div>`;
}
function showPeek(card) {
  const s = SMAP.get(card.dataset.sid); if (!s || sheetStack.length || document.querySelector('.modal-bg')) return;
  hidePeek(); peekSid = s.id;
  peekEl = document.createElement('div'); peekEl.className = 'peek'; peekEl.innerHTML = peekHtml(s);
  peekEl.onclick = () => go('#/session/' + s.id);
  peekEl.onmouseenter = () => clearTimeout(peekHideT);
  peekEl.onmouseleave = () => { peekHideT = setTimeout(hidePeek, 120); };
  document.body.appendChild(peekEl);
  const r = card.getBoundingClientRect(), w = peekEl.offsetWidth, h = peekEl.offsetHeight, vw = window.innerWidth, vh = window.innerHeight;
  let left = r.right + 6; if (left + w > vw - 8) left = r.left - w - 6; if (left < 8) left = Math.max(8, Math.min(vw - w - 8, r.left));
  let top = Math.max(66, Math.min(r.top, vh - h - 12));
  peekEl.style.left = left + 'px'; peekEl.style.top = top + 'px';
}
document.addEventListener('mouseover', e => {
  const card = e.target.closest && e.target.closest('.card[data-sid]');
  if (card) { clearTimeout(peekHideT); if (peekSid === card.dataset.sid) return; clearTimeout(peekT); peekT = setTimeout(() => showPeek(card), 280); }
});
document.addEventListener('mouseout', e => {
  const card = e.target.closest && e.target.closest('.card[data-sid]'); if (!card) return;
  const to = e.relatedTarget; if (to && (card.contains(to) || (peekEl && peekEl.contains(to)))) return;
  clearTimeout(peekT); peekHideT = setTimeout(hidePeek, 120);
});
window.addEventListener('scroll', hidePeek, { passive: true });

/* ============ 학회(meeting) 모델 ============ */
let MDOCS = new Map(), MEETINGS = new Map(), M = null, CUR = null;
try { CUR = localStorage.getItem('ksh-cur'); } catch (e) { }
const DOW = '일월화수목금토';
function dayLabelOf(date) { const d = new Date(date + 'T00:00:00'); return isNaN(d) ? date : `${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')} (${DOW[d.getDay()]})`; }
function builtinMeeting() {
  const ss = JSON.parse(JSON.stringify(BASE.sessions));
  for (const [k, arr] of Object.entries(EDITS.slots || {})) { const [sid, i] = k.split('__'); const s = ss.find(x => x.id === sid); if (!s) continue; if (i === 'c') s.chairs = arr; else if (s.items[+i]) s.items[+i].speakers = arr; }
  for (const [k, v] of Object.entries(EDITS.notes || {})) { const s = ss.find(x => x.id === k.split('__')[0]); if (s) s.memo = v; }
  return { id: 'hs2026', type: 'fall', name: 'Hypertension Seoul 2026', short: '2026 추계학술대회', date: '2026.11.05 – 11.07', place: 'Conrad Hotel Seoul', theme: (BASE.meta.theme || '').replace(/^Theme:\s*/, ''),
    days: [1, 2, 3].map(n => ({ n, date: `2026-11-0${4 + n}`, label: dayLabelOf(`2026-11-0${4 + n}`) })), rooms: ['Studio 4', 'Room A', 'Room B', 'Room C', 'Room D', 'Studio 8-10'],
    status: 'archived', createdAt: '2026-01-01T00:00:00Z', closedAt: '2026-11-07T09:00:00Z', sessions: ss, cases: JSON.parse(JSON.stringify(EDITS.cases || {})), log: JSON.parse(JSON.stringify(EDITS.log || [])), builtin: true };
}
function meetingsSorted() { return [...MEETINGS.values()].sort((a, b) => (b.days[0] ? b.days[0].date : '').localeCompare(a.days[0] ? a.days[0].date : '')); }
function activeMeetings() { return meetingsSorted().filter(m => m.status === 'active'); }
function refreshMeetings() {
  MEETINGS = new Map([...MDOCS.entries()].map(([k, v]) => [k, v]));
  if (!MEETINGS.has('hs2026')) MEETINGS.set('hs2026', builtinMeeting());
  { const cur = MEETINGS.get(CUR); if (!cur || (cur.status !== 'active' && !pinnedPast && activeMeetings().length)) CUR = (activeMeetings()[0] || meetingsSorted()[0]).id; }  // 진행 중 학회가 있으면 그쪽이 기본 화면
  M = MEETINGS.get(CUR); M.cases = M.cases || {}; M.log = M.log || []; M.sessions = M.sessions || [];
  sortSessions();
  if (!M.days.some(d => d.n === curDay)) curDay = M.days[0] ? M.days[0].n : 1;
}
function sortSessions() {
  const ro = r => { const i = M.rooms.indexOf(r); return i < 0 ? 99 : i; };
  M.sessions.sort((a, b) => a.day - b.day || a.time_start.localeCompare(b.time_start) || ro(a.room) - ro(b.room));
  SESSIONS = M.sessions; SMAP = new Map(SESSIONS.map(s => [s.id, s]));
}
const RO = () => !M || M.status !== 'active';
const canProg = () => !RO();
const canStruct = () => !RO();
function dayInfo(n) { return (M.days.find(d => d.n === n) || { label: '', date: '' }); }
function roomOrder(r) { const i = M.rooms.indexOf(r); return i < 0 ? 99 : i; }
let pinnedPast = false;  // 사용자가 과거 학회를 일부러 열어 둔 상태
function switchMeeting(id, hash) { CUR = id; pinnedPast = (MEETINGS.get(id) || {}).status !== 'active'; try { localStorage.setItem('ksh-cur', id); } catch (e) { } sheetStack = []; refreshMeetings(); rebuildLoad(); if (hash && location.hash !== hash) location.hash = hash; else render(); }
function setSlot(sid, i, arr) { const s = SMAP.get(sid); if (i === 'c') s.chairs = arr; else s.items[+i].speakers = arr; }
function paintBrand() {
  document.getElementById('brand-title').textContent = M.name;
  document.getElementById('brand-sub').textContent = `${M.status === 'active' ? '진행 중' : '과거 학회 · 읽기 전용'} · ${M.date || ''}${M.place ? ' · ' + M.place : ''}`;
  document.body.classList.toggle('ro', RO()); document.body.classList.toggle('staff', !isMe());
}

/* ============ 학회 목록 화면 ============ */
function meetingStats(m) {
  let roles = 0, pending = 0, vacant = 0;
  for (const s of m.sessions || []) {
    const sci = s.category === 'scientific' || s.category === 'working_group';
    const lv = a => a.filter(x => x.status !== 'declined' && x.status !== 'replaced');
    const ch = lv(s.chairs || []); roles += ch.length; pending += ch.filter(x => x.status === 'pending').length; if (sci && !ch.length) vacant++;
    (s.items || []).forEach(it => { const l = lv(it.speakers || []); roles += l.length; pending += l.filter(x => x.status === 'pending').length; if (it.type === 'lecture' && !l.length) vacant++; });
  }
  return { sessions: (m.sessions || []).length, roles, pending, vacant, cases: Object.values(m.cases || {}).filter(c => c.status !== 'resolved').length };
}
function meetingCard(m) {
  const st = meetingStats(m); const cur = m.id === CUR; const act = m.status === 'active';
  return `<div class="mcard ${act ? 'active' : ''} ${cur ? 'cur' : ''}">
    <div class="mc-main"><div class="mc-top"><span class="chip ${m.type === 'spring' ? 'ok' : 'navy'}">${m.type === 'spring' ? '춘계' : '추계'}</span>${act ? '<span class="chip warn">진행 중</span>' : '<span class="chip grey">종료</span>'}${cur ? '<span class="chip info">현재 화면</span>' : ''}</div>
      <h3>${esc(m.name)}</h3><div class="muted num">${esc(m.date || '')}${m.place ? ' · ' + esc(m.place) : ''} · ${m.days.length}일 · 방 ${m.rooms.length}개</div>${m.theme ? `<div class="muted" style="margin-top:2px">${esc(m.theme)}</div>` : ''}</div>
    <div class="mc-stats num"><span><b>${st.sessions}</b>세션</span><span><b>${st.roles}</b>배정</span>${act ? `<span class="${st.pending ? 'w' : ''}"><b>${st.pending}</b>미정</span><span class="${st.vacant ? 'b' : ''}"><b>${st.vacant}</b>공석</span><span class="${st.cases ? 'b' : ''}"><b>${st.cases}</b>거절 진행</span>` : ''}</div>
    <div class="mc-acts"><button class="btn ${act ? 'primary' : ''}" onclick="switchMeeting('${m.id}','#/program')">${act ? '프로그램 작업' : '프로그램 보기'}</button><button class="btn" onclick="switchMeeting('${m.id}','#/log')">수정 이력 ${(m.log || []).length}</button>
      ${act ? `<button class="btn" onclick="editMeeting('${m.id}')">학회 정보</button>` : ''}${isMe() ? (act ? `<button class="btn" onclick="closeMeeting('${m.id}')">학회 종료 처리</button>` : `<button class="btn ghost" onclick="reopenMeeting('${m.id}')">다시 열기</button>`) : ''}</div>
  </div>`;
}
function renderMeetings() {
  const act = activeMeetings(), past = meetingsSorted().filter(m => m.status !== 'active');
  return `<div class="dash-head"><div><h2>지난 학회 · 새 학회</h2><div class="muted">매년 춘계(대한고혈압학회 춘계학술대회)·추계(Hypertension Seoul) 두 번. 새 학회를 만들면 종료 처리할 때까지 그 프로그램에서 계속 작업하고, 종료하면 과거 학회로 넘어가 연자들의 발표 이력에 반영됩니다.</div></div>
    <button class="btn primary" onclick="newMeeting()">+ 새 학회 만들기</button></div>
    <div class="section-t">진행 중인 학회<span class="line"></span></div>
    ${act.length ? `<div class="mlist">${act.map(meetingCard).join('')}</div>` : `<div class="page muted">진행 중인 학회가 없습니다. ‘+ 새 학회 만들기’로 다음 학회 프로그램 구성을 시작하세요.</div>`}
    <div class="section-t" style="margin-top:22px">과거 학회<span class="line"></span></div>
    <div class="mlist">${past.map(meetingCard).join('') || '<div class="muted">없음</div>'}</div>
    <div class="hint" style="margin-top:14px">과거 학회 프로그램은 2022–2025 추계, 2024–2026 춘계 자료가 연자별 발표 이력으로 들어 있습니다. 프로그램 격자 형태로 볼 수 있는 것은 이 보드에서 만들었거나 불러온 학회입니다.</div>`;
}
const MT = { spring: { days: 2, rooms: ['Room A', 'Room B', 'Room C'], name: y => `대한고혈압학회 ${y} 춘계학술대회`, short: y => `${y} 춘계학술대회` }, fall: { days: 3, rooms: ['Room A', 'Room B', 'Room C', 'Room D'], name: y => `Hypertension Seoul ${y}`, short: y => `${y} 추계학술대회` } };
function meetingForm(m) {
  return `<div class="form">
    <label>종류</label><div class="inline"><label class="chk"><input type="radio" name="mt-type" value="spring" ${m.type === 'spring' ? 'checked' : ''} onchange="mtDefaults()">춘계 (보통 2일 · 방 3개)</label><label class="chk"><input type="radio" name="mt-type" value="fall" ${m.type === 'fall' ? 'checked' : ''} onchange="mtDefaults()">추계 (보통 3일 · 방 4개)</label></div>
    <label for="mt-start">시작일</label><div class="inline"><input id="mt-start" type="date" value="${esc(m.days[0] ? m.days[0].date : '')}" onchange="mtDefaults(true)"><span class="muted">부터</span><input id="mt-ndays" type="number" min="1" max="7" value="${m.days.length}" style="width:70px"><span class="muted">일간</span></div>
    <label for="mt-name">학회명</label><input id="mt-name" value="${esc(m.name)}">
    <label for="mt-rooms">방</label><textarea id="mt-rooms" placeholder="한 줄에 하나, 화면 표시 순서대로">${esc(m.rooms.join('\n'))}</textarea>
    <label for="mt-place">장소</label><input id="mt-place" value="${esc(m.place || '')}" placeholder="예: Conrad Hotel Seoul">
    <label for="mt-theme">주제</label><input id="mt-theme" value="${esc(m.theme || '')}">
    ${m._new ? `<label>시간표 틀</label><div id="mt-copy-box"></div>` : ''}
  </div>`;
}
let mtTouched = false;
function mtDefaults(dateOnly) {
  const type = document.querySelector('input[name=mt-type]:checked').value; const start = document.getElementById('mt-start').value; const y = start ? start.slice(0, 4) : String(new Date().getFullYear() + 1);
  if (window._mtNew && !mtTouched) { document.getElementById('mt-name').value = MT[type].name(y); if (!dateOnly) { document.getElementById('mt-ndays').value = MT[type].days; document.getElementById('mt-rooms').value = MT[type].rooms.join('\n'); } }
  const box = document.getElementById('mt-copy-box'); if (!box) return;
  const src = meetingsSorted().find(x => x.type === type && (x.sessions || []).length);
  box.innerHTML = `<div class="inline"><label class="chk"><input type="radio" name="mt-copy" value="" checked>빈 프로그램으로 시작</label>${src ? `<label class="chk"><input type="radio" name="mt-copy" value="${src.id}">‘${esc(src.name)}’ 시간표 틀 복사 (시간·방·세션 종류만, 제목·연자는 비움)</label>` : `<span class="muted">복사할 지난 ${type === 'spring' ? '춘계' : '추계'} 프로그램이 아직 없습니다</span>`}</div>`;
}
function newMeeting() {
  const y = new Date().getMonth() >= 6 ? new Date().getFullYear() + 1 : new Date().getFullYear(); const hasSpring = [...MEETINGS.values()].some(m => m.type === 'spring' && m.name.includes(String(y)));
  const type = hasSpring ? 'fall' : 'spring'; window._mtNew = true; mtTouched = false;
  modalHtml('새 학회 만들기', meetingForm({ _new: true, type, name: MT[type].name(y), days: Array.from({ length: MT[type].days }, () => ({ date: '' })), rooms: MT[type].rooms, place: '', theme: '' }), `<button class="btn" onclick="closePicker()">취소</button><button class="btn primary" onclick="submitMeeting(null)">만들기</button>`);
  document.getElementById('mt-name').addEventListener('input', () => { mtTouched = true; }); mtDefaults(true);
}
function editMeeting(id) { const m = MEETINGS.get(id); window._mtNew = false; modalHtml('학회 정보 수정', meetingForm(m), `<button class="btn" onclick="closePicker()">취소</button><button class="btn primary" onclick="submitMeeting('${id}')">저장</button>`); }
function submitMeeting(id) {
  const g = x => document.getElementById(x).value.trim(); const type = document.querySelector('input[name=mt-type]:checked').value; const start = g('mt-start'); const n = Math.max(1, Math.min(7, parseInt(g('mt-ndays'), 10) || MT[type].days));
  const rooms = g('mt-rooms').split('\n').map(x => x.trim()).filter(Boolean);
  if (!g('mt-name')) { toast('학회명을 입력하세요'); return; } if (!start) { toast('시작일을 입력하세요'); return; } if (!rooms.length) { toast('방을 하나 이상 입력하세요'); return; }
  const days = Array.from({ length: n }, (_, k) => { const d = new Date(start + 'T00:00:00'); d.setDate(d.getDate() + k); const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; return { n: k + 1, date: iso, label: dayLabelOf(iso) }; });
  const y = start.slice(0, 4); const dateText = `${days[0].date.replace(/-/g, '.')} – ${days[n - 1].date.slice(5).replace('-', '.')}`;
  if (id) { const m = MEETINGS.get(id); Object.assign(m, { type, name: g('mt-name'), short: MT[type].short(y), date: dateText, place: g('mt-place'), theme: g('mt-theme'), days, rooms: [...new Set([...rooms, ...m.sessions.map(s => s.room)])] }); closePicker(); saveMeeting(m, '학회 정보 수정'); return; }
  const copy = (document.querySelector('input[name=mt-copy]:checked') || {}).value; let sessions = [];
  if (copy) {
    const src = MEETINGS.get(copy);
    sessions = src.sessions.filter(s => s.day <= n).map((s, k) => { const fixed = !(s.category === 'scientific' || s.category === 'working_group' || s.category === 'plenary'); return { id: 's' + Date.now().toString(36) + k, day: s.day, room: rooms.includes(s.room) ? s.room : rooms[Math.min(src.rooms.filter(r => src.sessions.some(x => x.room === r)).indexOf(s.room), rooms.length - 1)] || rooms[0], time_start: s.time_start, time_end: s.time_end, title: fixed ? s.title.replace(/\[[^\]]*(Pharm|Korea|Labs|Bio|pharm|GSK|YUHAN|Dang|Handok|Boryung|inno)[^\]]*\]/g, '').trim() : (s.category === 'working_group' ? s.title.split(':')[0] + ':' : '(세션 제목 미정)') + (/\[Eng\]/i.test(s.title) ? ' [Eng]' : ''), note: '', description: '', organizer_pid: null, organizer_raw: '', category: s.category, chairs: [], memo: '',
      items: s.items.filter(it => it.type === 'lecture' || it.type === 'panel').map(it => ({ type: it.type, time_start: it.time_start, time_end: it.time_end, title: it.type === 'panel' ? 'Panel Discussion' : '', speakers: [] })) }; });
  }
  const m = { id: 'm' + Date.now().toString(36), type, name: g('mt-name'), short: MT[type].short(y), date: dateText, place: g('mt-place'), theme: g('mt-theme'), days, rooms, status: 'active', createdAt: new Date().toISOString(), sessions, cases: {}, log: [] };
  closePicker(); MDOCS.set(m.id, m); CUR = m.id; try { localStorage.setItem('ksh-cur', m.id); } catch (e) { }
  refreshMeetings(); saveMeeting(M, `학회 생성 — ${m.name}${copy ? ' (시간표 틀 복사)' : ''}`); go('#/program');
}
function closeMeeting(id) { const m = MEETINGS.get(id); modalHtml('학회 종료 처리', `<p style="margin:0 0 8px"><b>${esc(m.name)}</b>을(를) 종료 처리합니다.</p><ul style="margin:0;padding-left:18px;line-height:1.7"><li>프로그램은 과거 학회로 넘어가 읽기 전용이 됩니다.</li><li><b>확정</b> 상태인 좌장·연자·패널이 각 연자의 발표 이력(“${esc(m.short)}”)에 반영됩니다. 미정·거절은 반영되지 않습니다.</li><li>수정 이력과 거절·대체 기록은 그대로 보관됩니다. 필요하면 ‘다시 열기’로 되돌릴 수 있습니다.</li></ul>`, `<button class="btn" onclick="closePicker()">취소</button><button class="btn primary" onclick="doCloseMeeting('${id}')">종료 처리</button>`); }
function doCloseMeeting(id) { const m = MEETINGS.get(id); m.status = 'archived'; m.closedAt = new Date().toISOString(); closePicker(); saveMeeting(m, '학회 종료 처리 — 과거 학회로 이동'); }
function reopenMeeting(id) { const m = MEETINGS.get(id); m.status = 'active'; delete m.closedAt; saveMeeting(m, '학회 다시 열기'); }
async function saveMeeting(m, logText) {
  if (logText) { m.log = m.log || []; m.log.unshift({ t: new Date().toISOString(), text: logText, by: ROLE }); if (m.log.length > 300) m.log.length = 300; }
  const copy = JSON.parse(JSON.stringify(m)); delete copy.builtin; MDOCS.set(m.id, copy); refreshMeetings(); rebuildLoad(); render();
  if (!db) { toast('변경됨 (이 화면에서만 유지)'); return; }
  try { await db.doc('meetings/' + m.id).set(copy); toast('저장됨'); } catch (e) { toast(saveError(e)); }
}

/* ============ 프로그램 구성 (세션·강의 추가/수정) ============ */
const CAT_KO = { scientific: '학술 세션', working_group: '연구회 세션', plenary: 'Plenary·특강', industrial: '산학(Luncheon·Industrial)', award: '시상·포스터', ceremony: '행사·기타' };
const selStyle = 'padding:8px 10px;border:1px solid var(--line-strong);border-radius:6px;background:var(--bg);color:var(--ink);width:100%';
const TBD_TITLE = '(세션명 미정)';
/* 시간대 일괄 추가: 시간을 정하면 선택한 방마다 빈 세션을 한 번에 만든다 */
function addSlotRow() {
  const last = M.sessions.filter(x => x.day === curDay).map(x => x.time_end).sort().pop() || '';
  modalHtml('시간대 추가 (방별 세션 한 번에 만들기)', `<div class="form">
    <label>날짜</label><select id="sr-day" style="${selStyle};width:auto">${M.days.map(d => `<option value="${d.n}" ${d.n === curDay ? 'selected' : ''}>Day ${d.n} · ${esc(d.label)}</option>`).join('')}</select>
    <label>시간</label><div class="inline"><input id="sr-ts" type="time" value="${esc(last)}" style="width:130px"><span class="muted">–</span><input id="sr-te" type="time" style="width:130px"></div>
    <label>방 (체크한 방마다 세션이 하나씩 생깁니다)</label><div class="inline" style="flex-wrap:wrap">${M.rooms.map((r, i) => `<label class="chk"><input type="checkbox" class="sr-room" value="${i}" checked>${esc(r)}</label>`).join('')}</div>
    <label for="sr-cat">구분</label><select id="sr-cat" style="${selStyle}">${Object.entries(CAT_KO).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>
    <p class="muted" style="margin:6px 0 0">만들어진 뒤 방별 칸을 하나씩 눌러 세션명·좌장·강의를 입력하세요.</p>
  </div>`, `<button class="btn" onclick="closePicker()">취소</button><button class="btn primary" onclick="submitSlotRow()">만들기</button>`);
  document.getElementById(last ? 'sr-te' : 'sr-ts').focus();
}
function submitSlotRow() {
  const g = x => document.getElementById(x).value.trim();
  const day = +g('sr-day'), ts = g('sr-ts'), te = g('sr-te'), cat = g('sr-cat');
  if (!ts || !te) { toast('시작·종료 시간을 입력하세요'); return; } if (te <= ts) { toast('종료 시간이 시작 시간보다 늦어야 합니다'); return; }
  const picked = [...document.querySelectorAll('.sr-room:checked')].map(c => M.rooms[+c.value]);
  if (!picked.length) { toast('방을 하나 이상 선택하세요'); return; }
  const busy = picked.filter(r => M.sessions.some(x => x.day === day && x.room === r && x.time_start < te && ts < x.time_end));
  const rooms = picked.filter(r => !busy.includes(r));
  if (!rooms.length) { toast('선택한 방 모두 그 시간에 이미 세션이 있습니다'); return; }
  const base = Date.now().toString(36);
  rooms.forEach((r, i) => M.sessions.push({ id: 's' + base + i, chairs: [], items: [], memo: '', title: TBD_TITLE, day, room: r, time_start: ts, time_end: te, category: cat, description: '', note: '', organizer_pid: null, organizer_raw: '' }));
  closePicker(); curDay = day; sortSessions();
  persist(`[${ROLE_NAME[ROLE]}] 시간대 추가 — Day ${day} ${ts}–${te} · ${rooms.join(', ')} (${rooms.length}개 세션)`);
  go('#/program/' + day);
  if (busy.length) toast(`${busy.join(', ')}은(는) 그 시간에 이미 세션이 있어 건너뛰었습니다`);
}
function editSession(sid, pre) {
  const s = sid ? SMAP.get(sid) : Object.assign({ day: curDay, room: M.rooms[0], time_start: '', time_end: '', title: '', description: '', note: '', category: 'scientific', organizer_pid: null, organizer_raw: '' }, pre || {});
  const org = s.organizer_pid ? person(s.organizer_pid) : null;
  modalHtml(sid ? '세션 정보 수정' : '세션 추가', `<div class="form">
    <label for="es-title">세션명</label><input id="es-title" value="${esc(s.title === TBD_TITLE ? '' : s.title)}" placeholder="영어 세션은 끝에 [Eng]">
    <label>날짜 · 방</label><div class="inline"><select id="es-day" style="${selStyle};width:auto">${M.days.map(d => `<option value="${d.n}" ${d.n === s.day ? 'selected' : ''}>Day ${d.n} · ${esc(d.label)}</option>`).join('')}</select><select id="es-room" style="${selStyle};width:auto">${[...new Set([...M.rooms, s.room])].map(r => `<option ${r === s.room ? 'selected' : ''}>${esc(r)}</option>`).join('')}</select></div>
    <label>시간</label><div class="inline"><input id="es-ts" type="time" value="${esc(s.time_start)}" style="width:130px"><span class="muted">–</span><input id="es-te" type="time" value="${esc(s.time_end)}" style="width:130px">${sid && (s.items || []).some(it => it.time_start) ? `<label class="chk"><input type="checkbox" id="es-shift" checked>강의 시간도 같은 만큼 이동</label>` : ''}</div>
    <label for="es-cat">구분</label><select id="es-cat" style="${selStyle}">${Object.entries(CAT_KO).map(([k, v]) => `<option value="${k}" ${k === s.category ? 'selected' : ''}>${v}</option>`).join('')}</select>
    <label for="es-org">담당자</label><input id="es-org" list="dl-org" value="${esc(org ? org.name : (s.organizer_raw || '').replace(/^담당자?\s*:\s*/, ''))}" placeholder="성함 (명단에 있으면 자동 연결)" autocomplete="off"><datalist id="dl-org">${allPeople().filter(p => (p.committees || []).length || (p.working_groups || []).length || p.officer).sort((a, b) => a.name.localeCompare(b.name, 'ko')).map(p => `<option value="${esc(p.name)}">${esc(p.aff)}</option>`).join('')}</datalist>
    <label for="es-desc">세션 목적</label><textarea id="es-desc" style="min-height:90px">${esc(s.description || '')}</textarea>
    <label for="es-note">비고</label><input id="es-note" value="${esc(s.note || '')}">
  </div>`, `${sid && isMe() ? `<button class="btn danger" style="margin-right:auto" onclick="deleteSession('${sid}',this)">세션 삭제</button>` : ''}<button class="btn" onclick="closePicker()">취소</button><button class="btn primary" onclick="submitSession(${sid ? `'${sid}'` : 'null'})">저장</button>`);
  if (!sid || s.title === TBD_TITLE) document.getElementById('es-title').focus();
}
function submitSession(sid) {
  const g = x => document.getElementById(x).value.trim();
  if (!g('es-title')) { toast('세션명을 입력하세요'); return; } if (!g('es-ts') || !g('es-te')) { toast('시작·종료 시간을 입력하세요'); return; } if (g('es-te') <= g('es-ts')) { toast('종료 시간이 시작 시간보다 늦어야 합니다'); return; }
  const on = g('es-org'); const hit = on ? allPeople().filter(p => p.name === on) : [];
  const d = { title: g('es-title'), day: +g('es-day'), room: g('es-room'), time_start: g('es-ts'), time_end: g('es-te'), category: g('es-cat'), description: g('es-desc'), note: g('es-note'), organizer_pid: hit.length ? hit[0].id : null, organizer_raw: hit.length ? '' : on };
  let s;
  let moved = '';
  if (sid) {
    s = SMAP.get(sid); const mm = t => { const [h, m] = t.split(':'); return +h * 60 + +m; }; const hm = v => `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
    const delta = mm(d.time_start) - mm(s.time_start); const sh = document.getElementById('es-shift');
    if (delta && sh && sh.checked) s.items.forEach(it => { if (it.time_start) it.time_start = hm(mm(it.time_start) + delta); if (it.time_end) it.time_end = hm(mm(it.time_end) + delta); });
    if (s.time_start !== d.time_start || s.time_end !== d.time_end || s.day !== d.day || s.room !== d.room) moved = ` (Day ${s.day} ${s.time_start}–${s.time_end} ${s.room} → Day ${d.day} ${d.time_start}–${d.time_end} ${d.room})`;
    Object.assign(s, d);
  } else { s = Object.assign({ id: 's' + Date.now().toString(36), chairs: [], items: [], memo: '' }, d); M.sessions.push(s); }
  closePicker(); curDay = s.day; sortSessions(); persist(sid ? `[${ROLE_NAME[ROLE]}] 세션 ${moved ? '시간·장소 변경' : '정보 수정'} — ${s.title}${moved}` : `세션 추가 — ${s.title} (Day ${s.day} ${s.time_start} ${s.room})`);
  if (!sid) go('#/session/' + s.id);
}
function deleteSession(sid, btn) {
  if (!btn.dataset.armed) { btn.dataset.armed = 1; btn.textContent = '한 번 더 누르면 세션과 배정 연자가 삭제됩니다'; return; }
  const s = SMAP.get(sid); M.sessions.splice(M.sessions.indexOf(s), 1); closePicker(); sortSessions(); sheetStack = []; persist(`세션 삭제 — ${s.title}`); go('#/program/' + curDay);
}
function editItem(sid, i, type) {
  const s = SMAP.get(sid); let pt = s.time_start; if (i === null && s.items.length) pt = s.items[s.items.length - 1].time_end || pt;
  const it = i === null ? { type, time_start: pt, time_end: '', title: type === 'panel' ? 'Panel Discussion' : '' } : s.items[i];
  modalHtml(i === null ? '항목 추가' : '강의 제목·시간 수정', `<div class="form">
    <label for="ei-type">종류</label><select id="ei-type" style="${selStyle}">${[['lecture', '강의'], ['panel', '패널 토의'], ['judge', '심사'], ['heading', '소제목 (연자 없음)']].map(([k, v]) => `<option value="${k}" ${k === it.type ? 'selected' : ''}>${v}</option>`).join('')}</select>
    <label for="ei-title">제목</label><textarea id="ei-title">${esc(it.title)}</textarea>
    <label>시간</label><div class="inline"><input id="ei-ts" type="time" value="${esc(it.time_start)}" style="width:130px"><span class="muted">–</span><input id="ei-te" type="time" value="${esc(it.time_end)}" style="width:130px"><span class="hint">세션 ${s.time_start}–${s.time_end}</span></div>
    ${i !== null && s.items.length > 1 ? `<label>순서</label><div class="inline"><button class="btn small" onclick="moveItem('${sid}',${i},-1)">▲ 위로</button><button class="btn small" onclick="moveItem('${sid}',${i},1)">▼ 아래로</button></div>` : ''}
  </div>`, `${i !== null ? `<button class="btn danger" style="margin-right:auto" onclick="deleteItem('${sid}',${i},this)">항목 삭제</button>` : ''}<button class="btn" onclick="closePicker()">취소</button><button class="btn primary" onclick="submitItem('${sid}',${i})">저장</button>`);
  document.getElementById('ei-title').focus();
}
function submitItem(sid, i) {
  const s = SMAP.get(sid); const g = x => document.getElementById(x).value.trim(); const d = { type: g('ei-type'), title: g('ei-title'), time_start: g('ei-ts'), time_end: g('ei-te') };
  if (!d.title && d.type !== 'panel') { toast('제목을 입력하세요'); return; }
  let log;
  if (i === null) { s.items.push({ ...d, speakers: [] }); log = `항목 추가 — ${s.title} · 「${d.title.slice(0, 50)}」`; }
  else { const old = s.items[i].title; Object.assign(s.items[i], d); log = old !== d.title ? `강의 제목 변경 — ${s.title}: 「${old.slice(0, 50)}」 → 「${d.title.slice(0, 50)}」` : `항목 수정 — ${slotDesc(s, i)}`; }
  closePicker(); persist(log);
}
function deleteItem(sid, i, btn) { const s = SMAP.get(sid); if (s.items[i].speakers.length && !btn.dataset.armed) { btn.dataset.armed = 1; btn.textContent = '배정된 연자도 함께 삭제됩니다 — 한 번 더'; return; } const [rm] = s.items.splice(i, 1); fixCaseSlots(sid, i, -1); closePicker(); persist(`항목 삭제 — ${s.title} · 「${rm.title.slice(0, 50)}」`); }
function moveItem(sid, i, d) { const s = SMAP.get(sid); const j = i + d; if (j < 0 || j >= s.items.length) return; [s.items[i], s.items[j]] = [s.items[j], s.items[i]]; for (const c of Object.values(M.cases)) if (c.sid === sid) { if (c.slot === String(i)) c.slot = String(j); else if (c.slot === String(j)) c.slot = String(i); } closePicker(); persist(null); }
function fixCaseSlots(sid, i, d) { for (const c of Object.values(M.cases)) if (c.sid === sid && c.slot !== 'c') { const k = +c.slot; if (k === i) { c.status = 'resolved'; c.resolution = c.resolution || '강의 항목 삭제'; } else if (k > i) c.slot = String(k + d); } }

/* ============ roles ============ */
/* 역할은 로그인 계정에서 결정된다: admin → 학술이사 화면('me'), staff → 사무국 화면('ksh2') */
let ROLE = (window.KSH_USER && window.KSH_USER.role === 'staff') ? 'ksh2' : 'me';
const isMe = () => ROLE === 'me';
const ROLE_NAME = { me: '학술이사', ksh2: '사무국' };
function paintRole() { const b = document.getElementById('me-btn'); if (b && window.KSH_USER) b.textContent = `${window.KSH_USER.name} · ${ROLE_NAME[ROLE]}`; }

/* ============ 초성 검색 ============ */
const CHO = ['ㄱ', 'ㄲ', 'ㄴ', 'ㄷ', 'ㄸ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅃ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅉ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];
function choOf(ch) { const c = ch.charCodeAt(0) - 0xAC00; return c >= 0 && c < 11172 ? CHO[Math.floor(c / 588)] : ch; }
function cho(s) { return [...String(s || '')].map(choOf).join(''); }
const isJamo = ch => ch >= 'ㄱ' && ch <= 'ㅎ';
/* 이름 매칭 점수: 0=앞에서 일치, 1=중간 일치, -1=불일치. 'ㅈㅇㅈ', '조ㅇ', '조인' 모두 지원 */
function nameMatch(name, q) {
  q = q.replace(/\s+/g, ''); if (!q) return 0;
  const n = [...name.replace(/\s+/g, '').toLowerCase()], k = [...q.toLowerCase()];
  for (let st = 0; st + k.length <= n.length; st++) {
    let ok = true;
    for (let x = 0; x < k.length; x++) {
      const a = n[st + x], b = k[x];
      if (a === b || (isJamo(b) && choOf(a) === b)) continue;
      // 조합 중인 마지막 글자: '조이' → '조인' 허용 (받침 없는 입력이 받침 있는 글자의 앞부분)
      if (x === k.length - 1) { const ca = a.charCodeAt(0) - 0xAC00, cb = b.charCodeAt(0) - 0xAC00; if (ca >= 0 && ca < 11172 && cb >= 0 && cb < 11172 && cb % 28 === 0 && Math.floor(ca / 28) === Math.floor(cb / 28)) continue; }
      ok = false; break;
    }
    if (ok) return st === 0 ? 0 : 1;
  }
  return -1;
}
function searchPeople(q, pool) {
  const terms = q.trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const out = [];
  for (const p of pool) {
    let rank = 0, ok = true; const text = personSearchText(p);
    for (const t of terms) {
      const nm = nameMatch(p.name, t);
      if (nm >= 0) rank += nm; else if (text.includes(t.toLowerCase())) rank += 3; else { ok = false; break; }
    }
    if (ok) out.push([rank, p]);
  }
  return out.sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name, 'ko')).map(x => x[1]);
}
function allPeople() { return [...PEOPLE.values()].filter(p => !(p.notes || []).includes('작고') && !p.hidden); }

/* ============ 거절 건(case) ============ */
const slotIdx = v => v === 'c' ? 'c' : +v;
function cases() { return Object.values(M.cases || {}).sort((a, b) => b.at.localeCompare(a.at)); }
function caseState(c) {
  if (c.status === 'resolved') return 'done';
  const cs = c.candidates || []; const sent = cs.filter(x => x.sent);
  if (sent.some(x => x.status === 'asked')) return 'asking';
  if (sent.some(x => x.status === 'wait')) return 'ready';
  if (cs.some(x => !x.sent)) return 'draft';
  if (!cs.length) return 'need';
  return 'exhausted';
}
const STATE_INFO = {
  need: { label: '대체 후보 추천 필요', who: 'me', cls: 'bad' }, draft: { label: '추천 작성 중 · 확인 전', who: 'me', cls: 'warn' }, exhausted: { label: '후보 모두 거절 · 추가 추천 필요', who: 'me', cls: 'bad' },
  ready: { label: '섭외 시작 대기', who: 'ksh2', cls: 'warn' }, asking: { label: '후보에게 문의 중', who: 'ksh2', cls: 'warn' }, done: { label: '해결', who: null, cls: 'ok' },
};
function declCount(p) { return (p.declines || []).length + caseDeclines(p.id).length; }
function caseDeclines(pid) {
  const out = [];
  (EDITS.records || []).forEach(r => { if (r.pid === pid && r.kind === 'decline') out.push({ role: r.role, session: [r.event, r.session].filter(Boolean).join(' · '), title: r.title, reason: r.reason, at: r.at, by: r.by, _rid: r.id }); });
  for (const c of Object.values(M.cases || {})) {
    if (c.pid === pid) out.push({ role: c.role, session: c.session, title: c.title, reason: c.reason, alt: c.alt, at: c.at, by: c.by });
    (c.candidates || []).forEach(x => { if (x.pid === pid && x.status === 'declined') out.push({ role: c.role + ' (대체 후보)', session: c.session, title: c.title, reason: x.reason || '', at: x.at, by: x.by }); });
  }
  return out;
}
function fmtAt(iso) { if (!iso) return ''; const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
function slotTimes(s, ii) { const it = ii === 'c' ? null : s.items[ii]; return it && it.time_start ? [it.time_start, it.time_end] : [s.time_start, s.time_end]; }
function clashFor(pid, s, ii) {
  const mm = t => { const [h, m] = t.split(':'); return +h * 60 + +m; }; const [a, b] = slotTimes(s, ii).map(mm);
  return activeLoad(pid).filter(l => l.role !== '담당' && l.sid !== s.id && l.day === s.day && (() => { const [x, y] = l.time.split('-').map(mm); return x < b && a < y; })());
}

function createCase(sid, i, pid, reason, alt) {
  const s = SMAP.get(sid); const ii = slotIdx(i); const arr = cloneSlot(s, ii);
  const sp = arr.find(x => x.pid === pid && x.status !== 'declined' && x.status !== 'replaced'); if (!sp) { toast('해당 연자가 이 슬롯에 없습니다'); return; }
  sp.status = 'declined'; setSlot(sid, ii, arr);
  const id = 'c' + Date.now().toString(36);
  M.cases[id] = { id, sid, slot: String(i), pid, name: sp.name, aff: sp.aff || (person(pid) || {}).aff || '', role: ii === 'c' ? '좌장' : (ROLE_KO[s.items[ii].type] || ''), title: ii === 'c' ? '' : s.items[ii].title, session: s.title, reason, alt, by: ROLE, at: new Date().toISOString(), status: 'open', candidates: [] };
  persist(`[${ROLE_NAME[ROLE]}] 거절 기록 — ${sp.name} · ${slotDesc(s, ii)}: ${reason.slice(0, 80)}`);
}
function addCandidate(cid, pid, note, src) {
  const c = M.cases[cid]; const p = person(pid); c.candidates = c.candidates || [];
  if (c.candidates.filter(x => x.status !== 'declined').length >= 5) { toast('진행 중인 후보는 최대 5명까지입니다'); return false; }
  if (c.candidates.some(x => x.pid === pid) || c.pid === pid) { toast('이미 이 건에 포함된 분입니다'); return false; }
  c.candidates.push({ pid, name: p.name, aff: p.aff || '', note: note || '', src: src || '', status: 'wait', at: new Date().toISOString() });
  persist(`대체 후보 추천 — ${p.name} → ${c.name} 자리 (${c.session.slice(0, 40)})`); return true;
}
function candSet(cid, k, status) {
  const c = M.cases[cid]; const x = c.candidates[k]; const s = SMAP.get(c.sid); const ii = slotIdx(c.slot);
  if (status === 'declined' && arguments.length < 4) { askText(`${x.name} 선생님 거절`, '거절 사유', '예: 해당 일자 해외 학회 참석', '거절 기록', r => candSet(cid, k, 'declined', r)); return; }
  if (status === 'declined') x.reason = arguments[3];
  x.status = status; x.at = new Date().toISOString(); x.by = ROLE;
  let log = `[${ROLE_NAME[ROLE]}] 대체 후보 ${x.name}: ${{ asked: '문의 시작', declined: '거절' + (x.reason ? ' — ' + x.reason : ''), accepted: '수락', wait: '대기로 되돌림' }[status]} (${c.session.slice(0, 40)})`;
  if (status === 'accepted' && s) {
    const arr = cloneSlot(s, ii); const k0 = arr.findIndex(y => y.pid === c.pid);
    arr.splice(k0 >= 0 ? k0 + 1 : arr.length, 0, { name: x.name, aff: x.aff, status: 'confirmed', pid: x.pid });
    setSlot(c.sid, ii, arr); c.status = 'resolved'; c.resolvedAt = x.at; c.resolvedBy = ROLE; c.resolution = `${x.name}(${x.aff}) 수락`;
    log += ' → 프로그램에 확정 배정';
  }
  persist(log);
}
function candSend(cid) {
  const c = M.cases[cid]; const d = c.candidates.filter(x => !x.sent); if (!d.length) return;
  const at = new Date().toISOString(); d.forEach(x => { x.sent = true; x.sentAt = at; });
  persist(`대체 후보 ${d.length}명 확인 · 사무국에 전달 — ${d.map(x => x.name).join(', ')} (${c.name} 자리 · ${c.session.slice(0, 40)})`);
}
function candMove(cid, k, d) { const cs = M.cases[cid].candidates; const j = k + d; if (j < 0 || j >= cs.length) return; [cs[k], cs[j]] = [cs[j], cs[k]]; persist(null); }
function candRemove(cid, k) { const c = M.cases[cid]; const [x] = c.candidates.splice(k, 1); persist(`대체 후보 삭제 — ${x.name} (${c.session.slice(0, 40)})`); }
function caseResolve(cid, r) { const c = M.cases[cid]; if (r === undefined) { askText('직접 해결 처리', '해결 내용', '예: 세션 창에서 직접 교체함, 강의 삭제', '해결 처리', t => caseResolve(cid, t)); return; } c.status = 'resolved'; c.resolvedAt = new Date().toISOString(); c.resolvedBy = ROLE; c.resolution = r || '직접 해결 처리'; persist(`거절 건 해결 처리 — ${c.name} · ${c.session.slice(0, 40)}`); }
let askCb = null;
function askText(title, label, ph, okLabel, cb) { askCb = cb; modalHtml(esc(title), `<div class="form"><label for="ask-t">${esc(label)}</label><textarea id="ask-t" style="min-height:90px" placeholder="${esc(ph)}"></textarea></div>`, `<button class="btn" onclick="closePicker()">취소</button><button class="btn primary" onclick="{const v=document.getElementById('ask-t').value.trim();const f=askCb;closePicker();f(v);}">${esc(okLabel)}</button>`); document.getElementById('ask-t').focus(); }
function caseReopen(cid) { const c = M.cases[cid]; c.status = 'open'; delete c.resolvedAt; persist(`거절 건 다시 열기 — ${c.name} · ${c.session.slice(0, 40)}`); }

/* ============ dashboard ============ */
let dashFilter = 'open', pastQ = '';
function renderDash() {
  const all = cases(); const st = all.map(c => [c, caseState(c)]);
  const mine = st.filter(x => STATE_INFO[x[1]].who === 'me'), theirs = st.filter(x => STATE_INFO[x[1]].who === 'ksh2'), done = st.filter(x => x[1] === 'done');
  const myTurn = isMe() ? mine : theirs, otherTurn = isMe() ? theirs : mine;
  const tiles = [['open', mine.length + theirs.length, '진행 중인 거절 건', mine.length + theirs.length ? 'warn' : ''], ['turn', myTurn.length, `내 차례 (${isMe() ? '대체 후보 추천' : '후보 섭외·결과 입력'})`, myTurn.length ? 'bad' : ''], ['other', otherTurn.length, `${isMe() ? '사무국' : '학술이사'} 차례`, ''], ['done', done.length, '해결된 건', ''], ...(M.id === 'hs2026' ? [['past', BASE.declines.length, '이전 거절 기록 (원본 리스트)', '']] : [])];
  if (dashFilter === 'past' && M.id !== 'hs2026') dashFilter = 'open';
  let list = dashFilter === 'turn' ? myTurn : dashFilter === 'other' ? otherTurn : dashFilter === 'done' ? done : [...mine, ...theirs];
  if (dashFilter === 'open') list = [...myTurn, ...otherTurn];
  let html = `<div class="dash-head"><div><h2>거절·대체 연자 대시보드</h2><div class="muted">${isMe() ? '사무국이 기록한 거절을 확인하고 대체 연자를 최대 5명까지 순서대로 추천합니다. 문의와 수락·거절 표시는 사무국이 합니다.' : '연자의 거절 회신을 기록하고, 학술이사가 추천한 대체 후보를 순서대로 섭외해 결과를 입력합니다.'}</div></div>
    <button class="btn primary ro-hide" onclick="openDeclineEntry()">+ 거절 입력</button></div>
    <div class="summary">${tiles.map(([k, n, l, cls]) => `<div class="tile ${cls} ${dashFilter === k ? 'sel' : ''}" onclick="dashFilter='${k}';render()"><b>${n}</b><span>${l}</span></div>`).join('')}</div>`;
  if (dashFilter === 'past') return html + renderPast();
  if (!list.length) return html + `<div class="page muted">${dashFilter === 'done' ? '해결된 건이 아직 없습니다.' : all.length ? '해당하는 건이 없습니다.' : `아직 기록된 거절 건이 없습니다. 연자에게서 거절 회신이 오면 <b>+ 거절 입력</b>으로 기록하세요. 프로그램의 세션 창에서 연자 옆 ⋯ → ‘거절 회신 기록’으로도 입력할 수 있습니다.${M.id === 'hs2026' ? `<br>기존 엑셀 거절리스트 ${BASE.declines.length}건은 ‘이전 거절 기록’에서 볼 수 있습니다.` : ''}`}</div>`;
  return html + `<div class="cases">${list.map(([c, s]) => caseCard(c, s)).join('')}</div>`;
}
function caseCard(c, state) {
  const info = STATE_INFO[state]; const s = SMAP.get(c.sid); const ii = slotIdx(c.slot); const myTurn = info.who === ROLE;
  const tm = s ? slotTimes(s, ii) : ['', '']; const cs = c.candidates || []; const open = c.status !== 'resolved';
  const liveN = cs.filter(x => x.status !== 'declined' && (isMe() || x.sent)).length; const drafts = cs.filter(x => !x.sent).length; let ord = 0;
  const cand = cs.map((x, k) => {
    if (!isMe() && !x.sent) return '';
    ord++;
    const p = person(x.pid); const clash = s && p && x.status !== 'declined' && x.status !== 'accepted' ? clashFor(x.pid, s, ii) : [];
    const stc = { wait: ['grey', '대기'], asked: ['warn', '문의 중'], accepted: ['ok', '수락'], declined: ['bad', '거절'] }[x.status];
    let acts = '';
    if (open && !isMe() && x.status === 'wait') acts = `<button class="btn small" onclick="candSet('${c.id}',${k},'asked')">문의 시작</button><button class="btn small primary" onclick="candSet('${c.id}',${k},'accepted')">수락</button><button class="btn small" onclick="candSet('${c.id}',${k},'declined')">거절…</button>`;
    if (open && !isMe() && x.status === 'asked') acts = `<button class="btn small primary" onclick="candSet('${c.id}',${k},'accepted')">수락</button><button class="btn small" onclick="candSet('${c.id}',${k},'declined')">거절…</button>`;
    if (open && isMe() && !x.sent) acts += `<button class="iconbtn" title="순서 올리기" onclick="candMove('${c.id}',${k},-1)">▲</button><button class="iconbtn" title="순서 내리기" onclick="candMove('${c.id}',${k},1)">▼</button><button class="iconbtn" title="후보에서 빼기" onclick="candRemove('${c.id}',${k})">✕</button>`;
    return `<div class="cand ${x.status}"><span class="ord num">${ord}</span><div class="who"><a onclick="go('#/person/${x.pid}')">${esc(x.name)}</a> <span class="muted">${esc(x.aff)}${p && p.dept ? ' · ' + esc(p.dept) : ''}</span>
        ${clash.length ? '<span class="chip bad" title="같은 시간대 다른 세션 배정">시간 중복</span>' : ''}${p && activeLoad(x.pid).length ? `<span class="chip grey">배정 ${activeLoad(x.pid).length}</span>` : ''}
        ${x.note ? `<div class="cnote">${esc(x.note)}</div>` : ''}${x.status === 'declined' && x.reason ? `<div class="cnote bad">거절 사유: ${esc(x.reason)}</div>` : ''}</div>
      <span class="chip ${x.sent ? stc[0] : 'navy'}">${x.sent ? stc[1] : '미전달'}</span><div class="cacts">${acts}</div></div>`;
  }).join('');
  return `<div class="case ${state} ${myTurn ? 'myturn' : ''}">
    <div class="c-slot"><div class="c-state"><span class="chip ${info.cls}">${!isMe() && info.who === 'me' ? '학술이사 추천 대기 중' : info.label}</span>${myTurn ? '<span class="chip navy">내 차례</span>' : ''}</div>
      <div class="num muted">${s ? `Day ${s.day} · ${tm[0]}–${tm[1]} · ${esc(s.room)}` : '삭제된 세션'}</div>
      <div class="c-role"><b>${esc(c.role)}</b>${c.title ? ' · ' + esc(c.title) : ''}</div>
      <a class="c-sess" onclick="go('#/session/${c.sid}')">${T(c.session)}</a></div>
    <div class="c-decl"><div class="lab">거절</div><div><a onclick="go('#/person/${c.pid}')"><b>${esc(c.name)}</b></a> <span class="muted">${esc(c.aff)}</span></div>
      <div class="reason">${esc(c.reason)}</div>${c.alt ? `<div class="alt"><span class="muted">연자 추천·메모</span> ${esc(c.alt)}</div>` : ''}
      <div class="meta">${esc(ROLE_NAME[c.by] || c.by)} 기록 · ${fmtAt(c.at)}</div></div>
    <div class="c-cand"><div class="lab">대체 후보 <span class="muted">${liveN}/5</span></div>
      ${cand || `<div class="muted" style="padding:4px 0">${isMe() ? '아직 추천한 후보가 없습니다.' : '학술이사의 후보 추천을 기다리는 중입니다.'}</div>`}
      ${open && isMe() && drafts ? `<div class="sendbar"><span>미전달 후보 ${drafts}명 — 확인을 눌러야 사무국 화면에 표시됩니다.</span><button class="btn primary" onclick="candSend('${c.id}')">확인 · 사무국에 전달</button></div>` : ''}
      ${c.status === 'resolved' ? `<div class="resolved">✓ ${esc(c.resolution || '해결')} · ${fmtAt(c.resolvedAt)}${isMe() ? ` <button class="btn small ghost" onclick="caseReopen('${c.id}')">다시 열기</button>` : ''}</div>` : ''}
      ${open && isMe() ? `<div class="c-tools">${liveN < 5 ? `<button class="btn small primary" onclick="openCandSearch('${c.id}')">🔍 후보 검색</button><button class="btn small" onclick="openClaudeRec('${c.id}')">✦ Claude 요청문</button>` : ''}<button class="btn small ghost" onclick="caseResolve('${c.id}')">직접 해결 처리</button></div>` : ''}</div>
  </div>`;
}
function renderPast() {
  const q = pastQ.trim().toLowerCase();
  const rows = BASE.declines.filter(d => !q || nameMatch(d.name, q) >= 0 || (d.session + ' ' + d.lecture + ' ' + d.reason + ' ' + d.aff).toLowerCase().includes(q));
  return `<div class="filters"><input id="past-q" placeholder="이름(초성 가능)·세션·사유 검색" value="${esc(pastQ)}" oninput="pastQ=this.value;const p=this.selectionStart;render();const e=document.getElementById('past-q');e.focus();e.setSelectionRange(p,p)"><span class="count">${rows.length}건 · 원본: 거절리스트 시트</span></div>
    <div class="tbl-wrap"><table><thead><tr><th>성함</th><th>역할</th><th>날짜</th><th>세션 · 강의</th><th>거절 사유</th><th>대체 추천·메모</th></tr></thead><tbody>${rows.map(d => `<tr class="row" ${d.pid ? `onclick="go('#/person/${d.pid}')"` : ''}><td><span class="n">${esc(d.name)}</span><br><span class="muted">${esc(d.aff)}</span></td><td>${esc(d.role)}</td><td class="num" style="white-space:nowrap">${esc(d.date)}</td><td>${T(d.session)}${d.lecture && d.lecture !== '-' ? `<br><span class="muted">${esc(d.lecture)}</span>` : ''}</td><td>${esc(d.reason)}</td><td>${esc(d.alt)}</td></tr>`).join('')}</tbody></table></div>`;
}

/* ---- 거절 입력 ---- */
function modalHtml(title, body, foot) { closeMenu(); document.getElementById('overlay').innerHTML = `<div class="modal-bg" onmousedown="if(event.target===this)closePicker()"><div class="modal"><header><h3>${title}</h3><button class="btn small ghost" onclick="closePicker()">닫기</button></header><div class="body">${body}</div>${foot ? `<footer>${foot}</footer>` : ''}</div></div>`; }
let deSel = null;
function openDeclineEntry(sid, i, pid) {
  deSel = sid ? { sid, i: String(i), pid } : null;
  modalHtml('거절 입력', `<div class="form">
    <label for="de-q">연자</label><div style="position:relative"><input id="de-q" placeholder="이름 또는 초성 (예: ㅈㅇㅈ)" autocomplete="off" ${deSel ? `value="${esc(person(pid).name)}"` : ''}><div id="de-drop" class="drop" hidden></div></div>
    <label>거절한 역할</label><div id="de-slots" class="muted">연자를 먼저 선택하세요</div>
    <label for="de-reason">거절 사유</label><textarea id="de-reason" style="min-height:110px" placeholder="자세히 적어 주세요. 예: 11/6(금)은 해외 학회(AHA) 참석으로 불가. 11/7(토) 오후는 가능하다고 하심."></textarea>
    <label for="de-alt">연자 추천·메모</label><input id="de-alt" placeholder="연자가 추천한 대체 연자, 가능한 다른 시간 등 (선택)">
  </div>`, `<button class="btn" onclick="closePicker()">취소</button><button class="btn primary" onclick="submitDecline()">거절 기록</button>`);
  const q = document.getElementById('de-q'), drop = document.getElementById('de-drop');
  q.addEventListener('input', () => {
    deSel = null; document.getElementById('de-slots').innerHTML = '<span class="muted">연자를 먼저 선택하세요</span>';
    const res = searchPeople(q.value, allPeople().filter(p => activeLoad(p.id).some(l => l.role !== '담당'))).slice(0, 12);
    drop.hidden = !q.value.trim();
    drop.innerHTML = res.length ? res.map(p => `<div class="opt" onclick="dePick('${p.id}')"><b>${esc(p.name)}</b> <span class="muted">${esc(p.aff)}${p.dept ? ' · ' + esc(p.dept) : ''}</span><span class="r">배정 ${activeLoad(p.id).filter(l => l.role !== '담당').length}</span></div>`).join('') : '<div class="opt muted">현재 프로그램에 배정된 연자 중 일치하는 분이 없습니다</div>';
  });
  if (deSel) dePick(pid, deSel); else q.focus();
}
function dePick(pid, pre) {
  const p = person(pid); document.getElementById('de-q').value = p.name; document.getElementById('de-drop').hidden = true;
  const opts = [];
  for (const s of SESSIONS) {
    slotSpeakers(s, 'c').forEach(sp => { if (sp.pid === pid && sp.status !== 'declined' && sp.status !== 'replaced') opts.push([s, 'c', '좌장', '']); });
    s.items.forEach((it, i) => slotSpeakers(s, i).forEach(sp => { if (sp.pid === pid && sp.status !== 'declined' && sp.status !== 'replaced') opts.push([s, String(i), ROLE_KO[it.type] || '', it.title]); }));
  }
  deSel = { pid, sid: pre ? pre.sid : (opts[0] || [{}])[0].id, i: pre ? pre.i : (opts[0] || [])[1] };
  document.getElementById('de-slots').className = '';
  document.getElementById('de-slots').innerHTML = opts.length ? opts.map(([s, i, role, title]) => { const tm = slotTimes(s, slotIdx(i)); return `<label class="slotopt"><input type="radio" name="de-slot" ${deSel.sid === s.id && deSel.i === i ? 'checked' : ''} onchange="deSel.sid='${s.id}';deSel.i='${i}'"><span><b>${role}</b>${title ? ' · ' + esc(title) : ''}<br><span class="muted num">Day ${s.day} ${tm[0]}–${tm[1]} ${esc(s.room)} · ${esc(s.title)}</span></span></label>`; }).join('') : '<span class="muted">현재 배정된 역할이 없습니다</span>';
  document.getElementById('de-reason').focus();
}
function submitDecline() {
  const reason = document.getElementById('de-reason').value.trim(), alt = document.getElementById('de-alt').value.trim();
  if (!deSel || !deSel.sid) { toast('연자와 역할을 선택하세요'); return; }
  if (!reason) { toast('거절 사유를 입력하세요'); return; }
  const d = deSel; closePicker(); createCase(d.sid, d.i, d.pid, reason, alt);
  if (route().view !== 'dash') toast('거절 기록됨 · 대시보드에 추가되었습니다');
}

/* ---- 후보 검색 (연자 명단 팝업) ---- */
function candRow(p, s, ii, extra, onclick) {
  const ld = activeLoad(p.id); const clash = s ? clashFor(p.id, s, ii) : []; const decl = declCount(p); const hist = p.history || []; const last = hist.find(h => h.role === '강의') || hist[0];
  return `<div class="pick" onclick="${onclick}">
    <div><span class="n">${esc(p.name)}</span> <span class="s">${esc(p.aff)}${p.dept ? ' · ' + esc(p.dept) : ''}</span>
      <div class="s">${(p.tags || []).filter(t => t !== '거절이력').map(t => `<span class="chip grey">${esc(t)}</span>`).join(' ')} ${p.interests && p.interests.length ? '· ' + esc(p.interests.slice(0, 4).join(', ')) : ''}</div>
      ${extra || ''}${clash.length ? `<div class="s warnline">⚠ 같은 시간대 배정: ${esc(clash[0].role)} · ${esc(clash[0].room)} ${esc(clash[0].time)}</div>` : ''}
      ${last ? `<div class="s">최근: ${esc(last.event)} ${esc(last.role)} ${last.title ? '「' + esc(last.title.slice(0, 46)) + '」' : ''}</div>` : '<div class="s muted">과거 발표 기록 없음</div>'}</div>
    <div class="load">${ld.length ? `이번 대회 ${ld.length}건` : '<span class="muted">배정 없음</span>'}${decl ? `<br><span style="color:var(--bad)">거절 ${decl}건</span>` : ''}<br><span class="muted">과거 ${hist.length}건</span></div></div>`;
}
function caseHead(c) { return `<div class="ctx"><b>${esc(c.role)}</b>${c.title ? ' · ' + esc(c.title) : ''}<br><span class="muted">${esc(c.session)} · 거절: ${esc(c.name)}(${esc(c.aff)})</span></div>`; }
function openCandSearch(cid) {
  const c = M.cases[cid];
  modalHtml('대체 후보 검색 <span class="muted" style="font-weight:400;font-size:12px">· 연자 명단</span>', `${caseHead(c)}
    <input class="q" id="cs-q" placeholder="이름 초성(ㅈㅇㅈ) · 이름 · 소속 · 전공 · 관심분야" autocomplete="off">
    <div class="hint" id="cs-count" style="margin:6px 0"></div><div id="cs-list"></div>`);
  const q = document.getElementById('cs-q'); q.addEventListener('input', () => candSearchRun(cid)); candSearchRun(cid); q.focus();
}
function candSearchRun(cid) {
  const c = M.cases[cid]; const s = SMAP.get(c.sid); const ii = slotIdx(c.slot); const q = document.getElementById('cs-q').value;
  const taken = new Set([c.pid, ...(c.candidates || []).map(x => x.pid)]);
  const liveN = (c.candidates || []).filter(x => x.status !== 'declined').length;
  document.getElementById('cs-count').textContent = `현재 후보 ${liveN}/5 · 클릭하면 후보에 추가됩니다. 다 고른 뒤 카드의 ‘확인’을 눌러야 사무국에 전달됩니다`;
  const res = q.trim() ? searchPeople(q, allPeople()).filter(p => !taken.has(p.id)).slice(0, 40) : [];
  document.getElementById('cs-list').innerHTML = !q.trim() ? '<div class="muted" style="padding:10px">이름의 초성만 입력해도 검색됩니다. 예: ㄱㅅㄹ → 김소리</div>' : res.length ? res.map(p => candRow(p, s, ii, '', `candPick('${cid}','${p.id}')`)).join('') : '<div class="muted" style="padding:10px">검색 결과 없음</div>';
}
function candPick(cid, pid) { const q = document.getElementById('cs-q'); if (addCandidate(cid, pid)) { if (q && document.getElementById('cs-q')) { document.getElementById('cs-q').value = ''; candSearchRun(cid); document.getElementById('cs-q').focus(); } toast(`${person(pid).name} 후보 추가`); } }

/* ---- Claude 추천 ---- */
const STOP = new Set('with from that this what when which into their have been more than over under after before about between among using based role new current future update updates management hypertension hypertensive blood pressure patients patient clinical treatment therapy session discussion panel working group korea korean beyond toward'.split(' '));
function kw(text) { return [...new Set((String(text || '').toLowerCase().match(/[a-z][a-z\-]{3,}|[가-힣]{2,}/g) || []).filter(w => !STOP.has(w)))]; }
function shortlist(c, n) {
  const s = SMAP.get(c.sid); const ii = slotIdx(c.slot); const dp = person(c.pid) || {};
  const words = kw([c.title, c.session, s ? s.description : ''].join(' ')); const strong = new Set(kw(c.title || c.session));
  const inSession = new Set(); if (s) { slotSpeakers(s, 'c').forEach(x => inSession.add(x.pid)); s.items.forEach((it, i) => slotSpeakers(s, i).forEach(x => inSession.add(x.pid))); }
  const taken = new Set([c.pid, ...(c.candidates || []).map(x => x.pid)]);
  const out = [];
  for (const p of allPeople()) {
    if (taken.has(p.id) || p.foreign || (s && clashFor(p.id, s, ii).length)) continue;
    const hay = ((p.history || []).map(h => (h.title || '') + ' ' + (h.session || '')).join(' ') + ' ' + (p.interests || []).join(' ')).toLowerCase();
    let sc = 0; for (const w of words) if (hay.includes(w)) sc += strong.has(w) ? 3 : 1;
    if (dp.dept && p.dept && p.dept.replace(/내과|과/g, '') === dp.dept.replace(/내과|과/g, '')) sc += 3;
    if ((p.tags || []).some(t => /임원|위원회|연구회임원|WS/.test(t))) sc += 1.5;
    if (c.role === '좌장' && (p.elder || p.officer || p.council)) sc += 4;
    if (inSession.has(p.id)) sc -= 2;
    sc -= activeLoad(p.id).length * 0.7 + declCount(p) * 0.5;
    if (sc > 0 && ((p.tags || []).length || (p.history || []).length)) out.push([sc, p]);
  }
  return out.sort((a, b) => b[0] - a[0]).slice(0, n).map(x => x[1]);
}
function buildRecPrompt(c, hint) {
  const s = SMAP.get(c.sid); const ii = slotIdx(c.slot); const enc = new TextEncoder();
  const head = `당신은 대한고혈압학회 학술이사를 돕는 조수입니다. 아래 학술대회 슬롯에서 연자가 거절했습니다. 후보 풀에서 대체 연자를 최대 5명, 추천 순서대로 골라 주세요.

[슬롯]
- 대회: ${M.name}
- 세션: ${c.session}${s && s.description ? '\n- 세션 목적: ' + s.description : ''}
- 역할: ${c.role}${c.title ? '\n- 강의 제목: ' + c.title : ''}
- 일시: Day ${s ? s.day : ''} ${s ? slotTimes(s, ii).join('–') : ''}${/\[Eng\]/i.test(c.session) ? ' (영어 세션)' : ''}
- 같은 세션의 다른 강의: ${s ? s.items.filter((it, i) => it.type === 'lecture' && i !== ii).map(it => it.title).join(' / ') || '없음' : ''}
- 거절한 연자: ${c.name}(${c.aff}${(person(c.pid) || {}).dept ? ', ' + person(c.pid).dept : ''}) — 사유: ${c.reason}${c.alt ? '\n- 거절한 연자의 추천·메모: ' + c.alt : ''}
- 이미 후보로 올렸거나 거절한 분(제외): ${(c.candidates || []).map(x => x.name).join(', ') || '없음'}

[선정 기준]
1. 강의 주제와 전문 분야·과거 발표 주제가 맞을 것 (가장 중요)
2. 우선순위: 현 학회 직책자(임원·위원회·연구회임원) → Winter School 수료자(WS1~4기) → 과거 주요 직책자(원로)
3. 이번 대회 배정이 이미 많은 사람(배정 3건 이상)은 피할 것. 이번 대회에서 거절 이력이 있는 사람은 후순위
4. 좌장 자리라면 시니어(원로·임원·평의원)를 우선
${hint ? '5. 추가 조건: ' + hint + '\n' : ''}
[후보 풀] 형식: 이름|소속|전공|특이사항|관심분야|이번 대회 배정 수|거절 수|최근 발표 주제
`;
  const tail = `\n[출력] 반드시 후보 풀에 있는 사람만 고르고, 다음 JSON만 출력하세요:\n{"candidates":[{"name":"이름","aff":"소속","reason":"추천 이유 한 문장(한국어, 60자 이내)"}]}`;
  let pool = '', budget = 56000 - enc.encode(head + tail).length;
  for (const p of shortlist(c, 90)) {
    const line = [p.name, p.aff, p.dept || '', (p.tags || []).filter(t => t !== '거절이력').join(','), (p.interests || []).slice(0, 4).join(','), activeLoad(p.id).length, declCount(p), (p.history || []).filter(h => h.role === '강의' && h.title).slice(0, 4).map(h => h.title.slice(0, 70)).join('; ')].join('|') + '\n';
    const b = enc.encode(line).length; if (b > budget) break; budget -= b; pool += line;
  }
  return head + pool + tail;
}
function openClaudeRec(cid) {
  const c = M.cases[cid];
  modalHtml('✦ Claude에게 물어볼 요청문 만들기', `${caseHead(c)}
    <div class="form" style="margin-top:8px"><label for="cr-hint">추가 조건</label><input id="cr-hint" placeholder="선택 — 예: 신장내과에서, 젊은 연자 위주로, 여성 연자 포함"></div>
    <div class="hint" style="margin:8px 0">이 슬롯의 정보와, 주제·전공·과거 발표가 가까운 후보 약 90명(연락처 제외)을 담은 요청문을 만듭니다. 복사해서 Claude 대화에 붙여 넣으면 추천 순서와 이유를 받을 수 있습니다. 받은 이름은 ‘후보 검색’에서 추가하세요.</div>
    <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" onclick="copyRecPrompt('${cid}')">요청문 복사</button><button class="btn" onclick="showRecPrompt('${cid}')">요청문 보기</button></div>
    <div id="cr-out" style="margin-top:12px"></div>`);
}
function showRecPrompt(cid) { const t = buildRecPrompt(M.cases[cid], document.getElementById('cr-hint').value.trim()); document.getElementById('cr-out').innerHTML = `<textarea style="width:100%;height:260px" readonly>${esc(t)}</textarea>`; }
async function copyRecPrompt(cid) { const t = buildRecPrompt(M.cases[cid], document.getElementById('cr-hint').value.trim()); try { await navigator.clipboard.writeText(t); toast('요청문을 복사했습니다'); } catch (e) { showRecPrompt(cid); toast('자동 복사가 막혀 있습니다. 아래 내용을 직접 복사하세요.'); } }

/* ============ 연자 정보 입력·수정 ============ */
const linesOf = arr => (arr || []).map(x => `${x[Object.keys(x)[0]] || ''} | ${x.직책 || ''}`).join('\n');
function parseLines(text, key) { return text.split('\n').map(l => l.trim()).filter(Boolean).map(l => { const [a, b] = l.split('|').map(x => (x || '').trim()); return { [key]: a, 직책: b || '' }; }); }
function pairRow(kind, name, role) { return `<div class="pair"><input class="p-name" list="dl-${kind}" value="${esc(name || '')}" placeholder="${kind === 'comm' ? '위원회 (고르거나 직접 입력)' : '연구회 (고르거나 직접 입력)'}" autocomplete="off"><input class="p-role" list="dl-${kind}-role" value="${esc(role || '')}" placeholder="직책" autocomplete="off"><button type="button" class="iconbtn" title="삭제" onclick="this.parentNode.remove()">✕</button></div>`; }
function readPairs(id, key) { return [...document.querySelectorAll('#' + id + ' .pair')].map(r => ({ [key]: r.querySelector('.p-name').value.trim(), 직책: r.querySelector('.p-role').value.trim() })).filter(x => x[key]); }
function dataLists() {
  const count = (vals) => { const m = new Map(); vals.forEach(v => { v = (v || '').trim(); if (v && v !== '-') m.set(v, (m.get(v) || 0) + 1); }); return [...m.keys()].sort((a, b) => a.localeCompare(b, 'ko')); };
  const ps = [...PEOPLE.values()].filter(p => !p.foreign);
  const lists = {
    'dl-aff': count(ps.map(p => p.aff)), 'dl-dept': count(ps.map(p => p.dept)), 'dl-work': count(ps.map(p => p.workplace)),
    'dl-comm': count(ps.flatMap(p => (p.committees || []).flatMap(c => String(c.위원회 || '').split(',')))), 'dl-comm-role': count(ps.flatMap(p => (p.committees || []).map(c => c.직책))),
    'dl-wg': count(ps.flatMap(p => (p.working_groups || []).map(c => c.연구회))), 'dl-wg-role': count([...ps.flatMap(p => (p.working_groups || []).flatMap(c => String(c.직책 || '').split(','))), '회장', '총무', '학술']),
  };
  return Object.entries(lists).map(([id, vals]) => `<datalist id="${id}">${vals.slice(0, 400).map(v => `<option value="${esc(v)}"></option>`).join('')}</datalist>`).join('');
}
function editPerson(pid) {
  const p = pid ? person(pid) : {}; const v = id => esc(p[id] || '');
  modalHtml(pid ? `연자 정보 수정 · ${esc(p.name)}` : '연자 추가', `<div class="form">
    <label for="pe-name">성함</label><input id="pe-name" value="${v('name')}">
    <label for="pe-aff">소속</label><input id="pe-aff" list="dl-aff" value="${v('aff')}" placeholder="목록에서 고르거나 직접 입력 (예: 서울의대)" autocomplete="off">
    <label for="pe-dept">전공</label><input id="pe-dept" list="dl-dept" value="${v('dept')}" placeholder="목록에서 고르거나 직접 입력 (예: 순환기내과)" autocomplete="off">
    <label for="pe-work">근무처</label><input id="pe-work" list="dl-work" value="${v('workplace')}" placeholder="목록에서 고르거나 직접 입력 (예: 분당서울대병원)" autocomplete="off">
    <label for="pe-officer">임원 직위</label><input id="pe-officer" value="${v('officer')}" placeholder="예: 학술이사, 무임소 (없으면 비움)">
    <label>위원회</label><div><div id="pe-comm-rows">${(p.committees || []).map(c => pairRow('comm', c.위원회, c.직책)).join('')}</div><button type="button" class="addbtn" onclick="document.getElementById('pe-comm-rows').insertAdjacentHTML('beforeend',pairRow('comm','',''))">+ 위원회 추가</button></div>
    <label>연구회</label><div><div id="pe-wg-rows">${(p.working_groups || []).map(c => pairRow('wg', c.연구회, c.직책)).join('')}</div><button type="button" class="addbtn" onclick="document.getElementById('pe-wg-rows').insertAdjacentHTML('beforeend',pairRow('wg','',''))">+ 연구회 추가</button></div>
    ${dataLists()}
    <label for="pe-ws">Winter School</label><input id="pe-ws" type="number" min="1" max="20" value="${p.winter_school ? p.winter_school.기수 : ''}" placeholder="수료 기수 (숫자, 없으면 비움)">
    <label for="pe-elder">역대 직위(원로)</label><input id="pe-elder" value="${esc(p.elder ? p.elder.역대직위 : '')}" placeholder="예: 회장, 이사장 (없으면 비움)">
    <label>평의원</label><div class="inline"><label class="chk"><input type="checkbox" id="pe-council" ${p.council ? 'checked' : ''}>평의원</label><input id="pe-cfrom" type="number" min="1990" max="2100" value="${esc(p.council_from || '')}" placeholder="시작연도" oninput="if(this.value)document.getElementById('pe-council').checked=true"><span class="muted">–</span><input id="pe-cto" type="number" min="1990" max="2100" value="${esc(p.council_to || '')}" placeholder="종료연도" oninput="if(this.value)document.getElementById('pe-council').checked=true"></div>
    <label for="pe-int">관심분야</label><input id="pe-int" value="${esc((p.interests || []).join(', '))}" placeholder="쉼표로 구분">
    <label for="pe-memo">메모</label><textarea id="pe-memo" placeholder="소속 이동 예정, 연수 중, 선호 요일 등">${v('memo')}</textarea>
    <label>명단 제외</label><div class="inline"><label class="chk"><input type="checkbox" id="pe-hidden" ${p.hidden ? 'checked' : ''}>후보 검색·명단에서 제외 (은퇴·작고·중복 입력 등)</label></div>
  </div>`, `<button class="btn" onclick="closePicker()">취소</button><button class="btn primary" onclick="submitPerson(${pid ? `'${pid}'` : 'null'})">저장</button>`);
  if (!pid) document.getElementById('pe-name').focus();
}
function submitPerson(pid) {
  const g = id => document.getElementById(id).value.trim(); const name = g('pe-name'); if (!name) { toast('성함을 입력하세요'); return; }
  const old = pid ? person(pid) : {}; const ws = parseInt(g('pe-ws'), 10); const elder = g('pe-elder');
  const d = { name, aff: g('pe-aff'), dept: g('pe-dept'), workplace: g('pe-work'), officer: g('pe-officer'), committees: readPairs('pe-comm-rows', '위원회'), working_groups: readPairs('pe-wg-rows', '연구회'),
    winter_school: ws ? { ...(old.winter_school || { 직위: '', 비고: '' }), 기수: ws } : null, elder: elder ? { ...(old.elder || { 임기: '', 비고: '', 학술대회비고: '' }), 역대직위: elder } : null,
    council: document.getElementById('pe-council').checked, council_from: g('pe-cfrom'), council_to: g('pe-cto'), interests: g('pe-int').split(',').map(x => x.trim()).filter(Boolean), memo: g('pe-memo'), hidden: document.getElementById('pe-hidden').checked };
  if (!pid) {
    const dup = [...PEOPLE.values()].find(x => x.name === name && x.aff === d.aff);
    if (dup) { toast('같은 이름·소속의 연자가 이미 있습니다'); closePicker(); go('#/person/' + dup.id); return; }
    pid = 'n' + Date.now().toString(36);
    EDITS.people[pid] = { id: pid, added: ROLE, history: [], declines: [], aff_variants: [], notes: [], foreign: /[A-Za-z]/.test(name), ...d };
    closePicker(); persistG(`[${ROLE_NAME[ROLE]}] 연자 추가 — ${name}(${d.aff})`); go('#/person/' + pid); return;
  }
  EDITS.pedits = EDITS.pedits || {}; EDITS.pedits[pid] = d;
  closePicker(); persistG(`[${ROLE_NAME[ROLE]}] 연자 정보 수정 — ${name}`);
}
function openRecord(pid) {
  const p = person(pid);
  modalHtml(`이력 추가 · ${esc(p.name)}`, `<div class="form">
    <label for="rc-kind">구분</label><select id="rc-kind" onchange="document.getElementById('rc-reason-row').hidden=this.value!=='decline';document.getElementById('rc-reason-lab').hidden=this.value!=='decline'" style="padding:8px 10px;border:1px solid var(--line-strong);border-radius:6px;background:var(--bg);color:var(--ink)"><option value="participation">학회 참여·발표</option><option value="decline">강의·역할 거절</option></select>
    <label for="rc-event">행사</label><input id="rc-event" placeholder="예: 2027 춘계학술대회, 제90회 연수강좌">
    <label for="rc-date">날짜</label><input id="rc-date" type="date">
    <label for="rc-role">역할</label><select id="rc-role" style="padding:8px 10px;border:1px solid var(--line-strong);border-radius:6px;background:var(--bg);color:var(--ink)">${['강의', '좌장', '패널', '심사', '담당', '기타'].map(r => `<option>${r}</option>`).join('')}</select>
    <label for="rc-session">세션</label><input id="rc-session">
    <label for="rc-title">강의 제목</label><input id="rc-title">
    <label for="rc-reason" id="rc-reason-lab" hidden>거절 사유</label><textarea id="rc-reason" hidden></textarea><span id="rc-reason-row" hidden class="hint" style="grid-column:1/-1">현재 프로그램에 배정된 역할의 거절은 대시보드의 ‘+ 거절 입력’으로 넣어야 슬롯 상태와 대체 후보 절차가 함께 처리됩니다.</span>
  </div>`, `<button class="btn" onclick="closePicker()">취소</button><button class="btn primary" onclick="submitRecord('${pid}')">저장</button>`);
  document.getElementById('rc-kind').addEventListener('change', e => { document.getElementById('rc-reason').hidden = e.target.value !== 'decline'; });
  document.getElementById('rc-event').focus();
}
function submitRecord(pid) {
  const g = id => document.getElementById(id).value.trim(); if (!g('rc-event')) { toast('행사명을 입력하세요'); return; }
  const r = { id: 'r' + Date.now().toString(36), pid, kind: g('rc-kind'), event: g('rc-event'), date: g('rc-date'), role: g('rc-role'), session: g('rc-session'), title: g('rc-title'), reason: g('rc-reason'), by: ROLE, at: new Date().toISOString() };
  EDITS.records = EDITS.records || []; EDITS.records.push(r);
  closePicker(); persistG(`[${ROLE_NAME[ROLE]}] 이력 추가(${r.kind === 'decline' ? '거절' : '참여'}) — ${person(pid).name}: ${r.event} ${r.role}`);
}
function delRecord(rid) { const k = (EDITS.records || []).findIndex(r => r.id === rid); if (k < 0) return; const [r] = EDITS.records.splice(k, 1); persistG(`[${ROLE_NAME[ROLE]}] 이력 삭제 — ${(person(r.pid) || {}).name}: ${r.event}`); }

/* ============ program overview ============ */
function sessionFlags(s) {
  let pending = 0, bad = 0, tbd = 0, total = 0;
  const all = [['c', slotSpeakers(s, 'c')], ...s.items.map((it, i) => [i, slotSpeakers(s, i)])];
  for (const [i, sps] of all) {
    const live = sps.filter(x => x.status !== 'replaced' && x.status !== 'declined');
    total += live.length;
    pending += live.filter(x => x.status === 'pending').length;
    bad += sps.length - live.length;
    if (i !== 'c' && s.items[i].type === 'lecture' && live.length === 0) tbd++;
    if (i === 'c' && s.category === 'scientific' && live.length === 0) tbd++;
  }
  return { pending, bad, tbd, total };
}
function renderProgram(day) {
  const ss = SESSIONS.filter(s => s.day === day);
  let rooms = [...new Set(ss.map(s => s.room))]; if (canStruct()) rooms = [...new Set([...M.rooms, ...rooms])];
  rooms.sort((a, b) => roomOrder(a) - roomOrder(b));
  const starts = [...new Set(ss.map(s => s.time_start))].sort();
  let P = 0, B = 0, T = 0, N = 0;
  for (const s of SESSIONS) { const f = sessionFlags(s); P += f.pending; B += f.bad; T += f.tbd; N += f.total; }
  const openCases = cases().filter(c => c.status !== 'resolved').length;
  let html = `<div class="summary">
    <div class="tile"><b>${SESSIONS.length}</b><span>세션</span></div>
    <div class="tile" onclick="go('#/people')"><b>${N}</b><span>현재 배정 인원(역할 수)</span></div>
    <div class="tile ${P ? 'warn' : ''}" onclick="filterAndGo('pending')"><b>${P}</b><span>미확정(미정) 역할</span></div>
    <div class="tile ${T ? 'bad' : ''}" onclick="filterAndGo('tbd')"><b>${T}</b><span>공석 슬롯(강의·좌장)</span></div>
    <div class="tile ${openCases ? 'bad' : ''}" onclick="go('#/dash')"><b>${openCases}</b><span>진행 중인 거절 건</span></div>
  </div>
  <div class="dayrow">${M.days.map(d => `<button class="daytab ${d.n === day ? 'on' : ''}" onclick="go('#/program/${d.n}')">Day ${d.n}<small>${esc(d.label)}</small></button>`).join('')}
    ${canStruct() ? `<button class="btn primary" onclick="addSlotRow()" title="시간을 정하면 방마다 빈 세션을 한 번에 만듭니다">+ 시간대 추가 (방 전체)</button><button class="btn" onclick="editSession(null)">+ 세션 1개</button>` : ''}
    <div class="legend"><span class="chip ok">확정</span><span class="chip warn">미정</span><span class="chip bad">교체·거절·공석</span><span class="muted">마우스 올리면 미리보기 · 클릭하면 세션/연자 창</span></div>
  </div>`;
  if (!ss.length) return html + `<div class="page muted">Day ${day}에 아직 세션이 없습니다.${canStruct() ? ' ‘+ 시간대 추가’로 시간을 정하면 방마다 빈 세션이 한 번에 만들어집니다. 같은 시간대의 다른 방은 만들어진 뒤 빈 칸을 눌러 추가할 수 있습니다.' : ''}</div>`;
  html += `<div class="grid" style="--cols:${rooms.length}"><div class="hdr"></div>${rooms.map(r => `<div class="hdr">${esc(r)}</div>`).join('')}`;
  for (const t of starts) {
    const row = ss.filter(s => s.time_start === t);
    const end = row.map(s => s.time_end).sort().slice(-1)[0];
    html += `<div class="time"><b class="num">${t}</b><span class="num">${end}</span></div>`;
    for (const r of rooms) {
      const here = row.filter(x => x.room === r);
      if (!here.length) { html += canStruct() ? `<div class="empty-slot add" title="이 시간·방에 세션 추가" onclick="editSession(null,{day:${day},room:'${esc(r).replace(/'/g, '')}',time_start:'${t}',time_end:'${end}'})">+</div>` : `<div class="empty-slot"></div>`; continue; }
      html += here.length === 1 ? sessionCard(here[0]) : `<div class="cellstack">${here.map(sessionCard).join('')}</div>`;
    }
  }
  html += `</div>`;
  return html;
}
function sessionCard(s) {
  const f = sessionFlags(s);
  const cls = ['card', s.category, f.tbd ? 'has-bad' : f.pending ? 'has-warn' : ''].join(' ');
  const org = s.organizer_pid ? person(s.organizer_pid) : null;
  const lect = s.items.filter(it => it.type === 'lecture' || it.type === 'heading');
  const names = [];
  const chairs = slotSpeakers(s, 'c');
  if (chairs.length) names.push(`<em class="muted">좌장</em> ` + chairs.map(nameSpan).join(', '));
  const spk = [];
  lect.forEach(it => { const i = s.items.indexOf(it); const sps = slotSpeakers(s, i); if (it.type === 'lecture') spk.push(sps.length ? sps.map(nameSpan).join('/') : `<span class="nm tbd">공석</span>`); });
  if (spk.length) names.push(`<em class="muted">연자</em> ` + spk.join(', '));
  const panelIdx = s.items.findIndex(it => it.type === 'panel');
  if (panelIdx >= 0) { const sps = slotSpeakers(s, panelIdx); if (sps.length) names.push(`<em class="muted">패널</em> ` + sps.map(nameSpan).join(', ')); }
  const show = s.category === 'industrial' || s.category === 'ceremony' || s.category === 'award';
  return `<div class="${cls}" data-room="${esc(s.room)}" data-sid="${s.id}" onclick="go('#/session/${s.id}')">
    ${s.category === 'scientific' || s.category === 'working_group' ? '<span class="stripe"></span>' : ''}
    <div class="t">${T(s.title)}</div>
    <div class="m">${org ? `<span>담당 ${esc(org.name)}</span>` : ''}${f.pending ? `<span class="chip warn">미정 ${f.pending}</span>` : ''}${f.tbd ? `<span class="chip bad">공석 ${f.tbd}</span>` : ''}${f.bad ? `<span class="chip grey">교체/거절 ${f.bad}</span>` : ''}${s.note && /각 발표자/.test(s.note) ? '<span class="chip grey">구연</span>' : ''}</div>
    ${!show && names.length ? `<div class="names">${names.join('<br>')}</div>` : (show && chairs.length ? `<div class="names"><em class="muted">좌장</em> ${chairs.map(nameSpan).join(', ')}</div>` : '')}
  </div>`;
}
function nameSpan(sp) {
  const p = person(sp.pid);
  return `<span class="nm ${sp.status}" onclick="event.stopPropagation();go('#/person/${sp.pid}')" title="${esc(personLabel(p))} · ${STATUS_KO[sp.status] || ''}">${esc(p ? p.name : sp.name)}</span>`;
}
function filterAndGo(kind) { peopleFilter = { tag: null, q: '', kind }; go('#/people'); }

/* ============ session detail ============ */
function renderSession(sid) {
  const s = SMAP.get(sid); if (!s) return '<div class="page">세션을 찾을 수 없습니다.</div>';
  const org = s.organizer_pid ? person(s.organizer_pid) : null;
  const f = sessionFlags(s);
  const dayLabel = dayInfo(s.day).label;
  const idx = SESSIONS.indexOf(s);
  const prev = SESSIONS[idx - 1], next = SESSIONS[idx + 1];
  let html = `<div class="page">
    <div class="crumb"><span>프로그램 · Day ${s.day}</span> › <span>${esc(s.room)}</span>
      <span style="margin-left:auto;display:flex;gap:6px">${prev ? `<button class="btn small ghost" onclick="go('#/session/${prev.id}')">‹ 이전</button>` : ''}${next ? `<button class="btn small ghost" onclick="go('#/session/${next.id}')">다음 ›</button>` : ''}</span></div>
    <div class="session-head"><h2>${T(s.title)}</h2>
      <div style="display:flex;gap:6px;flex-wrap:wrap">${f.pending ? `<span class="chip warn">미정 ${f.pending}</span>` : ''}${f.tbd ? `<span class="chip bad">공석 ${f.tbd}</span>` : ''}${f.bad ? `<span class="chip grey">교체/거절 ${f.bad}</span>` : ''}${canStruct() ? `<button class="btn small" onclick="editSession('${s.id}')">세션 정보·시간 수정</button>` : ''}</div></div>
    <div class="session-meta"><span class="num">${dayLabel} ${s.time_start}–${s.time_end}</span><span>·</span><span>${esc(s.room)}</span>
      ${org ? `<span>·</span><span>담당 <a onclick="go('#/person/${org.id}')" style="cursor:pointer">${esc(personLabel(org))}</a></span>` : (s.organizer_raw ? `<span>·</span><span>${esc(s.organizer_raw)}</span>` : '')}
      ${s.note ? `<span class="chip grey" title="${esc(s.note)}">비고</span>` : ''}</div>
    ${s.description ? `<div class="desc">${esc(s.description)}</div>` : ''}
    <div class="roster">`;
  html += rosterRow(s, 'c', 'Chairpersons', '', slotSpeakers(s, 'c'));
  s.items.forEach((it, i) => {
    const lab = it.type === 'panel' ? 'Panel' : it.type === 'judge' ? 'Judges' : it.type === 'heading' ? '' : '강의';
    html += rosterRow(s, i, lab, it.time_start ? `${it.time_start}–${it.time_end}` : '', slotSpeakers(s, i), it);
  });
  html += `</div>`;
  if (canStruct()) html += `<div class="rowtools"><button class="btn small" onclick="editItem('${s.id}',null,'lecture')">+ 강의 추가</button><button class="btn small" onclick="editItem('${s.id}',null,'panel')">+ 패널 토의 추가</button><button class="btn small" onclick="editItem('${s.id}',null,'heading')">+ 소제목 추가</button></div>`;
  const nk = `${s.id}__note`;
  html += `<div class="note"><div class="section-t">메모 (세션 담당자 소통·대체 후보 등)<span class="line"></span></div>
    <textarea id="note-${s.id}" placeholder="예: 김OO 교수님께 문의 중 (9/10), 거절 시 이OO 후보">${esc(s.memo || '')}</textarea>
    <div style="display:flex;justify-content:flex-end;margin-top:6px"><button class="btn small" onclick="saveNote('${s.id}')">메모 저장</button></div></div>`;
  // declines related to this session
  const decl = M.id !== 'hs2026' ? [] : BASE.declines.filter(d => d.session && s.title.slice(0, 25).toLowerCase() === d.session.slice(0, 25).toLowerCase());
  if (decl.length) {
    html += `<div class="section-t">이 세션 관련 거절 기록 (원본 거절리스트)<span class="line"></span></div>`;
    html += decl.map(d => `<div class="decl"><b>${esc(d.name)}(${esc(d.aff)})</b> · ${esc(d.role)} ${d.lecture && d.lecture !== '-' ? '· ' + esc(d.lecture) : ''}<br><span class="muted">${esc(d.reason)}</span>${d.alt ? `<br><span>대체 후보/메모: ${esc(d.alt)}</span>` : ''}</div>`).join('');
  }
  html += `</div>`;
  return html;
}
function rosterRow(s, i, lab, time, sps, it) {
  const isHeading = it && it.type === 'heading';
  const edited = isEdited(s, i);
  return `<div class="lab">${time ? `<span class="tm num">${time}</span>` : ''}${lab}${edited ? '<br><span class="chip info" style="margin-top:4px">수정됨</span>' : ''}</div>
    <div>${it ? `<div class="item-t ${isHeading ? 'heading' : ''}">${it.title ? esc(it.title) : '<span class="muted">(강의 제목 미정)</span>'}${canStruct() ? ` <button class="iconbtn" title="제목·시간 수정" onclick="editItem('${s.id}',${i})">✎</button>` : ''}</div>` : ''}
      <div class="people">${sps.map((sp, j) => personChip(s.id, i, j, sp)).join('')}
        ${sps.filter(x => x.status !== 'replaced' && x.status !== 'declined').length === 0 && !isHeading && (i === 'c' ? s.category !== 'industrial' && s.category !== 'ceremony' : it.type !== 'judge' || true) ? `<span class="pc tbd">공석</span>` : ''}
        ${isHeading || !canProg() ? '' : `<button class="addbtn" onclick="openPicker('${s.id}','${i}',null)">+ 추가</button>`}
      </div></div>`;
}
function personChip(sid, i, j, sp) {
  const p = person(sp.pid);
  const aff = (p ? p.aff : '') || sp.aff || '';
  return `<span class="pc ${sp.status}" onclick="go('#/person/${sp.pid}')" title="${STATUS_KO[sp.status] || ''}">
    <span class="st"></span><span>${esc(sp.name)}</span><span class="aff">${esc(aff)}</span>
    <button class="more" onclick="event.stopPropagation();openMenu(event,'${sid}','${i}',${j})" aria-label="편집">⋯</button></span>`;
}
function openMenu(ev, sid, i, j) {
  closeMenu();
  const s = SMAP.get(sid); const sps = slotSpeakers(s, i); const sp = sps[j];
  const m = document.createElement('div'); m.className = 'menu';
  const r = ev.currentTarget.getBoundingClientRect();
  m.style.left = Math.min(r.left, window.innerWidth - 200) + 'px'; m.style.top = (r.bottom + window.scrollY + 4) + 'px';
  const liveSp = sp.status !== 'declined' && sp.status !== 'replaced';
  m.innerHTML = (canProg() ? `<button onclick="setStatus('${sid}','${i}',${j},'confirmed')">✓ 확정으로 표시</button>
    <button onclick="setStatus('${sid}','${i}',${j},'pending')">? 미정(문의 중)으로 표시</button><hr>` : '')
    + (liveSp ? `<button onclick="closeMenu();openDeclineEntry('${sid}','${i}','${sp.pid}')">✕ 거절 회신 기록…</button>` : '')
    + (canProg() ? `<button onclick="openPicker('${sid}','${i}',${j})">⇄ 다른 연자로 교체…</button>
    <button onclick="removeSpeaker('${sid}','${i}',${j})" style="color:var(--bad)">삭제</button>
    ${isEdited(s, i) ? `<hr><button onclick="revertSlot('${sid}','${i}')">↺ 원본 파일 상태로 되돌리기</button>` : ''}` : '')
    + `<hr><button onclick="go('#/person/${sp.pid}')">연자 정보 보기</button>`;
  document.body.appendChild(m);
  setTimeout(() => document.addEventListener('click', closeMenu, { once: true }), 0);
}
function closeMenu() { document.querySelectorAll('.menu').forEach(m => m.remove()); }
function cloneSlot(s, i) { return JSON.parse(JSON.stringify(slotSpeakers(s, i))); }
function slotDesc(s, i) { return i === 'c' ? `${s.title} · 좌장` : `${s.title} · ${ROLE_KO[s.items[i].type] || ''} ${s.items[i].title ? '「' + s.items[i].title.slice(0, 40) + '」' : ''}`; }
function setStatus(sid, i, j, st) {
  const s = SMAP.get(sid); const arr = cloneSlot(s, i); const old = arr[j].status; arr[j].status = st;
  setSlot(sid, i, arr);
  persist(`${arr[j].name} 상태 ${STATUS_KO[old] || old} → ${STATUS_KO[st]} — ${slotDesc(s, i)}`);
}
function removeSpeaker(sid, i, j) {
  const s = SMAP.get(sid); const arr = cloneSlot(s, i); const [rm] = arr.splice(j, 1);
  setSlot(sid, i, arr);
  persist(`${rm.name} 삭제 — ${slotDesc(s, i)}`);
}
function saveNote(sid) {
  const v = document.getElementById('note-' + sid).value.trim();
  SMAP.get(sid).memo = v;
  persist(null);
}

/* picker: search people, replace or add */
function openPicker(sid, i, j) {
  closeMenu();
  const s = SMAP.get(sid);
  const replacing = j !== null && j !== undefined ? slotSpeakers(s, i)[j] : null;
  const ov = document.getElementById('overlay');
  ov.innerHTML = `<div class="modal-bg" onclick="if(event.target===this)closePicker()"><div class="modal">
    <header><h3>${replacing ? `교체: ${esc(replacing.name)} → ?` : '연자 추가'} <span class="muted" style="font-weight:400;font-size:12px">· ${esc(slotDesc(s, i))}</span></h3><button class="btn small ghost" onclick="closePicker()">닫기</button></header>
    <div class="body">
      <input class="q" id="pk-q" placeholder="이름 · 소속 · 전공 · 관심분야로 검색 (예: 순환기, 신장, 소아, 예방의학, 2기)" autofocus>
      <div id="pk-list" style="margin-top:8px"></div>
      <div class="section-t" style="margin-top:14px">명단에 없는 분 직접 입력<span class="line"></span></div>
      <div class="newp"><input id="np-name" placeholder="성함"><input id="np-aff" placeholder="소속 (예: 서울의대)"><button class="btn primary" onclick="pickNew('${sid}','${i}',${j === null || j === undefined ? 'null' : j})">추가</button></div>
    </div></div></div>`;
  const q = document.getElementById('pk-q');
  const run = () => { document.getElementById('pk-list').innerHTML = pickerList(q.value, sid, i, j, s); };
  q.addEventListener('input', run); run(); q.focus();
}
function closePicker() { document.getElementById('overlay').innerHTML = ''; }
function personSearchText(p) {
  return [p.name, cho(p.name), p.aff, p.dept, p.workplace, (p.tags || []).join(' '), (p.interests || []).join(' '), (p.committees || []).map(c => c.위원회 + ' ' + c.직책).join(' '), (p.working_groups || []).map(w => w.연구회 + ' ' + w.직책).join(' '), p.winter_school ? `윈터스쿨 ${p.winter_school.기수}기 WS${p.winter_school.기수}` : '', p.officer || ''].join(' ').toLowerCase();
}
function pickerList(q, sid, i, j, s) {
  q = q.trim().toLowerCase();
  const terms = q.split(/\s+/).filter(Boolean);
  const all = [...PEOPLE.values()];
  let list = all.filter(p => !p.notes || !p.notes.includes('작고'));
  if (terms.length) list = list.filter(p => { const t = personSearchText(p); return terms.every(x => t.includes(x)); });
  else list = list.filter(p => (p.tags || []).length || (LOAD.get(p.id) || []).length);
  // rank: name startswith, then fewer loads
  list.sort((a, b) => {
    const an = terms.length && a.name.toLowerCase().startsWith(terms[0]) ? 0 : 1, bn = terms.length && b.name.toLowerCase().startsWith(terms[0]) ? 0 : 1;
    if (an !== bn) return an - bn;
    return activeLoad(a.id).length - activeLoad(b.id).length || a.name.localeCompare(b.name, 'ko');
  });
  list = list.slice(0, 60);
  if (!list.length) return '<div class="muted" style="padding:10px">검색 결과 없음 — 아래에서 직접 입력할 수 있습니다.</div>';
  return list.map(p => {
    const ld = activeLoad(p.id); const sameDay = ld.filter(l => l.day === s.day);
    const decl = declCount(p);
    const hist = (p.history || []);
    const last = hist[0];
    return `<div class="pick" onclick="pickPerson('${sid}','${i}',${j === null || j === undefined ? 'null' : j},'${p.id}')">
      <div><span class="n">${esc(p.name)}</span> <span class="s">${esc(p.aff)}${p.dept ? ' · ' + esc(p.dept) : ''}</span>
        <div class="s">${(p.tags || []).map(t => `<span class="chip grey">${esc(t)}</span>`).join(' ')} ${p.interests && p.interests.length ? '· ' + esc(p.interests.slice(0, 4).join(', ')) : ''}</div>
        ${last ? `<div class="s">최근: ${esc(last.event)} ${esc(last.role)} ${last.title ? '「' + esc(last.title.slice(0, 40)) + '」' : ''}</div>` : '<div class="s muted">과거 발표 기록 없음</div>'}</div>
      <div class="load">${ld.length ? `이번 대회 ${ld.length}건${sameDay.length ? ` <b>(같은 날 ${sameDay.length})</b>` : ''}` : '<span class="muted">배정 없음</span>'}${decl ? `<br><span style="color:var(--bad)">거절 ${decl}건</span>` : ''}<br><span class="muted">과거 ${hist.length}건</span></div></div>`;
  }).join('');
}
function pickPerson(sid, i, j, pid) {
  const s = SMAP.get(sid); const p = person(pid); const arr = cloneSlot(s, i);
  const entry = { name: p.name, aff: p.aff, status: 'pending', pid: p.id };
  let log;
  if (j !== null) { const old = arr[j]; old.status = 'replaced'; arr.splice(j + 1, 0, entry); log = `${old.name} → ${p.name} 교체 — ${slotDesc(s, i)}`; }
  else { arr.push(entry); log = `${p.name} 추가 — ${slotDesc(s, i)}`; }
  setSlot(sid, i, arr); closePicker(); persist(log);
}
function pickNew(sid, i, j) {
  const name = document.getElementById('np-name').value.trim(); const aff = document.getElementById('np-aff').value.trim();
  if (!name) return;
  const existing = [...PEOPLE.values()].find(p => p.name === name && (!aff || p.aff === aff));
  let pid;
  if (existing) pid = existing.id;
  else { pid = 'n' + Date.now().toString(36); EDITS.people[pid] = { id: pid, name, aff, dept: '', added: ROLE, history: [], declines: [], interests: [], committees: [], working_groups: [], aff_variants: [], notes: [] }; applyPeople(); persistG(null); }
  pickPerson(sid, i, j, pid);
}

/* ============ people list ============ */
let peopleFilter = { tag: null, q: '', kind: null, sort: 'name', asc: true };
const TAG_ORDER = ['임원', '위원회', '연구회임원', '원로', '평의원', 'WS1기', 'WS2기', 'WS3기', 'WS4기', '거절이력'];
function renderPeople() {
  const all = [...PEOPLE.values()];
  let list = all;
  const f = peopleFilter;
  if (f.kind === 'pending') list = list.filter(p => activeLoad(p.id).some(l => l.status === 'pending'));
  if (f.kind === 'declined') list = list.filter(p => declCount(p));
  if (f.kind === 'tbd') { list = []; }
  if (f.kind === 'assigned') list = list.filter(p => activeLoad(p.id).length);
  if (f.kind === 'unassigned') list = list.filter(p => !activeLoad(p.id).length && (p.tags || []).some(t => t !== '거절이력'));
  if (f.tag) list = list.filter(p => (p.tags || []).includes(f.tag));
  if (f.q) { const terms = f.q.toLowerCase().split(/\s+/).filter(Boolean); list = list.filter(p => { const t = personSearchText(p); return terms.every(x => t.includes(x)); }); }
  if (!f.q) list = list.filter(p => !p.hidden);
  if (!f.q && !f.tag && !f.kind) list = list.filter(p => (p.tags || []).length || activeLoad(p.id).length || p.added || (EDITS.pedits || {})[p.id]);
  const key = { name: p => p.name, aff: p => p.aff, load: p => activeLoad(p.id).length, hist: p => (p.history || []).length, ksh: p => kshCount(p) };
  const kf = key[f.sort] || key.name;
  list.sort((a, b) => { const x = kf(a), y = kf(b); const c = typeof x === 'number' ? x - y : String(x).localeCompare(String(y), 'ko'); return f.asc ? c : -c; });
  const kinds = [['assigned', '이번 대회 배정'], ['pending', '미정 포함'], ['unassigned', '역할 없음(명단 내)'], ['declined', '거절 이력']];
  let html = `<div class="filters">
    <input id="pf-q" placeholder="이름·소속·전공·관심분야 검색" value="${esc(f.q)}" oninput="peopleFilter.q=this.value;renderPeopleBody()">
    ${kinds.map(([k, l]) => `<button class="fchip ${f.kind === k ? 'on' : ''}" onclick="peopleFilter.kind=peopleFilter.kind==='${k}'?null:'${k}';render()">${l}</button>`).join('')}
    <span style="border-left:1px solid var(--line);height:20px"></span>
    ${TAG_ORDER.map(t => `<button class="fchip ${f.tag === t ? 'on' : ''}" onclick="peopleFilter.tag=peopleFilter.tag==='${t}'?null:'${t}';render()">${t}</button>`).join('')}
    <button class="btn primary" onclick="editPerson(null)">+ 연자 추가</button>
    <span class="count" id="pf-count">${list.length}명</span></div>
    <div class="tbl-wrap"><table><thead><tr>
      ${[['name', '성함'], ['aff', '소속 · 전공'], ['tags', '특이사항'], ['load', '이번 대회 배정'], ['ksh', '고혈압학회 참석 이력'], ['hist', '과거 기록']].map(([k, l]) => `<th class="${f.sort === k ? 'sorted ' + (f.asc ? 'asc' : '') : ''}" onclick="sortPeople('${k}')">${l}</th>`).join('')}
    </tr></thead><tbody id="pf-body">${peopleRows(list)}</tbody></table></div>`;
  if (f.kind === 'tbd') html = `<div class="page"><div class="section-t">공석 슬롯<span class="line"></span></div>${tbdList()}</div>`;
  return html;
}
function kshCount(p) { const h = p.history || []; return { total: h.length, fall: h.filter(x => x.src === '추계').length, spring: h.filter(x => x.src === '춘계').length, wg: h.filter(x => x.src === '연구회').length, tr: h.filter(x => x.src === '연수강좌').length }.total; }
function sortPeople(k) { if (peopleFilter.sort === k) peopleFilter.asc = !peopleFilter.asc; else { peopleFilter.sort = k; peopleFilter.asc = k === 'name' || k === 'aff'; } render(); }
function renderPeopleBody() { const m = document.getElementById('main'); const q = document.getElementById('pf-q'); const pos = q.selectionStart; m.innerHTML = renderPeople(); const q2 = document.getElementById('pf-q'); q2.focus(); q2.setSelectionRange(pos, pos); }
function peopleRows(list) {
  return list.map(p => {
    const ld = activeLoad(p.id);
    const h = p.history || [];
    const yrs = [...new Set(h.map(x => (x.date || '').slice(0, 4)).filter(Boolean))].sort().reverse();
    const bars = ld.map(l => `<span class="bar ${l.role === '좌장' ? 'chair' : l.role === '패널' ? 'panel' : ''} ${l.status === 'pending' ? 'pending' : ''}" title="${esc(l.role)} · ${esc(l.session)}"></span>`).join('');
    const specials = [];
    if (p.officer) specials.push(`<span class="chip navy">${esc(p.officer)}</span>`);
    (p.committees || []).slice(0, 2).forEach(c => specials.push(`<span class="chip grey">${esc(c.위원회)} ${esc(c.직책)}</span>`));
    (p.working_groups || []).forEach(w => specials.push(`<span class="chip grey">${esc(w.연구회.replace('연구회', ''))} ${esc(w.직책)}</span>`));
    if (p.winter_school) specials.push(`<span class="chip info">WS ${p.winter_school.기수}기${p.winter_school.미수료 ? '(미수료)' : ''}</span>`);
    if (p.council) specials.push(`<span class="chip grey">${councilLabel(p)}</span>`);
    if (p.elder) specials.push(`<span class="chip navy">원로 · ${esc(p.elder.역대직위)}</span>`);
    if (declCount(p)) specials.push(`<span class="chip bad">거절 ${declCount(p)}</span>`);
    if (p.multi_aff) specials.push(`<span class="chip warn" title="${esc(p.aff_variants.map(v => v[0]).join(', '))}">소속 이력 다수</span>`);
    if (p.notes && p.notes.includes('작고')) specials.push(`<span class="chip grey">작고</span>`);
    return `<tr class="row" onclick="go('#/person/${p.id}')"><td><span class="n">${esc(p.name)}</span></td>
      <td>${esc(p.aff)}${p.dept ? `<span class="muted"> · ${esc(p.dept)}</span>` : ''}</td>
      <td><div class="tags">${specials.join('')}</div></td>
      <td class="load">${ld.length ? `<span class="load-mini">${bars} <span class="num">${ld.length}</span></span>` : '<span class="muted">—</span>'}</td>
      <td>${yrs.length ? `<span class="num">${yrs.length}개년</span> <span class="muted">(${yrs.slice(0, 5).join(', ')})</span>` : '<span class="muted">기록 없음</span>'}</td>
      <td class="num">${h.length ? `${h.length}건` : '<span class="muted">—</span>'}</td></tr>`;
  }).join('');
}
function tbdList() {
  const rows = [];
  for (const s of SESSIONS) {
    const chairs = slotSpeakers(s, 'c').filter(x => x.status !== 'replaced' && x.status !== 'declined');
    if (!chairs.length && (s.category === 'scientific' || s.category === 'working_group')) rows.push([s, '좌장', '']);
    s.items.forEach((it, i) => { if (it.type !== 'lecture') return; const live = slotSpeakers(s, i).filter(x => x.status !== 'replaced' && x.status !== 'declined'); if (!live.length) rows.push([s, '강의', it.title]); });
  }
  if (!rows.length) return '<div class="muted">공석 없음</div>';
  return `<div class="assign">${rows.map(([s, r, t]) => `<div class="a" onclick="go('#/session/${s.id}')"><span class="when num">D${s.day} ${s.time_start} ${esc(s.room)}</span><span><b>${esc(r)}</b> ${esc(t)} <span class="muted">· ${esc(s.title)}</span></span></div>`).join('')}</div>`;
}

/* ============ person detail ============ */
let histSrc = null;
function renderPerson(pid) {
  const p = person(pid); if (!p) return '<div class="page">연자를 찾을 수 없습니다.</div>';
  const ld = LOAD.get(pid) || [];
  const h = p.history || [];
  const srcs = ['추계', '춘계', '연구회', '연수강좌', '직접 입력'].filter(s => s !== '직접 입력' || (p.history || []).some(x => x.src === s));
  const counts = Object.fromEntries(srcs.map(s => [s, h.filter(x => x.src === s).length]));
  const hv = histSrc ? h.filter(x => x.src === histSrc) : h;
  const byYear = {};
  hv.forEach(x => { const y = (x.date || '기타').slice(0, 4); (byYear[y] = byYear[y] || []).push(x); });
  const years = Object.keys(byYear).sort().reverse();
  const specials = [];
  if (p.officer) specials.push(`<span class="chip navy">임원 · ${esc(p.officer)}</span>`);
  if (p.elder) specials.push(`<span class="chip navy">원로 · ${esc(p.elder.역대직위)} ${esc(p.elder.임기)}</span>`);
  if (p.winter_school) specials.push(`<span class="chip info">Winter School ${p.winter_school.기수}기${p.winter_school.미수료 ? ' (미수료)' : ''}</span>`);
  if (p.council) specials.push(`<span class="chip grey">${councilLabel(p)}</span>`);
  declCount(p) && specials.push(`<span class="chip bad">이번 대회 거절 ${declCount(p)}건</span>`);
  const sameNames = [...PEOPLE.values()].filter(x => x.name === p.name && x.id !== p.id);
  let html = `<div class="page">
    <div class="crumb"><span>연자</span> › <span>${esc(p.name)}</span></div>
    <div class="person-head"><div><h2>${esc(p.name)}</h2><div class="sub">${esc(p.aff)}${p.dept ? ' · ' + esc(p.dept) : ''}${p.workplace ? ' · ' + esc(p.workplace) : ''}</div></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">${specials.join('')}${p.hidden ? '<span class="chip grey">명단 제외</span>' : ''}${p.added ? '<span class="chip grey">직접 입력</span>' : ''}<button class="btn small" onclick="editPerson('${p.id}')">정보 수정</button><button class="btn small" onclick="openRecord('${p.id}')">+ 이력 추가</button></div></div>
    <div class="two"><div>
      <dl class="kv">
        ${p.committees && p.committees.length ? `<dt>위원회</dt><dd>${p.committees.map(c => `${esc(c.위원회)} <span class="muted">${esc(c.직책)}</span>`).join('<br>')}</dd>` : ''}
        ${p.working_groups && p.working_groups.length ? `<dt>연구회</dt><dd>${p.working_groups.map(w => `${esc(w.연구회)} <span class="muted">${esc(w.직책)}</span>`).join('<br>')}</dd>` : ''}
        ${p.winter_school ? `<dt>Winter School</dt><dd>${p.winter_school.기수}기${p.winter_school.직위 ? ' · ' + esc(p.winter_school.직위) : ''}${p.winter_school.비고 ? ' · ' + esc(p.winter_school.비고) : ''}</dd>` : ''}
        ${p.elder ? `<dt>역대 직위</dt><dd>${esc(p.elder.역대직위)} <span class="muted">${esc(p.elder.임기)}</span>${p.elder.학술대회비고 ? `<br><span class="warn-text">${esc(p.elder.학술대회비고)}</span>` : ''}${p.elder.비고 ? `<br><span class="muted">${esc(p.elder.비고)}</span>` : ''}</dd>` : ''}
        ${p.interests && p.interests.length ? `<dt>관심분야</dt><dd>${esc(p.interests.join(', '))}</dd>` : ''}
        ${p.aff_variants && p.aff_variants.length > 1 ? `<dt>소속 표기 이력</dt><dd>${p.aff_variants.map(v => `${esc(v[0])} <span class="muted">×${v[1]}</span>`).join(', ')}${p.multi_aff ? '<br><span class="warn-text">서로 다른 기관이 섞여 있습니다 — 동명이인 또는 소속 이동 가능성. 아래 기록의 소속을 확인하세요.</span>' : ''}</dd>` : ''}
        ${p.notes && p.notes.length ? `<dt>비고</dt><dd>${esc(p.notes.join(' · '))}</dd>` : ''}
        ${p.memo ? `<dt>메모</dt><dd style="white-space:pre-wrap">${esc(p.memo)}</dd>` : ''}
        <dt>고혈압학회 참석</dt><dd>${h.length ? `총 ${h.length}건 · 추계 ${counts['추계']} · 춘계 ${counts['춘계']} · 연구회 ${counts['연구회']} · 연수강좌 ${counts['연수강좌']}` : '<span class="muted">2021–2026 자료 내 기록 없음</span>'}</dd>
      </dl>
      <div class="section-t">이번 대회 배정 (${esc(M.short)})<span class="line"></span></div>
      ${ld.length ? `<div class="assign">${ld.map(l => `<div class="a" onclick="go('#/session/${l.sid}')"><span class="when num">D${l.day} ${esc(l.time)} ${esc(l.room)}</span><span><b>${esc(l.role)}</b> ${l.title ? esc(l.title) : ''} <span class="muted">· ${esc(l.session)}</span> ${l.status && l.status !== 'confirmed' ? `<span class="chip ${l.status === 'pending' ? 'warn' : 'bad'}">${STATUS_KO[l.status]}</span>` : ''}</span></div>`).join('')}</div>` : '<div class="muted">배정 없음</div>'}
      ${caseDeclines(p.id).length ? `<div class="section-t">거절 기록 (입력분)<span class="line"></span></div>${caseDeclines(p.id).map(d => `<div class="decl"><b>${esc(d.role)}</b> · ${esc(d.session)}${d.title ? ' · ' + esc(d.title) : ''}<br><span>${esc(d.reason)}</span>${d.alt ? `<br><span class="muted">연자 추천·메모: ${esc(d.alt)}</span>` : ''}<br><span class="muted">${esc(ROLE_NAME[d.by] || '')} ${fmtAt(d.at)}</span>${d._rid ? ` <button class="iconbtn" title="기록 삭제" onclick="delRecord('${d._rid}')">✕</button>` : ''}</div>`).join('')}` : ''}
      ${(p.declines || []).length ? `<div class="section-t">2026 추계 거절 기록 (원본 거절리스트)<span class="line"></span></div>${p.declines.map(i => BASE.declines[i]).map(d => `<div class="decl"><b>${esc(d.role)}</b> · ${esc(d.date)} · ${esc(d.session)}${d.lecture && d.lecture !== '-' ? ' · ' + esc(d.lecture) : ''}<br><span>${esc(d.reason)}</span>${d.alt ? `<br><span class="muted">대체 후보/메모: ${esc(d.alt)}</span>` : ''}</div>`).join('')}` : ''}
      ${sameNames.length ? `<div class="section-t">동명 항목<span class="line"></span></div>${sameNames.map(x => `<a onclick="go('#/person/${x.id}')" style="cursor:pointer">${esc(personLabel(x))}</a>`).join(', ')}` : ''}
    </div><div>
      <div class="section-t">과거 발표 경력 <span class="muted" style="text-transform:none;letter-spacing:0;font-weight:400">(추계 2022–25 · 춘계 2024–26 · 연구회 2021–26 · 연수강좌 2023–25)</span><span class="line"></span></div>
      <div class="srcfilter" style="margin-bottom:10px"><button class="${!histSrc ? 'on' : ''}" onclick="histSrc=null;render()">전체 ${h.length}</button>${srcs.map(s => `<button class="${histSrc === s ? 'on' : ''}" onclick="histSrc='${s}';render()">${s} ${counts[s]}</button>`).join('')}</div>
      ${years.length ? `<div class="hist">${years.map(y => `<div class="yr">${y}</div>${byYear[y].map(x => `<div class="ev"><span class="d num">${esc(x.date || '')}</span><span><span class="role">${esc(x.role)}</span><span class="sess">${esc(x.event || '')}${x.session ? ' › ' + esc(x.session) : ''}</span>${x.title ? `<span class="ttl">${esc(x.title)}</span>` : ''}${x.aff && x.aff !== p.aff ? `<span class="muted"> (${esc(x.aff)})</span>` : ''}${x._rid ? ` <span class="chip grey">${esc(ROLE_NAME[x._by] || '')} 입력</span><button class="iconbtn" title="기록 삭제" onclick="delRecord('${x._rid}')">✕</button>` : ''}</span></div>`).join('')}`).join('')}</div>` : '<div class="muted">기록 없음</div>'}
    </div></div></div>`;
  return html;
}

/* ============ log ============ */
function renderLog() {
  const row = l => `<div class="l"><span class="t num">${new Date(l.t).toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</span><span>${l.by && !l.text.startsWith('[') ? `[${ROLE_NAME[l.by] || ''}] ` : ''}${esc(l.text)}</span></div>`;
  const pl = EDITS.plog || [];
  return `<div class="page"><div class="section-t">프로그램 수정 이력 — ${esc(M.name)} <span class="muted" style="text-transform:none;letter-spacing:0;font-weight:400">· ${M.log.length}건${M.builtin ? ' · 원본: ' + esc(BASE.meta.source_file) : ''}</span><span class="line"></span><button class="btn small ghost" onclick="go('#/meetings')">다른 학회 이력 보기</button></div>
    ${M.log.length ? `<div class="log">${M.log.map(row).join('')}</div>` : '<div class="muted">아직 수정 이력이 없습니다.</div>'}
    <div class="section-t" style="margin-top:22px">연자 명단 수정 이력 (모든 학회 공통) <span class="muted" style="text-transform:none;letter-spacing:0;font-weight:400">· ${pl.length}건</span><span class="line"></span></div>
    ${pl.length ? `<div class="log">${pl.map(row).join('')}</div>` : '<div class="muted">아직 수정 이력이 없습니다.</div>'}
  </div>`;
}

/* ============ global search ============ */
const qi = document.getElementById('q'), qpop = document.getElementById('qpop');
let selIdx = -1;
qi.addEventListener('input', () => {
  const q = qi.value.trim().toLowerCase(); selIdx = -1;
  if (q.length < 1) { qpop.hidden = true; return; }
  const terms = q.split(/\s+/).filter(Boolean);
  const ppl = [...PEOPLE.values()].filter(p => { const t = personSearchText(p); return terms.every(x => t.includes(x)); }).slice(0, 8);
  const ss = SESSIONS.filter(s => { const t = (s.title + ' ' + s.items.map(i => i.title).join(' ')).toLowerCase(); return terms.every(x => t.includes(x)); }).slice(0, 6);
  const rows = [...ppl.map(p => ({ k: '연자', h: `#/person/${p.id}`, t: `<b>${esc(p.name)}</b> <span class="muted">${esc(p.aff)} ${p.dept ? '· ' + esc(p.dept) : ''}</span> ${activeLoad(p.id).length ? `<span class="chip grey">배정 ${activeLoad(p.id).length}</span>` : ''}` })),
  ...ss.map(s => { const it = s.items.find(i => terms.some(x => (i.title || '').toLowerCase().includes(x))); return { k: '세션', h: `#/session/${s.id}`, t: `<b>${esc(s.title)}</b> <span class="muted">D${s.day} ${s.time_start} ${esc(s.room)}</span>${it ? `<br><span class="muted">${esc(it.title)}</span>` : ''}` }; })];
  qpop.innerHTML = rows.length ? rows.map((r, i) => `<div class="row" data-h="${r.h}" onclick="go('${r.h}');qpop.hidden=true;qi.value=''"><span class="k">${r.k}</span><span>${r.t}</span></div>`).join('') : '<div class="row muted">결과 없음</div>';
  qpop.hidden = false;
});
qi.addEventListener('keydown', e => {
  const rows = [...qpop.querySelectorAll('.row[data-h]')]; if (!rows.length) return;
  if (e.key === 'ArrowDown') { selIdx = Math.min(rows.length - 1, selIdx + 1); } else if (e.key === 'ArrowUp') { selIdx = Math.max(0, selIdx - 1); } else if (e.key === 'Enter') { (rows[selIdx] || rows[0]).click(); return; } else if (e.key === 'Escape') { qpop.hidden = true; return; } else return;
  rows.forEach((r, i) => r.classList.toggle('sel', i === selIdx)); e.preventDefault();
});
document.addEventListener('click', e => { if (!e.target.closest('.search')) qpop.hidden = true; });

/* ============ Excel export ============ */
function liveSpeakers(s, i) { return slotSpeakers(s, i).filter(x => x.status !== 'replaced' && x.status !== 'declined'); }
function fmtSp(sp) { const p = person(sp.pid); const aff = (p ? p.aff : '') || sp.aff || ''; return `${p ? p.name : sp.name}${aff ? '(' + aff + ')' : ''}${sp.status === 'pending' ? '?' : ''}`; }
function fmtList(sps) { return sps.map(fmtSp).join(', '); }
function buildDetailGrid() {
  const rows = [];
  rows.push([M.name], ['Date: ' + (M.date || '')], ['Place: ' + (M.place || '')], ['Theme: ' + (M.theme || '')], []);
  const order = roomOrder;
  for (const day of M.days.map(d => d.n)) {
    const ss = SESSIONS.filter(s => s.day === day);
    if (!ss.length) continue;
    rows.push([`Day ${day}. ${dayInfo(day).date} ${dayInfo(day).label}`]);
    const starts = [...new Set(ss.map(s => s.time_start))].sort();
    for (const t of starts) {
      const group = ss.filter(s => s.time_start === t).sort((a, b) => order(a.room) - order(b.room));
      const hdr = []; group.forEach(s => hdr.push('Time in', 'Time out', s.room, ''));
      rows.push(hdr);
      const blocks = group.map(s => {
        const b = [];
        b.push([s.time_start, s.time_end, s.title + (s.note ? '\n' + s.note : ''), '']);
        if (s.description) b.push(['', '', s.description, '']);
        const org = s.organizer_pid ? person(s.organizer_pid) : null;
        if (org || s.organizer_raw) b.push(['', '', '담당자: ' + (org ? personLabel(org) : s.organizer_raw), '']);
        const ch = liveSpeakers(s, 'c'); if (ch.length || s.category !== 'ceremony') b.push(['', '', ch.length > 1 ? 'Chairpersons' : 'Chairperson', fmtList(ch)]);
        s.items.forEach((it, i) => { const sps = liveSpeakers(s, i); b.push([it.time_start || '', it.time_end || '', it.type === 'panel' ? (it.title || 'Panel Discussion') : it.type === 'judge' ? 'Judges' : it.title, sps.length ? fmtList(sps) : (it.type === 'lecture' ? '(공석)' : '')]); });
        if (s.memo) b.push(['', '', '메모: ' + s.memo, '']);
        return b;
      });
      const n = Math.max(...blocks.map(b => b.length));
      for (let r = 0; r < n; r++) { const row = []; blocks.forEach(b => row.push(...(b[r] || ['', '', '', '']))); rows.push(row); }
      rows.push([]);
    }
  }
  return rows;
}
function buildFlat() {
  const rows = [['Day', '날짜', 'Room', '세션 시작', '세션 종료', '세션명', '구분', '담당자', '역할', '시간', '강의제목', '성함', '소속', '상태', '원본 대비']];
  const dates = Object.fromEntries(M.days.map(d => [d.n, d.date]));
  for (const s of SESSIONS) {
    const org = s.organizer_pid ? person(s.organizer_pid) : null;
    const base = [s.day, dates[s.day], s.room, s.time_start, s.time_end, s.title, s.category, org ? personLabel(org) : s.organizer_raw || ''];
    slotSpeakers(s, 'c').forEach(sp => rows.push([...base, '좌장', `${s.time_start}-${s.time_end}`, '', sp.name, sp.aff || (person(sp.pid) || {}).aff || '', STATUS_KO[sp.status] || sp.status, isEdited(s, 'c') ? '수정' : '']));
    s.items.forEach((it, i) => slotSpeakers(s, i).forEach(sp => rows.push([...base, ROLE_KO[it.type] || it.type, it.time_start ? `${it.time_start}-${it.time_end}` : '', it.title, sp.name, sp.aff || (person(sp.pid) || {}).aff || '', STATUS_KO[sp.status] || sp.status, isEdited(s, i) ? '수정' : ''])));
  }
  return rows;
}
function buildByPerson() {
  const rows = [['성함', '소속', '전공', '특이사항', '배정 수', '역할', 'Day', '시간', 'Room', '세션명', '강의제목', '상태']];
  const ids = [...LOAD.keys()].sort((a, b) => (person(a) || {}).name.localeCompare((person(b) || {}).name, 'ko'));
  for (const pid of ids) { const p = person(pid); const ld = LOAD.get(pid); ld.forEach((l, i) => rows.push([p.name, p.aff, p.dept || '', (p.tags || []).join(', '), i === 0 ? ld.filter(x => x.status !== 'replaced' && x.status !== 'declined').length : '', l.role, l.day, l.time, l.room, l.session, l.title || '', STATUS_KO[l.status] || l.status || ''])); }
  return rows;
}
function exportExcel() {
  if (!window.XLSX) { toast('엑셀 라이브러리를 불러오지 못했습니다'); return; }
  const wb = XLSX.utils.book_new();
  const g = XLSX.utils.aoa_to_sheet(buildDetailGrid());
  g['!cols'] = Array.from({ length: 24 }, (_, i) => ({ wch: i % 4 < 2 ? 8 : i % 4 === 2 ? 46 : 34 }));
  XLSX.utils.book_append_sheet(wb, g, '프로그램(Detail)');
  const f = XLSX.utils.aoa_to_sheet(buildFlat()); f['!cols'] = [4, 11, 10, 7, 7, 40, 12, 18, 6, 12, 40, 10, 14, 6, 8].map(w => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, f, '세션-연자 목록');
  const bp = XLSX.utils.aoa_to_sheet(buildByPerson()); bp['!cols'] = [10, 14, 12, 24, 7, 6, 4, 12, 10, 40, 40, 6].map(w => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, bp, '연자별 배정');
  const tb = [['Day', '시간', 'Room', '역할', '세션명', '강의제목']];
  for (const s of SESSIONS) { if (!liveSpeakers(s, 'c').length && (s.category === 'scientific' || s.category === 'working_group')) tb.push([s.day, s.time_start, s.room, '좌장', s.title, '']); s.items.forEach((it, i) => { if (it.type === 'lecture' && !liveSpeakers(s, i).length) tb.push([s.day, it.time_start, s.room, '강의', s.title, it.title]); }); }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(tb), '공석');
  const lg = [['일시', '내용'], ...M.log.map(l => [new Date(l.t).toLocaleString('ko-KR'), l.text])];
  const cz = [['상태', 'Day', '시간', 'Room', '세션', '역할', '강의제목', '거절 연자', '소속', '거절 사유', '연자 추천·메모', '기록자', '기록 일시', '대체 후보(순서·상태)', '해결']];
  cases().forEach(c => { const s = SMAP.get(c.sid); const tm = s ? slotTimes(s, slotIdx(c.slot)) : ['', '']; cz.push([STATE_INFO[caseState(c)].label, s ? s.day : '', tm.join('-'), s ? s.room : '', c.session, c.role, c.title, c.name, c.aff, c.reason, c.alt, ROLE_NAME[c.by] || c.by, fmtAt(c.at), (c.candidates || []).map((x, k) => `${k + 1}.${x.name}(${x.aff}) ${x.sent ? '' : '[미전달] '}${{ wait: '대기', asked: '문의 중', accepted: '수락', declined: '거절' + (x.reason ? ':' + x.reason : '') }[x.status]}`).join(' / '), c.resolution || '']); });
  { const ws = XLSX.utils.aoa_to_sheet(cz); ws['!cols'] = [18, 4, 12, 9, 36, 6, 36, 10, 12, 44, 26, 8, 14, 60, 22].map(w => ({ wch: w })); XLSX.utils.book_append_sheet(wb, ws, '거절·대체 현황'); }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(lg), '변경이력');
  const d = new Date(); const stamp = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const filename = `${M.short.replace(/\s+/g, '')}_프로그램_${stamp}.xlsx`;
  try { XLSX.writeFile(wb, filename); toast('내보내기 완료'); } catch (e) { toast('내보내기 실패: ' + e.message); }
}

/* ============ boot ============ */
refreshMeetings(); rebuildLoad(); paintRole(); render(); initDb();
