//! Auto-fitted text keeps its words whole (`src/words.rs`), natively, with the fonts the tab
//! ships: the crate only builds for wasm32, so the pure module is included by path.

#[path = "../src/words.rs"]
mod words;

use vellum_text::{AutoFit, BUNDLED_FONTS, FitBox, LayoutParams, StyledText, TextEngine};
use words::{cuts_a_word, whole_word_size};

fn engine() -> TextEngine {
    TextEngine::with_fonts(BUNDLED_FONTS.iter().map(|font| font.to_vec()))
        .expect("the bundled fonts load")
}

/// The tab's own parameters for an auto-fitted block (`text.rs`, `resolve_size`).
fn params(width: f32) -> LayoutParams {
    LayoutParams { max_width: Some(width), ..Default::default() }
}

fn cuts_at(engine: &mut TextEngine, text: &str, size: f32, width: f32) -> bool {
    let styled = StyledText::plain(text);
    let layout = engine.layout(&styled, &params(width).with_font_size(size));
    cuts_a_word(&layout, text)
}

fn lines_at(engine: &mut TextEngine, text: &str, size: f32, width: f32) -> usize {
    let styled = StyledText::plain(text);
    engine.layout(&styled, &params(width).with_font_size(size)).lines.len()
}

/// What the tab sets `text` at in a `width` x `height` box: the search, then the whole-word
/// rule, exactly as `resolve_size` runs them. Also answers the search's own size.
fn fitted(engine: &mut TextEngine, text: &str, width: f32, height: f32) -> (f32, f32) {
    let styled = StyledText::plain(text);
    let options = AutoFit::default();
    let params = params(width);
    let found = engine.fit_font_size(&styled, &params, FitBox::new(width, height), &options);
    let kept = whole_word_size(engine, &styled, &params, width, found, &options);
    (found, kept)
}

#[test]
fn wherever_the_search_cuts_a_word_the_rule_brings_the_size_down_until_none_is_cut() {
    let mut engine = engine();
    let options = AutoFit::default();
    for text in ["reconnect edge", "onboarding", "Weekly reconnect with the onboarding team"] {
        // Every sticky shape from narrow and tall to wide and short, rather than one box picked
        // to show the defect: the rule must hold wherever the search lands.
        let mut reproduced = 0;
        for width in (80..=320).step_by(20).map(|w| w as f32) {
            for height in [120.0, 228.0, 360.0] {
                let (found, kept) = fitted(&mut engine, text, width, height);
                let shape = format!("{text:?} in {width}x{height}");
                if !cuts_at(&mut engine, text, found, width) {
                    assert_eq!(kept, found, "{shape}: nothing was cut, so nothing may change");
                    continue;
                }
                // Either the defect, reproduced — or a word too long for the box at any size,
                // which keeps the search's size (see the test below).
                if cuts_at(&mut engine, text, options.min_font_size, width) {
                    assert_eq!(kept, found, "{shape}");
                    continue;
                }
                reproduced += 1;
                assert!(kept < found, "{shape}: {kept} vs {found}");
                assert!(!cuts_at(&mut engine, text, kept, width), "{shape}: still cut at {kept}");
                // As large as it can be: a step up cuts again.
                let step = kept + options.tolerance * 2.0;
                assert!(
                    cuts_at(&mut engine, text, step, width),
                    "{shape}: {step} keeps every word whole too, so {kept} is not the largest"
                );
                // And it still fits the box.
                let extent =
                    engine.measure(&StyledText::plain(text), &params(width).with_font_size(kept));
                assert!(
                    extent.width <= width + 0.01 && extent.height <= height + 0.01,
                    "{shape}: {extent:?}"
                );
            }
        }
        assert!(
            reproduced > 0,
            "{text:?}: no box made the search cut a word, so this proves nothing"
        );
    }
}

#[test]
fn text_whose_words_are_already_whole_keeps_the_size_the_search_found() {
    let mut engine = engine();
    for (text, width, height) in [
        ("The quick brown fox", 300.0, 200.0),
        ("Ship it", 199.0, 228.0),
        ("a b c d e f g h i j k l m n o p", 120.0, 300.0),
    ] {
        let (found, kept) = fitted(&mut engine, text, width, height);
        assert!(!cuts_at(&mut engine, text, found, width), "{text:?}");
        assert_eq!(kept, found, "{text:?}");
    }
}

#[test]
fn a_word_too_long_for_the_box_at_any_size_keeps_the_largest_size_that_fits() {
    let mut engine = engine();
    let text = "Kraftfahrzeughaftpflichtversicherung";
    let (found, kept) = fitted(&mut engine, text, 40.0, 400.0);
    assert!(
        cuts_at(&mut engine, text, AutoFit::default().min_font_size, 40.0),
        "the floor still cuts it"
    );
    assert_eq!(kept, found, "cutting it at the smallest size would only make it harder to read");
}

#[test]
fn a_cut_is_a_line_starting_inside_a_word() {
    let mut engine = engine();
    let text = "Kraftfahrzeughaftpflichtversicherung";
    assert!(lines_at(&mut engine, text, 24.0, 60.0) > 1);
    assert!(cuts_at(&mut engine, text, 24.0, 60.0));
    // One line, nothing to cut.
    assert!(!cuts_at(&mut engine, text, 24.0, 2000.0));
}

#[test]
fn breaks_the_line_breaker_allows_are_not_cuts() {
    let mut engine = engine();
    // After a space (wherever the wrapped space hangs).
    assert_eq!(lines_at(&mut engine, "hello world", 40.0, 150.0), 2);
    assert!(!cuts_at(&mut engine, "hello world", 40.0, 150.0));
    // After a hyphen.
    assert!(lines_at(&mut engine, "well-known", 40.0, 150.0) > 1);
    assert!(!cuts_at(&mut engine, "well-known", 40.0, 150.0));
    // Between ideographs, which take no spaces: every boundary is a break opportunity.
    let ideographs = "日本語のテキストです";
    assert!(lines_at(&mut engine, ideographs, 40.0, 90.0) > 1);
    assert!(!cuts_at(&mut engine, ideographs, 40.0, 90.0));
    // A new paragraph is a new line, not a cut, even inside what reads as one word.
    assert_eq!(lines_at(&mut engine, "alpha\nbeta", 20.0, 1000.0), 2);
    assert!(!cuts_at(&mut engine, "alpha\nbeta", 20.0, 1000.0));
}

#[test]
fn a_styled_word_is_measured_as_it_is_drawn() {
    // A bold run inside a word is still one word: the cut is found through the real layout,
    // spans and all, rather than by re-measuring plain text.
    let mut engine = engine();
    let text = StyledText::from_spans(vec![
        vellum_text::TextSpan::plain("re"),
        vellum_text::TextSpan::new(
            "connect",
            vellum_text::SpanStyle { bold: true, ..vellum_text::SpanStyle::plain() },
        ),
        vellum_text::TextSpan::plain(" edge"),
    ]);
    let plain = text.to_plain();
    let options = AutoFit::default();
    let params = params(200.0);
    let found = engine.fit_font_size(&text, &params, FitBox::new(200.0, 228.0), &options);
    let kept = whole_word_size(&mut engine, &text, &params, 200.0, found, &options);
    let layout = engine.layout(&text, &params.with_font_size(kept));
    assert!(!cuts_a_word(&layout, &plain), "{kept}");
    assert!(kept <= found);
}
