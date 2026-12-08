'use strict';

const STORAGE_KEY_SCREENS = 'savedScreens';
const STORAGE_KEY_ATTR_RULES = 'venueAttrRules';
const STORAGE_KEY_HUD = 'hudVisible';

let activeTabId = null;
let currentTabState = null;
let allSavedScreens = {};
let allAttrRules = {};

document.addEventListener('DOMContentLoaded', async () => {
  setupTabs();
  setupControls();
  await loadHudToggle();
  await refreshAll();
});

function setupTabs() {
  const tabs = document.querySelectorAll('.tab');
  const panels = {
    current: document.getElementById('panel-current'),
    saved: document.getElementById('panel-saved'),
    inspector: document.getElementById('panel-inspector')
  };

  for (const tabBtn of tabs) {
    tabBtn.addEventListener('click', () => {
      const target = tabBtn.dataset.tab;
      for (const b of tabs) {
        const isActive = b.dataset.tab === target;
        b.classList.toggle('active', isActive);
        b.setAttribute('aria-selected', String(isActive));
      }
      for (const [key, panel] of Object.entries(panels)) {
        panel.classList.toggle('active', key === target);
      }
    });
  }
}

function setupControls() {
  const hudToggle = document.getElementById('hud-toggle');
  hudToggle.addEventListener('change', async () => {
    const visible = hudToggle.checked;
    await chrome.storage.local.set({ [STORAGE_KEY_HUD]: visible });
    if (activeTabId !== null) {
      try {
        await chrome.tabs.sendMessage(activeTabId, { type: 'SET_HUD_VISIBLE', visible });
      } catch {
        // Tab may not be a BMS page
      }
    }
  });

  document.getElementById('saved-search').addEventListener('input', () => {
    renderSavedScreens();
  });

  document.getElementById('export-btn').addEventListener('click', () => {
    exportSavedData();
  });

  const importBtn = document.getElementById('import-btn');
  const importFile = document.getElementById('import-file');
  importBtn.addEventListener('click', () => {
    importFile.click();
  });

  importFile.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await importSavedData(file);
    importFile.value = '';
  });

  document.getElementById('rescan-btn').addEventListener('click', async () => {
    if (activeTabId === null) return;
    try {
      await chrome.tabs.sendMessage(activeTabId, { type: 'RESCAN_PAGE' });
      await new Promise((r) => setTimeout(r, 250));
      await refreshActiveTabState();
      renderCurrentPage();
      renderInspector();
    } catch {
      // Ignore if not a BMS tab
    }
  });
}

async function loadHudToggle() {
  try {
    const data = await chrome.storage.local.get(STORAGE_KEY_HUD);
    const visible = typeof data[STORAGE_KEY_HUD] === 'boolean' ? data[STORAGE_KEY_HUD] : false;
    document.getElementById('hud-toggle').checked = visible;
  } catch {
    // Default checked
  }
}

async function refreshAll() {
  await Promise.all([refreshSavedData(), refreshActiveTabState()]);
  renderCurrentPage();
  renderSavedScreens();
  renderInspector();
}

async function refreshSavedData() {
  try {
    const res = await chrome.storage.local.get([STORAGE_KEY_SCREENS, STORAGE_KEY_ATTR_RULES]);
    allSavedScreens = res[STORAGE_KEY_SCREENS] || {};
    allAttrRules = res[STORAGE_KEY_ATTR_RULES] || {};
  } catch {
    allSavedScreens = {};
    allAttrRules = {};
  }
  const total = Object.keys(allSavedScreens).length + Object.keys(allAttrRules).length;
  document.getElementById('saved-count').textContent = String(total);
}

async function refreshActiveTabState() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id === undefined) {
      currentTabState = null;
      return;
    }
    activeTabId = tab.id;

    try {
      const response = await chrome.tabs.sendMessage(activeTabId, { type: 'GET_TAB_STATE' });
      if (response?.ok) {
        currentTabState = response.state;
        return;
      }
    } catch {
      const cached = await chrome.runtime.sendMessage({ type: 'GET_CACHED_TAB_STATE', tabId: activeTabId });
      currentTabState = cached?.state || null;
    }
  } catch {
    currentTabState = null;
  }
}

