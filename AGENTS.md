# AGENTS.md — Google Search Results Extractor (Chrome MV3)

Unpacked Chrome extension. Walks Google SERP pages for a query, aggregates
organic results into one deduped list, downloads them as JSON.

## Stack

- Chrome Extensions **Manifest V3** (service worker, no background page).
- Plain ES2020 JavaScript — no bundler, no TypeScript, no npm.
- APIs used: `chrome.storage.local`, `chrome.downloads`, `chrome.tabs`,
  `chrome.runtime.onMessage`, `fetch`, `DOMParser`.

## Commands

No build step. The dev loop is entirely Chrome-driven:

```bash
# Open the extensions page (macOS):
open -a "Google Chrome" "chrome://extensions"
```

In `chrome://extensions`:

- **First install**: enable *Developer mode* → *Load unpacked* → pick this folder.
- **After editing source**: press the ↻ reload icon on this extension's card,
  then refresh the Google tab so the new `content.js` is injected.
- **Inspect content script**: open DevTools on a `google.com/search` page.
  Logs are tagged `[gsre]`.
- **Inspect service worker**: click the *service worker* link on the
  extension's card in `chrome://extensions`.
- **Inspect storage state**: in any extension surface DevTools console:
  `chrome.storage.local.get('gsre.state').then(console.log)`.

## Architecture

Three execution contexts, each with one job:

| File            | Context           | Responsibility                                        |
|-----------------|-------------------|-------------------------------------------------------|
| `content.js`    | SERP page         | Loop, fetch, parse, state. The *engine*.              |
| `background.js` | Service worker    | `chrome.downloads.download` only.                     |
| `popup.js`      | Toolbar popup     | Sends typed messages, polls status, renders UI.       |

Data flow:

```
popup.js  ──chrome.tabs.sendMessage──▶  content.js  (loop + fetch + parse)
   ▲                                       │
   │                                       │ chrome.runtime.sendMessage({type:'download'})
   │                                       ▼
   └──── polls status ◀────chrome.storage.local────  background.js (downloads)
```

State lives in **one** `chrome.storage.local` key: `gsre.state`. Shape:

```js
{ query, results: [...], lastStart, running, updatedAt }
```

Single key = atomic reads, no merge races between the popup poll and the loop.

## Why a content script (not a fetch from the service worker)

1. **Cookies**: same-origin fetch from the SERP page reuses the user's normal
   Google session, so Google sees one consistent client.
2. **DOMParser**: not available in MV3 service workers; available in content
   scripts. Parsing HTML is the whole job.

Do not move the loop into `background.js` "for tidiness" — both invariants break.

## Pagination invariant

Google deprecated `num=`; pages return ~10 results regardless. Do **not**
increment `start` locally by a guessed page size. `findNextStart()` reads
the actual `start=` value from Google's *Next* link (with a fallback to the
numbered pagination strip). When that returns `null`, the walk ends.

## SERP selectors

Stable today but Google occasionally renames classes. Single source of truth
at the top of `content.js`:

```js
const RESULT_BLOCK_SEL = 'div.MjjYud, div.tF2Cxc, div.g, div[data-hveid]';
const SNIPPET_SEL      = 'div[data-sncf], .VwiC3b, .lEBKkf, .Hdw6tb, .yXK7lf';
const NEXT_LINK_SEL    = 'a#pnnext, a[aria-label*="Next"], a[aria-label*="next"]';
```

The result link itself is always picked via `a:has(h3)` — the most stable
"organic result" signal across SERP rewrites. When fixing a SERP-change
regression, edit these constants, not the loop.

## Code style

- Plain async/await; no Promise chains.
- Lead `console.log` lines with `[gsre]` so they're greppable in DevTools.
- Selectors and tunables (delays, max pages) live as `const` at the top of
  the file they're used in — never inline magic numbers in the loop.
- Comments explain *why* (non-obvious constraints, MV3 quirks), not *what*.

## Testing

There is no automated test suite. Manual verification:

1. Reload the extension.
2. Open `https://www.google.com/search?q=site:github.com` (cheap, lots of pages).
3. Click **Start**. Watch the popup tick `results` and `lastStart`.
4. Click **Stop** mid-run, then **Resume**: `results` should keep climbing
   from where it left off, not restart.
5. Click **Download JSON**. Verify the file lands in Downloads and that
   `total === results.length` after dedup.
6. Click **Reset** before the next test query.

## Boundaries

### Always Do
- Treat `chrome.storage.local['gsre.state']` as the source of truth for
  results & progress. The popup is a view; never write state from it.
- Keep all SERP selectors and tunables at the top of `content.js`.
- Add `[gsre]` prefix to log lines from the content script.

### Ask First
- Adding new permissions or `host_permissions` (review surface increases).
- Adding npm / a build step. Currently zero dependencies; that's a feature.
- Changing the storage key shape — existing users have data under the old
  shape and there's no migration code.

### Never Do
- Add code that tries to bypass Google's CAPTCHA. Detect it (already done)
  and stop. The user resolves it manually in the tab, then clicks Resume.
- Move the extraction loop to `background.js` — DOMParser + cookies break.
- Run multiple loops concurrently. `runningPromise` in `content.js` is the
  guard; preserve it.
- Use `eval` / `new Function` / inject remote scripts.
