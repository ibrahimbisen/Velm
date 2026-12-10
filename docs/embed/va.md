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
     paint.rs, caret.rs), so VWEB can drop `widgets/shaper.rs`' bare-engine `From`. That
     export still drew before the faces arrived; the wait is QA-12 (item 14).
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
     against a sidecar velmd on another origin with a token (35 steps: 31 in the hosted and
     standalone runs, listed in `protocol.md` §8, and the export run's 4; all passed, 22:02).
     Four are new: QA-3's ink (above); QA-6, where the test server answers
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
   - The export run (`--only export`, 4 steps; QA-12, item 14): a sidecar velmd serves the
     bundle and the machine's faces. The first step writes the board from one page: a frame
     with two stickies, through velmd's Miro import (Arabic and emoji; kanji, kana, Thai and
     emoji), then a table, a chart, a mind map and a kanban board with Arabic, Japanese, Thai
     and emoji in cells, categories, nodes, a column and a card. Every later page is a new
     tab at `zoom=1&cx=-60000&cy=-60000`: it has shown none of it and asks for no face
     (checked). Each export is `export.js`'s own `exportPng` or `exportVector`.
     - The first PNG (whole board, 1x on white, 4490x1310, 10 tiles): every widget label and
       every block drawn with no NO GLYPH, read in each tile's draw task. The export says it
       waited and found no box, and a face for each of the four scripts was fetched before it
       drew. The second PNG is the same picture: 0 of its 4490x1310 pixels differ at all.
     - The first SVG and the first PDF, each from a fresh tab, are byte for byte those of a tab
       that showed every word with all its faces (SVG 3,283 bytes; PDF 735,606 bytes). The PDF
       sets no line as text (no `Tj`) and draws 7 lines as pictures, with 0 boxes in them.
     - With every font request failed as offline (CDP `Fetch.failRequest`), the dialog says
       "Fetching fonts: 0 of 2", the PNG is still saved, and the board says, in the error
       tone: "Exported Export scripts.png. 49 characters in Export scripts.png show as empty
       boxes, because their fonts could not be fetched from the Velm server: ا ب ت ح د ذ ر ع
       ف ق ل م and 37 more."
     - The PNG and the PDF were also checked by eye (the PDF rendered with `sips`).
     - Against the bundle from before the fix (`--dist`, a copy of `web/dist` taken before
       QA-12), the run fails as it should, on what the files show. The first PNG has NO GLYPHs
       in every widget (table 3, chart 24, mind map 6, kanban 8) and 19 in its blocks, and
       in the second 25,638 pixels differ by more than 40 of 255 (30,923 at all). The first PDF sets 6 lines as text its fonts
       cannot draw, and the first SVG's lines are fitted around boxes (it differs from the
       tab's with the faces). Offline, the dialog never says it is fetching fonts, and the
       board says only "Exported Export scripts.png." in the plain tone.
     - `place` waits for `tools.js` to switch editing on before it arms a tool. One run failed
       without that: the board says ready when it has drawn, and a click before editing is on
       places nothing.
   - The e2e serves its own copy of the bundle, so another worker's rebuild cannot change it
     mid-run.
   - At the end it asks Chrome to close (`Browser.close`) before it ends the process, and removes
     its folder with a whole `rmSync` per try (up to 10 s). Chrome's network service wrote into
     the profile after the browser had gone, and four runs left their folders (`ENOTEMPTY`).
     The last full run left none.

