# VF2: editing structured items in the web client

Tables, kanban boards, mind maps and charts could be placed from a template in the browser, but
nothing inside them could be edited. Pasting an address did not make a link card. This stream
closes both, with the desktop crates and the desktop's own behaviour as the spec. Every edit goes
through the CRDT, and every user action is one undo step.

Tree: `06ee281` plus the working tree of 2026-12-09, about 17:40. Browser checks: Chrome for
Testing 158.0.8127.107, headless, WebGPU, against a standalone velmd with a throwaway HOME and
data folder.

## The gaps, and what closed each

| Gap at `06ee281` | Now (desktop behaviour unless marked) | Where |
|---|---|---|
| A table's cells could not be typed into | Double-click a cell for a caret. The desktop's keys: Tab and ⇧Tab walk the cells in reading order (skipping the covered half of a merge) and stop at the last cell; arrows, Home/End, word and line motion, selection, ⌘A/⌘C/⌘X/⌘V; Escape keeps the words. A click on another cell moves the caret there. Runs (bold spans) survive an edit. One session is one undo step | `caret.rs`, `caret/model.rs` (`write_part`, `step_part`), `caret/widget.rs` (hit test, caret geometry) |
| Kanban: no editing | A caret in a card or a column header. Tab moves down a column and adds a card at the end, and on a header steps across and adds a column at the end; ⌘⌫ removes the card or column the caret is in and lands on its neighbour, with the desktop's refusals ("A kanban board keeps its last column") shown as a toast. The header shows the column's own name, without the count, while it is edited (VA's lib.rs hook) | as above, `edited_field` |
| Mind map: no editing | A caret in a node. Tab adds a child in its parent's style and unfolds the branch, ⌥⏎ folds or unfolds a branch ("Branch folded"), ⌘⌫ removes a branch | as above (`toggle_branch`, `remove_part`) |
| Charts: no editing | Edited in the panel, as there is no field a caret can stand in: type (only the types the data can show), gridlines, every value, category and series name, add and remove categories and series (colours of the other series are kept), and a scatter chart's points | `caret/panel.rs`, `caret/model.rs` |
| No properties for these items | Panel sections. **Table**: size, header rows and columns, the chosen cell's text, B / I, alignment, fill, text colour, font size, column width and row height (or Auto), rows and columns above, below, left, right and removed, Clear text, Reset format. **Kanban**: title, columns (add, rename, move, WIP limit, remove), cards (pick, rename, move up and down and between columns, remove). **Mind map**: layout, branch shape, the chosen idea (rename, add child or sibling, move up, down, in and out, fold, remove). **Chart**: as above. **Link**: native's section (Row, Card or Large, "No preview image fetched yet", Open, Copy link). Locked items grey every row, and say why and how to unlock | `web/inspect.js`, `caret/panel.rs` |
| A pasted address made nothing | `velm_paste_text` (VA's `pictures.js` calls it for a plain-text paste and a dropped link): a lone `http(s)` address makes a link card named by its host, as the desktop's `place_pasted_text` does; up to 280 characters makes a sticky, longer text a text item; blank text makes nothing. It lands at the pointer (or the middle of the view), selected, as one undo step | `clip.rs` |
| Link cards stayed as their host's name | **Filled in from velmd's preview route, as the desktop fills them** (`poll_visible_link_previews` and `apply_link_fetches`). The cards on screen that lack a title, an icon, or a picture their mode draws are asked for (three a tick, six at most in flight, native's dedup key, so once a session). Answers fill gaps field by field and take nothing over, one undo step a batch, and wait while a caret or the eraser holds the undo group. **Not live until VA mounts `links.js`** (see open requests) | `caret/links.rs`, `caret/panel.rs` (`velm_link_wants`, `velm_link_fill`), `web/links.js` |
| Italic table text crashed the tab | Found here: an italic run panicked cosmic-text (no italic face in the bundle), and under `panic = "abort"` that stopped the board. Refused in the panel until VNATIVE fixed `vellum-text` (17:35, a synthetic slant). The refusal is now lifted, and italic is checked in the browser | `vellum-text` (VNATIVE) |
| Paste with a caret up failed ("an edit is already in progress") | Every `clip.rs` write settles the caret and an eraser sweep first (the desktop's `settle()`), then writes through the crate's one undo-group helper, `crate::edit::grouped` | `clip.rs` |

## Exports (all primitives in and out)

`""` means done; any other string is the sentence to show.

- `velm_widget_describe() -> String`: the lone-selected table, kanban, mind map or chart, or the
  selected link cards, as JSON; `null` for anything else, `busy` while a frame holds the viewer.
  Every answer carries `scene`, the selected item it describes. Shapes:
  - table: `rows, cols, header_rows, header_cols, focus {cell: [r, c]}, editable, editing, locked`,
    and for the chosen cell `cell {row, col, text, own {…}, resolved {…}, column, row_size}`
    (`own` is what the cell sets, `resolved` what it shows, so B can be on for a header row
    without claiming the cell set it).
  - kanban: `title, columns [{id, title, count, limit, cards [{id, label}]}]`, `focus {card | column | title}`.
  - mind map: `layout, connectors, nodes [{id: "n:0", text, depth, children, collapsed}]`,
    `focus: "n:3"` (a string), `node {id, text, root, children, collapsed, can_up, can_down, can_indent, can_outdent}`.
  - chart: `type, gridlines, data {shape: "categories" | "points", categories, series [{name, values}]}`.
  - link: `kind: "link", mode, url, provider, has_image, count, locked`.
- `velm_widget_edit(json) -> String`: one `WidgetEdit`, tagged by `op`, stamped with `scene`,
  as one undo step. Ops: `insert_row, remove_row, insert_column, remove_column, column_width,
  row_height, header_rows, header_columns, cell_style, clear_cell, cell_text, reset_cell_style,
  board_title, add_column, rename_column, remove_kanban_column, move_kanban_column, wip_limit,
  add_card, rename_card, remove_card, move_card, add_child, add_sibling, rename_node,
  remove_node, toggle_fold, shift_node, indent, outdent, layout, connectors, chart_kind,
  gridlines, category_name, series_name, value, add_category, remove_category, add_series,
  remove_series, point, add_point, remove_point`. An edit stamped for another item, or with a
  fractional index, is refused.
- `velm_widget_focus(json) -> bool`: which cell, card or node the panel's per-field rows act on.
- `velm_link_mode("link" | "card" | "large") -> String`.
- `velm_link_wants() -> String`: `[{doc: "12@3", url, image}]` for the cards on screen that lack
  something; `[]` on a board this tab cannot write to.
- `velm_link_fill(json) -> String`: a list of `{doc, url, title?, description?, provider?,
  thumbnail?, favicon?}` (the last two are blob hashes); `""`, `"busy"` (offer it again), or the
  reason.
- `velm_paste_text(text) -> u32`: how many items were made.
- `velm_caret_*`: `open_at(x, y)`, `open`, `key`, `claims`, `insert` (words with no key: input
  methods, dictation; VF1's `takeFieldWords` uses it), `selection`, `cut`, `commit`, `report`,
  and `notice` (a take-once queue that `inspect.js` toasts; nothing else may read it).

## Beyond the desktop

The desktop's properties panel describes a widget only by its frame (position, size,
rotation): every structural edit there is a key inside a caret. The panel's Table, Kanban, Mind
map and Chart sections have no desktop control. Each verb calls the widget crate's own tested
API (`vellum-table`, `vellum-flow`, `vellum-mindmap`, `vellum-chart`), so no geometry or rule is
invented here. The Link section is the desktop's.

## Deliberate differences from the desktop

- **A panel edit made while a caret is up settles the caret first**, so the typed words are one
  undo step and the panel's edit another. The desktop has no panel edit to compare with.
- **Show (Row, Card, Large) skips locked cards** and says "Everything selected is locked." when
  nothing else is selected.
- **Link fill, four guards the desktop does not need.** (1) An answer for an address the card
  no longer holds is dropped. (2) Blank words, and "hashes" that are not 64 hex digits, count
  as absent. (3) A fill the board refuses un-asks its cards once, not every time, so a fill
  that keeps failing cannot become a request a tick. (4) It waits while the eraser is *armed*,
  not only while it sweeps, until `tools.rs` exposes the sweep's flag (asked of VWEB).
- **Link previews need velmd in sidecar mode.** The desktop fetches pages itself; a tab cannot
  (CORS), so the fetch is the route's. A standalone velmd answers 404, and the loop stops for
  the session.
- **The mind map's `focus` is a string** (`"n:3"`), where the other widgets use objects.

## How the panel keeps a press on the control it was aimed at

The panel polls every 150 ms and rebuilds when the selection or the widget changed. A
rebuild under a hand loses input, so:

1. **It does not rebuild while a control holds uncommitted input.** An `input` or a composition
   marks the control. Its commit (Enter, Escape, `change`, leaving it) clears the mark. A colour
   swatch is marked when it is opened, because its picker is a window the page does not see.
2. **It does not rebuild while a pointer is held in it.** A press is released by `pointerup`,
   `pointercancel` or a window blur, all caught on the window, or by a pointer that moves with
   no button down.
3. **A press on a stale panel is replayed on the fresh one** by its `data-velm-key`. A button
   is pressed again, and a select is set again if the option still exists and is enabled.
4. Every edit carries the `scene` it was aimed at, and the board refuses one whose item is no
   longer the one selected.

## Tests

| Command | What | Count |
|---|---|---|
| `cargo test -p vellum-web --test structured` | The token model on real `Board`s: every widget's decode and encode, fields, Tab, ⌘⌫ and ⌥⏎ rule for rule against `vellum_app::actions`, every panel op, the descriptions, one undo step per edit or caret session, a no-op that is no step, the stamp, italic as a plain cell format, and the link wants and fill rules | 51 |
| `node --test web/tests/inspect.test.mjs` | The panel's pure helpers: reading a describe, what may be described, stamps, number ranges, card lookup, the idea picker, chart types, openable addresses | 9 |
| `node --test web/tests/links.test.mjs` | `links.js` with a stand-in module, `fetch` and timers: the route address, the dedup key, reading answers, three a tick, six in flight, busy kept and offered again, a refused fill un-asked once, 404/401/403 stop the loop, hidden tab, the token as a header and never in the address | 11 |
| `node web/tests/structured.e2e.mjs --velmd <velmd> --chrome <Chrome with WebGPU> [--dist web/dist] [--keep]` | Real mouse and keys over CDP against a real velmd and the real bundle. The 17 steps are listed below | 17 |

The browser steps:

- The board boots with editing on and the panel open.
- A table is placed from its tool; a double-click types into a cell, Tab moves on, Escape keeps the words.
- *Add row below*, then undo and redo.
- Italic is turned on from the panel and typed into; the board keeps running.
- A kanban board is placed. Words are typed into a card field, then a held press lands both.
- A press on a panel the board has moved past acts on the board as it is now.
- A column is added, named and moved, with one undo each.
- ⌘⌫ on the last column is refused with a toast, with the panel closed or open.
- In a mind map, a child is added, named, folded and unfolded.
- A chart's type, gridlines, a value and a category are changed from the panel.
- A pasted address makes a link card, and Row, Card or Large switches it.
- Link fill: the card asks for what it lacks; a caret or an armed eraser makes it wait; an answer with a real picture in the blob store fills only the gaps; one undo takes it back; redo works.
- `links.js` runs in the page against the real module with the route stubbed. It asks `/api/v1/link-preview?url=…&image=1` once, fills the card, and does not ask again after an undo.
- Pasted words make a sticky or a text item, and blank text makes nothing.
- A locked widget greys its rows, shows the way out, and refuses an edit.

The run fails on any page exception.

Clean at the end: `cargo clippy -p vellum-web --all-targets` (native) and
`cargo clippy --target wasm32-unknown-unknown -p vellum-web`, `cargo build --workspace`, and
`cargo build --target wasm32-unknown-unknown -p vellum-web`.

## Not verified

- **The real preview route.** `links.js` and the fill were run against a stub that answers
  in the route's documented shape, with a real blob for the picture. VB's sidecar-mode route
  was not run, because the test velmd is standalone.
- **Inside Open Bot Code** (its web view) and in WebKit or WebView2. Everything was checked in
  headless Chrome 158 only.
- A native `<select>` popup and the system colour picker (headless Chrome has neither). The rule
  that keeps the panel from rebuilding under an open colour picker (`document.hasFocus`) is
  reasoned, not observed.
- Touch: a double tap gives no `dblclick`, so a tablet has no way to open a caret yet (named in
  `caret.rs`).
- That a board which already holds italic words opens safely. That follows from VNATIVE's fix
  and its tests, but only italic typed in the browser was checked here.

## Known gaps

- **Dragging a kanban card between columns and a table rule to resize** are written
  (`caret::gesture_down / move / up / cancel`, with the drop outline) and inert until `input.rs`
  calls them. This is VWEB's first item.
- `caret/widget.rs` carries copies of `widgets.rs`' measurement for its hit test, until
  `widgets.rs` makes those `pub(crate)` (VWEB's second item). Until then, a change to padding or
  font sizes there must be mirrored here.
- A panel text field commits by index. If a collaborator inserts a row or card in the moment
  between the panel's reading and the commit, the words can land one slot off. The scene stamp
  catches a changed selection, not a changed widget.
- Copy between two board tabs pastes only the words: each tab is its own wasm instance. A
  sketch is in `coordination.md` (VF2 17:07).
- `clip.rs` keeps its own `place` and remap; VG's `vellum_io::paste` holds tested copies it
  could use once vellum-web depends on vellum-io.

## Open requests (in `coordination.md`)

- VA: mount `web/links.js` in viewer.js and add it to `scripts/build-web.sh`. Until then, link
  cards are not filled in in the product.
- VWEB: the four `input.rs` gesture hooks; `widgets.rs` measurement made `pub(crate)`; and
  `ToolState::is_erasing()`.
- Manager: `style.rs` has no owner. VF1's wrapper body still applies. `clip.rs` no longer
  depends on it; `download/miro.rs` is its last caller.

## Files (VF2's)

- `crates/vellum-web/src/caret.rs`: the caret, in items and in widget fields.
- `crates/vellum-web/src/caret/model.rs`: the widget token operations (pure).
- `crates/vellum-web/src/caret/widget.rs`: part geometry, hit testing, and the widget gestures.
- `crates/vellum-web/src/caret/panel.rs`: the inspector exports and the link fill.
- `crates/vellum-web/src/caret/links.rs`: the link wants and fill rules (pure).
- `crates/vellum-web/src/clip.rs`
- `crates/vellum-web/tests/structured.rs`
- `web/inspect.js`: logic and DOM; the CSS blocks are VWEB's.
- `web/links.js`
- `web/tests/inspect.test.mjs`, `web/tests/links.test.mjs`, `web/tests/structured.e2e.mjs`
