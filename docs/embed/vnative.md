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
- **QA-4** (Arabic, Hebrew, CJK and emoji draw as NO GLYPH in the tab) needs fonts delivered
  to the browser, a decision for the manager (coordination.md, VNATIVE 17:55, with the
  measured face sizes and three options). `TextEngine::load_font` already adds a face to a live
  engine correctly (cosmic-text clears its match cache on `db_mut`); nothing else is missing on
  the engine side.