14. **QA-12: the first export waits for its faces** (after VA's 20:57 report, the
   coordinator gave VA VG's `download/raster.rs`, `download/vector.rs` and `web/export.js`, VG
   being inactive). Before, an export asked for the faces its words needed but drew in the same task:
   the first PNG of words the tab had not shown drew NO GLYPH boxes, and SVG and PDF asked for
   nothing.
   - `export.js` `prepareGlyphs`, before anything is drawn: the wasm export
     `velm_export_glyphs({scope, format, ask})` (raster.rs) walks the whole scope, every member
     and not only what a tile shows: stickies, shapes, cards, tables, chart categories, mind
     maps, kanban boards. Every character no face in the tab has is asked for at once. Then
     `fonts.js` `settle()` waits until nothing is out, queued or waiting for a retry, at most
     30 s, while the dialog says "Fetching fonts…" or "Fetching fonts: 3 of 7". A face that
     changed under velmd (a 404) is asked for once more within the same 30 s. A second pass,
     which asks nothing, counts what would still be a box (a glyph with id 0 after the tab's
     fallback).
   - PNG: the pass measures widgets as the paint does (`text.shaper()`). A chart's category
     words are asked for and waited on but not counted, because a chart draws no labels.
   - SVG and PDF: the text of every item except frames. Widgets are written there as card
     outlines, as the desktop writes them.
   - PDF (`glyphs.rs` `Pictured`, used by vector.rs): the writer sets Latin-1 in Helvetica, or
     Inter's own glyphs without shaping or bidi when it embeds Inter. A line it cannot set is
     drawn by the tab's engine as a picture at 400 dpi (at most 256 pixels per em and 2
     megapixels), turned with its item and placed where the writer would set the line.
     `line_origin` is the writer's alignment and `valign_offset`; a test pins it to the SVG
     writer for every align and valign. The line's spans are blanked in place, so nothing else
     moves. `velm_export_report()` says how many lines were pictured and how many boxes they
     hold.
   - If boxes remain, the file is still written, and the board says so in the error tone: how
     many characters, the first 12 of them, and why. The reasons: no font on this computer has
     them, they could not be fetched, they took too long, the server does not hand out fonts
     or refused to, the board stopped loading fonts. An SVG keeps its characters, so its
     sentence says that lines with them may break or fit differently.
   - `viewer.js` hands the font loop to `mountExport` and sets `window.velmFonts = { settle }`.
   - Tests: `crates/vellum-web/tests/export_glyphs.rs` (11 native: what is asked once and
     counted, settable lines, the picture's scale, colour and turn, `line_origin` against the
     SVG writer, a PDF whose shown strings are only the Latin line, a selection, a tab with no
     face at all), `web/tests/fonts_settle.test.mjs` (23: `settle`'s reasons, a cancel,
     `prepareGlyphs`, the order in `exportPng` and `exportVector`, the sentences), and the
     e2e's export run (item 13), which fails against the bundle from before the fix.
