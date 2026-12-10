//! A PDF's pictured lines through the door the desktop and the browser share
//! (`vellum_project::pictured`): each line the writer cannot set is drawn where the line goes,
//! and a PDF reader's rules (`vellum-export`'s `tests/pdf_reader`) read its words back from the
//! invisible text over the picture — Arabic, Hebrew, Japanese, Thai, emoji — as the board has
//! them, where the picture shows them.
//!
//! Two engines, as the two front ends have them: the desktop's (`TextEngine::new`, the
//! machine's faces) and a tab's (the bundle, with the machine's faces fetched for the words as
//! `web/fonts.js` fetches them from velmd). The words come from the shaper's clusters, so they
//! read back whatever faces drew the picture; a test that looks at a picture needs a face for
//! its script, and on a machine with none says so and passes, as `vellum-text`'s own tests do.

#[path = "../../vellum-export/tests/pdf_reader/mod.rs"]
mod pdf_reader;

use std::collections::{BTreeSet, HashSet};

use pdf_reader::{Document, Glyph, Value, lines, operations, without_invisible_words};
use vellum_export::pdf::{PageSize, PdfOptions};
use vellum_export::{
    Align, BoardSource, Color, FontSpec, Geometry, ImageData, Item, ItemId, Kind, Rect, Scene,
    Scope, Snapshot, Span, TextBlock, TextLine, VAlign, ZOrder,
};
use vellum_project::pictured::{
    self, Pictured, bundled_faces, draw_line, lay_line, over, picture_scale, settable, tint,
};
use vellum_text::{BUNDLED_FONTS, FallbackRequests, StyledText, TextEngine, needs_no_glyph};

const ARABIC: &str = "السلام عليكم";
const HEBREW: &str = "שלום עולם";
const YEAR: &str = "عام 2024";
const JAPANESE: &str = "東京へようこそ";
const THAI: &str = "สวัสดีครับ";
const EMOJI: &str = "🍎 👨\u{200d}👩\u{200d}👧 ❤\u{fe0f} 🇯🇵 👋🏽";
const SCRIPTS: [&str; 6] = [ARABIC, HEBREW, YEAR, JAPANESE, THAI, EMOJI];
/// Emoji among Arabic words: a heart and its variation selector, a hand and its skin tone.
const LOVE: &str = "أحبك ❤\u{fe0f} كثيرا 👋🏽";
/// A right-to-left line that ends in Latin.
const ENDING: &str = "مرحبا abc";
/// A left-to-right line with Arabic in it.
const MIXED: &str = "Hi مرحبا there";

/// A tab's engine before any face came: the bundle and nothing else.
fn bundle() -> TextEngine {
    TextEngine::with_fonts(BUNDLED_FONTS.iter().map(|font| font.to_vec()))
        .expect("the bundled fonts load")
}

/// The desktop's engine: the machine's faces.
fn machine() -> TextEngine {
    TextEngine::new().expect("the machine's fonts load")
}

/// The characters of `words` that come out as NO GLYPH in `engine`, read in their own words
/// (`vellum-web`'s `boxes_in`, for one line).
fn boxes(engine: &mut TextEngine, words: &str) -> BTreeSet<char> {
    let layout = lay_line(engine, words, 14.0);
    layout
        .glyphs()
        .filter(|glyph| glyph.glyph_id == 0)
        .filter_map(|glyph| words.get(glyph.cluster.clone()))
        .flat_map(str::chars)
        .filter(|ch| !needs_no_glyph(*ch))
        .collect()
}

/// One round of the exchange `web/fonts.js` runs: every request noted goes to the desktop's
/// engine (velmd's), and each face it lists is fetched once and loaded.
fn exchange(desktop: &mut TextEngine, tab: &mut TextEngine, requests: &mut FallbackRequests) {
    for want in requests.take() {
        for face in desktop.fallback_faces(&want.chars, want.bold) {
            if requests.claim_face(&face.id) {
                let file = desktop
                    .fallback_face_file(&face.id)
                    .expect("a listed face has a file");
                tab.add_fallback_face(file.bytes, file.drawn)
                    .expect("the file is one face");
            }
        }
    }
}

/// A tab with the machine's faces for `words` loaded, as after an export waited for them.
fn tab_for(words: &str) -> TextEngine {
    let mut desktop = machine();
    let mut tab = bundle();
    let mut requests = FallbackRequests::default();
    requests.note(&mut tab, &StyledText::plain(words));
    exchange(&mut desktop, &mut tab, &mut requests);
    tab
}

/// Whether `engine` draws all of `words`; says which it cannot when it does not.
fn draws_all(engine: &mut TextEngine, words: &str) -> bool {
    let missing = boxes(engine, words);
    if !missing.is_empty() {
        eprintln!("this machine has no face for {missing:?}: their pictures are boxes");
    }
    missing.is_empty()
}

