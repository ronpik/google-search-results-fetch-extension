/**
 * popup.js — thin remote control for the content script.
 *
 * The popup owns no state of its own. Every action does two things:
 *   1. Send a typed message to the content script on the active tab.
 *   2. Re-poll status and re-render the status block.
 *
 * Status is also auto-polled once per second so the user can watch
 * the page count climb without keeping the popup open / closed manually.
 */

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

/**
 * Send a typed message to the content script, returning the response
 * (or an `{ error }` object if the tab isn't a Google SERP / the script
 * isn't loaded). We intentionally do NOT auto-inject — the manifest's
 * content_scripts match handles that and avoids surprise injections
 * into non-Google pages.
 */
async function send(type, extra = {}) {
  const tab = await activeTab();
  if (!tab?.url || !/^https:\/\/www\.google\.com\/search/.test(tab.url)) {
    return { error: 'Open a google.com/search tab first.' };
  }
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tab.id, { type, ...extra }, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ error: chrome.runtime.lastError.message });
      } else {
        resolve(resp);
      }
    });
  });
}

function render(s) {
  const el = document.getElementById('status');
  if (!s)              { el.textContent = '(no response)'; return; }
  if (s.error)         { el.textContent = '⚠ ' + s.error;  return; }
  // The fixed-width layout makes it easy to spot when `running` flips.
  el.textContent =
    `query      : ${s.query || '(none)'}\n` +
    `results    : ${s.count} (${s.uniqueCount} unique)\n` +
    `lastStart  : ${s.lastStart}\n` +
    `running    : ${s.running ? 'YES' : 'no'}\n` +
    `updatedAt  : ${s.updatedAt || '-'}`;
}

async function refresh() { render(await send('status')); }

document.getElementById('start').onclick  = async () => { await send('start');                 refresh(); };
document.getElementById('resume').onclick = async () => { await send('resume');                refresh(); };
document.getElementById('stop').onclick   = async () => { await send('stop');                  refresh(); };
document.getElementById('dump').onclick   = async () => { await send('dump', { label: 'manual' }); refresh(); };
document.getElementById('reset').onclick  = async () => {
  if (confirm('Forget all collected results? This cannot be undone.')) {
    await send('reset');
    refresh();
  }
};

// Initial paint, then a heartbeat while the popup is open.
refresh();
setInterval(refresh, 1000);