15. **A pictured PDF line keeps its words: selectable, searchable, copyable** (the manager's
   request after QA-12; claimed in `coordination.md` at 22:31 and 23:35). In the shared export
   code, so the desktop has it too.
   - One door: `vellum_project::pictured::pdf(source, engine, scope, options)` (new
     `crates/vellum-project/src/pictured.rs`, moved from `vellum-web/src/glyphs.rs`) pictures the
     lines the writer cannot set, with the engine's faces, and writes the file. The tab
     (`download/vector.rs`) and the desktop (`vellum-app` `actions.rs` `export_vector`, PDF
     branch only) both call it. The desktop used to write `?` for every character past Latin-1
     (it embeds no face, so Helvetica); it now pictures those lines with the machine's faces. A
     board the writer can set whole comes out byte for byte as before.
   - The writer (`vellum-export` `pdf.rs`, *Words drawn as pictures*; `text.rs`
     `TextLine::pictured`, `PicturedLine`, `Cluster`) sets each pictured line's words over its
     picture as invisible text (rendering mode 3). The fonts are Type 3 with glyphs that paint
     nothing. Each glyph declares a box (`d1`): its width by the font's ascent and descent. The
     encoding is one byte a code, 254 codes a font. `/ToUnicode` is UTF-16, and glyph names
     follow the Adobe Glyph List. Glyphs go in drawn order, and each cluster's width is shared
     between its characters. Positions are corrected with `TJ`, so every glyph is within half a
     thousandth of an em of its place. Each line is a `/Span` marked-content sequence of its
     own. The page stream is otherwise untouched.
   - Direction: a cluster that reads right to left (its bidi level from the shaper, now
     `vellum-text` `PlacedGlyph::level` and `LaidOutLine::right_to_left`) is written with its
     characters reversed, so a reader turning the run round gets them in order. That covers an
     Arabic letter and its marks, lam-alef, and `❤️` or `👋🏽` among Arabic words. In a
     document with right-to-left words, a line with no letter, or with letters of both
     directions, starts with U+200E or U+200F at its left edge with no width.
   - Found on the way: set text was drawn at its size times the page scale squared (since 1.0.0),
     so it was half size on a frame twice A4's long side. It is now its size on the page.
   - Tests: `vellum-export` `src/pdf.rs` (codes, widths, reversal, marks, a document with and
     without right-to-left words) and `tests/pdf_words.rs` (9). The latter reads every line back
     through a PDF reader written for the tests (`tests/pdf_reader/`, modelled on poppler's
     reading order). Each character must be within half a thousandth of an em of where the
     picture shows it, and removing the words must leave each page's operations and objects as
     they were. `vellum-project` `tests/pictured.rs` (14) runs the desktop's engine and a tab's
     for Arabic, Hebrew, an Arabic year, Japanese, Thai, emoji, emoji among Arabic, Latin
     ending Arabic, and Arabic in Latin. It checks each cluster's direction against the shaper,
     reads every line back, compares the page stream and the pictures with a file written
     without words, and covers a selection, a line with no face at all, a byte-identical Latin
     board, and the desktop's own sequence from a board. `vellum-web` `tests/export_glyphs.rs`
     keeps the tab's 3 font-request tests. The e2e export step now also checks that the browser's
     PDF has an invisible line over each picture and that every character of the stickies is in
     its `/ToUnicode`.
   - Measured in three real readers, on the tests' files and the browser's own PDF
     (`web/tests/pdf_words.swift` for PDFKit, `pdf_words_pdfium.py` for PDFium,
     `pdf_words_pdfjs.mjs` for pdf.js):
     - PDFKit (Preview, Safari, WKWebView) reads every line as typed, including emoji among
       Arabic and both mixed lines; find and select work.
     - PDFium (Chrome, Edge) reads every line as typed, except an emoji past the BMP among
       right-to-left words.
     - pdf.js (Firefox) reads Arabic, Hebrew, the year, Japanese, Thai and the emoji line as
       typed, but leaves out zero-width joiners. Open problems lists the rest.
     - Each picture renders to the same pixels with and without its words (CoreGraphics, 0
       pixels differ in 13 pairs, every page inked).
     - pdftotext (poppler) is not installed here and was not run.

