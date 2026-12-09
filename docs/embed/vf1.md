# VF1: canvas tools parity in the web client

Worker VF1, 2026-12-09. Scope: the tool layer of the browser client —
`crates/vellum-web/src/{tools.rs,handles.rs,edit.rs}`, the new pure modules under
`crates/vellum-web/src/tools/`, and the logic and DOM of `web/tools.js` (its CSS belongs to
VH). Baseline: `main` @ `06ee281`. The spec was the desktop's code: `vellum-app`
(`actions.rs`, `snap.rs`, `draw.rs`, `app.rs`), `vellum-ui` (`tool.rs`, `toolbar.rs`,
`command.rs`, `widgets.rs`) and `vellum-shapes`.

## The gaps, and what closed each

Found by reading the desktop's tool code beside the web client's at `06ee281`.

| Gap at `06ee281` | Now (desktop behaviour unless marked) | Where |
|---|---|---|
| The shape tool only made rectangles, though all 41 shapes draw | A shape picker with every `vellum_shapes::CATALOGUE` shape in the desktop's two groups (Basic, Flowchart), search by name (`toolbar::matches`), the desktop's `R` / `O` keys, icons traced from `Shape::outline` (the geometry the board fills), the desktop's labels; a click places 200 × 200, a sweep any box | `tools/catalogue.rs`, `velm_shape_catalogue` / `_search` / `_key`, `velm_set_shape`; `shapePicker` |
| Pen: one width, one colour | Pen, Marker, Highlighter (widths 4 / 10 / 24, alpha 100 / 100 / 40 %); five widths (2, 4, 8, 16, 28); the 24 board colours; ink `#1A1D1F` by default; choosing a kind resets the width; the preview is the committed stroke; the new stroke is selected | `tools/pen.rs`, `velm_set_pen_*`, `velm_tool_settings`; `penPicker` |
| Eraser: objects only, deleted on release | Strokes mode cuts ink and splits a stroke into its pieces (`vellum_ink::Stroke::erase`); Objects mode removes whole items; ⇧ inverts the mode; the size is the pen's width (floor 6); erases live per dab, one undo step per sweep; "Erased N items" | `tools/erase.rs`, `erase_dab` / `finish_erase` in `tools.rs`, `velm_set_eraser_mode`; `eraserPicker` |
| No snapping | *Align objects* (edges, centres, equal spacing) and *Snap to grid* (the drawn grid's step), with dashed guides, on a move, a resize and a create — the desktop's own `snap.rs`, compiled into the client; ⌘ held suspends both | `tools/snapping.rs`, `edit.rs` (move), `handles.rs` (resize), `tools.rs` (create, guides) |
| Three disagreeing undo-group helpers (plus a fourth rescue in `caret.rs`) | One: `tools/undo.rs` `grouped` and `open`, re-exported as `crate::edit::{grouped, open_group}`, used by `edit.rs`, `tools.rs`, `handles.rs` and `caret.rs`. A leaked group is closed and the edit still runs as its own step (the desktop's answer); five tests on a real `Board`. `style.rs` (not VF1's) keeps its own copy: an open request below | `tools/undo.rs` |
| Connectors: the Connector tool only — no ports, no end grips | Four ports on the hovered item (or the lone selection, for a finger); a drag from one draws a connector pinned to that edge; a selected connector wears two end grips, and a dragged end re-attaches to an item or comes free over bare board; both preview as the desktop's pending line, one undo step each; ports stay while the pointer is over the chrome; with a mouse a port is pressed before the resize grips | `tools/wire.rs`, `handles.rs`, `connectable_under` |
| The caret did not blink | 0.5 s solid after the last change, then a 1.06 s cycle — `draw.rs`'s numbers and `f32` maths (VF2 wired it into `caret.rs`) | `tools/blink.rs`, `crate::edit::caret_is_visible` |
| Keys: only the tool letters (and `chrome.js`'s zoom keys); undo, delete and the rest were buttons and menu rows | The desktop's `Command::shortcut` table: ⌘Z, ⇧⌘Z, ⌘Y, ⌘A, ⌘D, Delete and Backspace, ⇧⌘] / ⇧⌘[, ⇧⌘L / ⌥⌘L, arrows nudge 1 (⇧ 10); the tool letters; Escape's ladder (gesture, then selection, then tool); with a caret up only ⌘ chords reach the board (`text_session_owns_keyboard`) | `onBoardKey`, `velm_escape`, `velm_nudge` |
| No pickers | A tool press arms and toggles its picker; pickers open right of the palette; Escape or a click outside closes them; sticky and shape picks close, pen and eraser picks do not; the sticky pack in two columns of 44 px; the More button wears the armed occasional tool | `pressTool`, `openFlyout`, `besidePalette` |
| Menu rows without icons or chords | Rows with icons and the chord each is bound to; *Align objects* / *Snap to grid* as ticked rows (remembered in `localStorage` `velm.snapping`); *Export…* when VG's `window.velmExport` is there | `menuRows`, `buildMenu`, `ROW_KEYS` |
| Typing after placing | A placed sticky, text, shape or frame opens its caret, but nothing gave it the keyboard, so the first words went nowhere. The caret's field now follows the session: focused at the release that opened one, blurred by whatever ended one (a press, Escape, Enter on a title, ⌘Z mid-word) | `onCaretRelease`, `onFieldKeyDown`, `onBoardKey` |
| Words with no key (input methods, dictation, emoji, suggestions) | Taken from the field's `input` / `compositionend` and inserted through `velm_caret_insert` (VF2's proposal) | `takeFieldWords` |

## Deliberate differences from the desktop

Each is also stated in the code where it lives.

- **Click floors in device pixels.** A sweep under 8 px (connector 12 px) is a click, measured
  at the press and carried on the gesture. The desktop's 8 *world units* are 200 device
  pixels at 4 % zoom and nothing at 800 %.
- **Ctrl suspends snapping off a Mac**, where the desktop's `super` modifier would be the
  Windows key.
- **A connector end binds through the item it is dropped on, not the connector lying over
  it** (`hit_test_where` filters before "topmost"; the desktop filters after, so a connector
  over a sticky swallows the end). Ends never bind to another connector or to an item a
  frame has clipped from view.
- **Both eraser modes spare locked items and items a frame has clipped from view**; the
  desktop's stroke eraser cuts locked ink. **A cut stroke's pieces keep its parent and
  style**, where the desktop's become loose top-level strokes.
- **The eraser draws its reach** (a disc): a touchscreen has no cursor and the reach follows
  the Size row. **A sticky previews in its chosen colour**, where the desktop previews every
  note yellow.
- **A click that never left the floor on a port or an end grip changes nothing.** The
  desktop makes a 40 px stub from a click on a port, and re-anchors (or frees) an end on a
  click on its grip.
- **Re-attaching one end keeps a free other end where it was.** The desktop's
  `rebind_connector` re-derives a free stationary end's anchor from the new box, so it
  moves; `wire::rebound` re-pins it (tested).
- **For a coarse pointer the nearer of a port and a grip wins**, because 44 px targets
  overlap; a mouse keeps the desktop's ports-first order.
- **Non-finite pen samples are dropped**, and each eraser dab is pushed to the server as it
  lands (one request in flight), as the caret pushes per keystroke.
- **The sweep's undo group is re-opened if something closed it mid-sweep** (a paste through
  `edit::grouped`), so the rest of the sweep stays one step.
