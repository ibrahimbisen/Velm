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
   - **The readout itself is still VH's.** `chrome.js` must read the 4th field; the one-line
     change was requested in coordination.md at 17:25. Until it lands, a 2x screen shows
     "535%" where a person sees 267%.
   - **Fit clear of the islands.** Every fit (opening, Zoom to fit / `0`, a search hit) keeps
     the board inside the canvas less the islands' reach on all four sides, plus the desktop's
     2%. `viewer.js` measures the reach from the tokens through a probe element and calls
     `set_fit_inset` before `start` and on resize. The desktop does the same for its docked
     panels.
   - **Whole words.** Auto-fitted text never cuts a word across two lines where a smaller size
     keeps it whole (`words.rs`, used by `text.rs` `resolve_size`). It uses the same break
     rules cosmic-text wraps by (`unicode-linebreak`), so hyphens, spaces and ideographs still
     break. A word too long for its box even at 8px keeps the search's size.
8. **Tests.**
   - `web/tests/{embed,filing,shell}.test.mjs`: 37 node:test cases.
   - `crates/vellum-web/tests/theme_mode.rs`: 16 native tests.
   - `crates/vellum-web/tests/view.rs`: 7 native tests (zoom conversion, inset, fit geometry).
   - `crates/vellum-web/tests/words.rs`: 6 native tests with the shipped Inter. One sweeps 13
     widths x 3 heights per text and checks the rule wherever the search cuts a word.
   - `web/tests/e2e.mjs`: a real Chrome with a real WebGPU adapter, driven over CDP. It runs
     against a sidecar velmd on another origin with a token (24 steps, listed in
     `protocol.md` §8). The fit step clicks the real Zoom to fit button at 1x and at an
     emulated 2x. It checks that the board sits inside the inset and under none of the
     islands, that the 4th field is device zoom divided by the ratio, and that the density
     change kept the zoom. Another step fetches `fonts/OFL.txt`.
   - The e2e serves its own copy of the bundle, so another worker's rebuild cannot change it
     mid-run.

New files: `web/{embed.js, shell.js, viewer.js, theme-early.js, filing.js, library-ui.js}`,
`web/tests/{embed,filing,shell}.test.mjs`, `web/tests/e2e.mjs`,
`crates/vellum-web/src/{theme_mode.rs, view.rs, words.rs}`,
`crates/vellum-web/tests/{theme_mode.rs, view.rs, words.rs}`, `docs/embed/{protocol.md, va.md}`.
Outside my paths: `crates/vellum-web/Cargo.toml` (vellum-io for VG; `unicode-linebreak`
0.1.5, already cosmic-text's), two matching lines in `Cargo.lock`, and `resolve_size` in
`crates/vellum-web/src/text.rs` (a file nobody has claimed).

## Next

- VH: read `camera_report`'s 4th field in the `chrome.js` readout (one line, in
  coordination.md). Then add the readout assertion to the e2e fit step; it already prints the
  readout.
- Native (routed through the manager): the desktop has the same two defects, a device-pixel
  zoom % and mid-word cuts. `words.rs` `whole_word_size` is pure and can be called after
  `fit_font_size` in `vellum-app/src/text.rs` `fitted()`.
- VC and VD: run the host side against `protocol.md` in WKWebView and WebView2. Every check above
  ran in Chrome.
- Search: re-apply the find words when a hit's board is already open (today the item is only
  revealed and selected).
- Copying items between two board tabs: needs a selection-to-bytes export in `clip.rs` (VF2).
  Today only the words cross.
- Keep undo history across a tab's eviction or a reload. Today the tabs come back, but undo
  history does not.

## Open problems

- **Not verified in WKWebView or WebView2.** That includes the `tauri://localhost` origin (Velm
  refuses `"null"`), and a `keepalive` fetch with a token on `pagehide`. `velm:flush` is the
  reliable path.
- **`velm:save-file` has no real host yet.** It is only needed if the host's web view drops
  `<a download>`, which is itself unverified.
- **The desktop app's filing push sends no If-Match**, so a desktop write can replace a web
  filing change made in between. This is VB's item 4 and belongs to the owner of vellum-app's
  push.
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
~/Developer/velm-lock.sh node web/tests/e2e.mjs --velmd <path to velmd> [--keep] [--headed] [--only hosted|standalone]
```

The e2e needs Chrome (it is found at its usual install path, or pass `--chrome`) and Node 22 or
newer. It uses temporary folders only, and `--keep` keeps them along with screenshots. It never
touches a real Velm data folder.