16. **A hidden board gives its GPU memory back** (REV-VOBC 23:10; the manager at 01:12; claimed
   in `coordination.md` at 01:17 and 01:52). New `crates/vellum-web/src/rest.rs`.
   - Hidden means the host says so (`velm:visibility`, which `viewer.js` hands to `set_paused`;
     the library shell says it to a board tab behind another one) or the page is hidden
     (`document.hidden`). Time is counted from when the board was first hidden.
   - After **2 s** hidden the board **rests**. The surface is configured at 1×1, so the browser
     lets the canvas's buffers go. The 4x multisampled target and every glyph atlas page are
     destroyed, and the canvas is hidden with CSS.
   - After **60 s** it **sleeps**: every picture texture is destroyed, and the picture layer
     forgets them (`ImageLayer::forget_all`). Each is fetched and decoded again when it is next
     drawn.
   - **Shown again**, the first frame is drawn at once, in the task that hears of it
     (`draw_now`), not at the next animation frame. `frame()` wakes the board first: it
     measures the canvas again (the window may have changed size while hidden), configures the
     surface, and makes a new MSAA target. The glyph pages fill again from the bitmaps the text
     engine still holds. The canvas is shown with that frame.
   - **Destroyed, not dropped.** wgpu's web backend does nothing when a texture is dropped, so
     the texture stays on the GPU until the page's garbage collector reaches its handle. The
     same fix is applied everywhere a texture was let go:
     - `TextureManager`'s remove, eviction, clear and detail swap (`vellum-render`
       `texture.rs`);
     - the new `GlyphAtlas::release` (`atlas.rs`);
     - the MSAA target on every resize (`Msaa` in `lib.rs`);
     - the boot self-check's target, samples and read buffer;
     - each PNG export tile's target, samples and read buffer (`download/raster.rs`).
   - Guards:
     - A resize while resting only records the size; the canvas stays 1×1.
     - An export drawing with pictures it uploaded keeps them: the sleep waits
       (`download::holds_pictures`).
     - A step that finds the board in use is tried again 1 s later.
   - What stays:
     - the wasm memory, which never shrinks;
     - the layouts and the glyph bitmaps, which are wasm memory;
     - the renderer's instance buffers. These are sized by one screenful, not by the board, and
       giving them back would need a new `vellum-render` API.
   - Hooks, only with `?debug=1`: `velmReports.gpu()` (`gpu_report`: rest state, canvas, MSAA,
     glyph pages, pictures) and `velmRestDelays(rest, sleep)` (`set_rest_delays`).
   - Tests:
     - `vellum-render` `tests/pixels.rs`
       `released_glyph_pages_and_pictures_come_back_and_draw` (on the GPU, twice round).
     - The e2e step *a hidden board gives its GPU memory back*, in two parts:
       - Behind another tab: a glance (300 ms) gives nothing back. Longer, the board rests
         (canvas and MSAA 1×1, no glyph page, the canvas hidden; pictures kept), and it is
         drawn again when its tab comes back.
       - Velm hidden by its host (`velm:visibility`, as OBC does), with the delays shortened:
         it rests, then sleeps (no picture). A resize while asleep neither sizes nor wakes it.
         Shown again, it is drawn in the task that hears of it, at the window's new size
         (1.4 to 2.3 ms in three runs, from the message to the canvas shown with its frame). Its
         picture comes back: 37,112 of 37,112 pixels, and 0 of 975,360 pixels differ from the
         screenshot taken before it was hidden.
   - Measured.
     - Chrome: the e2e, 1280×762 at 1x, with three board tabs open. Alpha is the board in
       front; the other two have been resting for a while. Figures are MiB of `footprint` of
       Chrome's GPU process:

       | | library only, no board yet | Alpha awake | resting | asleep | shown again |
       |---|---|---|---|---|---|
       | whole process | 70 | 195 | 145 | 120 | 217 |
       | `(graphics)` | 24 | 104 | 73 | 63 | 133 |
       | IOSurface | 16 | 40 | 21 | 7 | 34 |

       The boards add 125 MiB, and hidden gives back 75 MiB of it (60%). What stays is about
       15 MiB per open board: its WebGPU device, pipelines and buffers. "Shown again" comes
       after the window was resized twice, so it is not the same state as "awake". In an
       earlier run without the baseline: 213, 174, 143.
     - OBC (`e2e/velm/run.sh`): the Velm tab visible, hidden 30 s (so resting, not asleep),
       then shown again. MiB from `top`, the median of three samples. The before and after
       runs are separate builds of OBC's changing tree, so compare within a row, not between
       rows.

       | | visible | hidden | shown again | first frame after show |
       |---|---|---|---|---|
       | Electron before: GPU process | 176 | 173 | 170 | 7 ms |
       | Electron after: GPU process | 171 | **128** | 156 | 17 ms |
       | Electron before: whole app | 1095 | 1063 | 1062 | |
       | Electron after: whole app | 1194 | 1112 | 1141 | |
       | Tauri before: WebContent / WebKit GPU | 392 / 53 | 376 / 31 | 394 / 52 | 23 ms |
       | Tauri after: WebContent / WebKit GPU | 395 / 59 | **364** / 37 | 400 / 51 | 26 ms |
       | Tauri before: whole app | 542 | 476 | 515 | |
       | Tauri after: whole app | 565 | 509 | 560 | |

       No frame was drawn while hidden in any run. In WKWebView most of a page's GPU memory
       counts in its WebContent process, not in WebKit's GPU process: OBC's `perf-ram.md`
       has Velm at +70 MiB WebContent and +11 MiB GPU. That is inferred from those figures,
       not checked. So in Tauri the release shows as WebContent: −31 MiB hidden after the
       change, against −16 before.