- **Left out, because the desktop's controls do nothing:** the shape picker's *Apply colours*
  (nothing reads it) and *My shapes* (every press says the SVG parser is missing).
- **Reproduced rather than fixed**, so both clients behave alike (fix in `vellum-app` first):
  the grid test reads the guides' axes (a spacing match on x lets the grid move x and stops
  it moving y); a create measures the grid before alignment moved the box; the flowchart
  merge symbol sits in Basic as a second "Triangle".
- **Layout decisions taken with VH:** undo and redo are the palette's last group (the
  desktop's separate island); pickers and the More list open top-aligned with their button
  (the desktop aligns with the palette's top); the snapping switches live on the canvas
  menu (the desktop's View menu has no web counterpart); Cut, Copy and Paste arrive as the
  browser's clipboard events, which `pictures.js` answers (VA), and the rows print their
  chords.

## Tests

- **`crates/vellum-web/tests/tools_logic.rs`**: compiles `src/tools/*.rs` (and the desktop's
  `snap.rs`) natively. 71 tests: blink 4, catalogue 6, erase 6, pen 9, place 6, snap 16
  (the desktop's own), snapping 12, undo 5 (on a real `Board`: a group is one undo and one
  redo step, separate edits stay separate, a leaked group, a group held across calls, a
  failing write), wire 7.
  `cargo test -p vellum-web --test tools_logic`.
- **`web/tests/tools.e2e.mjs`**: the tool layer in Chrome against a real velmd (standalone,
  throwaway data folder), every press and key real input over the DevTools protocol, results
  read from the wasm reports and an SVG / CSV export. 25 steps: the four pickers, placing and
  typing, keyboard undo/redo, `R`/`O`, the sticky pack, pen kinds/width/colour (a 40 %
  highlighter stroke), eraser strokes and objects with one-step undo, the snapping rows and
  their persistence, align objects (and ⌘ suspending it), snap to grid, ports kept over the
  chrome, a port drag and the Connector tool binding both ends, detaching an end, nudge /
  duplicate / delete / lock / unlock / select all, the menus' chords, More tools, the caret's
  blink measured from screenshots, dictation and input-method words, and every popover in
  dark. All 25 pass on Chrome for Testing 158 (headless, real WebGPU adapter, macOS) against a
  fresh `web`-profile build of the tree at 17:18. With the field's three new listeners
  (`onCaretRelease`, `input`, `compositionend`) left unregistered, 14 fail: the first at
  typing into a placed shape, most of the rest because the items they use were never made.
  `node web/tests/tools.e2e.mjs --velmd <velmd> --chrome <Chrome> [--dist web/dist] [--keep]`.
- Not in the repository: a jsdom harness over `web/tools.js` with a fake wasm module
  (101 checks: menus, pickers, keys, pointer state, unmount), kept in VF1's scratch space
  because the web tests use Node's own modules only.

## Not verified

- **Touch.** The coarse-pointer paths (ports nearer-wins, 44 px targets, the double tap, the
  software keyboard rising on placement) were not run on a touchscreen or under touch
  emulation.
- **Real input methods**, iOS dictation and suggestions, and Android (whose soft keyboard
  sends Backspace as key 229, which the field's `input` path does not turn into a deletion).
- **Ctrl as the chord key** (Windows, Linux): the browser runs were on macOS with ⌘.
- **WKWebView and WebView2**, the views Open Bot Code embeds the client in.
- In the browser, resize snapping and frame / text placement were not driven (their logic is
  covered by `tools_logic.rs` and shared with the paths that were).

## Open requests (in `coordination.md`)

- Move `crates/vellum-app/src/snap.rs` to `crates/vellum-project` (both clients include it;
  `vellum-web` does so by `#[path]` today).
- `style::grouped` (used by `clip.rs` and `download/miro.rs`) is the last copy of the undo
  pairing and refuses to run inside a leaked group; owner unassigned. A three-line body over
  `crate::edit::grouped` is suggested there.
- Desktop bugs found while porting, guarded on the web side only: `rebind_connector` moving a
  free end, and the click-on-port stub and click-on-grip re-anchor.
