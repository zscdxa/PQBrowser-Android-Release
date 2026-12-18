// ==UserScript==
// @name         P文字冒險Q 行動版輔助（iPhone Safari）
// @namespace    https://github.com/zscdxa/PQBrowser-Android-Release
// @version      0.3.0
// @description  P文字冒險Q 的 iPhone Safari 輔助面板：A／B 組 A1～A6 快速換角色、固定角色自動選角、掉回選角畫面自動重新進入、開始／停止掛機、地圖掉落、自動寄信、環境檢測。只在 playpq.com 執行，不碰帳號密碼、不連其他網站。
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

  const VERSION = '0.3.0';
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
    if (busy) { st.message = `正在執行「${busy}」，請先停止再換角色`; ui.render(); return; }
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

  const CRAFT = (
// 🏹 自動製作工坊（箭矢）：由 C# 每次呼叫一個動作，畫面結構依網站前端程式碼（2026-11-21）。
// 只按遊戲本身的按鈕與輸入框；不覆寫 window.confirm、不讀 Cookie／Storage、不發網路請求、不常駐監聽或計時器。
// 兩種介面（同一個角色一次只用一種，開始時鎖定；中途切換就停止）：
//   classic（傳統介面）：上方 nav.xp-menubar「主選單」切換頁面（主控台／職業／背包／倉庫／商店）
//   float（新版浮動視窗，實驗性）：下方 nav.ui2-dock「主選單」開關視窗；視窗 section.ui2-float[aria-label=角色／背包]
//     角色 → 製作 分頁＝製作箭矢、製作（聖水）；背包 → 道具 分頁＝背包；背包 → 倉庫 分頁＝倉庫
//     新版倉庫是「點道具選取」：一疊的會跳出數量對話框（存入數量／取出數量），按「確定」才算選好 → 用 stPick 一步一步完成
// 商店（兩種介面都一樣的找法）：shopPrep 一次一步
//   scope=general：先看「通用商店」（空瓶、銀箭矢）；沒有就回傳 missing
//   scope=town：用遊戲的「搜尋本城所有商店」輸入物品 ID（遊戲以 ID 完全相同比對）→ 列出角色目前所在城鎮每個商人有賣的
//               （沒有城市白名單、不固定商人名稱或分類；各主要城市都有賣火箭矢 #1752，以當下畫面為準）
//               本城都沒有賣 → 「目前所在城鎮沒有販售〇〇 #ID。」（不會移動到別的城鎮）
//   傳統介面：商店頁的表格列 React key ＝ 物品ID，搜尋結果每個商人一個 h4＋表格
//   新版介面：城鎮 → 商店與 NPC；通用商店清單 key ＝ general:ID，城鎮商店搜尋結果清單「搜尋結果」key ＝ 商人ID:物品ID；點選後看右邊詳情
//   status  ：（唯讀）目前頁面、掛機狀態、坐下狀態、SP、負重
//   nav     ：切換主選單頁面（console／job／inventory／storage）
//   job     ：（唯讀）職業頁「製作箭矢」清單（li 的 React key ＝ 材料物品 ID）
//   craftSet／craftClick ：設定製作次數／按「製作」（兩步，讓 React 先更新）
//   storage ：（唯讀）倉庫頁兩邊清單（背包 li key ＝ uid、倉庫 li key ＝ sid）
//   stCheck／stQty／stRun ：勾選一項／設定數量／按「存入 N 項」「取出 N 項」（勾選項目必須與指定的完全一致）
//   stFilter：倉庫分類切到「全部」、搜尋框輸入文字（搜尋同時篩選左側背包與右側倉庫；遊戲的搜尋不是完全比對，結果仍要逐列比對完整名稱）
//   倉庫頁每次打開都會向伺服器重新讀取，讀完之前右側只有「讀取中…」：storage 會回報 loading，引擎要等讀完
//   inv／invSelect ：（唯讀）背包表格／點選一列
//   quiverSet／quiverClick ：在物品資訊按「做成〇〇箭矢筒」
//   useItem           ：（v0.25.0）在物品資訊按「使用」（只用在只補 SP 的藥水）
//   sellSet／sellClick ：（v0.25.1）在物品資訊填「販售數量」、按「賣給商店（N Zeny）」（只用在使用者勾選要賣的箭矢）
//   sit／stand ：主控台的「坐下（自然回復加快）」「站起（坐下中：自然回復加快）」
//   resume    ：遊戲「超過 N 分鐘沒有操作，已暫停即時畫面（掛機照常）」時，按狀態列上遊戲自己的「繼續」接回即時資料
//               （暫停時畫面上的 SP、負重不會再更新；只按這個「繼續」，不按「在這裡繼續」——那是同角色在別處開啟，不能搶）
//   shop／shopSet／shopBuy ：（唯讀）商店頁中指定物品 ID 的商品列（單價、持有、Zeny）／輸入購買數量／按「買（總價）」
//   produce／produceSet／produceClick ：職業頁「製作」區塊（例如 聖水（天使之淚）、紅色藥水（配藥））：li 的 React key ＝「技能-物品ID」；按一般「製作」
//            （工坊自己的逐批製作不使用「坐下批次製作」：那會由遊戲自己坐下／站起，和工坊的 SP 恢復同時控制角色）
//   arrowStorageList／arrowBatchSet／arrowBatchStart ：「製作箭矢」的讀取倉庫材料按鈕、批次次數、坐下批次製作（batch／batchOpt 帶 arrow:true 讀寫「製作箭矢」的選項）
//   batch／batchOpt／batchSet／batchStart ：（配藥「使用遊戲的坐下批次製作」）讀取「批次製作中」狀態與「批次製作時順便用倉庫」選項／
//            勾選選項／輸入「批次數量」／按「坐下批次製作」。工坊只負責開始下一輪與核對結果，坐下、SP、存領倉庫都由遊戲自己處理
//   data    ：（唯讀）讀取網站已載入的遊戲資料檔中的箭矢配方、箭矢筒、聖水配方、重量
((op, a) => {
  'use strict';
  a = a || {};
  const fail = (error) => ({ ok: false, error });
  if (location.protocol !== 'https:' || location.hostname !== 'playpq.com' || location.port !== '') return fail('只能在 https://playpq.com/ 使用');
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const txt = (el) => norm(el && el.textContent);
  const visible = (el) => !!el && el.isConnected && el.getClientRects().length > 0;
  const PAGES = { console: '主控台', job: '職業', inventory: '背包', storage: '倉庫', shop: '商店' };
  const SIT = '坐下（自然回復加快）', STAND = '站起（坐下中：自然回復加快）';

  function fiberKey(el, maxUp) {
    const k = Object.keys(el).find((x) => x.startsWith('__reactFiber$'));
    if (!k) return null;
    for (let f = el[k], i = 0; f && i <= maxUp; f = f.return, i++) if (f.key != null) return String(f.key);
    return null;
  }
  function setInput(input, value) {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
    setter.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  // 經典介面的區塊：<fieldset class="xp-group"><legend>▼ 標題</legend>…；收合時沒有內容
  function box(title, exactStart, root) {
    const out = [];
    for (const l of (root || document).querySelectorAll('fieldset > legend')) {
      const t = txt(l).replace(/^[▼▶]\s*/, '');
      if ((exactStart ? t.startsWith(title) : t === title) && visible(l)) out.push(l.parentElement);
    }
    return out;
  }
  const collapsed = (fs) => { const b = fs.querySelector(':scope > legend button[aria-expanded]'); return !!b && b.getAttribute('aria-expanded') === 'false'; };

  const LAYOUT_NAME = { classic: '傳統介面', float: '新版浮動視窗介面（遊戲的「測試版」介面）' };
  const classicMenu = [...document.querySelectorAll('nav.xp-menubar[aria-label="主選單"]')].filter(visible);
  const dock = [...document.querySelectorAll('nav.ui2-dock[aria-label="主選單"]')].filter(visible);
  if (classicMenu.length + dock.length !== 1) return fail(classicMenu.length + dock.length === 0 ? '讀不到遊戲的主選單（請確認已進入遊戲角色）' : '畫面上同時有兩種主選單，無法判斷介面');
  const layout = classicMenu.length === 1 ? 'classic' : 'float';
  if (a.expectLayout && a.expectLayout !== layout) return fail(`遊戲介面已切換（開始時是${LAYOUT_NAME[a.expectLayout] || a.expectLayout}，現在是${LAYOUT_NAME[layout]}），已停止`);
  const menu = classicMenu[0] || null;
  const menuItems = menu ? [...menu.querySelectorAll('button.xp-menu-item')] : [];
  const pageLabel = (b) => norm([...b.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue).join(''));
  const current = (menuItems.find((b) => b.getAttribute('aria-pressed') === 'true') || null);
  const currentPage = layout !== 'classic' ? 'other' : current ? (Object.keys(PAGES).find((k) => PAGES[k] === pageLabel(current)) || 'other') : 'other';

  // ── 新版浮動視窗：頁面 ＝ 哪個視窗開著哪個分頁（可以同時開好幾個） ──
  const FLOAT = { job: ['角色', '製作'], inventory: ['背包', '道具'], storage: ['背包', '倉庫'], shop: ['城鎮', '商店與 NPC'] };
  function floatWin(name) {
    const w = [...document.querySelectorAll('section.xp-window.ui2-float')].filter((x) => visible(x) && x.getAttribute('aria-label') === name);
    return w.length === 1 ? w[0] : null;
  }
  function floatPanel(page) {
    const spec = FLOAT[page];
    const w = spec && floatWin(spec[0]);
    if (!w) return null;
    // 視窗本身的分頁內容（第一個 tabpanel；裡面的元件不會再有同樣的外層）
    const panel = [...w.querySelectorAll('[role="tabpanel"]')].find((p) => p.closest('section.ui2-float') === w);
    return panel && panel.getAttribute('aria-label') === spec[1] && visible(panel) ? panel : null;
  }
  function pageRoot(page) {
    if (layout === 'classic') return currentPage === page ? document : null;
    return floatPanel(page);
  }
  const pagesNow = () => layout === 'classic' ? [currentPage] : ['console', ...Object.keys(FLOAT).filter((p) => floatPanel(p))];
  const NEED = { job: layout === 'classic' ? '請先切換到職業頁面' : '請先打開「角色 → 製作」分頁',
    storage: layout === 'classic' ? '請先切換到倉庫頁面' : '請先打開「背包 → 倉庫」分頁',
    inventory: layout === 'classic' ? '請先切換到背包頁面' : '請先打開「背包 → 道具」分頁',
    shop: layout === 'classic' ? '請先切換到商店頁面' : '請先打開「城鎮 → 商店與 NPC」分頁' };

  // ── v0.26.2：所在地圖與「前往其他地圖」（依網站程式碼 2026-12-11）──
  // 經典介面：主控台 fieldset「地點與戰況」；新介面：視窗「地點與目標」。兩者都有 <span>地圖</span><b>名稱</b>，
  // 以及按鈕「前往其他地圖」（aria-expanded）→ 展開後 div[role=group][aria-label=選擇地圖]：搜尋框 aria-label「選擇地圖：搜尋」、
  // 每張地圖一個按鈕（文字＝名稱，城鎮後面加「（城鎮）」，aria-pressed 表示已選），再按「前往」（title「立即到達，不回復 HP/SP…」）。
  // 遊戲：前往立即到達、免費、不回復 HP／SP。每次呼叫只做一步（打開／搜尋／選地圖／前往），由引擎重新讀取核對。
  function locBoxes() {
    const boxes = [];
    for (const l of document.querySelectorAll('fieldset > legend'))
      if (/(^|[\s▼▶])地點與戰況$/.test(norm(l.textContent)) && visible(l)) boxes.push(l.parentElement);
    for (const c of document.querySelectorAll('.xp-window > .xp-title > .caption'))
      if (norm(c.textContent) === '地點與目標' && visible(c)) boxes.push(c.parentElement.parentElement);
    return boxes;
  }
  function mapNameIn(b) {
    const label = [...b.querySelectorAll('span')].find((x) => norm(x.textContent) === '地圖' && x.nextElementSibling && x.nextElementSibling.tagName === 'B');
    return label && visible(label) ? norm(label.nextElementSibling.textContent) : null;
  }
  if (op === 'where') {
    const boxes = locBoxes();
    if (boxes.length === 0) return fail('畫面上沒有「地點與戰況」或「地點與目標」（請展開後再試）');
    const names = new Set(boxes.map(mapNameIn).filter(Boolean));
    if (names.size !== 1) return fail(names.size === 0 ? '讀不到目前的地圖名稱（「地點與戰況」可能已收合）' : '畫面上有多個不同的地圖名稱');
    return { ok: true, name: [...names][0] };
  }
  if (op === 'travel') {
    const target = norm(a.name);
    if (!target) return fail('沒有指定地圖');
    const boxes = locBoxes().filter((b) => mapNameIn(b));
    if (boxes.length === 0) return fail('畫面上沒有「地點與戰況」或「地點與目標」（請展開後再試）');
    const b = boxes[0];   // 兩種介面同時出現時只操作第一個
    if (mapNameIn(b) === target) return { ok: true, done: true, note: 'here' };
    const group = [...b.querySelectorAll('[role="group"]')].find((g) => g.getAttribute('aria-label') === '選擇地圖' && visible(g));
    if (!group) {
      const open = [...b.querySelectorAll('button')].filter((x) => visible(x) && norm(x.textContent) === '前往其他地圖');
      if (open.length !== 1) return fail('找不到「前往其他地圖」按鈕');
      open[0].click();
      return { ok: true, note: 'open' };
    }
    const search = [...group.querySelectorAll('input')].find((x) => x.getAttribute('aria-label') === '選擇地圖：搜尋');
    if (!search) return fail('找不到地圖搜尋框');
    if (search.value !== target) { setInput(search, target); return { ok: true, note: 'search' }; }
    const picks = [...group.querySelectorAll('button[aria-pressed]')].filter((x) => {
      const t = norm(x.querySelector('span') ? x.querySelector('span').textContent : x.textContent);
      return t === target || t === target + '（城鎮）';
    });
    if (picks.length !== 1) return fail(picks.length === 0 ? `地圖清單裡找不到【${target}】` : `地圖清單裡有多個【${target}】`);
    if (picks[0].getAttribute('aria-pressed') !== 'true') { picks[0].click(); return { ok: true, note: 'pick' }; }
    const go = [...b.querySelectorAll('button')].filter((x) => visible(x) && norm(x.textContent) === '前往');
    if (go.length !== 1) return fail('找不到「前往」按鈕');
    if (go[0].disabled) return fail('「前往」目前無法按下（死亡中或沒有選地圖）');
    go[0].click();
    return { ok: true, note: 'go' };
  }

  if (op === 'status') {
    // 主控台一直掛載（不在主控台時只是隱藏），所以 SP、負重、掛機按鈕在任何頁面都讀得到
    const sps = [...document.querySelectorAll('[role="meter"]')].filter((m) => m.previousElementSibling && txt(m.previousElementSibling) === 'SP')
      .map((m) => [Number(m.getAttribute('aria-valuenow')), Number(m.getAttribute('aria-valuemax'))]);
    if (sps.length === 0) return fail('讀不到 SP（請確認已進入遊戲角色）');
    if (sps.some((x) => x[0] !== sps[0][0] || x[1] !== sps[0][1]) || !(sps[0][1] > 0)) return fail('SP 顯示不一致');
    const ws = [];
    for (const s of document.querySelectorAll('span')) {
      const m = /^負重 ([\d.]+) \/ ([\d.]+)（(\d+)%）$/.exec(txt(s));
      if (m) ws.push([Number(m[1]), Number(m[2])]);
    }
    if (ws.length === 0) return fail('讀不到負重');
    if (ws.some((x) => x[0] !== ws[0][0] || x[1] !== ws[0][1]) || !(ws[0][1] > 0)) return fail('負重顯示不一致');
    const idleTexts = new Set();
    for (const b of document.querySelectorAll('button')) {
      const t = txt(b);
      if (t === '▶ 開始掛機') idleTexts.add('idle');
      else if (t === '■ 停止掛機') idleTexts.add('running');
      else if (/^⏳ (停止中|等待補算)/.test(t)) idleTexts.add('busy');
    }
    const sitTexts = [...document.querySelectorAll('button')].map(txt).filter((t) => t === SIT || t === STAND);
    // 即時畫面：idle＝遊戲因沒有操作暫停即時畫面（資料不再更新）；superseded＝同角色在別的視窗或裝置開啟
    let live = 'live';
    for (const s of document.querySelectorAll('span')) {
      const t = txt(s);
      if (t.includes('已暫停即時畫面')) live = 'idle';
      else if (t.includes('這隻角色在別的視窗或裝置開啟了') && live === 'live') live = 'superseded';
    }
    const pages = pagesNow();
    return {
      ok: true, layout, page: layout === 'classic' ? currentPage : (pages[pages.length - 1] || 'console'), pages,
      idle: idleTexts.size === 1 ? [...idleTexts][0] : idleTexts.size === 0 ? '' : 'mixed',
      sit: sitTexts.includes(STAND) ? 'sitting' : sitTexts.includes(SIT) ? 'standing' : '', live,
      sp: sps[0][0], maxSp: sps[0][1], weight: ws[0][0], weightMax: ws[0][1],
    };
  }

  if (op === 'nav' && layout === 'float') {
    if (a.page === 'console') return { ok: true };            // 新版介面：基本資料（SP、負重、掛機、坐下）一直都在
    const spec = FLOAT[a.page];
    if (!spec) return fail('未知的頁面');
    const w = floatWin(spec[0]);
    if (!w) {
      const hubs = [...dock[0].querySelectorAll('button.ui2-hub')].filter((b) => pageLabel(b) === spec[0]);
      if (hubs.length !== 1) return fail(`找不到下方的「${spec[0]}」按鈕`);
      // 下方按鈕是「開／關」：已經開著（aria-pressed）就不要再按，以免把視窗關掉
      if (hubs[0].getAttribute('aria-pressed') !== 'true') hubs[0].click();
      return { ok: true, step: 'open' };
    }
    const tabs = [...w.querySelectorAll('[role="tablist"].ui2-tabs [role="tab"]')].filter((t) => t.closest('section.ui2-float') === w && txt(t) === spec[1]);
    if (tabs.length !== 1) return fail(spec[1] === '製作' ? '「角色」視窗沒有「製作」分頁（這個角色沒有製作技能？）' : `「${spec[0]}」視窗沒有「${spec[1]}」分頁`);
    if (tabs[0].getAttribute('aria-selected') !== 'true') tabs[0].click();
    return { ok: true, step: 'tab' };
  }
  if (op === 'nav') {
    const label = PAGES[a.page];
    if (!label) return fail('未知的頁面');
    const b = menuItems.filter((x) => pageLabel(x) === label);
    if (b.length !== 1) return fail(`找不到主選單的「${label}」`);
    if (b[0].getAttribute('aria-pressed') !== 'true') b[0].click();
    return { ok: true };
  }

  if (op === 'resume') {
    const spans = [...document.querySelectorAll('span')].filter((s) => txt(s).includes('已暫停即時畫面'));
    const btns = spans.flatMap((s) => [...s.querySelectorAll('button')].filter((b) => txt(b) === '繼續'));
    if (btns.length === 0) return { ok: true, already: true };       // 沒有暫停：不用按
    if (btns.length !== 1 || btns[0].disabled) return fail('找不到唯一的「繼續」按鈕');
    btns[0].click();
    return { ok: true };
  }

  if (op === 'sit' || op === 'stand') {
    if (layout === 'classic' && currentPage !== 'console') return fail('請先切換到主控台');
    const want = op === 'sit' ? SIT : STAND;
    const b = [...document.querySelectorAll('button')].filter((x) => visible(x) && txt(x) === want);
    if (b.length !== 1 || b[0].disabled) return fail(`找不到可以按的「${want}」（只能在城鎮、停止掛機時坐下）`);
    b[0].click();
    return { ok: true };
  }

  // ── 職業頁：製作箭矢 ──
  function craftRows() {
    const root = pageRoot('job');
    if (!root) return { error: NEED.job };
    const boxes = box('製作箭矢', false, root);
    if (boxes.length === 0) return { noSkill: true };
    if (boxes.length > 1) return { error: '畫面上有多個「製作箭矢」區塊' };
    if (collapsed(boxes[0])) return { error: '「製作箭矢」區塊已收合，請展開' };
    const fs = boxes[0];
    const rows = [];
    for (const li of fs.querySelectorAll('ul > li')) {
      const key = fiberKey(li, 0);
      const name = txt(li.querySelector('span.flex-1 > b'));
      const info = txt(li.querySelector('span.flex-1'));
      // 勾了「材料用完就從倉庫領」並讀取倉庫後，網站顯示「（持有 N、倉庫 M）→ …」
      const m = /（持有 ([\d,]+)(?:、倉庫 ([\d,]+))?）→ (.+)$/.exec(info);
      const input = li.querySelector('input[type="number"]');
      const btn = [...li.querySelectorAll('button')].find((b) => txt(b) === '製作');
      if (key == null || !name || !m || !input || !btn) return { error: '「製作箭矢」清單的內容與預期不同' };
      const products = m[3].split('、').map((p) => /^(.+) ×(\d+)$/.exec(p)).map((x) => (x ? [x[1], Number(x[2])] : null));
      if (products.some((p) => !p)) return { error: '無法解析產物：' + m[3] };
      // 遊戲的「坐下批次製作」：數量欄 aria-label＝「材料名稱 批次次數」（停止掛機、在城鎮、沒有批次製作進行中才有）
      const bInput = li.querySelector(`input[aria-label="${name} 批次次數"]`);
      const bBtn = [...li.querySelectorAll('button')].filter((b) => txt(b) === '坐下批次製作');
      const batch = bInput && bBtn.length === 1 ? { max: Number(bInput.getAttribute('max')) || 0, value: Number(bInput.value) || 0, disabled: bBtn[0].disabled } : null;
      rows.push({ key, name, have: Number(m[1].replace(/,/g, '')), stored: m[2] ? Number(m[2].replace(/,/g, '')) : null, products, batch,
        max: Number(input.getAttribute('max')) || 0, value: Number(input.value) || 0, disabled: btn.disabled, li, input, btn, bInput, bBtn: bBtn[0] });
    }
    // 「讀取倉庫，列出倉庫裡的材料」：勾了從倉庫領、但還沒讀過倉庫時出現（只在倉庫有的材料要按了才會列出）
    const loadStorage = [...fs.querySelectorAll('button')].filter((b) => txt(b) === '讀取倉庫，列出倉庫裡的材料' && visible(b));
    return { rows, weightBlocked: txt(fs).includes('負重 50% 以上不能製作'), loadStorage: loadStorage.length === 1 ? loadStorage[0] : null };
  }
  // ── 職業頁：製作（聖水等） ──
  function produceRows() {
    const root = pageRoot('job');
    if (!root) return { error: NEED.job };
    const boxes = box('製作', false, root);
    if (boxes.length === 0) return { none: true };
    if (boxes.length > 1) return { error: '畫面上有多個「製作」區塊' };
    if (collapsed(boxes[0])) return { error: '「製作」區塊已收合，請展開' };
    const rows = [], skipped = [];
    for (const li of boxes[0].querySelectorAll(':scope ul > li')) {
      const key = fiberKey(li, 0);
      const head = li.querySelector('span.flex-1');
      const name = txt(head && head.querySelector('b'));
      const hm = /（([^（）]+)）\s*成功率\s*(\d+)(?:\s*[–-]\s*(\d+))?\s*%$/.exec(txt(head));
      const detail = [...li.children].map(txt).find((t) => /；SP \d+/.test(t)) || '';
      const sp = /；SP (\d+)/.exec(detail);
      // 材料：「名稱 ×數量（持有 N）」；需持有、不消耗的（說明書）舊版寫「名稱 ×0（持有 N）」，
      // v0.25.9：遊戲 2026-12-10 改版後寫「名稱（已持有，不消耗）」或「名稱（沒有，不消耗）」。任何一段看不懂就整列不讀（不猜）。
      const matParts = (detail.split('；')[0] || '').split('、').map((x) => x.trim()).filter(Boolean);
      const mats = [];
      for (const part of matParts) {
        let m = /^(.+?) ×(\d+)（持有 ([\d,]+)）$/.exec(part);
        if (m) { mats.push([m[1].trim(), Number(m[2]), Number(m[3].replace(/,/g, ''))]); continue; }
        m = /^(.+?)（(已持有|沒有)，不消耗）$/.exec(part);
        if (m) { mats.push([m[1].trim(), 0, m[2] === '已持有' ? 1 : 0]); continue; }
        mats.length = 0; break;
      }
      const input = name ? li.querySelector(`input[aria-label="${name} 數量"]`) : null;
      const btn = [...li.querySelectorAll('button')].filter((b) => txt(b) === '製作');
      // 其他製作項目（例如鍛造）格式不同就略過（不猜測）；略過的名稱回報給工坊，方便說明為什麼找不到
      if (key == null || !name || !hm || !sp || mats.length === 0 || !input || btn.length !== 1) { if (name && skipped.length < 20) skipped.push(name); continue; }
      // 遊戲的「坐下批次製作」（停止掛機、在城鎮、沒有批次製作進行中時才會出現）：數量欄 aria-label＝「名稱 批次數量」
      const bInput = li.querySelector(`input[aria-label="${name} 批次數量"]`);
      const bBtn = [...li.querySelectorAll('button')].filter((b) => txt(b) === '坐下批次製作');
      const batch = bInput && bBtn.length === 1 ? { max: Number(bInput.getAttribute('max')) || 0, value: Number(bInput.value) || 0, disabled: bBtn[0].disabled } : null;
      rows.push({ key, name, skill: hm[1], rate: Number(hm[2]), rateMax: Number(hm[3] || hm[2]), sp: Number(sp[1]), mats,
        max: Number(input.getAttribute('max')) || 0, value: Number(input.value) || 0, disabled: btn[0].disabled, batch, input, btn: btn[0], bInput, bBtn: bBtn[0] });
    }
    return { rows, skipped };
  }
  if (op === 'produce') {
    const r = produceRows();
    if (r.error) return fail(r.error);
    if (r.none) return { ok: true, hasSection: false, rows: [] };
    return { ok: true, hasSection: true, rows: r.rows.map(({ input, btn, bInput, bBtn, ...x }) => x), skipped: r.skipped };
  }
  // ── 遊戲的「坐下批次製作」：「製作」區塊上方的「批次製作時順便用倉庫」選項，以及進行中的「批次製作中：…」狀態 ──
  const BATCH_OPT = { store: (t) => t === '負重到 50% 就把這次做好的存進倉庫，再繼續做', fetch: (t) => t.startsWith('材料用完就從倉庫領，再繼續做'),
    buffs: (t) => t.startsWith('掛機設定裡對自己的輔助技能'), quiver: (t) => t === '做好的箭矢每 500 支做成箭矢筒' };
  function batchOptions(fs) {
    const heads = [...fs.querySelectorAll('b')].filter((b) => txt(b) === '批次製作時順便用倉庫' && visible(b));
    if (heads.length !== 1) return { present: false };
    const panel = heads[0].parentElement;
    const out = { present: true, noStorage: txt(panel).includes('這裡沒有卡普拉倉庫') };
    for (const [k, test] of Object.entries(BATCH_OPT)) {
      const labs = [...panel.querySelectorAll('label')].filter((l) => test(txt(l.querySelector('span'))));
      const box1 = labs.length === 1 ? labs[0].querySelector('input[type="checkbox"]') : null;
      out[k] = box1 ? { checked: box1.checked, disabled: box1.disabled, el: box1 } : null;
    }
    return out;
  }
  function batchRunning(root) {
    const found = [];
    for (const s of root.querySelectorAll('span')) {
      const t = txt(s);
      if (!t.startsWith('批次製作中：') || !visible(s)) continue;
      const stop = [...s.parentElement.querySelectorAll('button')].filter((b) => txt(b) === '停止批次製作');
      if (stop.length === 1) found.push(s);
    }
    if (found.length === 0) return { running: false };
    if (found.length > 1) return { error: '畫面上有多個「批次製作中」' };
    const t = txt(found[0]);
    const n = (x) => Number(String(x).replace(/,/g, ''));
    // 製作：「剩 N（成功 X、失敗 Y）」；箭矢：「剩 N（已做 M 次）」「做成箭矢筒 K 個」
    const mp = /剩 ([\d,]+)（成功 ([\d,]+)、失敗 ([\d,]+)）/.exec(t);
    const ma = mp ? null : /剩 ([\d,]+)（已做 ([\d,]+) 次）/.exec(t);
    const qv = /做成箭矢筒 ([\d,]+) 個/.exec(t);
    const st = /已存進倉庫 ([\d,]+) 個、從倉庫領 ([\d,]+) 個，倉庫費 ([\d,]+) Zeny/.exec(t);
    const g = mp || ma;
    return { running: true, name: txt(found[0].querySelector('b')), parsed: !!g, remaining: g ? n(g[1]) : 0, made: g ? n(g[2]) : 0, failed: mp ? n(mp[3]) : 0,
      stored: st ? n(st[1]) : 0, withdrawn: st ? n(st[2]) : 0, fees: st ? n(st[3]) : 0, quivers: qv ? n(qv[1]) : 0,
      waitSp: t.includes('等 SP 回復'), pending: t.includes('正在開倉') };
  }
  // （唯讀，v0.24.3）戰鬥訊息（div.log-window[role=log]，聊天視窗的 log 有 aria-label「聊天訊息」）中，
  // 最後一行「批次製作 名稱 結束（原因）：成功 N、失敗 N；…」。只讀文字；被篩選掉或已捲出顯示行數時回傳 null。
  if (op === 'batchEnd') {
    const logs = [...document.querySelectorAll('div.log-window[role="log"]')].filter((l) => !l.hasAttribute('aria-label'));
    const re = /批次製作 .+ 結束（[^（）]{1,80}）/;
    let line = null;
    for (const l of logs) {
      const kids = [...l.children];
      for (let i = kids.length - 1; i >= 0; i--) {
        const t = norm(kids[i].textContent);
        if (re.test(t)) { line = t.slice(0, 300); break; }
      }
      if (line) break;
    }
    return { ok: true, line };
  }

  if (op === 'batch' || op === 'batchOpt') {
    const root = pageRoot('job');
    if (!root) return fail(NEED.job);
    const run = batchRunning(root);
    if (run.error) return fail(run.error);
    const boxName = a.arrow ? '製作箭矢' : '製作';
    const fss = box(boxName, false, root);
    if (fss.length > 1) return fail(`畫面上有多個「${boxName}」區塊`);
    const opts = fss.length === 1 && !collapsed(fss[0]) ? batchOptions(fss[0]) : { present: false };
    if (op === 'batch') {
      const o = {};
      for (const k of ['store', 'fetch', 'buffs', 'quiver']) o[k] = opts[k] ? { checked: opts[k].checked, disabled: opts[k].disabled } : null;
      return { ok: true, ...run, options: { present: !!opts.present, noStorage: !!opts.noStorage, ...o } };
    }
    if (run.running) return fail('批次製作進行中，不能修改選項');
    const k = String(a.key);
    if (!opts.present || !Object.prototype.hasOwnProperty.call(BATCH_OPT, k) || !opts[k]) return fail('找不到「批次製作時順便用倉庫」的選項（要停止掛機、在城鎮）');
    if (opts[k].checked === !!a.value) return { ok: true };
    if (opts[k].disabled) return fail('這個選項目前不能勾選');
    opts[k].el.click();
    return { ok: true };
  }
  if (op === 'batchSet' || op === 'batchStart') {
    const r = produceRows();
    if (r.error || r.none) return fail(r.error || '職業頁沒有「製作」區塊');
    const row = r.rows.filter((x) => x.key === String(a.key));
    if (row.length !== 1 || row[0].name !== String(a.name)) return fail('找不到指定的製作項目，已停止');
    if (!row[0].batch) return fail('沒有「坐下批次製作」（要停止掛機、在城鎮，而且沒有批次製作進行中）');
    const q = Number(a.qty);
    if (!Number.isInteger(q) || q < 1 || q > row[0].batch.max) return fail(`批次數量超出遊戲允許的範圍（1～${row[0].batch.max}）`);
    if (op === 'batchSet') { setInput(row[0].bInput, q); return { ok: true }; }
    if (row[0].batch.value !== q) return fail('批次數量沒有設定成功');
    if (row[0].batch.disabled) return fail('「坐下批次製作」按鈕目前無法按下');
    row[0].bBtn.click();
    return { ok: true };
  }
  if (op === 'produceSet' || op === 'produceClick') {
    const r = produceRows();
    if (r.error || r.none) return fail(r.error || '職業頁沒有「製作」區塊（沒有這個技能？）');
    const row = r.rows.filter((x) => x.key === String(a.key));
    if (row.length !== 1 || row[0].name !== String(a.name)) return fail('找不到指定的製作項目，已停止');
    const q = Number(a.qty);
    if (!Number.isInteger(q) || q < 1 || q > row[0].max) return fail(`製作數量超出遊戲允許的範圍（1～${row[0].max}）`);
    if (op === 'produceSet') { setInput(row[0].input, q); return { ok: true }; }
    if (row[0].value !== q) return fail('製作數量沒有設定成功');
    if (row[0].disabled) return fail('「製作」按鈕目前無法按下');
    row[0].btn.click();
    return { ok: true };
  }

  if (op === 'job') {
    const r = craftRows();
    if (r.error) return fail(r.error);
    if (r.noSkill) return { ok: true, hasSkill: false, rows: [] };
    return { ok: true, hasSkill: true, weightBlocked: r.weightBlocked, needStorageList: !!r.loadStorage, rows: r.rows.map(({ li, input, btn, bInput, bBtn, ...x }) => x) };
  }
  if (op === 'arrowStorageList') {
    const r = craftRows();
    if (r.error || r.noSkill) return fail(r.error || '沒有「製作箭矢」技能');
    if (!r.loadStorage) return { ok: true, clicked: false };
    r.loadStorage.click();
    return { ok: true, clicked: true };
  }
  if (op === 'arrowBatchSet' || op === 'arrowBatchStart') {
    const r = craftRows();
    if (r.error || r.noSkill) return fail(r.error || '沒有「製作箭矢」技能');
    const row = r.rows.filter((x) => x.key === String(a.key));
    if (row.length !== 1 || row[0].name !== String(a.name)) return fail('找不到指定的材料，已停止');
    if (!row[0].batch) return fail('沒有「坐下批次製作」（要停止掛機、在城鎮，而且沒有批次製作進行中）');
    const q = Number(a.qty);
    if (!Number.isInteger(q) || q < 1 || q > row[0].batch.max) return fail(`批次次數超出遊戲允許的範圍（1～${row[0].batch.max}）`);
    if (op === 'arrowBatchSet') { setInput(row[0].bInput, q); return { ok: true }; }
    if (row[0].batch.value !== q) return fail('批次次數沒有設定成功');
    if (row[0].batch.disabled) return fail('「坐下批次製作」按鈕目前無法按下');
    row[0].bBtn.click();
    return { ok: true };
  }
  if (op === 'craftSet' || op === 'craftClick') {
    const r = craftRows();
    if (r.error || r.noSkill) return fail(r.error || '沒有「製作箭矢」技能');
    const row = r.rows.filter((x) => x.key === String(a.key));
    if (row.length !== 1 || row[0].name !== String(a.name)) return fail('找不到指定的材料，已停止');
    const q = Number(a.qty);
    if (!Number.isInteger(q) || q < 1 || q > row[0].max) return fail(`製作次數超出遊戲允許的範圍（1～${row[0].max}）`);
    if (op === 'craftSet') { setInput(row[0].input, q); return { ok: true }; }
    if (row[0].value !== q) return fail('製作次數沒有設定成功');
    if (row[0].disabled) return fail('「製作」按鈕目前無法按下');
    row[0].btn.click();
    return { ok: true };
  }

  // ── 倉庫頁 ──
  function storageView() { return layout === 'classic' ? classicStorageView() : floatStorageView(); }
  function classicStorageView() {
    if (currentPage !== 'storage') return { error: '請先切換到倉庫頁面' };
    const page = norm(document.body.textContent);
    const canUse = /倉庫費每次 ?\d+ ?Zeny/.test(page);
    if ([...document.querySelectorAll('[role="region"][aria-label="倉庫賣出模式"]')].some(visible)) return { error: '倉庫正在「賣出模式」，請先按「結束賣出」' };
    const dep = box('背包（勾選要存入的物品）');
    const wd = box('倉庫（', true);
    if (dep.length !== 1 || wd.length !== 1) return { error: '倉庫畫面與預期不同' };
    if (collapsed(dep[0]) || collapsed(wd[0])) return { error: '倉庫的清單已收合，請展開' };
    const read = (fs, prefix, qtyLabel) => {
      const rows = [];
      for (const cb of fs.querySelectorAll(`input[type="checkbox"][aria-label^="${prefix} "]`)) {
        const li = cb.closest('li');
        const key = li && fiberKey(li, 0);
        if (key == null) return null;
        const name = cb.getAttribute('aria-label').slice(prefix.length + 1);
        const m = /×(\d+)$/.exec(txt(li.querySelector('span.flex-1')));
        const qi = li.querySelector(`input[aria-label="${qtyLabel}"]`);
        rows.push({ key, name, qty: m ? Number(m[1]) : 0, checked: cb.checked, disabled: cb.disabled, locked: !!li.querySelector('[aria-label="已上鎖"]'), inputQty: qi ? Number(qi.value) : null, cb, qi });
      }
      return rows;
    };
    const deposit = read(dep[0], '存入', '存入數量');
    const withdraw = read(wd[0], '取出', '取出數量');
    if (!deposit || !withdraw) return { error: '無法讀取倉庫清單的唯一編號' };
    // 右側倉庫清單的狀態：讀取中／空的／篩選後沒有結果
    const notes = [...wd[0].querySelectorAll('ul > li')].filter((li) => !li.querySelector('input[type="checkbox"]')).map(txt);
    const loading = notes.includes('讀取中…');
    const searchBoxes = [...document.querySelectorAll('input[aria-label="搜尋背包與倉庫的物品"]')].filter(visible);
    const tabs = [...document.querySelectorAll('[role="tablist"][aria-label="物品分類"] [role="tab"]')].filter(visible);
    const allTab = tabs.find((t) => txt(t) === '全部');
    const btnOf = (re) => {
      const b = [...document.querySelectorAll('button')].filter((x) => visible(x) && re.test(txt(x)));
      return b.length === 1 ? { el: b[0], count: Number(re.exec(txt(b[0]))[1]), disabled: b[0].disabled } : null;
    };
    return { canUse, deposit, withdraw, depBtn: btnOf(/^存入 (\d+) 項/), wdBtn: btnOf(/^取出 (\d+) 項/), loading, note: notes.join(' '),
      search: searchBoxes.length === 1 ? searchBoxes[0] : null, searchCount: searchBoxes.length, allTab: allTab || null, tabAll: !!allTab && allTab.getAttribute('aria-selected') === 'true', tabs, tabName: txt(tabs.find((t) => t.getAttribute('aria-selected') === 'true')) };
  }
  // 新版「背包 → 倉庫」分頁：左右兩個 role=group（背包／倉庫），每格一個按鈕（aria-pressed＝已選取），格子或清單兩種顯示
  function floatStorageView() {
    const root = pageRoot('storage');
    if (!root) return { error: NEED.storage };
    const page = norm(root.textContent);
    const canUse = /倉庫費每次 ?\d+ ?Zeny/.test(page);
    if ([...root.querySelectorAll('[role="region"][aria-label="倉庫賣出模式"]')].some(visible)) return { error: '倉庫正在「賣出模式」，請先按「結束賣出」' };
    const groups = (label) => [...root.querySelectorAll(`[role="group"][aria-label="${label}"]`)].filter(visible);
    const dg = groups('背包'), wg = groups('倉庫');
    if (dg.length > 1 || wg.length > 1) return { error: '倉庫畫面與預期不同（有多個清單）' };
    const modeBtn = [...root.querySelectorAll('[role="group"][aria-label="顯示方式"] button[aria-pressed="true"]')].map(txt);
    const mode = modeBtn.length === 1 ? (modeBtn[0] === '清單' ? 'list' : 'grid') : null;
    if (!mode) return { error: '讀不到倉庫的顯示方式（格子／清單）' };
    const read = (g) => {
      const rows = [];
      if (!g) return rows;
      // ⓘ 物品資訊按鈕也有 aria-pressed，要排除
      for (const btn of g.querySelectorAll('button[aria-pressed]')) {
        if (/的物品資訊$/.test(btn.getAttribute('aria-label') || '')) continue;
        const key = fiberKey(btn, 1);
        if (key == null) return null;
        const checked = btn.getAttribute('aria-pressed') === 'true';
        let name, qty, picked = null;
        if (mode === 'grid') {
          const sr = btn.querySelectorAll('.sr-only');
          if (sr.length !== 1) return null;
          name = txt(sr[0]);
          const title = norm(btn.getAttribute('title'));
          if (title === name) qty = 1;
          else if (title.startsWith(name + ' ×') && /^\d+$/.test(title.slice(name.length + 2))) qty = Number(title.slice(name.length + 2));
          else return null;
          if (checked) {
            const badge = [...btn.querySelectorAll('span.pointer-events-none')].map(txt).map((t) => /^(\d+)\/(\d+)$/.exec(t)).find(Boolean);
            picked = qty === 1 ? 1 : badge && Number(badge[2]) === qty ? Number(badge[1]) : null;
          }
        } else {
          const ns = btn.querySelector('span.truncate');
          if (!ns) return null;
          name = norm([...ns.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue).join(''));
          const q = [...btn.querySelectorAll('span.tabular-nums')].map(txt);
          const m1 = q.map((t) => /^×(\d+)$/.exec(t)).find(Boolean);
          const m2 = q.map((t) => /^✓ (\d+) \/ (\d+)$/.exec(t)).find(Boolean);
          if (m2) { qty = Number(m2[2]); picked = Number(m2[1]); } else if (m1) qty = Number(m1[1]); else return null;
          if (!checked) picked = null;
        }
        if (!name) return null;
        rows.push({ key, name, qty, checked, disabled: btn.disabled, locked: !!btn.querySelector('[aria-label="已上鎖"],[title="已上鎖"]'), inputQty: checked ? picked : null, btn });
      }
      return rows;
    };
    const deposit = read(dg[0]), withdraw = read(wg[0]);
    if (!deposit || !withdraw) return { error: '無法讀取倉庫清單（物品編號、名稱或數量與預期不同）' };
    const notes = [...root.querySelectorAll('p')].map(txt).filter((t) => t === '讀取中…' || t === '倉庫是空的。' || t === '找不到符合的物品。' || t === '這個分類沒有物品。');
    const loading = notes.includes('讀取中…') && wg.length === 0;
    const searchBoxes = [...root.querySelectorAll('input[aria-label="搜尋背包與倉庫的物品"]')].filter(visible);
    const tabs = [...root.querySelectorAll('[role="tablist"][aria-label="物品分類"] [role="tab"]')].filter(visible);
    const allTab = tabs.find((t) => txt(t) === '全部');
    const btnOf = (re) => {
      const b = [...root.querySelectorAll('button')].filter((x) => visible(x) && re.test(txt(x)));
      return b.length === 1 ? { el: b[0], count: Number(re.exec(txt(b[0]))[1]), disabled: b[0].disabled } : null;
    };
    // 數量對話框（掛在 document.body 底下，不在視窗裡）
    const dialogs = [...document.querySelectorAll('[role="dialog"][aria-label="存入數量"],[role="dialog"][aria-label="取出數量"]')].filter(visible);
    let dialog = null;
    if (dialogs.length > 1) return { error: '畫面上有多個數量對話框' };
    if (dialogs.length === 1) {
      const d = dialogs[0];
      const side = d.getAttribute('aria-label') === '存入數量' ? 'deposit' : 'withdraw';
      const input = d.querySelector(`input[aria-label="${d.getAttribute('aria-label')}"]`);
      const ok = [...d.querySelectorAll('button')].filter((b) => txt(b) === '確定');
      const cancel = [...d.querySelectorAll('button')].filter((b) => txt(b) === '取消');
      const text = txt(d.querySelector('p'));
      if (!input || ok.length !== 1 || cancel.length !== 1) return { error: '數量對話框的內容與預期不同' };
      dialog = { side, text, input, value: Number(input.value), max: Number(input.getAttribute('max')) || 0, ok: ok[0], cancel: cancel[0] };
    }
    return { canUse, deposit, withdraw, depBtn: btnOf(/^存入 (\d+) 項/), wdBtn: btnOf(/^取出 (\d+) 項/), loading, note: notes.join(' '),
      search: searchBoxes.length === 1 ? searchBoxes[0] : null, searchCount: searchBoxes.length, allTab: allTab || null,
      tabAll: !!allTab && allTab.getAttribute('aria-selected') === 'true', tabs, tabName: txt(tabs.find((t) => t.getAttribute('aria-selected') === 'true')), dialog, root, mode };
  }
  const strip = (rows) => rows.map(({ cb, qi, btn, ...x }) => x);
  if (op === 'storage') {
    const v = storageView();
    if (v.error) return fail(v.error);
    return { ok: true, canUse: v.canUse, loading: v.loading, note: v.note, hasSearch: !!v.search, query: v.search ? v.search.value : '', tabAll: v.tabAll, tab: v.tabName || '',
      dialogOpen: !!v.dialog, mode: v.mode || 'classic',
      deposit: strip(v.deposit), withdraw: strip(v.withdraw),
      depositButton: v.depBtn && { count: v.depBtn.count, disabled: v.depBtn.disabled }, withdrawButton: v.wdBtn && { count: v.wdBtn.count, disabled: v.wdBtn.disabled } };
  }
  // （v0.24.5）切換倉庫的物品分類（只用於自動精煉的「讀取倉庫」：只看裝備分類）。只按分類按鈕，不勾選、不搜尋。
  if (op === 'stTab') {
    const v = storageView();
    if (v.error) return fail(v.error);
    const want = String(a.tab || '');
    if (!['全部', '武器', '盾牌', '頭飾', '鎧甲', '披肩', '鞋子'].includes(want)) return fail('不支援的倉庫分類');
    const t = v.tabs.filter((x) => txt(x) === want);
    if (t.length !== 1) return fail(`找不到倉庫的「${want}」分類`);
    if (t[0].getAttribute('aria-selected') !== 'true') t[0].click();
    return { ok: true };
  }
  if (op === 'stFilter') {
    const v = storageView();
    if (v.error) return fail(v.error);
    if (!v.search) return fail(v.searchCount > 1 ? '倉庫畫面上有多個搜尋框' : '找不到倉庫的搜尋框（搜尋背包與倉庫的物品）');
    if (!v.allTab) return fail('找不到倉庫的「全部」分類');
    if (!v.tabAll) v.allTab.click();
    const q = String(a.query == null ? '' : a.query);
    if (q.length > 40) return fail('搜尋文字太長');
    if (v.search.value !== q) setInput(v.search, q);
    return { ok: true };
  }

  // 新版倉庫：選取指定物品並設定數量。每次呼叫只做一步（點物品／填數量／按確定／取消別的對話框），
  // 每次都重新讀畫面（不沿用舊的元素）；已經選好就回傳 done，不會再點（再點會取消選取）。
  if (op === 'stPick') {
    if (layout !== 'float') return fail('stPick 只用於新版介面');
    const v = storageView();
    if (v.error) return fail(v.error);
    if (!v.canUse) return fail('這裡不能使用倉庫（要在有卡普拉服務的城鎮）');
    const side = a.side === 'deposit' ? 'deposit' : a.side === 'withdraw' ? 'withdraw' : null;
    if (!side) return fail('未知的倉庫操作');
    const name = String(a.name), q = Number(a.qty);
    if (v.dialog) {
      const d = v.dialog;
      if (d.side !== side || !d.text.startsWith(name + '：')) { d.cancel.click(); return { ok: true, done: false, step: 'cancel' }; }
      if (!Number.isInteger(q) || q < 1 || q > d.max) return fail(`數量超出範圍（1～${d.max}）`);
      if (d.value !== q) { setInput(d.input, q); return { ok: true, done: false, step: 'qty' }; }
      d.ok.click();
      return { ok: true, done: false, step: 'confirm' };
    }
    const row = v[side].filter((r) => r.key === String(a.key));
    if (row.length !== 1 || row[0].name !== name) return fail(`倉庫畫面中找不到指定的【${name}】`);
    const r = row[0];
    if (!Number.isInteger(q) || q < 1 || q > r.qty) return fail('數量超出範圍');
    if (r.checked && r.inputQty === q) return { ok: true, done: true };
    if (r.disabled) return fail('這個物品目前不能選取');
    if (r.checked) {
      // 已選但數量不同：用「要存入／要取出的物品」列的「名稱 ×數量」按鈕重新打開數量對話框
      const verb = side === 'deposit' ? '存入' : '取出';
      const reg = [...v.root.querySelectorAll(`[aria-label="要${verb}的物品"]`)].filter(visible);
      const b = reg.length === 1 ? [...reg[0].querySelectorAll('button')].filter((x) => txt(x) === `${name} ×${r.inputQty}`) : [];
      if (b.length !== 1) return fail(`無法修改【${name}】的${verb}數量（找不到「改數量」按鈕）`);
      b[0].click();
      return { ok: true, done: false, step: 'reopen' };
    }
    if (r.qty === 1 && q !== 1) return fail('數量超出範圍');
    r.btn.click();
    return { ok: true, done: false, step: 'tap' };
  }

  if (op === 'stCheck' || op === 'stQty' || op === 'stRun') {
    const v = storageView();
    if (v.error) return fail(v.error);
    if (layout === 'float' && op !== 'stRun') return fail('新版介面請使用 stPick');
    if (v.dialog) return fail('倉庫的數量對話框還開著，已停止');
    if (!v.canUse) return fail('這裡不能使用倉庫（要在有卡普拉服務的城鎮）');
    const side = a.side === 'deposit' ? 'deposit' : a.side === 'withdraw' ? 'withdraw' : null;
    if (!side) return fail('未知的倉庫操作');
    const rows = v[side];
    if (op === 'stRun') {
      const keys = (Array.isArray(a.keys) ? a.keys : []).map(String).sort();
      const checked = rows.filter((r) => r.checked).map((r) => r.key).sort();
      if (keys.length === 0 || JSON.stringify(keys) !== JSON.stringify(checked)) return fail('倉庫勾選的項目與指定的不一致，已停止');
      const b = side === 'deposit' ? v.depBtn : v.wdBtn;
      if (!b) return fail(`找不到「${side === 'deposit' ? '存入' : '取出'} N 項」按鈕`);
      // 搜尋會把其他已勾選的物品藏起來，但按鈕上的「N 項」仍包含它們：數字不同就不按
      if (b.count !== keys.length) return fail(`倉庫中還有其他已勾選的物品（目前勾選 ${b.count} 項，可能被搜尋藏起來），請先按「全部取消」`);
      if (b.disabled) return fail(`「${side === 'deposit' ? '存入' : '取出'}」按鈕目前無法按下（可能是背包格數或負重不夠）`);
      b.el.click();
      return { ok: true };
    }
    const row = rows.filter((r) => r.key === String(a.key));
    if (row.length !== 1 || row[0].name !== String(a.name)) return fail(`倉庫清單中找不到指定的【${a.name}】`);
    if (op === 'stCheck') {
      if (row[0].disabled) return fail('這個物品目前不能勾選');
      if (!row[0].checked) row[0].cb.click();
      return { ok: true };
    }
    if (!row[0].checked || !row[0].qi) return fail('請先勾選，或數量欄位不存在');
    const q = Number(a.qty);
    if (!Number.isInteger(q) || q < 1 || q > row[0].qty) return fail('數量超出範圍');
    setInput(row[0].qi, q);
    return { ok: true };
  }

  // ── 背包頁（表格）與箭矢筒 ──
  function invTable() { return layout === 'classic' ? classicInvTable() : floatInvTable(); }
  // 新版「背包 → 道具」分頁：清單（listbox「道具」> option）或格子（group「道具」> button），key ＝ uid
  function floatInvTable() {
    const root = pageRoot('inventory');
    if (!root) return { error: NEED.inventory };
    if ([...root.querySelectorAll('button[aria-pressed="true"]')].some((b) => visible(b) && txt(b) === '結束多選')) return { error: '請先結束背包的「多選販售」' };
    const found = [...root.querySelectorAll('[role="listbox"][aria-label="道具"]')].filter(visible).map((el) => ({ mode: 'list', el }))
      .concat([...root.querySelectorAll('[role="group"][aria-label="道具"]')].filter(visible).map((el) => ({ mode: 'grid', el })));
    if (found.length !== 1) return { error: found.length ? '畫面上有多個背包清單' : '讀不到背包清單' };
    const { mode, el } = found[0];
    const items = mode === 'list' ? [...el.children].filter((e) => e.getAttribute('role') === 'option') : [...el.children].filter((e) => e.tagName === 'BUTTON');
    const rows = [];
    for (const it of items) {
      const key = fiberKey(it, 0);
      if (key == null) return { error: '無法讀取背包物品的唯一編號' };
      let name = '', qty = 1;
      if (mode === 'grid') {
        const sr = it.querySelectorAll('.sr-only');
        if (sr.length !== 1) return { error: '背包格子的內容與預期不同' };
        name = txt(sr[0]);
        const q = [...it.querySelectorAll('span.pointer-events-none')].map(txt).find((t) => /^\d+$/.test(t));
        if (q) qty = parseInt(q, 10);
      } else {
        const ns = it.querySelector('span.truncate');
        if (!ns) return { error: '背包清單的內容與預期不同' };
        name = norm([...ns.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue).join(''));
        const q = [...it.querySelectorAll('span')].map(txt).map((t) => /^×(\d+)$/.exec(t)).find(Boolean);
        if (q) qty = parseInt(q[1], 10);
      }
      if (!name) return { error: '無法讀取背包物品名稱' };
      rows.push({ key, name, qty, equipped: !!it.querySelector('[title="裝備中"]'), selected: it.getAttribute('aria-selected') === 'true', btn: it });
    }
    return { rows, root };
  }
  function classicInvTable() {
    if (currentPage !== 'inventory') return { error: '請先切換到背包頁面' };
    const ts = [...document.querySelectorAll('table')].filter((t) => { const h = txt(t.querySelector('thead')); return visible(t) && h.includes('名稱') && h.includes('數量') && h.includes('分類'); });
    if (ts.length !== 1) return { error: ts.length ? '畫面上有多個背包表格' : '讀不到背包表格' };
    const heads = [...ts[0].querySelectorAll('thead th')].map(txt);
    const iName = heads.indexOf('名稱'), iQty = heads.indexOf('數量');
    if ([...document.querySelectorAll('button[aria-pressed="true"]')].some((b) => visible(b) && txt(b) === '結束多選')) return { error: '請先結束背包的「多選販售」' };
    const rows = [];
    for (const tr of ts[0].querySelectorAll('tbody > tr')) {
      const cells = [...tr.children];
      if (cells.length !== heads.length) continue;
      const btn = cells[iName].querySelector('button');
      const key = fiberKey(tr, 0);
      if (!btn || key == null) continue;
      rows.push({ key, name: txt(btn), qty: parseInt(txt(cells[iQty]), 10) || 0, equipped: !!cells[iName].querySelector('span[title="裝備中"]'), selected: tr.getAttribute('aria-selected') === 'true', btn });
    }
    return { rows, root: document };
  }
  if (op === 'inv') {
    const r = invTable();
    if (r.error) return fail(r.error);
    // 新版介面：視窗本身的分頁（道具／倉庫…）不算，只看背包內的分類分頁
    const tabs = [...r.root.querySelectorAll('[role="tablist"] [role="tab"][aria-selected="true"]')].filter((t) => visible(t) && !t.closest('.ui2-tabs')).map(txt);
    const search = [...r.root.querySelectorAll('input[aria-label="搜尋物品"]')].filter(visible).map((i) => i.value);
    return { ok: true, allTab: tabs.includes('全部'), searchEmpty: search.every((s) => s === ''), rows: r.rows.map(({ btn, ...x }) => x) };
  }
  if (op === 'invSelect') {
    const r = invTable();
    if (r.error) return fail(r.error);
    const row = r.rows.filter((x) => x.key === String(a.key) && x.name === String(a.name));
    if (row.length !== 1) return fail(`背包中找不到【${a.name}】`);
    row[0].btn.click();
    return { ok: true };
  }
  if (op === 'quiverSet' || op === 'quiverClick') {
    const qroot = pageRoot('inventory');
    if (!qroot) return fail(NEED.inventory);
    const legends = [...qroot.querySelectorAll('.legend')].filter((l) => visible(l) && /^物品資訊/.test(txt(l)));
    if (legends.length !== 1) return fail('請先在背包點選箭矢');
    const root = legends[0].parentElement;
    const title = txt(root.querySelector('.font-bold'));
    if (title !== String(a.arrowName)) return fail('物品資訊不是指定的箭矢');
    const input = root.querySelector(`input[aria-label="做成${a.quiverName}的數量"]`);
    const btn = [...root.querySelectorAll('button')].filter((b) => txt(b) === `做成${a.quiverName}`);
    if (!input || btn.length !== 1) return fail(`畫面上沒有「做成${a.quiverName}」（需要滿 500 支）`);
    const q = Number(a.qty), max = Number(input.getAttribute('max')) || 0;
    if (!Number.isInteger(q) || q < 1 || q > max) return fail(`箭矢筒數量超出遊戲允許的範圍（1～${max}）`);
    if (op === 'quiverSet') { setInput(input, q); return { ok: true }; }
    if (Number(input.value) !== q) return fail('箭矢筒數量沒有設定成功');
    if (btn[0].disabled) return fail(`「做成${a.quiverName}」按鈕目前無法按下`);
    btn[0].click();
    return { ok: true };
  }

  // ── v0.25.1：賣掉背包裡已點選的箭矢（使用者勾選要賣的）。依網站程式碼：物品資訊有「販售數量」（只有一件時沒有）與
  //    「賣給商店（N Zeny）」按鈕；卡片、買價 1000 以上、收購價 0 的物品會多一步「販售確認」，這裡一律不賣這種物品 ──
  if (op === 'sellSet' || op === 'sellClick') {
    const sroot = pageRoot('inventory');
    if (!sroot) return fail(NEED.inventory);
    const legends = [...sroot.querySelectorAll('.legend')].filter((l) => visible(l) && /^物品資訊/.test(txt(l)));
    if (legends.length !== 1) return fail('請先在背包點選要賣的物品');
    const root = legends[0].parentElement;
    if (txt(root.querySelector('.font-bold')) !== String(a.name)) return fail(`物品資訊不是【${a.name}】`);
    if ([...root.querySelectorAll('[role="region"][aria-label="販售確認"]')].some(visible)) return fail('出現「販售確認」（這種物品不自動賣）');
    const input = root.querySelector('input[aria-label="販售數量"]');
    const btn = [...root.querySelectorAll('button')].filter((b) => visible(b) && /^賣給商店（/.test(txt(b)));
    if (btn.length !== 1) return fail('物品資訊沒有「賣給商店」按鈕（要在城鎮才能賣）');
    const q = Number(a.qty), max = input ? Number(input.getAttribute('max')) || 0 : 1;
    if (!Number.isInteger(q) || q < 1 || q > max) return fail(`販售數量超出範圍（1～${max}）`);
    if (op === 'sellSet') { if (input) setInput(input, q); return { ok: true }; }
    if (input && Number(input.value) !== q) return fail('販售數量沒有設定成功');
    const m = /^賣給商店（([\d,]+) Zeny）$/.exec(txt(btn[0]));
    const zeny = m ? Number(m[1].replace(/,/g, '')) : NaN;
    if (!Number.isSafeInteger(zeny) || zeny <= 0) return fail('讀不到售價，或收購價為 0（不自動賣）');
    if (btn[0].disabled) return fail('「賣給商店」按鈕目前無法按下');
    btn[0].click();
    if ([...root.querySelectorAll('[role="region"][aria-label="販售確認"]')].some(visible)) return fail('出現「販售確認」（這種物品不自動賣，請按「取消」）');
    return { ok: true, note: String(zeny) };
  }

  // ── v0.25.0：使用背包裡已點選的道具（只補 SP 的藥水）。依網站程式碼：背包點選物品後「物品資訊」區塊有「使用」按鈕，
  //    消耗品按下即使用一個（只有毒藥瓶會先跳確認，工坊只會傳入只補 SP 的道具，所以不會出現確認視窗）──
  if (op === 'useItem') {
    const iroot = pageRoot('inventory');
    if (!iroot) return fail(NEED.inventory);
    const legends = [...iroot.querySelectorAll('.legend')].filter((l) => visible(l) && /^物品資訊/.test(txt(l)));
    if (legends.length !== 1) return fail('請先在背包點選道具');
    const root = legends[0].parentElement;
    if (txt(root.querySelector('.font-bold')) !== String(a.name)) return fail(`物品資訊不是【${a.name}】`);
    const btn = [...root.querySelectorAll('button')].filter((b) => visible(b) && txt(b) === '使用');
    if (btn.length !== 1) return fail(`【${a.name}】沒有「使用」按鈕`);
    if (btn[0].disabled) return fail('「使用」按鈕目前無法按下');
    btn[0].click();
    return { ok: true };
  }

  // ── 商店頁：表格每列的 React key ＝ 物品 ID；名稱旁有「#物品ID」；單價在第 2 欄、持有在第 3 欄；購買欄有「〇〇 購買數量」與「買（總價）」 ──
  // 傳統介面商店頁的兩個區塊
  const shopBox = (kind) => {
    const all = [...document.querySelectorAll('fieldset > legend')].filter(visible)
      .map((l) => ({ root: l.parentElement, title: txt(l).replace(/^[▼▶]\s*/, '') }));
    const b = all.filter((x) => kind === 'general' ? x.title === '通用商店' : /^城鎮商店(：|$)/.test(x.title));
    return b.length === 1 ? b[0] : null;
  };
  // v0.24.6：數字超出安全範圍（例如畫面文字黏在一起）時當作讀不到，不要回傳無法解析的大數字
  const safeInt = (t) => { const n = Number(String(t).replace(/,/g, '')); return Number.isSafeInteger(n) && n >= 0 ? n : null; };
  // 「持有 Zeny：1,234,567」：遊戲以千分位逗號顯示，只取格式正確的部分（後面緊接的其他數字不算進去）
  const zenyIn = (text) => { const m = /持有 Zeny：\s*(\d{1,3}(?:,\d{3})*)/.exec(norm(text)); return m ? safeInt(m[1]) : null; };
  function shopRows(itemId, name, within) {
    if (currentPage !== 'shop') return { error: '請先切換到商店頁面' };
    const rows = [];
    for (const tr of (within || document).querySelectorAll('tr')) {
      if (!visible(tr) || fiberKey(tr, 0) !== String(itemId)) continue;
      const cells = [...tr.children];
      const input = tr.querySelector(`input[aria-label="${name} 購買數量"]`);
      const btn = [...tr.querySelectorAll('button')].find((b) => /^買（/.test(txt(b)));
      if (cells.length < 4 || !input || !btn) continue;
      if (txt(cells[0].querySelector('small')) !== '#' + itemId) return { error: '商品編號與預期不同' };
      // 名稱也要完全相同（避免把其他箭矢、瓶子當成要買的商品）
      const nameText = norm([...cells[0].childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue).join(''));
      if (nameText !== name) return { error: `商品名稱與預期不同（${nameText}）` };
      const grp = tr.closest('table') && tr.closest('table').parentElement;
      const h4 = grp && [...grp.children].find((c) => c.tagName === 'H4');
      const fs = tr.closest('fieldset');
      const lg = fs && fs.querySelector(':scope > legend');
      const sel = fs && [...fs.querySelectorAll('[role="tablist"][aria-label="選擇商店"] button[aria-pressed="true"]')].map(txt)[0];
      const shop = h4 ? txt(h4) : lg && txt(lg).startsWith('城鎮商店') ? (sel || '城鎮商店') : '通用商店';
      const priceCell = cells[1].cloneNode(true);
      priceCell.querySelectorAll('s').forEach((x) => x.remove());          // 刪除線是原價，實際單價是後面的數字
      const price = Number(txt(priceCell).replace(/,/g, ''));
      const held = Number(txt(cells[2]).replace(/,/g, ''));
      const m = /^買（([\d,]+)）$/.exec(txt(btn));
      rows.push({ price, held, value: Number(input.value) || 0, total: m ? safeInt(m[1]) : null, disabled: btn.disabled, input, btn, shop });
    }
    if (rows.length === 0) return { error: `這裡的商店沒有賣【${name}】` };
    if (rows.some((r) => !(r.price > 0) || !Number.isFinite(r.held))) return { error: '讀不到商品單價' };
    return { rows, zeny: zenyIn(document.body.textContent) };
  }
  const NOT_SOLD = (name, itemId) => `目前所在城鎮沒有販售${name} #${itemId}。`;
  const NO_RESULT = /本城所有商店均未販售符合條件的品項/;
  const NOT_TOWN = /要在城鎮才能手動買賣|城鎮商店與精煉師只能在城鎮使用/;

  // 傳統介面：shopPrep（一次一步）
  function classicShopPrep(itemId, name, scope) {
    if (currentPage !== 'shop') return fail(NEED.shop);
    if (scope === 'general') {
      const g = shopBox('general');
      if (!g) return fail('找不到「通用商店」');
      if (NOT_TOWN.test(norm(g.root.textContent))) return fail('要在城鎮才能使用商店購買');
      const r = shopRows(itemId, name, g.root);
      if (r.error && !/沒有賣/.test(r.error)) return fail(r.error);
      return r.error ? { ok: true, done: false, missing: true } : { ok: true, done: true, shop: '通用商店' };
    }
    const t = shopBox('town');
    if (!t || t.title === '城鎮商店') return fail('目前所在地點沒有城鎮商店（要在城鎮）');
    const inputs = [...t.root.querySelectorAll('input[type="search"]')].filter((x) => visible(x) && x.getAttribute('placeholder') === '品名或道具 ID');
    if (inputs.length !== 1) return fail('找不到「搜尋本城所有商店」');
    if (inputs[0].value !== String(itemId)) { setInput(inputs[0], String(itemId)); return { ok: true, done: false, step: 'search' }; }
    const r = shopRows(itemId, name, t.root);
    if (!r.error) return { ok: true, done: true, shop: r.rows.slice().sort((x, y) => x.price - y.price)[0].shop };
    if (!/沒有賣/.test(r.error)) return fail(r.error);
    if (NO_RESULT.test(norm(t.root.textContent))) return fail(NOT_SOLD(name, itemId));
    return { ok: true, done: false, step: 'wait' };
  }

  // 新版介面：城鎮 → 商店與 NPC
  const SECTION = { general: '通用商店', town: '城鎮商店' };
  function floatShopRoot() {
    const root = pageRoot('shop');
    if (!root) return { error: NEED.shop };
    const navs = [...root.querySelectorAll('nav[aria-label="設定分類"]')].filter(visible);
    if (navs.length !== 1) return { error: '找不到商店分類（通用商店／城鎮商店）' };
    const secs = {};
    for (const k of Object.keys(SECTION)) {
      const b = [...navs[0].querySelectorAll('button')].filter((x) => pageLabel(x) === SECTION[k]);
      if (b.length !== 1) return { error: `找不到「${SECTION[k]}」分類` };
      secs[k] = b[0];
    }
    return { root, secs, zeny: zenyIn(root.textContent) };
  }
  // 清單中這個物品的選項（key 結尾是 :物品ID；general 只看 general:ID，town 只看商人的）
  function floatOptions(root, label, itemId, general) {
    const lists = [...root.querySelectorAll(`[role="listbox"][aria-label="${label}"]`)].filter(visible);
    if (lists.length !== 1) return null;
    return [...lists[0].querySelectorAll('[role="option"]')].map((o) => {
      const k = String(fiberKey(o, 0) || '');
      if (!k.endsWith(':' + itemId) || (k === `general:${itemId}`) !== general) return null;
      const pm = [...o.querySelectorAll('span.tabular-nums')].map(txt).map((x) => /^([\d,]+) z$/.exec(x)).find(Boolean);
      const sm = [...o.querySelectorAll('span')].map(txt).map((x) => /^（(.+)）$/.exec(x)).find(Boolean);
      return { el: o, key: k, price: pm ? Number(pm[1].replace(/,/g, '')) : Infinity, shop: sm ? sm[1] : SECTION.general, selected: o.getAttribute('aria-selected') === 'true' };
    }).filter(Boolean);
  }
  function floatDetail(root, label, itemId, name) {
    const regs = [...root.querySelectorAll(`[role="region"][aria-label="${label}詳情"]`)].filter(visible);
    if (regs.length !== 1) return null;
    const det = regs[0];
    const head = det.querySelector('.font-bold');
    const small = head && head.querySelector('small');
    if (!small || txt(small) !== '#' + itemId) return null;                      // 詳情還沒換成這個商品
    const hc = head.cloneNode(true);
    hc.querySelectorAll('small, img, svg').forEach((x) => x.remove());
    const nameText = txt(hc);
    if (nameText !== name) return { error: `商品名稱與預期不同（${nameText}）` };
    const priceP = [...det.querySelectorAll('p')].find((x) => /^單價/.test(txt(x)));
    if (!priceP) return { error: '讀不到商品單價' };
    const pc = priceP.cloneNode(true);
    pc.querySelectorAll('s').forEach((x) => x.remove());                         // 刪除線是原價
    const pm = /^單價 ([\d,]+) Zeny・持有 ([\d,]+)$/.exec(txt(pc));
    if (!pm) return { error: '讀不到商品單價' };
    const input = det.querySelector(`input[aria-label="${name} 購買數量"]`);
    const btns = [...det.querySelectorAll('button')].filter((b) => /^買（/.test(txt(b)));
    if (!input || btns.length !== 1) return { error: '讀不到購買數量或「買」按鈕' };
    const tm = /^買（([\d,]+)）$/.exec(txt(btns[0]));
    return { price: Number(pm[1].replace(/,/g, '')), held: Number(pm[2].replace(/,/g, '')), value: Number(input.value) || 0,
      total: tm ? safeInt(tm[1]) : null, disabled: btns[0].disabled, input, btn: btns[0] };
  }
  function floatShopPrep(itemId, name, scope) {
    const f = floatShopRoot();
    if (f.error) return fail(f.error);
    const sec = f.secs[scope];
    if (sec.getAttribute('aria-current') !== 'page') { sec.click(); return { ok: true, done: false, step: 'section' }; }
    const text = norm(f.root.textContent);
    if (NOT_TOWN.test(text)) return fail(scope === 'general' ? '要在城鎮才能使用商店購買' : '目前所在地點沒有城鎮商店（要在城鎮）');
    let label = SECTION.general;
    if (scope === 'town') {
      const inputs = [...f.root.querySelectorAll('input[type="search"]')].filter((x) => visible(x) && x.getAttribute('placeholder') === '品名或道具 ID');
      if (inputs.length !== 1) return fail('找不到「搜尋本城所有商店」');
      if (inputs[0].value !== String(itemId)) { setInput(inputs[0], String(itemId)); return { ok: true, done: false, step: 'search' }; }
      if (NO_RESULT.test(text)) return fail(NOT_SOLD(name, itemId));
      label = '搜尋結果';
    }
    const opts = floatOptions(f.root, label, itemId, scope === 'general');
    if (opts === null) return scope === 'general' ? fail('讀不到通用商店的商品清單') : { ok: true, done: false, step: 'wait' };
    if (opts.length === 0) return scope === 'general' ? { ok: true, done: false, missing: true } : fail(NOT_SOLD(name, itemId));
    const best = opts.slice().sort((x, y) => x.price - y.price)[0];                  // 多個商人都有賣：用最便宜的
    if (!best.selected) { best.el.click(); return { ok: true, done: false, step: 'select' }; }
    const d = floatDetail(f.root, label, itemId, name);
    if (d && d.error) return fail(d.error);
    return { ok: true, done: !!d, step: d ? 'ready' : 'wait', shop: best.shop };
  }
  // 新版介面：目前點選中的這個商品（通用商店或搜尋結果）
  function floatShopSelected(itemId, name) {
    const f = floatShopRoot();
    if (f.error) return { error: f.error };
    for (const [label, general] of [[SECTION.general, true], ['搜尋結果', false]]) {
      const opts = floatOptions(f.root, label, itemId, general);
      const sel = opts && opts.filter((o) => o.selected);
      if (sel && sel.length === 1) {
        const d = floatDetail(f.root, label, itemId, name);
        if (d && d.error) return { error: d.error };
        if (d) return { row: d, zeny: f.zeny, shop: sel[0].shop };
      }
    }
    return { error: '請先在商店點選這個商品' };
  }

  if (op === 'shopPrep') {
    const scope = a.scope === 'town' ? 'town' : 'general';
    return layout === 'classic' ? classicShopPrep(Number(a.itemId), String(a.name), scope) : floatShopPrep(Number(a.itemId), String(a.name), scope);
  }
  if (layout === 'float' && (op === 'shop' || op === 'shopSet' || op === 'shopBuy')) {
    const f = floatShopSelected(Number(a.itemId), String(a.name));
    if (f.error) return fail(f.error);
    const best = f.row;
    if (!(best.price > 0) || !Number.isFinite(best.held)) return fail('讀不到商品單價');
    if (op === 'shop') return { ok: true, price: best.price, held: best.held, value: best.value, total: best.total, disabled: best.disabled, zeny: f.zeny, count: 1, shop: f.shop };
    const q = Number(a.qty);
    if (!Number.isInteger(q) || q < 1 || q > 30000) return fail('購買數量超出範圍（1～30000）');
    if (op === 'shopSet') { setInput(best.input, q); return { ok: true }; }
    if (best.value !== q) return fail('購買數量沒有設定成功');
    if (best.price !== Number(a.price)) return fail(`商品單價改變了（${best.price}），已停止`);
    if (best.total !== q * best.price || best.total !== Number(a.total)) return fail('購買總價與預期不同，已停止');
    if (best.disabled) return fail('「買」按鈕目前無法按下（Zeny 不足？）');
    best.btn.click();
    return { ok: true };
  }
  if (op === 'shop' || op === 'shopSet' || op === 'shopBuy') {
    const r = shopRows(Number(a.itemId), String(a.name));
    if (r.error) return fail(r.error);
    // 同一商品出現在多個商店時，使用單價最低的第一列
    const best = r.rows.slice().sort((x, y) => x.price - y.price)[0];
    if (op === 'shop') return { ok: true, price: best.price, held: best.held, value: best.value, total: best.total, disabled: best.disabled, zeny: r.zeny, count: r.rows.length, shop: best.shop };
    const q = Number(a.qty);
    if (!Number.isInteger(q) || q < 1 || q > 30000) return fail('購買數量超出範圍（1～30000）');
    if (op === 'shopSet') { setInput(best.input, q); return { ok: true }; }
    if (best.value !== q) return fail('購買數量沒有設定成功');
    if (best.price !== Number(a.price)) return fail(`商品單價改變了（${best.price}），已停止`);
    if (best.total !== q * best.price || best.total !== Number(a.total)) return fail('購買總價與預期不同，已停止');
    if (best.disabled) return fail('「買」按鈕目前無法按下（Zeny 不足？）');
    best.btn.click();
    return { ok: true };
  }

  if (op === 'data') {
    const KEY = Symbol.for('mgb.craftData.v4');
    const st = window[KEY] || (window[KEY] = { state: 'idle' });
    if (st.state === 'ready') return { ok: true, state: 'ready', data: st.data };
    if (st.state === 'loading') return { ok: true, state: 'loading' };
    if (st.state === 'error') { st.state = 'idle'; return fail('無法讀取遊戲資料檔'); }
    const re = /^https:\/\/playpq\.com\/assets\/pack-[A-Za-z0-9_-]{4,40}\.js$/;
    const urls = new Set();
    for (const e of performance.getEntriesByType('resource')) if (re.test(e.name)) urls.add(e.name);
    for (const l of document.querySelectorAll('link[rel="modulepreload"]')) if (re.test(l.href)) urls.add(l.href);
    if (urls.size !== 1) return fail(urls.size === 0 ? '找不到遊戲資料檔' : '遊戲資料檔不只一個');
    st.state = 'loading';
    import([...urls][0]).then((mod) => {
      const p = Object.values(mod).find((v) => v && typeof v === 'object' && v.version === 1 && Array.isArray(v.items) && Array.isArray(v.arrows));
      if (!p) throw new Error('shape');
      const byId = new Map(p.items.map((i) => [i.id, i]));
      const disp = (id) => { const t = byId.get(id); return !t ? null : t.category === 'equipment' && t.cardSlots > 0 ? `${t.name} [${t.cardSlots}]` : t.name; };
      const ids = new Set();
      const arrows = p.arrows.map((r) => { ids.add(r.source); r.make.forEach((m) => ids.add(m.itemId)); return { source: r.source, make: r.make.map((m) => [m.itemId, m.qty]) }; });
      const quivers = p.items.filter((i) => i.category === 'consumable' && i.effect && i.effect.bundle && i.effect.bundle.qty === 500 && byId.get(i.effect.bundle.itemId) && byId.get(i.effect.bundle.itemId).category === 'ammo')
        .map((i) => { ids.add(i.id); ids.add(i.effect.bundle.itemId); return [i.effect.bundle.itemId, i.id, 500]; });
      // 聖水（天使之淚 AL_HOLYWATER）與配藥（AM_PHARMACY）：目前工坊支援的「製作」配方。說明書的 qty 為 0（需要持有、不會消耗）
      const skills = new Map((p.skills || []).map((x) => [x.id, x]));
      const PRODUCE = new Set(['AL_HOLYWATER', 'AM_PHARMACY']);
      const produce = (p.produce || []).filter((r) => PRODUCE.has(r.skill) && Array.isArray(r.mats)).map((r) => {
        ids.add(r.item); r.mats.forEach((m) => ids.add(m.item));
        const sk = skills.get(r.skill);
        return { item: r.item, skill: r.skill, skillName: sk ? sk.name : '', sp: sk && Array.isArray(sk.sp) ? sk.sp[0] : null, mats: r.mats.map((m) => [m.item, m.qty]) };
      });
      // v0.25.0：補 SP 的消耗品（有 healSp／healSpPercent；不是增益食物、沒有副作用、不解異常、不是毒藥瓶或組合包）。
      // v0.25.2：也列出「順便補固定量 HP」的（例如柳橙），第 5 欄標 1；補百分比 HP 的（天地樹果實等）不列
      const spItems = p.items.filter((i) => {
        const e = i.category === 'consumable' && i.effect;
        if (!e || !(e.healSp || e.healSpPercent)) return false;
        return Object.keys(e).every((k) => k === 'healSp' || k === 'healSpPercent' || (k === 'healHp' && Array.isArray(e.healHp)));
      }).map((i) => {
        ids.add(i.id);
        const r = Array.isArray(i.effect.healSp) ? i.effect.healSp : [0, 0];
        return [i.id, Number(r[0]) || 0, Number(r[1]) || 0, Number(i.effect.healSpPercent) || 0, i.effect.healHp ? 1 : 0];
      });
      // v0.25.8：藥缽（物品 key「Medicine_Bowl」）：配藥每做 1 個用掉 1 個（遊戲的自動配藥說明「藥缽 ×1（每個）」），配方資料沒有列出，另外帶上。
      //         分類是材料的物品也全部帶上（配藥「另外領的材料」只列材料）。
      const bowls = p.items.filter((i) => i.key === 'Medicine_Bowl');
      const medicineBowl = bowls.length === 1 ? bowls[0].id : null;
      if (medicineBowl != null) ids.add(medicineBowl);
      for (const i of p.items) if (i.category === 'material') ids.add(i.id);
      const arrowSkill = skills.get('AC_MAKINGARROW');
      const arrowSp = arrowSkill && Array.isArray(arrowSkill.sp) ? arrowSkill.sp[0] : null;
      const items = [...ids].filter((id) => byId.has(id)).map((id) => [id, disp(id), byId.get(id).weight || 0, byId.get(id).category]);
      // v0.26.2：哪些城鎮的 NPC 商店有賣（遊戲資料 shops：town＝地圖 ID）。只列帶出的物品；通用商店的道具不在 shops 裡（每個城鎮都有）。
      const mapName = new Map((p.maps || []).filter((m) => m.type === 'town').map((m) => [m.id, m.name]));
      const sellTowns = [];
      for (const id of ids) {
        if (!byId.has(id)) continue;
        const towns = [];
        for (const sh of p.shops || []) {
          if (!Array.isArray(sh.items) || !sh.items.some((x) => x.itemId === id)) continue;
          const n = mapName.get(sh.town);
          if (n && !towns.some((t) => t[0] === sh.town)) towns.push([sh.town, n, String(sh.name || '')]);
        }
        if (towns.length) sellTowns.push([id, towns]);
      }
      st.data = JSON.stringify({ version: 1, arrows, quivers, produce, items, spItems, arrowSp, medicineBowl, sellTowns });
      st.state = 'ready';
    }).catch(() => { st.state = 'error'; });
    return { ok: true, state: 'loading' };
  }

  return fail('未知的操作');
})
);
  const MAILOPS = (
// 📮 自動寄信：好友名單（唯讀）與「好友寄送 → 寄出」的操作。畫面結構依網站前端程式碼（2026-12-06）。
// 由 C# 每次呼叫一個動作（每次只按一下，讓 React 先更新），結果由引擎重新讀取畫面核對。
// 只按遊戲自己的按鈕、勾選框與輸入框；不讀 Cookie／Storage、不發網路請求、不常駐監聽或計時器、不使用座標點擊。
// 寄出時遊戲會跳出 confirm：不全域覆寫 window.confirm。只在按「寄出」的那一瞬間暫時接手，
// 只接受開頭完全是「寄給「收件人」N 項，費用 」的那一個確認視窗，按完立即還原（與 RefineOps 相同做法）。
//
// 兩種介面（開始時鎖定，中途切換就停止）：
//   classic（傳統介面）：「好友寄送」在倉庫頁下方（倉庫區塊之後）
//   float（新版浮動視窗）：下方「社交」→ 視窗分頁「信箱」→ 上方分頁「寄出」
// 寄出區塊：輸入框 placeholder「角色名稱（互為好友）」、清單 ul[aria-label="要寄的物品"]（li 的 React key ＝ 背包物品 uid，
//   勾選框 aria-label「選擇 名稱」、已勾選且數量大於 1 時有 aria-label「數量」的數字欄）、按鈕「寄出（N Zeny）」
// 好友名單：聊天視窗工具列「好友與封鎖」（aria-pressed）打開後，「好友（n/40）」標題下的 ul，每列「名稱」或「名稱（互相）」
//
//   friends    ：（唯讀）好友名單；open＝false 時表示「好友與封鎖」還沒打開
//   friendsPanel：打開／關閉「好友與封鎖」（已經是要的狀態就不動）
//   mailNav    ：新版介面一步一步打開「社交 → 信箱 → 寄出」；傳統介面只確認在倉庫頁
//   mail       ：（唯讀）寄出區塊：收件人、可寄的背包物品（已勾選與數量）、寄出按鈕的費用
//   mailTo     ：輸入收件人
//   mailToggle ：按一下指定物品的勾選框（勾選或取消勾選）
//   mailQty    ：設定已勾選物品的數量
//   mailSend   ：核對收件人與勾選內容完全相同後按「寄出」，只接受相符的確認視窗
//   weights    ：（唯讀）從網站已載入的遊戲資料檔讀取物品名稱與重量（用來計算負重 99% 能領多少）
//
// v0.25.4 公會倉庫（存入）：傳統介面在「公會」頁、新版介面在「社交 → 公會」，區塊標題「公會倉庫（N / M 格）」，
//   左邊 ul[aria-label="背包"]（與寄出清單同一個元件：li 的 React key ＝ 背包物品 uid、勾選框「選擇 名稱」、數量欄「數量」）、
//   按鈕「存入公會倉庫」（沒有確認視窗；一次最多勾 100 項）。存取一次收當地倉庫費（「存取一次收當地倉庫費 N Zeny。」）。
//   guildNav：切到公會頁；guild：（唯讀）背包清單、格數、費用；guildToggle／guildQty：勾選與數量；
//   guildDeposit：核對勾選內容完全相同後按「存入公會倉庫」
// v0.25.5 公會倉庫（取出）：右邊 ul[aria-label="公會倉庫"]（li 的 React key ＝ 公會倉庫格 sid）、按鈕「取出」。
//   能不能取出看區塊說明文字：「取出：原因」＝不能取出（沒有權限、加入未滿 72 小時、今天額度用完…）；
//   「今天還能取出 N 格。」＝可以，一次最多勾 N 項（按鈕灰色不代表沒權限：沒勾東西時也是灰色）。
//   guildStock：（唯讀）公會倉庫清單、能不能取出與原因、今天剩幾格；guildTakeToggle／guildTakeQty：勾選與數量；
//   guildWithdraw：核對勾選內容完全相同後按「取出」（沒有確認視窗）
((op, a) => {
  'use strict';
  a = a || {};
  const fail = (error) => ({ ok: false, error });
  if (location.protocol !== 'https:' || location.hostname !== 'playpq.com' || location.port !== '') return fail('只能在 https://playpq.com/ 使用');
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const txt = (el) => norm(el && el.textContent);
  const visible = (el) => !!el && el.isConnected && el.getClientRects().length > 0;

  function fiberKey(el, maxUp) {
    const k = Object.keys(el).find((x) => x.startsWith('__reactFiber$'));
    if (!k) return null;
    for (let f = el[k], i = 0; f && i <= maxUp; f = f.return, i++) if (f.key != null) return String(f.key);
    return null;
  }
  function setInput(input, value) {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
    setter.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  const LAYOUT_NAME = { classic: '傳統介面', float: '新版浮動視窗介面（遊戲的「測試版」介面）' };
  const classicMenu = [...document.querySelectorAll('nav.xp-menubar[aria-label="主選單"]')].filter(visible);
  const dock = [...document.querySelectorAll('nav.ui2-dock[aria-label="主選單"]')].filter(visible);
  if (classicMenu.length + dock.length !== 1) return fail(classicMenu.length + dock.length === 0 ? '讀不到遊戲的主選單（請確認已進入遊戲角色）' : '畫面上同時有兩種主選單，無法判斷介面');
  const layout = classicMenu.length === 1 ? 'classic' : 'float';
  if (a.expectLayout && a.expectLayout !== layout) return fail(`遊戲介面已切換（開始時是${LAYOUT_NAME[a.expectLayout] || a.expectLayout}，現在是${LAYOUT_NAME[layout]}），已停止`);
  const pageLabel = (b) => norm([...b.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue).join(''));

  // ── 好友名單（聊天視窗） ──
  function friendsButton() {
    const b = [...document.querySelectorAll('button')].filter((x) => visible(x) && txt(x) === '好友與封鎖');
    return b.length === 1 ? { el: b[0] } : { error: b.length ? '畫面上有多個「好友與封鎖」按鈕' : '找不到聊天視窗的「好友與封鎖」按鈕（請把聊天視窗打開、展開）' };
  }
  if (op === 'friendsPanel') {
    const fb = friendsButton();
    if (fb.error) return fail(fb.error);
    const open = fb.el.getAttribute('aria-pressed') === 'true';
    if (open !== !!a.open) fb.el.click();
    return { ok: true };
  }
  if (op === 'friends') {
    const fb = friendsButton();
    if (fb.error) return fail(fb.error);
    if (fb.el.getAttribute('aria-pressed') !== 'true') return { ok: true, open: false, friends: [] };
    const heads = [...document.querySelectorAll('div.font-bold')].filter((d) => visible(d) && /^好友（\d+\/\d+）$/.test(txt(d)));
    if (heads.length !== 1) return fail(heads.length ? '畫面上有多個好友名單' : '讀不到好友名單');
    const ul = heads[0].parentElement && heads[0].parentElement.querySelector(':scope > ul');
    if (!ul) return fail('讀不到好友名單');
    const friends = [];
    for (const li of ul.children) {
      const s = li.querySelector('span.flex-1');
      if (!s) continue;
      const t = txt(s);
      const mutual = t.endsWith('（互相）');
      const name = mutual ? t.slice(0, -4) : t;
      if (name) friends.push({ name, mutual });
    }
    return { ok: true, open: true, count: Number(/^好友（(\d+)\//.exec(txt(heads[0]))[1]), friends };
  }

  // ── 寄出區塊 ──
  function floatWin(name) {
    const w = [...document.querySelectorAll('section.xp-window.ui2-float')].filter((x) => visible(x) && x.getAttribute('aria-label') === name);
    return w.length === 1 ? w[0] : null;
  }
  function floatMailPanel() {
    const w = floatWin('社交');
    if (!w) return null;
    const panel = [...w.querySelectorAll('[role="tabpanel"]')].find((p) => p.closest('section.ui2-float') === w);
    return panel && panel.getAttribute('aria-label') === '信箱' && visible(panel) ? panel : null;
  }
  function classicOnStorage() {
    const cur = classicMenu[0] && [...classicMenu[0].querySelectorAll('button.xp-menu-item')].find((b) => b.getAttribute('aria-pressed') === 'true');
    return !!cur && pageLabel(cur) === '倉庫';
  }
  const NEED = layout === 'classic' ? '請先切換到倉庫頁面（「好友寄送」在倉庫頁下方）' : '請先打開「社交 → 信箱 → 寄出」';

  function sendBlock() {
    const root = layout === 'classic' ? (classicOnStorage() ? document : null) : floatMailPanel();
    if (!root) return { error: NEED };
    const ins = [...root.querySelectorAll('input[placeholder="角色名稱（互為好友）"]')].filter(visible);
    if (ins.length !== 1) return { error: ins.length ? '畫面上有多個寄出欄位' : layout === 'classic' ? '倉庫頁讀不到「好友寄送 → 寄出」（請展開好友寄送）' : NEED };
    const to = ins[0];
    let blk = to.parentElement;
    while (blk && blk !== root && !blk.querySelector('ul[aria-label="要寄的物品"]')) blk = blk.parentElement;
    const uls = blk ? [...blk.querySelectorAll('ul[aria-label="要寄的物品"]')] : [];
    if (uls.length !== 1) return { error: '讀不到「要寄的物品」清單' };
    const rows = [];
    for (const li of uls[0].children) {
      const cb = li.querySelector(':scope > input[type="checkbox"]');
      if (!cb) continue;                                         // 「（沒有）」
      const label = cb.getAttribute('aria-label') || '';
      if (!label.startsWith('選擇 ')) return { error: '要寄的物品清單格式與預期不同' };
      const key = fiberKey(li, 0);
      if (key == null) return { error: '無法讀取背包物品的唯一編號' };
      const m = /×(\d+)$/.exec(txt(li.querySelector(':scope > span.flex-1')));
      if (!m) return { error: '讀不到要寄的物品數量' };
      const qi = li.querySelector('input[aria-label="數量"]');
      const qty = Number(m[1]);
      rows.push({ key, name: label.slice(3), qty, checked: cb.checked, disabled: cb.disabled, title: cb.getAttribute('title') || '',
        picked: cb.checked ? (qi ? Number(qi.value) : qty) : 0, cb, qi });
    }
    const btns = [...blk.querySelectorAll('button')].filter((b) => visible(b) && /^寄出（[\d,]+ Zeny）$/.test(txt(b)));
    if (btns.length !== 1) return { error: '找不到唯一的「寄出（N Zeny）」按鈕' };
    const fee = Number(/^寄出（([\d,]+) Zeny）$/.exec(txt(btns[0]))[1].replace(/,/g, ''));
    const mx = /一封最多 (\d+) 項/.exec(txt(root === document ? blk.parentElement || blk : root));
    return { to, rows, btn: btns[0], fee, max: mx ? Number(mx[1]) : 5 };
  }
  const strip = (rows) => rows.map(({ cb, qi, ...x }) => x);

  if (op === 'mailNav') {
    if (layout === 'classic') return classicOnStorage() ? { ok: true, done: true } : fail('請先切換到倉庫頁面');
    if (floatMailPanel()) {
      const tabs = [...floatMailPanel().querySelectorAll('[role="tablist"][aria-label="分頁"] [role="tab"]')].filter((t) => visible(t) && txt(t) === '寄出');
      if (tabs.length !== 1) return fail('「信箱」裡找不到「寄出」分頁');
      if (tabs[0].getAttribute('aria-selected') === 'true') return { ok: true, done: true };
      tabs[0].click();
      return { ok: true, done: false, step: 'send' };
    }
    const w = floatWin('社交');
    if (!w) {
      const hubs = [...dock[0].querySelectorAll('button.ui2-hub')].filter((b) => pageLabel(b) === '社交');
      if (hubs.length !== 1) return fail('找不到下方的「社交」按鈕');
      if (hubs[0].getAttribute('aria-pressed') !== 'true') hubs[0].click();
      return { ok: true, done: false, step: 'open' };
    }
    const tabs = [...w.querySelectorAll('[role="tablist"].ui2-tabs [role="tab"]')].filter((t) => t.closest('section.ui2-float') === w && txt(t) === '信箱');
    if (tabs.length !== 1) return fail('「社交」視窗沒有「信箱」分頁');
    if (tabs[0].getAttribute('aria-selected') !== 'true') tabs[0].click();
    return { ok: true, done: false, step: 'tab' };
  }

  if (op === 'mail') {
    const v = sendBlock();
    if (v.error) return fail(v.error);
    return { ok: true, layout, to: v.to.value, rows: strip(v.rows), fee: v.fee, sendDisabled: v.btn.disabled, max: v.max };
  }
  if (op === 'mailTo') {
    const v = sendBlock();
    if (v.error) return fail(v.error);
    const to = String(a.to == null ? '' : a.to);
    if (to.length === 0 || to.length > 40) return fail('收件人名稱長度不正確');
    if (v.to.value !== to) setInput(v.to, to);
    return { ok: true };
  }
  if (op === 'mailToggle' || op === 'mailQty') {
    const v = sendBlock();
    if (v.error) return fail(v.error);
    const row = v.rows.filter((r) => r.key === String(a.key));
    if (row.length !== 1 || row[0].name !== String(a.name)) return fail(`要寄的物品中找不到【${a.name}】`);
    const r = row[0];
    if (op === 'mailToggle') {
      if (!r.checked && r.disabled) return fail(r.title ? `【${r.name}】不能勾選：${r.title}` : `【${r.name}】目前不能勾選（一封最多 ${v.max} 項？）`);
      r.cb.click();
      return { ok: true };
    }
    const q = Number(a.qty);
    if (!r.checked) return fail(`【${r.name}】還沒勾選`);
    if (!Number.isInteger(q) || q < 1 || q > r.qty) return fail('數量超出範圍');
    if (r.qty === 1) return q === 1 ? { ok: true } : fail('數量超出範圍');
    if (!r.qi) return fail(`讀不到【${r.name}】的數量欄`);
    if (Number(r.qi.value) !== q) setInput(r.qi, q);
    return { ok: true };
  }

  if (op === 'mailSend') {
    const v = sendBlock();
    if (v.error) return fail(v.error);
    const to = String(a.to == null ? '' : a.to);
    if (!to || v.to.value !== to || to.trim() !== to) return fail('收件人與設定不同，已停止');
    const want = (Array.isArray(a.items) ? a.items : []).map((x) => String(x.key) + ':' + Number(x.qty)).sort();
    const have = v.rows.filter((r) => r.checked).map((r) => r.key + ':' + r.picked).sort();
    if (want.length === 0 || want.length > v.max || JSON.stringify(want) !== JSON.stringify(have)) return fail('勾選的物品或數量與預期不同，已停止');
    if (a.fee != null && Number(a.fee) !== v.fee) return fail(`寄出費用改變了（${v.fee.toLocaleString()} Zeny），已停止`);
    if (v.btn.disabled) return fail('「寄出」按鈕目前無法按下');
    const expect = `寄給「${to}」${want.length} 項，費用 `;
    const original = window.confirm;
    let asked = false, accepted = false, message = '';
    window.confirm = function (m) {
      if (asked) return false;                         // 同一次點擊只處理第一個確認視窗
      asked = true;
      message = String(m);
      accepted = message.startsWith(expect);
      return accepted;
    };
    try { v.btn.click(); } finally { window.confirm = original; }
    return { ok: true, asked, accepted, message: message.split('\n')[0].slice(0, 160) };
  }

  // ── v0.25.4：公會倉庫（存入） ──
  function classicOnGuild() {
    const cur = classicMenu[0] && [...classicMenu[0].querySelectorAll('button.xp-menu-item')].find((b) => b.getAttribute('aria-pressed') === 'true');
    return !!cur && pageLabel(cur) === '公會';
  }
  function floatGuildPanel() {
    const w = floatWin('社交');
    if (!w) return null;
    const panel = [...w.querySelectorAll('[role="tabpanel"]')].find((p) => p.closest('section.ui2-float') === w);
    return panel && panel.getAttribute('aria-label') === '公會' && visible(panel) ? panel : null;
  }
  const GNEED = layout === 'classic' ? '請先切換到「公會」頁面' : '請先打開「社交 → 公會」';
  function guildBlock() {
    const root = layout === 'classic' ? (classicOnGuild() ? document : null) : floatGuildPanel();
    if (!root) return { error: GNEED };
    // 標題是單一文字節點（網站程式碼：title:`公會倉庫（${已用} / ${格數} 格）`），只看元素自己的文字，不含子元素（例如收合按鈕）
    const heads = [...root.querySelectorAll('*')].filter((el) => visible(el) && /^公會倉庫（\d+ \/ \d+ 格）$/.test(pageLabel(el)));
    if (heads.length !== 1) {
      if ([...root.querySelectorAll('p')].some((p) => visible(p) && txt(p) === '還沒開通')) return { error: '公會倉庫還沒開通' };
      return { error: heads.length ? '畫面上有多個公會倉庫' : '讀不到「公會倉庫」（沒有加入公會，或公會頁還在讀取）' };
    }
    const cap = /^公會倉庫（(\d+) \/ (\d+) 格）$/.exec(pageLabel(heads[0]));
    let blk = heads[0].parentElement;
    while (blk && blk !== root && !(blk.querySelector('ul[aria-label="背包"]') && blk.querySelector('ul[aria-label="公會倉庫"]'))) blk = blk.parentElement;
    const uls = blk ? [...blk.querySelectorAll('ul[aria-label="背包"]')] : [];
    if (uls.length !== 1) return { error: '讀不到公會倉庫的「背包」清單' };
    const rows = [];
    for (const li of uls[0].children) {
      const cb = li.querySelector(':scope > input[type="checkbox"]');
      if (!cb) continue;                                         // 「（沒有）」
      const label = cb.getAttribute('aria-label') || '';
      if (!label.startsWith('選擇 ')) return { error: '公會倉庫的背包清單格式與預期不同' };
      const key = fiberKey(li, 0);
      if (key == null) return { error: '無法讀取背包物品的唯一編號' };
      const m = /×(\d+)$/.exec(txt(li.querySelector(':scope > span.flex-1')));
      if (!m) return { error: '讀不到背包物品的數量' };
      const qi = li.querySelector('input[aria-label="數量"]');
      const qty = Number(m[1]);
      rows.push({ key, name: label.slice(3), qty, checked: cb.checked, disabled: cb.disabled, title: cb.getAttribute('title') || '',
        picked: cb.checked ? (qi ? Number(qi.value) : qty) : 0, cb, qi });
    }
    const btns = [...blk.querySelectorAll('button')].filter((b) => visible(b) && txt(b) === '存入公會倉庫');
    if (btns.length !== 1) return { error: '找不到唯一的「存入公會倉庫」按鈕' };
    const fm = /存取一次收當地倉庫費 ([\d,]+) Zeny/.exec(txt(blk));
    // 公會倉庫（右邊）：取出用
    const stock = [];
    const sul = [...blk.querySelectorAll('ul[aria-label="公會倉庫"]')];
    if (sul.length === 1) {
      for (const li of sul[0].children) {
        const cb = li.querySelector(':scope > input[type="checkbox"]');
        if (!cb) continue;
        const label = cb.getAttribute('aria-label') || '';
        if (!label.startsWith('選擇 ')) return { error: '公會倉庫清單格式與預期不同' };
        const key = fiberKey(li, 0);
        if (key == null) return { error: '無法讀取公會倉庫物品的唯一編號' };
        const m = /×(\d+)$/.exec(txt(li.querySelector(':scope > span.flex-1')));
        if (!m) return { error: '讀不到公會倉庫物品的數量' };
        const qi = li.querySelector('input[aria-label="數量"]');
        const qty = Number(m[1]);
        stock.push({ key, name: label.slice(3), qty, checked: cb.checked, disabled: cb.disabled, title: cb.getAttribute('title') || '',
          picked: cb.checked ? (qi ? Number(qi.value) : qty) : 0, cb, qi });
      }
    }
    const info = [...blk.querySelectorAll('p')].map(txt).find((t) => /取出：|今天還能取出 \d+ 格/.test(t)) || '';
    const rm = /取出：(.+)$/.exec(info), lm = /今天還能取出 (\d+) 格/.exec(info);
    const take = [...blk.querySelectorAll('button')].filter((b) => visible(b) && txt(b) === '取出');
    return { rows, btn: btns[0], used: Number(cap[1]), capacity: Number(cap[2]), fee: fm ? Number(fm[1].replace(/,/g, '')) : 0,
      stock, takeBtn: take.length === 1 ? take[0] : null, reason: rm ? rm[1].slice(0, 120) : (lm ? '' : '讀不到能不能取出（畫面上沒有「今天還能取出 N 格」）'),
      left: lm ? Number(lm[1]) : 0, canAccess: !!fm };
  }

  if (op === 'guildNav') {
    if (layout === 'classic') {
      if (classicOnGuild()) return { ok: true, done: true };
      const b = [...classicMenu[0].querySelectorAll('button.xp-menu-item')].filter((x) => pageLabel(x) === '公會');
      if (b.length !== 1) return fail('找不到主選單的「公會」');
      b[0].click();
      return { ok: true, done: false, step: 'page' };
    }
    if (floatGuildPanel()) return { ok: true, done: true };
    const w = floatWin('社交');
    if (!w) {
      const hubs = [...dock[0].querySelectorAll('button.ui2-hub')].filter((b) => pageLabel(b) === '社交');
      if (hubs.length !== 1) return fail('找不到下方的「社交」按鈕');
      if (hubs[0].getAttribute('aria-pressed') !== 'true') hubs[0].click();
      return { ok: true, done: false, step: 'open' };
    }
    const tabs = [...w.querySelectorAll('[role="tablist"].ui2-tabs [role="tab"]')].filter((t) => t.closest('section.ui2-float') === w && txt(t) === '公會');
    if (tabs.length !== 1) return fail('「社交」視窗沒有「公會」分頁');
    if (tabs[0].getAttribute('aria-selected') !== 'true') tabs[0].click();
    return { ok: true, done: false, step: 'tab' };
  }
  if (op === 'guild') {
    const v = guildBlock();
    if (v.error) return fail(v.error);
    return { ok: true, layout, rows: strip(v.rows), fee: v.fee, sendDisabled: v.btn.disabled, max: 100, used: v.used, capacity: v.capacity };
  }
  if (op === 'guildToggle' || op === 'guildQty') {
    const v = guildBlock();
    if (v.error) return fail(v.error);
    const row = v.rows.filter((r) => r.key === String(a.key));
    if (row.length !== 1 || row[0].name !== String(a.name)) return fail(`公會倉庫的背包清單中找不到【${a.name}】`);
    const r = row[0];
    if (op === 'guildToggle') {
      if (!r.checked && r.disabled) return fail(r.title ? `【${r.name}】不能勾選：${r.title}` : `【${r.name}】目前不能勾選（一次最多 100 項？）`);
      r.cb.click();
      return { ok: true };
    }
    const q = Number(a.qty);
    if (!r.checked) return fail(`【${r.name}】還沒勾選`);
    if (!Number.isInteger(q) || q < 1 || q > r.qty) return fail('數量超出範圍');
    if (r.qty === 1) return q === 1 ? { ok: true } : fail('數量超出範圍');
    if (!r.qi) return fail(`讀不到【${r.name}】的數量欄`);
    if (Number(r.qi.value) !== q) setInput(r.qi, q);
    return { ok: true };
  }
  if (op === 'guildStock') {
    const v = guildBlock();
    if (v.error) return fail(v.error);
    return { ok: true, layout, rows: strip(v.stock), reason: v.reason, left: v.left, takeDisabled: !v.takeBtn || v.takeBtn.disabled, canAccess: v.canAccess };
  }
  if (op === 'guildTakeToggle' || op === 'guildTakeQty') {
    const v = guildBlock();
    if (v.error) return fail(v.error);
    if (v.reason) return fail('不能從公會倉庫取出：' + v.reason);
    const row = v.stock.filter((r) => r.key === String(a.key));
    if (row.length !== 1 || row[0].name !== String(a.name)) return fail(`公會倉庫中找不到【${a.name}】`);
    const r = row[0];
    if (op === 'guildTakeToggle') {
      if (!r.checked && r.disabled) return fail(r.title ? `【${r.name}】不能勾選：${r.title}` : `【${r.name}】目前不能勾選（今天還能取出 ${v.left} 格）`);
      r.cb.click();
      return { ok: true };
    }
    const q = Number(a.qty);
    if (!r.checked) return fail(`【${r.name}】還沒勾選`);
    if (!Number.isInteger(q) || q < 1 || q > r.qty) return fail('數量超出範圍');
    if (r.qty === 1) return q === 1 ? { ok: true } : fail('數量超出範圍');
    if (!r.qi) return fail(`讀不到【${r.name}】的數量欄`);
    if (Number(r.qi.value) !== q) setInput(r.qi, q);
    return { ok: true };
  }
  if (op === 'guildWithdraw') {
    const v = guildBlock();
    if (v.error) return fail(v.error);
    if (v.reason) return fail('不能從公會倉庫取出：' + v.reason);
    const want = (Array.isArray(a.items) ? a.items : []).map((x) => String(x.key) + ':' + Number(x.qty)).sort();
    const have = v.stock.filter((r) => r.checked).map((r) => r.key + ':' + r.picked).sort();
    if (want.length === 0 || want.length > v.left || JSON.stringify(want) !== JSON.stringify(have)) return fail('勾選的物品或數量與預期不同，已停止');
    if (!v.takeBtn || v.takeBtn.disabled) return fail('「取出」按鈕目前無法按下（要在有卡普拉的城鎮）');
    v.takeBtn.click();
    return { ok: true };
  }
  if (op === 'guildDeposit') {
    const v = guildBlock();
    if (v.error) return fail(v.error);
    const want = (Array.isArray(a.items) ? a.items : []).map((x) => String(x.key) + ':' + Number(x.qty)).sort();
    const have = v.rows.filter((r) => r.checked).map((r) => r.key + ':' + r.picked).sort();
    if (want.length === 0 || want.length > 100 || JSON.stringify(want) !== JSON.stringify(have)) return fail('勾選的物品或數量與預期不同，已停止');
    if (v.used >= v.capacity) return fail(`公會倉庫已滿（${v.used} / ${v.capacity} 格）`);
    if (v.btn.disabled) return fail('「存入公會倉庫」按鈕目前無法按下（要在有卡普拉的城鎮）');
    v.btn.click();
    return { ok: true };
  }

  if (op === 'weights') {
    const KEY = Symbol.for('mgb.mailWeights.v1');
    const st = window[KEY] || (window[KEY] = { state: 'idle' });
    if (st.state === 'ready') return { ok: true, state: 'ready', data: st.data };
    if (st.state === 'loading') return { ok: true, state: 'loading' };
    if (st.state === 'error') { st.state = 'idle'; return fail('無法讀取遊戲資料檔'); }
    const re = /^https:\/\/playpq\.com\/assets\/pack-[A-Za-z0-9_-]{4,40}\.js$/;
    const urls = new Set();
    for (const e of performance.getEntriesByType('resource')) if (re.test(e.name)) urls.add(e.name);
    for (const l of document.querySelectorAll('link[rel="modulepreload"]')) if (re.test(l.href)) urls.add(l.href);
    if (urls.size !== 1) return fail(urls.size === 0 ? '找不到遊戲資料檔' : '遊戲資料檔不只一個');
    st.state = 'loading';
    import([...urls][0]).then((mod) => {
      const p = Object.values(mod).find((v) => v && typeof v === 'object' && v.version === 1 && Array.isArray(v.items));
      if (!p) throw new Error('shape');
      // [名稱, 重量, 是否裝備, 分類, 裝備位置]；未鑑定的裝備另外列出未鑑定名稱
      // （v0.26.11 分類篩選：category＝equipment／card／consumable／material／etc／ammo；裝備的 slots[0]＝weapon／armor／shield／garment／shoes／accessory1／headTop…）
      const out = [];
      for (const i of p.items) {
        if (!i || typeof i.name !== 'string' || typeof i.weight !== 'number') continue;
        const eq = i.category === 'equipment';
        const cat = typeof i.category === 'string' ? i.category.slice(0, 20) : '';
        const slot = eq && Array.isArray(i.slots) && typeof i.slots[0] === 'string' ? i.slots[0].slice(0, 20) : '';
        out.push([i.name, i.weight, eq, cat, slot]);
        if (eq && typeof i.unidentifiedName === 'string' && i.unidentifiedName) out.push([i.unidentifiedName, i.weight, true, cat, slot]);
      }
      st.data = JSON.stringify({ version: 1, items: out });
      st.state = 'ready';
    }).catch(() => { st.state = 'error'; });
    return { ok: true, state: 'loading' };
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

  // ───────── 📮 自動寄信（和 Android 版、電腦版相同的流程與檢查） ─────────

  class Abort extends Error {}
  class Stop extends Error {}
  const nf = (n) => Number(n || 0).toLocaleString('en-US');

  /** 一個角色的倉庫／寄信頁面操作（craft_ops.js＋mail_ops.js；每次呼叫一個動作）。 */
  const page = {
    layout: null,
    call(fn, op, args) {
      const a = Object.assign({}, args || {});
      if (this.layout === 'classic' || this.layout === 'float') a.expectLayout = this.layout;
      let r;
      try { r = fn(op, a); } catch (e) { r = null; }
      return r && typeof r === 'object' ? r : null;
    },
    ok: (o) => !!(o && o.ok === true),
    err: (o) => o == null ? '頁面沒有回應或不在遊戲頁面' : String(o.error || '頁面回應格式不正確').slice(0, 160),
    act(fn, op, args) { const o = this.call(fn, op, args); return this.ok(o) ? { ok: true, done: !!o.done } : { ok: false, error: this.err(o) }; },
    status() {
      const o = this.call(CRAFT, 'status');
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      const w = +o.weight || 0, wm = +o.weightMax || 0;
      return { ok: true, page: o.page || '', pages: Array.isArray(o.pages) ? o.pages : [], idle: o.idle || '', layout: o.layout || 'classic', live: o.live || 'live',
        weight: w, weightMax: wm, weightPercent: wm > 0 ? w * 100 / wm : 0,
        isOn(p) { return this.page === p || this.pages.includes(p); } };
    },
    nav(p) { return this.act(CRAFT, 'nav', { page: p }); },
    storage() {
      const o = this.call(CRAFT, 'storage');
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      const rows = (a) => (Array.isArray(a) ? a : []).map((r) => ({ key: String(r.key || ''), name: String(r.name || ''), qty: +r.qty || 0, checked: !!r.checked,
        disabled: !!r.disabled, locked: !!r.locked, inputQty: typeof r.inputQty === 'number' ? r.inputQty : null }));
      return { ok: true, canUse: !!o.canUse, deposit: rows(o.deposit), withdraw: rows(o.withdraw), loading: !!o.loading, dialogOpen: !!o.dialogOpen,
        query: o.query || '', tabAll: !!o.tabAll, tab: o.tab || '' };
    },
    storageFilter(q) { return this.act(CRAFT, 'stFilter', { query: q }); },
    storageCheck(side, key, name) { return this.act(CRAFT, 'stCheck', { side, key, name }); },
    storageQty(side, key, name, qty) { return this.act(CRAFT, 'stQty', { side, key, name, qty }); },
    storageRun(side, keys) { return this.act(CRAFT, 'stRun', { side, keys }); },
    storagePick(side, key, name, qty) { return this.act(CRAFT, 'stPick', { side, key, name, qty }); },
    mailRows: (o) => (Array.isArray(o.rows) ? o.rows : []).map((r) => ({ key: String(r.key || ''), name: String(r.name || '').slice(0, 120), qty: +r.qty || 0,
      checked: !!r.checked, disabled: !!r.disabled, picked: +r.picked || 0 })),
    friends() {
      const o = this.call(MAILOPS, 'friends');
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      return { ok: true, open: !!o.open, list: (Array.isArray(o.friends) ? o.friends : []).slice(0, 200)
        .map((f) => ({ name: String(f.name || '').slice(0, 40), mutual: !!f.mutual })).filter((f) => f.name) };
    },
    friendsPanel(open) { return this.act(MAILOPS, 'friendsPanel', { open }); },
    mailNav() { return this.act(MAILOPS, 'mailNav'); },
    guildNav() { return this.act(MAILOPS, 'guildNav'); },
    mail() {
      const o = this.call(MAILOPS, 'mail');
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      const max = +o.max || 0;
      return { ok: true, to: String(o.to || '').slice(0, 60), rows: this.mailRows(o), fee: +o.fee || 0, sendDisabled: !!o.sendDisabled, maxItems: max >= 1 && max <= 20 ? max : 5 };
    },
    guild() {
      const o = this.call(MAILOPS, 'guild');
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      const max = +o.max || 0;
      return { ok: true, to: '', rows: this.mailRows(o), fee: +o.fee || 0, sendDisabled: !!o.sendDisabled, maxItems: max >= 1 && max <= 100 ? max : 100,
        used: +o.used || 0, capacity: +o.capacity || 0 };
    },
    guildStock() {
      const o = this.call(MAILOPS, 'guildStock');
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      const left = +o.left || 0;
      return { ok: true, rows: this.mailRows(o), reason: String(o.reason || '').slice(0, 120), left: left >= 0 && left <= 1000 ? left : 0,
        takeDisabled: !!o.takeDisabled, canAccess: !!o.canAccess };
    },
    mailTo(to) { return this.act(MAILOPS, 'mailTo', { to }); },
    mailToggle(key, name) { return this.act(MAILOPS, 'mailToggle', { key, name }); },
    mailQty(key, name, qty) { return this.act(MAILOPS, 'mailQty', { key, name, qty }); },
    guildToggle(key, name) { return this.act(MAILOPS, 'guildToggle', { key, name }); },
    guildQty(key, name, qty) { return this.act(MAILOPS, 'guildQty', { key, name, qty }); },
    guildDeposit(items) { return this.act(MAILOPS, 'guildDeposit', { items }); },
    guildTakeToggle(key, name) { return this.act(MAILOPS, 'guildTakeToggle', { key, name }); },
    guildTakeQty(key, name, qty) { return this.act(MAILOPS, 'guildTakeQty', { key, name, qty }); },
    guildWithdraw(items) { return this.act(MAILOPS, 'guildWithdraw', { items }); },
    mailSend(to, items, fee) {
      const o = this.call(MAILOPS, 'mailSend', { to, fee, items });
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      return { ok: true, asked: !!o.asked, accepted: !!o.accepted, message: String(o.message || '').slice(0, 160) };
    },
    weights() {
      const o = this.call(MAILOPS, 'weights');
      if (!this.ok(o)) return { w: null, error: this.err(o) };
      if (o.state !== 'ready') return { w: null, error: '' };
      const w = parseWeights(o.data);
      return { w, error: w ? '' : '遊戲資料格式不正確' };
    },
  };

  /** 物品重量（遊戲資料）：同名一般物品取最重的；裝備用名稱中最長的完整片段比對。 */
  function parseWeights(json) {
    let r;
    try { r = JSON.parse(json); } catch (e) { return null; }
    if (!r || r.version !== 1 || !Array.isArray(r.items)) return null;
    const plain = new Map(), equip = [];
    for (const e of r.items) {
      if (!Array.isArray(e)) return null;
      const name = e[0], w = e[1];
      if (typeof name !== 'string' || !name || name.length > 80 || /[\u0000-\u001f]/.test(name) || typeof w !== 'number' || w < 0 || w > 100000) return null;
      if (e[2] === true) equip.push([name, w]); else plain.set(name, Math.max(plain.get(name) || 0, w));
    }
    if (!plain.size && !equip.length) return null;
    equip.sort((a, b) => b[0].length - a[0].length);
    return {
      weightOf(display) {
        let n = String(display).trim();
        if (plain.has(n)) return plain.get(n);
        for (const sfx of ['（綁定）', '（損壞）', '（未鑑定）']) if (n.endsWith(sfx)) n = n.slice(0, -sfx.length);
        if (n.endsWith('製作）')) { const open = n.lastIndexOf('（'); if (open > 0) n = n.slice(0, open); }
        if (plain.has(n)) return plain.get(n);
        const padded = ' ' + n + ' ';
        let best = null, bestLen = 0;
        for (const [name, w] of equip) {
          if (name.length < bestLen) break;
          if (padded.includes(' ' + name + ' ')) { best = best == null ? w : Math.max(best, w); bestLen = name.length; }
        }
        return best;
      },
    };
  }

  function mailValidate(s) {
    const t = s.to.trim();
    if (s.mode === 'player') {
      if (!t) return '請輸入收件人（對方的角色名稱）';
      if (t.length > 40 || /[\u0000-\u001f]/.test(t)) return '收件人名稱不正確';
    }
    if (!s.items.length) return s.mode === 'guildWithdraw' ? '請在公會倉庫清單中勾選要取出的物品' : s.mode === 'guildDeposit' ? '請在倉庫清單中勾選要存入公會倉庫的物品' : '請在倉庫清單中勾選要寄的物品';
    if (s.items.some((i) => i.qty < 0 || i.qty > 1000000)) return '數量不正確';
    if (s.items.length > 200) return '一次最多選 200 格倉庫物品';
    if (new Set(s.items.map((i) => i.key)).size !== s.items.length) return '倉庫物品重複';
    if (s.items.some((i) => i.name.endsWith('（綁定）'))) return s.mode === 'guildDeposit' ? '綁定的物品不能放公會倉庫' : '綁定的物品不能寄';
    if (!(s.maxWeightPercent >= 10 && s.maxWeightPercent <= 99)) return '負重上限要在 10%～99% 之間';
    return null;
  }

  function makeMailEngine(log, progress) {
    const POLL = 400, GAP = 250, WAIT = 8000, RESULT = 20000, MAX_LETTERS = 5000, GUILD_ROWS = 20;
    let stop = false, layout = 'classic', s = null;
    const moved = new Map();
    const E = { running: false, letters: 0, units: 0, fees: 0 };
    const check = () => { if (stop) throw new Stop(); };
    const guildDep = () => s.mode === 'guildDeposit';
    const remaining = (p) => p.qty <= 0 ? Infinity : p.qty - (moved.get(p.key) || 0);
    const remainingOf = (key) => { const p = s.items.find((i) => i.key === key); return p ? remaining(p) : Infinity; };
    const join = (list, f) => list.map(f).join('、');

    function checkIdle(st) {
      if (['running', 'busy', 'mixed'].includes(st.idle)) throw new Abort('請先停止掛機（寄出與倉庫都要在有卡普拉服務的城鎮）');
      if (st.live === 'superseded') throw new Abort('這隻角色在別的視窗或裝置開啟了，已停止');
    }

    async function weights() {
      for (let i = 0; i < 75; i++) {
        const { w, error } = page.weights();
        if (w) return w;
        if (error) throw new Abort(error);
        await sleep(200);
      }
      throw new Abort('讀取遊戲資料逾時');
    }

    function plan(pending, st, w, rowLimit) {
      let room = st.weightMax * s.maxWeightPercent / 100 - st.weight;
      const out = [];
      const maxRows = rowLimit != null ? rowLimit : guildDep() ? GUILD_ROWS : 5;
      for (const row of pending) {
        if (out.length >= maxRows) break;
        const wt = w.weightOf(row.name);
        const avail = Math.min(row.qty, remainingOf(row.key));
        const take = wt != null && wt > 0 ? Math.floor(Math.min(avail, Math.floor(room / wt + 1e-9))) : room > 0 ? avail : 0;
        if (take < 1) continue;
        out.push({ row, take });
        room -= take * (wt || 0);
      }
      if (!out.length) throw new Abort(`負重 ${st.weightPercent.toFixed(1)}%：上限 ${s.maxWeightPercent}% 之內連一個【${pending[0].name}】都放不下，請先整理背包`);
      return out;
    }

    async function nav(p) {
      for (let i = 0; i < 6; i++) {
        const st = page.status();
        if (!st.ok) throw new Abort(st.error || '無法讀取遊戲狀態');
        if (st.isOn(p)) return;
        check();
        const r = page.nav(p);
        if (!r.ok) throw new Abort(r.error || '切換頁面失敗');
        await sleep(POLL);
      }
      throw new Abort('無法打開倉庫頁面');
    }
    async function waitStorage(what, ok, timeout = WAIT) {
      for (let waited = 0; ; waited += POLL) {
        const x = page.storage();
        if (!x.ok) throw new Abort(x.error || '無法讀取倉庫');
        if (ok(x)) return x;
        if (waited >= timeout) throw new Abort(`${what}逾時，已停止`);
        check(); await sleep(POLL);
      }
    }
    async function storagePage() {
      await nav('storage');
      let x = await waitStorage('讀取倉庫', (y) => !y.loading);
      if (x.dialogOpen) throw new Abort('倉庫的數量對話框還開著，請先關閉');
      if (x.query || !x.tabAll) {
        const r = page.storageFilter('');
        if (!r.ok) throw new Abort(r.error || '無法清除倉庫搜尋');
        x = await waitStorage('清除倉庫搜尋', (y) => !y.loading && !y.query && y.tabAll);
      }
      return x;
    }
    const sideRows = (x, side) => side === 'deposit' ? x.deposit : x.withdraw;
    const stored = (x, key) => x.withdraw.filter((r) => r.key === key).reduce((a, r) => a + r.qty, 0);

    async function pick(side, row, qty) {
      const verb = side === 'deposit' ? '存入' : '領取';
      if (layout === 'float') {
        for (let i = 0; i < 8; i++) {
          const x = page.storage();
          if (!x.ok) throw new Abort(x.error || '無法讀取倉庫');
          const cur = sideRows(x, side).find((r) => r.key === row.key);
          if (!cur) throw new Abort(`倉庫畫面中找不到【${row.name}】（畫面已重新整理？），已停止`);
          if (cur.checked && cur.inputQty === qty && !x.dialogOpen) return;
          check(); await sleep(GAP);
          const r = page.storagePick(side, row.key, row.name, qty);
          if (!r.ok) throw new Abort(`選取【${row.name}】失敗：${r.error}`);
          await sleep(POLL);
        }
        throw new Abort(`新版介面：無法把【${row.name}】的${verb}數量設定為 ${qty}，已停止`);
      }
      check();
      const c = page.storageCheck(side, row.key, row.name);
      if (!c.ok) throw new Abort(`勾選【${row.name}】失敗：${c.error}`);
      let s1;
      try { s1 = await waitStorage('勾選', (x) => sideRows(x, side).some((r) => r.key === row.key && r.checked)); }
      catch (e) { if (e instanceof Abort) throw new Abort(`找到【${row.name}】，但勾選沒有成功，已停止`); throw e; }
      const cr = sideRows(s1, side).find((r) => r.key === row.key);
      if (qty < cr.qty) {
        const q = page.storageQty(side, row.key, row.name, qty);
        if (!q.ok) throw new Abort(`設定【${row.name}】的${verb}數量失敗：${q.error}`);
        try { await waitStorage('設定數量', (x) => sideRows(x, side).some((r) => r.key === row.key && r.inputQty === qty)); }
        catch (e) { if (e instanceof Abort) throw new Abort(`找到【${row.name}】，但無法把${verb}數量設定為 ${qty}，已停止`); throw e; }
      }
    }

    async function withdraw(pl) {
      if (guildDep()) await storagePage();
      for (const p of pl) await pick('withdraw', p.row, p.take);
      check();
      const r = page.storageRun('withdraw', pl.map((p) => p.row.key));
      if (!r.ok) throw new Abort(`倉庫取出失敗：${r.error}`);
      let res;
      try { res = await waitStorage('等待取出結果', (x) => !x.loading && pl.every((p) => stored(x, p.row.key) <= p.row.qty - p.take), RESULT); }
      catch (e) { if (e instanceof Abort) throw new Abort('按下「取出」後倉庫數量沒有變化（可能是背包格數、負重或 Zeny 不夠付倉庫費），已停止'); throw e; }
      for (const p of pl) {
        const got = p.row.qty - stored(res, p.row.key);
        if (got !== p.take) throw new Abort(`倉庫的【${p.row.name}】減少 ${got}，與要領取的 ${p.take} 不同，已停止`);
      }
      log(`📦 從倉庫領出 ${join(pl, (p) => `${p.row.name} ×${p.take}`)}`);
    }

    const sink = () => guildDep() ? page.guild() : page.mail();
    const toggle = (key, name) => guildDep() ? page.guildToggle(key, name) : page.mailToggle(key, name);

    async function mailPanel() {
      for (let i = 0; i < 6; i++) {
        const n = guildDep() ? page.guildNav() : page.mailNav();
        if (!n.ok) throw new Abort(n.error || (guildDep() ? '無法打開「公會」' : '無法打開「寄出」'));
        if (n.done) break;
        check(); await sleep(POLL);
      }
      for (let waited = 0; ; waited += POLL) {
        const m = sink();
        if (m.ok) return m;
        if (waited >= WAIT) throw new Abort(guildDep() ? `讀不到「公會倉庫」：${m.error}` : `讀不到「好友寄送 → 寄出」：${m.error}`);
        check(); await sleep(POLL);
      }
    }
    async function waitMail(what, ok, timeout = WAIT) {
      for (let waited = 0; ; waited += POLL) {
        const m = sink();
        if (!m.ok) throw new Abort(m.error || (guildDep() ? '無法讀取「公會倉庫」' : '無法讀取「寄出」'));
        if (ok(m)) return m;
        if (waited >= timeout) throw new Abort(`${what}逾時，已停止`);
        check(); await sleep(POLL);
      }
    }
    async function clearMailPicks(m) {
      for (let i = 0; i < 20; i++) {
        const on = m.rows.find((r) => r.checked);
        if (!on) return;
        check();
        const r = toggle(on.key, on.name);
        if (!r.ok) throw new Abort(`取消勾選【${on.name}】失敗：${r.error}`);
        m = await waitMail('取消勾選', (x) => !x.rows.some((y) => y.key === on.key && y.checked));
      }
      throw new Abort('無法取消「寄出」清單的勾選');
    }

    async function newItems(pl, bagBefore) {
      const want = new Map();
      for (const p of pl) want.set(p.row.name, (want.get(p.row.name) || 0) + p.take);
      const diff = (m) => m.rows.map((r) => ({ key: r.key, name: r.name, qty: r.qty - (bagBefore.has(r.key) ? bagBefore.get(r.key).qty : 0) }))
        .filter((x) => x.qty > 0 && want.has(x.name));
      const sumName = (list, n) => list.filter((x) => x.name === n).reduce((a, x) => a + x.qty, 0);
      const complete = (m) => [...want].every(([n, q]) => sumName(diff(m), n) >= q);
      await mailPanel();
      let after;
      try { after = await waitMail('等待領出的物品出現在「寄出」清單', complete, RESULT); }
      catch (e) {
        if (!(e instanceof Abort)) throw e;
        const now2 = sink();
        const missing = [...want].filter(([n, q]) => !now2.ok || sumName(diff(now2), n) < q).map(([n]) => n);
        throw new Abort(`從倉庫領出的【${missing.join('、')}】沒有出現在可以${guildDep() ? '存入公會倉庫' : '寄'}的清單中（不能交易、已上鎖、綁定或保護設定中的物品不行），物品留在背包，已停止`);
      }
      const items = diff(after);
      for (const [n, q] of want) {
        const got = sumName(items, n);
        if (got !== q) throw new Abort(`背包的【${n}】增加 ${got}，與領出的 ${q} 不同，已停止`);
      }
      if (items.length > after.maxItems) throw new Abort(`這次有 ${items.length} 項，超過一次最多 ${after.maxItems} 項，已停止`);
      return items;
    }

    async function prepareLetter(to, items) {
      let m = await mailPanel();
      if (m.rows.some((r) => r.checked)) { await clearMailPicks(m); m = await mailPanel(); }
      if (!guildDep() && m.to !== to) {
        check();
        const r = page.mailTo(to);
        if (!r.ok) throw new Abort(`輸入收件人失敗：${r.error}`);
        m = await waitMail('輸入收件人', (x) => x.to === to);
      }
      for (const it of items) {
        let row = m.rows.find((r) => r.key === it.key);
        if (!row) throw new Abort(`「寄出」清單中找不到【${it.name}】，已停止`);
        if (!row.checked) {
          check(); await sleep(GAP);
          const r = toggle(it.key, it.name);
          if (!r.ok) throw new Abort(`勾選【${it.name}】失敗：${r.error}`);
          m = await waitMail(`勾選【${it.name}】`, (x) => x.rows.some((y) => y.key === it.key && y.checked));
          row = m.rows.find((y) => y.key === it.key);
        }
        if (row.picked !== it.qty) {
          check();
          const r = guildDep() ? page.guildQty(it.key, it.name, it.qty) : page.mailQty(it.key, it.name, it.qty);
          if (!r.ok) throw new Abort(`設定【${it.name}】的數量失敗：${r.error}`);
          m = await waitMail(`設定【${it.name}】的數量`, (x) => x.rows.some((y) => y.key === it.key && y.picked === it.qty));
        }
      }
      const picked = m.rows.filter((r) => r.checked).map((r) => r.key + ':' + r.picked).sort();
      const expected = items.map((i) => i.key + ':' + i.qty).sort();
      if (picked.join('|') !== expected.join('|')) throw new Abort(guildDep() ? '公會倉庫清單勾選的物品或數量與預期不同，已停止' : '「寄出」清單勾選的物品或數量與預期不同，已停止');
      if (guildDep()) {
        if (m.sendDisabled) throw new Abort('「存入公會倉庫」按鈕目前無法按下（要在有卡普拉的城鎮）');
        return m.fee;
      }
      if (m.to !== to) throw new Abort('收件人與設定不同，已停止');
      if (m.sendDisabled) throw new Abort('「寄出」按鈕目前無法按下');
      if (m.fee <= 0) throw new Abort('讀不到寄出費用');
      return m.fee;
    }

    const backToBefore = (m, items, bagBefore) => items.every((i) => m.rows.filter((x) => x.key === i.key).reduce((a, x) => a + x.qty, 0) <= (bagBefore.has(i.key) ? bagBefore.get(i.key).qty : 0));

    async function send(to, items, fee, bagBefore) {
      check(); await sleep(GAP);
      const r = page.mailSend(to, items.map((i) => ({ key: i.key, qty: i.qty })), fee);
      if (!r.ok) throw new Abort(`寄出失敗：${r.error}`);
      if (!r.asked) throw new Abort('按下「寄出」後沒有出現確認視窗，已停止（請確認遊戲畫面）');
      if (!r.accepted) throw new Abort(`確認視窗的內容與預期不同，已取消：${r.message}`);
      try { await waitMail('等待寄出結果', (m) => backToBefore(m, items, bagBefore), RESULT); }
      catch (e) { if (e instanceof Abort) throw new Abort(`按下「寄出」後物品還在背包（可能是對方不是互為好友、是同一個帳號的角色，或 Zeny 不夠 ${nf(fee)}），物品留在背包，已停止`); throw e; }
    }

    async function depositGuild(items, bagBefore) {
      check(); await sleep(GAP);
      const r = page.guildDeposit(items.map((i) => ({ key: i.key, qty: i.qty })));
      if (!r.ok) throw new Abort(`存入公會倉庫失敗：${r.error}`);
      try { await waitMail('等待存入結果', (m) => backToBefore(m, items, bagBefore), RESULT); }
      catch (e) { if (e instanceof Abort) throw new Abort('按下「存入公會倉庫」後物品還在背包（可能是公會倉庫已滿，或 Zeny 不夠付倉庫費），物品留在背包，已停止'); throw e; }
    }

    async function runCore(to) {
      let st = page.status();
      if (!st.ok) throw new Abort(st.error || '無法讀取遊戲狀態');
      layout = st.layout; page.layout = layout;
      checkIdle(st);
      if (guildDep()) {
        const g = await mailPanel();
        if (g.used >= g.capacity) throw new Abort(`公會倉庫已滿（${g.used} / ${g.capacity} 格），已停止`);
        log(`🏰 存入公會倉庫（目前 ${g.used} / ${g.capacity} 格）；每次領到負重 ${s.maxWeightPercent}% 為止`);
      }
      const w = await weights();
      if (!guildDep()) log(`📮 收件人「${to}」（要互為好友：不是的話遊戲會拒絕，第一封就會停止）；每次領到負重 ${s.maxWeightPercent}% 為止，一封最多 5 項`);
      for (let letter = 1; letter <= MAX_LETTERS; letter++) {
        check();
        const stg = await storagePage();
        if (!stg.canUse) throw new Abort('這裡不能使用倉庫（要在有卡普拉服務的城鎮）');
        if (stg.withdraw.some((r) => r.checked) || stg.deposit.some((r) => r.checked)) throw new Abort('倉庫中有已勾選的物品，請先按「全部取消」');
        const pending = [];
        for (const p of s.items) {
          const row = stg.withdraw.find((r) => r.key === p.key);
          if (!row || row.qty <= 0) continue;
          if (row.name !== p.name) throw new Abort(`倉庫的那一格現在是【${row.name}】，不是開始時選的【${p.name}】，已停止`);
          if (row.locked) throw new Abort(`倉庫中的【${row.name}】已上鎖，上鎖的物品不能${guildDep() ? '放公會倉庫' : '寄'}`);
          if (remaining(p) <= 0) continue;
          pending.push(row);
        }
        if (!pending.length) {
          log(guildDep() ? `🎉 全部存入公會倉庫：共 ${E.letters} 次、${nf(E.units)} 個（不含倉庫費）`
            : `🎉 全部寄完：共 ${E.letters} 封、${nf(E.units)} 個，寄出費用合計 ${nf(E.fees)} Zeny（不含從倉庫領出的倉庫費）`);
          return;
        }
        st = page.status();
        if (!st.ok) throw new Abort(st.error || '無法讀取遊戲狀態');
        checkIdle(st);
        const pl = plan(pending, st, w);
        progress(`第 ${letter} ${guildDep() ? '次' : '封'}：領出 ${join(pl, (p) => `${p.row.name} ×${p.take}`)}`);
        if (guildDep()) {
          const g = await mailPanel();
          if (g.used >= g.capacity) throw new Abort(`公會倉庫已滿（${g.used} / ${g.capacity} 格），已停止`);
        }
        let before = await mailPanel();
        await clearMailPicks(before);
        before = await mailPanel();
        const bagBefore = new Map(before.rows.map((r) => [r.key, r]));
        await withdraw(pl);
        const items = await newItems(pl, bagBefore);
        const fee = await prepareLetter(to, items);
        if (guildDep()) await depositGuild(items, bagBefore); else await send(to, items, fee, bagBefore);
        for (const p of pl) moved.set(p.row.key, (moved.get(p.row.key) || 0) + p.take);
        E.letters++;
        E.units += items.reduce((a, i) => a + i.qty, 0);
        if (!guildDep()) E.fees += fee;
        log(guildDep() ? `✅ 第 ${E.letters} 次存入公會倉庫：${join(items, (i) => `${i.name} ×${i.qty}`)}`
          : `✅ 第 ${E.letters} 封寄給「${to}」：${join(items, (i) => `${i.name} ×${i.qty}`)}（${nf(fee)} Zeny）`);
        progress(guildDep() ? `已存入 ${E.letters} 次` : `已寄 ${E.letters} 封`);
        await sleep(GAP);
      }
      throw new Abort(`已處理 ${MAX_LETTERS} 次，超過單次上限，已停止`);
    }

    // ── 從公會倉庫取出 → 存入自己的倉庫 ──
    async function guildStockPanel() {
      for (let i = 0; i < 6; i++) {
        const n = page.guildNav();
        if (!n.ok) throw new Abort(n.error || '無法打開「公會」');
        if (n.done) break;
        check(); await sleep(POLL);
      }
      for (let waited = 0; ; waited += POLL) {
        const g = page.guildStock();
        if (g.ok) return g;
        if (waited >= WAIT) throw new Abort(`讀不到「公會倉庫」：${g.error}`);
        check(); await sleep(POLL);
      }
    }
    async function waitGuild(what, ok, timeout = WAIT) {
      for (let waited = 0; ; waited += POLL) {
        const g = page.guildStock();
        if (!g.ok) throw new Abort(g.error || '無法讀取「公會倉庫」');
        if (ok(g)) return g;
        if (waited >= timeout) throw new Abort(`${what}逾時，已停止`);
        check(); await sleep(POLL);
      }
    }
    function checkTake(g) {
      if (!g.canAccess) throw new Abort('這裡只能查看公會倉庫（要在有卡普拉的城鎮才能取出）');
      if (g.reason) throw new Abort('不能從公會倉庫取出：' + g.reason);
    }
    const stock = (g, key) => g.rows.filter((r) => r.key === key).reduce((a, r) => a + r.qty, 0);

    async function takeFromGuild(pl) {
      let g = await guildStockPanel();
      checkTake(g);
      for (let i = 0; i < 40; i++) {
        const on = g.rows.find((r) => r.checked);
        if (!on) break;
        check();
        const r = page.guildTakeToggle(on.key, on.name);
        if (!r.ok) throw new Abort(`取消勾選【${on.name}】失敗：${r.error}`);
        g = await waitGuild('取消勾選', (x) => !x.rows.some((y) => y.key === on.key && y.checked));
      }
      if (g.rows.some((r) => r.checked)) throw new Abort('無法取消公會倉庫清單的勾選');
      for (const p of pl) {
        let row = g.rows.find((r) => r.key === p.row.key);
        if (!row || row.name !== p.row.name) throw new Abort(`公會倉庫清單中找不到【${p.row.name}】，已停止`);
        if (!row.checked) {
          check(); await sleep(GAP);
          const r = page.guildTakeToggle(p.row.key, p.row.name);
          if (!r.ok) throw new Abort(`勾選【${p.row.name}】失敗：${r.error}`);
          g = await waitGuild(`勾選【${p.row.name}】`, (x) => x.rows.some((y) => y.key === p.row.key && y.checked));
          row = g.rows.find((y) => y.key === p.row.key);
        }
        if (row.picked !== p.take) {
          check();
          const r = page.guildTakeQty(p.row.key, p.row.name, p.take);
          if (!r.ok) throw new Abort(`設定【${p.row.name}】的數量失敗：${r.error}`);
          g = await waitGuild(`設定【${p.row.name}】的數量`, (x) => x.rows.some((y) => y.key === p.row.key && y.picked === p.take));
        }
      }
      const picked = g.rows.filter((r) => r.checked).map((r) => r.key + ':' + r.picked).sort();
      const expected = pl.map((p) => p.row.key + ':' + p.take).sort();
      if (picked.join('|') !== expected.join('|')) throw new Abort('公會倉庫清單勾選的物品或數量與預期不同，已停止');
      checkTake(g);
      if (g.takeDisabled) throw new Abort('「取出」按鈕目前無法按下');
      check(); await sleep(GAP);
      const res = page.guildWithdraw(pl.map((p) => ({ key: p.row.key, qty: p.take })));
      if (!res.ok) throw new Abort(`從公會倉庫取出失敗：${res.error}`);
      let after;
      try { after = await waitGuild('等待取出結果', (x) => pl.every((p) => stock(x, p.row.key) <= p.row.qty - p.take), RESULT); }
      catch (e) { if (e instanceof Abort) throw new Abort('按下「取出」後公會倉庫數量沒有變化（可能是背包格數、負重、Zeny 不夠付倉庫費，或今天的取出額度用完），已停止'); throw e; }
      for (const p of pl) {
        const got = p.row.qty - stock(after, p.row.key);
        if (got !== p.take) throw new Abort(`公會倉庫的【${p.row.name}】減少 ${got}，與要取出的 ${p.take} 不同，已停止`);
      }
      log(`🏰 從公會倉庫取出 ${join(pl, (p) => `${p.row.name} ×${p.take}`)}`);
    }

    async function depositDelta(pl, bagBefore) {
      const want = new Map();
      for (const p of pl) want.set(p.row.name, (want.get(p.row.name) || 0) + p.take);
      const diff = (x) => x.deposit.map((r) => ({ row: r, qty: r.qty - (bagBefore.get(r.key) || 0) })).filter((y) => y.qty > 0 && want.has(y.row.name));
      const sumName = (list, n) => list.filter((y) => y.row.name === n).reduce((a, y) => a + y.qty, 0);
      await storagePage();
      let now2;
      try { now2 = await waitStorage('等待取出的物品出現在背包', (x) => !x.loading && [...want].every(([n, q]) => sumName(diff(x), n) >= q), RESULT); }
      catch (e) { if (e instanceof Abort) throw new Abort('從公會倉庫取出的物品沒有出現在倉庫頁的背包清單中，物品留在背包，已停止'); throw e; }
      const items = diff(now2);
      for (const [n, q] of want) {
        const got = sumName(items, n);
        if (got !== q) throw new Abort(`背包的【${n}】增加 ${got}，與取出的 ${q} 不同，已停止`);
      }
      if (items.some((y) => y.row.locked)) throw new Abort('取出的物品在背包中是上鎖的，不能存入倉庫，物品留在背包，已停止');
      for (const y of items) await pick('deposit', y.row, y.qty);
      check();
      const r = page.storageRun('deposit', items.map((y) => y.row.key));
      if (!r.ok) throw new Abort(`存入倉庫失敗：${r.error}`);
      try { await waitStorage('等待存入結果', (x) => !x.loading && items.every((y) => x.deposit.filter((z) => z.key === y.row.key).reduce((a, z) => a + z.qty, 0) <= (bagBefore.get(y.row.key) || 0)), RESULT); }
      catch (e) { if (e instanceof Abort) throw new Abort('按下「存入」後物品還在背包（可能是倉庫已滿或 Zeny 不夠付倉庫費），物品留在背包，已停止'); throw e; }
      log(`📦 存入倉庫 ${join(items, (y) => `${y.row.name} ×${y.qty}`)}`);
    }

    async function runFromGuild() {
      let st = page.status();
      if (!st.ok) throw new Abort(st.error || '無法讀取遊戲狀態');
      layout = st.layout; page.layout = layout;
      checkIdle(st);
      const w = await weights();
      const g0 = await guildStockPanel();
      checkTake(g0);
      log(`🏰 從公會倉庫取出 → 存入自己的倉庫（今天還能取出 ${g0.left} 格）；每次取到負重 ${s.maxWeightPercent}% 為止`);
      for (let trip = 1; trip <= MAX_LETTERS; trip++) {
        check();
        const g = await guildStockPanel();
        checkTake(g);
        const pending = [];
        for (const p of s.items) {
          const row = g.rows.find((r) => r.key === p.key);
          if (!row || row.qty <= 0) continue;
          if (row.name !== p.name) throw new Abort(`公會倉庫的那一格現在是【${row.name}】，不是開始時選的【${p.name}】，已停止`);
          if (remaining(p) <= 0) continue;
          pending.push({ key: row.key, name: row.name, qty: row.qty });
        }
        if (!pending.length) { log(`🎉 全部從公會倉庫取出並存入倉庫：共 ${E.letters} 次、${nf(E.units)} 個（不含倉庫費）`); return; }
        if (g.left <= 0) throw new Abort('今天能從公會倉庫取出的格數已經用完，已停止');
        st = page.status();
        if (!st.ok) throw new Abort(st.error || '無法讀取遊戲狀態');
        checkIdle(st);
        const pl = plan(pending, st, w, Math.min(g.left, GUILD_ROWS));
        progress(`第 ${trip} 次：從公會倉庫取出 ${join(pl, (p) => `${p.row.name} ×${p.take}`)}`);
        const before = await storagePage();
        if (!before.canUse) throw new Abort('這裡不能使用倉庫（要在有卡普拉服務的城鎮）');
        if (before.withdraw.some((r) => r.checked) || before.deposit.some((r) => r.checked)) throw new Abort('倉庫中有已勾選的物品，請先按「全部取消」');
        const bagBefore = new Map();
        for (const r of before.deposit) bagBefore.set(r.key, (bagBefore.get(r.key) || 0) + r.qty);
        await takeFromGuild(pl);
        await depositDelta(pl, bagBefore);
        for (const p of pl) moved.set(p.row.key, (moved.get(p.row.key) || 0) + p.take);
        E.letters++;
        E.units += pl.reduce((a, p) => a + p.take, 0);
        log(`✅ 第 ${E.letters} 次：從公會倉庫取出並存入倉庫 ${join(pl, (p) => `${p.row.name} ×${p.take}`)}`);
        progress(`已轉 ${E.letters} 次`);
        await sleep(GAP);
      }
      throw new Abort(`已處理 ${MAX_LETTERS} 次，超過單次上限，已停止`);
    }

    // ── 給選單用：讀倉庫／公會倉庫／好友（唯讀） ──
    async function readStorage() {
      const st = page.status();
      if (!st.ok) throw new Abort(st.error || '無法讀取遊戲狀態');
      layout = st.layout;
      return (await storagePage()).withdraw.filter((r) => r.qty > 0);
    }
    async function readGuildStock() {
      const st = page.status();
      if (!st.ok) throw new Abort(st.error || '無法讀取遊戲狀態');
      layout = st.layout;
      return guildStockPanel();
    }
    async function readFriends() {
      const f = page.friends();
      if (!f.ok) throw new Abort(f.error || '讀不到好友名單');
      let opened = false;
      if (!f.open) {
        const r = page.friendsPanel(true);
        if (!r.ok) throw new Abort('無法打開「好友與封鎖」：' + r.error);
        opened = true;
      }
      try {
        let last = null;
        for (let i = 0; i < WAIT / POLL; i++) {
          await sleep(POLL);
          const x = page.friends();
          if (!x.ok) throw new Abort(x.error || '讀不到好友名單');
          if (!x.open) continue;
          const sig = JSON.stringify(x.list);
          if (last != null && last === sig && (x.list.length > 0 || i >= 4)) return x.list;
          last = sig;
        }
        if (last == null) throw new Abort('「好友與封鎖」沒有打開');
        return JSON.parse(last);
      } finally {
        if (opened) page.friendsPanel(false);
      }
    }

    async function run(settings) {
      if (E.running) return false;
      stop = false; s = settings; E.running = true; E.letters = 0; E.units = 0; E.fees = 0; moved.clear();
      page.layout = null;
      try {
        const bad = mailValidate(s);
        if (bad) throw new Abort(bad);
        if (s.mode === 'guildWithdraw') await runFromGuild(); else await runCore(s.to.trim());
        progress('完成');
        return true;
      } catch (e) {
        if (e instanceof Stop) {
          log(s.mode === 'guildWithdraw' ? '⏹ 已停止（已從公會倉庫取出但還沒存入倉庫的物品留在背包）'
            : s.mode === 'guildDeposit' ? '⏹ 已停止（已領出但還沒存入公會倉庫的物品留在背包）' : '⏹ 已停止（已領出但還沒寄的物品留在背包）');
          progress('已停止');
        } else {
          const msg = e instanceof Abort ? e.message : '發生錯誤，已停止：' + (e && e.message || e);
          log('⛔ ' + msg); progress('已停止：' + msg);
        }
        return false;
      } finally {
        page.layout = null;
        E.running = false;
      }
    }

    return Object.assign(E, { run, requestStop() { stop = true; }, readStorage, readGuildStock, readFriends });
  }

  // ── 保持螢幕亮著（執行自動功能時） ──
  let wakeLock = null, wakeWanted = false;
  async function keepAwake(on) {
    wakeWanted = on;
    try {
      if (on && !wakeLock && 'wakeLock' in navigator) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); }
      if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
    } catch (e) { /* 不支援或被拒絕：不影響功能 */ }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && wakeWanted) keepAwake(true); });

  // ── 寄信面板的狀態 ──
  const mail = {
    mode: 'player', to: store.get('mailTo', ''), weight: 99,
    items: [], listMode: null, chosen: new Map(), query: '', note: '先按「📋 讀取清單」（會切換到倉庫／公會頁面）。數量留空＝全部。',
    friends: null, log: [], progress: '', engine: null,
  };
  function mailLog(line) {
    const t = new Date();
    mail.log.unshift(`[${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}:${String(t.getSeconds()).padStart(2, '0')}] ${line}`);
    if (mail.log.length > 80) mail.log.length = 80;
    ui.render();
  }
  mail.engine = makeMailEngine(mailLog, (p) => { mail.progress = p; ui.render(); });

  async function mailRead() {
    if (busy || mail.engine.running) return;
    if (st.screen !== 'game') { mail.note = '請先進入角色'; ui.render(); return; }
    busy = '讀取倉庫清單'; mail.note = '讀取中…'; ui.render();
    const m = mail.mode;
    try {
      if (m === 'guildWithdraw') {
        const g = await mail.engine.readGuildStock();
        mail.items = g.rows.filter((r) => r.qty > 0).map((r) => ({ key: r.key, name: r.name, qty: r.qty }));
        mail.note = `公會倉庫 ${mail.items.length} 格；今天還能取出 ${g.left} 格` + (!g.canAccess ? '\n⚠ 這裡只能查看（要在有卡普拉的城鎮才能取出）' : '') + (g.reason ? '\n⚠ ' + g.reason : '');
      } else {
        const rows = await mail.engine.readStorage();
        mail.items = rows.filter((r) => !r.locked).map((r) => ({ key: r.key, name: r.name, qty: r.qty }));
        const locked = rows.filter((r) => r.locked).length;
        mail.note = `倉庫 ${mail.items.length} 格` + (locked ? `（另有 ${locked} 格上鎖，不能${m === 'player' ? '寄' : '存入公會倉庫'}）` : '');
      }
      if (mail.listMode !== m) mail.chosen.clear();
      mail.listMode = m;
      const keys = new Set(mail.items.map((i) => i.key));
      for (const k of [...mail.chosen.keys()]) if (!keys.has(k)) mail.chosen.delete(k);
    } catch (e) {
      mail.note = '⚠ ' + (e.message || e);
    } finally {
      busy = ''; ui.render();
    }
  }

  async function mailFriends() {
    if (busy || mail.engine.running) return;
    busy = '讀取好友名單'; mail.friends = null; mail.note = '讀取好友名單中…'; ui.render();
    try {
      const list = await mail.engine.readFriends();
      const mutual = list.filter((f) => f.mutual);
      mail.friends = mutual;
      mail.note = mutual.length ? '點一位互為好友的玩家當收件人' : list.length ? '沒有互為好友的玩家（只能寄給互為好友的人）' : '好友名單是空的';
    } catch (e) {
      mail.note = '⚠ ' + (e.message || e);
    } finally {
      busy = ''; ui.render();
    }
  }

  function mailStart() {
    if (mail.engine.running || busy) return;
    if (mail.listMode !== mail.mode || !mail.items.length) { mail.note = '請先按「📋 讀取清單」'; ui.render(); return; }
    const settings = { mode: mail.mode, to: mail.to.trim(), maxWeightPercent: mail.weight,
      items: mail.items.filter((i) => mail.chosen.has(i.key)).map((i) => ({ key: i.key, name: i.name, qty: mail.chosen.get(i.key) || 0 })) };
    const bad = mailValidate(settings);
    if (bad) { mail.note = '⚠ ' + bad; ui.render(); return; }
    const title = mail.mode === 'player' ? `寄給「${settings.to}」` : mail.mode === 'guildDeposit' ? '存入公會倉庫' : '從公會倉庫取出存入倉庫';
    const summary = settings.items.map((i) => `${i.name} ${i.qty > 0 ? '×' + i.qty : '全部'}`).join('、');
    if (!confirm(`開始：${title}？\n\n${summary}\n\n每次領到負重 ${settings.maxWeightPercent}%。${mail.mode === 'player' ? '寄出費用與倉庫費' : '倉庫費'}會從角色的 Zeny 扣除。\n執行中請停在這個分頁、不要鎖定螢幕。`)) return;
    if (mail.mode === 'player') store.set('mailTo', settings.to);
    busy = '自動寄信';
    keepAwake(true);
    mail.progress = '開始';
    mail.engine.run(settings).finally(() => { busy = ''; keepAwake(false); ui.render(); });
    ui.render();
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
      if (root.activeElement && root.activeElement.tagName === 'INPUT' && root.activeElement.type !== 'checkbox') return;   // 打字中不重畫
      // 狀態列每次更新；整個面板只在內容改變時重畫（避免打斷點擊）
      const key = JSON.stringify([tab, busy, mail.mode, mail.note, mail.progress, mail.log.length, mail.log[0], mail.items.length, mail.listMode, mail.engine.running, mail.friends && mail.friends.length, drops.loading, drops.error, drops.text, !!dropDb, cfg, st.screen, st.name, st.select, st.message, !!st.switching, logLines.length, logLines[0], diag && diag.length, Math.ceil(st.reenterAt / 1000), idleState()]);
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
        btn('🗺 掉落', () => { tab = 'drops'; render(); if (!drops.text && !drops.loading) dropsShow(null); }, { class: tab === 'drops' ? 'on' : '' }),
        btn('🏪 倉庫', () => { tab = 'store'; render(); }, { class: tab === 'store' ? 'on' : '' }),
        btn('🔍 檢測', () => { tab = 'diag'; diag = diagnose(); render(); }, { class: tab === 'diag' ? 'on' : '' })));

      if (tab === 'store') {
        const running = mail.engine.running;
        body.append(el('div', { class: 'row' },
          btn('📮 自動寄信', () => {}, { class: 'on' }),
          btn('🔨 自動精煉', () => {}, { disabled: true }),
          btn('🏹 自動製作', () => {}, { disabled: true })));
        body.append(el('div', { class: 'note', textContent: '自動精煉、自動製作會在之後的版本加入。' }));
        body.append(el('div', { class: 'sec', textContent: '📮 自動寄信' + (running ? '（執行中）' : '') }));
        if (mail.progress) body.append(el('div', { class: 'status', textContent: (running ? '▶ ' : '■ ') + mail.progress }));
        const modes = [['player', '寄給玩家'], ['guildDeposit', '存入公會倉庫'], ['guildWithdraw', '公會倉庫取出']];
        body.append(el('div', { class: 'row' }, ...modes.map(([k, t]) => btn(t, () => {
          if (running) return;
          mail.mode = k;
          if (mail.listMode && mail.listMode !== k) { mail.items = []; mail.chosen.clear(); mail.listMode = null; mail.note = '模式改變了，請重新按「📋 讀取清單」。'; }
          lastHtmlKey = ''; render();
        }, { class: mail.mode === k ? 'on' : '', disabled: running }))));
        const inputCss = 'width:100%;font-size:16px;padding:8px;border:1px solid #c9d2ea;border-radius:8px;margin:4px 0';
        if (mail.mode === 'player') {
          body.append(el('div', { class: 'row' },
            el('input', { type: 'text', placeholder: '收件人（對方的角色名稱）', value: mail.to, disabled: running, style: inputCss + ';flex:2', on: { input: (e) => { mail.to = e.target.value; } } }),
            btn('👥 好友', mailFriends, { disabled: running || !!busy })));
          if (mail.friends && mail.friends.length) {
            body.append(el('div', { class: 'row' }, ...mail.friends.slice(0, 30).map((f) => btn(f.name, () => { mail.to = f.name; mail.friends = null; lastHtmlKey = ''; render(); }, { style: 'flex:1 1 30%' }))));
          }
        }
        body.append(el('div', { class: 'row', style: 'align-items:center' }, el('span', { textContent: '每次領到負重', style: 'font-size:14px' }),
          el('input', { type: 'number', inputMode: 'numeric', value: String(mail.weight), disabled: running, style: 'width:70px;font-size:16px;padding:6px;border:1px solid #c9d2ea;border-radius:8px',
            on: { input: (e) => { mail.weight = parseInt(e.target.value, 10) || 0; } } }),
          el('span', { textContent: '%（10～99）', style: 'font-size:14px' })));
        body.append(el('div', { class: 'row' },
          btn('📋 讀取清單', mailRead, { disabled: running || !!busy }),
          btn('全選', () => { for (const i of mail.items) if (!mail.chosen.has(i.key)) mail.chosen.set(i.key, 0); lastHtmlKey = ''; render(); }, { disabled: running }),
          btn('全不選', () => { mail.chosen.clear(); lastHtmlKey = ''; render(); }, { disabled: running })));
        body.append(el('div', { class: 'note', textContent: mail.note }));
        if (mail.items.length) {
          const list = el('div');
          const fill = () => {
            const q = norm(mail.query);
            const shown = mail.items.filter((i) => !q || i.name.includes(q)).slice(0, 300);
            list.replaceChildren(...shown.map((i) => {
              const on = mail.chosen.has(i.key);
              const qty = el('input', { type: 'number', inputMode: 'numeric', placeholder: '全部', value: on && mail.chosen.get(i.key) ? String(mail.chosen.get(i.key)) : '', disabled: running,
                style: 'width:76px;font-size:16px;padding:6px;border:1px solid #c9d2ea;border-radius:8px',
                on: { input: (e) => { const v = parseInt(e.target.value, 10); if (e.target.value && !mail.chosen.has(i.key)) { mail.chosen.set(i.key, 0); cb.checked = true; } if (mail.chosen.has(i.key)) mail.chosen.set(i.key, v > 0 ? v : 0); } } });
              const cb = el('input', { type: 'checkbox', checked: on, disabled: running, style: 'width:22px;height:22px;flex:none',
                on: { change: (e) => { if (e.target.checked) mail.chosen.set(i.key, parseInt(qty.value, 10) > 0 ? parseInt(qty.value, 10) : 0); else mail.chosen.delete(i.key); } } });
              return el('label', { style: 'display:flex;align-items:center;gap:8px;padding:4px 0;border-bottom:1px solid #eee;font-size:14px' },
                cb, el('span', { textContent: `${i.name} ×${nf(i.qty)}`, style: 'flex:1;min-width:0;word-break:break-all' }), qty);
            }));
          };
          body.append(el('input', { type: 'search', placeholder: '搜尋物品名稱', value: mail.query, style: inputCss, on: { input: (e) => { mail.query = e.target.value; fill(); } } }), list);
          fill();
        }
        body.append(el('div', { class: 'row' },
          btn('▶ 開始', mailStart, { disabled: running || !!busy }),
          btn('■ 停止', () => { if (running) { mail.engine.requestStop(); mailLog('■ 按了停止，做完目前這一步就停'); } }, { disabled: !running })));
        body.append(el('div', { class: 'note', textContent: '要先停止掛機、在有卡普拉服務的城鎮。執行中請停在這個分頁、不要鎖定螢幕（會自動保持螢幕亮著）。' }));
        body.append(el('div', { class: 'log', textContent: mail.log.join('\n') || '（沒有紀錄）' }));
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
        body.append(el('div', { class: 'soon', textContent: '🔨 自動精煉、🏹 自動製作（之後放在「🏪 倉庫」）' }));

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
