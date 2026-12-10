# VWEB: the web client's pointer, widgets, tools and design system after VF1, VH, VF2 and VG

Worker VWEB, 2026-12-09, from about 17:30. VWEB took over the web-client files of VF1 and VH,
at 17:50 also VF2's and VG's (`style.rs`, `download/miro.rs`, `caret*`, `clip.rs`, and the
export, history, import, search and find scripts). Browser checks: Chrome for Testing
158.0.8127.107, headless, WebGPU, against a standalone velmd with a throwaway HOME and data
folder (never the user's boards). Nothing was committed by VWEB; the manager commits in batches.

## What changed

| Area | Before | Now | Where |
|---|---|---|---|
| Kanban card drag, table rule drag | VF2's four gesture hooks were written and inert | Wired into the pointer ladder: after `caret::press`, before `edit::pointer_down`; moves and releases go to the drag; a second finger and `pointercancel` cancel it; so do **Escape** (first rung: the card goes back, the board stays selected), **⌘Z / ⇧⌘Z** and editing being switched off | `input.rs`, `edit.rs` (`velm_escape`, `rewind`, `velm_set_editing`) |
| One measurement | `caret/widget.rs` hit-tested against a copy of `widgets.rs`' padding, font sizes and layout | One copy: `widgets.rs` exposes `lay_table`, `lay_mindmap`, `lay_kanban`, `kanban_runs` (slot order) and the constants; the painter and the caret both call them. The copies in `caret/widget.rs` are deleted, and `widgets.rs` decodes mind maps with `caret::model::MindMapModel` (its own copy is gone) | `widgets.rs`, `caret/widget.rs`, `tools.rs` |
| Undo grouping | `style::grouped` refused when a group was open, so one leaked group broke every later style edit, transform and Miro paste for the session (trap 11) | A thin wrapper over the crate's one pairing (`crate::edit::grouped`) plus the reprojection. A Miro ⌘V now also settles an eraser sweep first, as `clip.rs` does | `style.rs`, `download/miro.rs`, `tools/undo.rs` |
| Link-card fill and the eraser | Waited whenever the eraser was *armed* | Waits only while a sweep holds the group (`ToolState::is_erasing`), native's `busy_with_a_group` exactly | `tools.rs`, `caret/panel.rs` |
| Zoom readout | Showed device zoom: 128% at 2× density where Miro says 64% | CSS zoom (`camera_report`'s 4th field); *Zoom to 100%* is Miro's 100% | `web/chrome.js` |
| **Keys inside a dialog reached the board** | Escape on a focused button in Export… or History… **left the board for the library**; Delete in a dialog deleted the selection behind it; tool letters armed tools; Escape on a dialog over the find bar closed the bar | A dialog owns the keyboard (`dialogOwnsKeys`: the key comes from inside a `<dialog>`, or one is open modally) | `web/chrome.js`, `web/tools.js`, `web/find.js` |
| **The rotate grip was unreachable** | The selection bar is centred above the selection, exactly over the rotate grip, so a lone item could not be turned by hand | The bar keeps 12 CSS px above the grip, whose place it asks of the module (`velm_handle_points`); below the selection when there is no room above, as before | `web/tools.js` `placeBar` |
| Canvas cursor | The browser's arrow everywhere | Native's `cursor_icon`: a grip names its direction on hover and while held; a move says `move`, a marquee, placement, stroke, sweep or wire `crosshair`, a pan `grabbing`; Hand `grab`, every create tool `crosshair`, Select the arrow (also over items). A table's interior rule says `col-resize` / `row-resize` on hover, exactly where a press takes it. One difference: a resize arrow turns with its item's rotation | `tools/cursor.rs` (pure, 4 native tests), `velm_cursor` in `input.rs`, `Handles::cursor_grip`, `caret::gesture_cursor`, worn by `web/tools.js` |
| Dark mode, mind maps and tables | A mind map's branches and words (Miro's near-black) were invisible on the dark canvas; so were a table's explicit dark rules and words | `theme_mode`'s rule, as every other ink: kept when it reads, lifted just enough when not, words inked for the paper under them (a cell's or node's fill over the frames that hold the item). Light mode unchanged | `widgets.rs` (`dark_ground`, `ink_on`) |
| Inspector CSS | `STRUCT_CSS` beside `CSS`, and a dead `:has(> .velm-inspect-num)` rule | Folded into `CSS`; the dead rule replaced by the working `.velm-inspect-cell` rules | `web/inspect.js` (CSS only) |
| `?debug=0` | Showed the raw status line (any `debug` counted) | Means off, as `viewer.js` already read it | `web/status.js` |
| **"Exported" for a file nobody kept (QA-2, Velm's half)** | "Exported X." whenever a download link was clicked, which no browser confirms — in OBC's Tauri app the download is dropped and the board still said it | `saveFile` answers `'saved'` (the host said so), `'cancelled'` or `'handed'` (a download: nothing comes back), and throws when the host says the save failed. "Exported X." / "Backed up to X." only for `'saved'`; nothing for a cancel or a plain download (or only the picture-placeholder note); a failure says "Could not save X: <the host's reason>." The Chromium file picker was weighed and left out: it must open inside the click, before a PNG is drawn, and Chromium creates or empties the chosen file as it is picked | `web/export.js` (`saveFile`, `outcomeSentence`, `failedSentence`) |
| A failure looked like any other message | One toast style for "Exported" and for "could not" | `say(doc, words, 'error')` marks the line (`data-velm-tone`); the toast wears the error card's "!" badge, is read out assertively and stays 10 s. Export, history and Miro-import failures use it | `web/export.js`, `web/tools.js`, `web/status.js`, `history.js`, `import.js` |
| The same message twice was shown once | `status.js` ignored a write equal to the last one, so a second identical export or tool notice made no toast | Every write after boot is a message | `web/status.js` |
| The menu's own download rows | *Download as SVG / spreadsheet* (shown only without `export.js`) went straight to `<a download>` and said "Downloaded" | The same `velm:save-file` protocol and wording as the dialog, so a `files: "host"` host saves them too | `web/tools.js` |
| **Menu Copy did not reach the clipboard** | Menu *Copy* / *Cut* filled only the tab's clipboard, so a ⌘V afterwards pasted whatever the system clipboard held from elsewhere | They raise a real `copy` event, as ⌘C does, so `pictures.js` writes the words and the page's marker; *Cut* then cuts as before. A stale DOM selection in the caret's hidden field (which took a script's copy) is cleared first | `web/tools.js` |
| Hooks for VP-ARRANGE and VP-VIEW | — | `chrome.js` `addViewAction` (view-island toggle, first as on the Mac, `aria-pressed`, `refreshViewActions`) and `addZoomAction` (zoom-menu row after *Zoom to fit*, greyed with a reason); `tools.js` rows carry `data-row`, `velmMenuExtras(menu, target, model, {close})` before placement, and a `velm:snapping` event; `clip.rs` `held`/`hold`/`generation` for the clipboard shared by tabs; `ICONS.minimap` | `web/chrome.js`, `web/tools.js`, `clip.rs`, `web/icons.js` (+ its generator list) |
| **Every script in every widget (QA-4)** | Widgets measured their words with the bare engine, so only *drawn* labels asked velmd for a face: a chart's words (never drawn) never did, and a chart whose only Thai was a category kept its axis band sized around NO GLYPH boxes; a widget asked only after its first draw | Widgets measure through `widgets::Shaper` (the engine plus `FallbackRequests`, from `TextLayer::shaper()`): every label a table, kanban, mind map or chart measures asks once, on the frame it is first laid out; the caret's press-time layouts use it too. A face landing drops every widget layout (VA's `velm_font_add`), so each is measured again with it. `velm_widget_font_report()` gives, per kind, the labels measured and how many lack a glyph — the only way to see a chart's words | `widgets.rs`, `widgets/shaper.rs` (new), `caret.rs`, `caret/widget.rs`; VA's one token in `lib.rs` |

`velm_escape` no longer parses `velm_caret_report`: `caret::gesture_cancel` answers whether a
drag was in flight. VF2's four `#[allow(dead_code)]` are gone.

## Tests

Final run, on the last bundle (`scripts/build-web.sh`):

| Command | Result |
|---|---|
| `cargo clippy --locked --target wasm32-unknown-unknown -p vellum-web -- -D warnings` | clean |
| `cargo clippy --locked -p vellum-web --all-targets -- -D warnings` | clean |
| `cargo test --locked -p vellum-web` | 160 pass (`widget_fonts` 2 new) |
| `cargo test --locked --workspace --no-fail-fast` | 3,133 pass, 1 fail: `vellum-render` `glass_budget::the_flat_fallback_is_cheaper_than_the_material` (GPU timing reads 0.0 µs on this Mac; fails at HEAD too, VB 16:57) |
| `node --test web/tests/*.test.mjs` | 203 pass, 0 fail, 2 todo (QA-VELM's reproductions of the open QA-5 and QA-6) |
| `node web/tests/tools.e2e.mjs --velmd … --chrome …` | 36/36 |
| `node web/tests/structured.e2e.mjs …` | 17/17 |
| `node web/tests/io.e2e.mjs …` | 14/14 |
| `node web/tests/e2e.mjs …` | all pass |

New browser steps in `web/tests/tools.e2e.mjs`, each with real CDP input:

- Kanban: a card dragged into another column lands there, outlined while held; one ⌘Z puts it back.
- Kanban: Escape mid-drag puts the card back and keeps the board selected; a press off the cards still moves it.
- Table: a column rule takes from its neighbour (width kept, 220/100), a row rule grows its row; one ⌘Z each.
- Zoom readout at an emulated 2× density: two Zoom-outs read 64%, *Zoom to 100%* gives CSS 1 / device 2 (A/B: fails on the old line).
- Eraser: a link fill runs with the eraser armed, answers `busy` mid-sweep, runs after release.
- Cursor: arrow on an empty board and over an item; Right/Bottom/TopLeft/TopRight/Rotate grips; a held resize keeps its arrow; move; marquee; Hand grab/grabbing; Select back; table column and row rules; arrow inside a cell.
- A dialog owns the keyboard: Escape closes Export without leaving the board; Delete and a tool letter there do nothing (A/B: fails without the guard, "left the board for /boards.html").
- Dark: a mind map's ink is light on the dark canvas (2,658 light pixels after, ~0 before).
- Menu download rows without `export.js`: a download says nothing, a cancel nothing, a host's save "Exported board.csv.", a failure "Could not save board.csv: The disk is full." in the error tone, and the tone does not stick.
- Hooks for other modules: the view-island toggle (ordered after the real minimap, rule after, pressed look, flipped from outside), the zoom-menu row (after *Zoom to fit* and the real *Zoom to selection*, greyed with its reason, then run), removal, canvas-menu extras inside the placed menu, the `velm:snapping` events. Test-only names, so the real `board-extras.js` and `arrange.js` rows do not collide with them.
- Selection menu Copy and Cut fill the system clipboard as ⌘C does (the page's marker), so a ⌘V pastes the items; ⌘Z twice restores.
- Every script in every widget (QA-4), on a sidecar velmd (the only kind that serves fonts) with `?token=`: Arabic, Japanese with kana and 🍎 in a table cell, a kanban card, a mind-map node and three chart categories, plus a Thai category in the chart alone. Every widget's measured labels and every drawn block end with no missing glyph; Geeza Pro, Apple Color Emoji, Hiragino Sans and **Ayuthaya** (Thai, asked for by the chart alone) each fetched once; then again from nothing in a fresh dark tab. A/B: before `lib.rs` passed the shaper, the chart kept 3 labels short of a glyph and Thai was never asked for.

`--only <words>` runs just the steps whose name holds the words (for the self-contained ones).

Native: `crates/vellum-web/tests/widget_fonts.rs` — a measured label asks for what Inter lacks, each character once, the kanji with their kana; a second question about the same words asks nothing; asking changes no measurement.

Harness: `tools.e2e.mjs` and `structured.e2e.mjs` send every key as `keyDown` (a `rawKeyDown`
Escape the page leaves alone opens chrome://settings/help in headless Chrome 158 on macOS, VA
18:26) and fail a DevTools command after 90 s, so a stuck page cannot hold `velm-lock.sh`.

New in `web/tests/io.e2e.mjs`: the real Export dialog against a stand-in host — a download
(nothing said), a cancel (nothing), saved twice (said twice), a failure (the reason, `aria-live`
assertive, the "!" badge), then saved (the error tone gone). New unit tests in
`export.test.mjs`: the four outcomes, the sentences, the tone on the line.

## Requests to others (in `coordination.md`)

- **QA-2, VA (protocol.md, shell.js, viewer.js) and REV-VOBC (the host)**: to tell a failed save
  from a cancel, `velm:file-saved` gets an optional `error` (one line, the host's words); the
  shell relays it; `viewer.js` rejects `detail.saving` with it. OBC sends `files: "host"` and
  answers `saved: true` only after the write. Until then a failed save says nothing — never
  "Exported".

- **VA (lib.rs)**: `style_selection` and `transform_selection` should call `caret::settle` and
  `tools::settle_sweep` first. Now that `style::grouped` closes an open group instead of
  refusing, a panel style edit made mid-word ends the caret's group; the words typed after it
  are then written outside any group.
- **Owner of `strokes.rs`** (QA-VELM's QA-3): committed pen ink skipped `theme_mode::on_canvas`
  in dark mode. Fixed by VA at 18:04.
- **VP-ARRANGE**: delete the three `#[allow(dead_code)]` on `clip.rs` `held`/`hold`/`generation`
  once `arrange.rs` calls them.
- **boards.js (VA)**: the grid-view toggle wears the frame glyph, which reads as `#`.

- **VG (or whoever holds `download/paint.rs`)**: pass `text.shaper()` instead of
  `text.engine_mut()` to `WidgetLayer::push`, as `lib.rs` now does, so an exported widget's
  words ask for their faces too; then the bare-engine `From` in `widgets/shaper.rs` goes.
- **VA (lib.rs)**: done — the widget arm passes `self.text.shaper()`.

## Known gaps

- `widgets.rs` `table_slots` sets every cell left-aligned: `TextLayer::queue` takes one anchor
  for both axes, so a centred cell needs a horizontal alignment through the text layer.
- A table, chart, mind map or kanban exports as its outline (SVG/PDF/PNG through
  `vellum-project/src/export.rs`), as on the desktop: documented there as deliberate.
- The debug status line (`?debug=1` only) can keep saying "an empty board" after items are
  placed (lib.rs's self-check).
- Cursor shapes were checked in headless Chrome; WKWebView and WebView2 draw the same CSS
  names, not checked here.
