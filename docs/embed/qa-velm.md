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
| File downloads (export) in WKWebView | Broken twice before 18:04: QA-1 (WebKit refused the blob download: frame-src; **fixed by VA 18:04**) and QA-2 (wry cancels it: no `on_download`; **open**). The `files: "host"` path works in WKWebView for all five formats — that is the fix on OBC's side |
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
| QA-2 | High | open | REV-VOBC + CORE3 (host save); VG (the sentence) | `qa_wkwebview.mjs` runs `tauri`, `vd`, `export` |
| QA-3 | High (OBC is dark by default) | **fixed 18:04**, confirmed (13.5:1) | VA (took strokes.rs, shapes.rs 18:02) | `qa_wkwebview.mjs` run `tauri` (pixels) |
| QA-4 | Medium | open: engine ready, needs a decision on how fonts reach the browser (VNATIVE 17:55) | manager; VNATIVE | `crates/vellum-text/tests/qa_web_glyph_coverage.rs` |
| QA-5 | Low | open | CORE2/CORE3 (tauri-shell) | `web/tests/qa_obc_tauri_events.test.mjs` |
| QA-6 | Low | open | VA (viewer.js, pictures.js) | `qa_wkwebview.mjs` run `ready`; `web/tests/qa_ready_order.test.mjs` |
| QA-7 | Cosmetic | open | VB2 (vellum-link) | `crates/vellum-link/tests/qa_provider_ip_host.rs` |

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

**The desktop's 60 commands** (`vellum_ui::Command`): **54 yes, 5 partial, 0 no, 1 n/a.** (VP-ARRANGE closed 17: Save as…, Cut/Copy/Paste between tabs, Bring forward/Send backward, Group/Ungroup, Align ×6, Distribute ×2, Zoom to selection — `vp-arrange.md`. VP-VIEW closed 10 and marked Translucent chrome n/a: Commands…, Minimap, Go to / Set start view, Presentation mode, Settings…, Fetch link previews, Keyboard shortcuts, Documentation, About — `vp-view.md`.)

