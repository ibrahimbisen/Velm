//! A PDF's pictured lines through the door the desktop and the browser share
//! (`vellum_project::pictured`), with the machine's faces as the desktop has them: each line the
//! writer cannot set is a picture where the line goes, and a PDF reader's rules
//! (`vellum-export`'s `tests/pdf_reader`) read its words back — Arabic, Hebrew, Japanese, Thai,
//! emoji — as the board has them, where the picture shows them.
//!
//! The words come from the shaper's clusters, not from the faces, so they read back on any
//! machine; what a machine with no face for a script changes is only the picture (boxes), which
//! the tests that look at pictures say and pass, as `vellum-text`'s own tests do.

#[path = "../../vellum-export/tests/pdf_reader/mod.rs"]
mod pdf_reader;

use std::collections::HashSet;

use pdf_reader::{Document, Glyph, lines, operations, without_invisible_words};
use vellum_export::pdf::{PageSize, PdfOptions};
use vellum_export::{
    Align, BoardSource, Color, FontSpec, Geometry, Item, ItemId, Kind, Rect, Scene, Scope, Snapshot, Span,
    TextBlock, TextLine, VAlign, ZOrder,
};
use vellum_project::pictured::{
    self, Pictured, bundled_faces, draw_line, lay_line, over, picture_scale, settable, tint,
};
use vellum_text::{BUNDLED_FONTS, StyledText, TextEngine};

const ARABIC: &str = "السلام عليكم";
const HEBREW: &str = "שלום עולם";
const YEAR: &str = "عام 2024";
const JAPANESE: &str = "東京へようこそ";
const THAI: &str = "สวัสดีครับ";
const EMOJI: &str = "🍎 👨\u{200d}👩\u{200d}👧 ❤\u{fe0f} 🇯🇵 👋🏽";

/// A tab's engine before any face came: the bundle and nothing else.
fn bundle() -> TextEngine {
    TextEngine::with_fonts(BUNDLED_FONTS.iter().map(|font| font.to_vec())).expect("the bundled fonts load")
}

/// The desktop's engine: the machine's faces.
fn machine() -> TextEngine {
    TextEngine::new().expect("the machine's fonts load")
}

/// Whether `engine` draws every character of `words` with a face of its own.
fn has_faces_for(engine: &mut TextEngine, words: &str) -> bool {
    let missing = lay_line(engine, words, 14.0).glyphs().filter(|glyph| glyph.glyph_id == 0).count();
    if missing > 0 {
        eprintln!("this machine has no face for some of {words:?}: its pictures have {missing} boxes");
    }
    missing == 0
}

fn page_scale(frame: Rect) -> f64 {
    PageSize::default().points_per_unit(frame)
}

/// A board of one frame: a sticky with a Latin line set as text and `words`, centred; a text
/// item turned 30° with `words`. No font supplied: Helvetica, as the desktop's PDF.
fn board(words: &str) -> Snapshot {
    let font = FontSpec::new("Inter", 14.0);
    let mut frame = Item::new(1, Kind::frame(0), Geometry::rect(Rect::new(0.0, 0.0, 800.0, 600.0)));
    frame.name = Some("Plan".into());
    let mut sticky = Item::new(2, Kind::Sticky, Geometry::sticky(Rect::new(40.0, 40.0, 240.0, 160.0)));
    sticky.frame = Some(ItemId(1));
    sticky.z = ZOrder::from_index(1);
    let mut block = TextBlock::new(vec![
        TextLine::new(17.0, vec![Span::new("Plan for Q3", font.clone(), Color::BLACK)]),
        TextLine::new(36.0, vec![Span::new(words, font.clone(), Color::rgb(200, 30, 30))]),
    ]);
    block.align = Align::Center;
    block.valign = VAlign::Top;
    sticky.text = Some(block);
    let mut text = Item::new(3, Kind::Text, Geometry::rect(Rect::new(300.0, 300.0, 300.0, 60.0)));
    text.frame = Some(ItemId(1));
    text.z = ZOrder::from_index(2);
    text.rotation = 30.0;
    text.text = Some(TextBlock::new(vec![TextLine::new(17.0, vec![Span::new(words, font, Color::BLACK)])]));
    Snapshot::new(vec![frame, sticky, text])
}

