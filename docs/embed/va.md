# VA: embed mode, theme bridge and library actions

Stream VA makes the web client run inside Open Bot Code (OBC) as a tab. Owned paths:
`web/{index.html, boards.html (structure), boards.js, pictures.js, home.html}`,
`crates/vellum-web/src/{lib.rs, live.rs, push.rs}`, `scripts/build-web.sh`, and the new files
listed below. The host contract is `docs/embed/protocol.md` (for VC and VD). Nothing is
committed: the manager commits. New files are staged by explicit path.

## Done

1. **A reproducible web build.** `scripts/build-web.sh` builds with `cargo build --locked`
   (profile `web`, target wasm32), runs `wasm-bindgen --target web`, and copies the pages,
   `tokens.css` and `fonts/` into `web/dist`.
   - It stops when the wasm-bindgen CLI differs from the crate in `Cargo.lock`. Both are
     0.2.126 today.
   - It asks cargo where the target directory is, because `velm-lock.sh` sets
     `CARGO_TARGET_DIR`.
   - It removes files it wrote last time and no longer writes (listed in
     `web/dist/.bundle-files`).
   - Inter's licence, `fonts/OFL.txt` (SIL OFL 1.1), ships beside the fonts, and the build
     stops if there are fonts without it.
   - VG's `export.js history.js import.js search.js png.js` are optional entries: they are
     copied when present.
2. **Embed mode.** A host frames `boards.html?embed=1`.
   - The token, the API base and the theme arrive only by `postMessage` (`velm:hello` and
     `velm:init`), never in an address or in storage. The e2e test checks this.
   - Trust: only the expected window, only the page's own origin, and a `"null"` origin is
     refused.
   - `embed.js` adds the token only to requests under the API base, and follows a velmd restart
     (a new `velm:init`) without a reload.
   - Sign-in, server addresses and accounts are hidden; `home.html` forwards to the library.
   - The handshake is `velm:ready` / `velm:error {code, fatal}`, and `velm:ready` is sent again
     after a recovery.
   - The framed pages narrow their CSP to loopback (`theme-early.js`).
   - Optional `files: "host"`: exports are handed to the host as `velm:save-file`, with a
     cleaned name and MIME type and a 512 MiB cap.
3. **Theme bridge.** The wasm exports are `set_theme("dark" | "light")`, `current_theme`,
   `set_accent`, `theme_report` and `set_paused`.
   - The canvas follows the host live, with no reload. The dark canvas is `#1A1A1A` (VH's
     `Theme::DARK`), and the accent is the host's colour or tokens.css `--velm-accent`.
   - `theme_mode.rs` keeps desktop ink legible on dark boards (`legible`, `on_canvas`,
     `dark_text`) without changing any stored colour.
   - The first frame paints in the right theme (`theme-early.js` plus sessionStorage
     `velm.theme`).
4. **Library.** Board **tabs** (`shell.js`): one iframe and one wasm instance per board.
   - A tab strip; at most 4 live frames (2 on touch screens), the least recently used given up
     first, never one with unsaved edits.
   - Closing a tab pushes its edits first and asks before losing any. Open tabs come back after
     a reload (`velm.tabs`).
   - Hidden panels use `visibility`, so canvases keep their size.

   Filing is **fully editable** through `POST /api/v1/library`, with If-Match and three tries on
   409 (`filing.js` and `library-ui.js`): new, rename and delete folder; move; star; rename,
   duplicate, delete and restore a board; empty Recently deleted.

   Also integrated:
   - VG's search inside boards: an "Inside boards" group, and a hit opens its board at the item
     (`velm:reveal` when that board is already open).
   - VG's Miro import panel.
   - VB's routes: create, rename, duplicate, purge, empty-trash and search.
5. **Stale texts.** "Read-only" is gone. "Starting…" is replaced within a frame of the module
   loading. An empty board no longer reports "NOTHING PAINTED" in the debug line.
6. **Board details.**
   - The kanban header shows the words being typed (`caret::edited_field`).
   - Pasted words and dropped links go to `velm_paste_text`.
   - ⌘C, ⌘X and ⌘V work on a board (for VF1). The copy writes the words plus an
     `application/x-velm` marker for this page load, and a paste carrying that marker pastes
     the items under the pointer. The new export `velm_selection_text` supplies the words.
