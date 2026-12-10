//! An export's words before it is written (QA-12, `src/glyphs.rs`), natively: what a tab asks
//! for, what it counts as boxes before and after the machine's faces arrive, and a PDF's
//! pictured lines — drawn, placed where `vellum-export` sets the line, and left out of the text.
//! The crate only builds for wasm32, so the module is included by path.
//!
//! The faces come from this machine as velmd serves them (`TextEngine::new` and its
//! `fallback_faces`/`fallback_face_file`, the routes' own calls). A test that needs a script this
//! machine has no face for says so and passes, as `vellum-text`'s own tests do.

#[path = "../src/glyphs.rs"]
mod glyphs;

use std::collections::HashSet;

use glyphs::{Needs, Pictured, boxes_in, draw_line, lay_line, line_origin, picture_scale, settable};
use vellum_export::{
    Align, BoardSource, Color, FontSpec, Geometry, Item, ItemId, Kind, Rect, Scene, Scope, Snapshot,
    Span, TextBlock, TextLine, VAlign,
};
use vellum_text::{BUNDLED_FONTS, FallbackRequests, StyledText, TextEngine};

const WORLD: &str = "مرحبا 東京へようこそ สวัสดีครับ 🍎";

/// A tab's engine: the bundle and nothing else.
fn tab() -> TextEngine {
    TextEngine::with_fonts(BUNDLED_FONTS.iter().map(|font| font.to_vec())).expect("the bundled fonts load")
}

/// One round of the exchange `web/fonts.js` runs: every request noted goes to the desktop's
/// engine (velmd's), and each face it lists is fetched once and loaded. The faces loaded.
fn exchange(desktop: &mut TextEngine, tab: &mut TextEngine, requests: &mut FallbackRequests) -> usize {
    let mut loaded = 0;
    for want in requests.take() {
        for face in desktop.fallback_faces(&want.chars, want.bold) {
            if !requests.claim_face(&face.id) {
                continue;
            }
            let file = desktop.fallback_face_file(&face.id).expect("a listed face has a file");
            tab.add_fallback_face(file.bytes, file.drawn).expect("the file is one face");
            loaded += 1;
        }
    }
    loaded
}

/// A tab with the machine's faces for `words` loaded, as after an export waited for them; or
/// `None` when this machine lacks a face for some of them.
fn tab_with_faces_for(words: &str) -> Option<TextEngine> {
    let mut desktop = TextEngine::new().expect("the machine's fonts load");
    let mut engine = tab();
    let mut requests = FallbackRequests::default();
    let mut needs = Needs::default();
    needs.add(&mut engine, Some(&mut requests), &StyledText::plain(words), false);
    exchange(&mut desktop, &mut engine, &mut requests);
    let left = boxes_in(&mut engine, &StyledText::plain(words));
    if left.is_empty() {
        Some(engine)
    } else {
        eprintln!("skipped: this machine has no face for {left:?}");
        None
    }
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
    assert_eq!(boxes.iter().copied().collect::<HashSet<char>>(), expected, "boxes {boxes:?}");
    // A joiner draws nothing, so it is never a box of its own.
    assert!(!boxes.contains(&'\u{200d}'));

    // Over several paragraphs: a cluster is a byte range within its paragraph.
    let lines = StyledText::plain("first line\nสวัสดี\n\nlast: 東");
    let boxes: String = boxes_in(&mut engine, &lines).into_iter().collect();
    assert_eq!(boxes, "ดวสัี東".chars().collect::<std::collections::BTreeSet<_>>().into_iter().collect::<String>());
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
    assert_eq!(before.boxes.len(), wanted.chars().count(), "{:?}", before.box_chars());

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
    needs.add(&mut engine, Some(&mut requests), &StyledText::plain("Roadmap Q3\nGröße — naïve café"), true);
    assert!(!needs.asked);
    assert_eq!(needs.wanted_chars(), "");
    assert_eq!(needs.box_chars(), "");
    assert!(requests.take().is_empty());
}

#[test]
fn what_the_pdf_writer_can_set_itself() {
    let mut engine = tab();
    let bundled = glyphs::bundled_faces(&mut engine);
    assert!(!bundled.is_empty());
    // Helvetica, WinAnsi: Latin-1 and nothing past it.
    for (words, ok) in [("café, Größe", true), ("→ next", false), ("€5", false), ("שלום", false)] {
        let layout = lay_line(&mut engine, words, 14.0);
        assert_eq!(settable(&layout, words, false, &bundled), ok, "Helvetica, {words:?}");
    }
    // The embedded bundle: whatever Inter itself draws.
    let latin = "Größe — “quoted” café";
    assert!(settable(&lay_line(&mut engine, latin, 14.0), latin, true, &bundled));
    if let Some(mut loaded) = tab_with_faces_for("مرحبا") {
        let bundled = glyphs::bundled_faces(&mut loaded);
        let layout = lay_line(&mut loaded, "Hi مرحبا", 14.0);
        assert!(!settable(&layout, "Hi مرحبا", true, &bundled), "an Arabic face's glyphs are not Inter's");
    }
}

