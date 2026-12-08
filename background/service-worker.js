'use strict';

const TAB_STATE_PREFIX = 'tabState_';

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (message.type === 'UPDATE_TAB_STATE' && sender.tab?.id !== undefined) {
        const tabId = sender.tab.id;
        const { badgeText = '', hasAudi = false, summary = null } = message.payload || {};

        await chrome.action.setBadgeText({ tabId, text: badgeText });
        await chrome.action.setBadgeBackgroundColor({
          tabId,
          color: hasAudi ? '#22C55E' : '#F84464'
        });

        if (summary) {
          await chrome.storage.session.set({ [`${TAB_STATE_PREFIX}${tabId}`]: summary });
        }

        sendResponse({ ok: true });
        return;
      }

      if (message.type === 'GET_CACHED_TAB_STATE') {
        const key = `${TAB_STATE_PREFIX}${message.tabId}`;
        const result = await chrome.storage.session.get(key);
        sendResponse({ ok: true, state: result[key] || null });
        return;
      }

      sendResponse({ ok: false, error: 'Unsupported message type' });
    } catch (err) {
      sendResponse({ ok: false, error: String(err) });
    }
  })();

  return true;
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  try {
    await chrome.storage.session.remove(`${TAB_STATE_PREFIX}${tabId}`);
  } catch {
    // Ignore cleanup errors
  }
});
