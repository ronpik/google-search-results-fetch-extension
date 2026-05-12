# Google Search Results Extractor (Chrome Extension)

Walk through every page of a Google search, collect the organic results into
one deduped list, and save them as a `.json` file. Originally a one-shot
console snippet; this is the persistent version that survives Stop/Resume and
tab reloads.

## Why an extension

A console snippet has three drawbacks the extension fixes:

| Problem with the snippet                                                | What the extension does                                              |
|-------------------------------------------------------------------------|----------------------------------------------------------------------|
| State lives in a closure — a refresh / accidental nav loses everything. | Mirrors state to `chrome.storage.local` on every page.               |
| Re-paste required on every stop or CAPTCHA.                             | **Resume** picks up at the saved `lastStart` value.                  |
| Anchor-click download path is fragile, no entry in `chrome://downloads`.| Uses `chrome.downloads.download` from the service worker.            |

The extraction itself still runs inside the SERP tab, so your normal Google
session cookies are used — there is no separate "extension session" Google can
flag.

## Install

1. Open `chrome://extensions`.
2. Toggle **Developer mode** (top-right).
3. Click **Load unpacked** and pick this folder
   (`src/ds_playground/google-search-results-extractor-ext`).
4. Pin the extension to the toolbar (optional but handy).

## Use

1. Open a Google search, e.g.
   `https://www.google.com/search?q=site:*.rapid-image.net`.
2. Click the extension icon. The popup shows the current state.
3. **Start** — wipes any prior results and walks from page 1.
   **Resume** — keeps the accumulated results and continues from the saved
   `lastStart` (use after Stop or after solving a CAPTCHA).
   **Stop** — halts after the current page finishes saving.
4. **Download JSON** — writes the deduped aggregate to your Downloads folder
   as `google-results-<label>-<timestamp>.json`. Works during a run too.
5. **Reset** — clears the stored results (use before a brand-new query).

The status panel auto-refreshes once per second; you can watch
`results` / `lastStart` climb while the loop runs.

## File layout

```
google-search-results-extractor-ext/
├── manifest.json   — MV3 declaration (perms, host_permissions, scripts, action).
├── content.js      — Injected into google.com/search*. Owns the loop, state,
│                     and SERP parsing. The "engine".
├── background.js   — Service worker. Only job: chrome.downloads.download.
├── popup.html      — Toolbar popup markup.
├── popup.css       — Popup styles.
├── popup.js        — Sends commands (start/resume/stop/dump/reset) and polls
│                     status; no business logic.
├── AGENTS.md       — Agent-facing notes for this folder.
└── README.md       — This file.
```

## How the iteration works

Google deprecated `num=` (asking for >10 results per page) some time ago, so
every fetch returns roughly 10 results. Instead of incrementing `start` by a
guessed page size, the extractor reads the actual `start=` value of Google's
own **Next** link:

1. Prefer `a#pnnext` or `a[aria-label*="Next"]`.
2. Fall back to the smallest `start=` value greater than the current one
   in the numbered pagination strip.
3. If neither exists, the walk ends.

The `filter=0` query parameter is always set — that's the same toggle behind
Google's *"repeat the search with the omitted results included"* link, so
duplicate-collapsed results are returned automatically and no extra click is
needed.

Each iteration:

1. `fetch('/search?q=…&start=N&filter=0&pws=0&hl=en')` (same-origin, cookies).
2. `DOMParser` the response.
3. Pull `a:has(h3)` anchors → title + URL; walk up to the surrounding result
   block for snippet (`div.VwiC3b`, etc.) and the green displayed URL (`<cite>`).
4. Compute `nextStart` from the parsed document.
5. Append to `state.results`, persist, log, sleep 1.2–3s, repeat.

Loop ends when `nextStart === null` (no more pagination links) or the user
hits Stop, or a CAPTCHA interstitial is detected.

## Caveats

- **CAPTCHA**: if Google serves the "unusual traffic" page mid-run, the loop
  surfaces the error and stops. Run a manual search in the same tab so Google
  re-trusts the session, then click **Resume**.
- **Selectors**: result links and `start=` parsing are stable across SERP
  rewrites in recent memory. The snippet selector is the most fragile; if a
  future SERP rewrite renames `VwiC3b` and friends, titles + URLs will keep
  working but `snippet` may come back empty until selectors are updated.
- **Personalisation**: `pws=0` and `hl=en` are sent so two users running the
  same query mostly get the same set, but Google still personalises by IP and
  account; results are not guaranteed identical to another session.
- **Throughput**: per-page delay is randomised between 1.2 and 3 seconds. Raise
  the constants in `content.js` (`MIN_DELAY_MS` / `MAX_DELAY_MS`) if you hit
  CAPTCHAs.

## Development

There's no build step. Edit a file → return to `chrome://extensions` → press
the reload icon on this extension's card → refresh the Google tab. Inspect
the content script with the SERP page's DevTools (Console); inspect the
service worker via the **service worker** link on the extension card.