#[test]
fn a_pictured_line_is_as_sharp_as_print_within_its_ceilings() {
    // A4's long side over a 1,000-unit frame: 400 dpi is 4.68 pixels a unit.
    let page = 842.0 / 1000.0;
    let scale = picture_scale(page, 14.0, (300.0, 17.0)).unwrap();
    assert!((scale - page * 400.0 / 72.0).abs() < 1e-9, "{scale}");
    // A huge heading: no glyph drawn past 256 pixels.
    let scale = picture_scale(10.0, 200.0, (1500.0, 240.0)).unwrap();
    assert!(scale * 200.0 <= 256.0 + 1e-9, "{scale}");
    // A line as long as a street: coarser, never refused.
    let scale = picture_scale(10.0, 14.0, (200_000.0, 17.0)).unwrap();
    assert!(scale > 0.0 && scale < 1.0, "{scale}");
    assert_eq!(picture_scale(0.0, 14.0, (10.0, 10.0)), None);
}

#[test]
fn colours_compose_premultiplied() {
    assert_eq!(glyphs::mul(255, 255), 255);
    assert_eq!(glyphs::mul(255, 0), 0);
    assert_eq!(glyphs::mul(128, 255), 128);
    // Red at half coverage: premultiplied.
    assert_eq!(glyphs::tint([255, 0, 0, 255], 128), [128, 0, 0, 128]);
    // Opaque over anything is itself; half over opaque white is a mix.
    let mut pixel = [255, 255, 255, 255];
    glyphs::over(&mut pixel, [0, 0, 255, 255]);
    assert_eq!(pixel, [0, 0, 255, 255]);
    let mut pixel = [255, 255, 255, 255];
    glyphs::over(&mut pixel, [0, 0, 128, 128]);
    assert_eq!(pixel, [127, 127, 255, 255]);
}

#[test]
fn a_line_is_drawn_with_its_ink_and_turned_with_its_item() {
    let mut engine = tab();
    let layout = lay_line(&mut engine, "Hello, board", 20.0);
    let drawn = draw_line(&mut engine, &layout, 20.0, 4.0, [0, 0, 0, 255]).expect("drawn");
    assert!(drawn.has_ink());
    assert_eq!(drawn.boxes, 0);
    // The advance at 4 pixels a unit, and room around it.
    assert!(f64::from(drawn.width) > drawn.advance * 4.0, "{} vs {}", drawn.width, drawn.advance);
    assert!(drawn.pen.0 > 0.0 && drawn.pen.1 > 0.0 && drawn.pen.1 < f64::from(drawn.height));

    let rect = Rect::new(10.0, 20.0, f64::from(drawn.width) / 4.0, f64::from(drawn.height) / 4.0);
    let (turned, bounds) = drawn.turned(rect, 90.0, rect.centre()).expect("turned");
    assert!(turned.has_ink());
    // A quarter turn swaps the sides, about the same centre.
    assert!((f64::from(turned.width) - f64::from(drawn.height)).abs() <= 2.0);
    assert!((f64::from(turned.height) - f64::from(drawn.width)).abs() <= 2.0);
    assert!((bounds.centre().x - rect.centre().x).abs() < 0.5);
    assert!((bounds.centre().y - rect.centre().y).abs() < 0.5);
    let png = turned.encode().expect("a PNG");
    assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");

    // A line of nothing that prints: no ink.
    let blank = lay_line(&mut engine, "   ", 20.0);
    if let Some(drawn) = draw_line(&mut engine, &blank, 20.0, 4.0, [0, 0, 0, 255]) {
        assert!(!drawn.has_ink());
    }
}