7. **VH's visual pass** (`view.rs`, `words.rs`, lib.rs, text.rs, viewer.js):
   - **Zoom in CSS pixels.** The camera keeps counting device pixels, which drawing needs.
     `camera_report` gains a 4th field, the zoom a person reads (world units per CSS pixel,
     Miro's 100% = 1). The search-focus cap (150%) is now in CSS pixels, and an empty board
     opens at a real 100%.
   - **Density changes.** The canvas follows a change of `devicePixelRatio` that fires no
     `resize` (a window dragged to a Retina screen used to stay at 1x and draw soft). Through
     the change, the board keeps its size on the page.
   - **The readout.** `chrome.js` (VWEB, after VH) reads the 4th field, so a 2x screen shows
     267% where it used to show 535%. The e2e fit step asserts the readout at 1x and 2x.
   - **Fit clear of the islands.** Every fit (opening, Zoom to fit / `0`, a search hit) keeps
     the board inside the canvas less the islands' reach on all four sides, plus the desktop's
     2%. `viewer.js` measures the reach from the tokens through a probe element and calls
     `set_fit_inset` before `start` and on resize. The desktop does the same for its docked
     panels.
   - **Whole words.** Auto-fitted text never cuts a word across two lines where a smaller size
     keeps it whole (`words.rs`, used by `text.rs` `resolve_size`). It uses the same break
     rules cosmic-text wraps by (`unicode-linebreak`), so hyphens, spaces and ideographs still
     break. A word too long for its box even at 8px keeps the search's size.
8. **Opening a board from a board, and the host's clock** (VG's two items, 17:28):
   - **Board-open from a tab.** `find.js`'s *All boards* (a hit on another board) and
     *Import from Miro…* (the board it made) raise the cancelable `velm:open-board` event
     through `search.js` `openBoardElsewhere`. In a tab, `embed.js` `installBoardHandoff`
     (installed by `viewer.js`) takes it and posts `velm:open-board {id, title?, item?, find?}`
     to the shell. Before, a tab could only say "This tab cannot open another board by itself".
   - The shell validates it (`embed.js` `readBoardRequest`, `shell.js` `boardOpenTarget`) and
     opens it as a library hit: a new tab with `item` and `find` in its address, or the open
     tab in front with `velm:reveal`. A tab still loading gets its reveal when it says ready;
     `viewer.js` now listens for `velm:reveal` before it posts `velm:ready`. A board the
     library has not listed (an import's) is named by the request's title and the library is
     asked again. The host's own `velm:open-board` takes `item` and `find` the same way.
   - **Clock.** `clock?: "12" | "24"` in `velm:init` and `velm:set-theme` (`embed.js`
     `parseClock`). It rides with the look: `applyTheme` sets `<html data-velm-clock>` or takes
     it away, the shell passes it to every tab in `velm:init` and `velm:set-theme`, and
     `velm:themechange` carries it. Without it, times follow the language: `Intl` with no
     `hourCycle`, which is "else from the locale". `history.js` `clockFrom(document)` reads it.
     The library shows no times of day, so nothing there reads it.
9. **VF2's link cards** (17:39): `viewer.js` mounts `links.js` `mountLinkPreviews` on a board
   that can be edited (a fill is a write), with the API root and, in a host, no token
   (`embed.js` authorises the route). Behind another tab it asks nothing, as the board's
   frames stop: `links.js` waits while `document.hidden`, and `viewer.js` hands it a window
   whose `document.hidden` is also the tab's own `velm:visibility`. `links.js` is in the
   build's page list. `velmReports.links()` reports the loop for the e2e.
10. **QA-VELM's and VWEB's items for VA** (17:50, 17:55):
   - **QA-1, the Velm side.** `boards.html` allows `frame-src 'self' blob:`. WebKit checks a
     tab's `<a download href="blob:…">` against the embedding page's `frame-src` and refused
     it, so an export from a tab saved nothing in WKWebView. QA's
     `QA_STRICT=1 node --test web/tests/qa_export_csp.test.mjs` passes. `protocol.md` §1 says
     so for a host that also sends a CSP header. QA-2 (the shell cancelling the download) is
     the host's: `files: "host"`.
   - **Settle before a panel edit.** `style_selection` and `transform_selection` close a live
     caret and an eraser sweep first (`caret::settle`, `tools::settle_sweep`), as clip.rs does,
     so words typed after a panel change stay in one undo group (VWEB's request).
   - **QA-3** (claimed in coordination.md, 18:02: `strokes.rs` and `shapes.rs` had no owner).
     An item's explicit ink — pen and Miro strokes, connectors, a shape's outline — goes
     through `theme_mode::on_canvas`. On a dark board the pen's `#1A1D1F` used to draw 1.03:1
     on `#1a1a1a`. Theme defaults are left alone. It is the identity in light mode and in
     exports. The e2e draws a real pen stroke and a rectangle whose border is set to
     `#1A1D1F` through the inspector, then reads the screen: both draw rgb(224,227,229) on
     the dark canvas (13.50:1) and keep rgb(26,29,31) in light (15.13:1).
   - **QA-6: nothing pasted or dropped while a board opens is lost.** A tab's `velm:ready`
     goes out after the editing interface is mounted (`viewer.js` loads pictures.js, tools.js
     and inspect.js together and mounts them in one task). Before that, `pictures.js`
     `holdInput(window)`, installed first thing in `viewer.js` `main`, claims a paste outside
     a field and a drop in the capture phase and keeps them (up to 20). Once the board can
     take an edit it hands them back in order: a paste is dispatched again as a
     `ClipboardEvent` carrying a copy of its data, so Miro's import and pictures.js see it as
     they would have; a drop goes to `placeDrop`. Each waits until the previous picture has
     finished sending. What nothing took is said once. On a board that cannot be edited the
     hold says the input was not added, and keeps saying so for later pastes. If the board
     never opened, the hold goes quietly (with a console note). A paste of words that made
     nothing says "Nothing was pasted: the board could not take it." QA's
     `QA_STRICT=1 node --test web/tests/qa_ready_order.test.mjs` still passes.
11. **QA-4, the tab's half: the machine's own fonts** (VNATIVE's 18:29 spec, VB2's routes):
   - `crates/vellum-web/src/text.rs` (claimed 18:34; it had no owner): a `FallbackRequests`
     field; `note` before each block is shaped; `add_face`, which drops every shaped block
     and fitted size so the next frame shapes with the face; and `CanvasDrawer`, the
     `GlyphDrawer` that draws colour glyphs (emoji) with a detached 2D canvas
     (`willReadFrequently`; at most 2048 px a side; straight RGBA for the colour atlas).
   - lib.rs exports `velm_font_wants`, `velm_font_claim`, `velm_font_add` (also drops the
     widgets' caches), `velm_font_failed`, `velm_font_release` and `velm_font_report`.
     `Cargo.toml`: web-sys `CanvasRenderingContext2d` and `TextMetrics`.
   - `web/fonts.js`, mounted by `viewer.js` for every board: the loop in `protocol.md` §7.
   - Verified in the e2e: one sticky each of Arabic, Hebrew, Japanese, Korean, Chinese, Thai,
     Devanagari and emoji. Every block is shaped with no missing glyph, after one list
     request and seven faces (24.2 MB on this Mac: Arial, Devanagari Sangam MN, Ayuthaya,
     Apple SD Gothic Neo, Hiragino Sans, Hiragino Sans GB, and Apple Color Emoji as 0.62 MB
     of metrics). Each sticky has ink, and only the emoji sticky has red (the apple and the
     flag, drawn by the canvas). An empty board asks nothing.
   - **The locale** (VNATIVE 19:08): how Han with no kana or Hangul beside it is drawn
     follows the host's `locale` (new, optional, in `velm:init` and `velm:set-theme`, like
     `clock`), else `navigator.language`. `embed.js` `parseLocale` / `localeFor`; the shell
     passes it to every tab; `viewer.js` hands it to the new export `velm_set_locale` with
     every look and on `languagechange`; the text layer applies it before its first block
     and, when it changes, at the next frame, dropping every shaped block (and the widgets'
     words) so the face the language needs is asked for. `velm_font_report` says the
     language (`lang`).
   - **Exports** (the coordinator, 20:3x; `download/paint.rs` is VG's and VG is inactive, so
     it was given to VA for this change): the export's widget arm passes `text.shaper()`, as
     the screen's does. A widget no screen frame has laid out (off screen, or never shown in
     the tab) is first measured by its export, and a chart's words, which nothing draws, can
     ask for their faces nowhere else. Every widget measurement in the tab now asks (lib.rs,
     paint.rs, caret.rs), so VWEB can drop `widgets/shaper.rs`' bare-engine `From`. Verified
     by the e2e's export run (item 13); see *Open problems* for the first export.
12. **Hooks for VP-VIEW, VP-ARRANGE and VWEB** (18:30 to 18:50): `mod navigate;` and
   `mod arrange;` in lib.rs (the latter after VNATIVE's `pub mod arrange;`); `viewer.js`
   mounts `arrange.js` and `board-extras.js`; `shell.js` raises `velm:tab-message` for
   messages it does not know, exposes `host`, `hosted` and `postToTab`, and loads
   `shell-extras.js`; the build list has their modules and `commands-table.js`; the link loop
   follows Settings ▸ *Fetch link previews* (`velm:link-previews`); `readInit` carries
   `settings: "host" | "page"`. QA-2 (VWEB 18:40): a host's `velm:file-saved` may carry
   `error`; the shell relays it (one line, at most 300 characters) and the tab's
   `detail.saving` rejects with it, so the board says "Could not save X: …". Every
   optional module's mount (find, export, history, import, links, arrange, board-extras,
   fonts) now goes through `mountPart`: one that throws is logged and skipped, and the ones
   after it still mount. Later (19:10 to 19:20): lib.rs's widget arm passes
   `self.text.shaper()`, so every label a table, mind map, kanban card or chart measures asks
   for its face (VWEB's `widgets::Shaper`); and `viewer.js` keeps `mountImport`'s
   `{open, unmount}` as `window.velmImport`, the door the palette's *Import from Miro…*
   opens (VP-VIEW), unless import.js set one itself.
13. **Tests.**
   - `web/tests/fonts.test.mjs` (11): the addresses, what is read from the module and from
     velmd, one list per want and one fetch per face, at most two out, 404/401/403 stopping
     the loop, three tries then given back, a face that is gone, a hidden tab, a module that
     throws. `web/tests/hold.test.mjs` (8): claimed before any other listener with every
     type kept, fields and blank pastes left alone, drops, the order of the release with
     `idle`, the one sentence for what nothing took or what overflowed, refusing, going
     quietly, and an engine that cannot carry data on a made paste.
   - `web/tests/{embed,filing,shell}.test.mjs`: 45 node:test cases (the locale: tags taken
     and refused, the host's before the browser's, `readInit`). New ones cover the clock
     (parse, `readInit`, `applyTheme` setting and removing it), `readBoardRequest`,
     `installBoardHandoff` with VG's `openBoardElsewhere` (taken in a tab, a bad request not
     taken, once per window, not over somebody else's, off frames navigating), and
     `boardOpenTarget`.
   - `crates/vellum-web/tests/theme_mode.rs`: 16 native tests.
   - `crates/vellum-web/tests/view.rs`: 7 native tests (zoom conversion, inset, fit geometry).
   - `crates/vellum-web/tests/words.rs`: 6 native tests with the shipped Inter. One sweeps 13
     widths x 3 heights per text and checks the rule wherever the search cuts a word.
   - `web/tests/e2e.mjs`: a real Chrome with a real WebGPU adapter, driven over CDP. It runs
     against a sidecar velmd on another origin with a token (31 steps, listed in
     `protocol.md` §8). Four are new: QA-3's ink (above); QA-6, where the test server answers
     `tools.js` 3 s late and a paste made in that gap is claimed, held, and becomes a sticky
     after ready, found by velmd's search; QA-4's scripts (above); and the locale: a
     kanji-only sticky drawn as the browser's `en-US` reads it (Chinese, Hiragino Sans GB),
     redrawn in Hiragino Sans when the host's `velm:set-theme` names `ja-JP` (3,053 pixels
     changed), and drawn exactly as at first (0 pixels differ, no face fetched) when a look
     names no locale. The save step also
     checks a cancel (`false`), a failure (rejected with the host's words), a 400-character
     reason (cut to 300), a blank reason (a cancel) and a reason beside `saved: true`
     (ignored). The fit step clicks the real Zoom to fit button at 1x and at an
     emulated 2x. It checks that the board sits inside the inset and under none of the
     islands, that the 4th field is device zoom divided by the ratio, that the density
     change kept the zoom, and the readout. Another step fetches `fonts/OFL.txt`.
   - The board-open step uses the find bar's own controls (⌘F, *All boards*, the words, a
     press on the hit). It checks the new tab's address, its find bar open on the words, then
     the same hit with the board open: its tab comes to the front, gets `velm:reveal` with the
     item, and is not reloaded. Then a board the library has not listed, and malformed requests
     opening nothing.
   - The clock step sends `clock` by `velm:set-theme` and by `velm:init`. It checks the
     attribute on the library, on every tab and on a tab opened afterwards. `history.js`
     formats by it over the language (16:31 in en-US with "24", 4:31 pm in en-GB with "12"),
     and a look without it puts each language back.
   - The link step serves a page on 127.0.0.1 with a title, blurb, `og:image` and icon, and
     pastes its address on a board. velmd fetches all three. The loop asks once and the card
     no longer lacks anything; the card reaches velmd and a flush finds nothing unsaved. The
     loop stands still while its tab is behind another and runs again in front.
   - The export run (`--only export`, one step; with the hosted and standalone runs, 32 steps
     pass): a sidecar velmd serves the bundle and the machine's faces. One page load places a
     table with Arabic in a cell and a chart whose four categories are Japanese kana. A
     second load opens the board at `zoom=1&cx=-60000&cy=-60000`, so neither is ever on its
     screen, and it asks for no face (checked). Then `export.js`'s own `exportPng` (1x on
     white, 1520x320, two tiles), with the widget and block reports read in each tile's draw
     task. The first export measures both widgets' words with NO GLYPHs (12 of the chart's
     labels), and its requests fetch Geeza Pro and Hiragino Sans in two list requests. The
     second measures both and draws every block with no glyph missing; 874 pixels change.
     The pictures were checked by eye too: boxes in the table first, Arabic second. Against a
     build with `paint.rs` put back to the bare engine, the step fails as it should: only
     Geeza Pro is fetched (one list request), as the drawn Arabic asks for it, and the
     chart's Japanese is never asked for.
   - The e2e serves its own copy of the bundle, so another worker's rebuild cannot change it
     mid-run.

