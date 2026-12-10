//! A widget's measured words ask for their faces (`src/widgets/shaper.rs`, QA-4), natively, with
//! the fonts a tab starts with: the crate only builds for wasm32, so the module is included by
//! path.

#[path = "../src/widgets/shaper.rs"]
mod shaper;

use shaper::Shaper;
use vellum_text::{BUNDLED_FONTS, FallbackRequests, LayoutParams, StyledText, TextEngine};

fn engine() -> TextEngine {
    TextEngine::with_fonts(BUNDLED_FONTS.iter().map(|font| font.to_vec()))
        .expect("the bundled fonts load")
}

fn asked(fonts: &mut FallbackRequests) -> String {
    fonts.take().into_iter().map(|want| want.chars).collect()
}

#[test]
fn a_measured_label_asks_for_what_inter_lacks_once() {
    let mut engine = engine();
    let mut fonts = FallbackRequests::default();
    let params = LayoutParams::default();
    let world = "مرحبا 東京へようこそ 🍎";
    {
        let mut shaper = Shaper::from((&mut engine, &mut fonts));
        shaper.measure(&StyledText::plain("Q3 plan"), &params);
        let latin = shaper.tally();
        assert_eq!((latin.labels, latin.missing), (1, 0));
        shaper.measure(&StyledText::plain(world), &params);
        // The same characters again, as a table asks a cell twice and a press lays it out anew.
        shaper.measure(&StyledText::plain("🍎 こそ東京 مرحبا"), &params);
        // Counted every time, asked once: the count is what a layout measured.
        let since = shaper.tally().since(latin);
        assert_eq!((since.labels, since.missing), (2, 2));
    }
    let wants = fonts.take();
    let wanted: String = wants.iter().map(|want| want.chars.as_str()).collect();
    let mut expected: Vec<char> = world.chars().filter(|ch| *ch != ' ').collect();
    expected.sort_unstable();
    expected.dedup();
    // Each character once, and nothing Inter maps. A Japanese request with no kana of its own
    // would carry the cue `の`; this one has its kana.
    let mut got: Vec<char> = wanted.chars().collect();
    got.sort_unstable();
    assert_eq!(got, expected, "asked for {wanted:?}");
    // The kanji go with the kana, so velmd answers with a Japanese face, not a Chinese one.
    let kanji = wants.iter().find(|want| want.chars.contains('東')).expect("東 asked for");
    assert!(kanji.chars.contains('へ'), "東京 went without its kana: {wants:?}");

    let mut shaper = Shaper::from((&mut engine, &mut fonts));
    shaper.measure(&StyledText::plain("مرحبا"), &params);
    assert!(asked(&mut fonts).is_empty(), "asked twice");
}

#[test]
fn a_second_question_about_the_same_words_asks_nothing_and_asking_changes_no_measurement() {
    let mut engine = engine();
    let mut fonts = FallbackRequests::default();
    let text = StyledText::plain("กราฟ");
    let params = LayoutParams::default();
    let plain = engine.measure(&text, &params);
    let again = Shaper::from((&mut engine, &mut fonts)).measure_again(&text, &params);
    assert!(asked(&mut fonts).is_empty(), "measure_again asked");
    let first = Shaper::from((&mut engine, &mut fonts)).measure(&text, &params);
    let mut wanted: Vec<char> = asked(&mut fonts).chars().collect();
    wanted.sort_unstable();
    let mut thai: Vec<char> = "กราฟ".chars().collect();
    thai.sort_unstable();
    assert_eq!(wanted, thai);
    assert_eq!((plain.width, plain.height), (first.width, first.height));
    assert_eq!((again.width, again.height), (first.width, first.height));
}