17. **velmd's PDF route goes through the shared door** (VA's 23:55 request to VB2; VB2 had
   finished, so VA took it at 01:17). `crates/velmd/src/export.rs` writes the PDF through
   `vellum_project::pictured::pdf` with `PdfOptions::new()`, as the desktop and the tab do.
   - A line the writer cannot set (Arabic, Hebrew, Thai, Devanagari, CJK, emoji, and in
     Helvetica anything past Latin-1) is drawn by the server's own shaper as a 400 dpi picture.
     Its words are set invisibly over the picture, so the file can be searched, selected and
     copied. Before this change, velmd set such lines as text its fonts could not draw.
   - Inter is still embedded for words past U+00FF, as the tab does, so Turkish, Polish, Greek
     and Cyrillic stay text. The desktop embeds no face and pictures those lines.
   - stderr says how many lines were pictured, and how many characters no face on the server
     has.
   - Tests in `crates/velmd/tests/sidecar.rs` (`against_the_desktop`, macOS and Windows):
     - The route's PDF is byte for byte the shared door's, with Inter offered.
     - `a_pdf_draws_what_no_font_here_can_set_and_keeps_its_words` puts Arabic, Japanese, Thai
       and emoji stickies next to Turkish and Latin ones. It checks that every pictured line
       has its picture and one invisible text run, that no box is drawn, and that every
       character can be copied. It also checks that the desktop pictures more lines, because
       it does not embed Inter.
     - velmd's whole suite passes: 198, 4 and 38 tests (1 ignored).

New files: `web/{embed.js, shell.js, viewer.js, theme-early.js, filing.js, library-ui.js,
fonts.js}`, `web/tests/{embed,filing,shell,fonts,hold,fonts_settle}.test.mjs`, `web/tests/e2e.mjs`,
`web/tests/{pdf_words.swift, pdf_words_pdfium.py, pdf_words_pdfjs.mjs}`,
`crates/vellum-export/tests/{pdf_words.rs, pdf_reader/mod.rs}`,
`crates/vellum-project/{src,tests}/pictured.rs`,
`crates/vellum-web/src/{theme_mode.rs, view.rs, words.rs, glyphs.rs}`,
`crates/vellum-web/tests/{theme_mode.rs, view.rs, words.rs, export_glyphs.rs}`,
`docs/embed/{protocol.md, va.md}`.
Outside my paths: `crates/vellum-web/Cargo.toml` (vellum-io for VG; `unicode-linebreak`
0.1.5, already cosmic-text's), two matching lines in `Cargo.lock`, `resolve_size` and the QA-4
glue in `crates/vellum-web/src/text.rs` (claimed at 18:34), web-sys's
`CanvasRenderingContext2d` and `TextMetrics` features, and the explicit-colour lines in
`crates/vellum-web/src/{strokes.rs, shapes.rs}` (QA-3, claimed at 18:02).
And one line of VG's `crates/vellum-web/src/download/paint.rs` (`text.shaper()`), given to VA
for that change by the coordinator because VG is inactive. For QA-12 the coordinator gave VA
VG's `crates/vellum-web/src/download/{raster.rs, vector.rs}` and `web/export.js`. For item 15
(claimed at 22:31 and 23:35): `crates/vellum-export/src/{text.rs, pdf.rs, scene.rs, lib.rs}` (no
owner listed); in VNATIVE's files, the `pub mod pictured;` line of
`crates/vellum-project/src/lib.rs`, `export_vector`'s PDF branch in
`crates/vellum-app/src/actions.rs`, and the two fields in `crates/vellum-text/src/layout.rs`.

- **VELM-WIN (2026-12-10, the manager's task).** Windows (first) and Linux by code and
  type-checks only; no Windows or Linux run. `b578528`: `.gitattributes` keeps `*.sh` and
  `Cargo.lock` LF (Git for Windows checks out CRLF by default; bash and the release's awk break on
  it), and `scripts/build-web.sh` reads a Windows target folder (`D:\...` from `cargo metadata`).
  `cargo +1.97.1 clippy -p velmd -p vellum-store -p vellum-link -p vellum-words --all-targets -- -D
  warnings` for `x86_64-pc-windows-msvc` and `x86_64-unknown-linux-gnu`: clean (OBC's toolchain;
  `stable` here lacks those targets). Findings and the ordered checklist for the first real
  Windows run: OBC `docs/rust-migration/status/velm-tab.md` "Windows and Linux". For Linux, the
  board needs WebGPU (`web/viewer.js:579`, no fallback) and WebKitGTK is not known to have it.

## Next

- **Handoff (2026-12-10 03:12, work paused by the manager).** Items 16 and 17 are done; nothing is
  half-edited. In order:
  1. ⌘Q settled 2026-12-10 04:45 (Open problems, first entry): OBC's shell, not Velm.
  2. Measure item 16 in WebView2 (Windows) when a Windows run exists.
  3. No open requests from VA to Velm workers; REV-VOBC 23:10 and VA 01:17 are closed in
     `coordination.md` (VA 03:12). One request to OBC's shell owners (⌘Q in its test input,
     OBC `integration-health.md` VA 04:45).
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
- Search: done 2026-12-10 04:20. A hit on a board that is already open now brings its words
  too (`velm:reveal {item, find}`, `find.js` `arrive`). Unit-tested, and passed in OBC's Tauri
  e2e (WKWebView, 04:39: "measurement", 1 of 12, no reload). The e2e's hosted step checks it
  in Chrome too, not run here (it needs a headed browser for WebGPU).
- Copying items between two board tabs is VP-ARRANGE's (`arrange.rs` is compiled in;
  `web/arrange.js` was not in the tree at the last build, and the build skips it until it is).