New files: `web/{embed.js, shell.js, viewer.js, theme-early.js, filing.js, library-ui.js,
fonts.js}`, `web/tests/{embed,filing,shell,fonts,hold}.test.mjs`, `web/tests/e2e.mjs`,
`crates/vellum-web/src/{theme_mode.rs, view.rs, words.rs}`,
`crates/vellum-web/tests/{theme_mode.rs, view.rs, words.rs}`, `docs/embed/{protocol.md, va.md}`.
Outside my paths: `crates/vellum-web/Cargo.toml` (vellum-io for VG; `unicode-linebreak`
0.1.5, already cosmic-text's), two matching lines in `Cargo.lock`, `resolve_size` and the QA-4
glue in `crates/vellum-web/src/text.rs` (claimed at 18:34), web-sys's
`CanvasRenderingContext2d` and `TextMetrics` features, and the explicit-colour lines in
`crates/vellum-web/src/{strokes.rs, shapes.rs}` (QA-3, claimed at 18:02).
And one line of VG's `crates/vellum-web/src/download/paint.rs` (`text.shaper()`), given to VA
for that change by the coordinator because VG is inactive.

## Next

- REV-VOBC (with VC and VD): send `clock` in every `velm:init` and `velm:set-theme`, from the
  system's 12/24-hour switch (`protocol.md` §4 lists sources; unverified). Sending nothing
  keeps the language's clock. The same for `locale`, but only if OBC has a language setting
  of its own (Electron `app.getLocale()`); without it the tab follows the web view's
  language, which is the system's. Also `error` on a failed save (QA-2).
- Native (routed through the manager): the desktop has the same two defects, a device-pixel
  zoom % and mid-word cuts. `words.rs` `whole_word_size` is pure and can be called after
  `fit_font_size` in `vellum-app/src/text.rs` `fitted()`.
- VC and VD: run the host side against `protocol.md` in WKWebView and WebView2. Every check above
  ran in Chrome.
- Search: re-apply the find words when a hit's board is already open, from the library or
  from a tab. Today the item is only revealed and selected; a new tab gets the words.
- Copying items between two board tabs is VP-ARRANGE's (`arrange.rs` is compiled in;
  `web/arrange.js` was not in the tree at the last build, and the build skips it until it is).