/// `line_origin` is a copy of `vellum-export`'s placement (`valign_offset` is private there):
/// pinned to where its SVG writer sets the same lines, for every alignment.
#[test]
fn a_line_is_placed_where_the_writer_sets_it() {
    let font = FontSpec::new("Inter", 16.0);
    for align in [Align::Left, Align::Center, Align::Right] {
        for valign in [VAlign::Top, VAlign::Middle, VAlign::Bottom] {
            let mut block = TextBlock::plain("first line\nsecond, longer line\nthird", font.clone(), Color::BLACK);
            block.align = align;
            block.valign = valign;
            block.padding = 6.0;
            let mut item = Item::new(7, Kind::Sticky, Geometry::sticky(Rect::new(100.0, 50.0, 300.0, 200.0)));
            item.text = Some(block.clone());
            let scene = Scene::collect(&Snapshot::new(vec![item.clone()]), &Scope::Board).unwrap();
            let svg = vellum_export::svg::write(&scene, &vellum_export::svg::SvgOptions::default()).unwrap();
            let set: Vec<(f64, f64)> = svg
                .match_indices("<text x=\"")
                .map(|(at, _)| {
                    let rest = &svg[at + 9..];
                    let x: f64 = rest[..rest.find('"').unwrap()].parse().unwrap();
                    let rest = &rest[rest.find("y=\"").unwrap() + 3..];
                    let y: f64 = rest[..rest.find('"').unwrap()].parse().unwrap();
                    (x, y)
                })
                .collect();
            assert_eq!(set.len(), 3, "{svg}");
            for (line, (x, y)) in block.lines.iter().zip(set) {
                let advance = 40.0;
                let (start, baseline) = line_origin(&item, &block, line, advance);
                let anchor = match align {
                    Align::Left => start,
                    Align::Center => start + advance / 2.0,
                    Align::Right => start + advance,
                };
                assert!((anchor - x).abs() < 0.01, "{align:?}/{valign:?}: x {anchor} vs {x}");
                assert!((baseline - y).abs() < 0.01, "{align:?}/{valign:?}: y {baseline} vs {y}");
            }
        }
    }
}

/// A board of one frame: a sticky with a Latin line and `words`, and a text item with `words`
/// only, turned. Helvetica (no font supplied), as a PDF without the bundle embedded.
fn board(words: &str) -> Snapshot {
    let font = FontSpec::new("Inter", 14.0);
    let mut frame = Item::new(1, Kind::frame(0), Geometry::rect(Rect::new(0.0, 0.0, 800.0, 600.0)));
    frame.name = Some("Plan".into());
    let mut sticky = Item::new(2, Kind::Sticky, Geometry::sticky(Rect::new(40.0, 40.0, 240.0, 160.0)));
    sticky.frame = Some(ItemId(1));
    sticky.z = vellum_export::ZOrder::from_index(1);
    let mut block = TextBlock::new(vec![
        TextLine::new(17.0, vec![Span::new("Plan for Q3", font.clone(), Color::BLACK)]),
        TextLine::new(36.0, vec![Span::new(words, font.clone(), Color::rgb(200, 30, 30))]),
    ]);
    block.align = Align::Center;
    block.valign = VAlign::Top;
    sticky.text = Some(block);
    let mut text = Item::new(3, Kind::Text, Geometry::rect(Rect::new(300.0, 300.0, 300.0, 60.0)));
    text.frame = Some(ItemId(1));
    text.z = vellum_export::ZOrder::from_index(2);
    text.rotation = 30.0;
    text.text = Some(TextBlock::new(vec![TextLine::new(17.0, vec![Span::new(words, font, Color::BLACK)])]));
    Snapshot::new(vec![frame, sticky, text])
}

fn page_scale(frame: Rect) -> f64 {
    842.0 / frame.width.max(frame.height)
}

