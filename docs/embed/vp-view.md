# VP-VIEW: the desktop's palette, minimap, start view, presentation and settings in the web client

The browser version (the one Open Bot Code's Velm tab shows) lacked nine of the desktop's
commands: *Commands…*, *Minimap*, *Go to start view*, *Set start view here*, *Presentation
mode*, *Fetch link previews*, *Keyboard shortcuts*, *Documentation* and *About Velm*. It had only
part of a tenth, *Settings…* (a Server page). This stream completes all ten, taking the
desktop's code as the spec, and exposes Velm's settings and presentation to a host through
protocol §9. *Translucent chrome* is N/A (see the last row of the table below).
`qa-velm.md` now counts the desktop's 60 commands as 54 yes, 5 partial (the exports, QA-2), 0 no
and 1 n/a.

Tree: `velm-embed` as of 2026-12-09, about 20:35. Browser checks were run in headless Chrome
on macOS with real WebGPU, against throwaway velmd data folders.

## The rows, and what closed each

| Row (`qa-velm.md`) | Now | Where |
|---|---|---|
| Commands… | ⌘K, or the Board menu, opens the desktop's palette. It lists all 60 commands of `vellum_ui::Command`, with the desktop's placeholder ("Type a command") and the desktop's matching: every typed word must be a substring of the label or of the menu trail. If nothing matches that way, it falls back to a fuzzy subsequence match, so a typo still finds its row. Rows that can run come first, in table order. Each row shows its key (only keys this page binds), a ✓ for a toggle that is on, and its trail ("Edit · Arrange"). A row that cannot run is greyed and shows the desktop's own reason ("Select at least two items", "Nothing to undo yet"), or the page's reason. ↑↓ move over the runnable rows and wrap; Enter runs; Esc, a click outside, or ⌘K again closes. The library page has its own palette, where board commands say "Open a board first" | `web/commands.js`, `web/palette.js`, `web/board-extras.js`, `web/shell-extras.js`; the table is generated, see below |
| Minimap | ⌥⌘M, the palette, or a new button at the start of the view island (pressed while the map is on). 200 × 132 at the bottom right, with the desktop's inset, item colours at 0.85 alpha, and an accent viewport outline at least 2 px. It is hidden while the window is under 500 × 360, and while presenting. The desktop's map is display-only; here a press centres the view on that point and a drag follows it, keeping the zoom. The choice is kept in velmd, so every board opens with the map as it was left. Repaints only when the board, theme, accent or ratio changes (a stamp). The outline is redrawn every frame. A 100 000-item board rasterises in well under 2 s natively | `crates/vellum-web/src/navigate.rs` (`velm_minimap_*`), `navigate/minimap.rs`, `web/minimap.js` |
| Go to start view, Set start view here | Stored as the desktop stores them. The desktop keeps a start view in `library.json` `start_views` (`{board, camera: [x, y, zoom]}`, zoom in device pixels per world unit), not in the CRDT: `vellum-doc` board.rs and `vellum-app` library.rs say so on purpose. So velmd keeps it in its own `library.json` under the same key (VB2's `prefs.rs`, `GET/POST /api/v1/boards/{id}/start-view`). *Set start view here* says "Start view set", and on a board with no server copy says the desktop's "Save the board first…". *Go to start view* puts the camera back (centre, then zoom about the middle, as `go_to_start_view` does), or fits the board when there is none. A board opens at its start view unless its address names a place (`item=` or `zoom=`). Both rows are also in the Board menu | `navigate.rs` (`velm_camera_set`, `velm_camera_now`), `web/startview.js`, `web/board-extras.js` |
| Presentation mode | ⇧⌘P, the palette, or the Board menu. Frames are the slides, in the desktop's order (`order`, then depth, then id), and each is fitted with the board's fit margin. →, ↓, Page Down and Space go forward; ←, ↑, Page Up, ⇧Space and Backspace go back; Home and End jump; nothing wraps. Esc or ⇧⌘P leaves. A frame deleted while presenting is skipped. With no frames the desktop's sentence is shown ("…draw one with the frame tool (F)"). Every island is hidden; a small HUD (← n / N → title Exit) shows on pointer movement. Leaving does not move the camera back (the desktop does not either). A page with no host asks the browser for full screen. Inside a host the tab tells the host (`velm:presentation`) and the shell hides its tab strip; the host decides on full screen and can end it (`velm:end-presentation`) | `navigate.rs` (`velm_present_deck`, `velm_present_show`), `navigate/deck.rs`, `web/present.js` |
| Settings… | ⌘, (comma), the palette, or the Board menu. A host whose `velm:init` says `settings: "host"` gets `velm:open-settings` and shows Velm's section in its own settings page: schema and values in `velm:settings`, changes back in `velm:set-setting`. Any other page opens Velm's own dialog: the desktop's *Board* band (Align objects, Snap to grid, Fetch link previews) with the desktop's words, each switch saved the moment it is flipped. Kept in velmd (`GET/POST /api/v1/preferences`, `If-Match`, one retry on 409), the same `library.json` keys as the desktop. Put on the board at mount and on every change, from this tab, another tab, the canvas menu's own snapping switches, or the host. The *Appearance* band is not offered: the host owns the accent, and see Translucent chrome | `web/settings.js`, `web/board-extras.js`, `web/shell-extras.js`; velmd `prefs.rs` (VB2) |
| Fetch link previews (switch) | In Settings, and as the Preferences toggle in the palette, with the desktop's two toasts. Off is honoured at both ends. velmd's link-preview route makes no network request (VB2), and each open board stops its fill loop. Turned on again, a fresh loop fills the cards on screen. *Fill in link cards* (the palette) does what the desktop's `fetch_link_previews` does: it asks for every card in the selection, or on the whole board when nothing is selected, filled or not and on screen or not, each once a session. It says the desktop's sentences: "Link previews are off…", "No link cards here to fill in", "Every card here has already been asked for", "Fetching N links" | `web/settings.js`, `web/board-extras.js`, `navigate.rs` `velm_link_targets`; `viewer.js` hook (VA) |
| Keyboard shortcuts | A sheet generated from the command table: *Mouse and touch*, *Tools* (V, H, N, T, S, P, E, C or L, F), then one section per menu. A row appears only for a key this page actually binds, so the browser's own ⌘N, ⌘W and ⌘0 are left out rather than promised. Keys are spelled for the platform (⇧⌘P / Ctrl+Shift+P). The sections flow in columns, each kept whole. The mouse section's descriptions wrap within their column, and chords stay on one line | `commands.js` `shortcutSections`, `palette.js` `openShortcuts` |
| Documentation | The desktop's list of the project's documents (architecture, Miro formats, UI reference, design language, mouse controls, feature parity), each a link to the repository. A link goes through `window.open`, which inside a host is `velm:open-link`, so the host opens it in the system browser | `commands.js` `DOCUMENTS`, `palette.js` `openDocumentation` |
| About | "Velm 1.1.0 · build ‹version.txt›", the desktop's lines, and the server that keeps the boards. The version is the workspace's (`velm_version`; the library page uses the generated table's `VERSION`) | `palette.js` `openAbout`, `commands.js` `aboutText` |
| Translucent chrome | **N/A.** The desktop draws its own panels with the system's material (vibrancy), which a web page cannot do: the browser or the host composites the page. The palette greys the row with that reason, and the Settings dialog says so | `board-extras.js`, `settings.js` |

The palette also runs the other commands as the page already does them: *New board* (the
desktop's name dialog, then opens the board), *Open board* (the library), *Save* (pushes now
and waits), *Star this board* (toggle), *Duplicate board* (pushes, then opens the copy),
*Delete board…* (pushes, moves the board to Recently deleted, closes the tab with the desktop's
sentence), *Close board*, the five exports, *History…*, *Undo* / *Redo*, *Find…*, the clipboard
verbs, *Duplicate*, *Delete*, *Select all*, the four depth verbs, *Lock* / *Unlock*, the zooms,
*Snap to grid*, *Properties panel*, and the snapping toggles. VP-ARRANGE's `arrange.js`
registers its own (Group, Align, Distribute, Zoom to selection, Save as…) and wins: what
`board-extras.js` registers is only a default, kept while nobody else offers that command. On a
board this tab cannot write, every editing command is greyed with "This board cannot be
edited here".

## The command table is generated, and checked against the desktop

`crates/vellum-ui/tests/web_commands.rs` writes `web/commands-table.js` (the 60 commands with
labels, menus, submenus, the desktop's shortcuts, toggles, and availability gates; the menus
in the desktop's order; the tools and their keys; the version) and
`web/tests/fixtures/command-availability.json`. Without `VELM_WRITE_WEB_COMMANDS=1` the test
fails if either file differs from what the table says now, so a change to `vellum_ui::Command`
cannot drift from the web palette unnoticed. The gate list for each command is proved equal to
`Command::availability` in all 4096 contexts (ten booleans and a selection count of 0 to 3).
The JS gate evaluator is then held to the desktop's own answers, reason for reason, by the
fixture (`web/tests/vp_view.test.mjs`).

Regenerate: `VELM_WRITE_WEB_COMMANDS=1 ~/Developer/velm-lock.sh cargo test --locked -p vellum-ui --test web_commands`.

## The host's side

`docs/embed/protocol.md` §9 (new; VA keeps it):

- Velm → host: `velm:presentation {active, board}`, `velm:settings {schema, values, revision, error?}`
  and `velm:open-settings {section}`.
- Host → Velm: `velm:get-settings`, `velm:set-setting {key, value}`, `velm:end-presentation`
  and `velm:run-command {id}`.
- Init: `settings?: "host"` (VA added it to §4 and to `readInit`).

The request to REV-VOBC is item 7 of the Requests section of Open Bot Code's
`docs/rust-migration/status/velm-tab.md`. It covers the settings section, presentation full
screen, optional menu items, and the five keys an OBC accelerator must not take from the
focused Velm frame.

## Files

Mine, all new:

- `crates/vellum-ui/tests/web_commands.rs`
- `crates/vellum-web/src/navigate.rs`, `navigate/minimap.rs`, `navigate/deck.rs`
- `crates/vellum-web/tests/navigate.rs`
- `web/commands.js`, `commands-table.js` (generated), `palette.js`, `minimap.js`, `present.js`,
  `startview.js`, `settings.js`, `board-extras.js`, `shell-extras.js`
- `web/tests/vp_view.test.mjs`, `vp_view.e2e.mjs`, `fixtures/command-availability.json`
  (generated)
- `docs/embed/vp-view.md`
- protocol.md §9

`crates/velmd/src/prefs.rs` is VB2's: we agreed the names and shapes, and VB2 wrote it.

Hooks by their owners:

- VA: `mod navigate;`, the mounts in `viewer.js` and `shell.js`, `velm:tab-message`,
  `postToTab`, the link loop following `velm:link-previews`, `readInit` `settings`, and the
  build list.
- VWEB: `addViewAction` (with `ICONS.minimap`), `refreshViewActions`, and `velm:snapping` from
  the canvas menu.
- VB2: the preference and start-view routes, and the link-preview gate.

`window.velmImport` (asked 19:20) is in: VA's `viewer.js` keeps what `import.js` `mountImport`
returns there. The palette's *Import from Miro…* now opens VG's import panel, and the e2e checks
it. On a board this tab cannot edit, the row is greyed with the edit reason.

## Checks

| Command | Result |
|---|---|
| `cargo test --locked -p vellum-ui --test web_commands` | 5 pass: the generated JS and the fixture equal the table; the gates reproduce `Command::availability` in every context; shortcuts and menu order |
| `cargo test --locked -p vellum-web --test navigate` | 14 pass: minimap layout and round trip, margin clamp, viewport minimum, raster alpha, z order, 1-px items, clipping, 100 000 items under 2 s, deck order and ties |
| `cargo clippy --locked --target wasm32-unknown-unknown -p vellum-web --no-deps -- -D warnings` | clean, with `mod navigate;` in |
| `node --test web/tests/vp_view.test.mjs` | 22 pass |
| `node --test web/tests/*.test.mjs` | 203 pass, 0 fail, 2 todo (QA's) |
| `node web/tests/vp_view.e2e.mjs --velmd …` | 30 pass (19 standalone, 11 hosted), exit 0, the throwaway folder removed |

The e2e uses real keys and clicks. On a board page with no host it checks:

- **Palette:** ⌘K, 60 rows with the runnable ones first, keys and reasons, word matching, ↓
  wrapping, a typo, the empty state, ⌘K and Esc closing it, Enter running a row, and *Import
  from Miro…* opening the import panel.
- **Presentation:** the empty-deck sentence; two frames drawn with the frame tool; ⇧⌘P with
  slide 1 fitted and the islands hidden; → ← End Home Space with no wrap; Esc leaving without
  leaving the board; ⇧⌘P on and then off. Full screen: the page asks once, from the key press,
  with the activation still live. Headless Chrome answers "not granted", so the test checks
  that the request is made, and that the page is in full screen exactly when it is granted.
- **Minimap:** ⌥⌘M with the size, the place, the pressed island button, and velmd keeping it;
  a press centring on frame 1 at the same zoom; a drag to frame 2; hidden below 500 px and back;
  the island button turning it off.
- **Start view:** set, stored in velmd, go back to it; a reload opening there, an address with
  `zoom=` winning; both rows in the Board menu.
- **Settings:** ⌘, with the desktop's three switches; Snap to grid stored and applied, and
  still on after a reload with the page's own copy cleared; the palette toggle.
- **The rest:** the shortcut sheet's sections and keys (with "+", and ⌫ once) and its layout:
  no section overlapping another, no cell spilling out of its section, and no stretched rows. About's
  version and server; Documentation's links and `window.open`; Translucent chrome's reason;
  Star and Unstar, Duplicate opening the copy with its frames, Delete going to Recently
  deleted and back to the library; New board's dialog opening "Fresh".

In a test host against a sidecar velmd with a token it checks:

- **Settings:** `velm:settings` with the schema, values and revision; `velm:set-setting`
  turning previews off in velmd, and a refused key answered with `error`.
- **Previews off:** the tab's loop stopped; a pasted link fetched by nobody, even when velmd is
  asked directly; *Fill in link cards* saying "off".
- **Previews on:** the loop back and the card on screen filled (title, blurb, picture, icon),
  the far card untouched by it; *Fill in link cards* saying "Fetching 2 links" and filling the
  far card (on screen afterwards it lacks nothing and nobody asks again); a second run saying
  "Every card here has already been asked for".
- **Settings…:** going to the host as `velm:open-settings`, and opening Velm's own dialog once
  the host stops saying `settings: "host"`.
- **Keys and presentation:** real ⌘K reaching the board frame; `velm:run-command`
  PresentationMode telling the host and hiding the strip, and `velm:end-presentation` ending
  it.
- **Two tabs:** a switch changed in one tab reaching the other tab, the host and velmd.
- **Links and closing:** Documentation's link arriving as `velm:open-link`; *Close board*
  closing the tab; the library's own ⌘K with board rows greyed; About on the library.
- **Secrets:** no token in any message to the host.

## Not done, or not verified

- **A real host.** Nothing here has gone through Open Bot Code: the host is a test page.
  REV-VOBC has the request (item 7).
- **Browser-reserved chords.** ⌘N, ⌘W, ⌘O, ⌘0 and ⌘+/⌘− stay the browser's (or the host's).
  The commands run from the palette, the menus and the bare keys `chrome.js` binds (+, −, 0),
  and the palette and sheet do not print a key that would not work.
- **Full screen itself.** Headless Chrome never grants it, so entering and leaving real full
  screen (and Esc leaving the presentation when full screen ends) has not been seen in a browser
  with a window.
- **WKWebView and WebView2.** The keys were checked only in Chrome.
