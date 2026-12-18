// ==UserScript==
// @name         P文字冒險Q 行動版輔助（iPhone Safari）
// @namespace    https://github.com/zscdxa/PQBrowser-Android-Release
// @version      0.2.1
// @description  P文字冒險Q 的 iPhone Safari 輔助面板：A／B 組 A1～A6 快速換角色、固定角色自動選角、掉回選角畫面自動重新進入、開始／停止掛機、MVP 雷達、地圖掉落、環境檢測。只在 playpq.com 執行，不碰帳號密碼、不連其他網站。
// @author       墨嶽
// @match        https://playpq.com/*
// @run-at       document-start
// @grant        none
// @inject-into  page
// @noframes
// @downloadURL  https://raw.githubusercontent.com/zscdxa/PQBrowser-Android-Release/main/userscript/pq-mobile.user.js
// @updateURL    https://raw.githubusercontent.com/zscdxa/PQBrowser-Android-Release/main/userscript/pq-mobile.user.js
// ==/UserScript==

/*
 * 安全規則（和電腦版、Android 版相同）
 *  - 只在 https://playpq.com 的最上層頁面執行；不發任何網路請求、不讀 Cookie、不碰登入表單與帳號密碼
 *  - 只按遊戲自己的按鈕；每個自動動作都有狀態鎖與冷卻時間
 *  - 設定只存在這個網站的 localStorage（鍵名 pqm.*）
 *  - 角色 ID 只從瀏覽器的「資源載入紀錄」讀取網站自己送出的進入請求網址（/api/characters/{id}?deferCatchup=1），不攔截、不修改任何請求
 */