function renderCurrentPage() {
  const container = document.getElementById('current-content');
  container.textContent = '';

  if (!currentTabState) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Open any BookMyShow showtimes or seat layout page to see screen/audi badges directly on the show timings.';
    container.appendChild(empty);
    return;
  }

  // Showtimes listing summary card
  if (currentTabState.visiblePillCount > 0 && !currentTabState.layout) {
    const card = document.createElement('div');
    card.className = 'card';

    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = 'Show Timings Page';
    card.appendChild(title);

    const val = document.createElement('div');
    val.className = 'audi-big';
    val.textContent = `${currentTabState.badgedPillCount} / ${currentTabState.visiblePillCount} shows badged`;
    card.appendChild(val);

    const desc = document.createElement('p');
    desc.className = 'small';
    desc.style.marginTop = '6px';
    desc.textContent = 'Hover any showtime pill on the page and click "+ Screen" to map a venue screen attribute (e.g. HDR BY BARCO → Screen 4) once — all matching pills update automatically.';
    card.appendChild(desc);

    container.appendChild(card);

    const screens = Array.isArray(currentTabState.availableScreens) ? currentTabState.availableScreens : [];
    if (screens.length > 0) {
      const filterCard = document.createElement('div');
      filterCard.className = 'card';

      const fHead = document.createElement('div');
      fHead.className = 'row-between';

      const fTitle = document.createElement('div');
      fTitle.className = 'card-title';
      fTitle.style.marginBottom = '0';
      fTitle.textContent = 'Filter by Screen';
      fHead.appendChild(fTitle);

      const activeSet = new Set(currentTabState.activeScreenFilters || []);
      if (activeSet.size > 0) {
        const matchMeta = document.createElement('span');
        matchMeta.className = 'small';
        matchMeta.textContent = `${currentTabState.filteredMatchCount ?? 0} / ${currentTabState.visiblePillCount} shows`;
        fHead.appendChild(matchMeta);
      }
      filterCard.appendChild(fHead);

      const chips = document.createElement('div');
      chips.className = 'chips';
      chips.style.marginTop = '8px';
      chips.style.gap = '6px';

      const allChip = document.createElement('button');
      allChip.type = 'button';
      allChip.className = activeSet.size === 0 ? 'filter-chip active' : 'filter-chip';
      allChip.textContent = 'All';
      allChip.addEventListener('click', () => applyPopupScreenFilter([]));
      chips.appendChild(allChip);

      for (const { label, count } of screens) {
        const btn = document.createElement('button');
        btn.type = 'button';
        const isSel = activeSet.has(label);
        btn.className = isSel ? 'filter-chip active' : 'filter-chip';

        const lblSpan = document.createElement('span');
        lblSpan.textContent = label;
        btn.appendChild(lblSpan);

        const cntSpan = document.createElement('span');
        cntSpan.className = 'filter-cnt';
        cntSpan.textContent = String(count);
        btn.appendChild(cntSpan);

        btn.addEventListener('click', () => {
          const next = new Set(activeSet);
          if (next.has(label)) next.delete(label);
          else next.add(label);
          applyPopupScreenFilter(Array.from(next));
        });
        chips.appendChild(btn);
      }

      filterCard.appendChild(chips);
      container.appendChild(filterCard);
    }
    return;
  }

  // Single show / seat layout view
  const hero = document.createElement('div');
  hero.className = 'card';

  const topRow = document.createElement('div');
  topRow.className = 'row-between';

  const title = document.createElement('div');
  title.className = 'card-title';
  title.textContent = 'Detected Screen / Audi';
  topRow.appendChild(title);

  if (currentTabState.detectedSource) {
    const badge = document.createElement('span');
    badge.className = `badge ${currentTabState.detectedSource}`;
    badge.textContent = currentTabState.detectedSource;
    topRow.appendChild(badge);
  }
  hero.appendChild(topRow);

  const val = document.createElement('div');
  val.className = currentTabState.detectedAudi ? 'audi-big' : 'audi-big muted-val';
  val.textContent = currentTabState.detectedAudi || 'BMS hides screen/audi on this endpoint';
  hero.appendChild(val);

  if (currentTabState.venueName || currentTabState.venueCode) {
    const venue = document.createElement('p');
    venue.className = 'small';
    venue.style.marginTop = '4px';
    venue.textContent = currentTabState.venueName
      ? `${currentTabState.venueName}${currentTabState.venueCode ? ` (${currentTabState.venueCode})` : ''}`
      : `Venue Code: ${currentTabState.venueCode}`;
    hero.appendChild(venue);
  }

  if (currentTabState.detectedNotes) {
    const notes = document.createElement('p');
    notes.className = 'small';
    notes.style.marginTop = '4px';
    notes.style.color = '#E2E8F0';
    notes.textContent = `Note: ${currentTabState.detectedNotes}`;
    hero.appendChild(notes);
  }

  container.appendChild(hero);
}