/// The invisible words of a PDF's pages, as a reader puts them into lines.
fn read_words(pdf: &[u8]) -> Vec<String> {
    let document = Document::parse(pdf);
    document
        .pages()
        .into_iter()
        .flat_map(|page| {
            let glyphs: Vec<Glyph> = document.glyphs(page).into_iter().filter(|glyph| glyph.mode == 3).collect();
            lines(&glyphs).into_iter().map(|line| line.text()).collect::<Vec<_>>()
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

#[test]
fn what_the_pdf_writer_can_set_itself() {
    let mut engine = bundle();
    let bundled = bundled_faces(&mut engine);
    assert!(!bundled.is_empty());
    // Helvetica, WinAnsi: Latin-1 and nothing past it.
    for (words, ok) in [("café, Größe", true), ("→ next", false), ("€5", false), ("שלום", false)] {
        let layout = lay_line(&mut engine, words, 14.0);
        assert_eq!(settable(&layout, words, false, &bundled), ok, "Helvetica, {words:?}");
    }
    // The embedded bundle: whatever Inter itself draws.
    let latin = "Größe — “quoted” café";
    assert!(settable(&lay_line(&mut engine, latin, 14.0), latin, true, &bundled));
    let mut machine = machine();
    if has_faces_for(&mut machine, "مرحبا") {
        let bundled = bundled_faces(&mut machine);
        let layout = lay_line(&mut machine, "Hi مرحبا", 14.0);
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

/// `pictured::words` over real shaping: every character once, in reading order, the clusters
/// left to right and edge to edge across the line's advance.
#[test]
fn a_lines_words_are_its_clusters_left_to_right_each_character_once() {
    let mut engine = machine();
    for words in [ARABIC, HEBREW, YEAR, JAPANESE, THAI, EMOJI, "Hi مرحبا 42 there"] {
        let layout = lay_line(&mut engine, words, 16.0);
        let said = pictured::words(&layout, words, 16.0);
        assert_eq!(said.size, 16.0);
        assert!((said.advance - f64::from(layout.lines[0].width)).abs() < 1e-9);
        // Edge to edge, left to right.
        let mut x = 0.0;
        for cluster in &said.clusters {
            assert!((cluster.x - x).abs() < 1e-3, "{words:?}: {cluster:?} starts at {}, not {x}", cluster.x);
            assert!(cluster.width >= 0.0);
            x = cluster.x + cluster.width;
        }
        assert!((x - said.advance).abs() < 1e-3, "{words:?}: the clusters end at {x}, the line at {}", said.advance);
        // Every character, once: the clusters' texts, put back in reading order by where each
        // starts in the words, are the words.
        let mut texts: Vec<&str> = said.clusters.iter().map(|cluster| cluster.text.as_str()).collect();
        let at = |text: &str| text.as_ptr() as usize;
        let _ = at;
        let mut joined: Vec<(usize, &str)> = Vec::new();
        let mut from = 0;
        while !texts.is_empty() {
            let index = texts.iter().position(|text| words[from..].starts_with(text)).unwrap_or_else(|| {
                panic!("{words:?}: no cluster starts at byte {from}: {:?}", said.clusters)
            });
            let text = texts.remove(index);
            joined.push((from, text));
            from += text.len();
        }
        assert_eq!(from, words.len(), "{words:?}: {:?}", said.clusters);
        // A right-to-left line's first cluster in reading order is on the right.
        if words == ARABIC || words == HEBREW {
            let first = said.clusters.iter().position(|cluster| words.starts_with(cluster.text.as_str())).unwrap();
            assert_eq!(first, said.clusters.len() - 1, "{words:?}: {:?}", said.clusters);
        }
    }
    assert!(pictured::words(&lay_line(&mut engine, "", 16.0), "", 16.0).clusters.is_empty());
}

#[test]
fn a_pdf_line_its_writer_cannot_set_is_a_picture_with_its_words_over_it() {
    let mut engine = machine();
    let faces = has_faces_for(&mut engine, ARABIC);
    let snapshot = board(ARABIC);
    let pictured = Pictured::new(&snapshot, &mut engine, None, page_scale);
    assert_eq!(pictured.lines, 2, "the sticky's second line and the text's line");
    assert_eq!(pictured.left, 0);
    if faces {
        assert_eq!(pictured.boxes, 0);
    }

    let items: Vec<Item> = pictured.items().collect();
    let sticky = items.iter().find(|item| item.id == ItemId(2)).unwrap();
    let lines_of = &sticky.text.as_ref().unwrap().lines;
    assert!(lines_of[0].pictured.is_none(), "a line the writer sets stays text");
    let words = lines_of[1].pictured.as_ref().expect("a pictured line keeps its words");
    assert_eq!(lines_of[1].plain_text(), ARABIC, "and its spans, which the writer leaves unset");
    assert_eq!(lines_of[1].baseline, 36.0, "and its place");
    assert!(!words.clusters.is_empty());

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
    let text = items.iter().find(|item| item.id == ItemId(3)).unwrap();
    let sticky_picture = pictures.iter().find(|picture| picture.geometry.bounds().y < 200.0).unwrap();
    assert!(sticky_picture.z > sticky.z && sticky_picture.z < text.z);

    // The file: the Latin line set in Helvetica, the Arabic in pictures with their words over
    // them, read back as the board has them; no `?` anywhere.
    let scene = Scene::collect(&pictured, &Scope::Board).unwrap();
    let pdf = vellum_export::pdf::write(&scene, &PdfOptions::new()).unwrap();
    assert_eq!(shown_strings(&pdf), vec!["Plan for Q3".to_owned()], "only the Latin line is set text");
    assert_eq!(read_words(&pdf), vec![ARABIC.to_owned(), ARABIC.to_owned()]);
    assert!(String::from_utf8_lossy(&pdf).matches("/Subtype /Image").count() >= 2);

    // Without the pictures, the writer's own Helvetica: the question marks this replaces.
    let scene = Scene::collect(&snapshot, &Scope::Board).unwrap();
    let plain = vellum_export::pdf::write(&scene, &PdfOptions::new()).unwrap();
    assert!(shown_strings(&plain).iter().any(|shown| shown.contains("?????")), "the writer alone writes `?`");
    assert!(read_words(&plain).is_empty());
}

/// The words start where the picture's pen does: the first invisible glyph of an unturned
/// line is on the picture's baseline, at the start of its advance.
#[test]
fn the_words_start_where_the_pictures_pen_does() {
    let mut engine = machine();
    for align in [Align::Left, Align::Center, Align::Right] {
        let mut snapshot_items: Vec<Item> = board(JAPANESE).items().collect();
        snapshot_items.retain(|item| item.id != ItemId(3));
        snapshot_items[1].text.as_mut().unwrap().align = align;
        let snapshot = Snapshot::new(snapshot_items.clone());
        let pictured = Pictured::new(&snapshot, &mut engine, None, page_scale);
        assert_eq!(pictured.lines, 1);
        let items: Vec<Item> = pictured.items().collect();
        let picture = items.iter().find(|item| item.kind == Kind::Image).unwrap();
        // Draw the line again to find the pen in its picture.
        let layout = lay_line(&mut engine, JAPANESE, 14.0);
        let frame = Rect::new(0.0, 0.0, 800.0, 600.0);
        let extent = (f64::from(layout.extent.width), f64::from(layout.extent.height));
        let scale = picture_scale(page_scale(frame), 14.0, extent).unwrap();
        let drawn = draw_line(&mut engine, &layout, 14.0, scale, [0, 0, 0, 255]).unwrap();
        let bounds = picture.geometry.bounds();
        let pen = (bounds.x + drawn.pen.0 / scale, bounds.y + drawn.pen.1 / scale);

        let pdf = vellum_export::pdf::write(&Scene::collect(&pictured, &Scope::Board).unwrap(), &PdfOptions::new())
            .unwrap();
        let document = Document::parse(&pdf);
        let page = document.pages()[0];
        let first = document.glyphs(page).into_iter().find(|glyph| glyph.mode == 3).unwrap();
        let s = page_scale(frame);
        let at = (first.origin.0 / s, frame.height - first.origin.1 / s);
        assert!((at.0 - pen.0).abs() < 1e-3, "{align:?}: the words start at x {}, the pen at {}", at.0, pen.0);
        // The pen's baseline is on the picture's pixel grid: within a pixel of the words'.
        assert!((at.1 - pen.1).abs() <= 1.0 / scale + 1e-6, "{align:?}: baseline {} vs {}", at.1, pen.1);
    }
}

/// The door every front end writes its PDF through, over every script: each pictured line is
/// read back as the board has it, and nothing a page shows changes when the words are taken out.
#[test]
fn the_shared_pdf_door_keeps_every_scripts_words() {
    let mut engine = machine();
    for words in [ARABIC, HEBREW, YEAR, JAPANESE, THAI, EMOJI] {
        has_faces_for(&mut engine, words);
        let snapshot = board(words);
        let written = pictured::pdf(&snapshot, &mut engine, &Scope::Board, &PdfOptions::new()).expect("a PDF");
        assert_eq!(written.lines, 2, "{words:?}");
        assert_eq!(written.left, 0, "{words:?}");
        assert_eq!(read_words(&written.bytes), vec![words.to_owned(), words.to_owned()], "{words:?}");
        assert_eq!(shown_strings(&written.bytes), vec!["Plan for Q3".to_owned()], "{words:?}");

        // The same pictures, written as before the words were kept: identical pages but for
        // the invisible blocks, identical pictures.
        let pictured = Pictured::new(&snapshot, &mut engine, None, page_scale);
        let old: Vec<Item> = pictured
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
        let images: std::collections::HashMap<String, vellum_export::ImageData> = old
            .iter()
            .filter_map(|item| item.image.clone())
            .map(|image| (image.0.clone(), pictured.image(&image).unwrap()))
            .collect();
        let old = Snapshot::new(old).with_images(images);
        let before = vellum_export::pdf::write(&Scene::collect(&old, &Scope::Board).unwrap(), &PdfOptions::new()).unwrap();
        let (with, before) = (Document::parse(&written.bytes), Document::parse(&before));
        for (page, old_page) in with.pages().into_iter().zip(before.pages()) {
            let (stripped, taken) = without_invisible_words(&operations(&with.content(page)));
            assert_eq!(taken, 2, "{words:?}");
            assert_eq!(stripped, operations(&before.content(old_page)), "{words:?}: the page changed");
        }
        let streams = |document: &Document| -> Vec<Vec<u8>> {
            document
                .objects
                .values()
                .filter(|object| object.value.get("Subtype").is_some_and(|kind| kind == &pdf_reader::Value::Name("Image".into())))
                .filter_map(|object| object.stream.clone())
                .collect()
        };
        assert_eq!(streams(&with), streams(&before), "{words:?}: the pictures changed");
    }
}

#[test]
fn a_selection_pictures_its_own_lines_and_names_them() {
    let mut engine = machine();
    let snapshot = board(THAI);
    let only: HashSet<ItemId> = [ItemId(2)].into();
    let pictured = Pictured::new(&snapshot, &mut engine, Some(&only), page_scale);
    assert_eq!(pictured.lines, 1, "the text item is not in the selection");
    let named: Vec<ItemId> = pictured.pictures_of(&only).collect();
    assert_eq!(named.len(), 1);
    let scope = pictured.scope(&Scope::selection([ItemId(2)]), &only);
    let scene = Scene::collect(&pictured, &scope).unwrap();
    assert!(scene.items.iter().any(|placed| placed.item.kind == Kind::Image), "the picture is in the scope");

    // Through the door: the selection's own line, read back; the other item's, not there.
    let written = pictured::pdf(&snapshot, &mut engine, &Scope::selection([ItemId(1), ItemId(2)]), &PdfOptions::new())
        .unwrap();
    assert_eq!(written.lines, 1);
    assert_eq!(read_words(&written.bytes), vec![THAI.to_owned()]);
    // A frame's scope takes the pictures of everything on it.
    let written = pictured::pdf(&snapshot, &mut engine, &Scope::Frame(ItemId(1)), &PdfOptions::new()).unwrap();
    assert_eq!(read_words(&written.bytes), vec![THAI.to_owned(), THAI.to_owned()]);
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
    assert_eq!(read_words(&written.bytes), vec!["مرحبا".to_owned(), "مرحبا".to_owned()]);
}
