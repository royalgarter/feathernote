# Editor Lag: E2E Measurement and Improvement Plan

## Goal

Users report the EasyMDE editor feels laggy. Measure it with a repeatable agent-browser E2E run, find the real bottleneck, fix it, and re-measure.

## Already done (see docs/render-performance.md)

Preview debounce (T1), lineNumbers off for notes over 50k chars (T2), bounded maxHeight. T3 (defer highlight) not done.

## Phase 1: Harness (no app changes)

- [x] `e2e/editor-lag.mjs`: starts `node src/server.js` (port 8123) and Chromium, attaches `agent-browser` in a named session, and sends real input over CDP.
- [x] Seed notes in IndexedDB via `agent-browser eval`: 1 KB, 20 KB, 100 KB, 300 KB; one with images, code blocks and tables; one 52 KB single-line note; plus 500 library notes. (KaTeX/mermaid not covered.)
- [x] Open each note with `editNote(id)`, then measure in page context:
  - keystroke latency: dispatch input through `cm.replaceRange` or `agent-browser keyboard type`, time to next `requestAnimationFrame`;
  - long tasks via `PerformanceObserver({type:'longtask'})` and `event` timing (INP);
  - `performance.measure` around open-note time (`loadNoteIntoEditor`);
  - scroll jank (frame gaps during programmatic scroll);
  - preview toggle cost.
- [x] Run on desktop viewport and mobile emulation (`agent-browser set device` / viewport + CPU throttle 4x via CDP) since mobile is the likely complaint.
- [x] Record the baseline in `docs/editor_lag_baseline.md` (table: note size x metric).

## Phase 2: Suspects to verify with the data

Check what runs per keystroke / per change:
1. `cm.on('change')` handlers and Alpine reactive state updated on each key (e.g. `noteEditorContent` bound with `x-model`, deep reactivity on large strings).
2. `previewRender` / debounce thresholds (5000 chars) and sync `hljs`/`marked` work.
3. `previewImagesInEditor` / image widgets re-rendering.
4. `lineWrapping: true` plus long lines; CodeMirror 5 `viewportMargin`.
5. Background work contending for the main thread: 60s autosave (`YAML`/IndexedDB), 10s live-sync poll, MiniSearch indexing, sync hashing.
6. `minHeight 500px` / `maxHeight 70dvh` layout thrash; mobile keyboard resize handlers.
7. CDN-loaded EasyMDE (network stalls on first open vs. true editing lag; separate the two in metrics).

## Phase 3: Fix, one change at a time

- [x] Debounce the status bar word count (results in `docs/editor_lag_baseline.md`)
- [x] Preview render cost and side-by-side typing
- [x] Vietnamese word count
- [x] Editor load time: load only EasyMDE up front, lazy preview libraries and Mermaid, search index outside Alpine reactivity
- [x] Deleting a note: queue the deletion for sync, and make undo work (found during these tests)
- [x] Very long paragraphs: rebuild the line after a typing pause instead of between keys

Per fix: change, re-run harness, keep only if metric improves. Likely candidates (confirm first):
- Debounce or drop per-keystroke Alpine state sync; read `easyMDEInstance.value()` only on save.
- Lower `viewportMargin`, disable features for long notes (T2 extension), defer highlight (T3) via `requestIdleCallback`.
- Pause live-sync/autosave work while the user is actively typing.

## Phase 4: Regression guard

- Keep `e2e/editor-lag.mjs` with thresholds (e.g. p95 keystroke < 50 ms at 100 KB desktop; no long task > 100 ms while typing). Not wired into CI unless asked.

## Open questions

- Where is the lag seen: mobile or desktop, which browser, note size, preview on or off, typing vs scrolling vs opening?
- OK to add `e2e/` dir (no new npm deps; agent-browser is a global CLI)?
