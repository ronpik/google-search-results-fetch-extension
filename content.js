/**
 * content.js — runs inside every https://www.google.com/search* tab.
 *
 * Why a content script (not the service worker)?
 *   1. Same-origin fetches inherit the user's normal Google cookies, so the
 *      extractor looks like the user, not a fresh anonymous client.
 *   2. DOMParser is available here. MV3 service workers don't expose it.
 *
 * What it does
 *   - Listens for messages from the popup (start / resume / stop / dump / reset / status).
 *   - Walks Google SERP pages by following the real "Next" link the page exposes
 *     (Google deprecated the `num=` parameter, so we can't pre-compute starts).
 *   - Aggregates results in memory and mirrors them to chrome.storage.local so
 *     a tab reload or "Stop now, finish later" doesn't lose work.
 *   - Asks background.js to materialise the JSON via chrome.downloads when the
 *     user clicks "Download JSON".
 */

// Single storage key keeps the whole state in one record so reads are atomic.
const STORE_KEY = 'gsre.state';

// Modern Google SERPs cycle through several wrapper classes; we list the
// known stable ones and fall back to anchor->h3 for the result link itself.
const RESULT_BLOCK_SEL = 'div.MjjYud, div.tF2Cxc, div.g, div[data-hveid]';
const SNIPPET_SEL      = 'div[data-sncf], .VwiC3b, .lEBKkf, .Hdw6tb, .yXK7lf';
const NEXT_LINK_SEL    = 'a#pnnext, a[aria-label*="Next"], a[aria-label*="next"]';

// Per-page jitter so we don't pound /search at a fixed cadence.
const MIN_DELAY_MS = 1200;
const MAX_DELAY_MS = 3000;
const MAX_PAGES    = 500;

let state = null;          // in-memory mirror of chrome.storage.local[STORE_KEY]
let runningPromise = null; // the active loop promise (so we don't start two)
let stopRequested  = false;

// --------------------------------------------------------------------------
// Pure extraction helpers
// --------------------------------------------------------------------------

/**
 * Extract organic results from a parsed SERP document.
 *
 * Strategy: every organic result on a modern Google SERP is reachable as
 * `a:has(h3)` — an anchor containing an h3 title. Sponsored cards and
 * "People also ask" use different markup, so this naturally filters them.
 * We then walk up to the surrounding result block to pull the snippet and
 * the green displayed-URL (`<cite>`).
 */
