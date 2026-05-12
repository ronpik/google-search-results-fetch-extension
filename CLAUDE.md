# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

See `AGENTS.md` for the full agent-facing notes. This file summarizes the load-bearing parts.

## What this is

Unpacked Chrome MV3 extension that walks Google SERP pages for a query, aggregates organic results into one deduped list in `chrome.storage.local`, and downloads them as JSON. Plain ES2020 — **no build, no npm, no TypeScript, no tests**.

## Dev loop

There is no build step or test runner. Iteration is Chrome-driven:

1. Edit a file.
2. Go to `chrome://extensions` → press ↻ on this extension's card.
3. Refresh the Google SERP tab so the new `content.js` is injected.
4. Inspect content script via DevTools on the SERP page (logs are tagged `[gsre]`). Inspect the service worker via the *service worker* link on the extension card.
5. Inspect persisted state: `chrome.storage.local.get('gsre.state').then(console.log)`.

Manual verification path: Start → watch counters climb → Stop → Resume (must continue, not restart) → Download JSON → Reset.

## Architecture (the big picture)

Three execution contexts, one job each:

- `content.js` — runs in the SERP page. Owns the loop, fetch, DOMParser, state. **The engine.**
- `background.js` — service worker. Only job is `chrome.downloads.download`.
- `popup.js` — toolbar UI. Sends typed messages, polls status. **No business logic; never writes state.**

Single source of truth: one `chrome.storage.local` key `gsre.state` = `{ query, results, lastStart, running, updatedAt }`. Single key = atomic reads, no merge races between the popup poll and the loop.

## Non-obvious invariants (don't break these)

- **Loop must stay in `content.js`, not `background.js`.** Two reasons: (1) same-origin fetch from the SERP page reuses the user's Google session cookies — moving it loses that; (2) `DOMParser` is unavailable in MV3 service workers and parsing HTML is the whole job.
- **Never increment `start` locally.** Google deprecated `num=`; pages return ~10 regardless. `findNextStart()` reads the actual `start=` from Google's *Next* link (with a fallback to the numbered pagination strip). `null` → walk ends.
- **`filter=0` in the query is required** — it's the toggle behind "repeat with omitted results included" so duplicate-collapsed results come back automatically.
- **CAPTCHA handling is detect-and-stop only.** The user resolves it manually in the tab, then clicks Resume. Do not add bypass code.
- **One loop at a time.** `runningPromise` in `content.js` guards re-entry; preserve it.
- **Storage shape is unversioned.** Existing users have data under the current shape and there is no migration code — ask before changing the key shape.

## Where to edit when SERP changes break things

Selectors and tunables live as `const` at the top of `content.js` — never inline. The result link itself is always `a:has(h3)` (most stable organic-result signal); the block/snippet/next selectors are the fragile ones:

```js
const RESULT_BLOCK_SEL = 'div.MjjYud, div.tF2Cxc, div.g, div[data-hveid]';
const SNIPPET_SEL      = 'div[data-sncf], .VwiC3b, .lEBKkf, .Hdw6tb, .yXK7lf';
const NEXT_LINK_SEL    = 'a#pnnext, a[aria-label*="Next"], a[aria-label*="next"]';
```

Delay tunables: `MIN_DELAY_MS` / `MAX_DELAY_MS` in `content.js`. Raise these if CAPTCHAs appear.

## Style

- Plain `async`/`await`; no Promise chains.
- All `console.log` lines from the content script start with `[gsre]` so they're greppable.
- Comments explain *why* (MV3 quirks, Google-side constraints), not *what*.

## Ask first before

- Adding permissions or `host_permissions` (review surface grows).
- Introducing npm / a bundler / TypeScript — zero dependencies is a feature.
- Changing the `gsre.state` shape (no migration code exists).