(function () {
  'use strict';
  if (location.protocol !== 'https:' || location.hostname !== 'playpq.com' || location.port !== '') return;
  if (window.top !== window) return;
  if (window.__pqMobile) return;
  window.__pqMobile = true;

  const VERSION = '0.2.1';
  const GROUPS = ['A', 'B'];
  const PER_GROUP = 6;
  const REENTER_DELAY_MS = 15_000;
  const REENTER_WINDOW_MS = 60 * 60_000;
  const MAX_REENTERS = 3;
  const WAIT_FOR_LIST_MS = 180_000;
  const CONFIRM_MS = 20_000;
  const MAX_ENTER_ATTEMPTS = 3;
  const ACTION_GAP_MS = 1500;

  // ───────── 設定（localStorage） ─────────

  const store = {
    get(key, def) {
      try { const v = localStorage.getItem('pqm.' + key); return v == null ? def : JSON.parse(v); } catch (e) { return def; }
    },
    set(key, v) { try { localStorage.setItem('pqm.' + key, JSON.stringify(v)); } catch (e) { /* 私密瀏覽或空間不足：只在這次有效 */ } },
  };
  const session = {
    get(key) { try { return JSON.parse(sessionStorage.getItem('pqm.' + key) || 'null'); } catch (e) { return null; } },
    set(key, v) { try { if (v == null) sessionStorage.removeItem('pqm.' + key); else sessionStorage.setItem('pqm.' + key, JSON.stringify(v)); } catch (e) { /* ignore */ } },
  };

  const cfg = {
    group: store.get('group', 'A'),
    slot: store.get('slot', 'A1'),
    bindings: store.get('bindings', {}),        // { A1: { id, name } }
    autoSelect: store.get('autoSelect', true),
    autoReenter: store.get('autoReenter', true),
    bubble: store.get('bubble', null),           // { x, y }
  };
  const save = () => { for (const k of Object.keys(cfg)) store.set(k, cfg[k]); };
  const slotKeys = (g) => Array.from({ length: PER_GROUP }, (_, i) => g + (i + 1));
  const binding = (slot) => cfg.bindings[slot] || null;

  // ───────── 共用 ─────────

  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const visible = (el) => !!el && el.isConnected && el.getClientRects().length > 0;
  const now = () => Date.now();
  const logLines = [];
  function log(msg) {
    const t = new Date();
    const hh = String(t.getHours()).padStart(2, '0'), mm = String(t.getMinutes()).padStart(2, '0'), ss = String(t.getSeconds()).padStart(2, '0');
    logLines.unshift(`[${hh}:${mm}:${ss}] ${msg}`);
    if (logLines.length > 60) logLines.length = 60;
    ui.render();
  }

  // ───────── 角色 ID：網站自己的進入請求（資源載入紀錄，只讀網址） ─────────

  const ENTER_RE = /^\/api\/characters\/([A-Za-z0-9_-]{1,40})$/;
  let enteredId = null;
  let enteredAt = 0;
  function enterIdOf(url) {
    try {
      const u = new URL(url, location.origin);
      if (u.origin !== location.origin) return null;
      const m = ENTER_RE.exec(u.pathname);
      if (!m || !u.searchParams.getAll('deferCatchup').includes('1')) return null;
      return m[1];
    } catch (e) { return null; }
  }
  function onResource(entry) {
    const id = enterIdOf(entry.name);
    if (id) { enteredId = id; enteredAt = now(); schedule(); }
  }
  let perfOk = false;
  try {
    const po = new PerformanceObserver((list) => list.getEntries().forEach(onResource));
    po.observe({ type: 'resource', buffered: true });
    perfOk = true;
  } catch (e) { perfOk = false; }

  // ───────── 讀遊戲畫面（和 Android 版相同的規則） ─────────

  const STAR = /^[\u2605\u2606\u2B50]+\s*(\d{1,3})?\s*(.*)$/;

  /** 選角畫面：回傳 { rows:[{ li, name, btn }] }；不在選角畫面回傳 null。 */
  function readCharacterList() {
    const ul = document.querySelector('ul[aria-label="角色列表"]');
    if (!ul || !visible(ul)) return null;
    const rows = [];
    for (const li of Array.from(ul.children)) {
      if (li.tagName !== 'LI') continue;
      const btn = li.querySelector('button.xp-btn.primary');
      if (!btn) continue;
      rows.push({ li, btn, name: listName(li) });
    }
    return { rows };
  }

  function listName(li) {
    const b = li.querySelector('.font-bold');
    if (!b) return null;
    let afterStar = false;
    for (const n of Array.from(b.childNodes)) {
      let t;
      if (n.nodeType === 3) t = n.nodeValue.replace(/\s+/g, ' ').trim();
      else if (n.nodeType === 1 && /^[\u2605\u2606\u2B50]+\s*\d{0,3}$/.test((n.textContent || '').trim())) { afterStar = true; continue; }
      else if (n.nodeType === 1 && afterStar && /^\d{1,3}$/.test((n.textContent || '').trim())) { afterStar = false; continue; }
      else return null;
      if (!t) continue;
      if (afterStar && /^\d{1,3}$/.test(t)) { afterStar = false; continue; }
      const m = STAR.exec(t);
      if (m) { t = m[2].trim(); afterStar = !m[1]; if (!t) continue; }
      return t;
    }
    return null;
  }

  /** 選角畫面按「進入」：找到唯一同名、沒被遮住的那一列。 */
  function enterByName(want, click) {
    const list = readCharacterList();
    if (!list) return { ok: false, reason: 'no-list' };
    const hits = list.rows.filter((r) => r.name === want);
    if (hits.length === 0) return { ok: false, reason: 'not-found' };
    if (hits.length > 1) return { ok: false, reason: 'duplicate' };
    const { btn, li } = hits[0];
    const label = norm(btn.textContent);
    if (label !== '進入' && label !== '進遊樂場') return { ok: false, reason: 'unexpected-button' };
    if (btn.disabled) return { ok: false, reason: 'disabled' };
    const r = btn.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (r.width < 4 || r.height < 4 || x < 1 || y < 1 || x > innerWidth - 1 || y > innerHeight - 1) {
      if (click) { li.scrollIntoView({ block: 'center' }); return { ok: false, reason: 'scrolled' }; }
      return { ok: false, reason: 'offscreen' };
    }
    const hit = document.elementFromPoint(x, y);
    if (!hit || !btn.contains(hit)) return { ok: false, reason: 'covered' };
    if (click) btn.click();
    return { ok: true };
  }

  /** 遊戲畫面上的角色名稱（「基本資料」或「角色」面板）。 */
  function readCharacterName() {
    const body = document.body;
    if (!body) return null;
    const lv = /Base\s*Lv/i;
    const skipped = (el) => !el || !!el.closest('kbd,button,[role="tab"],[role="tablist"],[aria-hidden="true"],nav,#pqm-host');
    const titles = new Map([['基本資料', 0], ['角色', 1]]);
    const finder = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let best = null, header;
    while ((header = finder.nextNode())) {
      const title = header.nodeValue.trim();
      if (!titles.has(title) || !visible(header.parentElement) || skipped(header.parentElement)) continue;
      if (header.parentElement.closest('.ui2-float')) continue;
      const rank = titles.get(title);
      let box = header.parentElement;
      for (let d = 0; box && d < 6 && !lv.test(box.textContent || ''); d++) box = box.parentElement;
      if (!box || !lv.test(box.textContent || '')) continue;
      const size = (box.textContent || '').length;
      if (size > 3000) continue;
      if (!best || rank < best.rank || (rank === best.rank && size < best.size)) best = { header, box, size, rank };
    }
    if (!best) return null;
    const walker = document.createTreeWalker(best.box, NodeFilter.SHOW_TEXT);
    walker.currentNode = best.header;
    let node, scope = null;
    while ((node = walker.nextNode())) {
      let text = node.nodeValue.replace(/\s+/g, ' ').trim();
      if (!text || !visible(node.parentElement) || skipped(node.parentElement)) continue;
      if (/^Alt\s*\+/i.test(text)) continue;
      if (scope && !scope.contains(node)) return null;
      if (lv.test(text) || titles.has(text)) return null;
      if (/^\d{1,3}$/.test(text)) continue;
      const m = scope ? null : STAR.exec(text);
      if (m) {
        text = m[2].trim();
        if (!text) {
          const host = node.parentElement, up = host && host.parentElement;
          scope = up && up !== best.box && !lv.test(up.textContent || '') ? up : host;
          continue;
        }
      }
      return text.slice(0, 64);
    }
    return null;
  }

  // ── 掛機按鈕（和 Android 版 idle_toggle.js 相同） ──
  const IDLE_START = ['▶ 開始掛機', '▶ 掛機'];
  const IDLE_STOP = ['■ 停止掛機', '■ 停止'];
  const IDLE_BUSY = /^⏳ (停止中|等待補算|補算中)/;
  function idleButtons() {
    const kindOf = (t) => (IDLE_START.includes(t) ? 'idle' : IDLE_STOP.includes(t) ? 'running' : IDLE_BUSY.test(t) ? 'busy' : null);
    const found = [];
    for (const b of document.querySelectorAll('button')) {
      if (!visible(b) || b.closest('#pqm-host')) continue;
      const text = norm(b.textContent);
      const kind = kindOf(text);
      if (kind) found.push({ b, text, kind });
    }
    return found;
  }
  function idleState() {
    const f = idleButtons();
    if (f.length === 0) return null;
    const kinds = new Set(f.map((x) => x.kind));
    return kinds.size === 1 ? f[0].kind : 'mixed';
  }
  function idleToggle(start) {
    const f = idleButtons();
    if (f.length === 0) return '找不到「開始掛機／停止掛機」按鈕（請先進入遊戲角色畫面）';
    if (new Set(f.map((x) => x.kind)).size > 1) return '畫面上的掛機按鈕狀態不一致，沒有操作';
    const want = start ? 'idle' : 'running';
    if (f[0].kind === 'busy') return '掛機按鈕是「⏳」狀態（停止中或補算中），沒有操作';
    if (f[0].kind !== want) return start ? '已經在掛機' : '目前沒有在掛機';
    if (f[0].b.disabled) return '掛機按鈕目前無法按下';
    f[0].b.click();   // 桌面版與手機版按鈕同時出現時也只按一個
    return null;
  }

  // ── 畫面狀態 ──
  function hasLoginForm() {
    for (const el of document.querySelectorAll('input[type="password"]')) if (visible(el) && !el.closest('#pqm-host')) return true;
    return false;
  }
  function detectScreen() {
    if (readCharacterList()) return 'select';
    if (idleButtons().length > 0) return 'game';
    if (hasLoginForm()) return 'login';
    return 'loading';
  }

  // ── 遊戲內「換角色」按鈕（只接受完全相同的文字；找不到就重新整理回到選角畫面） ──
  const SWITCH_TEXTS = ['換角色', '切換角色', '返回選角', '回到選角', '回選角', '更換角色'];
  function switchButtons() {
    const out = [];
    for (const b of document.querySelectorAll('button,a,[role="button"],[role="menuitem"]')) {
      if (!visible(b) || b.closest('#pqm-host')) continue;
      const t = norm(b.textContent);
      if (SWITCH_TEXTS.includes(t)) out.push(b);
    }
    return out;
  }

  // ───────── 狀態機 ─────────

  // 自動選角：WAITING_LIST → CLICKED → DONE；OFF（沒有固定或關閉）；STOPPED（出錯，等玩家處理）
  const st = {
    screen: 'loading',
    name: null,
    select: 'OFF',
    deadline: 0,
    attempts: 0,
    message: '',
    reenterAt: 0,
    reenterHistory: session.get('reenterHistory') || [],
    lastAction: 0,
    switching: session.get('switching'),   // { slot, at }：換角色進行中（重新整理後繼續）
  };

  function armSelect(reason) {
    const b = binding(cfg.slot);
    if (b && cfg.autoSelect) {
      st.select = 'WAITING_LIST';
      st.deadline = now() + WAIT_FOR_LIST_MS;
      st.attempts = 0;
      st.message = reason || '';
      if (enteredId && b.id && enteredId === b.id && st.screen === 'game') { st.select = 'DONE'; st.message = ''; }
    } else {
      st.select = 'OFF';
      st.message = '';
    }
  }

  function stopSelect(msg) {
    st.select = 'STOPPED';
    st.message = msg;
    log(msg);
  }

  function tick() {
    const t = now();
    const screen = detectScreen();
    if (screen !== st.screen) {
      st.screen = screen;
      if (screen !== 'select') st.reenterAt = 0;
    }
    if (screen === 'game') {
      const n = readCharacterName();
      if (n && n !== st.name) { st.name = n; }
    } else if (screen === 'select' || screen === 'login') {
      st.name = null;
    }
    if (st.switching) handleSwitch(t);
    else autoSelect(t);
    ui.render();
  }

  function autoSelect(t) {
    const b = binding(cfg.slot);
    if (!b) return;
    if (st.select === 'WAITING_LIST') {
      if (enteredId) { confirmEnter(b); return; }
      if (st.screen === 'game' && !st.switching && st.name) {
        // 已經在遊戲裡（例如重新整理後遊戲直接回到角色）：是固定角色就算完成，不是就不動
        if (st.name === b.name) { st.select = 'DONE'; st.message = ''; }
        else { st.select = 'OFF'; st.message = `目前是「${st.name}」，不是 ${cfg.slot} 的固定角色「${b.name}」（點 ${cfg.slot} 可以換過去）`; }
        return;
      }
      if (t > st.deadline) { stopSelect('等不到選角畫面（3 分鐘），已停止自動選角'); return; }
      if (st.screen !== 'select' || t - st.lastAction < ACTION_GAP_MS) return;
      st.lastAction = t;
      const r = enterByName(b.name, true);
      if (r.ok) {
        st.attempts++;
        st.select = 'CLICKED';
        st.deadline = t + CONFIRM_MS;
        st.message = `已按「進入」：${b.name}`;
        return;
      }
      if (r.reason === 'not-found') stopSelect(`畫面上找不到固定角色「${b.name}」（可能改名、或目前登入的不是 ${cfg.group} 組的帳號）`);
      else if (r.reason === 'duplicate') stopSelect(`畫面上有多位「${b.name}」，無法安全辨識`);
      else if (r.reason === 'unexpected-button' || r.reason === 'offscreen') stopSelect('選角畫面和預期不同，已停止自動選角');
    } else if (st.select === 'CLICKED') {
      if (enteredId) { confirmEnter(b); return; }
      if (st.screen === 'game') {   // 已離開選角畫面（沒看到進入請求：可能是瀏覽器不支援資源紀錄）
        if (!perfOk && st.name && st.name !== b.name) { stopSelect(`進入的角色是「${st.name}」，不是固定角色「${b.name}」`); return; }
        if (!perfOk && !st.name) return;   // 等名稱出現再確認
        st.select = 'DONE';
        st.message = `已進入「${b.name}」`;
        return;
      }
      if (t < st.deadline) return;
      if (st.screen === 'select' && st.attempts < MAX_ENTER_ATTEMPTS) { st.select = 'WAITING_LIST'; st.deadline = t + WAIT_FOR_LIST_MS; }
      else if (st.screen === 'select') stopSelect(`按了 ${MAX_ENTER_ATTEMPTS} 次「進入」都沒有進入，已停止`);
    } else if (st.select === 'DONE' || st.select === 'OFF') {
      watchReenter(b, t);
    }
  }

  function confirmEnter(b) {
    if (!b.id) {
      // 從選角畫面填入的格子還沒有 ID：第一次進入時記下來
      b.id = enteredId; cfg.bindings[cfg.slot] = b; save();
      st.select = 'DONE'; st.message = `已自動進入「${b.name}」`; log(st.message);
    } else if (enteredId === b.id) {
      st.select = 'DONE'; st.message = `已自動進入「${b.name}」`; log(st.message);
    } else {
      stopSelect(`進入的角色不是固定角色「${b.name}」，已停止自動選角（請確認後重新固定）`);
    }
  }

  /** 掉回選角畫面：先倒數 15 秒（玩家自己選了就取消），每小時最多自動重新進入 3 次。 */
  function watchReenter(b, t) {
    if (!cfg.autoSelect || !cfg.autoReenter) return;
    if (st.select === 'OFF' && !enteredId) return;
    if (st.screen !== 'select') { st.reenterAt = 0; return; }
    if (st.reenterAt === 0) {
      const recent = st.reenterHistory.filter((x) => t - x < REENTER_WINDOW_MS);
      if (recent.length >= MAX_REENTERS) { stopSelect(`1 小時內已自動重新進入 ${MAX_REENTERS} 次，先停下來，請手動處理`); return; }
      st.reenterAt = t + REENTER_DELAY_MS;
      log('回到選角畫面，15 秒後自動重新進入（自己選角色就取消）');
    } else if (t >= st.reenterAt) {
      st.reenterAt = 0;
      st.reenterHistory = st.reenterHistory.filter((x) => t - x < REENTER_WINDOW_MS).concat([t]);
      session.set('reenterHistory', st.reenterHistory);
      enteredId = null;
      st.select = 'WAITING_LIST';
      st.deadline = t + WAIT_FOR_LIST_MS;
      st.attempts = 0;
    }
  }

  // ── 快速換角色 ──
  function startSwitch(slot) {
    if (busy) { st.message = '正在讀取 MVP 雷達，請稍候再換角色'; ui.render(); return; }
    const b = binding(slot);
    cfg.slot = slot; cfg.group = slot[0]; save();
    if (!b) {
      st.select = 'OFF'; st.message = `${slot} 還沒有固定角色：進入角色後按「📌 固定目前角色」`;
      ui.render();
      return;
    }
    if (st.screen === 'game' && st.name === b.name) {
      armSelect(); st.select = 'DONE'; st.message = `已經是「${b.name}」`;
      ui.render();
      return;
    }
    st.switching = { slot, at: now(), step: 'leave' };
    session.set('switching', st.switching);
    enteredId = null;
    st.select = 'WAITING_LIST'; st.deadline = now() + WAIT_FOR_LIST_MS; st.attempts = 0;
    log(`換角色：${slot}「${b.name}」`);
    schedule();
  }

  function handleSwitch(t) {
    const sw = st.switching;
    if (t - sw.at > WAIT_FOR_LIST_MS) { endSwitch(); stopSelect('換角色超過 3 分鐘沒有完成，已停止'); return; }
    if (sw.step === 'leave') {
      if (st.screen === 'select') { sw.step = 'enter'; session.set('switching', sw); return; }
      if (st.screen === 'login') { endSwitch(); stopSelect(`目前在登入畫面：請先手動登入 ${cfg.group} 組的帳號`); return; }
      if (t - st.lastAction < ACTION_GAP_MS * 2) return;
      st.lastAction = t;
      const btns = switchButtons();
      if (btns.length === 1 && !sw.tried) {
        sw.tried = true; session.set('switching', sw);
        btns[0].click();
        st.message = '已按遊戲的「' + norm(btns[0].textContent) + '」';
        return;
      }
      if (!sw.reloaded) {
        sw.reloaded = true; session.set('switching', sw);
        st.message = '重新整理回到選角畫面…';
        location.reload();
      }
      return;
    }
    // sw.step === 'enter'：交給自動選角（同一套狀態鎖與確認）
    autoSelect(t);
    if (st.select === 'DONE' || st.select === 'STOPPED') endSwitch();
  }

  function endSwitch() { st.switching = null; session.set('switching', null); }

  // ───────── 排程：MutationObserver（畫面變化）＋每秒備援 ─────────

  let pending = 0;
  function schedule() {
    if (pending) return;
    pending = setTimeout(() => { pending = 0; try { tick(); } catch (e) { /* 遊戲畫面暫時不完整 */ } }, 250);
  }
  const mo = new MutationObserver((records) => {
    for (const r of records) if (!(r.target instanceof Element) || !r.target.closest('#pqm-host')) { schedule(); return; }
  });
  function startObserving() {
    if (!document.body) { setTimeout(startObserving, 50); return; }
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    ui.mount();
    armSelect();
    if (st.switching) { st.select = 'WAITING_LIST'; st.deadline = now() + WAIT_FOR_LIST_MS; }
    setInterval(schedule, 1000);
    schedule();
  }

  // ───────── 環境檢測 ─────────

  function diagnose() {
    const out = [];
    let pageWorld = null;
    for (const el of Array.from(document.querySelectorAll('body *')).slice(0, 400)) {
      if (Object.keys(el).some((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactProps$'))) { pageWorld = true; break; }
    }
    if (pageWorld === null) pageWorld = document.querySelectorAll('body *').length > 50 ? false : null;
    out.push(['腳本在網頁本身執行（讀得到遊戲畫面元件）', pageWorld === true ? '✅' : pageWorld === false ? '❌ 讀不到（倉庫、寄信、精煉、製作會不能用）' : '… 遊戲還在載入，稍後再檢測']);
    let ls = false;
    try { localStorage.setItem('pqm.__t', '1'); ls = localStorage.getItem('pqm.__t') === '1'; localStorage.removeItem('pqm.__t'); } catch (e) { ls = false; }
    out.push(['設定可以保存（localStorage）', ls ? '✅' : '❌ 不能保存（私密瀏覽？）']);
    out.push(['角色 ID 確認（資源載入紀錄）', perfOk ? '✅' : '⚠ 不支援（改用角色名稱確認）']);
    out.push(['畫面狀態', { select: '選角畫面', game: '遊戲畫面', login: '登入畫面', loading: '讀取中／其他' }[detectScreen()]]);
    const sw = switchButtons().map((b) => norm(b.textContent));
    const cand = [];
    for (const b of document.querySelectorAll('button,a,[role="button"],[role="menuitem"]')) {
      if (!visible(b) || b.closest('#pqm-host')) continue;
      const t = norm(b.textContent);
      if (t.length <= 12 && /角色|選角|登出/.test(t) && !cand.includes(t)) cand.push(t);
    }
    out.push(['遊戲的「換角色」按鈕', sw.length === 1 ? `✅ ${sw[0]}` : sw.length > 1 ? `⚠ 找到 ${sw.length} 個` : '— 沒找到（換角色改用重新整理）']);
    out.push(['畫面上和角色／登出有關的按鈕', cand.length ? cand.join('、') : '（沒有）']);
    out.push(['保持螢幕亮著（Wake Lock）', 'wakeLock' in navigator ? '✅ 支援' : '❌ 不支援']);
    const m = /OS (\d+)[_.](\d+)/.exec(navigator.userAgent);
    out.push(['系統', m ? `iOS ${m[1]}.${m[2]}` : navigator.platform || '未知']);
    out.push(['腳本版本', VERSION]);
    return out;
  }

  // ───────── 頁面腳本（和 Android 版、電腦版同一份） ─────────

  const ROT = (
// MiniGameBrowser 🗺 自動地圖輪替：頁面腳本（私人版與分享版共用；只支援經典介面）
// 依據：遊戲網站前端程式碼（經典介面，2026-11-29 讀取），不是猜測：
//   上方分頁：button.xp-menu-item[aria-pressed]，React key＝分頁 ID（console＝主控台、auto＝掛機設定）
//   掛機設定：元件 props 有 snap（已套用的 config.lockMap）與 characterId；有未套用修改時出現 [role=group][aria-label=套用設定（底部）]
//   掛機地圖：[role=group][aria-label=掛機地圖]，地圖按鈕 aria-pressed、React key＝地圖 ID；搜尋框可用地圖 ID 搜尋
//   主控台：「地點與戰況」（地圖、行動、目標、目標 HP）、ul[aria-label=MVP 最後一次擊殺]；戰鬥訊息 div.log-window[role=log]
//   （v0.26.4 MVP 雷達，2026-12-11 讀取）掛機設定的「地圖輪替」區塊：select[aria-label=加入輪替的地圖] 每個 option 的 value＝地圖 ID、
//   文字＝地圖名稱＋遊戲自己算的「・MVP 活著」「・MVP 約 N 分鐘後重生」「・MVP 還沒開始計時」（沒有 MVP 的地圖沒有後綴）；
//   已在輪替清單裡的地圖改顯示在 [aria-label="MVP 狀態 地圖ID"]，每行「MVP 活著（…）」「MVP 重生中，還有約 N 分鐘（…）」「MVP 還沒開始計時：…」。
//   重生時間每隻角色各自計算（遊戲說明），mvpTimers 只讀這些文字，不選、不改任何設定。
//   （v0.26.6 新介面）下方 nav.ui2-dock「主選單」的 button.ui2-hub「冒險」開關視窗 section.ui2-float[aria-label=冒險]；
//   視窗分頁 [role=tablist].ui2-tabs [role=tab]「掛機設定」；設定分類 nav[aria-label=設定分類] 按鈕（aria-current=page；「基本」＝config，
//   地圖輪替在這一類；按分類會清除搜尋設定）；視窗關閉按鈕 aria-label「關閉冒險」。nav 的 float 參數一次只做一步，讀完再一步一步還原。
// 本腳本只會：切換分頁、在掛機地圖搜尋框輸入、點選掛機地圖、按「套用設定」（套用失敗時按「還原」放棄自己剛改的地圖）。不修改其他任何掛機設定（怪物控制、白名單、逃生、組隊、
// 事件巨集、技能、裝備、補品都不碰）。開始掛機沿用 IdleToggle.js。
// 不全域覆寫任何函式、不讀 Cookie／Storage、不發網路請求、不常駐監聽或計時器。import() 只取得頁面已載入的遊戲資料模組（與地圖掉落查詢相同）。
((op, args) => {
  'use strict';
  if (location.protocol !== 'https:' || location.hostname !== 'playpq.com' || location.port !== '') return { ok: false, error: '只能在 https://playpq.com/ 使用' };
  args = args || {};
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const fiberOf = (el) => { const k = el && Object.keys(el).find((x) => x.startsWith('__reactFiber$')); return k ? el[k] : null; };
  const keyOf = (el, depth = 3) => { let f = fiberOf(el); for (let i = 0; f && i <= depth; i++, f = f.return) if (f.key != null) return String(f.key); return null; };
  const fail = (error, extra) => Object.assign({ ok: false, error }, extra || {});
  const NUM = /^(\d[\d,]*) \/ (\d[\d,]*)$/;
  const toInt = (s) => parseInt(String(s).replace(/,/g, ''), 10);

  const menuItems = () => [...document.querySelectorAll('button.xp-menu-item')];
  const layout = () => (menuItems().length > 0 ? 'classic' : document.querySelector('.xp-window') ? 'ui2' : 'unknown');
  const activeTab = () => { const b = menuItems().find((x) => x.getAttribute('aria-pressed') === 'true'); return b ? keyOf(b, 0) : null; };
  const box = (title) => {
    for (const l of document.querySelectorAll('fieldset > legend')) {
      const t = norm(l.textContent);
      if (t === title || t.endsWith(' ' + title) || t.endsWith('▼' + title) || t.endsWith('▶' + title)) return l.parentElement;
    }
    return null;
  };

  // ───────── 即時畫面／補算狀態（v0.20.2，依網站前端程式碼的文字；只讀）─────────
  // 底部狀態列 footer.xp-statusbar：「● 已連線」「○ 超過 20 分鐘沒有操作，已暫停即時畫面（掛機照常）」＋「繼續」、
  // 「○ 這隻角色在別的視窗或裝置開啟了」＋「在這裡繼續」、「○ 連線中…」「○ 連線中斷，重新連線中…」、「進度補算中 N%（剩 …）」；
  // 補算畫面 [role=status][aria-label="進度補算中"]；同網路觀看上限 [role=status]「同一個網路已有 N 個帳號在即時觀看…」。
  const statusBar = () => document.querySelector('footer.xp-statusbar');
  const live = () => {
    const bar = statusBar();
    const spans = bar ? [...bar.querySelectorAll('span')].map((x) => norm(x.textContent)) : [];
    const has = (p) => spans.some((t) => t.startsWith(p));
    const conn = !bar ? null : has('● 已連線') ? 'live' : has('○ 超過 20 分鐘沒有操作') ? 'idle' : has('○ 這隻角色在別的視窗或裝置開啟了') ? 'superseded'
      : has('○ 連線中斷') ? 'reconnecting' : has('○ 連線中') ? 'connecting' : null;
    const prog = spans.find((t) => t.startsWith('進度補算中 '));
    const overlay = document.querySelector('[role=status][aria-label="進度補算中"]');
    const note = [...document.querySelectorAll('[role=note]')].some((x) => norm(x.textContent).startsWith('進度補算中'));
    const watch = [...document.querySelectorAll('[role=status]')].map((x) => norm(x.textContent)).find((t) => t.startsWith('同一個網路已有'));
    return {
      conn, hidden: document.visibilityState === 'hidden', catchingUp: !!(overlay || prog || note),
      catchup: prog ? prog.slice(0, 60) : overlay ? '進度補算中' : note ? '進度補算中' : null,
      watchLimit: watch ? watch.slice(0, 120) : null,
      clockFrozen: has('伺服器時間異常'), rulesetPending: has('伺服器剛更新'),
    };
  };
  // 掛機設定「套用」的結果（設定頁的 [role=status]「✔ 已套用（時間）」／「✖ 套用失敗：…」，以及提示「掛機設定已套用」）
  const applyResult = () => {
    const r = [...document.querySelectorAll('span[role=status]')].map((x) => norm(x.textContent)).find((t) => /^[✔✖] /.test(t));
    const toast = [...document.querySelectorAll('[role=alert]')].some((x) => norm(x.textContent) === '掛機設定已套用');
    return { applyResult: r ? r.slice(0, 120) : null, appliedToast: toast };
  };

  // ───────── 掛機設定（只讀角色與掛機地圖）─────────
  const settingsFiber = () => {
    const radio = document.querySelector('input[type=radio][name=configMode]');
    for (let f = fiberOf(radio), i = 0; f && i < 60; i++, f = f.return) {
      const p = f.memoizedProps;
      if (p && p.snap && p.snap.config && typeof p.save === 'function' && 'characterId' in p) return f;
    }
    return null;
  };
  const dirty = () => !!document.querySelector('[role=group][aria-label="套用設定（底部）"]');
  const mapGroup = () => document.querySelector('[role=group][aria-label="掛機地圖"]');
  const setValue = (el, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(value));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const settings = () => {
    const f = settingsFiber();
    if (!f) return fail('請先打開「掛機設定」分頁');
    const p = f.memoizedProps, cfg = p.snap.config;
    return {
      ok: true,
      characterId: p.characterId == null ? null : String(p.characterId),
      characterName: p.snap.character && typeof p.snap.character.name === 'string' ? p.snap.character.name : null,
      dirty: dirty(),
      lockMap: typeof cfg.lockMap === 'string' ? cfg.lockMap : null,
      // v0.20.2 換圖前後的網頁狀態（只讀）：地圖清單是否載入、畫面上選取的地圖、搜尋框內容、「套用設定」能否按下、頁面提示
      ...mapState(args.mapId == null ? null : String(args.mapId)),
      ...applyResult(),
      ...live(),
    };
  };
  const mapButtons = (g) => (g ? [...g.querySelectorAll('button[aria-pressed]')] : []);
  // v0.27.6（依網站前端程式碼 2026-12-17）：掛機地圖清單改成依區域摺疊；選取的地圖所在區域摺疊時沒有地圖按鈕，
  // 區域標題只顯示「● 地圖名稱」。這時改讀清單元件自己的 value（畫面上選取的地圖 ID；只讀）。
  const pickerValue = (g) => {
    for (let f = fiberOf(g), i = 0; f && i < 6; i++, f = f.return) {
      const p = f.memoizedProps;
      if (p && Array.isArray(p.maps) && typeof p.onChange === 'function' && 'value' in p) return p.value == null || p.value === '' ? null : String(p.value);
    }
    return null;
  };
  const applyButtons = () => [...document.querySelectorAll('button.xp-btn.primary')].filter((x) => norm(x.textContent) === '套用設定');
  const mapState = (mapId) => {
    const g = mapGroup(), bs = mapButtons(g), inp = g && g.querySelector('input');
    const sel = bs.find((x) => x.getAttribute('aria-pressed') === 'true');
    const t = mapId == null ? null : bs.find((x) => keyOf(x, 0) === mapId);
    // 頁面上的提示訊息（標準 ARIA 的 alert／status；只取前 3 則、每則最多 120 字；不讀戰鬥訊息）
    const notices = [...document.querySelectorAll('[role=alert],[role=status]')]
      .filter((el) => !el.closest('[role=log]')).map((el) => norm(el.textContent)).filter((x) => x).slice(0, 3).map((x) => x.slice(0, 120));
    return {
      mapGroup: !!g, mapButtons: bs.length, selected: sel ? keyOf(sel, 0) : g ? pickerValue(g) : null, searchValue: inp ? String(inp.value) : null,
      applyEnabled: applyButtons().some((x) => !x.disabled), targetListed: !!t, targetPressed: !!(t && t.getAttribute('aria-pressed') === 'true'), notices,
    };
  };

  // ───────── 主控台狀態（唯讀）─────────
  const rowValue = (root, label) => {
    const s = [...root.querySelectorAll('span')].find((x) => norm(x.textContent) === label && x.nextElementSibling);
    return s ? norm(s.nextElementSibling.textContent) : null;
  };
  const pairAfter = (root, label) => {
    const els = [...root.querySelectorAll('*')];
    const i = els.findIndex((x) => x.children.length === 0 && norm(x.textContent) === label);
    if (i < 0) return null;
    for (let j = i + 1; j < Math.min(els.length, i + 12); j++) {
      const e = els[j];
      for (const t of [e.children.length === 0 ? norm(e.textContent) : '', e.getAttribute('aria-label') || '', e.getAttribute('title') || '']) {
        const m = NUM.exec(norm(t));
        if (m) return { now: toInt(m[1]), max: toInt(m[2]) };
      }
    }
    return null;
  };
  const idleState = () => {
    const START = ['▶ 開始掛機', '▶ 掛機'], STOP = ['■ 停止掛機', '■ 停止'];
    for (const b of document.querySelectorAll('button')) {
      const t = norm(b.textContent);
      if (START.includes(t)) return 'idle';
      if (STOP.includes(t)) return 'running';
      if (/^⏳ (停止中|等待補算|補算中)/.test(t)) return 'busy';
    }
    return null;
  };
  const status = () => {
    const lay = layout();
    if (lay !== 'classic') return fail(lay === 'ui2' ? '目前是新介面：自動地圖輪替只支援經典介面' : '找不到遊戲畫面（請先登入並進入角色）', { layout: lay });
    const loc = box('地點與戰況');
    let map = null, activity = null, target = null, targetHp = null, mvpKills = [];
    if (loc) {
      const lbl = [...loc.querySelectorAll('span')].find((s) => norm(s.textContent) === '地圖' && s.nextElementSibling && s.nextElementSibling.tagName === 'B');
      map = lbl ? norm(lbl.nextElementSibling.textContent) : null;
      activity = rowValue(loc, '行動');
      const t = rowValue(loc, '目標');
      target = t && t !== '無' ? t : null;
      targetHp = target ? pairAfter(loc, '目標') : null;
      const ul = loc.querySelector('ul[aria-label="MVP 最後一次擊殺"]');
      if (ul) mvpKills = [...ul.querySelectorAll('li')].map((li) => [...li.children].map((c) => norm(c.textContent).slice(0, 120))).filter((a) => a.length >= 1).slice(0, 20);
    }
    return { ok: true, layout: lay, tab: activeTab(), idle: idleState(), map, activity, target, targetHp, mvpKills, hasLocation: !!loc, ...live() };
  };

  // ───────── 戰鬥訊息：只取含指定 BOSS 名稱的行、MVP 擊殺訊息（kills；固定標記「【MVP擊殺】」，依實際樣本）、MVP 與掉落訊息（loot）；不擷取其他內容 ─────────
  const readLog = () => {
    const w = document.querySelector('div.log-window[role=log]');
    if (!w) return fail('找不到戰鬥訊息（請回到主控台一次讓畫面載入）');
    const names = Array.isArray(args.names) ? args.names.filter((n) => typeof n === 'string' && n.length >= 2).slice(0, 200) : [];
    const kills = args.kills === true;
    // v0.26.3：🏆 MVP 與掉落紀錄（loot）：訊息格式依網站前端程式碼（2026-12-11），與 LootRecord.cs 相同
    const loot = args.loot === true;
    const isLoot = (t) => /^★ MVP！/.test(t) || (/^打倒了 /.test(t) && t.includes('MVP 獎勵')) || t.includes('【MVP】') ||
      t.includes('【MVP擊殺】') || t.includes('【MVP掉寶】') || t.includes(' 掉落了卡片：') || t.includes(' 掉落了 ');
    const all = [...w.children].map((el) => ({ key: keyOf(el, 3), raw: norm(el.textContent) })).filter((x) => x.key);
    let start = 0, gap = false;
    if (args.after) { const i = all.findIndex((x) => x.key === String(args.after)); if (i >= 0) start = i + 1; else gap = all.length > 0; }
    const out = [];
    if (names.length > 0 || kills || loot) {
      for (const x of all.slice(start)) {
        const m = /^\[(\d{2}:\d{2}:\d{2})\]\s*(?:\[HP \d+% \/ SP \d+%\]\s*)?(.*)$/.exec(x.raw);
        const time = m ? m[1] : null, text = (m ? m[2] : x.raw).slice(0, 200);
        if ((kills && text.includes('【MVP擊殺】')) || (loot && isLoot(text)) || names.some((n) => text.includes(n))) out.push({ key: x.key, time, text });
      }
    }
    return { ok: true, entries: out.slice(-50), last: all.length ? all[all.length - 1].key : (args.after || null), gap };
  };

  // ───────── 最近的戰鬥訊息（v0.20.1 診斷：只在換圖失敗時讀取最後幾行，每行最多 160 字）─────────
  const recent = () => {
    const w = document.querySelector('div.log-window[role=log]');
    if (!w) return fail('找不到戰鬥訊息');
    const count = Math.max(1, Math.min(20, Number(args.count) || 10));
    const all = [...w.children].map((el) => ({ key: keyOf(el, 3), raw: norm(el.textContent) })).filter((x) => x.key);
    const out = all.slice(-count).map((x) => {
      const m = /^\[(\d{2}:\d{2}:\d{2})\]\s*(?:\[HP \d+% \/ SP \d+%\]\s*)?(.*)$/.exec(x.raw);
      return { key: x.key, time: m ? m[1] : null, text: (m ? m[2] : x.raw).slice(0, 160) };
    });
    return { ok: true, entries: out, last: all.length ? all[all.length - 1].key : null };
  };

  // ───────── 遊戲資料：全部地圖與每張地圖的 MVP／Boss ─────────
  const mapData = () => {
    const urls = [...new Set([
      ...performance.getEntriesByType('resource').map((e) => e.name),
      ...[...document.querySelectorAll('link[rel="modulepreload"]')].map((l) => l.href),
    ])].filter((u) => /^https:\/\/playpq\.com\/assets\/pack-[A-Za-z0-9_-]{4,40}\.js$/.test(u));
    if (urls.length === 0) return { state: 'error', error: '找不到遊戲資料（請先進入遊戲畫面）' };
    if (urls.length > 1) return { state: 'error', error: '找到多個版本的遊戲資料，請重新整理頁面後再試' };
    const url = urls[0], KEY = Symbol.for('mgb.rotationMapData.v2');
    let s = window[KEY];
    if (!s || s.url !== url) {
      s = { url, state: 'loading', json: null, error: null };
      window[KEY] = s;
      import(url).then((mod) => {
        try {
          const p = Object.values(mod || {}).find((v) => v && typeof v === 'object' && Array.isArray(v.maps) && Array.isArray(v.monsters));
          if (!p) throw new Error('找不到地圖／怪物資料');
          const mons = new Map(p.monsters.map((m) => [m.id, m]));
          const kind = (m) => (m && m.boss === 'mvp' ? 'mvp' : m && m.boss === 'boss' ? 'boss' : null);
          const maps = [];
          for (const mp of p.maps) {
            if (typeof mp.id !== 'string' || typeof mp.name !== 'string') continue;
            const bosses = [], seen = new Set();
            for (const sp of [...(mp.timed || []), ...(mp.spawns || [])]) {
              const m = mons.get(sp && sp.monsterId), k = kind(m);
              if (!k || typeof m.name !== 'string' || seen.has(m.id)) continue;
              seen.add(m.id);
              bosses.push({ id: m.id, name: m.name, kind: k });
            }
            // v0.26.4 MVP 雷達：定時出現的 MVP（遊戲資料 timed：respawnMs／varianceMs；group＝幾隻輪流出現，共用一個重生時間）
            const mvps = [], groups = new Map();
            for (const t of mp.timed || []) {
              const m = mons.get(t && t.monsterId);
              if (kind(m) !== 'mvp' || typeof m.name !== 'string' || !(t.respawnMs > 0)) continue;
              const r = Math.round(t.respawnMs / 60000), v = Math.round((Number(t.varianceMs) || 0) / 60000);
              if (typeof t.group === 'string') {
                const g = groups.get(t.group) || { names: [], respawn: r, variance: v };
                if (!g.names.includes(m.name)) g.names.push(m.name);
                groups.set(t.group, g);
              } else mvps.push({ names: [m.name], respawn: r, variance: v });
            }
            for (const g of groups.values()) mvps.push(g);
            maps.push({ id: mp.id, name: mp.name, type: String(mp.type || ''), bosses, mvps });
          }
          s.json = JSON.stringify({ maps }); s.state = 'ready';
        } catch (e) { s.state = 'error'; s.error = '遊戲資料格式與預期不同（' + e.message + '）'; }
      }, () => { s.state = 'error'; s.error = '無法讀取遊戲資料'; });
    }
    return s.state === 'ready' ? { state: 'ready', source: url.slice(url.lastIndexOf('/') + 1), data: s.json } : { state: s.state, error: s.error };
  };

  // ───────── v0.26.4 MVP 雷達：讀遊戲在掛機設定「地圖輪替」顯示的 MVP 重生狀態（唯讀）─────────
  const mvpTimers = () => {
    if (layout() === 'unknown') return fail('找不到遊戲畫面（請先登入並進入角色）');
    const f = settingsFiber();
    if (!f) return fail('請先打開「掛機設定」分頁', { loading: true });
    const p = f.memoizedProps;
    const sel = document.querySelector('select[aria-label="加入輪替的地圖"]');
    const boxes = [...document.querySelectorAll('[aria-label^="MVP 狀態 "]')];
    if (!sel && boxes.length === 0) {
      const ko = document.querySelector('[role=tablist][aria-label="OpenKore 設定檔"]');
      return ko ? fail('掛機設定沒有顯示「地圖輪替」：請把掛機設定上方的 OpenKore 分類切回第一個分類後再讀取')
        : fail('掛機設定還沒顯示「地圖輪替」', { loading: true });
    }
    const options = sel ? [...sel.querySelectorAll('option')].filter((o) => o.value)
      .map((o) => ({ mapId: String(o.value).slice(0, 40), text: norm(o.textContent).slice(0, 120) })).slice(0, 1500) : [];
    const status = boxes.map((el) => ({
      mapId: String(el.getAttribute('aria-label')).replace(/^MVP 狀態 /, '').slice(0, 40),
      lines: [...el.children].map((c) => norm(c.textContent)).filter((t) => t.startsWith('MVP ')).map((t) => t.slice(0, 200)).slice(0, 12),
    })).slice(0, 60);
    return {
      ok: true, ready: !sel || options.length > 0,
      characterId: p.characterId == null ? null : String(p.characterId),
      characterName: p.snap.character && typeof p.snap.character.name === 'string' ? p.snap.character.name : null,
      options, status, ...live(),
    };
  };

  // ───────── v0.26.6 新介面：打開「冒險 → 掛機設定 → 基本」讓 mvpTimers 讀得到；讀完一步一步還原 ─────────
  const floatNav = () => {
    if (layout() !== 'ui2') return fail('目前不是新介面');
    const dock = document.querySelector('nav.ui2-dock[aria-label="主選單"]');
    if (!dock) return fail('讀不到新介面下方的主選單');
    const textOnly = (b) => norm([...b.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue).join(''));
    const wins = [...document.querySelectorAll('section.xp-window.ui2-float')].filter((s) => s.getAttribute('aria-label') === '冒險');
    if (wins.length > 1) return fail('畫面上有多個「冒險」視窗');
    const w = wins[0] || null;
    const tabsOf = (x) => [...x.querySelectorAll('[role="tablist"].ui2-tabs [role="tab"]')].filter((t) => t.closest('section.ui2-float') === x);
    const catNav = (x) => x.querySelector('nav[aria-label="設定分類"]');
    const cats = (x) => { const n = catNav(x); return n ? [...n.querySelectorAll('button')] : []; };
    if (args.tab === 'auto') {
      if (!w) {
        const h = [...dock.querySelectorAll('button.ui2-hub')].filter((b) => textOnly(b) === '冒險');
        if (h.length !== 1) return fail('找不到下方的「冒險」按鈕');
        if (h[0].getAttribute('aria-pressed') === 'true') return { ok: true, clicked: false, step: 'wait' };
        h[0].click();
        return { ok: true, clicked: true, step: 'open', close: true };
      }
      const tabs = tabsOf(w), sel = tabs.find((t) => t.getAttribute('aria-selected') === 'true'), want = tabs.find((t) => norm(t.textContent) === '掛機設定');
      if (!want) return fail('「冒險」視窗沒有「掛機設定」分頁');
      if (want !== sel) { want.click(); return { ok: true, clicked: true, step: 'tab', prevTab: sel ? norm(sel.textContent).slice(0, 20) : null }; }
      const cs = cats(w);
      if (cs.length === 0) return { ok: true, clicked: false, step: 'wait' };   // 掛機設定還在載入
      const cur = cs.find((b) => b.getAttribute('aria-current') === 'page'), base = cs.find((b) => textOnly(b) === '基本');
      if (!base) return fail('掛機設定沒有「基本」分類');
      const search = [...w.querySelectorAll('input[type=search]')].find((x) => x.closest('section.ui2-float') === w);
      if (cur !== base || (search && search.value !== '')) {
        base.click();
        return { ok: true, clicked: true, step: 'category', prevCategory: cur && cur !== base ? textOnly(cur).slice(0, 20) : null };
      }
      return { ok: true, clicked: false, step: 'done' };
    }
    if (args.tab === 'restore') {
      if (!w) return { ok: true, clicked: false, did: 'none' };
      if (typeof args.category === 'string' && args.category) {
        const b = cats(w).find((x) => textOnly(x) === args.category);
        if (b && b.getAttribute('aria-current') !== 'page') { b.click(); return { ok: true, clicked: true, did: 'category' }; }
        return { ok: true, clicked: false, did: 'category' };
      }
      if (typeof args.prevTab === 'string' && args.prevTab) {
        const t = tabsOf(w).find((x) => norm(x.textContent) === args.prevTab);
        if (t && t.getAttribute('aria-selected') !== 'true') { t.click(); return { ok: true, clicked: true, did: 'tab' }; }
        return { ok: true, clicked: false, did: 'tab' };
      }
      if (args.close === true) {
        const c = [...w.querySelectorAll('button')].find((x) => x.getAttribute('aria-label') === '關閉冒險' && x.closest('section.ui2-float') === w);
        if (!c) return fail('找不到「冒險」視窗的關閉按鈕');
        c.click();
        return { ok: true, clicked: true, did: 'close' };
      }
      return { ok: true, clicked: false, did: 'none' };
    }
    return fail('未知的操作');
  };

  // ───────── 換地圖（每次一個動作；只動掛機地圖）─────────
  const needSettings = () => {
    const f = settingsFiber();
    if (!f) return fail('請先打開「掛機設定」分頁');
    if (args.characterId != null && String(f.memoizedProps.characterId) !== String(args.characterId)) return fail('畫面上的角色與預期不同，沒有修改');
    return null;
  };
  const edit = () => {
    const bad = needSettings();
    if (bad) return bad;
    switch (op) {
      case 'mapSearch': {
        const g = mapGroup(); const inp = g && g.querySelector('input');
        if (!inp) return fail('找不到掛機地圖的搜尋框');
        setValue(inp, String(args.text || ''));
        return { ok: true };
      }
      case 'mapClick': {
        const g = mapGroup();
        if (!g) return fail('找不到「掛機地圖」');
        const b = [...g.querySelectorAll('button[aria-pressed]')].find((x) => keyOf(x, 0) === String(args.mapId));
        if (!b) return fail('掛機地圖清單中找不到這張地圖（' + args.mapId + '）', { notListed: true });
        if (b.getAttribute('aria-pressed') === 'true') return { ok: true, clicked: false };
        b.click();
        return { ok: true, clicked: true };
      }
      case 'apply': {
        const b = applyButtons().find((x) => !x.disabled);
        if (!b) return dirty() ? fail('「套用設定」目前無法按下') : { ok: true, clicked: false };
        b.click();
        return { ok: true, clicked: true };
      }
      case 'revert': {
        // 只在自己剛改了掛機地圖、但套用失敗時使用（修改前已確認沒有其他未套用的修改）
        const bar = document.querySelector('[role=group][aria-label="套用設定（底部）"]');
        const b = bar && [...bar.querySelectorAll('button')].find((x) => norm(x.textContent) === '還原');
        if (!b) return { ok: true, clicked: false };
        b.click();
        return { ok: true, clicked: true };
      }
    }
    return fail('未知的操作');
  };

  // ───────── 診斷（只回報找得到哪些元素與數量，不含帳號、聊天或訊息內容）─────────
  const diagnose = () => {
    const f = settingsFiber();
    const loc = box('地點與戰況');
    const logw = document.querySelector('div.log-window[role=log]');
    const g = mapGroup();
    return {
      ok: true,
      bundle: ([...document.scripts].map((s) => s.src).find((s) => /\/assets\/index-[\w-]+\.js$/.test(s)) || '').replace(/^.*\//, ''),
      layout: layout(), tab: activeTab(), tabs: menuItems().map((b) => keyOf(b, 0)),
      reactFiber: !!fiberOf(document.querySelector('button')),
      settings: {
        component: !!f, dirty: dirty(),
        mapGroup: !!g, mapButtons: g ? g.querySelectorAll('button[aria-pressed]').length : 0, mapSearch: !!(g && g.querySelector('input')),
        applyButtons: [...document.querySelectorAll('button.xp-btn.primary')].filter((x) => norm(x.textContent) === '套用設定').length,
      },
      console: {
        location: !!loc, mapLabel: !!(loc && [...loc.querySelectorAll('span')].some((s) => norm(s.textContent) === '地圖')),
        activity: !!(loc && rowValue(loc, '行動') !== null), target: !!(loc && rowValue(loc, '目標') !== null),
        mvpKillList: !!(loc && loc.querySelector('ul[aria-label="MVP 最後一次擊殺"]')), idleButton: idleState(),
        logWindow: !!logw, logEntries: logw ? logw.children.length : 0, logKeys: logw ? [...logw.children].slice(-5).every((el) => !!keyOf(el, 3)) : false,
      },
    };
  };

  switch (op) {
    case 'status': return status();
    case 'settings': return settings();
    case 'log': return readLog();
    case 'recent': return recent();
    case 'mapData': return mapData();
    case 'mvpTimers': return mvpTimers();
    case 'diagnose': return diagnose();
    case 'nav': {
      if (args.float === true) return floatNav();
      if (layout() !== 'classic') return fail('目前不是經典介面');
      const b = menuItems().find((x) => keyOf(x, 0) === String(args.tab));
      if (!b) return fail('找不到分頁');
      if (b.getAttribute('aria-pressed') === 'true') return { ok: true, clicked: false };
      b.click();
      return { ok: true, clicked: true };
    }
    case 'mapSearch': case 'mapClick': case 'apply': case 'revert':
      return edit();
    case 'resume': {
      // 只在狀態列顯示「○ 超過 20 分鐘沒有操作，已暫停即時畫面」時，按遊戲自己的「繼續」（恢復即時畫面，遊戲會照官方流程補算）；
      // 「在這裡繼續」（角色在別的視窗開啟）不按，其他狀態不動。
      const bar = statusBar();
      const span = bar && [...bar.querySelectorAll('span')].find((x) => norm(x.textContent).startsWith('○ 超過 20 分鐘沒有操作'));
      const b = span && [...span.querySelectorAll('button')].find((x) => norm(x.textContent) === '繼續' && !x.disabled);
      if (!b) return { ok: true, clicked: false, ...live() };
      b.click();
      return { ok: true, clicked: true };
    }
  }
  return fail('未知的操作');
})
);
  const DROPS = (
// MiniGameBrowser 🗺️ 地圖掉落查詢：頁面腳本（私人版與分享版共用，唯讀）
//   load    ：讀取遊戲本身已載入的資料檔（/assets/pack-*.js，與官方冒險資料庫相同的資料），整理成精簡 JSON
//   current ：讀取目前地圖名稱（經典介面主控台「地點與戰況」，或新介面「地點與目標」視窗）
// 不點擊、不送出事件、不改變網頁、不攔截網路請求、不讀 Cookie／Storage、不使用 fetch。
// import() 取得的是頁面已載入的同一個模組（同一個網址只會有一份）；結果暫存在頁面上不可列舉的 Symbol 屬性。
((op) => {
  'use strict';
  if (location.protocol !== 'https:' || location.hostname !== 'playpq.com' || location.port !== '') return { state: 'error', error: '只能在 https://playpq.com/ 使用' };
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const visible = (el) => !!el && el.isConnected && el.getClientRects().length > 0;

  if (op === 'current') {
    // 經典介面：主控台 fieldset「地點與戰況」；新介面：視窗「地點與目標」（.xp-window > .xp-title > .caption）。兩者都有「地圖」＋<b>名稱</b>
    const boxes = [];
    for (const l of document.querySelectorAll('fieldset > legend'))
      if (/(^|[\s▼▶])地點與戰況$/.test(norm(l.textContent)) && visible(l)) boxes.push(l.parentElement);
    for (const c of document.querySelectorAll('.xp-window > .xp-title > .caption'))
      if (norm(c.textContent) === '地點與目標' && visible(c)) boxes.push(c.parentElement.parentElement);
    if (boxes.length === 0) return { ok: false, error: '畫面上沒有「地點與戰況」或「地點與目標」：請打開後再偵測，或手動選擇地圖' };
    const names = new Set();
    for (const box of boxes) {
      const label = [...box.querySelectorAll('span')].find((s) => norm(s.textContent) === '地圖' && s.nextElementSibling && s.nextElementSibling.tagName === 'B');
      if (label && visible(label)) names.add(norm(label.nextElementSibling.textContent));
    }
    if (names.size === 0) return { ok: false, error: '「地點與戰況／地點與目標」已收合或沒有顯示地圖：請展開後再偵測，或手動選擇地圖' };
    if (names.size > 1) return { ok: false, error: '畫面上有多個不同的地圖名稱，請手動選擇地圖' };
    return { ok: true, name: [...names][0] };
  }

  if (op !== 'load') return { state: 'error', error: '未知的操作' };

  /*COMPACT-BEGIN*/
  const compact = (exportsObj) => {
    const p = Object.values(exportsObj || {}).find((v) => v && typeof v === 'object' && Array.isArray(v.maps) && Array.isArray(v.monsters) && Array.isArray(v.items));
    if (!p) throw new Error('找不到地圖／怪物／道具資料');
    if (p.version !== 1) throw new Error('資料版本 ' + p.version);
    const num = (v, what) => { if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(what); return v; };
    const str = (v, what) => { if (typeof v !== 'string') throw new Error(what); return v; };
    const used = new Set();
    const pair = (d) => { used.add(num(d.itemId, '道具 ID')); return [d.itemId, num(d.rate, '機率')]; };
    const monsters = p.monsters.map((m) => ({
      id: num(m.id, '怪物 ID'), name: str(m.name, '怪物名稱'), lv: num(m.lv, '等級'), boss: m.boss ? 1 : 0,
      drops: (m.drops || []).map(pair), card: m.card ? pair(m.card) : null, mvp: (m.mvpDrops || []).map(pair),
    }));
    const maps = p.maps.map((m) => ({
      id: str(m.id, '地圖 ID'), name: str(m.name, '地圖名稱'), type: str(m.type || '', '地圖類型'),
      aliases: Array.isArray(m.aliases) ? m.aliases.filter((a) => typeof a === 'string') : [],
      spawns: (m.spawns || []).map((s) => [num(s.monsterId, '出現怪物'), num(s.count, '數量')]),
      timed: (m.timed || []).map((s) => [num(s.monsterId, '出現怪物'), num(s.count, '數量'), num(s.respawnMs, '重生時間'), num(s.varianceMs || 0, '重生誤差')]),
    }));
    const items = p.items.filter((i) => used.has(i.id)).map((i) => [num(i.id, '道具 ID'), str(i.name, '道具名稱'), str(i.category, '道具分類')]);
    return { version: p.version, maps, monsters, items };
  };
  /*COMPACT-END*/

  const urls = [...new Set([
    ...performance.getEntriesByType('resource').map((e) => e.name),
    ...[...document.querySelectorAll('link[rel="modulepreload"]')].map((l) => l.href),
  ])].filter((u) => /^https:\/\/playpq\.com\/assets\/pack-[A-Za-z0-9_-]{4,40}\.js$/.test(u));
  if (urls.length === 0) return { state: 'error', error: '找不到遊戲資料（請先進入遊戲畫面再查詢）' };
  if (urls.length > 1) return { state: 'error', error: '找到多個版本的遊戲資料，請重新整理頁面後再試' };
  const url = urls[0];
  const KEY = Symbol.for('mgb.mapDrops.v1');
  let s = window[KEY];
  if (!s || s.url !== url) {
    s = { url, state: 'loading', json: null, error: null };
    window[KEY] = s;
    import(url).then(
      (mod) => { try { s.json = JSON.stringify(compact(mod)); s.state = 'ready'; } catch (e) { s.state = 'error'; s.error = '遊戲資料格式與預期不同（' + e.message + '）'; } },
      () => { s.state = 'error'; s.error = '無法讀取遊戲資料'; });
  }
  return s.state === 'ready' ? { state: 'ready', source: url.slice(url.lastIndexOf('/') + 1), data: s.json } : { state: s.state, error: s.error };
})
);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const validMapId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 40 && /^[A-Za-z0-9_.-]+$/.test(id);
  let busy = '';   // 正在讀取遊戲畫面的功能（同時只做一件）

  // ───────── 📡 MVP 雷達（遊戲自己算的重生時間；讀完切回原本的分頁，不改設定） ─────────

  let gameMaps = null;
  async function loadMaps() {
    if (gameMaps) return null;
    for (let i = 0; i < 40; i++) {
      const r = ROT('mapData');
      if (r && r.state === 'ready') {
        let root;
        try { root = JSON.parse(r.data); } catch (e) { return '遊戲資料格式不正確'; }
        const seen = new Set(), out = [];
        for (const m of root.maps || []) {
          if (!m || !validMapId(m.id) || typeof m.name !== 'string' || seen.has(m.id)) continue;
          seen.add(m.id);
          const mvps = [];
          for (const t of m.mvps || []) {
            const names = [...new Set((t.names || []).filter((x) => typeof x === 'string').map((x) => x.trim()).filter((x) => x.length >= 1 && x.length <= 40))].slice(0, 10);
            const rs = t.respawn, v = t.variance || 0;
            if (names.length && Number.isInteger(rs) && rs >= 1 && rs <= 100000 && Number.isInteger(v) && v >= 0 && v <= 100000) mvps.push({ names, respawn: rs, variance: v });
          }
          out.push({ id: m.id, name: m.name.trim(), mvps });
        }
        if (!out.length) return '遊戲資料中沒有地圖';
        gameMaps = out;
        return null;
      }
      if (r && r.state === 'loading') { await sleep(400); continue; }
      return (r && r.error) || '無法讀取遊戲資料';
    }
    return '讀取遊戲資料逾時，請稍後再試';
  }

  function parseTimers(o) {
    if (!o || typeof o !== 'object') return { ok: false, error: '頁面回應格式不正確' };
    if (!o.ok) return { ok: false, error: String(o.error || '無法讀取 MVP 重生時間').slice(0, 160), loading: !!o.loading };
    const timers = {};
    for (const x of o.options || []) {
      if (!x || !validMapId(x.mapId)) continue;
      const t = String(x.text || '');
      let m;
      if (t.endsWith('・MVP 活著')) timers[x.mapId] = { state: 'alive' };
      else if (t.endsWith('・MVP 還沒開始計時')) timers[x.mapId] = { state: 'notStarted' };
      else if ((m = /・MVP 約 (\d{1,6}) 分鐘後重生$/.exec(t))) timers[x.mapId] = { state: 'respawning', minutes: +m[1] };
    }
    for (const x of o.status || []) {
      if (!x || !validMapId(x.mapId)) continue;
      let alive = false, notStarted = false, soonest = null;
      for (const l of x.lines || []) {
        let m;
        if (l.startsWith('MVP 活著')) alive = true;
        else if (l.startsWith('MVP 還沒開始計時')) notStarted = true;
        else if ((m = /^MVP 重生中，還有約 (\d{1,6}) 分鐘/.exec(l))) soonest = soonest == null ? +m[1] : Math.min(soonest, +m[1]);
      }
      if (alive) timers[x.mapId] = { state: 'alive' };
      else if (soonest != null) timers[x.mapId] = { state: 'respawning', minutes: soonest };
      else if (notStarted) timers[x.mapId] = { state: 'notStarted' };
    }
    const opts = (o.options || []).map((x) => String(x && x.text || ''));
    const withMvp = opts.filter((t) => t.includes('MVP'));
    const debug = `地圖選單 ${opts.length} 項（含「MVP」${withMvp.length} 項）、輪替中的 MVP 狀態 ${(o.status || []).length} 張、解讀成功 ${Object.keys(timers).length} 張` +
      (withMvp.length ? `\n範例：${withMvp.slice(0, 3).join('｜')}` : opts.length ? `\n範例：${opts.slice(0, 3).join('｜')}` : '');
    return { ok: true, ready: !!o.ready, name: typeof o.characterName === 'string' ? o.characterName : null, timers, debug };
  }

  async function pollTimers() {
    let r = parseTimers(ROT('mvpTimers'));
    for (let waited = 0; !(r.ok && r.ready) && (r.ok || r.loading) && waited < 15000; waited += 500) {
      await sleep(500);
      r = parseTimers(ROT('mvpTimers'));
    }
    if (!r.ok) throw new Error(r.error || '讀不到 MVP 重生時間');
    if (!r.ready) throw new Error('15 秒內地圖選單沒有載入');
    return r;
  }

  async function radarRead() {
    const st0 = ROT('status');
    if (st0 && !st0.ok && st0.layout === 'ui2') return radarReadFloat();
    if (!st0 || !st0.ok) throw new Error((st0 && st0.error) || '讀不到遊戲畫面');
    if (st0.catchingUp) throw new Error('遊戲正在補算進度，稍後再讀');
    const back = st0.tab || 'console';
    try {
      if (st0.tab !== 'auto') {
        const n = ROT('nav', { tab: 'auto' });
        if (!n || !n.ok) throw new Error('無法切到「掛機設定」：' + ((n && n.error) || ''));
      }
      return await pollTimers();
    } finally {
      if (back !== 'auto') ROT('nav', { tab: back });
    }
  }

  /** 新介面：打開「冒險 → 掛機設定 → 基本」讀完，再一步一步還原。 */
  async function radarReadFloat() {
    let close = false, prevTab = null, prevCategory = null;
    try {
      for (let step = 0; step <= 30; step++) {
        const n = ROT('nav', { tab: 'auto', float: true });
        if (!n || !n.ok) throw new Error('無法打開「冒險 → 掛機設定」：' + ((n && n.error) || ''));
        close = close || !!n.close;
        prevTab = prevTab || n.prevTab || null;
        prevCategory = prevCategory || n.prevCategory || null;
        if (n.step === 'done') return await pollTimers();
        await sleep(500);
      }
      throw new Error('無法打開「冒險 → 掛機設定」：畫面一直沒有變化');
    } finally {
      for (let step = 0; step < 6 && (prevCategory || prevTab || close); step++) {
        const a = { tab: 'restore', float: true, close };
        if (prevCategory) a.category = prevCategory;
        if (prevTab) a.prevTab = prevTab;
        const r = ROT('nav', a);
        if (!r || !r.ok) break;
        if (r.did === 'category') prevCategory = null;
        else if (r.did === 'tab') prevTab = null;
        else { close = false; prevTab = null; prevCategory = null; }
        if (r.clicked) await sleep(500);
      }
    }
  }

  const radar = { loading: false, error: '', rows: [], at: 0, name: '', debug: '' };
  async function radarRefresh() {
    if (busy || st.screen !== 'game') { radar.error = st.screen !== 'game' ? '請先進入角色' : '正在處理其他功能，請稍候'; ui.render(); return; }
    busy = 'radar'; radar.loading = true; radar.error = ''; ui.render();
    try {
      const err = await loadMaps();
      if (err) throw new Error(err);
      const r = await radarRead();
      const rows = [];
      for (const m of gameMaps) for (const mvp of m.mvps) {
        const t = r.timers[m.id];
        const order = !t ? 3 : t.state === 'alive' ? 0 : t.state === 'respawning' ? 1 : 2;
        const label = !t ? '　 沒有資料' : t.state === 'alive' ? '🟢 活著' : t.state === 'respawning' ? `⚪ 約 ${t.minutes} 分鐘後重生` : '⚫ 還沒開始計時';
        const rt = mvp.variance > 0 ? `${mvp.respawn}～${mvp.respawn + mvp.variance} 分` : `${mvp.respawn} 分`;
        rows.push({ order: order * 100000 + (t && t.minutes || 0), text: `${label}｜${mvp.names.join('／')}｜${m.name}（重生 ${rt}）` });
      }
      rows.sort((a, b) => a.order - b.order);
      radar.rows = rows.map((x) => x.text);
      radar.at = now();
      radar.name = r.name || st.name || '';
      radar.debug = r.debug || '';
    } catch (e) {
      radar.error = e.message || String(e);
    } finally {
      radar.loading = false; busy = ''; ui.render();
    }
  }

  // ───────── 🗺 地圖掉落（遊戲本身已載入的資料；機率是 1 倍基準率） ─────────

  let dropDb = null;
  async function loadDrops() {
    if (dropDb) return null;
    for (let i = 0; i < 75; i++) {
      const o = DROPS('load');
      if (!o) return '頁面已切換或無法讀取';
      if (o.state === 'ready') {
        let r;
        try { r = JSON.parse(o.data); } catch (e) { return '遊戲資料格式與預期不同，無法查詢'; }
        if (!r || r.version !== 1 || !Array.isArray(r.maps) || !Array.isArray(r.monsters)) return '遊戲資料格式與預期不同，無法查詢';
        const items = new Map((r.items || []).map((x) => [x[0], x[1]]));
        const monsters = new Map(r.monsters.map((m) => [m.id, m]));
        const maps = r.maps.map((m) => ({ id: m.id, name: m.name, aliases: m.aliases || [],
          spawns: (m.spawns || []).map((x) => ({ id: x[0], count: x[1], timed: false })).concat((m.timed || []).map((x) => ({ id: x[0], count: x[1], timed: true, respawn: x[2], variance: x[3] || 0 }))) }));
        if (!maps.length || !monsters.size) return '遊戲資料格式與預期不同，無法查詢';
        dropDb = { maps, monsters, items };
        return null;
      }
      if (o.state === 'loading') { await sleep(200); continue; }
      return String(o.error || '無法讀取遊戲資料').slice(0, 160);
    }
    return '讀取遊戲資料逾時，請稍後再試';
  }
  const rate = (r) => r >= 10000 ? '100%' : r % 100 === 0 ? `${r / 100}%` : `${(r / 100).toFixed(2)}%`;
  function describeMap(m) {
    const db = dropDb, it = (id) => db.items.get(id) || `#${id}`;
    const out = [`【${m.name}】（${m.id}）`, '機率是 1 倍基準率（遊戲資料，和官方冒險資料庫相同）'];
    const sp = m.spawns.slice().sort((a, b) => (a.timed === b.timed ? 0 : a.timed ? -1 : 1) || ((db.monsters.get(a.id) || {}).lv || 0) - ((db.monsters.get(b.id) || {}).lv || 0));
    for (const s of sp) {
      const mo = db.monsters.get(s.id);
      if (!mo) continue;
      let line = `\n▸ ${mo.name} Lv.${mo.lv}${mo.boss ? '（BOSS）' : ''} ×${s.count}`;
      if (s.timed) line += `｜重生 ${Math.floor(s.respawn / 60000)}${s.variance > 0 ? '～' + Math.floor((s.respawn + s.variance) / 60000) : ''} 分`;
      out.push(line);
      const drops = (mo.drops || []).slice().sort((a, b) => b[1] - a[1]).map((d) => `${it(d[0])} ${rate(d[1])}`).join('、');
      if (drops) out.push('　掉落：' + drops);
      if (mo.card) out.push(`　卡片：${it(mo.card[0])} ${rate(mo.card[1])}`);
      if ((mo.mvp || []).length) out.push('　MVP 獎勵：' + mo.mvp.map((d) => `${it(d[0])} ${rate(d[1])}`).join('、'));
    }
    return out.join('\n');
  }
  const drops = { loading: false, error: '', text: '', query: '' };
  async function dropsShow(mapId) {
    if (st.screen !== 'game') { drops.error = '請先進入角色'; ui.render(); return; }
    drops.loading = true; drops.error = ''; ui.render();
    try {
      const err = await loadDrops();
      if (err) throw new Error(err);
      let map = null;
      if (mapId) map = dropDb.maps.find((m) => m.id === mapId) || null;
      else {
        const c = DROPS('current');
        if (!c || !c.ok) throw new Error((c && c.error) || '讀不到目前地圖');
        const n = String(c.name || '').trim();
        const hits = dropDb.maps.filter((m) => m.name === n);
        const list = hits.length ? hits : dropDb.maps.filter((m) => m.aliases.includes(n));
        if (list.length !== 1) throw new Error(`找不到「${n}」的資料，請用下面的搜尋選擇地圖`);
        map = list[0];
      }
      if (!map) throw new Error('找不到這張地圖');
      drops.text = describeMap(map);
    } catch (e) {
      drops.error = e.message || String(e);
    } finally {
      drops.loading = false; ui.render();
    }
  }
  function dropsSearch(q) {
    if (!dropDb) return [];
    q = norm(q).toLowerCase();
    if (!q) return [];
    return dropDb.maps.filter((m) => m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q) || m.aliases.some((a) => a.toLowerCase().includes(q))).slice(0, 30);
  }

  // ───────── 介面：懸浮按鈕＋面板（Shadow DOM，遊戲更新畫面不會洗掉） ─────────

  const ui = (() => {
    let host = null, root = null, bubble = null, panel = null, open = false, diag = null, tab = 'main';
    const CSS = `
      :host { all: initial; }
      * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; font-family: -apple-system, "PingFang TC", "Noto Sans TC", sans-serif; }
      .bubble { position: fixed; width: 52px; height: 52px; border-radius: 26px; background: rgba(30,60,160,.72); color: #fff; font-size: 26px;
        display: flex; align-items: center; justify-content: center; box-shadow: 0 2px 10px rgba(0,0,0,.35); touch-action: none; user-select: none; -webkit-user-select: none; z-index: 4; }
      .bubble.alert { background: rgba(200,60,40,.85); }
      .bubble.tab { width: 16px; height: 56px; font-size: 0; opacity: .55; box-shadow: none; transition: opacity .2s; }
      .bubble.tab.left { border-radius: 0 10px 10px 0; }
      .bubble.tab.right { border-radius: 10px 0 0 10px; }
      .panel { position: fixed; left: 50%; transform: translateX(-50%); top: max(10px, env(safe-area-inset-top)); width: min(440px, calc(100vw - 16px));
        max-height: calc(100vh - 20px - env(safe-area-inset-top) - env(safe-area-inset-bottom)); overflow-y: auto; -webkit-overflow-scrolling: touch;
        background: rgba(255,255,255,.96); color: #222; border-radius: 14px; box-shadow: 0 6px 24px rgba(0,0,0,.4); z-index: 3; font-size: 14px; }
      .head { position: sticky; top: 0; background: #2F55C8; color: #fff; padding: 10px 12px; display: flex; align-items: center; gap: 8px; border-radius: 14px 14px 0 0; }
      .head .title { flex: 1; font-weight: 600; font-size: 15px; }
      .head .x { font-size: 20px; padding: 0 6px; }
      .body { padding: 8px 12px 14px; }
      .sec { color: #2F55C8; font-weight: 700; font-size: 13px; margin: 12px 0 4px; }
      .row { display: flex; gap: 6px; margin: 4px 0; flex-wrap: wrap; }
      button { flex: 1 1 0; min-height: 42px; min-width: 0; border: 1px solid #c9d2ea; background: #eef2fb; color: #1d2b55; border-radius: 10px; font-size: 14px; padding: 6px 4px; }
      button:active { background: #d6def5; }
      button.on { background: #2F55C8; color: #fff; border-color: #2F55C8; }
      button.slot { flex: 1 1 30%; font-size: 13px; line-height: 1.2; }
      button.slot small { display: block; font-size: 11px; opacity: .85; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      button:disabled { opacity: .45; }
      label.chk { display: flex; align-items: center; gap: 8px; min-height: 36px; font-size: 14px; }
      label.chk input { width: 22px; height: 22px; }
      .note { color: #555; font-size: 12.5px; margin: 4px 0; white-space: pre-wrap; }
      .status { background: #f3f5fb; border-radius: 8px; padding: 8px; font-size: 13px; white-space: pre-wrap; }
      .log { font-size: 11.5px; color: #444; white-space: pre-wrap; max-height: 180px; overflow-y: auto; background: #fafafa; border-radius: 8px; padding: 6px; }
      table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
      td { border-bottom: 1px solid #eee; padding: 5px 2px; vertical-align: top; }
      td:first-child { color: #555; width: 48%; }
      .tabs { display: flex; gap: 6px; }
      .soon { color: #999; font-size: 12.5px; }
    `;

    function mount() {
      if (host && host.isConnected) return;
      host = document.createElement('div');
      host.id = 'pqm-host';
      host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;';
      root = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = CSS;
      root.appendChild(style);
      bubble = document.createElement('div');
      bubble.className = 'bubble';
      bubble.textContent = '🎮';
      root.appendChild(bubble);
      panel = document.createElement('div');
      panel.className = 'panel';
      panel.style.display = 'none';
      root.appendChild(panel);
      document.documentElement.appendChild(host);
      placeBubble();
      dragBubble();
      armCollapse();
      render();
    }

    // 遊戲換畫面時如果把面板移除，馬上掛回去
    new MutationObserver(() => { if (host && !host.isConnected) { host = null; mount(); } })
      .observe(document.documentElement, { childList: true });

    // 閒置 3 秒（面板關著、沒有拖動）就縮成貼在畫面邊緣的一小條；點一下直接打開面板
    let collapsed = false, idleTimer = 0;
    function placeBubble() {
      const p = cfg.bubble || { x: innerWidth - 66, y: Math.round(innerHeight * 0.55) };
      const y = Math.min(Math.max(4, p.y), innerHeight - 56);
      bubble.style.top = y + 'px';
      if (collapsed) {
        const left = p.x + 26 < innerWidth / 2;
        bubble.classList.add('tab'); bubble.classList.toggle('left', left); bubble.classList.toggle('right', !left);
        bubble.style.left = (left ? 0 : innerWidth - 16) + 'px';
      } else {
        bubble.classList.remove('tab', 'left', 'right');
        bubble.style.left = Math.min(Math.max(4, p.x), innerWidth - 56) + 'px';
      }
    }
    function armCollapse() {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { if (!open) { collapsed = true; placeBubble(); } }, 3000);
    }
    function expand() { clearTimeout(idleTimer); if (collapsed) { collapsed = false; placeBubble(); } }
    addEventListener('resize', () => { if (bubble) placeBubble(); });

    function dragBubble() {
      let sx = 0, sy = 0, ox = 0, oy = 0, moved = false, id = null, dragEnd = 0, wasCollapsed = false;
      bubble.addEventListener('pointerdown', (e) => {
        id = e.pointerId; moved = false; sx = e.clientX; sy = e.clientY;
        wasCollapsed = collapsed;
        expand();
        ox = parseFloat(bubble.style.left); oy = parseFloat(bubble.style.top);
        bubble.setPointerCapture(id);
        e.preventDefault();
      });
      bubble.addEventListener('pointermove', (e) => {
        if (e.pointerId !== id) return;
        const dx = e.clientX - sx, dy = e.clientY - sy;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 8) return;
        moved = true;
        bubble.style.left = Math.min(Math.max(4, ox + dx), innerWidth - 56) + 'px';
        bubble.style.top = Math.min(Math.max(4, oy + dy), innerHeight - 56) + 'px';
      });
      const end = (e) => {
        if (e.pointerId !== id) return;
        id = null;
        if (moved) { cfg.bubble = { x: parseFloat(bubble.style.left), y: parseFloat(bubble.style.top) }; save(); dragEnd = Date.now(); armCollapse(); }
      };
      bubble.addEventListener('pointerup', end);
      bubble.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (Date.now() - dragEnd > 400) toggle(); });
      bubble.addEventListener('pointercancel', (e) => { if (e.pointerId === id) { id = null; armCollapse(); } });
    }

    let openedAt = 0;
    function toggle() {
      open = !open;
      if (open) { openedAt = Date.now(); expand(); } else armCollapse();
      panel.style.display = open ? 'block' : 'none';
      render();
    }
    const guarded = () => Date.now() - openedAt < 600;

    const el = (tag, props, ...kids) => {
      const e = document.createElement(tag);
      if (props) for (const [k, v] of Object.entries(props)) {
        if (k === 'on') for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
        else if (k === 'class') e.className = v;
        else if (k in e) e[k] = v; else e.setAttribute(k, v);
      }
      for (const k of kids) if (k != null) e.append(k);
      return e;
    };
    const btn = (text, fn, extra) => el('button', Object.assign({ textContent: text, on: { click: (e) => { e.stopPropagation(); if (!guarded()) fn(); } } }, extra || {}));
    const check = (text, value, fn) => el('label', { class: 'chk' }, el('input', { type: 'checkbox', checked: value, on: { change: (e) => { if (guarded()) { e.target.checked = !e.target.checked; return; } fn(e.target.checked); } } }), text);

    const screenName = { select: '選角畫面', game: '遊戲中', login: '登入畫面（請手動登入）', loading: '讀取中' };

    function statusText() {
      const b = binding(cfg.slot);
      const lines = [`畫面：${screenName[st.screen] || st.screen}${st.name ? `　角色：${st.name}` : ''}`];
      lines.push(`目前格子：${cfg.slot}${b ? `「${b.name}」` : '（未固定）'}`);
      if (st.screen === 'game') {
        const s = idleState();
        lines.push('掛機：' + ({ idle: '停止中', running: '掛機中', busy: '⏳ 處理中', mixed: '狀態不一致' }[s] || '—'));
      }
      if (st.switching) lines.push('⏳ 換角色中…');
      if (st.reenterAt) lines.push(`⏳ ${Math.max(0, Math.ceil((st.reenterAt - now()) / 1000))} 秒後自動重新進入（自己選角色就取消）`);
      if (st.message) lines.push(st.message);
      return lines.join('\n');
    }

    let lastHtmlKey = '';
    function render() {
      if (!bubble) return;
      bubble.classList.toggle('alert', st.select === 'STOPPED');
      if (!open) return;
      if (root.activeElement && root.activeElement.tagName === 'INPUT' && root.activeElement.type === 'search') return;   // 打字中不重畫
      // 狀態列每次更新；整個面板只在內容改變時重畫（避免打斷點擊）
      const key = JSON.stringify([tab, radar, drops.loading, drops.error, drops.text, !!dropDb, cfg, st.screen, st.name, st.select, st.message, !!st.switching, logLines.length, logLines[0], diag && diag.length, Math.ceil(st.reenterAt / 1000), idleState()]);
      if (key === lastHtmlKey) return;
      lastHtmlKey = key;
      const b = binding(cfg.slot);
      const kids = [];
      kids.push(el('div', { class: 'head' },
        el('div', { class: 'title', textContent: `${cfg.slot}｜${st.name || (b ? b.name : '未進入角色')}` }),
        el('div', { class: 'x', textContent: '✕', on: { click: () => { if (!guarded()) toggle(); } } })));
      const body = el('div', { class: 'body' });
      body.append(el('div', { class: 'status', textContent: statusText() }));
      body.append(el('div', { class: 'row tabs' },
        btn('主要', () => { tab = 'main'; render(); }, { class: tab === 'main' ? 'on' : '' }),
        btn('📡 雷達', () => { tab = 'radar'; render(); }, { class: tab === 'radar' ? 'on' : '' }),
        btn('🗺 掉落', () => { tab = 'drops'; render(); if (!drops.text && !drops.loading) dropsShow(null); }, { class: tab === 'drops' ? 'on' : '' }),
        btn('🔍 檢測', () => { tab = 'diag'; diag = diagnose(); render(); }, { class: tab === 'diag' ? 'on' : '' })));

      if (tab === 'radar') {
        body.append(el('div', { class: 'sec', textContent: '📡 MVP 雷達（這隻角色）' }));
        body.append(el('div', { class: 'note', textContent: '讀遊戲自己算的 MVP 重生時間（每隻角色各自計算）。會暫時切到「掛機設定」讀取，讀完切回原本的畫面，不改任何設定。' }));
        body.append(el('div', { class: 'row' }, btn(radar.loading ? '讀取中…' : '📡 讀取 MVP 重生時間', radarRefresh, { disabled: radar.loading || st.screen !== 'game' })));
        if (radar.error) body.append(el('div', { class: 'note', textContent: '⚠ ' + radar.error }));
        if (radar.at) {
          const d = new Date(radar.at);
          body.append(el('div', { class: 'note', textContent: `${radar.name ? radar.name + '　' : ''}讀取時間 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}（重生時間是當時的剩餘分鐘）` }));
          body.append(el('div', { class: 'log', style: 'max-height:none', textContent: radar.rows.join('\n') || '遊戲資料沒有定時出現的 MVP' }));
          if (radar.debug) body.append(el('div', { class: 'note', textContent: '讀取檢測：' + radar.debug }));
        }
      } else if (tab === 'drops') {
        body.append(el('div', { class: 'sec', textContent: '🗺 地圖掉落' }));
        body.append(el('div', { class: 'row' }, btn(drops.loading ? '讀取中…' : '📍 目前地圖', () => dropsShow(null), { disabled: drops.loading || st.screen !== 'game' })));
        const results = el('div');
        const fillResults = () => {
          results.replaceChildren(...dropsSearch(drops.query).map((m) => btn(m.name === m.id ? m.id : `${m.name}（${m.id}）`, () => { drops.query = ''; dropsShow(m.id); }, { style: 'display:block;width:100%;margin:3px 0;text-align:left;flex:none' })));
        };
        const input = el('input', { type: 'search', placeholder: dropDb ? '搜尋其他地圖（名稱或 ID）' : '讀取資料後可以搜尋其他地圖', value: drops.query, disabled: !dropDb,
          style: 'width:100%;font-size:16px;padding:8px;border:1px solid #c9d2ea;border-radius:8px;margin:4px 0',
          on: { input: (e) => { drops.query = e.target.value; fillResults(); }, blur: () => setTimeout(() => { lastHtmlKey = ''; render(); }, 300) } });
        body.append(input, results);
        fillResults();
        if (drops.error) body.append(el('div', { class: 'note', textContent: '⚠ ' + drops.error }));
        if (drops.text) body.append(el('div', { class: 'log', style: 'max-height:none;font-size:12.5px', textContent: drops.text }));
      } else if (tab === 'diag') {
        const table = el('table');
        for (const [k, v] of diag || []) table.append(el('tr', null, el('td', { textContent: k }), el('td', { textContent: v })));
        body.append(el('div', { class: 'sec', textContent: '環境檢測（請截圖回報）' }), table,
          el('div', { class: 'row' }, btn('↻ 重新檢測', () => { diag = diagnose(); lastHtmlKey = ''; render(); })),
          el('div', { class: 'note', textContent: '在「遊戲畫面」和「選角畫面」各檢測一次最準。' }));
      } else {
        // 角色（A／B 組＋6 格）
        body.append(el('div', { class: 'sec', textContent: '角色（點一下快速換角色）' }));
        body.append(el('div', { class: 'row' }, ...GROUPS.map((g) => btn(`${g} 組`, () => { cfg.group = g; save(); lastHtmlKey = ''; render(); }, { class: cfg.group === g ? 'on' : '' }))));
        const grid = el('div', { class: 'row' });
        for (const s of slotKeys(cfg.group)) {
          const sb = binding(s);
          const bt = el('button', { class: 'slot' + (s === cfg.slot ? ' on' : ''), on: { click: (e) => { e.stopPropagation(); if (!guarded()) startSwitch(s); } } }, s, el('small', { textContent: sb ? sb.name : '（未固定）' }));
          grid.append(bt);
        }
        body.append(grid);
        body.append(el('div', { class: 'note', textContent: `A、B 組是兩個帳號：換組請先在遊戲裡手動登出、登入另一個帳號。換角色會先按遊戲的「換角色」，沒有的話重新整理回到選角畫面再自動進入。` }));
        body.append(el('div', { class: 'row' },
          btn('📌 固定目前角色', bindCurrent),
          btn('取消固定', () => { delete cfg.bindings[cfg.slot]; save(); st.select = 'OFF'; st.message = `已取消 ${cfg.slot} 的固定角色`; lastHtmlKey = ''; render(); })));
        body.append(el('div', { class: 'row' },
          btn('📋 從選角畫面填入', fillFromList, { disabled: st.screen !== 'select' }),
          btn('↻ 重新選角', () => { armSelect('重新選角'); enteredId = null; st.select = binding(cfg.slot) ? 'WAITING_LIST' : 'OFF'; st.deadline = now() + WAIT_FOR_LIST_MS; location.reload(); })));
        body.append(check('固定角色自動選角', cfg.autoSelect, (v) => { cfg.autoSelect = v; save(); armSelect(); }));
        body.append(check('掉回選角畫面時 15 秒後自動重新進入', cfg.autoReenter, (v) => { cfg.autoReenter = v; save(); if (!v) st.reenterAt = 0; }));
        if (st.select === 'STOPPED') body.append(el('div', { class: 'row' }, btn('▶ 重新開始自動選角', () => { armSelect(); lastHtmlKey = ''; render(); })));

        body.append(el('div', { class: 'sec', textContent: '掛機（這隻角色）' }));
        body.append(el('div', { class: 'row' },
          btn('▶ 開始掛機', () => { const e = idleToggle(true); log(e || '已按「開始掛機」'); }, { disabled: st.screen !== 'game' }),
          btn('■ 停止掛機', () => { const e = idleToggle(false); log(e || '已按「停止掛機」'); }, { disabled: st.screen !== 'game' })));

        body.append(el('div', { class: 'sec', textContent: '頁面' }));
        body.append(el('div', { class: 'row' },
          btn('🔄 重新整理', () => location.reload()),
          btn('⌂ 首頁', () => { location.href = 'https://playpq.com/'; })));

        body.append(el('div', { class: 'sec', textContent: '之後的版本' }));
        body.append(el('div', { class: 'soon', textContent: '📮 自動寄信、🔨 自動精煉、🏹 自動製作' }));

        body.append(el('div', { class: 'sec', textContent: '紀錄' }));
        body.append(el('div', { class: 'log', textContent: logLines.join('\n') || '（沒有紀錄）' }));
        body.append(el('div', { class: 'note', textContent: `v${VERSION}｜只在 playpq.com 執行，不碰帳號密碼、不連其他網站` }));
      }
      panel.replaceChildren(...kids, body);
    }

    // 倒數與狀態列：每秒刷新一次文字（不重畫整個面板）
    setInterval(() => { if (open && st.reenterAt) { lastHtmlKey = ''; render(); } }, 1000);

    return { mount, render };
  })();

  function bindCurrent() {
    if (st.screen !== 'game') { st.message = '請先進入角色（遊戲畫面），再按「固定目前角色」'; ui.render(); return; }
    const name = readCharacterName() || st.name;
    if (!name) { st.message = '讀不到角色名稱，請等遊戲畫面載入完成再試'; ui.render(); return; }
    for (const k of Object.keys(cfg.bindings)) if (k !== cfg.slot && k[0] === cfg.slot[0] && cfg.bindings[k].name === name) delete cfg.bindings[k];
    cfg.bindings[cfg.slot] = { id: enteredId, name };
    save();
    st.select = 'DONE';
    st.message = `已把「${name}」固定在 ${cfg.slot}`;
    log(st.message);
  }

  function fillFromList() {
    const list = readCharacterList();
    if (!list) { st.message = '請在選角畫面使用'; ui.render(); return; }
    const names = list.rows.map((r) => r.name).filter(Boolean).slice(0, PER_GROUP);
    if (names.length === 0) { st.message = '讀不到角色名稱'; ui.render(); return; }
    const keys = slotKeys(cfg.group);
    keys.forEach((k, i) => { if (names[i]) cfg.bindings[k] = { id: null, name: names[i] }; else delete cfg.bindings[k]; });
    save();
    st.message = `已把選角畫面的 ${names.length} 位角色依序填入 ${cfg.group}1～${cfg.group}${names.length}（第一次進入時會記下角色 ID）`;
    log(st.message);
  }

  startObserving();
})();