function extractFromDoc(doc) {
  const seen = new Set();
  const out  = [];
  doc.querySelectorAll('a:has(h3)').forEach((a) => {
    let href = a.getAttribute('href') || '';
    try { href = new URL(href, location.origin).href; } catch { return; }

    const h3 = a.querySelector('h3');
    if (!h3 || !/^https?:\/\//.test(href)) return;

    // Strip Google-internal navigation, redirector and cache links.
    if (href.startsWith('https://www.google.') ||
        href.includes('/url?') ||
        href.includes('webcache.googleusercontent.com')) return;

    if (seen.has(href)) return;
    seen.add(href);

    const block   = a.closest(RESULT_BLOCK_SEL) || a.parentElement;
    const snippet = block?.querySelector(SNIPPET_SEL)?.innerText?.trim() || '';
    const cite    = block?.querySelector('cite')?.innerText?.trim() || '';

    out.push({
      title:      h3.innerText.trim(),
      url:        href,
      displayUrl: cite,
      snippet,
    });
  });
  return out;
}

/**
 * Read the `start=` value of the next page from the parsed document.
 *
 * Why not just `start += 10`? Because Google sometimes returns fewer results
 * (deduped) or different page sizes for different queries. The source of
 * truth for "is there another page" is Google's own pagination markup:
 *   1. Prefer the explicit "Next" arrow (#pnnext / aria-label="Next").
 *   2. Otherwise, scan the numbered pagination strip for the smallest
 *      `start=` value greater than the current one.
 * Returns null when no further page is linked anywhere on the SERP.
 */
function findNextStart(doc, currentStart) {
  const pn = doc.querySelector(NEXT_LINK_SEL);
  if (pn) {
    try {
      const s = parseInt(
        new URL(pn.getAttribute('href'), location.origin).searchParams.get('start') || '',
        10
      );
      if (Number.isFinite(s) && s > currentStart) return s;
    } catch { /* fall through to scan */ }
  }
  let best = null;
  doc.querySelectorAll('a[href*="start="]').forEach((a) => {
    try {
      const s = parseInt(
        new URL(a.getAttribute('href'), location.origin).searchParams.get('start') || '',
        10
      );
      if (Number.isFinite(s) && s > currentStart) {
        best = best === null ? s : Math.min(best, s);
      }
    } catch { /* ignore malformed hrefs */ }
  });
  return best;
}

/**
 * Fetch one SERP HTML page same-origin so cookies tag along.
 *
 * Query params we set:
 *   filter=0 — include "omitted similar" results (same toggle as Google's
 *              "repeat the search with the omitted results included" link).
 *   pws=0    — disable personalisation so the result set is reproducible.
 *   hl=en    — force English UI; locale-specific class names occasionally
 *              differ and English is the most stable.
 */
async function fetchSerpDoc(query, start) {
  const u = new URL('/search', location.origin);
  u.searchParams.set('q',      query);
  u.searchParams.set('start',  String(start));
  u.searchParams.set('filter', '0');
  u.searchParams.set('pws',    '0');
  u.searchParams.set('hl',     'en');

  const r = await fetch(u, {
    credentials: 'include',
    headers: { Accept: 'text/html,application/xhtml+xml' },
  });
  const html = await r.text();

  // Detect the soft-block / CAPTCHA interstitial early; without this the
  // parser happily walks the captcha page and reports "no results".
  if (/sorry\/index|unusual traffic|detected unusual/i.test(html)) {
    throw new Error('Google CAPTCHA — solve a search in this tab, then Resume.');
  }
  return new DOMParser().parseFromString(html, 'text/html');
}

// --------------------------------------------------------------------------
// State (chrome.storage.local is the source of truth across reloads)
// --------------------------------------------------------------------------

async function loadState() {
  const stored = await chrome.storage.local.get(STORE_KEY);
  state = stored[STORE_KEY] ?? {
    query:     new URLSearchParams(location.search).get('q') || '',
    results:   [],
    lastStart: 0,
    running:   false,
    updatedAt: null,
  };
}

async function saveState() {
  state.updatedAt = new Date().toISOString();
  await chrome.storage.local.set({ [STORE_KEY]: state });
}

// --------------------------------------------------------------------------
// The extraction loop
// --------------------------------------------------------------------------

/**
 * Drive the SERP walk.
 *
 * `resume=false` wipes prior results and restarts from start=0 with the
 * query currently in the address bar. `resume=true` keeps the accumulated
 * `state.results` and picks up at the saved `lastStart` — used both for
 * manual "Resume" after a Stop and for picking up after a CAPTCHA.
 */
async function runLoop({ resume }) {
  if (runningPromise) return;          // guard against double-start
  stopRequested = false;

  if (!resume) {
    state.results   = [];
    state.lastStart = 0;
    state.query     = new URLSearchParams(location.search).get('q') || state.query;
  }
  state.running = true;
  await saveState();

  runningPromise = (async () => {
    let start = state.lastStart;
    for (let p = 1; p <= MAX_PAGES; p++) {
      if (stopRequested) break;

      let doc;
      try {
        doc = await fetchSerpDoc(state.query, start);
      } catch (e) {
        console.error('[gsre] fetch failed:', e.message);
        break;
      }

      const results   = extractFromDoc(doc);
      const nextStart = findNextStart(doc, start);

      state.results.push(...results);
      // Save the *next* start so Resume picks up the page we never fetched.
      state.lastStart = nextStart ?? start;
      await saveState();

      console.log(
        `[gsre] page ${p} start=${start} got=${results.length} next=${nextStart ?? 'END'}`
      );

      if (nextStart === null || nextStart === start) break;
      start = nextStart;

      // Random jitter — easier on Google's bot heuristics than a fixed cadence.
      const wait = MIN_DELAY_MS + Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS);
      await new Promise((r) => setTimeout(r, wait));
    }
    state.running = false;
    await saveState();
  })();

  await runningPromise.catch((e) => console.error('[gsre]', e));
  runningPromise = null;
}

// --------------------------------------------------------------------------
// Export — single deduped JSON via the service worker / chrome.downloads
// --------------------------------------------------------------------------

function dedup(results) {
  const seen = new Set();
  const out  = [];
  for (const r of results) if (!seen.has(r.url)) { seen.add(r.url); out.push(r); }
  return out;
}

function triggerDownload(label) {
  const deduped = dedup(state.results);
  const payload = {
    query:     state.query,
    total:     deduped.length,
    fetchedAt: new Date().toISOString(),
    results:   deduped,
  };
  // ISO-stamp with `:` and `.` replaced — Chrome can't write those on every OS.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name  = `google-results-${label}-${stamp}.json`;
  chrome.runtime.sendMessage({
    type: 'download',
    name,
    json: JSON.stringify(payload, null, 2),
  });
  return deduped.length;
}

// --------------------------------------------------------------------------
// Popup messaging
// --------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Wrap in async IIFE because onMessage listeners must return `true` to keep
  // sendResponse alive when the handler awaits anything.
  (async () => {
    await loadState();
    switch (msg?.type) {
      case 'status': {
        sendResponse({
          query:       state.query,
          count:       state.results.length,
          uniqueCount: dedup(state.results).length,
          lastStart:   state.lastStart,
          running:     state.running,
          updatedAt:   state.updatedAt,
        });
        break;
      }
      case 'start':
        runLoop({ resume: false });
        sendResponse({ ok: true });
        break;
      case 'resume':
        runLoop({ resume: true });
        sendResponse({ ok: true });
        break;
      case 'stop':
        stopRequested = true;
        sendResponse({ ok: true });
        break;
      case 'dump': {
        const n = triggerDownload(msg.label || 'partial');
        sendResponse({ ok: true, count: n });
        break;
      }
      case 'reset':
        state.results   = [];
        state.lastStart = 0;
        state.running   = false;
        await saveState();
        sendResponse({ ok: true });
        break;
      default:
        sendResponse({ ok: false, error: 'unknown command' });
    }
  })();
  return true; // keeps the response channel open for the async handler
});

// Hydrate state immediately so a popup that opens before the first message
// still gets accurate counts on its first `status` poll.
loadState();
console.log('[gsre] content script ready');
