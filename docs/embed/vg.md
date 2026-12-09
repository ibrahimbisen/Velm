# VG: export, import, history and find in the web client

The board page in a browser tab now takes a board out, brings one in, goes back in time and
finds words as the desktop app does. The desktop's code is the specification throughout:
`vellum-app` `actions.rs` and `command.rs`, `vellum-export`, `vellum-import`, `vellum-store`.

## The gaps, desktop against web, and where they stand

| Area | Desktop | Web before | Web now |
|---|---|---|---|
| Export formats | PNG, PDF, SVG, CSV, `.velm` backup | SVG and CSV only; the CSV in Miro's columns, not the desktop's | All five. The CSV writes the desktop's columns (`vellum_io::sheet`) |
| Export options | Whole board or selection; PNG 1–4×; background board, white or transparent; PDF fonts | None | All of them. The dialog starts on the selection when there is one |
| Pictures in exports | Drawn or embedded | Placeholders | PNG: drawn by the board's own renderer. SVG: embedded as `data:` URLs. PDF: embedded |
| Large PNG | Tiled under GPU caps | — | Tiles of at most 8192 px a side and 20 MP (`vellum_io::tiles`), stitched in the page |
| Text in an SVG | `font-family="Inter"` alone | The same | A generic stack after the face (`vellum_io::fonts`), so words never fall back to Times. The native writer still needs it (handed on) |
| Find on the board | Content; the first match on typing; select, fit, zoom ≤ 1.5; wraps | Content (`find.rs`), shown but not selected | As the desktop, plus arrival from a search hit (`?find=&item=`) |
| Find across boards | None in the app | Library filtered titles only | `GET /api/v1/search` (velmd): the board's find bar has an *All boards* scope, and the library searches inside boards (VA) |
| History | `History…` in the Board menu (no browser of points) | None | List, save with a name, preview with pictures, and restore as one undo step. The board as it was is kept as a version first |
| Miro import | Board ▸ Import from Miro… (four steps, optional `.rtb`, name, create and paste); ⌘V of a Miro board into the open board | Paste into a new board through the server; no `.rtb` | Both, at parity. A `.rtb` is uploaded once, kept, and names the board |
| Saving a file | The system save panel | `<a download>` | `<a download>`, or `velm:save-file` to a host that saves files itself |
| Board menu | Import with New and Open; Export and History each a group | — | The same order and rules (`order` 12, 40 and 50) |

## How each piece works

### Export