- Keep undo history across a tab's eviction or a reload. Today the tabs come back, but undo
  history does not.

## Open problems

- **OBC's Tauri e2e "⌘Q quits in order": not Velm's, cause found (2026-12-10 04:45).** OBC's
  shell turned on Tauri's `unstable` feature at 02:48; every window's web view is then a wry
  child web view, whose `performKeyEquivalent:` always answers NO, so the e2e's injected ⌘Q
  went to the page only and never reached the app menu. Measured with a probe build; the page
  never took the key (with or without a focused text field); A/B runs ruled out overlays and
  the second start, and item 16 plays no part (the key never left the web view). Handed to
  OBC's shell owners (`integration-health.md`, VA 04:45).
- **What a PDF reader makes of words where directions meet is its own doing** (item 15).
  - PDFium turns a right-to-left run round by UTF-16 unit, so an emoji past the BMP among
    Arabic words loses its surrogate pair. It is left out or garbled (`🍎`, `👋🏽`).
  - pdf.js takes emoji for left-to-right letters, so `❤️` or `👋🏽` among Arabic words comes out
    with its characters reversed. It reads a line that is a third right to left wholly right
    to left (`there مرحبا Hi`) and leaves out zero-width joiners. When an Arabic line's leftmost
    letter has a vowel mark, it puts that mark in a text item of its own.
  - Nothing in the file prevents these: pdf.js and PDFKit ignore `/ActualText`, and PDFium
    garbles it (tried).
  - poppler, Acrobat and WebView2's viewer were not run.
  - PDFKit and PDFium copy the direction mark that a line with no letter, or with letters of
    both directions, starts with (in a document with right-to-left words).
- **A pictured line is laid out as a paragraph of its own** (`lay_line`). A wrapped line whose
  own direction differs from its paragraph's, such as a line of only emoji in an Arabic sticky,
  is drawn in its own direction. The canvas may draw it the other way. Not checked.
- **A board that slept fills its pictures in over a moment** after it is shown: each is
  fetched again and decoded, a few a frame (item 16). Only a board hidden for a minute sleeps.
- **A hidden board still holds about 15 MiB of GPU memory** (item 16, Chrome): its WebGPU
  device, pipelines and instance buffers. Giving that back would mean destroying the device
  and building the board's GPU side again on show: an async device request, every pipeline
  compiled again, and every glyph and picture uploaded again. That puts the 150 ms first frame
  at risk, so it is not done. Its wasm memory (layouts, glyph bitmaps, faces) never shrinks.
  Only unloading the tab would free it, and the shell already keeps at most four tabs live.
- **The GPU release is measured in Chrome, Electron and WKWebView (OBC's Tauri shell)**, not
  in WebView2.
- **Widgets in an SVG or a PDF are outlines**, as the desktop writes them, so their words are
  not in those files.
- **Words too small to draw** (under 5 device pixels, drawn as grey bars) are still counted, so
  a PNG at a small scale can name boxes that no picture shows.
- **A face that arrives after the 30 s limit**, while a PNG's tiles are drawn, changes only the
  tiles drawn after it. The toast has already named those characters as boxes.
- The old *Download as SVG* and *Download as spreadsheet* rows (`export_board`, `download.rs`)
  do not wait for faces. They are offered only when `export.js` is not on the page. Restore-point
  previews (`download/points.rs`) still shape with Inter alone.
- **Not verified in WebView2; WKWebView in part.** OBC's Tauri e2e (2026-12-10) ran the
  `tauri://localhost` origin, the handshake, theme, tabs, WebGPU, PNG/SVG export through
  `velm:save-file` and search reveal in WKWebView (`protocol.md` §8). Not run anywhere yet: a
  `keepalive` fetch with a token on `pagehide`; `velm:flush` is the reliable path. QA-4's emoji drawn by a 2D canvas (`measureText`'s bounding box and
  `getImageData`) are verified in Chrome only.
