(() => {
  'use strict';

  const CHANNEL = 'BMS_AUDI_FINDER_V1';
  const MAX_BUFFER = 40;
  const MAX_TEXT_BYTES = 4 * 1024 * 1024; // 4 MB safety cap

  let contentReady = false;
  const pendingQueue = [];

  function shouldInspectUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
      const parsed = new URL(rawUrl, window.location.origin);
      if (!parsed.hostname.endsWith('bookmyshow.com')) return false;
      const p = parsed.pathname.toLowerCase();
      // Skip obvious static assets and telemetry
      if (/\.(png|jpe?g|webp|gif|svg|woff2?|ttf|css|js|ico|mp4|webm)$/.test(p)) {
        return false;
      }
      if (p.includes('analytics') || p.includes('beacon') || p.includes('telemetry')) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function emit(kind, payload) {
    const msg = {
      channel: CHANNEL,
      direction: 'from-page',
      kind,
      payload,
      pageUrl: window.location.href,
      timestamp: Date.now()
    };

    if (!contentReady) {
      pendingQueue.push(msg);
      if (pendingQueue.length > MAX_BUFFER) {
        pendingQueue.shift();
      }
      return;
    }

    try {
      window.postMessage(msg, window.location.origin);
    } catch {
      // Ignore cross-origin postMessage errors
    }
  }

  // Listen for handshake from isolated content script
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL || data.direction !== 'from-extension') return;

    if (data.kind === 'READY') {
      contentReady = true;
      while (pendingQueue.length > 0) {
        const queued = pendingQueue.shift();
        try {
          window.postMessage(queued, window.location.origin);
        } catch {
          // Ignore
        }
      }
      scanPageState();
    } else if (data.kind === 'RESCAN_STATE') {
      scanPageState();
    }
  });

  // 1. Hook window.fetch
  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = async function bmsAudiFinderFetch(...args) {
      const response = await originalFetch.apply(this, args);
      try {
        const reqUrl = typeof args[0] === 'string'
          ? args[0]
          : (args[0] && typeof args[0].url === 'string' ? args[0].url : '');

        if (shouldInspectUrl(reqUrl)) {
          const contentType = response.headers?.get('content-type') || '';
          if (contentType.includes('json') || contentType.includes('text/plain')) {
            const clone = response.clone();
            inspectFetchClone(clone, reqUrl);
          }
        }
      } catch {
        // Never disrupt page fetch
      }
      return response;
    };
  }

  async function inspectFetchClone(clone, reqUrl) {
    try {
      const text = await clone.text();
      if (!text || text.length > MAX_TEXT_BYTES) return;
      const trimmed = text.trim();
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return;
      const json = JSON.parse(trimmed);
      emit('API_RESPONSE', { url: reqUrl, source: 'fetch', data: json });
    } catch {
      // Not valid JSON or body unavailable
    }
  }

  // 2. Hook XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function bmsAudiFinderOpen(method, url, ...rest) {
    this.__bmsAudiUrl = typeof url === 'string' ? url : '';
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function bmsAudiFinderSend(...args) {
    this.addEventListener('load', function onXhrLoad() {
      try {
        const url = this.responseURL || this.__bmsAudiUrl || '';
        if (!shouldInspectUrl(url)) return;
        if (this.responseType && this.responseType !== '' && this.responseType !== 'text' && this.responseType !== 'json') {
          return;
        }
        let json = null;
        if (this.responseType === 'json' && this.response && typeof this.response === 'object') {
          json = this.response;
        } else if (typeof this.responseText === 'string' && this.responseText.length <= MAX_TEXT_BYTES) {
          const trimmed = this.responseText.trim();
          if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            json = JSON.parse(trimmed);
          }
        }
        if (json) {
          emit('API_RESPONSE', { url, source: 'xhr', data: json });
        }
      } catch {
        // Ignore parse failures
      }
    });
    return origSend.apply(this, args);
  };

  // 3. Scan SSR / hydrated state globals
  function scanPageState() {
    try {
      if (window.__INITIAL_STATE__ && typeof window.__INITIAL_STATE__ === 'object') {
        emit('PAGE_STATE', { source: '__INITIAL_STATE__', data: safeClone(window.__INITIAL_STATE__) });
      }
    } catch {
      // Ignore
    }

    try {
      const nextEl = document.getElementById('__NEXT_DATA__');
      if (nextEl && nextEl.textContent) {
        const parsed = JSON.parse(nextEl.textContent);
        emit('PAGE_STATE', { source: '__NEXT_DATA__', data: parsed });
      }
    } catch {
      // Ignore
    }
  }

  function safeClone(obj) {
    try {
      return JSON.parse(JSON.stringify(obj));
    } catch {
      return null;
    }
  }

  // 4. Detect SPA navigation
  const origPushState = history.pushState;
  const origReplaceState = history.replaceState;

  history.pushState = function bmsPushState(...args) {
    const res = origPushState.apply(this, args);
    emit('ROUTE_CHANGE', { url: window.location.href });
    return res;
  };

  history.replaceState = function bmsReplaceState(...args) {
    const res = origReplaceState.apply(this, args);
    emit('ROUTE_CHANGE', { url: window.location.href });
    return res;
  };

  window.addEventListener('popstate', () => {
    emit('ROUTE_CHANGE', { url: window.location.href });
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scanPageState, { once: true });
  } else {
    scanPageState();
  }
})();