async function applyPopupScreenFilter(screens) {
  if (activeTabId === null) return;
  try {
    const resp = await chrome.tabs.sendMessage(activeTabId, {
      type: 'SET_SCREEN_FILTER',
      screens
    });
    if (resp?.ok && resp.state) {
      currentTabState = resp.state;
      renderCurrentPage();
    }
  } catch {
    // Ignore if tab is unavailable
  }
}

function renderSavedScreens() {
  const listEl = document.getElementById('saved-list');
  const query = document.getElementById('saved-search').value.trim().toLowerCase();
  listEl.textContent = '';

  const combined = [];

  for (const [key, item] of Object.entries(allAttrRules)) {
    combined.push({ kind: 'rule', key, item });
  }
  for (const [key, item] of Object.entries(allSavedScreens)) {
    combined.push({ kind: 'layout', key, item });
  }

  const filtered = combined
    .filter(({ item }) => {
      if (!query) return true;
      const hay = `${item.venueName || ''} ${item.venueCode || ''} ${item.audiLabel || ''} ${item.screenAttr || ''} ${item.notes || ''} ${item.fingerprint || ''}`.toLowerCase();
      return hay.includes(query);
    })
    .sort((a, b) => (b.item.updatedAt || 0) - (a.item.updatedAt || 0));

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = query
      ? 'No saved screens match your search.'
      : 'No saved screen mappings yet. Hover any showtime pill on BookMyShow and click "+ Screen" to add one, or import a JSON pack.';
    listEl.appendChild(empty);
    return;
  }

  for (const { kind, key, item } of filtered) {
    const card = document.createElement('div');
    card.className = 'card';

    const row = document.createElement('div');
    row.className = 'row-between';

    const label = document.createElement('strong');
    label.textContent = item.audiLabel;
    row.appendChild(label);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn danger';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', async () => {
      if (kind === 'rule') {
        delete allAttrRules[key];
        await chrome.storage.local.set({ [STORAGE_KEY_ATTR_RULES]: allAttrRules });
      } else {
        delete allSavedScreens[key];
        await chrome.storage.local.set({ [STORAGE_KEY_SCREENS]: allSavedScreens });
      }
      await refreshSavedData();
      renderSavedScreens();
    });
    row.appendChild(delBtn);
    card.appendChild(row);

    const venue = document.createElement('div');
    venue.className = 'small';
    venue.style.marginTop = '3px';
    venue.textContent = item.venueName
      ? `${item.venueName}${item.venueCode ? ` (${item.venueCode})` : ''}`
      : (item.venueCode || item.venueKey || '');
    card.appendChild(venue);

    const meta = document.createElement('div');
    meta.className = 'small';
    if (kind === 'rule') {
      meta.textContent = item.screenAttr
        ? `Matches: ${item.screenAttr}${item.showTime ? ` · ${item.showTime}` : ''}`
        : `Session: ${item.sessionId || item.showTime || key}`;
    } else {
      meta.textContent = `${item.totalSeats || '?'} seats · ${item.rowCount || '?'} rows · ${item.fingerprint}`;
    }
    card.appendChild(meta);

    if (item.notes) {
      const notes = document.createElement('div');
      notes.className = 'small';
      notes.style.color = '#E2E8F0';
      notes.style.marginTop = '4px';
      notes.textContent = item.notes;
      card.appendChild(notes);
    }

    listEl.appendChild(card);
  }
}