- An export that waits for its faces (the first open problem below). The fix is in VG's
  files, `download/raster.rs`, `download/vector.rs` and `web/export.js`: lay the scope out
  once without drawing (widgets through `text.shaper()`, every block noted), then let
  `exportPng` and the vector path wait, with a time limit, until `fonts.js` has nothing out
  or queued (a `settle()` there, mine). Asked of the manager in `coordination.md`; VA can
  do it if given the files.
- Keep undo history across a tab's eviction or a reload. Today the tabs come back, but undo
  history does not.

## Open problems

- **The first export of words the tab has no face for draws NO GLYPH boxes.** An export now
  asks for every face its words need, but it draws in the same task and the faces land
  after. Seen in the e2e's export run: the first PNG drew the table's Arabic as boxes, and its
  column was measured to them; the second, after the faces arrived, drew it whole. This
  holds for any words not yet on screen in that tab, a sticky's as much as a widget's. On
  screen it heals within a frame of the face; in a file it does not. Fix: *Next*.
- SVG and PDF shape their words with the bare engine (`download.rs:77`,
  `download/points.rs:168`, `download/vector.rs:318`, all VG's), so they ask for no face. What
  that changes in the file (SVG writes `<text>` that the viewer's fonts draw; the PDF embeds
  Inter) is not checked.
- **Not verified in WKWebView or WebView2.** That includes the `tauri://localhost` origin (Velm
  refuses `"null"`), and a `keepalive` fetch with a token on `pagehide`. `velm:flush` is the
  reliable path. QA-4's emoji drawn by a 2D canvas (`measureText`'s bounding box and
  `getImageData`) are verified in Chrome only.