- **QA-4's cost:** a board with all eight scripts loads 24.2 MB of faces into its tab, and
  each board tab holds its own copy. The faces are fetched once per tab and cached by the web
  view (`immutable`).
- **Headless Chrome 158 on macOS opens chrome://settings/help on a `rawKeyDown` Escape** the
  page leaves alone (seen in a probe and in a run); the page goes to the background and its
  frames stop. The e2e sends `keyDown` only, gives every CDP command 90 s, and fails a step
  that finds a browser page in front. Why it happens is not known.
- **`velm:save-file` through a real host: OBC's Tauri shell in test mode only** (PNG and SVG
  reach its save answer, 2026-12-10). Electron's real save dialog and a failed save are not run.
  A host that does not send `error` yet makes a failed save read as a cancel.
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
~/Developer/velm-lock.sh cargo test --locked -p vellum-web       # theme_mode, view, words, export_glyphs and the others' suites
~/Developer/velm-lock.sh cargo clippy --locked --target wasm32-unknown-unknown -p vellum-web -- -D warnings
~/Developer/velm-lock.sh cargo clippy --locked -p vellum-web --all-targets   # the native tests; RULES.md wants zero
~/Developer/velm-lock.sh cargo build --locked -p velmd       # a velmd from this tree (needs --sidecar)
~/Developer/velm-lock.sh node web/tests/e2e.mjs --velmd <path to velmd> [--keep] [--headed] [--only hosted|standalone|export]
# QA-12's proof: the same export run against a copy of web/dist from before a change must fail.
~/Developer/velm-lock.sh node web/tests/e2e.mjs --velmd <path to velmd> --only export --dist <copy of an older web/dist>
# Item 15: the PDF's words. The tests read them back themselves; VELM_PDF_WORDS_OUT keeps the files.
VELM_PDF_WORDS_OUT=<folder> ~/Developer/velm-lock.sh cargo test --locked -p vellum-export --test pdf_words
VELM_PDF_WORDS_OUT=<folder> ~/Developer/velm-lock.sh cargo test --locked -p vellum-project --test pictured
swift web/tests/pdf_words.swift text <folder>/every-script-tab.pdf     # PDFKit; also find, select, sizes
swift web/tests/pdf_words.swift same <folder>/door-tab-0-words.pdf <folder>/door-tab-0-before.pdf
<venv>/bin/python -I web/tests/pdf_words_pdfium.py <folder>/*.pdf      # PDFium (pip install pypdfium2)
PDFJS=<pdfjs-dist>/legacy/build node web/tests/pdf_words_pdfjs.mjs <folder>/every-script-tab.pdf
# Item 16: the GPU release. The e2e's hosted run has the rest step (headed: it needs WebGPU).
~/Developer/velm-lock.sh cargo test --locked -p vellum-render --test pixels released
~/Developer/velm-lock.sh node web/tests/e2e.mjs --velmd <path to velmd> --headed --only hosted
# ...and OBC's memory check, in heavy-lock's e2e lane, from the OBC checkout:
~/Developer/heavy-lock.sh e2e/velm/run.sh <out>            # Electron
~/Developer/heavy-lock.sh e2e/velm/run.sh --tauri <out>    # the Tauri shell (WKWebView)
# Item 17: velmd's PDF route against the desktop's and the shared door's.
~/Developer/velm-lock.sh cargo test --locked -p velmd --test sidecar -- export pdf
```

The e2e needs Chrome (it is found at its usual install path, or pass `--chrome`) and Node 22 or
newer. It uses temporary folders only, and `--keep` keeps them along with screenshots. It never
touches a real Velm data folder.
