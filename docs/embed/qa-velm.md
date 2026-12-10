# QA-VELM: the Velm web client in Open Bot Code's web views

Independent test of the Velm → Open Bot Code integration (2026-12-09). Everything here was run, not
read off: a real WKWebView, Open Bot Code's own Electron binary, a real `velmd` sidecar with a token,
temporary folders only. No product code was changed.

- Machine: Apple M6, macOS 27.0 (26A425), WebKit 22625.1.29.11.26, display 200 Hz, device pixel ratio 1.
  Other agents' builds were running at the same time; times are from a busy machine.
- Bundles and velmd, each copied under `velm-lock.sh` before a run: **`8d14e88…-dirty`** (`web/dist`
  of 18:04, velmd of 17:58: the final runs) and `06ee281…-dirty` (17:38, velmd 17:42: the runs
  before VA's 18:04 fixes for QA-1 and QA-3).
- Open Bot Code: `open-bot-code-rust` as VD left it (velm-tab.md) with REV-VOBC's `clock` (17:32),
  wry 0.58.2, tauri 2.13.0, Electron 45.3.0 (Chromium 156).

## How to run

```sh
# The WKWebView scenario: compiles web/tests/qa_wkdriver.swift (swiftc) into the temp folder.
node web/tests/qa_wkwebview.mjs --velmd <velmd> [--dist web/dist] [--obc <open-bot-code clone>] \
     [--only tauri,vd,ready,io,electron,export,links,loopback,csp,fps] [--keep] [--strict] \
     [--store ephemeral|persistent]
# Bug tests (an open bug is a todo; QA_STRICT=1 makes it fail):
node --test web/tests/qa_export_csp.test.mjs web/tests/qa_obc_tauri_events.test.mjs web/tests/qa_ready_order.test.mjs
cargo test -p vellum-text --test qa_web_glyph_coverage -- --include-ignored
cargo test -p vellum-link --test qa_provider_ip_host -- --include-ignored
# QA-VELM2: two tabs, palette, chords, undo; Rule Zero under kills, corruption and purge; VB2's routes
node web/tests/qa_velm2.e2e.mjs --velmd <velmd> [--dist <a copy of web/dist>] [--only same,stress] [--keep]
cargo test -p vellum-link --test qa_velm2_provider_whatwg
cargo test -p vellum-render --test glass_budget
```

`vd`, `ready` and `electron` need `--obc`. The driver (`qa_wkdriver.swift`) is a WKWebView in a
borderless window at 1 % opacity that ignores the mouse and never activates. It serves the bundle
from a `WKURLSchemeHandler` for `tauri://` (Tauri's macOS origin), copies wry 0.58.2's download
policy (a download is cancelled unless the shell registered `on_download`), answers the file panel,
and sends native `NSEvent`s (mouse, keys, ⌘ chords through `performKeyEquivalent` then `keyDown`,
as AppKit does), a native drop from a private pasteboard, and snapshots; it can answer a path late
(`slow`), to stand in for a slower machine. A user script in every frame reports console errors,
uncaught errors, rejections and CSP violations. Its website data store is non-persistent unless
`--store persistent`, so runs cannot leak state into each other and nothing is written under
`~/Library`. `--keep` keeps the temp folder: screenshots, velmd's data and each velmd's log. Runs:

| Run | What |
|---|---|
| `tauri` | `tauri://localhost`, a host page that speaks Open Bot Code's half of protocol 1 (no `allow`, bare-origin `apiBase`, colours with `raised`, no `files`) |
| `vd` | the same with **Open Bot Code's own host code**: `velm-frame.ts`, `velm-embed-protocol.ts`, `velm-theme.ts` bundled from the OBC clone (`qa_obc_host.ts`) and OBC's real `tokens.css` / `tokens-light.css` |
| `ready` | a paste a set time after a board tab says `velm:ready`, also with tools.js answered 400 ms late (QA-6) |
| `io` | VG's pieces: Miro paste, italic and non-Latin text, export formats through `files: "host"`, a PNG at the caps |
| `electron` | the VD host code in OBC's Electron, with src/main's `codebot-app` protocol, CSP and permission handlers (`qa_electron_main.cjs`), packaged and dev origins |
| `export` | export through `<a download>` with `frame-src blob:` (patched into a private copy on a bundle without it), with and without a download handler |
| `links` | a pasted address becomes a link card that fills itself in through velmd's preview route (the page is served on 127.0.0.1; nothing leaves the machine) |
| `loopback` | `http://localhost:<port>` (Tauri's dev origin) with `files: "host"` |
| `csp` | protocol.md §1's header CSP on every HTML page |
| `fps` | frames per second |

## Results

**WKWebView, `tauri://localhost`: works.** On the 18:04 bundle the one thing still broken in Open Bot
Code's Tauri app is saving an export (QA-2, the shell); QA-1 and QA-3 are fixed and confirmed.

Final runs (18:04 bundle): **60 steps across the ten runs: 56 ok, 0 failed, 4 known bugs reproduced**
(QA-2 in `tauri`, `vd` and `export`; QA-6 in `ready`). `tauri` and `vd` were rerun after a harness fix
that names QA-2 once QA-1 is gone (34 steps: 32 ok, 2 × QA-2). On the 17:38 bundle the same suite
gave 54 ok and 5 known bugs (QA-1 twice, QA-2, QA-3, QA-6).

| Checked in WKWebView | Result |
|---|---|
| Origin | `location.origin` is `tauri://localhost` (never `"null"`), a secure context, WebGPU adapter present |
| Handshake | hello → init → ready in 0.3–0.6 s; the token only by `postMessage`; one init per hello |
| Token hygiene | in no URL, storage or attribute of any frame |
| Theme | light from init; `velm:set-theme` live on the library and on an open board: canvas pixels go 242 (light) and 26 (dark); OBC's `raised` arrives as `--velm-surface-raised` |
| Library | folders (+ dialog), star, move, rename, duplicate, delete, restore, empty Recently deleted: all through the UI, all on velmd |
| Tabs | a card opens a tab (ready in 0.1–0.2 s); `velm:open-board`, `velm:new-board`, `velm:show-library`; 5 boards keep 4 live frames; close |
| Edit | paste → sticky; Shape and Pen by native drags; native double-click → caret; native typing; velmd's search finds the typed word |
| Dark ink | the committed default-ink stroke reads on the dark canvas at 13.5:1 (it was 1.03:1: QA-3, fixed 18:04) |
| Undo | Undo/Redo buttons; native ⌘Z / ⇧⌘Z |
| Search | library *Inside boards* hit opens the board |
| Images | pasted PNG; Image tool by native clicks → WKWebView's open panel → stored by velmd |
| Text | italic and bold italic (from a Miro paste) are drawn slanted, without error; Arabic, Hebrew, CJK and emoji are NO GLYPH boxes (QA-4) |
| Link cards | a pasted address becomes a card; velmd fetches the page; the card shows its title and blurb (snapshot) |
| History | list, save a named version, restore the oldest (board and velmd both), every version kept, the restore undone in one step |
| Flush, visibility | `velm:flush` → `velm:flushed {unsaved:false}`; `velm:visibility false` → 0 frames/s, true → 200 |
| Reload | tabs restored in order, every item kept |
| velmd restart | new port and token, one new init: edits reach the new velmd, the library follows |
| pagehide | an edit made just before the host removes the iframe reaches velmd |
| Export, as OBC ships | WebKit now asks for the download (QA-1 fixed) and wry cancels it (QA-2); the board still says "Exported …" |
| Console | no uncaught error, rejection, CSP violation or crashed web process |

**OBC's own host code (`vd`)**: init carries the theme read from OBC's tokens (`raised` `#242424` /
`#fcfcfc`); OBC switching to light reaches Velm through `watchVelmTheme` → `velm:set-theme`;
`openBoard`, `flush()` (resolves `false`, and velmd already has the edit), `setVisible`, re-init
after a velmd restart: all pass. Export: QA-2.

**Electron (`electron`)**, OBC's session set-up, packaged `codebot-app://app` and dev
`http://localhost:<port>`: **no Local Network Access prompt and no blocked request** — the Velm
iframe's calls to `http://127.0.0.1:<port>` (OPTIONS + GET, `Authorization`) pass; no permission
request or check was raised at all, so `renderer-permissions.ts` refusing subframes does not matter
here. WebGPU works in a hidden window; a paste reaches velmd; `flush()` answers. **An export's
`<a download>` reaches the session** (`will-download` fired; the test saves it to a temp folder,
the app would show Electron's save panel). Chromium logs `Unrecognized feature: 'webgpu'` for the
tabs' `allow` attribute (shell.js); harmless.

**Loopback and CSP**: `http://localhost:<port>` works the same, and there `files: "host"` brings
the SVG's bytes to the host (`velm:save-file`). protocol.md §1's header CSP on every page: no violation.

### VD's open questions

| VD could not verify | Answer |
|---|---|
| WKWebView origin | `tauri://localhost`, secure, not opaque |
| File downloads (export) in WKWebView | Broken twice before 18:04: QA-1 (WebKit refused the blob download: frame-src; **fixed by VA 18:04**) and QA-2 (wry cancels it: no `on_download`; **fixed** by OBC sending `files: "host"`, confirmed 2026-12-10). The `files: "host"` path works in WKWebView for all five formats — that is the fix on OBC's side |
| Electron Local Network Access to 127.0.0.1 | Not a problem in Electron 45.3.0 / Chromium 156 with OBC's set-up: no prompt, no block, packaged and dev |
| The Tauri shim forwarding velm events | By inspection: `RENDERER_EVENTS` holds the three events; main.rs emits them as `codebot://ipc`; the shim forwards every channel; `RENDERER_METHODS` holds the eight methods; the preload's channel names match. Not run (no shell build here). One gap: QA-5 |

### VG's open questions

| VG could not verify | Answer |
|---|---|
| Export downloads | Through a host (`files: "host"`), all five formats work in WKWebView (PNG 2620×1510, PDF, SVG, CSV, `.velm`); through `<a download>` nothing is saved in OBC's Tauri app (QA-2) |
| Very large PNG | the 596-object board at 4×: planned 5,859 × 3,413 ("Smaller than asked: a picture is at most 20 megapixels"); a 1 MB PNG in 2.5–3.4 s; WebContent memory +123 to +154 MB at the peak (177 → 300 MB, 251 → 405 MB in two runs); nothing crashed |
| History restore | passes in WKWebView (see above) |
| Miro paste, realistic payload | built from `docs/02-miro-formats.md` §2 (Chrome's `<meta charset>`, the escaped marker, **unpadded** base64, the full envelope, 13 objects: frame, 3 stickies with HTML/emoji/RTL, link text, ink, a binding connector, preview, embed, image without `.rtb`, a group (type 10), an unknown `shape`, a Quill document): 13 items in 0.6 s, selected, "Imported 13 items from Miro, 1 without their pictures.". A 596-object, 1.27 MB copy: on the board in 0.4–0.8 s, on velmd in 0.6–1.1 s, WebContent +27 to +37 MB. **WebKit's own pasteboard reader** (a native drop from another app's pasteboard, the same reader ⌘V uses, without touching the clipboard): it rewrites the HTML (8,109 → 8,440 characters, drops the `<meta>`) but keeps the `data-meta` span, and the payload decodes to the identical JSON — so ⌘V from Miro will import in the Tauri app |

### Frames per second (WKWebView, 1280 × 800 at 1×, 200 Hz display)

Counted as `GPUCanvasContext.getCurrentTexture` calls in the tab (one per drawn frame), 5 s each;
frame times in ms.

| Board | 18:04 bundle | 17:38 bundle |
|---|---|---|
| empty, idle | 200.2 fps (median 5, p95 6, worst 9) | 199.9 fps (5, 6, 8) |
| 768 items, idle | 197.8 fps (5, 6, 14) | 189.8 fps (5, 7, 18) |
| 768 items, panning every frame | 76 fps (13, 19, 23) | 72.2 fps (13, 20, 26) |

The first measurement of this integration (same-origin iframe ~190 fps, cross-origin 30) holds: the
same-origin tab draws at the display's rate.

## Bugs

| ID | Severity | Status | Owner | Test |
|---|---|---|---|---|
| QA-1 | High | **fixed 18:04**, confirmed in WKWebView | VA | `web/tests/qa_export_csp.test.mjs` (now a regression test); `qa_wkwebview.mjs` runs `tauri`, `vd` |
| QA-2 | High | **fixed**: OBC sends `files: "host"` and saves through its own panel (REV-VOBC, `crates/tauri-shell/src/velm_save.rs`); Velm says "Exported" only after the host saved (VWEB 18:40). Confirmed in WKWebView by VB 2026-12-10 with OBC's own host code (`vd`: one `velm:save-file`, the SVG saved, no WebKit download); the shell's native save panel itself not run here | REV-VOBC + CORE3; VWEB | `qa_wkwebview.mjs` runs `vd`, `tauri`, `export` |
| QA-3 | High (OBC is dark by default) | **fixed 18:04**, confirmed (13.5:1) | VA (took strokes.rs, shapes.rs 18:02) | `qa_wkwebview.mjs` run `tauri` (pixels) |
| QA-4 | Medium | **fixed** (VA 19:00); confirmed in Chrome by QA-VELM2 21:10 (`e2e.mjs`: 8 scripts drawn); export follow-up QA-12 fixed (VA 22:00) | VA; VNATIVE; VB2 | `crates/vellum-text/tests/qa_web_glyph_coverage.rs`; `web/tests/e2e.mjs` |
| QA-5 | Low | **fixed** in OBC (`emit_to_main_window`, the shim listens on its own label); confirmed by QA-VELM2 21:00 | CORE2/CORE3 (tauri-shell) | `web/tests/qa_obc_tauri_events.test.mjs` (now a regression test) |
| QA-6 | Low | **fixed** (VA 19:00); `qa_ready_order.test.mjs` passes with `QA_STRICT=1` (QA-VELM2 21:00); `qa_wkwebview.mjs` run `ready` passes in WKWebView (VB 2026-12-10: a paste from the same task as ready to 600 ms after, with tools.js 400 ms late, always lands) | VA (viewer.js, pictures.js) | `qa_wkwebview.mjs` run `ready`; `web/tests/qa_ready_order.test.mjs` |
| QA-7 | Cosmetic | **fixed** (VB2 18:44); confirmed by QA-VELM2 21:00 against Node's WHATWG `URL` on 62 spellings; the gaps found are QA-8 | VB2 (vellum-link) | `crates/vellum-link/tests/qa_provider_ip_host.rs`, `qa_velm2_provider_whatwg.rs` |
| QA-8 | Cosmetic | **fixed** by QA-VELM2 21:00 | QA-VELM2 (vellum-link `provider.rs`; VB2 inactive) | `crates/vellum-link/tests/qa_velm2_provider_whatwg.rs` |
| QA-9 | Low | **fixed** by QA-VELM2 21:00 | QA-VELM2 (`web/board-extras.js`; VP-VIEW inactive) | `web/tests/qa_velm2.e2e.mjs` step "⌥⌘M … B follows" |
| QA-10 | Medium (a test that measured nothing) | **fixed** by QA-VELM2 20:50 | QA-VELM2 (`vellum-render/tests/glass_budget.rs`, no owner) | `cargo test -p vellum-render --test glass_budget` |
| QA-11 | Low (harness) | **fixed** by QA-VELM2 20:50 | QA-VELM2 (VWEB's and VG's e2e harnesses; both inactive) | `tools.e2e.mjs`, `structured.e2e.mjs`, `io.e2e.mjs` exit 0 and remove their folders |
| QA-12 | Medium | **fixed** (VA 2026-12-09 22:00); verified in Chrome by VA's e2e, which fails against the bundle from before the fix; re-checked by VB 2026-12-10 in Chromium 158 (`e2e.mjs`, the four export steps ok); pictured PDF lines are selectable and searchable since VA 23:55 (`va.md` item 15) | VA (given VG's `download/raster.rs`, `download/vector.rs`, `web/export.js`) | `web/tests/e2e.mjs --only export` (`--dist` an older bundle to see it fail); `crates/vellum-web/tests/export_glyphs.rs`; `web/tests/fonts_settle.test.mjs` |

### QA-1 (fixed 18:04): an export from a board tab saved nothing in WKWebView, and said it did

- **Steps**: Open Bot Code's Tauri app on macOS (or `qa_wkwebview.mjs --only tauri`): open a board,
  Board ▸ Export… ▸ SVG ▸ Export.
- **Expected**: a file is saved (or a save panel appears).
- **Actual (17:38 bundle)**: WebKit reported `frame-src` refusing `blob:` in boards.html; no
  download was ever asked for; the board said "Exported Alpha.svg.". WebKit treats
  `<a download href=blob:>` in a frame as a navigation of that frame, checked against the embedding
  page's `frame-src`, which was `'self'`. A WebKit matrix (main frame / frame / nested frame, with
  and without a user gesture, with `frame-src 'self'` and `'self' blob:`) shows the same rule
  everywhere. Chromium does not apply `frame-src` to a download (Chrome and Electron save).
- **Fix (VA, 18:04)**: boards.html `frame-src 'self' blob:`. In WKWebView the download is now asked
  for — and then QA-2 drops it.

### QA-2: the Tauri shell drops every download, and the board says "Exported"

- **Steps**: `qa_wkwebview.mjs --only tauri,vd,export` on the 18:04 bundle.
- **Expected**: the file is saved (a save panel).
- **Actual**: WebKit asks for the download and the driver applies wry 0.58.2's policy for a shell
  without `WebviewBuilder::on_download` (OBC's tauri-shell sets none): cancelled. Nothing is saved;
  the board says "Exported Alpha.svg.". With a download handler (the `export` run's second half)
  the SVG is saved.
- **Fix (OBC)**: send `files: "host"` in `velm:init` and answer `velm:save-file` with a native save
  panel (Tauri's dialog plugin, then write the bytes) — velm-tab.md already names the gap; or
  register `on_download` with a save panel. **(Velm)**: export.js says "Exported <name>." whenever
  `saveFile` handed the file to `<a download>` (outcome `'download'`), which it cannot confirm; inside
  a host without `files: "host"` that sentence is wrong.

### QA-3 (fixed 18:04): in dark mode, a pen stroke disappeared once it was drawn

- **Steps**: dark theme (OBC's default), Pen, draw, release.
- **Actual (17:38 bundle)**: the committed stroke drew `#1A1D1F` on the `#1a1a1a` canvas, contrast
  1.03:1 (929 stroke pixels of `(26,29,31)` on `(26,26,26)`); `strokes.rs` took the colour without
  `theme_mode::on_canvas`, which only the preview applied. Every default-ink and Miro ink stroke was
  invisible on a dark board.
- **Fix (VA, 18:04)**: explicit colours go through `on_canvas` in strokes.rs and shapes.rs. The same
  WKWebView check now measures 13.5:1.

### QA-4: words in most scripts, and emoji, draw as NO GLYPH boxes in the web client

- **Steps**: paste (or open from the desktop or Miro) a note with Arabic, Hebrew, Japanese, Chinese,
  Korean or emoji. Snapshot in `qa_wkwebview.mjs` run `io`.
- **Expected**: the words, as the desktop draws them.
- **Actual**: `TextEngine::with_fonts(BUNDLED_FONTS)` (Inter Regular + Bold, what vellum-web uses)
  shapes them to glyph 0: Arabic 10, Hebrew 8, Japanese 8, Chinese 4, Korean 6, emoji 2 missing
  glyphs in the test's samples. The desktop's `TextEngine::new` (system fonts too) has all of them on
  this Mac (the reference test). Not lost data — the words are there — but unreadable in the tab.
- VNATIVE (17:55): the engine can take a face at run time; which fonts reach the browser, and how,
  is a decision (the desktop's faces for these samples run from 0.3 MB to 192 MB).

### QA-5 (low): the Tauri shell's "main window only" Velm events reach every window

- crates/tauri-shell/src/main.rs sends `velm:*` with `emit_to(MAIN_LABEL, "codebot://ipc", …)`,
  but the shim subscribes with `__TAURI__.event.listen(…)` (target `Any` by default), and tauri
  2.13's `emit_js_filter` gives every webview's `Any` listeners the event whatever the emit's target
  (`match_any_or_filter`). Chat windows receive `velm:changed` (port, pid, data folder; never the
  token), `velm:open-requested`, `velm:flush-requested`. Nothing reacts today (`useVelmHostEvents`
  checks `mainWindow`). Fix: listen on the webview's own target in the shim, or say so in velm.rs.

### QA-6 (low): a board tab says `velm:ready` before it can take an edit; a paste then is lost silently

- **Steps**: `qa_wkwebview.mjs --only ready` (OBC's host code opens a new board each time and the
  test pastes into the tab a set time after the shell receives the tab's `velm:ready`).
- **Expected**: once a tab says ready, a paste makes an item (or the tab says why not).
- **Actual**: viewer.js posts `velm:ready` as soon as the board has drawn, and only then imports
  pictures.js (the paste listener) and tools.js (whose `set_editing(true)` switches editing on).
  Pasted in the same task as the ready: no listener, nothing made. In the next task, or 100 ms
  after ready with tools.js answered 400 ms late (a slower machine or a cold load): pictures.js
  **takes** the paste (`preventDefault`), the wasm's `velm_paste_text` answers 0 ("this board is not
  editable"), pictures.js ignores the 0, and nothing is made or said. 10 ms after ready on this Mac,
  and 600 ms after with the slow tools.js, the paste lands. No saved data is lost; first seen as a
  flaky `vd` step (the paste "taken", never on velmd, `flush()` then "nothing unsaved" — correctly,
  since nothing had been made).
- **Fix**: post the board's `velm:ready` after the tools are mounted and editing is on (or hold a
  paste until then); have pictures.js leave the event alone, or say so, when `velm_paste_text`
  answers 0.

### QA-7 (cosmetic): a link card for an IP address is named after one octet

- **Steps**: paste `http://127.0.0.1:<port>/page` (run `links`) or `http://192.168.1.20/`.
- **Expected**: no site name, or the address.
- **Actual**: `vellum_link::provider_for` falls back to the label before the last dot: "0", "1".
  The card shows "0" above its title. Shared with the desktop (vellum-link).

### QA-12 (fixed 22:00): the first export of words the tab has not shown draws NO GLYPH boxes

- **Steps**: in a new board tab, with Arabic, Japanese, Thai or emoji in widgets or stickies that
  are not on screen, export a PNG, an SVG or a PDF.
- **Expected**: the words, as the tab draws them on screen.
- **Actual (before)**: the export asked for the faces its words needed but drew in the same task,
  so the first PNG drew NO GLYPH boxes and fitted lines around them; a second export was right.
  SVG and PDF asked for no face, and the PDF writer set those words in Helvetica (`?`) or Inter.
- **Fix (VA)**: before drawing, the export walks its whole scope (`velm_export_glyphs`), asks for
  every face, waits for the font loop (`fonts.js` `settle()`, 30 s, "Fetching fonts…" in the
  dialog), then counts what would still be a box. A PDF line its writer cannot set is drawn by the
  tab's engine as a 400 dpi picture where the line goes. If boxes remain (offline, a failed fetch,
  the time limit, no face on the computer), the file is written and the board says which
  characters and why, in the error tone. Details: `va.md` item 14.
- **Verified (VA, Chrome 158, a sidecar velmd)**: `e2e.mjs --only export`, 4/4. The first PNG of
  a tab that never showed the words has 0 NO GLYPHs in every widget and block of its 10 tiles,
  and is pixel for pixel the second (0 of 4490x1310 differ). The first SVG and PDF are byte for
  byte those of a tab that showed the words; the PDF draws 7 lines as pictures with 0 boxes and
  sets none as text. With every font request failed as offline, the PNG is saved and the board
  says, in the error tone, "Exported Export scripts.png. 49 characters in Export scripts.png show
  as empty boxes, because their fonts could not be fetched from the Velm server: ا ب ت … and 37
  more." Against the bundle from before the fix, the same run fails all three checks: 41 NO
  GLYPHs in the widgets and 19 in the blocks of the first PNG (25,638 pixels of the second
  differ by more than 40 of 255), 6 PDF lines set as text its fonts cannot draw, and offline no
  wait and a plain "Exported …".
- **Left**: widgets in SVG and PDF are outlines (as on the desktop); not run in WebView2. (A
  pictured PDF line can be selected, searched and copied since VA 23:55, `va.md` item 15.)

## Not bugs, noted

- A pen stroke from native drags sent back to back keeps two points: WebKit coalesces the drags of
  one run-loop turn. A test artefact; the driver's `every` spaces events as a hand does.
- The undo history does not survive a reload (as on the desktop across restarts); restore points do.
- Panning a 768-item board every frame: see the fps table; the board stays above 60.
- An earlier "blue line and dots after a shape drag" was the selection outline and a connector port.
- Export's scope defaults to the selection when there is one (the desktop's rule), so a PDF right
  after pasting two stickies is refused with "there are no frames here". Correct; the harness picks
  *Whole board*.
- A link card's fetched title and blurb are not item text (`ItemKind::text`, so no search hit), and
  the SVG and CSV exports carry neither (the card is an empty `rect`, the CSV row has no text). The
  same crates as the desktop; noted for VG.
- The harness waits for a tab's tools (not only its `velm:ready`) before editing, because of QA-6.

## Feature parity: desktop against the web client (in OBC's tab)

Evidence: **WK** = this QA's WKWebView runs; VF1/VF2/VG = their Chrome e2e runs and notes.
yes = there and working; partial = there with a stated gap; no = not in the web client;
n/a = cannot apply to a web page.

**The desktop's 60 commands** (`vellum_ui::Command`): **59 yes, 0 partial, 0 no, 1 n/a** (VB 2026-12-10: the five exports, QA-2 fixed). (VP-ARRANGE closed 17: Save as…, Cut/Copy/Paste between tabs, Bring forward/Send backward, Group/Ungroup, Align ×6, Distribute ×2, Zoom to selection — `vp-arrange.md`. VP-VIEW closed 10 and marked Translucent chrome n/a: Commands…, Minimap, Go to / Set start view, Presentation mode, Settings…, Fetch link previews, Keyboard shortcuts, Documentation, About — `vp-view.md`.)

| Command | Web | Evidence |
|---|---|---|
| New board, Open… | yes | library, `velm:new-board`, `velm:open-board` (WK) |
| Import from Miro… | yes | ⌘V into a board (WK, 13 and 596 objects); the panel with `.rtb` (VG) |
| Save | yes | live sync, `velm:flush`, pagehide keepalive (WK) |
| Save as… | yes | VP-ARRANGE: Board ▸ Save as… and ⇧⌘S, the desktop's dialog; flush, duplicate, name the copy, open it, the board keeps its name (`arrange.e2e.mjs`, checked through `GET /api/v1/boards`); **re-checked QA-VELM2 2026-12-09 21:10**: `arrange.e2e.mjs` re-run on the 20:44 bundle, 30/30 |
| Star this board, Duplicate board, Delete board…, Close board | yes | WK |
| Export PNG, PDF, SVG, CSV, .velm (5) | yes | all five work through `files: "host"` (WK) and in Chrome (VG); OBC sends `files: "host"` and saves them itself (QA-2 fixed; VB 2026-12-10, `qa_wkwebview.mjs` run `vd`) |
| History… | yes | WK |
| Undo, Redo | yes | buttons and native ⌘Z / ⇧⌘Z (WK) |
| Commands… | yes | VP-VIEW: ⌘K, the Board menu, and the library page; all 60 commands from the generated table (held to `Command::availability` in every context), the desktop's word match (plus a fuzzy fallback), runnable rows first, keys, ✓ for toggles, greyed rows with the desktop's reason (`vp_view.e2e.mjs`, real keys, standalone and in a test host against a sidecar velmd; `vp-view.md`); **re-checked QA-VELM2 2026-12-09 21:10**: own run (`qa_velm2.e2e.mjs`): ⌘K, words, Enter in two tabs on one board, light and dark; rows, field, sheet and About ≥ 4.5:1 in both themes; `vp_view.e2e.mjs` re-run 30/30 |
| Find… | yes | find.js (VG) |
| Cut, Copy, Paste (3) | yes | within a board (VF1; paste WK); between two board tabs over a `BroadcastChannel` and the system clipboard (`application/x-velm-items`), between two servers by the clipboard alone; groups with their members (VP-ARRANGE `arrange.e2e.mjs`); **re-checked QA-VELM2 2026-12-09 21:10**: `arrange.e2e.mjs` re-run 30/30 |
| Duplicate, Delete, Select all | yes | VF1; WK |
| Bring to front, Send to back | yes | context menu (VF1); in Arrange ▸ since VP-ARRANGE |
| Bring forward, Send backward | yes | VP-ARRANGE: Arrange ▸ and ⌘] / ⌘[, the desktop's one-step rule, locked items skipped, one undo step (`arrange.e2e.mjs`); **re-checked QA-VELM2 2026-12-09 21:10**: own run: ⌘] / ⌘[ in tab A, one ⌘Z each, tab B follows |
| Group, Ungroup | yes | VP-ARRANGE: ⌘G / ⇧⌘U and Arrange ▸; union box, selection, a real drag moves the members, a grip resizes the box only (as the desktop), one undo step each (`arrange.e2e.mjs`); **re-checked QA-VELM2 2026-12-09 21:10**: own run: ⌘G, ⌘Z, ⇧⌘Z, ⇧⌘U in tab A; tab B follows each; the members never move |
| Lock, Unlock | yes | VF1 |
| Align left / centre / right / top / middle / bottom (6) | yes | VP-ARRANGE: Arrange ▸ and the palette; the selection's box, locked items anchor and stay, one undo step each (`arrange.e2e.mjs`); **re-checked QA-VELM2 2026-12-09 21:10**: own run: Align top from the palette, ⌘Z back in one step, ⇧⌘Z again, tab B follows; A aligning while B distributes at the same moment converges, velmd agrees |
| Distribute horizontally / vertically (2) | yes | VP-ARRANGE: Arrange ▸; equal gaps, outer items stay, one undo step each (`arrange.e2e.mjs`); **re-checked QA-VELM2 2026-12-09 21:10**: own run (the concurrent step above); `arrange.e2e.mjs` 30/30 |
| Zoom in, Zoom out, Zoom to fit, Zoom to 100% | yes | chrome.js menu and keys |
| Zoom to selection | yes | VP-ARRANGE: ⇧⌘2, the selection menu and the zoom menu; greyed with nothing selected, as the desktop (`arrange.e2e.mjs`); **re-checked QA-VELM2 2026-12-09 21:10**: `arrange.e2e.mjs` re-run 30/30 |
| Minimap | yes | VP-VIEW: ⌥⌘M, the palette and a view-island button; 200 × 132 bottom right, hidden under 500 × 360 and while presenting, kept in velmd; a press or drag moves the view (the desktop's is display-only) (`vp_view.e2e.mjs`, real keys, standalone and in a test host against a sidecar velmd; `vp-view.md`); **re-checked QA-VELM2 2026-12-09 21:10**: own run: ⌥⌘M; **QA-9 found and fixed**: a second page on the same velmd did not follow until a reload |
| Properties panel | yes | inspect.js (VF2) |
| Go to start view, Set start view here | yes | VP-VIEW: kept where the desktop keeps it (`library.json` `start_views`, through velmd; not the CRDT); "Start view set", Go back to it or fit, a board opens at it unless its address names a place (`vp_view.e2e.mjs`, real keys, standalone and in a test host against a sidecar velmd; `vp-view.md`); **re-checked QA-VELM2 2026-12-09 21:10**: own run: both from the palette in a dark tab, velmd keeps `[x, y, zoom]`, a reload opens there |
| Presentation mode | yes | VP-VIEW: ⇧⌘P; frames in the desktop's order, fitted; → ← Space Page Up/Down Home End, no wrap; Esc or ⇧⌘P leaves; the desktop's empty-deck sentence; full screen on a page with no host; in a host `velm:presentation` / `velm:end-presentation` and the tab strip hidden (`vp_view.e2e.mjs`, real keys, standalone and in a test host against a sidecar velmd; `vp-view.md`); **re-checked QA-VELM2 2026-12-09 21:10**: own run: ⇧⌘P with no frame says the desktop's sentence (dark); `vp_view.e2e.mjs` re-run 30/30 |
| Settings… | yes | VP-VIEW: ⌘, opens the desktop's Board band (Align objects, Snap to grid, Fetch link previews) kept in velmd beside the desktop's keys; a host that says `settings: "host"` gets `velm:open-settings` and shows them itself (`velm:settings` / `velm:set-setting`, protocol §9); every tab and the host follow a change (`vp_view.e2e.mjs`, real keys, standalone and in a test host against a sidecar velmd; `vp-view.md`); **re-checked QA-VELM2 2026-12-09 21:10**: `vp_view.e2e.mjs` re-run 30/30; across pages see QA-9 |
| Translucent chrome | n/a | a web page cannot draw the system's material: the browser or host composites it. The palette greys the row with that reason (VP-VIEW); **re-checked QA-VELM2 2026-12-09 21:10**: agreed |
| Fetch link previews (switch) | yes | VP-VIEW: in Settings and the palette, the desktop's toasts; off, velmd makes no network request (VB2) and every board stops asking; on again, the loop comes back; *Fill in link cards* fetches off-screen cards too (`vp_view.e2e.mjs`, real keys, standalone and in a test host against a sidecar velmd; `vp-view.md`); **re-checked QA-VELM2 2026-12-09 21:10**: `vp_view.e2e.mjs` re-run 30/30 |
| Align objects, Snap to grid | yes | VF1 |
| Fill in link cards | yes | WK `links` (18:04 bundle): title and blurb from the page, through velmd |
| Keyboard shortcuts, Documentation, About | yes | VP-VIEW: a sheet generated from the command table (only keys the page binds); the desktop's document list, links through `window.open` (the host's `velm:open-link` in a host); About with the version, build and server (`vp_view.e2e.mjs`, real keys, standalone and in a test host against a sidecar velmd; `vp-view.md`); **re-checked QA-VELM2 2026-12-09 21:10**: own run: the sheet and About ≥ 4.5:1 in light and dark; `vp_view.e2e.mjs` 30/30 |

The desktop's submenus (Export, Move to, Arrange, Background colour, Grid, Transparency, Accent
colour, Grid colour, Grid opacity) are covered by the rows above or are preferences the web client
deliberately leaves to the host (boards.js, `SettingsTab::General`).

**Tools, widgets, text, library, sync and theme** (16 rows): **16 yes, 0 partial, 0 no** (QA-VELM2, 21:10).

| Feature | Web | Evidence |
|---|---|---|
| Select, Hand | yes | WK |
| Sticky (pack), Text | yes | WK; VF1 |
| Shapes (41, two groups, search) | yes | WK (shape drag); VF1 |
| Frame | yes | VF1; Miro frames (WK) |
| Pen, Marker, Highlighter | yes | draws (WK, VF1); legible in dark mode since 18:04 (QA-3) |
| Eraser (strokes, objects) | yes | VF1 |
| Connector, ports, end grips | yes | VF1 |
| Image (tool, paste, drop) | yes | WK (open panel, paste) |
| Table, Kanban, Mind map, Chart | yes | VF2 |
| Link cards from a pasted address | yes | WK `links`; VF2 |
| Text: caret, typing, bold, italic | yes | WK: native double-click and typing; bold, italic and bold italic drawn (snapshot). IME composition is handled in tools.js but was not driven here |
| Words in non-Latin scripts and emoji | yes | QA-4 fixed (VA 19:00, VNATIVE, VB2's font routes). **Re-checked QA-VELM2 2026-12-09 21:10** in Chrome against a sidecar (`e2e.mjs` re-run, 31/31): Arabic, Hebrew, Japanese, Korean, Chinese, Thai, Devanagari and emoji drawn, none missing, faces from velmd; Han follows the host's language. Not re-run in WKWebView. QA-12 (the first export of words not yet on screen drew boxes) fixed by VA 22:00; verified by VA's e2e, not re-checked here |
| Library: folders, stars, trash, search inside boards, rename, duplicate | yes | WK |
| Live sync, reload, velmd restart | yes | WK |
| Pictures in exports, large PNG tiling | yes | WK (`io`), VG |
| Light and dark from the host | yes | UI, canvas and ink follow live (WK pixels) |

Together: **75 yes, 0 partial, 0 no, 1 n/a** of 76 (QA-VELM2, 21:10; the five exports VB, 2026-12-10).

## QA-VELM2: independent re-check (2026-12-09, 20:40–21:15)

QA-VELM2 took this file over from QA-VELM (inactive). Nothing below is taken from a worker's
report: each claim was run again on a snapshot taken under `velm-lock.sh` (velmd debug build
20:44, `web/dist` 20:44, `1c6a0d1…-dirty`, with QA-8's fix in the wasm), in headless Chrome 158
with WebGPU, against throwaway velmd data folders. Load average 10–26 throughout (other agents'
builds).

| Run | Result |
|---|---|
| `vp_view.e2e.mjs` | 30/30 |
| `arrange.e2e.mjs` | 30/30 |
| `e2e.mjs` (hosted with a token, standalone; locale, fonts in 8 scripts, restart) | 31/31 |
| `tools.e2e.mjs` (incl. every script in every widget) | 36/36 steps; exited 1 on its own cleanup (QA-11, fixed) |
| `structured.e2e.mjs`, `io.e2e.mjs` | 17/17, all passed |
| `node --test web/tests/*.test.mjs` | 205: 204 pass, 1 todo, 0 fail |
| QA bug tests with `QA_STRICT=1` | QA-1, QA-6, QA-5 (after its fix was found in OBC) pass |
| `cargo test -p vellum-link` (+ `--no-default-features`), `clippy -p vellum-link -p vellum-render --all-targets -D warnings` | pass, clean |
| `cargo test -p vellum-render --test glass_budget` | fails every run before QA-10's fix; 4/4 three runs in a row after, under load |
| **`web/tests/qa_velm2.e2e.mjs`** (new, below) | **19/19** (21:08), exit 0, its folders removed |
| `tools.e2e.mjs` after QA-11's fix | 36/36, its folder removed |

`node web/tests/qa_velm2.e2e.mjs --velmd <velmd> [--dist <copy of web/dist>] [--only same,stress]`
is this re-check as a test. Real keys and the palette, two pages of one browser on one board
(A light, B dark), every result read back from both tabs and from velmd:

- **same board, two tabs**: an edit in A reaches B and velmd; Align top from ⌘K, ⌘Z back in one
  step, ⇧⌘Z again; ⌘G, ⌘Z, ⇧⌘Z, ⇧⌘U with the members never moving; ⌘] / ⌘[ each undone by
  one ⌘Z; **⌘Z in one tab never undoes the other tab's edit**; A aligning while B distributes
  at the same moment converges in both tabs and on velmd; the palette, its field, the shortcut
  sheet and About at ≥ 4.5:1 in light and in dark; Set / Go to start view from the palette,
  kept by velmd, a reload opens there; ⌥⌘M in A shows the minimap in B too (QA-9); ⇧⌘P with
  no frame says the desktop's sentence and does not present.
- **Rule Zero under stress** (two host pages framing the library as OBC does, a sidecar with a
  token): velmd **SIGKILLed** while both hosts paste 60 stickies each (48 on velmd at the kill),
  restarted on a new port and token, `velm:init` again: both tabs and velmd hold all 120, the
  board passes `PRAGMA integrity_check`. Then 300 stickies in one burst with velmd SIGKILLed
  150 ms in: all 420 on velmd after the restart, the file intact.
- **A corrupted board** (first 4 KiB overwritten while velmd is stopped): velmd starts, the
  other boards list whole, the corrupt one answers 404 and is left out of the list; the tab
  that still had it open keeps editing and its `velm:flush` answers `unsaved: true`; after all
  that the file is byte-identical to the corrupted one, not removed or renamed, and no file in
  the folder changed.
- **Delete permanently**: a board not in Recently deleted → 409, file kept; forged ids
  (`..%2F…`, `%2E%2E`, `Keep.vellum`, `../<id>`, empty) refused; once trashed (the tab's
  If-Match write), purge removes exactly `<id>.vellum` and its `-wal`/`-shm`; its duplicate,
  a board whose name starts with its id, and every other board stay and pass integrity; Empty
  Recently deleted removes only what is in it. A board purged while a tab still has it open is
  **not** brought back by that tab's next save (`unsaved: true`, no file).
- **VB2's routes**: export SVG (the board's words inside) and PNG at scale 0.25; PDF of a board
  without frames → 409 "no frames" as specified; refusals (format, scale 9 and 0, an unknown
  frame or board, no token); the font list for Japanese + Arabic and one face
  (`font/sfnt`, sfnt magic, the listed length); refusals (no token, no chars, `bold=2`, 4 KiB+
  of characters, a traversal id, an unknown id); a desktop push without If-Match after a tab's
  star with If-Match keeps the star and takes the push's new folder; a stale If-Match → 409;
  `last_push` never shown.

### Bugs found by QA-VELM2

**QA-8 (cosmetic, fixed): link-card names for addresses `provider_for` could not read.**
Against Node's WHATWG `URL` on 62 spellings, QA-7's fix holds for every IP address a browser
opens, but four fell through to the name rule: `http://%31%32%37.0.0.1/` and full-width digits
(a browser opens 127.0.0.1) were named "0", and so were a port past 65535 and a host with a
space; `1.2.3.4..`, `example..com` and `example.com..` were named ""; `example.com.` (a fully
qualified name) "Com", `example.co.uk.` "Uk". Fix (`provider.rs`): a host that still ends in a
number after `address_name` gets no name; one trailing dot is dropped before naming; a name
with an empty label gets none. Test: `crates/vellum-link/tests/qa_velm2_provider_whatwg.rs`
(the probe before the fix printed the wrong names; the test passes after).

**QA-9 (low, fixed): a setting changed in one page did not reach another page on the same
velmd.** ⌥⌘M in tab A showed the minimap there and velmd kept it, but tab B (another page,
not a tab of the same shell) kept its old switches until a reload: `board-extras.js` only told
the host (`velm:settings-changed`), so two browser tabs, or two OBC windows each with a shell,
never heard. Fix: a `BroadcastChannel` named after the server (never the token) rings the
other pages, which read the switches again; they also read them again when the page becomes
visible. Test: `qa_velm2.e2e.mjs` "⌥⌘M in A … B follows" (failed before, passes after).

**QA-10 (medium, fixed): `glass_budget` measured no GPU time at all.** The "known GPU timing"
failure was not timing. On this Mac (Apple M6, macOS 27, wgpu 30 on Metal) the timestamp
resolve sat in the same command buffer as the work and ran before the closing sentinel's
end-of-pass sample was written, so it copied the **previous run's** end time: every end tick
was older than its start (`t0=…912806458 t1=…857100125`), the saturating difference was 0, the
two budget tests passed on the CPU half alone, and *the flat fallback is cheaper* failed
comparing 0.1 µs with 0.0 µs — every run, idle or loaded. Fix (`tests/glass_budget.rs`): the
resolve goes in its own command buffer after the measured one has finished; an out-of-order
bracket or a zero GPU time for the blur now fails as a broken measurement. Measured after:
material 56–85 µs GPU + 44–97 µs CPU at 1440×900, 104–129 µs GPU at 2880×1800, flat 0.1 µs;
the budget (500 µs) unchanged. RULES.md's paragraph says so.

**QA-11 (low, fixed): three e2e harnesses failed after passing.** `tools.e2e.mjs` (and the same
code in `structured.e2e.mjs`) killed Chrome and removed its profile at once, without waiting;
Chrome's helpers were still writing, `rmSync` threw `ENOTEMPTY`, the run exited 1 after 36/36
steps and left its temp folder (about thirty such folders from earlier runs were in `$TMPDIR`). Fix: wait
for every child to exit, then remove with retries, as `arrange.e2e.mjs` does; `io.e2e.mjs` got
the retries.

### Noted, not bugs here

- An unreadable board disappears from the library without a word (velmd leaves it out of the
  list and answers 404; the desktop's `rescan` does the same and also drops its filing). Its
  file is untouched, so nothing is lost; a "this board cannot be opened" card would say why.
- `POST /api/v1/library` over a `library.json` that will not parse writes the three filing keys
  over it (`merged` starts from empty), so keys only the desktop wrote (`start_views`, the
  switches) are lost with the corrupt file. Boards are untouched.
- ~~Purge (here and on the desktop) leaves the board's `start_views` entry; a new board later made
  with the same name would open at the old camera.~~ Fixed by VB 2026-12-10 on both sides
  (`library_api::unfile_in`, `Library::purge`), tested in their purge tests.
- Not re-run by QA-VELM2: the WKWebView harness (`qa_wkwebview.mjs`). Re-run by VB on
  2026-12-10 (see the section below): QA-2 and QA-6 confirmed fixed in WebKit.

## VB re-check on the new Mac (2026-12-10)

Run by VB (who now owns this file) at velm-embed `6df3a55` with the `web/dist` of 03:47 and a
debug velmd of the same commit, each copied to `$OBC/data/velm-vb/` first; throwaway data folders
only. Chromium is Brave 158 (Chromium 158, a fresh temporary profile per run): this Mac has no
Google Chrome. WebKit is macOS 27's.

| Suite | Result |
|---|---|
| `node --test web/tests/*.test.mjs` | 226 pass, 1 skipped, 1 todo, 0 fail |
| `e2e.mjs` (hosted, standalone, export: QA-3, QA-4, QA-6, QA-12) | all ok |
| `tools.e2e.mjs` / `structured.e2e.mjs` / `arrange.e2e.mjs` / `vp_view.e2e.mjs` | 36 / 17 / 31 / 30, all ok |
| `io.e2e.mjs` / `qa_velm2.e2e.mjs` | all ok (14 steps) / 19 ok |
| `qa_wkwebview.mjs --obc $OBC/repo --only tauri,vd,ready,export` | 37 steps ok after the harness change below |

**Harness change (QA-2).** The `vd` run's host (`qa_obc_host.ts`) now has a save call, as the
app ships in Electron and Tauri, so OBC's own `connectVelmFrame` says `files: "host"`; the step
checks one `velm:save-file`, the SVG in the host, no WebKit download and the toast "Exported
….svg." The `tauri` run's hand-written host still has no save call: its step now checks that
nothing is saved and that the board does not say it was. Both failed before this change (the
`vd` host never offered a save; the old step expected the bug's "Exported" sentence, which
VWEB's 18:40 fix removed).

