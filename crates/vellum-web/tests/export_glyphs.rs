//! An export's words before it is written (QA-12, `src/glyphs.rs`), natively: what a tab asks
//! for, and what it counts as boxes before and after the machine's faces arrive. The crate only
//! builds for wasm32, so the module is included by path. A PDF's pictured lines and the words
//! set over them are `vellum_project::pictured`, which the desktop shares: its tests are
//! `crates/vellum-project/tests/pictured.rs`.
//!
//! The faces come from this machine as velmd serves them (`TextEngine::new` and its
//! `fallback_faces`/`fallback_face_file`, the routes' own calls). A test that needs a script this
//! machine has no face for says so and passes, as `vellum-text`'s own tests do.

#[path = "../src/glyphs.rs"]
mod glyphs;

use std::collections::HashSet;

use glyphs::{Needs, boxes_in};
use vellum_text::{BUNDLED_FONTS, FallbackRequests, StyledText, TextEngine};

const WORLD: &str = "مرحبا 東京へようこそ สวัสดีครับ 🍎";

/// A tab's engine: the bundle and nothing else.
fn tab() -> TextEngine {
    TextEngine::with_fonts(BUNDLED_FONTS.iter().map(|font| font.to_vec()))
        .expect("the bundled fonts load")
}

/// One round of the exchange `web/fonts.js` runs: every request noted goes to the desktop's
/// engine (velmd's), and each face it lists is fetched once and loaded. The faces loaded.
fn exchange(
    desktop: &mut TextEngine,
    tab: &mut TextEngine,
    requests: &mut FallbackRequests,
) -> usize {
    let mut loaded = 0;
    for want in requests.take() {
        for face in desktop.fallback_faces(&want.chars, want.bold) {
            if !requests.claim_face(&face.id) {
                continue;
            }
            let file = desktop
                .fallback_face_file(&face.id)
                .expect("a listed face has a file");
            tab.add_fallback_face(file.bytes, file.drawn)
                .expect("the file is one face");
            loaded += 1;
        }
    }
    loaded
}

#[test]
fn boxes_are_the_characters_no_face_maps_read_in_their_own_words() {
    let mut engine = tab();
    let latin = StyledText::plain("Q3 plan — Größe, “café”");
    assert!(boxes_in(&mut engine, &latin).is_empty());

    let family = "👨\u{200d}👩\u{200d}👧";
    let boxes = boxes_in(&mut engine, &StyledText::plain(format!("{WORLD} {family}")));
    let expected: HashSet<char> = format!("{WORLD} {family}")
        .chars()
        .filter(|ch| *ch != ' ' && *ch != '\u{200d}')
        .collect();
    assert_eq!(
        boxes.iter().copied().collect::<HashSet<char>>(),
        expected,
        "boxes {boxes:?}"
    );
    // A joiner draws nothing, so it is never a box of its own.
    assert!(!boxes.contains(&'\u{200d}'));

    // Over several paragraphs: a cluster is a byte range within its paragraph.
    let lines = StyledText::plain("first line\nสวัสดี\n\nlast: 東");
    let boxes: String = boxes_in(&mut engine, &lines).into_iter().collect();
    assert_eq!(
        boxes,
        "ดวสัี東"
            .chars()
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect::<String>()
    );
}

#[test]
fn an_export_asks_once_for_every_face_and_counts_no_box_once_they_have_come() {
    let mut desktop = TextEngine::new().expect("the machine's fonts load");
    let mut engine = tab();
    let mut requests = FallbackRequests::default();
    let words = StyledText::plain(WORLD);

    // The ask pass: everything Inter lacks, asked for once.
    let mut asking = Needs::default();
    asking.add(&mut engine, Some(&mut requests), &words, false);
    assert!(asking.asked, "nothing was asked for");
    assert_eq!(asking.texts, 1);
    let wanted = asking.wanted_chars();
    for ch in WORLD.chars().filter(|ch| *ch != ' ') {
        assert!(wanted.contains(ch), "{ch} not wanted: {wanted:?}");
    }
    assert!(asking.boxes.is_empty(), "the ask pass counts nothing");

    // Asked again before any answer: nothing new goes out, so an export does not ask twice.
    let mut again = Needs::default();
    again.add(&mut engine, Some(&mut requests), &words, false);
    assert!(!again.asked);

    // Before the faces: every character but the spaces would be a box.
    let mut before = Needs::default();
    before.add(&mut engine, None, &words, true);
    assert_eq!(
        before.boxes.len(),
        wanted.chars().count(),
        "{:?}",
        before.box_chars()
    );

    if exchange(&mut desktop, &mut engine, &mut requests) == 0 {
        eprintln!("skipped: this machine lists no face for {WORLD}");
        return;
    }
    let mut after = Needs::default();
    after.add(&mut engine, None, &words, true);
    if !after.boxes.is_empty() {
        // Only acceptable where the machine has no face at all for them.
        let mut machine = TextEngine::new().unwrap();
        let unmapped = boxes_in(&mut machine, &words);
        assert_eq!(after.boxes, unmapped, "boxes left with the faces loaded");
        eprintln!("this machine has no face for {unmapped:?}");
    }
}

#[test]
fn a_latin_board_asks_for_nothing_and_has_nothing_to_wait_for() {
    let mut engine = tab();
    let mut requests = FallbackRequests::default();
    let mut needs = Needs::default();
    needs.add(
        &mut engine,
        Some(&mut requests),
        &StyledText::plain("Roadmap Q3\nGröße — naïve café"),
        true,
    );
    assert!(!needs.asked);
    assert_eq!(needs.wanted_chars(), "");
    assert_eq!(needs.box_chars(), "");
    assert!(requests.take().is_empty());
}
