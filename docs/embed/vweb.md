# VWEB: the web client's pointer, widgets, tools and design system after VF1, VH, VF2 and VG

Worker VWEB, 2026-12-09, from about 17:30. VWEB took over the web-client files of VF1 and VH,
and at 17:50 also VF2's and VG's (`style.rs`, `download/miro.rs`, `caret*`, `clip.rs`, and the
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

`velm_escape` no longer parses `velm_caret_report`: `caret::gesture_cancel` answers whether a
drag was in flight. VF2's four `#[allow(dead_code)]` are gone.

## Tests

| Command | Result |
|---|---|
| `cargo clippy --locked --target wasm32-unknown-unknown -p vellum-web -- -D warnings` | clean |
| `cargo clippy --locked -p vellum-web --all-targets -- -D warnings` | clean |
| `cargo test --locked -p vellum-web` | all pass (`tools_logic` 59, incl. 4 new cursor tests) |
| `node web/tests/tools.e2e.mjs --velmd … --chrome …` | see the last run below |
| `node web/tests/structured.e2e.mjs …` | 17/17 |
| `node web/tests/io.e2e.mjs …` | 13/13 |

New browser steps in `web/tests/tools.e2e.mjs`, each with real CDP input:

- Kanban: a card dragged into another column lands there, outlined while held; one ⌘Z puts it back.
- Kanban: Escape mid-drag puts the card back and keeps the board selected; a press off the cards still moves it.
- Table: a column rule takes from its neighbour (width kept, 220/100), a row rule grows its row; one ⌘Z each.
- Zoom readout at an emulated 2× density: two Zoom-outs read 64%, *Zoom to 100%* gives CSS 1 / device 2 (A/B: fails on the old line).
- Eraser: a link fill runs with the eraser armed, answers `busy` mid-sweep, runs after release.
- Cursor: arrow on an empty board and over an item; Right/Bottom/TopLeft/TopRight/Rotate grips; a held resize keeps its arrow; move; marquee; Hand grab/grabbing; Select back; table column and row rules; arrow inside a cell.
- A dialog owns the keyboard: Escape closes Export without leaving the board; Delete and a tool letter there do nothing (A/B: fails without the guard, "left the board for /boards.html").
- Dark: a mind map's ink is light on the dark canvas (2,658 light pixels after, ~0 before).

## Requests to others (in `coordination.md`)

- **VA (lib.rs)**: `style_selection` and `transform_selection` should call `caret::settle` and
  `tools::settle_sweep` first. Now that `style::grouped` closes an open group instead of
  refusing, a panel style edit made mid-word ends the caret's group; the words typed after it
  are then written outside any group.
- **Owner of `strokes.rs`** (QA-VELM's QA-3, not VWEB's): committed pen ink skips
  `theme_mode::on_canvas` and is invisible in dark mode. Seen in the polish pass too.
- **boards.js (VA)**: the grid-view toggle wears the frame glyph, which reads as `#`.

## Known gaps

- `widgets.rs` `table_slots` sets every cell left-aligned: `TextLayer::queue` takes one anchor
  for both axes, so a centred cell needs a horizontal alignment through the text layer.
- A table, chart, mind map or kanban exports as its outline (SVG/PDF/PNG through
  `vellum-project/src/export.rs`), as on the desktop: documented there as deliberate.
- The debug status line (`?debug=1` only) can keep saying "an empty board" after items are
  placed (lib.rs's self-check).
- Cursor shapes were checked in headless Chrome; WKWebView and WebView2 draw the same CSS
  names, not checked here.
