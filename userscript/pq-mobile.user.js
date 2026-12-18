// ==UserScript==
// @name         P文字冒險Q 行動版輔助（iPhone Safari）
// @namespace    https://github.com/zscdxa/PQBrowser-Android-Release
// @version      0.1.2
// @description  P文字冒險Q 的 iPhone Safari 輔助面板：A／B 組 A1～A6 快速換角色、固定角色自動選角、掉回選角畫面自動重新進入、開始／停止掛機、環境檢測。只在 playpq.com 執行，不碰帳號密碼、不連其他網站。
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

  const VERSION = '0.1.2';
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

  // ───────── 介面：懸浮按鈕＋面板（Shadow DOM，遊戲更新畫面不會洗掉） ─────────

  const ui = (() => {
    let host = null, root = null, bubble = null, panel = null, open = false, diag = null, tab = 'main';
    const CSS = `
      :host { all: initial; }
      * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; font-family: -apple-system, "PingFang TC", "Noto Sans TC", sans-serif; }
      .bubble { position: fixed; width: 52px; height: 52px; border-radius: 26px; background: rgba(30,60,160,.72); color: #fff; font-size: 26px;
        display: flex; align-items: center; justify-content: center; box-shadow: 0 2px 10px rgba(0,0,0,.35); touch-action: none; user-select: none; -webkit-user-select: none; z-index: 4; }
      .bubble.alert { background: rgba(200,60,40,.85); }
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
      render();
    }

    // 遊戲換畫面時如果把面板移除，馬上掛回去
    new MutationObserver(() => { if (host && !host.isConnected) { host = null; mount(); } })
      .observe(document.documentElement, { childList: true });

    function placeBubble() {
      const p = cfg.bubble || { x: innerWidth - 66, y: Math.round(innerHeight * 0.55) };
      const x = Math.min(Math.max(4, p.x), innerWidth - 56), y = Math.min(Math.max(4, p.y), innerHeight - 56);
      bubble.style.left = x + 'px';
      bubble.style.top = y + 'px';
    }
    addEventListener('resize', () => { if (bubble) placeBubble(); });

    function dragBubble() {
      let sx = 0, sy = 0, ox = 0, oy = 0, moved = false, id = null, dragEnd = 0;
      bubble.addEventListener('pointerdown', (e) => {
        id = e.pointerId; moved = false; sx = e.clientX; sy = e.clientY;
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
        if (moved) { cfg.bubble = { x: parseFloat(bubble.style.left), y: parseFloat(bubble.style.top) }; save(); dragEnd = Date.now(); }
      };
      bubble.addEventListener('pointerup', end);
      bubble.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (Date.now() - dragEnd > 400) toggle(); });
      bubble.addEventListener('pointercancel', (e) => { if (e.pointerId === id) id = null; });
    }

    let openedAt = 0;
    function toggle() { open = !open; if (open) openedAt = Date.now(); panel.style.display = open ? 'block' : 'none'; render(); }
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
      // 狀態列每次更新；整個面板只在內容改變時重畫（避免打斷點擊）
      const key = JSON.stringify([tab, cfg, st.screen, st.name, st.select, st.message, !!st.switching, logLines.length, logLines[0], diag && diag.length, Math.ceil(st.reenterAt / 1000), idleState()]);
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
        btn('🔍 檢測', () => { tab = 'diag'; diag = diagnose(); render(); }, { class: tab === 'diag' ? 'on' : '' })));

      if (tab === 'diag') {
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
        body.append(el('div', { class: 'soon', textContent: '📡 MVP 雷達、🗺 地圖掉落、📮 自動寄信、🔨 自動精煉、🏹 自動製作' }));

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
