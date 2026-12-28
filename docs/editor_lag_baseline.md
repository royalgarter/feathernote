# Editor Lag Baseline (2026-12-23)

Before any fix. Command: `node e2e/editor-lag.mjs`. Single run, headless Chromium on a 4-core arm64 Linux host, EasyMDE 2.21.0, 500 other notes in the library, signed out (no remote sync). All times in ms.

| profile | note | openMs | p50 | p95 | scriptPerKey | layoutPerKey | longTasks | longestTask | autosaveLongestTask | scrollMaxFrameMs | previewMs |
|---|---|---|---|---|---|---|---|---|---|---|---|
| desktop | 1k | 496.9 | 6.3 | 7.5 | 2.7 | 0.9 | 0 | 0 | 0 | 17 | 27.6 |
| desktop | 20k | 221.3 | 10.6 | 12.3 | 4.4 | 1.1 | 1 | 84 | 0 | 56.2 | 30.9 |
| desktop | 100k | 277.9 | 11.2 | 16.6 | 6.2 | 1.1 | 1 | 133 | 0 | 57.9 | 633.3 |
| desktop | 300k | 402 | 13.2 | 22.6 | 9.4 | 1.1 | 2 | 81 | 0 | 59.2 | 2524 |
| desktop | rich | 153.3 | 8.2 | 8.9 | 4.3 | 0.9 | 1 | 55 | 0 | 42 | 93.5 |
| desktop | longline | 88.6 | 16.2 | 20.8 | 5.3 | 5.1 | 0 | 0 | 0 | 16.9 | 29.9 |
| mobile-4x | 1k | 420.5 | 13.2 | 24.9 | 9.5 | 5.3 | 0 | 0 | 57 | 17.9 | 70.9 |
| mobile-4x | 20k | 554.2 | 17.7 | 23.9 | 16.1 | 6 | 1 | 187 | 0 | 116 | 334.3 |
| mobile-4x | 100k | 737.6 | 18.8 | 23 | 24.8 | 6.7 | 4 | 246 | 0 | 87.2 | 800.9 |
| mobile-4x | 300k | 1350.1 | 19 | 69 | 31.6 | 6.3 | 8 | 195 | 0 | 92.2 | 7636.3 |
| mobile-4x | rich | 846.3 | 15.7 | 22.1 | 16.9 | 6.3 | 2 | 186 | 0 | 120.8 | 1536.1 |
| mobile-4x | longline | 407 | 66.2 | 70 | 25.6 | 72.7 | 40 | 158 | 0 | 17.5 | 82.2 |

- `p50`/`p95`: input event to the next painted frame. `scriptPerKey`/`layoutPerKey`: main-thread time per key.
- `mobile-4x` is a 390x844 viewport with 4x CPU throttle, typing through `Input.insertText` (the soft-keyboard path). CodeMirror handles that input about 80 ms later on a timer, so p50/p95 understate mobile cost; use the per-key and long-task columns.
- `longline` is one 52 KB paragraph without line breaks.

## Findings

1. Very long paragraphs are the worst typing case: on mobile every key causes a long task. CodeMirror re-measures the whole wrapped line (`updateHeightsInViewport`, forced layout).
2. The status bar word count runs `getValue()` plus a regex over the full note on each editor update. In the 300k mobile profile this was about 370 of 1010 ms spent handling 40 keys.
3. Opening the preview blocks the main thread, and grows faster than note size.
4. Autosave is not the cause: no long task over 57 ms with 500 notes.
5. Ordinary notes (1k to 100k) type at p95 under 25 ms.

## Not measured

Signed-in sync, live-sync downloads, typing with side-by-side preview open, real Android keyboards, first open over a slow network (EasyMDE comes from a CDN).

## Fix 1: debounced word count (2026-12-23)

The status bar now recounts words 500 ms after the last editor update (`scheduleWordCount` in `src/index.js`, `countWords` in `src/helpers.js`). Median of 3 runs each, old and new code alternating, ms:

| note | p50 | p95 | scriptPerKey |
|---|---|---|---|
| desktop 100k | 10.9 → 10.9 | 19.6 → 19.3 | 6.6 → 6.2 |
| desktop 300k | 13.3 → 10.5 | 22.2 → 18 | 9.2 → 6.5 |
| mobile 100k | 19 → 18.4 | 24.5 → 23.9 | 23.6 → 21.4 |
| mobile 300k | 18.7 → 18.2 | 69.2 → 23.8 | 31.9 → 22.7 |

Longest task (about 180 ms on mobile) did not change, and neither did the long-paragraph case. Single runs vary by several ms, so compare medians.

## Fix 2: preview freezes (2026-12-23)

