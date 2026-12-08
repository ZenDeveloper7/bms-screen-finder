(() => {
  'use strict';

  const CHANNEL = 'BMS_AUDI_FINDER_V1';
  const STORAGE_KEY_SCREENS = 'savedScreens';
  const STORAGE_KEY_ATTR_RULES = 'venueAttrRules';
  const STORAGE_KEY_HUD = 'hudVisible';
  const VENUE_CACHE_PREFIX = 'bv::';
  const VENUE_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
  const MAX_INSPECTOR_LOGS = 20;
  const MAX_CONCURRENT_VENUE_FETCHES = 1;
  const VENUE_FETCH_PACING_MS = 650;
  const MAX_RETRIES_429 = 2;

  const Parser = window.BmsAudiParser;
  if (!Parser) return;

  const state = {
    pageUrl: window.location.href,
    venueName: '',
    venueCode: '',
    movieTitle: '',
    sessionId: '',
    showTime: '',
    dateCode: '',
    regionCode: '',
    detectedAudi: '',
    detectedSource: '', // 'api' | 'saved' | 'auto'
    detectedField: '',
    detectedNotes: '',
    layout: null,
    lastLayoutContext: null,
    showtimesMap: new Map(), // sessionId -> showtime info
    showtimesByVenueTime: new Map(), // `${venueCode}|${showTime}|${screenAttr}` -> showtime info
    venueShowsCache: new Map(), // `${venueCode}|${dateCode}` -> Array<Show> (official byvenue data)
    venueFetchStatus: new Map(), // `${venueCode}|${dateCode}` -> 'queued' | 'loading' | 'done' | 'error'
    venueFetchQueue: [],
    activeVenueFetches: 0,
    rateLimitUntil: 0,
    rateLimitBackoffMs: 5000,
    rateLimitTimer: null,
    attrRules: {},
    inspectorLogs: [],
    hudVisible: false,
    hudCollapsed: false,
    pillTagModal: null,
    badgedPillCount: 0,
    visiblePillCount: 0,
    activeScreenFilters: new Set(),
    availableScreens: [], // [{ label, count }]
    filteredMatchCount: 0,
    filterBarCollapsed: false,
    lastMovieSlug: Parser.extractMovieSlugFromUrl(window.location.href)
  };

  let hudHost = null;
  let hudShadow = null;
  let hudRenderQueued = false;
  let filterHost = null;
  let filterShadow = null;
  let filterRenderQueued = false;
  let badgeInjectTimer = null;

  // --- Storage Helpers ---

  async function loadSavedScreens() {
    try {
      const result = await chrome.storage.local.get(STORAGE_KEY_SCREENS);
      return result[STORAGE_KEY_SCREENS] || {};
    } catch {
      return {};
    }
  }

  async function loadAttrRules() {
    try {
      const res = await chrome.storage.local.get(STORAGE_KEY_ATTR_RULES);
      state.attrRules = res[STORAGE_KEY_ATTR_RULES] || {};
      return state.attrRules;
    } catch {
      state.attrRules = {};
      return state.attrRules;
    }
  }

  async function saveAttrRule(entry) {
    const rules = await loadAttrRules();
    const ruleKey = entry.ruleKey;
    if (!ruleKey) return null;

    const updated = {
      ruleKey,
      venueCode: entry.venueCode || '',
      venueName: entry.venueName || '',
      screenAttr: entry.screenAttr || '',
      sessionId: entry.sessionId || '',
      showTime: entry.showTime || '',
      audiLabel: entry.audiLabel,
      notes: entry.notes || '',
      source: entry.source || 'user',
      updatedAt: Date.now()
    };

    rules[ruleKey] = updated;
    state.attrRules = rules;
    await chrome.storage.local.set({ [STORAGE_KEY_ATTR_RULES]: rules });
    return updated;
  }

  async function saveScreenMapping(entry) {
    const screens = await loadSavedScreens();
    const recordKey = `${entry.venueKey}::${entry.fingerprint}`;
    const existing = screens[recordKey];

    if (existing && existing.source === 'user' && entry.source === 'auto') {
      return existing;
    }

    const updated = {
      venueKey: entry.venueKey,
      venueName: entry.venueName || existing?.venueName || '',
      venueCode: entry.venueCode || existing?.venueCode || '',
      fingerprint: entry.fingerprint,
      audiLabel: entry.audiLabel,
      notes: entry.notes !== undefined ? entry.notes : (existing?.notes || ''),
      totalSeats: entry.totalSeats || existing?.totalSeats || 0,
      rowCount: entry.rowCount || existing?.rowCount || 0,
      areas: entry.areas || existing?.areas || [],
      source: entry.source || 'user',
      updatedAt: Date.now()
    };

    screens[recordKey] = updated;
    await chrome.storage.local.set({ [STORAGE_KEY_SCREENS]: screens });
    return updated;
  }

  // --- Official BMS byvenue API Auto-Fetcher (with polite concurrency & caching) ---

  function resolveRegionCode() {
    if (state.regionCode) return state.regionCode;
    const fromUrl = Parser.getRegionCodeFromUrl(window.location.href);
    if (fromUrl) {
      state.regionCode = fromUrl;
      return fromUrl;
    }
    return '';
  }

  function enqueueVenueFetch(venueCode, dateCode, regionCode, priority = false) {
    const vCode = String(venueCode || '').trim().toUpperCase();
    const dCode = String(dateCode || state.dateCode || '').trim();
    const rCode = String(regionCode || resolveRegionCode() || '').trim().toUpperCase();
    if (!vCode || !dCode || !rCode) return;

    const cacheKey = `${vCode}|${dCode}`;
    if (state.venueShowsCache.has(cacheKey) || state.venueFetchStatus.has(cacheKey)) {
      return;
    }

    state.venueFetchStatus.set(cacheKey, 'queued');
    const job = { venueCode: vCode, dateCode: dCode, regionCode: rCode, cacheKey, retries: 0 };
    if (priority) {
      state.venueFetchQueue.unshift(job);
    } else {
      state.venueFetchQueue.push(job);
    }
    drainVenueFetchQueue();
  }

  function drainVenueFetchQueue() {
    if (state.venueFetchQueue.length === 0) return;

    const now = Date.now();
    if (now < state.rateLimitUntil) {
      if (!state.rateLimitTimer) {
        state.rateLimitTimer = setTimeout(() => {
          state.rateLimitTimer = null;
          drainVenueFetchQueue();
        }, state.rateLimitUntil - now + 50);
      }
      return;
    }

    while (state.activeVenueFetches < MAX_CONCURRENT_VENUE_FETCHES && state.venueFetchQueue.length > 0) {
      const job = state.venueFetchQueue.shift();
      runVenueFetchJob(job);
    }
  }

  function slimShowsForCache(shows) {
    return shows.map((s) => ({
      venueCode: s.venueCode,
      venueName: s.venueName,
      eventTitle: s.eventTitle,
      eventCode: s.eventCode,
      eventName: s.eventName,
      formatLabel: s.formatLabel,
      sessionId: s.sessionId,
      showTime: s.showTime,
      screenAttr: s.screenAttr,
      screenName: s.screenName
    }));
  }

  async function loadPersistedVenueCache() {
    try {
      const all = await chrome.storage.local.get(null);
      const now = Date.now();
      const expiredKeys = [];
      let loadedCount = 0;

      for (const [storageKey, entry] of Object.entries(all)) {
        if (!storageKey.startsWith(VENUE_CACHE_PREFIX)) continue;
        const cacheKey = storageKey.slice(VENUE_CACHE_PREFIX.length);
        if (entry && Array.isArray(entry.shows) && now - (entry.ts || 0) < VENUE_CACHE_TTL_MS) {
          state.venueShowsCache.set(cacheKey, entry.shows);
          state.venueFetchStatus.set(cacheKey, 'done');
          loadedCount++;
          for (const s of entry.shows) {
            if (s.sessionId) state.showtimesMap.set(s.sessionId, s);
          }
        } else {
          expiredKeys.push(storageKey);
        }
      }

      if (expiredKeys.length > 0) {
        await chrome.storage.local.remove(expiredKeys);
      }

      if (loadedCount > 0) {
        addInspectorLog({
          source: 'cache',
          endpoint: `Loaded ${loadedCount} cached venue${loadedCount === 1 ? '' : 's'} (0 API calls)`,
          candidates: [],
          hasLayout: false,
          showtimesFound: state.showtimesMap.size
        });
      }
    } catch {
      // Ignore storage read errors
    }
  }

  async function persistVenueCacheEntry(cacheKey, shows) {
    try {
      const storageKey = `${VENUE_CACHE_PREFIX}${cacheKey}`;
      await chrome.storage.local.set({
        [storageKey]: { ts: Date.now(), shows: slimShowsForCache(shows) }
      });
    } catch {
      // Ignore storage write errors
    }
  }

  async function clearAllVenueCache() {
    try {
      const all = await chrome.storage.local.get(null);
      const keys = Object.keys(all).filter((k) => k.startsWith(VENUE_CACHE_PREFIX));
      if (keys.length > 0) {
        await chrome.storage.local.remove(keys);
      }
    } catch {
      // Ignore
    }
  }

  async function checkSingleVenueStorageCache(cacheKey) {
    try {
      const storageKey = `${VENUE_CACHE_PREFIX}${cacheKey}`;
      const res = await chrome.storage.local.get(storageKey);
      const entry = res[storageKey];
      if (entry && Array.isArray(entry.shows) && Date.now() - (entry.ts || 0) < VENUE_CACHE_TTL_MS) {
        state.venueShowsCache.set(cacheKey, entry.shows);
        state.venueFetchStatus.set(cacheKey, 'done');
        for (const s of entry.shows) {
          if (s.sessionId) state.showtimesMap.set(s.sessionId, s);
        }
        return true;
      }
    } catch {
      // Ignore
    }
    return false;
  }

  async function runVenueFetchJob(job) {
    state.activeVenueFetches++;
    state.venueFetchStatus.set(job.cacheKey, 'loading');

    // Cross-tab cache check: skip network call if another tab already cached this venue
    if (await checkSingleVenueStorageCache(job.cacheKey)) {
      state.activeVenueFetches--;
      scheduleShowtimeBadgeInjection();
      queueHudRender();
      await syncWithBackground();
      drainVenueFetchQueue();
      return;
    }

    const apiUrl =
      `https://in.bookmyshow.com/api/v3/mobile/showtimes/byvenue` +
      `?dateCode=${encodeURIComponent(job.dateCode)}` +
      `&venueCode=${encodeURIComponent(job.venueCode)}` +
      `&regionCode=${encodeURIComponent(job.regionCode)}` +
      `&appCode=WEBV2`;

    try {
      const resp = await fetch(apiUrl, {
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
          source: 'byvenue-429',
          endpoint: `HTTP 429 · ${job.venueCode} — cooling down ${Math.round(waitMs / 1000)}s`,
          candidates: [],
          hasLayout: false,
          showtimesFound: 0
        });

        if (job.retries < MAX_RETRIES_429) {
          job.retries++;
          state.venueFetchStatus.set(job.cacheKey, 'queued');
          state.venueFetchQueue.unshift(job);
        } else {
          state.venueFetchStatus.set(job.cacheKey, 'error');
        }
        return;
      }

      if (!resp.ok) {
        state.venueFetchStatus.set(job.cacheKey, 'error');
        addInspectorLog({
          source: 'byvenue-err',
          endpoint: `HTTP ${resp.status} · ${job.venueCode} (${job.dateCode})`,
          candidates: [],
          hasLayout: false,
          showtimesFound: 0
        });
        return;
      }

      // Reset backoff on success
      state.rateLimitBackoffMs = 5000;

      const json = await resp.json();
      const shows = Parser.parseByVenueResponse(json, job.venueCode);
      state.venueShowsCache.set(job.cacheKey, shows);
      state.venueFetchStatus.set(job.cacheKey, 'done');
      persistVenueCacheEntry(job.cacheKey, shows);

      // Index by sessionId for instant seat-layout & showtime lookup
      for (const s of shows) {
        if (s.sessionId) {
          state.showtimesMap.set(s.sessionId, s);
        }
      }

      addInspectorLog({
        source: 'byvenue',
        endpoint: `/api/v3/mobile/showtimes/byvenue?venueCode=${job.venueCode}&dateCode=${job.dateCode}`,
        candidates: shows
          .filter((s) => s.screenName)
          .slice(0, 3)
          .map((s) => `${s.showTime} → ${s.screenName}`),
        hasLayout: false,
        showtimesFound: shows.length
      });

      // If we're on a seat-layout page, resolve current sessionId immediately
      if (state.sessionId && state.showtimesMap.has(state.sessionId)) {
        const current = state.showtimesMap.get(state.sessionId);
        if (current.screenName) {
          state.detectedAudi = current.screenName;
          state.detectedSource = 'api';
          state.detectedField = `byvenue:${job.venueCode}#${state.sessionId}`;
          if (current.venueName && !state.venueName) state.venueName = current.venueName;
          if (current.screenAttr && !state.detectedNotes) state.detectedNotes = current.screenAttr;
        }
      }

      scheduleShowtimeBadgeInjection();
      queueHudRender();
      await syncWithBackground();
    } catch (err) {
      state.venueFetchStatus.set(job.cacheKey, 'error');
      addInspectorLog({
        source: 'byvenue-err',
        endpoint: `${job.venueCode}: ${err?.message || 'fetch failed'}`,
        candidates: [],
        hasLayout: false,
        showtimesFound: 0
      });
    } finally {
      state.activeVenueFetches--;
      setTimeout(drainVenueFetchQueue, VENUE_FETCH_PACING_MS);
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

  function resolvePillScreen({ venueCode, showTime, screenAttr, sessionId, byVenueMatch }) {
    // 1. Official ScreenName from BMS byvenue API (highest accuracy!)
    if (byVenueMatch && byVenueMatch.screenName) {
      return {
        label: byVenueMatch.screenName,
        source: 'api',
        notes: byVenueMatch.screenAttr || '',
        sessionId: byVenueMatch.sessionId || sessionId
      };
    }

    // 2. Live API showtime with explicit screenName by sessionId
    if (sessionId && state.showtimesMap.has(sessionId)) {
      const apiSt = state.showtimesMap.get(sessionId);
      if (apiSt.screenName) {
        return { label: apiSt.screenName, source: 'api', notes: apiSt.screenAttr || '' };
      }
    }

    // 3. User-saved session rule
    if (venueCode && sessionId) {
      const sessionKey = Parser.makeSessionRuleKey(venueCode, sessionId);
      if (state.attrRules[sessionKey]) {
        const r = state.attrRules[sessionKey];
        return { label: r.audiLabel, source: r.source, notes: r.notes || '' };
      }
    }

    // 4. User-saved specific showtime slot rule
    if (venueCode && showTime) {
      const slotKey = `SLOT::${venueCode}::${showTime}::${screenAttr || ''}`;
      if (state.attrRules[slotKey]) {
        const r = state.attrRules[slotKey];
        return { label: r.audiLabel, source: r.source, notes: r.notes || '' };
      }
    }

    // 5. User-saved venue + screenAttr rule
    if (venueCode && screenAttr) {
      const attrKey = Parser.makeAttrRuleKey(venueCode, screenAttr);
      if (state.attrRules[attrKey]) {
        const r = state.attrRules[attrKey];
        return { label: r.audiLabel, source: r.source, notes: r.notes || '' };
      }
    }

    return null;
  }

  // --- Badge & Background Sync ---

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
          summary: getSerializableState()
        }
      });
    } catch {
      // Service worker may be reloading
    }
  }

  function getSerializableState() {
    return {
      pageUrl: state.pageUrl,
      venueName: state.venueName,
      venueCode: state.venueCode,
      movieTitle: state.movieTitle,
      sessionId: state.sessionId,
      showTime: state.showTime,
      detectedAudi: state.detectedAudi,
      detectedSource: state.detectedSource,
      detectedField: state.detectedField,
      detectedNotes: state.detectedNotes,
      layout: state.layout,
      showtimesCount: state.showtimesMap.size,
      badgedPillCount: state.badgedPillCount,
      visiblePillCount: state.visiblePillCount,
      availableScreens: state.availableScreens,
      activeScreenFilters: Array.from(state.activeScreenFilters),
      filteredMatchCount: state.filteredMatchCount,
      venuesLoadedCount: state.venueShowsCache.size,
      inspectorLogs: state.inspectorLogs
    };
  }

  // --- Payload Processing (from MAIN-world interceptor) ---

  async function processPayload(kind, payload) {
    const data = payload?.data;
    if (!data || typeof data !== 'object') return;

    const url = payload?.url || state.pageUrl;
    const urlRegion = Parser.getRegionCodeFromUrl(url);
    if (urlRegion && !state.regionCode) state.regionCode = urlRegion;

    const meta = Parser.extractContextMetadata(data, state.pageUrl);
    if (meta.venueName) state.venueName = meta.venueName;
    if (meta.venueCode) state.venueCode = meta.venueCode;
    if (meta.movieTitle) state.movieTitle = meta.movieTitle;
    if (meta.sessionId) state.sessionId = meta.sessionId;
    if (meta.showTime) state.showTime = meta.showTime;
    if (meta.dateCode) state.dateCode = meta.dateCode;
    if (meta.regionCode && !state.regionCode) state.regionCode = meta.regionCode;

    // If BMS itself called byvenue, cache it directly!
    if (Array.isArray(data.ShowDetails)) {
      const shows = Parser.parseByVenueResponse(data, meta.venueCode);
      if (shows.length > 0) {
        const vCode = shows[0].venueCode || meta.venueCode;
        const dCode = Parser.extractDateCodeFromHref(url) || meta.dateCode || state.dateCode;
        if (vCode && dCode) {
          const ck = `${vCode}|${dCode}`;
          state.venueShowsCache.set(ck, shows);
          state.venueFetchStatus.set(ck, 'done');
          persistVenueCacheEntry(ck, shows);
        }
        for (const s of shows) {
          if (s.sessionId) state.showtimesMap.set(s.sessionId, s);
        }
      }
    }

    const screenCandidates = Parser.extractScreenCandidates(data);
    const showtimes = Parser.extractShowtimes(data);

    if (screenCandidates.length > 0 || showtimes.length > 0) {
      addInspectorLog({
        source: payload?.source || kind,
        endpoint: shortenUrl(url),
        candidates: screenCandidates.slice(0, 3).map((c) => `${c.label} (${c.field})`),
        hasLayout: false,
        showtimesFound: showtimes.length
      });
    }

    if (showtimes.length > 0) {
      for (const st of showtimes) {
        if (st.sessionId) {
          const existing = state.showtimesMap.get(st.sessionId);
          // Preserve screenName if already fetched from byvenue
          state.showtimesMap.set(st.sessionId, {
            ...st,
            screenName: st.screenName || existing?.screenName || ''
          });
        }
        if (st.venueCode && st.showTime) {
          const vtKey = `${st.venueCode}|${st.showTime}|${st.screenAttr}`;
          state.showtimesByVenueTime.set(vtKey, st);
        }
      }
      scheduleShowtimeBadgeInjection();
    }

    // If on seat-layout page, trigger byvenue fetch for exact ScreenName
    if (state.venueCode && state.dateCode && state.sessionId) {
      enqueueVenueFetch(state.venueCode, state.dateCode, resolveRegionCode());
    }

    inferContextFromDom();
    queueHudRender();
    await syncWithBackground();
  }

  function shortenUrl(rawUrl) {
    try {
      const u = new URL(rawUrl, window.location.origin);
      return u.pathname + (u.search ? u.search.slice(0, 40) : '');
    } catch {
      return String(rawUrl || '').slice(0, 60);
    }
  }

  function inferContextFromDom() {
    if (!state.movieTitle && document.title) {
      const cleaned = document.title
        .replace(/\s*Movie Showtimes.*$/i, '')
        .replace(/\s*\|\s*BookMyShow.*$/i, '')
        .trim();
      if (cleaned) state.movieTitle = cleaned;
    }

    const urlMeta = Parser.extractContextMetadata(null, window.location.href);
    if (urlMeta.venueCode && !state.venueCode) state.venueCode = urlMeta.venueCode;
    if (urlMeta.sessionId && !state.sessionId) state.sessionId = urlMeta.sessionId;
    if (urlMeta.dateCode && !state.dateCode) state.dateCode = urlMeta.dateCode;
    if (urlMeta.regionCode && !state.regionCode) state.regionCode = urlMeta.regionCode;

    // On seat-layout page, immediately fetch official screen name from byvenue
    if (window.location.pathname.includes('/seat-layout/') && state.venueCode && state.dateCode) {
      enqueueVenueFetch(state.venueCode, state.dateCode, resolveRegionCode());
    }
  }

  // --- Live BMS /buytickets/ Showtime Pill Decorator ---

  function injectPageHelperStyles() {
    if (document.getElementById('bms-audi-pill-styles')) return;
    const style = document.createElement('style');
    style.id = 'bms-audi-pill-styles';
    style.textContent = `
      .bms-audi-pill-wrap {
        overflow: visible !important;
      }
      .bms-audi-pill-host {
        position: relative !important;
        overflow: visible !important;
      }
      .bms-audi-badge {
        position: absolute;
        top: -9px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 4;
        display: inline-flex !important;
        align-items: center;
        justify-content: center;
        max-width: calc(100% - 8px);
        overflow: hidden;
        text-overflow: ellipsis;
        padding: 1px 6px;
        border-radius: 4px;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 9px;
        font-weight: 700;
        line-height: 1.25;
        letter-spacing: 0.2px;
        white-space: nowrap;
        cursor: pointer;
        user-select: none;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.24);
        border: 1px solid rgba(255, 255, 255, 0.85);
      }
      .bms-audi-badge.api {
        background: #F84464;
        color: #FFFFFF;
      }
      .bms-audi-badge.known {
        background: #16A34A;
        color: #FFFFFF;
      }
      .bms-audi-badge.loading {
        background: #272C3F;
        color: #9CA3B8;
      }
      .bms-audi-badge.unknown {
        display: none !important;
        background: #1E2232;
        color: #CBD5E1;
      }
      .bms-audi-pill-host:hover .bms-audi-badge.unknown {
        display: inline-flex !important;
      }
      .bms-audi-badge:hover {
        filter: brightness(1.1);
        transform: translateX(-50%) translateY(-1px);
      }
      .bms-audi-pill-hidden {
        display: none !important;
      }
      .bms-audi-card-dimmed {
        opacity: 0.28 !important;
        transition: opacity 0.15s ease;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function scheduleShowtimeBadgeInjection() {
    if (badgeInjectTimer) clearTimeout(badgeInjectTimer);
    badgeInjectTimer = setTimeout(() => {
      decorateShowtimePills();
    }, 180);
  }

  function findVenueCardForLink(linkEl) {
    let cur = linkEl.parentElement;
    for (let depth = 0; depth < 8 && cur; depth++) {
      if (cur.querySelector('[role="button"][aria-label]')) {
        const venueLinks = cur.querySelectorAll('a[href*="/buytickets/"]');
        if (venueLinks.length <= 2) {
          return cur;
        }
        break;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function inferFormatHeaderForPill(pill, card) {
    let node = pill.parentElement;
    while (node && node !== card) {
      // Check preceding siblings at this level for a short format heading like "ENGLISH 2D"
      let sib = node.previousElementSibling;
      while (sib) {
        const txt = (sib.textContent || '').trim();
        if (
          txt.length >= 3 &&
          txt.length <= 48 &&
          !/\b\d{1,2}:\d{2}\s*(AM|PM)\b/i.test(txt) &&
          /(2D|3D|4DX|IMAX|INFINITY|ENGLISH|TELUGU|HINDI|TAMIL|MALAYALAM|KANNADA|DOLBY|ICE|MX4D|SCREENX)/i.test(txt)
        ) {
          return txt;
        }
        sib = sib.previousElementSibling;
      }
      node = node.parentElement;
    }
    return '';
  }

  function setPillFilteredState(pill, card, hide) {
    const parent = pill.parentElement;
    const isSingleWrapper = parent && parent !== card && parent.children.length === 1;
    if (hide) {
      if (isSingleWrapper) {
        parent.classList.add('bms-audi-pill-hidden');
        pill.classList.remove('bms-audi-pill-hidden');
      } else {
        pill.classList.add('bms-audi-pill-hidden');
      }
    } else {
      pill.classList.remove('bms-audi-pill-hidden');
      if (parent && parent !== card) {
        parent.classList.remove('bms-audi-pill-hidden');
      }
    }
  }

  async function decorateShowtimePills() {
    injectPageHelperStyles();

    const venueLinks = Array.from(document.querySelectorAll('a[href*="/buytickets/"]'));
    if (venueLinks.length === 0) {
      state.visiblePillCount = 0;
      state.badgedPillCount = 0;
      state.availableScreens = [];
      state.filteredMatchCount = 0;
      queueFilterBarRender();
      return;
    }

    const movieSlug = Parser.extractMovieSlugFromUrl(window.location.href);
    const pageDateCode = Parser.extractDateCodeFromHref(window.location.href) || state.dateCode;
    const regionCode = resolveRegionCode();

    const tasks = [];
    const seenCards = new Set();

    for (const link of venueLinks) {
      const href = link.getAttribute('href') || '';
      const venueCode = Parser.extractVenueCodeFromHref(href);
      if (!venueCode) continue;

      const card = findVenueCardForLink(link);
      if (!card || seenCards.has(card)) continue;
      seenCards.add(card);

      const dateCode = Parser.extractDateCodeFromHref(href) || pageDateCode;
      const venueName = (link.getAttribute('alt') || link.textContent || '').trim();
      const cacheKey = `${venueCode}|${dateCode}`;

      // Only auto-fetch venues currently visible in (or just near) the viewport to avoid BMS 429 rate limits
      const rect = card.getBoundingClientRect();
      const inViewport = rect.bottom >= -150 && rect.top <= window.innerHeight + 250;
      if (inViewport) {
        enqueueVenueFetch(venueCode, dateCode, regionCode);
      }

      const pills = Array.from(card.querySelectorAll('[role="button"][aria-label]'));
      const parsedPills = [];

      for (const pill of pills) {
        const parsed = Parser.parsePillAriaLabel(pill.getAttribute('aria-label'));
        if (!parsed) continue;
        const formatHeader = inferFormatHeaderForPill(pill, card);
        const apiMatch = state.showtimesByVenueTime.get(
          `${venueCode}|${parsed.showTime}|${parsed.screenAttr}`
        );
        parsedPills.push({
          pill,
          venueCode,
          venueName,
          showTime: parsed.showTime,
          screenAttr: parsed.screenAttr,
          formatHeader,
          sessionId: apiMatch?.sessionId || ''
        });
      }

      if (parsedPills.length === 0) continue;

      const venueShows = state.venueShowsCache.get(cacheKey) || [];
      const fetchStatus = state.venueFetchStatus.get(cacheKey) || '';

      const matchedByVenue = venueShows.length > 0
        ? Parser.matchShowsToPills(venueShows, {
            movieTitle: state.movieTitle,
            movieSlug,
            pills: parsedPills
          })
        : [];

      for (let i = 0; i < parsedPills.length; i++) {
        const pillCtx = parsedPills[i];
        const byVenueMatch = matchedByVenue[i] || null;
        const resolved = resolvePillScreen({
          ...pillCtx,
          byVenueMatch
        });
        tasks.push({
          pill: pillCtx.pill,
          pillCtx: {
            ...pillCtx,
            sessionId: byVenueMatch?.sessionId || pillCtx.sessionId
          },
          card,
          resolved,
          isLoading: !resolved && (fetchStatus === 'queued' || fetchStatus === 'loading')
        });
      }
    }

    state.visiblePillCount = tasks.length;
    let badgedCount = 0;
    let matchCount = 0;
    const filterActive = state.activeScreenFilters.size > 0;
    const screenCounts = new Map();
    const cardStats = new Map();

    for (const { card, resolved, isLoading } of tasks) {
      if (resolved?.label) {
        screenCounts.set(resolved.label, (screenCounts.get(resolved.label) || 0) + 1);
      }
      const isMatch = !filterActive || Boolean(resolved && state.activeScreenFilters.has(resolved.label));
      if (filterActive && isMatch) matchCount++;

      let st = cardStats.get(card);
      if (!st) {
        st = { total: 0, matched: 0, loading: 0 };
        cardStats.set(card, st);
      }
      st.total++;
      if (isLoading) st.loading++;
      if (isMatch) st.matched++;
    }

    const allLabels = new Set([...screenCounts.keys(), ...state.activeScreenFilters]);
    const sortedLabels = Parser.sortScreenLabels(Array.from(allLabels));
    state.availableScreens = sortedLabels.map((label) => ({
      label,
      count: screenCounts.get(label) || 0
    }));
    state.filteredMatchCount = filterActive ? matchCount : tasks.length;

    const BATCH = 24;
    for (let i = 0; i < tasks.length; i += BATCH) {
      const slice = tasks.slice(i, i + BATCH);
      await new Promise((resolve) => {
        requestAnimationFrame(() => {
          for (const { pill, pillCtx, card, resolved, isLoading } of slice) {
            if (resolved) badgedCount++;
            applyBadgeToPill(pill, pillCtx, resolved, isLoading, card);
            const isMatch = !filterActive || Boolean(resolved && state.activeScreenFilters.has(resolved.label));
            const shouldHide = filterActive && !isLoading && !isMatch;
            setPillFilteredState(pill, card, shouldHide);
          }
          resolve();
        });
      });
      if (globalThis.scheduler?.yield) {
        await scheduler.yield();
      }
    }

    if (filterActive) {
      for (const [card, st] of cardStats.entries()) {
        if (st.total > 0 && st.matched === 0 && st.loading === 0) {
          card.classList.add('bms-audi-card-dimmed');
        } else {
          card.classList.remove('bms-audi-card-dimmed');
        }
      }
    } else {
      for (const el of document.querySelectorAll('.bms-audi-pill-hidden')) {
        el.classList.remove('bms-audi-pill-hidden');
      }
      for (const el of document.querySelectorAll('.bms-audi-card-dimmed')) {
        el.classList.remove('bms-audi-card-dimmed');
      }
    }

    state.badgedPillCount = badgedCount;
    queueHudRender();
    queueFilterBarRender();
    await syncWithBackground();
  }

  function applyBadgeToPill(pill, pillCtx, resolved, isLoading, card) {
    pill.classList.add('bms-audi-pill-host');
    let anc = pill.parentElement;
    for (let depth = 0; depth < 2 && anc && anc !== card; depth++) {
      if (anc.querySelector('a[href*="/buytickets/"]')) break;
      anc.classList.add('bms-audi-pill-wrap');
      anc = anc.parentElement;
    }

    const sig = `${pillCtx.venueCode}|${pillCtx.showTime}|${pillCtx.screenAttr}|${resolved?.label || ''}|${resolved?.source || ''}|${isLoading ? '1' : '0'}`;
    let badge = pill.querySelector(':scope > .bms-audi-badge');

    if (badge && badge.dataset.bmsSig === sig) {
      return;
    }

    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'bms-audi-badge';
      badge.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openPillTagModal(pillCtx, resolved);
      });
      pill.appendChild(badge);
    }

    badge.dataset.bmsSig = sig;
    badge.className = 'bms-audi-badge';

    if (resolved) {
      badge.textContent = resolved.label;
      badge.classList.add(resolved.source === 'api' ? 'api' : 'known');
      badge.title = `${resolved.label}${resolved.notes ? ` · ${resolved.notes}` : ''} (Click to edit)`;
    } else if (isLoading) {
      badge.textContent = '…';
      badge.classList.add('loading');
      badge.title = `Fetching screen number for ${pillCtx.venueName || pillCtx.venueCode}…`;
    } else {
      badge.textContent = '+ Screen';
      badge.classList.add('unknown');
      badge.title = `Tag screen/audi for ${pillCtx.venueName || pillCtx.venueCode}`;
    }
  }

  function openPillTagModal(pillCtx, resolved) {
    state.pillTagModal = {
      ...pillCtx,
      currentLabel: resolved?.label || '',
      currentNotes: resolved?.notes || ''
    };
    state.hudCollapsed = false;
    renderHud();
  }

  // --- Shadow DOM Floating HUD ---

  function ensureHudMounted() {
    if (hudHost && document.documentElement.contains(hudHost)) return;
    if (!document.body) return;

    hudHost = document.createElement('div');
    hudHost.id = 'bms-audi-finder-hud-root';
    hudHost.style.cssText = 'position:fixed;bottom:18px;right:18px;z-index:2147483640;font-family:system-ui,-apple-system,sans-serif;';
    hudShadow = hudHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; margin: 0; padding: 0; }
      .card {
        width: 304px;
        background: #14161F;
        color: #F3F4F8;
        border: 1px solid #2A2E40;
        border-radius: 12px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
        overflow: hidden;
        font-size: 12px;
        line-height: 1.4;
      }
      .card.collapsed { width: auto; }
      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 9px 12px;
        background: linear-gradient(135deg, #1E2130 0%, #171925 100%);
        border-bottom: 1px solid #262A3B;
        cursor: pointer;
        user-select: none;
      }
      .brand {
        display: flex;
        align-items: center;
        gap: 7px;
        font-weight: 700;
        font-size: 12px;
        color: #FFFFFF;
      }
      .dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #F84464;
        flex-shrink: 0;
      }
      .dot.found { background: #22C55E; }
      .header-actions {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .pill-mini {
        background: #F84464;
        color: #FFF;
        font-weight: 700;
        font-size: 10.5px;
        padding: 2px 7px;
        border-radius: 999px;
      }
      .icon-btn {
        background: transparent;
        border: none;
        color: #9CA3B8;
        cursor: pointer;
        font-size: 14px;
        padding: 2px 4px;
        border-radius: 4px;
      }
      .icon-btn:hover { color: #FFF; background: rgba(255,255,255,0.08); }
      .body { padding: 11px 12px; display: flex; flex-direction: column; gap: 9px; }
      .audi-box {
        background: #1C2030;
        border: 1px solid #2E344B;
        border-radius: 8px;
        padding: 9px 10px;
      }
      .audi-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
      }
      .audi-label {
        font-size: 15px;
        font-weight: 800;
        color: #FFFFFF;
      }
      .audi-label.unknown {
        font-size: 12px;
        font-weight: 600;
        color: #A5ACC4;
      }
      .source-tag {
        font-size: 10px;
        font-weight: 700;
        text-transform: uppercase;
        padding: 2px 6px;
        border-radius: 4px;
        background: #2A3147;
        color: #93C5FD;
      }
      .source-tag.saved, .source-tag.user { background: #1E3A2F; color: #4ADE80; }
      .source-tag.api { background: #3B1E2E; color: #FDA4AF; }
      .notes {
        margin-top: 5px;
        font-size: 11px;
        color: #CBD5E1;
      }
      .venue {
        font-size: 11px;
        color: #9CA3B8;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .btn {
        border: none;
        border-radius: 6px;
        padding: 6px 10px;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        background: #F84464;
        color: #FFF;
      }
      .btn:hover { background: #E13554; }
      .btn.secondary {
        background: #262B3D;
        color: #E2E8F0;
      }
      .btn.secondary:hover { background: #32384F; }
      .form { display: flex; flex-direction: column; gap: 7px; }
      .input, .select {
        width: 100%;
        background: #0F111A;
        border: 1px solid #32384F;
        border-radius: 6px;
        color: #FFF;
        padding: 6px 8px;
        font-size: 12px;
        outline: none;
      }
      .input:focus, .select:focus { border-color: #F84464; }
      .form-actions { display: flex; gap: 6px; justify-content: flex-end; }
      .label-sm { font-size: 10.5px; color: #9CA3B8; font-weight: 600; }
    `;

    const container = document.createElement('div');
    container.id = 'hud-container';

    hudShadow.appendChild(style);
    hudShadow.appendChild(container);
    document.body.appendChild(hudHost);
  }

  function queueHudRender() {
    if (hudRenderQueued) return;
    hudRenderQueued = true;
    requestAnimationFrame(() => {
      hudRenderQueued = false;
      renderHud();
    });
  }

  function renderHud() {
    if (!state.hudVisible && !state.pillTagModal) {
      if (hudHost) hudHost.style.display = 'none';
      return;
    }

    ensureHudMounted();
    if (!hudShadow) return;
    hudHost.style.display = 'block';

    const container = hudShadow.getElementById('hud-container');
    if (!container) return;
    container.textContent = '';

    const card = document.createElement('div');
    card.className = state.hudCollapsed ? 'card collapsed' : 'card';

    // Header
    const header = document.createElement('div');
    header.className = 'header';

    const brand = document.createElement('div');
    brand.className = 'brand';
    const dot = document.createElement('span');
    dot.className = (state.detectedAudi || state.badgedPillCount > 0) ? 'dot found' : 'dot';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = 'BMS Screen Finder';
    brand.appendChild(dot);
    brand.appendChild(titleSpan);

    const actions = document.createElement('div');
    actions.className = 'header-actions';
    if (state.hudCollapsed && (state.detectedAudi || state.badgedPillCount > 0)) {
      const mini = document.createElement('span');
      mini.className = 'pill-mini';
      mini.textContent = state.detectedAudi || `${state.badgedPillCount} screens`;
      actions.appendChild(mini);
    }

    const toggleBtn = document.createElement('button');
    toggleBtn.className = 'icon-btn';
    toggleBtn.title = state.hudCollapsed ? 'Expand' : 'Minimize';
    toggleBtn.textContent = state.hudCollapsed ? '+' : '−';
    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.hudCollapsed = !state.hudCollapsed;
      renderHud();
    });
    actions.appendChild(toggleBtn);

    header.appendChild(brand);
    header.appendChild(actions);
    header.addEventListener('click', () => {
      state.hudCollapsed = !state.hudCollapsed;
      renderHud();
    });
    card.appendChild(header);

    if (state.hudCollapsed) {
      container.appendChild(card);
      return;
    }

    const body = document.createElement('div');
    body.className = 'body';

    // Mode 1: Quick-tagging / editing a clicked showtime pill
    if (state.pillTagModal) {
      const m = state.pillTagModal;
      const box = document.createElement('div');
      box.className = 'audi-box';
      const title = document.createElement('div');
      title.className = 'audi-label';
      title.style.fontSize = '13px';
      title.textContent = `Edit Screen · ${m.venueName || m.venueCode}`;
      box.appendChild(title);

      const sub = document.createElement('div');
      sub.className = 'notes';
      sub.textContent = `${m.showTime}${m.screenAttr ? ` · ${m.screenAttr}` : ''}`;
      box.appendChild(sub);
      body.appendChild(box);

      const form = document.createElement('form');
      form.className = 'form';

      const scopeLabel = document.createElement('div');
      scopeLabel.className = 'label-sm';
      scopeLabel.textContent = 'Save custom label for:';
      form.appendChild(scopeLabel);

      const scopeSelect = document.createElement('select');
      scopeSelect.className = 'select';
      const optSlot = document.createElement('option');
      optSlot.value = 'slot';
      optSlot.textContent = `This showtime (${m.showTime})`;
      scopeSelect.appendChild(optSlot);
      if (m.screenAttr) {
        const optAttr = document.createElement('option');
        optAttr.value = 'attr';
        optAttr.textContent = `All "${m.screenAttr}" at ${m.venueCode}`;
        scopeSelect.appendChild(optAttr);
      }
      form.appendChild(scopeSelect);

      const labelInput = document.createElement('input');
      labelInput.className = 'input';
      labelInput.type = 'text';
      labelInput.placeholder = 'e.g. Screen 1 · HDR';
      labelInput.value = m.currentLabel;
      labelInput.required = true;
      form.appendChild(labelInput);

      const notesInput = document.createElement('input');
      notesInput.className = 'input';
      notesInput.type = 'text';
      notesInput.placeholder = 'Notes (optional, e.g. Best row: H–J)';
      notesInput.value = m.currentNotes;
      form.appendChild(notesInput);

      const formActions = document.createElement('div');
      formActions.className = 'form-actions';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn secondary';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => {
        state.pillTagModal = null;
        renderHud();
      });

      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'btn';
      saveBtn.textContent = 'Save';

      formActions.appendChild(cancelBtn);
      formActions.appendChild(saveBtn);
      form.appendChild(formActions);

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const audiLabel = labelInput.value.trim();
        if (!audiLabel) return;
        const scope = scopeSelect.value;

        let ruleKey = '';
        if (scope === 'attr' && m.screenAttr) {
          ruleKey = Parser.makeAttrRuleKey(m.venueCode, m.screenAttr);
        } else if (m.sessionId) {
          ruleKey = Parser.makeSessionRuleKey(m.venueCode, m.sessionId);
        } else {
          ruleKey = `SLOT::${m.venueCode}::${m.showTime}::${m.screenAttr || ''}`;
        }

        await saveAttrRule({
          ruleKey,
          venueCode: m.venueCode,
          venueName: m.venueName,
          screenAttr: m.screenAttr,
          sessionId: m.sessionId,
          showTime: m.showTime,
          audiLabel,
          notes: notesInput.value.trim(),
          source: 'user'
        });

        state.pillTagModal = null;
        await decorateShowtimePills();
        renderHud();
      });

      body.appendChild(form);
      card.appendChild(body);
      container.appendChild(card);
      setTimeout(() => labelInput.focus(), 0);
      return;
    }

    // Mode 2: Showtimes listing summary
    if (state.visiblePillCount > 0 && !window.location.pathname.includes('/seat-layout/')) {
      const box = document.createElement('div');
      box.className = 'audi-box';
      const row = document.createElement('div');
      row.className = 'audi-row';
      const lbl = document.createElement('div');
      lbl.className = 'audi-label';
      lbl.textContent = `${state.badgedPillCount} / ${state.visiblePillCount} screens shown`;
      row.appendChild(lbl);

      const tag = document.createElement('span');
      tag.className = 'source-tag api';
      tag.textContent = `${state.venueShowsCache.size} venues`;
      row.appendChild(tag);
      box.appendChild(row);

      const hint = document.createElement('div');
      hint.className = 'notes';
      hint.textContent = state.activeVenueFetches > 0
        ? 'Fetching official screen numbers for visible theatres…'
        : 'Official BMS screen numbers loaded automatically. Scroll to load more theatres.';
      box.appendChild(hint);
      body.appendChild(box);
      card.appendChild(body);
      container.appendChild(card);
      return;
    }

    // Mode 3: Seat layout / single-show page
    if (state.venueName || state.venueCode) {
      const venueEl = document.createElement('div');
      venueEl.className = 'venue';
      venueEl.textContent = state.venueName
        ? `${state.venueName}${state.venueCode ? ` (${state.venueCode})` : ''}`
        : `Venue: ${state.venueCode}`;
      body.appendChild(venueEl);
    }

    const audiBox = document.createElement('div');
    audiBox.className = 'audi-box';
    const audiRow = document.createElement('div');
    audiRow.className = 'audi-row';

    const audiLabel = document.createElement('div');
    if (state.detectedAudi) {
      audiLabel.className = 'audi-label';
      audiLabel.textContent = state.detectedAudi;
    } else {
      audiLabel.className = 'audi-label unknown';
      audiLabel.textContent = state.activeVenueFetches > 0
        ? 'Fetching screen number…'
        : 'Open a showtime or seat layout…';
    }
    audiRow.appendChild(audiLabel);

    if (state.detectedAudi && state.detectedSource) {
      const tag = document.createElement('span');
      tag.className = `source-tag ${state.detectedSource}`;
      tag.textContent = state.detectedSource === 'api' ? 'BMS Live' : state.detectedSource;
      audiRow.appendChild(tag);
    }
    audiBox.appendChild(audiRow);

    if (state.detectedNotes) {
      const notesEl = document.createElement('div');
      notesEl.className = 'notes';
      notesEl.textContent = state.detectedNotes;
      audiBox.appendChild(notesEl);
    }
    body.appendChild(audiBox);

    card.appendChild(body);
    container.appendChild(card);
  }

  // --- Shadow DOM Screen Filter Bar (for /buytickets/ pages) ---

  function ensureFilterBarMounted() {
    if (filterHost && document.documentElement.contains(filterHost)) return;
    if (!document.body) return;

    filterHost = document.createElement('div');
    filterHost.id = 'bms-audi-filter-root';
    filterHost.style.cssText = 'position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:2147483639;max-width:calc(100vw - 32px);font-family:system-ui,-apple-system,sans-serif;';
    filterShadow = filterHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; margin: 0; padding: 0; }
      .bar {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        padding: 7px 11px;
        background: rgba(20, 22, 31, 0.95);
        backdrop-filter: blur(8px);
        color: #F3F4F8;
        border: 1px solid #2A2E40;
        border-radius: 12px;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.42);
        font-size: 11.5px;
        line-height: 1.3;
        max-width: 740px;
      }
      .bar.collapsed {
        border-radius: 999px;
        padding: 6px 11px;
      }
      .title {
        font-size: 11px;
        font-weight: 700;
        color: #9CA3B8;
        margin-right: 2px;
        white-space: nowrap;
      }
      .chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 3px 9px;
        border-radius: 999px;
        border: 1px solid #32384F;
        background: #1B1F2E;
        color: #E2E8F0;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
      }
      .chip:hover {
        background: #252B40;
        border-color: #464E6B;
      }
      .chip.active {
        background: #F84464;
        border-color: #F84464;
        color: #FFFFFF;
      }
      .cnt {
        font-size: 10px;
        opacity: 0.78;
      }
      .meta {
        font-size: 10.5px;
        color: #9CA3B8;
        margin-left: 2px;
        white-space: nowrap;
      }
      .icon-btn {
        background: transparent;
        border: none;
        color: #9CA3B8;
        cursor: pointer;
        font-size: 13px;
        line-height: 1;
        padding: 2px 5px;
        border-radius: 5px;
        margin-left: 2px;
      }
      .icon-btn:hover {
        color: #FFFFFF;
        background: rgba(255, 255, 255, 0.1);
      }
    `;

    const container = document.createElement('div');
    container.id = 'filter-container';

    filterShadow.appendChild(style);
    filterShadow.appendChild(container);
    document.body.appendChild(filterHost);
  }

  function queueFilterBarRender() {
    if (filterRenderQueued) return;
    filterRenderQueued = true;
    requestAnimationFrame(() => {
      filterRenderQueued = false;
      renderFilterBar();
    });
  }

  async function toggleScreenFilter(label) {
    if (state.activeScreenFilters.has(label)) {
      state.activeScreenFilters.delete(label);
    } else {
      state.activeScreenFilters.add(label);
    }
    await decorateShowtimePills();
  }

  async function clearScreenFilters() {
    if (state.activeScreenFilters.size === 0) return;
    state.activeScreenFilters.clear();
    await decorateShowtimePills();
  }

  function renderFilterBar() {
    const onShowtimes =
      !window.location.pathname.includes('/seat-layout/') &&
      state.visiblePillCount > 0 &&
      state.availableScreens.length > 0;

    if (!onShowtimes) {
      if (filterHost) filterHost.style.display = 'none';
      return;
    }

    ensureFilterBarMounted();
    if (!filterShadow) return;
    filterHost.style.display = 'block';

    const container = filterShadow.getElementById('filter-container');
    if (!container) return;
    container.textContent = '';

    const filterActive = state.activeScreenFilters.size > 0;
    const bar = document.createElement('div');
    bar.className = state.filterBarCollapsed ? 'bar collapsed' : 'bar';

    if (state.filterBarCollapsed) {
      const expandChip = document.createElement('button');
      expandChip.type = 'button';
      expandChip.className = filterActive ? 'chip active' : 'chip';
      expandChip.textContent = filterActive
        ? `Screens: ${state.activeScreenFilters.size} selected (${state.filteredMatchCount}/${state.visiblePillCount})`
        : `Filter Screens (${state.availableScreens.length})`;
      expandChip.addEventListener('click', (e) => {
        e.stopPropagation();
        state.filterBarCollapsed = false;
        renderFilterBar();
      });
      bar.appendChild(expandChip);

      if (filterActive) {
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'icon-btn';
        clearBtn.title = 'Clear screen filter';
        clearBtn.textContent = '×';
        clearBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          clearScreenFilters();
        });
        bar.appendChild(clearBtn);
      }

      container.appendChild(bar);
      return;
    }

    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = 'Screens:';
    bar.appendChild(title);

    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = filterActive ? 'chip' : 'chip active';
    allBtn.textContent = 'All';
    allBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      clearScreenFilters();
    });
    bar.appendChild(allBtn);

    for (const { label, count } of state.availableScreens) {
      const chip = document.createElement('button');
      chip.type = 'button';
      const isSelected = state.activeScreenFilters.has(label);
      chip.className = isSelected ? 'chip active' : 'chip';

      const nameSpan = document.createElement('span');
      nameSpan.textContent = label;
      chip.appendChild(nameSpan);

      const cntSpan = document.createElement('span');
      cntSpan.className = 'cnt';
      cntSpan.textContent = String(count);
      chip.appendChild(cntSpan);

      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleScreenFilter(label);
      });
      bar.appendChild(chip);
    }

    if (filterActive) {
      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = `${state.filteredMatchCount}/${state.visiblePillCount} shows`;
      bar.appendChild(meta);
    }

    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'icon-btn';
    collapseBtn.title = 'Minimize screen filter';
    collapseBtn.textContent = '−';
    collapseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.filterBarCollapsed = true;
      renderFilterBar();
    });
    bar.appendChild(collapseBtn);

    container.appendChild(bar);
  }

  // --- Event Listeners ---

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL || msg.direction !== 'from-page') return;

    if (msg.kind === 'ROUTE_CHANGE') {
      state.pageUrl = msg.payload?.url || window.location.href;
      const nextSlug = Parser.extractMovieSlugFromUrl(state.pageUrl);
      if (nextSlug && state.lastMovieSlug && nextSlug !== state.lastMovieSlug) {
        state.activeScreenFilters.clear();
      }
      if (nextSlug) state.lastMovieSlug = nextSlug;
      state.detectedAudi = '';
      state.detectedSource = '';
      state.detectedNotes = '';
      state.venueCode = '';
      state.sessionId = '';
      state.dateCode = '';
      state.pillTagModal = null;
      state.visiblePillCount = 0;
      state.badgedPillCount = 0;
      state.availableScreens = [];
      state.filteredMatchCount = 0;
      inferContextFromDom();
      scheduleShowtimeBadgeInjection();
      queueHudRender();
      queueFilterBarRender();
      await syncWithBackground();
      return;
    }

    if (msg.kind === 'API_RESPONSE' || msg.kind === 'PAGE_STATE') {
      state.pageUrl = msg.pageUrl || window.location.href;
      await processPayload(msg.kind, msg.payload);
    }
  });

  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'local') return;
    if (changes[STORAGE_KEY_ATTR_RULES]) {
      state.attrRules = changes[STORAGE_KEY_ATTR_RULES].newValue || {};
      await decorateShowtimePills();
    }
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    (async () => {
      try {
        if (message.type === 'GET_TAB_STATE') {
          sendResponse({ ok: true, state: getSerializableState() });
          return;
        }
        if (message.type === 'SET_HUD_VISIBLE') {
          state.hudVisible = Boolean(message.visible);
          await chrome.storage.local.set({ [STORAGE_KEY_HUD]: state.hudVisible });
          renderHud();
          sendResponse({ ok: true });
          return;
        }
        if (message.type === 'SET_SCREEN_FILTER') {
          const screens = Array.isArray(message.screens) ? message.screens : [];
          state.activeScreenFilters = new Set(screens.filter(Boolean));
          await decorateShowtimePills();
          sendResponse({ ok: true, state: getSerializableState() });
          return;
        }
        if (message.type === 'RESCAN_PAGE') {
          state.venueShowsCache.clear();
          state.venueFetchStatus.clear();
          state.venueFetchQueue.length = 0;
          state.rateLimitUntil = 0;
          state.rateLimitBackoffMs = 5000;
          await clearAllVenueCache();
          window.postMessage({ channel: CHANNEL, direction: 'from-extension', kind: 'RESCAN_STATE' }, window.location.origin);
          inferContextFromDom();
          await decorateShowtimePills();
          sendResponse({ ok: true });
          return;
        }
        sendResponse({ ok: false, error: 'Unknown message type' });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  });

  function isOnlyOurBadgeMutation(mutations) {
    for (const m of mutations) {
      for (const n of m.addedNodes) {
        if (
          !(n instanceof Element) ||
          (!n.classList.contains('bms-audi-badge') &&
            n.id !== 'bms-audi-finder-hud-root' &&
            n.id !== 'bms-audi-filter-root')
        ) {
          return false;
        }
      }
      for (const n of m.removedNodes) {
        if (
          !(n instanceof Element) ||
          (!n.classList.contains('bms-audi-badge') &&
            n.id !== 'bms-audi-finder-hud-root' &&
            n.id !== 'bms-audi-filter-root')
        ) {
          return false;
        }
      }
    }
    return true;
  }

  const observer = new MutationObserver((mutations) => {
    if (isOnlyOurBadgeMutation(mutations)) return;
    scheduleShowtimeBadgeInjection();
  });

  // Trigger viewport check when the user scrolls to new theatres
  let scrollTimer = null;
  window.addEventListener(
    'scroll',
    () => {
      if (scrollTimer) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        scheduleShowtimeBadgeInjection();
      }, 220);
    },
    { passive: true }
  );

  async function init() {
    try {
      const prefs = await chrome.storage.local.get(STORAGE_KEY_HUD);
      if (typeof prefs[STORAGE_KEY_HUD] === 'boolean') {
        state.hudVisible = prefs[STORAGE_KEY_HUD];
      }
    } catch {
      // Default visible
    }

    await Promise.all([loadAttrRules(), loadPersistedVenueCache()]);
    inferContextFromDom();
    queueHudRender();

    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }

    scheduleShowtimeBadgeInjection();
    window.postMessage({ channel: CHANNEL, direction: 'from-extension', kind: 'READY' }, window.location.origin);
  }

  init();
})();