| Command | Web | Evidence |
|---|---|---|
| New board, Open… | yes | library, `velm:new-board`, `velm:open-board` (WK) |
| Import from Miro… | yes | ⌘V into a board (WK, 13 and 596 objects); the panel with `.rtb` (VG) |
| Save | yes | live sync, `velm:flush`, pagehide keepalive (WK) |
| Save as… | yes | VP-ARRANGE: Board ▸ Save as… and ⇧⌘S, the desktop's dialog; flush, duplicate, name the copy, open it, the board keeps its name (`arrange.e2e.mjs`, checked through `GET /api/v1/boards`) |
| Star this board, Duplicate board, Delete board…, Close board | yes | WK |
| Export PNG, PDF, SVG, CSV, .velm (5) | partial | all five work through `files: "host"` (WK) and in Chrome (VG); in OBC's Tauri app nothing is saved until QA-2 is fixed |
| History… | yes | WK |
| Undo, Redo | yes | buttons and native ⌘Z / ⇧⌘Z (WK) |
| Commands… | yes | VP-VIEW: ⌘K, the Board menu, and the library page; all 60 commands from the generated table (held to `Command::availability` in every context), the desktop's word match (plus a fuzzy fallback), runnable rows first, keys, ✓ for toggles, greyed rows with the desktop's reason (`vp_view.e2e.mjs`, real keys, standalone and in a test host against a sidecar velmd; `vp-view.md`) |
| Find… | yes | find.js (VG) |
| Cut, Copy, Paste (3) | yes | within a board (VF1; paste WK); between two board tabs over a `BroadcastChannel` and the system clipboard (`application/x-velm-items`), between two servers by the clipboard alone; groups with their members (VP-ARRANGE `arrange.e2e.mjs`) |
| Duplicate, Delete, Select all | yes | VF1; WK |
| Bring to front, Send to back | yes | context menu (VF1); in Arrange ▸ since VP-ARRANGE |
| Bring forward, Send backward | yes | VP-ARRANGE: Arrange ▸ and ⌘] / ⌘[, the desktop's one-step rule, locked items skipped, one undo step (`arrange.e2e.mjs`) |
| Group, Ungroup | yes | VP-ARRANGE: ⌘G / ⇧⌘U and Arrange ▸; union box, selection, a real drag moves the members, a grip resizes the box only (as the desktop), one undo step each (`arrange.e2e.mjs`) |
| Lock, Unlock | yes | VF1 |
| Align left / centre / right / top / middle / bottom (6) | yes | VP-ARRANGE: Arrange ▸ and the palette; the selection's box, locked items anchor and stay, one undo step each (`arrange.e2e.mjs`) |
| Distribute horizontally / vertically (2) | yes | VP-ARRANGE: Arrange ▸; equal gaps, outer items stay, one undo step each (`arrange.e2e.mjs`) |
| Zoom in, Zoom out, Zoom to fit, Zoom to 100% | yes | chrome.js menu and keys |
| Zoom to selection | yes | VP-ARRANGE: ⇧⌘2, the selection menu and the zoom menu; greyed with nothing selected, as the desktop (`arrange.e2e.mjs`) |
| Minimap | yes | VP-VIEW: ⌥⌘M, the palette and a view-island button; 200 × 132 bottom right, hidden under 500 × 360 and while presenting, kept in velmd; a press or drag moves the view (the desktop's is display-only) (`vp_view.e2e.mjs`, real keys, standalone and in a test host against a sidecar velmd; `vp-view.md`) |
| Properties panel | yes | inspect.js (VF2) |
| Go to start view, Set start view here | yes | VP-VIEW: kept where the desktop keeps it (`library.json` `start_views`, through velmd; not the CRDT); "Start view set", Go back to it or fit, a board opens at it unless its address names a place (`vp_view.e2e.mjs`, real keys, standalone and in a test host against a sidecar velmd; `vp-view.md`) |
| Presentation mode | yes | VP-VIEW: ⇧⌘P; frames in the desktop's order, fitted; → ← Space Page Up/Down Home End, no wrap; Esc or ⇧⌘P leaves; the desktop's empty-deck sentence; full screen on a page with no host; in a host `velm:presentation` / `velm:end-presentation` and the tab strip hidden (`vp_view.e2e.mjs`, real keys, standalone and in a test host against a sidecar velmd; `vp-view.md`) |
| Settings… | yes | VP-VIEW: ⌘, opens the desktop's Board band (Align objects, Snap to grid, Fetch link previews) kept in velmd beside the desktop's keys; a host that says `settings: "host"` gets `velm:open-settings` and shows them itself (`velm:settings` / `velm:set-setting`, protocol §9); every tab and the host follow a change (`vp_view.e2e.mjs`, real keys, standalone and in a test host against a sidecar velmd; `vp-view.md`) |
| Translucent chrome | n/a | a web page cannot draw the system's material: the browser or host composites it. The palette greys the row with that reason (VP-VIEW) |
| Fetch link previews (switch) | yes | VP-VIEW: in Settings and the palette, the desktop's toasts; off, velmd makes no network request (VB2) and every board stops asking; on again, the loop comes back; *Fill in link cards* fetches off-screen cards too (`vp_view.e2e.mjs`, real keys, standalone and in a test host against a sidecar velmd; `vp-view.md`) |
| Align objects, Snap to grid | yes | VF1 |
| Fill in link cards | yes | WK `links` (18:04 bundle): title and blurb from the page, through velmd |
| Keyboard shortcuts, Documentation, About | yes | VP-VIEW: a sheet generated from the command table (only keys the page binds); the desktop's document list, links through `window.open` (the host's `velm:open-link` in a host); About with the version, build and server (`vp_view.e2e.mjs`, real keys, standalone and in a test host against a sidecar velmd; `vp-view.md`) |

The desktop's submenus (Export, Move to, Arrange, Background colour, Grid, Transparency, Accent
colour, Grid colour, Grid opacity) are covered by the rows above or are preferences the web client
deliberately leaves to the host (boards.js, `SettingsTab::General`).

**Tools, widgets, text, library, sync and theme** (16 rows): **15 yes, 0 partial, 1 no.**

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
| Words in non-Latin scripts and emoji | no | QA-4 |
| Library: folders, stars, trash, search inside boards, rename, duplicate | yes | WK |
| Live sync, reload, velmd restart | yes | WK |
| Pictures in exports, large PNG tiling | yes | WK (`io`), VG |
| Light and dark from the host | yes | UI, canvas and ink follow live (WK pixels) |

Together: **69 yes, 5 partial, 1 no, 1 n/a** of 76.
