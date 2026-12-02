/* KSH 프로그램 보드 — 서버 연결부.
   1) 로그인  2) 초기 데이터(/api/seed) 로드  3) 문서 저장소(window.KSH_STORE)  4) 계정 관리 창
   준비가 끝나면 화면 로직(app.js)을 불러온다. */
'use strict';
(function () {
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  async function api(method, url, body) {
    const opt = { method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    const res = await fetch(url, opt);
    let json = null; try { json = await res.json(); } catch (e) { /* 본문 없음 */ }
    if (!res.ok) {
      const detail = json && json.detail;
      const err = new Error(typeof detail === 'string' ? detail : (detail && detail.code) || `요청 실패 (${res.status})`);
      err.status = res.status; err.detail = detail; throw err;
    }
    return json;
  }

  /* ───────── 문서 저장소: 화면이 쓰는 doc/collection 인터페이스를 서버 API로 구현 ───────── */
  const docs = new Map();           // path -> { data, rev }
  const docListeners = new Map();   // path -> [fn]
  const colListeners = new Map();   // collection -> [fn]
  let lastRev = 0, loaded = false, online = true;
  const clone = o => JSON.parse(JSON.stringify(o));
  const docSnap = path => { const d = docs.get(path); return { id: path.split('/').pop(), exists: !!d, data: () => (d ? clone(d.data) : undefined), metadata: { hasPendingWrites: false } }; };
  const colSnap = col => ({ docs: [...docs.keys()].filter(p => p.startsWith(col + '/')).sort().map(docSnap) });
  function fire(paths) {
    const cols = new Set();
    paths.forEach(p => { (docListeners.get(p) || []).forEach(fn => fn(docSnap(p))); cols.add(p.split('/')[0]); });
    cols.forEach(c => (colListeners.get(c) || []).forEach(fn => fn(colSnap(c))));
  }
  async function poll() {
    try {
      const r = await api('GET', '/api/changes?since=' + lastRev);
      online = true;
      if (r.docs.length) { r.docs.forEach(d => docs.set(d.path, { data: d.data, rev: d.rev })); lastRev = r.rev; fire(r.docs.map(d => d.path)); }
      else lastRev = Math.max(lastRev, r.rev);
    } catch (e) {
      if (e.status === 401) { location.reload(); return; }
      online = false;
    }
  }
  const store = {
    doc(path) {
      return {
        onSnapshot(next) { if (!docListeners.has(path)) docListeners.set(path, []); docListeners.get(path).push(next); if (loaded) setTimeout(() => next(docSnap(path)), 0); },
        async set(data) {
          const known = docs.get(path);
          try {
            const r = await api('PUT', '/api/doc?path=' + encodeURIComponent(path), { data, base: known ? known.rev : 0 });
            docs.set(path, { data: clone(data), rev: r.rev }); fire([path]);
          } catch (e) {
            if (e.status === 409 && e.detail && e.detail.code === 'conflict') {
              // 다른 사람이 먼저 저장했다 → 서버의 최신 판으로 되돌리고 화면에 알린다
              if (e.detail.data) docs.set(path, { data: e.detail.data, rev: e.detail.rev }); else docs.delete(path);
              fire([path]); const err = new Error('conflict'); err.code = 'conflict'; throw err;
            }
            if (e.status === 401) { location.reload(); }
            fire([path]);  // 저장 실패 → 화면을 서버 상태로 되돌린다
            throw e;
          }
        },
      };
    },
    collection(col) {
      return { onSnapshot(next) { if (!colListeners.has(col)) colListeners.set(col, []); colListeners.get(col).push(next); if (loaded) setTimeout(() => next(colSnap(col)), 0); } };
    },
  };

  /* ───────── 로그인 → 시작 ───────── */
  function showLogin() { $('shell').hidden = true; $('login').hidden = false; $('lg-user').focus(); }
  $('login-form').addEventListener('submit', async ev => {
    ev.preventDefault(); $('lg-err').hidden = true;
    try { await api('POST', '/api/login', { username: $('lg-user').value.trim(), password: $('lg-pw').value }); $('lg-pw').value = ''; await start(); }
    catch (e) { $('lg-err').textContent = e.message; $('lg-err').hidden = false; }
  });
  function loadScript(src) { return new Promise((ok, fail) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => fail(new Error(src + ' 로드 실패')); document.body.appendChild(s); }); }
  let started = false;
  async function start() {
    let me;
    try { me = await api('GET', '/api/me'); } catch (e) { showLogin(); return; }
    if (started) { location.reload(); return; }   // 다른 계정으로 다시 로그인한 경우 깨끗하게 새로 시작
    started = true;
    window.KSH_USER = me;
    window.KSH_DATA = await api('GET', '/api/seed');
    await poll(); loaded = true;
    window.KSH_STORE = store;
    $('login').hidden = true; $('shell').hidden = false;
    await loadScript('/static/app.js');
    setInterval(() => { if (!document.hidden) poll(); }, 4000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  }

  /* ───────── 계정 창: 비밀번호 변경·로그아웃, (관리자) 계정 관리·백업 ───────── */
  function closeAccount() { $('acct').innerHTML = ''; }
  function say(msg) { if (window.toast) window.toast(msg); else alert(msg); }
  async function account() {
    const me = window.KSH_USER; const admin = me.role === 'admin';
    $('acct').innerHTML = `<div class="modal-bg" id="acct-bg"><div class="modal">
      <header><h3>${esc(me.name)} <span class="muted" style="font-weight:400;font-size:12px">· ${esc(me.username)} · ${admin ? '학술이사(관리자)' : '사무국'}</span></h3><button class="btn small ghost" id="ac-close">닫기</button></header>
      <div class="body">
        <div class="section-t" style="margin-top:0">비밀번호 변경<span class="line"></span></div>
        <div class="form"><label for="ac-old">현재 비밀번호</label><input id="ac-old" type="password" autocomplete="current-password">
          <label for="ac-new">새 비밀번호</label><input id="ac-new" type="password" autocomplete="new-password" placeholder="8자 이상">
          <div style="grid-column:1/-1;text-align:right"><button class="btn" id="ac-pw">비밀번호 변경</button></div></div>
        ${admin ? `<div class="section-t">계정 관리<span class="line"></span></div><div id="ac-users" class="muted">불러오는 중…</div>
          <div class="section-t">계정 추가<span class="line"></span></div>
          <div class="form"><label for="nu-name">이름</label><input id="nu-name" placeholder="예: 서지원 (사무국)">
            <label for="nu-user">아이디</label><input id="nu-user" placeholder="영문·숫자 3자 이상" autocomplete="off">
            <label for="nu-pw">초기 비밀번호</label><input id="nu-pw" placeholder="8자 이상" autocomplete="new-password">
            <label for="nu-role">권한</label><select id="nu-role" style="padding:8px 10px;border:1px solid var(--line-strong);border-radius:6px;background:var(--bg);color:var(--ink)"><option value="staff">사무국</option><option value="admin">학술이사(관리자)</option></select>
            <div style="grid-column:1/-1;text-align:right"><button class="btn primary" id="nu-add">계정 추가</button></div></div>
          <div class="section-t">백업<span class="line"></span></div>
          <a class="btn" href="/api/backup" download>⬇ 전체 데이터 백업 (JSON)</a>` : ''}
      </div>
      <footer><button class="btn danger" id="ac-logout" style="margin-right:auto">로그아웃</button><button class="btn" id="ac-close2">닫기</button></footer>
    </div></div>`;
    $('acct-bg').addEventListener('mousedown', e => { if (e.target.id === 'acct-bg') closeAccount(); });
    $('ac-close').onclick = closeAccount; $('ac-close2').onclick = closeAccount;
    $('ac-logout').onclick = async () => { try { await api('POST', '/api/logout', {}); } catch (e) { /* 무시 */ } location.reload(); };
    $('ac-pw').onclick = async () => { try { await api('POST', '/api/password', { old: $('ac-old').value, new: $('ac-new').value }); $('ac-old').value = ''; $('ac-new').value = ''; say('비밀번호를 변경했습니다'); } catch (e) { say(e.message); } };
    if (admin) {
      $('nu-add').onclick = async () => {
        try { await api('POST', '/api/users', { name: $('nu-name').value.trim(), username: $('nu-user').value.trim(), password: $('nu-pw').value, role: $('nu-role').value }); ['nu-name', 'nu-user', 'nu-pw'].forEach(i => { $(i).value = ''; }); say('계정을 추가했습니다'); loadUsers(); }
        catch (e) { say(e.message); }
      };
      loadUsers();
    }
  }
  async function loadUsers() {
    const box = $('ac-users'); if (!box) return;
    let users; try { users = await api('GET', '/api/users'); } catch (e) { box.textContent = e.message; return; }
    box.className = '';
    box.innerHTML = `<div class="tbl-wrap"><table><thead><tr><th>이름</th><th>아이디</th><th>권한</th><th></th></tr></thead><tbody>${users.map(u => `<tr>
      <td>${esc(u.name)}${u.active ? '' : ' <span class="chip grey">비활성</span>'}</td><td class="mono">${esc(u.username)}</td><td>${u.role === 'admin' ? '학술이사' : '사무국'}</td>
      <td style="text-align:right;white-space:nowrap"><input data-pw="${u.id}" placeholder="새 비밀번호" style="width:120px;padding:4px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--ink)"> <button class="btn small" data-reset="${u.id}">재설정</button>${u.id !== window.KSH_USER.id ? ` <button class="btn small" data-toggle="${u.id}" data-active="${u.active ? 0 : 1}">${u.active ? '비활성화' : '활성화'}</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`;
    box.querySelectorAll('[data-reset]').forEach(b => { b.onclick = async () => { const pw = box.querySelector(`[data-pw="${b.dataset.reset}"]`).value; try { await api('POST', '/api/users/' + b.dataset.reset, { password: pw }); say('비밀번호를 재설정했습니다'); loadUsers(); } catch (e) { say(e.message); } }; });
    box.querySelectorAll('[data-toggle]').forEach(b => { b.onclick = async () => { try { await api('POST', '/api/users/' + b.dataset.toggle, { active: b.dataset.active === '1' }); loadUsers(); } catch (e) { say(e.message); } }; });
  }

  window.KSH = { account, isOnline: () => online };
  start();
})();