- **The dialog.** `web/export.js` `mountExport` provides the dialog, opened from Board ▸ Export… or by `window.velmExport.open({scope})` (VF1's context menu).
- **The wasm side.** It is `crates/vellum-web/src/download/{vector,raster,paint}.rs`.
- **PNG.** PNG goes through the screen painter pointed at an export camera, in tiles. `web/png.js` writes the file a band of rows at a time through the browser's own zlib, so a 20-megapixel export never holds the whole picture twice.
- **PDF.** A PDF is one page per frame. With no frame it refuses with a sentence, as the desktop does.
- **Pictures.** These come from velmd's blob store by `fetch` and enter the wasm as bytes. In a host the token is null, so the URL carries no token.

### Find

- **On this board.** `web/find.js` works as the desktop's find bar does. Typing jumps to the first match: selected, framed, and zoomed to at most 1.5. Next and previous wrap.
- **Arrival from a search hit.** A board opened from a search hit (`?find=<words>&item=<peer@counter>`) opens the bar on the words, puts the item on screen and selects it. If the item has gone, the bar shows the first match and a sentence saying why.
- **All boards.** This scope calls `GET /api/v1/search` through `web/search.js`. The first Enter marks a row and the second opens it. Off frames, opening means navigating. In a tab, it means the `velm:open-board` window event (VA's forwarding is pending, see below).
- **Wasm exports.** `crates/vellum-web/src/download/reveal.rs` has `velm_reveal_item`, `velm_scene_of` and `velm_select_match`.

### History

- **The dialog.** `web/history.js` `mountHistory`, opened from Board ▸ History….
- **Where versions come from.** velmd keeps an automatic version every 5 minutes while a board changes and keeps the last 20. Versions saved with a name are never pruned.
- **Restore.** A restore sends pending edits first and refuses if they do not arrive. It then saves "Before restoring the version from …" and reverts with Loro's `revert_to` as new operations (`vellum_io::restore`). So every edit stays in the history, ⌘Z undoes the restore in one step, and other devices converge on it.
- **Comparison.** Loro re-creates a deleted item under a new id. `vellum_io::restore::compare` therefore also matches items by content, and a version the board was just restored from reads "This is the board as it is now." with Restore disabled.
- **Times.** The hour is not padded ("4:31 PM", "16:31"). Times follow the language, or the host's 12- or 24-hour choice from `<html data-velm-clock="12|24">` (`clockFrom`; the host side is pending, see below).
- **Wasm exports.** `crates/vellum-web/src/download/points.rs` has `velm_point_open`, `velm_point_put_image`, `velm_point_preview`, `velm_point_restore` and `velm_point_close`.

### Miro import

- **⌘V into the open board.** Handled by `web/import.js` `mountImport`, which listens in the capture phase on `window`, so it sees a paste before the page's other paste handling (`pictures.js`, the board's own paste). It calls `/api/v1/import/convert`, then `velm_paste_board` (`download/miro.rs` and `vellum_io::paste`). The board lands at the pointer, or at the middle when the pointer is off the board. It arrives selected, as one undo step, and is pushed through `/sync`.
- **Board ▸ Import from Miro….** This opens `mountImportPanel`, which the library uses too.
  - It shows the desktop's four steps, each with its *Why?*.
  - An optional `.rtb` goes to `POST /api/v1/archives`. velmd keeps it, so a later import of the same board finds its pictures too.
  - `/api/v1/import/peek` names the board from a matching backup.
  - *Create and paste* calls `POST /api/v1/import?title=`, then opens the new board.

## Contracts other people rely on

- **Mounting.** `mountExport`, `mountHistory`, `mountImport` and `mountFind` take `(mod, mountArgs)`, where `mountArgs` is the viewer's `{canvas, boardId, token, apiBase, blobBase, blobSuffix}` (find uses `canvas`, `apiBase`, `boardId` and `token`).
  - `apiBase` wins over `blobBase`, and `''` means the same origin. API URLs never come from `location`.
  - Each module returns `null` when it cannot work, and each unmount is idempotent.
- **Board menu rows** (`chrome.js` `addBoardAction`), with the desktop's positions as `order`:
  - `import-miro` at 12.
  - `export` at 40, with a rule above.
  - `history` at 50, with a rule above.
- **Window events.**
  - `velm:save-file` is cancelable, with detail `{name, type, blob}`. The host sets `detail.saving = Promise<boolean>`.
  - `velm:open-board` is cancelable, with detail `{id, title, item?, find?}`. Nothing takes it inside a tab yet.
- **Library functions.** `web/search.js` provides `searchBoards`, `renderMatches`, `groupByBoard`, `boardLink` and `openBoardElsewhere`. `web/import.js` provides `mountImportPanel`. VA's `boards.js` calls both.
- **Shared Rust** in `crates/vellum-io`, a pure crate that the wasm client depends on and whose tests run natively:
  - `restore`, `sheet`, `paste`, `tiles`, `media`, `fonts`.

## Verification (2026-12-09, this tree)

- `node --test web/tests/*.test.mjs` runs all 136 tests and they pass. VG's share is 79:
  - png 10, export 20, history 14, import 12, search 10, find 13.
- `cargo test -p vellum-io`: 42 pass. `cargo clippy -p vellum-io --all-targets -- -D warnings`: clean.
- `cargo clippy --target wasm32-unknown-unknown -p vellum-web`: clean. `scripts/build-web.sh` builds the bundle.
- rustfmt ran on VG's files only.
- **`web/tests/io.e2e.mjs`: all 13 steps pass** in Chrome 158 (headless, WebGPU) against a velmd built from this tree, with temp folders only. It covers:
  - The Board menu's order and rules.
  - PNG at 1× and 2× with three backgrounds and the picture drawn.
  - PDF pages, the picture, and fonts only when asked.
  - SVG: well-formed, with the picture inside and the font fallback.
  - CSV and the backup.
  - A selection exported alone.
  - The Export… dialog.
  - ⌘V of a Miro board: selected, one item more.
  - History: keep, wipe, preview (picture, words, sans-serif), restore, the version of now kept, undo and redo.
  - The History dialog: the restored-from version reads as the board now, Restore is disabled, and both clocks work.
  - Find: arrival on a hit, with the item selected.
  - All boards: finding words on another board, with Enter twice opening it with the item selected.
  - Import from Miro… with a `.rtb` attached through the file picker, making a new board, named from the backup, with its picture.
- VA's `web/tests/e2e.mjs` also passes (23 steps). It covers the library search, the import panel and `velm:save-file` with a test host.

**Not verified here:**

- Inside Open Bot Code itself: the real host's save panel, the tab-to-shell `velm:open-board` (not built yet), and the host's clock (not built yet).
- Safari or WKWebView.
- A real Miro clipboard and the 110 MB reference `.rtb` in the browser. The e2e builds payloads in Miro's format, and velmd's converter is `vellum-import`.
- A board near the PNG size caps. Tiling is unit-tested, but the largest run in a browser was a 2× export of a small board.
- Boards with *italic* text crash the web client before any export can run. This is VF2's finding, routed to the vellum-text owner.

## Open items handed to others (details in `coordination.md`, 17:28)

- **VA:**
  - Forward `velm:open-board {id, item?, find?}` from a tab to the shell, for *All boards* and for a board made by Import from Miro…. Until then a framed tab names the board to open from the library.
  - Add `clock?: "12" | "24"` to `velm:init`, applied as `data-velm-clock`.
- **VC and VD:** read the OS 12/24-hour setting and send it as `clock`.
- **Manager, for the vellum-export owner:** the same fallback stack in `svg.rs` (`font_attrs`, the frame title) for the desktop's own SVG export.
- **VB2:** velmd's coming SVG export route can use `vellum_io::fonts::with_font_fallback`.

## How to test

```sh
. ~/.cargo/env
~/Developer/velm-lock.sh scripts/build-web.sh                 # web/dist
~/Developer/velm-lock.sh cargo test -p vellum-io
~/Developer/velm-lock.sh cargo clippy --target wasm32-unknown-unknown -p vellum-web
~/Developer/velm-lock.sh cargo build -p velmd
node --test web/tests/*.test.mjs                               # a directory argument fails in Node 22
node web/tests/io.e2e.mjs --velmd <path to velmd> [--chrome <path>] [--keep] [--headed]
```