- Side-by-side mode re-rendered the whole note on every editor update. The T1 debounce in `docs/render-performance.md` never ran. Notes over 5000 chars now re-render 300 ms after the last update, and scrolling no longer re-renders.
- EasyMDE's `target="_blank"` pass was quadratic in the number of links. `addBlankTargetToLinks` does it in one pass with the same output.
- Off-screen preview paragraphs skip layout (`content-visibility` in `src/index.css`).

One run each, ms. `previewMs` is opening the preview, `previewBlockedMs` is long-task time right after it, `side*` is typing 10 keys with side-by-side open (desktop only).

| note | previewMs | previewBlockedMs | sideP95 | sideBlockedMs |
|---|---|---|---|---|
| desktop 100k | 615 → 215.7 | 0 → 0 | 668.7 → 22.6 | 6479 → 116 |
| desktop 300k | 2403.1 → 568.6 | 0 → 0 | 2585.5 → 27.1 | 24273 → 636 |
| desktop rich | 656.3 → 520.2 | 0 → 0 | 727.7 → 11 | 6837 → 219 |
| mobile-4x 100k | 550.6 → 330.7 | 1096 → 218 | n/a | n/a |
| mobile-4x 300k | 4263.2 → 985.8 | 2643 → 676 | n/a | n/a |
| mobile-4x rich | 1549.6 → 1464.6 | 0 → 0 | n/a | n/a |

`rich` (200 tables, 200 task lists, 200 code blocks) barely improves on open: the time left is layout of tables and lists, which `content-visibility` does not cover here.

The word count also handles Vietnamese letters now, so it no longer matches EasyMDE's count for Vietnamese text.

## Fix 3: editor loading (2026-12-23)

- The editor waits only for EasyMDE (94 KB compressed), which is fetched while the app is idle (not with Data Saver on). It used to wait for marked, KaTeX, highlight.js and two extensions as well, in two rounds.
- Those preview libraries load in the background after the editor opens. Notes that need them re-render once they arrive.
- Mermaid (about 730 KB compressed) loads only when a preview contains a diagram. The service worker still precaches it for offline use.
- The search index is no longer wrapped in Alpine's reactive proxies (`__v_skip`). Building it through them froze the page for about 8 s (4x CPU throttle, 500 notes), right when the first note was being opened.
- The plain textarea stays hidden when EasyMDE is ready, so the browser does not lay out the full note twice.
- EasyMDE is pinned to 2.21.0. The unpinned URL could change under us and was cached for 7 days only.

`node e2e/editor-lag.mjs --load`: first open, phone viewport, 4x CPU throttle, empty HTTP cache, no service worker. Median of 3, original code → now:

| network | note opened | openMs | longest task (ms) | CDN KB |
|---|---|---|---|---|
| 1.6 Mbps, 150 ms | at once | 10427 → 2114.5 | 7876 → 425 | 940 → 209 |
| 1.6 Mbps, 150 ms | after 8 s idle | 2558.5 → 459.7 | 236 → 219 | 939.8 → 210.8 |
| 10 Mbps, 40 ms | at once | 9227.9 → 1469.1 | 8268 → 435 | 939.5 → 211.5 |
| 10 Mbps, 40 ms | after 8 s idle | 1040 → 453.3 | 210 → 212 | 939.4 → 211.7 |

Opening a note with the libraries already loaded (single runs, mobile-4x): 300k 1350.1 → 484.1 ms, 100k 737.6 → 483.8 ms, 1k unchanged at about 450 ms (EasyMDE's own setup).

## Fix 4: very long paragraphs

CodeMirror read the typed letter back 80 ms after each key and rebuilt the whole wrapped line. On the simulated phone that
rebuild took about 110 ms, so the next key often had to wait. In lines over 5000 characters, `deferLongLineReads`
(`src/helpers.js`) now waits for a 400 ms pause in typing, or 10 s at most. Reading the text, commands, toolbar taps and
leaving the editor still bring CodeMirror up to date at once.

Time from key press to letter on screen, including time spent waiting (mobile viewport, 4x CPU, 40 keys, two runs each):

| Paragraph | Gap between keys | p50 before | p50 after | p95 before | p95 after |
|---|---|---|---|---|---|
| 52 KB | 120 ms | 120-149 | 65 | 239-276 | 71-76 |
| 52 KB | 200 ms | 85-107 | 64 | 134-154 | 74 |
| 10 KB | 120 ms | 42-46 | 27 | 65-66 | 29-30 |

`e2e/editor-lag.mjs` starts its clock when the page handles the key, so it misses the waiting time: its p50 stays about 62 ms.
It does show the work per key (136 to 71 ms) and long tasks (40 to 1).

The remaining 65 ms is the browser's own layout and paint of the paragraph, which CodeMirror 5 cannot avoid.