function renderInspector() {
  const listEl = document.getElementById('inspector-list');
  listEl.textContent = '';

  const logs = currentTabState?.inspectorLogs || [];
  if (logs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'No BookMyShow JSON responses captured on this tab yet. Switch dates or open a seat layout to capture live API payloads.';
    listEl.appendChild(empty);
    return;
  }

  for (const log of logs) {
    const item = document.createElement('div');
    item.className = 'log-item';

    const head = document.createElement('div');
    head.className = 'row-between';
    const src = document.createElement('span');
    src.className = 'badge';
    src.textContent = log.source;
    const time = document.createElement('span');
    time.className = 'small';
    time.textContent = log.time;
    head.appendChild(src);
    head.appendChild(time);
    item.appendChild(head);

    const ep = document.createElement('div');
    ep.className = 'log-endpoint';
    ep.textContent = log.endpoint;
    item.appendChild(ep);

    const chips = document.createElement('div');
    chips.className = 'chips';
    if (log.hasLayout) {
      const c = document.createElement('span');
      c.className = 'chip';
      c.textContent = 'Seat Layout';
      chips.appendChild(c);
    }
    if (log.showtimesFound > 0) {
      const c = document.createElement('span');
      c.className = 'chip';
      c.textContent = `${log.showtimesFound} Showtimes`;
      chips.appendChild(c);
    }
    for (const cand of log.candidates || []) {
      const c = document.createElement('span');
      c.className = 'chip';
      c.textContent = cand;
      chips.appendChild(c);
    }
    if (chips.childNodes.length > 0) {
      item.appendChild(chips);
    }

    listEl.appendChild(item);
  }
}

function exportSavedData() {
  const payload = {
    version: 2,
    exportedAt: new Date().toISOString(),
    venueAttrRules: allAttrRules,
    screens: allSavedScreens
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'bms-screens-pack.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importSavedData(file) {
  const statusEl = document.getElementById('import-status');
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    let added = 0;

    if (parsed?.venueAttrRules && typeof parsed.venueAttrRules === 'object') {
      for (const [key, item] of Object.entries(parsed.venueAttrRules)) {
        if (item && typeof item === 'object' && item.audiLabel) {
          allAttrRules[key] = item;
          added++;
        }
      }
      await chrome.storage.local.set({ [STORAGE_KEY_ATTR_RULES]: allAttrRules });
    }

    const incomingScreens = parsed?.screens && typeof parsed.screens === 'object' ? parsed.screens : {};
    for (const [key, item] of Object.entries(incomingScreens)) {
      if (item && typeof item === 'object' && item.audiLabel && item.fingerprint) {
        allSavedScreens[key] = item;
        added++;
      }
    }
    await chrome.storage.local.set({ [STORAGE_KEY_SCREENS]: allSavedScreens });

    await refreshSavedData();
    renderSavedScreens();

    statusEl.className = 'status-msg';
    statusEl.textContent = `Imported ${added} screen mapping${added === 1 ? '' : 's'}.`;
    statusEl.hidden = false;
  } catch (err) {
    statusEl.className = 'status-msg error';
    statusEl.textContent = `Import failed: ${err.message}`;
    statusEl.hidden = false;
  }
}
