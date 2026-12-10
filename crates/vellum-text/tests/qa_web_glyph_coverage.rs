//! QA-VELM, QA-4 (see `docs/embed/qa-velm.md`): the browser's text engine has no face for most
//! of the world's scripts or for emoji.
//!
//! `vellum-web` builds its engine with `TextEngine::with_fonts(BUNDLED_FONTS)`: Inter Regular and
//! Bold, and nothing else (a tab has no system fonts to scan). The desktop's `TextEngine::new`
//! also loads the machine's fonts, so the same board reads there. In the web client (and so in
//! Open Bot Code's Velm tab) words in Arabic, Hebrew, Japanese, Chinese or Korean, and emoji, are
//! shaped to glyph 0 and drawn as the font's NO GLYPH box. Seen in WKWebView on a sticky pasted
//! from Miro (`web/tests/qa_wkwebview.mjs`, run `io`).
//!
//! Open bug, so ignored by default:
//! `cargo test -p vellum-text --test qa_web_glyph_coverage -- --ignored`

use vellum_text::{BUNDLED_FONTS, LayoutParams, SpanStyle, StyledText, TextEngine, TextSpan};

/// Glyphs shaped to 0 (`.notdef`) for `sample`, in the browser's engine.
fn missing(engine: &mut TextEngine, sample: &str) -> usize {
    let text = StyledText::from_spans([TextSpan::new(sample, SpanStyle::default())]);
    let layout = engine.layout(&text, &LayoutParams::default());
    layout.glyphs().filter(|glyph| glyph.glyph_id == 0).count()
}

#[test]
fn latin_words_have_glyphs_in_the_browser_engine() {
    let mut engine = TextEngine::with_fonts(BUNDLED_FONTS.iter().map(|face| face.to_vec()))
        .expect("the bundled faces parse");
    assert_eq!(missing(&mut engine, "Größe, “quotes” & café"), 0);
}

#[test]
#[ignore = "QA-4 open bug: the web client's fonts cover Latin, Greek and Cyrillic only"]
fn common_scripts_and_emoji_have_glyphs_in_the_browser_engine() {
    let mut engine = TextEngine::with_fonts(BUNDLED_FONTS.iter().map(|face| face.to_vec()))
        .expect("the bundled faces parse");
    let samples = [
        ("Arabic", "طلبات الدمج"),
        ("Hebrew", "שלום עולם"),
        ("Japanese", "日本語のテキスト"),
        ("Chinese", "中文文本"),
        ("Korean", "한국어 텍스트"),
        ("emoji", "😬👍"),
    ];
    let report: Vec<String> = samples
        .iter()
        .map(|(script, sample)| (script, missing(&mut engine, sample)))
        .filter(|(_, count)| *count > 0)
        .map(|(script, count)| format!("{script}: {count} glyphs missing"))
        .collect();
    assert!(
        report.is_empty(),
        "the browser engine draws NO GLYPH boxes for {}",
        report.join(", ")
    );
}

/// The reference: the desktop's engine (system fonts too) on this machine. Ignored because it
/// depends on the fonts installed; on macOS the scripts are covered, which makes QA-4 web-only.
#[test]
#[ignore = "reference: depends on the machine's fonts"]
fn the_desktop_engine_covers_the_same_scripts_here() {
    let mut engine = TextEngine::new().expect("system fonts");
    for (script, sample) in [
        ("Arabic", "طلبات الدمج"),
        ("Hebrew", "שלום עולם"),
        ("Japanese", "日本語のテキスト"),
        ("Korean", "한국어 텍스트"),
    ] {
        assert_eq!(missing(&mut engine, sample), 0, "{script}");
    }
    println!(
        "emoji glyphs missing on the desktop engine too: {}",
        missing(&mut engine, "😬👍")
    );
}
