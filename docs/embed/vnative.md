# VNATIVE: the native app, the shared text engine, and what the web found in them

Worker VNATIVE, 2026-12-09. Scope: `crates/vellum-app/**` (except VB2's sync and filing push),
`crates/vellum-project/**` (except `words.rs`, now VB2's `vellum-words`), `crates/vellum-text/**`,
the snap include in `vellum-web`, and (at the manager's request) the SVG font fallback in
`crates/vellum-export/src/svg.rs` (with its follow-on in `crates/vellum-io/src/fonts.rs`).

## What changed

| Problem | Fix | Where | Tests |
|---|---|---|---|
| **Italic crashed the browser** (VF2 17:07). The tab's engine holds Inter Regular and Bold, both upright; cosmic-text filters faces by style first, found none, and panicked (`no default font found`), which `panic = "abort"` turned into a dead module | A span asks for the family's own slant only when one exists at the exact weight requested (italic, then oblique); otherwise it stays upright with `CacheKeyFlags::FAKE_ITALIC`, cosmic-text's 14° shear at raster time. Advances are unchanged, so wrap, auto-fit and caret are the upright run's | `vellum-text/src/layout.rs` `span_attrs`, `family_slant`, `family_faces` | `an_italic_run_in_the_browsers_engine_shapes_instead_of_crashing` (A/B: panics at `shape.rs:275` without the fix), `a_synthetic_italic_glyph_is_drawn_leaning` (the bitmap really leans) |
| The same bug on the Mac, quietly: italic default-family text left Inter for the system UI face | Same fix; a family with a designed italic still uses it, unsheared | as above | `an_italic_span_never_escapes_its_family` (A/B: fails, "left the family for System Font") |
| `TextEngine::with_fonts` was not "exactly these fonts" natively: cosmic-text's `new_with_fonts` adds a system scan, so native tests of the browser's engine held 789 faces and could never see the crash | The font database is built from the supplied faces only, with cosmic-text's three generic aliases and a fixed locale | `with_fonts` | `an_engine_from_supplied_fonts_holds_only_those_faces` (A/B: 789 faces) |
| An engine with no upright normal-width face would panic on the first plain word | Refused at build: `TextError::NoUprightFont`. With the slant rule, every request now names a style some face has, so shaping cannot reach the `expect` | `from_font_system`, `error.rs` | `an_engine_with_no_upright_face_is_refused_rather_than_panicking_later` |
| A bold span in a family whose heavy face is not 700 left the family (Avenir's bold shaped in **Menlo**): cosmic-text keeps the family only for an exact weight | Bold requests the family's real heavy weight (nearest 700 among 600 and over) | `family_bold_weight` | `a_bold_span_asks_for_the_weight_its_family_has` (A/B: "Avenir's bold left it for Menlo") |
| `snap.rs` lived in the app and the web included it by `#[path]` (VF1 15:52) | Moved unchanged to `vellum-project`; the app re-exports it; vellum-web says `pub(crate) use vellum_project::snap;` | `vellum-project/src/snap.rs` | its 16 tests run in `vellum-project` |
| `rebind_connector` moved a free end that should have stayed (VF1 16:50) | The decision is shared: `vellum_project::connector::rebound` (the web's `wire::rebound`); the desktop calls it, so a free end that stays is re-pinned to the rewritten box | `connector.rs`, `actions.rs` | `an_end_rebinds_or_comes_free`, `a_free_end_that_stays_does_not_jump_when_the_other_crosses_it` |
| A click on a port drew a 40 px stub; a click on an end grip re-anchored or freed the end (VF1 16:50) | Both need 12 physical pixels of straight travel (`WIRE_CLICK_FLOOR`, the web's `CONNECTOR_FLOOR_PIXELS`); a port click says the web's sentence and draws nothing, a grip click changes nothing | `actions.rs` `Intent::Place` | `a_click_on_a_port_or_an_end_grip_is_not_a_drag`; `--demo ports` and `--demo connector-ends` click first through real input |
| The zoom readout counted device pixels, so 100% on a Retina Mac was half Miro's (VA 17:25 a) | The readout, its presets, *Actual size*, `--zoom` and the find cap speak in points per world unit (`app::readable_zoom` / `camera_zoom`); the camera, HUD and stored start view stay device. An empty board's fit shows its origin at 100% | `app.rs`, `actions.rs`, `options.rs` | `the_readable_zoom_is_points_per_world_unit` |
| Auto-fit cut words mid-word (VA 17:25 b) | VA's whole-word rule moved into `vellum-text` (`TextEngine::fit_whole_words`, `whole_word_size`, `cuts_a_word`); the desktop's text cache and the exporter use it, so canvas, export and velmd's export route agree. `fit_font_size` is unchanged | `autofit.rs`, `vellum-app/src/text.rs`, `vellum-project/src/export.rs` | VA's six tests, ported; `an_auto_fitted_sticky_never_cuts_a_word_a_smaller_size_keeps_whole` on the board's own path |
| Board ▸ Save as… renamed the open board and made no copy, under a button that says "Save a copy" (VP-ARRANGE 18:30) | `Ask::SaveAs`: flush, duplicate, name the copy, open it; the board keeps its name. An unusable name still opens the copy, as "… copy", with the error shown. The web's Save as does the same over velmd | `vellum-app/src/actions.rs` `save_copy_as`, `copy_named`; `shell.rs` `Ask` | `save_as_copies_the_board_under_the_new_name_and_keeps_the_original` |
| VP-ARRANGE's GPU-free `arrange.rs` needed its module line (VP-ARRANGE 18:30, 18:55) | `pub mod arrange;` after `pub mod snap;` | `vellum-project/src/lib.rs` | its 24 tests run in `vellum-project` |
| SVG text named one family, so it was Times wherever Inter is missing (VG 17:28) | `vellum_export::svg::FONT_FALLBACK` (VG's stack, ending `sans-serif`) after every `font-family`, unless the family already holds a comma | `svg.rs` | `every_font_family_falls_back_to_sans_serif_not_times` (A/B), `the_desktops_svg_export_falls_back_to_sans_serif` |

## Verification

- `cargo test --workspace --no-fail-fast` (through `velm-lock.sh`): every target passes except
  the known `vellum-render` `glass_budget` GPU-timing test. The first run also failed VG's
  `vellum-io` `the_writers_own_output_falls_back_and_stays_well_formed`, which encoded the
  old one-family writer; updated (below), and `cargo test -p vellum-io` passes (42).
- `cargo clippy --workspace --all-targets`: zero warnings.
  `cargo clippy --target wasm32-unknown-unknown -p vellum-web`: zero warnings. `Cargo.lock`
  already holds `unicode-linebreak` under vellum-text, so `--locked` builds are unaffected.
- Real input in the app (`HOME` and board in a scratch directory): `--demo ports` logged "a
  click on the "top" port drew nothing; a drag from it ... bound "top" -> "left"", and
  `--demo connector-ends` logged "a click on a selected connector's end grip changed nothing;
  a drag moved the end ... no second connector was made".
- Every new test that guards a fix was A/B'd against the unfixed code, as stated in its doc
  comment.

## Open, for others

- **VA:** `vellum-web/src/words.rs` can become a re-export of `vellum_text::cuts_a_word` and
  `TextEngine::whole_word_size` / `fit_whole_words`, so there is one copy.
- **VWEB:** `tools/wire.rs` `rebound` can become a wrapper over
  `vellum_project::connector::rebound`.
- **Done outside my paths, because my change broke it and VG has finished:** `vellum-io`
  `fonts.rs`. `FONT_FALLBACK` is now `pub use vellum_export::svg::FONT_FALLBACK;`, the module
  doc says the writer adds the stack itself, and the test checks that `with_font_fallback`
  leaves the writer's output unchanged and still adds one stack to a bare attribute.

## Not done, and why

- `fit_font_size` itself does not keep words whole; the rule runs after it. Folding it in needs
  the Miro SVG-oracle comparison re-run, and the reference captures are not on this machine.
- The HUD's ZOOM line and the timing log still print the camera's device zoom: they are
  diagnostics of what the renderer does.

## QA-4: the machine's fonts for the tab (the manager's decision, 18:00)

Arabic, Hebrew, CJK and emoji drew as NO GLYPH boxes in the tab, because its engine holds Inter
and nothing else. Velm must work offline, and the RAM a tab uses matters, so velmd (the local
sidecar) now serves the machine's own fonts, one face at a time, and only when a board needs
one. The logic is in `vellum-text`. The route (VB2) and the tab's glue (VA, and the owner of
`vellum-web/src/text.rs`) are specified in coordination.md, VNATIVE 18:29.

| Piece | Where | What it does |
|---|---|---|
| Resolution (velmd) | `fallback.rs`: `TextEngine::fallback_faces`, `fallback_face_file` | Shapes the wanted characters with the desktop engine and lists every face it drew a script with. A face it reached only as a last resort (Arial Unicode MS, 23 MB) is listed only for characters no listed face maps. Each face gets an id that is stable while its file is unchanged. |
| Order (both) | `families.rs`: `Families`, `settle_weights` | The families tried for each script. The desktop uses cosmic-text's lists for its platform, with Han changed (below). The tab uses the macOS and Windows lists together, so among the faces velmd sent it picks the one the desktop drew with. |
| Cutting (velmd) | `sfnt.rs` | One face of a `.ttc` as a standalone, checksummed font. For a colour face, only its metrics. |
| Asking (tab) | `fallback.rs`: `TextEngine::uncovered`, `FallbackRequests`, `add_fallback_face` | Asks for each character it has not got the desktop's face for, once per character and weight (bold needs a bold face, because there is no synthetic bold), in chunks of 256. A face of another script that maps the character does not count: Chinese in the Korean face is still asked for. It retries after a failure and fetches each face once. |
| Emoji (tab) | `drawn.rs`: `GlyphDrawer`, `set_glyph_drawer` | Shapes with the emoji face's metrics. A canvas then draws each glyph from the words it was shaped from: a whole cluster for one glyph, or its own character for each of several glyphs. |

**Measured on this Mac:**

| Script | Face sent | Size |
|---|---|---|
| Arabic | Geeza Pro | 0.30 MB |
| Hebrew | Arial | 0.76 MB |
| Chinese | Hiragino Sans GB W3 (bold: W6, 12.15 MB) | 11.62 MB |
| Japanese | Hiragino Sans W4, for kana and kanji alike | 7.23 MB |
| Korean | Apple SD Gothic Neo, one face of the 55 MB collection | 3.18 MB |
| Thai | Ayuthaya | 0.30 MB |
| Devanagari | Devanagari Sangam MN | 0.52 MB |
| Emoji | Apple Color Emoji, metrics only (the face is 192 MB) | 0.62 MB |

All eight QA scripts on one board come to 24.53 MB (Japanese and Chinese each bring their own
face). The tab then draws every sample in the same face as the desktop, glyph by glyph, and a
test checks that.

### Chinese: the smallest correct face (the manager's decision, 18:40)

The desktop drew Chinese in the 23.3 MB Arial Unicode MS, and bold Chinese in the Korean Apple SD
Gothic Neo. The cause: cosmic-text names PingFang SC for Han, and fontdb cannot see PingFang,
which ships inside a private framework. Measured on this Mac, one face each:

| Face | Size | GB 2312 hanzi mapped |
|---|---|---|
| PingFang SC (one face of `PingFangUI.ttc`, whose 32 faces share one glyph set) | 59.43 MB | 6,763 of 6,763 |
| Hiragino Sans GB W3 | 11.62 MB | 6,763 of 6,763 |
| Hiragino Sans GB W6 (bold) | 12.15 MB | 6,763 of 6,763 |
| Arial Unicode MS (before) | 23.27 MB | 6,763 of 6,763 |

Hiragino Sans GB is the smaller face, so Han is now drawn with it on the desktop and in the tab.
On Windows it is Microsoft YaHei, the document face of `msyh.ttc` (one face, cut the same way),
then its UI face. That was not measured, because there is no Windows machine here.

- **Two engines, one order.** `families.rs` puts Hiragino Sans GB (macOS) or Microsoft YaHei
  (Windows) first for Han. The locale no longer chooses the Han face: a board is a document, so
  it uses the same face on every machine and in a tab.
- **Weights.** Hiragino Sans GB has W3 and W6 only (OS/2 weights 300 and 600). cosmic-text's
  script fallback accepts a face only at exactly the weight asked for, so neither face was ever
  chosen. The files mark W3 as regular and W6 as bold (OS/2 `fsSelection`), so both engines
  register them at 400 and 700, the pair a browser's font matching makes of them too.
- **Japanese and Korean** keep their own faces: see the next section.

### CJK by language (the manager's correction)

Many Han characters are drawn differently in Japanese and Chinese (直, 骨 and 次 among them), so
a kanji in a Simplified Chinese face looks wrong to a Japanese reader. cosmic-text picks a face
per word, and every CJK character is a word of its own, so it cannot tell. `cjk.rs` decides per
paragraph, before shaping, and `TextEngine::shape` sets the paragraph's CJK characters (Han, kana,
Hangul, Bopomofo, CJK punctuation and full-width forms) in that language's face:

1. A paragraph with kana is Japanese. One with Hangul (and no kana) is Korean.
2. A paragraph with neither takes its block's language, so a kanji-only heading over a Japanese
   sentence stays Japanese, and a mixed line is set in one face.
3. A block with no cue takes the engine's language: the machine's locale on the desktop, and the
   one a tab is given with `TextEngine::set_locale` (`navigator.language`, VA's glue).
4. Otherwise, Chinese.

| Language | macOS | Windows |
|---|---|---|
| Japanese | Hiragino Sans (7.23 MB) | Yu Gothic |
| Korean | Apple SD Gothic Neo (3.18 MB) | Malgun Gothic |
| Chinese | Hiragino Sans GB (11.62 MB) | Microsoft YaHei |

- **Weights.** Each language's face is asked for at the span's own weight: regular 400, and bold
  at the face's weight nearest 700 (Hiragino Sans W7, Hiragino Sans GB W6 as 700, Apple SD Gothic
  Neo Bold).
- **What stays as before.** A character the block's own family maps stays in it, so a board set in
  a CJK typeface the user picked keeps it. A Han character the language's face lacks still falls
  back by script, to the Chinese face.
- **The tab.** `Wanted` carries the language. A request says it with a cue in its characters: a
  kana for Japanese and a Hangul syllable for Korean, adding の or 한 when the characters have none.
  velmd lays the request out as one line, so it reads the same cue, and a request with no cue is
  answered in Chinese whatever velmd's locale. The route is unchanged. A Japanese face that maps a
  Chinese line's hanzi does not stand in for the Chinese face: the tab still asks.
- **A Japanese board costs the tab 7.23 MB again** (Hiragino Sans alone), not 18.85 MB.

**Bundled fonts: +0.00 MB.** No script lacks a face on a stock system:

- Stock macOS has every script above, plus 102 Noto faces for minority scripts.
- The base install of Windows 10 and 11 (not an optional font package) covers them all, per
  Microsoft's font pages:
  - Arabic and Hebrew: Segoe UI and Tahoma.
  - CJK: Yu Gothic, YaHei, JhengHei and Malgun Gothic.
  - Thai, Lao and Khmer: Leelawadee UI.
  - The Indic scripts: Nirmala UI.
  - Ethiopic: Ebrima.
  - Syriac: Segoe UI Historic.
  - Emoji: Segoe UI Emoji.

**Emoji, the options measured.** The browser draws them, from 0.62 MB of metrics plus about 4 KB
of atlas per emoji per zoom level. The other options were rejected:

| Option | Why it was rejected |
|---|---|
| The 192 MB face in wasm | Far too much memory. |
| A Noto COLRv1 subset | No copy exists offline, and swash 0.2.10 draws COLR v0 only (it reads base-glyph layer records, with no paint graph), so the emoji would come out blank. |
| velmd rasterising each glyph | The same memory as the chosen option, plus a request per glyph and size, and an asynchronous glyph path in the tab. |

CJK stays as outlines on purpose. A dense board would cost thousands of canvas read-backs at
every zoom step. Also, a face the browser draws must never shape a joining script such as
Arabic, which a canvas would draw letter by letter in isolated forms.

**Windows:** the same path.

- fontdb reads `C:\Windows\Fonts`.
- A `.ttc` such as Yu Gothic or YaHei is cut to one face. Chinese is drawn in Microsoft YaHei.
- Segoe UI Emoji is a `COLR` face, so it travels as metrics and WebView2 draws it. The `COLR` test
  runs on any machine.
- `cargo check --target x86_64-pc-windows-msvc -p vellum-text` is clean.

**Tests (28 new):**

- `sfnt` (5): table checksums; tables byte for byte; one face of Geeza Pro's collection; Apple
  Color Emoji to metrics with every sequence still shaping alike; a COLR face; malformed files
  refused without a panic.
- `drawn` (5): each glyph's words; device size and slant; caching and forgetting; no drawer; a
  malformed picture refused; emoji families, skin tones, flags and keycaps as one glyph each;
  `TextEngine` stays `Send` for velmd.
- `fallback` (9): which characters need no glyph; the tab asks once per weight; a regular face
  does not cover bold; requests are chunked and retried; velmd's lists cover every character
  with no more faces than the desktop used; ids survive a restart and nonsense is refused;
  Chinese is drawn in one small face, regular and bold, on the desktop and in the tab; a Korean
  face that maps Chinese does not stand in for the Chinese face; and QA-4 end to end. In that
  test the bundle-only tab notes the words, asks velmd's engine, fetches and loads the faces,
  and then every sample shapes with no NO GLYPH, every glyph draws ink (the emoji by the
  drawer), and every glyph is drawn in the same face as on the desktop.
- `families` (3): the copied lists equal cosmic-text's own on the platform they came from (Han
  apart), for every script; the tab's lists are the macOS ones, then the Windows ones; Hiragino
  Sans GB is registered at 400 and 700, once.
- `cjk` (4): a locale's language; kana and Hangul cues; which characters go with the Han (CJK
  punctuation and full-width forms do; Latin, arrows and the CJK emoji do not); a paragraph
  without a cue takes its block's language, then the default.
- `fallback`, two more: `han_is_drawn_in_the_face_of_its_lines_language` (直, 骨 and 次 in Japanese,
  Chinese, Korean, mixed and kanji-only lines, regular and bold at 400 and 700, under each locale;
  then the tab: a Japanese line brings Hiragino Sans alone, under 8 MB, a Chinese line then brings
  Hiragino Sans GB, and every line is drawn as on the desktop) and
  `a_request_says_its_language_with_a_cue`.

**Not done here, and why:** the route and the glue belong to VB2 and to the vellum-web owners;
both have since landed (velmd `fonts.rs`, vellum-web `text.rs`). Glyph subsetting was not done (see `sfnt.rs`):
every new character would need a new cut, fontdb cannot swap a face in place, and a subset of
an Arabic or Indic face needs the whole substitution closure.
