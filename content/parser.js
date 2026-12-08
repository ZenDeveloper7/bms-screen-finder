(function initBmsParser(root) {
  'use strict';

  const HIGH_CONFIDENCE_KEYS = new Set([
    'screenname',
    'audiname',
    'audi',
    'auditorium',
    'auditoriumname',
    'straudi',
    'screen_name',
    'audi_name',
    'screennumber',
    'screenno',
    'audinumber',
    'audino',
    'screendesc',
    'audidesc',
    'screenlabel',
    'audilabel'
  ]);

  const SECONDARY_KEYS = new Set([
    'screenattr',
    'screenformat',
    'screenattributes',
    'screentype',
    'dimension',
    'soundtype',
    'projection'
  ]);

  const VENUE_NAME_KEYS = new Set([
    'venuename',
    'cinemaname',
    'theatrename',
    'theatername',
    'venue_name',
    'cinema_name'
  ]);

  const VENUE_CODE_KEYS = new Set([
    'venuecode',
    'cinemacode',
    'venueid',
    'cinemaid',
    'vid',
    'venue_code'
  ]);

  const SESSION_KEYS = new Set([
    'sessionid',
    'ssid',
    'showid',
    'session_id',
    'show_session_id'
  ]);

  const CITY_TO_REGION = {
    hyderabad: 'HYD',
    hyd: 'HYD',
    mumbai: 'MUMBAI',
    'national-capital-region-ncr': 'NCR',
    ncr: 'NCR',
    delhi: 'NCR',
    bengaluru: 'BANG',
    bangalore: 'BANG',
    bang: 'BANG',
    chennai: 'CHEN',
    chen: 'CHEN',
    pune: 'PUNE',
    kolkata: 'KOLK',
    kolk: 'KOLK',
    ahmedabad: 'AHD',
    ahd: 'AHD',
    kochi: 'KOCH',
    koch: 'KOCH',
    chandigarh: 'CHD',
    chd: 'CHD',
    jaipur: 'JAIP',
    jaip: 'JAIP',
    lucknow: 'LUCK',
    luck: 'LUCK',
    indore: 'IND',
    bhopal: 'BHOP',
    coimbatore: 'COIM',
    visakhapatnam: 'VIZAG',
    vizag: 'VIZAG',
    vijayawada: 'VIJA',
    nagpur: 'NAGP',
    surat: 'SURAT',
    vadodara: 'VAD',
    thiruvananthapuram: 'TRIV',
    trivandrum: 'TRIV',
    bhubaneswar: 'BHUB',
    patna: 'PATN',
    guwahati: 'GUW',
    mysuru: 'MYS',
    mysore: 'MYS',
    mangaluru: 'MANG',
    mangalore: 'MANG',
    madurai: 'MADU',
    tirupati: 'TIRU',
    warangal: 'WARA',
    guntur: 'GUNT',
    nellore: 'NELL',
    kakinada: 'KAKI',
    rajahmundry: 'RAJA'
  };

  const AUDI_TEXT_REGEX = /\b(audi(?:torium)?|screen|scr|hall)\s*[-:#]?\s*([0-9]{1,2}[a-z]?|[a-z])\b/i;

  function fnv1aHex(str) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).toUpperCase().padStart(8, '0');
  }

  function normalizeAttrKey(attr) {
    return String(attr || '')
      .trim()
      .toUpperCase()
      .replace(/\s+/g, ' ');
  }

  function normalizeTimeKey(timeStr) {
    return String(timeStr || '')
      .trim()
      .toUpperCase()
      .replace(/\s+/g, ' ');
  }

  function normalizeTextTokens(str) {
    return String(str || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function normalizeAudiLabel(rawValue, keyName) {
    if (rawValue === null || rawValue === undefined) return '';
    const str = String(rawValue).trim();
    if (!str || str === '0' || str.toLowerCase() === 'null' || str.toLowerCase() === 'n/a') {
      return '';
    }
    if (str.length > 60) return '';

    if (keyName && keyName.toLowerCase() === 'screen_name' && /[_/]/.test(str) && !AUDI_TEXT_REGEX.test(str)) {
      return '';
    }

    const lowerKey = (keyName || '').toLowerCase();
    if (/^[0-9]{1,2}[a-z]?$/i.test(str)) {
      const prefix = lowerKey.includes('audi') ? 'Audi' : 'Screen';
      return `${prefix} ${str.replace(/^0+(?=\d)/, '')}`;
    }

    const match = str.match(AUDI_TEXT_REGEX);
    if (match && str.length <= 28) {
      const word = match[1].toLowerCase().startsWith('audi')
        ? 'Audi'
        : match[1].toLowerCase().startsWith('hall')
          ? 'Hall'
          : 'Screen';
      const num = match[2].replace(/^0+(?=\d)/, '').toUpperCase();
      return `${word} ${num}`;
    }

    return str;
  }

  function extractScreenCandidates(data, maxDepth = 12) {
    const candidates = [];
    const seen = new WeakSet();
    const dedup = new Set();

    function walk(node, path, depth) {
      if (!node || typeof node !== 'object' || depth > maxDepth) return;
      if (seen.has(node)) return;
      seen.add(node);

      if (Array.isArray(node)) {
        const limit = Math.min(node.length, 200);
        for (let i = 0; i < limit; i++) {
          walk(node[i], `${path}[${i}]`, depth + 1);
        }
        return;
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const lower = key.toLowerCase();
        const val = node[key];
        const nextPath = path ? `${path}.${key}` : key;

        if (lower === 'analytics') continue;

        if (typeof val === 'string' || typeof val === 'number') {
          if (HIGH_CONFIDENCE_KEYS.has(lower)) {
            const label = normalizeAudiLabel(val, key);
            if (label) {
              const dedupKey = `high:${label.toLowerCase()}`;
              if (!dedup.has(dedupKey)) {
                dedup.add(dedupKey);
                candidates.push({
                  label,
                  rawValue: String(val),
                  field: nextPath,
                  confidence: 'high'
                });
              }
            }
          } else if (SECONDARY_KEYS.has(lower) && typeof val === 'string' && val.trim()) {
            const cleaned = val.trim();
            const match = cleaned.match(AUDI_TEXT_REGEX);
            if (match) {
              const label = normalizeAudiLabel(match[0], key);
              const dedupKey = `medium:${label.toLowerCase()}`;
              if (label && !dedup.has(dedupKey)) {
                dedup.add(dedupKey);
                candidates.push({
                  label,
                  rawValue: cleaned,
                  field: nextPath,
                  confidence: 'medium'
                });
              }
            }
          }
        } else if (val && typeof val === 'object') {
          walk(val, nextPath, depth + 1);
        }
      }
    }

    walk(data, '', 0);
    candidates.sort((a, b) => (a.confidence === b.confidence ? 0 : a.confidence === 'high' ? -1 : 1));
    return candidates;
  }

  /**
   * Parses BookMyShow's `/api/v3/mobile/showtimes/byvenue` JSON response.
   * Path: ShowDetails[0].Event[].ChildEvents[].ShowTimes[]
   * Each ShowTime contains official `ScreenName`, `SessionId`, `ShowTime`, `ShowTimeCode`, `Attributes`.
   */
  function parseByVenueResponse(json, fallbackVenueCode = '') {
    const shows = [];
    const details = Array.isArray(json?.ShowDetails) ? json.ShowDetails : [];
    if (details.length === 0) return shows;

    for (const detail of details) {
      const venueCode = String(
        detail?.Venues?.VenueCode || fallbackVenueCode || ''
      ).toUpperCase();
      const venueName = String(detail?.Venues?.VenueName || '');
      const events = Array.isArray(detail?.Event) ? detail.Event : [];

      for (const ev of events) {
        const eventTitle = String(ev?.EventTitle || '');
        const eventGroup = String(ev?.EventGroup || '');
        const childEvents = Array.isArray(ev?.ChildEvents) ? ev.ChildEvents : [];

        for (const child of childEvents) {
          const eventCode = String(child?.EventCode || '');
          const eventName = String(child?.EventName || eventTitle);
          const eventLanguage = String(child?.EventLanguage || '');
          const eventDimension = String(child?.EventDimension || '');
          const formatLabel = normalizeAttrKey(`${eventLanguage} ${eventDimension}`);
          const showTimes = Array.isArray(child?.ShowTimes) ? child.ShowTimes : [];

          for (const st of showTimes) {
            const screenName = normalizeAudiLabel(st?.ScreenName, 'ScreenName');
            const showTime = normalizeTimeKey(st?.ShowTime || '');
            const showTimeCode = String(st?.ShowTimeCode || '');
            const sessionId = String(st?.SessionId || '');
            const screenAttr = normalizeAttrKey(st?.Attributes || '');

            shows.push({
              venueCode,
              venueName,
              eventTitle,
              eventGroup,
              eventCode,
              eventName,
              eventLanguage: normalizeAttrKey(eventLanguage),
              eventDimension: normalizeAttrKey(eventDimension),
              formatLabel,
              sessionId,
              showTime,
              showTimeCode,
              screenAttr,
              screenName,
              rawScreenName: String(st?.ScreenName || '').trim(),
              availStatus: String(st?.AvailStatus ?? '')
            });
          }
        }
      }
    }

    return shows;
  }

  /**
   * Matches an ordered list of DOM showtime pills within a venue card (or format section)
   * against the official `byvenue` showtime records, cleanly handling duplicate showtimes
   * (e.g., two 08:00 AM Infinity Vision 3D shows in different screens).
   */
  function matchShowsToPills(venueShows, options) {
    const {
      movieTitle = '',
      movieSlug = '',
      eventCodes = [],
      pills = []
    } = options || {};

    if (!Array.isArray(venueShows) || venueShows.length === 0 || pills.length === 0) {
      return [];
    }

    const codeSet = new Set((eventCodes || []).filter(Boolean).map((c) => String(c).toUpperCase()));
    const normTitle = normalizeTextTokens(movieTitle);
    const normSlug = normalizeTextTokens(movieSlug);

    // Filter to current movie (when on a movie page)
    let movieShows = venueShows;
    if (codeSet.size > 0 || normTitle || normSlug) {
      const filtered = venueShows.filter((s) => {
        if (codeSet.size > 0 && codeSet.has(s.eventCode.toUpperCase())) return true;
        const sTitle = normalizeTextTokens(s.eventTitle);
        const sName = normalizeTextTokens(s.eventName);
        if (normSlug && (sTitle === normSlug || sName.includes(normSlug) || normSlug.includes(sTitle))) {
          return true;
        }
        if (normTitle && (sTitle && (normTitle.includes(sTitle) || sTitle.includes(normTitle)))) {
          return true;
        }
        return false;
      });
      if (filtered.length > 0) {
        movieShows = filtered;
      }
    }

    const usedIndices = new Set();
    const matched = [];

    for (const pill of pills) {
      const pTime = normalizeTimeKey(pill.showTime);
      const pAttr = normalizeAttrKey(pill.screenAttr);
      const pFormat = normalizeAttrKey(pill.formatHeader || '');
      const pSessionId = String(pill.sessionId || '');

      let foundIdx = -1;

      // Priority 1: Exact sessionId match
      if (pSessionId) {
        foundIdx = movieShows.findIndex(
          (s, idx) => !usedIndices.has(idx) && s.sessionId === pSessionId
        );
      }

      // Priority 2: Exact formatHeader + showTime + screenAttr
      if (foundIdx === -1 && pFormat) {
        foundIdx = movieShows.findIndex(
          (s, idx) =>
            !usedIndices.has(idx) &&
            s.showTime === pTime &&
            s.screenAttr === pAttr &&
            formatMatches(s.formatLabel, pFormat)
        );
      }

      // Priority 3: Exact showTime + screenAttr
      if (foundIdx === -1) {
        foundIdx = movieShows.findIndex(
          (s, idx) =>
            !usedIndices.has(idx) &&
            s.showTime === pTime &&
            s.screenAttr === pAttr
        );
      }

      // Priority 4: Exact showTime + formatHeader (when pill omits screenAttr or truncates)
      if (foundIdx === -1 && pFormat) {
        foundIdx = movieShows.findIndex(
          (s, idx) =>
            !usedIndices.has(idx) &&
            s.showTime === pTime &&
            formatMatches(s.formatLabel, pFormat)
        );
      }

      // Priority 5: Exact showTime only (fallback)
      if (foundIdx === -1) {
        foundIdx = movieShows.findIndex(
          (s, idx) => !usedIndices.has(idx) && s.showTime === pTime
        );
      }

      if (foundIdx !== -1) {
        usedIndices.add(foundIdx);
        matched.push(movieShows[foundIdx]);
      } else {
        matched.push(null);
      }
    }

    return matched;
  }

  function formatMatches(apiFormatLabel, domFormatHeader) {
    if (!apiFormatLabel || !domFormatHeader) return false;
    const a = normalizeTextTokens(apiFormatLabel);
    const b = normalizeTextTokens(domFormatHeader);
    if (!a || !b) return false;
    return a === b || a.includes(b) || b.includes(a);
  }

  function extractShowtimes(data, maxDepth = 12) {
    // Fast path for /api/v3/mobile/showtimes/byvenue
    if (data && Array.isArray(data.ShowDetails)) {
      return parseByVenueResponse(data);
    }

    const results = [];
    const seen = new WeakSet();
    const dedup = new Set();

    function walk(node, inheritedVenue, depth) {
      if (!node || typeof node !== 'object' || depth > maxDepth || seen.has(node)) return;
      seen.add(node);

      if (Array.isArray(node)) {
        for (let i = 0; i < Math.min(node.length, 400); i++) {
          walk(node[i], inheritedVenue, depth + 1);
        }
        return;
      }

      const venue = {
        venueName:
          node.VenueName ||
          node.venueName ||
          node.cinemaName ||
          node.additionalData?.venueName ||
          node.venue?.venueName ||
          inheritedVenue.venueName ||
          '',
        venueCode:
          node.VenueCode ||
          node.venueCode ||
          node.cinemaId ||
          node.cinemaCode ||
          node.additionalData?.venueCode ||
          node.venue?.venueCode ||
          inheritedVenue.venueCode ||
          ''
      };

      const sessionId =
        node.SessionId ||
        node.sessionId ||
        node.additionalData?.sessionId ||
        node.AdditionalData?.SessionId ||
        node.cta?.analytics?.show_session_id ||
        '';

      const showTime =
        node.ShowTime ||
        node.showTime ||
        node.additionalData?.showTime ||
        node.time ||
        node.ShowTimeDisplay ||
        (typeof node.title === 'string' && /\b\d{1,2}:\d{2}\s*(AM|PM)\b/i.test(node.title) ? node.title : '');

      const screenAttr =
        node.ScreenAttr ||
        node.screenAttr ||
        node.attributes ||
        node.Attributes ||
        node.additionalData?.attributes ||
        node.Dimension ||
        node.dimension ||
        node.Format ||
        node.format ||
        '';

      const rawScreen =
        node.ScreenName ||
        node.screenName ||
        node.AudiName ||
        node.audiName ||
        node.Audi ||
        node.audi ||
        node.additionalData?.screenName ||
        node.additionalData?.audiName ||
        node.additionalData?.audi ||
        '';

      if (sessionId && showTime) {
        const normalizedScreen = normalizeAudiLabel(rawScreen, 'screenName');
        const key = `${venue.venueCode}|${sessionId}|${showTime}`;
        if (!dedup.has(key)) {
          dedup.add(key);
          results.push({
            venueCode: String(venue.venueCode).toUpperCase(),
            venueName: String(venue.venueName),
            sessionId: String(sessionId),
            showTime: normalizeTimeKey(showTime),
            screenName: normalizedScreen,
            screenAttr: normalizeAttrKey(screenAttr),
            availStatus: String(node.availStatus ?? node.AvailStatus ?? node.additionalData?.availStatus ?? '')
          });
        }
      }

      for (const k of Object.keys(node)) {
        if (k === 'analytics') continue;
        const val = node[k];
        if (val && typeof val === 'object') {
          walk(val, venue, depth + 1);
        }
      }
    }

    walk(data, { venueName: '', venueCode: '' }, 0);
    return results;
  }

  function extractSeatLayout(data, maxDepth = 10) {
    const seen = new WeakSet();
    let bestLayout = null;

    function parseObjAreas(areas) {
      if (!Array.isArray(areas) || areas.length === 0) return null;

      let totalSeats = 0;
      let availableSeats = 0;
      let bookedSeats = 0;
      let rowCount = 0;
      let maxCols = 0;
      const rowLabels = [];
      const rowSignatures = [];
      const areaSummaries = [];

      for (const area of areas) {
        if (!area || typeof area !== 'object') continue;
        const rows = area.objRow || area.rows || area.Row || [];
        if (!Array.isArray(rows) || rows.length === 0) continue;

        const areaName = String(area.AreaDesc || area.areaDesc || area.name || area.AreaCode || 'Standard').trim();
        const areaCode = String(area.AreaCode || area.areaCode || '').trim();
        const areaPrice = area.AreaPrice ?? area.price ?? null;
        let areaSeats = 0;

        for (const row of rows) {
          if (!row || typeof row !== 'object') continue;
          const seats = row.objSeat || row.seats || row.Seat || [];
          if (!Array.isArray(seats) || seats.length === 0) continue;

          rowCount++;
          const rowId = String(row.PhyRowId || row.rowName || row.RowName || row.GridRowId || rowCount).trim();
          rowLabels.push(rowId);

          let rowMaxCol = seats.length;
          for (const seat of seats) {
            if (!seat || typeof seat !== 'object') continue;
            totalSeats++;
            areaSeats++;
            const gridCol = Number(seat.GridSeatNum || seat.gridSeatNum || 0);
            if (gridCol > rowMaxCol) rowMaxCol = gridCol;

            const status = String(seat.SeatStatus ?? seat.seatStatus ?? seat.status ?? '');
            if (status === '0' || status.toLowerCase() === 'available') {
              availableSeats++;
            } else if (status !== '') {
              bookedSeats++;
            }
          }

          if (rowMaxCol > maxCols) maxCols = rowMaxCol;
          rowSignatures.push(`${rowId}:${seats.length}:${rowMaxCol}`);
        }

        if (areaSeats > 0) {
          areaSummaries.push({
            name: areaName,
            code: areaCode,
            price: areaPrice,
            seatCount: areaSeats,
            rowCount: rows.length
          });
        }
      }

      if (totalSeats === 0) return null;

      const sigString = [
        `R${rowCount}`,
        `C${maxCols}`,
        `S${totalSeats}`,
        areaSummaries.map((a) => `${a.name.toLowerCase()}=${a.seatCount}`).join(','),
        rowSignatures.join('|')
      ].join('::');

      const hash = fnv1aHex(sigString);
      const occupancyPct = totalSeats > 0 ? Math.round((bookedSeats / totalSeats) * 100) : 0;

      return {
        totalSeats,
        availableSeats,
        bookedSeats,
        occupancyPct,
        rowCount,
        maxCols,
        firstRow: rowLabels[0] || '',
        lastRow: rowLabels[rowLabels.length - 1] || '',
        areas: areaSummaries,
        fingerprint: `FP-${hash}`,
        signaturePreview: `${rowCount} rows · ${totalSeats} seats`
      };
    }

    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > maxDepth || seen.has(node)) return;
      seen.add(node);

      if (Array.isArray(node)) {
        for (let i = 0; i < Math.min(node.length, 50); i++) {
          walk(node[i], depth + 1);
        }
        return;
      }

      const directAreas =
        node?.colAreas?.objArea ||
        node?.seatLayout?.colAreas?.objArea ||
        node?.objArea ||
        (Array.isArray(node?.areas) ? node.areas : null);

      if (Array.isArray(directAreas)) {
        const parsed = parseObjAreas(directAreas);
        if (parsed && (!bestLayout || parsed.totalSeats > bestLayout.totalSeats)) {
          bestLayout = parsed;
        }
      }

      for (const key of Object.keys(node)) {
        const val = node[key];
        if (val && typeof val === 'object') {
          walk(val, depth + 1);
        }
      }
    }

    walk(data, 0);
    return bestLayout;
  }

  function extractContextMetadata(data, pageUrl = '', maxDepth = 8) {
    const meta = {
      venueName: '',
      venueCode: '',
      sessionId: '',
      movieTitle: '',
      showTime: '',
      dateCode: '',
      regionCode: ''
    };
    const seen = new WeakSet();

    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > maxDepth || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) {
        for (let i = 0; i < Math.min(node.length, 40); i++) {
          walk(node[i], depth + 1);
        }
        return;
      }

      for (const key of Object.keys(node)) {
        if (key === 'analytics') continue;
        const lower = key.toLowerCase();
        const val = node[key];
        if (typeof val === 'string' || typeof val === 'number') {
          const str = String(val).trim();
          if (!str) continue;
          if (!meta.venueName && VENUE_NAME_KEYS.has(lower)) meta.venueName = str;
          if (!meta.venueCode && VENUE_CODE_KEYS.has(lower)) meta.venueCode = str.toUpperCase();
          if (!meta.sessionId && SESSION_KEYS.has(lower)) meta.sessionId = str;
          if (!meta.movieTitle && (lower === 'eventtitle' || lower === 'moviename' || lower === 'eventname')) {
            meta.movieTitle = str;
          }
          if (!meta.showTime && (lower === 'showtime' || lower === 'showtimedisplay')) {
            meta.showTime = str;
          }
        } else if (val && typeof val === 'object') {
          walk(val, depth + 1);
        }
      }
    }

    if (data && typeof data === 'object') {
      walk(data, 0);
    }

    if (pageUrl) {
      const seatLayoutMatch = pageUrl.match(/\/seat-layout\/[^/]+\/([A-Z0-9_-]{2,12})\/([0-9A-Za-z_-]+)(?:\/(\d{8}))?/i);
      if (seatLayoutMatch) {
        if (!meta.venueCode) meta.venueCode = seatLayoutMatch[1].toUpperCase();
        if (!meta.sessionId) meta.sessionId = seatLayoutMatch[2];
        if (!meta.dateCode && seatLayoutMatch[3]) meta.dateCode = seatLayoutMatch[3];
      }
      const dateMatch = pageUrl.match(/\/(\d{8})(?:\/|\?|$)/);
      if (dateMatch && !meta.dateCode) meta.dateCode = dateMatch[1];

      const regionMatch = pageUrl.match(/[?&]regionCode=([^&]+)/i);
      if (regionMatch && !meta.regionCode) {
        meta.regionCode = decodeURIComponent(regionMatch[1]).toUpperCase();
      } else if (!meta.regionCode) {
        meta.regionCode = getRegionCodeFromUrl(pageUrl);
      }
    }

    return meta;
  }

  function getRegionCodeFromUrl(url) {
    if (!url || typeof url !== 'string') return '';
    const q = url.match(/[?&]regionCode=([^&]+)/i);
    if (q) return decodeURIComponent(q[1]).toUpperCase();

    const m = url.match(/\/(?:movies|cinemas)\/([^/]+)\//i);
    if (!m) return '';
    const slug = m[1].toLowerCase();
    if (CITY_TO_REGION[slug]) return CITY_TO_REGION[slug];
    if (/^[a-z]{2,6}$/.test(slug)) return slug.toUpperCase();
    return '';
  }

  function extractMovieSlugFromUrl(url) {
    if (!url || typeof url !== 'string') return '';
    const m = url.match(/\/movies\/[^/]+\/([^/]+)\/buytickets\//i);
    return m ? m[1].replace(/-/g, ' ') : '';
  }

  function extractDateCodeFromHref(href) {
    if (!href || typeof href !== 'string') return '';
    const m = href.match(/\/(\d{8})(?:\/|\?|$)/);
    return m ? m[1] : '';
  }

  function parsePillAriaLabel(ariaLabel) {
    const raw = String(ariaLabel || '').trim();
    const timeMatch = raw.match(/\b(\d{1,2}:\d{2}\s*(?:AM|PM))\b/i);
    if (!timeMatch) return null;

    const showTime = normalizeTimeKey(timeMatch[1]);
    const remainder = raw
      .replace(timeMatch[0], '')
      .replace(/^[\s,|-]+/, '')
      .trim();

    return {
      showTime,
      screenAttr: normalizeAttrKey(remainder)
    };
  }

  function extractVenueCodeFromHref(href) {
    if (!href || typeof href !== 'string') return '';
    const m = href.match(/\/buytickets\/([A-Z0-9_-]{2,12})(?:\/|$|\?)/i);
    return m ? m[1].toUpperCase() : '';
  }

  function makeVenueKey(venueCode, venueName) {
    const code = (venueCode || '').trim().toUpperCase();
    if (code) return `CODE:${code}`;
    const name = (venueName || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    return name ? `NAME:${name}` : 'UNKNOWN_VENUE';
  }

  function makeAttrRuleKey(venueCode, screenAttr) {
    const code = String(venueCode || '').trim().toUpperCase();
    const attr = normalizeAttrKey(screenAttr);
    if (!code || !attr) return '';
    return `ATTR::${code}::${attr}`;
  }

  function makeSessionRuleKey(venueCode, sessionId) {
    const code = String(venueCode || '').trim().toUpperCase();
    const sid = String(sessionId || '').trim();
    if (!code || !sid) return '';
    return `SESSION::${code}::${sid}`;
  }

  /**
   * Parses District.in `/gw/consumer/movies/v1/cinema/sessions` response.
   * Path: pageData.sessions[] -> { audi, sid, cid, showTimeText, scrnFmt, premiumLabel, avail, total }
   */
  function parseDistrictCinemaSessions(json, fallbackCinemaId = '') {
    const sessions = Array.isArray(json?.pageData?.sessions) ? json.pageData.sessions : [];
    const results = [];

    for (const s of sessions) {
      if (!s || typeof s !== 'object') continue;
      const screenName = normalizeAudiLabel(s.audi, 'audi');
      results.push({
        cinemaId: String(s.cid || fallbackCinemaId || ''),
        sid: String(s.sid || ''),
        showTime: normalizeTimeKey(s.showTimeText || ''),
        scrnFmt: normalizeAttrKey(s.scrnFmt || ''),
        premiumLabel: normalizeAttrKey(s.premiumLabel || ''),
        screenName,
        rawAudi: String(s.audi || '').trim(),
        avail: Number(s.avail ?? 0),
        total: Number(s.total ?? 0),
        showDate: String(s.showDate || '')
      });
    }

    return results;
  }

  /**
   * Extracts District cinemaId from a cinema URL like:
   *   "/movies/pvr-superplex-inorbit-luxe-pxl-4dx-cyberabad-CD1022263"
   */
  function extractDistrictCinemaId(href) {
    if (!href || typeof href !== 'string') return '';
    const m = href.match(/-CD(\d+)(?:\/|\?|$)/i);
    return m ? m[1] : '';
  }

  /**
   * Extracts { cinemaId, sid } from District's encsessionid query param:
   *   "encsessionid=1022263-35473-OBESMD-Mm5dpqTqJz"
   *   "encsessionid=1022263-35473__1797494100__..."
   */
  function parseDistrictEncSessionId(hrefOrParam) {
    if (!hrefOrParam || typeof hrefOrParam !== 'string') return { cinemaId: '', sid: '' };
    let val = hrefOrParam;
    const q = hrefOrParam.match(/[?&]encsessionid=([^&]+)/i);
    if (q) val = decodeURIComponent(q[1]);

    const m = val.match(/^(\d+)-(\d+)(?:-|__|$)/);
    if (!m) return { cinemaId: '', sid: '' };
    return { cinemaId: m[1], sid: m[2] };
  }

  function formatBadgeShort(label) {
    if (!label) return '';
    const m = label.match(/(audi|screen|scr|hall)\s*[-:#]?\s*([0-9]{1,2}[a-z]?)/i);
    if (m) {
      const prefix = m[1].toLowerCase().startsWith('audi') ? 'AUDI' : 'SCR';
      return `${prefix} ${m[2].toUpperCase()}`;
    }
    return label.trim().slice(0, 10).toUpperCase();
  }

  const api = {
    fnv1aHex,
    normalizeAttrKey,
    normalizeTimeKey,
    normalizeAudiLabel,
    extractScreenCandidates,
    parseByVenueResponse,
    matchShowsToPills,
    extractSeatLayout,
    extractShowtimes,
    extractContextMetadata,
    getRegionCodeFromUrl,
    extractMovieSlugFromUrl,
    extractDateCodeFromHref,
    parsePillAriaLabel,
    extractVenueCodeFromHref,
    makeVenueKey,
    makeAttrRuleKey,
    makeSessionRuleKey,
    parseDistrictCinemaSessions,
    extractDistrictCinemaId,
    parseDistrictEncSessionId,
    formatBadgeShort
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.BmsAudiParser = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
