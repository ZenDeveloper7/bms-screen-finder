(() => {
  'use strict';

  const CACHE_PREFIX = 'dist::';
  const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
  const MAX_CONCURRENT_FETCHES = 1;
  const FETCH_PACING_MS = 550;
  const MAX_RETRIES_429 = 2;
  const MAX_INSPECTOR_LOGS = 20;

  const Parser = window.BmsAudiParser;
  if (!Parser) return;

  const state = {
    pageUrl: window.location.href,
    sessionsCache: new Map(), // `${cinemaId}|${dateStr}` -> Array<Session>
    sessionsBySid: new Map(), // `${cinemaId}|${sid}` -> Session
    fetchStatus: new Map(), // `${cinemaId}|${dateStr}` -> 'queued' | 'loading' | 'done' | 'error'
    fetchQueue: [],
    activeFetches: 0,
    rateLimitUntil: 0,
    rateLimitBackoffMs: 5000,
    rateLimitTimer: null,
    inspectorLogs: [],
    detectedAudi: '',
    detectedNotes: '',
    venueName: '',
    badgedPillCount: 0,
    visiblePillCount: 0
  };

  let decorateTimer = null;

  // --- Date & URL Helpers ---

  const MONTHS = {
    JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
    JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12
  };

  function getActiveDateStr() {
    // 1. Explicit URL query param (?fromdate=2026-12-18)
    const m = window.location.search.match(/[?&]fromdate=(\d{4}-\d{2}-\d{2})/i);
    if (m) return m[1];

    // 2. Active date tab in District's date strip (e.g. "DEC" + selected "17 Thu")
    const domDate = detectDateFromDom();
    if (domDate) return domDate;

    // 3. SSR #__NEXT_DATA__ JSON (first showDate / date in initial state)
    const nextDate = detectDateFromNextData();
    if (nextDate) return nextDate;

    // 4. Fallback: today
    const d = new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  function isDarkBg(el) {
    if (!el) return false;
    const bg = window.getComputedStyle(el).backgroundColor || '';
    const m = bg.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)/);
    if (!m) return false;
    const alpha = m[4] !== undefined ? Number(m[4]) : 1;
    if (alpha < 0.5) return false;
    const lum = (Number(m[1]) + Number(m[2]) + Number(m[3])) / 3;
    return lum < 100;
  }

  function isLightText(el) {
    if (!el) return false;
    const col = window.getComputedStyle(el).color || '';
    const m = col.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/);
    if (!m) return false;
    const lum = (Number(m[1]) + Number(m[2]) + Number(m[3])) / 3;
    return lum > 200;
  }

  function detectDateFromDom() {
    try {
      // 1. Check date strip anchors/buttons with fromdate= in href
      const selectedLink = document.querySelector(
        'a[href*="fromdate="][class*="active" i], a[href*="fromdate="][class*="selected" i], a[href*="fromdate="][aria-selected="true"]'
      );
      if (selectedLink) {
        const lm = (selectedLink.getAttribute('href') || '').match(/fromdate=(\d{4}-\d{2}-\d{2})/i);
        if (lm) return lm[1];
      }

      // 2. Scan District's date buttons ("17 Thu" or "Thu 17") and find the selected tab (dark bg OR white text)
      const dayTabRegex = /^\s*(?:([0-3]?\d)\s*(Mon|Tue|Wed|Thu|Fri|Sat|Sun)|(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s*([0-3]?\d))\s*$/i;
      const candidates = Array.from(document.querySelectorAll('a, button, li, div[role="button"], div, span'));
      let selectedDayEl = null;

      for (const el of candidates) {
        if (el.children.length > 4) continue;
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt.length < 4 || txt.length > 10) continue;
        if (!dayTabRegex.test(txt)) continue;

        const firstChild = el.firstElementChild;
        if (
          isDarkBg(el) ||
          isDarkBg(el.parentElement) ||
          isDarkBg(firstChild) ||
          isLightText(el) ||
          isLightText(firstChild) ||
          el.getAttribute('aria-selected') === 'true'
        ) {
          selectedDayEl = el;
          break;
        }
      }

      if (selectedDayEl) {
        const dm = (selectedDayEl.textContent || '').replace(/\s+/g, ' ').trim().match(dayTabRegex);
        const day = Number(dm[1] || dm[4]);
        if (day >= 1 && day <= 31) {
          let month = 0;
          let cur = selectedDayEl.parentElement;
          for (let i = 0; i < 7 && cur; i++) {
            const upText = (cur.textContent || '').toUpperCase();
            const mmMatch = upText.match(/\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\b/);
            if (mmMatch) {
              month = MONTHS[mmMatch[1]];
              break;
            }
            cur = cur.parentElement;
          }

          const now = new Date();
          if (!month) month = now.getMonth() + 1;
          let year = now.getFullYear();
          if (month < now.getMonth() + 1 - 1) year += 1;

          return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        }
      }
    } catch {
      // Ignore DOM scan errors
    }
    return '';
  }

  function detectDateFromNextData() {
    try {
      const el = document.getElementById('__NEXT_DATA__');
      if (!el || !el.textContent) return '';
      const raw = el.textContent;
      const m =
        raw.match(/"(?:selectedDate|fromdate|fromDate|showDate|sessionDate|activeDate)"\s*:\s*"(\d{4}-\d{2}-\d{2})"/i) ||
        raw.match(/"sessionDates"\s*:\s*\[\s*"(\d{4}-\d{2}-\d{2})"/i) ||
        raw.match(/"date"\s*:\s*"(20\d{2}-\d{2}-\d{2})"/);
      return m ? m[1] : '';
    } catch {
      return '';
    }
  }

  function addInspectorLog(entry) {
    state.inspectorLogs.unshift({
      time: new Date().toLocaleTimeString(),
      ...entry
    });
    if (state.inspectorLogs.length > MAX_INSPECTOR_LOGS) {
      state.inspectorLogs.length = MAX_INSPECTOR_LOGS;
    }
  }

  // --- 24h Persistent Per-Cinema Cache ---

  function slimSessions(sessions) {
    return sessions.map((s) => ({
      cinemaId: s.cinemaId,
      sid: s.sid,
      showTime: s.showTime,
      scrnFmt: s.scrnFmt,
      premiumLabel: s.premiumLabel,
      screenName: s.screenName,
      total: s.total,
      showDate: s.showDate
    }));
  }

  async function loadPersistedCache() {
    try {
      const all = await chrome.storage.local.get(null);
      const now = Date.now();
      const expired = [];
      let loaded = 0;

      for (const [k, entry] of Object.entries(all)) {
        if (!k.startsWith(CACHE_PREFIX)) continue;
        const cacheKey = k.slice(CACHE_PREFIX.length);
        if (entry && Array.isArray(entry.sessions) && now - (entry.ts || 0) < CACHE_TTL_MS) {
          indexSessions(cacheKey, entry.sessions);
          loaded++;
        } else {
          expired.push(k);
        }
      }

      if (expired.length > 0) {
        await chrome.storage.local.remove(expired);
      }

      if (loaded > 0) {
        addInspectorLog({
          source: 'district-cache',
          endpoint: `Loaded ${loaded} cached cinema${loaded === 1 ? '' : 's'} (0 API calls)`,
          candidates: [],
          hasLayout: false,
          showtimesFound: state.sessionsBySid.size
        });
      }
    } catch {
      // Ignore storage read errors
    }
  }

  function indexSessions(cacheKey, sessions) {
    state.sessionsCache.set(cacheKey, sessions);
    state.fetchStatus.set(cacheKey, 'done');
    for (const s of sessions) {
      if (s.cinemaId && s.sid) {
        state.sessionsBySid.set(`${s.cinemaId}|${s.sid}`, s);
      }
    }
  }

  async function persistCacheEntry(cacheKey, sessions) {
    try {
      await chrome.storage.local.set({
        [`${CACHE_PREFIX}${cacheKey}`]: { ts: Date.now(), sessions: slimSessions(sessions) }
      });
    } catch {
      // Ignore storage write errors
    }
  }

  async function checkSingleStorageCache(cacheKey) {
    try {
      const k = `${CACHE_PREFIX}${cacheKey}`;
      const res = await chrome.storage.local.get(k);
      const entry = res[k];
      if (entry && Array.isArray(entry.sessions) && Date.now() - (entry.ts || 0) < CACHE_TTL_MS) {
        indexSessions(cacheKey, entry.sessions);
        return true;
      }
    } catch {
      // Ignore
    }
    return false;
  }

  async function clearAllDistrictCache() {
    try {
      const all = await chrome.storage.local.get(null);
      const keys = Object.keys(all).filter((k) => k.startsWith(CACHE_PREFIX));
      if (keys.length > 0) await chrome.storage.local.remove(keys);
    } catch {
      // Ignore
    }
  }

  // --- Polite Queue & District Cinema Sessions Fetcher ---

  function enqueueCinemaFetch(cinemaId, dateStr) {
    const cid = String(cinemaId || '').trim();
    const dt = String(dateStr || getActiveDateStr()).trim();
    if (!cid || !dt) return;

    const cacheKey = `${cid}|${dt}`;
    if (state.sessionsCache.has(cacheKey) || state.fetchStatus.has(cacheKey)) {
      return;
    }

    state.fetchStatus.set(cacheKey, 'queued');
    state.fetchQueue.push({ cinemaId: cid, dateStr: dt, cacheKey, retries: 0 });
    drainQueue();
  }

  function drainQueue() {
    if (state.fetchQueue.length === 0) return;

    const now = Date.now();
    if (now < state.rateLimitUntil) {
      if (!state.rateLimitTimer) {
        state.rateLimitTimer = setTimeout(() => {
          state.rateLimitTimer = null;
          drainQueue();
        }, state.rateLimitUntil - now + 50);
      }
      return;
    }

    while (state.activeFetches < MAX_CONCURRENT_FETCHES && state.fetchQueue.length > 0) {
      const job = state.fetchQueue.shift();
      runFetchJob(job);
    }
  }

  async function runFetchJob(job) {
    state.activeFetches++;
    state.fetchStatus.set(job.cacheKey, 'loading');

    if (await checkSingleStorageCache(job.cacheKey)) {
      state.activeFetches--;
      scheduleDecorate();
      drainQueue();
      return;
    }

    const url =
      `https://www.district.in/gw/consumer/movies/v1/cinema/sessions` +
      `?meta=1&reqData=1&version=3&site_id=1&channel=mweb&child_site_id=1&platform=district` +
      `&cinemaId=${encodeURIComponent(job.cinemaId)}` +
      `&date=${encodeURIComponent(job.dateStr)}`;

    try {
      const resp = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' }
      });

      if (resp.status === 429) {
        const retryAfterSec = Number(resp.headers?.get('retry-after') || 0);
        const waitMs = retryAfterSec > 0 ? retryAfterSec * 1000 : state.rateLimitBackoffMs;
        state.rateLimitUntil = Date.now() + waitMs;
        state.rateLimitBackoffMs = Math.min(state.rateLimitBackoffMs * 2, 30000);

        addInspectorLog({
          source: 'district-429',
          endpoint: `HTTP 429 · CD${job.cinemaId} — cooling down ${Math.round(waitMs / 1000)}s`,
          candidates: [],
          hasLayout: false,
          showtimesFound: 0
        });

        if (job.retries < MAX_RETRIES_429) {
          job.retries++;
          state.fetchStatus.set(job.cacheKey, 'queued');
          state.fetchQueue.unshift(job);
        } else {
          state.fetchStatus.set(job.cacheKey, 'error');
        }
        return;
      }

      if (!resp.ok) {
        state.fetchStatus.set(job.cacheKey, 'error');
        addInspectorLog({
          source: 'district-err',
          endpoint: `HTTP ${resp.status} · CD${job.cinemaId} (${job.dateStr})`,
          candidates: [],
          hasLayout: false,
          showtimesFound: 0
        });
        return;
      }

      state.rateLimitBackoffMs = 5000;
      const json = await resp.json();
      const sessions = Parser.parseDistrictCinemaSessions(json, job.cinemaId);
      indexSessions(job.cacheKey, sessions);
      persistCacheEntry(job.cacheKey, sessions);

      addInspectorLog({
        source: 'district-api',
        endpoint: `/cinema/sessions?cinemaId=${job.cinemaId}&date=${job.dateStr}`,
        candidates: sessions
          .filter((s) => s.screenName)
          .slice(0, 3)
          .map((s) => `${s.showTime} → ${s.screenName}`),
        hasLayout: false,
        showtimesFound: sessions.length
      });

      resolveSeatLayoutHeader();
      scheduleDecorate();
      await syncWithBackground();
    } catch (err) {
      state.fetchStatus.set(job.cacheKey, 'error');
      addInspectorLog({
        source: 'district-err',
        endpoint: `CD${job.cinemaId}: ${err?.message || 'fetch failed'}`,
        candidates: [],
        hasLayout: false,
        showtimesFound: 0
      });
    } finally {
      state.activeFetches--;
      setTimeout(drainQueue, FETCH_PACING_MS);
    }
  }

  // --- DOM Styling & Decoration ---

  function injectStyles() {
    if (document.getElementById('bms-dist-screen-styles')) return;
    const style = document.createElement('style');
    style.id = 'bms-dist-screen-styles';
    style.textContent = `
      .dist-screen-pill-host {
        height: auto !important;
        max-height: none !important;
        overflow: visible !important;
        display: flex !important;
        flex-direction: column !important;
        align-items: center !important;
      }
      .dist-screen-badge {
        display: inline-flex !important;
        flex-shrink: 0 !important;
        align-items: center;
        justify-content: center;
        margin-top: 4px;
        padding: 1px 6px;
        border-radius: 3px;
        background: #F84464;
        color: #FFFFFF;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 9.5px;
        font-weight: 700;
        line-height: 1.3;
        letter-spacing: 0.2px;
        white-space: nowrap;
        user-select: none;
      }
      .dist-screen-badge.loading {
        background: #272C3F;
        color: #9CA3B8;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function scheduleDecorate() {
    if (decorateTimer) clearTimeout(decorateTimer);
    decorateTimer = setTimeout(() => {
      decorateDistrictPage();
    }, 180);
  }

  function resolveSeatLayoutHeader() {
    if (!window.location.pathname.includes('/seat-layout/')) return;
    const { cinemaId, sid } = Parser.parseDistrictEncSessionId(window.location.href);
    if (!cinemaId) return;

    const dateStr = getActiveDateStr();
    enqueueCinemaFetch(cinemaId, dateStr);

    if (sid && state.sessionsBySid.has(`${cinemaId}|${sid}`)) {
      const s = state.sessionsBySid.get(`${cinemaId}|${sid}`);
      if (s.screenName) {
        state.detectedAudi = s.screenName;
        state.detectedNotes = s.total ? `${s.total} seats${s.scrnFmt ? ` · ${s.scrnFmt}` : ''}` : s.scrnFmt;
      }
    }
  }

  async function decorateDistrictPage() {
    injectStyles();
    resolveSeatLayoutHeader();

    const dateStr = getActiveDateStr();
    const pageCinemaId = Parser.extractDistrictCinemaId(window.location.href);
    const tasks = [];

    if (pageCinemaId) {
      // Cinema page (/movies/...-CD<id>)
      enqueueCinemaFetch(pageCinemaId, dateStr);
      const pills = Array.from(document.querySelectorAll('li[data-time-selection="1"][role="button"]'));
      collectPillTasks(pills, pageCinemaId, dateStr, tasks);
    } else {
      // Movie showtimes page (/movies/...-MV<id>)
      const cards = Array.from(document.querySelectorAll('li[class*="movieSessions"]'));
      for (const card of cards) {
        const link = card.querySelector('a[href*="-CD"]');
        if (!link) continue;
        const cinemaId = Parser.extractDistrictCinemaId(link.getAttribute('href') || '');
        if (!cinemaId) continue;

        const rect = card.getBoundingClientRect();
        const inViewport = rect.bottom >= -150 && rect.top <= window.innerHeight + 250;
        if (inViewport) {
          enqueueCinemaFetch(cinemaId, dateStr);
        }

        const pills = Array.from(card.querySelectorAll('li[data-time-selection="1"][role="button"]'));
        collectPillTasks(pills, cinemaId, dateStr, tasks);
      }
    }

    state.visiblePillCount = tasks.length;
    let badged = 0;

    const BATCH = 24;
    for (let i = 0; i < tasks.length; i += BATCH) {
      const slice = tasks.slice(i, i + BATCH);
      await new Promise((resolve) => {
        requestAnimationFrame(() => {
          for (const { pill, screenName, tooltip } of slice) {
            if (screenName) badged++;
            applyBadge(pill, screenName, tooltip);
          }
          resolve();
        });
      });
      if (globalThis.scheduler?.yield) {
        await scheduler.yield();
      }
    }

    state.badgedPillCount = badged;
    await syncWithBackground();
  }

  function collectPillTasks(pills, cinemaId, dateStr, tasks) {
    const cacheKey = `${cinemaId}|${dateStr}`;
    const cinemaSessions = state.sessionsCache.get(cacheKey) || [];
    const status = state.fetchStatus.get(cacheKey) || '';
    const isLoading = status === 'queued' || status === 'loading';
    const usedFallbackIdx = new Set();

    for (const pill of pills) {
      let matched = null;

      // Priority 1: Exact sid match from hidden seat-layout link inside pill
      const anchor = pill.querySelector('a[href*="encsessionid="]');
      if (anchor) {
        const { sid } = Parser.parseDistrictEncSessionId(anchor.getAttribute('href') || '');
        if (sid && state.sessionsBySid.has(`${cinemaId}|${sid}`)) {
          matched = state.sessionsBySid.get(`${cinemaId}|${sid}`);
        }
      }

      // Priority 2: Fallback by showTime + premium/format label
      if (!matched && cinemaSessions.length > 0) {
        const text = pill.textContent || '';
        const tm = text.match(/\b(\d{1,2}:\d{2}\s*(?:AM|PM))\b/i);
        const showTime = tm ? Parser.normalizeTimeKey(tm[1]) : '';
        const fmtEl = pill.querySelector('div[class*="premiumLabel"]');
        const fmt = fmtEl ? Parser.normalizeAttrKey(fmtEl.textContent) : '';

        if (showTime) {
          let idx = cinemaSessions.findIndex(
            (s, i) => !usedFallbackIdx.has(i) && s.showTime === showTime && (!fmt || s.scrnFmt.includes(fmt) || fmt.includes(s.scrnFmt))
          );
          if (idx === -1) {
            idx = cinemaSessions.findIndex((s, i) => !usedFallbackIdx.has(i) && s.showTime === showTime);
          }
          if (idx !== -1) {
            usedFallbackIdx.add(idx);
            matched = cinemaSessions[idx];
          }
        }
      }

      const screenName = matched?.screenName || '';
      const tooltip = matched
        ? `${screenName}${matched.total ? ` · ${matched.total} seats` : ''}${matched.scrnFmt ? ` · ${matched.scrnFmt}` : ''}`
        : '';

      tasks.push({ pill, screenName, tooltip, isLoading: !screenName && isLoading });
    }
  }

  function applyBadge(pill, screenName, tooltip) {
    if (!screenName) {
      const existing = pill.querySelector(':scope > .dist-screen-badge');
      if (existing) existing.remove();
      return;
    }

    pill.classList.add('dist-screen-pill-host');
    let badge = pill.querySelector(':scope > .dist-screen-badge');

    if (badge && badge.dataset.distSig === screenName) return;

    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'dist-screen-badge';
      pill.appendChild(badge);
    }

    badge.dataset.distSig = screenName;
    badge.textContent = screenName;
    badge.title = tooltip || screenName;
  }

  // --- Background & Popup Messaging ---

  async function syncWithBackground() {
    try {
      let badgeText = '';
      let hasAudi = false;
      if (state.detectedAudi) {
        badgeText = Parser.formatBadgeShort(state.detectedAudi).replace(/\s+/g, '').slice(0, 4);
        hasAudi = true;
      } else if (state.badgedPillCount > 0) {
        badgeText = String(state.badgedPillCount);
        hasAudi = true;
      }

      await chrome.runtime.sendMessage({
        type: 'UPDATE_TAB_STATE',
        payload: {
          badgeText,
          hasAudi,
          summary: {
            pageUrl: window.location.href,
            venueName: state.venueName,
            detectedAudi: state.detectedAudi,
            detectedSource: state.detectedAudi ? 'api' : '',
            detectedNotes: state.detectedNotes,
            badgedPillCount: state.badgedPillCount,
            visiblePillCount: state.visiblePillCount,
            inspectorLogs: state.inspectorLogs
          }
        }
      });
    } catch {
      // Ignore
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    (async () => {
      try {
        if (message.type === 'GET_TAB_STATE') {
          sendResponse({
            ok: true,
            state: {
              pageUrl: window.location.href,
              venueName: state.venueName,
              detectedAudi: state.detectedAudi,
              detectedSource: state.detectedAudi ? 'api' : '',
              detectedNotes: state.detectedNotes,
              badgedPillCount: state.badgedPillCount,
              visiblePillCount: state.visiblePillCount,
              inspectorLogs: state.inspectorLogs
            }
          });
          return;
        }
        if (message.type === 'RESCAN_PAGE') {
          state.sessionsCache.clear();
          state.sessionsBySid.clear();
          state.fetchStatus.clear();
          state.fetchQueue.length = 0;
          state.rateLimitUntil = 0;
          state.rateLimitBackoffMs = 5000;
          await clearAllDistrictCache();
          await decorateDistrictPage();
          sendResponse({ ok: true });
          return;
        }
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  });

  function isOnlyOurBadgeMutation(mutations) {
    for (const m of mutations) {
      for (const n of m.addedNodes) {
        if (!(n instanceof Element) || !n.classList.contains('dist-screen-badge')) return false;
      }
      for (const n of m.removedNodes) {
        if (!(n instanceof Element) || !n.classList.contains('dist-screen-badge')) return false;
      }
    }
    return true;
  }

  // Watch DOM mutations & scroll (Next.js SPA transitions + lazy scroll), ignoring our own badge inserts
  const observer = new MutationObserver((mutations) => {
    if (isOnlyOurBadgeMutation(mutations)) return;
    if (window.location.href !== state.pageUrl) {
      state.pageUrl = window.location.href;
      state.detectedAudi = '';
      state.detectedNotes = '';
    }
    scheduleDecorate();
  });

  let scrollTimer = null;
  window.addEventListener(
    'scroll',
    () => {
      if (scrollTimer) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(scheduleDecorate, 220);
    },
    { passive: true }
  );

  async function init() {
    await loadPersistedCache();
    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }
    scheduleDecorate();
  }

  init();
})();
