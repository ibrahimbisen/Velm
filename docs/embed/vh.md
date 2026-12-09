# VH: Velm's visual redesign for the Open Bot Code tab

Worker VH, 2026-12-09. Scope: the web client's look (every stylesheet in `web/`), the board
chrome (`web/chrome.js`, `web/status.js`), and the native theme values
(`crates/vellum-ui/src/theme.rs`, `crates/vellum-project/src/theme.rs`, `docs/05`).
Baseline: `main` @ `06ee281`. Screenshots: `docs/embed/shots/` (list at the end).

## Decisions it rests on

- **The theme follows Open Bot Code, dark and light** (user decision, overrides docs/05's
  light-only rule for the web client; the native app stays light-only).
- **One file spells colours:** `web/tokens.css`. Every other stylesheet (page `<style>`
  blocks and every module's `const …CSS` template) reads `var(--velm-*)` only.
- **The host wins.** `<html data-velm-theme>` picks the theme (set from `velm:init` /
  `velm:set-theme`, `?theme=`, or `theme-early.js` before first paint); without it the OS
  preference applies. Host colours (`protocol.md`, `colors`) land on the same custom
  properties, and everything else (hover, tints, rings, accent text) is derived from them.
- **Open Bot Code's values, not look-alikes:** light page `#f5f5f6`, surface `#fff`, text
  `#141414`; dark `#1a1a1a` / `#212121` / `#242424`; accent `#007cf7`; Inter.

## Before and after

| | Before (`06ee281`) | After |
|---|---|---|
| Colour source | 275 colour literals in the CSS of 11 web files, drifted apart (text `#22282C` vs INK `#1A1D1F`, borders `#E2E7EA` vs FROST `#E5EAED`, three greys for "muted") | **0** outside `tokens.css` (71 literals there, light + dark + system-dark blocks) |
| Themes | Light only | Light and dark for every surface: board chrome, menus, inspector, find, flyouts, dialogs, library, sign-in, states. `home.html` stays pinned light (its hero board is a light drawing) |
| Accent | Velm teal `#00A38C` everywhere | The host's accent (OBC `#007cf7`); filled buttons use `--velm-accent-fill` (`#006bd4`, white text 5.18:1; the bare accent gives 4.02 and fails AA); teal survives only as Velm's brand on `home.html` |
| Density | 44 px controls everywhere | 32 px controls and rows for a mouse, 28 px small controls, **44 px under `pointer: coarse`** (one token switch, no per-module media queries) |
| Radii | 10 px on everything | By role: 4 chip/swatch, 6 button/field/row, 8 card/list, 10 island/menu/popover/dialog, pill |
| Elevation | Ad hoc shadows per module | Three shadows (float, menu, card) + a 1 px edge and a top highlight; dark drops the card shadow and lets surfaces step up instead |
| Type | System stack, ad hoc sizes | Inter Variable bundled (`web/fonts/`, latin + latin-ext, byte-identical to Fontsource's, with its licence in `web/fonts/OFL.txt`), a size scale, monospace + tabular numbers for anything numeric (zoom %, X/Y/W/H, hex, ports) |
| Board chrome | Four floating pieces: tool palette, a separate undo pair, a top-left bar mixing navigation, zoom and status, an inspector toggle | **Board island** top-left (back · board name ▾ board menu · sync word) · **one tool column** left (undo/redo its last group, merged with VF1) · find and inspector toggles top-right · **view island** bottom-right (− · zoom % menu · + · fit) · toasts bottom-centre |
| Context menu | Unstyled rows, no hints | Menu surface, 32 px rows, a reserved icon column so labels share one edge, separators, a danger row, and a right-aligned shortcut column that shows only chords VF1 actually binds (⌘D, ⌫, ⇧⌘], ⇧⌘[, ⇧⌘L, ⌘A) |
| Boot and failure | Monospace "Starting…" badge; raw `/api/v1/boards/…/snapshot answered 404`; zoom bar and "Connecting" left on a dead page | `status.js`: a spinner and step label after a beat ("Preparing graphics…", "Loading board…"), "This is taking longer than usual" + Reload after 15 s, an **error card** (a plain title and sentence, the raw detail folded under Details, Try again / All boards), a **no-WebGPU card**, an **empty-board hint** that leaves when the first item lands; the board island says "Did not load" and the view island hides |
| Sync | A dot and a word in the old bar | The board island's sync word: Live / Saving / Offline / Did not load, colour + word (never colour alone) |
| Focus | 2 px cyan `#6FD6E6`, 1.69:1 on white | 2 px ring in the focus token (accent in light, accent text in dark), measured below |
| Motion | None, or per-module values | 120 ms (hover/press) and 160 ms (panels, menus, toasts) on one ease-out; `prefers-reduced-motion` collapses both to 0 in `tokens.css`, the spinner becomes a slow fade |
| Library | Teal, 44 px, mono counts | OBC buttons (one filled primary), 32 px rows, a filled search with a drawn clear glyph (the platform's is a bold white cross in dark), cards on the 8 px radius, "10 items · just now" with a quiet separator, "Inside boards" results grouped under each board's own name, board tabs in a quiet strip |

## Tokens (`web/tokens.css`)

- **Surfaces:** `--velm-bg` (page), `--velm-board` (behind the canvas before its first frame),
  `--velm-surface` (card, sidebar), `--velm-surface-raised` (dialog, the chosen segment; OBC's
  `bg-surface-raised`), `--velm-float` (an island over the board), `--velm-well` (a folder tile,
  a keycap, a code block; derived, never host-sent).
- **Ink:** text, secondary, muted (AA on every surface), dim (disabled and placeholder only).
- **State washes** derived from one ink: hover, pressed, field, border, border-strong, edge,
  highlight, scrim; **accent family** derived from `--velm-accent`: hover, text, soft,
  strong, fill, fill-hover, selected; success / warning / danger with soft tints.
- **Scale:** control 32 / control-sm 28 / row 32 / row-sm 28 (all 44 on touch), space 4–24
  in 4 px steps, radii xs–lg + pill, icon 18 / 16 with stroke 1.5 (the 20-grid art from
  `icon.rs` lands on a 1.35 px line, OBC's is 1.33), popover / menu / toast / overlay layers,
  `--velm-inset` 16 (10 under 600 px), island pad and gap.
- **Modes:** `[data-velm-theme="dark"]`, `prefers-color-scheme: dark` when no theme is set,
  `pointer: coarse`, `prefers-reduced-motion`, `prefers-contrast: more` (muted ink → secondary,
  borders → strong, edges 28 %).

## Contrast, measured (WCAG 2.x relative luminance, tints composited on their surface)

| Pair | Light | Dark |
|---|---|---|
| Focus ring on surface / float | 4.02 | 5.72 |
| Focus ring on page / board | 3.69 / 3.59 | 6.41 (board) |
| Focus ring on a hover wash | 3.62 | 4.79 |
| Focus ring on a field | 3.65 | 6.28 |
| Focus ring on the selected tint | 3.43 | 4.70 |
| Muted text on surface | 5.30 | 5.31 |
| Muted text on page / board | 4.86 | 5.96 |
| Muted text on a field | 4.82 | 5.83 |
| Accent text on its tint | 4.99 | 4.70 |
| White on `--velm-accent-fill` / its hover | 5.18 / 6.31 | 5.18 |
| White on the bare accent (why the fill exists) | 4.02 | — |
| Warning / danger / success text on its soft tint | 5.12 / 5.36 / 4.76 | 5.42 / 4.52 / 6.04 |
| Dim (disabled and placeholder only, exempt) | 3.26 | 2.87 |
| The old cyan ring on white | 1.69 | — |

Every focus ring clears 3:1 (WCAG 2.2 non-text contrast) on every surface it can sit on;
every text pair clears 4.5:1 except the deliberately exempt dim ink.

## Native pass

- `crates/vellum-ui/src/theme.rs`: dark neutrals are OBC's (`VOID #101010`, `PEARL #1A1A1A`,
  `BONE #242424`, `FROST #3A3A3A`, `INK_MUTED #979797`); the Blue accent is `#006BD4` (was
  `#1B62E8`), the same deepened blue the web uses for filled buttons.
- `crates/vellum-project/src/theme.rs`: `Theme::DARK` is OBC dark (canvas `#1A1A1A`, surface
  `#242424`, border `#3A3A3A`, muted `#979797`, accent `#007CF7`, frame fill `#212121`); text
  stays `#F5F5F6` so the native Increase Contrast has headroom; the dark grid is white,
  mirroring the light grid's black dots (the user's call in light mode). Accent::Blue → `#006BD4`.
- `docs/05`: `paper` corrected to `#F2F2F2` (the code's value, Miro's board measured; the doc
  still said `#F5F7F8`); the dark-mode sections now say dark ships in the OBC tab while the
  native app stays light-only.
- `assets/logo/mark-dark.svg`: the mark's ink for dark surfaces.

## Verification (2026-12-09)

- **No colour literals in web CSS:** a scan of every `<style>` block, `style=""` attribute,
  `const …CSS` template and `.css` file in `web/` except `tokens.css` finds **0** (it found
  **275** at `06ee281`). The plain grep below still finds 30 hits outside `tokens.css`, none
  of them CSS:

  ```sh
  grep -nE '#[0-9A-Fa-f]{3,8}\b|\b(rgba?|hsla?)\(' web/*.html web/*.js
  ```

  | File | Hits | What they are |
  |---|---|---|
  | `tools.js` | 4 | The board colour palette (3 rows of content colours) and a default value |
  | `inspect.js` | 8 | Item colour defaults and a hex parser's fallback (board content), JSON examples in comments |
  | `home.html` | 12 | The hero board's canvas drawing (content colours) and contrast notes in a comment |
  | `probe.html` | 3 | The WebGPU probe's pixel readouts and test fill |
  | `boards.js`, `find.js` | 3 | Comments |

- **Web build:** `~/Developer/velm-lock.sh scripts/build-web.sh` → exit 0, last run 17:04 with
  the final files (the bundle carries `tokens.css`, `status.js`, `theme-early.js`,
  `fonts/*.woff2`).
- **Native theme tests:** `cargo test --locked -p vellum-ui -p vellum-project theme` → 8 + 26
  passed.
- **Syntax:** every `web/*.js` and `web/dist/*.js` parses as an ES module. ⚠ `node --check
  web/x.js` proves nothing here: with no `"type": "module"`, Node exits 0 on a broken ESM
  `.js`; check a copy named `.mjs` instead. This caught a real one (an octal escape `\00B7`
  in a template literal, which would have blanked the library).
- **Found late and fixed:** in dark mode every hairline ring that ended a shadow list
  (`0 0 0 1px var(--velm-border), var(--velm-shadow-card)`, 17 rules) computed to `none`,
  because `--velm-shadow-card` was `none` there and `none` voids a list. The token is now a
  zero transparent shadow; the dark screenshots were re-shot after the fix.
- **In a browser:** headless Chrome against a scratch `velmd` (scratch HOME and data), both
  themes, 2560×1600 at 2× — the screenshots below. Also checked: Escape stays on the board
  while a caret, selection, armed tool or gesture is active (mid-marquee it cancels the
  marquee instead of leaving); the empty hint is removed within one poll
  of the first item landing (pasted, then deleted again); a failed boot hides the view island
  and says "Did not load"; the selection ring and handles wear the chrome's accent in
  standalone light mode too (VA's `set_accent` fallback).

## Screenshots (`docs/embed/shots/`)

Before (`06ee281`): `before-board-inspector`, `before-board-context-menu`, `before-library`,
`before-error`.

After, light and dark unless noted:

- Board: `board-{light,dark}`, `-context-menu`, `-inspector`, `-find`, `-zoom-menu`,
  `-more-tools`, `-board-menu`, `-shapes`, `-pen`, `-export`, `-history`.
- Library: `library-{light,dark}`, `-new-board`, `-search`, `-import`; the board tab strip
  `shell-{light,dark}-tab`.
- States: `state-loading-{light,dark}`, `state-loading-slow-light`, `state-error-{light,dark}`,
  `state-no-webgpu-{light,dark}`, `state-empty-{light,dark}`.
- Pages: `signin-{light,dark}`, `home-light`.

## Open items handed to others (details in `coordination.md`)

- **VG / owner of `vellum-export`:** history previews (an SVG in `<img>`) render in Times,
  because `svg.rs` writes `font-family` with no generic fallback; `hour: '2-digit'` prints
  "04:31 PM"; the Board menu shows three one-row groups (drop `separator` from Export).
- **VC / VD (host):** send OBC's `bg-surface-raised` as `colors.raised`.
- **VA / owner of the camera:** the zoom % counts physical pixels (100 % on a Retina screen is
  half of Miro's 100 %, native too); `FIT_MARGIN` 2 % puts content under the islands; sticky
  text breaks inside words ("reconnec / t edge").
- **Native:** `Accent::Teal` is still the native default (the user chose it); Blue is now
  exactly the web's filled-button blue, so a native Velm set to Blue matches the OBC tab.

Closed during the pass: VF1 merged undo/redo into the tool column, bound the context-menu
chords and opened More tools beside its button; VA added the `set_accent` fallback (the canvas
selection now wears the chrome's accent), `velmShowLibrary`, and `tokens.css`, `status.js`,
`theme-early.js` and `fonts/` to the build list.