- **QA-4's cost:** a board with all eight scripts loads 24.2 MB of faces into its tab, and
  each board tab holds its own copy. The faces are fetched once per tab and cached by the web
  view (`immutable`).
- **Headless Chrome 158 on macOS opens chrome://settings/help on a `rawKeyDown` Escape** the
  page leaves alone (seen in a probe and in a run); the page goes to the background and its
  frames stop. The e2e sends `keyDown` only, gives every CDP command 90 s, and fails a step
  that finds a browser page in front. Why it happens is not known.
- **`velm:save-file` has not run through a real host here.** OBC's Velm tab answers it
  (REV-VOBC 18:32: Electron tested there; Tauri waits on its save panel). A host that does not
  send `error` yet makes a failed save read as a cancel.
- The standalone library logs a 401 from `/api/v1/whoami` for a signed-out visitor. This is by
  design, and browsers log every 4xx. It also logs a 404 for `/favicon.ico` (offered to VH).
- **The shared tree:** other workers rebuild `web/dist` while tests run. One live run failed this
  way ("tick is not defined"); VF2 confirmed at 17:07 that a build had copied a half-applied
  `inspect.js`. The e2e now serves a private copy.
- The fit inset is the same on all four sides (it keeps the board centred), so a board without
  the tool column (read-only) is fitted a little smaller than it strictly needs to be.

## How to test

```sh
. ~/.cargo/env
cargo install --locked wasm-bindgen-cli --version 0.2.126   # once; must match Cargo.lock
~/Developer/velm-lock.sh scripts/build-web.sh                # → web/dist
~/Developer/velm-lock.sh node --test web/tests/*.test.mjs    # a directory argument fails in Node 22
~/Developer/velm-lock.sh cargo test --locked -p vellum-web       # theme_mode, view, words and the others' suites
~/Developer/velm-lock.sh cargo clippy --locked --target wasm32-unknown-unknown -p vellum-web -- -D warnings
~/Developer/velm-lock.sh cargo clippy --locked -p vellum-web --all-targets   # the native tests; RULES.md wants zero
~/Developer/velm-lock.sh cargo build --locked -p velmd       # a velmd from this tree (needs --sidecar)
~/Developer/velm-lock.sh node web/tests/e2e.mjs --velmd <path to velmd> [--keep] [--headed] [--only hosted|standalone|export]
```

The e2e needs Chrome (it is found at its usual install path, or pass `--chrome`) and Node 22 or
newer. It uses temporary folders only, and `--keep` keeps them along with screenshots. It never
touches a real Velm data folder.
