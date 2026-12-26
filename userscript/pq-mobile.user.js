// ==UserScript==
// @name         P文字冒險Q 行動版輔助（iPhone Safari）
// @namespace    https://github.com/zscdxa/PQBrowser-Android-Release
// @version      0.11.0
// @description  P文字冒險Q 的 iPhone Safari 輔助面板：6 格角色快速換角色（換帳號請切換 Safari 設定檔）、固定角色自動選角、掉回選角畫面自動重新進入、開始／停止掛機、存取錢（可自動）、統計歸零、地圖掉落、自動寄信、背包長按選單與 → 全角色、配置檔 → 全角色／改名／排序、掛機設定各區塊套用到全部角色、戰鬥訊息自動跟回最新、技能三欄加點（自動補前置、二轉試算）、寵物飼料補給、隨地圖自動設定、怪物批次、屬性與技能長按連點、背景圖片、環境檢測；內建 めいこ「P文字冒險Q 互動優化」（MIT）。只在 playpq.com 執行，不碰帳號密碼、不連其他網站。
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
 *  - 只在 https://playpq.com 的最上層頁面執行；不讀 Cookie、不碰登入表單與帳號密碼
 *  - v0.9.0 起用遊戲 API（同源、只允許固定的讀取路徑與指令、同一頁兩次請求至少隔 0.7 秒；和電腦版、Android 同一份 game_api.js）：
 *    存取錢、開始／停止掛機、道具設定、配置檔、隨地圖自動設定。不連其他網站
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

  const VERSION = '0.9.3';
  // v0.9.3 使用者要求：取消 A／B 組（換帳號用 Safari 設定檔，每個設定檔的腳本資料本來就分開），只留 6 格角色；內部仍用 A1～A6 保留原本的固定角色
  const PER_GROUP = 6;
  const slotLabel = (s) => '角色 ' + String(s).slice(1);
  const REENTER_DELAY_MS = 5_000;   // v0.9.3 和電腦版一樣：掉回選角畫面 5 秒後自動進入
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

  // ───────── v0.9.2 多分頁（電腦的 Firefox／Chrome 開好幾個遊戲分頁）─────────
  // 每個分頁各自記住自己的格子（sessionStorage）；每 5 秒在 localStorage 留一筆「這個分頁還開著、用哪個格子」。
  // 同一個格子不會有兩個分頁同時自動選角（同一個角色兩邊登入會互相踢掉、一直重複登入）：先用的分頁優先。
  const TAB_KEY = 'pqm.tab.';
  const TAB_LIVE_MS = 15000;
  function liveTabs() {
    const out = [];
    const t = Date.now();
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith(TAB_KEY)) continue;
        let v = null;
        try { v = JSON.parse(localStorage.getItem(k)); } catch (e) { /* ignore */ }
        if (!v || typeof v.at !== 'number' || t - v.at > TAB_LIVE_MS) { if (!v || t - (v.at || 0) > 600000) localStorage.removeItem(k); continue; }
        out.push({ id: k.slice(TAB_KEY.length), slot: v.slot, since: v.since || 0 });
      }
    } catch (e) { /* 私密瀏覽：當作只有這個分頁 */ }
    return out;
  }
  let tabId = session.get('tabId');
  const navType = (() => { try { return performance.getEntriesByType('navigation')[0].type; } catch (e) { return ''; } })();
  // 「複製分頁」會把 sessionStorage 一起複製：不是重新整理、而且同一個 ID 還有分頁開著 → 這是複製出來的，換一個新的
  if (tabId && navType !== 'reload' && liveTabs().some((x) => x.id === tabId)) { tabId = null; session.set('slot', null); }
  if (!tabId) { tabId = Math.random().toString(36).slice(2, 10) + Date.now().toString(36); session.set('tabId', tabId); }
  let slotSince = session.get('slotSince') || Date.now();
  const firstSlot = (() => {
    const mine = /^A[1-6]$/.test(session.get('slot') || '') ? session.get('slot') : null;
    if (mine) return mine;
    const others = liveTabs().filter((x) => x.id !== tabId);
    let last = store.get('slot', 'A1');
    if (!/^A[1-6]$/.test(last)) last = 'A1';   // v0.9.3 舊的 B 組格子改回角色 1
    if (!others.some((x) => x.slot === last)) return last;
    // 上次的格子別的分頁在用：挑下一個有固定角色、沒有分頁在用的格子（依序開 6 個分頁會自動分到角色 1～6）
    const b = store.get('bindings', {});
    const all = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'];
    return all.find((x) => b[x] && !others.some((o) => o.slot === x)) || last;
  })();
  session.set('slot', firstSlot);
  session.set('slotSince', slotSince);

  const cfg = {
    group: 'A',
    slot: firstSlot,
    bindings: store.get('bindings', {}),        // { A1: { id, name } }
    autoSelect: store.get('autoSelect', true),
    autoReenter: store.get('autoReenter', true),
    bubble: store.get('bubble', null),           // { x, y }
  };
  const save = () => {
    for (const k of Object.keys(cfg)) store.set(k, cfg[k]);   // slot 也存一份：下次新開的分頁從這格開始
    if (session.get('slot') !== cfg.slot) { slotSince = Date.now(); session.set('slotSince', slotSince); }
    session.set('slot', cfg.slot);
    beat();
  };
  function beat() { try { localStorage.setItem(TAB_KEY + tabId, JSON.stringify({ slot: cfg.slot, since: slotSince, at: Date.now() })); } catch (e) { /* ignore */ } }
  /** 另一個還開著、比這個分頁先用這個格子的分頁（沒有＝null）。 */
  function slotOwner(slot) {
    return liveTabs().find((x) => x.id !== tabId && x.slot === slot && (x.since < slotSince || (x.since === slotSince && x.id < tabId))) || null;
  }
  beat();
  setInterval(beat, 5000);
  window.addEventListener('pagehide', () => { try { localStorage.removeItem(TAB_KEY + tabId); } catch (e) { /* ignore */ } });

  // ───────── ⭐ めいこ「P文字冒險Q 互動優化」（MIT 授權，原樣內建、未修改；可在面板關閉，重新整理後生效） ─────────
  // 它自己有重複載入保護：Stay 裡另外也裝了同一個腳本時不會執行兩次。
  function runMeiko() {
// [原始腳本標頭]
// 原始 @name         P文字冒險Q 互動優化｜快選好友・廣播過濾・負重 HUD
// 原始 @namespace    https://playpq.com/
// 原始 @version      2.02
// 原始 @description  為《P文字冒險Q (playpq.com)》新增好友寄送／交易內嵌選取（單向不可寄紅字提示）、標題列第二排 HP／SP／負重與 Zeny（同原標題字體大小・不隨廣播跳動・單格防閃爍）、原生 HP／SP 血條亮綠藍底色與數字描邊強化、夜間與省電預設、過濾廣播與獨立廣播分類頁籤、「離開期間報告」快捷關閉，以及掛機／蝶翅／設定檔快捷列（全角色開停掛、回儲存地點、批次切換與寫回伺服器設定檔排序、官方按鈕同步鎖定）。
// 原始 @license      MIT
// 原始 @match        https://playpq.com/*
// 原始 @match        https://www.playpq.com/*
// 原始 @icon         https://playpq.com/favicon.svg
// 原始 @run-at       document-start
// 原始 @grant        none
// 原始 @downloadURL https://update.greasyfork.org/scripts/606866/P%E6%96%87%E5%AD%97%E5%86%92%E9%9A%AAQ%20%E4%BA%92%E5%8B%95%E5%84%AA%E5%8C%96%EF%BD%9C%E5%BF%AB%E9%81%B8%E5%A5%BD%E5%8F%8B%E3%83%BB%E5%BB%A3%E6%92%AD%E9%81%8E%E6%BF%BE%E3%83%BB%E8%B2%A0%E9%87%8D%20HUD.user.js
// 原始 @updateURL https://update.greasyfork.org/scripts/606866/P%E6%96%87%E5%AD%97%E5%86%92%E9%9A%AAQ%20%E4%BA%92%E5%8B%95%E5%84%AA%E5%8C%96%EF%BD%9C%E5%BF%AB%E9%81%B8%E5%A5%BD%E5%8F%8B%E3%83%BB%E5%BB%A3%E6%92%AD%E9%81%8E%E6%BF%BE%E3%83%BB%E8%B2%A0%E9%87%8D%20HUD.meta.js
// [原始腳本標頭結束]

/*
 * P文字冒險Q 互動優化｜快選好友・廣播過濾・負重 HUD v2.02
 * ------------------------------------------------------------
 * 1. 倉庫「好友寄送」內嵌快速選擇好友（互為好友篩選、單向不可寄紅字標註、搜尋、星號置頂、記憶最近）
 * 2. 玩家「發起交易」內嵌快速選擇好友（優先顯示線上好友、填入後聚焦提出交易）
 * 3. 主視窗標題列即時 HP、SP、負重與 Zeny 顯示（固定第二排獨立顯示・對齊原標題字體大小・單格更新防閃爍・50%/90% 過重變色）
 * 4. 原生角色欄 HP（亮綠）／SP（藍色）進度條顯色、14px 粗體白字四向描邊與右側欄字體可讀性微調
 * 5. 顯示預設設定：初次載入自動「啟用夜間模式」與「關閉省電模式」，並將夜間模式、省電模式、「過濾廣播」與「離開報告快捷關閉」開關記憶於瀏覽器暫存
 * 6. 聊天室輔助（官方優先）：保留「過濾廣播」勾選（位於清除按鈕左側）與「廣播」獨立分類頁籤，聊天紀錄與視窗捲動以官方為主
 * 7. 「離開期間報告」快捷關閉：支援 Enter（非打字時）、Esc 與點擊視窗外側零延遲即時關閉（保留起點按壓與打字防誤觸，並於右下角 ⚙️ 齒輪「省電模式」下方提供開關）
 * 8. 掛機／蝴蝶翅膀快捷列：第 1 列「開始／停止掛機」並排常駐「▶ 全角色開始」、第 2 列「🦋 蝴蝶翅膀／蝶翅停掛」並排「🦋 全角色蝶翅」（含回到儲存地點與官方按鈕同步鎖定）
 * 9. 「⚙️ 全角色設定檔」批次切換（支援 6 角色同覽、X-RO-Client 補齊與 503／429 自動／單鍵重試）
 * 10. 「⇅ 排序設定檔」透過瀏覽器暫存安全讀取／全刪／依新順序寫回伺服器設定檔排序（含斷線救援與原生選單同步）
 * ------------------------------------------------------------
 * 純前端本地輔助腳本，絕不傳送任何帳號或遊戲資料至外部伺服器。
 */

(function () {
  'use strict';

  if (window.__RO_IDLE_FRIEND_PICKER_LOADED__) return;
  window.__RO_IDLE_FRIEND_PICKER_LOADED__ = true;

  const CONFIG = {
    buttonText: '選擇好友',
    enableMailPicker: true,
    enableTradePicker: true,
    enableTitleHud: true,
    hudHighlightOverweight: true,
    defaultNightMode: true,
    defaultDisablePowerSave: true,
    defaultFilterBroadcast: false,
    onlyMutualByDefault: false,
    autoFocusItems: true,
    rememberRecent: true,
    enableFavorites: true,
    enableQuickCloseOfflineReport: true,
    enableButterflyStop: true,
    enableButterflyReturnSave: true,
    butterflySaveMapFallback: 'prontera',
    inputPlaceholderMatch: '角色名稱（互為好友）',
    tradeInputAriaLabel: '交易對象',
  };

  const STORAGE_PREFIX = 'ro-idle-ext:friend-picker:';
  const origFetch = window.fetch.bind(window);

  const state = {
    characterId: null,
    wasInCharacter: false,
    sessionEpoch: 0,
    activeStreamSeq: 0,
    capturedHeaders: {},
    friends: [],
    lastFetchedAt: 0,
    lastSnapshot: null,
    vitals: null,
    sseVitalsSeen: { hp: false, sp: false, weight: false, zeny: false },
    domVitalNodes: { hpEl: null, spEl: null, weightEl: null, zenyEl: null },
    lastDomScrapeAt: 0,
    triedInitialSnapshotFetch: false,
    favorites: new Set(),
    recent: [],
    filterBroadcast: CONFIG.defaultFilterBroadcast,
    quickCloseOfflineReport: CONFIG.enableQuickCloseOfflineReport,
    chatBroadcastTabActive: false,
    activeNativeChannel: 'all',
    pickerEl: null,
    activeInput: null,
    activeBtn: null,
    activeContext: 'mail',
    butterflyStopBusy: false,
    butterflyReturnSave: CONFIG.enableButterflyReturnSave,
    butterflySaveTown: CONFIG.butterflySaveMapFallback || 'prontera',
    loggedSavePointProbe: false,
    butterflyMsgText: '',
    butterflyMsgTimer: null,
    accountChars: [],
    accountCharsLoaded: false,
    accountCharsFetchedAt: 0,
    accountCharsFetchPromise: null,
    lastAccountCharsAttemptAt: 0,
    lastAccountFocusCheckAt: 0,
    triedWingSnapshotCharId: null,
    lastRoClientHeader: null,
    latestCharCommandFetch: {},
    profileSortOrders: {},
    nativeProfileDefaultOrders: {},
    offlineReport: {
      modalEl: null,
      closeBtn: null,
      pointerDownOutside: false,
      listenersAttached: false,
    },
  };

  const RESERVED_CHAR_SEGMENTS = new Set([
    'create', 'list', 'logout', 'login', 'select', 'me', 'new',
    'inventory', 'storage', 'market', 'social', 'chat', 'stream', 'settings',
  ]);

  function isValidCharacterIdSegment(seg) {
    if (!seg) return false;
    return !RESERVED_CHAR_SEGMENTS.has(String(seg).toLowerCase());
  }

  function cleanupLegacyStorage() {
    try {
      const legacyPrefixes = [
        STORAGE_PREFIX + 'charIdByName:',
        STORAGE_PREFIX + 'chatHistory:',
      ];
      const toRemove = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && legacyPrefixes.some((p) => k.startsWith(p))) {
          toRemove.push(k);
        }
      }
      toRemove.forEach((k) => localStorage.removeItem(k));
    } catch (_) {}
  }

  function loadLocalPrefs() {
    cleanupLegacyStorage();
    try {
      const favRaw = localStorage.getItem(STORAGE_PREFIX + 'favorites');
      if (favRaw) state.favorites = new Set(JSON.parse(favRaw));
      const recRaw = localStorage.getItem(STORAGE_PREFIX + 'recent');
      if (recRaw) state.recent = JSON.parse(recRaw);
      const fbRaw = localStorage.getItem(STORAGE_PREFIX + 'filterBroadcast');
      if (fbRaw === '1' || fbRaw === '0') {
        state.filterBroadcast = fbRaw === '1';
      }
      const qcRaw = localStorage.getItem(STORAGE_PREFIX + 'quickCloseOfflineReport');
      if (qcRaw === '1' || qcRaw === '0') {
        state.quickCloseOfflineReport = qcRaw === '1';
      }
      const brsRaw = localStorage.getItem(STORAGE_PREFIX + 'butterflyReturnSave');
      if (brsRaw === '1' || brsRaw === '0') {
        state.butterflyReturnSave = brsRaw === '1';
      }
      const bstRaw = localStorage.getItem(STORAGE_PREFIX + 'butterflySaveTown');
      if (bstRaw) {
        state.butterflySaveTown = bstRaw;
      }
      const xrcRaw = localStorage.getItem(STORAGE_PREFIX + 'xRoClient');
      if (xrcRaw && xrcRaw.trim()) {
        state.lastRoClientHeader = xrcRaw.trim();
      }
      const psoRaw = localStorage.getItem(STORAGE_PREFIX + 'profileSortOrders');
      if (psoRaw) {
        try {
          const parsedPso = JSON.parse(psoRaw);
          if (parsedPso && typeof parsedPso === 'object' && !Array.isArray(parsedPso)) {
            state.profileSortOrders = parsedPso;
          }
        } catch (_) {}
      }
      let tabCharId = null;
      try {
        tabCharId = sessionStorage.getItem(STORAGE_PREFIX + 'tabCharId');
      } catch (_) {}
      if (tabCharId && isValidCharacterIdSegment(tabCharId)) {
        state.characterId = tabCharId;
        const cached = localStorage.getItem(STORAGE_PREFIX + 'friends:' + tabCharId);
        if (cached) {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed)) state.friends = parsed;
        }
      }
    } catch (_) {}
  }

  function saveProfileSortOrders() {
    try {
      localStorage.setItem(
        STORAGE_PREFIX + 'profileSortOrders',
        JSON.stringify(state.profileSortOrders || {}),
      );
    } catch (_) {}
  }

  function applyProfileSortOrder(charId, rawNames) {
    const list = Array.isArray(rawNames) ? rawNames.slice() : [];
    const key = String(charId || '');
    const saved =
      key && state.profileSortOrders && Array.isArray(state.profileSortOrders[key])
        ? state.profileSortOrders[key]
        : null;
    if (!saved || saved.length === 0) return list;
    const rawSet = new Set(list);
    const ordered = [];
    const used = new Set();
    for (let i = 0; i < saved.length; i++) {
      const name = typeof saved[i] === 'string' ? saved[i] : '';
      if (name && rawSet.has(name) && !used.has(name)) {
        used.add(name);
        ordered.push(name);
      }
    }
    for (let i = 0; i < list.length; i++) {
      const name = list[i];
      if (!used.has(name)) {
        used.add(name);
        ordered.push(name);
      }
    }
    return ordered;
  }

  function saveButterflyReturnSavePref(enabled) {
    state.butterflyReturnSave = Boolean(enabled);
    try {
      localStorage.setItem(STORAGE_PREFIX + 'butterflyReturnSave', enabled ? '1' : '0');
    } catch (_) {}
  }

  function saveButterflySaveTownPref(townId) {
    const clean = typeof townId === 'string' ? townId.trim() : 'prontera';
    state.butterflySaveTown = clean || 'prontera';
    try {
      localStorage.setItem(STORAGE_PREFIX + 'butterflySaveTown', state.butterflySaveTown);
    } catch (_) {}
  }

  // 初次套用原站顯示預設值：啟用夜間模式 & 關閉省電模式
  // 套用一次後會記錄標記，之後若使用者在原站 ⚙️ 設定手動切換，會完全保留使用者的偏好於瀏覽器暫存
  function applyDefaultDisplaySettings() {
    if (!CONFIG.defaultNightMode && !CONFIG.defaultDisablePowerSave) return;
    try {
      const markerKey = STORAGE_PREFIX + 'displayDefaultsApplied';
      const alreadyApplied = localStorage.getItem(markerKey) === '1';
      const raw = localStorage.getItem('ro-idle:display');
      if (alreadyApplied && raw) return;

      let displayPrefs = {};
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            displayPrefs = parsed;
          }
        } catch (_) {}
      }

      if (CONFIG.defaultNightMode) {
        displayPrefs.night = true;
      }
      if (CONFIG.defaultDisablePowerSave) {
        displayPrefs.powerSave = false;
      }

      localStorage.setItem('ro-idle:display', JSON.stringify(displayPrefs));
      localStorage.setItem(markerKey, '1');
    } catch (_) {}
  }

  applyDefaultDisplaySettings();

  function saveFavorites() {
    try {
      localStorage.setItem(STORAGE_PREFIX + 'favorites', JSON.stringify(Array.from(state.favorites)));
    } catch (_) {}
  }

  function saveRecent(name) {
    if (!CONFIG.rememberRecent || !name) return;
    try {
      state.recent = [name, ...state.recent.filter((n) => n !== name)].slice(0, 8);
      localStorage.setItem(STORAGE_PREFIX + 'recent', JSON.stringify(state.recent));
    } catch (_) {}
  }

  function saveFriendsCache(charId, list) {
    if (!Array.isArray(list)) return;
    state.friends = list;
    state.lastFetchedAt = Date.now();
    try {
      const key = charId || state.characterId;
      if (!key) return;
      localStorage.setItem(STORAGE_PREFIX + 'friends:' + key, JSON.stringify(list));
    } catch (_) {}
  }

  function rememberCapturedHeader(k, v) {
    if (!k || v === undefined || v === null) return;
    const lower = String(k).toLowerCase();
    if (lower === 'authorization' || lower.startsWith('x-')) {
      state.capturedHeaders[k] = v;
      if (lower === 'x-ro-client' && String(v).trim()) {
        const val = String(v).trim();
        if (state.lastRoClientHeader !== val) {
          state.lastRoClientHeader = val;
          try {
            localStorage.setItem(STORAGE_PREFIX + 'xRoClient', val);
          } catch (_) {}
        }
      }
    }
  }

  function normalizeHeaders(headers) {
    if (!headers) return;
    try {
      if (headers instanceof Headers) {
        headers.forEach((v, k) => rememberCapturedHeader(k, v));
      } else if (Array.isArray(headers)) {
        headers.forEach(([k, v]) => rememberCapturedHeader(k, v));
      } else if (typeof headers === 'object') {
        Object.keys(headers).forEach((k) => rememberCapturedHeader(k, headers[k]));
      }
    } catch (_) {}
  }

  function resetLiveSessionOnLogout() {
    state.sessionEpoch++;
    state.activeStreamSeq++;
    state.characterId = null;
    state.wasInCharacter = false;
    state.friends = [];
    state.lastFetchedAt = 0;
    state.lastSnapshot = null;
    state.vitals = null;
    state.sseVitalsSeen = { hp: false, sp: false, weight: false, zeny: false };
    state.domVitalNodes = { hpEl: null, spEl: null, weightEl: null, zenyEl: null };
    state.lastDomScrapeAt = 0;
    state.triedInitialSnapshotFetch = false;
    state.triedWingSnapshotCharId = null;
    state.accountChars = [];
    state.accountCharsLoaded = false;
    state.accountCharsFetchedAt = 0;
    state.accountCharsFetchPromise = null;
    state.lastAccountCharsAttemptAt = 0;
    state.latestCharCommandFetch = {};
    state.chatBroadcastTabActive = false;
    try {
      sessionStorage.removeItem(STORAGE_PREFIX + 'tabCharId');
    } catch (_) {}
    scheduleAllChatSync();
  }

  function setActiveCharacterId(nextId) {
    if (!nextId || !isValidCharacterIdSegment(nextId)) return;
    const strId = String(nextId);
    if (state.characterId !== strId) {
      state.characterId = strId;
      state.friends = [];
      state.lastFetchedAt = 0;
      state.lastSnapshot = null;
      state.vitals = null;
      state.sseVitalsSeen = { hp: false, sp: false, weight: false, zeny: false };
      state.domVitalNodes = { hpEl: null, spEl: null, weightEl: null, zenyEl: null };
      state.lastDomScrapeAt = 0;
      state.triedInitialSnapshotFetch = false;
      state.triedWingSnapshotCharId = null;
      state.chatBroadcastTabActive = false;
      try {
        sessionStorage.setItem(STORAGE_PREFIX + 'tabCharId', strId);
      } catch (_) {}
      const cached = localStorage.getItem(STORAGE_PREFIX + 'friends:' + strId);
      if (cached) {
        try {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed)) state.friends = parsed;
        } catch (_) {}
      }
      scheduleAllChatSync();
      scheduleScan();
    }
  }

  function toFiniteNum(val) {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && val.trim() !== '') {
      const cleaned = val.trim().replace(/,/g, '');
      if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
        const n = Number(cleaned);
        if (Number.isFinite(n)) return n;
      }
    }
    return null;
  }

  function extractScalar(obj, keys) {
    if (!obj || typeof obj !== 'object') return null;
    for (let i = 0; i < keys.length; i++) {
      const raw = obj[keys[i]];
      const n = toFiniteNum(raw);
      if (n !== null) return n;
      if (raw && typeof raw === 'object') {
        const nested = toFiniteNum(raw.current ?? raw.cur ?? raw.value ?? raw.now);
        if (nested !== null) return nested;
      }
    }
    return null;
  }

  function extractMaxFromPairObj(obj, keys) {
    if (!obj || typeof obj !== 'object') return null;
    for (let i = 0; i < keys.length; i++) {
      const raw = obj[keys[i]];
      if (raw && typeof raw === 'object') {
        const mx = toFiniteNum(raw.max ?? raw.maximum ?? raw.total);
        if (mx !== null) return mx;
      }
    }
    return null;
  }

  function applySnapshotUpdate(rawSnapshot, kept, fromSse) {
    if (!rawSnapshot || typeof rawSnapshot !== 'object') return;
    const snapCharId =
      (rawSnapshot.character && rawSnapshot.character.id) ||
      (rawSnapshot.snapshot && rawSnapshot.snapshot.character && rawSnapshot.snapshot.character.id);
    if (snapCharId && isValidCharacterIdSegment(snapCharId)) {
      setActiveCharacterId(snapCharId);
    }
    let merged = rawSnapshot;
    if (Array.isArray(kept) && kept.length > 0 && state.lastSnapshot) {
      merged = { ...rawSnapshot };
      for (let i = 0; i < kept.length; i++) {
        const k = kept[i];
        if (k in state.lastSnapshot) {
          merged[k] = state.lastSnapshot[k];
        }
      }
    }
    const hasInventoryField =
      rawSnapshot.inventory !== undefined ||
      rawSnapshot.items !== undefined ||
      rawSnapshot.bag !== undefined ||
      rawSnapshot.consumables !== undefined;
    if (
      rawSnapshot.weight !== undefined ||
      rawSnapshot.character !== undefined ||
      rawSnapshot.derived !== undefined ||
      hasInventoryField
    ) {
      state.lastSnapshot = state.lastSnapshot ? { ...state.lastSnapshot, ...merged } : merged;
      if (hasInventoryField) {
        scheduleScan();
      }
    }

    const containers = [
      merged,
      merged.snapshot,
      merged.character,
      merged.derived,
      merged.vitals,
      merged.status,
      merged.stats,
      merged.combat,
      merged.battle,
      merged.resources,
      merged.player,
    ].filter((c) => c && typeof c === 'object');

    let hp = null;
    let hpMax = null;
    let sp = null;
    let spMax = null;
    let weight = null;
    let weightMax = null;
    let weightPercent = null;
    let zeny = null;

    for (let i = 0; i < containers.length; i++) {
      const c = containers[i];
      if (hp === null) hp = extractScalar(c, ['hp', 'curHp', 'currentHp', 'hpNow']);
      if (hpMax === null) {
        hpMax = extractScalar(c, ['maxHp', 'hpMax', 'max_hp']) ?? extractMaxFromPairObj(c, ['hp']);
      }
      if (sp === null) sp = extractScalar(c, ['sp', 'curSp', 'currentSp', 'spNow']);
      if (spMax === null) {
        spMax = extractScalar(c, ['maxSp', 'spMax', 'max_sp']) ?? extractMaxFromPairObj(c, ['sp']);
      }
      if (weight === null) weight = extractScalar(c, ['weight', 'curWeight', 'currentWeight']);
      if (weightMax === null) {
        weightMax = extractScalar(c, ['weightMax', 'maxWeight', 'max_weight']) ?? extractMaxFromPairObj(c, ['weight']);
      }
      if (weightPercent === null) weightPercent = extractScalar(c, ['weightPercent', 'weightPct']);
      if (zeny === null) zeny = extractScalar(c, ['zeny', 'gold', 'money']);
    }

    if (fromSse) {
      if (hp !== null || hpMax !== null) state.sseVitalsSeen.hp = true;
      if (sp !== null || spMax !== null) state.sseVitalsSeen.sp = true;
      if (weight !== null || weightMax !== null) state.sseVitalsSeen.weight = true;
      if (zeny !== null) state.sseVitalsSeen.zeny = true;
    }

    if (
      hp !== null ||
      hpMax !== null ||
      sp !== null ||
      spMax !== null ||
      weight !== null ||
      weightMax !== null ||
      weightPercent !== null ||
      zeny !== null
    ) {
      const prev = state.vitals || {};
      const nextWeight = weight !== null ? weight : prev.weight ?? null;
      const nextWeightMax = weightMax !== null ? weightMax : prev.weightMax ?? null;
      const nextWeightPct = weightPercent !== null
        ? weightPercent
        : (nextWeight !== null && nextWeightMax && nextWeightMax > 0
            ? (nextWeight / nextWeightMax) * 100
            : prev.weightPercent ?? null);

      state.vitals = {
        hp: hp !== null ? hp : prev.hp ?? null,
        hpMax: hpMax !== null ? hpMax : prev.hpMax ?? null,
        sp: sp !== null ? sp : prev.sp ?? null,
        spMax: spMax !== null ? spMax : prev.spMax ?? null,
        weight: nextWeight,
        weightMax: nextWeightMax,
        weightPercent: nextWeightPct,
        zeny: zeny !== null ? zeny : prev.zeny ?? null,
      };
      updateTitleHud();
    }
  }

  // 被動攔截同網域 API 回應，即時記錄角色 ID、好友名單、角色狀態與聊天訊息
  window.fetch = async function (input, init) {
    let url = '';
    let reqCharId = null;
    let subRoute = '';
    let method = 'GET';
    const startEpoch = state.sessionEpoch;
    try {
      url = typeof input === 'string' ? input : (input && input.url) || '';
      method = String((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
      if (url.includes('/api/')) {
        if (init && init.headers) normalizeHeaders(init.headers);
        if (input && typeof input === 'object' && input.headers) normalizeHeaders(input.headers);
      }
      if (url.includes('/logout') || url.includes('/api/characters/select')) {
        resetLiveSessionOnLogout();
      } else if (url.includes('/api/characters/')) {
        const match = url.match(/\/api\/characters\/([^/?#]+)(?:\/([^/?#]+))?/);
        if (match && match[1] && isValidCharacterIdSegment(match[1])) {
          reqCharId = match[1];
          subRoute = (match[2] || '').toLowerCase();
        }
      }
    } catch (_) {}

    const fetchPromise = origFetch(input, init);
    try {
      if (reqCharId && subRoute === 'commands' && method === 'POST') {
        const trackedCharId = String(reqCharId);
        const trackedPromise = fetchPromise
          .then(async (res) => {
            let data = null;
            try {
              data = await res.clone().json();
            } catch (_) {}
            if (!res.ok || (data && data.ok === false)) {
              return {
                ok: false,
                status: res.status,
                error: extractCommandErrorMessage(data),
                data,
              };
            }
            return { ok: true, data };
          })
          .catch(() => ({ ok: false, reason: 'network', error: '網路連線異常' }));
        state.latestCharCommandFetch[trackedCharId] = {
          startedAt: Date.now(),
          promise: trackedPromise,
        };
      }
    } catch (_) {}

    const response = await fetchPromise;

    try {
      const isCharListUrl = /\/api\/characters(?:\?|$)/.test(url) && method === 'GET';
      if (isCharListUrl && response && response.ok && state.sessionEpoch === startEpoch) {
        const clonedList = response.clone();
        clonedList.json().then((listData) => {
          if (state.sessionEpoch !== startEpoch) return;
          const rawList = Array.isArray(listData)
            ? listData
            : listData && Array.isArray(listData.characters)
              ? listData.characters
              : null;
          if (rawList) {
            updateAccountCharsCache(
              rawList.filter((c) => c && c.id !== undefined && c.id !== null && c.deleteAfterMs == null && !c.frozen),
            );
          }
        }).catch(() => {});
      }

      const isAllowedSessionRoute =
        !subRoute ||
        subRoute === 'social' ||
        subRoute === 'chat' ||
        subRoute === 'stream' ||
        subRoute === 'select' ||
        subRoute === 'inventory' ||
        subRoute === 'storage' ||
        subRoute === 'mail' ||
        subRoute === 'trade' ||
        subRoute === 'commands';

      if (
        reqCharId &&
        isAllowedSessionRoute &&
        method !== 'DELETE' &&
        response &&
        response.ok &&
        state.sessionEpoch === startEpoch
      ) {
        const cloned = response.clone();
        cloned.json().then((data) => {
          if (!data || typeof data !== 'object') return;
          if (state.sessionEpoch !== startEpoch) return;

          const viewObj = data.view && typeof data.view === 'object' ? data.view : null;
          const unwrappedSnapshot = (viewObj && viewObj.snapshot) || data.snapshot || null;

          const payloadCharId =
            (viewObj && viewObj.characterId) ||
            (unwrappedSnapshot && unwrappedSnapshot.character && unwrappedSnapshot.character.id) ||
            (data.character && data.character.id) ||
            reqCharId;
          const resolvedId = payloadCharId && isValidCharacterIdSegment(payloadCharId)
            ? String(payloadCharId)
            : String(reqCharId);

          if (viewObj && typeof viewObj.running === 'boolean') {
            patchAccountCharState(resolvedId, viewObj.running, unwrappedSnapshot && unwrappedSnapshot.mapId);
          }

          if (subRoute === 'select') {
            setActiveCharacterId(resolvedId);
          } else if (state.characterId && state.characterId !== resolvedId) {
            return;
          } else if (!state.characterId) {
            const hasActiveCharSignal = Boolean(
              (viewObj && viewObj.characterId) ||
              (unwrappedSnapshot && unwrappedSnapshot.character) ||
              data.character ||
              subRoute === 'social' ||
              subRoute === 'chat' ||
              subRoute === 'commands' ||
              url.includes('deferCatchup=1'),
            );
            if (!hasActiveCharSignal) return;
            setActiveCharacterId(resolvedId);
          }

          if (url.includes('/social') && Array.isArray(data.friends)) {
            saveFriendsCache(resolvedId, data.friends);
            if (state.pickerEl) renderPickerBody();
          }
          if (unwrappedSnapshot) {
            applySnapshotUpdate(unwrappedSnapshot, data.kept || (viewObj && viewObj.kept), false);
          } else {
            applySnapshotUpdate(data, data.kept, false);
          }
        }).catch(() => {});
      }
    } catch (_) {}

    return response;
  };

  // 被動攔截遊戲 SSE 即時連線（自動跟隨遊戲註冊的所有事件），同步 HP/SP/負重/Zeny 與聊天／廣播訊息
  const OrigEventSource = window.EventSource;
  if (typeof OrigEventSource === 'function') {
    const WrappedEventSource = function (url, eventSourceInitDict) {
      const es = eventSourceInitDict !== undefined
        ? new OrigEventSource(url, eventSourceInitDict)
        : new OrigEventSource(url);
      try {
        const urlStr = String(url || '');
        if (urlStr.includes('/api/characters/') && urlStr.includes('/stream')) {
          const m = urlStr.match(/\/api\/characters\/([^/?#]+)/);
          if (m && m[1] && isValidCharacterIdSegment(m[1])) {
            const streamCharId = String(m[1]);
            const myStreamSeq = ++state.activeStreamSeq;
            setActiveCharacterId(streamCharId);

            const origClose = es.close.bind(es);
            es.close = function () {
              if (state.activeStreamSeq === myStreamSeq) {
                state.activeStreamSeq++;
              }
              return origClose();
            };

            const origAddEventListener = es.addEventListener.bind(es);
            const attachedMirrorTypes = new Set(['snapshot', 'chat', 'message', 'open', 'error']);

            const handleGenericSseEvent = (ev) => {
              try {
                if (myStreamSeq !== state.activeStreamSeq) return;
                if (state.characterId !== streamCharId) {
                  setActiveCharacterId(streamCharId);
                }
                if (!ev || typeof ev.data !== 'string') return;
                const trimmed = ev.data.trim();
                if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return;
                const payload = JSON.parse(trimmed);
                if (!payload || typeof payload !== 'object') return;
                if (payload.view && payload.view.snapshot) {
                  applySnapshotUpdate(payload.view.snapshot, payload.kept || payload.view.kept, true);
                } else if (payload.snapshot) {
                  applySnapshotUpdate(payload.snapshot, payload.kept, true);
                } else {
                  applySnapshotUpdate(payload, payload.kept, true);
                }
              } catch (_) {}
            };

            origAddEventListener('snapshot', handleGenericSseEvent);
            origAddEventListener('message', handleGenericSseEvent);

            es.addEventListener = function (type, listener, options) {
              if (typeof type === 'string' && !attachedMirrorTypes.has(type)) {
                attachedMirrorTypes.add(type);
                origAddEventListener(type, handleGenericSseEvent);
              }
              return origAddEventListener(type, listener, options);
            };
          }
        }
      } catch (_) {}
      return es;
    };
    WrappedEventSource.prototype = OrigEventSource.prototype;
    WrappedEventSource.CONNECTING = OrigEventSource.CONNECTING;
    WrappedEventSource.OPEN = OrigEventSource.OPEN;
    WrappedEventSource.CLOSED = OrigEventSource.CLOSED;
    window.EventSource = WrappedEventSource;
  }

  async function refreshSnapshotFromApi() {
    if (!state.characterId) return false;
    const startEpoch = state.sessionEpoch;
    const reqCharId = String(state.characterId);
    try {
      const res = await origFetch('/api/characters/' + encodeURIComponent(reqCharId) + '?deferCatchup=1', {
        method: 'GET',
        credentials: 'include',
        headers: { ...state.capturedHeaders },
      });
      if (!res.ok) {
        setTimeout(() => {
          if (state.triedWingSnapshotCharId === reqCharId && !hasLoadedInventory(state.lastSnapshot)) {
            state.triedWingSnapshotCharId = null;
            scheduleScan();
          }
        }, 3000);
        return false;
      }
      const data = await res.json();
      if (state.sessionEpoch !== startEpoch || state.characterId !== reqCharId) return false;
      const viewObj = data && data.view && typeof data.view === 'object' ? data.view : null;
      const snap = (viewObj && viewObj.snapshot) || (data && data.snapshot);
      if (snap) {
        applySnapshotUpdate(snap, (data && data.kept) || (viewObj && viewObj.kept), false);
        scheduleScan();
        return true;
      }
      return false;
    } catch (_) {
      setTimeout(() => {
        if (state.triedWingSnapshotCharId === reqCharId && !hasLoadedInventory(state.lastSnapshot)) {
          state.triedWingSnapshotCharId = null;
          scheduleScan();
        }
      }, 3000);
      return false;
    }
  }

  async function refreshFriendsFromApi() {
    if (!state.characterId) {
      return { ok: false, reason: 'no-character' };
    }
    const startEpoch = state.sessionEpoch;
    const reqCharId = String(state.characterId);
    try {
      const res = await origFetch('/api/characters/' + encodeURIComponent(reqCharId) + '/social', {
        method: 'GET',
        credentials: 'include',
        headers: { ...state.capturedHeaders },
      });
      if (!res.ok) return { ok: false, reason: 'http-' + res.status };
      const data = await res.json();
      if (state.sessionEpoch !== startEpoch || state.characterId !== reqCharId) {
        return { ok: false, reason: 'character-switched' };
      }
      if (data && Array.isArray(data.friends)) {
        saveFriendsCache(reqCharId, data.friends);
        return { ok: true, count: data.friends.length };
      }
      return { ok: false, reason: 'invalid-payload' };
    } catch (err) {
      return { ok: false, reason: 'network' };
    }
  }

  function scrapeFriendsFromDom() {
    const headings = Array.from(document.querySelectorAll('div, p, h2, h3'));
    const friendHeader = headings.find((el) => /^好友（\d+\/\d+）$/.test((el.textContent || '').trim()));
    if (!friendHeader || !friendHeader.parentElement) return [];
    const listItems = Array.from(friendHeader.parentElement.querySelectorAll('ul > li'));
    const scraped = [];
    listItems.forEach((li, idx) => {
      const dot = li.querySelector('span[style*="color"]');
      const nameSpan = li.querySelector('span.flex-1');
      if (!nameSpan) return;
      const rawText = (nameSpan.textContent || '').trim();
      const mutual = rawText.endsWith('（互相）');
      const name = mutual ? rawText.slice(0, -4).trim() : rawText;
      if (!name) return;
      const dotColor = dot ? (dot.style.color || '') : '';
      const online = dotColor.includes('3c3') || dotColor.includes('51, 204, 51') || dotColor.includes('0, 255');
      scraped.push({ id: -1000 - idx, name, mutual, online });
    });
    if (scraped.length > 0 && state.friends.length === 0) {
      saveFriendsCache(state.characterId, scraped);
    }
    return scraped;
  }

  function setReactInputValue(inputEl, value) {
    const proto = window.HTMLInputElement && window.HTMLInputElement.prototype;
    const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (descriptor && descriptor.set) {
      descriptor.set.call(inputEl, value);
    } else {
      inputEl.value = value;
    }
    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    inputEl.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function focusItemsSection(inputEl) {
    if (!CONFIG.autoFocusItems || !inputEl) return;
    let cursor = inputEl.parentElement;
    let itemsList = null;
    for (let i = 0; i < 6 && cursor; i++) {
      itemsList = cursor.querySelector('ul[aria-label="要寄的物品"]');
      if (itemsList) break;
      cursor = cursor.parentElement;
    }
    if (!itemsList) return;
    itemsList.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    const prevOutline = itemsList.style.outline;
    const prevTransition = itemsList.style.transition;
    itemsList.style.transition = 'outline 0.2s ease';
    itemsList.style.outline = '2px solid #2563eb';
    setTimeout(() => {
      itemsList.style.outline = prevOutline;
      itemsList.style.transition = prevTransition;
    }, 1500);
    const firstCheckbox = itemsList.querySelector('input[type="checkbox"]:not(:disabled)');
    if (firstCheckbox) {
      setTimeout(() => firstCheckbox.focus({ preventScroll: true }), 120);
    }
  }

  function ensureModalStyles() {
    if (document.getElementById('ro-idle-fp-styles')) return;
    const style = document.createElement('style');
    style.id = 'ro-idle-fp-styles';
    style.textContent = `
      .ro-fp-inline-panel {
        margin: 4px 0 6px;
        padding: 8px;
        display: flex;
        flex-direction: column;
        gap: 6px;
        color: var(--text, #1b1b1b);
        background: var(--face-2, #f4f6fb);
        border: 1px solid var(--edge-mid, #b4c0da);
        border-radius: 3px;
        font-size: 12px;
      }
      .ro-fp-inline-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        font-weight: 700;
        font-size: 12px;
        color: var(--title-text, var(--text, #1d2d5a));
      }
      .ro-fp-row {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .ro-fp-input {
        flex: 1;
        min-width: 0;
        height: 24px;
        padding: 2px 8px;
        font-size: 12px;
        border-radius: 2px;
        outline: none;
      }
      .ro-fp-input:focus {
        border-color: var(--select, #4f72c4);
      }
      .ro-fp-tabs {
        display: flex;
        gap: 4px;
        border-bottom: 1px solid var(--edge-mid, #b4c0da);
        padding-bottom: 6px;
      }
      .ro-fp-tab {
        padding: 3px 9px;
        font-size: 11px;
        border-radius: 3px;
        border: 1px solid transparent;
        background: transparent;
        color: var(--text-dim, #6b7080);
        cursor: pointer;
      }
      .ro-fp-tab.active {
        background: var(--select-soft, #d3e0fb);
        color: var(--text, #1b1b1b);
        border-color: var(--select, #4f72c4);
        font-weight: 700;
      }
      .ro-fp-list {
        list-style: none;
        margin: 0;
        padding: 3px;
        overflow-y: auto;
        max-height: 190px;
        background: var(--face, #ffffff);
        border: 1px solid var(--edge-mid, #b4c0da);
        border-radius: 3px;
      }
      .ro-fp-item {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 4px 6px;
        border-bottom: 1px solid var(--face-dark, #dfe6f4);
      }
      .ro-fp-item:last-child {
        border-bottom: none;
      }
      .ro-fp-item-btn {
        flex: 1;
        display: flex;
        align-items: center;
        gap: 8px;
        text-align: left;
        background: transparent;
        border: none;
        color: inherit;
        cursor: pointer;
        padding: 2px 4px;
        border-radius: 3px;
        font-size: 12px;
      }
      .ro-fp-item-btn:hover:not(:disabled) {
        background: var(--select-soft, #d3e0fb);
      }
      .ro-fp-item-btn:disabled {
        cursor: not-allowed;
      }
      .ro-fp-star {
        background: transparent;
        border: none;
        cursor: pointer;
        font-size: 13px;
        padding: 1px 3px;
        color: var(--text-dim, #6b7080);
      }
      .ro-fp-star.starred {
        color: #d97706;
      }
      .ro-fp-meta {
        font-size: 11px;
        color: var(--text-dim, #6b7080);
      }
      .ro-fp-unilateral-warn {
        color: var(--danger, #dc2626);
        font-weight: 600;
      }
      html.night .ro-fp-unilateral-warn {
        color: #f87171;
      }
      .xp-title[data-ro-titlebar-wrapped="1"] {
        flex-wrap: wrap !important;
        height: auto !important;
        max-height: none !important;
        min-height: 26px;
        overflow: visible !important;
        align-content: flex-start;
        row-gap: 3px;
        padding-top: 4px !important;
        padding-bottom: 4px !important;
      }
      .ro-fp-title-hud {
        order: 99;
        flex: 1 0 100%;
        width: 100%;
        min-width: 0;
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 2px 12px;
        margin-left: 0;
        margin-right: 0;
        padding: 0;
        border: none;
        background: transparent;
        color: inherit;
        font: inherit;
        font-variant-numeric: tabular-nums;
        white-space: normal;
        cursor: pointer;
      }
      .ro-fp-title-hud > span {
        white-space: nowrap;
      }
      .ro-fp-weight-warn {
        color: #b45309;
      }
      html.night .ro-fp-weight-warn {
        color: #fbbf24;
      }
      .ro-fp-weight-danger {
        color: var(--danger, #dc2626);
        font-weight: 700;
      }
      html.night .ro-fp-weight-danger {
        color: #f87171;
      }
      .ro-fp-hidden-line {
        display: none !important;
      }
      :root,
      html.night {
        --hp: #22c55e;
        --sp: #2492dc;
      }
      .bar[role="meter"] > i[style*="--hp"],
      .xp-group span[class*="ink-green"] + .bar[role="meter"] > i {
        background-color: #22c55e !important;
        height: 100% !important;
      }
      .bar[role="meter"] > i[style*="--sp"],
      .xp-group span[class*="ink-blue"] + .bar[role="meter"] > i {
        background-color: #2492dc !important;
        height: 100% !important;
      }
      .xp-group span[class*="ink-green"] + .bar[role="meter"],
      .xp-group span[class*="ink-blue"] + .bar[role="meter"],
      .bar[role="meter"]:has(> i[style*="--hp"]),
      .bar[role="meter"]:has(> i[style*="--sp"]) {
        position: relative !important;
        height: 20px !important;
        min-height: 20px !important;
      }
      .xp-group span[class*="ink-green"] + .bar[role="meter"] > span,
      .xp-group span[class*="ink-blue"] + .bar[role="meter"] > span,
      .bar[role="meter"]:has(> i[style*="--hp"]) > span,
      .bar[role="meter"]:has(> i[style*="--sp"]) > span {
        position: absolute !important;
        inset: 0 !important;
        display: flex !important;
        align-items: center !important;
        justify-content: center !important;
        padding: 0 !important;
        color: #ffffff !important;
        font-size: 14px !important;
        line-height: 1 !important;
        font-variant-numeric: tabular-nums;
        font-weight: 700 !important;
        letter-spacing: 0.02em;
        text-shadow:
          0 1px 2px rgba(0, 0, 0, 0.98),
          0 0 3px rgba(0, 0, 0, 0.95),
          1px 0 1px rgba(0, 0, 0, 0.9),
          -1px 0 1px rgba(0, 0, 0, 0.9),
          0 -1px 1px rgba(0, 0, 0, 0.85) !important;
      }
      aside fieldset.xp-group:has(button.ui2-avatar) > legend.legend {
        font-size: 13px !important;
      }
      aside fieldset.xp-group:has(button.ui2-avatar) button.ui2-avatar + div > b.truncate {
        font-size: 14px !important;
        line-height: 1.3 !important;
      }
      aside fieldset.xp-group:has(button.ui2-avatar) button.ui2-avatar + div > b.truncate + span {
        font-size: 12px !important;
        line-height: 1.35 !important;
      }
      aside fieldset.xp-group:has(button.ui2-avatar) button.ui2-avatar + div > div.flex.justify-between {
        font-size: 12.5px !important;
        line-height: 1.3 !important;
      }
      aside fieldset.xp-group:has(button.ui2-avatar) button.ui2-avatar + div > span.text-right {
        font-size: 12px !important;
        line-height: 1.25 !important;
      }
      aside fieldset.xp-group:has(button.ui2-avatar) div[class*="grid-cols-"] {
        grid-template-columns: 2.5em 1fr !important;
        row-gap: 4px !important;
        column-gap: 6px !important;
      }
      aside fieldset.xp-group:has(button.ui2-avatar) div[class*="grid-cols-"] > span {
        font-size: 13px !important;
      }
      aside fieldset.xp-group:has(button.ui2-avatar) > div > div.border-t {
        font-size: 12px !important;
        line-height: 1.35 !important;
        gap: 4px;
      }
      aside fieldset.xp-group:has(button.ui2-avatar) > div > div[style*="--danger"] {
        font-size: 12.5px !important;
        line-height: 1.35 !important;
      }
      aside fieldset.xp-group:not(:has(button.ui2-avatar)) > legend.legend {
        font-size: 12.5px !important;
      }
      aside fieldset.xp-group:not(:has(button.ui2-avatar)) [class*="text-[11px]"] {
        font-size: 12px !important;
        line-height: 1.4 !important;
      }
      div[role="log"][data-ro-channel="broadcast"] > .log-line[data-ro-is-broadcast="0"] {
        display: none !important;
      }
      div[role="log"][data-ro-filter-broadcast="1"]:not([data-ro-channel="broadcast"]) > .log-line[data-ro-is-broadcast="1"] {
        display: none !important;
      }
      .ro-fp-chat-filter {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11px;
        color: var(--text, #1b1b1b);
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
      }
      .ro-fp-chat-filter input[type="checkbox"] {
        margin: 0;
        cursor: pointer;
      }
      .ro-fp-gear-opt {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-top: 4px;
        font-size: 12px;
        line-height: 1.4;
        color: var(--text, #1b1b1b);
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
      }
      html.night .ro-fp-gear-opt {
        color: var(--text, #dde2ec);
      }
      .ro-fp-gear-opt input[type="checkbox"] {
        width: 14px;
        height: 14px;
        margin: 0;
        cursor: pointer;
        accent-color: #60a5fa;
      }
      [data-ro-aside-stack="1"] {
        display: grid !important;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) !important;
        column-gap: 6px !important;
        row-gap: 8px !important;
      }
      [data-ro-aside-stack="1"] > * {
        grid-column: 1 / -1;
      }
      [data-ro-aside-stack="1"] > [data-ro-native-split="1"] {
        grid-column: 1 / 2 !important;
        min-width: 0;
        white-space: nowrap;
      }
      [data-ro-aside-stack="1"] > [data-ro-start-all="1"] {
        grid-column: 2 / 3 !important;
        min-width: 0;
        white-space: nowrap;
        padding-left: 6px;
        padding-right: 6px;
      }
      [data-ro-aside-stack="1"] > [data-ro-butterfly-stop="1"] {
        grid-column: 1 / 2 !important;
        min-width: 0;
        white-space: nowrap;
        padding-left: 6px;
        padding-right: 6px;
      }
      [data-ro-aside-stack="1"] > [data-ro-butterfly-stop="1"][data-ro-span-full="1"] {
        grid-column: 1 / -1 !important;
      }
      [data-ro-aside-stack="1"] > [data-ro-butterfly-stop-all="1"] {
        grid-column: 2 / 3 !important;
        min-width: 0;
        white-space: nowrap;
        padding-left: 6px;
        padding-right: 6px;
      }
      [data-ro-aside-stack="1"] > [data-ro-butterfly-stop-all="1"][data-ro-span-full="1"] {
        grid-column: 1 / -1 !important;
      }
      [data-ro-aside-stack="1"] > [data-ro-profile-all="1"] {
        grid-column: 1 / -1 !important;
        min-width: 0;
        white-space: nowrap;
        padding-left: 6px;
        padding-right: 6px;
      }
      [data-ro-butterfly-stop="1"][data-ro-no-wing="1"],
      [data-ro-aside-stack="1"] > button[data-ro-loading-locked="1"] {
        opacity: 0.48 !important;
        cursor: not-allowed !important;
        filter: grayscale(0.78);
      }
      [data-ro-butterfly-msg="1"] {
        grid-column: 1 / -1 !important;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        font-size: 11px;
        line-height: 1.35;
        color: var(--text-dim, #6b7080);
        background: var(--face-2, #f4f6fb);
        border: 1px solid var(--edge-mid, #b4c0da);
        border-radius: 2px;
        padding: 3px 6px;
      }
      html.night [data-ro-butterfly-msg="1"] {
        color: var(--text, #dde2ec);
      }
      .ro-fp-modal-backdrop {
        position: fixed;
        inset: 0;
        z-index: 99999;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 12px;
        background: rgba(0, 0, 0, 0.62);
      }
      .ro-fp-modal-box {
        width: 100%;
        max-width: 440px;
        max-height: calc(100vh - 24px);
        max-height: calc(100dvh - 24px);
        display: flex;
        flex-direction: column;
        border-radius: 4px;
        overflow: hidden;
        color: var(--text, #1b1b1b);
        background: var(--face, #f4f6fb);
        border: 1px solid var(--edge-dark, #5a6782);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
        font-size: 12px;
      }
      .ro-fp-modal-box > .xp-title {
        flex-shrink: 0;
      }
      .ro-fp-modal-box.ro-fp-modal-wide {
        max-width: 520px;
      }
      .ro-fp-modal-body {
        padding: 10px 12px;
        display: flex;
        flex-direction: column;
        gap: 8px;
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
      }
      .ro-fp-modal-body > :not(.ro-fp-modal-list) {
        flex-shrink: 0;
      }
      .ro-fp-modal-opt {
        display: flex;
        align-items: flex-start;
        gap: 6px;
        padding: 6px 8px;
        border: 1px solid var(--edge-mid, #b4c0da);
        background: var(--face-2, #ffffff);
        border-radius: 3px;
        font-size: 12px;
        line-height: 1.35;
        cursor: pointer;
        user-select: none;
      }
      .ro-fp-modal-opt input[type="checkbox"] {
        margin-top: 2px;
        cursor: pointer;
      }
      .ro-fp-modal-opt-col {
        flex-direction: column;
        align-items: stretch;
        gap: 6px;
        cursor: default;
      }
      .ro-fp-modal-opt-row {
        display: flex;
        align-items: center;
        gap: 6px;
        cursor: pointer;
      }
      .ro-fp-modal-opt-row input[type="checkbox"] {
        margin-top: 0;
        cursor: pointer;
      }
      .ro-fp-modal-subrow {
        display: flex;
        align-items: center;
        gap: 6px;
        padding-left: 20px;
        font-size: 11px;
        color: var(--text-dim, #6b7080);
      }
      .ro-fp-modal-select {
        flex: 1;
        min-width: 0;
        padding: 3px 6px;
        font-size: 11px;
        color: var(--text, #1b1b1b);
        background: var(--face-2, #ffffff);
        border: 1px solid var(--edge-mid, #b4c0da);
        border-radius: 2px;
      }
      .ro-fp-modal-select:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
      .ro-fp-modal-list {
        flex: 0 1 auto;
        min-height: 96px;
        max-height: 440px;
        overflow-y: auto;
        border: 1px solid var(--edge-mid, #b4c0da);
        background: var(--face-2, #ffffff);
        border-radius: 3px;
        padding: 4px;
      }
      .ro-fp-char-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 5px 6px;
        border-bottom: 1px solid var(--face-dark, #dfe6f4);
        font-size: 12px;
      }
      .ro-fp-char-row:last-child {
        border-bottom: none;
      }
      .ro-fp-char-row-disabled {
        opacity: 0.55;
        background: rgba(128, 128, 128, 0.08);
      }
      .ro-fp-char-row-changed {
        background: rgba(59, 130, 246, 0.09);
      }
      .ro-fp-char-row-disabled .ro-fp-char-label {
        cursor: not-allowed;
      }
      .ro-fp-char-label {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        flex: 1;
        cursor: pointer;
      }
      .ro-fp-char-info {
        display: flex;
        flex-direction: column;
        gap: 1px;
        min-width: 0;
        flex: 1;
      }
      .ro-fp-char-title {
        font-weight: 500;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .ro-fp-char-sub {
        font-size: 11px;
        color: var(--text-dim, #6b7080);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .ro-fp-profile-cell {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 2px;
        flex-shrink: 0;
        width: 210px;
        max-width: 56%;
      }
      .ro-fp-profile-select {
        width: 100%;
        min-width: 0;
        padding: 3px 6px;
        font-size: 12px;
        color: var(--text, #1b1b1b);
        background: var(--face-2, #ffffff);
        border: 1px solid var(--edge-mid, #b4c0da);
        border-radius: 2px;
      }
      .ro-fp-profile-select:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
      html.night .ro-fp-modal-select,
      html.night .ro-fp-profile-select {
        color: var(--text, #dde2ec);
        background: var(--face-2, #232834);
        border-color: var(--edge-mid, #465068);
      }
      .ro-fp-char-meta {
        font-size: 11px;
        color: var(--text-dim, #6b7080);
        white-space: nowrap;
      }
      .ro-fp-char-warn {
        color: var(--danger, #dc2626);
        font-weight: 600;
      }
      .ro-fp-char-ok {
        color: #16a34a;
        font-weight: 600;
      }
      html.night .ro-fp-char-ok {
        color: #4ade80;
      }
      .ro-fp-char-accent {
        color: #2563eb;
        font-weight: 600;
      }
      html.night .ro-fp-char-accent {
        color: #60a5fa;
      }
      .ro-fp-modal-head-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }
      .ro-fp-modal-head-row > span:first-child {
        flex: 1 1 200px;
        min-width: 0;
      }
      .ro-fp-char-row-sort {
        flex-direction: column;
        align-items: stretch;
        gap: 6px;
      }
      .ro-fp-sort-head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 8px;
      }
      .ro-fp-sort-reset {
        flex-shrink: 0;
        font-size: 11px;
        padding: 2px 7px;
        cursor: pointer;
      }
      .ro-fp-sort-list {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .ro-fp-sort-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        padding: 3px 6px;
        border: 1px solid var(--edge-mid, #b4c0da);
        border-radius: 3px;
        background: var(--face, #ffffff);
      }
      html.night .ro-fp-sort-item {
        background: var(--face, #1c202b);
        border-color: var(--edge-mid, #465068);
      }
      .ro-fp-sort-idx {
        font-size: 11px;
        color: var(--text-dim, #6b7080);
        min-width: 18px;
        text-align: right;
        font-variant-numeric: tabular-nums;
      }
      .ro-fp-sort-name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 12px;
      }
      .ro-fp-sort-actions {
        display: flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
      }
      .ro-fp-sort-btn {
        min-width: 26px;
        height: 22px;
        padding: 0 6px;
        font-size: 11px;
        line-height: 1;
        cursor: pointer;
      }
      .ro-fp-sort-btn:disabled {
        opacity: 0.35;
        cursor: not-allowed;
      }
      .ro-fp-sort-head-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .ro-fp-backup-banner {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
        padding: 7px 9px;
        border: 1px solid #d97706;
        border-radius: 3px;
        background: rgba(245, 158, 11, 0.14);
        font-size: 12px;
      }
      html.night .ro-fp-backup-banner {
        border-color: #f59e0b;
        background: rgba(245, 158, 11, 0.16);
      }
      .ro-fp-backup-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .ro-fp-modal-foot {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 6px;
        padding-top: 2px;
      }
    `;
    document.head.appendChild(style);
  }

  let pickerFilter = CONFIG.onlyMutualByDefault ? 'mutual' : 'all';
  let pickerQuery = '';
  let pickerStatusMsg = '';

  function closeFriendPicker() {
    if (state.pickerEl) {
      state.pickerEl.remove();
      state.pickerEl = null;
    }
    if (state.activeBtn) {
      state.activeBtn.textContent = CONFIG.buttonText;
      state.activeBtn = null;
    }
    document.removeEventListener('keydown', onPickerKeyDown);
  }

  function onPickerKeyDown(e) {
    if (e.key === 'Escape') {
      closeFriendPicker();
    }
  }

  function focusTradeSubmit(inputEl) {
    if (!inputEl) return;
    const form = inputEl.closest('form');
    if (!form) return;
    const submitBtn = form.querySelector('button[type="submit"]');
    if (!submitBtn) return;
    const prevOutline = submitBtn.style.outline;
    const prevTransition = submitBtn.style.transition;
    submitBtn.style.transition = 'outline 0.2s ease';
    submitBtn.style.outline = '2px solid #2563eb';
    setTimeout(() => {
      submitBtn.style.outline = prevOutline;
      submitBtn.style.transition = prevTransition;
    }, 1500);
    if (!submitBtn.disabled) {
      setTimeout(() => submitBtn.focus({ preventScroll: true }), 80);
    }
  }

  function pickFriend(friendName) {
    if (!state.activeInput) return;
    saveRecent(friendName);
    setReactInputValue(state.activeInput, friendName);
    const inputRef = state.activeInput;
    const ctx = state.activeContext;
    closeFriendPicker();
    if (ctx === 'trade') {
      focusTradeSubmit(inputRef);
    } else {
      focusItemsSection(inputRef);
    }
  }

  function getMergedFriendList() {
    const byName = new Map();
    state.friends.forEach((f) => {
      if (f && f.name) byName.set(f.name, { ...f });
    });
    // 也把手動最近寄送/交易過且不在 API 名單的保留（若使用者還沒載入到名單）
    if (byName.size === 0 && CONFIG.rememberRecent) {
      state.recent.forEach((name, idx) => {
        byName.set(name, { id: -5000 - idx, name, mutual: true, online: false, fromRecent: true });
      });
    }
    const list = Array.from(byName.values());
    const isTrade = state.activeContext === 'trade';
    list.sort((a, b) => {
      const aFav = CONFIG.enableFavorites && state.favorites.has(a.name) ? 1 : 0;
      const bFav = CONFIG.enableFavorites && state.favorites.has(b.name) ? 1 : 0;
      if (aFav !== bFav) return bFav - aFav;
      if (isTrade) {
        if (a.online !== b.online) return a.online ? -1 : 1;
      } else {
        if (a.mutual !== b.mutual) return a.mutual ? -1 : 1;
      }
      const aRec = CONFIG.rememberRecent ? state.recent.indexOf(a.name) : -1;
      const bRec = CONFIG.rememberRecent ? state.recent.indexOf(b.name) : -1;
      if (aRec !== -1 || bRec !== -1) {
        if (aRec === -1) return 1;
        if (bRec === -1) return -1;
        return aRec - bRec;
      }
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-Hant');
    });
    return list;
  }

  function renderPickerBody() {
    if (!state.pickerEl) return;
    const listEl = state.pickerEl.querySelector('[data-ro-fp-list]');
    const statusEl = state.pickerEl.querySelector('[data-ro-fp-status]');
    const tabBtns = state.pickerEl.querySelectorAll('[data-ro-fp-tab]');
    if (!listEl) return;

    tabBtns.forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-ro-fp-tab') === pickerFilter);
    });

    const q = pickerQuery.trim().toLowerCase();
    const all = getMergedFriendList();
    const filtered = all.filter((f) => {
      if (pickerFilter === 'mutual' && !f.mutual) return false;
      if (pickerFilter === 'online' && !f.online) return false;
      if (q && !f.name.toLowerCase().includes(q)) return false;
      return true;
    });

    const isTrade = state.activeContext === 'trade';
    if (statusEl) {
      if (isTrade) {
        const onlineCount = all.filter((f) => f.online).length;
        statusEl.textContent = pickerStatusMsg || ('共 ' + all.length + ' 位好友 · 目前線上 ' + onlineCount + ' 位（交易不限互為好友）');
      } else {
        const mutualCount = all.filter((f) => f.mutual).length;
        statusEl.textContent = pickerStatusMsg || ('共 ' + all.length + ' 位好友 · 可寄送（互為好友）' + mutualCount + ' 位');
      }
    }

    listEl.innerHTML = '';
    if (filtered.length === 0) {
      const emptyLi = document.createElement('li');
      emptyLi.style.padding = '14px 10px';
      emptyLi.style.textAlign = 'center';
      emptyLi.className = 'ro-fp-meta';
      emptyLi.textContent = all.length === 0
        ? '尚未讀取到好友名單，請點擊「同步名單」或先開啟一次遊戲內的好友頁籤。'
        : '找不到符合條件的好友。';
      listEl.appendChild(emptyLi);
      return;
    }

    filtered.forEach((friend) => {
      const li = document.createElement('li');
      li.className = 'ro-fp-item';

      if (CONFIG.enableFavorites) {
        const starBtn = document.createElement('button');
        starBtn.type = 'button';
        const isStarred = state.favorites.has(friend.name);
        starBtn.className = 'ro-fp-star' + (isStarred ? ' starred' : '');
        starBtn.title = isStarred ? '取消置頂' : '置頂常用好友';
        starBtn.textContent = isStarred ? '★' : '☆';
        starBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (state.favorites.has(friend.name)) state.favorites.delete(friend.name);
          else state.favorites.add(friend.name);
          saveFavorites();
          renderPickerBody();
        });
        li.appendChild(starBtn);
      }

      const pickBtn = document.createElement('button');
      pickBtn.type = 'button';
      pickBtn.className = 'ro-fp-item-btn';
      const canPick = isTrade ? true : Boolean(friend.mutual);
      pickBtn.disabled = !canPick;

      const dot = document.createElement('span');
      dot.textContent = '●';
      dot.style.color = friend.online ? '#22c55e' : '#64748b';
      dot.style.fontSize = '10px';
      if (!canPick) dot.style.opacity = '0.55';

      const nameSpan = document.createElement('span');
      nameSpan.style.flex = '1';
      nameSpan.style.fontWeight = '600';
      nameSpan.textContent = friend.name;
      if (!canPick) nameSpan.style.opacity = '0.55';

      const metaSpan = document.createElement('span');
      metaSpan.className = 'ro-fp-meta';
      const recentMark = CONFIG.rememberRecent && state.recent.includes(friend.name) ? '最近 · ' : '';
      if (friend.fromRecent) {
        metaSpan.textContent = '最近紀錄';
      } else if (isTrade) {
        metaSpan.textContent = recentMark + (friend.online ? '線上 · 可交易' : '離線') + (friend.mutual ? ' · 互為好友' : '');
      } else {
        const prefixSpan = document.createElement('span');
        prefixSpan.textContent = recentMark + (friend.online ? '線上' : '離線') + ' · ';
        if (!canPick) prefixSpan.style.opacity = '0.65';
        const statusSpan = document.createElement('span');
        if (friend.mutual) {
          statusSpan.textContent = '互為好友';
        } else {
          statusSpan.textContent = '單向（不可寄）';
          statusSpan.className = 'ro-fp-unilateral-warn';
        }
        metaSpan.appendChild(prefixSpan);
        metaSpan.appendChild(statusSpan);
      }

      pickBtn.appendChild(dot);
      pickBtn.appendChild(nameSpan);
      pickBtn.appendChild(metaSpan);

      pickBtn.addEventListener('click', () => {
        if (!canPick) return;
        pickFriend(friend.name);
      });

      li.appendChild(pickBtn);
      listEl.appendChild(li);
    });
  }

  function wirePickerControls(containerEl) {
    const closeBtn = containerEl.querySelector('[data-ro-fp-close]');
    if (closeBtn) closeBtn.addEventListener('click', closeFriendPicker);

    const searchInput = containerEl.querySelector('[data-ro-fp-search]');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        pickerQuery = e.target.value;
        renderPickerBody();
      });
      setTimeout(() => searchInput.focus(), 30);
    }

    containerEl.querySelectorAll('[data-ro-fp-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        pickerFilter = btn.getAttribute('data-ro-fp-tab') || 'all';
        renderPickerBody();
      });
    });

    const refreshBtn = containerEl.querySelector('[data-ro-fp-refresh]');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', async () => {
        refreshBtn.disabled = true;
        refreshBtn.textContent = '同步中…';
        pickerStatusMsg = '正在從伺服器同步最新好友名單…';
        renderPickerBody();
        const result = await refreshFriendsFromApi();
        refreshBtn.disabled = false;
        refreshBtn.textContent = '同步名單';
        if (result.ok) {
          pickerStatusMsg = '已同步 ' + result.count + ' 位好友。';
        } else {
          pickerStatusMsg = '無法自動同步（請先開啟一次遊戲「好友」頁籤後再試）。';
        }
        renderPickerBody();
      });
    }
  }

  async function openFriendPicker(targetInput, triggerBtn, context) {
    ensureModalStyles();

    // 若已展開同一份內嵌面板，再按一次按鈕即收合
    if (state.pickerEl && state.activeInput === targetInput) {
      closeFriendPicker();
      return;
    }

    closeFriendPicker();
    scrapeFriendsFromDom();

    state.activeInput = targetInput;
    state.activeBtn = triggerBtn;
    state.activeContext = context || 'mail';
    pickerFilter = state.activeContext === 'trade'
      ? 'all'
      : (CONFIG.onlyMutualByDefault ? 'mutual' : 'all');
    pickerQuery = '';
    pickerStatusMsg = '';

    const headingLabel = state.activeContext === 'trade'
      ? '點選好友直接填入交易對象'
      : '點選好友直接填入寄件人';

    const anchorEl = state.activeContext === 'trade'
      ? (targetInput.closest('form') || targetInput)
      : (targetInput.closest('label') || targetInput);
    const panel = document.createElement('div');
    panel.className = 'ro-fp-inline-panel xp-sunken';
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', '好友選擇清單');

    panel.innerHTML = `
      <div class="ro-fp-inline-head">
        <span>${headingLabel}</span>
      </div>
      <div class="ro-fp-row">
        <input type="text" data-ro-fp-search class="xp-input ro-fp-input" placeholder="搜尋好友名稱…" />
        <button type="button" data-ro-fp-refresh class="xp-btn small">同步名單</button>
      </div>
      <div class="ro-fp-tabs">
        <button type="button" class="ro-fp-tab" data-ro-fp-tab="all">全部好友</button>
        <button type="button" class="ro-fp-tab" data-ro-fp-tab="mutual">僅互為好友</button>
        <button type="button" class="ro-fp-tab" data-ro-fp-tab="online">線上中</button>
      </div>
      <ul class="ro-fp-list" data-ro-fp-list></ul>
      <div class="ro-fp-meta" data-ro-fp-status></div>
    `;

    anchorEl.insertAdjacentElement('afterend', panel);
    state.pickerEl = panel;
    if (triggerBtn) triggerBtn.textContent = '收起好友';
    document.addEventListener('keydown', onPickerKeyDown);
    wirePickerControls(panel);
    renderPickerBody();

    // 若快取超過 30 秒，背景靜默更新一次最新線上與互為好友狀態
    if (state.characterId && Date.now() - state.lastFetchedAt > 30000) {
      refreshFriendsFromApi().then((res) => {
        if (res.ok && state.pickerEl) renderPickerBody();
      });
    }
  }

  function attachPickerButton(input, context) {
    input.dataset.roFriendPickerAttached = '1';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'xp-btn small';
    btn.setAttribute('data-ro-friend-picker-btn', context);
    btn.textContent = CONFIG.buttonText;
    btn.style.marginLeft = context === 'trade' ? '0' : '4px';
    btn.style.whiteSpace = 'nowrap';
    btn.style.flexShrink = '0';
    btn.title = context === 'trade'
      ? '展開好友名單並快速填入交易對象'
      : '在好友寄送框內展開好友名單並填入名稱';

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openFriendPicker(input, btn, context);
    });

    input.insertAdjacentElement('afterend', btn);
  }

  const RE_DOM_HP = /^HP(?:\s*[:：])?\s*([\d,]+(?:\.\d+)?)\s*\/\s*([\d,]+(?:\.\d+)?)(?:\s|$|[（(])/i;
  const RE_DOM_SP = /^SP(?:\s*[:：])?\s*([\d,]+(?:\.\d+)?)\s*\/\s*([\d,]+(?:\.\d+)?)(?:\s|$|[（(])/i;
  const RE_DOM_WEIGHT = /^負重(?:\s*[:：])?\s*([\d,.]+)\s*\/\s*([\d,.]+)(?:\s*[（(]\s*([\d.]+)%[）)])?/;
  const RE_DOM_ZENY = /^Zeny\s*[:：]\s*([\d,]+)/i;

  function tryReadVitalNode(el, regex) {
    if (!el || !el.isConnected) return null;
    const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!txt || txt.length > 64) return null;
    return txt.match(regex);
  }

  function scrapeVitalsFromDom(force) {
    if (!document.body) return false;
    const needHp = !state.sseVitalsSeen.hp;
    const needSp = !state.sseVitalsSeen.sp;
    const needWeight = !state.sseVitalsSeen.weight;
    const needZeny = !state.sseVitalsSeen.zeny;
    if (!needHp && !needSp && !needWeight && !needZeny) return false;

    const now = Date.now();
    if (!force && now - state.lastDomScrapeAt < 500) return false;
    state.lastDomScrapeAt = now;

    let foundHp = null;
    let foundSp = null;
    let foundWeight = null;
    let foundZeny = null;

    if (needHp) {
      const m = tryReadVitalNode(state.domVitalNodes.hpEl, RE_DOM_HP);
      if (m) {
        foundHp = { hp: Number(m[1].replace(/,/g, '')), hpMax: Number(m[2].replace(/,/g, '')) };
      }
    }
    if (needSp) {
      const m = tryReadVitalNode(state.domVitalNodes.spEl, RE_DOM_SP);
      if (m) {
        foundSp = { sp: Number(m[1].replace(/,/g, '')), spMax: Number(m[2].replace(/,/g, '')) };
      }
    }
    if (needWeight) {
      const m = tryReadVitalNode(state.domVitalNodes.weightEl, RE_DOM_WEIGHT);
      if (m) {
        const w = Number(m[1].replace(/,/g, ''));
        const wMax = Number(m[2].replace(/,/g, ''));
        foundWeight = {
          weight: w,
          weightMax: wMax,
          weightPercent: m[3] !== undefined ? Number(m[3]) : (wMax > 0 ? (w / wMax) * 100 : null),
        };
      }
    }
    if (needZeny) {
      const m = tryReadVitalNode(state.domVitalNodes.zenyEl, RE_DOM_ZENY);
      if (m) {
        foundZeny = Number(m[1].replace(/,/g, ''));
      }
    }

    const stillMissing =
      (needHp && !foundHp) ||
      (needSp && !foundSp) ||
      (needWeight && !foundWeight) ||
      (needZeny && foundZeny === null);

    if (stillMissing) {
      const nodes = document.querySelectorAll('span, div, p');
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        if (el.children.length > 2) continue;
        if (el.closest('[data-ro-title-hud="1"]')) continue;
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length > 64) continue;

        if (needHp && !foundHp && /^HP(?:\s*[:：])?\s*[\d,]/i.test(txt)) {
          const m = txt.match(RE_DOM_HP);
          if (m) {
            foundHp = { hp: Number(m[1].replace(/,/g, '')), hpMax: Number(m[2].replace(/,/g, '')) };
            state.domVitalNodes.hpEl = el;
          }
        } else if (needSp && !foundSp && /^SP(?:\s*[:：])?\s*[\d,]/i.test(txt)) {
          const m = txt.match(RE_DOM_SP);
          if (m) {
            foundSp = { sp: Number(m[1].replace(/,/g, '')), spMax: Number(m[2].replace(/,/g, '')) };
            state.domVitalNodes.spEl = el;
          }
        } else if (needWeight && !foundWeight && txt.startsWith('負重')) {
          const m = txt.match(RE_DOM_WEIGHT);
          if (m) {
            const w = Number(m[1].replace(/,/g, ''));
            const wMax = Number(m[2].replace(/,/g, ''));
            foundWeight = {
              weight: w,
              weightMax: wMax,
              weightPercent: m[3] !== undefined ? Number(m[3]) : (wMax > 0 ? (w / wMax) * 100 : null),
            };
            state.domVitalNodes.weightEl = el;
          }
        } else if (needZeny && foundZeny === null && /^Zeny\s*[:：]/i.test(txt)) {
          const m = txt.match(RE_DOM_ZENY);
          if (m) {
            foundZeny = Number(m[1].replace(/,/g, ''));
            state.domVitalNodes.zenyEl = el;
          }
        }

        if (
          (!needHp || foundHp) &&
          (!needSp || foundSp) &&
          (!needWeight || foundWeight) &&
          (!needZeny || foundZeny !== null)
        ) {
          break;
        }
      }
    }

    if (foundHp || foundSp || foundWeight || foundZeny !== null) {
      const prev = state.vitals || {};
      state.vitals = {
        hp: foundHp ? foundHp.hp : prev.hp ?? null,
        hpMax: foundHp ? foundHp.hpMax : prev.hpMax ?? null,
        sp: foundSp ? foundSp.sp : prev.sp ?? null,
        spMax: foundSp ? foundSp.spMax : prev.spMax ?? null,
        weight: foundWeight ? foundWeight.weight : prev.weight ?? null,
        weightMax: foundWeight ? foundWeight.weightMax : prev.weightMax ?? null,
        weightPercent: foundWeight ? foundWeight.weightPercent : prev.weightPercent ?? null,
        zeny: foundZeny !== null ? foundZeny : prev.zeny ?? null,
      };
      return true;
    }
    return false;
  }

  function findMainTitleBar() {
    const bars = document.querySelectorAll('.xp-window > .xp-title');
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      const win = bar.parentElement;
      const caption = bar.querySelector('.caption');
      if (!win || !caption) continue;
      if (win.querySelector('nav.xp-menubar') || (caption.textContent || '').includes('P文字冒險Q') || (caption.textContent || '').includes('RO放置仙境')) {
        return { bar, caption };
      }
    }
    return null;
  }

  function formatNumber(n) {
    if (typeof n !== 'number' || Number.isNaN(n)) return '--';
    return n.toLocaleString();
  }

  function updateTitleHud() {
    if (!document.body) return;
    const found = findMainTitleBar();
    if (!found) {
      if (state.wasInCharacter && !document.querySelector('div[role="log"][aria-label="聊天訊息"]')) {
        resetLiveSessionOnLogout();
      }
      return;
    }
    const { bar, caption } = found;
    const captionText = (caption.textContent || '').trim();
    const inCharacter = captionText.includes('Lv.') || captionText.includes('[');

    if (!inCharacter) {
      const hudOld = bar.querySelector('[data-ro-title-hud="1"]');
      if (hudOld) hudOld.remove();
      bar.removeAttribute('data-ro-titlebar-wrapped');
      caption.style.flex = '';
      if (state.wasInCharacter) {
        resetLiveSessionOnLogout();
      }
      return;
    }

    state.wasInCharacter = true;

    if (!CONFIG.enableTitleHud) return;
    ensureModalStyles();

    function ensureHudSlots(targetHud) {
      if (targetHud.__roSlots) return targetHud.__roSlots;
      targetHud.replaceChildren();
      const loadingEl = document.createElement('span');
      loadingEl.style.opacity = '0.75';
      loadingEl.textContent = 'HP / SP / 負重 / Zeny 同步中…';

      const hpEl = document.createElement('span');
      const spEl = document.createElement('span');
      const weightEl = document.createElement('span');
      const zenyEl = document.createElement('span');

      hpEl.style.display = 'none';
      spEl.style.display = 'none';
      weightEl.style.display = 'none';
      zenyEl.style.display = 'none';

      targetHud.appendChild(loadingEl);
      targetHud.appendChild(hpEl);
      targetHud.appendChild(spEl);
      targetHud.appendChild(weightEl);
      targetHud.appendChild(zenyEl);

      targetHud.__roSlots = { loadingEl, hpEl, spEl, weightEl, zenyEl };
      return targetHud.__roSlots;
    }

    let hud = bar.querySelector('[data-ro-title-hud="1"]');
    if (bar.getAttribute('data-ro-titlebar-wrapped') !== '1') {
      bar.setAttribute('data-ro-titlebar-wrapped', '1');
    }
    if (caption.style.flex !== '1 1 auto') caption.style.flex = '1 1 auto';
    if (caption.style.minWidth !== '0px' && caption.style.minWidth !== '0') caption.style.minWidth = '0';

    if (!hud) {
      hud = document.createElement('span');
      hud.setAttribute('data-ro-title-hud', '1');
      hud.className = 'ro-fp-title-hud';
      hud.title = '即時同步角色 HP、SP、負重與現金 Zeny（點擊可手動刷新）';
      hud.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (state.characterId) {
          await refreshSnapshotFromApi();
        }
        if (scrapeVitalsFromDom(true)) {
          updateTitleHud();
        }
      });
      caption.insertAdjacentElement('afterend', hud);
    }

    try {
      if (typeof getComputedStyle === 'function') {
        const capStyle = getComputedStyle(caption);
        if (capStyle.fontSize && hud.style.fontSize !== capStyle.fontSize) {
          hud.style.fontSize = capStyle.fontSize;
        }
        if (capStyle.lineHeight && hud.style.lineHeight !== capStyle.lineHeight) {
          hud.style.lineHeight = capStyle.lineHeight;
        }
      }
    } catch (_) {}

    const slots = ensureHudSlots(hud);

    if (!state.vitals && state.characterId && !state.triedInitialSnapshotFetch) {
      state.triedInitialSnapshotFetch = true;
      refreshSnapshotFromApi();
    }

    if (
      !state.sseVitalsSeen.hp ||
      !state.sseVitalsSeen.sp ||
      !state.sseVitalsSeen.weight ||
      !state.sseVitalsSeen.zeny
    ) {
      scrapeVitalsFromDom(!state.vitals);
    }

    const v = state.vitals;
    if (!v || (v.hp === null && v.sp === null && v.weight === null && v.zeny === null)) {
      if (slots.loadingEl.style.display !== '') slots.loadingEl.style.display = '';
      if (slots.hpEl.style.display !== 'none') slots.hpEl.style.display = 'none';
      if (slots.spEl.style.display !== 'none') slots.spEl.style.display = 'none';
      if (slots.weightEl.style.display !== 'none') slots.weightEl.style.display = 'none';
      if (slots.zenyEl.style.display !== 'none') slots.zenyEl.style.display = 'none';
      return;
    }

    const pct = typeof v.weightPercent === 'number'
      ? Math.floor(v.weightPercent)
      : v.weight !== null && v.weightMax
        ? Math.floor((v.weight / v.weightMax) * 100)
        : 0;

    let weightClass = '';
    if (CONFIG.hudHighlightOverweight) {
      if (pct >= 90) weightClass = 'ro-fp-weight-danger';
      else if (pct >= 50) weightClass = 'ro-fp-weight-warn';
    }

    const hpStr = v.hp !== null && v.hpMax !== null
      ? 'HP ' + String(Math.floor(v.hp)) + ' / ' + String(Math.floor(v.hpMax))
      : 'HP -- / --';
    const spStr = v.sp !== null && v.spMax !== null
      ? 'SP ' + String(Math.floor(v.sp)) + ' / ' + String(Math.floor(v.spMax))
      : 'SP -- / --';
    const weightStr = v.weight !== null && v.weightMax !== null
      ? '負重 ' + String(v.weight) + ' / ' + String(v.weightMax) + '（' + pct + '%）'
      : '負重 --';
    const zenyStr = v.zeny !== null ? 'Zeny : ' + formatNumber(v.zeny) : 'Zeny : --';

    if (slots.loadingEl.style.display !== 'none') slots.loadingEl.style.display = 'none';
    if (slots.hpEl.style.display !== '') slots.hpEl.style.display = '';
    if (slots.spEl.style.display !== '') slots.spEl.style.display = '';
    if (slots.weightEl.style.display !== '') slots.weightEl.style.display = '';
    if (slots.zenyEl.style.display !== '') slots.zenyEl.style.display = '';

    if (slots.hpEl.textContent !== hpStr) slots.hpEl.textContent = hpStr;
    if (slots.spEl.textContent !== spStr) slots.spEl.textContent = spStr;
    if (slots.weightEl.className !== weightClass) slots.weightEl.className = weightClass;
    if (slots.weightEl.textContent !== weightStr) slots.weightEl.textContent = weightStr;
    if (slots.zenyEl.textContent !== zenyStr) slots.zenyEl.textContent = zenyStr;
  }

  const NATIVE_TAB_MAP = {
    全部: 'all',
    一般: 'map',
    好友: 'friend',
    組隊: 'party',
    公會: 'guild',
    密語: 'whisper',
  };

  function isBroadcastLineEl(el) {
    const raw = (el.textContent || '').trim();
    const body = raw.replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, '');
    return body.startsWith('【全服廣播】') || body.startsWith('【公告】');
  }








  function syncChatWindow(toolbar, logWindow) {
    if (!toolbar || !logWindow) return;
    if (logWindow.__roSyncing) return;
    logWindow.__roSyncing = true;
    try {
      const broadcastBtn = toolbar.querySelector('[data-ro-chat-broadcast-tab="1"]');
      const allBtn = toolbar.querySelector('[data-ro-native-chat-tab="all"]');
      if (broadcastBtn) {
        broadcastBtn.setAttribute('aria-pressed', state.chatBroadcastTabActive ? 'true' : 'false');
      }
      if (allBtn && state.chatBroadcastTabActive) {
        allBtn.setAttribute('aria-pressed', 'false');
      }

      const activeViewChannel = state.chatBroadcastTabActive ? 'broadcast' : state.activeNativeChannel;
      logWindow.dataset.roChannel = activeViewChannel;
      logWindow.dataset.roFilterBroadcast = state.filterBroadcast ? '1' : '0';

      let reactEmptyPlaceholder = null;
      let visibleCount = 0;

      const children = Array.from(logWindow.children);
      children.forEach((child) => {
        if (child.hasAttribute('data-ro-chat-empty')) return;
        if (!child.classList.contains('log-line')) return;
        if (child.classList.contains('t-dim')) {
          reactEmptyPlaceholder = child;
          return;
        }

        const isBroadcast = isBroadcastLineEl(child);
        const broadcastFlag = isBroadcast ? '1' : '0';
        if (child.dataset.roIsBroadcast !== broadcastFlag) {
          child.dataset.roIsBroadcast = broadcastFlag;
        }

        let shouldHide = false;
        if (state.chatBroadcastTabActive) {
          shouldHide = !isBroadcast;
        } else if (state.filterBroadcast && isBroadcast) {
          shouldHide = true;
        }

        child.classList.toggle('ro-fp-hidden-line', shouldHide);
        if (!shouldHide) visibleCount++;
      });

      if (reactEmptyPlaceholder) {
        reactEmptyPlaceholder.classList.toggle(
          'ro-fp-hidden-line',
          state.chatBroadcastTabActive,
        );
      }

      let customEmpty = logWindow.querySelector('[data-ro-chat-empty="1"]');
      if (state.chatBroadcastTabActive && visibleCount === 0) {
        if (!customEmpty) {
          customEmpty = document.createElement('div');
          customEmpty.setAttribute('data-ro-chat-empty', '1');
          customEmpty.className = 'log-line t-dim';
          customEmpty.textContent = '（目前沒有廣播訊息。）';
          logWindow.appendChild(customEmpty);
        }
      } else if (customEmpty) {
        customEmpty.remove();
      }
    } finally {
      logWindow.__roSyncing = false;
    }
  }

  function scheduleChatSync(toolbar, logWindow) {
    if (!toolbar || !logWindow) return;
    if (logWindow.__roSyncRafPending) return;
    logWindow.__roSyncRafPending = true;
    requestAnimationFrame(() => {
      logWindow.__roSyncRafPending = false;
      if (toolbar.isConnected && logWindow.isConnected) {
        syncChatWindow(toolbar, logWindow);
      }
    });
  }

  let allChatSyncRafPending = false;
  function scheduleAllChatSync() {
    if (!document.body) return;
    if (allChatSyncRafPending) return;
    allChatSyncRafPending = true;
    requestAnimationFrame(() => {
      allChatSyncRafPending = false;
      syncAllChatWindows();
    });
  }

  function syncAllChatWindows() {
    if (!document.body) return;
    const toolbars = document.querySelectorAll('div[role="toolbar"][aria-label="聊天頻道篩選"]');
    toolbars.forEach((toolbar) => {
      const container = toolbar.parentElement;
      const logWindow = container ? container.querySelector('div[role="log"][aria-label="聊天訊息"]') : null;
      if (logWindow) syncChatWindow(toolbar, logWindow);
    });
  }

  function enhanceChatPanel() {
    if (!document.body) return;
    const toolbars = document.querySelectorAll('div[role="toolbar"][aria-label="聊天頻道篩選"]');
    toolbars.forEach((toolbar) => {
      const container = toolbar.parentElement;
      const logWindow = container ? container.querySelector('div[role="log"][aria-label="聊天訊息"]') : null;
      if (!logWindow) return;

      ensureModalStyles();

      const buttons = Array.from(toolbar.querySelectorAll('button'));
      let whisperBtn = null;
      let allBtn = null;
      let clearBtn = null;
      let alertSettingBtn = null;
      let tabBtnClass = 'xp-btn small';

      buttons.forEach((btn) => {
        if (btn.getAttribute('data-ro-chat-broadcast-tab') === '1') return;
        const label = (btn.textContent || '').trim();
        const channelId = NATIVE_TAB_MAP[label];
        if (channelId) {
          btn.setAttribute('data-ro-native-chat-tab', channelId);
          tabBtnClass = btn.className || 'xp-btn small';
          if (channelId === 'all') allBtn = btn;
          if (channelId === 'whisper') whisperBtn = btn;
        } else if (label === '清除') {
          clearBtn = btn;
        } else if (label === '提示設定') {
          alertSettingBtn = btn;
        }
      });

      if (toolbar.dataset.roChatEnhanced === '1') {
        const existingFilterCb = toolbar.querySelector('[data-ro-chat-filter-broadcast="1"]');
        const existingFilterLabel = existingFilterCb ? existingFilterCb.closest('label') : null;
        if (clearBtn && existingFilterLabel && existingFilterLabel.nextElementSibling !== clearBtn) {
          clearBtn.insertAdjacentElement('beforebegin', existingFilterLabel);
        }
        syncChatWindow(toolbar, logWindow);
        return;
      }

      toolbar.dataset.roChatEnhanced = '1';

      buttons.forEach((btn) => {
        const label = (btn.textContent || '').trim();
        const channelId = NATIVE_TAB_MAP[label];
        if (channelId) {
          if (btn.getAttribute('aria-pressed') === 'true') {
            state.activeNativeChannel = channelId;
          }
          btn.addEventListener('click', () => {
            state.chatBroadcastTabActive = false;
            state.activeNativeChannel = channelId;
            const bTab = toolbar.querySelector('[data-ro-chat-broadcast-tab="1"]');
            if (bTab) bTab.setAttribute('aria-pressed', 'false');
            if (channelId === 'all' && allBtn) {
              allBtn.setAttribute('aria-pressed', 'true');
            }
            logWindow.dataset.roChannel = channelId;
            requestAnimationFrame(() => syncChatWindow(toolbar, logWindow));
          });
        }
      });

      // 新增「廣播」分類分頁於右側
      if (whisperBtn) {
        const broadcastBtn = document.createElement('button');
        broadcastBtn.type = 'button';
        broadcastBtn.className = tabBtnClass;
        broadcastBtn.setAttribute('data-ro-chat-broadcast-tab', '1');
        broadcastBtn.setAttribute('aria-pressed', state.chatBroadcastTabActive ? 'true' : 'false');
        broadcastBtn.textContent = '廣播';
        broadcastBtn.title = '僅顯示廣播與公告訊息（不受過濾廣播勾選影響）';
        broadcastBtn.addEventListener('click', () => {
          if (allBtn && state.activeNativeChannel !== 'all') {
            allBtn.click();
          }
          state.chatBroadcastTabActive = true;
          state.activeNativeChannel = 'all';
          broadcastBtn.setAttribute('aria-pressed', 'true');
          if (allBtn) allBtn.setAttribute('aria-pressed', 'false');
          logWindow.dataset.roChannel = 'broadcast';
          requestAnimationFrame(() => syncChatWindow(toolbar, logWindow));
          setTimeout(() => syncChatWindow(toolbar, logWindow), 50);
        });
        whisperBtn.insertAdjacentElement('afterend', broadcastBtn);
      }

      // 於官方「清除」按鈕左側加入「過濾廣播」勾選框（若尚未找到清除按鈕則先置於提示設定左側或工具列尾端，待清除按鈕出現時自動對齊）
      const filterLabel = document.createElement('label');
      filterLabel.className = 'ro-fp-chat-filter';
      filterLabel.title = '勾選後不顯示於一般／全部等聊天室分頁，但仍保留於「廣播」分類';

      const filterCheckbox = document.createElement('input');
      filterCheckbox.type = 'checkbox';
      filterCheckbox.setAttribute('data-ro-chat-filter-broadcast', '1');
      filterCheckbox.checked = state.filterBroadcast;
      filterCheckbox.addEventListener('change', () => {
        state.filterBroadcast = filterCheckbox.checked;
        try {
          localStorage.setItem(STORAGE_PREFIX + 'filterBroadcast', state.filterBroadcast ? '1' : '0');
        } catch (_) {}
        logWindow.dataset.roFilterBroadcast = state.filterBroadcast ? '1' : '0';
        syncChatWindow(toolbar, logWindow);
      });

      const filterText = document.createElement('span');
      filterText.textContent = '過濾廣播';
      filterLabel.appendChild(filterCheckbox);
      filterLabel.appendChild(filterText);

      if (clearBtn) {
        clearBtn.insertAdjacentElement('beforebegin', filterLabel);
      } else if (alertSettingBtn) {
        alertSettingBtn.insertAdjacentElement('beforebegin', filterLabel);
      } else {
        toolbar.appendChild(filterLabel);
      }

      if (!logWindow.__roObserverAttached) {
        logWindow.__roObserverAttached = true;
        const chatObs = new MutationObserver(() => {
          scheduleChatSync(toolbar, logWindow);
        });
        chatObs.observe(logWindow, { childList: true });
      }

      syncChatWindow(toolbar, logWindow);
    });
  }

  function isEditableElement(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      return !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image'].includes(t);
    }
    return false;
  }

  function findOfflineReportModal(ignorePref) {
    if (!document.body) return null;
    if (!ignorePref && !state.quickCloseOfflineReport) return null;
    const buttons = document.querySelectorAll('button');
    for (let i = 0; i < buttons.length; i++) {
      const btn = buttons[i];
      if (!ignorePref && btn.disabled) continue;
      if ((btn.textContent || '').trim() !== '關閉') continue;
      const btnRect = btn.getBoundingClientRect();
      if (btnRect.width <= 0 || btnRect.height <= 0) continue;

      let cur = btn.parentElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const txt = cur.textContent || '';
        if (
          txt.includes('離開期間報告') &&
          (txt.includes('你離開了') ||
            txt.includes('有效掛機時間') ||
            txt.includes('Base EXP') ||
            txt.includes('結算'))
        ) {
          const rect = cur.getBoundingClientRect();
          const isFullViewport =
            rect.width >= window.innerWidth * 0.96 && rect.height >= window.innerHeight * 0.96;
          if (!isFullViewport) {
            return { modalEl: cur, closeBtn: btn };
          }
        }
        cur = cur.parentElement;
      }
    }
    return null;
  }

  function isNativeActionButtonDisabled(nativeActionBtn) {
    if (!nativeActionBtn) return true;
    if (nativeActionBtn.disabled) return true;
    if (nativeActionBtn.getAttribute('aria-disabled') === 'true') return true;
    try {
      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(nativeActionBtn) : null;
      if (cs && cs.pointerEvents === 'none') return true;
    } catch (_) {}
    return false;
  }

  function getActionButtonsLockReason(nativeActionBtn) {
    if (isNativeActionButtonDisabled(nativeActionBtn)) {
      return {
        locked: true,
        attr: 'data-ro-loading-locked',
        title: '等待官方「開始掛機／停止掛機」按鈕就緒後即可點擊',
      };
    }
    return { locked: false, attr: null, title: '' };
  }

  function triggerOfflineReportClose() {
    const info = state.offlineReport;
    const btn = info.closeBtn;
    if (!btn || !document.body.contains(btn) || btn.disabled) return;
    info.modalEl = null;
    info.closeBtn = null;
    info.pointerDownOutside = false;
    btn.click();
    scheduleScan();
    setTimeout(scheduleScan, 70);
  }

  function attachOfflineReportGlobalListeners() {
    if (state.offlineReport.listenersAttached) return;
    state.offlineReport.listenersAttached = true;

    document.addEventListener(
      'pointerdown',
      (e) => {
        const info = state.offlineReport;
        if (!info.modalEl || !document.body.contains(info.modalEl)) {
          info.pointerDownOutside = false;
          return;
        }
        info.pointerDownOutside = !info.modalEl.contains(e.target);
      },
      true,
    );

    document.addEventListener(
      'click',
      (e) => {
        const info = state.offlineReport;
        if (!state.quickCloseOfflineReport) return;
        if (!info.modalEl || !info.closeBtn) return;
        if (!document.body.contains(info.modalEl) || !document.body.contains(info.closeBtn)) {
          info.modalEl = null;
          info.closeBtn = null;
          return;
        }
        if (e.button !== 0) return;
        if (info.modalEl.contains(e.target)) return;
        if (!info.pointerDownOutside) return;
        try {
          const sel = window.getSelection ? window.getSelection() : null;
          if (sel && String(sel).trim().length > 0 && sel.anchorNode && info.modalEl.contains(sel.anchorNode)) {
            return;
          }
        } catch (_) {}
        e.preventDefault();
        e.stopPropagation();
        triggerOfflineReportClose();
      },
      true,
    );

    document.addEventListener(
      'keydown',
      (e) => {
        const info = state.offlineReport;
        if (!state.quickCloseOfflineReport) return;
        if (!info.modalEl || !info.closeBtn) return;
        if (!document.body.contains(info.modalEl) || !document.body.contains(info.closeBtn)) {
          info.modalEl = null;
          info.closeBtn = null;
          return;
        }
        if (e.isComposing || e.keyCode === 229 || e.repeat) return;
        if (e.altKey || e.ctrlKey || e.metaKey) return;

        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          triggerOfflineReportClose();
          return;
        }

        if (e.key === 'Enter') {
          const activeEl = document.activeElement;
          if (isEditableElement(activeEl)) return;
          if (activeEl && activeEl.tagName === 'BUTTON' && !info.modalEl.contains(activeEl)) return;
          e.preventDefault();
          e.stopPropagation();
          triggerOfflineReportClose();
        }
      },
      true,
    );
  }

  function syncOfflineReportModal() {
    if (!state.quickCloseOfflineReport) {
      state.offlineReport.modalEl = null;
      state.offlineReport.closeBtn = null;
      state.offlineReport.pointerDownOutside = false;
      return;
    }
    const found = findOfflineReportModal(false);
    const info = state.offlineReport;
    if (!found) {
      info.modalEl = null;
      info.closeBtn = null;
      info.pointerDownOutside = false;
      return;
    }
    attachOfflineReportGlobalListeners();
    const isNewModal = info.modalEl !== found.modalEl;
    info.modalEl = found.modalEl;
    info.closeBtn = found.closeBtn;
    if (isNewModal) {
      info.pointerDownOutside = false;
      if (!found.closeBtn.title) {
        found.closeBtn.title = '可按 Enter（非輸入框時）／Esc 或點擊視窗外側關閉';
      }
      if (!isEditableElement(document.activeElement)) {
        try {
          found.closeBtn.focus({ preventScroll: true });
        } catch (_) {}
      }
    }
  }

  function setQuickCloseOfflineReportEnabled(enabled) {
    state.quickCloseOfflineReport = Boolean(enabled);
    try {
      localStorage.setItem(STORAGE_PREFIX + 'quickCloseOfflineReport', state.quickCloseOfflineReport ? '1' : '0');
    } catch (_) {}
    document.querySelectorAll('[data-ro-quick-close-report-opt="1"]').forEach((el) => {
      el.checked = state.quickCloseOfflineReport;
    });
    syncOfflineReportModal();
  }

  function injectGearOptionIntoContainer(menuBox, requireVisibleRow) {
    if (!menuBox) return false;
    const controls = menuBox.querySelectorAll('input[type="checkbox"], [role="checkbox"], [role="switch"]');
    let mvpEntry = null;
    let powerSaveEntry = null;

    for (let i = 0; i < controls.length; i++) {
      const cb = controls[i];
      if (cb.getAttribute('data-ro-quick-close-report-opt') === '1') continue;
      if (cb.getAttribute('data-ro-chat-filter-broadcast') === '1') continue;
      if (cb.closest('.ro-fp-card')) continue;

      let labelTagEl = cb.closest('label');
      if (!labelTagEl && cb.id) {
        try {
          const escId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(cb.id) : cb.id;
          labelTagEl = document.querySelector('label[for="' + escId + '"]');
        } catch (_) {}
      }
      let rowEl = labelTagEl || cb.parentElement;
      if (!rowEl) continue;
      if (labelTagEl && cb.parentElement && !labelTagEl.contains(cb) && cb.parentElement.contains(labelTagEl)) {
        const pTxt = (cb.parentElement.textContent || '').replace(/\s+/g, '');
        if (pTxt.length <= 40) rowEl = cb.parentElement;
      }

      if (requireVisibleRow) {
        const rowRect = rowEl.getBoundingClientRect();
        if (rowRect.width <= 0 || rowRect.height <= 0) continue;
      }

      const txt = (rowEl.textContent || '').replace(/\s+/g, '');
      if (!txt || txt.length > 40) continue;

      let isNativeVisibleCb = false;
      if (requireVisibleRow) {
        const cbRect = cb.getBoundingClientRect();
        isNativeVisibleCb = cb.tagName === 'INPUT' && cbRect.width >= 8 && cbRect.height >= 8;
      } else {
        isNativeVisibleCb = cb.tagName === 'INPUT' && (cb.type || 'checkbox').toLowerCase() === 'checkbox';
      }

      if (txt.includes('MVP') && (txt.includes('提示') || txt.includes('提醒') || txt.includes('通知'))) {
        mvpEntry = { cb, labelTagEl, rowEl, isNativeVisibleCb };
      } else if (txt.includes('省電模式')) {
        powerSaveEntry = { cb, labelTagEl, rowEl, isNativeVisibleCb };
      }
    }

    const primaryEntry = powerSaveEntry || mvpEntry;
    if (!primaryEntry) return false;

    let popoverBox = null;
    if (
      menuBox !== document.body &&
      (menuBox.classList.contains('xp-settings-menu') ||
        (menuBox.getAttribute('role') === 'group' && menuBox.getAttribute('aria-label') === '顯示與聲音設定'))
    ) {
      popoverBox = menuBox;
    }

    let anchorRow = primaryEntry.rowEl;
    if (popoverBox) {
      while (anchorRow.parentElement && anchorRow.parentElement !== popoverBox) {
        anchorRow = anchorRow.parentElement;
      }
    } else {
      while (
        anchorRow.parentElement &&
        anchorRow.parentElement !== document.body &&
        (anchorRow.parentElement.tagName === 'DIV' || anchorRow.parentElement.tagName === 'SPAN') &&
        anchorRow.parentElement.children.length === 1
      ) {
        anchorRow = anchorRow.parentElement;
      }

      const menuList = anchorRow.parentElement;
      if (!menuList || menuList === document.body) return false;

      let probe = menuList;
      for (let depth = 0; depth < 4 && probe && probe !== document.body; depth++) {
        const pTxt = (probe.textContent || '').replace(/\s+/g, '');
        if (pTxt.length > 750) break;
        if (
          pTxt.includes('聊天頻道篩選') ||
          pTxt.includes('要寄的物品') ||
          pTxt.includes('掛機設定') ||
          pTxt.includes('已連線')
        ) {
          break;
        }
        const hasOtherSetting =
          pTxt.includes('夜間模式') ||
          pTxt.includes('音樂') ||
          pTxt.includes('音效') ||
          (pTxt.includes('MVP') && pTxt.includes('省電模式'));
        if (hasOtherSetting) {
          popoverBox = probe;
          break;
        }
        probe = probe.parentElement;
      }
      if (!popoverBox) return false;
      while (anchorRow.parentElement && anchorRow.parentElement !== popoverBox) {
        if (
          anchorRow.parentElement.tagName !== 'DIV' &&
          anchorRow.parentElement.tagName !== 'SPAN'
        ) {
          break;
        }
        anchorRow = anchorRow.parentElement;
      }
    }

    const existing = popoverBox.querySelector('[data-ro-quick-close-report-opt="1"]');
    if (existing) {
      if (existing.checked !== state.quickCloseOfflineReport) {
        existing.checked = state.quickCloseOfflineReport;
      }
      const existingRow =
        existing.closest('[data-ro-quick-close-report-row="1"]') || existing.closest('label');
      if (existingRow && existingRow.parentElement !== anchorRow.parentElement) {
        anchorRow.insertAdjacentElement('afterend', existingRow);
      }
      return true;
    }

    ensureModalStyles();

    const optLabel = document.createElement('label');
    optLabel.className =
      primaryEntry.labelTagEl && primaryEntry.labelTagEl.className && primaryEntry.isNativeVisibleCb
        ? primaryEntry.labelTagEl.className
        : 'ro-fp-gear-opt';
    optLabel.setAttribute('data-ro-quick-close-report-row', '1');
    optLabel.title = '勾選後，跳出「離開期間報告」時可按 Enter（非打字時）、Esc 或點擊視窗外側關閉';

    const optCb = document.createElement('input');
    optCb.type = 'checkbox';
    if (primaryEntry.isNativeVisibleCb && primaryEntry.cb.className) {
      optCb.className = primaryEntry.cb.className;
    }
    optCb.setAttribute('data-ro-quick-close-report-opt', '1');
    optCb.checked = state.quickCloseOfflineReport;
    optCb.addEventListener('change', () => {
      setQuickCloseOfflineReportEnabled(optCb.checked);
    });

    const optText = document.createElement('span');
    const anchorSpan = primaryEntry.labelTagEl ? primaryEntry.labelTagEl.querySelector('span') : null;
    if (anchorSpan && anchorSpan.className && primaryEntry.isNativeVisibleCb) {
      optText.className = anchorSpan.className;
    }
    optText.textContent = '離開報告快捷關閉';

    optLabel.appendChild(optCb);
    optLabel.appendChild(optText);

    if (anchorRow !== primaryEntry.rowEl && anchorRow.tagName === 'DIV') {
      const rowWrap = document.createElement('div');
      if (anchorRow.className) rowWrap.className = anchorRow.className;
      rowWrap.setAttribute('data-ro-quick-close-report-row', '1');
      rowWrap.appendChild(optLabel);
      anchorRow.insertAdjacentElement('afterend', rowWrap);
    } else {
      anchorRow.insertAdjacentElement('afterend', optLabel);
    }
    return true;
  }

  function enhanceGearSettingsMenu() {
    if (!document.body) return;
    const knownMenus = document.querySelectorAll(
      '.xp-settings-menu, div[role="group"][aria-label="顯示與聲音設定"]',
    );
    let handled = false;
    for (let i = 0; i < knownMenus.length; i++) {
      if (injectGearOptionIntoContainer(knownMenus[i], false)) {
        handled = true;
      }
    }
    if (!handled) {
      injectGearOptionIntoContainer(document.body, true);
    }
  }

  function generateCommandId() {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
      }
    } catch (_) {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function extractCommandErrorMessage(data) {
    if (!data) return '';
    if (typeof data === 'string') return data.trim();
    const candidates = [data.error, data.message, data.reason, data.detail, data.msg, data.err];
    for (let i = 0; i < candidates.length; i++) {
      const v = candidates[i];
      if (!v) continue;
      if (typeof v === 'string') {
        const t = v.trim();
        if (t) return t;
      } else if (typeof v === 'object') {
        const nested = v.message || v.msg || v.detail || v.reason || v.error || v.title || '';
        const code = v.code ? String(v.code).trim() : '';
        if (typeof nested === 'string' && nested.trim()) {
          return code && !nested.includes(code) ? code + ': ' + nested.trim() : nested.trim();
        }
        if (code) return code;
        try {
          const serialized = JSON.stringify(v);
          if (serialized && serialized !== '{}') return serialized;
        } catch (_) {}
      }
    }
    return '';
  }

  function isTransientCommandFailure(res) {
    if (!res || res.ok) return false;
    if (res.reason === 'network') return true;
    const st = Number(res.status || 0);
    if (
      st === 408 ||
      st === 409 ||
      st === 425 ||
      st === 429 ||
      st === 500 ||
      st === 502 ||
      st === 503 ||
      st === 504 ||
      (st >= 520 && st <= 524)
    ) {
      return true;
    }
    const msg = String(res.error || '').toLowerCase();
    if (/busy|lock|timeout|rate|limit|unavailable|temporarily|try again|conflict|too many|overloaded/.test(msg)) {
      return true;
    }
    return false;
  }

  async function sendCommandForChar(targetCharId, command) {
    if (!targetCharId) {
      return { ok: false, reason: 'no-character' };
    }
    const reqCharId = String(targetCharId);
    const startEpoch = state.sessionEpoch;
    try {
      const reqHeaders = {
        'Content-Type': 'application/json',
        ...state.capturedHeaders,
      };
      const hasRoClient = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'x-ro-client');
      if (!hasRoClient) {
        reqHeaders['X-RO-Client'] = state.lastRoClientHeader || '1';
      }
      const res = await origFetch('/api/characters/' + encodeURIComponent(reqCharId) + '/commands', {
        method: 'POST',
        credentials: 'include',
        headers: reqHeaders,
        body: JSON.stringify({
          commandId: generateCommandId(),
          command: command,
        }),
      });
      let data = null;
      try {
        data = await res.json();
      } catch (_) {}
      if (
        state.sessionEpoch === startEpoch &&
        state.characterId &&
        String(state.characterId) === reqCharId &&
        data
      ) {
        const snap = (data.view && data.view.snapshot) || data.snapshot;
        if (snap) {
          applySnapshotUpdate(snap, data.kept || (data.view && data.view.kept), false);
        }
      }
      if (!res.ok || (data && data.ok === false)) {
        const errMsg = extractCommandErrorMessage(data);
        return { ok: false, status: res.status, error: errMsg, data };
      }
      return { ok: true, data };
    } catch (err) {
      return { ok: false, reason: 'network', error: '網路連線異常' };
    }
  }

  async function sendCommandWithRetry(targetCharId, command, opts) {
    const maxRetries = opts && typeof opts.maxRetries === 'number' ? opts.maxRetries : 3;
    const onRetry = opts && typeof opts.onRetry === 'function' ? opts.onRetry : null;
    let lastRes = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      lastRes = await sendCommandForChar(targetCharId, command);
      if (lastRes && lastRes.ok) return lastRes;
      if (attempt >= maxRetries || !isTransientCommandFailure(lastRes)) {
        return lastRes;
      }
      const st = Number((lastRes && lastRes.status) || 0);
      const baseDelay = st === 503 || st === 429 ? 850 : 450;
      const waitMs = Math.min(2800, baseDelay * (attempt + 1));
      if (onRetry) {
        try {
          onRetry(attempt + 1, maxRetries, lastRes);
        } catch (_) {}
      }
      await new Promise((r) => setTimeout(r, waitMs));
    }
    return lastRes;
  }

  async function sendCharacterCommand(command, opts) {
    return opts
      ? sendCommandWithRetry(state.characterId, command, opts)
      : sendCommandForChar(state.characterId, command);
  }

  async function fetchSnapshotForChar(targetCharId) {
    if (!targetCharId) return null;
    const reqCharId = String(targetCharId);
    const startEpoch = state.sessionEpoch;
    try {
      const res = await origFetch('/api/characters/' + encodeURIComponent(reqCharId) + '?deferCatchup=1', {
        method: 'GET',
        credentials: 'include',
        headers: { ...state.capturedHeaders },
      });
      if (!res.ok) return null;
      const data = await res.json();
      const viewObj = data && data.view && typeof data.view === 'object' ? data.view : null;
      const snap = (viewObj && viewObj.snapshot) || (data && data.snapshot) || null;
      if (
        snap &&
        state.sessionEpoch === startEpoch &&
        state.characterId &&
        String(state.characterId) === reqCharId
      ) {
        applySnapshotUpdate(snap, (data && data.kept) || (viewObj && viewObj.kept), false);
      }
      return { snapshot: snap, view: viewObj };
    } catch (_) {
      return null;
    }
  }

  function updateAccountCharsCache(activeList) {
    if (!Array.isArray(activeList)) return;
    state.accountChars = activeList;
    state.accountCharsLoaded = true;
    state.accountCharsFetchedAt = Date.now();
    scheduleScan();
  }

  function patchAccountCharState(charId, running, mapId) {
    if (!charId || !Array.isArray(state.accountChars) || state.accountChars.length === 0) return;
    const strId = String(charId);
    let changed = false;
    for (let i = 0; i < state.accountChars.length; i++) {
      const c = state.accountChars[i];
      if (c && String(c.id) === strId) {
        if (typeof running === 'boolean' && c.running !== running) {
          c.running = running;
          changed = true;
        }
        if (typeof mapId === 'string' && mapId && c.mapId !== mapId) {
          c.mapId = mapId;
          changed = true;
        }
        break;
      }
    }
    if (changed) scheduleScan();
  }

  async function fetchAccountCharacters() {
    try {
      const res = await origFetch('/api/characters', {
        method: 'GET',
        credentials: 'include',
        headers: { ...state.capturedHeaders },
      });
      if (!res.ok) return { ok: false, status: res.status, characters: [] };
      const data = await res.json();
      const rawList = Array.isArray(data)
        ? data
        : data && Array.isArray(data.characters)
          ? data.characters
          : [];
      const activeList = rawList.filter(
        (c) => c && c.id !== undefined && c.id !== null && c.deleteAfterMs == null && !c.frozen,
      );
      updateAccountCharsCache(activeList);
      return { ok: true, characters: activeList };
    } catch (_) {
      return { ok: false, reason: 'network', characters: [] };
    }
  }

  function refreshAccountCharsSilent(force) {
    if (!state.characterId) return null;
    const now = Date.now();
    if (!force && state.accountCharsLoaded && now - state.accountCharsFetchedAt < 15000) {
      return state.accountCharsFetchPromise;
    }
    if (!force && !state.accountCharsLoaded && now - state.lastAccountCharsAttemptAt < 2500) {
      return state.accountCharsFetchPromise;
    }
    if (state.accountCharsFetchPromise) return state.accountCharsFetchPromise;
    state.lastAccountCharsAttemptAt = now;
    state.accountCharsFetchPromise = fetchAccountCharacters().finally(() => {
      state.accountCharsFetchPromise = null;
      if (!state.accountCharsLoaded) {
        setTimeout(() => {
          if (state.characterId && !state.accountCharsLoaded) {
            scheduleScan();
          }
        }, 2600);
      }
    });
    return state.accountCharsFetchPromise;
  }

  function hasLoadedInventory(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return false;
    const candidates = [
      snapshot.inventory,
      snapshot.items,
      snapshot.bag,
      snapshot.consumables,
      snapshot.character && snapshot.character.inventory,
      snapshot.character && snapshot.character.items,
    ];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (Array.isArray(c) || (c && typeof c === 'object')) return true;
    }
    return false;
  }

  function isButterflyWingItem(item) {
    if (!item || typeof item !== 'object') return false;
    const qtyFields = [item.qty, item.quantity, item.count, item.amount, item.stack];
    for (let i = 0; i < qtyFields.length; i++) {
      const q = toFiniteNum(qtyFields[i]);
      if (q !== null && q <= 0) return false;
    }

    const meta = item.item && typeof item.item === 'object'
      ? item.item
      : item.def && typeof item.def === 'object'
        ? item.def
        : item.template && typeof item.template === 'object'
          ? item.template
          : null;

    const nameCandidates = [
      item.name, item.itemName, item.displayName, item.title, item.label,
      meta && meta.name, meta && meta.itemName, meta && meta.displayName, meta && meta.title,
    ];
    for (let i = 0; i < nameCandidates.length; i++) {
      const s = nameCandidates[i];
      if (typeof s !== 'string') continue;
      const trimmed = s.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (trimmed.includes('蝴蝶翅膀') || lower.includes('butterfly wing') || lower === 'butterfly_wing') {
        return true;
      }
    }

    const idCandidates = [
      item.itemId, item.item_id, item.defId, item.def_id,
      item.templateId, item.tplId, item.baseId, item.itemKey,
      item.key, item.code, item.slug,
      meta && meta.id, meta && meta.itemId, meta && meta.key, meta && meta.code,
    ];
    if (item.uid !== undefined && item.id !== undefined && item.id !== item.uid) {
      idCandidates.push(item.id);
    }
    for (let i = 0; i < idCandidates.length; i++) {
      const v = idCandidates[i];
      if (v === 602 || v === '602') return true;
      if (typeof v === 'string') {
        const lower = v.trim().toLowerCase();
        if (
          lower === 'butterfly_wing' ||
          lower === 'butterfly-wing' ||
          lower === 'butterflywing' ||
          lower === 'bfly_wing' ||
          lower === 'butterfly'
        ) {
          return true;
        }
      }
    }
    return false;
  }

  function findButterflyWingEntry(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return null;
    const skipKeys = new Set([
      'storage', 'warehouse', 'equipped', 'equipment', 'equips',
      'mail', 'trade', 'shop', 'craft', 'skills', 'monsters',
      'drops', 'loot', 'party', 'guild', 'friends', 'derived', 'stats', 'vitals',
    ]);
    const visited = new Set();

    function extractUid(item, fallbackKey) {
      if (item.uid !== undefined && item.uid !== null) return item.uid;
      if (item.itemUid !== undefined && item.itemUid !== null) return item.itemUid;
      if (fallbackKey !== null && fallbackKey !== undefined && /^\d+$/.test(String(fallbackKey))) {
        return Number(fallbackKey);
      }
      if (item.id !== undefined && item.id !== null) return item.id;
      return null;
    }

    function extractQty(item) {
      const qtyFields = [item.qty, item.quantity, item.count, item.amount, item.stack];
      for (let i = 0; i < qtyFields.length; i++) {
        const q = toFiniteNum(qtyFields[i]);
        if (q !== null) return q;
      }
      return 1;
    }

    function walk(node, depth, parentKey) {
      if (!node || typeof node !== 'object' || depth > 5) return null;
      if (visited.has(node)) return null;
      visited.add(node);

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          const el = node[i];
          if (el && typeof el === 'object') {
            if (isButterflyWingItem(el)) {
              const uid = extractUid(el, null);
              if (uid !== null) return { uid, qty: extractQty(el), item: el };
            }
            const sub = walk(el, depth + 1, null);
            if (sub) return sub;
          }
        }
        return null;
      }

      if (isButterflyWingItem(node)) {
        const uid = extractUid(node, parentKey);
        if (uid !== null) return { uid, qty: extractQty(node), item: node };
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (skipKeys.has(k)) continue;
        const val = node[k];
        if (val && typeof val === 'object') {
          const res = walk(val, depth + 1, k);
          if (res) return res;
        }
      }
      return null;
    }

    const priorityRoots = [
      snapshot.inventory,
      snapshot.items,
      snapshot.bag,
      snapshot.consumables,
      snapshot.character && snapshot.character.inventory,
      snapshot.character && snapshot.character.items,
      snapshot,
    ];
    for (let i = 0; i < priorityRoots.length; i++) {
      if (priorityRoots[i]) {
        const found = walk(priorityRoots[i], 0, null);
        if (found) return found;
      }
    }
    return null;
  }

  function showButterflyStatusMsg(stackEl, text, autoClearMs, retryOpts) {
    state.butterflyMsgText = text || '';
    if (state.butterflyMsgTimer) {
      clearTimeout(state.butterflyMsgTimer);
      state.butterflyMsgTimer = null;
    }
    if (stackEl && stackEl.isConnected) {
      let msgEl = stackEl.querySelector('[data-ro-butterfly-msg="1"]');
      if (!text) {
        if (msgEl) msgEl.remove();
      } else {
        if (!msgEl) {
          msgEl = document.createElement('div');
          msgEl.setAttribute('data-ro-butterfly-msg', '1');
          const profileBtn = stackEl.querySelector('[data-ro-profile-all="1"]');
          const allBtn = stackEl.querySelector('[data-ro-butterfly-stop-all="1"]');
          const wingBtn = stackEl.querySelector('[data-ro-butterfly-stop="1"]');
          const startBtn = stackEl.querySelector('[data-ro-start-all="1"]');
          const btn = profileBtn || allBtn || wingBtn || startBtn;
          if (btn) btn.insertAdjacentElement('afterend', msgEl);
          else stackEl.appendChild(msgEl);
        }
        msgEl.textContent = '';
        const textSpan = document.createElement('span');
        textSpan.style.flex = '1';
        textSpan.style.minWidth = '0';
        textSpan.textContent = text;
        msgEl.appendChild(textSpan);
        if (retryOpts && typeof retryOpts.onRetry === 'function') {
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'xp-btn small';
          retryBtn.style.flexShrink = '0';
          retryBtn.style.whiteSpace = 'nowrap';
          retryBtn.textContent = retryOpts.label || '再試一次';
          retryBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            retryOpts.onRetry();
          });
          msgEl.appendChild(retryBtn);
        }
      }
    }
    if (text && autoClearMs > 0) {
      state.butterflyMsgTimer = setTimeout(() => {
        state.butterflyMsgText = '';
        document.querySelectorAll('[data-ro-butterfly-msg="1"]').forEach((el) => el.remove());
      }, autoClearMs);
    }
  }

  function findLiveActionBtnByLabel(stackEl, fallbackBtn, labelNeedle) {
    if (
      fallbackBtn &&
      fallbackBtn.isConnected &&
      !fallbackBtn.disabled &&
      (fallbackBtn.textContent || '').includes(labelNeedle)
    ) {
      return fallbackBtn;
    }
    const root = stackEl && stackEl.isConnected ? stackEl : document;
    const btns = root.querySelectorAll('button');
    for (let i = 0; i < btns.length; i++) {
      const b = btns[i];
      if (b.getAttribute('data-ro-butterfly-stop') === '1') continue;
      if (b.getAttribute('data-ro-butterfly-stop-all') === '1') continue;
      if (b.getAttribute('data-ro-start-all') === '1') continue;
      if (b.getAttribute('data-ro-profile-all') === '1') continue;
      if (!b.disabled && (b.textContent || '').includes(labelNeedle)) {
        return b;
      }
    }
    return null;
  }

  function findLiveStopBtn(stackEl, fallbackBtn) {
    return findLiveActionBtnByLabel(stackEl, fallbackBtn, '停止掛機');
  }

  function findLiveStartBtn(stackEl, fallbackBtn) {
    return findLiveActionBtnByLabel(stackEl, fallbackBtn, '開始掛機');
  }

  const RO_TOWN_LIST = [
    ['prontera', '普隆德拉'],
    ['geffen', '吉芬'],
    ['payon', '斐揚'],
    ['morocc', '夢羅克'],
    ['alberta', '艾爾貝塔'],
    ['izlude', '依斯魯得島'],
    ['aldebaran', '艾爾帕蘭'],
    ['comodo', '克魔島'],
    ['yuno', '朱諾'],
    ['amatsu', '天津町'],
    ['gonryun', '崑崙'],
    ['umbala', '汶巴拉'],
    ['niflheim', '尼芙菲姆'],
    ['louyang', '洛陽'],
    ['ayothaya', '哎喲泰雅'],
    ['einbroch', '艾音布羅克'],
    ['einbech', '艾音貝赫'],
    ['lighthalzen', '里希塔樂鎮'],
    ['hugel', '毀葛'],
    ['rachel', '拉赫'],
    ['veins', '菲音斯'],
    ['moscovia', '莫斯科比亞'],
  ];

  const RO_TOWN_MAP_IDS = new Set(RO_TOWN_LIST.map((pair) => pair[0]));
  const RO_TOWN_NAME_MAP = Object.fromEntries(RO_TOWN_LIST);

  function getTownShortLabel(mapId) {
    if (!mapId) return '';
    return RO_TOWN_NAME_MAP[mapId] ? RO_TOWN_NAME_MAP[mapId] + ' (' + mapId + ')' : String(mapId);
  }

  function extractMapString(val) {
    if (!val) return null;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      return trimmed || null;
    }
    if (typeof val === 'object') {
      const inner = val.mapId || val.map_id || val.map || val.id || val.townId || val.zoneId;
      if (typeof inner === 'string' && inner.trim()) return inner.trim();
    }
    return null;
  }

  function extractMapIdFromObj(obj) {
    if (!obj || typeof obj !== 'object') return null;
    return (
      extractMapString(obj.mapId) ||
      extractMapString(obj.currentMapId) ||
      extractMapString(obj.map) ||
      (obj.character && extractMapString(obj.character.mapId)) ||
      (obj.location && extractMapString(obj.location.mapId)) ||
      null
    );
  }

  function extractSavePointFromObject(obj) {
    if (!obj || typeof obj !== 'object') return null;
    const containers = [obj, obj.character, obj.location, obj.state, obj.respawn, obj.save];
    const explicitKeys = [
      'saveMapId', 'saveMap', 'save_map_id', 'save_map',
      'savePoint', 'savePointMapId', 'savePointMap', 'save_point', 'save_point_map_id',
      'saveTownId', 'saveTown', 'saveLocation',
      'respawnMapId', 'respawnMap', 'respawn_map_id', 'respawn_map',
      'homeMapId', 'homeMap', 'homeTownId', 'homeTown',
      'bindMapId', 'bindMap', 'spawnMapId', 'spawnMap',
      'returnMapId', 'returnMap',
    ];
    for (let i = 0; i < containers.length; i++) {
      const c = containers[i];
      if (!c || typeof c !== 'object') continue;
      for (let k = 0; k < explicitKeys.length; k++) {
        const found = extractMapString(c[explicitKeys[k]]);
        if (found) return found;
      }
      const dynKeys = Object.keys(c);
      for (let d = 0; d < dynKeys.length; d++) {
        const dk = dynKeys[d];
        if (/^(save|respawn|home|bind|spawn|return).*?(map|point|town|loc)/i.test(dk)) {
          const found = extractMapString(c[dk]);
          if (found) return found;
        }
      }
    }
    return null;
  }

  function resolveSavePointMapId(opts) {
    const preSnap = opts && opts.preSnap ? opts.preSnap : null;
    const postUseSnap = opts && opts.postUseSnap ? opts.postUseSnap : null;
    const postStopSnap = opts && opts.postStopSnap ? opts.postStopSnap : null;
    const charInfo = opts && opts.charInfo ? opts.charInfo : null;
    const allowFallback = !opts || opts.allowFallback !== false;

    const explicitSources = [postStopSnap, postUseSnap, preSnap, charInfo];
    for (let i = 0; i < explicitSources.length; i++) {
      const sp = extractSavePointFromObject(explicitSources[i]);
      if (sp) return { mapId: sp, source: 'snapshot' };
    }

    const preMap = extractMapIdFromObj(preSnap) || extractMapIdFromObj(charInfo);
    const postUseMap = extractMapIdFromObj(postUseSnap);
    if (postUseMap && ((preMap && postUseMap !== preMap) || RO_TOWN_MAP_IDS.has(postUseMap))) {
      return { mapId: postUseMap, source: 'useItem' };
    }
    const postStopMap = extractMapIdFromObj(postStopSnap);
    if (postStopMap && ((preMap && postStopMap !== preMap) || RO_TOWN_MAP_IDS.has(postStopMap))) {
      return { mapId: postStopMap, source: 'stop' };
    }

    if (allowFallback && state.butterflySaveTown && state.butterflySaveTown !== 'auto') {
      if (!state.loggedSavePointProbe) {
        state.loggedSavePointProbe = true;
        try {
          const probeSnap = postStopSnap || postUseSnap || preSnap;
          console.info(
            '[RO-Idle 擴充] snapshot 未帶入專屬儲存點欄位，改用預設儲存點:',
            state.butterflySaveTown,
            'snapshot keys:',
            probeSnap ? Object.keys(probeSnap) : [],
          );
        } catch (_) {}
      }
      return { mapId: state.butterflySaveTown, source: 'fallback' };
    }
    return null;
  }

  async function waitForStopSettled(stackEl, nativeActionBtn) {
    const started = Date.now();
    await new Promise((r) => setTimeout(r, 180));
    while (Date.now() - started < 750) {
      if (!findLiveStopBtn(stackEl, nativeActionBtn)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  async function clickNativeActionWithRetry(opts) {
    const charId = opts.charId;
    const nativeBtn = opts.nativeBtn;
    const stackEl = opts.stackEl;
    const actionType = opts.actionType;
    const onRetry = opts.onRetry;
    const clickAt = Date.now();

    nativeBtn.click();
    await new Promise((r) => setTimeout(r, 130));

    const tracked = state.latestCharCommandFetch[String(charId)];
    if (tracked && tracked.startedAt >= clickAt - 30) {
      const nativeRes = await Promise.race([
        tracked.promise,
        new Promise((r) => setTimeout(() => r(null), 4500)),
      ]);
      if (nativeRes && nativeRes.ok) {
        return nativeRes;
      }
      if (nativeRes && !nativeRes.ok) {
        const st = Number(nativeRes.status || 0);
        if (st === 503 || st === 429) {
          await new Promise((r) => setTimeout(r, 750));
        }
        if (onRetry) {
          try {
            onRetry(1, 3, nativeRes);
          } catch (_) {}
        }
        return sendCommandWithRetry(charId, { type: actionType }, { maxRetries: 3, onRetry });
      }
    }

    if (actionType === 'stop') {
      await waitForStopSettled(stackEl, nativeBtn);
      if (findLiveStopBtn(stackEl, nativeBtn)) {
        return sendCommandWithRetry(charId, { type: 'stop' }, { maxRetries: 3, onRetry });
      }
    } else if (actionType === 'start') {
      await new Promise((r) => setTimeout(r, 220));
      if (findLiveStartBtn(stackEl, nativeBtn)) {
        return sendCommandWithRetry(charId, { type: 'start' }, { maxRetries: 3, onRetry });
      }
    }
    return { ok: true, viaNative: true, data: { view: { snapshot: state.lastSnapshot } } };
  }

  async function executeReturnToSavePoint(charId, targetMapId, opts) {
    const preSnap = opts && opts.preSnap ? opts.preSnap : null;
    const postUseSnap = opts && opts.postUseSnap ? opts.postUseSnap : null;
    const postStopSnap = opts && opts.postStopSnap ? opts.postStopSnap : null;
    const onRetry = opts && opts.onRetry ? opts.onRetry : null;
    const ensureStopped = Boolean(opts && opts.ensureStopped);

    const knownMap =
      extractMapIdFromObj(postStopSnap) ||
      extractMapIdFromObj(postUseSnap) ||
      extractMapIdFromObj(preSnap);
    if (knownMap && knownMap === targetMapId) {
      return { ok: true, alreadyThere: true, mapId: targetMapId };
    }

    let mapRes = await sendCommandWithRetry(
      charId,
      { type: 'selectMap', mapId: targetMapId },
      { maxRetries: 3, onRetry },
    );

    if (!mapRes.ok && Number(mapRes.status) === 422) {
      const snapRes = await fetchSnapshotForChar(charId);
      const latestSnap = snapRes && snapRes.snapshot ? snapRes.snapshot : null;
      const latestView = snapRes && snapRes.view ? snapRes.view : null;
      const latestMap = extractMapIdFromObj(latestSnap);

      if (latestView && latestView.running === true && ensureStopped) {
        const stopAgain = await sendCommandWithRetry(charId, { type: 'stop' }, { maxRetries: 2, onRetry });
        if (stopAgain.ok) {
          patchAccountCharState(charId, false, null);
          await new Promise((r) => setTimeout(r, 220));
          const stopSnap2 =
            (stopAgain.data && stopAgain.data.view && stopAgain.data.view.snapshot) || null;
          if (extractMapIdFromObj(stopSnap2) === targetMapId) {
            return { ok: true, alreadyThere: true, mapId: targetMapId };
          }
          mapRes = await sendCommandWithRetry(
            charId,
            { type: 'selectMap', mapId: targetMapId },
            { maxRetries: 2, onRetry },
          );
          if (mapRes.ok) {
            return { ok: true, mapId: targetMapId, data: mapRes.data };
          }
        }
      }

      if (latestMap && latestMap === targetMapId) {
        return { ok: true, alreadyThere: true, mapId: targetMapId };
      }

      const errText = String(mapRes.error || '').toLowerCase();
      if (/already|same map|current map|已在/.test(errText)) {
        return { ok: true, alreadyThere: true, mapId: targetMapId };
      }
    }

    if (mapRes.ok) {
      return { ok: true, mapId: targetMapId, data: mapRes.data };
    }
    return mapRes;
  }

  async function executeRestSit(charId, opts) {
    const onRetry = opts && opts.onRetry ? opts.onRetry : null;
    const ensureStopped = Boolean(opts && opts.ensureStopped);

    let sitRes = await sendCommandWithRetry(
      charId,
      { type: 'restSit' },
      { maxRetries: 3, onRetry },
    );

    if (!sitRes.ok && Number(sitRes.status) === 422) {
      const errText = String(sitRes.error || '').toLowerCase();
      if (/already|sitting|rest|已在|坐下|休息/.test(errText)) {
        return { ok: true, alreadySitting: true };
      }

      const snapRes = await fetchSnapshotForChar(charId);
      const latestView = snapRes && snapRes.view ? snapRes.view : null;
      if (latestView && latestView.running === true && ensureStopped) {
        const stopAgain = await sendCommandWithRetry(charId, { type: 'stop' }, { maxRetries: 2, onRetry });
        if (stopAgain.ok) {
          patchAccountCharState(charId, false, null);
          await new Promise((r) => setTimeout(r, 180));
          sitRes = await sendCommandWithRetry(
            charId,
            { type: 'restSit' },
            { maxRetries: 2, onRetry },
          );
          if (sitRes.ok) {
            return { ok: true, data: sitRes.data };
          }
          const retryErr = String(sitRes.error || '').toLowerCase();
          if (/already|sitting|rest|已在|坐下|休息/.test(retryErr)) {
            return { ok: true, alreadySitting: true };
          }
        }
      }
    }

    if (sitRes.ok) {
      return { ok: true, data: sitRes.data };
    }
    return sitRes;
  }

  async function handleButterflyStopClick(stackEl, customBtn, nativeStopBtn, resumeState) {
    if (state.butterflyStopBusy || getActionButtonsLockReason(nativeStopBtn).locked) {
      scheduleScan();
      return;
    }
    state.butterflyStopBusy = true;
    const resume = resumeState && typeof resumeState === 'object' ? resumeState : {};
    const wasStopping =
      typeof resume.wasStopping === 'boolean'
        ? resume.wasStopping
        : Boolean(findLiveStopBtn(stackEl, nativeStopBtn));

    if (customBtn) {
      customBtn.disabled = true;
      customBtn.textContent = resume.wingDone ? '接續執行…' : '檢查蝶翅…';
    }
    showButterflyStatusMsg(stackEl, '', 0);

    let preSnap = resume.preSnap || state.lastSnapshot;
    let postUseSnap = resume.postUseSnap || null;
    let postStopSnap = resume.postStopSnap || null;
    let wingDone = Boolean(resume.wingDone);
    let stopDone = Boolean(resume.stopDone);
    let mapDone = Boolean(resume.mapDone);
    let sitDone = Boolean(resume.sitDone);
    let resolvedTownLabel = resume.resolvedTownLabel || '';
    let mapAlreadyThere = Boolean(resume.mapAlreadyThere);
    let skippedMissingSave = Boolean(resume.skippedMissingSave);

    try {
      if (!wingDone) {
        let found = findButterflyWingEntry(state.lastSnapshot);
        if (!found && state.characterId) {
          await refreshSnapshotFromApi();
          found = findButterflyWingEntry(state.lastSnapshot);
        }
        preSnap = state.lastSnapshot;

        if (!found) {
          try {
            const snap = state.lastSnapshot || {};
            const invSample = snap.inventory || snap.items || snap.bag || (snap.character && snap.character.inventory);
            console.info(
              '[RO-Idle 擴充] 找不到蝴蝶翅膀（uid）。snapshot top keys:',
              Object.keys(snap),
              'inventory sample:',
              Array.isArray(invSample) ? invSample.slice(0, 3) : invSample,
            );
          } catch (_) {}
          showButterflyStatusMsg(
            stackEl,
            '找不到可用的「蝴蝶翅膀」（請確認背包有剩餘，或按 F12 查看 Console 欄位提示）',
            6000,
          );
          return;
        }

        if (customBtn) customBtn.textContent = '使用蝶翅中…';
        const useRes = await sendCharacterCommand(
          { type: 'useItem', uid: found.uid },
          {
            maxRetries: 3,
            onRetry: (attempt, max) => {
              if (customBtn) customBtn.textContent = '蝶翅重試 (' + attempt + '/' + max + ')…';
            },
          },
        );
        if (!useRes.ok) {
          const errDetail = useRes.error ? ' ' + useRes.error : '';
          showButterflyStatusMsg(
            stackEl,
            '使用蝴蝶翅膀失敗' +
              (useRes.status ? '（HTTP ' + useRes.status + '）' : '') +
              errDetail +
              (wasStopping ? '，未停止掛機' : ''),
            0,
            {
              label: '再試一次',
              onRetry: () => handleButterflyStopClick(stackEl, customBtn, nativeStopBtn),
            },
          );
          return;
        }
        wingDone = true;
        postUseSnap =
          (useRes.data && useRes.data.view && useRes.data.view.snapshot) || state.lastSnapshot;
      }

      const liveStopBtn = findLiveStopBtn(stackEl, nativeStopBtn);
      const didStopFlow = wasStopping || Boolean(liveStopBtn) || stopDone;

      if (didStopFlow && !stopDone) {
        if (customBtn) customBtn.textContent = '停止掛機中…';
        await new Promise((r) => setTimeout(r, 120));

        const stopTargetBtn = findLiveStopBtn(stackEl, nativeStopBtn);
        let stopRes;
        if (stopTargetBtn) {
          stopRes = await clickNativeActionWithRetry({
            charId: state.characterId,
            nativeBtn: stopTargetBtn,
            stackEl,
            actionType: 'stop',
            onRetry: (attempt, max) => {
              if (customBtn) customBtn.textContent = '停掛重試 (' + attempt + '/' + max + ')…';
            },
          });
        } else {
          stopRes = await sendCharacterCommand(
            { type: 'stop' },
            {
              maxRetries: 3,
              onRetry: (attempt, max) => {
                if (customBtn) customBtn.textContent = '停掛重試 (' + attempt + '/' + max + ')…';
              },
            },
          );
        }
        if (!stopRes.ok) {
          const errDetail = stopRes.error ? ' ' + stopRes.error : '';
          showButterflyStatusMsg(
            stackEl,
            '已使用蝴蝶翅膀，但停止掛機失敗' +
              (stopRes.status ? '（HTTP ' + stopRes.status + '）' : '') +
              errDetail,
            0,
            {
              label: '重試停掛',
              onRetry: () =>
                handleButterflyStopClick(stackEl, customBtn, nativeStopBtn, {
                  wingDone: true,
                  stopDone: false,
                  wasStopping: true,
                  preSnap,
                  postUseSnap,
                }),
            },
          );
          return;
        }
        stopDone = true;
        patchAccountCharState(state.characterId, false, null);
        postStopSnap =
          (stopRes.data && stopRes.data.view && stopRes.data.view.snapshot) || state.lastSnapshot;
      }

      if (state.butterflyReturnSave && !mapDone) {
        const saveTarget = resolveSavePointMapId({
          preSnap,
          postUseSnap,
          postStopSnap,
          charInfo: null,
          allowFallback: true,
        });
        if (saveTarget && saveTarget.mapId) {
          if (customBtn) customBtn.textContent = '回儲存點中…';
          await new Promise((r) => setTimeout(r, 120));
          const mapRes = await executeReturnToSavePoint(state.characterId, saveTarget.mapId, {
            preSnap,
            postUseSnap,
            postStopSnap,
            ensureStopped: didStopFlow,
            onRetry: (attempt, max) => {
              if (customBtn) customBtn.textContent = '回儲存點重試 (' + attempt + '/' + max + ')…';
            },
          });
          if (!mapRes.ok) {
            const mapErr = mapRes.error ? ' ' + mapRes.error : '';
            showButterflyStatusMsg(
              stackEl,
              (didStopFlow ? '已使用蝴蝶翅膀並停止掛機' : '已使用蝴蝶翅膀') +
                '，但回到儲存地點失敗（' +
                saveTarget.mapId +
                (mapRes.status ? ' · HTTP ' + mapRes.status : '') +
                '）' +
                mapErr,
              0,
              {
                label: '重試回儲存點',
                onRetry: () =>
                  handleButterflyStopClick(stackEl, customBtn, nativeStopBtn, {
                    wingDone: true,
                    stopDone: true,
                    mapDone: false,
                    sitDone: false,
                    wasStopping: didStopFlow,
                    preSnap,
                    postUseSnap,
                    postStopSnap,
                  }),
              },
            );
            return;
          }
          mapDone = true;
          mapAlreadyThere = Boolean(mapRes.alreadyThere);
          resolvedTownLabel = getTownShortLabel(saveTarget.mapId);
          patchAccountCharState(state.characterId, false, saveTarget.mapId);
        } else {
          mapDone = true;
          skippedMissingSave = true;
        }
      } else {
        mapDone = true;
      }

      if (!sitDone) {
        if (customBtn) customBtn.textContent = '坐下休息中…';
        await new Promise((r) => setTimeout(r, 120));
        const sitRes = await executeRestSit(state.characterId, {
          ensureStopped: didStopFlow,
          onRetry: (attempt, max) => {
            if (customBtn) customBtn.textContent = '坐下重試 (' + attempt + '/' + max + ')…';
          },
        });
        if (!sitRes.ok) {
          const sitErr = sitRes.error ? ' ' + sitRes.error : '';
          showButterflyStatusMsg(
            stackEl,
            (resolvedTownLabel
              ? (didStopFlow
                  ? '已使用蝴蝶翅膀、停止掛機並回到儲存地點（' + resolvedTownLabel + '）'
                  : '已使用蝴蝶翅膀並回到儲存地點（' + resolvedTownLabel + '）')
              : (didStopFlow ? '已使用蝴蝶翅膀並停止掛機' : '已使用蝴蝶翅膀飛回儲存點')) +
              '，但坐下失敗' +
              (sitRes.status ? '（HTTP ' + sitRes.status + '）' : '') +
              sitErr,
            0,
            {
              label: '重試坐下',
              onRetry: () =>
                handleButterflyStopClick(stackEl, customBtn, nativeStopBtn, {
                  wingDone: true,
                  stopDone: true,
                  mapDone: true,
                  sitDone: false,
                  wasStopping: didStopFlow,
                  preSnap,
                  postUseSnap,
                  postStopSnap,
                  resolvedTownLabel,
                  mapAlreadyThere,
                  skippedMissingSave,
                }),
            },
          );
          return;
        }
        sitDone = true;
      }

      if (resolvedTownLabel) {
        showButterflyStatusMsg(
          stackEl,
          mapAlreadyThere
            ? (didStopFlow
                ? '已使用蝴蝶翅膀並停止掛機（已在儲存點 ' + resolvedTownLabel + '，已坐下）'
                : '已使用蝴蝶翅膀（已在儲存點 ' + resolvedTownLabel + '，已坐下）')
            : (didStopFlow
                ? '已使用蝴蝶翅膀、停止掛機、回到儲存地點（' + resolvedTownLabel + '）並坐下'
                : '已使用蝴蝶翅膀、回到儲存地點（' + resolvedTownLabel + '）並坐下'),
          4000,
        );
        return;
      }

      showButterflyStatusMsg(
        stackEl,
        (didStopFlow ? '已使用蝴蝶翅膀、停止掛機並坐下' : '已使用蝴蝶翅膀飛回儲存點並坐下') +
          (skippedMissingSave ? '（未偵測到儲存點欄位，已略過切換地圖）' : ''),
        skippedMissingSave ? 4500 : 3500,
      );
    } finally {
      state.butterflyStopBusy = false;
      scheduleScan();
    }
  }

  async function openButterflyAllModal(stackEl, nativeActionBtn) {
    if (state.butterflyStopBusy || getActionButtonsLockReason(nativeActionBtn).locked) {
      scheduleScan();
      return;
    }
    ensureModalStyles();
    document
      .querySelectorAll('[data-ro-butterfly-all-modal="1"], [data-ro-start-all-modal="1"], [data-ro-profile-all-modal="1"]')
      .forEach((el) => el.remove());

    const backdrop = document.createElement('div');
    backdrop.className = 'ro-fp-modal-backdrop';
    backdrop.setAttribute('data-ro-butterfly-all-modal', '1');

    const box = document.createElement('div');
    box.className = 'xp-window ro-fp-modal-box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', '同帳號全角色蝴蝶翅膀');

    const titleBar = document.createElement('div');
    titleBar.className = 'xp-title';
    titleBar.style.display = 'flex';
    titleBar.style.alignItems = 'center';
    titleBar.style.justifyContent = 'space-between';

    const titleCap = document.createElement('span');
    titleCap.className = 'caption';
    titleCap.textContent = '🦋 同帳號全角色「蝴蝶翅膀」';

    const closeXBtn = document.createElement('button');
    closeXBtn.type = 'button';
    closeXBtn.className = 'xp-btn small';
    closeXBtn.textContent = '✕';
    closeXBtn.title = '關閉';

    titleBar.appendChild(titleCap);
    titleBar.appendChild(closeXBtn);

    const body = document.createElement('div');
    body.className = 'ro-fp-modal-body';

    const summaryEl = document.createElement('div');
    summaryEl.textContent = '正在讀取同帳號角色與蝴蝶翅膀數量…';

    const saveOptWrap = document.createElement('div');
    saveOptWrap.className = 'ro-fp-modal-opt ro-fp-modal-opt-col';
    saveOptWrap.style.display = 'none';

    const returnSaveLabel = document.createElement('label');
    returnSaveLabel.className = 'ro-fp-modal-opt-row';
    const returnSaveCb = document.createElement('input');
    returnSaveCb.type = 'checkbox';
    returnSaveCb.checked = state.butterflyReturnSave;
    const returnSaveText = document.createElement('span');
    returnSaveText.textContent = '使用蝶翅（及停掛）後自動「回到儲存地點」（selectMap）';
    returnSaveLabel.appendChild(returnSaveCb);
    returnSaveLabel.appendChild(returnSaveText);

    const fallbackTownRow = document.createElement('div');
    fallbackTownRow.className = 'ro-fp-modal-subrow';
    const fallbackLabel = document.createElement('span');
    fallbackLabel.style.whiteSpace = 'nowrap';
    fallbackLabel.textContent = '未偵測到儲存點時：';
    const fallbackSelect = document.createElement('select');
    fallbackSelect.className = 'ro-fp-modal-select';
    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = '僅自動偵測（找不到則略過）';
    fallbackSelect.appendChild(autoOpt);
    RO_TOWN_LIST.forEach(([id, label]) => {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = '預設回 ' + label + ' (' + id + ')';
      fallbackSelect.appendChild(opt);
    });
    fallbackSelect.value = state.butterflySaveTown || 'prontera';
    if (fallbackSelect.value !== (state.butterflySaveTown || 'prontera')) {
      fallbackSelect.value = 'prontera';
    }
    fallbackSelect.disabled = !returnSaveCb.checked;

    returnSaveCb.addEventListener('change', () => {
      saveButterflyReturnSavePref(returnSaveCb.checked);
      fallbackSelect.disabled = !returnSaveCb.checked;
    });
    fallbackSelect.addEventListener('change', () => {
      saveButterflySaveTownPref(fallbackSelect.value);
    });

    fallbackTownRow.appendChild(fallbackLabel);
    fallbackTownRow.appendChild(fallbackSelect);
    saveOptWrap.appendChild(returnSaveLabel);
    saveOptWrap.appendChild(fallbackTownRow);

    const quickSelectBar = document.createElement('div');
    quickSelectBar.style.display = 'none';
    quickSelectBar.style.alignItems = 'center';
    quickSelectBar.style.gap = '6px';
    quickSelectBar.style.flexWrap = 'wrap';

    const listEl = document.createElement('div');
    listEl.className = 'ro-fp-modal-list';
    listEl.style.display = 'none';

    const foot = document.createElement('div');
    foot.className = 'ro-fp-modal-foot';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'xp-btn';
    cancelBtn.textContent = '取消';

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'xp-btn primary';
    confirmBtn.textContent = '確認執行';
    confirmBtn.disabled = true;

    foot.appendChild(cancelBtn);
    foot.appendChild(confirmBtn);

    body.appendChild(summaryEl);
    body.appendChild(saveOptWrap);
    body.appendChild(quickSelectBar);
    body.appendChild(listEl);
    body.appendChild(foot);
    box.appendChild(titleBar);
    box.appendChild(body);
    backdrop.appendChild(box);
    document.body.appendChild(backdrop);

    let closed = false;
    let isExecuting = false;
    function closeModal() {
      if (isExecuting || closed) return;
      closed = true;
      document.removeEventListener('keydown', onModalKeyDown, true);
      backdrop.remove();
    }
    function onModalKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
      }
    }
    document.addEventListener('keydown', onModalKeyDown, true);
    closeXBtn.addEventListener('click', closeModal);
    cancelBtn.addEventListener('click', closeModal);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeModal();
    });

    const charRes = await fetchAccountCharacters();
    if (closed) return;

    if (!charRes.ok) {
      summaryEl.textContent = '讀取同帳號角色清單失敗（HTTP ' + (charRes.status || '網路錯誤') + '），請稍後再試。';
      cancelBtn.textContent = '關閉';
      return;
    }

    const activeIsStopping = Boolean(findLiveStopBtn(stackEl, nativeActionBtn));
    const activeIsStarting = Boolean(findLiveStartBtn(stackEl, nativeActionBtn));

    const allChars = charRes.characters.slice();
    if (allChars.length === 0) {
      summaryEl.textContent = '目前未讀取到任何可用角色。';
      cancelBtn.textContent = '關閉';
      return;
    }

    function isCharRunningNow(c) {
      if (state.characterId && String(c.id) === String(state.characterId)) {
        if (activeIsStopping) return true;
        if (activeIsStarting) return false;
      }
      return c.running === true;
    }

    allChars.sort((a, b) => Number(isCharRunningNow(b)) - Number(isCharRunningNow(a)));
    const runningCount = allChars.filter((c) => isCharRunningNow(c)).length;
    const idleCount = allChars.length - runningCount;

    summaryEl.textContent =
      '共 ' +
      allChars.length +
      ' 隻角色（' +
      runningCount +
      ' 隻掛機中、' +
      idleCount +
      ' 隻未掛機）。正在檢查蝴蝶翅膀數量…';
    listEl.style.display = '';

    const entries = allChars.map((c) => {
      const isRunning = isCharRunningNow(c);
      const row = document.createElement('div');
      row.className = 'ro-fp-char-row';

      const label = document.createElement('label');
      label.className = 'ro-fp-char-label';

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.disabled = true;

      const nameWrap = document.createElement('span');
      const isCurrent = state.characterId && String(c.id) === String(state.characterId);
      const lvStr = c.baseLv ? ' Lv.' + c.baseLv : '';
      const mapStr = c.mapId ? ' · ' + c.mapId : '';
      const runTag = isRunning ? ' · 掛機中' : ' · 未掛機';
      nameWrap.textContent = (c.name || '#' + c.id) + (isCurrent ? '（目前）' : '') + lvStr + mapStr + runTag;

      label.appendChild(cb);
      label.appendChild(nameWrap);

      const statusSpan = document.createElement('span');
      statusSpan.className = 'ro-fp-char-meta';
      statusSpan.textContent = '檢查中…';

      row.appendChild(label);
      row.appendChild(statusSpan);
      listEl.appendChild(row);

      return {
        char: c,
        isRunning,
        row,
        cb,
        statusSpan,
        wingEntry: null,
        preSnap: null,
        detectedSaveMap: null,
        wingDone: false,
        stopDone: false,
        mapDone: false,
        sitDone: false,
        resolvedTownLabel: '',
        mapAlreadyThere: false,
        postUseSnap: null,
        postStopSnap: null,
        doneAll: false,
        failed: false,
      };
    });

    function refreshConfirmBtn() {
      const checkedEntries = entries.filter((en) => en.cb.checked);
      const count = checkedEntries.length;
      const stopCount = checkedEntries.filter((en) => en.isRunning && !en.stopDone).length;
      const hasFailedMode = entries.some((en) => en.failed);
      confirmBtn.disabled = count === 0 || isExecuting;
      if (count === 0) {
        confirmBtn.textContent = '請至少勾選 1 隻';
      } else if (hasFailedMode) {
        confirmBtn.textContent = '🔄 重試失敗角色（' + count + ' 隻）';
      } else if (stopCount > 0) {
        confirmBtn.textContent = '確認執行（' + count + ' 隻，含停掛 ' + stopCount + ' 隻）';
      } else {
        confirmBtn.textContent = '確認使用蝶翅（' + count + ' 隻）';
      }
    }

    await Promise.all(
      entries.map(async (en) => {
        let wing = null;
        let snap = null;
        if (state.characterId && String(en.char.id) === String(state.characterId) && state.lastSnapshot) {
          snap = state.lastSnapshot;
          wing = findButterflyWingEntry(snap);
        }
        if (!wing) {
          const snapRes = await fetchSnapshotForChar(en.char.id);
          if (snapRes && snapRes.snapshot) {
            snap = snapRes.snapshot;
            wing = findButterflyWingEntry(snap);
          }
        }
        if (closed) return;
        en.preSnap = snap;
        const explicitSave = extractSavePointFromObject(snap) || extractSavePointFromObject(en.char);
        en.detectedSaveMap = explicitSave;
        en.wingEntry = wing;
        if (wing && wing.uid !== null) {
          en.cb.disabled = false;
          en.cb.checked = true;
          en.row.classList.remove('ro-fp-char-row-disabled');
          en.statusSpan.classList.remove('ro-fp-char-warn');
          en.statusSpan.textContent =
            '🦋 ×' + wing.qty + (explicitSave ? ' · 存 ' + getTownShortLabel(explicitSave) : '');
          en.cb.addEventListener('change', refreshConfirmBtn);
        } else {
          en.cb.disabled = true;
          en.cb.checked = false;
          en.row.classList.add('ro-fp-char-row-disabled');
          en.statusSpan.classList.add('ro-fp-char-warn');
          en.statusSpan.textContent = '⚠️ 無蝴蝶翅膀';
        }
      }),
    );

    if (closed) return;
    const readyCount = entries.filter((en) => en.wingEntry).length;
    summaryEl.textContent =
      '共 ' +
      allChars.length +
      ' 隻角色（' +
      readyCount +
      ' 隻有蝴蝶翅膀；掛機中角色使用後會自動停掛，未掛機角色僅飛回儲存點）：';

    saveOptWrap.style.display = '';

    if (readyCount > 0) {
      quickSelectBar.style.display = 'flex';
      const mkQuickBtn = (text, predicate) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'xp-btn small';
        b.textContent = text;
        b.addEventListener('click', () => {
          if (isExecuting) return;
          entries.forEach((en) => {
            if (!en.cb.disabled && !en.doneAll) en.cb.checked = predicate(en);
          });
          refreshConfirmBtn();
        });
        return b;
      };
      quickSelectBar.appendChild(mkQuickBtn('全選有蝶翅', () => true));
      if (runningCount > 0 && idleCount > 0) {
        quickSelectBar.appendChild(mkQuickBtn('僅選掛機中', (en) => en.isRunning));
        quickSelectBar.appendChild(mkQuickBtn('僅選未掛機', (en) => !en.isRunning));
      }
      quickSelectBar.appendChild(mkQuickBtn('全部取消', () => false));
    }

    refreshConfirmBtn();

    confirmBtn.addEventListener('click', async () => {
      const selected = entries.filter((en) => en.cb.checked && en.wingEntry && !en.doneAll);
      if (selected.length === 0 || isExecuting) return;
      isExecuting = true;
      state.butterflyStopBusy = true;
      const shouldReturnSave = returnSaveCb.checked;
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      closeXBtn.disabled = true;
      returnSaveCb.disabled = true;
      fallbackSelect.disabled = true;
      quickSelectBar.querySelectorAll('button').forEach((b) => {
        b.disabled = true;
      });
      entries.forEach((en) => {
        en.cb.disabled = true;
      });
      confirmBtn.textContent = '執行中…';

      let okCount = 0;
      let failCount = 0;

      try {
        for (let i = 0; i < selected.length; i++) {
          const en = selected[i];
          en.failed = false;
          en.statusSpan.classList.remove('ro-fp-char-warn');

          if (i > 0) {
            await new Promise((r) => setTimeout(r, 200));
          }

          if (!en.wingDone) {
            en.statusSpan.textContent = '使用蝶翅中…';
            const useRes = await sendCommandWithRetry(
              en.char.id,
              { type: 'useItem', uid: en.wingEntry.uid },
              {
                maxRetries: 3,
                onRetry: (attempt, max) => {
                  en.statusSpan.textContent = '蝶翅重試 (' + attempt + '/' + max + ')…';
                },
              },
            );
            if (!useRes.ok) {
              failCount++;
              en.failed = true;
              en.statusSpan.classList.add('ro-fp-char-warn');
              en.statusSpan.textContent =
                '❌ 蝶翅失敗' +
                (useRes.status ? '(' + useRes.status + ')' : '') +
                (useRes.error ? ' ' + useRes.error : '');
              continue;
            }
            en.wingDone = true;
            en.postUseSnap =
              (useRes.data && useRes.data.view && useRes.data.view.snapshot) || null;
          }

          const isCurrent = state.characterId && String(en.char.id) === String(state.characterId);
          const liveStopBtn = isCurrent ? findLiveStopBtn(stackEl, nativeActionBtn) : null;
          const shouldStop = en.isRunning || Boolean(liveStopBtn) || en.stopDone;

          if (shouldStop && !en.stopDone) {
            en.statusSpan.textContent = '停止掛機中…';
            await new Promise((r) => setTimeout(r, 150));

            let stopRes;
            if (liveStopBtn) {
              stopRes = await clickNativeActionWithRetry({
                charId: en.char.id,
                nativeBtn: liveStopBtn,
                stackEl,
                actionType: 'stop',
                onRetry: (attempt, max) => {
                  en.statusSpan.textContent = '停掛重試 (' + attempt + '/' + max + ')…';
                },
              });
            } else {
              stopRes = await sendCommandWithRetry(
                en.char.id,
                { type: 'stop' },
                {
                  maxRetries: 3,
                  onRetry: (attempt, max) => {
                    en.statusSpan.textContent = '停掛重試 (' + attempt + '/' + max + ')…';
                  },
                },
              );
            }

            if (!stopRes.ok) {
              failCount++;
              en.failed = true;
              en.statusSpan.classList.add('ro-fp-char-warn');
              en.statusSpan.textContent =
                '⚠️ 已飛回但停掛失敗' +
                (stopRes.status ? '(' + stopRes.status + ')' : '') +
                (stopRes.error ? ' ' + stopRes.error : '');
              continue;
            }
            en.stopDone = true;
            patchAccountCharState(en.char.id, false, null);
            en.postStopSnap =
              (stopRes.data && stopRes.data.view && stopRes.data.view.snapshot) ||
              (isCurrent ? state.lastSnapshot : null);
          }

          if (shouldReturnSave && !en.mapDone) {
            const saveTarget = resolveSavePointMapId({
              preSnap: en.preSnap,
              postUseSnap: en.postUseSnap,
              postStopSnap: en.postStopSnap,
              charInfo: en.char,
              allowFallback: true,
            });
            if (saveTarget && saveTarget.mapId) {
              en.statusSpan.textContent = '回儲存點中…';
              await new Promise((r) => setTimeout(r, 150));
              const mapRes = await executeReturnToSavePoint(en.char.id, saveTarget.mapId, {
                preSnap: en.preSnap,
                postUseSnap: en.postUseSnap,
                postStopSnap: en.postStopSnap,
                ensureStopped: shouldStop,
                onRetry: (attempt, max) => {
                  en.statusSpan.textContent = '回儲存點重試 (' + attempt + '/' + max + ')…';
                },
              });
              if (!mapRes.ok) {
                failCount++;
                en.failed = true;
                en.statusSpan.classList.add('ro-fp-char-warn');
                en.statusSpan.textContent =
                  (shouldStop ? '⚠️ 已停掛但回儲存點失敗' : '⚠️ 已蝶翅但回儲存點失敗') +
                  (mapRes.status ? '(' + mapRes.status + ')' : '') +
                  (mapRes.error ? ' ' + mapRes.error : '');
                continue;
              }
              en.mapDone = true;
              en.resolvedTownLabel = getTownShortLabel(saveTarget.mapId);
              en.mapAlreadyThere = Boolean(mapRes.alreadyThere);
              patchAccountCharState(en.char.id, false, saveTarget.mapId);
            } else {
              en.mapDone = true;
            }
          } else {
            en.mapDone = true;
          }

          if (!en.sitDone) {
            en.statusSpan.textContent = '坐下休息中…';
            await new Promise((r) => setTimeout(r, 120));
            const sitRes = await executeRestSit(en.char.id, {
              ensureStopped: shouldStop,
              onRetry: (attempt, max) => {
                en.statusSpan.textContent = '坐下重試 (' + attempt + '/' + max + ')…';
              },
            });
            if (!sitRes.ok) {
              failCount++;
              en.failed = true;
              en.statusSpan.classList.add('ro-fp-char-warn');
              en.statusSpan.textContent =
                (shouldStop ? '⚠️ 已停掛但坐下失敗' : '⚠️ 已蝶翅但坐下失敗') +
                (sitRes.status ? '(' + sitRes.status + ')' : '') +
                (sitRes.error ? ' ' + sitRes.error : '');
              continue;
            }
            en.sitDone = true;
          }

          en.doneAll = true;
          okCount++;
          if (en.resolvedTownLabel) {
            en.statusSpan.textContent = en.mapAlreadyThere
              ? (shouldStop ? '✅ 已停掛（已在 ' : '✅ 已在 ') + en.resolvedTownLabel + '，已坐下）'
              : (shouldStop ? '✅ 已停掛、回 ' : '✅ 已蝶翅、回 ') + en.resolvedTownLabel + ' 並坐下';
          } else {
            en.statusSpan.textContent = shouldStop ? '✅ 已飛回、停掛並坐下' : '✅ 已飛回儲存點並坐下';
          }
        }
      } finally {
        isExecuting = false;
        state.butterflyStopBusy = false;
        closeXBtn.disabled = false;
        cancelBtn.disabled = false;
        cancelBtn.textContent = '關閉';

        const remainingFailed = entries.filter((en) => en.failed);
        const totalDoneCount = entries.filter((en) => en.doneAll).length;
        if (remainingFailed.length > 0) {
          returnSaveCb.disabled = false;
          fallbackSelect.disabled = !returnSaveCb.checked;
          entries.forEach((en) => {
            if (en.failed) {
              en.cb.disabled = false;
              en.cb.checked = true;
            } else {
              en.cb.disabled = true;
              en.cb.checked = false;
            }
          });
          confirmBtn.style.display = '';
          confirmBtn.disabled = false;
          confirmBtn.textContent = '🔄 重試失敗角色（' + remainingFailed.length + ' 隻）';
          summaryEl.textContent =
            '目前完成 ' +
            totalDoneCount +
            ' 隻，仍有 ' +
            remainingFailed.length +
            ' 隻失敗，可按下方按鈕重試（已成功步驟不會重複消耗蝶翅）：';
        } else {
          confirmBtn.style.display = 'none';
          summaryEl.textContent = '執行完畢：成功 ' + totalDoneCount + ' 隻。';
        }
        showButterflyStatusMsg(
          stackEl,
          '同帳號全角色蝴蝶翅膀執行完成（成功 ' +
            okCount +
            (failCount > 0 ? '／失敗 ' + failCount : '') +
            ' 隻）',
          failCount > 0 ? 6500 : 5000,
        );
        refreshAccountCharsSilent(true);
        scheduleScan();
      }
    });
  }

  async function openStartAllModal(stackEl, nativeActionBtn) {
    if (state.butterflyStopBusy || getActionButtonsLockReason(nativeActionBtn).locked) {
      scheduleScan();
      return;
    }
    ensureModalStyles();
    document
      .querySelectorAll('[data-ro-butterfly-all-modal="1"], [data-ro-start-all-modal="1"], [data-ro-profile-all-modal="1"]')
      .forEach((el) => el.remove());

    const backdrop = document.createElement('div');
    backdrop.className = 'ro-fp-modal-backdrop';
    backdrop.setAttribute('data-ro-start-all-modal', '1');

    const box = document.createElement('div');
    box.className = 'xp-window ro-fp-modal-box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', '同帳號一起開始掛機');

    const titleBar = document.createElement('div');
    titleBar.className = 'xp-title';
    titleBar.style.display = 'flex';
    titleBar.style.alignItems = 'center';
    titleBar.style.justifyContent = 'space-between';

    const titleCap = document.createElement('span');
    titleCap.className = 'caption';
    titleCap.textContent = '▶ 同帳號全角色「開始掛機」';

    const closeXBtn = document.createElement('button');
    closeXBtn.type = 'button';
    closeXBtn.className = 'xp-btn small';
    closeXBtn.textContent = '✕';
    closeXBtn.title = '關閉';

    titleBar.appendChild(titleCap);
    titleBar.appendChild(closeXBtn);

    const body = document.createElement('div');
    body.className = 'ro-fp-modal-body';

    const summaryEl = document.createElement('div');
    summaryEl.textContent = '正在讀取同帳號角色狀態…';

    const mapOptLabel = document.createElement('label');
    mapOptLabel.className = 'ro-fp-modal-opt';
    mapOptLabel.style.display = 'none';
    const mapOptCb = document.createElement('input');
    mapOptCb.type = 'checkbox';
    const mapOptText = document.createElement('span');
    mapOptLabel.appendChild(mapOptCb);
    mapOptLabel.appendChild(mapOptText);

    const listEl = document.createElement('div');
    listEl.className = 'ro-fp-modal-list';
    listEl.style.display = 'none';

    const foot = document.createElement('div');
    foot.className = 'ro-fp-modal-foot';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'xp-btn';
    cancelBtn.textContent = '取消';

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'xp-btn primary';
    confirmBtn.textContent = '確認開始';
    confirmBtn.disabled = true;

    foot.appendChild(cancelBtn);
    foot.appendChild(confirmBtn);

    body.appendChild(summaryEl);
    body.appendChild(mapOptLabel);
    body.appendChild(listEl);
    body.appendChild(foot);
    box.appendChild(titleBar);
    box.appendChild(body);
    backdrop.appendChild(box);
    document.body.appendChild(backdrop);

    let closed = false;
    let isExecuting = false;
    function closeModal() {
      if (isExecuting || closed) return;
      closed = true;
      document.removeEventListener('keydown', onModalKeyDown, true);
      backdrop.remove();
    }
    function onModalKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
      }
    }
    document.addEventListener('keydown', onModalKeyDown, true);
    closeXBtn.addEventListener('click', closeModal);
    cancelBtn.addEventListener('click', closeModal);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeModal();
    });

    const charRes = await fetchAccountCharacters();
    if (closed) return;

    if (!charRes.ok) {
      summaryEl.textContent = '讀取同帳號角色清單失敗（HTTP ' + (charRes.status || '網路錯誤') + '），請稍後再試。';
      cancelBtn.textContent = '關閉';
      return;
    }

    const activeIsStarting = Boolean(findLiveStartBtn(stackEl, nativeActionBtn));
    const activeIsStopping = Boolean(findLiveStopBtn(stackEl, nativeActionBtn));

    const allChars = charRes.characters;
    const idleChars = allChars.filter((c) => {
      if (state.characterId && String(c.id) === String(state.characterId)) {
        if (activeIsStopping) return false;
        if (activeIsStarting) return true;
      }
      return c.running !== true;
    });
    const runningCount = Math.max(0, allChars.length - idleChars.length);

    if (idleChars.length === 0) {
      summaryEl.textContent =
        '目前同帳號共 ' + allChars.length + ' 隻角色皆已在掛機中，無需重複啟動。';
      cancelBtn.textContent = '關閉';
      return;
    }

    const currentCharObj = state.characterId
      ? allChars.find((c) => String(c.id) === String(state.characterId))
      : null;
    const snapMapId =
      (state.lastSnapshot &&
        (state.lastSnapshot.mapId ||
          (state.lastSnapshot.character && state.lastSnapshot.character.mapId))) ||
      null;
    const currentMapId = (currentCharObj && currentCharObj.mapId) || snapMapId || '';

    if (currentMapId) {
      const isTown = RO_TOWN_MAP_IDS.has(String(currentMapId).toLowerCase());
      mapOptLabel.style.display = 'flex';
      mapOptCb.checked = !isTown;
      mapOptText.textContent = isTown
        ? '先切換至目前地圖（' + currentMapId + '，目前為城鎮／建議保持不勾選以各角色原地圖開始）'
        : '比照官方隊伍同步切換至目前地圖（' + currentMapId + '）後再開始掛機';
    }

    summaryEl.textContent =
      '共 ' +
      idleChars.length +
      ' 隻待機中（另 ' +
      runningCount +
      ' 隻已在掛機），請選擇要一起開始掛機的角色：';
    listEl.style.display = '';

    const entries = idleChars.map((c) => {
      const row = document.createElement('div');
      row.className = 'ro-fp-char-row';

      const label = document.createElement('label');
      label.className = 'ro-fp-char-label';

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = true;

      const nameWrap = document.createElement('span');
      const isCurrent = state.characterId && String(c.id) === String(state.characterId);
      const lvStr = c.baseLv ? ' Lv.' + c.baseLv : '';
      const mapStr = c.mapId ? ' · ' + c.mapId : '';
      nameWrap.textContent = (c.name || '#' + c.id) + (isCurrent ? '（目前）' : '') + lvStr + mapStr;

      label.appendChild(cb);
      label.appendChild(nameWrap);

      const statusSpan = document.createElement('span');
      statusSpan.className = 'ro-fp-char-meta';
      statusSpan.textContent = '待機中';

      row.appendChild(label);
      row.appendChild(statusSpan);
      listEl.appendChild(row);

      return { char: c, row, cb, statusSpan, mapDone: false, startDone: false, failed: false };
    });

    function refreshConfirmBtn() {
      const checkedEntries = entries.filter((en) => en.cb.checked);
      const count = checkedEntries.length;
      const hasFailedMode = entries.some((en) => en.failed);
      confirmBtn.disabled = count === 0 || isExecuting;
      if (count === 0) {
        confirmBtn.textContent = '請至少勾選 1 隻';
      } else if (hasFailedMode) {
        confirmBtn.textContent = '🔄 重試失敗角色（' + count + ' 隻）';
      } else {
        confirmBtn.textContent = '確認開始（' + count + ' 隻）';
      }
    }

    entries.forEach((en) => {
      en.cb.addEventListener('change', refreshConfirmBtn);
    });
    refreshConfirmBtn();

    confirmBtn.addEventListener('click', async () => {
      const selected = entries.filter((en) => en.cb.checked && !en.startDone);
      if (selected.length === 0 || isExecuting) return;
      isExecuting = true;
      state.butterflyStopBusy = true;
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      closeXBtn.disabled = true;
      mapOptCb.disabled = true;
      entries.forEach((en) => {
        en.cb.disabled = true;
      });
      confirmBtn.textContent = '執行中…';

      const shouldSyncMap = Boolean(currentMapId && mapOptCb.checked);
      let okCount = 0;
      let failCount = 0;

      try {
        for (let i = 0; i < selected.length; i++) {
          const en = selected[i];
          en.failed = false;
          en.statusSpan.classList.remove('ro-fp-char-warn');
          const isCurrent = state.characterId && String(en.char.id) === String(state.characterId);

          if (i > 0) {
            await new Promise((r) => setTimeout(r, 200));
          }

          if (shouldSyncMap && !isCurrent && !en.mapDone && en.char.mapId !== currentMapId) {
            en.statusSpan.textContent = '切換地圖中…';
            const mapRes = await sendCommandWithRetry(
              en.char.id,
              { type: 'selectMap', mapId: currentMapId },
              {
                maxRetries: 3,
                onRetry: (attempt, max) => {
                  en.statusSpan.textContent = '換圖重試 (' + attempt + '/' + max + ')…';
                },
              },
            );
            if (!mapRes.ok) {
              failCount++;
              en.failed = true;
              en.statusSpan.classList.add('ro-fp-char-warn');
              en.statusSpan.textContent =
                '❌ 換圖失敗' +
                (mapRes.status ? '(' + mapRes.status + ')' : '') +
                (mapRes.error ? ' ' + mapRes.error : '');
              continue;
            }
            en.mapDone = true;
            await new Promise((r) => setTimeout(r, 120));
          }

          en.statusSpan.textContent = '開始掛機中…';
          const liveStartBtn = isCurrent ? findLiveStartBtn(stackEl, nativeActionBtn) : null;

          let startRes;
          if (liveStartBtn) {
            startRes = await clickNativeActionWithRetry({
              charId: en.char.id,
              nativeBtn: liveStartBtn,
              stackEl,
              actionType: 'start',
              onRetry: (attempt, max) => {
                en.statusSpan.textContent = '開始重試 (' + attempt + '/' + max + ')…';
              },
            });
          } else {
            startRes = await sendCommandWithRetry(
              en.char.id,
              { type: 'start' },
              {
                maxRetries: 3,
                onRetry: (attempt, max) => {
                  en.statusSpan.textContent = '開始重試 (' + attempt + '/' + max + ')…';
                },
              },
            );
          }

          if (startRes.ok) {
            en.startDone = true;
            patchAccountCharState(en.char.id, true, shouldSyncMap ? currentMapId : null);
            okCount++;
            en.statusSpan.textContent = '✅ 已開始掛機';
          } else {
            failCount++;
            en.failed = true;
            en.statusSpan.classList.add('ro-fp-char-warn');
            en.statusSpan.textContent =
              '❌ 開始失敗' +
              (startRes.status ? '(' + startRes.status + ')' : '') +
              (startRes.error ? ' ' + startRes.error : '');
          }
        }
      } finally {
        isExecuting = false;
        state.butterflyStopBusy = false;
        closeXBtn.disabled = false;
        cancelBtn.disabled = false;
        cancelBtn.textContent = '關閉';

        const remainingFailed = entries.filter((en) => en.failed);
        const totalDoneCount = entries.filter((en) => en.startDone).length;
        if (remainingFailed.length > 0) {
          mapOptCb.disabled = false;
          entries.forEach((en) => {
            if (en.failed) {
              en.cb.disabled = false;
              en.cb.checked = true;
            } else {
              en.cb.disabled = true;
              en.cb.checked = false;
            }
          });
          confirmBtn.style.display = '';
          confirmBtn.disabled = false;
          confirmBtn.textContent = '🔄 重試失敗角色（' + remainingFailed.length + ' 隻）';
          summaryEl.textContent =
            '目前完成 ' +
            totalDoneCount +
            ' 隻，仍有 ' +
            remainingFailed.length +
            ' 隻失敗，可按下方按鈕重試：';
        } else {
          confirmBtn.style.display = 'none';
          summaryEl.textContent = '執行完畢：成功 ' + totalDoneCount + ' 隻。';
        }
        showButterflyStatusMsg(
          stackEl,
          '同帳號全角色開始掛機完成（成功 ' +
            okCount +
            (failCount > 0 ? '／失敗 ' + failCount : '') +
            ' 隻）',
          failCount > 0 ? 6500 : 5000,
        );
        refreshAccountCharsSilent(true);
        scheduleScan();
      }
    });
  }

  const PROFILE_SYNC_BACKUP_PREFIX = STORAGE_PREFIX + 'profileSyncBackup:';
  const PROFILE_CONFIG_KNOWN_KEYS = [
    'targets',
    'lockMap',
    'skills',
    'hpPotion',
    'spPotion',
    'combat',
    'escape',
    'recovery',
    'autoBuy',
    'autoStorage',
    'sit',
    'autoLoot',
    'monsterRules',
    'pet',
    'homun',
    'restock',
    'townBuy',
  ];

  function isLikelyProfileConfig(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    let hits = 0;
    for (let i = 0; i < PROFILE_CONFIG_KNOWN_KEYS.length; i++) {
      if (Object.prototype.hasOwnProperty.call(obj, PROFILE_CONFIG_KNOWN_KEYS[i])) {
        hits++;
        if (hits >= 3) return true;
      }
    }
    return false;
  }

  function deepCloneJson(obj) {
    try {
      return JSON.parse(JSON.stringify(obj));
    } catch (_) {
      return null;
    }
  }

  function arraysEqualExact(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function extractProfilesWithConfigs(snap) {
    const rawProfiles = snap && Array.isArray(snap.profiles) ? snap.profiles : [];
    const names = [];
    const seen = new Set();
    const directConfigsByName = {};
    for (let i = 0; i < rawProfiles.length; i++) {
      const p = rawProfiles[i];
      const pName = p && typeof p.name === 'string' ? p.name.trim() : '';
      if (!pName || seen.has(pName)) continue;
      seen.add(pName);
      names.push(pName);
      if (p && typeof p === 'object') {
        const candidates = [p.config, p.settings, p.data, p.botConfig];
        for (let k = 0; k < candidates.length; k++) {
          if (isLikelyProfileConfig(candidates[k])) {
            const cloned = deepCloneJson(candidates[k]);
            if (cloned) {
              directConfigsByName[pName] = cloned;
              break;
            }
          }
        }
      }
    }
    return { names, directConfigsByName };
  }

  function extractActiveConfigFromSnap(snap, view) {
    const candidates = [
      snap && snap.config,
      snap && snap.botConfig,
      snap && snap.settings,
      snap && snap.idleConfig,
      snap && snap.activeConfig,
      view && view.config,
      view && view.botConfig,
      view && view.settings,
      view && view.idleConfig,
      snap && snap.character && snap.character.config,
      snap && snap.character && snap.character.botConfig,
      snap && snap.character && snap.character.settings,
    ];
    for (let i = 0; i < candidates.length; i++) {
      if (isLikelyProfileConfig(candidates[i])) {
        const cloned = deepCloneJson(candidates[i]);
        if (cloned) return cloned;
      }
    }
    return null;
  }

  function loadProfileSyncBackup(charId) {
    try {
      const raw = localStorage.getItem(PROFILE_SYNC_BACKUP_PREFIX + String(charId));
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        !Array.isArray(parsed.desiredOrder) ||
        !parsed.configsByName ||
        typeof parsed.configsByName !== 'object'
      ) {
        return null;
      }
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function saveProfileSyncBackup(charId, backupObj) {
    const key = PROFILE_SYNC_BACKUP_PREFIX + String(charId);
    try {
      const serialized = JSON.stringify(backupObj);
      localStorage.setItem(key, serialized);
      const readBack = localStorage.getItem(key);
      if (!readBack) return false;
      const parsedBack = JSON.parse(readBack);
      return Boolean(
        parsedBack &&
          parsedBack.configsByName &&
          Array.isArray(parsedBack.desiredOrder) &&
          parsedBack.desiredOrder.every((n) => isLikelyProfileConfig(parsedBack.configsByName[n])),
      );
    } catch (_) {
      return false;
    }
  }

  function clearProfileSyncBackup(charId) {
    try {
      localStorage.removeItem(PROFILE_SYNC_BACKUP_PREFIX + String(charId));
    } catch (_) {}
  }

  function listProfileSyncBackups() {
    const list = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith(PROFILE_SYNC_BACKUP_PREFIX)) continue;
        const charId = k.slice(PROFILE_SYNC_BACKUP_PREFIX.length);
        const item = loadProfileSyncBackup(charId);
        if (item) list.push(item);
      }
    } catch (_) {}
    list.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
    return list;
  }

  async function executeProfileServerReorder(opts) {
    const charId = String((opts && opts.charId) || '');
    const charName = (opts && opts.charName) || '#' + charId;
    const existingBackup = (opts && opts.existingBackup) || null;
    const onProgress = opts && typeof opts.onProgress === 'function' ? opts.onProgress : () => {};

    if (!charId) {
      return { ok: false, stage: 'init', error: '無效的角色 ID' };
    }

    onProgress('讀取目前伺服器設定檔…');
    const initRes = await fetchSnapshotForChar(charId);
    const initSnap = initRes && initRes.snapshot ? initRes.snapshot : null;
    if (!initSnap) {
      return { ok: false, stage: 'init', error: '無法讀取角色最新快照' };
    }

    const extractedInit = extractProfilesWithConfigs(initSnap);
    let liveNames = extractedInit.names;
    let liveActiveProfile =
      typeof initSnap.activeProfile === 'string' ? initSnap.activeProfile.trim() : '';

    let targetOrder = [];
    let configsByName = {};
    let appliedDuringRead = false;

    if (existingBackup) {
      targetOrder = existingBackup.desiredOrder.filter(
        (n) => typeof n === 'string' && n && isLikelyProfileConfig(existingBackup.configsByName[n]),
      );
      if (targetOrder.length === 0) {
        return { ok: false, stage: 'backup', error: '暫存備份內容不完整，無法還原' };
      }
      for (let i = 0; i < targetOrder.length; i++) {
        const cloned = deepCloneJson(existingBackup.configsByName[targetOrder[i]]);
        if (!cloned) {
          return { ok: false, stage: 'backup', error: '暫存設定檔解析失敗' };
        }
        configsByName[targetOrder[i]] = cloned;
      }
      if (typeof existingBackup.originalActiveProfile === 'string') {
        liveActiveProfile = existingBackup.originalActiveProfile.trim();
      }
    } else {
      const requestedOrder = Array.isArray(opts && opts.desiredOrder) ? opts.desiredOrder : [];
      targetOrder = requestedOrder.filter((n) => liveNames.includes(n));
      for (let i = 0; i < liveNames.length; i++) {
        if (!targetOrder.includes(liveNames[i])) {
          targetOrder.push(liveNames[i]);
        }
      }
      if (targetOrder.length <= 1 || arraysEqualExact(targetOrder, liveNames)) {
        return {
          ok: true,
          skipped: true,
          finalNames: liveNames.slice(),
          activeProfile: liveActiveProfile,
          serverOrderMatched: true,
        };
      }

      configsByName = { ...extractedInit.directConfigsByName };
      const missingNames = liveNames.filter((n) => !configsByName[n]);
      if (missingNames.length > 0 && liveActiveProfile && missingNames.includes(liveActiveProfile)) {
        const idxAct = missingNames.indexOf(liveActiveProfile);
        if (idxAct >= 0 && idxAct < missingNames.length - 1) {
          missingNames.splice(idxAct, 1);
          missingNames.push(liveActiveProfile);
        }
      }

      for (let i = 0; i < missingNames.length; i++) {
        const name = missingNames[i];
        onProgress('讀取設定 (' + (i + 1) + '/' + missingNames.length + ')：' + name);
        if (i > 0) {
          await new Promise((r) => setTimeout(r, 220));
        }

        const applyRes = await sendCommandWithRetry(
          charId,
          { type: 'profileApply', name },
          {
            maxRetries: 4,
            onRetry: (attempt, max) => {
              onProgress('讀取重試 (' + attempt + '/' + max + ')：' + name);
            },
          },
        );
        if (!applyRes || !applyRes.ok) {
          if (appliedDuringRead && liveActiveProfile) {
            await sendCommandWithRetry(charId, { type: 'profileApply', name: liveActiveProfile }, { maxRetries: 2 });
          }
          return {
            ok: false,
            stage: 'read',
            error: '讀取「' + name + '」失敗，已安全中止（未刪除任何設定檔）',
          };
        }
        appliedDuringRead = true;

        let appliedView = applyRes.data && applyRes.data.view ? applyRes.data.view : null;
        let appliedSnap =
          (appliedView && appliedView.snapshot) ||
          (applyRes.data && applyRes.data.snapshot) ||
          null;
        let cfg = extractActiveConfigFromSnap(appliedSnap, appliedView);

        const activeMatched =
          appliedSnap &&
          typeof appliedSnap.activeProfile === 'string' &&
          appliedSnap.activeProfile.trim() === name;

        if (!cfg || !activeMatched) {
          for (let poll = 0; poll < 3; poll++) {
            await new Promise((r) => setTimeout(r, 320));
            const pollRes = await fetchSnapshotForChar(charId);
            if (pollRes && pollRes.snapshot) {
              appliedSnap = pollRes.snapshot;
              appliedView = pollRes.view;
              const pollCfg = extractActiveConfigFromSnap(appliedSnap, appliedView);
              const pollActive =
                typeof appliedSnap.activeProfile === 'string'
                  ? appliedSnap.activeProfile.trim()
                  : '';
              if (pollCfg && (!pollActive || pollActive === name)) {
                cfg = pollCfg;
                break;
              }
              if (pollCfg && !cfg) {
                cfg = pollCfg;
              }
            }
          }
        }

        if (!isLikelyProfileConfig(cfg)) {
          if (liveActiveProfile) {
            await sendCommandWithRetry(charId, { type: 'profileApply', name: liveActiveProfile }, { maxRetries: 2 });
          }
          return {
            ok: false,
            stage: 'read',
            error: '無法取得「' + name + '」完整設定，已安全中止（未刪除任何設定檔）',
          };
        }
        configsByName[name] = cfg;
      }

      const allReady =
        liveNames.every((n) => isLikelyProfileConfig(configsByName[n])) &&
        targetOrder.every((n) => isLikelyProfileConfig(configsByName[n]));
      if (!allReady) {
        if (appliedDuringRead && liveActiveProfile) {
          await sendCommandWithRetry(charId, { type: 'profileApply', name: liveActiveProfile }, { maxRetries: 2 });
        }
        return {
          ok: false,
          stage: 'read',
          error: '部分設定檔未能完成讀取驗證，已中止（未刪除任何資料）',
        };
      }
    }

    const backupObj = {
      charId,
      charName,
      createdAt: (existingBackup && existingBackup.createdAt) || Date.now(),
      stage: 'backed_up',
      serverOrder: liveNames.slice(),
      desiredOrder: targetOrder.slice(),
      originalActiveProfile: liveActiveProfile,
      configsByName,
    };

    if (!saveProfileSyncBackup(charId, backupObj)) {
      if (appliedDuringRead && liveActiveProfile) {
        await sendCommandWithRetry(charId, { type: 'profileApply', name: liveActiveProfile }, { maxRetries: 2 });
      }
      return {
        ok: false,
        stage: 'backup',
        error: '無法寫入瀏覽器暫存空間，為保護資料已安全中止（未刪除任何設定檔）',
      };
    }

    backupObj.stage = 'deleting';
    saveProfileSyncBackup(charId, backupObj);

    for (let i = 0; i < liveNames.length; i++) {
      const delName = liveNames[i];
      onProgress('全部刪除舊檔 (' + (i + 1) + '/' + liveNames.length + ')：' + delName);
      if (i > 0) {
        await new Promise((r) => setTimeout(r, 220));
      }
      const delRes = await sendCommandWithRetry(
        charId,
        { type: 'profileDelete', name: delName },
        {
          maxRetries: 4,
          onRetry: (attempt, max) => {
            onProgress('刪除重試 (' + attempt + '/' + max + ')：' + delName);
          },
        },
      );
      if (!delRes || !delRes.ok) {
        const chkRes = await fetchSnapshotForChar(charId);
        const chkNames = chkRes && chkRes.snapshot ? extractProfilesWithConfigs(chkRes.snapshot).names : null;
        if (chkNames && !chkNames.includes(delName)) {
          continue;
        }
        backupObj.stage = 'partial_delete';
        saveProfileSyncBackup(charId, backupObj);
        return {
          ok: false,
          hasBackup: true,
          stage: 'delete',
          error: '刪除「' + delName + '」失敗（已保留瀏覽器完整暫存備份）',
        };
      }
    }

    await new Promise((r) => setTimeout(r, 260));
    const afterDelRes = await fetchSnapshotForChar(charId);
    let remainingAfterDel =
      afterDelRes && afterDelRes.snapshot ? extractProfilesWithConfigs(afterDelRes.snapshot).names : [];
    if (remainingAfterDel.length > 0) {
      for (let i = 0; i < remainingAfterDel.length; i++) {
        const remName = remainingAfterDel[i];
        onProgress('清理殘留舊檔：' + remName);
        await new Promise((r) => setTimeout(r, 240));
        await sendCommandWithRetry(charId, { type: 'profileDelete', name: remName }, { maxRetries: 3 });
      }
      await new Promise((r) => setTimeout(r, 260));
      const recheckDelRes = await fetchSnapshotForChar(charId);
      remainingAfterDel =
        recheckDelRes && recheckDelRes.snapshot
          ? extractProfilesWithConfigs(recheckDelRes.snapshot).names
          : [];
      if (remainingAfterDel.length > 0) {
        backupObj.stage = 'partial_delete';
        saveProfileSyncBackup(charId, backupObj);
        return {
          ok: false,
          hasBackup: true,
          stage: 'delete',
          error: '仍有未清除的設定檔（' + remainingAfterDel.join('、') + '），已保留暫存備份',
        };
      }
    }

    backupObj.stage = 'writing';
    saveProfileSyncBackup(charId, backupObj);

    for (let i = 0; i < targetOrder.length; i++) {
      const saveName = targetOrder[i];
      const saveCfg = deepCloneJson(configsByName[saveName]);
      if (!isLikelyProfileConfig(saveCfg)) {
        backupObj.stage = 'partial_write';
        saveProfileSyncBackup(charId, backupObj);
        return {
          ok: false,
          hasBackup: true,
          stage: 'write',
          error: '「' + saveName + '」暫存設定異常，已停止寫入並保留備份',
        };
      }
      onProgress('依序寫入 (' + (i + 1) + '/' + targetOrder.length + ')：' + saveName);
      if (i > 0) {
        await new Promise((r) => setTimeout(r, 240));
      }
      let saveRes = await sendCommandWithRetry(
        charId,
        { type: 'profileSave', name: saveName, config: saveCfg },
        {
          maxRetries: 4,
          onRetry: (attempt, max) => {
            onProgress('寫入重試 (' + attempt + '/' + max + ')：' + saveName);
          },
        },
      );
      if (!saveRes || !saveRes.ok) {
        const chkWriteRes = await fetchSnapshotForChar(charId);
        const chkWriteNames =
          chkWriteRes && chkWriteRes.snapshot
            ? extractProfilesWithConfigs(chkWriteRes.snapshot).names
            : [];
        if (!chkWriteNames.includes(saveName)) {
          await new Promise((r) => setTimeout(r, 900));
          saveRes = await sendCommandWithRetry(
            charId,
            { type: 'profileSave', name: saveName, config: saveCfg },
            { maxRetries: 2 },
          );
        } else {
          saveRes = { ok: true };
        }
      }
      if (!saveRes || !saveRes.ok) {
        backupObj.stage = 'partial_write';
        saveProfileSyncBackup(charId, backupObj);
        return {
          ok: false,
          hasBackup: true,
          stage: 'write',
          error: '寫入「' + saveName + '」失敗（已保留瀏覽器暫存，可點擊一鍵還原）',
        };
      }
    }

    await new Promise((r) => setTimeout(r, 280));
    let verifyRes = await fetchSnapshotForChar(charId);
    let finalNames =
      verifyRes && verifyRes.snapshot ? extractProfilesWithConfigs(verifyRes.snapshot).names : [];
    const missingAfterWrite = targetOrder.filter((n) => !finalNames.includes(n));
    if (missingAfterWrite.length > 0) {
      for (let i = 0; i < missingAfterWrite.length; i++) {
        const mName = missingAfterWrite[i];
        onProgress('補寫遺漏項目：' + mName);
        await new Promise((r) => setTimeout(r, 280));
        await sendCommandWithRetry(
          charId,
          { type: 'profileSave', name: mName, config: deepCloneJson(configsByName[mName]) },
          { maxRetries: 3 },
        );
      }
      await new Promise((r) => setTimeout(r, 280));
      verifyRes = await fetchSnapshotForChar(charId);
      finalNames =
        verifyRes && verifyRes.snapshot ? extractProfilesWithConfigs(verifyRes.snapshot).names : [];
      const stillMissing = targetOrder.filter((n) => !finalNames.includes(n));
      if (stillMissing.length > 0) {
        backupObj.stage = 'partial_write';
        saveProfileSyncBackup(charId, backupObj);
        return {
          ok: false,
          hasBackup: true,
          stage: 'verify',
          error: '部分設定檔未確認寫入伺服器（' + stillMissing.join('、') + '），已保留暫存備份',
        };
      }
    }

    const activeAfter =
      verifyRes && verifyRes.snapshot && typeof verifyRes.snapshot.activeProfile === 'string'
        ? verifyRes.snapshot.activeProfile.trim()
        : '';
    if (
      liveActiveProfile &&
      targetOrder.includes(liveActiveProfile) &&
      (appliedDuringRead || activeAfter !== liveActiveProfile)
    ) {
      onProgress('還原原本配置：' + liveActiveProfile);
      await new Promise((r) => setTimeout(r, 200));
      await sendCommandWithRetry(
        charId,
        { type: 'profileApply', name: liveActiveProfile },
        { maxRetries: 3 },
      );
    }

    clearProfileSyncBackup(charId);

    const serverOrderMatched = arraysEqualExact(finalNames, targetOrder);
    const effectiveOrder = serverOrderMatched ? finalNames.slice() : targetOrder.slice();
    state.nativeProfileDefaultOrders[charId] = effectiveOrder.slice();
    if (serverOrderMatched) {
      if (state.profileSortOrders && charId in state.profileSortOrders) {
        delete state.profileSortOrders[charId];
        saveProfileSortOrders();
      }
    } else {
      if (!state.profileSortOrders || typeof state.profileSortOrders !== 'object') {
        state.profileSortOrders = {};
      }
      state.profileSortOrders[charId] = targetOrder.slice();
      saveProfileSortOrders();
    }

    return {
      ok: true,
      finalNames: effectiveOrder,
      serverOrderMatched,
      activeProfile: liveActiveProfile,
    };
  }

  async function openProfileAllModal(stackEl, nativeActionBtn) {
    if (state.butterflyStopBusy || getActionButtonsLockReason(nativeActionBtn).locked) {
      scheduleScan();
      return;
    }
    ensureModalStyles();
    document
      .querySelectorAll('[data-ro-butterfly-all-modal="1"], [data-ro-start-all-modal="1"], [data-ro-profile-all-modal="1"]')
      .forEach((el) => el.remove());

    const backdrop = document.createElement('div');
    backdrop.className = 'ro-fp-modal-backdrop';
    backdrop.setAttribute('data-ro-profile-all-modal', '1');

    const box = document.createElement('div');
    box.className = 'xp-window ro-fp-modal-box ro-fp-modal-wide';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', '同帳號全角色設定檔切換');

    const titleBar = document.createElement('div');
    titleBar.className = 'xp-title';
    titleBar.style.display = 'flex';
    titleBar.style.alignItems = 'center';
    titleBar.style.justifyContent = 'space-between';

    const titleCap = document.createElement('span');
    titleCap.className = 'caption';
    titleCap.textContent = '⚙️ 同帳號全角色「設定檔切換」';

    const closeXBtn = document.createElement('button');
    closeXBtn.type = 'button';
    closeXBtn.className = 'xp-btn small';
    closeXBtn.textContent = '✕';
    closeXBtn.title = '關閉';

    titleBar.appendChild(titleCap);
    titleBar.appendChild(closeXBtn);

    const body = document.createElement('div');
    body.className = 'ro-fp-modal-body';

    const summaryRow = document.createElement('div');
    summaryRow.className = 'ro-fp-modal-head-row';

    const summaryEl = document.createElement('span');
    summaryEl.textContent = '正在讀取各角色已儲存的設定檔清單…';

    const sortModeBtn = document.createElement('button');
    sortModeBtn.type = 'button';
    sortModeBtn.className = 'xp-btn small';
    sortModeBtn.textContent = '⇅ 排序設定檔';
    sortModeBtn.title = '調整各角色底下設定檔順序並寫回伺服器';
    sortModeBtn.disabled = true;

    summaryRow.appendChild(summaryEl);
    summaryRow.appendChild(sortModeBtn);

    const backupArea = document.createElement('div');
    backupArea.style.display = 'none';
    backupArea.style.flexDirection = 'column';
    backupArea.style.gap = '6px';

    const listEl = document.createElement('div');
    listEl.className = 'ro-fp-modal-list';
    listEl.style.display = 'none';

    const foot = document.createElement('div');
    foot.className = 'ro-fp-modal-foot';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'xp-btn';
    cancelBtn.textContent = '關閉';

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'xp-btn primary';
    confirmBtn.textContent = '套用設定檔';
    confirmBtn.disabled = true;

    foot.appendChild(cancelBtn);
    foot.appendChild(confirmBtn);

    body.appendChild(summaryRow);
    body.appendChild(backupArea);
    body.appendChild(listEl);
    body.appendChild(foot);
    box.appendChild(titleBar);
    box.appendChild(body);
    backdrop.appendChild(box);
    document.body.appendChild(backdrop);

    let closed = false;
    let isExecuting = false;
    let isSortMode = false;
    let normalSummaryText = '請直接調整各角色要切換的設定檔，選好後按下方按鈕一次套用：';
    function closeModal() {
      if (isExecuting || closed) return;
      closed = true;
      document.removeEventListener('keydown', onModalKeyDown, true);
      backdrop.remove();
    }
    function onModalKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
      }
    }
    document.addEventListener('keydown', onModalKeyDown, true);
    closeXBtn.addEventListener('click', closeModal);
    cancelBtn.addEventListener('click', closeModal);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeModal();
    });

    const charRes = await fetchAccountCharacters();
    if (closed) return;

    if (!charRes.ok) {
      summaryEl.textContent =
        '讀取同帳號角色清單失敗（HTTP ' + (charRes.status || '網路錯誤') + '），請稍後再試。';
      return;
    }

    const allChars = charRes.characters.slice();
    if (allChars.length === 0) {
      summaryEl.textContent = '目前未讀取到任何可用角色。';
      return;
    }

    summaryEl.textContent = '正在讀取 ' + allChars.length + ' 隻角色的設定檔清單…';
    listEl.style.display = '';

    const entries = allChars.map((c) => {
      const row = document.createElement('div');
      row.className = 'ro-fp-char-row';

      const sortHead = document.createElement('div');
      sortHead.className = 'ro-fp-sort-head';
      sortHead.style.display = 'contents';

      const info = document.createElement('div');
      info.className = 'ro-fp-char-info';

      const titleLine = document.createElement('div');
      titleLine.className = 'ro-fp-char-title';
      const isCurrent = state.characterId && String(c.id) === String(state.characterId);
      titleLine.textContent = (c.name || '#' + c.id) + (isCurrent ? '（目前）' : '');

      const subLine = document.createElement('div');
      subLine.className = 'ro-fp-char-sub';
      const lvStr = c.baseLv ? 'Lv.' + c.baseLv : '';
      const runTag = c.running === true ? '掛機中' : '未掛機';
      subLine.textContent = [lvStr, runTag].filter(Boolean).join(' · ');

      info.appendChild(titleLine);
      info.appendChild(subLine);

      const sortHeadRight = document.createElement('div');
      sortHeadRight.className = 'ro-fp-sort-head-actions';

      const sortStatusSpan = document.createElement('span');
      sortStatusSpan.className = 'ro-fp-char-meta';
      sortStatusSpan.textContent = '';

      const resetSortBtn = document.createElement('button');
      resetSortBtn.type = 'button';
      resetSortBtn.className = 'xp-btn small ro-fp-sort-reset';
      resetSortBtn.textContent = '還原';
      resetSortBtn.title = '放棄此角色尚未寫回伺服器的排序調整';
      resetSortBtn.style.display = 'none';

      sortHeadRight.appendChild(sortStatusSpan);
      sortHeadRight.appendChild(resetSortBtn);

      sortHead.appendChild(info);
      sortHead.appendChild(sortHeadRight);

      const profileCell = document.createElement('div');
      profileCell.className = 'ro-fp-profile-cell';

      const selectEl = document.createElement('select');
      selectEl.className = 'ro-fp-profile-select';
      selectEl.disabled = true;
      const loadingOpt = document.createElement('option');
      loadingOpt.value = '';
      loadingOpt.textContent = '讀取中…';
      selectEl.appendChild(loadingOpt);

      const statusSpan = document.createElement('span');
      statusSpan.className = 'ro-fp-char-meta';
      statusSpan.textContent = '';

      profileCell.appendChild(selectEl);
      profileCell.appendChild(statusSpan);

      const sortWrap = document.createElement('div');
      sortWrap.className = 'ro-fp-sort-list';
      sortWrap.style.display = 'none';

      row.appendChild(sortHead);
      row.appendChild(profileCell);
      row.appendChild(sortWrap);
      listEl.appendChild(row);

      return {
        char: c,
        row,
        sortHead,
        sortHeadRight,
        sortStatusSpan,
        resetSortBtn,
        profileCell,
        sortWrap,
        selectEl,
        statusSpan,
        subLine,
        serverProfiles: [],
        profiles: [],
        needsApplyToRead: false,
        initialProfile: '',
        activeProfileRaw: '',
        selectedValue: '',
        canEdit: false,
        failed: false,
        applied: false,
        sortFailed: false,
      };
    });

    function getChangedEntries() {
      return entries.filter((en) => {
        if (!en.canEdit) return false;
        const val = en.selectEl.value || '';
        if (!val) return false;
        return en.failed || (val !== en.initialProfile && !en.applied);
      });
    }

    function getSortDirtyEntries() {
      return entries.filter(
        (en) =>
          en.canEdit &&
          en.profiles.length > 1 &&
          (!arraysEqualExact(en.profiles, en.serverProfiles) || en.sortFailed),
      );
    }

    function renderSelectOptions(en) {
      en.selectEl.textContent = '';
      const hasActiveInList = Boolean(en.activeProfileRaw && en.profiles.includes(en.activeProfileRaw));
      if (!hasActiveInList) {
        const placeholderOpt = document.createElement('option');
        placeholderOpt.value = '';
        placeholderOpt.textContent = en.activeProfileRaw
          ? '— 目前：' + en.activeProfileRaw + '（非配置檔）—'
          : '— 請選擇設定檔 —';
        en.selectEl.appendChild(placeholderOpt);
      }
      en.profiles.forEach((pName) => {
        const opt = document.createElement('option');
        opt.value = pName;
        opt.textContent =
          en.initialProfile && pName === en.initialProfile ? pName + '（目前）' : pName;
        en.selectEl.appendChild(opt);
      });
      const nextVal =
        en.selectedValue && en.profiles.includes(en.selectedValue)
          ? en.selectedValue
          : hasActiveInList
            ? en.activeProfileRaw
            : '';
      en.selectEl.value = nextVal;
      en.selectedValue = en.selectEl.value || '';
    }

    function renderSortList(en) {
      const isDirty = Boolean(
        en.canEdit && en.profiles.length > 1 && !arraysEqualExact(en.profiles, en.serverProfiles),
      );
      en.resetSortBtn.style.display = isSortMode && isDirty && !isExecuting ? '' : 'none';
      if (!isExecuting) {
        en.sortStatusSpan.classList.remove('ro-fp-char-warn', 'ro-fp-char-ok', 'ro-fp-char-accent');
        if (isDirty) {
          en.sortStatusSpan.classList.add('ro-fp-char-accent');
          en.sortStatusSpan.textContent = '待寫回伺服器';
        } else {
          en.sortStatusSpan.textContent = '';
        }
      }
      en.sortWrap.textContent = '';

      if (!en.canEdit || en.profiles.length === 0) {
        const emptyHint = document.createElement('div');
        emptyHint.className = 'ro-fp-char-meta';
        emptyHint.textContent = '（無可排序的設定檔）';
        en.sortWrap.appendChild(emptyHint);
        return;
      }

      if (en.profiles.length === 1) {
        const singleItem = document.createElement('div');
        singleItem.className = 'ro-fp-sort-item';
        const idxEl = document.createElement('span');
        idxEl.className = 'ro-fp-sort-idx';
        idxEl.textContent = '1.';
        const nameEl = document.createElement('span');
        nameEl.className = 'ro-fp-sort-name';
        nameEl.textContent =
          en.profiles[0] + (en.initialProfile === en.profiles[0] ? '（目前）' : '');
        const hintEl = document.createElement('span');
        hintEl.className = 'ro-fp-char-meta';
        hintEl.textContent = '僅 1 個配置';
        singleItem.appendChild(idxEl);
        singleItem.appendChild(nameEl);
        singleItem.appendChild(hintEl);
        en.sortWrap.appendChild(singleItem);
        return;
      }

      en.profiles.forEach((pName, idx) => {
        const item = document.createElement('div');
        item.className = 'ro-fp-sort-item';

        const idxEl = document.createElement('span');
        idxEl.className = 'ro-fp-sort-idx';
        idxEl.textContent = String(idx + 1) + '.';

        const nameEl = document.createElement('span');
        nameEl.className = 'ro-fp-sort-name';
        nameEl.textContent = pName + (en.initialProfile === pName ? '（目前）' : '');
        nameEl.title = pName;

        const actions = document.createElement('div');
        actions.className = 'ro-fp-sort-actions';

        const upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'xp-btn small ro-fp-sort-btn';
        upBtn.textContent = '▲';
        upBtn.title = '上移';
        upBtn.disabled = isExecuting || idx === 0;
        upBtn.addEventListener('click', () => {
          if (isExecuting || idx <= 0) return;
          const next = en.profiles.slice();
          const tmp = next[idx - 1];
          next[idx - 1] = next[idx];
          next[idx] = tmp;
          en.profiles = next;
          en.sortFailed = false;
          renderSortList(en);
          refreshConfirmBtn();
        });

        const downBtn = document.createElement('button');
        downBtn.type = 'button';
        downBtn.className = 'xp-btn small ro-fp-sort-btn';
        downBtn.textContent = '▼';
        downBtn.title = '下移';
        downBtn.disabled = isExecuting || idx >= en.profiles.length - 1;
        downBtn.addEventListener('click', () => {
          if (isExecuting || idx >= en.profiles.length - 1) return;
          const next = en.profiles.slice();
          const tmp = next[idx + 1];
          next[idx + 1] = next[idx];
          next[idx] = tmp;
          en.profiles = next;
          en.sortFailed = false;
          renderSortList(en);
          refreshConfirmBtn();
        });

        actions.appendChild(upBtn);
        actions.appendChild(downBtn);

        item.appendChild(idxEl);
        item.appendChild(nameEl);
        item.appendChild(actions);
        en.sortWrap.appendChild(item);
      });
    }

    function applySortModeUI() {
      sortModeBtn.textContent = isSortMode ? '✕ 退出排序' : '⇅ 排序設定檔';
      sortModeBtn.className = isSortMode ? 'xp-btn small' : 'xp-btn small';
      const anyNeedsSwitch = entries.some((en) => en.canEdit && en.profiles.length > 1 && en.needsApplyToRead);
      summaryEl.textContent = isSortMode
        ? anyNeedsSwitch
          ? '調整 ▲／▼ 後按「☁️ 寫回伺服器排序」：將先全部讀取至瀏覽器暫存 → 全部刪除 → 依新順序寫回（會短暫切換後還原原配置）：'
          : '調整 ▲／▼ 後按「☁️ 寫回伺服器排序」：將透過瀏覽器暫存備份 → 全部刪除 → 依新順序寫回伺服器：'
        : normalSummaryText;
      entries.forEach((en) => {
        if (isSortMode) {
          en.row.classList.add('ro-fp-char-row-sort');
          en.sortHead.style.display = '';
          en.sortHeadRight.style.display = '';
          en.profileCell.style.display = 'none';
          en.sortWrap.style.display = '';
          renderSortList(en);
        } else {
          en.row.classList.remove('ro-fp-char-row-sort');
          en.sortHead.style.display = 'contents';
          en.sortHeadRight.style.display = 'none';
          en.resetSortBtn.style.display = 'none';
          en.profileCell.style.display = '';
          en.sortWrap.style.display = 'none';
          if (en.canEdit) {
            renderSelectOptions(en);
          }
        }
      });
      cancelBtn.textContent = isSortMode ? '取消排序' : '關閉';
      refreshConfirmBtn();
    }

    entries.forEach((en) => {
      en.resetSortBtn.addEventListener('click', () => {
        if (isExecuting) return;
        en.profiles = applyProfileSortOrder(en.char.id, en.serverProfiles);
        en.sortFailed = false;
        renderSortList(en);
        refreshConfirmBtn();
      });
    });

    function refreshConfirmBtn() {
      if (isSortMode) {
        const sortDirty = getSortDirtyEntries();
        const sortFailedCount = sortDirty.filter((en) => en.sortFailed).length;
        if (isExecuting) {
          confirmBtn.disabled = true;
          confirmBtn.textContent = '寫回伺服器中…';
        } else if (sortFailedCount > 0) {
          confirmBtn.disabled = false;
          confirmBtn.textContent = '🔄 重試寫回排序（' + sortDirty.length + ' 隻）';
        } else if (sortDirty.length > 0) {
          confirmBtn.disabled = false;
          confirmBtn.textContent = '☁️ 寫回伺服器排序（' + sortDirty.length + ' 隻）';
        } else {
          confirmBtn.disabled = true;
          confirmBtn.textContent = '☁️ 寫回伺服器排序（尚未變更）';
        }
        return;
      }

      const failedEntries = entries.filter((en) => en.failed && en.canEdit && en.selectEl.value);
      const changedEntries = getChangedEntries();
      if (isExecuting) {
        confirmBtn.disabled = true;
        confirmBtn.textContent = '套用中…';
        return;
      }
      if (failedEntries.length > 0) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = '🔄 重試失敗角色（' + failedEntries.length + ' 隻）';
      } else if (changedEntries.length > 0) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = '套用設定檔（' + changedEntries.length + ' 隻）';
      } else {
        confirmBtn.disabled = true;
        confirmBtn.textContent = '套用設定檔（尚未變更）';
      }
    }

    function renderBackupRecoveryArea() {
      const backups = listProfileSyncBackups();
      backupArea.textContent = '';
      if (backups.length === 0) {
        backupArea.style.display = 'none';
        return;
      }
      backupArea.style.display = 'flex';
      backups.forEach((bk) => {
        const bar = document.createElement('div');
        bar.className = 'ro-fp-backup-banner';

        const msg = document.createElement('span');
        const labelChar = bk.charName || '#' + bk.charId;
        msg.textContent =
          '⚠️ 偵測到「' +
          labelChar +
          '」有未完成的設定檔排序暫存（共 ' +
          bk.desiredOrder.length +
          ' 個配置），建議立即還原／完成寫入：';

        const btns = document.createElement('div');
        btns.className = 'ro-fp-backup-actions';

        const restoreBtn = document.createElement('button');
        restoreBtn.type = 'button';
        restoreBtn.className = 'xp-btn primary small';
        restoreBtn.textContent = '🛟 繼續補寫／還原';

        const discardBtn = document.createElement('button');
        discardBtn.type = 'button';
        discardBtn.className = 'xp-btn small';
        discardBtn.textContent = '捨棄暫存';

        restoreBtn.addEventListener('click', async () => {
          if (isExecuting) return;
          isExecuting = true;
          state.butterflyStopBusy = true;
          restoreBtn.disabled = true;
          discardBtn.disabled = true;
          sortModeBtn.disabled = true;
          cancelBtn.disabled = true;
          closeXBtn.disabled = true;
          confirmBtn.disabled = true;
          try {
            const recRes = await executeProfileServerReorder({
              charId: bk.charId,
              charName: bk.charName,
              existingBackup: bk,
              onProgress: (txt) => {
                msg.textContent = '🛟 還原「' + labelChar + '」：' + txt;
              },
            });
            if (recRes.ok) {
              const matchedEn = entries.find((en) => String(en.char.id) === String(bk.charId));
              if (matchedEn) {
                matchedEn.serverProfiles = recRes.finalNames.slice();
                matchedEn.profiles = recRes.finalNames.slice();
                matchedEn.sortFailed = false;
                if (recRes.activeProfile && matchedEn.profiles.includes(recRes.activeProfile)) {
                  matchedEn.initialProfile = recRes.activeProfile;
                  matchedEn.activeProfileRaw = recRes.activeProfile;
                  matchedEn.selectedValue = recRes.activeProfile;
                }
                renderSelectOptions(matchedEn);
                if (isSortMode) renderSortList(matchedEn);
              }
              syncNativeProfileSelects();
              showButterflyStatusMsg(stackEl, '已從暫存完成「' + labelChar + '」設定檔排序與還原！', 5000);
            } else {
              msg.textContent = '❌ 還原失敗：' + (recRes.error || '請稍後再試');
            }
          } finally {
            isExecuting = false;
            state.butterflyStopBusy = false;
            sortModeBtn.disabled = !entries.some((en) => en.canEdit && en.profiles.length > 1);
            cancelBtn.disabled = false;
            closeXBtn.disabled = false;
            renderBackupRecoveryArea();
            refreshConfirmBtn();
          }
        });

        discardBtn.addEventListener('click', () => {
          if (isExecuting) return;
          clearProfileSyncBackup(bk.charId);
          renderBackupRecoveryArea();
        });

        btns.appendChild(restoreBtn);
        btns.appendChild(discardBtn);
        bar.appendChild(msg);
        bar.appendChild(btns);
        backupArea.appendChild(bar);
      });
    }

    renderBackupRecoveryArea();

    await Promise.all(
      entries.map(async (en) => {
        const snapRes = await fetchSnapshotForChar(en.char.id);
        if (closed) return;
        const snap = snapRes && snapRes.snapshot ? snapRes.snapshot : null;
        if (!snap) {
          en.selectEl.textContent = '';
          const errOpt = document.createElement('option');
          errOpt.value = '';
          errOpt.textContent = '讀取失敗';
          en.selectEl.appendChild(errOpt);
          en.selectEl.disabled = true;
          en.row.classList.add('ro-fp-char-row-disabled');
          en.statusSpan.classList.add('ro-fp-char-warn');
          en.statusSpan.textContent = '無法取得設定檔';
          return;
        }

        const extracted = extractProfilesWithConfigs(snap);
        const profileNames = extracted.names;
        const activeProfile =
          typeof snap.activeProfile === 'string' ? snap.activeProfile.trim() : '';

        en.serverProfiles = profileNames.slice();
        en.profiles = applyProfileSortOrder(en.char.id, profileNames);
        en.needsApplyToRead = profileNames.some((n) => !extracted.directConfigsByName[n]);
        en.activeProfileRaw = activeProfile;
        en.initialProfile = profileNames.includes(activeProfile) ? activeProfile : '';
        en.selectedValue = en.initialProfile || '';

        const lvStr = en.char.baseLv ? 'Lv.' + en.char.baseLv : '';
        const runTag =
          snapRes && snapRes.view && typeof snapRes.view.running === 'boolean'
            ? snapRes.view.running
              ? '掛機中'
              : '未掛機'
            : en.char.running === true
              ? '掛機中'
              : '未掛機';
        en.subLine.textContent = [lvStr, runTag, activeProfile ? '目前：' + activeProfile : '']
          .filter(Boolean)
          .join(' · ');

        if (profileNames.length === 0) {
          en.selectEl.textContent = '';
          const emptyOpt = document.createElement('option');
          emptyOpt.value = '';
          emptyOpt.textContent = '（尚未儲存設定檔）';
          en.selectEl.appendChild(emptyOpt);
          en.selectEl.disabled = true;
          en.row.classList.add('ro-fp-char-row-disabled');
          en.statusSpan.textContent = '無可用配置';
          return;
        }

        en.canEdit = true;
        renderSelectOptions(en);
        en.selectEl.disabled = false;

        en.selectEl.addEventListener('change', () => {
          en.failed = false;
          en.applied = false;
          en.statusSpan.classList.remove('ro-fp-char-warn', 'ro-fp-char-ok', 'ro-fp-char-accent');
          const picked = en.selectEl.value || '';
          en.selectedValue = picked;
          if (picked && picked !== en.initialProfile) {
            en.row.classList.add('ro-fp-char-row-changed');
            en.statusSpan.classList.add('ro-fp-char-accent');
            en.statusSpan.textContent = '待套用變更';
          } else {
            en.row.classList.remove('ro-fp-char-row-changed');
            en.statusSpan.textContent = '';
          }
          refreshConfirmBtn();
        });
      }),
    );

    if (closed) return;

    const editableCount = entries.filter((en) => en.canEdit).length;
    const anySortable = entries.some((en) => en.canEdit && en.profiles.length > 1);
    if (editableCount === 0) {
      normalSummaryText = '目前同帳號角色皆尚未在伺服器儲存任何配置檔。';
    } else {
      normalSummaryText = '請直接調整各角色要切換的設定檔，選好後按下方按鈕一次套用：';
    }
    summaryEl.textContent = normalSummaryText;
    sortModeBtn.disabled = !anySortable;
    sortModeBtn.addEventListener('click', () => {
      if (isExecuting || !anySortable) return;
      if (isSortMode) {
        entries.forEach((en) => {
          en.profiles = applyProfileSortOrder(en.char.id, en.serverProfiles);
          en.sortFailed = false;
        });
        isSortMode = false;
      } else {
        isSortMode = true;
      }
      applySortModeUI();
    });
    cancelBtn.removeEventListener('click', closeModal);
    cancelBtn.addEventListener('click', () => {
      if (isExecuting) return;
      if (isSortMode) {
        entries.forEach((en) => {
          en.profiles = applyProfileSortOrder(en.char.id, en.serverProfiles);
          en.sortFailed = false;
        });
        isSortMode = false;
        applySortModeUI();
        return;
      }
      closeModal();
    });
    refreshConfirmBtn();

    confirmBtn.addEventListener('click', async () => {
      if (isExecuting) return;

      if (isSortMode) {
        const dirtyList = getSortDirtyEntries();
        if (dirtyList.length === 0) return;

        isExecuting = true;
        state.butterflyStopBusy = true;
        sortModeBtn.disabled = true;
        cancelBtn.disabled = true;
        closeXBtn.disabled = true;
        entries.forEach((en) => {
          if (isSortMode) renderSortList(en);
        });
        refreshConfirmBtn();

        let okCount = 0;
        let failCount = 0;
        let fallbackLocalCount = 0;

        try {
          for (let i = 0; i < dirtyList.length; i++) {
            const en = dirtyList[i];
            en.sortFailed = false;
            en.sortStatusSpan.classList.remove('ro-fp-char-warn', 'ro-fp-char-ok', 'ro-fp-char-accent');
            en.sortStatusSpan.textContent = '準備寫回…';

            if (i > 0) {
              await new Promise((r) => setTimeout(r, 250));
            }

            const res = await executeProfileServerReorder({
              charId: String(en.char.id),
              charName: en.char.name || '#' + en.char.id,
              desiredOrder: en.profiles.slice(),
              onProgress: (msg) => {
                en.sortStatusSpan.classList.remove('ro-fp-char-warn', 'ro-fp-char-ok');
                en.sortStatusSpan.classList.add('ro-fp-char-accent');
                en.sortStatusSpan.textContent = msg;
              },
            });

            if (res.ok) {
              okCount++;
              en.sortFailed = false;
              en.serverProfiles = res.finalNames.slice();
              en.profiles = res.finalNames.slice();
              if (res.activeProfile && en.profiles.includes(res.activeProfile)) {
                en.initialProfile = res.activeProfile;
                en.activeProfileRaw = res.activeProfile;
                en.selectedValue = res.activeProfile;
              }
              en.sortStatusSpan.classList.remove('ro-fp-char-warn', 'ro-fp-char-accent');
              en.sortStatusSpan.classList.add('ro-fp-char-ok');
              if (res.serverOrderMatched) {
                en.sortStatusSpan.textContent = '✅ 已寫回伺服器';
              } else {
                fallbackLocalCount++;
                en.sortStatusSpan.textContent = '✅ 已重建並由瀏覽器維持排序';
              }
              renderSelectOptions(en);
            } else {
              failCount++;
              en.sortFailed = true;
              en.sortStatusSpan.classList.remove('ro-fp-char-ok', 'ro-fp-char-accent');
              en.sortStatusSpan.classList.add('ro-fp-char-warn');
              en.sortStatusSpan.textContent = '❌ ' + (res.error || '寫回失敗');
            }
          }
        } finally {
          isExecuting = false;
          state.butterflyStopBusy = false;
          sortModeBtn.disabled = !anySortable;
          closeXBtn.disabled = false;
          cancelBtn.disabled = false;
          entries.forEach((en) => {
            if (isSortMode) {
              en.resetSortBtn.style.display =
                en.canEdit &&
                en.profiles.length > 1 &&
                !arraysEqualExact(en.profiles, en.serverProfiles)
                  ? ''
                  : 'none';
              en.sortWrap.querySelectorAll('button').forEach((btn) => {
                const idxBtn = Number(btn.dataset.idx);
                if (Number.isNaN(idxBtn)) btn.disabled = false;
              });
              // Re-enable ▲ / ▼ cleanly by re-rendering items only if not showing result status
              en.sortWrap.querySelectorAll('.ro-fp-sort-item').forEach((item, idx, arr) => {
                const btns = item.querySelectorAll('button');
                if (btns[0]) btns[0].disabled = idx === 0;
                if (btns[1]) btns[1].disabled = idx >= arr.length - 1;
              });
            }
          });
          renderBackupRecoveryArea();
          refreshConfirmBtn();
          syncNativeProfileSelects();
          refreshAccountCharsSilent(true);
          scheduleScan();

          if (failCount > 0) {
            summaryEl.textContent =
              '寫回完成 ' + okCount + ' 隻，有 ' + failCount + ' 隻失敗（若暫存保留可點擊上方還原或重試）：';
          } else if (fallbackLocalCount > 0) {
            summaryEl.textContent =
              '✅ 已重建 ' + okCount + ' 隻設定檔（伺服器固定字母序，已同步由瀏覽器接手顯示順序）。';
          } else {
            summaryEl.textContent =
              '✅ 已成功將 ' + okCount + ' 隻角色的設定檔新順序寫回伺服器！';
          }
          showButterflyStatusMsg(
            stackEl,
            '設定檔順序寫回伺服器完成（成功 ' +
              okCount +
              (failCount > 0 ? '／失敗 ' + failCount : '') +
              ' 隻）',
            failCount > 0 ? 6500 : 5000,
          );
        }
        return;
      }

      const targetList = getChangedEntries();
      if (targetList.length === 0) return;

      isExecuting = true;
      state.butterflyStopBusy = true;
      sortModeBtn.disabled = true;
      cancelBtn.disabled = true;
      closeXBtn.disabled = true;
      entries.forEach((en) => {
        en.selectEl.disabled = true;
      });
      refreshConfirmBtn();

      let okCount = 0;
      let failCount = 0;

      try {
        for (let i = 0; i < targetList.length; i++) {
          const en = targetList[i];
          const targetName = en.selectEl.value || '';
          if (!targetName) continue;

          en.failed = false;
          en.statusSpan.classList.remove('ro-fp-char-warn', 'ro-fp-char-ok', 'ro-fp-char-accent');
          en.statusSpan.textContent = '套用中…';

          if (i > 0) {
            await new Promise((r) => setTimeout(r, 200));
          }

          const applyRes = await sendCommandWithRetry(
            en.char.id,
            { type: 'profileApply', name: targetName },
            {
              maxRetries: 3,
              onRetry: (attempt, max) => {
                en.statusSpan.textContent = '重試 (' + attempt + '/' + max + ')…';
              },
            },
          );

          if (applyRes.ok) {
            okCount++;
            en.applied = true;
            en.failed = false;
            en.initialProfile = targetName;
            en.activeProfileRaw = targetName;
            en.selectedValue = targetName;
            en.row.classList.remove('ro-fp-char-row-changed');
            renderSelectOptions(en);

            const viewObj = applyRes.data && applyRes.data.view ? applyRes.data.view : null;
            const lvStr = en.char.baseLv ? 'Lv.' + en.char.baseLv : '';
            const runTag =
              viewObj && typeof viewObj.running === 'boolean'
                ? viewObj.running
                  ? '掛機中'
                  : '未掛機'
                : en.char.running === true
                  ? '掛機中'
                  : '未掛機';
            en.subLine.textContent = [lvStr, runTag, '目前：' + targetName]
              .filter(Boolean)
              .join(' · ');

            en.statusSpan.classList.add('ro-fp-char-ok');
            en.statusSpan.textContent = '✅ 已套用';
          } else {
            failCount++;
            en.failed = true;
            en.statusSpan.classList.add('ro-fp-char-warn');
            en.statusSpan.textContent =
              '❌ 套用失敗' +
              (applyRes.status ? '(' + applyRes.status + ')' : '') +
              (applyRes.error ? ' ' + applyRes.error : '');
          }
        }
      } finally {
        isExecuting = false;
        state.butterflyStopBusy = false;
        sortModeBtn.disabled = !anySortable;
        closeXBtn.disabled = false;
        cancelBtn.disabled = false;
        entries.forEach((en) => {
          if (en.canEdit) en.selectEl.disabled = false;
        });

        const remainingFailed = entries.filter((en) => en.failed);
        if (remainingFailed.length > 0) {
          normalSummaryText =
            '已完成 ' +
            okCount +
            ' 隻，仍有 ' +
            remainingFailed.length +
            ' 隻套用失敗，可按下方按鈕重試或重新調整選項：';
        } else {
          normalSummaryText =
            '套用完畢：已成功切換 ' + okCount + ' 隻角色設定檔（可繼續調整或關閉）。';
        }
        if (!isSortMode) {
          summaryEl.textContent = normalSummaryText;
        }
        refreshConfirmBtn();
        showButterflyStatusMsg(
          stackEl,
          '同帳號設定檔切換完成（成功 ' +
            okCount +
            (failCount > 0 ? '／失敗 ' + failCount : '') +
            ' 隻）',
          failCount > 0 ? 6500 : 5000,
        );
        refreshAccountCharsSilent(true);
        scheduleScan();
      }
    });
  }

  function enhanceButterflyStopButton() {
    if (!document.body) return;
    if (!CONFIG.enableButterflyStop) {
      document
        .querySelectorAll(
          '[data-ro-butterfly-stop="1"], [data-ro-butterfly-stop-all="1"], [data-ro-start-all="1"], [data-ro-profile-all="1"], [data-ro-butterfly-msg="1"]',
        )
        .forEach((el) => el.remove());
      document.querySelectorAll('[data-ro-aside-stack="1"]').forEach((el) => el.removeAttribute('data-ro-aside-stack'));
      document
        .querySelectorAll('[data-ro-native-split="1"], [data-ro-native-stop-btn="1"]')
        .forEach((el) => {
          el.removeAttribute('data-ro-native-split');
          el.removeAttribute('data-ro-native-stop-btn');
        });
      return;
    }

    const buttons = document.querySelectorAll('aside button, button.xp-btn');
    let nativeActionBtn = null;
    let isStoppingState = false;
    for (let i = 0; i < buttons.length; i++) {
      const b = buttons[i];
      if (b.getAttribute('data-ro-butterfly-stop') === '1') continue;
      if (b.getAttribute('data-ro-butterfly-stop-all') === '1') continue;
      if (b.getAttribute('data-ro-start-all') === '1') continue;
      if (b.getAttribute('data-ro-profile-all') === '1') continue;
      const txt = (b.textContent || '').replace(/\s+/g, '');
      if (txt.includes('停止掛機')) {
        nativeActionBtn = b;
        isStoppingState = true;
        break;
      }
      if (txt.includes('開始掛機')) {
        nativeActionBtn = b;
        isStoppingState = false;
        break;
      }
    }

    if (!nativeActionBtn || !nativeActionBtn.parentElement) {
      document
        .querySelectorAll('[data-ro-butterfly-stop="1"], [data-ro-butterfly-stop-all="1"], [data-ro-start-all="1"], [data-ro-profile-all="1"]')
        .forEach((el) => el.remove());
      document.querySelectorAll('[data-ro-aside-stack="1"]').forEach((el) => {
        if (!el.querySelector('[data-ro-butterfly-msg="1"]')) {
          el.removeAttribute('data-ro-aside-stack');
        }
      });
      document
        .querySelectorAll('[data-ro-native-split="1"], [data-ro-native-stop-btn="1"]')
        .forEach((el) => {
          el.removeAttribute('data-ro-native-split');
          el.removeAttribute('data-ro-native-stop-btn');
        });
      return;
    }

    if (state.characterId) {
      if (!state.accountCharsLoaded) {
        refreshAccountCharsSilent(false);
      }
      if (!hasLoadedInventory(state.lastSnapshot) && state.triedWingSnapshotCharId !== state.characterId) {
        state.triedWingSnapshotCharId = state.characterId;
        refreshSnapshotFromApi();
      }
    }

    const stackEl = nativeActionBtn.parentElement;
    ensureModalStyles();

    let isMultiCharAccount = true;

    if (state.accountCharsLoaded) {
      const chars = state.accountChars || [];
      isMultiCharAccount = chars.length > 1;
    }

    const showStartAll = isMultiCharAccount;
    const showAllWingBtn = isMultiCharAccount;

    const isVerticalStack =
      (stackEl.className || '').includes('flex-col') ||
      (typeof getComputedStyle === 'function' && getComputedStyle(stackEl).flexDirection === 'column');

    if (isVerticalStack) {
      stackEl.setAttribute('data-ro-aside-stack', '1');
      if (showStartAll) {
        nativeActionBtn.setAttribute('data-ro-native-split', '1');
      } else {
        nativeActionBtn.removeAttribute('data-ro-native-split');
      }
    }

    if (nativeActionBtn.getAttribute('data-ro-lock-observed') !== '1' && typeof MutationObserver === 'function') {
      nativeActionBtn.setAttribute('data-ro-lock-observed', '1');
      try {
        const nativeBtnObs = new MutationObserver(() => {
          scheduleScan();
        });
        nativeBtnObs.observe(nativeActionBtn, {
          attributes: true,
          attributeFilter: ['disabled', 'aria-disabled', 'class', 'style'],
        });
      } catch (_) {}
    }

    const lockInfo = getActionButtonsLockReason(nativeActionBtn);

    function applyButtonLockState(btn, defaultTitle) {
      if (!btn) return;
      if (lockInfo.locked) {
        btn.disabled = true;
        btn.setAttribute(lockInfo.attr, '1');
        btn.title = lockInfo.title;
      } else {
        btn.removeAttribute('data-ro-loading-locked');
        if (!state.butterflyStopBusy) {
          btn.disabled = false;
        }
        if (defaultTitle) {
          btn.title = defaultTitle;
        }
      }
    }

    let anchorAfterBtn = nativeActionBtn;
    let startAllBtn = stackEl.querySelector('[data-ro-start-all="1"]');
    const startAllTitle = '列出同帳號待機中的角色，確認後一併切換地圖並開始掛機';

    if (showStartAll) {
      if (!startAllBtn) {
        startAllBtn = document.createElement('button');
        startAllBtn.type = 'button';
        startAllBtn.className = 'xp-btn';
        startAllBtn.setAttribute('data-ro-start-all', '1');
        startAllBtn.style.minHeight = nativeActionBtn.style.minHeight || '36px';
        startAllBtn.style.fontSize = nativeActionBtn.style.fontSize || '13px';
        startAllBtn.textContent = '▶ 全角色開始';
        startAllBtn.title = startAllTitle;
        startAllBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (startAllBtn.disabled || getActionButtonsLockReason(nativeActionBtn).locked) return;
          openStartAllModal(stackEl, nativeActionBtn);
        });
        anchorAfterBtn.insertAdjacentElement('afterend', startAllBtn);
      } else if (startAllBtn.previousElementSibling !== anchorAfterBtn) {
        anchorAfterBtn.insertAdjacentElement('afterend', startAllBtn);
      }
      applyButtonLockState(startAllBtn, startAllTitle);
      anchorAfterBtn = startAllBtn;
    } else if (startAllBtn) {
      startAllBtn.remove();
    }

    let customBtn = stackEl.querySelector('[data-ro-butterfly-stop="1"]');
    if (!customBtn) {
      customBtn = document.createElement('button');
      customBtn.type = 'button';
      customBtn.className = 'xp-btn';
      customBtn.setAttribute('data-ro-butterfly-stop', '1');
      customBtn.style.minHeight = '32px';
      customBtn.style.fontSize = '12px';
      customBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (
          customBtn.disabled ||
          customBtn.getAttribute('data-ro-no-wing') === '1' ||
          getActionButtonsLockReason(nativeActionBtn).locked
        ) {
          return;
        }
        handleButterflyStopClick(stackEl, customBtn, nativeActionBtn);
      });
      anchorAfterBtn.insertAdjacentElement('afterend', customBtn);
    } else if (customBtn.previousElementSibling !== anchorAfterBtn) {
      anchorAfterBtn.insertAdjacentElement('afterend', customBtn);
    }

    const invLoaded = hasLoadedInventory(state.lastSnapshot);
    const wingEntry = invLoaded ? findButterflyWingEntry(state.lastSnapshot) : null;
    if (invLoaded && !wingEntry) {
      customBtn.disabled = true;
      customBtn.setAttribute('data-ro-no-wing', '1');
      if (!state.butterflyStopBusy) {
        customBtn.textContent = '⚠️ 無蝶翅';
      }
      if (lockInfo.locked) {
        customBtn.setAttribute(lockInfo.attr, '1');
        customBtn.title = lockInfo.title;
      } else {
        customBtn.removeAttribute('data-ro-loading-locked');
        customBtn.title = '目前角色背包內沒有蝴蝶翅膀（已防呆鎖定）';
      }
    } else {
      customBtn.removeAttribute('data-ro-no-wing');
      if (!state.butterflyStopBusy) {
        customBtn.textContent = isStoppingState ? '🦋 蝶翅停掛' : '🦋 蝴蝶翅膀';
      }
      const normalWingTitle = isStoppingState
        ? (wingEntry
            ? '使用「蝴蝶翅膀」（剩餘 ' + wingEntry.qty + ' 個）→ 停止掛機' + (state.butterflyReturnSave ? ' → 回到儲存地點' : '') + ' → 坐下'
            : '使用「蝴蝶翅膀」→ 停止掛機' + (state.butterflyReturnSave ? ' → 回到儲存地點' : '') + ' → 坐下')
        : (wingEntry
            ? '使用「蝴蝶翅膀」（剩餘 ' + wingEntry.qty + ' 個）' + (state.butterflyReturnSave ? ' → 回到儲存地點' : '') + ' → 坐下'
            : '使用「蝴蝶翅膀」' + (state.butterflyReturnSave ? ' → 回到儲存地點' : '') + ' → 坐下');
      applyButtonLockState(customBtn, normalWingTitle);
    }

    if (showAllWingBtn) {
      customBtn.removeAttribute('data-ro-span-full');
    } else {
      customBtn.setAttribute('data-ro-span-full', '1');
    }
    anchorAfterBtn = customBtn;

    let allBtn = stackEl.querySelector('[data-ro-butterfly-stop-all="1"]');
    const allWingTitle = '列出同帳號所有角色（含未掛機與掛機中），使用蝴蝶翅膀、為掛機中角色停掛、回到儲存地點並坐下';
    if (showAllWingBtn) {
      if (!allBtn) {
        allBtn = document.createElement('button');
        allBtn.type = 'button';
        allBtn.className = 'xp-btn';
        allBtn.setAttribute('data-ro-butterfly-stop-all', '1');
        allBtn.style.minHeight = '32px';
        allBtn.style.fontSize = '12px';
        allBtn.textContent = '🦋 全角色蝶翅';
        allBtn.title = allWingTitle;
        allBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (allBtn.disabled || getActionButtonsLockReason(nativeActionBtn).locked) return;
          openButterflyAllModal(stackEl, nativeActionBtn);
        });
        anchorAfterBtn.insertAdjacentElement('afterend', allBtn);
      } else if (allBtn.previousElementSibling !== anchorAfterBtn) {
        anchorAfterBtn.insertAdjacentElement('afterend', allBtn);
      }
      allBtn.style.minHeight = '32px';
      allBtn.removeAttribute('data-ro-span-full');
      applyButtonLockState(allBtn, allWingTitle);
      anchorAfterBtn = allBtn;
    } else if (allBtn) {
      allBtn.remove();
    }

    let profileAllBtn = stackEl.querySelector('[data-ro-profile-all="1"]');
    const profileAllTitle = '列出同帳號各角色已儲存的設定檔（配置檔），選擇後可一次套用';
    if (!profileAllBtn) {
      profileAllBtn = document.createElement('button');
      profileAllBtn.type = 'button';
      profileAllBtn.className = 'xp-btn';
      profileAllBtn.setAttribute('data-ro-profile-all', '1');
      profileAllBtn.style.minHeight = '32px';
      profileAllBtn.style.fontSize = '12px';
      profileAllBtn.textContent = '⚙️ 全角色設定檔';
      profileAllBtn.title = profileAllTitle;
      profileAllBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (profileAllBtn.disabled || getActionButtonsLockReason(nativeActionBtn).locked) return;
        openProfileAllModal(stackEl, nativeActionBtn);
      });
      anchorAfterBtn.insertAdjacentElement('afterend', profileAllBtn);
    } else if (profileAllBtn.previousElementSibling !== anchorAfterBtn) {
      anchorAfterBtn.insertAdjacentElement('afterend', profileAllBtn);
    }
    applyButtonLockState(profileAllBtn, profileAllTitle);
  }

  function resolveIdleSettingsCharId(profileSelect) {
    const win = profileSelect.closest('.xp-window') || document;
    const selects = win.querySelectorAll('select');
    let sawNonCurrentWithoutMatch = false;
    for (let i = 0; i < selects.length; i++) {
      const sel = selects[i];
      if (sel === profileSelect) continue;
      const container = sel.closest('div, label, fieldset') || sel.parentElement;
      const ctxText = container ? (container.textContent || '') : '';
      const ariaLabel = sel.getAttribute('aria-label') || '';
      const selOpt = sel.options && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex] : null;
      const optText = selOpt ? (selOpt.textContent || '').trim() : '';
      const isCharSelect =
        ctxText.includes('編輯哪隻角色的掛機設定') ||
        optText.includes('（目前的角色）') ||
        ariaLabel.includes('角色');
      if (!isCharSelect) continue;

      if (sel.dataset.roCharWatchAttached !== '1') {
        sel.dataset.roCharWatchAttached = '1';
        sel.addEventListener('change', () => {
          scheduleScan();
          setTimeout(syncNativeProfileSelects, 60);
          setTimeout(syncNativeProfileSelects, 220);
        });
      }

      const rawVal = (sel.value || '').trim();
      if (rawVal && isValidCharacterIdSegment(rawVal)) {
        if (
          Array.isArray(state.accountChars) &&
          state.accountChars.some((c) => String(c.id) === rawVal)
        ) {
          return rawVal;
        }
        if (!optText.includes('（目前的角色）')) {
          return rawVal;
        }
      }
      if (optText.includes('（目前的角色）') && state.characterId) {
        return String(state.characterId);
      }
      const cleanName = optText.replace(/[（(][^）)]*[）)]s*$/, '').trim();
      if (cleanName && Array.isArray(state.accountChars)) {
        const matched = state.accountChars.find((c) => c && c.name === cleanName);
        if (matched) return String(matched.id);
      }
      if (!optText.includes('（目前的角色）')) {
        sawNonCurrentWithoutMatch = true;
      }
      if (rawVal && isValidCharacterIdSegment(rawVal)) {
        return rawVal;
      }
    }
    if (sawNonCurrentWithoutMatch) {
      return null;
    }
    return state.characterId ? String(state.characterId) : null;
  }

  let requestedAccountCharsForNativeSync = false;
  function syncNativeProfileSelects() {
    const selects = document.querySelectorAll('select[aria-label="選擇配置"]');
    if (!selects || selects.length === 0) return;

    for (let i = 0; i < selects.length; i++) {
      const sel = selects[i];
      const targetCharId = resolveIdleSettingsCharId(sel);
      if (!targetCharId) {
        if (
          !requestedAccountCharsForNativeSync &&
          (!state.accountChars || state.accountChars.length === 0)
        ) {
          requestedAccountCharsForNativeSync = true;
          refreshAccountCharsSilent(false).then(() => {
            syncNativeProfileSelects();
          });
        }
        continue;
      }

      const opts = Array.from(sel.querySelectorAll('option'));
      if (opts.length <= 1) continue;

      const emptyOpts = [];
      const namedOpts = [];
      const namedValues = [];
      for (let k = 0; k < opts.length; k++) {
        const o = opts[k];
        const v = (o.value || '').trim();
        if (!v) {
          emptyOpts.push(o);
        } else {
          namedOpts.push(o);
          namedValues.push(v);
        }
      }
      if (namedOpts.length <= 1) continue;

      const charKey = String(targetCharId);
      const savedDefault = state.nativeProfileDefaultOrders[charKey];
      const sameValueSet =
        Array.isArray(savedDefault) &&
        savedDefault.length === namedValues.length &&
        savedDefault.every((n) => namedValues.includes(n));
      if (!sameValueSet && sel.dataset.roNativeSorted !== '1') {
        state.nativeProfileDefaultOrders[charKey] = namedValues.slice();
      }

      const savedOrder =
        state.profileSortOrders && Array.isArray(state.profileSortOrders[charKey])
          ? state.profileSortOrders[charKey]
          : null;

      let desiredOrder = null;
      if (savedOrder && savedOrder.length > 0) {
        desiredOrder = applyProfileSortOrder(charKey, namedValues);
      } else if (
        sel.dataset.roNativeSorted === '1' &&
        Array.isArray(state.nativeProfileDefaultOrders[charKey])
      ) {
        desiredOrder = state.nativeProfileDefaultOrders[charKey].filter((n) =>
          namedValues.includes(n),
        );
        for (let k = 0; k < namedValues.length; k++) {
          if (!desiredOrder.includes(namedValues[k])) desiredOrder.push(namedValues[k]);
        }
      } else {
        continue;
      }

      if (!desiredOrder || desiredOrder.length !== namedValues.length) continue;

      const expectedSequence = emptyOpts.concat(
        desiredOrder
          .map((name) => namedOpts.find((o) => (o.value || '').trim() === name))
          .filter(Boolean),
      );
      if (expectedSequence.length !== opts.length) continue;

      let alreadySorted = true;
      for (let k = 0; k < opts.length; k++) {
        if (opts[k] !== expectedSequence[k]) {
          alreadySorted = false;
          break;
        }
      }
      if (alreadySorted) {
        if (savedOrder && savedOrder.length > 0) sel.dataset.roNativeSorted = '1';
        else delete sel.dataset.roNativeSorted;
        continue;
      }

      const prevValue = sel.value;
      for (let k = 0; k < expectedSequence.length; k++) {
        sel.appendChild(expectedSequence[k]);
      }
      if (sel.value !== prevValue) {
        sel.value = prevValue;
      }
      if (savedOrder && savedOrder.length > 0) sel.dataset.roNativeSorted = '1';
      else delete sel.dataset.roNativeSorted;
    }
  }

  function scanAndInjectButtons() {
    if (!document.body) return;
    ensureModalStyles();
    syncOfflineReportModal();
    updateTitleHud();
    enhanceChatPanel();
    enhanceGearSettingsMenu();
    enhanceButterflyStopButton();
    syncNativeProfileSelects();

    const inputs = document.querySelectorAll('input');
    inputs.forEach((input) => {
      if (input.dataset.roFriendPickerAttached === '1') return;
      const ph = input.getAttribute('placeholder') || '';
      const aria = input.getAttribute('aria-label') || '';

      // 1. 倉庫「好友寄送」輸入框
      if (CONFIG.enableMailPicker && ph.includes(CONFIG.inputPlaceholderMatch)) {
        const label = input.closest('label');
        const labelText = label ? (label.textContent || '') : '';
        if (label && !labelText.includes('寄給') && !ph.includes('互為好友')) return;
        attachPickerButton(input, 'mail');
        return;
      }

      // 2. 「發起交易」輸入框（aria-label="交易對象" 或所在表單含「提出交易」按鈕）
      if (CONFIG.enableTradePicker) {
        const form = input.closest('form');
        const submitBtn = form ? form.querySelector('button[type="submit"]') : null;
        const submitText = submitBtn ? (submitBtn.textContent || '').trim() : '';
        const isTradeInput = aria.includes(CONFIG.tradeInputAriaLabel) ||
          (form && submitText.includes('提出交易') && ph.includes('角色名稱'));
        if (isTradeInput) {
          attachPickerButton(input, 'trade');
        }
      }
    });
  }

  loadLocalPrefs();

  let scheduled = false;
  function scheduleScan() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      scanAndInjectButtons();
    });
  }

  let gearScanScheduled = false;
  function scheduleGearEnhance() {
    if (gearScanScheduled) return;
    gearScanScheduled = true;
    requestAnimationFrame(() => {
      gearScanScheduled = false;
      enhanceGearSettingsMenu();
    });
  }

  function startObserver() {
    scanAndInjectButtons();
    const observer = new MutationObserver((mutations) => {
      let hasChildList = false;
      let hasHiddenAttr = false;
      let hasButtonLockAttr = false;
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (m.type === 'childList') {
          hasChildList = true;
          break;
        }
        if (m.type === 'attributes') {
          if (m.attributeName === 'hidden') {
            hasHiddenAttr = true;
          } else if (m.attributeName === 'disabled' || m.attributeName === 'aria-disabled') {
            const tgt = m.target;
            if (
              tgt &&
              typeof tgt.hasAttribute === 'function' &&
              !tgt.hasAttribute('data-ro-butterfly-stop') &&
              !tgt.hasAttribute('data-ro-butterfly-stop-all') &&
              !tgt.hasAttribute('data-ro-start-all') &&
              !tgt.hasAttribute('data-ro-profile-all')
            ) {
              hasButtonLockAttr = true;
            }
          }
        }
      }
      if (hasChildList || hasButtonLockAttr) {
        scheduleScan();
      } else if (hasHiddenAttr) {
        scheduleGearEnhance();
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'disabled', 'aria-disabled'],
    });
    document.addEventListener('click', scheduleGearEnhance, true);
    const onTabActiveRefresh = () => {
      if (document.visibilityState === 'hidden' || !state.characterId) return;
      refreshAccountCharsSilent(false);
    };
    window.addEventListener('focus', onTabActiveRefresh);
    document.addEventListener('visibilitychange', onTabActiveRefresh);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserver);
  } else {
    startObserver();
  }
})();
  }
  if (store.get('meiko', true)) { try { runMeiko(); } catch (e) { /* 推薦腳本出錯不影響本腳本 */ } }
  // 技能條件的狀態／技能選單旁加「🔎 分類」（依職業分組＋搜尋；和電腦版、Android 共用 status_picker.js）
  function runStatusPicker() {
// 狀態／技能選單分類（電腦版、Android、iOS 腳本共用）
// 遊戲技能條件裡的「自己有這些狀態」「隊友身上有」「上一招是」等「＋加入…」下拉選單很長，這個腳本在選單旁邊加一個「🔎 分類」按鈕：
// 打開後依職業分組（目前角色學過的職業排最前面）並可搜尋；點選一項就像在原本的選單選它一樣（設定選單的值並送出 change 事件）。
// 不改遊戲選單本身、不讀寫 Cookie／儲存空間、不連網、不點擊遊戲按鈕。分組依遊戲資料中各技能可學的職業整理（2026-12-19）。
(() => {
  const FLAG = '__PQ_STATUS_PICKER__';
  if (location.hostname !== 'playpq.com') return;
  if (window[FLAG]) return;
  window[FLAG] = true;

  const LABELS = new Set(['自己有這些狀態', '自己沒有這些狀態', '隊友身上有', '隊友身上沒有', '有隊友身上沒有',
    '要給的隊友有這些狀態', '要給的隊友沒有這些狀態', '正在打的怪有這些狀態', '正在打的怪沒有這些狀態', '上一招是']);
  const SUFFIX = '：加入';

  const ORDER = ['劍士系', '騎士', '十字軍', '魔法師系', '巫師', '賢者', '弓箭手系', '獵人', '詩人／舞孃',
    '服事系', '祭司', '武僧', '商人系', '鐵匠', '鍊金術師', '盜賊系', '刺客', '流氓', '初心者', '其他（道具、狀態）'];
  const OTHER = '其他（道具、狀態）';
  const FIRST_OF = { 騎士: '劍士系', 十字軍: '劍士系', 巫師: '魔法師系', 賢者: '魔法師系', 獵人: '弓箭手系', '詩人／舞孃': '弓箭手系',
    祭司: '服事系', 武僧: '服事系', 鐵匠: '商人系', 鍊金術師: '商人系', 刺客: '盜賊系', 流氓: '盜賊系' };
  const GROUPS = {
    劍士系: 'SM_AUTOBERSERK SM_BASH SM_ENDURE SM_FATALBLOW SM_MAGNUM SM_MOVINGRECOVERY SM_PROVOKE SM_RECOVERY SM_SWORD SM_TWOHAND',
    騎士: 'KN_AUTOCOUNTER KN_BOWLINGBASH KN_BRANDISHSPEAR KN_CAVALIERMASTERY KN_CHARGEATK KN_PIERCE KN_RIDING KN_SPEARBOOMERANG KN_SPEARMASTERY KN_SPEARSTAB KN_TWOHANDQUICKEN LK_AURABLADE LK_BERSERK LK_CONCENTRATION LK_HEADCRUSH LK_JOINTBEAT LK_PARRYING LK_SPIRALPIERCE LK_TENSIONRELAX',
    十字軍: 'CR_AUTOGUARD CR_DEFENDER CR_DEVOTION CR_GRANDCROSS CR_HOLYCROSS CR_PROVIDENCE CR_REFLECTSHIELD CR_SHIELDBOOMERANG CR_SHIELDCHARGE CR_SHRINK CR_SPEARQUICKEN CR_TRUST PA_GOSPEL PA_PRESSURE PA_SACRIFICE PA_SHIELDCHAIN',
    魔法師系: 'MG_COLDBOLT MG_ENERGYCOAT MG_FIREBALL MG_FIREBOLT MG_FIREWALL MG_FROSTDIVER MG_LIGHTNINGBOLT MG_NAPALMBEAT MG_SAFETYWALL MG_SIGHT MG_SOULSTRIKE MG_SRECOVERY MG_STONECURSE MG_THUNDERSTORM',
    巫師: 'HW_GANBANTEIN HW_GRAVITATION HW_MAGICCRASHER HW_MAGICPOWER HW_NAPALMVULCAN HW_SOULDRAIN WZ_EARTHSPIKE WZ_ESTIMATION WZ_FIREPILLAR WZ_FROSTNOVA WZ_HEAVENDRIVE WZ_ICEWALL WZ_JUPITEL WZ_METEOR WZ_QUAGMIRE WZ_SIGHTBLASTER WZ_SIGHTRASHER WZ_STORMGUST WZ_VERMILION WZ_WATERBALL',
    賢者: 'PF_DOUBLECASTING PF_FOGWALL PF_HPCONVERSION PF_MEMORIZE PF_MINDBREAKER PF_SOULBURN PF_SOULCHANGE PF_SPIDERWEB SA_ABRACADABRA SA_ADVANCEDBOOK SA_AUTOSPELL SA_CASTCANCEL SA_CREATECON SA_DELUGE SA_DISPELL SA_DRAGONOLOGY SA_ELEMENTFIRE SA_ELEMENTGROUND SA_ELEMENTWATER SA_ELEMENTWIND SA_FLAMELAUNCHER SA_FREECAST SA_FROSTWEAPON SA_LANDPROTECTOR SA_LIGHTNINGLOADER SA_MAGICROD SA_SEISMICWEAPON SA_SPELLBREAKER SA_VIOLENTGALE SA_VOLCANO',
    弓箭手系: 'AC_CHARGEARROW AC_CONCENTRATION AC_DOUBLE AC_MAKINGARROW AC_OWL AC_SHOWER AC_VULTURE',
    獵人: 'HT_ANKLESNARE HT_BEASTBANE HT_BLASTMINE HT_BLITZBEAT HT_CLAYMORETRAP HT_DETECTING HT_FALCON HT_FLASHER HT_FREEZINGTRAP HT_LANDMINE HT_PHANTASMIC HT_REMOVETRAP HT_SANDMAN HT_SHOCKWAVE HT_SKIDTRAP HT_SPRINGTRAP HT_STEELCROW HT_TALKIEBOX SN_FALCONASSAULT SN_SHARPSHOOTING SN_SIGHT SN_WINDWALK',
    '詩人／舞孃': 'BA_APPLEIDUN BA_ASSASSINCROSS BA_DISSONANCE BA_FROSTJOKER BA_MUSICALLESSON BA_MUSICALSTRIKE BA_PANGVOICE BA_POEMBRAGI BA_WHISTLE BD_ADAPTATION BD_DRUMBATTLEFIELD BD_ENCORE BD_ETERNALCHAOS BD_INTOABYSS BD_LULLABY BD_RICHMANKIM BD_RINGNIBELUNGEN BD_ROKISWEIL BD_SIEGFRIED CG_ARROWVULCAN CG_HERMODE CG_MARIONETTE CG_MOONLIT CG_TAROTCARD DC_DANCINGLESSON DC_DONTFORGETME DC_FORTUNEKISS DC_HUMMING DC_SCREAM DC_SERVICEFORYOU DC_THROWARROW DC_UGLYDANCE',
    服事系: 'AL_ANGELUS AL_BLESSING AL_CRUCIS AL_CURE AL_DECAGI AL_DEMONBANE AL_DP AL_HEAL AL_HOLYLIGHT AL_HOLYWATER AL_INCAGI AL_PNEUMA AL_RUWACH AL_TELEPORT AL_WARP',
    祭司: 'ALL_RESURRECTION HP_ASSUMPTIO HP_BASILICA HP_MANARECHARGE HP_MEDITATIO PR_ASPERSIO PR_BENEDICTIO PR_GLORIA PR_IMPOSITIO PR_KYRIE PR_LEXAETERNA PR_LEXDIVINA PR_MACEMASTERY PR_MAGNIFICAT PR_MAGNUS PR_REDEMPTIO PR_SANCTUARY PR_SLOWPOISON PR_STRECOVERY PR_SUFFRAGIUM PR_TURNUNDEAD',
    武僧: 'CH_CHAINCRUSH CH_PALMSTRIKE CH_SOULCOLLECT CH_TIGERFIST MO_ABSORBSPIRITS MO_BALKYOUNG MO_BLADESTOP MO_BODYRELOCATION MO_CALLSPIRITS MO_CHAINCOMBO MO_COMBOFINISH MO_DODGE MO_EXPLOSIONSPIRITS MO_EXTREMITYFIST MO_FINGEROFFENSIVE MO_INVESTIGATE MO_IRONHAND MO_KITRANSLATION MO_SPIRITSRECOVERY MO_STEELBODY MO_TRIPLEATTACK',
    商人系: 'ALL_BUYING_STORE MC_CARTREVOLUTION MC_CHANGECART MC_DISCOUNT MC_IDENTIFY MC_INCCARRY MC_LOUD MC_MAMMONITE MC_OVERCHARGE MC_PUSHCART MC_VENDING',
    鐵匠: 'BS_ADRENALINE BS_AXE BS_DAGGER BS_ENCHANTEDSTONE BS_FINDINGORE BS_HAMMERFALL BS_HILTBINDING BS_IRON BS_KNUCKLE BS_MACE BS_MAXIMIZE BS_ORIDEOCON BS_OVERTHRUST BS_REPAIRWEAPON BS_SKINTEMPER BS_SPEAR BS_STEEL BS_SWORD BS_TWOHANDSWORD BS_UNFAIRLYTRICK BS_WEAPONPERFECT BS_WEAPONRESEARCH WS_CARTBOOST WS_CARTTERMINATION WS_MELTDOWN WS_OVERTHRUSTMAX WS_WEAPONREFINE',
    鍊金術師: 'AM_ACIDTERROR AM_AXEMASTERY AM_BIOETHICS AM_CALLHOMUN AM_CANNIBALIZE AM_CP_ARMOR AM_CP_HELM AM_CP_SHIELD AM_CP_WEAPON AM_DEMONSTRATION AM_LEARNINGPOTION AM_PHARMACY AM_POTIONPITCHER AM_REST AM_RESURRECTHOMUN AM_SPHEREMINE CR_ACIDDEMONSTRATION CR_CULTIVATION CR_FULLPROTECTION CR_SLIMPITCHER',
    盜賊系: 'TF_BACKSLIDING TF_DETOXIFY TF_DOUBLE TF_HIDING TF_MISS TF_PICKSTONE TF_POISON TF_SPRINKLESAND TF_STEAL TF_THROWSTONE',
    刺客: 'ASC_BREAKER ASC_CDP ASC_EDP ASC_KATAR ASC_METEORASSAULT AS_CLOAKING AS_ENCHANTPOISON AS_GRIMTOOTH AS_KATAR AS_LEFT AS_POISONREACT AS_RIGHT AS_SONICACCEL AS_SONICBLOW AS_SPLASHER AS_VENOMDUST AS_VENOMKNIFE',
    流氓: 'RG_BACKSTAP RG_CLEANER RG_CLOSECONFINE RG_COMPULSION RG_FLAGGRAFFITI RG_GANGSTER RG_GRAFFITI RG_INTIMIDATE RG_PLAGIARISM RG_RAID RG_SNATCHER RG_STEALCOIN RG_STRIPARMOR RG_STRIPHELM RG_STRIPSHIELD RG_STRIPWEAPON RG_TUNNELDRIVE ST_CHASEWALK ST_FULLSTRIP ST_PRESERVE ST_REJECTSWORD',
    初心者: 'NV_BASIC NV_FIRSTAID',
  };
  // 資料裡沒有的技能編號，依前綴判斷
  const PREFIX = { SM: '劍士系', KN: '騎士', LK: '騎士', PA: '十字軍', MG: '魔法師系', WZ: '巫師', HW: '巫師', SA: '賢者', PF: '賢者',
    AC: '弓箭手系', HT: '獵人', SN: '獵人', BA: '詩人／舞孃', DC: '詩人／舞孃', BD: '詩人／舞孃', CG: '詩人／舞孃',
    AL: '服事系', PR: '祭司', HP: '祭司', MO: '武僧', CH: '武僧', MC: '商人系', BS: '鐵匠', WS: '鐵匠', AM: '鍊金術師',
    TF: '盜賊系', AS: '刺客', ASC: '刺客', RG: '流氓', ST: '流氓', NV: '初心者' };
  const MAP = new Map();
  for (const g of Object.keys(GROUPS)) for (const id of GROUPS[g].split(' ')) MAP.set(id, g);
  const groupOf = (id) => MAP.get(id) || (/^[A-Z]+_[A-Z0-9_]+$/.test(id) && PREFIX[id.split('_')[0]]) || OTHER;

  // 目前角色學過的技能（從技能條件編輯器的 React 屬性 learned 讀取；讀不到就不排序）
  function learnedOf(sel) {
    const k = Object.keys(sel).find((x) => x.startsWith('__reactFiber$'));
    let f = k ? sel[k] : null;
    for (let i = 0; f && i < 60; i++, f = f.return) {
      const p = f.memoizedProps;
      if (p && p.learned && typeof p.learned === 'object' && !Array.isArray(p.learned)) return p.learned;
    }
    return null;
  }
  function myGroups(learned) {
    if (!learned) return [];
    const count = new Map();
    for (const id of Object.keys(learned)) {
      if (!(learned[id] > 0)) continue;
      const g = groupOf(id);
      if (g !== OTHER && g !== '初心者') count.set(g, (count.get(g) || 0) + 1);
    }
    let second = null, best = 0;
    for (const [g, n] of count) if (FIRST_OF[g] && n > best) { second = g; best = n; }
    if (second) return [second, FIRST_OF[second]];
    let first = null; best = 0;
    for (const [g, n] of count) if (!FIRST_OF[g] && n > best) { first = g; best = n; }
    return first ? [first] : [];
  }

  const labelOf = (sel) => {
    const a = sel.getAttribute('aria-label') || '';
    return a.endsWith(SUFFIX) ? a.slice(0, -SUFFIX.length) : null;
  };
  const isTarget = (sel) => LABELS.has(labelOf(sel) || '') && sel.options.length > 1 && sel.options[0].value === '';

  // ── 彈出視窗（Shadow DOM，不受遊戲樣式影響） ──
  let host = null;
  function close() { if (host) { host.remove(); host = null; } }

  function el(tag, props, ...kids) {
    const e = document.createElement(tag);
    if (props) for (const k of Object.keys(props)) {
      if (k === 'on') for (const ev of Object.keys(props.on)) e.addEventListener(ev, props.on[ev]);
      else if (k === 'style') e.setAttribute('style', props.style);
      else e[k] = props[k];
    }
    for (const c of kids) if (c != null) e.append(c);
    return e;
  }

  function pick(sel, value) {
    close();
    if (!sel.isConnected) return;
    const has = [...sel.options].some((o) => o.value === value);
    if (!has) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, value);
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function dark() {
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(document.body).backgroundColor || '');
    if (!m) return false;
    return (+m[1] * 299 + +m[2] * 587 + +m[3] * 114) / 1000 < 128;
  }

  function open(sel) {
    close();
    const title = labelOf(sel) || '選擇';
    const items = [...sel.options].filter((o) => o.value !== '').map((o) => ({ id: o.value, name: (o.textContent || '').trim(), group: groupOf(o.value) }));
    const mine = myGroups(learnedOf(sel));
    const order = [...mine, ...ORDER.filter((g) => !mine.includes(g))];
    const d = dark();
    const C = d ? { bg: '#1e1f24', fg: '#e8e8e8', dim: '#9aa0aa', line: '#3a3d45', btn: '#2b2e35', hit: '#3d5a99' }
                : { bg: '#ffffff', fg: '#1b1b1b', dim: '#6b7280', line: '#d6d9e0', btn: '#f1f3f7', hit: '#cfe0ff' };
    host = document.createElement('div');
    host.setAttribute('data-pq-status-picker', '');
    const root = host.attachShadow({ mode: 'open' });
    const style = el('style');
    style.textContent = `
      .back { position: fixed; inset: 0; z-index: 2147483646; background: rgba(0,0,0,.35); display: flex; align-items: center; justify-content: center; }
      .box { background: ${C.bg}; color: ${C.fg}; width: min(460px, 94vw); max-height: 82vh; display: flex; flex-direction: column;
        border-radius: 10px; box-shadow: 0 8px 28px rgba(0,0,0,.4); font: 14px/1.4 system-ui, "Microsoft JhengHei", sans-serif; }
      .head { display: flex; gap: 6px; align-items: center; padding: 10px; border-bottom: 1px solid ${C.line}; }
      .head b { flex: 1; font-size: 15px; }
      input { width: 100%; box-sizing: border-box; font-size: 16px; padding: 7px 9px; border: 1px solid ${C.line}; border-radius: 8px; background: ${C.btn}; color: ${C.fg}; }
      .x { border: 0; background: none; color: ${C.fg}; font-size: 20px; cursor: pointer; padding: 0 6px; }
      .search { padding: 8px 10px; }
      .list { overflow-y: auto; padding: 0 10px 12px; -webkit-overflow-scrolling: touch; }
      .g { margin-top: 10px; font-weight: 700; color: ${C.dim}; font-size: 13px; }
      .g.mine { color: #E0262B; }
      .items { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
      .it { border: 1px solid ${C.line}; background: ${C.btn}; color: ${C.fg}; border-radius: 7px; padding: 6px 9px; font-size: 14px; cursor: pointer; }
      .it:hover, .it:focus { background: ${C.hit}; outline: none; }
      .none { color: ${C.dim}; padding: 12px 0; }`;
    const q = el('input', { type: 'search', placeholder: '搜尋名稱（例如：祝福、加速、毒）', autocomplete: 'off' });
    const list = el('div', { className: 'list' });
    function render() {
      const t = q.value.trim().toLowerCase();
      list.replaceChildren();
      let shown = 0;
      for (const g of order) {
        const rows = items.filter((x) => x.group === g && (!t || x.name.toLowerCase().includes(t) || x.id.toLowerCase().includes(t)));
        if (!rows.length) continue;
        shown += rows.length;
        list.append(el('div', { className: 'g' + (mine.includes(g) ? ' mine' : ''), textContent: (mine.includes(g) ? '⭐ ' : '') + g + `（${rows.length}）` }));
        list.append(el('div', { className: 'items' }, ...rows.map((x) => el('button', { type: 'button', className: 'it', textContent: x.name, title: x.id, on: { click: () => pick(sel, x.id) } }))));
      }
      if (!shown) list.append(el('div', { className: 'none', textContent: t ? '找不到符合的項目' : '沒有可以加入的項目' }));
    }
    q.addEventListener('input', render);
    const box = el('div', { className: 'box', on: { click: (e) => e.stopPropagation() } },
      el('div', { className: 'head' }, el('b', { textContent: title }), el('button', { type: 'button', className: 'x', textContent: '✕', title: '關閉', on: { click: close } })),
      el('div', { className: 'search' }, q),
      list);
    const back = el('div', { className: 'back', on: { click: close } }, box);
    back.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    root.append(style, back);
    document.documentElement.appendChild(host);
    render();
    if (!/iPhone|iPad|Android/i.test(navigator.userAgent)) q.focus();
  }

  // ── 在每個符合的選單後面加「🔎 分類」按鈕 ──
  const BTN = 'data-pq-status-picker-btn';
  function decorate() {
    for (const sel of document.querySelectorAll('select[aria-label$="' + SUFFIX + '"]')) {
      if (!isTarget(sel)) continue;
      const next = sel.nextElementSibling;
      if (next && next.hasAttribute(BTN)) continue;
      const b = el('button', { type: 'button', className: 'xp-btn small', textContent: '🔎 分類', title: '依職業分類、可搜尋', on: { click: (e) => { e.preventDefault(); e.stopPropagation(); open(sel); } } });
      b.setAttribute(BTN, '');
      sel.after(b);
    }
  }
  let pending = false;
  const schedule = () => { if (pending) return; pending = true; setTimeout(() => { pending = false; decorate(); }, 200); };
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  schedule();
})();

  }
  if (store.get('statusPicker', true)) { try { runStatusPicker(); } catch (e) { /* 出錯不影響本腳本 */ } }
  // v0.7.0：配置檔名稱自動帶入、怪物控制「全部加入」（和電腦版、Android 共用）
  function runProfileName() {
// 配置檔名稱自動帶入（電腦版 v0.27.38 移植到 Android v0.13.0）
// 掛機設定「配置檔（多組掛機設定）」：在「選擇配置」選了一個配置，下方「配置名稱」欄自動填入同樣的名稱
// （方便改完設定後按「把目前的設定另存」覆寫同一個配置；覆寫前遊戲自己會問「已經有…，要覆寫嗎？」）。
// 只填名稱欄，不按任何按鈕；不讀寫 Cookie／儲存空間、不連網。
(() => {
  const FLAG = '__PQ_PROFILE_NAME__';
  if (location.hostname !== 'playpq.com') return;
  if (window[FLAG]) return;
  window[FLAG] = true;

  function fill(select) {
    const name = select.value;
    if (!name) return;
    // 同一個「配置檔」區塊裡的名稱欄（往上找到同時包含兩者的容器）
    let box = select.parentElement, input = null;
    for (let i = 0; box && i < 6 && !input; i++, box = box.parentElement) input = box.querySelector('input[aria-label="配置名稱"]');
    if (!input || input.disabled || input.value === name) return;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
    setter.call(input, name.slice(0, input.maxLength > 0 ? input.maxLength : name.length));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  document.addEventListener('change', (e) => {
    const s = e.target;
    if (!(s instanceof HTMLSelectElement) || s.getAttribute('aria-label') !== '選擇配置') return;
    setTimeout(() => fill(s), 0);   // 等遊戲先更新自己的選擇
  }, true);
})();

  }
  function runMonAddAll() {
// 怪物控制「全部加入」（電腦版 v0.27.39～v0.27.60 移植到 Android v0.15.0／iOS 腳本 v0.9.0）＋ v0.27.52 本圖攻擊方式／全部怪物動作／批次逃生（v0.27.54 本圖只改這張地圖的怪；v0.27.60 加本圖逃生方式）
// 掛機設定「怪物控制」的「全部清除」旁加一顆「全部加入」：把「加入怪物」選單裡「這張地圖」的怪物一隻一隻加進表格
// （和手動在選單選一隻相同，動作是遊戲預設的「主動打」；已在表格裡的不會重複）。加完一樣要按遊戲的「套用設定」才生效。
// 不讀寫 Cookie／儲存空間、不連網。
(() => {
  const FLAG = '__PQ_MON_ADD_ALL__';
  if (location.hostname !== 'playpq.com') return;
  if (window[FLAG]) return;
  window[FLAG] = true;

  const SEL = 'select[aria-label="怪物控制：加入怪物"]';
  const MARK = 'data-pq-mon-add-all';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let busy = false;

  const mapOptions = (s) => {
    const g = [...s.querySelectorAll('optgroup')].find((x) => x.getAttribute('label') === '這張地圖');
    return g ? [...g.querySelectorAll('option')].filter((o) => o.value) : [];
  };

  async function addAll(btn) {
    if (busy) return;
    const s0 = document.querySelector(SEL);
    const n = s0 ? mapOptions(s0).length : 0;
    if (!n) { btn.textContent = '全部加入（這張地圖已全部加入）'; setTimeout(() => { btn.textContent = '全部加入'; }, 3000); return; }
    busy = true;
    btn.disabled = true;
    let added = 0;
    try {
      for (let i = 0; i < n + 5; i++) {
        const s = document.querySelector(SEL);
        if (!s || s.disabled) break;
        const opt = mapOptions(s)[0];
        if (!opt) break;
        const v = opt.value;
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(s, v);
        s.dispatchEvent(new Event('change', { bubbles: true }));
        // 等遊戲重新畫好（加入的怪物會從選單消失）再加下一隻
        for (let t = 0; t < 40; t++) {
          await sleep(50);
          const s2 = document.querySelector(SEL);
          if (!s2 || !mapOptions(s2).some((o) => o.value === v)) break;
        }
        added++;
        btn.textContent = `加入中… ${added}/${n}`;
      }
      btn.textContent = `已加入 ${added} 隻（記得按「套用設定」）`;
    } finally {
      busy = false;
      btn.disabled = false;
      setTimeout(() => { if (!busy) btn.textContent = '全部加入'; }, 5000);
    }
  }

  // ---- v0.27.52：本圖攻擊方式／全部怪物動作／批次逃生（使用者要求，照參考圖） ----
  // 只改表格裡每一列的「動作」「逃生」下拉選單（和手動一列一列選相同）；改完一樣要按遊戲的「套用設定」才生效。
  const BATCH = 'data-pq-mon-batch';
  const ACTIONS = [['attack', '主動打'], ['priority', '優先打'], ['defend', '被打才還手'], ['lure', '引怪']];
  const ESCAPES = [['', '不逃'], ['sight', '看到就逃'], ['attacked', '被打才逃'], ['afterTarget', '被打時先打完目標再逃']];
  const mcTable = () => {
    const s = document.querySelector(SEL);
    const box = s && s.parentElement;
    return box ? box.querySelector('table.mc-table') : null;
  };
  // v0.27.54 本圖＝遊戲表格自己帶的「這張地圖的怪物」清單（和綠色「本圖」標示同一份資料）
  const fiberOf = (el) => {
    for (const k of Object.keys(el)) if (k.startsWith('__reactFiber$')) return el[k];
    return null;
  };
  const mapIds = (table) => {
    let f = fiberOf(table);
    for (let i = 0; f && i < 40; i++, f = f.return) {
      const p = f.memoizedProps;
      if (p && Array.isArray(p.mapMonsters)) return new Set(p.mapMonsters.map(Number));
    }
    return null;
  };
  const isHere = (tr, ids) => {
    if (ids) { const f = fiberOf(tr); const id = f && f.key != null ? Number(f.key) : NaN; return Number.isFinite(id) && ids.has(id); }
    return !!tr.querySelector('td.mc-name[data-mgb-here]');
  };
  // onlyHere＝只要本圖的怪；讀不到本圖清單時回傳 null
  const rowSelects = (kind, onlyHere) => {
    const t = mcTable();
    if (!t) return [];
    const ids = onlyHere ? mapIds(t) : null;
    if (onlyHere && !ids && !t.querySelector('td.mc-name[data-mgb-here]')) return null;
    return [...t.querySelectorAll('tbody select')].filter((x) =>
      (x.getAttribute('aria-label') || '').endsWith(' ' + kind) && (!onlyHere || isHere(x.closest('tr'), ids)));
  };
  const setSelect = (sel, v) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, v);
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  };
  let say = () => {};

  // kind＝'動作' 或 '逃生'；不能選的（例如不會移動的怪不能引怪）跳過
  async function setAll(kind, v, label, onlyHere) {
    if (busy) return;
    busy = true;
    let changed = 0, skipped = 0, total = 0;
    const scope = onlyHere ? '本圖' : '';
    try {
      const first = rowSelects(kind, onlyHere);
      if (first === null) { say('讀不到這張地圖的怪物清單，沒有改（其他怪物都不動）'); return; }
      const n = first.length;
      if (!n) { say(onlyHere ? '表格裡沒有這張地圖的怪物' : '表格裡還沒有怪物（先按「全部加入」或「套用到本圖草稿」）'); return; }
      for (let i = 0; i < n; i++) {
        const sel = (rowSelects(kind, onlyHere) || [])[i];
        if (!sel) break;
        total++;
        if (sel.value === v) continue;
        const opt = [...sel.options].find((o) => o.value === v);
        if (!opt || opt.disabled) { skipped++; continue; }
        setSelect(sel, v);
        changed++;
        await sleep(30);
      }
      say(`${scope}${kind}「${label}」：改了 ${changed} 隻` + (skipped ? `，${skipped} 隻不能設（不會移動的怪不能引怪）` : '') +
        (changed ? '　記得按「套用設定」' : `（${total} 隻本來就是）`));
    } finally {
      busy = false;
    }
  }

  // kind＝'動作' 或 '逃生'（v0.27.60 加本圖逃生方式）
  async function applyMap(v, label, btn, kind) {
    if (busy) return;
    const s0 = document.querySelector(SEL);
    if (s0 && mapOptions(s0).length) await addAll(btn || document.querySelector(`[${MARK}]`) || document.createElement('button'));
    await setAll(kind || '動作', v, label, true);   // 只改這張地圖的怪（綠色「本圖」那幾列），其他列不動
  }

  function makeBtn(text, title, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'xp-btn small';
    b.textContent = text;
    if (title) b.title = title;
    b.addEventListener('click', onClick);
    return b;
  }

  // 放在「＋ 加入怪物」選單下面（不放在「全部清除」旁，免得找「全部清除」那一列時找錯）
  function ensureBatch(s) {
    if (!s.parentElement || s.parentElement.querySelector(`[${BATCH}]`)) return;
    const panel = document.createElement('div');
    panel.setAttribute(BATCH, '1');
    panel.className = 'mt-2 grid gap-1 text-[12px]';
    const line = (label) => {
      const d = document.createElement('div');
      d.className = 'flex flex-wrap items-center gap-1';
      const t = document.createElement('span');
      t.textContent = label;
      t.style.minWidth = '7em';
      d.append(t);
      panel.append(d);
      return d;
    };
    const l1 = line('本圖攻擊方式');
    const pick = document.createElement('select');
    pick.className = 'xp-input';
    pick.setAttribute('aria-label', '本圖攻擊方式');
    for (const [v, text] of ACTIONS) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = v === 'defend' ? '不主動打（被打才還手）' : text;
      pick.append(o);
    }
    pick.value = 'defend';
    const apply = makeBtn('套用到本圖草稿', '把這張地圖還沒加入的怪物加進表格，再只把這張地圖的怪物（綠色「本圖」）的動作改成左邊選的；其他怪物不動。改完要按「套用設定」才生效。',
      () => applyMap(pick.value, [...pick.options].find((o) => o.value === pick.value).textContent, null));
    l1.append(pick, apply);
    // v0.27.60 本圖逃生方式：和本圖攻擊方式相同，只改這張地圖的怪
    const l1b = line('本圖逃生方式');
    const pickEsc = document.createElement('select');
    pickEsc.className = 'xp-input';
    pickEsc.setAttribute('aria-label', '本圖逃生方式');
    for (const [v, text] of ESCAPES) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = text;
      pickEsc.append(o);
    }
    const applyEsc = makeBtn('套用到本圖草稿', '把這張地圖還沒加入的怪物加進表格，再只把這張地圖的怪物（綠色「本圖」）的逃生改成左邊選的；其他怪物不動。改完要按「套用設定」才生效。',
      () => applyMap(pickEsc.value, [...pickEsc.options].find((o) => o.value === pickEsc.value).textContent, null, '逃生'));
    l1b.append(pickEsc, applyEsc);
    const l2 = line('全部怪物動作');
    for (const [v, text] of ACTIONS) l2.append(makeBtn(text, `表格裡每一隻的動作都改成「${text}」`, () => setAll('動作', v, text)));
    const l3 = line('批次逃生');
    for (const [v, text] of ESCAPES) l3.append(makeBtn(text, `表格裡每一隻的逃生都改成「${text}」`, () => setAll('逃生', v, text)));
    const msg = document.createElement('div');
    msg.className = 'text-[11px]';
    msg.setAttribute('aria-live', 'polite');
    panel.append(msg);
    say = (t) => { msg.textContent = t; };
    s.after(panel);
  }

  function ensure() {
    const s = document.querySelector(SEL);
    if (!s) return;
    ensureBatch(s);
    let host = s.previousElementSibling;   // 遊戲的「全部清除」所在的 div（表格是空的時候沒有按鈕）
    if (host && host.hasAttribute(BATCH)) host = host.previousElementSibling;
    if (!host || host.querySelector(`[${MARK}]`)) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'xp-btn small';
    b.setAttribute(MARK, '1');
    b.style.marginLeft = '6px';
    b.textContent = '全部加入';
    b.title = '把「這張地圖」的怪物全部加進怪物控制（動作「主動打」；已經在表格裡的不重複）。加完要按「套用設定」才生效。';
    b.addEventListener('click', () => addAll(b));
    host.append(b);
  }

  // v0.27.66 畫面停 0.3 秒才檢查一次（遊戲紀錄每秒變好幾次，不用每次都找）
  let pending = 0;
  new MutationObserver(() => { if (pending) return; pending = setTimeout(() => { pending = 0; if (!busy) ensure(); }, 300); }).observe(document.documentElement, { childList: true, subtree: true });
  ensure();
})();

  }
  if (store.get('profileName', true)) { try { runProfileName(); } catch (e) { /* 出錯不影響本腳本 */ } }
  if (store.get('monAddAll', true)) { try { runMonAddAll(); } catch (e) { /* 出錯不影響本腳本 */ } }

  // ───────── v0.9.0：電腦版 v0.27.35～v0.27.82 的功能移植（和 Android v0.15.0 共用頁面腳本） ─────────
  // 屬性目標值、▲▼ 與技能＋−長按連點、技能含前置
  function runStatAssist() {
// 屬性點分配小幫手（電腦版 v0.27.31／v0.27.63 移植到 Android v0.15.0／iOS 腳本 v0.9.0；手機：長按＝按住）
// 1) 每個屬性（STR／AGI／VIT／INT／DEX／LUK）旁加「目標」數字欄與「到」按鈕：自動一下一下按遊戲的 ▲（或 ▼），點到目標為止。
// 2) 按住遊戲的 ▲ 或 ▼ 不放會連續點。
// 3) v0.27.63（使用者要求）：技能頁每個技能的「＋」「−」也一樣，按住不放會連續點（遊戲的技能加點本來就只是預覽，要按遊戲的確定才學）。
// 4) v0.27.63（使用者要求）：還不能學的技能旁加「⇪ 含前置」：依遊戲資料的技能樹，先把前置技能按「＋」補到需要的等級，再點這個技能 1 級；
//    技能點不夠、前置是任務技能、或遊戲不讓加時就不動並說明。一樣只是預覽，要按遊戲的確定才學。
// 只動遊戲的「預覽」（▲▼ 本來就只是預覽），不會按「確定」；分配錯了按遊戲的「重設」即可。
// 不讀寫 Cookie／儲存空間、不連網、不改遊戲的按鈕。
(() => {
  const FLAG = '__PQ_STAT_ASSIST__';
  if (location.hostname !== 'playpq.com') return;
  if (window[FLAG]) return;
  window[FLAG] = true;

  const STATS = ['STR', 'AGI', 'VIT', 'INT', 'DEX', 'LUK'];
  const LABEL_RE = /^(STR|AGI|VIT|INT|DEX|LUK) ([+−])1$/;
  // 技能頁：按鈕的無障礙名稱是「技能名稱 +1」「技能名稱 −1」，字是全形「＋」或「−」
  const SKILL_RE = /^\S.{0,40} [+−]1$/;
  const isSkillBtn = (b, label) => SKILL_RE.test(label) && ['＋', '−'].includes((b.textContent || '').trim()) && /\bh-7\b/.test(b.className || '');
  const holdable = (b, label) => !!label && (LABEL_RE.test(label) || isSkillBtn(b, label));
  const DONE = 'data-pq-stat-assist';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let busy = false;

  // 用屬性比對找按鈕（不把「+」放進選擇器字串）
  const byLabel = (label) => [...document.querySelectorAll('button[aria-label]')].find((b) => b.getAttribute('aria-label') === label) || null;
  const btnOf = (stat, sign) => byLabel(`${stat} ${sign}1`);
  const press = (b) => b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  // 目前值（含預覽）：屬性列第二格的第一個數字
  function valueOf(stat) {
    const b = btnOf(stat, '+');
    const tr = b && b.closest('tr');
    const cell = tr && tr.children[1];
    const m = cell && /(\d+)/.exec(cell.textContent || '');
    return m ? Number(m[1]) : null;
  }
  async function waitChange(stat, from) {
    for (let t = 0; t < 1500; t += 30) {
      const v = valueOf(stat);
      if (v !== null && v !== from) return v;
      await sleep(30);
    }
    return null;
  }

  // ── 1) 目標數字 ──
  async function goTo(stat, target, msg) {
    if (busy) return;
    busy = true;
    try {
      let v = valueOf(stat);
      if (v === null) { msg.textContent = '讀不到目前的值'; return; }
      const start = v;
      let why = '';
      for (let i = 0; i < 200 && v !== target; i++) {
        const up = v < target;
        const b = btnOf(stat, up ? '+' : '−');
        if (!b || b.disabled) { why = up ? '屬性點不夠或已到上限' : '只能取消這次預覽加的點'; break; }
        press(b);
        const nv = await waitChange(stat, v);
        if (nv === null) { why = '畫面沒有變化'; break; }
        v = nv;
      }
      msg.textContent = v === target ? `${start} → ${v}` : `停在 ${v}（${why}）`;
      msg.style.color = v === target ? 'var(--text-dim,#888)' : 'var(--danger,#c00)';
    } finally { busy = false; }
  }

  function decorate() {
    for (const stat of STATS) {
      const b = btnOf(stat, '+');
      const tr = b && b.closest('tr');
      if (!tr || tr.hasAttribute(DONE)) continue;
      tr.setAttribute(DONE, '1');
      const td = document.createElement('td');
      td.className = 'pq-stat-assist';
      td.style.cssText = 'white-space:nowrap;padding-left:4px';
      const input = document.createElement('input');
      input.type = 'number'; input.min = '1'; input.max = '99'; input.placeholder = '目標';
      input.className = 'xp-input';
      input.setAttribute('aria-label', `${stat} 目標值`);
      input.style.cssText = 'width:3.6em;font-size:11px;padding:0 2px';
      const go = document.createElement('button');
      go.type = 'button'; go.className = 'xp-btn small'; go.textContent = '到';
      go.title = `自動按 ▲（或 ▼）把 ${stat} 點到目標值（只是預覽，要按「確定」才會真的分配）`;
      go.style.cssText = 'min-width:0;padding:0 4px';
      const msg = document.createElement('span');
      msg.style.cssText = 'font-size:10px;margin-left:2px';
      const run = () => {
        const n = Number(input.value);
        if (!input.value || !Number.isInteger(n) || n < 1 || n > 99) { msg.textContent = '請輸入 1～99'; msg.style.color = 'var(--danger,#c00)'; return; }
        goTo(stat, n, msg);
      };
      go.addEventListener('click', run);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
      td.append(input, go, msg);
      tr.append(td);
    }
  }

  // ── 2) 按住連續點 ──
  let hold = null;
  let swallowUntil = 0;
  function stopHold() {
    if (!hold) return;
    clearTimeout(hold.timer);
    if (hold.repeated) swallowUntil = Date.now() + 600;   // 放開時瀏覽器還會送一次 click，不要多算
    hold = null;
  }
  function tick(label) {
    if (!hold || hold.label !== label) return;
    const b = byLabel(label);
    if (!b || b.disabled) { stopHold(); return; }
    press(b);
    hold.repeated = true;
    hold.timer = setTimeout(() => tick(label), 70);
  }
  document.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const b = e.target instanceof Element ? e.target.closest('button[aria-label]') : null;
    const label = b && b.getAttribute('aria-label');
    if (!label || !holdable(b, label) || b.disabled) return;
    stopHold();
    hold = { label, repeated: false, timer: setTimeout(() => tick(label), 400) };
  }, true);
  for (const ev of ['pointerup', 'pointercancel', 'blur']) (ev === 'blur' ? window : document).addEventListener(ev, stopHold, true);
  // 手機：長按按鈕不要跳出系統選單、不要選取文字、不要被當成捲動（不然放開前就被取消）
  (() => {
    const st = document.createElement('style');
    st.id = 'pq-stat-assist-touch';
    st.textContent = 'button[aria-label$=" +1"],button[aria-label$=" \u22121"]{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none;touch-action:none}';
    (document.head || document.documentElement).appendChild(st);
  })();
  document.addEventListener('contextmenu', (e) => {
    const b = e.target instanceof Element ? e.target.closest('button[aria-label]') : null;
    if (b && holdable(b, b.getAttribute('aria-label') || '')) e.preventDefault();
  }, true);
  document.addEventListener('click', (e) => {
    if (Date.now() > swallowUntil) return;
    const b = e.target instanceof Element ? e.target.closest('button[aria-label]') : null;
    if (b && holdable(b, b.getAttribute('aria-label') || '')) { e.stopPropagation(); e.preventDefault(); swallowUntil = 0; }
  }, true);

  // ── 4) 含前置技能一起點 ──
  const PRE = 'data-pq-skill-pre';
  let pack = null;
  async function loadPack() {
    if (pack) return pack;
    const url = performance.getEntriesByType('resource').map((e) => e.name).find((n) => /^https:\/\/playpq\.com\/assets\/pack-[\w-]+\.js$/.test(n));
    if (!url) return null;
    const mod = await import(url);
    const p = Object.values(mod || {}).find((v) => v && typeof v === 'object' && Array.isArray(v.skills) && Array.isArray(v.jobs));
    if (!p) return null;
    const idByName = new Map();
    for (const k of p.skills) if (k && k.name && !idByName.has(k.name)) idByName.set(k.name, k.id);
    pack = { jobs: p.jobs, idByName };
    return pack;
  }
  const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
  // 技能列：「＋」按鈕（技能名稱 +1）→ 名稱、目前等級（含預覽）、最高等級
  function skillRows() {
    const out = new Map();
    for (const b of document.querySelectorAll('button[aria-label$=" +1"]')) {
      const label = b.getAttribute('aria-label') || '';
      if (!isSkillBtn(b, label)) continue;
      const li = b.closest('li');
      const m = li && /Lv\s*(\d+)\s*\/\s*(\d+)/.exec(norm(li.textContent));
      if (!m) continue;
      out.set(label.slice(0, -3), { li, plus: b, lv: Number(m[1]), max: Number(m[2]) });
    }
    return out;
  }
  function skillPoints() {
    for (const el of document.querySelectorAll('p')) {
      const t = norm(el.textContent);
      const m = /技能點：\s*(\d+)/.exec(t);
      if (m && /Job Lv/.test(t)) return Number(m[1]);
    }
    return null;
  }
  function jobName() {
    for (const el of document.querySelectorAll('p.font-bold')) {
      const next = el.nextElementSibling;
      if (next && /Job Lv/.test(next.textContent || '') && /技能點/.test(next.textContent || '')) return norm(el.textContent);
    }
    return null;
  }
  // 技能樹：目前職業（名稱相同）裡有這個技能的那一棵；找不到就用任何有這個技能的職業
  function treeFor(pk, id) {
    const jn = jobName();
    const has = (j) => Array.isArray(j.skillTree) && j.skillTree.some((e) => e && e.id === id);
    // 電腦版 v0.27.95／Android v0.16.1／iOS 腳本 v0.10.1 職業名稱對不上時（例如舞孃轉職後的名稱），不再取第一個有這個技能的職業（合奏技能吟遊詩人與舞孃都有，會用錯成吟遊詩人的前置「操控樂器」）：
    //   改成挑技能樹和畫面上技能清單最相符的那個職業
    let job = pk.jobs.find((j) => j.name === jn && has(j));
    if (!job) {
      const shown = [...skillRows().keys()].map((n) => pk.idByName.get(n)).filter(Boolean);
      let best = -1;
      for (const j of pk.jobs) {
        if (!has(j)) continue;
        const ids = new Set(j.skillTree.map((e) => e && e.id));
        const score = shown.filter((x) => ids.has(x)).length - (ids.size - shown.filter((x) => ids.has(x)).length) / 1000;
        if (score > best) { best = score; job = j; }
      }
    }
    return job ? new Map(job.skillTree.map((e) => [e.id, e])) : null;
  }
  function say(li, text) {
    let m = li.querySelector('[data-pq-skill-pre-msg]');
    if (!m) { m = document.createElement('div'); m.setAttribute('data-pq-skill-pre-msg', '1'); m.className = 'text-[11px]'; li.append(m); }
    m.textContent = text;
  }
  async function learnWithPrereq(name) {
    if (busy) return;
    const rows0 = skillRows();
    const row0 = rows0.get(name);
    if (!row0) return;
    const pk = await loadPack();
    if (!pk) { say(row0.li, '讀不到遊戲的技能資料'); return; }
    const targetId = pk.idByName.get(name);
    const tree = targetId && treeFor(pk, targetId);
    if (!tree || !tree.has(targetId)) { say(row0.li, '技能樹裡找不到這個技能'); return; }
    const nameOf = (id) => { for (const [n, i] of pk.idByName) if (i === id) return n; return id; };
    // 需要的等級（前置先排），會照技能樹一路往上找
    const want = new Map();
    const order = [];
    const need = (id, lv, depth) => {
      if (depth > 30) throw new Error('技能樹太深');
      const e = tree.get(id);
      if (!e) throw new Error(`技能樹裡沒有 ${nameOf(id)}`);
      for (const [rid, rlv] of Object.entries(e.requires || {})) need(rid, Number(rlv), depth + 1);
      if ((want.get(id) || 0) < lv) want.set(id, lv);
      if (!order.includes(id)) order.push(id);
    };
    let cost = 0;
    try {
      need(targetId, row0.lv + 1, 0);
      const rows = skillRows();
      for (const id of order) {
        const n = nameOf(id), r = rows.get(n), e = tree.get(id);
        const cur = r ? r.lv : 0, w = want.get(id);
        if (cur >= w) continue;
        if (!r) throw new Error(`畫面上找不到「${n}」`);
        if (w > r.max) throw new Error(`「${n}」最高只有 Lv ${r.max}`);
        if (e && e.questJobLv !== undefined) throw new Error(`前置「${n}」是任務技能（Job Lv ${e.questJobLv} 才能學），請先學它`);
        cost += w - cur;
      }
    } catch (err) { say(row0.li, String(err.message || err)); return; }
    const pts = skillPoints();
    if (pts !== null && cost > pts) { say(row0.li, `技能點不夠：需要 ${cost} 點，剩 ${pts} 點`); return; }
    busy = true;
    try {
      for (const id of order) {
        const n = nameOf(id);
        for (let guard = 0; guard < 20; guard++) {
          const r = skillRows().get(n);
          if (!r || r.lv >= want.get(id)) break;
          if (r.plus.disabled) { say(row0.li, `「${n}」不能再加：${r.plus.getAttribute('title') || '遊戲不讓加'}`); return; }
          const before = r.lv;
          press(r.plus);
          let changed = false;
          for (let t = 0; t < 1500; t += 30) { await sleep(30); const x = skillRows().get(n); if (x && x.lv !== before) { changed = true; break; } }
          if (!changed) { say(row0.li, `「${n}」按了沒有反應，已停止`); return; }
        }
      }
      const done = order.filter((id) => id !== targetId).map((id) => `${nameOf(id)} Lv ${want.get(id)}`);
      say(row0.li, (done.length ? `已補前置：${done.join('、')}；` : '') + `已預覽「${name}」+1（共 ${cost} 點）　記得按遊戲的「確定」`);
    } finally {
      busy = false;
    }
  }
  function decorateSkills() {
    // v0.27.95：有「PQ 技能加點與寵物補給增強器」（Mark Jheng；私人版內建）時不加「⇪ 含前置」，前置交給它（它的 ＋／滿 會自動補前置）
    if (window.__pqTmSkillPetLoaded) {
      if (!busy) for (const b of document.querySelectorAll(`[${PRE}]`)) b.remove();
      return;
    }
    for (const [name, r] of skillRows()) {
      const has = r.li.querySelector(`[${PRE}]`);
      const locked = r.plus.disabled && r.lv < r.max;
      if (!locked) { if (has && !busy) has.remove(); continue; }
      if (has) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'xp-btn small';
      b.setAttribute(PRE, '1');
      b.textContent = '⇪ 含前置';
      b.title = '把需要的前置技能補到需要的等級，再點這個技能 1 級（只是預覽，要按遊戲的「確定」才會學）';
      b.addEventListener('click', () => learnWithPrereq(name));
      r.plus.after(b);
    }
  }

  let pending = false;
  new MutationObserver(() => {
    if (pending) return;
    pending = true;
    setTimeout(() => { pending = false; decorate(); decorateSkills(); }, 250);
  }).observe(document.documentElement, { childList: true, subtree: true });
  decorate();
  decorateSkills();
})();

  }
  // 離開期間報告自動關閉（秒數用事件設定，0＝不自動關）
  function runAwayClose() {
// 離開期間報告自動關閉（電腦版 v0.27.68 移植到 Android v0.15.0／iOS 腳本 v0.9.0；秒數用 pq-away-close-cfg 事件設定）
// 遊戲的「離開期間報告」出現後，倒數 N 秒自動按遊戲自己的「關閉」；倒數時在「關閉」旁顯示剩幾秒。
// 在報告上點一下（關閉以外的地方）或捲動，就取消這次的自動關閉，讓玩家慢慢看。
// 只讀畫面、只按這個報告的「關閉」；不讀寫 Cookie／儲存空間、不連網。
(() => {
  const FLAG = '__PQ_AWAY_CLOSE__';
  if (location.hostname !== 'playpq.com') return;
  if (window[FLAG]) return;
  window[FLAG] = true;

  let sec = 3;   // 由 App／面板用 pq-away-close-cfg 事件設定（0＝關閉）
  const NOTE = 'data-pq-away-close';
  let seen = null, timer = 0, cancelled = false;

  const find = () => document.querySelector('[role="dialog"][aria-label="離開期間報告"]');
  const closeBtn = (d) => [...d.querySelectorAll('button.xp-btn.primary')].find((b) => b.textContent.trim() === '關閉') || null;
  function stop() {
    clearTimeout(timer);
    timer = 0;
    const n = seen && seen.querySelector('[' + NOTE + ']');
    if (n) n.remove();
  }
  function start(d) {
    stop();
    seen = d;
    cancelled = false;
    if (!(sec > 0)) return;
    const btn = closeBtn(d);
    if (!btn || !btn.parentElement) return;
    let left = sec;
    const note = document.createElement('span');
    note.setAttribute(NOTE, '1');
    note.className = 'text-[11px] text-[var(--text-dim)]';
    note.style.marginRight = '8px';
    note.style.alignSelf = 'center';
    const show = () => { note.textContent = `${left} 秒後自動關閉（點一下報告就取消）`; };
    show();
    btn.parentElement.insertBefore(note, btn);
    const cancel = (e) => {
      if (cancelled || (e && e.target instanceof Node && closeBtn(d) && closeBtn(d).contains(e.target))) return;
      cancelled = true;
      stop();
    };
    d.addEventListener('pointerdown', cancel, true);
    d.addEventListener('wheel', cancel, { capture: true, passive: true });
    d.addEventListener('touchmove', cancel, { capture: true, passive: true });   // 手機：捲動報告也取消
    const step = () => {
      if (cancelled || !d.isConnected) { stop(); return; }
      left--;
      if (left > 0) {
        const n = d.querySelector('[' + NOTE + ']');
        if (n) n.textContent = `${left} 秒後自動關閉（點一下報告就取消）`;
        timer = setTimeout(step, 1000);
        return;
      }
      stop();
      const b = closeBtn(d);
      if (b && !b.disabled) b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    };
    timer = setTimeout(step, 1000);
  }
  function scan() {
    const d = find();
    if (!d) { if (seen) stop(); seen = null; return; }
    if (d !== seen) start(d);
  }
  let pending = 0;
  new MutationObserver(() => { if (pending) return; pending = setTimeout(() => { pending = 0; scan(); }, 300); })
    .observe(document.documentElement, { childList: true, subtree: true });
  scan();
  // 啟動器改了秒數（0＝關閉）
  document.addEventListener('pq-away-close-cfg', (e) => {
    const s = e && e.detail && e.detail.sec;
    if (Number.isInteger(s) && s >= 0 && s <= 60) { sec = s; if (!(s > 0)) stop(); }
  });
})();

  }
  if (store.get('statAssist', true)) { try { runStatAssist(); } catch (e) { /* 出錯不影響本腳本 */ } }
  try { runAwayClose(); } catch (e) { /* 出錯不影響本腳本 */ }
  // v0.10.0 戰鬥訊息「▼ 有新訊息」5 秒沒碰就捲到底（遊戲自己把「自動捲動」打勾；和電腦版、Android 共用 log_follow.js）
  function runLogFollow() {
// 戰鬥訊息自動跟回最新（電腦版 v0.27.90 移植到 Android v0.16.0／iOS 腳本 v0.10.0）
// 遊戲的「自動捲動」只要訊息區被往上捲一點點就會自己取消，之後只顯示「▼ 有新訊息」。
// 這裡在「▼ 有新訊息」出現、而且 5 秒內沒有碰訊息區（滾輪、點、按鍵、觸控）時，把訊息區捲到最底；
// 遊戲看到捲到底就會自己把「自動捲動」重新打勾。不按任何按鈕，不讀寫 Cookie／儲存空間、不連網。
(() => {
  const FLAG = '__PQ_LOG_FOLLOW__';
  if (location.hostname !== 'playpq.com') return;
  if (window[FLAG]) return;
  window[FLAG] = true;

  const IDLE_MS = 5000;
  const touched = new WeakMap();   // 訊息區 → 最後一次碰它的時間
  const hooked = new WeakSet();
  let timer = 0;
  let scanQueued = false;

  const newMsgButton = (w) => {
    const box = w.parentElement;
    if (!box) return null;
    for (const b of box.querySelectorAll(':scope > button')) {
      if ((b.textContent || '').includes('有新訊息')) return b;
    }
    return null;
  };

  const hook = (w) => {
    if (hooked.has(w)) return;
    hooked.add(w);
    const mark = () => touched.set(w, Date.now());
    for (const ev of ['wheel', 'pointerdown', 'keydown', 'touchstart']) w.addEventListener(ev, mark, { passive: true });
  };

  function scan() {
    scanQueued = false;
    let wait = 0;
    for (const w of document.querySelectorAll('.log-window')) {
      hook(w);
      if (!newMsgButton(w)) { w.removeAttribute('data-pq-log-follow-since'); continue; }
      const now = Date.now();
      let since = Number(w.getAttribute('data-pq-log-follow-since')) || 0;
      if (!since) { since = now; w.setAttribute('data-pq-log-follow-since', String(now)); }
      const quietAt = Math.max(since, touched.get(w) || 0) + IDLE_MS;
      if (now >= quietAt) {
        w.scrollTop = w.scrollHeight;   // 遊戲的捲動處理會把「自動捲動」打勾
        w.removeAttribute('data-pq-log-follow-since');
      } else {
        const left = quietAt - now;
        wait = wait ? Math.min(wait, left) : left;
      }
    }
    if (wait) {
      clearTimeout(timer);
      timer = setTimeout(scan, wait + 50);
    }
  }

  const queue = () => {
    if (scanQueued) return;
    scanQueued = true;
    setTimeout(scan, 300);
  };

  new MutationObserver(queue).observe(document.body, { childList: true, subtree: true });
  queue();
})();

  }
  if (document.body) { try { runLogFollow(); } catch (e) { /* 出錯不影響本腳本 */ } } else document.addEventListener('DOMContentLoaded', () => { try { runLogFollow(); } catch (e) { /* ignore */ } }, { once: true });
  const pushAway = () => { try { document.dispatchEvent(new CustomEvent('pq-away-close-cfg', { detail: { sec: Math.max(0, Math.min(60, Number(store.get('awayCloseSec', 3)) || 0)) } })); } catch (e) { /* ignore */ } };
  pushAway();
  // 遊戲 API、背包長按選單／→ 全角色、配置檔 → 全角色、隨地圖自動設定、存取錢（自動）
  window.__pqApi = (
// 遊戲 API（電腦版 MiniGameBrowser v0.27.65 Api/GameApi.js 移植到 Android v0.15.0／iOS 腳本 v0.9.0，三個版本同一套規則）
// 手機版差別：角色可以用編號（網站自己送出的進入請求 /api/characters/{id}?deferCatchup=1）或名稱指定；多了 roster（同帳號角色清單，唯讀）。
// 2026-12-23 使用者決定改用遊戲 API（遊戲作者不介意 API，頻率不要太快）。
// 依據：遊戲網站前端程式碼（pet-*.js／index-*.js，2026-12-23 讀取），做法和遊戲自己的畫面相同，不是猜測：
//   讀取：GET /api/account/characters-overview（全帳號角色：Zeny、掛機中、地圖、停止原因；倉庫 Zeny）
//         GET /api/characters/{id}?deferCatchup=1（單一角色目前狀態）
//   操作：POST /api/characters/{id}/commands，內容 {commandId, command:{type,...}}，
//         標頭 content-type: application/json、x-ro-client: 1、x-ro-config-level（從遊戲自己的程式讀出版本號）
// 安全：只在 https://playpq.com/ 上、同源（瀏覽器自己帶登入狀態，不讀 Cookie／Storage）、
//       只允許下面列出的讀取路徑與指令種類，每個指令的欄位逐一檢查；同一個視窗兩次請求至少隔 0.7 秒（v0.27.55 是 1.5 秒），讀取結果快取 20 秒。
// 因為網路請求要等回應，每次呼叫只「開始」或「查詢」一件工作，由程式輪詢結果。
((op, a) => {
  'use strict';
  a = a || {};
  const fail = (error, extra) => Object.assign({ ok: false, error }, extra || {});
  if (location.protocol !== 'https:' || location.hostname !== 'playpq.com' || location.port !== '') return fail('只能在 https://playpq.com/ 使用');

  const KEY = '__PQ_GAME_API__';
  const S = window[KEY] || (window[KEY] = { jobs: {}, seq: 0, last: 0, cache: {}, level: null, maps: null, fees: null });
  const MIN_GAP_MS = 700;   // v0.27.56：1.5 秒太慢（存一次錢要 5～6 秒），改 0.7 秒；一次操作最多 3 個請求
  const CACHE_MS = 20000;
  // 允許的指令與欄位（v0.27.55 存取錢、開始／停止掛機；v0.27.56 換地圖）
  const COMMANDS = {
    // Android v0.17.0／iOS 腳本 v0.11.0 技能加點：和遊戲「確定」送的相同（learnSkills：依序每 1 級一個技能代碼）
    learnSkills: (c) => Array.isArray(c.skills) && c.skills.length >= 1 && c.skills.length <= 400 && c.skills.every((k) => typeof k === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(k)) ? { type: 'learnSkills', skills: c.skills.slice() } : null,
    storageZeny: (c) => (c.action === 'deposit' || c.action === 'withdraw') && Number.isSafeInteger(c.amount) && c.amount > 0 && c.amount <= 1e12 ? { type: 'storageZeny', action: c.action, amount: c.amount } : null,
    start: () => ({ type: 'start' }),
    stop: () => ({ type: 'stop' }),
    // v0.27.56 換地圖（回儲存點、地圖輪替、批量換地圖）：地圖代碼要存在於遊戲資料檔（送出前另外核對）
    selectMap: (c) => typeof c.mapId === 'string' && /^[a-z0-9_]{1,40}$/.test(c.mapId) ? { type: 'selectMap', mapId: c.mapId } : null,
  };
  const GET_PATHS = [/^\/api\/account\/characters-overview$/, /^\/api\/characters\/\d{1,12}\?deferCatchup=1$/];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const MONEY_STOPS = ['CRITICAL_SUPPLY', 'WARP_FEE'];

  class ApiError extends Error { constructor(code, message, status, retryAfter) { super(message); this.code = code; this.status = status; this.retryAfter = retryAfter; } }

  async function gap() {
    for (;;) {
      const wait = S.last + MIN_GAP_MS - Date.now();
      if (wait <= 0) { S.last = Date.now(); return; }
      await sleep(wait);
    }
  }
  function assetUrls() {
    const set = new Set();
    for (const e of performance.getEntriesByType('resource')) if (/^https:\/\/playpq\.com\/assets\/[\w.-]+\.js$/.test(e.name)) set.add(e.name);
    for (const s of document.scripts) if (/^https:\/\/playpq\.com\/assets\/[\w.-]+\.js$/.test(s.src || '')) set.add(s.src);
    return [...set];
  }
  // 從遊戲自己的程式讀出 x-ro-config-level 的值（遊戲改版時跟著變）
  async function configLevel() {
    if (S.level) return S.level;
    for (const u of assetUrls()) {
      const t = await (await fetch(u, { credentials: 'same-origin' })).text();
      const name = /([\w$]+)=`x-ro-config-level`/.exec(t);
      if (!name) continue;
      const v = new RegExp('\\[' + name[1].replace(/\$/g, '\\$') + '\\]:`(\\d{1,4})`').exec(t);
      if (v) { S.level = v[1]; return S.level; }
    }
    throw new ApiError('NO_CONFIG_LEVEL', '讀不到遊戲的版本設定，沒有送出');
  }
  // 地圖種類與倉庫費（遊戲資料檔與遊戲程式裡的表）
  async function maps() {
    if (S.maps) return S.maps;
    const url = assetUrls().find((u) => /\/assets\/pack-[\w-]+\.js$/.test(u));
    if (!url) throw new ApiError('NO_PACK', '讀不到遊戲資料檔');
    const mod = await import(url);
    const p = Object.values(mod || {}).find((v) => v && typeof v === 'object' && Array.isArray(v.maps) && Array.isArray(v.monsters));
    if (!p) throw new ApiError('NO_PACK', '遊戲資料檔格式不同');
    const m = {};
    for (const x of p.maps) if (x && typeof x.id === 'string') m[x.id] = { type: x.type, name: x.name };
    const it = new Map();
    if (Array.isArray(p.items)) for (const x of p.items) if (x && Number.isSafeInteger(x.id)) it.set(x.id, { name: x.name, category: x.category, cardSlots: x.cardSlots || 0, noSell: !!x.noSell, sell: Number(x.sell) || 0 });
    S.items = it;
    // v0.27.65 每張地圖會掉的道具（地圖的怪物 spawns → 怪物 drops／card）
    const mons = new Map();
    if (Array.isArray(p.monsters)) for (const x of p.monsters) if (x && Number.isSafeInteger(x.id)) mons.set(x.id, x);
    const drops = {};
    for (const x of p.maps) {
      if (!x || typeof x.id !== 'string' || !Array.isArray(x.spawns)) continue;
      const set = new Set();
      for (const sp of x.spawns) {
        const mo = sp && mons.get(sp.monsterId);
        if (!mo) continue;
        for (const d of Array.isArray(mo.drops) ? mo.drops : []) if (d && Number.isSafeInteger(d.itemId)) set.add(d.itemId);
        const card = mo.card && typeof mo.card === 'object' ? mo.card.itemId : mo.card;
        if (Number.isSafeInteger(card)) set.add(card);
      }
      drops[x.id] = set;
    }
    S.drops = drops;
    S.pack = p;   // Android v0.17.0：技能加點、寵物飼料補給要用技能樹、技能說明、寵物資料、商店
    S.maps = m;
    return m;
  }
  async function fees() {
    if (S.fees) return S.fees;
    for (const u of assetUrls()) {
      const t = await (await fetch(u, { credentials: 'same-origin' })).text();
      for (const mm of t.matchAll(/\{alberta:\d+,[a-z_]+:\d+(?:,[a-z_]+:\d+)*\}/g)) {
        const obj = {};
        for (const kv of mm[0].slice(1, -1).split(',')) { const [k, v] = kv.split(':'); obj[k] = Number(v); }
        if (Object.values(obj).every((v) => v > 0 && v <= 300) && obj.prontera) { S.fees = obj; return obj; }
      }
    }
    S.fees = {};
    return S.fees;
  }

  async function req(method, path, body) {
    if (method === 'GET' && !GET_PATHS.some((r) => r.test(path))) throw new ApiError('BAD_PATH', '不允許的讀取');
    if (method === 'POST' && !/^\/api\/characters\/\d{1,12}\/commands$/.test(path)) throw new ApiError('BAD_PATH', '不允許的操作');
    const headers = method === 'POST' ? { 'content-type': 'application/json', 'x-ro-client': '1', 'x-ro-config-level': await configLevel() } : {};
    for (let attempt = 0; ; attempt++) {
      await gap();
      const r = await fetch(path, { method, credentials: 'same-origin', headers, body: method === 'POST' ? JSON.stringify(body) : undefined });
      const text = await r.text();
      let j = {};
      try { j = text ? JSON.parse(text) : {}; } catch { throw new ApiError('INVALID_RESPONSE', `伺服器回應格式不正確（HTTP ${r.status}）`, r.status); }
      if (r.ok) return j;
      const e = j.error || {};
      const code = e.code || 'HTTP_' + r.status;
      const ra = Number(r.headers.get('retry-after'));
      // 太頻繁／忙碌：等一下再試一次（讀取最多兩次；操作只在伺服器明確說太頻繁時重送一次）
      if (attempt === 0 && (code === 'RATE_LIMITED' || code === 'SERVER_BUSY' || (method === 'GET' && r.status >= 502))) {
        await sleep(Math.min(15000, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 5000));
        continue;
      }
      throw new ApiError(code, e.message || `請求失敗（HTTP ${r.status}）`, r.status, ra);
    }
  }

  async function overview(force) {
    const c = S.cache.overview;
    if (!force && c && Date.now() - c.at < CACHE_MS) return c.data;
    const d = await req('GET', '/api/account/characters-overview');
    S.cache.overview = { at: Date.now(), data: d };
    return d;
  }
  // who：{ id, name }（有編號就用編號；手機版）或角色名稱字串（電腦版）
  async function findMe(who, force) {
    const id = who && typeof who === 'object' && Number.isSafeInteger(Number(who.id)) && Number(who.id) > 0 ? Number(who.id) : null;
    const name = typeof who === 'string' ? who : who && typeof who.name === 'string' ? who.name : '';
    if (!id && !name.trim()) throw new ApiError('NO_NAME', '讀不到這個分頁的角色');
    const d = await overview(force);
    const list = Array.isArray(d.characters) ? d.characters : [];
    const hit = id ? list.filter((c) => c && Number(c.id) === id) : list.filter((c) => c && c.name === name.trim());
    if (hit.length !== 1) throw new ApiError('NO_CHARACTER', hit.length ? '帳號裡有同名角色，無法分辨' : id ? '這個帳號裡找不到目前的角色' : `帳號裡找不到「${name.trim()}」`);
    return { d, c: hit[0] };
  }
  // 手機版：同帳號的角色清單（唯讀；「→ 全角色」選角色用）
  async function roster(force) {
    const d = await overview(force);
    const m = await maps();
    const list = (Array.isArray(d.characters) ? d.characters : []).filter((c) => c && Number.isSafeInteger(Number(c.id)) && typeof c.name === 'string')
      .map((c) => ({ id: Number(c.id), name: c.name, job: c.job || null, baseLv: c.baseLv ?? null, running: !!c.running,
        mapId: typeof c.mapId === 'string' ? c.mapId : null, map: typeof c.mapId === 'string' && m[c.mapId] ? m[c.mapId].name : c.mapId || null }));
    return { ok: true, characters: list, storageZeny: Number.isSafeInteger(d.storageZeny) ? d.storageZeny : null };
  }
  // live＝再讀一次這隻角色目前的狀態（總覽是「最後存下來的進度」，開著的角色可能慢一點）
  async function brief(name, force, live) {
    const { d, c } = await findMe(name, force);
    const m = await maps(), f = await fees();
    const own = Object.assign({}, c.own || {});
    let mapId = typeof c.mapId === 'string' ? c.mapId : null;
    let running = !!c.running, activity = null, pendingStop = false, saveMap = null, craftBatch = false;
    if (live) {
      const id = Number(c.id);
      if (!Number.isSafeInteger(id) || id <= 0) throw new ApiError('NO_CHARACTER', '角色編號不正確');
      const g = await req('GET', `/api/characters/${id}?deferCatchup=1`);
      const snap = g && g.snapshot;
      if (Number(g && g.characterId) === id && snap && snap.character) {
        if (Number.isSafeInteger(snap.character.zeny)) own.zeny = snap.character.zeny;
        if (typeof snap.mapId === 'string') mapId = snap.mapId;
        if (typeof snap.activity === 'string') { activity = snap.activity; running = snap.activity !== 'stopped' || !!snap.craftBatch; }
        pendingStop = snap.pendingStop != null && snap.pendingStop !== false;
        craftBatch = !!snap.craftBatch;
        if (typeof snap.saveMap === 'string') saveMap = snap.saveMap;
      }
    }
    return {
      id: c.id, name: c.name, job: c.job || null, baseLv: c.baseLv ?? null,
      running, activity, pendingStop, craftBatch, saveMap, saveMapName: saveMap && m[saveMap] ? m[saveMap].name : saveMap,
      saveMapTown: saveMap ? (m[saveMap] ? m[saveMap].type === 'town' : null) : null, vending: !!c.vending, crafting: !!c.crafting, tower: !!c.tower, frozen: !!c.frozen,
      mapId, map: mapId && m[mapId] ? m[mapId].name : mapId, town: mapId ? (m[mapId] ? m[mapId].type === 'town' : null) : null,
      fee: mapId && Number.isFinite(f[mapId]) ? f[mapId] : null,
      zeny: Number.isSafeInteger(own.zeny) ? own.zeny : null, stop: typeof own.stop === 'string' ? own.stop : null,
      moneyStop: !running && MONEY_STOPS.includes(own.stop), dead: !!own.dead,
      storageZeny: Number.isSafeInteger(d.storageZeny) ? d.storageZeny : null,
    };
  }
  async function command(name, cmd) {
    const make = cmd && typeof cmd.type === 'string' && Object.prototype.hasOwnProperty.call(COMMANDS, cmd.type) ? COMMANDS[cmd.type] : null;
    const clean = make ? make(cmd) : null;
    if (!clean) throw new ApiError('BAD_COMMAND', '不允許的操作或欄位不正確');
    if (clean.type === 'selectMap' && !(await maps())[clean.mapId]) throw new ApiError('BAD_COMMAND', '遊戲資料裡沒有這張地圖');
    const { c } = await findMe(name, false);
    const id = Number(c.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new ApiError('NO_CHARACTER', '角色編號不正確');
    const commandId = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : String(Date.now()) + Math.random();
    const res = await req('POST', `/api/characters/${id}/commands`, { commandId, command: clean });
    delete S.cache.overview;   // 操作後重新讀
    // 遊戲回應裡帶著操作後的角色畫面資料（和遊戲畫面用的相同）：直接拿身上 Zeny 與掛機狀態，不用再讀一次
    const v = res && res.view;
    const ch = v && (v.character || (v.snapshot && v.snapshot.character));
    const act = v && (v.activity || (v.snapshot && v.snapshot.activity));
    return { ok: true, did: clean.type, zeny: ch && Number.isSafeInteger(ch.zeny) ? ch.zeny : null, activity: typeof act === 'string' ? act : null };
  }

  // v0.27.57 改掛機地圖（自動地圖輪替、批量設定掛機地圖）：讀角色目前的掛機設定與版本號，只把 lockMap 換掉再整份送回
  // （和遊戲「套用設定」送的一樣是 updateConfig）；帶 expectedCommandRevision，設定在這之間被別處改過時伺服器會拒絕，不會蓋掉。
  async function lockMap(name, mapId) {
    if (typeof mapId !== 'string' || !/^[a-z0-9_]{1,40}$/.test(mapId)) throw new ApiError('BAD_COMMAND', '地圖代碼不正確');
    const m = await maps();
    if (!m[mapId]) throw new ApiError('BAD_COMMAND', '遊戲資料裡沒有這張地圖');
    const { c } = await findMe(name, false);
    const id = Number(c.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new ApiError('NO_CHARACTER', '角色編號不正確');
    const g = await req('GET', `/api/characters/${id}?deferCatchup=1`);
    const snap = g && g.snapshot;
    const cfg = snap && snap.config;
    if (Number(g && g.characterId) !== id || !cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new ApiError('NO_CONFIG', '讀不到掛機設定');
    if (!Number.isSafeInteger(g.commandRevision)) throw new ApiError('NO_REVISION', '讀不到設定版本，沒有送出');
    const before = typeof cfg.lockMap === 'string' ? cfg.lockMap : null;
    if (before === mapId) return { ok: true, already: true, before };
    const config = Object.assign({}, cfg, { lockMap: mapId });
    const commandId = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : String(Date.now()) + Math.random();
    const res = await req('POST', `/api/characters/${id}/commands`, { commandId, command: { type: 'updateConfig', config }, expectedCommandRevision: g.commandRevision });
    delete S.cache.overview;
    const v = res && res.view;
    const after = v && v.snapshot && v.snapshot.config && typeof v.snapshot.config.lockMap === 'string' ? v.snapshot.config.lockMap : null;
    if (after !== null && after !== mapId) throw new ApiError('NOT_SAVED', `送出後讀回的掛機地圖是 ${after}，不是 ${mapId}`);
    return { ok: true, already: false, before, after };
  }

  // ── v0.27.58 掛機設定類：讀角色最新的掛機設定與版本號，只改需要的欄位再整份送回（updateConfig＋expectedCommandRevision） ──
  async function editConfig(name, change) {
    await maps();
    const { c } = await findMe(name, false);
    const id = Number(c.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new ApiError('NO_CHARACTER', '角色編號不正確');
    const g = await req('GET', `/api/characters/${id}?deferCatchup=1`);
    const snap = g && g.snapshot;
    const cfg = snap && snap.config;
    if (Number(g && g.characterId) !== id || !cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new ApiError('NO_CONFIG', '讀不到掛機設定');
    if (!Number.isSafeInteger(g.commandRevision)) throw new ApiError('NO_REVISION', '讀不到設定版本，沒有送出');
    const out = change(cfg, snap);            // 回傳 { patch, note } 或 { skip: 原因 }
    if (!out || out.skip) return { ok: true, changed: false, note: out ? out.skip : '不用改' };
    const config = Object.assign({}, cfg, out.patch);
    const commandId = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : String(Date.now()) + Math.random();
    await req('POST', `/api/characters/${id}/commands`, { commandId, command: { type: 'updateConfig', config }, expectedCommandRevision: g.commandRevision });
    delete S.cache.overview;
    return { ok: true, changed: true, note: out.note || '' };
  }

  // 背包右鍵「→ 全角色」：和遊戲物品資訊的「回城：不處理／賣／存倉」「加入／移出丟棄清單」改的欄位相同
  //   回城處理：autoSell（賣）、autoStorage.items（存倉；不是存倉時拿掉 keep），送出時 autoStorage.enabled＝enabled 且清單不是空的
  //   丟棄清單：autoDiscard（最多 500 項）
  function resolveItem(itemId, itemName, display) {
    const it = S.items || new Map();
    if (Number.isSafeInteger(itemId) && it.has(itemId)) return itemId;
    const nm = typeof itemName === 'string' ? itemName.trim() : '';
    let list = [...it.entries()].filter(([, v]) => v.name === nm);
    if (list.length > 1) {
      const slots = /\[(\d+)\]\s*$/.exec(typeof display === 'string' ? display : '');
      const n = slots ? Number(slots[1]) : 0;
      list = list.filter(([, v]) => (v.cardSlots || 0) === n);
    }
    if (list.length !== 1) throw new ApiError('NO_ITEM', list.length ? '有同名道具，無法分辨' : `遊戲資料裡找不到「${nm}」`);
    return list[0][0];
  }
  async function itemSet(name, itemId, itemName, display, action) {
    // 手機版另外有 none（只把回城改成不處理）、undiscard（只移出丟棄清單）
    if (!['discard', 'sell', 'store', 'clear', 'none', 'undiscard'].includes(action)) throw new ApiError('BAD_COMMAND', '未知的動作');
    await maps();
    const iid = resolveItem(Number(itemId), itemName, display);
    const def = S.items.get(iid);
    const label = def.name + (def.cardSlots ? ` [${def.cardSlots}]` : '');
    return editConfig(name, (cfg) => {
      const sellList = Array.isArray(cfg.autoSell) ? cfg.autoSell : [];
      const st = cfg.autoStorage && typeof cfg.autoStorage === 'object' ? cfg.autoStorage : { enabled: false, abovePercent: 70, items: [] };
      const stItems = Array.isArray(st.items) ? st.items : [];
      const drop = Array.isArray(cfg.autoDiscard) ? cfg.autoDiscard : [];
      const supplied = (Array.isArray(cfg.townBuy) && cfg.townBuy.some((e) => e && e.itemId === iid)) || (Array.isArray(cfg.restock) && cfg.restock.some((e) => e && e.itemId === iid));
      const town = (mode) => {
        const keep = Object.assign({}, st.keep || {});
        if (mode !== 'store') delete keep[iid];
        const items = [...stItems.filter((e) => e !== iid), ...(mode === 'store' ? [iid] : [])];
        return { autoSell: [...sellList.filter((e) => e !== iid), ...(mode === 'sell' ? [iid] : [])], autoStorage: Object.assign({}, st, { items, keep, enabled: !!st.enabled && items.length > 0 }) };
      };
      const cur = sellList.includes(iid) ? 'sell' : stItems.includes(iid) ? 'store' : 'none';
      if (action === 'discard') {
        if (def.category === 'card' || (def.category === 'equipment' && def.cardSlots > 0)) return { skip: `${label} 是卡片或有洞的裝備，不加入丟棄清單` };
        if (drop.includes(iid)) return { skip: '原本就在丟棄清單' };
        if (drop.length >= 500) return { skip: '丟棄清單已滿 500 項' };
        return { patch: { autoDiscard: [...drop, iid] }, note: '已加入丟棄清單' };
      }
      if (action === 'sell') {
        if (cur === 'sell') return { skip: '原本就是回城賣' };
        if (def.noSell) return { skip: `${label} 不可販售` };
        if (supplied) return { skip: '這個道具有設補給，回城不賣' };
        return { patch: town('sell'), note: '已設為回城賣' };
      }
      if (action === 'store') {
        if (cur === 'store') return { skip: '原本就是存倉' };
        const p = town('store');
        return { patch: p, note: '已設為存倉' + (p.autoStorage.enabled ? '' : '（回城存倉目前沒有開啟，要到掛機設定「回城與負重」勾選）') };
      }
      const inDrop = drop.includes(iid);
      if (action === 'none') {
        if (cur === 'none') return { skip: '原本就是回城不處理' };
        return { patch: town('none'), note: '已設為回城不處理' };
      }
      if (action === 'undiscard') {
        if (!inDrop) return { skip: '原本就不在丟棄清單' };
        return { patch: { autoDiscard: drop.filter((e) => e !== iid) }, note: '已移出丟棄清單' };
      }
      // clear：回城改不處理＋移出丟棄清單
      if (cur === 'none' && !inDrop) return { skip: '原本就沒有設定' };
      const patch = cur === 'none' ? {} : town('none');
      if (inDrop) patch.autoDiscard = drop.filter((e) => e !== iid);
      return { patch, note: '已清除道具設定' };
    }).then((r) => Object.assign(r, { item: label }));
  }

  // ── v0.27.65 隨地圖自動設定（使用者要求）：掛機地圖會掉、但還沒設定的道具，照分類設定撿取／存倉／回城賣 ──
  //   分類：消耗品 consumable、裝備 equipment、卡片 card、雜物＝遊戲的「材料」material、其他＝etc／ammo
  //   動作：keep 保留原設定、pickStore 優先撿取＋存倉、store 全部存倉、sell 回城賣、pickSell 優先撿取＋回城賣、valuable 僅貴重物（卡片或賣價 ≥ valueMin）優先撿取＋存倉
  //   「已設定」＝已在自動使用、解除異常、補給、回城賣、存倉、優先撿、丟棄、必撿、撿取清單任何一處；這些一律不動
  const MAP_ACTIONS = ['keep', 'pickStore', 'store', 'sell', 'pickSell', 'valuable'];
  const MAP_CATS = ['consumable', 'equipment', 'card', 'junk', 'other'];
  const catOf = (c) => c === 'consumable' || c === 'equipment' || c === 'card' ? c : c === 'material' ? 'junk' : 'other';
  function idsIn(v, out) {
    if (Number.isSafeInteger(v)) out.add(v);
    else if (Array.isArray(v)) for (const x of v) idsIn(x, out);
    else if (v && typeof v === 'object') {
      if (Number.isSafeInteger(v.itemId)) out.add(v.itemId);
      if (Array.isArray(v.items)) idsIn(v.items, out);
    }
    return out;
  }
  async function mapItems(name, rules, valueMin) {
    if (!rules || typeof rules !== 'object') throw new ApiError('BAD_COMMAND', '規則不正確');
    const rule = {};
    for (const k of MAP_CATS) rule[k] = MAP_ACTIONS.includes(rules[k]) ? rules[k] : 'keep';
    const vmin = Number.isSafeInteger(valueMin) && valueMin >= 0 && valueMin <= 1e9 ? valueMin : 1000;
    if (MAP_CATS.every((k) => rule[k] === 'keep')) return { ok: true, changed: false, note: '每個分類都是「保留原設定」' };
    return editConfig(name, (cfg) => {
      const map = typeof cfg.lockMap === 'string' ? cfg.lockMap : '';
      if (!map || !S.drops[map]) return { skip: '沒有設定掛機地圖' };
      const mapName = (S.maps[map] && S.maps[map].name) || map;
      const set = new Set();
      for (const k of ['hpPotion', 'spPotion', 'buffPotion', 'cureItems', 'restock', 'townBuy', 'autoSell', 'autoStorage', 'lootPriority', 'autoDiscard', 'rarePickup', 'lootFilter']) idsIn(cfg[k], set);
      const st = cfg.autoStorage && typeof cfg.autoStorage === 'object' ? cfg.autoStorage : { enabled: false, abovePercent: 70, items: [] };
      const lp = cfg.lootPriority && typeof cfg.lootPriority === 'object' ? cfg.lootPriority : null;
      const sell = Array.isArray(cfg.autoSell) ? [...cfg.autoSell] : [];
      const store = Array.isArray(st.items) ? [...st.items] : [];
      const pick = lp && Array.isArray(lp.items) ? [...lp.items] : [];
      const n = { pick: 0, store: 0, sell: 0, noSell: 0 };
      for (const iid of S.drops[map]) {
        if (set.has(iid)) continue;
        const def = S.items.get(iid);
        if (!def) continue;
        let act = rule[catOf(def.category)];
        if (act === 'valuable') act = def.category === 'card' || def.sell >= vmin ? 'pickStore' : 'keep';
        if (act === 'keep') continue;
        if (act === 'sell' || act === 'pickSell') {
          if (def.noSell) { n.noSell++; continue; }
          sell.push(iid); n.sell++;
        } else { store.push(iid); n.store++; }
        if (act === 'pickStore' || act === 'pickSell') { pick.push(iid); n.pick++; }
      }
      if (!n.store && !n.sell) return { skip: `${mapName}：沒有要新設定的道具` + (n.noSell ? `（${n.noSell} 種不可販售，略過）` : '') };
      const patch = {};
      if (n.sell) patch.autoSell = sell;
      if (n.store) patch.autoStorage = Object.assign({}, st, { items: store, enabled: !!st.enabled && store.length > 0 });
      if (n.pick) patch.lootPriority = Object.assign({}, lp && lp.rare ? { rare: true } : {}, { items: pick });
      const parts = [];
      if (n.store) parts.push(`存倉 ${n.store} 種`);
      if (n.sell) parts.push(`回城賣 ${n.sell} 種`);
      if (n.pick) parts.push(`其中優先撿取 ${n.pick} 種`);
      let note = `${mapName}：` + parts.join('、');
      if (n.noSell) note += `（${n.noSell} 種不可販售，略過）`;
      if (n.store && !st.enabled) note += '（回城存倉目前沒有開啟，要到掛機設定「回城與負重」勾選）';
      return { patch, note };
    });
  }

  // ── v0.27.64 配置檔 → 全角色（使用者要求）：和遊戲「配置檔」的另存（profileSave：名稱＋整套設定）與套用（profileApply：名稱）相同 ──
  const PROFILE_MAX = 10;
  const validProfileName = (n) => typeof n === 'string' && n.trim().length > 0 && n.trim().length <= 20;
  async function mySnapshot(name) {
    const { c } = await findMe(name, false);
    const id = Number(c.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new ApiError('NO_CHARACTER', '角色編號不正確');
    const g = await req('GET', `/api/characters/${id}?deferCatchup=1`);
    if (Number(g && g.characterId) !== id || !g.snapshot) throw new ApiError('NO_SNAPSHOT', '讀不到角色資料');
    const list = Array.isArray(g.snapshot.profiles) ? g.snapshot.profiles : Array.isArray(g.profiles) ? g.profiles : [];
    return { id, snap: g.snapshot, profiles: list };
  }
  // 讀這隻角色已存的配置（回傳整套設定，交給其他視窗用）
  async function profileGet(name, profile) {
    if (!validProfileName(profile)) throw new ApiError('BAD_COMMAND', '配置名稱不正確');
    const { profiles: list } = await mySnapshot(name);
    const hit = list.find((x) => x && x.name === profile.trim());
    if (!hit || !hit.config || typeof hit.config !== 'object' || Array.isArray(hit.config)) throw new ApiError('NO_PROFILE', `這隻角色沒有配置「${profile.trim()}」`);
    const text = JSON.stringify(hit.config);
    if (text.length > 300000) throw new ApiError('TOO_BIG', '配置太大');
    return { ok: true, profile: hit.name, config: hit.config };
  }
  // 把配置存到這隻角色（同名就覆寫）再套用
  async function profilePush(name, profile, config) {
    if (!validProfileName(profile)) throw new ApiError('BAD_COMMAND', '配置名稱不正確');
    if (!config || typeof config !== 'object' || Array.isArray(config) || JSON.stringify(config).length > 300000) throw new ApiError('BAD_COMMAND', '配置內容不正確');
    const pname = profile.trim();
    const { id, profiles: list } = await mySnapshot(name);
    const exists = list.some((x) => x && x.name === pname);
    if (!exists && list.length >= PROFILE_MAX) throw new ApiError('PROFILE_FULL', `配置已滿 ${PROFILE_MAX} 個，請先刪掉一個`);
    const send = (command) => req('POST', `/api/characters/${id}/commands`, { commandId: typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : String(Date.now()) + Math.random(), command });
    await send({ type: 'profileSave', name: pname, config });
    await send({ type: 'profileApply', name: pname });
    delete S.cache.overview;
    return { ok: true, replaced: exists };
  }

  // ── 電腦版 v0.27.91，手機版 Android v0.16.0／iOS 腳本 v0.10.0 配置改名、排序（使用者要求）：遊戲只有另存（profileSave）與刪除（profileDelete），
  //   改名＝另存成新名稱再刪掉舊的；排序＝照新順序把配置刪掉再存回（新存的會排到最後）。設定內容原樣存回，不會改。
  const profileSend = (id, command) => req('POST', `/api/characters/${id}/commands`, { commandId: typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : String(Date.now()) + Math.random(), command });
  async function profileResave(id, p) {
    await profileSend(id, { type: 'profileDelete', name: p.name });
    try { await profileSend(id, { type: 'profileSave', name: p.name, config: p.config }); }
    catch (e) {
      await sleep(2000);
      try { await profileSend(id, { type: 'profileSave', name: p.name, config: p.config }); }
      catch (e2) { throw new ApiError('PROFILE_LOST', `配置「${p.name}」刪掉後存不回去：${e2 && e2.message ? e2.message : '失敗'}（請用「把目前的設定另存」重新建立）`); }
    }
  }
  async function profileReorder(id, list, order) {
    const cur = list.map((x) => x.name);
    let k = 0;
    while (k < order.length && cur[k] === order[k]) k++;
    for (let i = k; i < order.length; i++) await profileResave(id, list.find((x) => x.name === order[i]));
    return order.length - k;
  }
  const cleanProfiles = (list) => list.filter((x) => x && typeof x.name === 'string' && x.config && typeof x.config === 'object' && !Array.isArray(x.config));
  async function profileRename(name, from, to) {
    if (!validProfileName(from) || !validProfileName(to)) throw new ApiError('BAD_COMMAND', '配置名稱不正確（1～20 個字）');
    from = from.trim(); to = to.trim();
    if (from === to) return { ok: true, note: '名稱沒有改變' };
    const { id, profiles } = await mySnapshot(name);
    const list = cleanProfiles(profiles);
    const hit = list.find((x) => x.name === from);
    if (!hit) throw new ApiError('NO_PROFILE', `找不到配置「${from}」`);
    if (list.some((x) => x.name === to)) throw new ApiError('PROFILE_EXISTS', `已經有「${to}」`);
    if (JSON.stringify(hit.config).length > 300000) throw new ApiError('TOO_BIG', '配置太大');
    if (list.length < PROFILE_MAX) {
      await profileSend(id, { type: 'profileSave', name: to, config: hit.config });
      await profileSend(id, { type: 'profileDelete', name: from });
    } else {
      await profileSend(id, { type: 'profileDelete', name: from });
      try { await profileSend(id, { type: 'profileSave', name: to, config: hit.config }); }
      catch (e) {
        try { await profileSend(id, { type: 'profileSave', name: from, config: hit.config }); } catch (e2) { /* 下面一起回報 */ }
        throw new ApiError('RENAME_FAILED', `改名失敗：${e && e.message ? e.message : '失敗'}`);
      }
    }
    // 放回原本的位置
    const order = list.map((x) => x.name === from ? to : x.name);
    const after = cleanProfiles((await mySnapshot(name)).profiles);
    if (order.every((n) => after.some((x) => x.name === n))) await profileReorder(id, after, order);
    delete S.cache.overview;
    return { ok: true, note: `已把「${from}」改名為「${to}」` };
  }
  async function profileOrder(name, order) {
    if (!Array.isArray(order) || order.length > PROFILE_MAX || !order.every(validProfileName)) throw new ApiError('BAD_COMMAND', '排序內容不正確');
    order = order.map((n) => n.trim());
    if (new Set(order).size !== order.length) throw new ApiError('BAD_COMMAND', '排序內容不正確');
    const { id, profiles } = await mySnapshot(name);
    const list = cleanProfiles(profiles);
    if (list.length !== order.length || !order.every((n) => list.some((x) => x.name === n))) throw new ApiError('PROFILE_CHANGED', '配置清單已經變了，請重新打開排序');
    if (list.some((x) => JSON.stringify(x.config).length > 300000)) throw new ApiError('TOO_BIG', '配置太大');
    const moved = await profileReorder(id, list, order);
    const now = cleanProfiles((await mySnapshot(name)).profiles).map((x) => x.name);
    delete S.cache.overview;
    if (now.join('\n') !== order.join('\n')) return { ok: true, note: `已重新存入 ${moved} 個配置，但遊戲顯示的順序和你排的不同（遊戲可能有自己的排序方式）` };
    return { ok: true, note: moved ? `已照新順序排好（重新存入 ${moved} 個配置）` : '順序沒有改變' };
  }

  // ── 電腦版 v0.27.86（手機版 Android v0.16.0／iOS 腳本 v0.10.0） 掛機設定各區塊「套用到全部角色」（使用者要求）：區塊與欄位固定在這裡，呼叫端只能選區塊 ──
  // 欄位依遊戲自己的「匯出掛機設定」分組與各區塊會改的欄位（index-*.js，2026-12-25 讀取）。
  // part：整個欄位照來源角色；sub：只搬那個欄位裡的幾個子欄位（其餘保留目標角色自己的）。
  const SECTIONS = {
    rest: { title: '休息與撿取', part: ['sit', 'autoLoot', 'lootRule', 'lootFilter', 'rarePickup', 'autoDiscard'], sub: { lootPriority: ['rare'] } },
    rare: { title: '必撿稀有掉落', part: ['rarePickup'], sub: {} },   // v0.27.91 只搬必撿清單（道具編號陣列）
    escape: { title: '逃生（瞬移與回城）', part: ['escape', 'siegeThreshold', 'autoResumeAfterDeath', 'deathLimit', 'stopAtLv', 'autoReturnAfterWing', 'autoWarpPortal'], sub: {} },
    monsters: { title: '怪物控制', part: ['monsterRules', 'lureCount'], sub: {} },
    weight: { title: '回城與負重', part: ['supplyWeightPercent', 'stopOnOverweight', 'autoRepair'], sub: { autoStorage: ['enabled', 'abovePercent', 'onReturn'] } },
    items: { title: '道具設定', part: ['autoLoot', 'lootFilter', 'lootRule', 'lootPriority', 'rarePickup', 'autoDiscard', 'autoStorage', 'restock', 'townBuy', 'autoSell', 'supplyWeightPercent', 'autoRepair', 'autoBuy', 'autoIdentify'], sub: {},
      recovery: ['hpPotion', 'spPotion', 'buffPotion', 'cureItems', 'recovery', 'sit'] },
    map: { title: '掛機地圖', part: ['lockMap'], sub: {} },
  };
  function sectionKeys(section, recovery) {
    const d = Object.prototype.hasOwnProperty.call(SECTIONS, section) ? SECTIONS[section] : null;
    if (!d) throw new ApiError('BAD_COMMAND', '不支援的設定區塊');
    return { d, part: d.part.concat(recovery === true && d.recovery ? d.recovery : []) };
  }
  // 讀這隻角色「已套用」的設定裡這個區塊的欄位（沒設定的欄位是 null＝目標角色也會清掉）
  async function sectionGet(name, section, recovery) {
    const { d, part } = sectionKeys(section, recovery);
    const { c } = await findMe(name, false);
    const id = Number(c.id);
    const g = await req('GET', `/api/characters/${id}?deferCatchup=1`);
    const cfg = g && g.snapshot && g.snapshot.config;
    if (Number(g && g.characterId) !== id || !cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new ApiError('NO_CONFIG', '讀不到掛機設定');
    const out = {};
    for (const k of part) out[k] = cfg[k] === undefined ? null : cfg[k];
    for (const [k, fields] of Object.entries(d.sub)) {
      const src = cfg[k] && typeof cfg[k] === 'object' && !Array.isArray(cfg[k]) ? cfg[k] : {};
      const o = {};
      for (const f of fields) o[f] = src[f] === undefined ? null : src[f];
      out[k] = o;
    }
    if (JSON.stringify(out).length > 300000) throw new ApiError('TOO_BIG', '設定太大');
    return { ok: true, title: d.title, values: out };
  }
  // 把來源角色這個區塊的欄位寫到這隻角色（只動這個區塊的欄位，其他設定不變）
  async function sectionPush(name, section, values, recovery) {
    const { d, part } = sectionKeys(section, recovery);
    if (!values || typeof values !== 'object' || Array.isArray(values) || JSON.stringify(values).length > 300000) throw new ApiError('BAD_COMMAND', '設定內容不正確');
    if (section === 'map' && values.lockMap !== null && (typeof values.lockMap !== 'string' || !/^[a-z0-9_]{1,40}$/.test(values.lockMap))) throw new ApiError('BAD_COMMAND', '地圖代碼不正確');
    return editConfig(name, (cfg) => {
      const patch = {};
      let changed = false;
      for (const k of part) {
        if (!Object.prototype.hasOwnProperty.call(values, k)) continue;
        const v = values[k] === null ? undefined : values[k];
        if (JSON.stringify(cfg[k]) !== JSON.stringify(v)) changed = true;
        patch[k] = v;
      }
      for (const [k, fields] of Object.entries(d.sub)) {
        const src = values[k] && typeof values[k] === 'object' && !Array.isArray(values[k]) ? values[k] : null;
        if (!src) continue;
        const cur = cfg[k] && typeof cfg[k] === 'object' && !Array.isArray(cfg[k]) ? cfg[k] : {};
        const next = Object.assign({}, cur);
        for (const f of fields) { if (src[f] === null || src[f] === undefined) delete next[f]; else next[f] = src[f]; }
        if (JSON.stringify(cur) !== JSON.stringify(next)) changed = true;
        patch[k] = next;
      }
      return changed ? { patch, note: '已套用' } : { skip: '設定原本就一樣' };
    });
  }

  // ── Android v0.17.0／iOS 腳本 v0.11.0（使用者要求，自己寫的）：技能加點、寵物飼料補給 ──
  // 技能樹與技能說明（遊戲資料檔），整理成技能加點要用的最少資料
  async function skillPack() {
    await maps();
    const p = S.pack || {};
    const jobs = (Array.isArray(p.jobs) ? p.jobs : []).filter((j) => j && typeof j.id === 'string').map((j) => ({
      id: j.id, name: String(j.name || j.id), from: j.jobChange && typeof j.jobChange.from === 'string' ? j.jobChange.from : null, maxJobLv: Number(j.maxJobLv) || 0,
      tree: (Array.isArray(j.skillTree) ? j.skillTree : []).filter((e) => e && typeof e.id === 'string').map((e) => ({
        id: e.id, maxLv: Number(e.maxLv) || 1, requires: e.requires && typeof e.requires === 'object' ? Object.assign({}, e.requires) : {},
        minJobLv: Number.isSafeInteger(e.minJobLv) ? e.minJobLv : null, questJobLv: Number.isSafeInteger(e.questJobLv) ? e.questJobLv : null,
        questOneOf: Array.isArray(e.questOneOf) ? e.questOneOf.slice() : null })) }));
    const skills = {};
    for (const k of Array.isArray(p.skills) ? p.skills : Object.values(p.skills || {})) {
      if (!k || typeof k.id !== 'string') continue;
      skills[k.id] = { name: String(k.name || k.id), maxLv: Number(k.maxLv) || 1, descs: Array.isArray(k.descs) ? k.descs.map(String) : [],
        status: k.status && typeof k.status === 'object' ? { kind: String(k.status.kind || 'ready'), reason: String(k.status.reason || '') } : { kind: 'ready', reason: '' } };
    }
    return { ok: true, jobs, skills };
  }
  // 角色目前的職業、Job 等級、技能點、已學技能（伺服器上存的，不含遊戲畫面的預覽）
  async function skillChar(name) {
    const { c } = await findMe(name, false);
    const id = Number(c.id);
    const g = await req('GET', `/api/characters/${id}?deferCatchup=1`);
    const ch = g && g.snapshot && g.snapshot.character;
    if (Number(g && g.characterId) !== id || !ch) throw new ApiError('NO_SNAPSHOT', '讀不到角色資料');
    const skills = {};
    for (const [k, v] of Object.entries(ch.skills || {})) if (Number.isSafeInteger(v) && v > 0) skills[k] = v;
    return { ok: true, char: { name: c.name, job: String(ch.job || ''), jobLv: Number(ch.jobLv) || 1, skillPoints: Number(ch.skillPoints) || 0, skills } };
  }
  // 寵物：攜帶中的寵物、背包裡的寵物蛋，牠們吃的飼料與目前的補給設定
  async function petInfo(name) {
    await maps();
    const p = S.pack || {};
    const pets = Array.isArray(p.pets) ? p.pets : [];
    const { c } = await findMe(name, false);
    const id = Number(c.id);
    const g = await req('GET', `/api/characters/${id}?deferCatchup=1`);
    const s = g && g.snapshot;
    if (Number(g && g.characterId) !== id || !s) throw new ApiError('NO_SNAPSHOT', '讀不到角色資料');
    const inv = Array.isArray(s.inventory) ? s.inventory : [];
    const cfg = s.config && typeof s.config === 'object' ? s.config : {};
    const have = (iid) => inv.filter((x) => x && x.itemId === iid && !x.locked).reduce((a2, x) => a2 + (Number(x.qty) || 0), 0);
    const iname = (iid) => (S.items.get(iid) || {}).name || `#${iid}`;
    const sold = (iid) => (Array.isArray(p.shops) ? p.shops : []).some((sh) => sh && Array.isArray(sh.items) && sh.items.some((x) => x && x.itemId === iid));
    const rule = (iid) => {
      const tb = (Array.isArray(cfg.townBuy) ? cfg.townBuy : []).find((e) => e && e.itemId === iid);
      if (tb) return { source: 'shop', below: tb.below, qty: tb.qty };
      const rs = (Array.isArray(cfg.restock) ? cfg.restock : []).find((e) => e && e.itemId === iid);
      return rs ? { source: 'storage', below: rs.below, qty: rs.qty } : null;
    };
    const row = (pt, where) => ({ mob: pt.mob, name: String(pt.name || pt.mob), where, food: pt.food, foodName: iname(pt.food), have: have(pt.food), shop: sold(pt.food), rule: rule(pt.food) });
    const out = [];
    const cur = s.pet && pets.find((x) => x && x.mob === s.pet.mob);
    if (cur && Number.isSafeInteger(cur.food)) out.push(row(cur, '攜帶中'));
    for (const pt of pets) if (pt && Number.isSafeInteger(pt.food) && Number.isSafeInteger(pt.egg) && have(pt.egg) > 0 && !out.some((x) => x.mob === pt.mob)) out.push(row(pt, '背包裡的蛋'));
    return { ok: true, pets: out.slice(0, 20) };
  }
  // 設定飼料補給：source shop＝回城購買（townBuy）、storage＝倉庫補給（restock）、off＝取消；同時從另一種補給、回城賣、丟棄清單拿掉
  async function petSupply(name, food, source, below, qty) {
    await maps();
    const pets = Array.isArray((S.pack || {}).pets) ? S.pack.pets : [];
    if (!pets.some((x) => x && x.food === food)) throw new ApiError('BAD_COMMAND', '這不是寵物飼料');
    if (!['shop', 'storage', 'off'].includes(source)) throw new ApiError('BAD_COMMAND', '補給方式不正確');
    if (source !== 'off' && (!Number.isSafeInteger(below) || below < 1 || below > 30000 || !Number.isSafeInteger(qty) || qty < below || qty > 30000)) throw new ApiError('BAD_COMMAND', '數量要 1～30000，補到的數量不能少於下限');
    const label = (S.items.get(food) || {}).name || `#${food}`;
    return editConfig(name, (cfg) => {
      const tb = (Array.isArray(cfg.townBuy) ? cfg.townBuy : []).filter((e) => !(e && e.itemId === food));
      const rs = (Array.isArray(cfg.restock) ? cfg.restock : []).filter((e) => !(e && e.itemId === food));
      if (source === 'shop') tb.push({ itemId: food, below, qty });
      if (source === 'storage') rs.push({ itemId: food, below, qty });
      const patch = { townBuy: tb, restock: rs };
      if (Array.isArray(cfg.autoSell) && cfg.autoSell.includes(food)) patch.autoSell = cfg.autoSell.filter((e) => e !== food);
      if (Array.isArray(cfg.autoDiscard) && cfg.autoDiscard.includes(food)) patch.autoDiscard = cfg.autoDiscard.filter((e) => e !== food);
      const before = JSON.stringify([cfg.townBuy || [], cfg.restock || []]);
      if (before === JSON.stringify([tb, rs]) && !patch.autoSell && !patch.autoDiscard) return { skip: '設定原本就一樣' };
      return { patch, note: source === 'off' ? `已取消${label}的補給` : `已設定${label}：少於 ${below} 個時${source === 'shop' ? '回城買' : '從倉庫拿'}到 ${qty} 個` };
    });
  }

  const who = a.id != null ? { id: a.id, name: a.name } : a.name;
  const tasks = {
    roster: () => roster(!!a.force),
    profileGet: () => profileGet(who, a.profile),
    mapItems: () => mapItems(who, a.rules, a.valueMin),
    profilePush: () => profilePush(who, a.profile, a.config),
    itemSet: () => itemSet(who, a.itemId, a.itemName, a.display, a.action),
    lockMap: () => lockMap(who, a.mapId),
    brief: () => brief(who, !!a.force, !!a.live).then((b) => Object.assign({ ok: true }, b)),
    command: () => command(who, a.command),
    sectionGet: () => sectionGet(who, a.section, a.recovery === true),
    sectionPush: () => sectionPush(who, a.section, a.values, a.recovery === true),
    profileRename: () => profileRename(who, a.from, a.to),
    profileOrder: () => profileOrder(who, a.order),
    skillPack: () => skillPack(),
    skillChar: () => skillChar(who),
    petInfo: () => petInfo(who),
    petSupply: () => petSupply(who, Number(a.food), String(a.source || ''), Number(a.below), Number(a.qty)),
  };

  if (op === 'begin') {
    const run = tasks[a.task];
    if (!run) return fail('未知的工作');
    const id = 'j' + (++S.seq);
    S.jobs[id] = { state: 'pending', at: Date.now() };
    run().then((res) => { S.jobs[id] = { state: 'done', res }; },
      (e) => { S.jobs[id] = { state: 'done', res: fail(e && e.message ? String(e.message).slice(0, 160) : '失敗', { code: e && e.code ? String(e.code) : 'ERROR' }) }; });
    return { ok: true, job: id };
  }
  if (op === 'poll') {
    const j = S.jobs[a.job];
    if (!j) return fail('找不到這件工作');
    if (j.state !== 'done') return { ok: true, state: 'pending' };
    delete S.jobs[a.job];
    return Object.assign({ state: 'done' }, j.res);
  }
  return fail('未知的操作');
})
);
  window.__pqCharName = () => (
(() => {
  try {
    if (location.protocol !== 'https:' || location.hostname !== 'playpq.com' || location.port !== '') return null;
    const body = document.body;
    if (!body) return null;
    const lv = /Base\s*Lv/i;
    const visible = (el) => !!el && el.getClientRects().length > 0;
    // 快捷鍵提示、按鈕（含頭像按鈕、關閉鈕）、分頁、選單、裝飾文字都不是名稱
    const skipped = (el) => !el || !!el.closest('kbd,button,[role="tab"],[role="tablist"],[aria-hidden="true"],nav');
    const titles = new Map([['基本資料', 0], ['角色', 1]]);   // 新版介面優先讀「基本資料」
    const finder = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    // 找出所有「基本資料」「角色」標題，選擇包含 Base Lv. 的最小面板（避免誤抓導覽列上的「角色」連結）
    let best = null;
    let header;
    while ((header = finder.nextNode())) {
      const title = header.nodeValue.trim();
      if (!titles.has(title) || !visible(header.parentElement) || skipped(header.parentElement)) continue;
      if (header.parentElement.closest('.ui2-float')) continue;   // 浮動的「角色」視窗：內容是裝備／分頁，不是名稱
      const rank = titles.get(title);
      let box = header.parentElement;
      for (let depth = 0; box && depth < 6 && !lv.test(box.textContent || ''); depth++) box = box.parentElement;
      if (!box || !lv.test(box.textContent || '')) continue;
      const size = (box.textContent || '').length;
      if (size > 3000) continue;
      if (!best || rank < best.rank || (rank === best.rank && size < best.size)) best = { header, box, size, rank };
    }
    if (!best) return null;
    const walker = document.createTreeWalker(best.box, NodeFilter.SHOW_TEXT);
    walker.currentNode = best.header;
    // 轉生標記：「★」「★2」「★ 2」或星星與數字分開的文字；名稱是標記之後的第一段文字
    const star = /^[\u2605\u2606\u2B50]+\s*(\d{1,3})?\s*(.*)$/;
    // 名稱必須在轉生標記的同一個名稱元素內（標記所在元素的上一層，且不含 Base Lv.），不會跳到職業等其他欄位
    let node, afterStar = false, rebirth = null, scope = null;
    while ((node = walker.nextNode())) {
      let text = node.nodeValue.replace(/\s+/g, ' ').trim();
      if (!text || !visible(node.parentElement) || skipped(node.parentElement)) continue;
      if (/^Alt\s*\+/i.test(text)) continue;
      if (scope && !scope.contains(node)) return null;
      if (lv.test(text) || titles.has(text)) return null;
      if (afterStar && /^\d{1,3}$/.test(text)) { rebirth = parseInt(text, 10); afterStar = false; continue; }
      const m = scope ? null : star.exec(text);
      if (m) {
        if (m[1]) rebirth = parseInt(m[1], 10); else { afterStar = true; rebirth = 1; }
        text = m[2].trim();
        if (!text) {
          const host = node.parentElement, up = host && host.parentElement;
          scope = up && up !== best.box && !lv.test(up.textContent || '') ? up : host;
          continue;
        }
      }
      return { origin: location.origin, name: text.slice(0, 64), rebirth };
    }
    return null;
  } catch (e) {
    return null;
  }
})()
);
  const PLUS = (
// 手機版加強功能（Android v0.15.0／iOS 腳本 v0.9.0，兩個版本同一份；電腦版 v0.27.35～v0.27.75 的功能改成觸控、直接用遊戲 API）
//  1. 背包長按選單：本角（卸下裝備、回城賣／存倉／不處理、加入／移出丟棄清單）、→ 全角色（同帳號的角色，可以勾選）
//  2. 背包複選：選單的「☑ 複選」→ 點物品勾選 → 下方列一起設定
//  3. 配置檔「→ 全角色」：選好配置後按，勾選角色、確認兩次，存到每隻角色（同名覆寫）並套用
//  4. 隨地圖自動設定：掛機設定「道具設定」下方；掛機地圖會掉、但還沒設定過的道具照分類設定
//  5. 存取錢：回到城鎮馬上存／領、每 3 分鐘檢查一次；掛機因為錢不夠被遊戲停下、領到錢後重新開始掛機
//  6. （Android v0.16.0／iOS 腳本 v0.10.0，電腦版 v0.27.86～v0.27.91）掛機設定各區塊與「必撿稀有掉落」的「套用到全部角色」、配置「改名」「排序」
// 設定（存取錢、開關）由 App／腳本面板每次呼叫時帶入；隨地圖自動設定的分類存在這個網站的 localStorage（pqm.plus.mapItems，同一個帳號共用）。
// 依賴：window.__pqApi（game_api.js：只允許固定的讀取路徑與指令，同一頁兩次請求至少隔 0.7 秒）、window.__pqCharName（character_name.js，選用）。
// 只在 https://playpq.com 的最上層頁面；不讀 Cookie、不碰登入表單；道具與配置都用遊戲 API 改（帶設定版本號，不會蓋掉別處的修改）。
((cfg) => {
  'use strict';
  if (location.protocol !== 'https:' || location.hostname !== 'playpq.com' || location.port !== '' || window.top !== window) return false;
  const P = window.__pqPlus || (window.__pqPlus = {
    cfg: { itemMenu: true, profileAll: true, mapItems: true, bankAuto: false, bankKeep: 500000, bankBelow: 0 },
    jobs: {}, seq: 0, logs: [], me: { id: null, name: null },
  });
  if (cfg && typeof cfg === 'object') {
    for (const k of ['itemMenu', 'profileAll', 'mapItems', 'bankAuto']) if (typeof cfg[k] === 'boolean') P.cfg[k] = cfg[k];
    for (const k of ['bankKeep', 'bankBelow']) if (Number.isSafeInteger(cfg[k]) && cfg[k] >= 0 && cfg[k] <= 1e12) P.cfg[k] = cfg[k];
  }
  if (P.installed) { if (P.onCfg) P.onCfg(); return true; }
  P.installed = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const visible = (el) => !!el && el.isConnected && el.getClientRects().length > 0;
  const press = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  const night = () => document.documentElement.classList.contains('night');
  const fmt = (n) => Number(n).toLocaleString('en-US');
  const MARK = 'data-pq-plus';
  function el(tag, css, text) {
    const e = document.createElement(tag);
    e.setAttribute(MARK, '1');
    if (css) e.style.cssText = css;
    if (text != null) e.textContent = text;
    return e;
  }
  function log(text) {
    P.logs.push({ at: Date.now(), text: String(text).slice(0, 200) });
    if (P.logs.length > 30) P.logs.splice(0, P.logs.length - 30);
  }

  // ───────── 目前角色：網站自己送出的進入請求網址（只讀資源載入紀錄）；讀不到時用畫面上的名稱 ─────────
  const ENTER = /^https:\/\/playpq\.com\/api\/characters\/(\d{1,12})\?deferCatchup=1$/;
  const takeEntry = (e) => { const m = e && ENTER.exec(e.name); if (m) P.me.id = Number(m[1]); };
  try { for (const e of performance.getEntriesByType('resource')) takeEntry(e); } catch (e) { /* ignore */ }
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) takeEntry(e); }).observe({ type: 'resource', buffered: true }); } catch (e) { /* 舊瀏覽器：只用上面讀到的 */ }
  P.setMe = (id, name) => {
    if (Number.isSafeInteger(id) && id > 0) P.me.id = id;
    if (typeof name === 'string' && name.trim()) P.me.name = name.trim().slice(0, 64);
  };
  function whoArgs() {
    let name = P.me.name;
    try { const r = typeof window.__pqCharName === 'function' ? window.__pqCharName() : null; if (r && typeof r.name === 'string' && r.name) name = r.name; } catch (e) { /* ignore */ }
    if (!P.me.id && !name) throw new Error('讀不到目前的角色（請先進入角色）');
    return P.me.id ? { id: P.me.id, name: name || '' } : { name };
  }

  // ───────── 遊戲 API：開始一件工作再輪詢結果 ─────────
  async function api(task, args) {
    const fn = window.__pqApi;
    if (typeof fn !== 'function') throw new Error('遊戲 API 沒有載入');
    const b = fn('begin', Object.assign({ task }, args || {}));
    if (!b || !b.ok) throw Object.assign(new Error((b && b.error) || '頁面沒有回應'), { code: b && b.code });
    for (let t = 0; t < 90000; t += 150) {
      await sleep(150);
      const p = fn('poll', { job: b.job });
      if (!p) throw new Error('頁面沒有回應');
      if (!p.ok) throw Object.assign(new Error(p.error || '失敗'), { code: p.code });
      if (p.state === 'done') return p;
    }
    throw new Error('等不到遊戲伺服器回應');
  }
  const meApi = (task, args) => api(task, Object.assign(whoArgs(), args || {}));
  P.meApi = meApi;   // Android v0.17.0／iOS 腳本 v0.11.0：技能加點、寵物飼料補給（skill_plus.js）共用
  const charApi = (c, task, args) => api(task, Object.assign({ id: c.id, name: c.name }, args || {}));

  // ───────── 介面：提示、對話框（顏色跟著遊戲的日間／夜間） ─────────
  const theme = () => night()
    ? { bg: '#1f2533', fg: '#e5e7eb', dim: '#9ca3af', line: '#374151', btn: '#2b3446', accent: '#f59e0b', bad: '#f87171' }
    : { bg: '#fffbeb', fg: '#1f2a44', dim: '#6b7491', line: '#e5d9b6', btn: '#ffffff', accent: '#d97706', bad: '#c92a2a' };
  let toastBox = null, toastTimer = 0;
  function toast(text, bad, ms) {
    const c = theme();
    if (!toastBox || !toastBox.isConnected) {
      toastBox = el('div', 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(76px + env(safe-area-inset-bottom));z-index:2147483300;max-width:92vw;padding:8px 12px;border-radius:10px;font-size:13px;line-height:1.4;box-shadow:0 4px 18px rgba(0,0,0,.3);white-space:pre-wrap');
      document.body.append(toastBox);
    }
    toastBox.style.background = c.bg;
    toastBox.style.color = bad ? c.bad : c.fg;
    toastBox.style.border = '1px solid ' + c.accent;
    toastBox.textContent = text;
    clearTimeout(toastTimer);
    if (ms !== 0) toastTimer = setTimeout(() => { if (toastBox) { toastBox.remove(); toastBox = null; } }, ms || 4000);
  }
  function button(text, onClick, opts) {
    const c = theme();
    opts = opts || {};
    const b = el('button', `display:block;width:100%;min-height:40px;margin:4px 0;padding:8px 12px;border:1px solid ${c.line};border-radius:8px;background:${opts.primary ? c.accent : c.btn};color:${opts.primary ? '#fff' : opts.danger ? c.bad : c.fg};font:inherit;font-size:14px;text-align:left;cursor:pointer`, text);
    b.type = 'button';
    if (opts.disabled) { b.disabled = true; b.style.opacity = '.45'; }
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (!b.disabled) onClick(); });
    return b;
  }
  let openModal = null;
  function modal(title) {
    if (openModal) openModal.close();
    const c = theme();
    const overlay = el('div', 'position:fixed;inset:0;z-index:2147483500;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:12px');
    const panel = el('div', `width:min(420px,94vw);max-height:84vh;overflow:auto;-webkit-overflow-scrolling:touch;padding:12px 14px;border:1px solid ${c.accent};border-radius:12px;background:${c.bg};color:${c.fg};font-size:14px;box-shadow:0 8px 30px rgba(0,0,0,.45)`);
    panel.append(el('div', `font-weight:bold;font-size:15px;padding-bottom:6px;margin-bottom:6px;border-bottom:1px solid ${c.line}`, title));
    const body = el('div', '');
    panel.append(body);
    overlay.append(panel);
    const m = {
      body, panel,
      note: (text, bad) => { body.append(el('div', `font-size:12px;color:${bad ? c.bad : c.dim};margin:4px 0;white-space:pre-wrap`, text)); },
      section: (text) => { body.append(el('div', `font-size:12px;font-weight:bold;color:${c.dim};margin:10px 0 2px`, text)); },
      add: (node) => { body.append(node); return node; },
      close: () => { overlay.remove(); if (openModal === m) openModal = null; if (m.onClose) m.onClose(); },
    };
    overlay.addEventListener('click', (e) => { if (e.target === overlay) m.close(); });
    document.body.append(overlay);
    openModal = m;
    return m;
  }
  function ask(title, text, okText, danger) {
    return new Promise((resolve) => {
      const m = modal(title);
      let done = false;
      m.note(text);
      m.add(button(okText || '確定', () => { done = true; m.close(); resolve(true); }, { primary: !danger, danger }));
      m.add(button('取消', () => m.close()));
      m.onClose = () => { if (!done) resolve(false); };
    });
  }
  // 勾選同帳號的角色（預設全選）；回傳 [{id,name}] 或 null（取消）
  async function pickChars(title, note, okText) {
    toast('讀取帳號角色清單…', false, 0);
    let list;
    try { list = (await api('roster', { force: true })).characters || []; }
    catch (e) { toast('讀不到角色清單：' + e.message, true); return null; }
    if (toastBox) { toastBox.remove(); toastBox = null; }
    if (!list.length) { toast('帳號裡沒有角色', true); return null; }
    return new Promise((resolve) => {
      const m = modal(title);
      let done = false;
      if (note) m.note(note);
      const boxes = list.map((ch) => {
        const row = el('label', 'display:flex;align-items:center;gap:8px;min-height:36px;padding:2px 0');
        const cb = el('input'); cb.type = 'checkbox'; cb.checked = true; cb.style.cssText = 'width:20px;height:20px';
        const me = (P.me.id && ch.id === P.me.id) ? '（目前角色）' : '';
        row.append(cb, el('span', '', `${ch.name}${me}　Lv.${ch.baseLv ?? '?'} ${ch.job || ''}${ch.map ? '・' + ch.map : ''}`));
        m.add(row);
        return cb;
      });
      const allRow = el('div', 'display:flex;gap:8px');
      const all = button('全選', () => boxes.forEach((b) => { b.checked = true; }));
      const none = button('全部取消', () => boxes.forEach((b) => { b.checked = false; }));
      all.style.textAlign = none.style.textAlign = 'center';
      allRow.append(all, none);
      m.add(allRow);
      m.add(button(okText || '下一步', () => {
        const chosen = list.filter((_, i) => boxes[i].checked);
        if (!chosen.length) { toast('請至少勾選一隻角色', true); return; }
        done = true; m.close(); resolve(chosen);
      }, { primary: true }));
      m.add(button('取消', () => m.close()));
      m.onClose = () => { if (!done) resolve(null); };
    });
  }
  function report(title, lines, bad) {
    const m = modal(title);
    m.note(lines.join('\n'), bad);
    m.add(button('關閉', () => m.close(), { primary: true }));
  }

  // ───────── 1、2 背包長按選單／複選 ─────────
  function isInvTable(table) {
    if (!table || !table.tHead) return false;
    const th = [...table.tHead.querySelectorAll('th')].map((x) => x.textContent.trim());
    return th.includes('回城賣') && th.includes('存倉') && th.includes('數量');
  }
  // 背包（遊戲自己的結構，不靠圖示：傳統顯示、未鑑定、沒有圖片時都沒有圖示）
  //  ・新版介面「清單」：[role=listbox][aria-label=道具] > [role=option]
  //  ・新版介面「格子」：[role=group][aria-label=道具] > button
  //  ・傳統介面：表頭有回城賣／存倉／數量的表格的一列
  const ROW_SEL = '[role="listbox"][aria-label="道具"] > [role="option"], [role="group"][aria-label="道具"] > button, table tbody tr';
  function itemRow(t) {
    if (!(t instanceof Element) || t.closest('input,select,textarea,[' + MARK + ']')) return null;
    const row = t.closest(ROW_SEL);
    if (!row) return null;
    if (row.tagName === 'TR' && !isInvTable(row.closest('table'))) return null;
    if (!rowItem(row).label) return null;
    return row;
  }
  function rowItem(row) {
    const img = row.querySelector('img[src*="/item/"]');
    const m = img ? /\/item\/(\d{1,7})\.(?:png|webp|gif|bmp)/i.exec(img.getAttribute('src') || '') : null;
    let label = '';
    if (row.matches('[role="option"]')) {
      // 清單：名稱在可伸縮的那一欄，去掉 [E]、「賣」「存」小標記
      const n = row.querySelector('.flex-1') || row;
      const c = n.cloneNode(true);
      for (const x of c.querySelectorAll('b, span[title]')) x.remove();
      label = norm(c.textContent);
    } else if (row.tagName === 'BUTTON') {
      const sr = row.querySelector('.sr-only');
      label = norm(sr && sr.textContent) || norm((row.querySelector('[title]') || row).getAttribute('title')).replace(/\s*×\d+$/, '');
    } else {
      const b = [...row.querySelectorAll('button')].find((x) => norm(x.textContent));
      label = b ? norm(b.textContent) : '';
    }
    label = label.slice(0, 60);
    const display = label.replace(/^\+\d+\s*/, '');
    return { itemId: m ? Number(m[1]) : null, itemName: display.replace(/\s*\[\d+\]\s*$/, ''), display, label };
  }
  // 遊戲畫面不讓設定回城處理的：裝備中、受保護（上鎖、收藏…）
  function blocked(row) {
    if (row.querySelector('[title="裝備中"]')) return '裝備中';
    const g = [...row.querySelectorAll('span[aria-label][title]')].find((s) => (s.getAttribute('title') || '').includes('不能'));
    return g ? '受保護：' + g.getAttribute('aria-label') : null;
  }
  const ACT_TEXT = { sell: '回城賣', store: '存倉', none: '回城不處理', discard: '加入丟棄清單', undiscard: '移出丟棄清單', clear: '清除道具設定' };

  async function selfAct(row, action) {
    const it = rowItem(row);
    const why = ['sell', 'store', 'none'].includes(action) ? blocked(row) : null;
    if (why) { toast(`${it.label}：${why}，遊戲不讓設定回城處理`, true); return; }
    toast(`${it.label}：${ACT_TEXT[action]}…`, false, 0);
    try {
      const r = await meApi('itemSet', { itemId: it.itemId, itemName: it.itemName, display: it.display, action });
      toast(`${r.item || it.label}：${r.note || (r.changed ? '已設定' : '不用改')}`, false);
      log(`${r.item || it.label}：${r.note || ''}`);
    } catch (e) { toast(`${it.label}：${e.message}`, true, 8000); }
  }
  // 卸下裝備：點這一列，再按物品資訊裡遊戲自己的「卸下」
  function unequipBtn() {
    const b = [...document.querySelectorAll('button.xp-btn')].filter((x) => visible(x) && norm(x.textContent) === '卸下' && !x.classList.contains('small') && !x.hasAttribute('aria-label'));
    return b.length === 1 ? b[0] : null;
  }
  async function unequip(row) {
    if (row.getAttribute('aria-selected') !== 'true') press(row);
    for (let t = 0; t < 3000; t += 100) {
      const b = unequipBtn();
      if (b) { press(b); toast('已按「卸下」'); return; }
      await sleep(100);
    }
    toast('找不到物品資訊的「卸下」按鈕（遊戲畫面可能太窄，物品資訊沒有顯示）', true, 8000);
  }
  async function allAct(row, action) {
    const it = rowItem(row);
    const chars = await pickChars(`「${it.label}」${ACT_TEXT[action]} → 全角色`,
      '用遊戲 API 把這件加進每隻勾選角色的道具設定（背包沒有的也可以；只改這個道具，帶設定版本號不會蓋掉別的設定）。卡片或有洞的裝備不會加入丟棄清單；設了補給的不設回城賣。', '開始');
    if (!chars) return;
    const lines = [];
    let done = 0, skipped = 0, failed = 0;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      toast(`「${it.label}」${ACT_TEXT[action]} → 全角色：處理中 ${i + 1}/${chars.length}（${ch.name}）…`, false, 0);
      try {
        const r = await charApi(ch, 'itemSet', { itemId: it.itemId, itemName: it.itemName, display: it.display, action });
        if (r.changed) done++; else skipped++;
        lines.push(`${ch.name}：${r.note || (r.changed ? '已設定' : '不用改')}`);
      } catch (e) { failed++; lines.push(`${ch.name}：失敗（${e.message}）`); }
    }
    if (toastBox) { toastBox.remove(); toastBox = null; }
    const head = `完成 ${done} 隻、不用改 ${skipped} 隻` + (failed ? `、失敗 ${failed} 隻` : '');
    log(`「${it.label}」${ACT_TEXT[action]} → 全角色：${head}`);
    report(`「${it.label}」${ACT_TEXT[action]} → 全角色`, [head, ''].concat(lines), failed > 0);
  }

  function itemMenu(row) {
    const it = rowItem(row);
    const m = modal(it.label || '（讀不到名稱）');
    const why = blocked(row);
    if (why) m.note(why + '：回城處理不能設定');
    m.section('本角（目前角色）');
    if (row.querySelector('[title="裝備中"]')) m.add(button('📤 卸下裝備', () => { m.close(); unequip(row); }));
    m.add(button('💰 設為「回城賣」', () => { m.close(); selfAct(row, 'sell'); }, { disabled: !!why }));
    m.add(button('📦 設為「存倉」', () => { m.close(); selfAct(row, 'store'); }, { disabled: !!why }));
    m.add(button('⭕ 設為「回城不處理」', () => { m.close(); selfAct(row, 'none'); }, { disabled: !!why }));
    m.add(button('🗑️ 加入「丟棄清單」', () => { m.close(); selfAct(row, 'discard'); }, { danger: true }));
    m.add(button('↩ 移出丟棄清單', () => { m.close(); selfAct(row, 'undiscard'); }));
    m.add(button('☑ 複選（點選多個物品一起設定）', () => { m.close(); startPick(row); }));
    m.section('→ 全角色（這個帳號，可以勾選）');
    m.add(button('🗑️ 加入「丟棄清單」→ 全角色', () => { m.close(); allAct(row, 'discard'); }, { danger: true }));
    m.add(button('💰 加入「回城賣出」→ 全角色', () => { m.close(); allAct(row, 'sell'); }));
    m.add(button('📦 加入「自動存倉」→ 全角色', () => { m.close(); allAct(row, 'store'); }));
    m.add(button('🧹 從全角色清除此道具設定', () => { m.close(); allAct(row, 'clear'); }));
    m.note('改的是掛機設定的道具設定（和遊戲物品資訊的按鈕相同）。遊戲畫面如果還開著掛機設定，請重新打開再看。');
    m.add(button('關閉', () => m.close()));
  }

  // 複選：點物品加選／取消；下方列一起設定（只動目前角色）
  const PICK = 'data-pq-plus-pick';
  let picking = false, pickBar = null, pickInfo = null, pickBusy = false;
  const picked = () => [...document.querySelectorAll('[' + PICK + ']')].filter((r) => r.isConnected);
  function mark(row, on) {
    if (on) { row.setAttribute(PICK, '1'); row.style.outline = '2px solid #f59e0b'; row.style.outlineOffset = '-2px'; row.style.background = 'rgba(245,158,11,0.18)'; }
    else { row.removeAttribute(PICK); row.style.outline = ''; row.style.background = ''; }
  }
  function startPick(first) {
    picking = true;
    swallowUntil = 0;
    if (first) mark(first, true);
    showPickBar();
  }
  function endPick() {
    picking = false;
    for (const r of document.querySelectorAll('[' + PICK + ']')) mark(r, false);
    if (pickBar) { pickBar.remove(); pickBar = null; }
  }
  function showPickBar() {
    const c = theme();
    if (!pickBar || !pickBar.isConnected) {
      pickBar = el('div', 'position:fixed;left:8px;right:8px;bottom:calc(8px + env(safe-area-inset-bottom));z-index:2147483400;padding:8px;border-radius:12px;font-size:13px;box-shadow:0 4px 18px rgba(0,0,0,.35)');
      pickInfo = el('div', 'font-weight:bold;margin-bottom:4px');
      const grid = el('div', 'display:grid;grid-template-columns:repeat(3,1fr);gap:4px');
      const mk = (text, fn, danger) => { const b = button(text, fn, { danger }); b.style.textAlign = 'center'; b.style.margin = '0'; b.style.fontSize = '13px'; b.style.padding = '6px 4px'; grid.append(b); };
      mk('💰 回城賣', () => applyPick('sell'));
      mk('📦 存倉', () => applyPick('store'));
      mk('⭕ 不處理', () => applyPick('none'));
      mk('🗑️ 丟棄清單', () => applyPick('discard'), true);
      mk('↩ 移出丟棄', () => applyPick('undiscard'));
      mk('✖ 結束複選', () => { if (!pickBusy) endPick(); });
      pickBar.append(pickInfo, grid);
      document.body.append(pickBar);
    }
    pickBar.style.background = c.bg;
    pickBar.style.color = c.fg;
    pickBar.style.border = '1px solid ' + c.accent;
    if (!pickBusy) pickInfo.textContent = `複選中：已選 ${picked().length} 項（點物品加選／取消）`;
  }
  async function applyPick(action) {
    if (pickBusy) return;
    const rows = picked();
    if (!rows.length) { toast('還沒有選物品', true); return; }
    pickBusy = true;
    let changed = 0, same = 0;
    const skipped = [];
    try {
      for (let i = 0; i < rows.length; i++) {
        const it = rowItem(rows[i]);
        pickInfo.textContent = `處理中 ${i + 1}/${rows.length}：${it.label}`;
        const why = ['sell', 'store', 'none'].includes(action) ? blocked(rows[i]) : null;
        if (why) { skipped.push(`${it.label}（${why}）`); continue; }
        try {
          const r = await meApi('itemSet', { itemId: it.itemId, itemName: it.itemName, display: it.display, action });
          if (r.changed) changed++; else same++;
        } catch (e) { skipped.push(`${it.label}（${e.message}）`); }
      }
    } finally { pickBusy = false; }
    const text = `${ACT_TEXT[action]}：改了 ${changed} 項、原本就是 ${same} 項` + (skipped.length ? `；略過 ${skipped.length} 項：${skipped.slice(0, 6).join('、')}${skipped.length > 6 ? '…' : ''}` : '');
    log(text);
    endPick();
    toast(text, skipped.length > 0, skipped.length ? 10000 : 4000);
  }

  // 長按偵測（Android 長按會送 contextmenu，iPhone 不一定，所以自己算時間）
  const LONG_MS = 550;
  let lp = null, swallowUntil = 0;
  const cancelLp = () => { if (lp) { clearTimeout(lp.timer); lp = null; } };
  document.addEventListener('touchstart', (e) => {
    if (!P.cfg.itemMenu || picking || e.touches.length !== 1) { cancelLp(); return; }
    const row = itemRow(e.target);
    if (!row) return;
    const t = e.touches[0];
    cancelLp();
    lp = { x: t.clientX, y: t.clientY, timer: setTimeout(() => { lp = null; swallowUntil = Date.now() + 800; itemMenu(row); }, LONG_MS) };
  }, { capture: true, passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!lp) return;
    const t = e.touches[0];
    if (!t || Math.abs(t.clientX - lp.x) > 10 || Math.abs(t.clientY - lp.y) > 10) cancelLp();
  }, { capture: true, passive: true });
  for (const ev of ['touchend', 'touchcancel']) document.addEventListener(ev, cancelLp, { capture: true, passive: true });
  document.addEventListener('contextmenu', (e) => {
    if (!P.cfg.itemMenu) return;
    const row = itemRow(e.target);
    if (!row) return;
    e.preventDefault();
    e.stopPropagation();
    if (Date.now() < swallowUntil || picking) return;   // 已經用長按打開了
    swallowUntil = Date.now() + 800;
    cancelLp();
    itemMenu(row);
  }, true);
  document.addEventListener('click', (e) => {
    if (Date.now() < swallowUntil && itemRow(e.target)) { swallowUntil = 0; e.preventDefault(); e.stopPropagation(); return; }   // 長按放開時的那一次點擊不要當成點選
    if (!picking || pickBusy) return;
    const row = itemRow(e.target);
    if (!row) return;
    e.preventDefault();
    e.stopPropagation();
    mark(row, !row.hasAttribute(PICK));
    showPickBar();
  }, true);
  (() => {
    const st = el('style');
    // 背包物品長按不要選取文字、不要跳出系統選單（設定關閉時就不加）
    st.id = 'pq-plus-touch';
    st.textContent = '[role="listbox"][aria-label="道具"]>[role="option"],[role="group"][aria-label="道具"]>button,[role="listbox"][aria-label="道具"] *,[role="group"][aria-label="道具"] *{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}';
    st.disabled = !P.cfg.itemMenu;
    P.touchStyle = st;
    (document.head || document.documentElement).appendChild(st);
  })();

  // ───────── 3 配置檔「→ 全角色」 ─────────
  const PBTN = 'data-pq-plus-profile';
  async function profileAll(select) {
    const profile = norm(select.value).slice(0, 20);
    if (!profile) { toast('請先在「選擇配置」選一個配置', true); return; }
    const chars = await pickChars(`配置「${profile}」→ 全角色（第 1 次確認）`,
      '勾選要套用的角色：把目前角色的這個配置存到每隻勾選的角色（同名會覆寫）並套用。轉生後重新設定很方便。', '下一步');
    if (!chars) return;
    if (!await ask('配置 → 全角色（第 2 次確認）', `確定要把配置「${profile}」存到這 ${chars.length} 隻角色並套用嗎？\n${chars.map((c) => c.name).join('、')}\n\n套用後這些角色的掛機設定會變成這個配置的內容。`, '套用', true)) return;
    toast(`讀取配置「${profile}」…`, false, 0);
    let config;
    try { config = (await meApi('profileGet', { profile })).config; }
    catch (e) { toast(`讀不到配置「${profile}」：${e.message}`, true, 8000); return; }
    const lines = [];
    let done = 0, failed = 0;
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      toast(`配置「${profile}」→ 全角色：處理中 ${i + 1}/${chars.length}（${ch.name}）…`, false, 0);
      try {
        const r = await charApi(ch, 'profilePush', { profile, config });
        done++;
        lines.push(`${ch.name}：已${r.replaced ? '覆寫' : '存入'}並套用`);
      } catch (e) { failed++; lines.push(`${ch.name}：失敗（${e.message}）`); }
    }
    if (toastBox) { toastBox.remove(); toastBox = null; }
    const head = `完成 ${done} 隻` + (failed ? `、失敗 ${failed} 隻` : '');
    log(`配置「${profile}」→ 全角色：${head}`);
    report(`配置「${profile}」→ 全角色`, [head, ''].concat(lines), failed > 0);
  }
  function scanProfile() {
    for (const s of document.querySelectorAll('select[aria-label="選擇配置"]')) {
      const row = s.parentElement;
      const old = row && row.querySelector('[' + PBTN + ']');
      if (!P.cfg.profileAll) { if (old) old.remove(); continue; }
      if (!row || old) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'xp-btn';
      b.setAttribute(PBTN, '1');
      b.setAttribute(MARK, '1');
      b.textContent = '→ 全角色';
      b.title = '把選好的配置存到同帳號勾選的角色（同名覆寫）並套用；會確認兩次';
      b.addEventListener('click', (e) => { e.preventDefault(); profileAll(s); });
      row.appendChild(b);
    }
  }

  // ───────── 6 掛機設定各區塊「套用到全部角色」、配置改名／排序（電腦版 v0.27.86～v0.27.91） ─────────
  // 用的是已經按「套用設定」存好的設定：頁面上還有沒按「套用設定」的修改時先提醒，不送出
  const dirty = () => {
    const bar = document.querySelector('[aria-label="套用設定（底部）"]');
    return !!bar && visible(bar) && (bar.textContent || '').includes('有尚未套用的修改');
  };
  const SECTION_TITLES = [
    ['逃生（瞬移與回城）', 'escape'], ['怪物控制（每隻怪物的打法）', 'monsters'],
    ['回城與負重', 'weight'], ['道具設定（使用、補給、回城賣、存倉）', 'items'], ['掛機地圖', 'map'],
  ];
  const SBTN = 'data-pq-plus-section';
  let sectionBusy = false;
  async function sectionAll(section, recovery) {
    if (sectionBusy) { toast('上一個「套用到全部角色」還在處理中', true); return; }
    if (dirty()) { toast('頁面上還有沒按「套用設定」的修改：請先按下方「套用設定」，再按「套用到全部角色」', true, 6000); return; }
    sectionBusy = true;
    try {
      toast('讀取目前角色的設定…', false, 0);
      let got;
      try { got = await meApi('sectionGet', { section, recovery: !!recovery }); }
      catch (e) { toast('讀不到目前角色的設定：' + e.message, true, 8000); return; }
      const title = got.title || section;
      const picked = await pickChars(`「${title}」套用到全部角色`,
        `勾選要套用的角色：只把「${title}」這一塊改成和目前角色一樣（用的是已按「套用設定」存好的內容），其他掛機設定不變。`, '下一步');
      if (!picked) return;
      const chars = picked.filter((c) => !(P.me.id && c.id === P.me.id));
      if (!chars.length) { toast('沒有勾選其他角色', true); return; }
      if (!await ask('套用到全部角色（確認）', `確定要把「${title}」套用到這 ${chars.length} 隻角色嗎？\n${chars.map((c) => c.name).join('、')}`, '套用', true)) return;
      const lines = [];
      let done = 0, same = 0, failed = 0;
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        toast(`「${title}」套用到全部角色：處理中 ${i + 1}/${chars.length}（${ch.name}）…`, false, 0);
        try {
          const r = await charApi(ch, 'sectionPush', { section, values: got.values, recovery: !!recovery });
          if (r.changed) { done++; lines.push(`${ch.name}：已套用`); } else { same++; lines.push(`${ch.name}：${r.note || '設定原本就一樣'}`); }
        } catch (e) { failed++; lines.push(`${ch.name}：失敗（${e.message}）`); }
      }
      if (toastBox) { toastBox.remove(); toastBox = null; }
      const head = `已套用 ${done} 隻` + (same ? `、原本就一樣 ${same} 隻` : '') + (failed ? `、失敗 ${failed} 隻` : '');
      log(`「${title}」套用到全部角色：${head}`);
      report(`「${title}」套用到全部角色`, [head, ''].concat(lines), failed > 0);
    } finally { sectionBusy = false; }
  }
  function sectionButton(id, onClick, css) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'xp-btn small';
    b.setAttribute(SBTN, id);
    b.setAttribute(MARK, '1');
    b.textContent = '套用到全部角色';
    b.style.cssText = css;
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); onClick(); });
    return b;
  }
  const RARE_RE = /^必撿稀有掉落（\d+ 項）$/;
  function scanSections() {
    const on = P.cfg.profileAll;
    for (const lg of document.querySelectorAll('fieldset.xp-group > legend.legend')) {
      const old = lg.querySelector('[' + SBTN + ']');
      if (!on) { if (old) old.remove(); continue; }
      if (old) continue;
      const title = norm(lg.textContent).replace(/^[▼▶]\s*/, '');
      const hit = SECTION_TITLES.find((x) => x[0] === title);
      if (!hit || !lg.parentElement || lg.parentElement.tagName !== 'FIELDSET') continue;
      const box = lg.parentElement;
      if (getComputedStyle(lg).position === 'static') lg.style.position = 'relative';
      lg.appendChild(sectionButton(hit[1], () => {
        let recovery = false;
        if (hit[1] === 'items') { const chk = box.querySelector('[aria-label="道具設定的複製與匯出匯入"] input[type="checkbox"]'); recovery = !!(chk && chk.checked); }
        sectionAll(hit[1], recovery);
      }, 'position:absolute;right:6px;top:50%;transform:translateY(-50%);z-index:2;font-size:11px;font-weight:400;padding:0 6px;line-height:18px'));
    }
    for (const bd of document.querySelectorAll('div > b')) {
      if (!RARE_RE.test(norm(bd.textContent))) continue;
      const row = bd.parentElement;
      const old = row.querySelector('[' + SBTN + ']');
      if (!on) { if (old) old.remove(); continue; }
      if (!old) row.appendChild(sectionButton('rare', () => sectionAll('rare', false), 'margin-left:auto;font-size:11px;font-weight:400;padding:0 6px;line-height:18px'));
    }
  }

  // 配置「改名」「排序」：遊戲沒有改名／排序，用遊戲 API 的另存與刪除幫你做（設定內容不變）
  const RSBTN = 'data-pq-plus-profile-rs';
  const profileNames = (select) => [...select.options].map((o) => o.value).filter((v) => v);
  async function profileRename(select) {
    const from = norm(select.value);
    if (!from) { toast('請先在「選擇配置」選一個配置', true); return; }
    const m = modal(`配置「${from}」改名`);
    const c = theme();
    const input = el('input', `width:100%;box-sizing:border-box;min-height:40px;padding:6px 8px;border:1px solid ${c.line};border-radius:8px;background:${c.btn};color:${c.fg};font:inherit;font-size:15px`);
    input.maxLength = 20;
    input.value = from;
    m.add(input);
    m.note('設定內容與位置不變（程式會另存成新名稱、再刪掉舊的）。');
    const go = async () => {
      const to = norm(input.value);
      if (!to) { toast('請輸入新的名稱', true); return; }
      if (to === from) { m.close(); return; }
      if (profileNames(select).includes(to)) { toast(`已經有「${to}」，請換一個名稱`, true); return; }
      m.close();
      toast(`配置「${from}」改名中…`, false, 0);
      try { const r = await meApi('profileRename', { from, to }); toast(r.note || '完成', false, 6000); }
      catch (e) { toast('改名失敗：' + e.message, true, 8000); }
    };
    m.add(button('改名', go, { primary: true }));
    m.add(button('取消', () => m.close()));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    setTimeout(() => { input.focus(); input.select(); }, 50);
  }
  function profileSort(select) {
    let list = profileNames(select);
    if (list.length < 2) { toast('配置少於 2 個，不用排序', true); return; }
    const before = list.join('\n');
    const m = modal('配置排序');
    const c = theme();
    const box = el('div', '');
    m.add(box);
    const draw = () => {
      while (box.firstChild) box.firstChild.remove();
      list.forEach((n, i) => {
        const row = el('div', `display:flex;align-items:center;gap:6px;min-height:40px;border-bottom:1px solid ${c.line}`);
        row.append(el('span', 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', `${i + 1}. ${n}`));
        const mk = (t, dis, fn) => { const b = button(t, fn, { disabled: dis }); b.style.cssText += ';width:44px;text-align:center;margin:2px 0'; return b; };
        row.append(mk('▲', i === 0, () => { [list[i - 1], list[i]] = [list[i], list[i - 1]]; draw(); }));
        row.append(mk('▼', i === list.length - 1, () => { [list[i + 1], list[i]] = [list[i], list[i + 1]]; draw(); }));
        box.append(row);
      });
    };
    draw();
    m.note('按「儲存排序」後，程式會照新順序把配置重新存一次（設定內容不變，每個約 2 秒）。');
    m.add(button('依名稱排序', () => { list = [...list].sort((a, b) => a.localeCompare(b, 'zh-Hant')); draw(); }));
    m.add(button('儲存排序', async () => {
      if (list.join('\n') === before) { m.close(); return; }
      m.close();
      toast('配置排序中…（每個配置約 2 秒）', false, 0);
      try { const r = await meApi('profileOrder', { order: list }); toast(r.note || '完成', false, 8000); }
      catch (e) { toast('排序失敗：' + e.message, true, 8000); }
    }, { primary: true }));
    m.add(button('取消', () => m.close()));
  }
  function scanProfileRs() {
    for (const s of document.querySelectorAll('select[aria-label="選擇配置"]')) {
      const row = s.parentElement;
      if (!row) continue;
      const old = [...row.querySelectorAll('[' + RSBTN + ']')];
      if (!P.cfg.profileAll) { old.forEach((b) => b.remove()); continue; }
      if (old.length) continue;
      for (const [id, text, fn] of [['rename', '改名', profileRename], ['sort', '排序', profileSort]]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'xp-btn';
        b.setAttribute(RSBTN, id);
        b.setAttribute(MARK, '1');
        b.textContent = text;
        b.addEventListener('click', (e) => { e.preventDefault(); fn(s); });
        row.appendChild(b);
      }
    }
  }

  // ───────── 4 隨地圖自動設定 ─────────
  const MI_KEY = 'pqm.plus.mapItems';
  const CATS = [['consumable', '消耗品'], ['equipment', '裝備'], ['card', '卡片'], ['junk', '雜物'], ['other', '其他']];
  const ACTS = [['keep', '保留原設定'], ['pickStore', '優先撿取＋存倉'], ['store', '全部存倉'], ['sell', '回城賣'], ['pickSell', '優先撿取＋回城賣'], ['valuable', '僅貴重物優先撿取＋存倉']];
  function miLoad() {
    try { const v = JSON.parse(localStorage.getItem(MI_KEY) || 'null'); if (v && typeof v === 'object') return { auto: !!v.auto, valueMin: Number.isSafeInteger(v.valueMin) ? v.valueMin : 1000, rules: v.rules && typeof v.rules === 'object' ? v.rules : {} }; }
    catch (e) { /* ignore */ }
    return { auto: false, valueMin: 1000, rules: {} };
  }
  let mi = miLoad();
  const miSave = () => { try { localStorage.setItem(MI_KEY, JSON.stringify(mi)); } catch (e) { /* 私密瀏覽：只在這次有效 */ } };
  let miBusy = false;
  async function miApply(auto) {
    if (miBusy) return;
    if (CATS.every(([k]) => !mi.rules[k] || mi.rules[k] === 'keep')) { if (!auto) toast('每個分類都是「保留原設定」，沒有要設定的', true); return; }
    miBusy = true;
    if (!auto) toast('隨地圖自動設定：設定本圖掉落物…', false, 0);
    try {
      const r = await meApi('mapItems', { rules: mi.rules, valueMin: mi.valueMin });
      const text = '📦 隨地圖自動設定：' + (r.note || (r.changed ? '已設定' : '不用改'));
      log(text);
      if (!auto || r.changed) toast(text, false, 6000);
    } catch (e) { log('📦 隨地圖自動設定失敗：' + e.message); toast('📦 隨地圖自動設定失敗：' + e.message, true, 8000); }
    finally { miBusy = false; }
  }
  const MIBOX = 'data-pq-plus-map-items';
  function miBuild() {
    const box = document.createElement('div');
    box.setAttribute(MIBOX, '1');
    box.setAttribute(MARK, '1');
    box.className = 'mt-1 grid gap-1 text-[12px]';
    box.style.cssText = 'border:1px solid var(--border,#aac);border-left:4px solid #1f4fa3;padding:6px 8px';
    const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    const head = mk('label', 'flex items-center gap-1 font-bold');
    const auto = mk('input'); auto.type = 'checkbox'; auto.checked = mi.auto;
    auto.addEventListener('change', () => { mi.auto = auto.checked; miSave(); });
    head.append(auto, '隨地圖自動設定（換掛機地圖時自動做）');
    box.append(head);
    for (const [k, label] of CATS) {
      const row = mk('div', 'flex items-center gap-2');
      const lb = mk('span', '', label); lb.style.minWidth = '4em';
      const sel = mk('select', 'xp-input flex-1');
      sel.setAttribute('aria-label', '隨地圖自動設定：' + label);
      for (const [v, t] of ACTS) { const o = mk('option', '', t); o.value = v; sel.append(o); }
      sel.value = mi.rules[k] || 'keep';
      sel.addEventListener('change', () => { mi.rules = Object.assign({}, mi.rules, { [k]: sel.value }); miSave(); });
      row.append(lb, sel);
      box.append(row);
    }
    const vrow = mk('div', 'flex flex-wrap items-center gap-2');
    const vin = mk('input', 'xp-input w-28'); vin.type = 'number'; vin.min = '0'; vin.step = '100'; vin.value = String(mi.valueMin);
    vin.addEventListener('change', () => { const n = Math.max(0, Math.min(1e9, Math.floor(Number(vin.value) || 0))); vin.value = String(n); mi.valueMin = n; miSave(); });
    const btn = mk('button', 'xp-btn small', '立即套用本圖');
    btn.type = 'button';
    btn.addEventListener('click', (e) => { e.preventDefault(); miApply(false); });
    vrow.append('貴重物＝卡片，或賣價至少', vin, 'Zeny', btn);
    box.append(vrow);
    box.append(mk('div', 'text-[11px] text-[var(--text-dim)]', '只設定本圖掉落中還沒設定的道具（已在自動使用、補給、回城賣、存倉、優先撿、丟棄清單的不動）。雜物＝遊戲分類的「材料」。同一個帳號的角色共用這組分類。'));
    return box;
  }
  function scanMapItems() {
    const group = document.querySelector('[role="group"][aria-label="道具設定的複製與匯出匯入"]');
    const old = document.querySelector('[' + MIBOX + ']');
    if (!P.cfg.mapItems || !group || !group.parentElement) { if (old && !P.cfg.mapItems) old.remove(); return; }
    if (group.nextElementSibling && group.nextElementSibling.hasAttribute(MIBOX)) return;
    if (old) old.remove();
    group.after(miBuild());
  }

  // ───────── 5 存取錢（電腦版 ZenyBank.BalanceAsync 同一套規則） ─────────
  let bankBusy = false, lastBankAt = 0;
  async function balance() {
    const keep0 = P.cfg.bankKeep, below = P.cfg.bankBelow;
    const b = await meApi('brief', { live: true, force: false });
    const zeny = Number.isSafeInteger(b.zeny) ? b.zeny : null;
    if (zeny == null) return { done: false, skipped: false, message: '讀不到身上的 Zeny' };
    const keep = Math.max(Math.max(0, keep0), below > 0 ? below : 0);   // 「低於多少就領」比保留高時以較高的為準
    const withdraw = below > 0 && zeny < below;
    if (zeny <= keep && !withdraw) return { done: false, skipped: true, message: below > 0 ? `身上 ${fmt(zeny)}，在 ${fmt(Math.min(below, keep))}～${fmt(keep)} 之間，不用存也不用領` : `身上 ${fmt(zeny)}，沒有超過保留的 ${fmt(keep)}` };
    if (b.town !== true) return { done: false, skipped: true, message: `在【${b.map || '?'}】，不是城鎮，沒有存` };
    if (b.dead) return { done: false, skipped: true, message: '角色死亡中，沒有存' };
    const fee = Number.isSafeInteger(b.fee) ? b.fee : 0;
    if (withdraw) {
      const store = Number.isSafeInteger(b.storageZeny) ? b.storageZeny : 0;
      const take = Math.min(Math.max(0, store), Math.max(0, keep - zeny + fee));
      if (take <= fee) return { done: false, skipped: true, message: store <= fee ? '倉庫裡沒有錢可以領' : '不用領' };
      const wd = await meApi('command', { command: { type: 'storageZeny', action: 'withdraw', amount: take } });
      const now = Number.isSafeInteger(wd.zeny) ? wd.zeny : null;
      let msg = now != null && now > zeny ? `已從倉庫領 ${fmt(take)}（倉庫費 ${fmt(fee)}），身上 ${fmt(now)}` : `已送出從倉庫領 ${fmt(take)}（還沒確認到身上變多）`;
      if (b.moneyStop && now != null && now > zeny) {
        try { await meApi('command', { command: { type: 'start' } }); msg += '；掛機因為錢不夠被遊戲停下了，已重新開始掛機'; }
        catch (e) { msg += '；重新開始掛機失敗：' + e.message; }
      }
      return { done: true, skipped: false, message: msg };
    }
    const amount = Math.max(0, zeny - keep - fee);
    if (amount <= 0) return { done: false, skipped: true, message: `身上 ${fmt(zeny)}，扣掉保留與倉庫費後不用存` };
    const dep = await meApi('command', { command: { type: 'storageZeny', action: 'deposit', amount } });
    const left = Number.isSafeInteger(dep.zeny) ? dep.zeny : null;
    return { done: true, skipped: false, message: left != null && left < zeny ? `已存入 ${fmt(amount)}（倉庫費 ${fmt(fee)}），身上剩 ${fmt(left)}` : `已送出存入 ${fmt(amount)}（還沒確認到身上變少）` };
  }
  async function bankOnce(why) {
    if (bankBusy) return { done: false, skipped: true, message: '正在存取錢' };
    bankBusy = true;
    lastBankAt = Date.now();
    try {
      const r = await balance();
      if (r.done || !r.skipped) { log('💰 ' + r.message); if (why) toast('💰 ' + r.message, !r.done && !r.skipped, 6000); }
      return r;
    } catch (e) {
      const r = { done: false, skipped: e && e.code === 'NO_NAME', message: e.message };
      log('💰 存取錢失敗：' + e.message);
      return r;
    } finally { bankBusy = false; }
  }

  // 狀態列的地圖名稱（電腦版 TownArrival 同一個位置）；每 3 秒讀一次，換地圖時：回到城鎮就存取錢、隨地圖自動設定
  const MAP_SEL = 'footer.xp-statusbar .xp-statusbar-scroll > span.flex-1';
  let lastMap = null, lastArrival = 0, lastMiAt = 0;
  function readMap() {
    const s = document.querySelector(MAP_SEL);
    const t = s ? norm(s.textContent) : '';
    return t && t.length <= 40 ? t : null;
  }
  async function watch() {
    try {
      const now = Date.now();
      if (P.cfg.bankAuto || (P.cfg.mapItems && mi.auto)) {
        const map = readMap();
        if (map && lastMap && map !== lastMap) {
          if (P.cfg.bankAuto && now - lastArrival > 20000) { lastArrival = now; bankOnce('arrival'); }   // 不是城鎮的話 balance 自己會略過
          if (P.cfg.mapItems && mi.auto && now - lastMiAt > 30000) { lastMiAt = now; setTimeout(() => miApply(true), 4000); }
        }
        if (map) lastMap = map;
      } else lastMap = null;
      if (P.cfg.bankAuto && now - lastBankAt > 3 * 60_000) bankOnce('timer');
    } catch (e) { /* 下次再試 */ }
    setTimeout(watch, 3000);
  }
  setTimeout(watch, 5000);

  // ───────── App 呼叫：開始一件工作、輪詢結果 ─────────
  P.begin = (task, args) => {
    const id = 'p' + (++P.seq);
    P.jobs[id] = { state: 'pending' };
    const run = task === 'bank' ? () => bankOnce(null)
      : task === 'idle' ? async () => {
        const start = args && args.op === 'start';
        const b = await meApi('brief', { live: true, force: false });
        if (start ? b.running : !b.running) return { done: false, skipped: true, message: start ? '原本就在掛機' : '原本就沒有掛機' };
        await meApi('command', { command: { type: start ? 'start' : 'stop' } });
        return { done: true, skipped: false, message: start ? '已開始掛機' : '已停止掛機（打完目前的戰鬥就停）' };
      }
      : null;
    if (!run) { delete P.jobs[id]; return { ok: false, error: '未知的工作' }; }
    run().then((r) => { P.jobs[id] = { state: 'done', r }; }, (e) => { P.jobs[id] = { state: 'done', r: { done: false, skipped: false, message: e && e.message ? String(e.message).slice(0, 160) : '失敗' } }; });
    return { ok: true, job: id };
  };
  P.poll = (id) => {
    const j = P.jobs[id];
    if (!j) return { ok: false, error: '找不到這件工作' };
    if (j.state !== 'done') return { ok: true, state: 'pending' };
    delete P.jobs[id];
    return Object.assign({ ok: true, state: 'done' }, j.r);
  };
  P.drain = () => { const out = P.logs.slice(); P.logs.length = 0; return out; };

  // 畫面變化時補上按鈕／區塊（停 0.3 秒才檢查一次）
  function scan() { scanProfile(); scanProfileRs(); scanSections(); scanMapItems(); if (P.touchStyle) P.touchStyle.disabled = !P.cfg.itemMenu; if (picking) showPickBar(); }
  P.onCfg = scan;
  let pending = 0;
  new MutationObserver(() => { if (pending) return; pending = setTimeout(() => { pending = 0; scan(); }, 300); }).observe(document.documentElement, { childList: true, subtree: true });
  scan();
  return true;
})
);
  const plusCfg = () => ({
    itemMenu: !!store.get('itemMenu', true), profileAll: !!store.get('profileAll', true), mapItems: !!store.get('mapItemsUi', true),
    bankAuto: !!store.get('bankAuto', false),
    bankKeep: Math.max(0, Math.floor(Number(store.get('bankKeep', 500000)) || 0)), bankBelow: Math.max(0, Math.floor(Number(store.get('bankBelow', 0)) || 0)),
  });
  const pushPlus = () => { try { PLUS(plusCfg()); } catch (e) { /* 出錯不影響本腳本 */ } };
  // document-start 時可能還沒有 body：等畫面出來再裝
  if (document.body) pushPlus(); else document.addEventListener('DOMContentLoaded', pushPlus, { once: true });
  // v0.11.0 技能三欄加點（＋／滿 自動補前置、二轉試算）、寵物飼料補給（和 Android 共用 skill_plus.js）
  const SKILLP = (
// 技能加點與寵物飼料補給（Android v0.17.0／iOS 腳本 v0.11.0；使用者要求，程式全部自己寫）
//  1. 技能頁「三欄模式」：初學／一轉／二轉三欄一次看完；每個技能固定「Lv、−、＋、滿」四格
//     ＋／滿 會自動把前置技能補到需要的等級；點技能名稱（電腦滑鼠移上去）亮出前置（藍）與後續（橘），並顯示說明
//     排好後按「確定學習」才會送出（和遊戲的「確定」送的相同：learnSkills），規則照遊戲的學習條件（前置、Job 等級、任務技能、一轉點數）
//  2. 一轉時可以「二轉試算」：選要轉的二轉職業，先排二轉技能，算出要在一轉 Job 幾等轉職才不會少技能點（只試算，不送出）
//  3. 掛機設定「寵物」區塊：攜帶中的寵物、背包裡的寵物蛋吃的飼料，一鍵設定補給（回城購買或倉庫補給）
// 依賴：window.__pqPlus.meApi（mobile_plus.js）→ window.__pqApi（game_api.js 的 skillPack／skillChar／petInfo／petSupply、learnSkills 指令）。
// 只在 https://playpq.com；不讀 Cookie、不碰登入；只會送出 learnSkills（按「確定學習」）與掛機設定的補給（帶設定版本號）。
((cfg) => {
  'use strict';
  if (location.protocol !== 'https:' || location.hostname !== 'playpq.com' || location.port !== '' || window.top !== window) return false;
  const K = window.__pqSkillPlus || (window.__pqSkillPlus = { cfg: { skill: true, pet: true } });
  if (cfg && typeof cfg === 'object') for (const k of ['skill', 'pet']) if (typeof cfg[k] === 'boolean') K.cfg[k] = cfg[k];
  if (K.installed) { if (K.rescan) K.rescan(); return true; }
  K.installed = true;

  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const MARK = 'data-pq-skp';
  const LS = 'pqm.skill3';
  const api = async (task, args) => {
    const P = window.__pqPlus;
    if (!P || typeof P.meApi !== 'function') throw new Error('頁面功能還沒載入（請重新整理）');
    return P.meApi(task, args);
  };
  function el(tag, css, text) {
    const e = document.createElement(tag);
    e.setAttribute(MARK, '1');
    if (css) e.style.cssText = css;
    if (text != null) e.textContent = text;
    return e;
  }
  function btn(text, onClick, cls) {
    const b = el('button', '', text);
    b.type = 'button';
    b.className = 'xp-btn small' + (cls ? ' ' + cls : '');
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (!b.disabled) onClick(); });
    return b;
  }
  const dirty = () => {
    const bar = document.querySelector('[aria-label="套用設定（底部）"]');
    return !!bar && bar.getClientRects().length > 0 && (bar.textContent || '').includes('有尚未套用的修改');
  };
  const style = el('style');
  style.textContent = [
    'fieldset[data-pq-sk3="1"] [role="tablist"][aria-label="技能分頁"],fieldset[data-pq-sk3="1"] section[role="tabpanel"]{display:none!important}',
    '.pqsk-cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:8px;margin-top:6px}',
    '.pqsk-col{border:1px solid var(--edge-mid,#8884);border-radius:6px;padding:4px;min-width:0}',
    '.pqsk-head{display:flex;justify-content:space-between;gap:6px;font-weight:bold;font-size:12px;padding:2px 4px 4px;border-bottom:1px solid var(--edge-mid,#8884)}',
    '.pqsk-row{display:flex;align-items:center;gap:4px;padding:3px 4px;border-radius:4px;min-height:30px}',
    '.pqsk-row[data-st="learnable"]{background:rgba(34,197,94,.10)}',
    '.pqsk-row[data-st="maxed"] .pqsk-name{opacity:.65}',
    '.pqsk-row[data-st="disabled"],.pqsk-row[data-st="pending"]{opacity:.5}',
    '.pqsk-row[data-hl="pre"]{background:rgba(59,130,246,.25)!important}',
    '.pqsk-row[data-hl="post"]{background:rgba(245,158,11,.25)!important}',
    '.pqsk-row[data-hl="me"]{outline:2px solid var(--select,#3b82f6)}',
    '.pqsk-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;font-size:12px}',
    '.pqsk-lv{width:46px;text-align:right;font-size:11px;font-variant-numeric:tabular-nums}',
    '.pqsk-lv b{color:var(--select,#2563eb)}',
    '.pqsk-row .xp-btn{min-width:30px;padding:0 4px}',
    '.pqsk-card{margin-top:6px;padding:6px 8px;border:1px solid var(--select,#3b82f6);border-radius:6px;font-size:12px;line-height:1.5}',
    '.pqsk-msg{font-size:12px;margin-top:4px;white-space:pre-wrap}',
  ].join('\n');
  (document.head || document.documentElement).appendChild(style);

  // ───────── 遊戲的學習規則（依遊戲自己的條件重新寫成這裡用的版本） ─────────
  let pack = null;            // { jobs: Map, skills: {} }
  const job = (id) => (pack && pack.jobs.get(id)) || null;
  const treeOf = (id) => (job(id) ? job(id).tree : []);
  const entryOf = (jid, sid) => treeOf(jid).find((e) => e.id === sid) || null;
  const fromOf = (id) => (job(id) ? job(id).from : null);
  const nm = (sid) => (pack && pack.skills[sid] ? pack.skills[sid].name : sid);
  const isRoot = (id) => !id || id === 'novice' || id === 'novice_high';
  function chainOf(jid) { const out = []; for (let j = jid, g = 0; j && g < 8; j = fromOf(j), g++) out.unshift(j); return out; }
  function quota(c) {
    const from = fromOf(c.job);
    if (isRoot(from)) return null;
    const counts = (e) => e.id !== 'NV_BASIC' && e.questJobLv == null;
    const total = treeOf(c.job).filter(counts).reduce((t, e) => t + (c.skills[e.id] || 0), c.skillPoints);
    return { required: Math.min(49, Math.max(0, total - (c.jobLv - 1))), spent: treeOf(from).filter(counts).reduce((t, e) => t + (c.skills[e.id] || 0), 0) };
  }
  function disabledWhy(c, sid, seen) {
    const st = pack.skills[sid] && pack.skills[sid].status;
    if (st && st.kind === 'disabled') return st.reason || '停用';
    seen = seen || new Set();
    if (seen.has(sid)) return null;
    seen.add(sid);
    const e = entryOf(c.job, sid);
    for (const r of Object.keys((e && e.requires) || {})) if (disabledWhy(c, r, seen) !== null) return `前置技能「${nm(r)}」已停用`;
    return null;
  }
  function inheritedQuest(c, sid) {
    const from = fromOf(c.job);
    if (isRoot(from)) return false;
    const root = treeOf(fromOf(from) || 'novice');
    return treeOf(from).some((e) => e.id === sid && e.questJobLv != null) && !root.some((e) => e.id === sid);
  }
  function stateOf(c, sid, sim) {
    const e = entryOf(c.job, sid);
    if (!e) return { kind: 'locked', reason: '目前職業不能學這個技能' };
    const dis = disabledWhy(c, sid);
    if (dis) return { kind: 'disabled', reason: dis };
    const st = pack.skills[sid] && pack.skills[sid].status;
    if (st && st.kind === 'pending') return { kind: 'pending', reason: st.reason || '尚未開放' };
    if ((c.skills[sid] || 0) >= e.maxLv) return { kind: 'maxed', reason: '已達最高等級' };
    for (const [r, lv] of Object.entries(e.requires || {})) if ((c.skills[r] || 0) < lv) return { kind: 'locked', reason: `需要先學會 ${nm(r)} Lv ${lv}`, need: true };
    if (!sim && e.minJobLv != null && c.jobLv < e.minJobLv) return { kind: 'locked', reason: `需要 Job Lv ${e.minJobLv}（目前 ${c.jobLv}）` };
    const one = e.questOneOf && e.questOneOf.find((k) => (c.skills[k] || 0) > 0);
    if (one) return { kind: 'locked', reason: `任務只能學其中一種，已經學了 ${nm(one)}` };
    if (e.questJobLv != null) return !sim && c.jobLv < e.questJobLv && !inheritedQuest(c, sid) ? { kind: 'locked', reason: `任務技能：需要 Job Lv ${e.questJobLv}（目前 ${c.jobLv}）` } : { kind: 'learnable', quest: true };
    if (!sim) {
      const q = quota(c), from = fromOf(c.job);
      if (q && from && !treeOf(from).some((x) => x.id === sid) && q.spent < q.required) return { kind: 'locked', reason: `需先在一轉技能投入 ${q.required} 點（目前 ${q.spent}，尚差 ${q.required - q.spent} 點）` };
    }
    return c.skillPoints < 1 ? { kind: 'locked', reason: '技能點不足' } : { kind: 'learnable', quest: false };
  }
  function applyOne(c, sid, sim) {
    const s = stateOf(c, sid, sim);
    if (s.kind !== 'learnable') return s;
    if (!s.quest) c.skillPoints--;
    c.skills[sid] = (c.skills[sid] || 0) + 1;
    return s;
  }
  const cloneChar = (c) => ({ job: c.job, jobLv: c.jobLv, skillPoints: c.skillPoints, skills: Object.assign({}, c.skills) });
  // 照順序重新套一次排好的技能：不能學的拿掉（取消前置時，後面靠它的也一起取消）
  function replay(base, plan, sim) {
    const c = cloneChar(base), kept = [], dropped = [];
    for (const sid of plan) { if (applyOne(c, sid, sim).kind === 'learnable') kept.push(sid); else dropped.push(sid); }
    return { c, kept, dropped };
  }
  // 要把 sid 點到 lv：前置先排（照技能樹一路往上），回傳每個技能要到的等級與順序
  function wants(c, sid, lv) {
    const want = new Map(), order = [];
    const need = (id, l, d) => {
      if (d > 30) throw new Error('技能樹太深');
      const e = entryOf(c.job, id);
      if (!e) throw new Error(`技能樹裡沒有「${nm(id)}」`);
      for (const [r, rl] of Object.entries(e.requires || {})) need(r, Number(rl), d + 1);
      if ((want.get(id) || 0) < l) want.set(id, Math.min(l, e.maxLv));
      if (!order.includes(id)) order.push(id);
    };
    need(sid, lv, 0);
    return { want, order };
  }

  // ───────── 技能頁：三欄模式 ─────────
  const S = { base: null, plan: [], sim: null, focus: null, pinned: false, msg: '', busy: false, loading: false, charKey: '' };
  let on3 = true;
  try { on3 = localStorage.getItem(LS) !== '0'; } catch (e) { /* ignore */ }
  const viewBase = () => (S.sim ? { job: S.sim, jobLv: (job(S.sim) && job(S.sim).maxJobLv) || 70, skillPoints: 999, skills: Object.assign({}, S.base.skills) } : S.base);
  const cur = () => replay(viewBase(), S.plan, !!S.sim);

  function skillFieldset() {
    for (const lg of document.querySelectorAll('fieldset > legend')) {
      if (norm(lg.textContent).replace(/^[▼▶]\s*/, '') !== '技能') continue;
      const fs = lg.parentElement;
      if (fs.querySelector('section[role="tabpanel"]') || fs.querySelector('[data-pq-skp-root]')) return fs;
    }
    return null;
  }
  async function ensureData(force) {
    if (S.loading) return;
    S.loading = true;
    try {
      if (!pack) {
        const r = await api('skillPack');
        pack = { jobs: new Map(r.jobs.map((j) => [j.id, j])), skills: r.skills || {} };
      }
      const r = await api('skillChar');
      const key = r.char.name + '|' + r.char.job;
      if (force || key !== S.charKey || !S.base) { S.plan = []; S.sim = null; S.focus = null; }
      S.charKey = key;
      S.base = r.char;
      S.msg = '';
    } catch (e) { S.msg = '讀不到技能資料：' + (e && e.message ? e.message : e); }
    finally { S.loading = false; render(); }
  }
  function tiersOf(c) {
    const ch = chainOf(c.job), seen = new Set(), out = [];
    ch.forEach((jid, i) => {
      const entries = treeOf(jid).filter((e) => !seen.has(e.id));
      for (const e of treeOf(jid)) seen.add(e.id);
      if (entries.length) out.push({ jid, i, entries });
    });
    return out;
  }
  function related(c, sid) {
    const pre = new Set(), post = new Set();
    const up = (id, d) => { const e = entryOf(c.job, id); for (const r of Object.keys((e && e.requires) || {})) if (!pre.has(r) && d < 30) { pre.add(r); up(r, d + 1); } };
    up(sid, 0);
    const down = (id, d) => { for (const e of treeOf(c.job)) if (e.requires && e.requires[id] != null && !post.has(e.id) && d < 30) { post.add(e.id); down(e.id, d + 1); } };
    down(sid, 0);
    return { pre, post };
  }
  function addSkill(sid, toMax) {
    const sim = !!S.sim;
    const r = cur();
    const e = entryOf(r.c.job, sid);
    if (!e) return;
    const target = toMax ? e.maxLv : (r.c.skills[sid] || 0) + 1;
    let plan;
    try {
      const { want, order } = wants(r.c, sid, target);
      const c = cloneChar(r.c);
      const add = [];
      for (const id of order) {
        while ((c.skills[id] || 0) < want.get(id)) {
          const s = applyOne(c, id, sim);
          if (s.kind !== 'learnable') {
            if (id === sid && add.length && toMax) break;   // 滿：點到點不下去為止（前置已補好的保留）
            throw new Error(id === sid ? s.reason : `前置「${nm(id)}」不能再加：${s.reason}`);
          }
          add.push(id);
        }
      }
      plan = r.kept.concat(add);
      const pre = add.filter((x) => x !== sid);
      S.msg = add.length ? (pre.length ? `已補前置：${[...new Set(pre)].map((x) => `${nm(x)} Lv ${c.skills[x]}`).join('、')}；` : '') + `${nm(sid)} → Lv ${c.skills[sid] || 0}` : '';
    } catch (err) { S.msg = String(err.message || err); render(); return; }
    S.plan = plan;
    render();
  }
  function removeSkill(sid) {
    const i = S.plan.lastIndexOf(sid);
    if (i < 0) return;
    const plan = S.plan.slice(0, i).concat(S.plan.slice(i + 1));
    const r = replay(viewBase(), plan, !!S.sim);
    S.plan = r.kept;
    S.msg = r.dropped.length ? `連帶取消：${[...new Set(r.dropped)].map(nm).join('、')}（前置不夠了）` : '';
    render();
  }
  async function confirmLearn() {
    if (S.sim || !S.plan.length || S.busy) return;
    const r = cur();
    if (r.dropped.length) { S.msg = '有技能不能學了，請重新排'; render(); return; }
    S.busy = true; S.msg = '送出中…'; render();
    try {
      await api('command', { command: { type: 'learnSkills', skills: S.plan.slice() } });
      S.msg = `已學習 ${S.plan.length} 級`;
      S.plan = [];
      await ensureData(true);
    } catch (e) { S.msg = '學習失敗：' + (e && e.message ? e.message : e); }
    finally { S.busy = false; render(); }
  }

  let root = null;
  function render() {
    const fs = skillFieldset();
    if (!fs) return;
    if (!K.cfg.skill) { fs.removeAttribute('data-pq-sk3'); if (root) { root.remove(); root = null; } return; }
    if (!root || !root.isConnected || root.parentElement !== fs) {
      if (root) root.remove();
      root = el('div', 'margin:2px 0 6px');
      root.setAttribute('data-pq-skp-root', '1');
      const lg = fs.querySelector(':scope > legend');
      if (lg) lg.after(root); else fs.prepend(root);
    }
    fs.setAttribute('data-pq-sk3', on3 ? '1' : '0');
    while (root.firstChild) root.firstChild.remove();
    const bar = el('div', 'display:flex;flex-wrap:wrap;align-items:center;gap:4px');
    const t = btn(on3 ? '三欄模式：開' : '三欄模式：關', () => { on3 = !on3; try { localStorage.setItem(LS, on3 ? '1' : '0'); } catch (e) { /* ignore */ } if (on3 && !S.base) ensureData(); render(); });
    t.setAttribute('aria-pressed', String(on3));
    bar.append(t);
    root.append(bar);
    if (!on3) return;
    if (!S.base || !pack) { root.append(el('div', 'font-size:12px;margin-top:4px', S.msg || '讀取技能資料中…')); if (!S.loading && !S.msg) ensureData(); return; }
    const r = cur(), c = r.c;
    const q = S.sim ? null : quota(c);
    bar.append(el('span', 'font-size:12px;margin-left:4px', S.sim ? `二轉試算：${job(S.sim).name}` : `剩 ${c.skillPoints} 點` + (S.plan.length ? `（排了 ${S.plan.length} 級）` : '')));
    bar.append(btn('🔄', () => ensureData(false)));
    const sp = el('span', 'flex:1');
    bar.append(sp);
    // 一轉：二轉試算
    const nexts = !S.sim && isRoot(fromOf(S.base.job)) ? [...pack.jobs.values()].filter((j) => j.from === S.base.job) : [];
    if (S.sim) bar.append(btn('結束試算', () => { S.sim = null; S.plan = []; S.msg = ''; render(); }));
    else if (nexts.length) {
      const sel = el('select');
      sel.className = 'xp-input';
      sel.append(el('option', '', '二轉試算…'));
      for (const j of nexts) { const o = el('option', '', j.name); o.value = j.id; sel.append(o); }
      sel.addEventListener('change', () => { if (sel.value && job(sel.value)) { S.sim = sel.value; S.plan = []; S.msg = ''; render(); } });
      bar.append(sel);
    }
    if (!S.sim) {
      const ok = btn(`確定學習${S.plan.length ? `（${S.plan.length} 級）` : ''}`, confirmLearn, 'primary');
      ok.disabled = !S.plan.length || S.busy;
      bar.append(ok);
    }
    const rs = btn('重設', () => { S.plan = []; S.msg = ''; render(); });
    rs.disabled = !S.plan.length;
    bar.append(rs);
    // 說明卡
    if (S.focus && entryOf(c.job, S.focus)) root.append(card(c, S.focus));
    const note = (text) => { const m = el('div', '', text); m.className = 'pqsk-msg'; root.append(m); };
    if (S.msg) note(S.msg);
    if (S.sim) note(simAdvice(c));
    const rel = S.focus ? related(c, S.focus) : null;
    const cols = el('div');
    cols.className = 'pqsk-cols';
    const added = new Map();
    for (const sid of S.plan) added.set(sid, (added.get(sid) || 0) + 1);
    for (const tier of tiersOf(c)) {
      const col = el('div');
      col.className = 'pqsk-col';
      const counts = (e) => e.id !== 'NV_BASIC' && e.questJobLv == null;
      const spent = tier.entries.filter((e) => e.questJobLv == null).reduce((t2, e) => t2 + (c.skills[e.id] || 0), 0);
      const head = el('div');
      head.className = 'pqsk-head';
      const label = isRoot(tier.jid) ? `初學・${job(tier.jid).name}` : `${['', '一轉', '二轉', '三轉'][tier.i] || ''}・${job(tier.jid).name}`;
      head.append(el('span', '', label));
      const isFirst = q && tier.jid === fromOf(c.job);
      head.append(el('span', isFirst ? `color:${q.spent >= q.required ? '#16a34a' : 'var(--danger,#dc2626)'}` : '', isFirst ? `已點 ${q.spent}/${q.required}${q.spent >= q.required ? ' ✓' : ''}` : `已點 ${spent}`));
      col.append(head);
      for (const e of tier.entries) col.append(row(c, e, added.get(e.id) || 0, rel));
      cols.append(col);
    }
    root.append(cols);
  }
  function row(c, e, plus, rel) {
    const st = stateOf(c, e.id, !!S.sim);
    const d = el('div');
    d.className = 'pqsk-row';
    d.setAttribute('data-st', st.kind);
    if (rel) d.setAttribute('data-hl', e.id === S.focus ? 'me' : rel.pre.has(e.id) ? 'pre' : rel.post.has(e.id) ? 'post' : '');
    const name = el('span', '', nm(e.id) + (e.questJobLv != null ? '［任務］' : ''));
    name.className = 'pqsk-name';
    name.title = st.reason || '';
    name.addEventListener('click', () => { if (S.focus === e.id && S.pinned) { S.focus = null; S.pinned = false; } else { S.focus = e.id; S.pinned = true; } render(); });
    name.addEventListener('pointerenter', (ev) => { if (ev.pointerType === 'mouse' && !S.pinned && S.focus !== e.id) { S.focus = e.id; render(); } });
    const lv = el('span');
    lv.className = 'pqsk-lv';
    const n = c.skills[e.id] || 0;
    if (plus) lv.append(el('b', '', String(n))); else lv.append(document.createTextNode(String(n)));
    lv.append(document.createTextNode(`/${e.maxLv}`));
    const minus = btn('−', () => removeSkill(e.id));
    minus.disabled = !plus;
    const add = btn('＋', () => addSkill(e.id, false));
    const canAuto = st.kind === 'locked' && st.need;
    add.disabled = st.kind === 'maxed' || st.kind === 'disabled' || st.kind === 'pending';   // 其他不能學的按下去會說原因（手機沒有滑鼠提示）
    add.title = st.kind === 'learnable' ? '加 1 級' : canAuto ? '自動補前置再加 1 級' : st.reason || '';
    const max = btn('滿', () => addSkill(e.id, true));
    max.disabled = add.disabled;
    max.title = '點到最高等級（自動補前置）';
    d.append(name, lv, minus, add, max);
    return d;
  }
  function card(c, sid) {
    const e = entryOf(c.job, sid), k = pack.skills[sid] || { descs: [] }, n = c.skills[sid] || 0, st = stateOf(c, sid, !!S.sim);
    const d = el('div');
    d.className = 'pqsk-card';
    d.append(el('div', 'font-weight:bold', `${nm(sid)}　Lv ${n} / ${e.maxLv}`));
    if (n > 0 && k.descs[n - 1]) d.append(el('div', '', '目前：' + k.descs[n - 1]));
    if (n < e.maxLv && k.descs[n]) d.append(el('div', '', '下一級：' + k.descs[n]));
    const req = Object.entries(e.requires || {});
    if (req.length) d.append(el('div', '', '前置：' + req.map(([r, lv]) => `${nm(r)} Lv ${lv}${(c.skills[r] || 0) >= lv ? ' ✓' : `（目前 ${c.skills[r] || 0}）`}`).join('、')));
    const rel = related(c, sid);
    if (rel.post.size) d.append(el('div', '', '後續：' + [...rel.post].map(nm).join('、')));
    if (e.questJobLv != null) d.append(el('div', '', `任務技能：Job Lv ${e.questJobLv} 可以學，不花技能點`));
    if (st.kind !== 'learnable' && st.reason) d.append(el('div', 'color:var(--danger,#dc2626)', st.reason));
    d.append(el('div', 'opacity:.7;font-size:11px', '藍色＝前置、橘色＝後續；再點一次技能名稱關閉'));
    return d;
  }
  // 二轉試算：一轉點數要用幾點、二轉要練到幾等
  function simAdvice(c) {
    const from = S.base.job;
    const counts = (e) => e.id !== 'NV_BASIC' && e.questJobLv == null;
    const first = treeOf(from).filter(counts).reduce((t, e) => t + (c.skills[e.id] || 0), 0);
    const fromIds = new Set(treeOf(from).map((e) => e.id));
    const second = treeOf(S.sim).filter((e) => counts(e) && !fromIds.has(e.id)).reduce((t, e) => t + (c.skills[e.id] || 0), 0);
    const have = S.base.skillPoints + treeOf(from).filter(counts).reduce((t, e) => t + (S.base.skills[e.id] || 0), 0);
    const lines = [`一轉技能共 ${first} 點（目前一轉已拿到 ${have} 點）`];
    if (first > 49) lines.push('⚠ 一轉最多只有 49 點，排太多了');
    else lines.push(`→ 在一轉 Job Lv ${first + 1} 轉職，一轉點數剛好用完、二轉不會少點數` + (have > first ? `（現在已經多 ${have - first} 點，轉職後要先補在一轉技能）` : ''));
    const mx = (job(S.sim) && job(S.sim).maxJobLv) || 50;
    lines.push(`二轉技能共 ${second} 點 → 二轉要練到 Job Lv ${second + 1}` + (second + 1 > mx ? `（超過最高 ${mx} 等）` : ''));
    lines.push('（只是試算，不會送出；結束試算回到目前的技能）');
    return lines.join('\n');
  }

  // ───────── 掛機設定「寵物」：飼料補給 ─────────
  const PET = 'data-pq-skp-pet';
  function petFieldset() {
    for (const lg of document.querySelectorAll('fieldset > legend')) if (norm(lg.textContent).replace(/^[▼▶]\s*/, '') === '寵物') return lg.parentElement;
    return null;
  }
  function petUi(fs) {
    let box = fs.querySelector(`[${PET}]`);
    if (!K.cfg.pet) { if (box) box.remove(); return; }
    if (box) return;
    box = el('div', 'margin-top:6px;padding-top:4px;border-top:1px dashed var(--edge-mid,#8886);font-size:12px');
    box.setAttribute(PET, '1');
    const go = btn('🍖 飼料補給設定', () => loadPets(box));
    box.append(go);
    fs.append(box);
  }
  async function loadPets(box) {
    while (box.firstChild) box.firstChild.remove();
    box.append(el('div', '', '讀取寵物資料中…'));
    let r;
    try { r = await api('petInfo'); } catch (e) { while (box.firstChild) box.firstChild.remove(); box.append(el('div', 'color:var(--danger,#dc2626)', '讀不到寵物資料：' + e.message), btn('重試', () => loadPets(box))); return; }
    while (box.firstChild) box.firstChild.remove();
    box.append(el('div', 'font-weight:bold', '🍖 飼料補給'));
    if (!r.pets.length) box.append(el('div', '', '沒有攜帶中的寵物，背包裡也沒有寵物蛋。'));
    for (const p of r.pets) box.append(petRow(box, p));
    box.append(btn('重新讀取', () => loadPets(box)));
  }
  function petRow(box, p) {
    const d = el('div', 'margin:4px 0;padding:4px;border:1px solid var(--edge-mid,#8884);border-radius:4px');
    const ruleText = p.rule ? `少於 ${p.rule.below} 個時${p.rule.source === 'shop' ? '回城買' : '從倉庫拿'}到 ${p.rule.qty} 個` : '沒有設定補給';
    d.append(el('div', '', `${p.name}（${p.where}）吃「${p.foodName}」，背包 ${p.have} 個｜目前：${ruleText}`));
    const line = el('div', 'display:flex;flex-wrap:wrap;align-items:center;gap:4px;margin-top:2px');
    const num = (v, label) => { const i = el('input'); i.type = 'number'; i.min = '1'; i.max = '30000'; i.value = String(v); i.className = 'xp-input'; i.style.width = '64px'; i.setAttribute('aria-label', label); return i; };
    const below = num(p.rule ? p.rule.below : 5, `${p.foodName}補給下限`), qty = num(p.rule ? p.rule.qty : 30, `${p.foodName}補到`);
    const src = el('select');
    src.className = 'xp-input';
    const o1 = el('option', '', p.shop ? '回城購買' : '回城購買（商店沒有賣）'); o1.value = 'shop';
    const o2 = el('option', '', '倉庫補給'); o2.value = 'storage';
    src.append(o1, o2);
    src.value = p.rule ? p.rule.source : p.shop ? 'shop' : 'storage';
    const msg = el('span', 'font-size:11px');
    const save = async (source) => {
      if (dirty()) { msg.textContent = '頁面上還有沒按「套用設定」的修改：請先按下方「套用設定」'; return; }
      msg.textContent = '送出中…';
      try {
        const res = await api('petSupply', { food: p.food, source, below: Math.floor(Number(below.value)), qty: Math.floor(Number(qty.value)) });
        msg.textContent = res.note || '完成';
        setTimeout(() => loadPets(box), 1500);
      } catch (e) { msg.textContent = '失敗：' + e.message; }
    };
    line.append(el('span', '', '少於'), below, el('span', '', '個時補到'), qty, el('span', '', '個'), src, btn('儲存', () => save(src.value), 'primary'));
    if (p.rule) line.append(btn('取消補給', () => save('off')));
    d.append(line, msg);
    return d;
  }

  // ───────── 掃描畫面 ─────────
  let lastFs = null;
  function rescan() {
    const fs = skillFieldset();
    if (fs && (fs !== lastFs || !root || !root.isConnected)) { lastFs = fs; if (K.cfg.skill && on3 && !S.loading) ensureData(false); else render(); }
    if (!fs) lastFs = null;
    const pf = petFieldset();
    if (pf) petUi(pf);
  }
  K.rescan = rescan;
  let pending = 0;
  new MutationObserver((list) => {
    if (pending) return;
    if (list.every((m) => [...m.addedNodes, ...m.removedNodes].every((n) => n.nodeType !== 1 || n.hasAttribute(MARK) || (n.closest && n.closest(`[${MARK}]`))))) return;
    pending = setTimeout(() => { pending = 0; rescan(); }, 300);
  }).observe(document.documentElement, { childList: true, subtree: true });
  rescan();
  return true;
})
);
  const pushSkill = () => { if (!store.get('skillPlus', true)) return; try { SKILLP({ skill: true, pet: true }); } catch (e) { /* 出錯不影響本腳本 */ } };
  if (document.body) pushSkill(); else document.addEventListener('DOMContentLoaded', pushSkill, { once: true });
  // 在頁面裡開始一件工作（bank 存取錢、idle 開始／停止掛機）再等結果
  async function plusJob(task, args) {
    const P = window.__pqPlus;
    if (!P || typeof P.begin !== 'function') return { done: false, skipped: false, message: '頁面功能還沒載入（請重新整理）' };
    const b = P.begin(task, args || {});
    if (!b || !b.ok) return { done: false, skipped: false, message: (b && b.error) || '失敗' };
    for (let i = 0; i < 600; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const q = P.poll(b.job);
      if (!q || !q.ok) return { done: false, skipped: false, message: (q && q.error) || '失敗' };
      if (q.state === 'done') return q;
    }
    return { done: false, skipped: false, message: '等不到遊戲伺服器回應' };
  }
  // 🖼 遊戲背景圖片（和電腦版、Android 同一套樣式規則；圖片存在這個網站的 localStorage：pqm.bgImage）
  const BG = (
// 🖼 遊戲背景圖片（電腦版 v0.27.80 移植到 Android v0.15.0／iOS 腳本 v0.9.0）：把遊戲的綠色草地背景換成玩家自己選的圖片（只在 https://playpq.com/）。
// 只新增／更新／移除一個 <style id="mgb-bg-image">；圖片已經放在樣式裡（程式自己轉好的 JPG），
// 不改任何遊戲元素、不讀寫任何網站資料、不送出請求。樣式內容由程式以 JSON 字串帶入。
((css) => {
  try {
    if (location.protocol !== 'https:' || location.hostname !== 'playpq.com' || location.port !== '') return false;
    if (typeof css !== 'string') css = '';
    let style = document.getElementById('mgb-bg-image');
    if (!css) {
      if (style && style.parentNode) style.parentNode.removeChild(style);
      return true;
    }
    if (!style) {
      style = document.createElement('style');
      style.id = 'mgb-bg-image';
      (document.head || document.documentElement).appendChild(style);
    }
    if (style.textContent !== css) style.textContent = css;
    return true;
  } catch (e) {
    return false;
  }
})
);
  function bgCss() {
    if (!store.get('bgOn', false)) return '';
    let url = null;
    try { url = localStorage.getItem('pqm.bgImage'); } catch (e) { /* ignore */ }
    if (!url || url.length < 30 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) return '';
    const dim = Math.min(80, Math.max(0, Math.floor(Number(store.get('bgDim', 30)) || 0)));
    const shade = (p) => { const a = (p / 100).toFixed(2); return `linear-gradient(rgba(0,0,0,${a}),rgba(0,0,0,${a}))`; };
    const fit = store.get('bgContain', false) ? 'contain' : 'cover';
    return ':root{--mgb-bg:url("' + url + '");}\n' +
      'html body:not(.power-save){background-color:#111 !important;background-image:' + shade(dim) + ',var(--mgb-bg) !important;' +
      'background-size:100% 100%,' + fit + ' !important;background-position:center center !important;background-repeat:no-repeat !important;background-attachment:fixed !important;}\n' +
      'html.night body:not(.power-save){background-image:' + shade(Math.min(85, dim + 35)) + ',var(--mgb-bg) !important;}\n';
  }
  const applyBg = () => { try { BG(bgCss()); } catch (e) { /* ignore */ } };
  applyBg();
  // 選的圖片縮到 1600×1600 以內、轉成 JPG 存起來（原本的圖片不動）
  async function importBg(file) {
    if (!file || !/^image\//.test(file.type || '')) return '請選一張圖片';
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const s0 = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * s0)), h = Math.max(1, Math.round(img.naturalHeight * s0));
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const g = c.getContext('2d');
      g.fillStyle = '#111'; g.fillRect(0, 0, w, h);
      g.drawImage(img, 0, 0, w, h);
      let data = c.toDataURL('image/jpeg', 0.82);
      if (data.length > 1500000) data = c.toDataURL('image/jpeg', 0.6);
      try { localStorage.setItem('pqm.bgImage', data); } catch (e) { return '瀏覽器的空間不夠存這張圖，請換小一點的圖'; }
      return null;
    } catch (e) {
      return '無法讀取這張圖片';
    } finally { URL.revokeObjectURL(url); }
  }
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
    // v0.9.2 這個格子別的分頁在用：不自動選角、不自動重新進入（不然同一個角色兩邊互踢、一直重複登入）
    if (slotOwner(cfg.slot)) {
      if (!st.conflict) {
        st.conflict = true;
        st.select = 'OFF';
        st.message = `${slotLabel(cfg.slot)}「${b.name}」已經在另一個分頁使用：這個分頁不自動選角（同一個角色不能兩邊同時登入），請點其他格子`;
        log(st.message);
      }
      return;
    }
    if (st.conflict) { st.conflict = false; armSelect('另一個分頁已經關閉'); }
    if (st.select === 'WAITING_LIST') {
      if (enteredId) { confirmEnter(b); return; }
      if (st.screen === 'game' && !st.switching && st.name) {
        // 已經在遊戲裡（例如重新整理後遊戲直接回到角色）：是固定角色就算完成，不是就不動
        if (st.name === b.name) { st.select = 'DONE'; st.message = ''; }
        else { st.select = 'OFF'; st.message = `目前是「${st.name}」，不是 ${slotLabel(cfg.slot)} 的固定角色「${b.name}」（點 ${slotLabel(cfg.slot)} 可以換過去）`; }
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
      if (r.reason === 'not-found') stopSelect(`畫面上找不到固定角色「${b.name}」（可能改名、或目前這個 Safari 設定檔登入的是別的帳號）`);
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
    if (slot !== cfg.slot && slotOwner(slot)) { st.message = `${slotLabel(slot)} 已經在另一個分頁使用（同一個角色不能兩邊同時登入）`; lastHtmlKey = ''; ui.render(); return; }
    const b = binding(slot);
    cfg.slot = slot; save();
    if (!b) {
      st.select = 'OFF'; st.message = `${slotLabel(slot)} 還沒有固定角色：進入角色後按「📌 固定目前角色」`;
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
    log(`換角色：${slotLabel(slot)}「${b.name}」`);
    schedule();
  }

  function handleSwitch(t) {
    const sw = st.switching;
    if (t - sw.at > WAIT_FOR_LIST_MS) { endSwitch(); stopSelect('換角色超過 3 分鐘沒有完成，已停止'); return; }
    if (sw.step === 'leave') {
      if (st.screen === 'select') { sw.step = 'enter'; session.set('switching', sw); return; }
      if (st.screen === 'login') { endSwitch(); stopSelect(`目前在登入畫面：請先手動登入這個 Safari 設定檔的帳號`); return; }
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
  // v0.9.0 🧹 每幾小時自動重新整理頁面（釋放記憶體；有功能在執行時不動；重新整理後固定角色會自動選角回去）
  const pageStartAt = Date.now();
  setInterval(() => {
    const h = Math.floor(Number(store.get('reloadHours', 0)) || 0);
    if (h > 0 && Date.now() - pageStartAt > h * 3600000 && !busy) location.reload();
  }, 60000);

  // ───────── v0.7.0 💰 存錢、📊 統計歸零（和電腦版、Android 共用 bank_ops.js） ─────────
  const BANK = (
// MiniGameBrowser v0.27.37 💰 自動存錢、📊 全部統計歸零（私人版與分享版共用）；v0.27.47 加上自動領錢（「取出」）
// 依據：遊戲網站前端程式碼（index-AyALrs58.js，2026-12-22 讀取），不是猜測：
//   倉庫頁「Zeny（帳號共用…）」區塊：「倉庫：N Zeny ／ 身上：N Zeny」、input[aria-label="Zeny 金額"]、按鈕「存入」「取出」；
//   在有卡普拉的城鎮才有「每次存入或取出收倉庫費 N Zeny；取出時從領到的錢裡扣。」，不在城鎮或死亡時按鈕停用。
//   「統計（自歸零起）」與「本次與累計」區塊的「歸零」按鈕：只把這台電腦記的起算點重設為現在（遊戲自己的功能，沒有確認視窗）。
//   地圖種類（town／field／dungeon）讀網站已載入的遊戲資料檔（同自動地圖輪替）。
// 每次呼叫只做一步，由程式讀回結果核對。不讀 Cookie／Storage、不發網路請求、不常駐。
((op, a) => {
  'use strict';
  a = a || {};
  const fail = (error, extra) => Object.assign({ ok: false, error }, extra || {});
  if (location.protocol !== 'https:' || location.hostname !== 'playpq.com' || location.port !== '') return fail('只能在 https://playpq.com/ 使用');
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const visible = (el) => !!el && el.isConnected && el.getClientRects().length > 0;
  const num = (s) => { const n = Number(String(s).replace(/,/g, '')); return Number.isSafeInteger(n) ? n : null; };
  const textOnly = (b) => norm([...b.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue).join(''));

  const classicMenu = [...document.querySelectorAll('nav.xp-menubar[aria-label="主選單"]')].filter(visible);
  const dock = [...document.querySelectorAll('nav.ui2-dock[aria-label="主選單"]')].filter(visible);
  if (classicMenu.length + dock.length !== 1) return fail(classicMenu.length + dock.length === 0 ? '讀不到遊戲的主選單（請確認已進入遊戲角色）' : '畫面上同時有兩種主選單');
  const layout = classicMenu.length === 1 ? 'classic' : 'float';
  const menuItems = layout === 'classic' ? [...classicMenu[0].querySelectorAll('button.xp-menu-item')] : [];
  const currentPage = () => { const b = menuItems.find((x) => x.getAttribute('aria-pressed') === 'true'); return b ? textOnly(b) : null; };

  function live() {
    for (const s of document.querySelectorAll('span')) {
      const t = norm(s.textContent);
      if (t.includes('已暫停即時畫面')) return 'idle';
      if (t.includes('這隻角色在別的視窗或裝置開啟了')) return 'superseded';
    }
    return 'live';
  }
  function bodyZeny() {
    const vals = new Set();
    for (const z of document.querySelectorAll('span')) {
      const m = /^(?:Zeny : (\d{1,3}(?:,\d{3})*)|(\d{1,3}(?:,\d{3})*) z)$/.exec(norm(z.textContent));
      if (m && visible(z)) vals.add(num(m[1] || m[2]));
    }
    return vals.size === 1 ? [...vals][0] : null;
  }
  function mapName() {
    const names = new Set();
    const boxes = [];
    for (const l of document.querySelectorAll('fieldset > legend')) if (/(^|[\s▼▶])地點與戰況$/.test(norm(l.textContent)) && visible(l)) boxes.push(l.parentElement);
    for (const c of document.querySelectorAll('.xp-window > .xp-title > .caption')) if (norm(c.textContent) === '地點與目標' && visible(c)) boxes.push(c.parentElement.parentElement);
    for (const b of boxes) {
      const label = [...b.querySelectorAll('span')].find((x) => norm(x.textContent) === '地圖' && x.nextElementSibling && x.nextElementSibling.tagName === 'B');
      if (label && visible(label)) names.add(norm(label.nextElementSibling.textContent));
    }
    return names.size === 1 ? [...names][0] : null;
  }
  // 城鎮名單（遊戲資料 maps[].type === 'town'）：第一次讀取是非同步，回 loading 由程式稍後再問
  function towns() {
    const KEY = '__PQ_BANK_TOWNS__';
    const url = performance.getEntriesByType('resource').map((e) => e.name).find((u) => /^https:\/\/playpq\.com\/assets\/pack-[\w-]+\.js$/.test(u));
    if (!url) return { state: 'error', error: '讀不到遊戲資料檔' };
    let s = window[KEY];
    if (!s || s.url !== url) {
      s = { url, state: 'loading', names: null, error: null };
      window[KEY] = s;
      import(url).then((mod) => {
        const p = Object.values(mod || {}).find((v) => v && typeof v === 'object' && Array.isArray(v.maps) && Array.isArray(v.monsters));
        if (!p) { s.state = 'error'; s.error = '遊戲資料檔格式不同'; return; }
        s.names = p.maps.filter((m) => m && m.type === 'town' && typeof m.name === 'string').map((m) => m.name);
        s.state = 'ready';
      }, () => { s.state = 'error'; s.error = '無法讀取遊戲資料檔'; });
    }
    return s;
  }

  if (op === 'info') {
    const t = towns();
    if (t.state === 'loading') return { ok: true, state: 'loading' };
    if (t.state !== 'ready') return fail(t.error || '無法讀取城鎮名單');
    const map = mapName();
    return { ok: true, state: 'ready', layout, page: currentPage(), live: live(), zeny: bodyZeny(), map, town: map == null ? null : t.names.includes(map) };
  }

  // ── 統計歸零：只按「統計（自歸零起）」或「本次與累計」區塊裡的「歸零」 ──
  if (op === 'stats') {
    const titleOf = (el) => {
      for (let p = el, i = 0; p && i < 12; p = p.parentElement, i++) {
        const lg = p.tagName === 'FIELDSET' ? [...p.children].find((c) => c.tagName === 'LEGEND') : null;
        if (lg) return norm(lg.textContent).replace(/^[▼▶]\s*/, '');
        const cap = p.classList && p.classList.contains('xp-window') ? p.querySelector(':scope > .xp-title .caption') : null;
        if (cap) return norm(cap.textContent);
      }
      return '';
    };
    const btns = [...document.querySelectorAll('button')].filter((b) => visible(b) && norm(b.textContent) === '歸零' && !b.disabled)
      .filter((b) => { const t = titleOf(b); return t.startsWith('統計（自歸零起）') || t === '本次與累計'; });
    if (btns.length === 0) return fail('畫面上找不到「統計（自歸零起）」的「歸零」按鈕（請展開主控台的統計區塊）');
    btns[0].click();   // 兩個按鈕是同一個功能，按一次就好
    return { ok: true, clicked: true };
  }

  // ── 倉庫頁 ──
  function zenyBox() {
    const ins = [...document.querySelectorAll('input[aria-label="Zeny 金額"]')].filter(visible);
    if (ins.length !== 1) return null;
    let box = ins[0].parentElement;
    while (box && !(norm(box.textContent).includes('倉庫：') && norm(box.textContent).includes('身上：'))) box = box.parentElement;
    return box ? { box, input: ins[0] } : null;
  }
  function storageOpen() {
    if (layout === 'classic') return currentPage() === '倉庫';
    const w = floatWin('背包');
    const tab = w && floatTabs(w).find((t) => norm(t.textContent) === '倉庫');
    return !!tab && tab.getAttribute('aria-selected') === 'true';
  }
  function floatWin(name) {
    const w = [...document.querySelectorAll('section.xp-window.ui2-float')].filter((x) => visible(x) && x.getAttribute('aria-label') === name);
    return w.length === 1 ? w[0] : null;
  }
  const floatTabs = (w) => [...w.querySelectorAll('[role="tablist"].ui2-tabs [role="tab"]')].filter((t) => t.closest('section.ui2-float') === w);
  const hub = (label) => { const h = dock.length ? [...dock[0].querySelectorAll('button.ui2-hub')].filter((b) => textOnly(b) === label) : []; return h.length === 1 ? h[0] : null; };

  if (op === 'open') {
    if (layout === 'classic') {
      const b = menuItems.filter((x) => textOnly(x) === '倉庫');
      if (b.length !== 1) return fail('找不到主選單的「倉庫」');
      if (b[0].getAttribute('aria-pressed') === 'true') return { ok: true, step: 'done' };
      const prev = currentPage();
      b[0].click();
      return { ok: true, step: 'page', prevPage: prev };
    }
    const w = floatWin('背包');
    if (!w) {
      const h = hub('背包');
      if (!h) return fail('找不到下方的「背包」按鈕');
      if (h.getAttribute('aria-pressed') === 'true') return { ok: true, step: 'wait' };
      h.click();
      return { ok: true, step: 'open', close: true };
    }
    const tabs = floatTabs(w), sel = tabs.find((t) => t.getAttribute('aria-selected') === 'true'), want = tabs.find((t) => norm(t.textContent) === '倉庫');
    if (!want) return fail('「背包」視窗沒有「倉庫」分頁');
    if (want !== sel) { want.click(); return { ok: true, step: 'tab', prevTab: sel ? norm(sel.textContent).slice(0, 20) : null }; }
    return { ok: true, step: 'done' };
  }
  if (op === 'restore') {
    if (layout === 'classic') {
      if (typeof a.prevPage !== 'string' || !a.prevPage) return { ok: true, did: 'none' };
      const b = menuItems.filter((x) => textOnly(x) === a.prevPage);
      if (b.length === 1 && b[0].getAttribute('aria-pressed') !== 'true') { b[0].click(); return { ok: true, did: 'page' }; }
      return { ok: true, did: 'none' };
    }
    const w = floatWin('背包');
    if (!w) return { ok: true, did: 'none' };
    if (a.close === true) {
      const h = hub('背包');
      if (h && h.getAttribute('aria-pressed') === 'true') { h.click(); return { ok: true, did: 'close' }; }
      return { ok: true, did: 'none' };
    }
    if (typeof a.prevTab === 'string' && a.prevTab) {
      const t = floatTabs(w).find((x) => norm(x.textContent) === a.prevTab);
      if (t && t.getAttribute('aria-selected') !== 'true') { t.click(); return { ok: true, did: 'tab' }; }
    }
    return { ok: true, did: 'none' };
  }

  if (op === 'read' || op === 'set' || op === 'deposit' || op === 'withdraw') {
    if (!storageOpen()) return fail(layout === 'classic' ? '不在倉庫頁' : '「背包 → 倉庫」分頁沒有打開');
    const z = zenyBox();
    if (!z) return { ok: true, state: 'loading' };
    const t = norm(z.box.textContent);
    const store = /倉庫：\s*([\d,]+)\s*Zeny/.exec(t), body = /身上：\s*([\d,]+)\s*Zeny/.exec(t), fee = /每次存入或取出收倉庫費\s*([\d,]+)\s*Zeny/.exec(t);
    const dep = [...z.box.querySelectorAll('button')].filter((b) => norm(b.textContent) === '存入');
    const wd = [...z.box.querySelectorAll('button')].filter((b) => norm(b.textContent) === '取出');
    if (!body || dep.length !== 1 || wd.length !== 1) return fail('倉庫的 Zeny 區塊和預期不同');
    const info = { ok: true, state: 'ready', store: store ? num(store[1]) : null, body: num(body[1]), fee: fee ? num(fee[1]) : null, value: z.input.value, canUse: !!fee && !z.input.disabled };
    if (op === 'read') return info;
    const amount = Number(a.amount);
    if (!Number.isSafeInteger(amount) || amount <= 0) return fail('存入金額不正確');
    if (!info.canUse) return fail('這裡不能使用倉庫（不在有卡普拉的城鎮，或角色死亡）');
    if (op === 'set') {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(z.input), 'value').set;
      setter.call(z.input, String(amount));
      z.input.dispatchEvent(new Event('input', { bubbles: true }));
      return Object.assign(info, { value: z.input.value });
    }
    if (op === 'withdraw') {
      // v0.27.47 自動領錢：倉庫裡要有這麼多；倉庫費從領到的錢裡扣（遊戲規則）
      if (num(z.input.value) !== amount) return fail('金額欄位和要領的金額不同，沒有按「取出」');
      if (info.store == null || amount > info.store) return fail('倉庫的 Zeny 不夠');
      if (wd[0].disabled) return fail('「取出」目前不能按');
      wd[0].click();
      return Object.assign(info, { clicked: true });
    }
    if (num(z.input.value) !== amount) return fail('金額欄位和要存的金額不同，沒有按「存入」');
    if (amount + (info.fee || 0) > info.body) return fail('身上的 Zeny 不夠');
    if (dep[0].disabled) return fail('「存入」目前不能按');
    dep[0].click();
    return Object.assign(info, { clicked: true });
  }
  return fail('未知的操作');
})
);
  async function bankDeposit(keep, below) {
    below = below || 0;
    if (busy) return `正在${busy}，請稍候`;
    busy = '存錢';
    let prevPage = null, prevTab = null, close = false;
    try {
      let info = null;
      for (let i = 0; i < 20; i++) { info = BANK('info'); if (!info.ok || info.state !== 'loading') break; await sleep(500); }
      if (!info.ok) return info.error || '讀不到遊戲畫面';
      if (info.state !== 'ready') return '讀不到城鎮名單（逾時）';
      if (info.live !== 'live') return '遊戲畫面暫停中，沒有存';
      if (info.zeny == null) return '讀不到身上的 Zeny';
      const withdraw = below > 0 && info.zeny < below && info.zeny < keep;
      if (info.zeny <= keep && !withdraw) return below > 0 ? `身上 ${info.zeny.toLocaleString()}，在 ${below.toLocaleString()}～${keep.toLocaleString()} 之間，不用存也不用領` : `身上 ${info.zeny.toLocaleString()}，沒有超過保留的 ${keep.toLocaleString()}`;
      if (info.town !== true) return `在【${info.map || '?'}】，不是城鎮，沒有存`;
      for (let step = 0; ; step++) {
        const o = BANK('open');
        if (!o.ok) return '打不開倉庫：' + o.error;
        prevPage = prevPage || o.prevPage || null; prevTab = prevTab || o.prevTab || null; if (o.close) close = true;
        if (o.step === 'done') break;
        if (step >= 20) return '打不開倉庫：畫面一直沒有變化';
        await sleep(400);
      }
      let rd = null;
      for (let i = 0; i < 25; i++) { rd = BANK('read'); if (!rd.ok || rd.state === 'ready') break; await sleep(400); }
      if (!rd.ok) return rd.error;
      if (rd.state !== 'ready') return '倉庫頁沒有出現 Zeny 區塊';
      if (!rd.canUse) return `【${info.map}】這裡不能用倉庫（沒有卡普拉）`;
      const fee = rd.fee || 0;
      if (withdraw) {
        const take = Math.min(Math.max(0, rd.store || 0), Math.max(0, keep - rd.body + fee));
        if (take <= fee) return (rd.store || 0) <= fee ? '倉庫裡沒有錢可以領' : '不用領';
        const sw = BANK('set', { amount: take });
        if (!sw.ok) return sw.error;
        await sleep(400);
        const wd = BANK('withdraw', { amount: take });
        if (!wd.ok) return wd.error;
        for (let i = 0; i < 20; i++) {
          await sleep(400);
          const after = BANK('read');
          if (after.ok && after.body != null && after.body > rd.body) return `已從倉庫領 ${take.toLocaleString()}（倉庫費 ${fee}），身上 ${after.body.toLocaleString()}`;
        }
        return '已按「取出」，但沒有確認到身上的 Zeny 變多，請打開倉庫查看';
      }
      const amount = Math.max(0, rd.body - Math.max(0, keep) - fee);
      if (amount <= 0) return '扣掉保留與倉庫費後不用存';
      const set = BANK('set', { amount });
      if (!set.ok) return set.error;
      await sleep(400);
      const dep = BANK('deposit', { amount });
      if (!dep.ok) return dep.error;
      for (let i = 0; i < 20; i++) {
        await sleep(400);
        const after = BANK('read');
        if (after.ok && after.body != null && after.body < rd.body) return `已存入 ${amount.toLocaleString()}（倉庫費 ${fee}），身上剩 ${after.body.toLocaleString()}`;
      }
      return '已按「存入」，但沒有確認到身上的 Zeny 變少，請打開倉庫查看';
    } catch (e) {
      return '發生錯誤：' + (e && e.message || e);
    } finally {
      for (let i = 0; i < 4; i++) {
        const r = BANK('restore', { prevPage, prevTab, close });
        if (!r.ok || !r.did || r.did === 'none') break;
        if (r.did === 'close') close = false; else { prevPage = null; prevTab = null; }
        await sleep(400);
      }
      busy = '';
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
    storageTab(tab) { return this.act(CRAFT, 'stTab', { tab }); },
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

  // ───────── 🔨 自動精煉：用遊戲內建的「精煉到 +N」（和 Android 版、電腦版相同的流程與檢查） ─────────

  const REFINE = (
// MiniGameBrowser 批次自動精煉 v2：頁面操作（私人版與分享版共用）
// 由 C# 每次呼叫一個動作：scan（唯讀）、select（點選裝備）、wear（穿上）、unequip（卸下）、refine（按一次精煉）、
// toSet（設定遊戲「精煉到 +N」的一個選項）、toRun（按下「精煉到 +N」）。
// 背包支援三種畫面：經典介面的表格、新介面（ui2）的「清單」與「格子」；物品資訊面板三者相同。
// 每個動作都重新以「物品唯一編號（React key）＋完整名稱」定位，不保存任何舊的元素參考。
// 不全域覆寫 window.confirm：只在 refine 點擊按鈕的那一瞬間暫時接手，只接受內容完全相符的那一個確認視窗，結束後立即還原。
// 不讀 Cookie／Storage、不發網路請求、不常駐任何事件監聽或計時器。
((op, a) => {
  'use strict';
  if (location.protocol !== 'https:' || location.hostname !== 'playpq.com' || location.port !== '') return { ok: false, error: '只能在 https://playpq.com/ 使用' };

  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const txt = (el) => (el ? norm(el.textContent) : '');
  const visible = (el) => !!el && el.isConnected && el.getClientRects().length > 0;
  const fail = (error) => ({ ok: false, error });

  // React 元件的 key（網站以物品 uid 作為背包列與物品資訊面板的 key）；只讀取
  const fiberKey = (el, depth) => {
    try {
      const k = Object.keys(el).find((x) => x.startsWith('__reactFiber$'));
      let f = k ? el[k] : null;
      for (let i = 0; f && i <= depth; i++, f = f.return) if (f.key != null) return String(f.key);
    } catch (e) { /* ignore */ }
    return null;
  };

  // 遊戲實際的物品 ID：網站在物品圖示元件的 props 放 itemId（只讀取）。
  // 只看這一列（或這個面板）裡面的元件；找到不只一種 ID 就視為讀不到（null），不猜。
  const itemIdIn = (root) => {
    const ids = new Set();
    try {
      for (const el of [...root.querySelectorAll('*')].slice(0, 60)) {
        const k = Object.keys(el).find((x) => x.startsWith('__reactFiber$'));
        let f = k ? el[k] : null;
        for (let i = 0; f && i < 4; i++, f = f.return) {
          if (typeof f.type === 'string' && f.stateNode && f.stateNode !== el && !root.contains(f.stateNode)) break;
          const v = f.memoizedProps && f.memoizedProps.itemId;
          if (typeof v === 'number' && Number.isInteger(v) && v > 0) ids.add(v);
        }
      }
    } catch (e) { return null; }
    return ids.size === 1 ? [...ids][0] : null;
  };

  // 物品資訊的屬性表格（<td>標籤</td><td>值</td>）：只讀「位置」「武器等級」
  const detailOf = (root) => {
    let position = null, weaponLevel = null;
    for (const tr of root.querySelectorAll('table tr')) {
      const cells = [...tr.children].filter((c) => c.tagName === 'TD');
      if (cells.length !== 2) continue;
      const label = txt(cells[0]), value = txt(cells[1]);
      if (label === '位置' && position === null) position = value;
      if (label === '武器等級' && weaponLevel === null && /^\d{1,2}$/.test(value)) weaponLevel = parseInt(value, 10);
    }
    return { position, weaponLevel };
  };

  const classify = (t) => {
    if (/^一鍵精煉到安全值 \+\d+/.test(t)) return 'safe';
    if (/^批次精煉到安全值（\d+ 件）$/.test(t)) return 'batch';
    if (/^武器精[練煉]（技能/.test(t)) return 'skill';   // 遊戲用字「精練」；也接受「精煉」
    if (/^請\S+精[煉練]$/.test(t)) return 'npc';
    if (/^用\S+精煉（/.test(t)) return 'enriched';
    return 'other';
  };

  // ── 背包列表：經典表格／新介面清單（role=listbox）／新介面格子（role=group），標籤都是「道具」 ──
  function findBag() {
    const found = [];
    for (const t of document.querySelectorAll('table')) {
      const h = txt(t.querySelector('thead'));
      if (visible(t) && h.includes('名稱') && h.includes('數量') && h.includes('分類')) found.push({ layout: 'table', el: t });
    }
    for (const el of document.querySelectorAll('[role="listbox"][aria-label="道具"]')) if (visible(el)) found.push({ layout: 'list', el });
    for (const el of document.querySelectorAll('[role="group"][aria-label="道具"]')) if (visible(el)) found.push({ layout: 'grid', el });
    return found.length === 1 ? found[0] : found.length === 0 ? null : 'many';
  }

  function readTableRows(table) {
    const heads = [...table.querySelectorAll('thead th')].map(txt);
    const iName = heads.indexOf('名稱'), iQty = heads.indexOf('數量'), iCat = heads.indexOf('分類');
    if (iName < 0 || iQty < 0 || iCat < 0) return { error: '背包表格欄位與預期不同' };
    // 多選販售時第一欄是勾選框（th 也會多一欄），因此依表頭位置取值
    const rows = [];
    for (const tr of table.querySelectorAll('tbody > tr')) {
      const cells = [...tr.children];
      if (cells.length !== heads.length) continue;               // 「沒有符合條件的物品」等合併列
      const nameCell = cells[iName];
      const btn = nameCell.querySelector('button');
      if (!btn) continue;
      const category = txt(cells[iCat]);
      const key = fiberKey(tr, 0);
      if (category === '裝備' && key == null) return { error: '無法讀取裝備的唯一編號，為避免選錯裝備已停止' };
      rows.push({
        key: key ?? '',
        text: txt(btn),
        equipped: !!nameCell.querySelector('span[title="裝備中"]'),
        locked: !!nameCell.querySelector('[aria-label="已上鎖"]'),
        category,
        qty: parseInt(txt(cells[iQty]), 10) || 0,
        selected: tr.getAttribute('aria-selected') === 'true',
        itemId: itemIdIn(tr),
        el: tr,
        btn,
      });
    }
    return { rows };
  }

  // 新介面：每一格／每一列的 React key 就是物品唯一編號；畫面不顯示分類（category 回傳空字串）
  function readUi2Rows(bag) {
    const items = bag.layout === 'list'
      ? [...bag.el.children].filter((e) => e.getAttribute('role') === 'option')
      : [...bag.el.children].filter((e) => e.tagName === 'BUTTON');
    const rows = [];
    for (const el of items) {
      const key = fiberKey(el, 0);
      if (key == null) return { error: '無法讀取物品的唯一編號，為避免選錯裝備已停止' };
      let text = '', qty = 1;
      if (bag.layout === 'grid') {
        const names = el.querySelectorAll('.sr-only');
        if (names.length !== 1) return { error: '背包格子的內容與預期不同' };
        text = txt(names[0]);
        const q = [...el.querySelectorAll('span.pointer-events-none')].map(txt).find((t) => /^\d+$/.test(t));
        if (q) qty = parseInt(q, 10);
      } else {
        const nameSpan = el.querySelector('span.truncate');
        if (!nameSpan) return { error: '背包清單的內容與預期不同' };
        text = norm([...nameSpan.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue).join(''));
        const q = [...el.querySelectorAll('span')].map(txt).map((t) => /^×(\d+)$/.exec(t)).find(Boolean);
        if (q) qty = parseInt(q[1], 10);
      }
      if (!text) return { error: '無法讀取物品名稱' };
      rows.push({
        key,
        text,
        equipped: !!el.querySelector('[title="裝備中"]'),
        locked: !!el.querySelector('[aria-label="已上鎖"],[title="已上鎖"]'),
        category: '',
        qty,
        selected: el.getAttribute('aria-selected') === 'true',
        itemId: itemIdIn(el),
        el,
        btn: el,
      });
    }
    return { rows };
  }

  function panelRoot() {
    const legends = [...document.querySelectorAll('.legend')].filter((l) => visible(l) && /^物品資訊/.test(txt(l)));
    return legends.length === 1 ? legends[0].parentElement : legends.length === 0 ? null : 'many';
  }

  // 遊戲內建的「精煉到 +N」（伺服器一次做完）：只讀這一個區塊裡的控制項，以文字辨認，不用索引
  function readTo(root) {
    const regs = [...root.querySelectorAll('[role="region"][aria-label="精煉到指定等級"]')];
    if (regs.length === 0) return null;
    if (regs.length > 1) return { error: '畫面上有多個「精煉到 +N」區塊' };
    const r = regs[0];
    const sels = [...r.querySelectorAll('select[aria-label="目標精煉值"]')];
    if (sels.length !== 1) return { error: '「精煉到 +N」的目標選單與預期不同' };
    const sel = sels[0];
    const labels = [...r.querySelectorAll('label')];
    const ctl = (re, type) => {
      const hit = labels.filter((l) => re.test(txt(l))).map((l) => l.querySelector('input[type="' + type + '"]')).filter(Boolean);
      return hit.length === 1 ? { el: hit[0], checked: !!hit[0].checked, disabled: !!hit[0].disabled, label: txt(hit[0].closest('label')).slice(0, 120) } : hit.length ? 'many' : null;
    };
    const one = ctl(/^只有這一件$/, 'radio'), same = ctl(/^背包裡同一種的全部/, 'radio');
    const worn = ctl(/^穿在身上的 \d+ 件也一起$/, 'checkbox'), safe = ctl(/^只精煉到安全等級（\+\d+/, 'checkbox');
    const enriched = ctl(/^超過安全值的那幾級用/, 'checkbox'), hd = ctl(/^\+\d+ 以上的那幾級用/, 'checkbox'), stop = ctl(/^有一件損壞就停$/, 'checkbox');
    if ([one, same, worn, safe, enriched, hd, stop].includes('many')) return { error: '「精煉到 +N」的選項與預期不同' };
    const btns = [...r.querySelectorAll('button')].filter((b) => /^精煉到 \+\d+（\d+ 件）$/.test(txt(b)));
    if (btns.length > 1) return { error: '「精煉到 +N」按鈕不只一個' };
    const spans = [...r.querySelectorAll('span')].map(txt);
    const status = [...r.querySelectorAll('[role="status"]')].map(txt).join(' / ');
    const safeM = safe ? /^只精煉到安全等級（\+(\d+)/.exec(safe.label) : null;
    return {
      busy: !!sel.disabled,
      target: +sel.value || 0,
      options: [...sel.options].map((o) => +o.value).filter((n) => n > 0),
      scope: one && same ? (same.checked ? 'same' : one.checked ? 'one' : null) : 'one',
      hasScope: !!(one && same),
      worn, safe, enriched, hd, stop,
      safeValue: safeM ? +safeM[1] : null,
      preview: (spans.find((t) => t.startsWith('預覽：')) || '').slice(0, 300),
      cost: (spans.find((t) => /^(最多|平均)會用掉：/.test(t)) || '').slice(0, 300),
      button: btns[0] ? { text: txt(btns[0]), disabled: !!btns[0].disabled, el: btns[0] } : null,
      status: status.slice(0, 300),
      selEl: sel, oneEl: one && one.el, sameEl: same && same.el,
    };
  }

  function readPanel() {
    const root = panelRoot();
    if (root === null) return { panel: null };
    if (root === 'many') return { error: '畫面上有多個物品資訊面板，請只保留一個背包視窗' };
    const titleEl = [...root.querySelectorAll('.font-bold')].find((e) => !e.closest('.xp-sunken'));
    const buttons = [...root.querySelectorAll('button')];
    const exact = (t) => buttons.filter((b) => txt(b) === t);
    const block = [...root.querySelectorAll('.xp-sunken')].find((b) => /^精煉 \+\d+ → \+\d+$/.test(txt(b.firstElementChild)));
    let blockInfo = null;
    if (block) {
      const m = /^精煉 \+(\d+) → \+(\d+)$/.exec(txt(block.firstElementChild));
      const lines = [], btns = [];
      for (const c of block.children) {
        if (c.tagName === 'BUTTON') btns.push({ kind: classify(txt(c)), text: txt(c), disabled: !!c.disabled, el: c });
        else if (txt(c)) lines.push(txt(c));
      }
      blockInfo = { from: +m[1], to: +m[2], lines, buttons: btns };
    }
    const messages = [...root.querySelectorAll('p')].map(txt).filter((t) => /精煉/.test(t) && t.length < 120);
    const wears = exact('裝備'), unequips = exact('卸下');
    if (wears.length > 1 || unequips.length > 1) return { error: '物品資訊中的「裝備／卸下」按鈕與預期不同' };
    const wear = wears[0] || null;
    const detail = detailOf(root);
    const to = readTo(root);
    if (to && to.error) return { error: to.error };
    return {
      panel: {
        key: fiberKey(root, 3),
        title: txt(titleEl),
        lockPressed: buttons.some((b) => txt(b) === '🔓 解鎖'),
        carded: txt(root).includes('已鑲嵌：'),
        hasWear: !!wear,
        wearDisabled: !!(wear && wear.disabled),
        hasUnequip: unequips.length > 0,
        message: messages.join(' / ') || null,
        block: blockInfo,
        wearEl: wear,
        unequipEl: unequips[0] || null,
        position: detail.position,
        weaponLevel: detail.weaponLevel,
        to,
      },
    };
  }

  function resultLog() {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n, count = 0, last = '';
    while ((n = w.nextNode())) {
      const t = n.nodeValue;
      if (t && (t.startsWith('精煉成功！') || t.startsWith('精煉失敗……'))) { count++; last = norm(t).slice(0, 80); }
    }
    return count + '|' + last;
  }

  function scan() {
    const bag = findBag();
    if (bag === 'many') return fail('畫面上有多個背包列表，請只保留一個背包視窗');
    if (!bag) return fail('請先打開背包（道具）畫面');
    // 多選販售時點物品是「勾選販售」而不是查看資訊，必須先結束
    if ([...document.querySelectorAll('button[aria-pressed="true"]')].some((b) => visible(b) && txt(b) === '結束多選')) return fail('請先結束背包的「多選販售」');
    const tl = [...document.querySelectorAll('[role="tablist"]')].find((t) => {
      const names = [...t.querySelectorAll('[role="tab"]')].map(txt);
      return visible(t) && names.includes('全部') && names.includes('裝備') && names.includes('材料');
    });
    if (!tl) return fail('找不到背包的分類分頁');
    const cur = [...tl.querySelectorAll('[role="tab"]')].find((b) => b.getAttribute('aria-selected') === 'true');
    const search = [...document.querySelectorAll('input[placeholder="搜尋物品名稱"]')].find(visible);
    const r = bag.layout === 'table' ? readTableRows(bag.el) : readUi2Rows(bag);
    if (r.error) return fail(r.error);
    const p = readPanel();
    if (p.error) return fail(p.error);
    return { ok: true, layout: bag.layout, rows: r.rows, panel: p.panel, tabOk: !!cur && (txt(cur) === '全部' || txt(cur) === '裝備'), searchText: search ? search.value : '', resultLog: resultLog() };
  }

  const pubCtl = (c) => c && { checked: c.checked, disabled: c.disabled, label: c.label };
  const publicTo = (t) => ({ busy: t.busy, target: t.target, options: t.options, scope: t.scope, hasScope: t.hasScope,
    worn: pubCtl(t.worn), safe: pubCtl(t.safe), enriched: pubCtl(t.enriched), hd: pubCtl(t.hd), stop: pubCtl(t.stop), safeValue: t.safeValue,
    preview: t.preview, cost: t.cost, button: t.button && { text: t.button.text, disabled: t.button.disabled }, status: t.status });

  // 對外回傳時移除 DOM 參考
  const publicState = (s) => !s.ok ? s : ({
    ok: true, error: null, layout: s.layout, tabOk: s.tabOk, searchText: s.searchText, resultLog: s.resultLog,
    rows: s.rows.map(({ el, btn, ...x }) => x),
    panel: s.panel && { ...s.panel, wearEl: undefined, unequipEl: undefined, block: s.panel.block && { ...s.panel.block, buttons: s.panel.block.buttons.map(({ el, ...b }) => b) },
      to: s.panel.to && publicTo(s.panel.to) },
  });

  /** 確認物品資訊面板顯示的是指定那一件（唯一編號＋完整名稱），否則不動作。 */
  function verifySelected(s, key, expectedText) {
    const row = s.rows.find((r) => r.key === key);
    if (!row) return '背包中找不到這件裝備';
    if (row.text !== expectedText) return `裝備名稱已改變（${row.text}）`;
    if (!row.selected || !s.panel) return '物品資訊沒有顯示這件裝備';
    if (s.panel.title !== expectedText) return '物品資訊顯示的不是這件裝備';
    if (s.panel.key != null && s.panel.key !== key) return '物品資訊的唯一編號不符';
    return null;
  }

  const s = scan();
  if (op === 'scan') return publicState(s);
  if (!s.ok) return s;

  if (op === 'select') {
    const row = s.rows.find((r) => r.key === String(a.key));
    if (!row) return fail('背包中找不到這件裝備');
    row.btn.click();
    return { ok: true };
  }

  if (op === 'wear') {
    const bad = verifySelected(s, String(a.key), String(a.expectedText));
    if (bad) return fail(bad + '，已停止');
    const btn = s.panel.wearEl;
    if (!btn || btn.disabled) return fail('找不到可以按的「裝備」按鈕');
    btn.click();
    return { ok: true };
  }

  if (op === 'unequip') {
    const bad = verifySelected(s, String(a.key), String(a.expectedText));
    if (bad) return fail(bad + '，已停止');
    const btn = s.panel.unequipEl;
    if (!btn || btn.disabled) return fail('找不到可以按的「卸下」按鈕');
    btn.click();
    return { ok: true };
  }

  if (op === 'refine') {
    const bad = verifySelected(s, String(a.key), String(a.expectedText));
    if (bad) return fail(bad + '，已停止');
    const block = s.panel.block;
    const matches = block ? block.buttons.filter((b) => b.kind === a.kind) : [];
    if (matches.length !== 1) return fail('找不到唯一的精煉按鈕，已停止');
    const btn = matches[0].el;
    if (btn.disabled) return fail('精煉按鈕目前無法按下');
    if (a.buttonText != null && matches[0].text !== String(a.buttonText)) return fail('精煉按鈕的文字已改變，已停止');
    const reject = Array.isArray(a.reject) ? a.reject.map(String) : [];
    const esc = String(a.material).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const materialRe = new RegExp('(^|[\\s、，])' + esc + ' ×\\d');
    const original = window.confirm;
    let asked = false, accepted = false, message = '', why = null;
    window.confirm = function (m) {
      if (asked) return false;                         // 同一次點擊只處理第一個確認視窗
      asked = true;
      message = String(m);
      const hit = reject.find((x) => x && message.includes(x));
      why = message.split('\n')[0] !== a.firstLine ? 'firstLine'
        : !materialRe.test(message) ? 'material'
        : a.requireSure && !message.includes('一定成功') ? 'sure'
        : hit != null ? hit : null;
      accepted = why === null;
      return accepted;
    };
    try { btn.click(); } finally { window.confirm = original; }
    return { ok: true, asked, accepted, why, message: message.split('\n')[0].slice(0, 120) };
  }

  // 「精煉到 +N」：一次只改一個選項（遊戲每改一次會重新畫面），由呼叫端重新讀取確認
  if (op === 'toSet') {
    const bad = verifySelected(s, String(a.key), String(a.expectedText));
    if (bad) return fail(bad + '，已停止');
    const t = s.panel.to;
    if (!t) return fail('物品資訊中沒有「精煉到 +N」');
    if (t.busy) return fail('「精煉到 +N」正在執行中');
    const f = String(a.field);
    if (f === 'target') {
      const v = Number(a.value);
      if (!Number.isInteger(v) || !t.options.includes(v)) return fail('目標選單中沒有 +' + a.value);
      if (t.target === v) return { ok: true, changed: false };
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(t.selEl, String(v));
      t.selEl.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, changed: true };
    }
    if (f === 'scope') {
      const want = String(a.value);
      if (want !== 'one' && want !== 'same') return fail('範圍不正確');
      if (t.scope === want) return { ok: true, changed: false };
      const el = want === 'same' ? t.sameEl : t.oneEl;
      if (!el || el.disabled) return fail('找不到「' + (want === 'same' ? '背包裡同一種的全部' : '只有這一件') + '」選項');
      el.click();
      return { ok: true, changed: true };
    }
    if (['worn', 'safe', 'enriched', 'hd', 'stop'].includes(f)) {
      const c = t[f];
      const want = a.value === true;
      if (!c) return want ? fail('畫面沒有這個選項') : { ok: true, changed: false };
      if (c.checked === want) return { ok: true, changed: false };
      if (c.disabled) return fail('選項目前無法變更');
      c.el.click();
      return { ok: true, changed: true };
    }
    return fail('不支援的選項');
  }

  if (op === 'toRun') {
    const bad = verifySelected(s, String(a.key), String(a.expectedText));
    if (bad) return fail(bad + '，已停止');
    const t = s.panel.to;
    if (!t || !t.button) return fail('物品資訊中沒有「精煉到 +N」按鈕');
    if (t.busy) return fail('「精煉到 +N」正在執行中');
    if (t.button.text !== String(a.buttonText)) return fail('「精煉到 +N」按鈕的文字已改變（' + t.button.text + '），已停止');
    if (t.button.disabled) return fail('「精煉到 +N」按鈕目前無法按下（材料或 Zeny 不足？）');
    const must = Array.isArray(a.mustInclude) ? a.mustInclude.map(String) : [];
    const forbid = Array.isArray(a.mustExclude) ? a.mustExclude.map(String) : [];
    const original = window.confirm;
    let asked = false, accepted = false, message = '', why = null;
    window.confirm = function (m) {
      if (asked) return false;
      asked = true;
      message = String(m);
      const miss = must.find((x) => x && !message.includes(x));
      const bad2 = forbid.find((x) => x && message.includes(x));
      why = !message.split('\n')[0].startsWith(String(a.firstLine)) ? 'firstLine'
        : a.requireSure && !message.includes('每一次都一定成功') ? 'sure'
        : miss != null ? 'missing:' + miss
        : bad2 != null ? 'unexpected:' + bad2 : null;
      accepted = why === null;
      return accepted;
    };
    try { t.button.el.click(); } finally { window.confirm = original; }
    return { ok: true, asked, accepted, why, message: message.split('\n')[0].slice(0, 160) };
  }

  return fail('未知的操作');
})
);
  const RT = (() => {
    const WS = /[ \t\n\x0B\f\r]+/g;
    const KNOWN_MATERIALS = ['強化武器金屬-級數一', '強化武器金屬-級數二', '濃縮神之金屬', '濃縮鋁', '神之金屬', '鋁'];
    const normalize = (s) => String(s == null ? '' : s).replace(WS, ' ').trim();
    const PLUS = /^\+(\d{1,2}) (.+)$/, SLOT = /^(.+) \[\d\]$/;
    function parseDisplay(text) {
      let t = normalize(text);
      if (t.startsWith('[E] ')) t = t.slice(4);
      let plus = 0;
      const m = PLUS.exec(t);
      if (m) { plus = +m[1]; t = m[2]; }
      return { plus, name: t, broken: t.endsWith('（損壞）'), unidentified: t.includes('（未鑑定）') };
    }
    const normalizeInputName = (input) => { const t = normalize(input); const m = PLUS.exec(t); return m ? m[2] : t; };
    const nameEquals = (display, input) => parseDisplay(display).name === input;
    function validateInputName(name) {
      if (!name) return '請輸入或從清單選擇完整的裝備名稱';
      if (name.length > 60) return '裝備名稱過長';
      if (/[\u0000-\u001f\u007f-\u009f<>]/.test(name)) return '裝備名稱格式不正確';
      return null;
    }
    function slotVariantsOf(input, names) {
      if (input.includes('[')) return [];
      return [...new Set(names.filter((n) => { const m = SLOT.exec(n); return m && m[1] === input; }))].sort();
    }
    function parseBlock(block, msg) {
      const all = normalize([...((block && block.lines) || []), ...((block && block.buttons) || []).map((b) => b.text), msg || ''].join(' '));
      return { needTown: all.includes('精煉要在有精煉服務的城鎮進行'), materialUnavailable: all.includes('目前尚未開放取得'),
        notRefinable: all.includes('這件裝備不能精煉'), lockedMessage: all.includes('已上鎖的裝備不能精煉') };
    }
    const TO_BTN = /^精煉到 \+(\d+)（(\d+) 件）$/;
    const parseToButton = (text) => { const m = TO_BTN.exec(normalize(text)); return m ? [+m[1], +m[2]] : null; };
    function parseCost(text) {
      let t = normalize(text);
      const i = t.indexOf('：'); if (i >= 0) t = t.slice(i + 1);
      const re = /([^、（：]+?) (?:×([\d,]+)|([\d,]+(?:\.\d+)?) 個)（持有 ([\d,]+)）/g;
      const out = []; let m;
      while ((m = re.exec(t))) {
        const q = parseFloat((m[2] || m[3]).replace(/,/g, ''));
        const name = m[1].trim().replace(/^、+/, '');
        if (!name.endsWith('Zeny')) out.push({ name, need: Math.ceil(q - 1e-9), held: +m[4].replace(/,/g, '') });
      }
      return out;
    }
    const toFirstLine = (target, name, count) => `精煉到 +${target}：${name} ${count} 件（`;
    return { KNOWN_MATERIALS, normalize, parseDisplay, normalizeInputName, nameEquals, validateInputName, slotVariantsOf, parseBlock, parseToButton, parseCost, toFirstLine };
  })();

  function refineValidate(o) {
    const bad = RT.validateInputName(RT.normalizeInputName(o.equipName));
    if (bad) return bad;
    if (!(Number.isInteger(o.targetPlus) && o.targetPlus >= 1 && o.targetPlus <= 10)) return '目標精煉值需為 +1～+10（遊戲「精煉到 +N」最高 +10）';
    if (o.onlySafe && (o.enriched || o.hd)) return '濃縮／高濃縮只用在超過安全值的精煉，請取消「只精煉到安全值」或取消濃縮選項';
    if (!(o.storageMax >= 1 && o.storageMax <= 100)) return '一次從倉庫領取的件數要在 1～100 之間';
    if (!(o.refillBatch >= 1 && o.refillBatch <= 1000)) return '每次補充的材料數量要在 1～1000 之間';
    return null;
  }

  /** 背包精煉操作（refine_ops.js；每次呼叫一個動作）。 */
  const refPage = {
    call(op, args) { let r; try { r = REFINE(op, args || {}); } catch (e) { r = null; } return r && typeof r === 'object' ? r : null; },
    scan() {
      const o = this.call('scan');
      if (!o) return { ok: false, error: '頁面已切換或無法讀取' };
      if (o.ok !== true) return { ok: false, error: o.error || '無法讀取背包' };
      const rows = (o.rows || []).map((r) => ({ key: String(r.key || ''), text: String(r.text || ''), equipped: !!r.equipped, locked: !!r.locked,
        category: String(r.category || ''), qty: +r.qty || 0, selected: !!r.selected }));
      return { ok: true, tabOk: !!o.tabOk, searchText: o.searchText || '', rows, panel: o.panel || null, row(k) { return this.rows.find((r) => r.key === k) || null; } };
    },
    act(op, args) {
      const o = this.call(op, args);
      if (!o) return { ok: false, error: '頁面已切換或無法執行' };
      return { ok: o.ok === true, error: o.error || null, asked: !!o.asked, accepted: !!o.accepted, message: o.message || '', why: o.why || null };
    },
    select(key) { return this.act('select', { key }); },
    toSet(key, text, field, value) { return this.act('toSet', { key, expectedText: text, field, value }); },
    toRun(key, text, buttonText, firstLine, requireSure, mustInclude, mustExclude) {
      return this.act('toRun', { key, expectedText: text, buttonText, firstLine, requireSure, mustInclude: mustInclude || [], mustExclude: mustExclude || [] });
    },
  };

  function makeRefineEngine(log, publish) {
    const POLL = 150, GAP = 250, SELECT = 5000, START = 8000, RUN = 180000, MAX_PRESSES = 40, MAX_CYCLES = 500;
    const EQUIPMENT_TABS = ['武器', '盾牌', '頭飾', '鎧甲', '披肩', '鞋子'];
    const isEquipRow = (r) => r.category === '裝備' || r.category === '';
    const looksLikeEquipment = (r) => r.category === '裝備' || (r.category === '' && r.qty <= 1 && !RT.KNOWN_MATERIALS.includes(RT.parseDisplay(r.text).name));
    const panelShows = (s, row) => !!s.panel && row.selected && s.panel.title === row.text && (s.panel.key == null || s.panel.key === row.key);
    const plusOf = (r) => RT.parseDisplay(r.text).plus;
    function candidates(st, name) {
      return st.rows.filter((r) => { const p = RT.parseDisplay(r.text); return isEquipRow(r) && p.name === name && !r.locked && !r.equipped && !p.broken && !p.unidentified; });
    }
    const E = { running: false, stats: null };
    let stop = false, opt = null, name = '', knownSafe = null, layout = 'classic';
    const seen = new Set();
    const pub = () => publish(E.stats);
    const limit = () => opt.onlySafe && knownSafe != null ? Math.min(opt.targetPlus, knownSafe) : opt.targetPlus;

    async function scanChecked() {
      const st = refPage.scan();
      if (!st.ok) throw new Abort(st.error || '無法讀取背包，已停止');
      if (!st.tabOk) throw new Abort('請把背包分頁切到「全部」或「裝備」');
      if (st.searchText) throw new Abort('請先清空背包的搜尋框');
      return st;
    }
    async function waitFor(timeout, pred) {
      for (let waited = 0; ; waited += POLL) {
        const st = refPage.scan();
        if (st.ok && pred(st)) return st;
        if (waited >= timeout) return null;
        await sleep(POLL);
      }
    }

    async function runCore() {
      const bad = refineValidate(opt);
      if (bad) return bad;
      name = RT.normalizeInputName(opt.equipName);
      log(`目標 +${opt.targetPlus}` + (opt.onlySafe ? '（只到安全值）' : '（超過安全值' + (opt.hd ? '，+高濃縮' : '') + (opt.enriched ? '，+濃縮' : '') + (opt.stopOnBreak ? '，有一件損壞就停' : '') + '）') + '；使用遊戲的「精煉到 +N」');
      if (opt.fromStorage) await withdrawEquipment(); else await backToBag();
      const st = await scanChecked();
      const equipRows = st.rows.filter(isEquipRow);
      if (!equipRows.some((r) => RT.nameEquals(r.text, name))) {
        const v = RT.slotVariantsOf(name, equipRows.map((r) => RT.parseDisplay(r.text).name));
        return v.length ? `背包中的實際名稱含插槽數（${v.join('、')}），請從清單選擇完整名稱` : `背包中找不到名稱完全相同的【${name}】`;
      }
      const worn = equipRows.filter((r) => r.equipped && RT.nameEquals(r.text, name)).length;
      const locked = equipRows.filter((r) => r.locked && RT.nameEquals(r.text, name)).length;
      if (worn) log(`穿在身上的 ${worn} 件不處理（只精煉背包裡的）`);
      if (locked) log(`已上鎖的 ${locked} 件不處理`);
      if (!candidates(st, name).length) return `沒有可以精煉的【${name}】（都穿在身上、已上鎖、損壞或未鑑定）`;
      let r = await refinePhase();
      if (r) return r;
      if (!(opt.fromStorage && opt.storeBack)) {
        if (opt.fromStorage) log('提示：同時勾選「精煉完成的存回倉庫」，才會一批一批繼續從倉庫領取精煉');
        return finishSummary();
      }
      for (let cycle = 2; ; cycle++) {
        if (stop) return '使用者停止';
        if (cycle > MAX_CYCLES) return finishSummary() + `；已連續處理 ${MAX_CYCLES} 批，先停止`;
        await storeFinished();
        if (stop) return '使用者停止';
        if ((await withdrawEquipment()) === 0) return finishSummary() + `；倉庫裡已沒有要精煉的【${name}】`;
        log(`── 第 ${cycle} 批 ──`);
        const mark = E.stats.raised + E.stats.destroyed;
        r = await refinePhase();
        if (r) return r;
        if (E.stats.raised + E.stats.destroyed === mark) return finishSummary() + '；這一批沒有任何精煉進展，停止循環（避免重複領取同樣的裝備）';
      }
    }

    function finishSummary() {
      const parts = [`按了 ${E.stats.presses} 次「精煉到 +N」`, `${E.stats.reached} 件次到達 +${limit()}`];
      if (opt.onlySafe && knownSafe != null && opt.targetPlus > knownSafe) parts.push(`只到安全值 +${knownSafe}`);
      parts.push(`損壞 ${E.stats.destroyed} 件`);
      return '完成：' + parts.join('；');
    }

    async function refinePhase() {
      let presses = 0, zero = 0;
      for (;;) {
        if (stop) return '使用者停止';
        const st = await scanChecked();
        const cands = candidates(st, name);
        cands.forEach((c) => seen.add(c.key));
        E.stats.found = seen.size;
        const below = cands.filter((c) => plusOf(c) < limit());
        pub();
        if (!below.length) { log(`背包裡的【${name}】都已到 +${limit()}`); return null; }
        if (++presses > MAX_PRESSES) throw new Abort(`已經按了 ${MAX_PRESSES} 次還沒做完，先停止`);
        const anchor = below.slice().sort((a, b) => plusOf(a) - plusOf(b) || st.rows.indexOf(a) - st.rows.indexOf(b))[0];
        const { row, to } = await selectAndRead(anchor);
        if (to.safeValue != null && knownSafe !== to.safeValue) { knownSafe = to.safeValue; log(`安全值：+${knownSafe}`); }
        if (plusOf(row) >= limit()) continue;
        const cur = await configure(row, to);
        const btn = RT.parseToButton(cur.button && cur.button.text);
        if (!btn) throw new Abort(`讀不到「精煉到 +N」按鈕（${(cur.button && cur.button.text) || '沒有按鈕'}），已停止`);
        const [lv, n] = btn;
        if (lv !== limit()) throw new Abort(`「精煉到 +N」按鈕是 +${lv}，與預期的 +${limit()} 不同，已停止`);
        const expected = candidates(await scanChecked(), name).filter((c) => plusOf(c) < lv);
        if (n === 0) { if (++zero > 2) throw new Abort('遊戲顯示沒有要精煉的（0 件），已停止'); continue; }
        if (n > expected.length) throw new Abort(`遊戲要精煉 ${n} 件，比背包中名稱完全相同、未上鎖、沒穿在身上的 ${expected.length} 件還多（可能有看不出差異的同種裝備），為避免精煉到別的裝備已停止`);
        if (n < expected.length) log(`遊戲這次處理 ${n} 件（另 ${expected.length - n} 件和這一件不完全相同，例如卡片不同，或這隻角色穿不上不能超過安全值）`);
        if (await refillFor(cur)) continue;
        if (cur.button.disabled) throw new Abort(`「${cur.button.text}」目前無法按下（材料或 Zeny 不足），已停止`);
        const risky = lv > (knownSafe == null ? lv : knownSafe);
        const before = await scanChecked();
        const beforeMap = new Map(before.rows.filter((r) => r.key).map((r) => [r.key, r]));
        const targets = new Set(expected.map((c) => c.key));
        log(`精煉到 +${lv}：【${name}】${n} 件` + (cur.cost ? `（${cur.cost}）` : '') + (risky ? '⚠ 超過安全值，失敗會損壞' : ''));
        await sleep(GAP);
        const must = [];
        if (risky && opt.hd) must.push('高濃縮');
        if (risky && opt.stopOnBreak && !opt.hd) must.push('有一件損壞就停止');
        const res = refPage.toRun(row.key, row.text, cur.button.text, RT.toFirstLine(cur.target, RT.parseDisplay(row.text).name, n), !risky, must, risky ? [] : ['超過安全值']);
        if (!res.ok) throw new Abort(res.error || '按下「精煉到 +N」失敗，已停止');
        if (!res.asked) throw new Abort('按下後沒有出現確認視窗，畫面可能已改變，已停止');
        if (!res.accepted) throw new Abort(`確認視窗內容與預期不符，已取消並停止（${res.message}）`);
        E.stats.presses++;
        E.stats.waiting = true; pub();
        const after = await waitDone(beforeMap);
        E.stats.waiting = false;
        const v = verify(beforeMap, after, targets);
        pub();
        if (v.destroyed > 0 && opt.stopOnBreak) return `有裝備損壞（${v.destroyed} 件），依設定停止`;
        if (v.raised === 0 && v.destroyed === 0) throw new Abort('按下「精煉到 +N」後背包沒有任何變化（材料或 Zeny 用完？），已停止');
      }
    }

    async function selectAndRead(anchor) {
      let st = await scanChecked();
      let row = st.row(anchor.key);
      if (!row) throw new Abort(`背包中已找不到【${anchor.text}】，已停止`);
      if (!panelShows(st, row)) {
        await sleep(GAP);
        const r = refPage.select(row.key);
        if (!r.ok) throw new Abort(r.error || '無法點選裝備，已停止');
        st = await waitFor(SELECT, (s) => { const x = s.row(anchor.key); return !!x && panelShows(s, x); });
        if (!st) throw new Abort(`點選【${anchor.text}】後物品資訊沒有顯示這一件，已停止`);
        row = st.row(anchor.key);
      }
      if (!RT.nameEquals(row.text, name)) throw new Abort(`裝備名稱與指定的【${name}】不一致（${row.text}），已停止`);
      const panel = st.panel, to = panel.to;
      if (!to) {
        const info = RT.parseBlock(panel.block, panel.message);
        throw new Abort(info.needTown || String(panel.message || '').includes('城鎮') ? '要在有精煉服務的城鎮才能用「精煉到 +N」，已停止'
          : info.materialUnavailable ? '畫面顯示精煉材料目前尚未開放取得，已停止'
          : info.notRefinable ? `【${name}】不能精煉`
          : panel.lockPressed || info.lockedMessage ? `【${row.text}】已上鎖`
          : '物品資訊中沒有「精煉到 +N」（不在精煉城鎮、這種裝備不能精煉，或遊戲畫面已改版），已停止');
      }
      return { row, to };
    }

    async function configure(row, first) {
      let to = first;
      async function set(field, value, done) {
        if (done(to)) return;
        await sleep(GAP);
        const r = refPage.toSet(row.key, row.text, field, value);
        if (!r.ok) throw new Abort(`設定「精煉到 +N」失敗：${r.error}`);
        let s = await waitFor(SELECT, (x) => !!(x.panel && x.panel.to && done(x.panel.to)));
        if (!s) throw new Abort('設定「精煉到 +N」後畫面沒有變成預期的樣子，已停止');
        await sleep(GAP);   // 等遊戲重新畫完（新出現的選項），再讀一次
        s = await waitFor(SELECT, (x) => !!(x.panel && x.panel.to && done(x.panel.to)));
        if (!s) throw new Abort('設定「精煉到 +N」後畫面沒有變成預期的樣子，已停止');
        to = s.panel.to;
      }
      const ck = (c) => !!(c && c.checked);
      if (!to.options.includes(opt.targetPlus)) throw new Abort(`目標選單沒有 +${opt.targetPlus}，已停止`);
      await set('target', opt.targetPlus, (t) => t.target === opt.targetPlus);
      if (to.hasScope) await set('scope', 'same', (t) => t.scope === 'same');
      if (to.worn) await set('worn', false, (t) => !ck(t.worn));
      if (to.safe) await set('safe', opt.onlySafe, (t) => ck(t.safe) === opt.onlySafe);
      if (to.safeValue != null) knownSafe = to.safeValue;
      if (to.safe && !opt.onlySafe) {
        if (opt.enriched) { if (!to.enriched) throw new Abort('勾選了「濃縮礦石」，但遊戲沒有提供（背包沒有濃縮礦石？），已停止'); await set('enriched', true, (t) => ck(t.enriched)); }
        else if (to.enriched) await set('enriched', false, (t) => !ck(t.enriched));
        if (opt.hd) { if (!to.hd) throw new Abort('勾選了「高濃縮」，但遊戲沒有提供（背包沒有高濃縮礦石，或目標沒超過可用等級？），已停止'); await set('hd', true, (t) => ck(t.hd)); }
        else if (to.hd) await set('hd', false, (t) => !ck(t.hd));
        if (to.stop) await set('stop', opt.stopOnBreak, (t) => ck(t.stop) === opt.stopOnBreak);
        else if (opt.stopOnBreak) throw new Abort('找不到「有一件損壞就停」選項，已停止');
      }
      if (to.busy) throw new Abort('「精煉到 +N」正在執行中，已停止');
      return to;
    }

    async function refillFor(to) {
      const short = RT.parseCost(to.cost).filter((c) => c.need > c.held);
      if (!short.length) return false;
      if (!opt.refillMaterial) { log('⚠ 材料不夠全部做完：' + short.map((c) => `${c.name} 需要 ${c.need}、持有 ${c.held}`).join('、') + '（遊戲會做到材料用完為止）'); return false; }
      let any = false;
      for (const c of short) if (await refill(c.name, c.need - c.held)) any = true;
      return any;
    }

    async function waitDone(before) {
      for (let waited = 0; waited < START; waited += POLL) {
        const s = refPage.scan();
        if (s.ok) {
          const keyed = s.rows.filter((r) => r.key);
          const changed = keyed.length !== before.size || keyed.some((r) => !before.has(r.key) || before.get(r.key).text !== r.text);
          if ((s.panel && s.panel.to && s.panel.to.busy) || changed) break;
        }
        await sleep(POLL);
      }
      for (let waited = 0; ; waited += POLL * 2) {
        const s = refPage.scan();
        if (s.ok && !(s.panel && s.panel.to && s.panel.to.busy)) {
          await sleep(GAP);
          const s2 = refPage.scan();
          if (s2.ok && !(s2.panel && s2.panel.to && s2.panel.to.busy)) {
            if (s2.panel && s2.panel.to && s2.panel.to.status) log('遊戲：' + s2.panel.to.status);
            return s2;
          }
        }
        if (waited >= RUN) throw new Abort(`等待「精煉到 +N」結果超過 ${RUN / 60000} 分鐘，為避免重複精煉已停止`);
        await sleep(POLL * 2);
      }
    }

    function verify(before, after, targets) {
      if (!after.ok) throw new Abort('精煉後無法讀取背包，已停止');
      const collateral = [];
      let raised = 0, destroyed = 0, reached = 0;
      for (const [k, b] of before) {
        const r = after.row(k);
        if (targets.has(k)) {
          if (!r) { destroyed++; log('❌ 損壞消失：' + b.text); continue; }
          const pb = RT.parseDisplay(b.text), pa = RT.parseDisplay(r.text);
          if (pa.name !== name) { collateral.push(`${b.text} → ${r.text}`); continue; }
          if (pa.plus > pb.plus) raised++;
          if (pa.plus < pb.plus) log(`⚠ 精煉值下降：${b.text} → ${r.text}`);
          if (pa.plus >= limit()) reached++;
          continue;
        }
        const bn = RT.parseDisplay(b.text).name;
        if (!looksLikeEquipment(b) || (b.category === '' && /金屬|礦石|鋁/.test(bn))) continue;
        if (!r) collateral.push(b.text + '（消失）'); else if (r.text !== b.text) collateral.push(`${b.text} → ${r.text}`);
      }
      E.stats.raised += raised; E.stats.destroyed += destroyed; E.stats.reached += reached;
      const lv = new Map();
      for (const r of after.rows.filter((x) => targets.has(x.key))) lv.set(plusOf(r), (lv.get(plusOf(r)) || 0) + 1);
      log(`✅ 這一批：提升 ${raised} 件、損壞 ${destroyed} 件；目前 ${[...lv].sort((a, b) => a[0] - b[0]).map(([p, c]) => `+${p}×${c}`).join('、') || '—'}`);
      if (collateral.length) throw new Abort('⚠ 精煉後有指定以外的裝備改變，已停止：' + collateral.slice(0, 5).join('、'));
      return { raised, destroyed };
    }

    // ── 倉庫（和自動寄信相同的倉庫操作） ──
    async function go(p) {
      for (let i = 0; i < 8; i++) {
        const st = page.status();
        if (!st.ok) throw new Abort(st.error || '無法讀取遊戲狀態，已停止');
        layout = st.layout; page.layout = layout;
        if (st.isOn(p)) return;
        const r = page.nav(p);
        if (!r.ok) throw new Abort(r.error || '切換頁面失敗，已停止');
        await sleep(GAP);
      }
      throw new Abort(p === 'storage' ? '無法打開倉庫頁面，已停止' : '無法回到背包頁面，已停止');
    }
    async function waitStorage(what, ok, timeout = 15000) {
      for (let waited = 0; ; waited += POLL) {
        const s = page.storage();
        if (!s.ok) throw new Abort(s.error || '無法讀取倉庫，已停止');
        if (ok(s)) return s;
        if (waited >= timeout) throw new Abort(`${what}逾時，已停止`);
        await sleep(POLL);
      }
    }
    async function storagePage() {
      await go('storage');
      let s = await waitStorage('讀取倉庫', (x) => !x.loading);
      if (s.dialogOpen) throw new Abort('倉庫的數量對話框還開著，請先關閉，已停止');
      if (!s.canUse) throw new Abort('這裡不能使用倉庫（要在有卡普拉服務的城鎮），已停止');
      if (s.query || !s.tabAll) {
        const r = page.storageFilter('');
        if (!r.ok) throw new Abort(r.error || '無法清除倉庫搜尋，已停止');
        s = await waitStorage('清除倉庫搜尋', (x) => !x.loading && !x.query && x.tabAll);
      }
      if (s.withdraw.some((x) => x.checked) || s.deposit.some((x) => x.checked)) throw new Abort('倉庫中有已勾選的物品，請先按「全部取消」，已停止');
      return s;
    }
    async function backToBag() {
      await go('inventory');
      if (!(await waitFor(SELECT, () => true))) throw new Abort('回到背包後讀不到背包畫面，已停止');
    }
    const sideRows = (s, side) => side === 'deposit' ? s.deposit : s.withdraw;
    const sideQty = (s, side, key) => sideRows(s, side).filter((r) => r.key === key).reduce((a, r) => a + r.qty, 0);
    async function pick(side, row, qty) {
      if (layout === 'float') {
        for (let i = 0; i < 8; i++) {
          const s = page.storage();
          if (!s.ok) throw new Abort(s.error || '無法讀取倉庫，已停止');
          const cur = sideRows(s, side).find((r) => r.key === row.key);
          if (!cur) throw new Abort(`倉庫畫面中找不到【${row.name}】，已停止`);
          if (cur.checked && cur.inputQty === qty && !s.dialogOpen) return;
          await sleep(GAP);
          const r = page.storagePick(side, row.key, row.name, qty);
          if (!r.ok) throw new Abort(`選取【${row.name}】失敗：${r.error}`);
          await sleep(POLL);
        }
        throw new Abort(`無法把【${row.name}】的數量設定為 ${qty}，已停止`);
      }
      const c = page.storageCheck(side, row.key, row.name);
      if (!c.ok) throw new Abort(`勾選【${row.name}】失敗：${c.error}`);
      const s1 = await waitStorage(`勾選【${row.name}】`, (s) => sideRows(s, side).some((r) => r.key === row.key && r.checked), SELECT);
      const cr = sideRows(s1, side).find((r) => r.key === row.key);
      if (qty < cr.qty) {
        const q = page.storageQty(side, row.key, row.name, qty);
        if (!q.ok) throw new Abort(`設定【${row.name}】的數量失敗：${q.error}`);
        await waitStorage(`設定【${row.name}】的數量`, (s) => sideRows(s, side).some((r) => r.key === row.key && r.inputQty === qty), SELECT);
      }
    }
    async function move(side, picks) {
      for (const [row, qty] of picks) await pick(side, row, qty);
      const r = page.storageRun(side, picks.map((p) => p[0].key));
      const verb = side === 'deposit' ? '存入' : '取出';
      if (!r.ok) throw new Abort(`倉庫${verb}失敗：${r.error}`);
      let res;
      try { res = await waitStorage('等待倉庫結果', (s) => !s.loading && picks.every(([row, q]) => sideQty(s, side, row.key) <= row.qty - q)); }
      catch (e) { throw new Abort(`按下「${verb}」後數量沒有變化（可能是背包格數、負重或 Zeny 不夠付倉庫費），已停止`); }
      for (const [row, q] of picks) {
        const moved = row.qty - sideQty(res, side, row.key);
        if (moved !== q) throw new Abort(`【${row.name}】${verb}了 ${moved}，與預期的 ${q} 不同，已停止`);
      }
    }
    async function withdrawEquipment() {
      const lim = limit();
      const stg = await storagePage();
      const picks = stg.withdraw.filter((r) => r.qty > 0 && !r.locked).map((r) => [r, RT.parseDisplay(r.name)])
        .filter(([, p]) => p.name === name && !p.broken && !p.unidentified && p.plus < lim)
        .sort((a, b) => b[1].plus - a[1].plus).slice(0, opt.storageMax).map(([r]) => [r, 1]);
      if (!picks.length) { log(`倉庫中沒有還沒到 +${lim} 的【${name}】（上鎖、損壞、未鑑定的不領）`); await backToBag(); return 0; }
      log(`📦 從倉庫領出【${name}】${picks.length} 件：${picks.map((p) => p[0].name).join('、')}`);
      await move('withdraw', picks);
      E.stats.withdrawn += picks.length; pub();
      await backToBag();
      return picks.length;
    }
    async function refill(material, missing) {
      if (!opt.refillMaterial) return false;
      const want = Math.max(missing, opt.refillBatch);
      const stg = await storagePage();
      const rows = stg.withdraw.filter((r) => r.name === material && !r.locked && r.qty > 0);
      const avail = rows.reduce((a, r) => a + r.qty, 0);
      if (avail <= 0) { log(`倉庫裡也沒有【${material}】`); await backToBag(); return false; }
      const picks = [];
      let left = Math.min(want, avail);
      for (const r of rows) { if (left <= 0) break; const take = Math.min(left, r.qty); picks.push([r, take]); left -= take; }
      const total = picks.reduce((a, p) => a + p[1], 0);
      log(`📦 從倉庫補充【${material}】×${total}（倉庫原有 ${nf(avail)}）`);
      await move('withdraw', picks);
      E.stats.refilled += total; pub();
      await backToBag();
      return true;
    }
    async function storeFinished() {
      const bag = refPage.scan();
      if (!bag.ok) { log('存回倉庫：無法讀取背包，未存回'); return; }
      const done = candidates(bag, name).filter((r) => seen.has(r.key) && plusOf(r) >= limit());
      if (!done.length) { if (E.stats.stored === 0) log('存回倉庫：沒有精煉完成、沒穿在身上的裝備'); return; }
      const stg = await storagePage();
      const picks = [];
      for (const b of done) {
        const dep = stg.deposit.find((r) => r.key === b.key);
        if (!dep || dep.name !== b.text) { log(`存回倉庫：倉庫頁的背包清單找不到【${b.text}】，這件留在背包`); continue; }
        picks.push([dep, 1]);
      }
      if (picks.length) {
        log('📦 存回倉庫：' + picks.map((p) => p[0].name).join('、'));
        const taken = picks.slice(0, 100);
        await move('deposit', taken);
        E.stats.stored += taken.length;
        taken.forEach((p) => seen.delete(p[0].key));
        pub();
      }
      await backToBag();
    }

    /** 給選單用：讀倉庫裡各裝備分類的裝備；讀完切回「全部」與背包頁。 */
    async function readStorageEquip() {
      opt = opt || { onlySafe: true, targetPlus: 10 };
      await go('storage');
      const waitTab = async (tab) => {
        for (let i = 0; i < 40; i++) {
          const x = page.storage();
          if (!x.ok) return x;
          if (!x.loading && !x.query && (tab === '全部' ? x.tabAll : x.tab === tab)) return x;
          await sleep(POLL * 2);
        }
        return null;
      };
      try {
        let all = page.storage();
        if (!all.ok) throw new Abort(all.error || '無法讀取倉庫');
        if (all.query || !all.tabAll) { const f = page.storageFilter(''); if (!f.ok) throw new Abort(f.error || '無法清除倉庫搜尋'); }
        all = await waitTab('全部');
        if (!all || !all.ok) throw new Abort((all && all.error) || '讀取倉庫逾時');
        if (!all.canUse) throw new Abort('這裡不能使用倉庫（要在有卡普拉服務的城鎮）');
        const equip = [];
        for (const tab of EQUIPMENT_TABS) {
          const t = page.storageTab(tab);
          if (!t.ok) throw new Abort(t.error || `找不到倉庫的「${tab}」分類`);
          const x = await waitTab(tab);
          if (!x || !x.ok) throw new Abort((x && x.error) || `切換到「${tab}」分類逾時`);
          for (const r of x.withdraw) if (!r.locked) equip.push(RT.parseDisplay(r.name));
        }
        return equip;
      } finally {
        try { if (page.storageTab('全部').ok) await waitTab('全部'); } catch (e) { /* ignore */ }
        try { await backToBag(); } catch (e) { /* ignore */ }
        page.layout = null;
      }
    }

    async function run(options) {
      if (E.running) return '已有精煉工作在執行';
      E.running = true; stop = false; knownSafe = null; seen.clear(); opt = options;
      E.stats = { found: 0, presses: 0, raised: 0, reached: 0, destroyed: 0, withdrawn: 0, refilled: 0, stored: 0, waiting: false, stopReason: null };
      page.layout = null;
      let reason;
      try {
        try { reason = await runCore(); } catch (e) { reason = e instanceof Abort ? e.message : '發生錯誤，已停止：' + (e && e.message || e); }
        if (seen.size && opt.storeBack && reason.startsWith('完成')) {
          try { await storeFinished(); } catch (e) { log(`存回倉庫時停止：${e.message || e}（精煉完成的裝備留在背包）`); }
        }
      } finally {
        E.running = false; page.layout = null;
      }
      E.stats.waiting = false; E.stats.stopReason = reason;
      log('結束：' + reason);
      pub();
      return reason;
    }

    return Object.assign(E, {
      run, requestStop() { if (E.running) { stop = true; log('已要求停止：遊戲正在做的這一批會做完，之後停止'); } },
      backToBag: async () => { try { await backToBag(); } finally { page.layout = null; } },
      readStorageEquip, candidates, looksLikeEquipment, isEquipRow,
    });
  }

  // ───────── 🏹 自動製作／購買（和 Android 版 CraftEngine 相同的流程） ─────────

  // ───────── 🏹 自動製作／購買（和 Android 版 CraftEngine 相同的流程與核對；頁面腳本 craft_ops.js 共用） ─────────
  // 製作箭矢、做成箭矢筒、聖水、配藥、自動購買；工坊逐批製作或遊戲的「坐下批次製作」。
  // iPhone 版沒有「重新載入頁面後繼續」（重新載入會讓腳本本身重新開始），SP 恢復異常時改為停止並說明。

  const CJOBS = ['MAKE_ARROWS', 'PACK_QUIVERS', 'HOLY_WATER', 'PHARMACY', 'SHOPPING'];
  const CJOB_NAME = { MAKE_ARROWS: '🏹 製作箭矢', PACK_QUIVERS: '📦 做成箭矢筒（買或領現成的箭矢）', HOLY_WATER: '💧 聖水（天使之淚）', PHARMACY: '⚗ 配藥', SHOPPING: '🛒 自動購買' };
  const BOTTLE_SRC = ['STORAGE_FIRST', 'STORAGE_ONLY', 'SHOP_ONLY'];
  const PHARMACY_BUY = ['空瓶', '藥缽', '空試管', '空藥瓶'];
  const SHOP_BUY = ['空瓶', '藥缽', '空試管', '空藥瓶', '箭矢', '銀箭矢', '火箭矢'];
  const STORAGE_STACK_MAX = 50000, MAX_SHOP_ITEMS = 7, GAME_CRAFT_WEIGHT_LIMIT = 50;
  const HOLY_WATER_ID = 523, PHARMACY_SKILL = 'AM_PHARMACY', MEDICINE_BOWL_NAME = '藥缽';
  const isCtl = (s) => /[\u0000-\u001f\u007f-\u009f]/.test(s);

  /** 遊戲資料（craft_ops.js 'data' 從遊戲自己的資料檔整理；格式檢查和 Android 版 CraftData.parse 相同）。 */
  function parseCraftData(json) {
    let root;
    try { root = JSON.parse(json); } catch (e) { return [null, '遊戲資料格式不正確']; }
    const bad = (m) => [null, m];
    try {
      if (!root || root.version !== 1) return bad('遊戲資料版本不同');
      const items = [];
      for (const e of root.items) {
        const [id, name, w, cat] = e;
        if (!(id > 0) || typeof name !== 'string' || !name || name.length > 80 || isCtl(name) || !(w >= 0) || w > 100000 || typeof cat !== 'string') return bad('遊戲資料格式不正確');
        items.push({ id, name, weight: w, category: cat });
      }
      const ids = new Set(items.map((i) => i.id));
      const recipes = [];
      for (const r of root.arrows) {
        const make = r.make.map((m) => ({ itemId: m[0], qty: m[1] }));
        if (!ids.has(r.source) || !make.length || make.some((m) => !ids.has(m.itemId) || !(m.qty >= 1 && m.qty <= 100000))) return bad('箭矢配方格式不正確');
        recipes.push({ source: r.source, make });
      }
      const quivers = [];
      for (const q of root.quivers) {
        const info = { arrowId: q[0], quiverId: q[1], perQuiver: q[2] };
        if (!ids.has(info.arrowId) || !ids.has(info.quiverId) || info.perQuiver !== 500) return bad('箭矢筒資料格式不正確');
        if (quivers.some((x) => x.arrowId === info.arrowId)) return bad('箭矢筒資料重複');
        quivers.push(info);
      }
      const produce = [];
      for (const r of (root.produce || [])) {
        const mats = r.mats.map((m) => ({ itemId: m[0], qty: m[1] }));
        const sp = typeof r.sp === 'number' ? Math.trunc(r.sp) : null;
        if (!ids.has(r.item) || !r.skill || r.skill.length > 40 || !mats.length || mats.some((m) => !ids.has(m.itemId) || !(m.qty >= 0 && m.qty <= 1000)) || mats.every((m) => m.qty === 0) || (sp != null && !(sp >= 0 && sp <= 1000)))
          return bad('製作配方格式不正確');
        produce.push({ item: r.item, skill: r.skill, skillName: r.skillName || '', sp, mats, key: `${r.skill}-${r.item}`,
          consumed: mats.filter((m) => m.qty > 0), required: mats.filter((m) => m.qty === 0) });
      }
      if (!recipes.length) return bad('遊戲資料中沒有箭矢配方');
      const spItems = [];
      for (const e of (root.spItems || [])) {
        const [id, min, max, pct] = e;
        const it = items.find((x) => x.id === id);
        if (!it || min < 0 || max < min || max > 100000 || !(pct >= 0 && pct <= 100) || (max === 0 && pct === 0)) return bad('SP 藥水資料格式不正確');
        spItems.push({ id, name: it.name, min, max, percent: pct, alsoHealsHp: e.length > 4 && e[4] === 1 });
      }
      const arrowSp = typeof root.arrowSp === 'number' && root.arrowSp >= 1 && root.arrowSp <= 1000 ? Math.trunc(root.arrowSp) : null;
      const bowl = typeof root.medicineBowl === 'number' && ids.has(root.medicineBowl) ? root.medicineBowl : null;
      const towns = new Map();
      for (const e of (root.sellTowns || []).slice(0, 5000)) {
        if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'number' || !Array.isArray(e[1])) return bad('商店城鎮資料格式不正確');
        const list = [];
        for (const t of e[1].slice(0, 50)) {
          if (!Array.isArray(t) || t.length !== 3 || t.some((x) => typeof x !== 'string')) return bad('商店城鎮資料格式不正確');
          const [mapId, name, shop] = t;
          if (!mapId || mapId.length > 40 || !name || name.length > 60 || shop.length > 60 || isCtl(name) || isCtl(shop)) return bad('商店城鎮資料格式不正確');
          list.push({ mapId, name, shop });
        }
        if (ids.has(e[0]) && list.length) towns.set(e[0], list);
      }
      return [makeCraftData(items, recipes, quivers, produce, spItems, arrowSp, bowl, towns), ''];
    } catch (e) {
      return bad('遊戲資料格式不正確');
    }
  }

  function makeCraftData(itemList, recipes, quivers, produce, spItems, arrowSp, medicineBowlId, sellTowns) {
    const items = new Map(itemList.map((i) => [i.id, i]));
    const quiverByArrow = new Map(quivers.map((q) => [q.arrowId, q]));
    const d = {
      items, recipes, quiverByArrow, produce, spItems, arrowSp, sellTowns,
      name: (id) => (items.get(id) || {}).name || '#' + id,
      weight: (id) => (items.get(id) || {}).weight || 0,
      itemByName(n) { const l = itemList.filter((i) => i.name === n); return l.length === 1 ? l[0] : null; },
      get holyWater() { return produce.find((r) => r.item === HOLY_WATER_ID && r.skill === 'AL_HOLYWATER') || null; },
      get pharmacy() { return produce.filter((r) => r.skill === PHARMACY_SKILL).sort((a, b) => d.name(a.item).localeCompare(d.name(b.item))); },
      pharmacyRecipe: (item) => produce.find((r) => r.skill === PHARMACY_SKILL && r.item === item) || null,
      get medicineBowl() { return (medicineBowlId != null && items.get(medicineBowlId)) || d.itemByName(MEDICINE_BOWL_NAME); },
      produceText: (r) => `${d.name(r.item)} ＝ ` + r.mats.map((m) => m.qty === 0 ? `${d.name(m.itemId)}（需持有，不消耗）` : `${d.name(m.itemId)} ×${m.qty}`).join('、'),
      get arrowNames() { return new Set(recipes.flatMap((r) => r.make.map((m) => d.name(m.itemId)))); },
      recipe: (source) => recipes.find((r) => r.source === source) || null,
      netWeightPerCraft: (r) => r.make.reduce((a, m) => a + m.qty * d.weight(m.itemId), 0) - d.weight(r.source),
      recipeText: (r) => `${d.name(r.source)} → ` + r.make.map((m) => `${d.name(m.itemId)} ×${m.qty}`).join('、'),
      isMaterial: (n) => itemList.some((i) => i.name === n && (i.category === 'material' || produce.some((p) => p.mats.some((m) => m.itemId === i.id)))),
    };
    return d;
  }

  const spMinHeal = (it, maxSp) => Math.max(it.min, Math.floor(maxSp * it.percent / 100));
  const spHealText = (it) => (it.percent > 0 ? `SP 回復 ${it.percent}%` : it.min === it.max ? `SP 回復 ${it.min}` : `SP 回復 ${it.min}～${it.max}`) + (it.alsoHealsHp ? '、也補 HP' : '');

  /** 設定（和 Android 版 CraftSettings 相同的欄位與檢查）。 */
  function craftDefaults() {
    return {
      job: 'MAKE_ARROWS', materialId: 0, materialName: '', targetArrowId: 0, targetQuivers: false, targetCount: 1500,
      materialsPerBatch: 10, maxWeightPercent: 49, makeQuivers: false, autoDeposit: true, loop: false, maxBatches: 20,
      autoSit: true, sitBelowPercent: 30, standAtPercent: 90, packArrowId: 1751, packArrowName: '銀箭矢', packSource: 'SHOP',
      quiversPerBatch: 10, maxBudgetZeny: 50000, allowBagArrows: 0, bottleSource: 'STORAGE_FIRST', buyEnabled: true, buyPerBatch: 300,
      produceItemId: 0, produceItemName: '', craftsPerBatch: 100, useGameBatch: false, gameBatchBuffs: false,
      useSpPotions: false, spPotionTargetPercent: 90, spPotionWithdraw: 30, spPotionItems: [], pharmacyExtras: [],
      pharmacyBuy: false, pharmacyBuyNames: PHARMACY_BUY.slice(), travelToBuy: true, pharmacyStockTarget: 50000,
      shopList: [], shopDeposit: true, sellArrows: [],
    };
  }
  function craftLoad() {
    const c = craftDefaults(), o = store.get('craft', null);
    if (!o || typeof o !== 'object') return c;
    for (const k of Object.keys(c)) if (o[k] !== undefined && typeof o[k] === typeof c[k]) c[k] = Array.isArray(c[k]) ? (Array.isArray(o[k]) ? o[k] : c[k]) : o[k];
    if (!CJOBS.includes(c.job)) c.job = 'MAKE_ARROWS';
    if (!BOTTLE_SRC.includes(c.bottleSource)) c.bottleSource = 'STORAGE_FIRST';
    if (c.packSource !== 'SHOP' && c.packSource !== 'STORAGE') c.packSource = 'SHOP';
    return c;
  }
  const effectiveCraftLimit = (s) => Math.min(s.maxWeightPercent, GAME_CRAFT_WEIGHT_LIMIT - 1);
  const inRange = (x, a, b) => Number.isFinite(x) && x >= a && x <= b;

  function craftValidate(s) {
    const extraError = () => {
      if (s.useSpPotions) {
        if (!inRange(s.spPotionTargetPercent, 10, 100)) return 'SP 藥水：喝到的百分比需為 10～100';
        if (!inRange(s.spPotionWithdraw, 1, 1000)) return 'SP 藥水：每次領取數量需為 1～1000';
        if (s.spPotionItems.length > 50 || s.spPotionItems.some((x) => !String(x).trim() || x.length > 80)) return 'SP 藥水清單不正確';
      }
      if (s.sellArrows.length > 50 || s.sellArrows.some((x) => !String(x).trim() || x.length > 80)) return '要賣的箭矢清單不正確';
      return null;
    };
    const spError = () => (!inRange(s.sitBelowPercent, 0, 95) || !inRange(s.standAtPercent, 5, 100) || s.standAtPercent <= s.sitBelowPercent) ? 'SP 門檻不正確（恢復門檻必須大於坐下門檻）' : null;
    if (s.job === 'SHOPPING') {
      if (!s.shopList.length) return '請勾選要買的東西';
      if (s.shopList.length > MAX_SHOP_ITEMS) return `最多 ${MAX_SHOP_ITEMS} 種`;
      if (s.shopList.some((w) => !SHOP_BUY.includes(w.name))) return '自動購買只能買' + SHOP_BUY.join('、');
      if (s.shopList.some((w) => !(w.itemId > 0))) return '請先讀取遊戲資料（找不到物品 ID）';
      if (new Set(s.shopList.map((w) => w.itemId)).size !== s.shopList.length) return '購物清單有重複的物品';
      const max = s.shopDeposit ? STORAGE_STACK_MAX : 30000;
      if (s.shopList.some((w) => !inRange(w.target, 1, max))) return s.shopDeposit ? '目標數量需為 1～50,000（倉庫同一種物品最多 50,000 個）' : '目標數量需為 1～30,000';
      if (!inRange(s.maxBudgetZeny, 1, 100000000000)) return '購買預算需為 1～1,000 億 Zeny';
      if (!inRange(s.maxWeightPercent, 5, 89)) return '最大負重需為 5%～89%';
      return null;
    }
    const produceJob = s.job === 'PHARMACY' || s.job === 'HOLY_WATER' || s.job === 'MAKE_ARROWS';
    if (produceJob && !s.useGameBatch) { const e = extraError(); if (e) return e; }
    if (produceJob && s.useGameBatch) {
      if (s.job === 'MAKE_ARROWS' ? (!(s.materialId > 0) || !s.materialName) : (!(s.produceItemId > 0) || !s.produceItemName))
        return s.job === 'MAKE_ARROWS' ? '請選擇材料' : '請選擇要製作的成品';
      if (!inRange(s.craftsPerBatch, 1, 10000)) return '每輪數量需為 1～10,000（遊戲一次最多 10,000 個）';
      if (!inRange(s.maxBatches, 1, 1000)) return '輪數需為 1～1000';
      return extraError();
    }
    switch (s.job) {
      case 'HOLY_WATER':
        if (!inRange(s.targetCount, 1, 10000000)) return '目標聖水數量需為 1 以上';
        if (!inRange(s.materialsPerBatch, 1, 30000)) return '每批空瓶需為 1～30000';
        if (!inRange(s.buyPerBatch, 1, 30000)) return '每批購買需為 1～30000（遊戲一次最多買 30000 個）';
        if (!inRange(s.maxBudgetZeny, 0, 2000000000)) return '購買預算不正確';
        if (s.bottleSource === 'SHOP_ONLY' && !s.buyEnabled) return '「只從商店購買」需要啟用購買';
        if (!inRange(s.maxWeightPercent, 5, 89)) return '最大負重需為 5%～89%';
        if (!inRange(s.maxBatches, 1, 1000)) return '最大批次數需為 1～1000';
        return spError();
      case 'PHARMACY':
        if (!(s.produceItemId > 0) || !s.produceItemName) return '請選擇要製作的藥水';
        if (s.pharmacyExtras.length > 20) return '另外領的材料最多 20 種';
        if (s.pharmacyBuy) {
          if (!inRange(s.pharmacyStockTarget, 1, STORAGE_STACK_MAX)) return '商店補貨的目標數量需為 1～50,000（倉庫同一種物品最多 50,000 個）';
          if (!s.pharmacyBuyNames.length) return '請勾選要到商店買的材料';
          if (s.pharmacyBuyNames.some((x) => !PHARMACY_BUY.includes(x))) return '商店補貨只能勾選空瓶、藥缽、空試管、空藥瓶';
          if (!inRange(s.maxBudgetZeny, 1, 100000000000)) return '購買預算需為 1～1,000 億 Zeny';
        }
        if (s.pharmacyExtras.some((x) => !String(x.name).trim() || x.name.length > 80 || isCtl(x.name))) return '另外領的材料名稱不正確';
        if (s.pharmacyExtras.some((x) => !inRange(x.perCraft, 1, 100))) return '另外領的材料：每個用量需為 1～100';
        if (new Set(s.pharmacyExtras.map((x) => x.name)).size !== s.pharmacyExtras.length) return '另外領的材料重複';
        if (s.pharmacyExtras.some((x) => x.name === s.produceItemName)) return '另外領的材料不能是要製作的成品';
        if (!inRange(s.targetCount, 1, 1000000)) return '目標數量需為 1～1,000,000';
        if (!inRange(s.craftsPerBatch, 1, 1000)) return '每批製作數量需為 1～1000（遊戲一次最多 1000 個）';
        if (!inRange(s.maxWeightPercent, 5, 89)) return '最大負重需為 5%～89%';
        if (!inRange(s.maxBatches, 1, 1000)) return '最大批次數需為 1～1000';
        return spError();
      case 'PACK_QUIVERS':
        if (!(s.packArrowId > 0) || !s.packArrowName) return '請選擇要做成箭矢筒的箭矢';
        if (!inRange(s.targetCount, 1, 100000)) return '目標筒數需為 1 以上';
        if (!inRange(s.quiversPerBatch, 1, 100)) return '每批筒數需為 1～100（遊戲一次最多 100 筒）';
        if (!inRange(s.maxBudgetZeny, 0, 2000000000)) return '購買預算不正確';
        if (!inRange(s.allowBagArrows, 0, 1000000)) return '允許使用的原有箭矢數量不正確';
        if (!inRange(s.maxWeightPercent, 5, 89)) return '最大負重需為 5%～89%';
        if (!inRange(s.maxBatches, 1, 1000)) return '最大批次數需為 1～1000';
        return null;
      default:
        if (!(s.materialId > 0) || !s.materialName) return '請選擇材料';
        if (!(s.targetArrowId > 0)) return '請選擇要計算的箭矢';
        if (!inRange(s.targetCount, 1, 10000000)) return '目標數量需為 1 以上';
        if (!inRange(s.materialsPerBatch, 1, 10000)) return '每批材料需為 1～10000';
        if (!inRange(s.maxWeightPercent, 5, 89)) return '最大負重需為 5%～89%';
        if (!inRange(s.maxBatches, 1, 1000)) return '最大批次數需為 1～1000';
        return spError();
    }
  }

  function parseBatchEnd(line) {
    if (!line) return null;
    const m = /批次製作 (.+?) 結束（([^（）]{1,80})）/.exec(line);
    if (!m) return null;
    const reason = m[2].trim();
    if (!reason || isCtl(reason)) return null;
    return [m[1].trim(), reason];
  }

  /** 製作／倉庫／商店操作（craft_ops.js；固定的動作清單）。 */
  const cpage = {
    expectedLayout: null,
    call(op, args) {
      const a = Object.assign({}, args || {});
      if (this.expectedLayout === 'classic' || this.expectedLayout === 'float') a.expectLayout = this.expectedLayout;
      let r;
      try { r = CRAFT(op, a); } catch (e) { r = null; }
      return r && typeof r === 'object' ? r : null;
    },
    ok: (o) => !!(o && o.ok === true),
    err: (o) => o == null ? '頁面沒有回應或不在遊戲頁面' : String(o.error || '頁面回應格式不正確').slice(0, 160),
    act(op, args) { const o = this.call(op, args); return this.ok(o) ? { ok: true, done: !!o.done } : { ok: false, error: this.err(o) }; },
    status() {
      const o = this.call('status');
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      const sp = +o.sp || 0, maxSp = +o.maxSp || 0, w = +o.weight || 0, wm = +o.weightMax || 0;
      return { ok: true, page: o.page || '', idle: o.idle || '', sit: o.sit || '', sp: Math.trunc(sp), maxSp: Math.trunc(maxSp), weight: w, weightMax: wm,
        layout: o.layout || 'classic', pages: Array.isArray(o.pages) ? o.pages.filter((x) => typeof x === 'string') : [], live: o.live || 'live',
        get livePaused() { return this.live === 'idle'; }, get superseded() { return this.live === 'superseded'; },
        isOn(p) { return this.page === p || this.pages.includes(p); }, get isFloat() { return this.layout === 'float'; },
        get spPercent() { return this.maxSp > 0 ? this.sp * 100 / this.maxSp : 0; }, get weightPercent() { return this.weightMax > 0 ? this.weight * 100 / this.weightMax : 0; } };
    },
    nav(p) { return this.act('nav', { page: p }); },
    bi: (o) => o && typeof o === 'object' ? { max: Math.trunc(+o.max || 0), value: Math.trunc(+o.value || 0), disabled: !!o.disabled } : null,
    job() {
      const o = this.call('job');
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      const rows = (Array.isArray(o.rows) ? o.rows : []).filter((r) => r && typeof r === 'object').map((r) => ({
        key: String(r.key || ''), name: String(r.name || ''), have: Math.trunc(+r.have || 0),
        products: (Array.isArray(r.products) ? r.products : []).filter(Array.isArray).map((p) => [typeof p[0] === 'string' ? p[0] : '', Math.trunc(+p[1] || 0)]),
        max: Math.trunc(+r.max || 0), value: Math.trunc(+r.value || 0), disabled: !!r.disabled, batch: this.bi(r.batch), stored: typeof r.stored === 'number' ? Math.trunc(r.stored) : null }));
      return { ok: true, hasSkill: !!o.hasSkill, weightBlocked: !!o.weightBlocked, rows, needStorageList: !!o.needStorageList };
    },
    craftSet(key, name, qty) { return this.act('craftSet', { key, name, qty }); },
    craftClick(key, name, qty) { return this.act('craftClick', { key, name, qty }); },
    storage() {
      const o = this.call('storage');
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      const rows = (a) => (Array.isArray(a) ? a : []).filter((r) => r && typeof r === 'object').map((r) => ({ key: String(r.key || ''), name: String(r.name || ''), qty: Math.trunc(+r.qty || 0),
        checked: !!r.checked, disabled: !!r.disabled, locked: !!r.locked, inputQty: typeof r.inputQty === 'number' ? Math.trunc(r.inputQty) : null }));
      const s = { ok: true, canUse: !!o.canUse, deposit: rows(o.deposit), withdraw: rows(o.withdraw), loading: !!o.loading, note: o.note || '',
        hasSearch: !!o.hasSearch, query: o.query || '', tabAll: !!o.tabAll, dialogOpen: !!o.dialogOpen };
      s.bagQty = (n) => s.deposit.filter((r) => r.name === n).reduce((a, r) => a + r.qty, 0);
      s.storedQty = (n) => s.withdraw.filter((r) => r.name === n).reduce((a, r) => a + r.qty, 0);
      return s;
    },
    storageCheck(side, key, name) { return this.act('stCheck', { key, name, side }); },
    storageQty(side, key, name, qty) { return this.act('stQty', { key, name, side, qty }); },
    storageRun(side, keys) { return this.act('stRun', { side, keys }); },
    storageFilter(q) { return this.act('stFilter', { query: q }); },
    storagePick(side, key, name, qty) { return this.act('stPick', { key, name, side, qty }); },
    inventory() {
      const o = this.call('inv');
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      const rows = (Array.isArray(o.rows) ? o.rows : []).filter((r) => r && typeof r === 'object').map((r) => ({ key: String(r.key || ''), name: String(r.name || ''),
        qty: Math.trunc(+r.qty || 0), equipped: !!r.equipped, selected: !!r.selected }));
      return { ok: true, allTab: !!o.allTab, searchEmpty: !!o.searchEmpty, rows, qty(n) { return rows.filter((r) => r.name === n).reduce((a, r) => a + r.qty, 0); } };
    },
    inventorySelect(key, name) { return this.act('invSelect', { key, name }); },
    quiverSet(arrow, quiver, qty) { return this.act('quiverSet', { arrowName: arrow, quiverName: quiver, qty }); },
    quiverClick(arrow, quiver, qty) { return this.act('quiverClick', { arrowName: arrow, quiverName: quiver, qty }); },
    useItem(name) { return this.act('useItem', { name }); },
    sellSet(name, qty) { return this.act('sellSet', { name, qty }); },
    sellClick(name, qty) { return this.act('sellClick', { name, qty }); },
    sit() { return this.act('sit'); },
    stand() { return this.act('stand'); },
    resumeLive() { return this.act('resume'); },
    reload() { return { ok: false, error: 'iPhone 版不能在執行中重新載入遊戲頁面（重新載入會讓腳本重新開始）' }; },
    produce() {
      const o = this.call('produce');
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      const rows = (Array.isArray(o.rows) ? o.rows : []).filter((r) => r && typeof r === 'object').map((r) => ({
        key: String(r.key || ''), name: String(r.name || ''), skill: String(r.skill || ''), rate: Math.trunc(+r.rate || 0), rateMax: Math.trunc(+r.rateMax || 0), sp: Math.trunc(+r.sp || 0),
        mats: (Array.isArray(r.mats) ? r.mats : []).filter(Array.isArray).map((m) => ({ name: typeof m[0] === 'string' ? m[0] : '', qty: Math.trunc(+m[1] || 0), have: Math.trunc(+m[2] || 0) })),
        max: Math.trunc(+r.max || 0), value: Math.trunc(+r.value || 0), disabled: !!r.disabled, batch: this.bi(r.batch) }));
      const skipped = (Array.isArray(o.skipped) ? o.skipped : []).slice(0, 20).filter((x) => typeof x === 'string' && x);
      return { ok: true, hasSection: !!o.hasSection, rows, skipped };
    },
    produceSet(key, name, qty) { return this.act('produceSet', { key, name, qty }); },
    produceClick(key, name, qty) { return this.act('produceClick', { key, name, qty }); },
    batchEndLine() { const o = this.call('batchEnd'); const l = o && typeof o.line === 'string' ? o.line : ''; return l ? l.slice(0, 300) : null; },
    produceBatch(arrow) {
      const o = this.call('batch', { arrow: !!arrow });
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      const opts = o.options && typeof o.options === 'object' ? o.options : null;
      const opt = (k) => opts && opts[k] && typeof opts[k] === 'object' ? { checked: !!opts[k].checked, disabled: !!opts[k].disabled } : null;
      return { ok: true, running: !!o.running, name: String(o.name || '').slice(0, 80), remaining: Math.trunc(+o.remaining || 0), made: Math.trunc(+o.made || 0),
        failed: Math.trunc(+o.failed || 0), stored: Math.trunc(+o.stored || 0), waitSp: !!o.waitSp, optionsPresent: !!(opts && opts.present), noStorage: !!(opts && opts.noStorage),
        store: opt('store'), fetch: opt('fetch'), buffs: opt('buffs'), quiver: opt('quiver'), quivers: Math.trunc(+o.quivers || 0) };
    },
    produceBatchOption(key, value, arrow) { return this.act('batchOpt', { key, value, arrow: !!arrow }); },
    arrowBatchSet(key, name, qty) { return this.act('arrowBatchSet', { key, name, qty }); },
    arrowBatchStart(key, name, qty) { return this.act('arrowBatchStart', { key, name, qty }); },
    arrowStorageList() { return this.act('arrowStorageList'); },
    produceBatchSet(key, name, qty) { return this.act('batchSet', { key, name, qty }); },
    produceBatchStart(key, name, qty) { return this.act('batchStart', { key, name, qty }); },
    whole: (x) => typeof x === 'number' && x >= 0 && x <= 9007199254740991 && Math.floor(x) === x ? x : null,
    shop(itemId, name) {
      const o = this.call('shop', { itemId, name });
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      return { ok: true, price: Math.trunc(+o.price || 0), held: Math.trunc(+o.held || 0), value: Math.trunc(+o.value || 0), total: this.whole(o.total),
        disabled: !!o.disabled, zeny: this.whole(o.zeny), shop: o.shop || '' };
    },
    shopPrep(itemId, name, scope) {
      const o = this.call('shopPrep', { itemId, name, scope });
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      return { ok: true, done: !!o.done, missing: !!o.missing, note: typeof o.shop === 'string' ? o.shop : null };
    },
    where() {
      const o = this.call('where');
      if (!this.ok(o)) return [null, this.err(o)];
      const n = o.name;
      return typeof n === 'string' && n.length >= 1 && n.length <= 60 ? [n, null] : [null, '讀不到地圖名稱'];
    },
    travelStep(map) {
      const o = this.call('travel', { name: map });
      if (!this.ok(o)) return { ok: false, error: this.err(o) };
      return { ok: true, done: !!o.done, note: typeof o.note === 'string' ? o.note : null };
    },
    shopSet(itemId, name, qty) { return this.act('shopSet', { itemId, name, qty }); },
    shopBuy(itemId, name, qty, price, total) { return this.act('shopBuy', { itemId, name, qty, price, total }); },
    async data() {
      for (let i = 0; i < 75; i++) {
        const o = this.call('data');
        if (!this.ok(o)) return [null, this.err(o)];
        if (o.state === 'ready' && typeof o.data === 'string') return parseCraftData(o.data);
        await sleep(200);
      }
      return [null, '讀取遊戲資料逾時'];
    },
  };

  class CraftAbort extends Error {}
  class CraftStop extends Error { constructor() { super('使用者停止'); } }

  function makeCraftEngine(log, publish, currentCharacter) {
    const SP_PER_CRAFT = 10, GAP = 400, POLL = 300, ACTION = 8000, RESULT = 15000, SP_POLL = 5000, SP_STALL = 30000, MAX_SP_RETRIES = 2,
      MAX_RELOADS = 2, RESUME_GAP = 20000, SIT_MAX = 40 * 60000, MAX_FAILURES = 3, MAX_WEIGHT_CYCLES = 200, MAX_RESITS = 2, PER_QUIVER = 500,
      MAX_SP_RECOVERIES_WITHOUT_CRAFT = 3, TRAVEL = 15000, MAX_SP_DRINKS = 200, GB_POLL = 15000, GB_FIRST_POLL = 3000, GB_FAST_POLLS = 10,
      GB_REPORT = 5 * 60000, GB_STALL = 60 * 60000, GB_READ_FAILURES = 5, GB_END_TRIES = 4;
    const clock = () => Date.now();
    const page = cpage;
    const E = { running: false, paused: false, progress: newProgress() };
    let layout = 'classic', stopReason = null, stop = false, s = null, d = null, r = null, mat = '', sat = false, spPotionsGone = false, spDrunk = 0,
      failures = 0, reloads = 0, lastResume = -1e15, weightCycles = 0, targetArrowsMade = 0, targetQuiversMade = 0, character = '';
    const loose = new Map(), quivers = new Map();
    let packPool = 0, allowanceLeft = 0, spent = 0;
    let hw = null, hwName = '', bottle = '', main = { itemId: 0, qty: 1 }, produceRoom = 0;

    function newProgress() {
      return { stage: '待機', material: '', withdrawn: 0, consumed: 0, arrowsMade: new Map(), quiversMade: 0, deposited: new Map(), spPercent: 0, weightPercent: 0,
        craftOk: 0, craftFail: 0, batch: 0, targetDone: 0, bought: 0, zenySpent: 0, depositRuns: 0, targetTotal: 0, roundRemaining: 0, lastStop: '', waiting: false };
    }
    const P = () => E.progress;
    const pub = () => publish(P());
    const stage = (x) => { P().stage = x; pub(); };
    const inc = (m, k, v) => m.set(k, (m.get(k) || 0) + v);
    const pct = (x) => { const t = (Math.round(x * 10) / 10).toFixed(1); return t.endsWith('.0') ? t.slice(0, -2) : t; };
    const anyPos = (m) => [...m.values()].some((v) => v > 0);
    const mapText = (m) => [...m].map(([k, v]) => `${k} ×${v}`).join('、');
    const min = (...a) => Math.min(...a);

    // ───────── 執行 ─────────

    async function run(settings, data) {
      if (E.running) return '已在執行中';
      E.running = true;
      stop = false; E.paused = false; sat = false; failures = 0; weightCycles = 0; reloads = 0; lastResume = -1e15; spPotionsGone = false; spDrunk = 0;
      stopReason = null; layout = 'classic'; page.expectedLayout = null;
      loose.clear(); quivers.clear(); targetArrowsMade = 0; targetQuiversMade = 0; produceRoom = 0;
      character = (currentCharacter && currentCharacter()) || '';
      E.progress = newProgress(); P().targetTotal = settings.targetCount;
      d = data; s = settings;
      let reason;
      try {
        try { reason = await runCore(); }
        catch (e) { reason = e instanceof CraftStop ? (stopReason || '使用者停止') : e instanceof CraftAbort ? (e.message || '已停止') : '發生錯誤，已停止：' + (e && e.message || e); }
        if (sat) {
          try { await standUp(true); } catch (e) { if (e instanceof CraftAbort) log('⚠ 無法站起：' + e.message); }
        }
      } finally {
        page.expectedLayout = null;
        E.running = false;
      }
      for (const [id, n] of loose) if (n > 0) log(`背包中保留這次做出、尚未存倉的 ${d.name(id)} ×${n}`);
      for (const [id, n] of quivers) if (n > 0) log(`背包中保留這次做出、尚未存倉的 ${d.name(id)} ×${n}`);
      P().lastStop = reason; P().stage = '已停止'; P().waiting = false;
      log('■ ' + reason);
      pub();
      return reason;
    }

    async function runCore() {
      const v = craftValidate(s);
      if (v) return v;
      const st0 = page.status();
      if (!st0.ok) return st0.error || '無法讀取角色狀態';
      layout = st0.isFloat ? 'float' : 'classic';
      page.expectedLayout = layout;
      if (layout === 'float') {
        log('介面：新版浮動視窗介面＝遊戲的「測試版」介面（聖水的倉庫領料／SP 恢復／負重／存倉已實機驗證；其他為 ⚠ 實驗性，請先用少量測試）');
        const shop = (s.job === 'PACK_QUIVERS' && s.packSource === 'SHOP') || (s.job === 'HOLY_WATER' && s.buyEnabled && s.bottleSource !== 'STORAGE_ONLY');
        if (shop) log('⚠ 新版介面商店購買（城鎮 → 商店與 NPC → 通用商店；沒有就搜尋城鎮商店）是實驗性功能：請先用少量（例如 10 個）測試');
      } else log('介面：傳統介面');
      switch (s.job) {
        case 'PACK_QUIVERS': return runPack();
        case 'MAKE_ARROWS': if (s.useGameBatch) return runArrowGameBatch(); break;
        case 'HOLY_WATER': return s.useGameBatch ? runHolyWaterGameBatch() : runHolyWater();
        case 'PHARMACY': return runPharmacy();
        case 'SHOPPING': return runShopping();
      }
      const recipe = d.recipe(s.materialId);
      if (!recipe || d.name(s.materialId) !== s.materialName) return `遊戲資料中找不到【${s.materialName}】的箭矢配方`;
      if (!recipe.make.some((m) => m.itemId === s.targetArrowId)) return `【${s.materialName}】做不出【${d.name(s.targetArrowId)}】`;
      r = recipe; mat = s.materialName; P().material = mat;
      const targetQuiverable = d.quiverByArrow.has(s.targetArrowId);
      if (s.targetQuivers && (!s.makeQuivers || !targetQuiverable)) return `以箭矢筒計算目標時必須開啟「自動做成箭矢筒」，而且【${d.name(s.targetArrowId)}】要能做成箭矢筒`;
      if (s.makeQuivers && !recipe.make.some((m) => d.quiverByArrow.has(m.itemId))) log(`注意：${recipe.make.map((m) => d.name(m.itemId)).join('、')} 都不能做成箭矢筒，略過箭矢筒`);
      log(`▶ 開始：${d.recipeText(recipe)}（遊戲資料）`);
      log(`目標：${d.name(s.targetArrowId)} ${!s.targetQuivers ? '×' + s.targetCount : '做成箭矢筒 ×' + s.targetCount}；每批材料 ${s.materialsPerBatch}；負重上限 ${s.maxWeightPercent}%` +
        (s.maxWeightPercent >= GAME_CRAFT_WEIGHT_LIMIT ? `（遊戲規定負重 50% 以上不能製作，製作時以 ${effectiveCraftLimit(s)}% 為上限）` : '') +
        `；SP 低於 ${s.sitBelowPercent}% 坐下、恢復到 ${s.standAtPercent}% 站起`);
      const st = await statusChecked();
      if (st.idle !== 'idle') return st.idle === 'running' ? '請先停止掛機再開始自動製作' : '掛機狀態不是「已停止」（停止中或補算中），請稍後再試';
      const job = await jobPage();
      if (!job.hasSkill) return '這個角色沒有「製作箭矢」技能（或職業頁沒有顯示「製作箭矢」）';
      const inv = await inventoryPage();
      if (!inv.allTab || !inv.searchEmpty) return '請把背包分頁設為「全部」並清空搜尋框';
      if (s.makeQuivers) for (const p of recipe.make.filter((m) => d.quiverByArrow.has(m.itemId))) {
        const name = d.name(p.itemId);
        const rows = inv.rows.filter((x) => x.name === name && !x.equipped);
        const have = rows.reduce((a, x) => a + x.qty, 0), per = d.quiverByArrow.get(p.itemId).perQuiver;
        if (rows.length === 1 && have >= 1 && have < per) {
          loose.set(p.itemId, have);
          log(`背包原本的【${name}】×${have}（不到 ${per} 支）會和這次做的一起湊滿 ${per} 支做成箭矢筒`);
        }
      }
      const maxBatches = !s.loop ? 1 : s.maxBatches;
      for (let b = 1; b <= maxBatches; b++) {
        if (targetReached()) break;
        await checkpoint();
        P().batch = b;
        log(`── 第 ${b} 批 ──`);
        if (!(await batch())) break;
      }
      if (s.autoDeposit && (anyPos(loose) || anyPos(quivers))) {
        if (s.makeQuivers) await makeQuivers();
        await deposit('收尾存倉');
      }
      const done = targetReached() ? '完成目標' : '結束';
      const kept = keptForQuivers();
      if (kept.length) log(`🏹 留在背包湊箭矢筒：${kept.map(([k, v]) => `${d.name(k)} ×${v}`).join('、')}（下次製作湊滿 500 支再做成箭矢筒、存倉）`);
      return `${done}：${d.name(s.targetArrowId)} 實際製作 ${targetArrowsMade} 支` + (s.makeQuivers ? `、做成箭矢筒 ${targetQuiversMade} 個` : '') +
        `；消耗【${mat}】${P().consumed} 個；存倉 ${mapText(P().deposited)}`;
    }

    const targetDone = () => !s.targetQuivers ? targetArrowsMade : targetQuiversMade;
    const targetReached = () => targetDone() >= s.targetCount;

    function craftsStillNeeded() {
      const per = r.make.find((m) => m.itemId === s.targetArrowId).qty;
      const needed = !s.targetQuivers ? s.targetCount - targetArrowsMade : (s.targetCount - targetQuiversMade) * 500 - (loose.get(s.targetArrowId) || 0);
      return needed <= 0 ? 0 : Math.ceil(needed / per);
    }

    async function batch() {
      const want = min(s.materialsPerBatch, craftsStillNeeded());
      if (want <= 0) return false;
      const bagMat = await withdraw(want);
      if (bagMat <= 0) return false;
      const crafts = min(want, bagMat);
      let done = 0;
      while (done < crafts) {
        await checkpoint();
        const st = await statusChecked();
        if (st.idle !== 'idle') throw new CraftAbort('角色開始掛機或狀態改變，已停止自動製作');
        P().spPercent = st.spPercent; P().weightPercent = st.weightPercent;
        const floorSp = Math.ceil(st.maxSp * s.sitBelowPercent / 100);
        const bySp = Math.trunc((st.sp - floorSp) / SP_PER_CRAFT);
        if (st.sp < SP_PER_CRAFT || bySp < 1) { await recoverSp(st); continue; }
        const limitW = st.weightMax * effectiveCraftLimit(s) / 100;
        const net = d.netWeightPerCraft(r);
        const byWeight = net <= 0 ? 2147483647 : Math.floor((limitW - st.weight) / net + 1e-9);
        if (byWeight < 1) { await weightCycle(`負重 ${pct(st.weightPercent)}%，下一次製作會超過上限 ${effectiveCraftLimit(s)}%`); continue; }
        const job = await jobPage();
        const row = findCraftRow(job);
        if (!row || row.have <= 0) { log(`背包中已沒有【${mat}】可以製作`); break; }
        checkGameRecipe(row);
        const chunk = min(crafts - done, row.have, row.max, bySp, byWeight);
        if (chunk < 1) throw new CraftAbort('遊戲目前不允許製作（次數上限為 0）');
        done += await craftChunk(row, chunk);
        if (targetReached()) break;
      }
      if (s.sellArrows.length) await sellArrows(true);
      if (s.makeQuivers) await makeQuivers();
      if (s.autoDeposit) await deposit('本批完成，存倉');
      return !targetReached();
    }

    // ───────── 領料 ─────────

    async function withdraw(want) {
      for (;;) {
        stage('倉庫領料');
        const { stg, row, stored, bag } = await storageLookup(mat);
        const need = want - bag;
        if (need <= 0) { await clearStorageSearch(); log(`背包已有【${mat}】×${bag}，這批不從倉庫領`); return bag; }
        if (!row) {
          await clearStorageSearch();
          if (bag > 0) { log(`倉庫中找不到【${mat}】，用背包裡的 ×${bag}`); return bag; }
          throw new CraftAbort(P().withdrawn > 0 ? `倉庫材料不足：倉庫的【${mat}】已經用完（這次共領了 ${P().withdrawn} 個）` : notFound(stg, mat));
        }
        const st = await statusChecked();
        const limitW = st.weightMax * effectiveCraftLimit(s) / 100;
        const mw = d.weight(s.materialId);
        const oneCraft = Math.max(0, d.netWeightPerCraft(r));
        const byWeight = mw <= 0 ? 2147483647 : Math.floor((limitW - st.weight - oneCraft) / mw + 1e-9);
        if (byWeight < 1) { await clearStorageSearch(); await weightCycle('負重已到上限，先存倉才能領料'); continue; }
        const take = min(need, stored, byWeight);
        if (take < need) log(take === stored ? `倉庫只有【${mat}】×${stored}，少於需要的 ${need}，這批只領 ${take} 個` : `受負重上限限制，這批只領 ${take} 個`);
        await withdrawExact(mat, row, take, stored, bag);
        P().withdrawn += take;
        log(`✅ 從倉庫領出【${mat}】×${take}（背包現在 ${bag + take}，已核對）`);
        pub();
        return bag + take;
      }
    }

    async function storageLookup(name) {
      const stg = await storagePage(name);
      if (!stg.canUse) throw new CraftAbort('這裡不能使用倉庫（要在有卡普拉服務的城鎮）');
      const rows = stg.withdraw.filter((x) => x.name === name);
      if (rows.length > 1) throw new CraftAbort(`倉庫中有 ${rows.length} 格【${name}】，無法確定要取哪一格`);
      if (rows.length === 1 && rows[0].locked) throw new CraftAbort(`倉庫中的【${name}】已上鎖`);
      const row = rows[0] && rows[0].qty > 0 ? rows[0] : null;
      return { stg, row, stored: row ? row.qty : 0, bag: stg.bagQty(name) };
    }

    function notFound(stg, name) {
      const similar = stg.withdraw.slice(0, 6).map((x) => `${x.name} ×${x.qty}`);
      const seen = similar.length ? `搜尋結果只有：${similar.join('、')}` : stg.note ? `遊戲顯示：${stg.note}` : '搜尋結果是空的';
      return `倉庫中找不到名稱完全相同的【${name}】（${seen}），背包也沒有`;
    }

    async function withdrawExact(name, row, take, stored, bag) {
      const stg = page.storage();
      if (stg.ok && stg.withdraw.some((x) => x.checked && x.key !== row.key)) throw new CraftAbort('倉庫中有其他已勾選要取出的物品，請先按「全部取消」');
      await pick('withdraw', row, name, take);
      await act('倉庫取出', () => page.storageRun('withdraw', [row.key]));
      P().waiting = true; pub();
      let res;
      try { res = await waitStorage('等待取出結果', RESULT, (x) => !x.loading && x.storedQty(name) !== stored); }
      catch (e) { if (e instanceof CraftAbort) throw new CraftAbort(`倉庫取出失敗：按下「取出」後倉庫的【${name}】數量沒有變化（可能是背包格數、負重或 Zeny 不夠付倉庫費），已停止`); throw e; }
      finally { P().waiting = false; }
      const got = stored - res.storedQty(name);
      if (got !== take) throw new CraftAbort(`倉庫的【${name}】減少 ${got}，與要領取的 ${take} 不同，已停止`);
      await clearStorageSearch();
      const bagAfter = (await inventoryPage()).qty(name);
      if (bagAfter - bag !== take) throw new CraftAbort(`倉庫取出成功，但背包的【${name}】只增加 ${bagAfter - bag}（應增加 ${take}），已停止`);
    }

    async function pick(side, row, name, qty) {
      const verb = side === 'deposit' ? '存入' : '領取';
      const rows = (x) => side === 'deposit' ? x.deposit : x.withdraw;
      if (layout === 'float') {
        for (let i = 0; i < 8; i++) {
          const x = page.storage();
          if (!x.ok) throw new CraftAbort(x.error || '無法讀取倉庫');
          const cur = rows(x).find((y) => y.key === row.key);
          if (!cur) throw new CraftAbort(`倉庫畫面中找不到【${name}】（畫面已重新整理？），已停止`);
          if (cur.checked && cur.inputQty === qty && !x.dialogOpen) return;
          if (stop) throw new CraftStop();
          await sleep(GAP);
          const a = page.storagePick(side, row.key, row.name, qty);
          if (!a.ok) throw new CraftAbort(`選取【${name}】失敗：${a.error}`);
          await sleep(POLL);
        }
        throw new CraftAbort(`新版介面：無法把【${name}】的${verb}數量設定為 ${qty}，已停止`);
      }
      await act(`勾選【${name}】`, () => page.storageCheck(side, row.key, row.name));
      let s1;
      try { s1 = await waitStorage('勾選', ACTION, (x) => rows(x).some((y) => y.key === row.key && y.checked)); }
      catch (e) { if (e instanceof CraftAbort) throw new CraftAbort(`找到【${name}】，但勾選沒有成功，已停止`); throw e; }
      const cr = rows(s1).find((y) => y.key === row.key);
      if (qty < cr.qty) {
        await act(`設定【${name}】的${verb}數量`, () => page.storageQty(side, row.key, row.name, qty));
        try { await waitStorage('設定數量', ACTION, (x) => rows(x).some((y) => y.key === row.key && y.inputQty === qty)); }
        catch (e) { if (e instanceof CraftAbort) throw new CraftAbort(`找到【${name}】，但無法把${verb}數量設定為 ${qty}，已停止`); throw e; }
      }
    }

    async function clearStorageSearch() {
      const st = page.status();
      if (!st.ok || !st.isOn('storage')) return;
      const stg = page.storage();
      if (stg.ok && stg.query) {
        await act('清除倉庫搜尋', () => page.storageFilter(''));
        await waitStorage('清除倉庫搜尋', ACTION, (x) => !x.query);
      }
    }

    // ───────── 製作箭矢 ─────────

    function findCraftRow(job) {
      const rows = job.rows.filter((x) => x.key === String(s.materialId));
      if (rows.length > 1) throw new CraftAbort('「製作箭矢」中有重複的材料，已停止');
      if (rows.length === 1 && rows[0].name !== mat) throw new CraftAbort(`「製作箭矢」中的材料名稱與設定不同（${rows[0].name}），已停止`);
      return rows[0] || null;
    }

    function checkGameRecipe(row) {
      const g = row.products.map((p) => `${p[0]} ×${p[1]}`).join('、');
      const data = r.make.map((m) => `${d.name(m.itemId)} ×${m.qty}`).join('、');
      if (g !== data) throw new CraftAbort(`遊戲畫面的配方（${g}）與遊戲資料（${data}）不同，已停止`);
    }

    async function craftChunk(row0, chunk0) {
      stage('製作箭矢');
      const before = await inventoryPage();
      const beforeQty = new Map(r.make.map((m) => [m.itemId, before.qty(d.name(m.itemId))]));
      const row = findCraftRow(await jobPage());
      if (!row) throw new CraftAbort(`「製作箭矢」中找不到【${mat}】`);
      const have = row.have;
      const chunk = min(chunk0, min(have, row.max));
      if (chunk < 1) return 0;
      await act('設定製作次數', () => page.craftSet(row.key, row.name, chunk));
      await waitJob('設定製作次數', ACTION, (j) => { const x = findCraftRow(j); return !!x && x.value === chunk; });
      log(`製作【${mat}】×${chunk}…`);
      await act('按下製作', () => page.craftClick(row.key, row.name, chunk));
      P().waiting = true; pub();
      let after = await waitJobOrNull(RESULT, (j) => { const x = findCraftRow(j); return (x ? x.have : 0) <= have - chunk; });
      P().waiting = false;
      if (!after) after = page.job();
      const nowHave = after.ok ? ((findCraftRow(after) || {}).have || 0) : have;
      const used = have - nowHave;
      if (used <= 0) {
        P().craftFail++;
        if (++failures >= MAX_FAILURES) throw new CraftAbort('連續多次按下製作都沒有結果，已停止');
        log(`⚠ 製作沒有結果（第 ${failures} 次），稍後重試`);
        pub();
        return 0;
      }
      failures = 0;
      P().craftOk++;
      P().consumed += used;
      const inv = await inventoryPage();
      for (const p of r.make) {
        const n = d.name(p.itemId);
        const delta = inv.qty(n) - beforeQty.get(p.itemId);
        const expect = used * p.qty;
        if (delta < 0) throw new CraftAbort(`製作後【${n}】反而減少，已停止`);
        if (delta !== expect) log(`⚠ 【${n}】實際增加 ${delta}，與配方計算的 ${expect} 不同（以實際為準）`);
        inc(loose, p.itemId, delta);
        inc(P().arrowsMade, n, delta);
        if (p.itemId === s.targetArrowId) targetArrowsMade += delta;
      }
      P().targetDone = targetDone();
      log(`✅ 用掉【${mat}】×${used}，做出 ${r.make.map((m) => `${d.name(m.itemId)} ×${inv.qty(d.name(m.itemId)) - beforeQty.get(m.itemId)}`).join('、')}`);
      pub();
      return used;
    }

    // ───────── SP 恢復 ─────────

    async function recoverSp(st0) {
      let st = st0;
      if (s.useSpPotions && !spPotionsGone) {
        const before = st.sp;
        await drinkSp();
        const after = await statusChecked();
        if (after.sp > before) return;
        st = after;
      }
      if (!s.autoSit) throw new CraftAbort(`SP 不足（${st.sp}/${st.maxSp}），沒有開啟自動坐下`);
      if (st.weightPercent >= GAME_CRAFT_WEIGHT_LIMIT) {
        if (!anyPos(loose) && !anyPos(quivers)) throw new CraftAbort(`負重 ${pct(st.weightPercent)}%：50% 以上 SP 不會自然回復，而且沒有這次做出的成品可以存，已停止`);
        await weightCycle(`負重 ${pct(st.weightPercent)}%：50% 以上 SP 不會自然回復，先存倉`);
        st = await statusChecked();
        if (st.weightPercent >= GAME_CRAFT_WEIGHT_LIMIT) throw new CraftAbort('存倉後負重仍在 50% 以上，SP 不會自然回復，已停止');
      }
      log(`⏸ SP 不足，暫停製作：目前 SP ${st.sp}/${st.maxSp}（${Math.trunc(st.spPercent)}%），低於 ${s.sitBelowPercent}% 或不夠製作`);
      stage('坐下恢復 SP');
      await nav('console');
      st = await sitDown();
      log(`⌛ 等待 SP 恢復到 ${s.standAtPercent}%（每 ${SP_POLL / 1000} 秒檢查；${SP_STALL / 1000} 秒沒有增加會自動處理）`);
      const start = clock();
      let lastGain = clock(), lastReport = clock(), best = st.sp, retries = 0, resits = 0;
      for (;;) {
        if (stop) throw new CraftStop();
        if (st.idle !== 'idle') throw new CraftAbort('坐下期間角色開始掛機，已停止自動製作');
        P().spPercent = st.spPercent; pub();
        if (st.spPercent >= s.standAtPercent) break;
        if (clock() - start > SIT_MAX) throw new CraftAbort('坐下恢復 SP 時間過長（超過 40 分鐘），已停止');
        if (clock() - lastGain > SP_STALL) {
          retries++;
          log(`⚠ SP 恢復異常：${SP_STALL / 1000} 秒沒有增加（SP ${st.sp}/${st.maxSp}）；自動重試第 ${retries}／${MAX_SP_RETRIES} 次`);
          if (retries > MAX_SP_RETRIES) throw new CraftAbort(`SP 恢復異常：重新坐下後 SP 仍沒有增加（${st.sp}/${st.maxSp}），已暫停製作。請確認角色在城鎮、負重低於 50%、沒有爆氣等禁止回復的狀態`);
          if (retries === 1) {
            log('↻ 重新坐下（站起後再坐下，讓遊戲重新送出坐下並更新角色狀態）');
            await standUp(false);
            st = await sitDown();
          } else if (reloads < MAX_RELOADS) {
            const a = page.reload();
            throw new CraftAbort(`SP 恢復異常（重新坐下後仍沒有增加，SP ${st.sp}/${st.maxSp}）；${a.error}。請手動重新整理頁面、回到角色後再開始`);
          } else throw new CraftAbort(`SP 恢復異常，為避免反覆刷新已暫停製作（SP ${st.sp}/${st.maxSp}）`);
          lastGain = clock();
          best = Math.max(best, st.sp);
          continue;
        }
        await sleep(SP_POLL);
        st = await statusChecked();
        if (st.sit !== 'sitting') {
          if (st.spPercent >= s.standAtPercent) { log(`ℹ 角色已經站起（SP 恢復後遊戲自動站起），SP ${st.sp}/${st.maxSp}（${Math.trunc(st.spPercent)}%）已達目標 ${s.standAtPercent}%`); break; }
          if (st.sit === 'standing' && st.idle === 'idle' && ++resits <= MAX_RESITS) {
            log(`⚠ 角色已經站起，但 SP 只有 ${st.sp}/${st.maxSp}（${Math.trunc(st.spPercent)}%），還沒到 ${s.standAtPercent}%：重新坐下（第 ${resits}／${MAX_RESITS} 次）`);
            st = await sitDown(); lastGain = clock(); continue;
          }
          throw new CraftAbort('角色已經不是坐下狀態（可能被手動站起或開始其他動作），已停止');
        }
        if (st.sp > best) {
          best = st.sp; lastGain = clock();
          if (clock() - lastReport >= 30000) { lastReport = clock(); log(`SP 恢復進度：${st.sp}/${st.maxSp}（${Math.trunc(st.spPercent)}%／目標 ${s.standAtPercent}%）`); }
        }
      }
      log(`✅ SP 恢復完成：${st.sp}/${st.maxSp}（${Math.trunc(st.spPercent)}%）`);
      await standUp(false);
      log('▶ 站起，繼續製作');
    }

    async function sitDown() {
      await nav('console');
      let st = await statusChecked();
      if (st.sit !== 'sitting') {
        if (st.sit !== 'standing') throw new CraftAbort('無法坐下（只能在城鎮、停止掛機時坐下）');
        log('🪑 正在執行坐下');
        await act('坐下', () => page.sit());
        st = await waitStatus('確認坐下', false, (x) => x.sit === 'sitting');
        log('已確認坐下狀態');
      }
      sat = true;
      return st;
    }

    async function standUp(ignoreStop) {
      await nav('console', ignoreStop);
      const st = await statusChecked();
      if (st.sit === 'sitting') {
        await act('站起', () => page.stand(), ignoreStop);
        await waitStatus('確認站起', ignoreStop, (x) => x.sit === 'standing');
      }
      sat = false;
    }

    // ───────── 負重：箭矢筒＋存倉 ─────────

    async function weightCycle(why, roomNeeded) {
      if (++weightCycles > MAX_WEIGHT_CYCLES) throw new CraftAbort('存倉次數超過上限，已停止');
      log('⏸ ' + why);
      const before = await statusChecked();
      if (!anyPos(loose) && !anyPos(quivers)) throw new CraftAbort(`負重 ${pct(before.weightPercent)}% 已達上限，但背包中沒有這次做出的成品可以存（其他物品不會動），請整理背包後再試`);
      const sell = s.job === 'MAKE_ARROWS' && s.sellArrows.length > 0;
      if (!s.autoDeposit && !s.makeQuivers && !sell) throw new CraftAbort(`負重 ${pct(before.weightPercent)}% 已達上限，沒有開啟自動存倉`);
      if (sell) await sellArrows(true);
      if (s.makeQuivers) await makeQuivers();
      if (s.autoDeposit) await deposit('負重到上限，存倉');
      const after = await statusChecked();
      if (after.weight >= before.weight - 1e-9) throw new CraftAbort(`存倉後負重沒有下降（${pct(after.weightPercent)}%），已停止`);
      const limitW = after.weightMax * effectiveCraftLimit(s) / 100;
      const room = roomNeeded != null ? roomNeeded : (s.job === 'HOLY_WATER' || s.job === 'PHARMACY') ? produceRoom : Math.max(d.netWeightPerCraft(r), d.weight(s.materialId));
      if (after.weight + room > limitW + 1e-9) throw new CraftAbort(`存倉後負重仍然太高（${pct(after.weightPercent)}%），無法繼續製作；請整理背包`);
      log(`✅ 負重 ${pct(before.weightPercent)}% → ${pct(after.weightPercent)}%，回到職業頁繼續製作`);
      P().weightPercent = after.weightPercent;
      pub();
    }

    const keptForQuivers = () => (s.makeQuivers && s.job === 'MAKE_ARROWS') ? [...loose].filter(([k, v]) => v > 0 && d.quiverByArrow.has(k)) : [];

    async function makeQuivers() {
      for (const p of r.make) {
        const q = d.quiverByArrow.get(p.itemId);
        if (!q) continue;
        for (;;) {
          await checkpoint();
          let n = min(100, Math.trunc((loose.get(p.itemId) || 0) / q.perQuiver));
          if (n < 1) break;
          stage('做成箭矢筒');
          const arrow = d.name(p.itemId), quiver = d.name(q.quiverId);
          const inv = await inventoryPage();
          const rows = inv.rows.filter((x) => x.name === arrow);
          if (rows.length !== 1) throw new CraftAbort(`背包中有 ${rows.length} 列【${arrow}】，無法確定要做成箭矢筒的是哪一列`);
          const arrowsBefore = rows[0].qty, quiversBefore = inv.qty(quiver);
          n = min(n, Math.trunc(arrowsBefore / q.perQuiver));
          if (n < 1) break;
          const nn = n;
          if (!rows[0].selected) {
            await act('點選箭矢', () => page.inventorySelect(rows[0].key, arrow));
            await waitInv('點選箭矢', ACTION, (i) => i.rows.some((x) => x.key === rows[0].key && x.selected));
          }
          await actRetry('輸入箭矢筒數量', () => page.quiverSet(arrow, quiver, nn));
          await sleep(POLL);
          await act('做成' + quiver, () => page.quiverClick(arrow, quiver, nn));
          const after = await waitInv('等待' + quiver, RESULT, (x) => x.qty(quiver) >= quiversBefore + nn);
          const madeQ = after.qty(quiver) - quiversBefore, usedArrows = arrowsBefore - after.qty(arrow);
          if (madeQ !== n || usedArrows !== n * q.perQuiver) throw new CraftAbort(`箭矢筒結果與預期不同（${quiver} +${madeQ}、${arrow} −${usedArrows}），已停止`);
          inc(loose, p.itemId, -usedArrows);
          inc(quivers, q.quiverId, madeQ);
          P().quiversMade += madeQ;
          if (p.itemId === s.targetArrowId) targetQuiversMade += madeQ;
          P().targetDone = targetDone();
          log(`✅ ${arrow} ×${usedArrows} 做成 ${quiver} ×${madeQ}`);
          pub();
        }
      }
    }

    async function deposit(why) {
      const keep = new Set(keptForQuivers().map((e) => e[0]));
      const items = [...[...loose].filter(([k, v]) => v > 0 && !keep.has(k)), ...[...quivers].filter(([, v]) => v > 0)];
      if (!items.length) return;
      await checkpoint();
      stage('存倉');
      log(`${why}：${items.map(([id, n]) => `${d.name(id)} ×${n}`).join('、')}`);
      const stg = await storagePage('');
      if (!stg.canUse) throw new CraftAbort('這裡不能使用倉庫，無法存倉');
      if (stg.deposit.some((x) => x.checked)) throw new CraftAbort('背包中有其他已勾選要存入的物品，請先按「全部取消」');
      const plan = [];
      for (const [id, outstanding] of items) {
        const name = d.name(id);
        const rows = stg.deposit.filter((x) => x.name === name);
        if (!rows.length) { log(`⚠ 【${name}】不在可存入的清單（可能是裝在箭矢欄），這次不存`); continue; }
        if (rows.length > 1) throw new CraftAbort(`背包中有 ${rows.length} 列【${name}】，無法確定要存哪一列`);
        if (rows[0].locked) { log(`⚠ 【${name}】已上鎖，不存`); continue; }
        const qty = min(outstanding, rows[0].qty);
        if (qty < 1) continue;
        plan.push({ id, name, row: rows[0], qty, bagBefore: stg.bagQty(name), storedBefore: stg.storedQty(name) });
      }
      if (!plan.length) return;
      for (const x of plan) await pick('deposit', x.row, x.name, x.qty);
      await act('存入', () => page.storageRun('deposit', plan.map((x) => x.row.key)));
      const res = await waitStorage('等待存倉結果', RESULT, (st) => !st.loading && plan.every((x) => st.bagQty(x.name) <= x.bagBefore - x.qty));
      for (const x of plan) {
        const bagDelta = x.bagBefore - res.bagQty(x.name), storeDelta = res.storedQty(x.name) - x.storedBefore;
        if (bagDelta !== x.qty || (storeDelta !== x.qty && !(await storageGainConfirmed(x.name, x.qty, x.storedBefore))))
          throw new CraftAbort(`存倉結果與預期不同（${x.name}：背包 −${bagDelta}、倉庫 +${storeDelta}，預期 ${x.qty}），已停止`);
        if (loose.has(x.id)) inc(loose, x.id, -x.qty); else inc(quivers, x.id, -x.qty);
        inc(P().deposited, x.name, x.qty);
      }
      P().depositRuns++;
      log(`✅ 已存倉：${plan.map((x) => `${x.name} ×${x.qty}`).join('、')}（已核對背包與倉庫數量）`);
      pub();
    }

    // ───────── 箭矢筒工作 ─────────

    async function runPack() {
      const arrow = d.name(s.packArrowId);
      if (arrow !== s.packArrowName) return `遊戲資料中找不到【${s.packArrowName}】`;
      const q = d.quiverByArrow.get(s.packArrowId);
      if (!q) return `遊戲資料中【${arrow}】沒有箭矢筒，無法做成箭矢筒`;
      if (q.perQuiver !== 500) return `【${arrow}】的箭矢筒不是每筒 500 支（遊戲資料 ${q.perQuiver}），已停止`;
      const quiver = d.name(q.quiverId);
      P().material = arrow;
      packPool = 0; allowanceLeft = s.allowBagArrows; spent = 0;
      const aw = d.weight(s.packArrowId), qw = d.weight(q.quiverId);
      log(`▶ 開始：${arrow} 每 ${q.perQuiver} 支做成 1 個${quiver}（遊戲資料：${arrow} 每支重 ${aw.toFixed(2)}、${quiver} 重 ${qw.toFixed(2)}）`);
      log(`目標 ${quiver} ×${s.targetCount}；來源：${s.packSource === 'SHOP' ? `商店購買（預算 ${nf(s.maxBudgetZeny)} Zeny）` : '倉庫領取'}；每批最多 ${s.quiversPerBatch} 筒；負重上限 ${s.maxWeightPercent}%；允許使用原有${arrow} ${s.allowBagArrows} 支`);
      let st = await statusChecked();
      if (st.idle !== 'idle') return st.idle === 'running' ? '請先停止掛機再開始' : '掛機狀態不是「已停止」，請稍後再試';
      const inv = await inventoryPage();
      if (!inv.allTab || !inv.searchEmpty) return '請把背包分頁設為「全部」並清空搜尋框';
      if (inv.rows.filter((x) => x.name === arrow).length > 1) return `背包中有多列【${arrow}】，無法可靠識別，已停止`;
      const maxBatches = !s.loop ? 1 : s.maxBatches;
      let b = 1;
      while (b <= maxBatches && targetQuiversMade < s.targetCount) {
        await checkpoint();
        P().batch = b;
        log(`── 第 ${b} 批 ──`);
        let k = min(s.quiversPerBatch, s.targetCount - targetQuiversMade);
        st = await statusChecked();
        const limitW = st.weightMax * s.maxWeightPercent / 100;
        const byWeight = Math.floor((limitW - st.weight + packPool * aw) / (q.perQuiver * aw) + 1e-9);
        if (byWeight < 1) {
          if (anyPos(quivers) && s.autoDeposit) { await packWeightCycle(`負重 ${pct(st.weightPercent)}%，再取得 ${q.perQuiver} 支會超過上限 ${s.maxWeightPercent}%`); continue; }
          throw new CraftAbort(`負重 ${pct(st.weightPercent)}% 已接近上限 ${s.maxWeightPercent}%，無法再取得箭矢（其他物品不會動），已停止`);
        }
        if (byWeight < k) { log(`受負重上限限制，這批只做 ${byWeight} 筒`); k = byWeight; }
        let need = k * q.perQuiver - packPool;
        let fromBag = min(Math.max(0, need), allowanceLeft);
        if (fromBag > 0) {
          const bagNow = (await inventoryPage()).qty(arrow);
          fromBag = min(fromBag, Math.max(0, bagNow - packPool));
          if (fromBag > 0) { allowanceLeft -= fromBag; packPool += fromBag; need -= fromBag; log(`使用背包原有的${arrow} ${fromBag} 支（允許額度剩 ${allowanceLeft}）`); }
        }
        if (need > 0) {
          const got = s.packSource === 'SHOP' ? await buyArrows(arrow, need) : await withdrawArrows(arrow, need);
          packPool += got;
          if (got < need) {
            k = Math.trunc(packPool / q.perQuiver);
            if (k < 1) throw new CraftAbort(`${arrow}不足 ${q.perQuiver} 支，無法做成箭矢筒`);
            log(`這批只做 ${k} 筒`);
          }
        }
        await packQuivers(arrow, q, k);
        if (s.autoDeposit) await deposit('本批完成，存倉');
        st = await statusChecked();
        log(`負重 ${pct(st.weightPercent)}%`);
        b++;
      }
      if (s.autoDeposit && anyPos(quivers)) await deposit('收尾存倉');
      if (packPool > 0) log(`背包中保留這次取得、未做成筒的${arrow} ${packPool} 支`);
      const done = targetQuiversMade >= s.targetCount;
      return `${done ? '完成目標' : '結束'}：做成${quiver} ${targetQuiversMade} 個` +
        (s.packSource === 'SHOP' ? `；購買${arrow} ${P().bought} 支、花費 ${nf(spent)} Zeny` : `；從倉庫領取${arrow} ${P().withdrawn} 支`) +
        `；存倉 ${mapText(P().deposited)}`;
    }

    async function packWeightCycle(why) {
      if (++weightCycles > MAX_WEIGHT_CYCLES) throw new CraftAbort('存倉次數超過上限，已停止');
      log('⏸ ' + why);
      const before = await statusChecked();
      await deposit('負重到上限，存倉');
      const after = await statusChecked();
      if (after.weight >= before.weight - 1e-9) throw new CraftAbort(`存倉後負重沒有下降（${pct(after.weightPercent)}%），已停止`);
      log(`✅ 負重 ${pct(before.weightPercent)}% → ${pct(after.weightPercent)}%，繼續下一批`);
    }

    async function buyArrows(arrow, need) {
      const [got, why] = await buyItem(s.packArrowId, arrow, need, (n) => Math.trunc((packPool + n) / PER_QUIVER) * PER_QUIVER - packPool);
      if (got < 1) throw new CraftAbort(`${why}，不夠再做 1 筒，不再購買`);
      return got;
    }

    async function buyItem(itemId, name, need, round) {
      stage('商店購買');
      await nav('shop');
      await shopPrep(itemId, name);
      let shop;
      try { shop = await waitShop(itemId, name, '讀取商店', ACTION, () => true); }
      catch (e) { if (e instanceof CraftAbort) throw new CraftAbort('商店無法使用：' + e.message); throw e; }
      const price = shop.price;
      if (price <= 0) throw new CraftAbort('讀不到商品單價');
      if (shop.zeny == null) throw new CraftAbort('讀不到持有 Zeny');
      const zeny = shop.zeny;
      const budgetLeft = s.maxBudgetZeny - spent;
      const byBudget = Math.max(0, min(2147483647, Math.floor(budgetLeft / price)));
      const byZeny = min(2147483647, Math.floor(zeny / price));
      let qty = min(need, byBudget, byZeny, 30000);
      let why = '';
      if (qty < need) {
        why = qty === byBudget ? `購買預算剩 ${nf(Math.max(0, budgetLeft))} Zeny` : qty === byZeny ? `持有 Zeny 只有 ${nf(zeny)}` : '遊戲一次最多買 30000 個';
        if (round) qty = round(qty);
        if (qty < 1) return [0, `${why}（單價 ${price}）`];
        log(`這次只買 ${qty} 個${name}（${why}）`);
      }
      const total = qty * price;
      const heldBefore = shop.held;
      const qq = qty;
      await act('輸入購買數量', () => page.shopSet(itemId, name, qq));
      await waitShop(itemId, name, '輸入購買數量', ACTION, (x) => x.value === qq && x.total === total);
      log(`購買${name} ×${qty}（單價 ${price}、共 ${nf(total)} Zeny）`);
      await act('購買', () => page.shopBuy(itemId, name, qq, price, total));
      P().waiting = true; pub();
      let after;
      try { after = await waitShop(itemId, name, '等待購買結果', RESULT, (x) => x.held !== heldBefore); }
      catch (e) { if (e instanceof CraftAbort) throw new CraftAbort(`商店購買失敗或結果不明：按下購買後 ${RESULT / 1000} 秒內背包的${name}沒有變化；為避免重複扣款不再購買，請到遊戲中確認`); throw e; }
      finally { P().waiting = false; }
      const got = after.held - heldBefore;
      const paid = after.zeny != null ? zeny - after.zeny : -1;
      if (got !== qty || paid !== total) throw new CraftAbort(`購買結果與預期不同（${name} +${got}、Zeny −${paid}，預期 +${qty}、−${total}），已停止`);
      spent += total;
      P().bought += got;
      P().zenySpent = spent;
      log(`✅ 購買成功${shop.shop ? `（${shop.shop}）` : ''}：${name} #${itemId} +${got}、Zeny −${nf(total)}（本次累計 ${nf(spent)}／預算 ${nf(s.maxBudgetZeny)}）`);
      pub();
      return [got, why];
    }

    async function withdrawArrows(arrow, need) {
      stage('倉庫領取');
      const bag = (await inventoryPage()).qty(arrow);
      const { stg, row, stored } = await storageLookup(arrow);
      if (!row) { await clearStorageSearch(); throw new CraftAbort(notFound(stg, arrow).replace('，背包也沒有', '')); }
      if (stg.withdraw.some((x) => x.checked)) throw new CraftAbort('倉庫中有其他已勾選要取出的物品，請先按「全部取消」');
      let take = min(need, stored);
      if (take < need) {
        take = Math.trunc((packPool + take) / PER_QUIVER) * PER_QUIVER - packPool;
        if (take < 1) { await clearStorageSearch(); throw new CraftAbort(`倉庫的【${arrow}】只剩 ${stored} 支，不夠再做 1 筒`); }
        log(`倉庫只剩 ${stored} 支，這次領 ${take} 支`);
      }
      await withdrawExact(arrow, row, take, stored, bag);
      P().withdrawn += take;
      log(`✅ 從倉庫領出${arrow} ×${take}（已核對）`);
      pub();
      return take;
    }

    async function packQuivers(arrow, q, k0) {
      const quiver = d.name(q.quiverId);
      let k = min(k0, Math.trunc(packPool / q.perQuiver));
      while (k > 0) {
        await checkpoint();
        stage('做成箭矢筒');
        const n = min(k, 100);
        const inv = await inventoryPage();
        const rows = inv.rows.filter((x) => x.name === arrow);
        if (rows.length !== 1) throw new CraftAbort(`背包中有 ${rows.length} 列【${arrow}】，無法可靠識別，已停止`);
        const arrowsBefore = rows[0].qty, quiversBefore = inv.qty(quiver);
        if (arrowsBefore < n * q.perQuiver) throw new CraftAbort(`背包中的${arrow}（${arrowsBefore}）少於預期，已停止`);
        if (!rows[0].selected) {
          await act('點選' + arrow, () => page.inventorySelect(rows[0].key, arrow));
          await waitInv('點選' + arrow, ACTION, (i) => i.rows.some((x) => x.key === rows[0].key && x.selected));
        }
        await actRetry('輸入箭矢筒數量（筒數）', () => page.quiverSet(arrow, quiver, n));
        await sleep(POLL);
        await act('做成' + quiver, () => page.quiverClick(arrow, quiver, n));
        let after;
        try { after = await waitInv('等待' + quiver, RESULT, (x) => x.qty(quiver) !== quiversBefore); }
        catch (e) { if (e instanceof CraftAbort) throw new CraftAbort(`按下「做成${quiver}」後背包沒有變化，結果不明，已停止（不重複送出）`); throw e; }
        const made = after.qty(quiver) - quiversBefore, used = arrowsBefore - after.qty(arrow);
        if (made !== n || used !== n * q.perQuiver) throw new CraftAbort(`箭矢筒結果與預期不同（${quiver} +${made}、${arrow} −${used}，預期 +${n}、−${n * q.perQuiver}），已停止`);
        packPool -= used;
        inc(quivers, q.quiverId, made);
        targetQuiversMade += made;
        P().quiversMade += made;
        P().targetDone = targetQuiversMade;
        log(`✅ ${arrow} ×${used} 做成 ${quiver} ×${made}（已核對）`);
        pub();
        k -= n;
      }
    }

    async function shopPrep(itemId, name) {
      let a = await shopPrepScope(itemId, name, 'general');
      if (a.missing) {
        log(`通用商店沒有賣【${name} #${itemId}】，改用「搜尋本城所有商店」找城鎮商店`);
        a = await shopPrepScope(itemId, name, 'town');
      }
      if (!a.done) throw new CraftAbort(`商店一直沒有顯示【${name} #${itemId}】的購買欄，已停止`);
      if (a.note) log(`在「${a.note}」找到【${name} #${itemId}】`);
    }

    async function shopPrepScope(itemId, name, scope) {
      for (let i = 0; i < 6; i++) {
        if (stop) throw new CraftStop();
        await sleep(GAP);
        const a = page.shopPrep(itemId, name, scope);
        if (!a.ok) {
          const e = a.error || '商店無法使用';
          throw new CraftAbort(e.startsWith('目前所在城鎮沒有販售') ? e : '商店無法使用：' + e);
        }
        if (a.done || a.missing) return a;
        await sleep(POLL);
      }
      return { ok: true, done: false, missing: false, note: null };
    }

    const waitShop = (itemId, name, what, timeout, ok) => waitFor(() => page.shop(itemId, name), ok, (x) => x.ok, (x) => x.error, what, timeout);

    // ───────── 聖水／配藥 ─────────

    function setProduce(rec) {
      hw = rec;
      hwName = d.name(rec.item);
      main = rec.consumed[0];
      if (!main) throw new CraftAbort(`【${hwName}】的配方沒有會消耗的材料，與預期不同，已停止`);
      bottle = d.name(main.itemId);
    }

    const have = (row, name) => row.mats.filter((m) => m.name === name).reduce((a, m) => a + m.have, 0);

    const sourceText = () => s.bottleSource === 'STORAGE_FIRST' ? (s.buyEnabled ? '倉庫優先，不夠時商店補貨' : '倉庫優先（購買已停用）') : s.bottleSource === 'STORAGE_ONLY' ? '只從倉庫領取' : '只從商店購買';

    async function runHolyWater() {
      const hwRecipe = d.holyWater;
      if (!hwRecipe) throw new CraftAbort('遊戲資料中找不到聖水（天使之淚）的製作配方');
      if (hwRecipe.mats.length !== 1) return '聖水配方的材料不是只有一種，與預期不同，已停止';
      setProduce(hwRecipe);
      const perCraft = hw.mats[0].qty;
      P().material = bottle;
      spent = 0;
      const bw = d.weight(hw.mats[0].itemId), hwW = d.weight(hw.item);
      const net = hwW - bw * perCraft;
      produceRoom = Math.max(bw, net);
      log(`▶ 開始：${hwName}（${hw.skillName}）＝ ${bottle} ×${perCraft}；SP ${hw.sp}（遊戲資料）；${bottle}每個重 ${bw.toFixed(2)}、${hwName}重 ${hwW.toFixed(2)}`);
      log(`目標 ${hwName} ×${s.targetCount}；空瓶來源：${sourceText()}；每批最多領 ${s.materialsPerBatch}、最多買 ${s.buyPerBatch}；預算 ${nf(s.maxBudgetZeny)} Zeny；負重上限 ${s.maxWeightPercent}%` +
        (s.maxWeightPercent >= GAME_CRAFT_WEIGHT_LIMIT ? `（負重 50% 以上 SP 不會自然回復，製作時以 ${effectiveCraftLimit(s)}% 為上限）` : '') +
        `；SP 低於 ${s.sitBelowPercent}% 坐下、恢復到 ${s.standAtPercent}% 站起`);
      let st = await statusChecked();
      if (st.idle !== 'idle') return st.idle === 'running' ? '請先停止掛機再開始自動製作' : '掛機狀態不是「已停止」，請稍後再試';
      let inv = await inventoryPage();
      if (!inv.allTab || !inv.searchEmpty) return '請把背包分頁設為「全部」並清空搜尋框';
      log(`開始前背包已有${hwName} ×${inv.qty(hwName)}、${bottle} ×${inv.qty(bottle)}（原有的聖水不會存倉）`);
      const pr = await producePage();
      if (!pr.hasSection || !findProduceRow(pr)) return `職業頁的「製作」中沒有${hwName}（${hw.skillName}）：這個角色可能沒有學這個技能`;
      const canBuy = s.buyEnabled && s.bottleSource !== 'STORAGE_ONLY';
      let noMoreBuy = '', endReason = null;
      const maxBatches = !s.loop ? 1 : s.maxBatches;
      let b = 1;
      outer: while (b <= maxBatches && targetArrowsMade < s.targetCount) {
        await checkpoint();
        P().batch = b;
        log(`── 第 ${b} 批 ──`);
        const remaining = s.targetCount - targetArrowsMade;
        const want = min(s.materialsPerBatch, remaining * perCraft);
        inv = await inventoryPage();
        let bag = inv.qty(bottle);
        let need = want - bag;
        if (need > 0) {
          st = await statusChecked();
          const limitW = st.weightMax * effectiveCraftLimit(s) / 100;
          const perUnit = Math.max(bw, hwW);
          const byWeight = perUnit <= 0 ? 2147483647 : Math.floor((limitW - st.weight) / perUnit + 1e-9);
          if (byWeight < 1) { await weightCycle('負重已到上限，先存聖水才能取得空瓶', Math.max(bw, net)); continue outer; }
          if (byWeight < need) { log(`受負重上限限制，這批空瓶從 ${need} 縮小為 ${byWeight}`); need = byWeight; }
          if (s.bottleSource !== 'SHOP_ONLY') {
            stage('倉庫領取空瓶');
            const { row, stored } = await storageLookup(bottle);
            const take = min(need, stored);
            if (row && take > 0) {
              if (take < need) log(`倉庫只有${bottle} ×${stored}，先領 ${take}` + (canBuy && !noMoreBuy ? '，不夠的到商店買' : ''));
              await withdrawExact(bottle, row, take, stored, bag);
              P().withdrawn += take;
              log(`✅ 從倉庫領出${bottle} ×${take}（已核對）`);
              need -= take; bag += take;
            } else {
              await clearStorageSearch();
              log(!row ? `倉庫中沒有${bottle}` + (canBuy ? '，改到商店購買' : '') : `倉庫的${bottle}已用完`);
            }
          }
          if (need > 0 && canBuy && !noMoreBuy) {
            const [got, why] = await buyHereOrTravel(hw.mats[0].itemId, bottle, min(need, s.buyPerBatch));
            bag += got;
            if (got < 1 || why) { noMoreBuy = why || '無法購買'; log('停止購買：' + noMoreBuy); }
          } else if (need > 0 && !canBuy && bag < 1) {
            endReason = `${bottle}不足：倉庫沒有${bottle}` + (s.bottleSource === 'STORAGE_ONLY' ? '（設定為只從倉庫領取）' : '（購買已停用）');
            break;
          }
        }
        if (bag < perCraft) { endReason = noMoreBuy ? `${bottle}不足，而且無法再購買（${noMoreBuy}）` : `${bottle}不足：倉庫與背包都沒有${bottle}`; break; }
        const crafts = min(remaining, Math.trunc(bag / perCraft));
        let done = 0;
        while (done < crafts && targetArrowsMade < s.targetCount) {
          await checkpoint();
          st = await statusChecked();
          if (st.idle !== 'idle') throw new CraftAbort('角色開始掛機或狀態改變，已停止自動製作');
          const row = findProduceRow(await producePage());
          if (!row || have(row, bottle) < perCraft) { log(`背包中已沒有${bottle}可以製作`); break; }
          const spEach = row.sp > 0 ? row.sp : (hw.sp != null ? hw.sp : 10);
          const floorSp = Math.ceil(st.maxSp * s.sitBelowPercent / 100);
          const bySp = Math.trunc((st.sp - floorSp) / spEach);
          if (st.sp < spEach || bySp < 1) { await recoverSp(st); continue; }
          const limitW = st.weightMax * effectiveCraftLimit(s) / 100;
          const byWeight = net <= 0 ? 2147483647 : Math.floor((limitW - st.weight) / net + 1e-9);
          if (byWeight < 1) { await weightCycle(`負重 ${pct(st.weightPercent)}%，下一次製作會超過上限 ${effectiveCraftLimit(s)}%`, Math.max(bw, net)); continue; }
          const chunk = min(crafts - done, s.targetCount - targetArrowsMade, Math.trunc(have(row, bottle) / perCraft), row.max, bySp, byWeight);
          if (chunk < 1) throw new CraftAbort('遊戲目前不允許製作（數量上限為 0）');
          done += await produceChunk(chunk, perCraft);
        }
        if (s.autoDeposit) await deposit('本批完成，存倉');
        b++;
      }
      if (s.autoDeposit && anyPos(loose)) await deposit('結束前存倉');
      const head = targetArrowsMade >= s.targetCount ? '完成目標' : endReason || '結束';
      return `${head}：${hwName} 實際製作 ${targetArrowsMade} 個（目標 ${s.targetCount}）；消耗${bottle} ${P().consumed} 個；` +
        `從倉庫領 ${P().withdrawn}、購買 ${P().bought} 個（花費 ${nf(spent)} Zeny）；存倉 ${P().depositRuns} 次` +
        (P().deposited.size ? `（${mapText(P().deposited)}）` : '');
    }

    function pharmacyMats(rec) {
      const list = rec.consumed.map((m) => ({ name: d.name(m.itemId), qty: m.qty, weight: d.weight(m.itemId), onRow: true }));
      const bowlItem = d.medicineBowl;
      const add = (name, qty) => {
        const i = list.findIndex((x) => x.name === name);
        const it = (bowlItem && name === bowlItem.name) ? bowlItem : d.itemByName(name);
        const w = it ? it.weight : 0;
        if (i < 0) list.push({ name, qty, weight: w, onRow: false }); else if (qty > list[i].qty) list[i] = Object.assign({}, list[i], { qty });
      };
      if (rec.skill === PHARMACY_SKILL) {
        if (!bowlItem) return [list, '遊戲資料中找不到【藥缽】（配藥每次都會用掉 1 個），已停止'];
        add(bowlItem.name, 1);
      }
      for (const x of s.pharmacyExtras) {
        if (rec.required.some((m) => d.name(m.itemId) === x.name)) continue;
        add(x.name, x.perCraft);
      }
      return [list, null];
    }

    async function runPharmacy() {
      const rec = d.pharmacyRecipe(s.produceItemId);
      if (!rec || d.name(rec.item) !== s.produceItemName) return `遊戲資料中找不到【${s.produceItemName}】的配藥配方`;
      if (!rec.consumed.length) return `【${s.produceItemName}】的配方沒有會消耗的材料，與預期不同，已停止`;
      setProduce(rec);
      P().material = rec.consumed.map((m) => d.name(m.itemId)).join('、');
      if (s.useGameBatch) return runGameBatchLoop(produceSpec(rec));
      const [mats, matErr] = pharmacyMats(rec);
      if (matErr) return matErr;
      const matW = mats.reduce((a, m) => a + m.qty * m.weight, 0), prodW = d.weight(rec.item);
      const net = prodW - matW;
      const perUnit = Math.max(matW, prodW);
      produceRoom = Math.max(perUnit, 0);
      log(`▶ 開始：${d.produceText(rec)}；技能 ${rec.skillName}；SP ${rec.sp}（遊戲資料）；每次材料重 ${matW.toFixed(2)}、成品重 ${prodW.toFixed(2)}`);
      const off = mats.filter((m) => !m.onRow);
      if (off.length) log('　另外每做 1 個也會領／用：' + off.map((m) => `${m.name} ×${m.qty}` + (m.name === MEDICINE_BOWL_NAME && !s.pharmacyExtras.some((x) => x.name === m.name) ? '（遊戲每次配藥都會用掉，自動加上）' : '（自己勾選）')).join('、'));
      log(`目標 ${hwName} ×${s.targetCount}（以背包實際增加計算，失敗也會消耗材料）；每批最多做 ${s.craftsPerBatch}；` +
        (s.pharmacyBuy && s.pharmacyBuyNames.length ? `材料先用背包與倉庫，${s.pharmacyBuyNames.join('、')} 不夠時到商店買到 ${nf(s.pharmacyStockTarget)} 個${s.travelToBuy ? '（這裡沒賣就飛到有賣的城鎮買）' : ''}；` : '材料只從背包與倉庫取得（不購買）；') +
        `負重上限 ${s.maxWeightPercent}%` + (s.maxWeightPercent >= GAME_CRAFT_WEIGHT_LIMIT ? `（負重 50% 以上 SP 不會自然回復，製作時以 ${effectiveCraftLimit(s)}% 為上限）` : '') +
        `；SP 低於 ${s.sitBelowPercent}% 坐下、恢復到 ${s.standAtPercent}% 站起`);
      let st = await statusChecked();
      if (st.idle !== 'idle') return st.idle === 'running' ? '請先停止掛機再開始自動製作' : '掛機狀態不是「已停止」，請稍後再試';
      let inv = await inventoryPage();
      if (!inv.allTab || !inv.searchEmpty) return '請把背包分頁設為「全部」並清空搜尋框';
      log(`開始前背包：${hwName} ×${inv.qty(hwName)}；` + [...rec.required.map((m) => d.name(m.itemId)), ...mats.map((m) => m.name)].map((n) => `${n} ×${inv.qty(n)}`).join('、') + '（背包原有的材料會先使用；原有的成品不會存倉）');
      const pr = await producePage();
      const first = pr.hasSection ? findProduceRow(pr) : null;
      if (!first) return `職業頁的「製作」中沒有${hwName}（${rec.skillName}）：這個角色可能沒有學配藥，或畫面格式與預期不同` + (pr.skipped.length ? `（讀不懂的項目：${pr.skipped.slice(0, 6).join('、')}）` : '');
      let spEach = first.sp > 0 ? first.sp : (rec.sp || 0);
      if (spEach <= 0) return `讀不到${hwName}每次消耗的 SP，已停止`;
      if (rec.sp != null && rec.sp !== first.sp) log(`ⓘ 畫面上的 SP 消耗（${first.sp}）與遊戲資料（${rec.sp}）不同，以畫面為準`);
      st = await statusChecked();
      if (st.maxSp >= 1 && st.maxSp < spEach) return `最大 SP（${st.maxSp}）不夠製作 1 個（每個 ${spEach}），已停止`;
      if (st.maxSp > 0) {
        const floorSp = Math.ceil(st.maxSp * s.sitBelowPercent / 100), standSp = Math.floor(st.maxSp * s.standAtPercent / 100);
        if (standSp - floorSp < spEach) return `SP 門檻設定下，恢復到 ${s.standAtPercent}%（${standSp}）後也低於坐下門檻＋每個消耗（${floorSp}＋${spEach}），做不了 1 個；請調低坐下門檻或調高恢復門檻`;
      }
      let endReason = null;
      const maxBatches = !s.loop ? 1 : s.maxBatches;
      let b = 1;
      outer: while (b <= maxBatches && targetArrowsMade < s.targetCount) {
        await checkpoint();
        P().batch = b;
        log(`── 第 ${b} 批 ──`);
        let want = min(s.craftsPerBatch, s.targetCount - targetArrowsMade);
        await ensureRequired(rec);
        st = await statusChecked();
        const limitW = st.weightMax * effectiveCraftLimit(s) / 100;
        const byWeight = perUnit <= 0 ? 2147483647 : Math.floor((limitW - st.weight) / perUnit + 1e-9);
        if (byWeight < 1) {
          if (!anyPos(loose)) { endReason = `負重 ${pct(st.weightPercent)}% 已到上限，而且沒有這次做出的藥水可以存，請整理背包後再試`; break; }
          await weightCycle('負重已到上限，先存這次做出的藥水才能領材料', perUnit);
          continue outer;
        }
        if (byWeight < want) { log(`受負重上限限制，這批從 ${want} 個縮小為 ${byWeight} 個`); want = byWeight; }
        inv = await inventoryPage();
        const bag = new Map(mats.map((m) => [m.name, inv.qty(m.name)]));
        let shortName = null;
        for (const m of mats) {
          const name = m.name;
          const need = want * m.qty - bag.get(name);
          if (need <= 0) continue;
          stage('倉庫查詢' + name);
          let lk = await storageLookup(name);
          const haveAll = bag.get(name) + (lk.row ? lk.stored : 0);
          if (haveAll < want * m.qty && s.pharmacyBuy && s.pharmacyBuyNames.includes(name)) {
            if ((await restockFromShop(m, haveAll, lk.row ? lk.stored : 0, want * m.qty)) > 0) {
              bag.set(name, (await inventoryPage()).qty(name));
              lk = await storageLookup(name);
            }
          }
          const possible = Math.trunc((bag.get(name) + (lk.row ? lk.stored : 0)) / m.qty);
          if (possible < want) {
            log(`【${name}】背包 ${bag.get(name)}＋倉庫 ${lk.row ? lk.stored : 0}，每個需要 ${m.qty}：最多做 ${possible} 個`);
            want = possible;
            if (shortName == null) shortName = name;
          }
          if (want < 1) break;
        }
        await clearStorageSearch();
        if (want < 1) {
          endReason = `材料不足：【${shortName}】背包與倉庫加起來不夠做 1 個${hwName}` +
            (s.pharmacyBuy && shortName != null && s.pharmacyBuyNames.includes(shortName) ? '（商店補貨也買不到，原因見上方紀錄）' : '（只用背包與倉庫，不會購買）');
          break;
        }
        for (const m of mats) {
          const name = m.name;
          const need = want * m.qty - bag.get(name);
          if (need <= 0) continue;
          await checkpoint();
          stage('倉庫領取' + name);
          const { stg, row, stored } = await storageLookup(name);
          if (!row || stored < need) throw new CraftAbort(!row ? notFound(stg, name) : `倉庫的【${name}】只剩 ${stored}（需要 ${need}），數量在查詢後改變了，已停止`);
          await withdrawExact(name, row, need, stored, bag.get(name));
          bag.set(name, bag.get(name) + need);
          P().withdrawn += need;
          log(`✅ 從倉庫領出【${name}】×${need}（已核對）`);
        }
        let done = 0, spRecoveries = 0;
        while (done < want && targetArrowsMade < s.targetCount) {
          await checkpoint();
          st = await statusChecked();
          if (st.idle !== 'idle') throw new CraftAbort('角色開始掛機或狀態改變，已停止自動製作');
          const row = findProduceRow(await producePage());
          if (!row) throw new CraftAbort(`職業頁的「製作」中找不到${hwName}，已停止`);
          for (const req of rec.required) {
            const rn = d.name(req.itemId);
            if (have(row, rn) < 1) throw new CraftAbort(`缺少【${rn}】（需要持有、不會消耗），已停止`);
          }
          const byMats = Math.min(...mats.map((m) => Math.trunc((m.onRow ? have(row, m.name) : bag.get(m.name)) / m.qty)));
          if (byMats < 1) { log('背包中的材料已經不夠做下一個'); break; }
          if (row.sp > 0) spEach = row.sp;
          const floorSp = Math.ceil(st.maxSp * s.sitBelowPercent / 100);
          const bySp = Math.trunc((st.sp - floorSp) / spEach);
          if (st.sp < spEach || bySp < 1) {
            if (++spRecoveries > MAX_SP_RECOVERIES_WITHOUT_CRAFT) throw new CraftAbort(`已連續恢復 SP ${MAX_SP_RECOVERIES_WITHOUT_CRAFT} 次仍然不能製作（SP ${st.sp}/${st.maxSp}，每個 ${spEach}），已停止`);
            await recoverSp(st);
            continue;
          }
          const lim = st.weightMax * effectiveCraftLimit(s) / 100;
          const byW = net <= 0 ? 2147483647 : Math.floor((lim - st.weight) / net + 1e-9);
          if (byW < 1) { await weightCycle(`負重 ${pct(st.weightPercent)}%，下一次製作會超過上限 ${effectiveCraftLimit(s)}%`, perUnit); continue; }
          const chunk = min(want - done, s.targetCount - targetArrowsMade, byMats, row.max, bySp, byW);
          if (chunk < 1) throw new CraftAbort(`遊戲目前不允許製作${hwName}（畫面上這次最多做 ${row.max} 個；SP ${st.sp}/${st.maxSp}、材料夠做 ${byMats} 個），已停止`);
          const tries = await produceChunk(chunk, main.qty);
          if (tries > 0) spRecoveries = 0;
          done += tries;
          for (const m of mats.filter((x) => !x.onRow)) bag.set(m.name, Math.max(0, bag.get(m.name) - tries * m.qty));
        }
        if (s.autoDeposit) await deposit('本批完成，存倉');
        if (done === 0) { endReason = '這一批沒有製作任何東西（材料或遊戲狀態與預期不同），已停止'; break; }
        b++;
      }
      if (s.autoDeposit && anyPos(loose)) await deposit('結束前存倉');
      const head = targetArrowsMade >= s.targetCount ? '完成目標' : endReason || '結束';
      return `${head}：${hwName} 實際製作 ${targetArrowsMade} 個（目標 ${s.targetCount}）；成功 ${P().craftOk} 次、失敗 ${P().craftFail} 次；從倉庫領材料 ${P().withdrawn} 個；存倉 ${P().depositRuns} 次` +
        (P().deposited.size ? `（${mapText(P().deposited)}）` : '') + '；沒用完的材料與說明書留在背包';
    }

    // ── 飛到有賣的城鎮買 ──

    const notSoldHere = (e) => { const m = e.message || ''; return m.startsWith('目前所在城鎮沒有販售') || m.includes('沒有顯示'); };

    async function whereNow() {
      await nav('console');
      const [name, err] = page.where();
      if (!name) throw new CraftAbort('讀不到目前所在的地圖：' + err);
      return name;
    }

    async function travelTo(map) {
      stage('前往' + map);
      await nav('console');
      for (let i = 0; i < 10; i++) {
        await checkpoint();
        const a = page.travelStep(map);
        if (!a.ok) throw new CraftAbort(`前往【${map}】失敗：${a.error}`);
        if (a.done) { log(`🧭 已到達【${map}】`); return; }
        if (a.note === 'go') {
          for (let waited = 0; ; waited += POLL) {
            await sleep(POLL);
            if (page.where()[0] === map) { log(`🧭 已到達【${map}】`); return; }
            if (waited >= TRAVEL) throw new CraftAbort(`按了「前往」，但 ${TRAVEL / 1000} 秒內沒有到達【${map}】，已停止`);
            await checkpoint();
          }
        }
        await sleep(GAP);
      }
      throw new CraftAbort(`無法完成「前往其他地圖」到【${map}】，已停止`);
    }

    const sellTownFor = (itemId) => { const l = d.sellTowns.get(itemId); return l && l[0] ? l[0] : null; };

    async function returnHome(origin) {
      if (origin == null) return;
      try { await travelTo(origin); }
      catch (e) { if (e instanceof CraftStop) log(`⚠ 已停止，角色留在目前的城鎮（原本在【${origin}】）`); else log(`⚠ 飛回【${origin}】失敗：${e.message}（請手動回去）`); }
    }

    async function buyHereOrTravel(itemId, name, need) {
      try { return await buyItem(itemId, name, need); }
      catch (e) {
        if (!(e instanceof CraftAbort) || !notSoldHere(e)) throw e;
        const town = sellTownFor(itemId);
        if (!s.travelToBuy || !town) return [0, `這個城鎮的商店沒有賣【${name}】` + (town ? `（${town.name}的${town.shop}有賣；沒有勾「飛過去買」）` : '')];
        const origin = await whereNow();
        log(`🧭 這個城鎮沒有賣【${name}】，飛到【${town.name}】（${town.shop}）買，買完飛回【${origin}】`);
        try {
          await travelTo(town.name);
          return await buyItem(itemId, name, need);
        } finally { await returnHome(origin); }
      }
    }

    async function restockFromShop(m, haveN, stored, needNow) {
      const bowlItem = d.medicineBowl;
      const item = (bowlItem && m.name === bowlItem.name) ? bowlItem : d.itemByName(m.name);
      if (!item) { log(`⚠ 遊戲資料中找不到【${m.name}】，無法到商店買`); return 0; }
      const goal = Math.max(s.pharmacyStockTarget, needNow);
      const storageRoom = STORAGE_STACK_MAX - stored;
      const toBuy = min(goal - haveN, storageRoom);
      if (storageRoom < 1) { log(`⚠ 倉庫的【${m.name}】已經有 ${nf(stored)} 個（倉庫同一種物品最多 ${nf(STORAGE_STACK_MAX)} 個），不再買`); return 0; }
      if (toBuy < 1) return 0;
      if (toBuy < goal - haveN) log(`倉庫同一種物品最多 ${nf(STORAGE_STACK_MAX)} 個：【${m.name}】最多再買 ${nf(toBuy)} 個`);
      log(`🛒 【${m.name}】背包＋倉庫只有 ${nf(haveN)} 個，到商店買到 ${nf(goal)} 個（需要再買 ${nf(toBuy)}）`);
      let bought = 0, origin = null;
      try {
        let round = 0;
        while (bought < toBuy && round < 200) {
          await checkpoint();
          const st = await statusChecked();
          const room = st.weightMax * s.maxWeightPercent / 100 - st.weight;
          const byWeight = item.weight > 0 ? Math.floor(room / item.weight) : 30000;
          const chunk = min(min(toBuy - bought, 30000), byWeight);
          if (chunk < 1) { log(`⚠ 負重 ${pct(st.weightPercent)}% 已到上限 ${s.maxWeightPercent}%，無法再買【${m.name}】`); break; }
          let res;
          try { res = await buyItem(item.id, m.name, chunk); }
          catch (e) {
            if (!(e instanceof CraftAbort) || !(round === 0 && origin == null && notSoldHere(e))) throw e;
            const town = sellTownFor(item.id);
            if (!s.travelToBuy || !town) {
              log(`⚠ 這個城鎮的商店沒有賣【${m.name}】，不買` + (!town ? '（請到有賣的城鎮再開始）' : `（${town.name}的${town.shop}有賣；沒有勾「飛過去買」）`));
              return bought;
            }
            origin = await whereNow();
            log(`🧭 這個城鎮沒有賣【${m.name}】，飛到【${town.name}】（${town.shop}）買，買完存當地倉庫，再飛回【${origin}】`);
            await travelTo(town.name);
            continue;
          }
          const [got, why] = res;
          if (got < 1) { log(`⚠ 買不到【${m.name}】：${why}`); break; }
          await depositBought(m.name, got);
          bought += got;
          if (why) { log(`⏹ 【${m.name}】停止購買：${why}`); break; }
          round++;
        }
      } finally { await returnHome(origin); }
      if (bought > 0) log(`✅ 【${m.name}】這次共買了 ${nf(bought)} 個並存進倉庫`);
      return bought;
    }

    // ───────── 🛒 自動購買 ─────────

    async function runShopping() {
      const items = [];
      for (const w of s.shopList) {
        const it = d.items.get(w.itemId);
        if (!it || it.name !== w.name) return `遊戲資料中找不到【${w.name}】（#${w.itemId}）`;
        items.push([w, it]);
      }
      spent = 0;
      P().material = items.map((x) => x[1].name).join('、');
      log('▶ 開始自動購買：' + items.map(([w, it]) => `${it.name} 買到 ${nf(w.target)} 個`).join('、'));
      log(`　${s.shopDeposit ? '買到的存進倉庫（目標＝背包＋倉庫）' : '買到的留在背包（目標＝背包）'}；購買預算 ${nf(s.maxBudgetZeny)} Zeny；負重上限 ${s.maxWeightPercent}%` +
        (s.travelToBuy ? '；這裡沒賣就飛到有賣的城鎮買，買完飛回來' : '；這裡沒賣的不買'));
      const st = await statusChecked();
      if (st.idle !== 'idle') return st.idle === 'running' ? '請先停止掛機再開始自動購買' : '掛機狀態不是「已停止」（停止中或補算中），請稍後再試';
      const counts = new Map();
      const stg = await storagePage('');
      if (s.shopDeposit && !stg.canUse) throw new CraftAbort('這裡不能使用倉庫：買到的東西無法存倉，請到城鎮再開始（或取消「存進倉庫」）');
      for (const [, it] of items) counts.set(it.id, [stg.bagQty(it.name), stg.storedQty(it.name)]);
      const haveOf = (it) => { const c = counts.get(it.id); return s.shopDeposit ? c[0] + c[1] : c[0]; };
      const needOf = (w, it) => Math.max(0, w.target - haveOf(it));
      for (const [w, it] of items) log(`　【${it.name}】現在 ${nf(haveOf(it))} 個${s.shopDeposit ? `（背包 ${nf(counts.get(it.id)[0])}、倉庫 ${nf(counts.get(it.id)[1])}）` : ''}，` +
        (needOf(w, it) > 0 ? `要買 ${nf(needOf(w, it))} 個` : '已經夠了'));
      const notHere = [], stopped = [];
      for (const [w, it] of items.filter(([w2, it2]) => needOf(w2, it2) > 0)) {
        const res = await shopBuyLoop(w, it, counts, needOf(w, it), true);
        if (res === 'notHere') notHere.push([w, it]); else if (res != null) stopped.push(`${it.name}：${res}`);
      }
      let origin = null;
      if (notHere.length) {
        for (const [, it] of notHere.filter(([, it2]) => !sellTownFor(it2.id))) { log(`⚠ 這個城鎮的商店沒有賣【${it.name}】，遊戲資料中也沒有城鎮商店有賣，不買`); stopped.push(`${it.name}：沒有地方賣`); }
        const groups = new Map();
        for (const x of notHere) { const t = sellTownFor(x[1].id); if (t) { if (!groups.has(t.name)) groups.set(t.name, []); groups.get(t.name).push(x); } }
        if (groups.size && !s.travelToBuy) {
          for (const [town, g] of groups) for (const [, it] of g) { log(`⚠ 這個城鎮的商店沒有賣【${it.name}】（${town}的${sellTownFor(it.id).shop}有賣；沒有勾「飛過去買」）`); stopped.push(`${it.name}：這裡沒賣`); }
        } else if (groups.size) {
          try {
            for (const [town, g] of groups) {
              await checkpoint();
              if (origin == null) origin = await whereNow();
              log(`🧭 這個城鎮沒有賣 ${g.map((x) => `【${x[1].name}】`).join('、')}，飛到【${town}】（${[...new Set(g.map((x) => sellTownFor(x[1].id).shop))].join('、')}）買`);
              await travelTo(town);
              for (const [w, it] of g) {
                if (needOf(w, it) < 1) continue;
                const res = await shopBuyLoop(w, it, counts, needOf(w, it), false);
                if (res != null) stopped.push(`${it.name}：${res}`);
              }
            }
          } finally { await returnHome(origin); }
        }
      }
      for (const [w, it] of items) log(`　【${it.name}】${nf(haveOf(it))}／${nf(w.target)} 個` + (needOf(w, it) === 0 ? ' ✔' : `（還差 ${nf(needOf(w, it))}）`));
      const summary = `購買 ${nf(P().bought)} 個、花費 ${nf(spent)} Zeny`;
      return items.every(([w, it]) => needOf(w, it) === 0) ? `完成購買：${summary}` : `沒有全部買到（${summary}）：${(stopped.length ? stopped : ['請看上面的紀錄']).join('；')}`;
    }

    async function shopBuyLoop(w, it, counts, need, allowNotSold) {
      let bought = 0, round = 0;
      while (bought < need && round < 200) {
        await checkpoint();
        const st = await statusChecked();
        const room = st.weightMax * s.maxWeightPercent / 100 - st.weight;
        const byWeight = it.weight > 0 ? Math.floor(room / it.weight) : 30000;
        const storageRoom = s.shopDeposit ? STORAGE_STACK_MAX - counts.get(it.id)[1] : 2147483647;
        const chunk = min(need - bought, 30000, byWeight, storageRoom);
        if (storageRoom < 1) { log(`⚠ 倉庫的【${it.name}】已經 ${nf(counts.get(it.id)[1])} 個（倉庫同一種最多 ${nf(STORAGE_STACK_MAX)} 個），不再買`); return '倉庫已滿'; }
        if (chunk < 1) { log(`⚠ 負重 ${pct(st.weightPercent)}% 已到上限 ${s.maxWeightPercent}%，無法再買【${it.name}】`); return '負重已到上限'; }
        let res;
        try { res = await buyItem(it.id, it.name, chunk); }
        catch (e) {
          if (!(e instanceof CraftAbort) || !(round === 0 && notSoldHere(e))) throw e;
          if (allowNotSold) return 'notHere';
          log(`⚠ 到了這裡，商店卻沒有賣【${it.name}】（遊戲資料與畫面不同），不買`);
          return '這裡沒有賣';
        }
        const [got, why] = res;
        if (got < 1) { log(`⚠ 買不到【${it.name}】：${why}`); return why || '買不到'; }
        const c = counts.get(it.id);
        if (s.shopDeposit) { await depositBought(it.name, got); counts.set(it.id, [c[0], c[1] + got]); } else counts.set(it.id, [c[0] + got, c[1]]);
        bought += got;
        if (why) { log(`⏹ 【${it.name}】停止購買：${why}`); return why; }
        round++;
      }
      if (bought > 0) log(`✅ 【${it.name}】這次買了 ${nf(bought)} 個` + (s.shopDeposit ? '並存進倉庫' : ''));
      return null;
    }

    async function depositBought(name, qty) {
      await checkpoint();
      stage('存倉');
      const stg = await storagePage('');
      if (!stg.canUse) throw new CraftAbort('這裡不能使用倉庫，買到的材料無法存倉，已停止');
      if (stg.deposit.some((x) => x.checked)) throw new CraftAbort('背包中有其他已勾選要存入的物品，請先按「全部取消」');
      const rows = stg.deposit.filter((x) => x.name === name);
      if (rows.length !== 1) throw new CraftAbort(!rows.length ? `背包裡找不到剛買的【${name}】，已停止` : `背包中有 ${rows.length} 列【${name}】，無法確定要存哪一列`);
      if (rows[0].locked) throw new CraftAbort(`【${name}】已上鎖，不能存倉，已停止`);
      const bagBefore = stg.bagQty(name), storedBefore = stg.storedQty(name);
      const take = min(min(qty, rows[0].qty), STORAGE_STACK_MAX - storedBefore);
      if (take < 1) { log(`⚠ 倉庫的【${name}】已經 ${nf(storedBefore)} 個（上限 ${nf(STORAGE_STACK_MAX)}），買到的留在背包`); return; }
      await pick('deposit', rows[0], name, take);
      await act('存入', () => page.storageRun('deposit', [rows[0].key]));
      const res = await waitStorage('等待存倉結果', RESULT, (x) => !x.loading && x.bagQty(name) <= bagBefore - take);
      const bagDelta = bagBefore - res.bagQty(name), storeDelta = res.storedQty(name) - storedBefore;
      if (bagDelta !== take || (storeDelta !== take && !(await storageGainConfirmed(name, take, storedBefore))))
        throw new CraftAbort(`存倉結果與預期不同（${name}：背包 −${bagDelta}、倉庫 +${storeDelta}，預期 ${take}），已停止`);
      inc(P().deposited, name, take);
      P().depositRuns++;
      log(`✅ 已存倉：${name} ×${nf(take)}（已核對）`);
      pub();
    }

    async function storageGainConfirmed(name, qty, storedBefore) {
      for (let i = 0; i < 3; i++) {
        await sleep(1000);
        const again = page.storage();
        if (again.ok && !again.loading && again.storedQty(name) - storedBefore === qty) {
          log(`ℹ 倉庫清單稍晚才更新【${name}】的數量，重新讀取後已核對（倉庫 +${nf(qty)}）`);
          return true;
        }
      }
      const stored = (await storagePage(name)).storedQty(name);
      if (stored >= qty) { log(`ℹ 倉庫清單沒有顯示【${name}】的數量變化；用倉庫搜尋確認倉庫有 ${nf(stored)} 個，背包也少了 ${nf(qty)}，視為存倉成功`); return true; }
      log(`⚠ 用倉庫搜尋【${name}】，倉庫只有 ${nf(stored)} 個，少於這次存入的 ${nf(qty)} 個`);
      return false;
    }

    // ───────── 賣箭矢、SP 藥水 ─────────

    async function sellArrows(onlyMade) {
      let soldStacks = 0, soldQty = 0;
      const rec = d.recipe(s.materialId);
      const outputs = new Set(rec ? rec.make.map((m) => d.name(m.itemId)) : []);
      const names = [...new Set(s.sellArrows.filter((n) => outputs.has(n)))];
      if (!names.length) return;
      for (let i = 0; i < 100; i++) {
        await checkpoint();
        const inv = await inventoryPage();
        if (!inv.allTab || !inv.searchEmpty) throw new CraftAbort('請把背包的分類切到「全部」並清除搜尋，才能確認要賣的箭矢，已停止');
        const row = inv.rows.find((x) => names.includes(x.name) && !x.equipped && x.qty > 0 && (!onlyMade || madeLoose(x.name) > 0));
        if (!row) continue;
        stage('賣掉' + row.name);
        const before = inv.qty(row.name);
        const qty = onlyMade ? min(row.qty, madeLoose(row.name)) : row.qty;
        if (!row.selected) {
          await act('點選' + row.name, () => page.inventorySelect(row.key, row.name));
          await waitInv('點選' + row.name, ACTION, (x) => x.rows.some((y) => y.key === row.key && y.selected));
        }
        await actRetry(`填入${row.name}的販售數量`, () => page.sellSet(row.name, qty));
        await act('賣掉' + row.name, () => page.sellClick(row.name, qty));
        let after;
        try { after = await waitInv('等待賣掉' + row.name, RESULT, (x) => x.qty(row.name) <= before - qty); }
        catch (e) { if (e instanceof CraftAbort) throw new CraftAbort(`按下「賣給商店」後背包的【${row.name}】沒有減少，已停止`); throw e; }
        if (before - after.qty(row.name) !== qty) throw new CraftAbort(`賣出數量與預期不同（${row.name}：背包 −${before - after.qty(row.name)}，預期 ${qty}），已停止`);
        if (onlyMade) inc(loose, arrowId(row.name), -qty);
        soldStacks++; soldQty += qty;
        log(`💰 賣掉【${row.name}】×${nf(qty)}`);
        pub();
      }
      if (soldStacks > 0) log(`💰 ${onlyMade ? '這一批' : '這一輪'}賣掉 ${nf(soldQty)} 支箭矢（${soldStacks} 疊）`);
    }

    const arrowId = (name) => r.make.find((m) => d.name(m.itemId) === name).itemId;
    const madeLoose = (name) => r.make.filter((m) => d.name(m.itemId) === name).reduce((a, m) => a + (loose.get(m.itemId) || 0), 0);

    function spPotionList() {
      if (!s.spPotionItems.length) return d.spItems.filter((x) => !x.alsoHealsHp);
      return s.spPotionItems.map((n) => d.spItems.find((x) => x.name === n)).filter(Boolean);
    }

    async function drinkSp() {
      if (spPotionsGone) return;
      let st = await statusChecked();
      if (st.spPercent >= s.spPotionTargetPercent) return;
      const list = spPotionList();
      if (!list.length) { spPotionsGone = true; log('⚠ 沒有可用的 SP 藥水（遊戲資料中找不到勾選的只補 SP 的道具），改由遊戲坐下回復 SP'); return; }
      stage('喝 SP 藥水');
      const startSp = st.sp;
      let drank = 0, i = 0;
      while (i < MAX_SP_DRINKS && st.spPercent < s.spPotionTargetPercent) {
        i++;
        await checkpoint();
        const inv = await inventoryPage();
        if (!inv.allTab || !inv.searchEmpty) throw new CraftAbort('請把背包的分類切到「全部」並清除搜尋，才能確認 SP 藥水的數量，已停止');
        const missing = st.maxSp - st.sp;
        const pk = list.find((x) => inv.qty(x.name) > 0 && spMinHeal(x, st.maxSp) <= missing);
        if (!pk) {
          if (list.some((x) => inv.qty(x.name) > 0)) break;
          const got = await withdrawSpPotion(list, st);
          if (got === false) { spPotionsGone = true; log('⚠ 背包與倉庫都沒有可用的 SP 藥水了，之後改由遊戲坐下回復 SP（製作繼續）'); break; }
          if (got == null) break;
          continue;
        }
        const rows = inv.rows.filter((x) => x.name === pk.name && !x.equipped);
        const before = inv.qty(pk.name);
        if (!rows[0].selected) {
          await act('點選' + pk.name, () => page.inventorySelect(rows[0].key, pk.name));
          await waitInv('點選' + pk.name, ACTION, (x) => x.rows.some((y) => y.key === rows[0].key && y.selected));
        }
        await actRetry('使用' + pk.name, () => page.useItem(pk.name));
        try { await waitInv('等待使用' + pk.name, RESULT, (x) => x.qty(pk.name) < before); }
        catch (e) { if (e instanceof CraftAbort) throw new CraftAbort(`按下「使用」後背包的【${pk.name}】沒有減少，已停止`); throw e; }
        drank++; spDrunk++;
        st = await statusChecked();
      }
      if (drank > 0) log(`🧪 喝了 ${drank} 個 SP 藥水：SP ${startSp} → ${st.sp}/${st.maxSp}（${Math.trunc(st.spPercent)}%）；本次共喝 ${spDrunk} 個`);
    }

    async function withdrawSpPotion(list, st) {
      for (const item of list) {
        let stg = await storagePage(item.name);
        if (!stg.canUse) throw new CraftAbort('這裡不能使用倉庫（要在有卡普拉服務的城鎮），無法領 SP 藥水，已停止');
        const rows = stg.withdraw.filter((x) => x.name === item.name && !x.locked);
        const stored = stg.storedQty(item.name);
        if (!rows.length || stored <= 0) continue;
        const w = d.weight(item.id);
        const room = st.weightMax * (GAME_CRAFT_WEIGHT_LIMIT - 2) / 100 - st.weight;
        const byWeight = w > 0 ? Math.floor(room / w) : s.spPotionWithdraw;
        const take = min(min(s.spPotionWithdraw, rows[0].qty), byWeight);
        if (take < 1) {
          await clearStorageSearch();
          log(`⚠ 負重 ${pct(st.weightPercent)}%：再領【${item.name}】會接近 50%（遊戲規定 50% 以上不能坐下批次製作），這一輪先不喝，由遊戲坐下回復`);
          return null;
        }
        const bag = (await inventoryPage()).qty(item.name);
        stg = await storagePage(item.name);
        const r0 = stg.withdraw.find((x) => x.name === item.name && !x.locked);
        log(`🧪 從倉庫領【${item.name}】×${take}（${spHealText(item)}）`);
        await withdrawExact(item.name, r0, take, stg.storedQty(item.name), bag);
        return true;
      }
      await clearStorageSearch();
      return false;
    }

    // ───────── 給選單用的唯讀讀取 ─────────

    async function readOnly(fail, body) {
      if (E.running) return [fail, '執行中'];
      E.running = true; stop = false; E.paused = false;
      try {
        const st0 = page.status();
        if (!st0.ok) return [fail, st0.error || '無法讀取角色狀態'];
        layout = st0.isFloat ? 'float' : 'classic';
        page.expectedLayout = layout;
        return [await body(), null];
      } catch (e) {
        return [fail, e instanceof CraftStop ? '已停止' : e instanceof CraftAbort ? e.message : '發生錯誤：' + (e && e.message || e)];
      } finally { page.expectedLayout = null; E.running = false; }
    }

    async function readStorageItems(data, keep) {
      d = data;
      let err = null;
      const [items, e] = await readOnly([], async () => {
        const stg = await storagePage('');
        if (!stg.canUse) { err = '這裡不能使用倉庫（要在有卡普拉服務的城鎮）'; return []; }
        const m = new Map();
        for (const x of stg.withdraw) if (x.qty > 0 && !x.locked && keep(x.name)) m.set(x.name, (m.get(x.name) || 0) + x.qty);
        return [...m].sort((a, b) => a[0].localeCompare(b[0]));
      });
      return [items, e || err];
    }

    async function detectSpPotions(data) {
      d = data;
      let err = null;
      const result = [];
      const [, e] = await readOnly(null, async () => {
        const inv = await inventoryPage();
        if (!inv.allTab || !inv.searchEmpty) { err = '請把背包的分類切到「全部」並清除搜尋'; return null; }
        for (const item of data.spItems) {
          const stg = await storagePage(item.name);
          if (!stg.canUse) { err = '這裡不能使用倉庫（要在有卡普拉服務的城鎮）'; return null; }
          result.push([item, stg.storedQty(item.name), inv.qty(item.name)]);
        }
        await clearStorageSearch();
        return null;
      });
      return [result, e || err];
    }

    // ───────── 遊戲的「坐下批次製作」 ─────────

    function produceSpec(rec) {
      return { arrow: false, label: hwName, runningName: hwName,
        row: async () => { const x = findProduceRow(await producePage()); return x ? [x.key, x.name, x.batch] : null; },
        set: (k, n, q) => page.produceBatchSet(k, n, q), start: (k, n, q) => page.produceBatchStart(k, n, q),
        count: async () => { const i = await inventoryPage(); return i.allTab && i.searchEmpty ? i.qty(hwName) : null; }, spEach: rec.sp };
    }

    async function runArrowGameBatch() {
      const m = s.materialName;
      if (!(s.materialId > 0) || d.name(s.materialId) !== m) return '請重新選擇材料（與遊戲資料不符）';
      P().material = m;
      const key = String(s.materialId);
      let listed = false;
      const row = async () => {
        let j = await jobPage();
        if (!j.hasSkill) throw new CraftAbort('這個角色沒有「製作箭矢」技能');
        let x = j.rows.find((y) => y.key === key && y.name === m);
        if (!x && j.needStorageList && !listed) {
          listed = true;
          await act('讀取倉庫，列出倉庫裡的材料', () => page.arrowStorageList());
          try { await waitJob('等待倉庫材料列出', ACTION, (jj) => jj.rows.some((y) => y.key === key && y.name === m)); } catch (e) { if (!(e instanceof CraftAbort)) throw e; }
          j = await jobPage();
          x = j.rows.find((y) => y.key === key && y.name === m);
        }
        return x ? [x.key, x.name, x.batch] : null;
      };
      const count = async () => {
        await gameBatchOption(true, 'fetch', true, '材料用完就從倉庫領');
        let j = await jobPage();
        if (j.needStorageList && !listed) {
          listed = true;
          await act('讀取倉庫，列出倉庫裡的材料', () => page.arrowStorageList());
          try { await waitJob('等待倉庫材料列出', ACTION, (jj) => !jj.needStorageList); } catch (e) { if (!(e instanceof CraftAbort)) throw e; }
          j = await jobPage();
        }
        const x = j.rows.find((y) => y.key === key && y.name === m);
        if (!x) return j.needStorageList ? null : 0;
        if (x.stored == null && j.needStorageList) return null;
        return -(x.have + (x.stored || 0));
      };
      return runGameBatchLoop({ arrow: true, label: `用${m}做的箭矢`, runningName: `製作箭矢（材料 ${m}）`, row,
        set: (k, n, q) => page.arrowBatchSet(k, n, q), start: (k, n, q) => page.arrowBatchStart(k, n, q), count, spEach: d.arrowSp });
    }

    async function runGameBatchLoop(spec) {
      const unit = spec.arrow ? '次' : '個';
      log(`▶ 開始：${spec.label}，每輪 ${nf(s.craftsPerBatch)} ${unit}，最多 ${s.maxBatches} 輪（使用遊戲的「坐下批次製作」；材料、SP、存倉由遊戲處理）`);
      let st = await statusChecked();
      if (st.idle !== 'idle') return st.idle === 'running' ? '請先停止掛機再開始' : '掛機狀態不是「已停止」，請稍後再試';
      const bs = await gameBatchRead(spec.arrow);
      if (bs.running) return `遊戲已經有批次製作進行中（${bs.name}），請等它結束或在遊戲按「停止批次製作」後再開始`;
      if (!bs.optionsPresent) return '職業頁沒有「批次製作時順便用倉庫」的選項：要停止掛機、在有卡普拉倉庫的城鎮';
      if (bs.noStorage) return '這裡沒有卡普拉倉庫，遊戲不能自動存、領；請到有倉庫的城鎮';
      let totalMade = 0, totalFailed = 0, totalQuivers = 0, rounds = 0, endReason = null, pending = 0;
      const maxRounds = !s.loop ? 1 : s.maxBatches;
      let round = 1;
      while (round <= maxRounds) {
        await checkpoint();
        P().batch = round;
        st = await statusChecked();
        if (st.weightPercent >= GAME_CRAFT_WEIGHT_LIMIT) { endReason = `負重 ${pct(st.weightPercent)}%：遊戲規定負重 50% 以上不能坐下批次製作`; break; }
        if (s.useSpPotions) await drinkSp();
        const countBefore = await spec.count();
        stage('設定遊戲的批次製作');
        await gameBatchOption(spec.arrow, 'fetch', true, '材料用完就從倉庫領');
        await gameBatchOption(spec.arrow, 'store', s.autoDeposit, '負重到 50% 就把這次做好的存進倉庫');
        if (spec.arrow) await gameBatchOption(spec.arrow, 'quiver', s.makeQuivers, '做好的箭矢每 500 支做成箭矢筒', !s.makeQuivers);
        await gameBatchOption(spec.arrow, 'buffs', s.gameBatchBuffs, '製作時自己補增益');
        const rw = await spec.row();
        if (!rw) {
          if (round === 1) return spec.arrow ? `「製作箭矢」中沒有【${s.materialName}】：背包與倉庫可能都沒有這個材料` : `職業頁的「製作」中找不到${spec.label}`;
          endReason = spec.arrow ? `「製作箭矢」中已經沒有【${s.materialName}】（材料用完）` : `職業頁的「製作」中找不到${spec.label}`;
          break;
        }
        const [rowKey, rowName, bi] = rw;
        if (!bi) { endReason = '遊戲沒有顯示「坐下批次製作」（材料或說明書可能已用完，或不在城鎮）'; break; }
        const continuing = pending > 0;
        let want = min(continuing ? pending : s.craftsPerBatch, bi.max);
        pending = 0;
        if (want < 1) { endReason = '遊戲的批次數量上限是 0（材料可能已用完）'; break; }
        const spEach = spec.spEach;
        if (s.useSpPotions && !spPotionsGone && spEach != null && spEach > 0) {
          const sst = await statusChecked();
          const bySp = Math.trunc(sst.sp / spEach);
          if (bySp >= 1 && bySp < want) {
            pending = want - bySp; want = bySp;
            log(`SP ${sst.sp}/${sst.maxSp}，每次 ${spEach} SP：這一輪做 ${nf(want)} ${unit}（做完再喝藥水，不坐下等）`);
          }
        }
        const w = want;
        await act('輸入批次數量', () => spec.set(rowKey, rowName, w));
        await waitFor(() => spec.row(), (x) => !!(x && x[2] && x[2].value === w), () => true, () => null, '設定批次數量', ACTION);
        const check = await gameBatchRead(spec.arrow);
        if (!check.store || check.store.checked !== s.autoDeposit || !check.fetch || check.fetch.checked !== true) throw new CraftAbort('「批次製作時順便用倉庫」的勾選狀態與設定不同，已停止（沒有按下坐下批次製作）');
        const endLineBefore = page.batchEndLine();
        log(`第 ${round} 輪${continuing ? '（續）' : ''}：按遊戲的「坐下批次製作」${spec.label} ×${nf(w)}`);
        await act('按下坐下批次製作', () => spec.start(rowKey, rowName, w));
        let runSt;
        try { runSt = await waitFor(() => page.produceBatch(spec.arrow), (x) => x.running, (x) => x.ok, (x) => x.error, '等待遊戲開始批次製作', RESULT); }
        catch (e) { if (e instanceof CraftAbort) throw new CraftAbort('按下「坐下批次製作」後遊戲沒有開始（負重、SP、材料或地點？），已停止'); throw e; }
        if (runSt.name !== spec.runningName) throw new CraftAbort(`遊戲正在批次製作的是【${runSt.name}】，不是${spec.label}，已停止`);
        rounds = round;
        stage(`遊戲批次製作（第 ${round} 輪）`);
        let last = runSt, lastProgress = clock(), lastReport = clock(), readFails = 0, polls = 0;
        for (;;) {
          if (stop) { log('ⓘ 已停止；遊戲的批次製作仍在進行（要停止請在遊戲職業頁按「停止批次製作」）'); throw new CraftStop(); }
          await sleep(polls++ < GB_FAST_POLLS ? GB_FIRST_POLL : GB_POLL);
          st = await statusChecked();
          if (st.idle === 'running') throw new CraftAbort('角色開始掛機（遊戲的批次製作已結束），已停止');
          await nav('job');
          const b = page.produceBatch(spec.arrow);
          if (!b.ok) {
            if (++readFails >= GB_READ_FAILURES) throw new CraftAbort('連續多次讀不到批次製作狀態：' + (b.error || '') + '（遊戲的批次製作可能仍在進行），已停止');
            continue;
          }
          readFails = 0;
          if (!b.running) break;
          if (b.made + b.failed !== last.made + last.failed) lastProgress = clock();
          last = b;
          P().craftOk = totalMade + b.made; P().craftFail = totalFailed + b.failed; P().targetDone = totalMade + b.made;
          P().quiversMade = totalQuivers + b.quivers; P().roundRemaining = b.remaining; P().waiting = b.waitSp;
          P().spPercent = st.spPercent; P().weightPercent = st.weightPercent;
          pub();
          if (clock() - lastReport >= GB_REPORT) {
            lastReport = clock();
            log(`第 ${round} 輪：剩 ${nf(b.remaining)}（` + (spec.arrow ? `已做 ${nf(b.made)} 次` : `成功 ${nf(b.made)}、失敗 ${nf(b.failed)}`) + '）' + (b.waitSp ? '；等 SP 回復' : ''));
          }
          if (clock() - lastProgress > GB_STALL) throw new CraftAbort(`遊戲的批次製作超過 ${GB_STALL / 60000} 分鐘沒有進度，已停止（遊戲的批次製作可能仍在進行，請到遊戲確認）`);
        }
        P().waiting = false; P().roundRemaining = 0;
        const countAfter = await spec.count();
        const measured = countBefore != null && countAfter != null ? (spec.arrow ? Math.max(0, countAfter - countBefore) : Math.max(0, countAfter - countBefore + last.stored)) : 0;
        const made = Math.max(last.made, measured);
        totalMade += made; totalFailed += last.failed; totalQuivers += last.quivers;
        P().craftOk = totalMade; P().craftFail = totalFailed; P().targetDone = totalMade; P().quiversMade = totalQuivers;
        pub();
        const early = last.remaining > 0 && made === last.made;
        const gameReason = early || made + last.failed === 0 ? await gameBatchEndReason(endLineBefore, spec) : null;
        log(`✅ 第 ${round} 輪結束：` + (spec.arrow ? `已做 ${nf(made)} 次` + (last.quivers > 0 ? `、箭矢筒 ${nf(last.quivers)} 個` : '') : `成功 ${nf(made)}、失敗 ${nf(last.failed)}`) +
          (made > last.made ? '（依前後數量差）' : '') + (early ? `（遊戲在還剩約 ${nf(last.remaining)} 時結束：${gameReason || '原因請看遊戲的戰鬥訊息'}）` : ''));
        if (gameReason) log('⚠ 遊戲結束批次製作的原因：' + gameReason);
        if (made + last.failed === 0) { endReason = gameReason ? '遊戲結束批次製作：' + gameReason : '這一輪沒有做出任何東西（原因請看遊戲的戰鬥訊息）'; break; }
        if (spec.arrow && s.sellArrows.length) await sellArrows(false);
        if (pending === 0) round++;
      }
      const head = endReason || (rounds >= maxRounds ? `完成 ${rounds} 輪` : '結束');
      return `${head}：${spec.label} 共 ${rounds} 輪，遊戲顯示` + (spec.arrow ? `已做約 ${nf(totalMade)} 次` + (totalQuivers > 0 ? `、箭矢筒 ${nf(totalQuivers)} 個` : '') : `成功約 ${nf(totalMade)}、失敗約 ${nf(totalFailed)}`);
    }

    async function gameBatchEndReason(lineBefore, spec) {
      for (let i = 0; i < GB_END_TRIES; i++) {
        const line = page.batchEndLine();
        if (line && line !== lineBefore) {
          const end = parseBatchEnd(line);
          if (end && (spec.arrow || end[0] === spec.runningName)) return end[1];
        }
        await sleep(1000);
      }
      return null;
    }

    async function runHolyWaterGameBatch() {
      const rec = d.holyWater;
      if (!rec) return '遊戲資料中找不到聖水（天使之淚）的製作配方';
      if (rec.item !== s.produceItemId || d.name(rec.item) !== s.produceItemName) return `設定的成品（${s.produceItemName}）不是遊戲資料的聖水，請重新選擇`;
      setProduce(rec);
      P().material = rec.consumed.map((m) => d.name(m.itemId)).join('、');
      return runGameBatchLoop(produceSpec(rec));
    }

    async function gameBatchRead(arrow) {
      await nav('job');
      return waitFor(() => page.produceBatch(arrow), () => true, (x) => x.ok, (x) => x.error, '讀取遊戲的批次製作', ACTION);
    }

    const optOf = (b, key) => key === 'store' ? b.store : key === 'fetch' ? b.fetch : key === 'quiver' ? b.quiver : b.buffs;

    async function gameBatchOption(arrow, key, value, label, optional) {
      const b = await gameBatchRead(arrow);
      const o = optOf(b, key);
      if (!o) {
        if (optional || (!value && (key === 'quiver' || key === 'buffs'))) return;
        throw new CraftAbort(`找不到「${label}」選項（要停止掛機、在有卡普拉倉庫的城鎮），已停止`);
      }
      if (o.checked === value) return;
      if (o.disabled) {
        if (key === 'quiver') { log(`ⓘ 這個材料做的箭矢不能做成箭矢筒，略過「${label}」`); return; }
        throw new CraftAbort(`「${label}」目前不能勾選，已停止`);
      }
      await act(`${value ? '勾選' : '取消'}「${label}」`, () => page.produceBatchOption(key, value, arrow));
      try { await waitFor(() => page.produceBatch(arrow), (x) => { const y = optOf(x, key); return !!y && y.checked === value; }, (x) => x.ok, (x) => x.error, label, ACTION); }
      catch (e) { if (e instanceof CraftAbort) throw new CraftAbort(`無法${value ? '勾選' : '取消'}「${label}」，已停止`); throw e; }
    }

    async function ensureRequired(rec) {
      if (!rec.required.length) return;
      let inv = await inventoryPage();
      for (const req of rec.required) {
        const name = d.name(req.itemId);
        const bag = inv.qty(name);
        if (bag >= 1) continue;
        await checkpoint();
        stage('倉庫領取' + name);
        const { stg, row, stored } = await storageLookup(name);
        if (!row) { await clearStorageSearch(); throw new CraftAbort(`缺少【${name}】（製作${hwName}需要持有、不會消耗）：${notFound(stg, name)}`); }
        await withdrawExact(name, row, 1, stored, bag);
        log(`✅ 從倉庫領出【${name}】×1（需要持有、不會消耗；結束後留在背包）`);
        inv = await inventoryPage();
      }
    }

    function findProduceRow(p) {
      const rows = p.rows.filter((x) => x.key === hw.key);
      if (rows.length > 1) throw new CraftAbort('「製作」中有重複的項目，已停止');
      const row = rows[0];
      if (!row) return null;
      if (row.name !== hwName) throw new CraftAbort(`「製作」中的成品名稱與預期不同（${row.name}），已停止`);
      if (hw.skillName && row.skill !== hw.skillName) throw new CraftAbort(`「製作」中的技能名稱與預期不同（${row.skill}），已停止`);
      const cmp = (a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1];
      const shown = row.mats.map((m) => [m.name, m.qty]).sort(cmp);
      const data = hw.mats.map((m) => [d.name(m.itemId), m.qty]).sort(cmp);
      if (JSON.stringify(shown) !== JSON.stringify(data))
        throw new CraftAbort(`遊戲畫面的${hwName}材料（${row.mats.map((m) => `${m.name} ×${m.qty}`).join('、')}）與遊戲資料（${data.map((x) => `${x[0]} ×${x[1]}`).join('、')}）不同，已停止`);
      if (hw.sp != null && row.sp !== hw.sp) log(`ⓘ 畫面上的 SP 消耗（${row.sp}）與遊戲資料（${hw.sp}）不同，以畫面為準`);
      return row;
    }

    async function producePage() {
      await nav('job');
      return waitFor(() => page.produce(), () => true, (x) => x.ok, (x) => x.error, '讀取職業頁的「製作」', ACTION);
    }

    async function produceChunk(chunk0, perCraft) {
      stage('製作' + hwName);
      const before = await inventoryPage();
      const hwBefore = before.qty(hwName);
      const row = findProduceRow(await producePage());
      if (!row) throw new CraftAbort(`「製作」中找不到${hwName}`);
      const haveN = have(row, bottle);
      const matsBefore = new Map();
      for (const m of row.mats) matsBefore.set(m.name, (matsBefore.get(m.name) || 0) + m.have);
      const chunk = min(chunk0, min(Math.trunc(haveN / perCraft), row.max));
      if (chunk < 1) return 0;
      await act('設定製作數量', () => page.produceSet(row.key, row.name, chunk));
      await waitFor(() => page.produce(), (p) => { const x = findProduceRow(p); return !!x && x.value === chunk; }, (x) => x.ok, (x) => x.error, '設定製作數量', ACTION);
      log(`製作${hwName} ×${chunk}（成功率 ${row.rate}%${row.rateMax !== row.rate ? '–' + row.rateMax + '%' : ''}）…`);
      await act('按下製作', () => page.produceClick(row.key, row.name, chunk));
      P().waiting = true; pub();
      let after = null;
      const start = clock();
      while (clock() - start < RESULT) {
        await sleep(POLL);
        const p = page.produce();
        if (p.ok) { const pr = findProduceRow(p); if (pr && have(pr, bottle) <= haveN - chunk * perCraft) { after = p; break; } }
      }
      P().waiting = false;
      if (!after) after = page.produce();
      const afterRow = after.ok ? findProduceRow(after) : null;
      const nowHave = afterRow ? have(afterRow, bottle) : haveN;
      const usedBottles = haveN - nowHave;
      if (usedBottles <= 0) {
        P().craftFail++;
        if (++failures >= MAX_FAILURES) throw new CraftAbort('連續多次按下製作都沒有結果，已停止');
        log(`⚠ 製作沒有結果（第 ${failures} 次），稍後重試`);
        pub();
        return 0;
      }
      failures = 0;
      const tries = Math.trunc(usedBottles / perCraft);
      if (afterRow && usedBottles === tries * perCraft) {
        for (const m of hw.mats) {
          const mn = d.name(m.itemId);
          const used = (matsBefore.get(mn) || 0) - have(afterRow, mn);
          if (used !== tries * m.qty) throw new CraftAbort(m.qty === 0 ? `製作後【${mn}】（需要持有、不會消耗）的數量變化了（−${used}），與預期不同，已停止` : `製作後【${mn}】減少 ${used}，與預期的 ${tries} 次 × ${m.qty} 不同，已停止`);
        }
      } else if (usedBottles !== tries * perCraft) throw new CraftAbort(`製作後${bottle}減少 ${usedBottles}，不是每次 ${perCraft} 的倍數，已停止`);
      const inv = await inventoryPage();
      const made = inv.qty(hwName) - hwBefore;
      if (made < 0 || made > tries) throw new CraftAbort(`製作後${hwName}的數量變化不合理（+${made}，用掉${bottle} ${usedBottles}），已停止`);
      P().consumed += usedBottles;
      P().craftOk += made;
      P().craftFail += tries - made;
      inc(loose, hw.item, made);
      inc(P().arrowsMade, hwName, made);
      targetArrowsMade += made;
      P().targetDone = targetArrowsMade;
      log(`✅ 用掉${bottle} ×${usedBottles}，背包${hwName} +${made}` + (tries > made ? `（失敗 ${tries - made}）` : '') + `；累計 ${targetArrowsMade}/${s.targetCount}`);
      pub();
      return tries;
    }

    // ───────── 頁面與等待 ─────────

    async function checkpoint() {
      if (stop) throw new CraftStop();
      if (!E.paused) return;
      const prev = P().stage;
      stage('已暫停');
      log('⏸ 已暫停');
      while (E.paused) { if (stop) throw new CraftStop(); await sleep(500); }
      log('▶ 繼續');
      stage(prev);
    }

    async function statusChecked() {
      let st = page.status();
      if (st.ok && st.superseded) throw new CraftAbort('這隻角色在別的視窗或裝置開啟了（遊戲畫面已不再更新），已停止；請關閉其他地方後再開始');
      if (st.ok && st.livePaused && clock() - lastResume >= RESUME_GAP) {
        lastResume = clock();
        log('📡 遊戲已暫停即時畫面（一段時間沒有操作），按「繼續」接回即時資料');
        const a = page.resumeLive();
        if (!a.ok) log('⚠ 無法按「繼續」：' + a.error);
        await sleep(2000);
        st = page.status();
      }
      if (!st.ok) throw new CraftAbort(st.error || '無法讀取角色狀態');
      if (st.idle === '' || st.idle === 'mixed') throw new CraftAbort('讀不到掛機狀態');
      if ((st.isFloat ? 'float' : 'classic') !== layout) throw new CraftAbort('遊戲介面在執行中切換了（傳統／新版），已停止');
      const now = currentCharacter ? currentCharacter() : null;
      if (now && character && now !== character) throw new CraftAbort(`角色已切換（${character} → ${now}），已停止`);
      P().spPercent = st.spPercent; P().weightPercent = st.weightPercent;
      return st;
    }

    async function nav(p, ignoreStop) {
      let st = page.status();
      if (st.ok && st.isOn(p)) return;
      for (let attempt = 1; attempt <= 3; attempt++) {
        await act('切換頁面', () => page.nav(p), ignoreStop);
        if (layout !== 'float' || attempt === 3) { await waitStatus('切換頁面', ignoreStop, (x) => x.isOn(p)); return; }
        const start = clock();
        while (clock() - start < ACTION / 4) {
          await sleep(POLL);
          st = page.status();
          if (st.ok && st.isOn(p)) return;
        }
      }
    }

    async function jobPage() { await nav('job'); return waitJob('讀取職業頁', ACTION, () => true); }
    async function inventoryPage() { await nav('inventory'); return waitInv('讀取背包', ACTION, () => true); }

    async function storagePage(query) {
      query = query || '';
      await nav('storage');
      let stg;
      try { stg = await waitStorage('讀取倉庫', RESULT, (x) => !x.loading); }
      catch (e) { if (e instanceof CraftAbort) throw new CraftAbort('倉庫清單一直顯示「讀取中…」，搜尋結果尚未載入，已停止'); throw e; }
      if (!stg.hasSearch) throw new CraftAbort('找不到倉庫的搜尋框（搜尋背包與倉庫的物品），已停止');
      if (stg.query !== query || !stg.tabAll) {
        await act(`倉庫搜尋「${query}」`, () => page.storageFilter(query));
        try { stg = await waitStorage('倉庫搜尋', ACTION, (x) => !x.loading && x.query === query && x.tabAll); }
        catch (e) { if (e instanceof CraftAbort) throw new CraftAbort(`倉庫搜尋「${query}」沒有生效，已停止`); throw e; }
      }
      const sig = (rows) => rows.map((x) => x.key + ':' + x.qty).join('|');
      for (let i = 0; i < 10; i++) {
        await sleep(POLL);
        const again = page.storage();
        if (!again.ok) throw new CraftAbort(again.error || '無法讀取倉庫');
        const same = !again.loading && again.query === query && sig(again.withdraw) === sig(stg.withdraw) && sig(again.deposit) === sig(stg.deposit);
        stg = again;
        if (same) return stg;
      }
      throw new CraftAbort('倉庫搜尋結果一直在變動，已停止');
    }

    async function act(what, a, ignoreStop) {
      if (stop && !ignoreStop) throw new CraftStop();
      await sleep(GAP);
      const res = await a();
      if (!res.ok) throw new CraftAbort(`${what}失敗：${res.error}`);
    }

    async function actRetry(what, a) {
      let res = { ok: false, error: '' };
      for (let i = 0; i < 3; i++) { await sleep(GAP); res = await a(); if (res.ok) return; }
      throw new CraftAbort(`${what}失敗：${res.error}`);
    }

    async function waitFor(read, ok, valid, err, what, timeout, ignoreStop) {
      const start = clock();
      let last;
      for (;;) {
        if (stop && !ignoreStop) throw new CraftStop();
        last = await read();
        if (valid(last) && ok(last)) return last;
        if (clock() - start >= timeout) break;
        await sleep(POLL);
      }
      throw new CraftAbort(`${what}：${valid(last) ? '畫面沒有出現預期的結果' : err(last)}（${Math.trunc(timeout / 1000)} 秒），已停止`);
    }

    const waitStatus = (what, ignoreStop, ok) => waitFor(() => page.status(), ok, (x) => x.ok, (x) => x.error, what, ACTION, ignoreStop);
    const waitJob = (what, timeout, ok) => waitFor(() => page.job(), ok, (x) => x.ok, (x) => x.error, what, timeout);
    const waitInv = (what, timeout, ok) => waitFor(() => page.inventory(), ok, (x) => x.ok, (x) => x.error, what, timeout);
    const waitStorage = (what, timeout, ok) => waitFor(() => page.storage(), ok, (x) => x.ok, (x) => x.error, what, timeout);

    async function waitJobOrNull(timeout, ok) {
      const start = clock();
      while (clock() - start < timeout) {
        await sleep(POLL);
        const j = page.job();
        if (j.ok && ok(j)) return j;
      }
      return null;
    }

    return Object.assign(E, {
      run, readStorageItems, detectSpPotions,
      requestStop() { stop = true; },
      pause() { E.paused = true; },
      resume() { E.paused = false; },
    });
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

  // ── 自動精煉面板的狀態（設定存在記憶體；目標與勾選記住在 localStorage） ──
  const ref = {
    name: '', target: store.get('refTarget', 7), onlySafe: store.get('refOnlySafe', true), enriched: false, hd: false, stopOnBreak: store.get('refStop', true),
    fromStorage: false, storageMax: 10, refill: store.get('refRefill', true), refillBatch: 10, storeBack: false,
    bag: null, stored: [], note: '先按「🎒 檢查背包」（會切到背包頁；背包分頁選「全部」或「裝備」、搜尋框清空）。', log: [], stats: null, engine: null, ver: 0,
  };
  const refBump = () => { ref.ver++; ui.render(); };
  function refLog(line) {
    const t = new Date();
    ref.log.unshift(`[${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}:${String(t.getSeconds()).padStart(2, '0')}] ${line}`);
    if (ref.log.length > 120) ref.log.length = 120;
    refBump();
  }
  ref.engine = makeRefineEngine(refLog, (s) => { ref.stats = s; refBump(); });

  function refNames() {
    if (!ref.bag) return [];
    return [...new Set(ref.bag.rows.filter((r) => ref.engine.looksLikeEquipment(r) && !r.locked && !r.equipped).map((r) => RT.parseDisplay(r.text))
      .filter((p) => !p.broken && !p.unidentified).map((p) => p.name))].sort();
  }
  function refNameInfo() {
    if (!ref.bag) return '';
    const name = RT.normalizeInputName(ref.name);
    if (!name) return '';
    const all = ref.bag.rows.filter((r) => ref.engine.isEquipRow(r) && RT.nameEquals(r.text, name));
    const rows = ref.engine.candidates(ref.bag, name);
    if (all.length) {
      const g = new Map();
      for (const r of rows) { const p = RT.parseDisplay(r.text).plus; g.set(p, (g.get(p) || 0) + 1); }
      const groups = [...g].sort((a, b) => a[0] - b[0]).map(([p, c]) => `+${p}×${c}`).join('、') || '—';
      return `會處理：${rows.length} 件（${groups}）` + (all.length > rows.length ? `；另 ${all.length - rows.length} 件穿在身上／上鎖／損壞，不處理` : '');
    }
    const st = ref.stored.filter((p) => p.name === name).length;
    if (st) return `背包沒有；倉庫有 ${st} 件` + (ref.fromStorage ? '，開始時會領出' : '：請勾選「從倉庫領取」');
    const v = RT.slotVariantsOf(name, ref.bag.rows.filter((r) => ref.engine.looksLikeEquipment(r)).map((r) => RT.parseDisplay(r.text).name));
    return v.length ? '請從清單選擇完整名稱：' + v.join('、') : '背包中沒有名稱完全相同的裝備';
  }
  async function refScanBag() {
    if (busy || ref.engine.running) return;
    if (st.screen !== 'game') { ref.note = '請先進入角色'; refBump(); return; }
    busy = '讀取背包'; ref.note = '讀取中…'; refBump();
    try {
      await ref.engine.backToBag();
      let s = refPage.scan();
      for (let i = 0; i < 20 && !s.ok; i++) { await sleep(200); s = refPage.scan(); }
      if (!s.ok) throw new Error(s.error || '無法讀取背包');
      ref.bag = s;
      ref.note = `背包：${refNames().length} 種可精煉裝備` + (s.tabOk ? '' : '（請把背包分頁切到「全部」或「裝備」）') + (s.searchText ? '（請清空搜尋框）' : '');
    } catch (e) {
      ref.note = '⚠ ' + (e.message || e);
    } finally {
      busy = ''; refBump();
    }
  }
  async function refReadStorage() {
    if (busy || ref.engine.running) return;
    if (st.screen !== 'game') { ref.note = '請先進入角色'; refBump(); return; }
    busy = '讀取倉庫'; ref.note = '讀取倉庫中…（會切到倉庫頁再回到背包頁）'; refBump();
    try {
      ref.stored = await ref.engine.readStorageEquip();
      ref.note = `倉庫：裝備 ${ref.stored.length} 件`;
    } catch (e) {
      ref.note = '⚠ ' + (e.message || e);
    } finally {
      busy = ''; refBump();
    }
  }
  function refStart() {
    if (busy || ref.engine.running) return;
    if (st.screen !== 'game') { ref.note = '請先進入角色'; refBump(); return; }
    const o = { equipName: RT.normalizeInputName(ref.name), targetPlus: +ref.target, onlySafe: ref.onlySafe, enriched: !ref.onlySafe && ref.enriched, hd: !ref.onlySafe && ref.hd,
      stopOnBreak: ref.stopOnBreak, fromStorage: ref.fromStorage, storageMax: +ref.storageMax, refillMaterial: ref.refill, refillBatch: +ref.refillBatch, storeBack: ref.storeBack };
    const bad = refineValidate(o);
    if (bad) { ref.note = '⚠ ' + bad; refBump(); return; }
    const sum = `裝備：${o.equipName}（名稱完全相同、背包裡沒穿在身上、未上鎖的）\n目標：+${o.targetPlus}` + (o.onlySafe ? '（只到安全值，一定成功）' : '（可超過安全值）') +
      (!o.onlySafe ? '\n超過安全值：' + [o.enriched ? '用濃縮' : null, o.hd ? '用高濃縮' : null, o.stopOnBreak ? '有一件損壞就停' : '損壞也繼續'].filter(Boolean).join('、') : '') +
      (o.fromStorage ? `\n從倉庫領取：每批最多 ${o.storageMax} 件` + (o.storeBack ? '；存回後再領下一批' : '（只領一批）') : '') +
      (o.refillMaterial ? `\n材料不夠時從倉庫補充：每次至少 ${o.refillBatch} 個` : '') + (o.storeBack ? '\n精煉完成的存回倉庫' : '') +
      '\n\n使用遊戲的「精煉到 +N」，會消耗材料與 Zeny。執行中請停在這個分頁、不要鎖定螢幕。';
    if (!confirm('開始自動精煉？\n\n' + sum)) return;
    if (!o.onlySafe && !confirm('⚠ 損壞風險確認\n\n你關閉了「只精煉到安全值」。超過安全值的精煉可能失敗，失敗時裝備會連同插在上面的卡片一起永久損壞消失（高濃縮的等級例外：只掉 1 級），材料與 Zeny 不退還。\n\n確定要超過安全值精煉嗎？')) return;
    store.set('refTarget', o.targetPlus); store.set('refOnlySafe', o.onlySafe); store.set('refStop', o.stopOnBreak); store.set('refRefill', o.refillMaterial);
    busy = '自動精煉';
    keepAwake(true);
    ref.engine.run(o).finally(() => { busy = ''; keepAwake(false); refBump(); });
    refBump();
  }


  // ── 🏹 自動製作／購買面板的狀態（設定記住在 localStorage） ──
  const craft = { s: craftLoad(), data: null, note: '先按「📥 讀取遊戲資料」（要在遊戲中；會讀取遊戲內建的配方資料，不會操作畫面）。', log: [], ver: 0, engine: null,
    storeItems: null, spList: null };
  const craftBump = () => { craft.ver++; ui.render(); };
  function craftLog(line) {
    const t = new Date();
    craft.log.unshift(`[${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}:${String(t.getSeconds()).padStart(2, '0')}] ${line}`);
    if (craft.log.length > 150) craft.log.length = 150;
    craftBump();
  }
  let craftPubAt = 0;
  craft.engine = makeCraftEngine(craftLog, () => {
    const t = Date.now();   // 進度更新很頻繁：最多每 0.5 秒重畫一次
    if (t - craftPubAt < 500) return;
    craftPubAt = t; craftBump();
  }, () => (st.screen === 'game' ? readCharacterName() || st.name || null : null));
  const craftSave = () => store.set('craft', craft.s);

  async function craftLoadData() {
    if (busy || craft.engine.running) return;
    if (st.screen !== 'game') { craft.note = '請先進入角色'; craftBump(); return; }
    busy = '讀取遊戲資料'; craft.note = '讀取遊戲資料中…'; craftBump();
    try {
      const [data, err] = await cpage.data();
      if (!data) throw new Error(err || '無法讀取遊戲資料');
      craft.data = data;
      craftFixSettings();
      craft.note = `遊戲資料：箭矢配方 ${data.recipes.length} 種、配藥 ${data.pharmacy.length} 種、SP 藥水 ${data.spItems.length} 種`;
    } catch (e) {
      craft.note = '⚠ ' + (e.message || e);
    } finally {
      busy = ''; craftBump();
    }
  }

  /** 遊戲資料讀到後，補上設定裡要用的物品 ID（聖水、購物清單）。 */
  function craftFixSettings() {
    const s = craft.s, d = craft.data;
    if (!d) return;
    if (s.job === 'HOLY_WATER' && d.holyWater) { s.produceItemId = d.holyWater.item; s.produceItemName = d.name(d.holyWater.item); }
    s.shopList = s.shopList.map((w) => {
      const it = w.name === MEDICINE_BOWL_NAME ? d.medicineBowl : d.itemByName(w.name);
      return it ? { itemId: it.id, name: w.name, target: w.target } : null;
    }).filter(Boolean);
    if (s.packArrowId && d.name(s.packArrowId) !== s.packArrowName) { const it = d.itemByName(s.packArrowName); if (it) s.packArrowId = it.id; }
  }

  async function craftReadOnly(what, fn) {
    if (busy || craft.engine.running) return;
    if (st.screen !== 'game' || !craft.data) { craft.note = '請先進入角色並讀取遊戲資料'; craftBump(); return; }
    busy = what; craft.note = what + '中…（會切換遊戲的頁面）'; craftBump();
    try { craft.note = await fn(); }
    catch (e) { craft.note = '⚠ ' + (e.message || e); }
    finally { busy = ''; craftBump(); }
  }
  const craftReadStorage = () => craftReadOnly('讀取倉庫材料', async () => {
    const d = craft.data;
    const [items, err] = await craft.engine.readStorageItems(d, (n) => d.isMaterial(n));
    if (err) return '⚠ ' + err;
    craft.storeItems = items;
    return `倉庫：材料 ${items.length} 種`;
  });
  const craftDetectSp = () => craftReadOnly('偵測 SP 藥水', async () => {
    const [list, err] = await craft.engine.detectSpPotions(craft.data);
    if (list.length) craft.spList = list;
    return err ? '⚠ ' + err : `SP 藥水：${list.filter((x) => x[1] + x[2] > 0).length} 種有存貨`;
  });

  function craftStart() {
    if (busy || craft.engine.running) return;
    if (st.screen !== 'game') { craft.note = '請先進入角色'; craftBump(); return; }
    const d = craft.data, s = craft.s;
    if (!d) { craft.note = '請先按「📥 讀取遊戲資料」'; craftBump(); return; }
    craftFixSettings();
    const bad = craftValidate(s);
    if (bad) { craft.note = '⚠ ' + bad; craftBump(); return; }
    craftSave();
    const shop = s.job === 'SHOPPING' || s.job === 'PACK_QUIVERS' && s.packSource === 'SHOP' || s.job === 'HOLY_WATER' && !s.useGameBatch && s.buyEnabled && s.bottleSource !== 'STORAGE_ONLY' || s.job === 'PHARMACY' && !s.useGameBatch && s.pharmacyBuy;
    const who = readCharacterName() || st.name || '';
    if (!confirm(`開始${CJOB_NAME[s.job]}？\n\n${who}\n\n會操作背包、倉庫${shop ? '、商店' : ''}，並依設定消耗材料、Zeny 與倉庫費。要先停止掛機、在有卡普拉服務的城鎮。` +
      (shop ? `\n購買預算：${nf(s.maxBudgetZeny)} Zeny` : '') + '\n\n執行中請停在這個分頁、不要鎖定螢幕（會自動保持螢幕亮著）。')) return;
    busy = '自動製作';
    keepAwake(true);
    craft.engine.run(s, d).finally(() => { busy = ''; keepAwake(false); craftBump(); });
    craftBump();
  }

  // ───────── 介面：懸浮按鈕＋面板（Shadow DOM，遊戲更新畫面不會洗掉） ─────────

  const ui = (() => {
    let host = null, root = null, bubble = null, panel = null, open = false, diag = null, tab = 'main', scr = null, storeSub = 'mail';
    const CSS = `
      :host { all: initial; }
      * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; font-family: -apple-system, "PingFang TC", "Noto Sans TC", sans-serif; }
      .bubble { position: fixed; width: 52px; height: 52px; border-radius: 26px; background: rgba(30,60,160,.72); color: #fff; font-size: 26px;
        display: flex; align-items: center; justify-content: center; box-shadow: 0 2px 10px rgba(0,0,0,.35); touch-action: none; user-select: none; -webkit-user-select: none; z-index: 4; }
      .bubble.alert { background: rgba(200,60,40,.85); }
      .bubble.tab { width: 18px; height: 60px; font-size: 0; opacity: 1; background: #E0262B; border: 2px solid #fff; box-shadow: 0 1px 6px rgba(0,0,0,.45); }
      .bubble.tab.left { border-radius: 0 10px 10px 0; }
      .bubble.tab.right { border-radius: 10px 0 0 10px; }
      .panel { position: fixed; left: 50%; transform: translateX(-50%); top: max(10px, env(safe-area-inset-top)); width: min(440px, calc(100vw - 16px));
        max-height: calc(100vh - 20px - env(safe-area-inset-top) - env(safe-area-inset-bottom)); overflow-y: auto; -webkit-overflow-scrolling: touch;
        background: rgba(255,255,255,.96); color: #222; border-radius: 14px; box-shadow: 0 6px 24px rgba(0,0,0,.4); z-index: 3; font-size: 14px; }
      .head { position: sticky; top: 0; background: #2F55C8; color: #fff; padding: 10px 12px; display: flex; align-items: center; gap: 8px; border-radius: 14px 14px 0 0; }
      .head .title { flex: 1; font-weight: 600; font-size: 15px; }
      .head .x { font-size: 20px; padding: 0 6px; }
      .body { padding: 8px 12px 14px; }
      .scr { position: fixed; z-index: 5; right: calc(50vw - min(220px, 50vw - 8px) + 8px); bottom: calc(18px + env(safe-area-inset-bottom));
        display: none; flex-direction: column; gap: 8px; }
      .scr.show { display: flex; }
      .scr div { width: 44px; height: 44px; border-radius: 22px; background: #E0262B; color: #fff; font-size: 22px; font-weight: 700;
        display: flex; align-items: center; justify-content: center; border: 2px solid #fff; box-shadow: 0 2px 8px rgba(0,0,0,.4); user-select: none; -webkit-user-select: none; }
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
      scr = document.createElement('div');
      scr.className = 'scr';
      const up = document.createElement('div'); up.textContent = '▲';
      const down = document.createElement('div'); down.textContent = '▼';
      up.addEventListener('click', (e) => { e.stopPropagation(); panel.scrollTo({ top: 0, behavior: 'smooth' }); });
      down.addEventListener('click', (e) => { e.stopPropagation(); panel.scrollTo({ top: panel.scrollHeight, behavior: 'smooth' }); });
      scr.append(up, down);
      root.appendChild(scr);
      panel.addEventListener('scroll', updateScr, { passive: true });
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
        bubble.style.left = (left ? 0 : innerWidth - 18) + 'px';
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

    // 掉落／倉庫頁往下捲後，出現「▲ 回到頂端／▼ 到底部」快捷鈕
    function updateScr() {
      if (!scr) return;
      const show = open && (tab === 'drops' || tab === 'store') &&
        panel.scrollHeight > panel.clientHeight + 40 && panel.scrollTop > 60;
      scr.classList.toggle('show', show);
    }

    let openedAt = 0;
    function toggle() {
      open = !open;
      if (open) { openedAt = Date.now(); expand(); } else armCollapse();
      panel.style.display = open ? 'block' : 'none';
      render();
      updateScr();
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
      lines.push(`目前格子：${slotLabel(cfg.slot)}${b ? `「${b.name}」` : '（未固定）'}`);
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
    function renderRefine(body) {
      const running = ref.engine.running, s = ref.stats;
      const inputCss = 'width:100%;font-size:16px;padding:8px;border:1px solid #c9d2ea;border-radius:8px;margin:4px 0';
      const num = (val, w, on) => el('input', { type: 'number', inputMode: 'numeric', value: String(val), disabled: running,
        style: `width:${w}px;font-size:16px;padding:6px;border:1px solid #c9d2ea;border-radius:8px`, on: { input: (e) => on(parseInt(e.target.value, 10) || 0) } });
      const span = (t) => el('span', { textContent: t, style: 'font-size:14px' });
      const chk = (t, v, on) => check(t, v, (x) => { if (!running) { on(x); lastHtmlKey = ''; render(); } });
      body.append(el('div', { class: 'sec', textContent: '🔨 自動精煉' + (running ? '（執行中）' : '') }));
      body.append(el('div', { class: 'note', textContent: '使用遊戲內建的「精煉到 +N」：伺服器一次做完背包裡同一種的全部（成功率與費用和一次一次按相同）。工具會設定選項、核對件數與確認內容、按下並逐件核對結果。要在有精煉服務的城鎮。' }));
      if (s) {
        body.append(el('div', { class: 'status', textContent: (running ? (s.waiting ? '⏳ 遊戲精煉中…' : '▶ 執行中') : '■ ' + (s.stopReason || '')) }));
        body.append(el('div', { class: 'note', textContent: `處理過 ${s.found} 件｜按了 ${s.presses} 次｜提升 ${s.raised} 件次｜到達 ${s.reached}｜損壞 ${s.destroyed}` +
          (s.withdrawn + s.refilled + s.stored ? `\n倉庫：領出 ${s.withdrawn} 件｜補充材料 ${s.refilled}｜存回 ${s.stored} 件` : '') }));
      }
      body.append(el('div', { class: 'row' },
        btn('🎒 檢查背包', refScanBag, { disabled: running || !!busy }),
        btn('📦 讀取倉庫', refReadStorage, { disabled: running || !!busy })));
      body.append(el('div', { class: 'note', textContent: ref.note }));
      body.append(el('input', { type: 'text', placeholder: '裝備完整名稱（含 [插槽數]）', value: ref.name, disabled: running, style: inputCss,
        on: { input: (e) => { ref.name = e.target.value; }, change: () => { lastHtmlKey = ''; render(); } } }));
      const names = refNames(), stored = [...new Set(ref.stored.map((p) => p.name))].filter((n) => !names.includes(n)).sort();
      if (names.length || stored.length) {
        body.append(el('div', { class: 'row' }, ...names.slice(0, 40).map((n) => btn(n, () => { ref.name = n; lastHtmlKey = ''; render(); }, { class: RT.normalizeInputName(ref.name) === n ? 'on' : '', disabled: running, style: 'flex:1 1 45%;font-size:13px' })),
          ...stored.slice(0, 20).map((n) => btn(n + '（倉庫）', () => { ref.name = n; lastHtmlKey = ''; render(); }, { class: RT.normalizeInputName(ref.name) === n ? 'on' : '', disabled: running, style: 'flex:1 1 45%;font-size:13px' }))));
      }
      const info = refNameInfo();
      if (info) body.append(el('div', { class: 'note', textContent: info }));
      body.append(el('div', { class: 'row', style: 'align-items:center' }, span('目標 +'), num(ref.target, 64, (v) => { ref.target = v; }), span('（1～10）')));
      body.append(chk('只精煉到安全值（一定成功，不會損壞）', ref.onlySafe, (x) => { ref.onlySafe = x; }));
      if (!ref.onlySafe) {
        body.append(el('div', { class: 'note', style: 'color:#c0392b', textContent: '⚠ 超過安全值失敗時，裝備會連同卡片一起損壞消失（高濃縮的等級只掉 1 級）。' }));
        body.append(chk('超過安全值的那幾級用濃縮礦石（背包要有）', ref.enriched, (x) => { ref.enriched = x; }));
        body.append(chk('高濃縮能用的等級用高濃縮礦石（背包要有）', ref.hd, (x) => { ref.hd = x; }));
        body.append(chk('有一件損壞就停', ref.stopOnBreak, (x) => { ref.stopOnBreak = x; }));
      }
      body.append(el('div', { class: 'sec', textContent: '倉庫（要在有卡普拉服務的城鎮）' }));
      body.append(el('div', { class: 'row', style: 'align-items:center' }, chk('從倉庫領取，每批最多', ref.fromStorage, (x) => { ref.fromStorage = x; }), num(ref.storageMax, 64, (v) => { ref.storageMax = v; }), span('件')));
      body.append(el('div', { class: 'row', style: 'align-items:center' }, chk('材料不夠時從倉庫補充，每次至少', ref.refill, (x) => { ref.refill = x; }), num(ref.refillBatch, 70, (v) => { ref.refillBatch = v; }), span('個')));
      body.append(chk('精煉完成的存回倉庫（和領取一起勾選會一批一批繼續）', ref.storeBack, (x) => { ref.storeBack = x; }));
      body.append(el('div', { class: 'row' },
        btn('▶ 開始', refStart, { disabled: running || !!busy }),
        btn('■ 停止', () => ref.engine.requestStop(), { disabled: !running })));
      body.append(el('div', { class: 'note', textContent: '執行中請停在這個分頁、不要鎖定螢幕（會自動保持螢幕亮著）。穿在身上、上鎖的不處理。' }));
      body.append(el('div', { class: 'log', textContent: ref.log.join('\n') || '（沒有紀錄）' }));
    }

    function renderCraft(body) {
      const E = craft.engine, running = E.running, s = craft.s, d = craft.data, p = E.progress;
      const reb = () => { craftSave(); lastHtmlKey = ''; render(); };
      const span = (t) => el('span', { textContent: t, style: 'font-size:14px' });
      const num = (pre, val, post, on, w) => el('div', { class: 'row', style: 'align-items:center' }, span(pre),
        el('input', { type: 'number', inputMode: 'numeric', value: String(val), disabled: running,
          style: `width:${w || 90}px;font-size:16px;padding:6px;border:1px solid #c9d2ea;border-radius:8px`,
          on: { input: (e) => { const v = parseInt(e.target.value, 10); on(Number.isFinite(v) ? v : 0); }, change: craftSave } }), span(post || ''));
      const chk = (t, v, on) => check(t, v, (x) => { if (!running) { on(x); reb(); } });
      const sel = (label, options, value, on) => el('label', { style: 'display:block;font-size:14px;margin:4px 0' }, label,
        el('select', { disabled: running, style: 'width:100%;font-size:16px;padding:6px;border:1px solid #c9d2ea;border-radius:8px;margin-top:2px',
          on: { change: (e) => { on(e.target.value); reb(); } } },
          ...options.map(([v, t]) => el('option', { value: String(v), textContent: t, selected: String(v) === String(value) }))));
      const multi = (list, chosen, on) => el('div', {}, ...list.map(([v, t]) => chk(t, chosen.includes(v), (x) => on(v, x))));
      const sec = (t) => body.append(el('div', { class: 'sec', textContent: t }));
      const note = (t, style) => body.append(el('div', { class: 'note', textContent: t, style: style || '' }));

      sec('🏹 自動製作／購買' + (running ? '（執行中）' : ''));
      note('材料、配方、重量都來自遊戲內建的資料；每一步都會核對背包與倉庫的數量，和預期不同就停止。');
      const status = running ? (E.paused ? '⏸ 已暫停' : '▶ ' + (p.stage || '執行中') + (p.waiting ? '（等待遊戲回應）' : '')) : p.lastStop ? '■ ' + p.lastStop : '';
      if (status) body.append(el('div', { class: 'status', textContent: status }));
      if (running || p.lastStop) {
        note(`第 ${p.batch} 批｜完成 ${p.targetDone}${p.targetTotal > 0 && s.job !== 'SHOPPING' ? '/' + p.targetTotal : ''}｜成功 ${p.craftOk}｜失敗 ${p.craftFail}｜SP ${Math.trunc(p.spPercent)}%｜負重 ${p.weightPercent.toFixed(1)}%` +
          (p.withdrawn + p.bought + p.depositRuns > 0 ? `\n領 ${p.withdrawn}｜買 ${p.bought}（${nf(p.zenySpent)} Zeny）｜存倉 ${p.depositRuns} 次` : '') +
          (p.quiversMade > 0 ? `｜箭矢筒 ${p.quiversMade}` : '') + (p.roundRemaining > 0 ? `｜這輪剩 ${p.roundRemaining}` : ''));
      }
      body.append(el('div', { class: 'row' },
        btn('▶ 開始', craftStart, { disabled: running || !!busy || !d }),
        btn(running && E.paused ? '▶ 繼續' : '⏸ 暫停', () => { if (!running) return; if (E.paused) E.resume(); else E.pause(); craftBump(); }, { disabled: !running }),
        btn('■ 停止', () => E.requestStop(), { disabled: !running })));
      if (!running) {
        body.append(el('div', { class: 'row' }, btn('📥 讀取遊戲資料', craftLoadData, { disabled: !!busy })));
        note(craft.note);
      }

      if (d && !running) {
        sec('工作');
        body.append(sel('', CJOBS.map((j) => [j, CJOB_NAME[j]]), s.job, (v) => { s.job = v; craftFixSettings(); }));
        const gameBatch = (unit, max) => {
          body.append(chk('使用遊戲的「坐下批次製作」（遊戲自己坐下、存領倉庫）', s.useGameBatch, (x) => { s.useGameBatch = x; }));
          if (!s.useGameBatch) return false;
          body.append(num('每輪 ', s.craftsPerBatch, `${unit}（1～${nf(max)}）`, (v) => { s.craftsPerBatch = v; }));
          return true;
        };

        if (s.job === 'MAKE_ARROWS') {
          sec('材料與目標');
          const list = d.recipes.slice().sort((a, b) => d.name(a.source).localeCompare(d.name(b.source)));
          const recipe = d.recipe(s.materialId) && d.name(s.materialId) === s.materialName ? d.recipe(s.materialId) : null;
          body.append(sel('材料', [[0, '（請選擇）'], ...list.map((r) => [r.source, d.recipeText(r)])], recipe ? s.materialId : 0, (v) => {
            const r = d.recipe(+v);
            if (!r) { s.materialId = 0; s.materialName = ''; return; }
            s.materialId = r.source; s.materialName = d.name(r.source); s.targetArrowId = r.make[0].itemId;
            const outs = r.make.map((m) => d.name(m.itemId));
            s.sellArrows = s.sellArrows.filter((n) => outs.includes(n));
          }));
          if (gameBatch('次', 10000)) {
            body.append(chk('做好的箭矢每 500 支做成箭矢筒（遊戲選項）', s.makeQuivers, (x) => { s.makeQuivers = x; }));
            body.append(chk('製作時自己補增益（遊戲選項）', s.gameBatchBuffs, (x) => { s.gameBatchBuffs = x; }));
          } else if (recipe) {
            body.append(sel('計算目標的箭矢', recipe.make.map((m) => [m.itemId, d.name(m.itemId)]), s.targetArrowId, (v) => { s.targetArrowId = +v; }));
            body.append(num('目標 ', s.targetCount, s.targetQuivers ? '筒' : '支', (v) => { s.targetCount = v; }));
            body.append(chk('以箭矢筒計算目標', s.targetQuivers, (x) => { s.targetQuivers = x; }));
            body.append(num('每批從倉庫領材料 ', s.materialsPerBatch, '個', (v) => { s.materialsPerBatch = v; }));
            body.append(chk('自動做成箭矢筒（每 500 支 1 筒；零頭留在背包湊下次）', s.makeQuivers, (x) => { s.makeQuivers = x; }));
          }
          if (recipe) {
            body.append(el('div', { class: 'note', textContent: '做完賣給商店的箭矢（只賣這個材料做出的；不勾＝不賣）：' }));
            body.append(multi(recipe.make.map((m) => [d.name(m.itemId), d.name(m.itemId)]), s.sellArrows, (n, x) => { s.sellArrows = x ? [...s.sellArrows, n] : s.sellArrows.filter((y) => y !== n); }));
          }
        } else if (s.job === 'PACK_QUIVERS') {
          sec('箭矢與來源');
          const arrows = [...d.quiverByArrow.keys()].sort((a, b) => d.name(a).localeCompare(d.name(b)));
          body.append(sel('箭矢（每 500 支做成 1 個箭矢筒）', arrows.map((a) => [a, `${d.name(a)} → ${d.name(d.quiverByArrow.get(a).quiverId)}`]), s.packArrowId, (v) => { s.packArrowId = +v; s.packArrowName = d.name(+v); }));
          body.append(sel('來源', [['SHOP', '商店購買'], ['STORAGE', '倉庫領取']], s.packSource, (v) => { s.packSource = v; }));
          body.append(num('目標 ', s.targetCount, '筒', (v) => { s.targetCount = v; }));
          body.append(num('每批最多 ', s.quiversPerBatch, '筒（1～100）', (v) => { s.quiversPerBatch = v; }));
          if (s.packSource === 'SHOP') body.append(num('購買預算 ', s.maxBudgetZeny, 'Zeny', (v) => { s.maxBudgetZeny = v; }, 120));
          body.append(num('可以用背包原有的箭矢 ', s.allowBagArrows, '支', (v) => { s.allowBagArrows = v; }));
        } else if (s.job === 'HOLY_WATER') {
          sec('聖水');
          const hw = d.holyWater;
          note(hw ? d.produceText(hw) + `（${hw.skillName}）` : '遊戲資料中找不到聖水配方');
          if (gameBatch('個', 10000)) {
            body.append(chk('製作時自己補增益（遊戲選項）', s.gameBatchBuffs, (x) => { s.gameBatchBuffs = x; }));
          } else {
            body.append(num('目標 ', s.targetCount, '個', (v) => { s.targetCount = v; }));
            body.append(num('每批空瓶最多 ', s.materialsPerBatch, '個', (v) => { s.materialsPerBatch = v; }));
            body.append(sel('空瓶來源', [['STORAGE_FIRST', '倉庫優先，不夠時商店補貨'], ['STORAGE_ONLY', '只從倉庫領取'], ['SHOP_ONLY', '只從商店購買']], s.bottleSource, (v) => { s.bottleSource = v; }));
            if (s.bottleSource !== 'STORAGE_ONLY') {
              body.append(chk('啟用商店購買', s.buyEnabled, (x) => { s.buyEnabled = x; }));
              body.append(num('每批最多買 ', s.buyPerBatch, '個', (v) => { s.buyPerBatch = v; }));
              body.append(num('購買預算 ', s.maxBudgetZeny, 'Zeny', (v) => { s.maxBudgetZeny = v; }, 120));
              body.append(chk('這裡沒賣就飛到有賣的城鎮買（遊戲的「前往其他地圖」，買完飛回來）', s.travelToBuy, (x) => { s.travelToBuy = x; }));
            }
          }
        } else if (s.job === 'PHARMACY') {
          sec('配藥');
          const list = d.pharmacy;
          const rec = d.pharmacyRecipe(s.produceItemId) && d.name(s.produceItemId) === s.produceItemName ? d.pharmacyRecipe(s.produceItemId) : null;
          body.append(sel('成品', [[0, '（請選擇）'], ...list.map((r) => [r.item, d.produceText(r)])], rec ? s.produceItemId : 0, (v) => {
            s.produceItemId = +v; s.produceItemName = +v ? d.name(+v) : '';
          }));
          if (gameBatch('個', 10000)) {
            body.append(chk('製作時自己補增益（遊戲選項）', s.gameBatchBuffs, (x) => { s.gameBatchBuffs = x; }));
          } else {
            body.append(num('目標 ', s.targetCount, '個', (v) => { s.targetCount = v; }));
            body.append(num('每批最多做 ', s.craftsPerBatch, '個（1～1000）', (v) => { s.craftsPerBatch = v; }));
            note('藥缽：遊戲每次配藥都會用掉 1 個，會自動加上。');
            note('另外從倉庫領的材料（每做 1 個用 1 個）：' + (s.pharmacyExtras.map((x) => `${x.name} ×${x.perCraft}`).join('、') || '沒有'));
            body.append(el('div', { class: 'row' }, btn('📦 讀取倉庫材料', craftReadStorage, { disabled: !!busy })));
            if (craft.storeItems) {
              body.append(multi(craft.storeItems.map(([n, q]) => [n, `${n}（倉庫 ${nf(q)}）`]), s.pharmacyExtras.map((x) => x.name), (n, x) => {
                s.pharmacyExtras = x ? [...s.pharmacyExtras, { name: n, perCraft: 1 }] : s.pharmacyExtras.filter((y) => y.name !== n);
              }));
            } else if (s.pharmacyExtras.length) {
              body.append(btn('清除另外領的材料', () => { s.pharmacyExtras = []; reb(); }));
            }
            body.append(chk('材料不夠時到商店買，買完存倉', s.pharmacyBuy, (x) => { s.pharmacyBuy = x; }));
            if (s.pharmacyBuy) {
              note('可以買：');
              body.append(multi(PHARMACY_BUY.map((n) => [n, n]), s.pharmacyBuyNames, (n, x) => { s.pharmacyBuyNames = x ? [...s.pharmacyBuyNames, n] : s.pharmacyBuyNames.filter((y) => y !== n); }));
              body.append(num('買到背包＋倉庫共 ', s.pharmacyStockTarget, '個（倉庫同一種最多 50,000）', (v) => { s.pharmacyStockTarget = v; }, 100));
              body.append(num('購買預算 ', s.maxBudgetZeny, 'Zeny', (v) => { s.maxBudgetZeny = v; }, 120));
              body.append(chk('這裡沒賣就飛到有賣的城鎮買（買完飛回來）', s.travelToBuy, (x) => { s.travelToBuy = x; }));
            }
          }
        } else if (s.job === 'SHOPPING') {
          sec('要買的東西（買到目標數量）');
          body.append(multi(SHOP_BUY.map((n) => [n, n]), s.shopList.map((w) => w.name), (n, x) => {
            if (!x) { s.shopList = s.shopList.filter((w) => w.name !== n); return; }
            const it = n === MEDICINE_BOWL_NAME ? d.medicineBowl : d.itemByName(n);
            if (!it) { craft.note = `⚠ 遊戲資料中找不到【${n}】`; return; }
            s.shopList = [...s.shopList, { itemId: it.id, name: n, target: 100 }];
          }));
          for (const w of s.shopList) body.append(num(`${w.name} 買到 `, w.target, '個', (v) => { w.target = v; }));
          body.append(chk('買到的存進倉庫（目標＝背包＋倉庫；倉庫同一種最多 50,000）', s.shopDeposit, (x) => { s.shopDeposit = x; }));
          body.append(num('購買預算 ', s.maxBudgetZeny, 'Zeny', (v) => { s.maxBudgetZeny = v; }, 120));
          body.append(num('負重上限 ', s.maxWeightPercent, '%（5～89）', (v) => { s.maxWeightPercent = v; }, 70));
          body.append(chk('這裡沒賣就飛到有賣的城鎮買（遊戲的「前往其他地圖」，買完飛回來）', s.travelToBuy, (x) => { s.travelToBuy = x; }));
        }

        if (s.job !== 'SHOPPING') {
          const gb = s.useGameBatch && s.job !== 'PACK_QUIVERS';
          sec('批次與負重');
          if (!gb) body.append(num('負重上限 ', s.maxWeightPercent, '%（5～89；製作時最多 49%）', (v) => { s.maxWeightPercent = v; }, 70));
          body.append(chk('循環（一批做完再做下一批）', s.loop, (x) => { s.loop = x; }));
          body.append(num('最多 ', s.maxBatches, gb ? '輪' : '批', (v) => { s.maxBatches = v; }, 70));
          body.append(chk(gb ? '負重到 50% 就把這次做好的存進倉庫（遊戲選項）' : '自動存入倉庫（只存這次做出的數量）', s.autoDeposit, (x) => { s.autoDeposit = x; }));
          if (s.job !== 'PACK_QUIVERS' && !s.useGameBatch) {
            sec('SP');
            body.append(chk('SP 不足時自動坐下', s.autoSit, (x) => { s.autoSit = x; }));
            body.append(num('低於 ', s.sitBelowPercent, '% 坐下', (v) => { s.sitBelowPercent = v; }, 70));
            body.append(num('恢復到 ', s.standAtPercent, '% 站起', (v) => { s.standAtPercent = v; }, 70));
          }
          if (s.job !== 'PACK_QUIVERS') {
            sec('SP 藥水');
            body.append(chk('喝 SP 藥水（不坐下等 SP）', s.useSpPotions, (x) => { s.useSpPotions = x; }));
            if (s.useSpPotions) {
              body.append(num('喝到 SP ', s.spPotionTargetPercent, '%', (v) => { s.spPotionTargetPercent = v; }, 70));
              body.append(num('背包沒有時每次從倉庫領 ', s.spPotionWithdraw, '個', (v) => { s.spPotionWithdraw = v; }, 70));
              body.append(el('div', { class: 'row' }, btn('🔎 偵測 SP 藥水', craftDetectSp, { disabled: !!busy })));
              note('使用（不勾＝所有只補 SP 的藥水）：');
              const all = craft.spList || d.spItems.map((it) => [it, null, null]);
              body.append(multi(all.map(([it, stored, bag]) => [it.name, `${it.name}（${spHealText(it)}${stored == null ? '' : `；倉庫 ${stored}、背包 ${bag}`}）`]), s.spPotionItems,
                (n, x) => { s.spPotionItems = x ? [...s.spPotionItems, n] : s.spPotionItems.filter((y) => y !== n); }));
            }
          }
        }
        note('執行中請停在這個分頁、不要鎖定螢幕（會自動保持螢幕亮著）。要先停止掛機、在有卡普拉服務的城鎮。');
      }
      body.append(el('div', { class: 'log', textContent: craft.log.join('\n') || '（沒有紀錄）' }));
    }

    function render() {
      if (!bubble) return;
      bubble.classList.toggle('alert', st.select === 'STOPPED');
      if (!open) return;
      if (root.activeElement && root.activeElement.tagName === 'INPUT' && root.activeElement.type !== 'checkbox') return;   // 打字中不重畫
      // 狀態列每次更新；整個面板只在內容改變時重畫（避免打斷點擊）
      const key = JSON.stringify([tab, storeSub, ref.ver, craft.ver, busy, mail.mode, mail.note, mail.progress, mail.log.length, mail.log[0], mail.items.length, mail.listMode, mail.engine.running, mail.friends && mail.friends.length, drops.loading, drops.error, drops.text, !!dropDb, cfg, st.screen, st.name, st.select, st.message, !!st.switching, logLines.length, logLines[0], diag && diag.length, Math.ceil(st.reenterAt / 1000), idleState()]);
      if (key === lastHtmlKey) return;
      lastHtmlKey = key;
      const b = binding(cfg.slot);
      const kids = [];
      kids.push(el('div', { class: 'head' },
        el('div', { class: 'title', textContent: `${slotLabel(cfg.slot)}｜${st.name || (b ? b.name : '未進入角色')}` }),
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
          btn('📮 自動寄信', () => { storeSub = 'mail'; lastHtmlKey = ''; render(); }, { class: storeSub === 'mail' ? 'on' : '' }),
          btn('🔨 自動精煉', () => { storeSub = 'refine'; lastHtmlKey = ''; render(); }, { class: storeSub === 'refine' ? 'on' : '' }),
          btn('🏹 自動製作', () => { storeSub = 'craft'; lastHtmlKey = ''; render(); }, { class: storeSub === 'craft' ? 'on' : '' })));
        if (storeSub === 'refine') renderRefine(body);
        else if (storeSub === 'craft') renderCraft(body);
        else {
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
        // 角色（6 格；v0.9.3 取消 A／B 組）
        body.append(el('div', { class: 'sec', textContent: '角色（點一下快速換角色）' }));
        const grid = el('div', { class: 'row' });
        for (const s of slotKeys(cfg.group)) {
          const sb = binding(s);
          const elsewhere = s !== cfg.slot && !!slotOwner(s);
          const bt = el('button', { class: 'slot' + (s === cfg.slot ? ' on' : ''), on: { click: (e) => { e.stopPropagation(); if (guarded()) return; startSwitch(s); if (open) toggle(); } } }, slotLabel(s), el('small', { textContent: (sb ? sb.name : '（未固定）') + (elsewhere ? '・其他分頁' : '') }));
          if (elsewhere) bt.style.opacity = '.5';
          grid.append(bt);
        }
        body.append(grid);
        body.append(el('div', { class: 'note', textContent: `換帳號請切換 Safari 設定檔（每個設定檔各自登入、各自記 6 個角色）。換角色會先按遊戲的「換角色」，沒有的話重新整理回到選角畫面再自動進入。` }));
        body.append(el('div', { class: 'row' },
          btn('📌 固定目前角色', bindCurrent),
          btn('取消固定', () => { delete cfg.bindings[cfg.slot]; save(); st.select = 'OFF'; st.message = `已取消 ${slotLabel(cfg.slot)} 的固定角色`; lastHtmlKey = ''; render(); })));
        body.append(el('div', { class: 'row' },
          btn('📋 從選角畫面填入', fillFromList, { disabled: st.screen !== 'select' }),
          btn('↻ 重新選角', () => { armSelect('重新選角'); enteredId = null; st.select = binding(cfg.slot) ? 'WAITING_LIST' : 'OFF'; st.deadline = now() + WAIT_FOR_LIST_MS; location.reload(); })));
        body.append(check('固定角色自動選角', cfg.autoSelect, (v) => { cfg.autoSelect = v; save(); armSelect(); }));
        body.append(check('掉回選角畫面時 15 秒後自動重新進入', cfg.autoReenter, (v) => { cfg.autoReenter = v; save(); if (!v) st.reenterAt = 0; }));
        if (st.select === 'STOPPED') body.append(el('div', { class: 'row' }, btn('▶ 重新開始自動選角', () => { armSelect(); lastHtmlKey = ''; render(); })));

        body.append(el('div', { class: 'sec', textContent: '掛機（這隻角色）' }));
        body.append(el('div', { class: 'row' },
          btn('▶ 開始掛機', async () => { const r = await plusJob('idle', { op: 'start' }); log(r.message); }, { disabled: st.screen !== 'game' }),
          btn('■ 停止掛機', async () => { const r = await plusJob('idle', { op: 'stop' }); log(r.message); }, { disabled: st.screen !== 'game' })));

        body.append(el('div', { class: 'sec', textContent: '💰 存取錢・📊 統計（這隻角色）' }));
        body.append(el('div', { class: 'row' },
          el('span', { textContent: '身上保留 ' }),
          el('input', { type: 'number', min: '0', value: String(store.get('bankKeep', 500000)), style: 'width:9em;font-size:16px;padding:6px;border:1px solid #c9d2ea;border-radius:8px', on: { change: (e) => { const v = Math.floor(Number(e.target.value)); if (Number.isFinite(v) && v >= 0) { store.set('bankKeep', v); pushPlus(); } } } }),
          el('span', { textContent: ' Zeny' })));
        body.append(el('div', { class: 'row' },
          el('span', { textContent: '低於 ' }),
          el('input', { type: 'number', min: '0', value: String(store.get('bankBelow', 0)), style: 'width:9em;font-size:16px;padding:6px;border:1px solid #c9d2ea;border-radius:8px', on: { change: (e) => { const v = Math.floor(Number(e.target.value)); if (Number.isFinite(v) && v >= 0) { store.set('bankBelow', v); pushPlus(); } } } }),
          el('span', { textContent: ' 就從倉庫領錢（0＝不領）' })));
        body.append(el('div', { class: 'row' },
          btn('💰 存取錢', async () => {
            if (busy) { log(`正在${busy}，請稍候`); return; }
            busy = '存取錢'; lastHtmlKey = ''; render();
            try { const r = await plusJob('bank'); log('💰 ' + r.message); } finally { busy = ''; lastHtmlKey = ''; render(); }
          }, { disabled: st.screen !== 'game' || !!busy }),
          btn('📊 統計歸零', () => { if (!window.confirm('要把這隻角色的「統計（自歸零起）」歸零嗎？')) return; const r = BANK('stats'); log(r.ok ? '📊 統計已歸零' : '📊 沒有歸零：' + r.error); }, { disabled: st.screen !== 'game' })));
        body.append(check('自動存取錢（回到城鎮馬上存／領，另外每 3 分鐘檢查一次；掛機缺錢被停下時領到錢後重新開始掛機）', store.get('bankAuto', false), (v) => { store.set('bankAuto', v); pushPlus(); log(v ? '💰 自動存取錢已開啟' : '💰 自動存取錢已關閉'); }));
        body.append(el('div', { class: 'note', textContent: '在有卡普拉的城鎮時：身上超過「身上保留」的 Zeny（扣掉倉庫費）存進倉庫；身上低於設定的金額時從倉庫領錢補到「身上保留」。v0.9.0 起用遊戲 API（不切換畫面）。不在城鎮不會動。' }));

        body.append(el('div', { class: 'sec', textContent: '⭐ 推薦腳本' }));
        body.append(check('めいこ「P文字冒險Q 互動優化」（快選好友、廣播過濾、HP／SP／負重 HUD、掛機快捷列…）', store.get('meiko', true), (v) => { store.set('meiko', v); st.message = '推薦腳本的開關在重新整理後生效'; lastHtmlKey = ''; render(); }));
        body.append(el('div', { class: 'sec', textContent: '🔎 技能條件選單' }));
        body.append(check('狀態／技能選單旁加「🔎 分類」（依職業分組、可搜尋，目前角色的職業排最前面）', store.get('statusPicker', true), (v) => { store.set('statusPicker', v); st.message = '這個開關在重新整理後生效'; lastHtmlKey = ''; render(); }));
        body.append(check('掛機設定「配置檔」選了配置，自動帶入「配置名稱」', store.get('profileName', true), (v) => { store.set('profileName', v); st.message = '這個開關在重新整理後生效'; lastHtmlKey = ''; render(); }));
        body.append(check('怪物控制「全部清除」旁加「全部加入」、本圖攻擊方式、全部怪物動作、批次逃生', store.get('monAddAll', true), (v) => { store.set('monAddAll', v); st.message = '這個開關在重新整理後生效'; lastHtmlKey = ''; render(); }));
        body.append(check('技能三欄加點（＋／滿 自動補前置、二轉試算）、寵物飼料補給', store.get('skillPlus', true), (v) => { store.set('skillPlus', v); st.message = '這個開關在重新整理後生效'; lastHtmlKey = ''; render(); }));
        body.append(check('屬性目標值、▲▼ 與技能＋−長按連點、技能「⇪ 含前置」', store.get('statAssist', true), (v) => { store.set('statAssist', v); st.message = '這個開關在重新整理後生效'; lastHtmlKey = ''; render(); }));
        body.append(check('背包長按物品：本角設定、→ 全角色、☑ 複選', store.get('itemMenu', true), (v) => { store.set('itemMenu', v); pushPlus(); }));
        body.append(check('配置檔「→ 全角色」按鈕', store.get('profileAll', true), (v) => { store.set('profileAll', v); pushPlus(); }));
        body.append(check('道具設定「隨地圖自動設定」區塊', store.get('mapItemsUi', true), (v) => { store.set('mapItemsUi', v); pushPlus(); }));
        const pick = (label, key, def, choices, fn) => el('div', { class: 'row' }, el('span', { textContent: label }),
          el('select', { style: 'font-size:16px;padding:4px;border:1px solid #c9d2ea;border-radius:8px', on: { change: (e) => { store.set(key, Number(e.target.value)); if (fn) fn(); } } },
            ...choices.map(([v, t]) => el('option', { value: String(v), textContent: t, selected: Number(store.get(key, def)) === v }))));
        body.append(pick('✉ 離開期間報告 ', 'awayCloseSec', 3, [[0, '不自動關閉'], [3, '3 秒後關閉'], [5, '5 秒後關閉'], [10, '10 秒後關閉']], pushAway));
        body.append(pick('🧹 自動重新整理頁面 ', 'reloadHours', 0, [[0, '關閉'], [2, '每 2 小時'], [4, '每 4 小時'], [6, '每 6 小時'], [8, '每 8 小時'], [12, '每 12 小時']]));

        body.append(el('div', { class: 'sec', textContent: '🖼 遊戲背景圖片' }));
        let bgSize = '還沒選擇圖片';
        try { const u = localStorage.getItem('pqm.bgImage'); if (u) bgSize = `已選擇圖片（約 ${Math.round(u.length * 0.75 / 1024)} KB）`; } catch (e) { /* ignore */ }
        body.append(check('使用背景圖片（遊戲的綠色草地換成自己的圖片）', store.get('bgOn', false), (v) => { store.set('bgOn', v); applyBg(); lastHtmlKey = ''; render(); }));
        body.append(el('div', { class: 'row' },
          el('input', { type: 'file', accept: 'image/*', style: 'font-size:14px;max-width:100%', on: { change: async (e) => {
            const f = e.target.files && e.target.files[0];
            if (!f) return;
            log('🖼 圖片處理中…');
            const err = await importBg(f);
            if (err) { log('🖼 ' + err); return; }
            store.set('bgOn', true); applyBg(); log('🖼 已套用背景圖片'); lastHtmlKey = ''; render();
          } } }),
          btn('移除圖片', () => { try { localStorage.removeItem('pqm.bgImage'); } catch (e) { /* ignore */ } store.set('bgOn', false); applyBg(); log('🖼 已移除背景圖片'); lastHtmlKey = ''; render(); })));
        body.append(pick('顯示方式 ', 'bgContainN', 0, [[0, '填滿畫面（多的部分裁掉）'], [1, '完整顯示（旁邊留黑邊）']], () => { store.set('bgContain', Number(store.get('bgContainN', 0)) === 1); applyBg(); }));
        body.append(pick('變暗 ', 'bgDim', 30, [0, 10, 20, 30, 40, 50, 60, 70, 80].map((d) => [d, d + '%' + (d === 0 ? '（原圖亮度）' : '')]), applyBg));
        body.append(el('div', { class: 'note', textContent: bgSize + '。圖片縮到 1600×1600 以內存在這個網站裡（原本的圖片不動）；夜間模式自動再暗一點，遊戲的省電模式還是全黑。' }));
        body.append(el('div', { class: 'note', textContent: '作者：めいこ（MIT 授權，原樣內建、未修改）。改變開關後請按「🔄 重新整理」。' }));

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
      updateScr();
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
    st.message = `已把「${name}」固定在 ${slotLabel(cfg.slot)}`;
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
    st.message = `已把選角畫面的 ${names.length} 位角色依序填入角色 1～${names.length}（第一次進入時會記下角色 ID）`;
    log(st.message);
  }

  startObserving();
})();