/// The two front ends' engines for `words`: the desktop's, and a tab's after the exchange.
fn engines_for(words: &str) -> [(&'static str, TextEngine); 2] {
    [("desktop", machine()), ("tab", tab_for(words))]
}

fn page_scale(frame: Rect) -> f64 {
    PageSize::default().points_per_unit(frame)
}

/// A board of one frame: a sticky with a Latin line set as text and `words`, centred; a text
/// item turned 30° with `words`. No font supplied: Helvetica, as the desktop's PDF.
fn board(words: &str) -> Snapshot {
    let font = FontSpec::new("Inter", 14.0);
    let mut frame = Item::new(
        1,
        Kind::frame(0),
        Geometry::rect(Rect::new(0.0, 0.0, 800.0, 600.0)),
    );
    frame.name = Some("Plan".into());
    let mut sticky = Item::new(
        2,
        Kind::Sticky,
        Geometry::sticky(Rect::new(40.0, 40.0, 240.0, 160.0)),
    );
    sticky.frame = Some(ItemId(1));
    sticky.z = ZOrder::from_index(1);
    let mut block = TextBlock::new(vec![
        TextLine::new(
            17.0,
            vec![Span::new("Plan for Q3", font.clone(), Color::BLACK)],
        ),
        TextLine::new(
            36.0,
            vec![Span::new(words, font.clone(), Color::rgb(200, 30, 30))],
        ),
    ]);
    block.align = Align::Center;
    block.valign = VAlign::Top;
    sticky.text = Some(block);
    let mut text = Item::new(
        3,
        Kind::Text,
        Geometry::rect(Rect::new(300.0, 300.0, 300.0, 60.0)),
    );
    text.frame = Some(ItemId(1));
    text.z = ZOrder::from_index(2);
    text.rotation = 30.0;
    text.text = Some(TextBlock::new(vec![TextLine::new(
        17.0,
        vec![Span::new(words, font, Color::BLACK)],
    )]));
    Snapshot::new(vec![frame, sticky, text])
}

/// The invisible words of a PDF's pages, as a reader puts them into lines.
fn read_words(pdf: &[u8]) -> Vec<String> {
    let document = Document::parse(pdf);
    document
        .pages()
        .into_iter()
        .flat_map(|page| {
            let glyphs: Vec<Glyph> = document
                .glyphs(page)
                .into_iter()
                .filter(|glyph| glyph.mode == 3)
                .collect();
            lines(&glyphs)
                .into_iter()
                .map(|line| line.text())
                .collect::<Vec<_>>()
        })
        .collect()
}

/// The strings a PDF's content streams show as set text (`(…) Tj`), which the writer leaves
/// uncompressed.
fn shown_strings(pdf: &[u8]) -> Vec<String> {
    let text = String::from_utf8_lossy(pdf);
    text.match_indices(") Tj")
        .filter_map(|(end, _)| {
            let open = text[..end].rfind('(')?;
            (end - open < 400).then(|| text[open + 1..end].to_owned())
        })
        .collect()
}

/// Whether some order of `clusters` spells `words` from byte `from` on: each character in
/// exactly one cluster.
fn spells(words: &str, from: usize, clusters: &mut Vec<String>) -> bool {
    if clusters.is_empty() {
        return from == words.len();
    }
    for index in 0..clusters.len() {
        if !clusters[index].is_empty() && words[from..].starts_with(clusters[index].as_str()) {
            let cluster = clusters.remove(index);
            let found = spells(words, from + cluster.len(), clusters);
            clusters.insert(index, cluster);
            if found {
                return true;
            }
        }
    }
    false
}

#[test]
fn what_the_pdf_writer_can_set_itself() {
    let mut engine = bundle();
    let bundled = bundled_faces(&mut engine);
    assert!(!bundled.is_empty());
    // Helvetica, WinAnsi: Latin-1 and nothing past it.
    for (words, ok) in [
        ("café, Größe", true),
        ("→ next", false),
        ("€5", false),
        ("שלום", false),
    ] {
        let layout = lay_line(&mut engine, words, 14.0);
        assert_eq!(
            settable(&layout, words, false, &bundled),
            ok,
            "Helvetica, {words:?}"
        );
    }
    // The embedded bundle: whatever Inter itself draws.
    let latin = "Größe — “quoted” café";
    assert!(settable(
        &lay_line(&mut engine, latin, 14.0),
        latin,
        true,
        &bundled
    ));
    for (front, mut engine) in engines_for("مرحبا") {
        if !draws_all(&mut engine, "مرحبا") {
            continue;
        }
        let bundled = bundled_faces(&mut engine);
        let layout = lay_line(&mut engine, "Hi مرحبا", 14.0);
        assert!(
            !settable(&layout, "Hi مرحبا", true, &bundled),
            "{front}: an Arabic face's glyphs are not Inter's"
        );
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
    assert_eq!(pictured::mul(255, 255), 255);
    assert_eq!(pictured::mul(255, 0), 0);
    assert_eq!(pictured::mul(128, 255), 128);
    // Red at half coverage: premultiplied.
    assert_eq!(tint([255, 0, 0, 255], 128), [128, 0, 0, 128]);
    // Opaque over anything is itself; half over opaque white is a mix.
    let mut pixel = [255, 255, 255, 255];
    over(&mut pixel, [0, 0, 255, 255]);
    assert_eq!(pixel, [0, 0, 255, 255]);
    let mut pixel = [255, 255, 255, 255];
    over(&mut pixel, [0, 0, 128, 128]);
    assert_eq!(pixel, [127, 127, 255, 255]);
}

#[test]
fn a_line_is_drawn_with_its_ink_and_turned_with_its_item() {
    let mut engine = bundle();
    let layout = lay_line(&mut engine, "Hello, board", 20.0);
    let drawn = draw_line(&mut engine, &layout, 20.0, 4.0, [0, 0, 0, 255]).expect("drawn");
    assert!(drawn.has_ink());
    assert_eq!(drawn.boxes, 0);
    // The advance at 4 pixels a unit, and room around it.
    assert!(
        f64::from(drawn.width) > drawn.advance * 4.0,
        "{} vs {}",
        drawn.width,
        drawn.advance
    );
    assert!(drawn.pen.0 > 0.0 && drawn.pen.1 > 0.0 && drawn.pen.1 < f64::from(drawn.height));

    let rect = Rect::new(
        10.0,
        20.0,
        f64::from(drawn.width) / 4.0,
        f64::from(drawn.height) / 4.0,
    );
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

/// `TextBlock::line_origin`, where a picture and its words go, is where the SVG writer sets the
/// same line, for every alignment.
#[test]
fn a_line_is_placed_where_the_writer_sets_it() {
    let font = FontSpec::new("Inter", 16.0);
    for align in [Align::Left, Align::Center, Align::Right] {
        for valign in [VAlign::Top, VAlign::Middle, VAlign::Bottom] {
            let mut block = TextBlock::plain(
                "first line\nsecond, longer line\nthird",
                font.clone(),
                Color::BLACK,
            );
            block.align = align;
            block.valign = valign;
            block.padding = 6.0;
            let mut item = Item::new(
                7,
                Kind::Sticky,
                Geometry::sticky(Rect::new(100.0, 50.0, 300.0, 200.0)),
            );
            item.text = Some(block.clone());
            let scene = Scene::collect(&Snapshot::new(vec![item.clone()]), &Scope::Board).unwrap();
            let svg = vellum_export::svg::write(&scene, &vellum_export::svg::SvgOptions::default())
                .unwrap();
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
                let origin = block.line_origin(item.text_box(), line, advance);
                let anchor = match align {
                    Align::Left => origin.x,
                    Align::Center => origin.x + advance / 2.0,
                    Align::Right => origin.x + advance,
                };
                assert!(
                    (anchor - x).abs() < 0.01,
                    "{align:?}/{valign:?}: x {anchor} vs {x}"
                );
                assert!(
                    (origin.y - y).abs() < 0.01,
                    "{align:?}/{valign:?}: y {} vs {y}",
                    origin.y
                );
            }
        }
    }
}

/// `pictured::words` over real shaping, both front ends' engines: every character once, the
/// clusters left to right and edge to edge across the line's advance, a right-to-left line's
/// first words on the right.
#[test]
fn a_lines_words_are_its_clusters_left_to_right_each_character_once() {
    for words in SCRIPTS.into_iter().chain([
        LOVE,
        ENDING,
        "Hi مرحبا 42 there",
        "a\u{200d}b",
        "e\u{301}\u{301}",
    ]) {
        for (front, mut engine) in engines_for(words) {
            let layout = lay_line(&mut engine, words, 16.0);
            let said = pictured::words(&layout, words, 16.0);
            assert_eq!(said.size, 16.0);
            assert!((said.advance - f64::from(layout.lines[0].width)).abs() < 1e-9);
            let mut x = said.clusters[0].x;
            assert!(
                x.abs() < 1e-3,
                "{front} {words:?}: the first cluster at {x}"
            );
            for cluster in &said.clusters {
                assert!(
                    (cluster.x - x).abs() < 1e-3,
                    "{front} {words:?}: {cluster:?} at {}, not {x}",
                    cluster.x
                );
                assert!(
                    cluster.width >= 0.0 && !cluster.text.is_empty(),
                    "{front} {words:?}: {cluster:?}"
                );
                x = cluster.x + cluster.width;
            }
            assert!(
                (x - said.advance).abs() < 1e-3,
                "{front} {words:?}: clusters end at {x}, the line at {}",
                said.advance
            );
            let mut texts: Vec<String> = said
                .clusters
                .iter()
                .map(|cluster| cluster.text.clone())
                .collect();
            assert!(
                spells(words, 0, &mut texts),
                "{front} {words:?}: {:?}",
                said.clusters
            );
            // The line reads the way of its first letter, and its first cluster is at that end.
            let right_to_left = [ARABIC, HEBREW, YEAR, LOVE, ENDING].contains(&words);
            assert_eq!(said.right_to_left, right_to_left, "{front} {words:?}");
            let first = if right_to_left {
                said.clusters.last()
            } else {
                said.clusters.first()
            };
            assert!(
                words.starts_with(first.unwrap().text.as_str()),
                "{front} {words:?}: {:?}",
                said.clusters
            );
            // Each cluster reads as the shaper resolved it: a right-to-left letter and anything
            // among such letters but a number right to left; any other letter, a number, and
            // everything in a left-to-right line of no such letter, left to right.
            for cluster in &said.clusters {
                let ch = cluster.text.chars().next().unwrap();
                let expected = if pdf_reader::right_to_left(ch) {
                    Some(true)
                } else if ch.is_alphabetic() || ch.is_numeric() {
                    Some(false)
                } else if [ARABIC, HEBREW, LOVE].contains(&words) {
                    // Among right-to-left letters only.
                    Some(true)
                } else if !words.chars().any(pdf_reader::right_to_left) {
                    Some(false)
                } else {
                    // A space between two directions takes the line's own (UAX #9, N1 and N2).
                    None
                };
                if let Some(expected) = expected {
                    assert_eq!(
                        cluster.right_to_left, expected,
                        "{front} {words:?}: {cluster:?}"
                    );
                }
            }
        }
    }
    let mut engine = bundle();
    assert!(
        pictured::words(&lay_line(&mut engine, "", 16.0), "", 16.0)
            .clusters
            .is_empty()
    );
}

#[test]
fn a_pdf_line_its_writer_cannot_set_is_a_picture_with_its_words_over_it() {
    let words = "مرحبا بالعالم";
    for (front, mut engine) in engines_for(words) {
        if !draws_all(&mut engine, words) {
            continue;
        }
        let snapshot = board(words);
        let pictured = Pictured::new(&snapshot, &mut engine, None, page_scale);
        assert_eq!(
            (pictured.lines, pictured.boxes, pictured.left),
            (2, 0, 0),
            "{front}: the sticky's line, the text's"
        );

        let items: Vec<Item> = pictured.items().collect();
        let sticky = items.iter().find(|item| item.id == ItemId(2)).unwrap();
        let block = sticky.text.as_ref().unwrap();
        assert!(
            block.lines[0].pictured.is_none(),
            "{front}: a line the writer sets stays text"
        );
        let said = block.lines[1]
            .pictured
            .as_ref()
            .expect("a pictured line keeps its words");
        assert!(!said.clusters.is_empty());
        assert_eq!(
            block.lines[1].plain_text(),
            words,
            "{front}: and its spans, which the writer leaves unset"
        );
        assert_eq!(block.lines[1].baseline, 36.0, "{front}: and its place");

        let pictures: Vec<&Item> = items
            .iter()
            .filter(|item| item.kind == Kind::Image)
            .collect();
        assert_eq!(pictures.len(), 2);
        for picture in &pictures {
            assert_eq!(picture.frame, Some(ItemId(1)), "on its item's page");
            assert_eq!(
                picture.rotation, 0.0,
                "turned in its pixels: the writer does not turn a picture"
            );
            let image = pictured
                .image(picture.image.as_ref().unwrap())
                .expect("its PNG");
            let ImageData::Encoded { media_type, bytes } = image else {
                panic!("encoded")
            };
            assert_eq!(media_type, "image/png");
            assert_eq!(&bytes[..4], b"\x89PNG");
        }
        // Drawn just above its own item: above the sticky, below the text item.
        let text = items.iter().find(|item| item.id == ItemId(3)).unwrap();
        let sticky_picture = pictures
            .iter()
            .find(|picture| picture.geometry.bounds().y < 200.0)
            .unwrap();
        assert!(sticky_picture.z > sticky.z && sticky_picture.z < text.z);
        // The sticky's line, centred where the writer centres it, on its baseline (top-aligned:
        // the text box's top, 40, and the line's own baseline, 36).
        let bounds = sticky_picture.geometry.bounds();
        let centre = sticky.text_box().centre().x;
        assert!(bounds.x < centre && bounds.right() > centre, "{bounds:?}");
        assert!(
            bounds.y < 40.0 + 36.0 && bounds.y + bounds.height > 40.0 + 36.0,
            "{bounds:?}"
        );
        // The turned line's picture covers the turned line: a line about 34 units tall and 100
        // wide, turned 30°, has bounds about 80 tall.
        let turned = pictures
            .iter()
            .find(|picture| picture.geometry.bounds().y >= 200.0)
            .unwrap();
        assert!(
            turned.geometry.bounds().height > 45.0,
            "{:?}",
            turned.geometry.bounds()
        );

        // The file: the Latin line set in Helvetica, the Arabic in pictures with its words over
        // them, read back as the board has them; no `?` anywhere.
        let scene = Scene::collect(&pictured, &Scope::Board).unwrap();
        let pdf = vellum_export::pdf::write(&scene, &PdfOptions::new()).unwrap();
        assert_eq!(
            shown_strings(&pdf),
            vec!["Plan for Q3".to_owned()],
            "{front}: only the Latin line is set text"
        );
        assert_eq!(
            read_words(&pdf),
            vec![words.to_owned(), words.to_owned()],
            "{front}"
        );
        assert!(
            String::from_utf8_lossy(&pdf)
                .matches("/Subtype /Image")
                .count()
                >= 2
        );

        // Without the pictures, the writer's own Helvetica: the question marks this replaces.
        let scene = Scene::collect(&snapshot, &Scope::Board).unwrap();
        let plain = vellum_export::pdf::write(&scene, &PdfOptions::new()).unwrap();
        assert!(
            shown_strings(&plain)
                .iter()
                .any(|shown| shown.contains("?????")),
            "the writer alone writes `?`"
        );
        assert!(read_words(&plain).is_empty());
    }
}

/// The words start where the picture's pen does, for every alignment: the first invisible glyph
/// of an unturned line is on the picture's baseline, at its first cluster.
#[test]
fn the_words_start_where_the_pictures_pen_does() {
    for words in [JAPANESE, ARABIC] {
        for (front, mut engine) in engines_for(words) {
            for align in [Align::Left, Align::Center, Align::Right] {
                let mut items: Vec<Item> = board(words)
                    .items()
                    .filter(|item| item.id != ItemId(3))
                    .collect();
                items[1].text.as_mut().unwrap().align = align;
                let snapshot = Snapshot::new(items);
                let pictured = Pictured::new(&snapshot, &mut engine, None, page_scale);
                assert_eq!(pictured.lines, 1);
                let picture = pictured
                    .items()
                    .find(|item| item.kind == Kind::Image)
                    .unwrap();
                // The line again, to find the pen in its picture.
                let frame = Rect::new(0.0, 0.0, 800.0, 600.0);
                let layout = lay_line(&mut engine, words, 14.0);
                let extent = (
                    f64::from(layout.extent.width),
                    f64::from(layout.extent.height),
                );
                let scale = picture_scale(page_scale(frame), 14.0, extent).unwrap();
                let drawn = draw_line(&mut engine, &layout, 14.0, scale, [0, 0, 0, 255]).unwrap();
                let bounds = picture.geometry.bounds();
                let pen = (
                    bounds.x + drawn.pen.0 / scale,
                    bounds.y + drawn.pen.1 / scale,
                );
                let said = pictured::words(&layout, words, 14.0);

                let scene = Scene::collect(&pictured, &Scope::Board).unwrap();
                let document = Document::parse(
                    &vellum_export::pdf::write(&scene, &PdfOptions::new()).unwrap(),
                );
                let glyphs: Vec<Glyph> = document
                    .glyphs(document.pages()[0])
                    .into_iter()
                    .filter(|glyph| glyph.mode == 3)
                    .collect();
                let s = page_scale(frame);
                let at = (
                    glyphs[0].origin.0 / s,
                    frame.height - glyphs[0].origin.1 / s,
                );
                // Within half a thousandth of an em: the steps the writer rounds its places to.
                let near = 14.0 * 0.0005 + 1e-4;
                let first = pen.0 + said.clusters[0].x;
                assert!(
                    (at.0 - first).abs() < near,
                    "{front} {words:?} {align:?}: x {} vs {first}",
                    at.0
                );
                assert!(
                    (at.1 - pen.1).abs() < 1e-3,
                    "{front} {words:?} {align:?}: baseline {} vs {}",
                    at.1,
                    pen.1
                );
                // And the last ends where the line's advance does: its start that near, and its
                // width rounded to a thousandth as well.
                let end = glyphs.last().unwrap().end;
                let end = (end.0 / s, frame.height - end.1 / s);
                let advance = pen.0 + said.advance;
                let near = 14.0 * 0.001 + 1e-4;
                assert!(
                    (end.0 - advance).abs() < near,
                    "{front} {words:?} {align:?}: ends at {} not {advance}",
                    end.0
                );
            }
        }
    }
}

/// The door every front end writes its PDF through, over every script and both engines: each
/// pictured line is read back as the board has it, and taking the words out leaves the pages and
/// the pictures exactly as they are without them.
#[test]
fn the_shared_pdf_door_keeps_every_scripts_words() {
    for words in SCRIPTS {
        for (front, mut engine) in engines_for(words) {
            draws_all(&mut engine, words);
            let snapshot = board(words);
            let written = pictured::pdf(&snapshot, &mut engine, &Scope::Board, &PdfOptions::new())
                .expect("a PDF");
            assert_eq!((written.lines, written.left), (2, 0), "{front} {words:?}");
            assert_eq!(
                read_words(&written.bytes),
                vec![words.to_owned(), words.to_owned()],
                "{front} {words:?}"
            );
            assert_eq!(
                shown_strings(&written.bytes),
                vec!["Plan for Q3".to_owned()],
                "{front} {words:?}"
            );

            // The same pictures, written as before the words were kept: each pictured line's
            // spans emptied, and no words.
            let pictured = Pictured::new(&snapshot, &mut engine, None, page_scale);
            let items: Vec<Item> = pictured
                .items()
                .map(|mut item| {
                    if let Some(block) = item.text.as_mut() {
                        for line in &mut block.lines {
                            if line.pictured.take().is_some() {
                                line.spans.iter_mut().for_each(|span| span.text.clear());
                            }
                        }
                    }
                    item
                })
                .collect();
            let old = items.iter().filter_map(|item| item.image.clone()).fold(
                Snapshot::new(items.clone()),
                |old, image| {
                    let data = pictured.image(&image).unwrap();
                    old.with_image(image.0, data)
                },
            );
            let before = vellum_export::pdf::write(
                &Scene::collect(&old, &Scope::Board).unwrap(),
                &PdfOptions::new(),
            )
            .unwrap();
            let index = SCRIPTS.iter().position(|script| *script == words).unwrap();
            keep(&format!("door-{front}-{index}-words.pdf"), &written.bytes);
            keep(&format!("door-{front}-{index}-before.pdf"), &before);
            let (with, before) = (Document::parse(&written.bytes), Document::parse(&before));
            assert_eq!(with.pages().len(), before.pages().len());
            for (page, old_page) in with.pages().into_iter().zip(before.pages()) {
                let (stripped, taken) = without_invisible_words(&operations(&with.content(page)));
                assert_eq!(taken, 2, "{front} {words:?}");
                assert_eq!(
                    stripped,
                    operations(&before.content(old_page)),
                    "{front} {words:?}: the page changed"
                );
            }
            let pictures = |document: &Document| -> Vec<Vec<u8>> {
                document
                    .objects
                    .values()
                    .filter(|object| {
                        object.value.get("Subtype") == Some(&Value::Name("Image".into()))
                    })
                    .filter_map(|object| object.stream.clone())
                    .collect()
            };
            assert_eq!(
                pictures(&with),
                pictures(&before),
                "{front} {words:?}: the pictures changed"
            );
        }
    }
}

/// `board`, with the turned text item on a frame of its own.
fn two_frames(words: &str) -> Snapshot {
    let mut items: Vec<Item> = board(words).items().collect();
    let mut frame = Item::new(
        4,
        Kind::frame(1),
        Geometry::rect(Rect::new(1000.0, 0.0, 800.0, 600.0)),
    );
    frame.name = Some("Later".into());
    let text = items.iter_mut().find(|item| item.id == ItemId(3)).unwrap();
    text.frame = Some(ItemId(4));
    text.geometry = Geometry::rect(Rect::new(1300.0, 300.0, 300.0, 60.0));
    items.push(frame);
    Snapshot::new(items)
}

#[test]
fn a_selection_pictures_its_own_lines_and_names_them() {
    let words = THAI;
    for (front, mut engine) in engines_for(words) {
        let snapshot = two_frames(words);
        let only: HashSet<ItemId> = [ItemId(2)].into();
        let pictured = Pictured::new(&snapshot, &mut engine, Some(&only), page_scale);
        assert_eq!(
            pictured.lines, 1,
            "{front}: the text item is not in the selection"
        );
        let named: Vec<ItemId> = pictured.pictures_of(&only).collect();
        assert_eq!(named.len(), 1);
        let scope = pictured.scope(&Scope::selection([ItemId(2)]), &only);
        let scene = Scene::collect(&pictured, &scope).unwrap();
        assert!(
            scene
                .items
                .iter()
                .any(|placed| placed.item.kind == Kind::Image),
            "{front}: the picture is in the scope"
        );

        // Through the door: a selected frame's lines read back, the other frame's not there.
        let written = pictured::pdf(
            &snapshot,
            &mut engine,
            &Scope::selection([ItemId(1)]),
            &PdfOptions::new(),
        )
        .unwrap();
        assert_eq!(written.lines, 1, "{front}");
        assert_eq!(
            read_words(&written.bytes),
            vec![words.to_owned()],
            "{front}"
        );
        assert_eq!(Document::parse(&written.bytes).pages().len(), 1);
        // A frame's scope: its own items' lines.
        let written = pictured::pdf(
            &snapshot,
            &mut engine,
            &Scope::Frame(ItemId(4)),
            &PdfOptions::new(),
        )
        .unwrap();
        assert_eq!(written.lines, 1, "{front}");
        assert_eq!(
            read_words(&written.bytes),
            vec![words.to_owned()],
            "{front}"
        );
        // The board: both, a page each.
        let written =
            pictured::pdf(&snapshot, &mut engine, &Scope::Board, &PdfOptions::new()).unwrap();
        assert_eq!(written.lines, 2, "{front}");
        assert_eq!(
            read_words(&written.bytes),
            vec![words.to_owned(), words.to_owned()],
            "{front}"
        );
        assert_eq!(Document::parse(&written.bytes).pages().len(), 2);
    }
}

#[test]
fn a_line_with_no_face_anywhere_is_still_pictured_and_its_words_kept() {
    // No face loaded: the Arabic is NO GLYPH boxes either way, and they are counted so the
    // export can say so — the person is told before the file is written (`vellum-web`'s
    // `Needs`). Its words are still the board's.
    let mut engine = bundle();
    let snapshot = board("مرحبا");
    let written = pictured::pdf(&snapshot, &mut engine, &Scope::Board, &PdfOptions::new()).unwrap();
    assert_eq!(written.lines, 2);
    assert!(written.boxes >= 10, "{} boxes", written.boxes);
    assert_eq!(
        read_words(&written.bytes),
        vec!["مرحبا".to_owned(), "مرحبا".to_owned()]
    );
}

/// With `VELM_PDF_WORDS_OUT` set to a folder, keeps `pdf` there as `name`: for a check by the real
/// readers this crate cannot run (`web/tests/pdf_words.swift` for PDFKit, `pdf_words_pdfium.py`,
/// `pdf_words_pdfjs.mjs`).
fn keep(name: &str, pdf: &[u8]) {
    if let Some(folder) = std::env::var_os("VELM_PDF_WORDS_OUT") {
        let folder = std::path::PathBuf::from(folder);
        std::fs::create_dir_all(&folder).expect("the folder");
        std::fs::write(folder.join(name), pdf).expect("the file");
    }
}

/// Every script on one sticky, a line each, and a Latin line with Arabic in it, through the
/// door with each front end's engine: one page whose words read back line for line. The
/// mixed line is written as drawn — the Arabic in it reversed, as every PDF of a shaped page
/// has it — and how a reader orders its runs is that reader's own bidi rule (poppler's,
/// modelled here, moves the space beside the Arabic to its other side; PDFKit does not).
#[test]
fn a_board_of_every_script_reads_back_line_for_line() {
    let all: Vec<&str> = SCRIPTS.into_iter().chain([LOVE, ENDING, MIXED]).collect();
    for (front, mut engine) in engines_for(&all.concat()) {
        let font = FontSpec::new("Inter", 14.0);
        let mut frame = Item::new(
            1,
            Kind::frame(0),
            Geometry::rect(Rect::new(0.0, 0.0, 800.0, 600.0)),
        );
        frame.name = Some("Scripts".into());
        let mut sticky = Item::new(
            2,
            Kind::Sticky,
            Geometry::sticky(Rect::new(40.0, 40.0, 400.0, 400.0)),
        );
        sticky.frame = Some(ItemId(1));
        sticky.z = ZOrder::from_index(1);
        let mut said = vec![TextLine::new(
            20.0,
            vec![Span::new("Every script", font.clone(), Color::BLACK)],
        )];
        for (index, words) in all.iter().enumerate() {
            let baseline = 50.0 + 30.0 * index as f64;
            said.push(TextLine::new(
                baseline,
                vec![Span::new(*words, font.clone(), Color::BLACK)],
            ));
        }
        sticky.text = Some(TextBlock::new(said));
        let snapshot = Snapshot::new(vec![frame, sticky]);
        let written =
            pictured::pdf(&snapshot, &mut engine, &Scope::Board, &PdfOptions::new()).unwrap();
        keep(&format!("every-script-{front}.pdf"), &written.bytes);
        assert_eq!((written.lines, written.left), (all.len(), 0), "{front}");
        let document = Document::parse(&written.bytes);
        let glyphs: Vec<Glyph> = document
            .glyphs(document.pages()[0])
            .into_iter()
            .filter(|glyph| glyph.mode == 3)
            .collect();
        let read = lines(&glyphs);
        assert_eq!(read.len(), all.len(), "{front}");
        // As a reader copies them: a line whose letters leave its direction open (the emoji, and
        // the two with letters of both directions) after the mark the writer starts it with on
        // this page of right-to-left words.
        let copied = |words: &str| match words {
            EMOJI => format!("\u{200e}{words}"),
            ENDING => format!("{words}\u{200f}"),
            _ => words.to_owned(),
        };
        for (line, words) in read.iter().zip(&all[..all.len() - 1]) {
            assert_eq!(line.text(), copied(words), "{front}");
        }
        // Emoji among Arabic words reversed with them, each one's characters too.
        let love: String = read[SCRIPTS.len()].visual().into_iter().collect();
        assert_eq!(
            love.chars().rev().collect::<String>(),
            LOVE,
            "{front}: {love:?} as drawn"
        );
        let drawn: String = read[all.len() - 1].visual().into_iter().collect();
        assert_eq!(
            drawn, "\u{200e}Hi ابحرم there",
            "{front}: {MIXED:?} as drawn"
        );
    }
}

/// A board whose words the writer sets itself goes through the door untouched: the file is the
/// writer's own, byte for byte, as velmd's parity with the desktop needs.
#[test]
fn a_board_the_writer_can_set_is_its_own_file_byte_for_byte() {
    // Latin-1 only, which Helvetica's WinAnsi writes.
    let snapshot = board("Größe, café - no picture needed");
    let mut engine = machine();
    let written = pictured::pdf(&snapshot, &mut engine, &Scope::Board, &PdfOptions::new()).unwrap();
    assert_eq!((written.lines, written.boxes, written.left), (0, 0, 0));
    let own = vellum_export::pdf::write(
        &Scene::collect(&snapshot, &Scope::Board).unwrap(),
        &PdfOptions::new(),
    )
    .unwrap();
    assert!(
        written.bytes == own,
        "the door changed a file it had nothing to draw in"
    );
    assert!(read_words(&written.bytes).is_empty());
}

/// The desktop's own sequence (`vellum-app`'s `export_vector`): a board projected, its export
/// source shaped by the machine's engine, and the PDF written through the door with no font
/// supplied, as the desktop's `BlobAssets` supplies none. A sticky of each script, one under
/// another on a frame: the page's words, top to bottom, are the board's, however each sticky's
/// fit broke them into lines.
#[test]
fn the_desktops_sequence_from_a_board_keeps_every_scripts_words() {
    use vellum_doc::{Board, ItemKind as DocKind, NewItem, Placement, StyledText as DocText};
    use vellum_project::export::{BoardExport, NoAssets};
    use vellum_project::project::Projection;

    let mut board = Board::new();
    let frame = DocKind::Frame {
        title: DocText::plain("Scripts"),
        order: Some(0),
        speaker_notes: None,
    };
    // A placement is the item's centre: the frame spans (0, 0) to (600, 3000), and each
    // sticky is a row of its own on it.
    let frame = board
        .add(NewItem::new(
            frame,
            Placement::new(300.0, 1500.0, 600.0, 3000.0),
        ))
        .unwrap();
    for (index, words) in SCRIPTS.iter().enumerate() {
        let sticky = DocKind::Sticky {
            text: DocText::plain(*words),
            background: None,
        };
        let at = Placement::new(300.0, 240.0 + 480.0 * index as f64, 400.0, 400.0);
        board
            .add(NewItem::new(sticky, at).with_parent(frame))
            .unwrap();
    }
    let mut projection = Projection::new();
    projection.rebuild(&board).unwrap();
    let mut engine = machine();
    let mut source = BoardExport::<NoAssets>::new(&projection, NoAssets, Some("Scripts".into()));
    source.shape_text(&mut engine);
    let written = pictured::pdf(&source, &mut engine, &Scope::Board, &PdfOptions::new()).unwrap();
    keep("desktop-sequence.pdf", &written.bytes);
    assert_eq!(written.left, 0);
    assert!(
        written.lines >= SCRIPTS.len(),
        "{} lines pictured",
        written.lines
    );
    // Every word on the page: no sticky hangs off its frame.
    let document = Document::parse(&written.bytes);
    let width = 600.0 * page_scale(Rect::new(0.0, 0.0, 600.0, 3000.0));
    for glyph in document.glyphs(document.pages()[0]) {
        let (x, y) = glyph.origin;
        assert!(
            (0.0..=width).contains(&x) && (0.0..=842.0).contains(&y),
            "{glyph:?} is off the page"
        );
    }
    // Top to bottom, the board's words, however each sticky's fit broke them into lines; each
    // line of emoji (no letter, on a page of right-to-left words) after a left-to-right mark,
    // and no other line marked.
    let read = read_words(&written.bytes);
    let marks = ['\u{200e}', '\u{200f}'];
    let bare = |text: &str| {
        text.chars()
            .filter(|ch| !ch.is_whitespace() && !marks.contains(ch))
            .collect::<String>()
    };
    assert_eq!(bare(&read.concat()), bare(&SCRIPTS.concat()), "{read:#?}");
    for line in &read {
        let lettered = line.chars().any(char::is_alphabetic);
        assert_eq!(line.starts_with('\u{200e}'), !lettered, "{line:?}");
        assert!(
            !line.chars().skip(1).any(|ch| marks.contains(&ch)),
            "{line:?}"
        );
    }
    // Every line is a picture: nothing is set as text (a frame's name titles its page; it is
    // not drawn on it).
    assert!(shown_strings(&written.bytes).is_empty());
}