#[test]
fn a_pdf_line_its_writer_cannot_set_is_a_picture_where_the_line_goes() {
    let words = "مرحبا بالعالم";
    let Some(mut engine) = tab_with_faces_for(words) else { return };
    let snapshot = board(words);
    let pictured = Pictured::new(&snapshot, &mut engine, None, page_scale);
    assert_eq!((pictured.lines, pictured.boxes), (2, 0), "the sticky's second line and the text's line");

    let items: Vec<Item> = pictured.items().collect();
    let sticky = items.iter().find(|item| item.id == ItemId(2)).unwrap();
    let lines = &sticky.text.as_ref().unwrap().lines;
    assert_eq!(lines[0].plain_text(), "Plan for Q3", "a line the writer sets stays text");
    assert!(lines[1].is_blank(), "a pictured line is left out of the text");
    assert_eq!(lines[1].baseline, 36.0, "and keeps its place");
    let text = items.iter().find(|item| item.id == ItemId(3)).unwrap();
    assert!(text.text.as_ref().unwrap().is_empty());

    let pictures: Vec<&Item> = items.iter().filter(|item| item.kind == Kind::Image).collect();
    assert_eq!(pictures.len(), 2);
    for picture in &pictures {
        assert_eq!(picture.frame, Some(ItemId(1)), "on its item's page");
        assert_eq!(picture.rotation, 0.0, "turned in its pixels: the writer does not turn a picture");
        let image = pictured.image(picture.image.as_ref().unwrap()).expect("its PNG");
        let vellum_export::ImageData::Encoded { media_type, bytes } = image else { panic!("encoded") };
        assert_eq!(media_type, "image/png");
        assert_eq!(&bytes[..4], b"\x89PNG");
    }
    // Drawn just above its own item: above the sticky, below the text item.
    let sticky_picture = pictures.iter().find(|picture| picture.geometry.bounds().y < 200.0).unwrap();
    assert!(sticky_picture.z > sticky.z && sticky_picture.z < text.z);
    // The sticky's line, centred where the writer centres it, on its baseline (top-aligned:
    // the text box's top, 40, and the line's own baseline, 36).
    let bounds = sticky_picture.geometry.bounds();
    let centre = sticky.text_box().centre().x;
    assert!(bounds.x < centre && bounds.right() > centre, "{bounds:?}");
    assert!(bounds.y < 40.0 + 36.0 && bounds.y + bounds.height > 40.0 + 36.0, "{bounds:?}");
    // The turned line's picture covers the turned line: a line about 34 units tall and 100
    // wide, turned 30°, has bounds about 80 tall.
    let turned = pictures.iter().find(|picture| picture.geometry.bounds().y >= 200.0).unwrap();
    assert!(turned.geometry.bounds().height > 45.0, "{:?}", turned.geometry.bounds());

    // The file: the Latin line set in Helvetica, the Arabic in pictures, no `?` anywhere.
    let scene = Scene::collect(&pictured, &Scope::Board).unwrap();
    let pdf = vellum_export::pdf::write(&scene, &vellum_export::pdf::PdfOptions::new()).unwrap();
    let shown = shown_strings(&pdf);
    assert_eq!(shown, vec!["Plan for Q3".to_owned()], "only the Latin line is text");
    // Each picture, and the alpha mask a PNG with transparency is given.
    assert!(String::from_utf8_lossy(&pdf).matches("/Subtype /Image").count() >= 2);

    // Without the pictures, the writer's own Helvetica: the question marks this replaces.
    let scene = Scene::collect(&snapshot, &Scope::Board).unwrap();
    let plain = vellum_export::pdf::write(&scene, &vellum_export::pdf::PdfOptions::new()).unwrap();
    assert!(shown_strings(&plain).iter().any(|shown| shown.contains("?????")), "the writer alone writes `?`");
}

/// The strings a PDF's content streams show (`(…) Tj`), which the writer leaves uncompressed.
fn shown_strings(pdf: &[u8]) -> Vec<String> {
    let text = String::from_utf8_lossy(pdf);
    text.match_indices(") Tj")
        .filter_map(|(end, _)| {
            let open = text[..end].rfind('(')?;
            (end - open < 400).then(|| text[open + 1..end].to_owned())
        })
        .collect()
}

#[test]
fn a_selection_pictures_its_own_lines_and_names_them() {
    let words = "สวัสดีครับ";
    let Some(mut engine) = tab_with_faces_for(words) else { return };
    let snapshot = board(words);
    let only: HashSet<ItemId> = [ItemId(2)].into();
    let pictured = Pictured::new(&snapshot, &mut engine, Some(&only), page_scale);
    assert_eq!((pictured.lines, pictured.boxes), (1, 0), "the text item is not in the selection");
    let named: Vec<ItemId> = pictured.pictures_of(&only).collect();
    assert_eq!(named.len(), 1);
    let mut ids = vec![ItemId(2)];
    ids.extend(named);
    let scene = Scene::collect(&pictured, &Scope::selection(ids)).unwrap();
    assert!(scene.items.iter().any(|placed| placed.item.kind == Kind::Image), "the picture is in the scope");
}

#[test]
fn a_line_with_no_face_anywhere_is_still_pictured_and_its_boxes_are_counted() {
    // No face loaded: the Arabic is NO GLYPH boxes either way, and they are counted so the
    // export can say so — the person is told before the file is written (`Needs`).
    let mut engine = tab();
    let snapshot = board("مرحبا");
    let pictured = Pictured::new(&snapshot, &mut engine, None, page_scale);
    assert_eq!(pictured.lines, 2);
    assert!(pictured.boxes >= 10, "{} boxes", pictured.boxes);
}
