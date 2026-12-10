//! A pictured line's words in a PDF (`pdf`'s *Words drawn as pictures*). Read back by a PDF
//! reader's rules (`pdf_reader`), they are the board's words — Arabic, Hebrew, Japanese, Thai,
//! emoji, and emoji and Latin among Arabic — in reading order, each character where the picture
//! shows it, a line whose letters leave its direction open marked with it; and taking them out
//! leaves every page exactly as it is without them.

mod pdf_reader;

use pdf_reader::{Document, Glyph, Value, lines, operations, without_invisible_words};
use vellum_export::pdf::{PageSize, PdfOptions};
use vellum_export::{
    Align, Cluster, Color, FontSpec, Geometry, Item, ItemId, Kind, PicturedLine, Rect, Scene,
    Scope, Snapshot, Span, TextBlock, TextLine, VAlign, ZOrder,
};

/// The frame every item here is on: 1,684 units wide, so a page (842 points on its long side)
/// is half a point a unit — a page scale that is not 1 is what catches a size set twice.
const FRAME: Rect = Rect {
    x: 0.0,
    y: 0.0,
    width: 1684.0,
    height: 1000.0,
};
const SCALE: f64 = 0.5;
const SIZE: f64 = 20.0;

/// A line as a shaper hands it over: `clusters` already left to right as drawn, each with its
/// width and whether it reads right to left; and which way the line reads.
fn drawn(clusters: &[(&str, f64, bool)], size: f64, right_to_left: bool) -> PicturedLine {
    let mut x = 0.0;
    let clusters = clusters
        .iter()
        .map(|(text, width, right_to_left)| {
            let cluster = Cluster {
                text: (*text).to_owned(),
                x,
                width: *width,
                right_to_left: *right_to_left,
            };
            x += width;
            cluster
        })
        .collect();
    PicturedLine {
        advance: x,
        size,
        right_to_left,
        clusters,
    }
}

/// The clusters of words read in `order`, every one `width` wide, laid out left to right — or,
/// for a right-to-left line, from the right, every cluster of it reading right to left.
fn laid(order: &[&str], width: f64, right_to_left: bool) -> PicturedLine {
    let mut clusters: Vec<(&str, f64, bool)> = order
        .iter()
        .map(|text| (*text, width, right_to_left))
        .collect();
    if right_to_left {
        clusters.reverse();
    }
    drawn(&clusters, SIZE, right_to_left)
}

/// One line of `words` in Inter, as the board has it, drawn as `picture`.
fn pictured_line(baseline: f64, words: &str, picture: PicturedLine) -> TextLine {
    let mut line = TextLine::new(
        baseline,
        vec![Span::new(words, FontSpec::new("Inter", SIZE), Color::BLACK)],
    );
    line.pictured = Some(picture);
    line
}

fn set_line(baseline: f64, words: &str) -> TextLine {
    TextLine::new(
        baseline,
        vec![Span::new(words, FontSpec::new("Inter", SIZE), Color::BLACK)],
    )
}

/// Each pictured line of the board: its item, its line, what it says.
struct Said {
    item: u64,
    line: usize,
    words: &'static str,
}

const ARABIC: &str = "السلام عليكم";
const VOWELLED: &str = "بَيْتٌ";
const HEBREW: &str = "שלום עולם";
const YEAR: &str = "عام 2024";
const JAPANESE: &str = "東京へようこそ";
const THAI: &str = "สวัสดีครับ";
const EMOJI: &str = "🍎 👨\u{200d}👩\u{200d}👧 ❤\u{fe0f} 🇯🇵 👋🏽";
const GREETING: &str = "مرحبا بالعالم";
/// Emoji among Arabic words, read right to left with them: a heart and its variation selector,
/// a hand and its skin tone.
const LOVE: &str = "أحبك ❤\u{fe0f} كثيرا 👋🏽";
/// A right-to-left line that ends in Latin, which is drawn at its left.
const ENDING: &str = "مرحبا abc";

/// What a reader copies of a pictured line of `words` on this board, which has right-to-left
/// words: the words, and for a line whose letters leave its direction open, the mark the writer
/// starts it with — at the start of a left-to-right line, at the end of a right-to-left one (it
/// is drawn at the line's left edge).
fn copied(words: &str) -> String {
    match words {
        EMOJI => format!("\u{200e}{words}"),
        ENDING => format!("{words}\u{200f}"),
        _ => words.to_owned(),
    }
}

/// The mark the writer starts a pictured line of `words` with on this board, if any.
fn mark_of(words: &str) -> Option<char> {
    match words {
        EMOJI => Some('\u{200e}'),
        ENDING => Some('\u{200f}'),
        _ => None,
    }
}

/// One frame: a left-aligned sticky with a line of each script and a Latin line set as text; a
/// centred text item turned 30°, with an Arabic line and a Latin one; and a right-aligned,
/// bottom-aligned sticky with Japanese.
fn board() -> (Vec<Item>, Vec<Said>) {
    let mut frame = Item::new(1, Kind::frame(0), Geometry::rect(FRAME));
    frame.name = Some("Words".into());

    let mut sticky = Item::new(
        2,
        Kind::Sticky,
        Geometry::rect(Rect::new(100.0, 100.0, 700.0, 600.0)),
    );
    sticky.frame = Some(ItemId(1));
    sticky.z = ZOrder::from_index(1);
    let lines = vec![
        set_line(30.0, "Plan for Q3"),
        // The lam-alef of السلام is one cluster of two characters.
        pictured_line(
            60.0,
            ARABIC,
            laid(
                &["ا", "ل", "س", "لا", "م", " ", "ع", "ل", "ي", "ك", "م"],
                11.0,
                true,
            ),
        ),
        // A letter and its vowel mark: one cluster each.
        pictured_line(90.0, VOWELLED, laid(&["بَ", "يْ", "تٌ"], 12.0, true)),
        pictured_line(
            120.0,
            HEBREW,
            laid(&["ש", "ל", "ו", "ם", " ", "ע", "ו", "ל", "ם"], 10.0, true),
        ),
        // A year in an Arabic line stays left to right, at the line's left end.
        pictured_line(
            150.0,
            YEAR,
            drawn(
                &[
                    ("2", 11.0, false),
                    ("0", 11.0, false),
                    ("2", 11.0, false),
                    ("4", 11.0, false),
                    (" ", 5.0, true),
                    ("م", 9.0, true),
                    ("ا", 4.0, true),
                    ("ع", 10.0, true),
                ],
                SIZE,
                true,
            ),
        ),
        pictured_line(
            180.0,
            JAPANESE,
            laid(&["東", "京", "へ", "よ", "う", "こ", "そ"], 20.0, false),
        ),
        pictured_line(
            210.0,
            THAI,
            laid(&["ส", "วั", "ส", "ดี", "ค", "รั", "บ"], 12.5, false),
        ),
        pictured_line(
            240.0,
            EMOJI,
            laid(
                &[
                    "🍎",
                    " ",
                    "👨\u{200d}👩\u{200d}👧",
                    " ",
                    "❤\u{fe0f}",
                    " ",
                    "🇯🇵",
                    " ",
                    "👋🏽",
                ],
                24.0,
                false,
            ),
        ),
        // Emoji among Arabic words read right to left with them: every cluster of the line.
        pictured_line(
            270.0,
            LOVE,
            laid(
                &[
                    "أ",
                    "ح",
                    "ب",
                    "ك",
                    " ",
                    "❤\u{fe0f}",
                    " ",
                    "ك",
                    "ث",
                    "ي",
                    "ر",
                    "ا",
                    " ",
                    "👋🏽",
                ],
                11.0,
                true,
            ),
        ),
        // Latin at the end of a right-to-left line runs left to right, at its left.
        pictured_line(
            300.0,
            ENDING,
            drawn(
                &[
                    ("a", 11.0, false),
                    ("b", 11.0, false),
                    ("c", 11.0, false),
                    (" ", 5.0, true),
                    ("ا", 4.0, true),
                    ("ب", 10.0, true),
                    ("ح", 10.0, true),
                    ("ر", 8.0, true),
                    ("م", 9.0, true),
                ],
                SIZE,
                true,
            ),
        ),
    ];
    let mut block = TextBlock::new(lines);
    block.align = Align::Left;
    block.valign = VAlign::Top;
    sticky.text = Some(block);

    let mut turned = Item::new(
        3,
        Kind::Text,
        Geometry::rect(Rect::new(900.0, 300.0, 400.0, 100.0)),
    );
    turned.frame = Some(ItemId(1));
    turned.z = ZOrder::from_index(2);
    turned.rotation = 30.0;
    let mut block = TextBlock::new(vec![
        pictured_line(
            30.0,
            GREETING,
            laid(
                &[
                    "م", "ر", "ح", "ب", "ا", " ", "ب", "ا", "ل", "ع", "ا", "ل", "م",
                ],
                10.5,
                true,
            ),
        ),
        set_line(60.0, "Hello"),
    ]);
    block.align = Align::Center;
    block.valign = VAlign::Middle;
    turned.text = Some(block);

    let mut right = Item::new(
        4,
        Kind::Sticky,
        Geometry::rect(Rect::new(1000.0, 600.0, 500.0, 300.0)),
    );
    right.frame = Some(ItemId(1));
    right.z = ZOrder::from_index(3);
    let mut block = TextBlock::new(vec![pictured_line(
        30.0,
        JAPANESE,
        laid(&["東", "京", "へ", "よ", "う", "こ", "そ"], 20.0, false),
    )]);
    block.align = Align::Right;
    block.valign = VAlign::Bottom;
    block.padding = 12.0;
    right.text = Some(block);

    let said = vec![
        Said {
            item: 2,
            line: 1,
            words: ARABIC,
        },
        Said {
            item: 2,
            line: 2,
            words: VOWELLED,
        },
        Said {
            item: 2,
            line: 3,
            words: HEBREW,
        },
        Said {
            item: 2,
            line: 4,
            words: YEAR,
        },
        Said {
            item: 2,
            line: 5,
            words: JAPANESE,
        },
        Said {
            item: 2,
            line: 6,
            words: THAI,
        },
        Said {
            item: 2,
            line: 7,
            words: EMOJI,
        },
        Said {
            item: 2,
            line: 8,
            words: LOVE,
        },
        Said {
            item: 2,
            line: 9,
            words: ENDING,
        },
        Said {
            item: 3,
            line: 0,
            words: GREETING,
        },
        Said {
            item: 4,
            line: 0,
            words: JAPANESE,
        },
    ];
    (vec![frame, sticky, turned, right], said)
}

/// The board as it was written before its words were kept: each pictured line's spans emptied,
/// and no words.
fn without_words(items: &[Item]) -> Vec<Item> {
    items
        .iter()
        .cloned()
        .map(|mut item| {
            if let Some(block) = item.text.as_mut() {
                for line in &mut block.lines {
                    if line.pictured.take().is_some() {
                        for span in &mut line.spans {
                            span.text.clear();
                        }
                    }
                }
            }
            item
        })
        .collect()
}

fn pdf_of(items: Vec<Item>) -> Vec<u8> {
    let scene = Scene::collect(&Snapshot::new(items), &Scope::Board).expect("a scene");
    vellum_export::pdf::write(&scene, &PdfOptions::new()).expect("a PDF")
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

/// The invisible glyphs of the only page.
fn invisible(document: &Document) -> Vec<Glyph> {
    let pages = document.pages();
    assert_eq!(pages.len(), 1);
    document
        .glyphs(pages[0])
        .into_iter()
        .filter(|glyph| glyph.mode == 3)
        .collect()
}

/// Board point to page point, for this frame and page scale.
fn page_point(x: f64, y: f64) -> (f64, f64) {
    (
        (x - FRAME.x) * SCALE,
        (FRAME.height - (y - FRAME.y)) * SCALE,
    )
}

#[test]
fn a_readers_text_of_each_pictured_line_is_the_boards_words_in_reading_order() {
    let (items, said) = board();
    let pdf = pdf_of(items.clone());
    keep("words.pdf", &pdf);
    keep("without-words.pdf", &pdf_of(without_words(&items)));
    let document = Document::parse(&pdf);
    let read: Vec<String> = lines(&invisible(&document))
        .iter()
        .map(|line| line.text())
        .collect();
    // Every character of the board's words, once, in order: joiners, variation selectors and
    // skin tones included, among Arabic words too.
    for expected in &said {
        assert!(
            read.contains(&copied(expected.words)),
            "{:?} not read back; read {read:#?}",
            expected.words
        );
    }
    assert_eq!(
        read.len(),
        said.len(),
        "one line read for each pictured line: {read:#?}"
    );
}

#[test]
fn the_words_are_drawn_left_to_right_and_a_right_to_left_clusters_letters_in_reverse() {
    let (items, _) = board();
    let document = Document::parse(&pdf_of(items));
    let read = lines(&invisible(&document));
    let visual = |words: &str| -> String {
        read.iter()
            .find(|line| line.text() == copied(words))
            .expect("the line")
            .visual()
            .into_iter()
            .collect()
    };
    // As drawn: the Arabic from its last letter on the left to its first on the right, the
    // lam-alef's two letters reversed with it, so reading the run backwards gives them in order.
    assert_eq!(visual(ARABIC), "مكيلع مالسلا");
    assert_eq!(visual(ARABIC).chars().rev().collect::<String>(), ARABIC);
    // A letter and its mark, reversed together: the mark first on the page.
    assert_eq!(visual(VOWELLED), "ٌتْيَب");
    // A year stays left to right; the Arabic around it does not.
    assert_eq!(visual(YEAR), "2024 ماع");
    // Left-to-right words are drawn in their own order, marks and emoji sequences included.
    assert_eq!(visual(THAI), THAI);
    // A line of emoji in a document with right-to-left words: its direction first.
    assert_eq!(visual(EMOJI), format!("\u{200e}{EMOJI}"));
    // Emoji among Arabic words are reversed with them, each one's characters too: the
    // variation selector before its heart on the page, the skin tone before its hand.
    assert_eq!(visual(LOVE), "🏽👋 اريثك \u{fe0f}❤ كبحأ");
    assert_eq!(visual(LOVE).chars().rev().collect::<String>(), LOVE);
    // Latin ending a right-to-left line: left to right at its left, after the line's mark.
    assert_eq!(visual(ENDING), "\u{200f}abc ابحرم");
}

#[test]
fn each_character_is_where_its_picture_shows_it() {
    let (items, said) = board();
    let document = Document::parse(&pdf_of(items.clone()));
    let glyphs = invisible(&document);
    for expected in &said {
        let item = items
            .iter()
            .find(|item| item.id == ItemId(expected.item))
            .unwrap();
        let block = item.text.as_ref().unwrap();
        let line = &block.lines[expected.line];
        let picture = line.pictured.as_ref().unwrap();
        // Where the writer sets this line, worked out here from the block's rules, not the
        // writer's: the text box, the alignment, the vertical alignment.
        let area = item.text_box();
        let start = match block.align {
            Align::Left => area.x,
            Align::Center => area.x + area.width / 2.0 - picture.advance / 2.0,
            Align::Right => area.x + area.width - picture.advance,
        };
        let first = block.lines[0].baseline;
        let last = block.lines.last().unwrap().baseline;
        let extent = first + (last - first) + SIZE * 0.22;
        let shift = match block.valign {
            VAlign::Top => 0.0,
            VAlign::Middle => (area.height - extent) / 2.0,
            VAlign::Bottom => area.height - extent,
        };
        let baseline = area.y + shift + line.baseline;
        let turn = item.transform();

        // The glyphs this line set: its characters, one each, in drawn order, after its mark
        // (no wider than nothing, where its first character is).
        let mut expected_glyphs = Vec::new();
        if let Some(mark) = mark_of(expected.words) {
            let first = &picture.clusters[0];
            let at = turn.apply(vellum_export::pt(start + first.x, baseline));
            expected_glyphs.push((mark, page_point(at.x, at.y)));
        }
        for cluster in &picture.clusters {
            let mut chars: Vec<char> = cluster.text.chars().collect();
            if cluster.right_to_left {
                chars.reverse();
            }
            let each = cluster.width / chars.len() as f64;
            for (index, ch) in chars.into_iter().enumerate() {
                let x = start + cluster.x + each * index as f64;
                let at = turn.apply(vellum_export::pt(x, baseline));
                expected_glyphs.push((ch, page_point(at.x, at.y)));
            }
        }
        // The run of glyphs that says them, starting where the line starts.
        let count = expected_glyphs.len();
        let found: Vec<&Glyph> = (0..=glyphs.len().saturating_sub(count))
            .map(|at| &glyphs[at..at + count])
            .find(|run| {
                let first = expected_glyphs[0].1;
                run.iter()
                    .zip(&expected_glyphs)
                    .all(|(glyph, (ch, _))| glyph.text == ch.to_string())
                    && (run[0].origin.0 - first.0).hypot(run[0].origin.1 - first.1) < 1.0
            })
            .map(|run| run.iter().collect())
            .unwrap_or_else(|| {
                panic!(
                    "{:?}: no run of its glyphs where the line starts",
                    expected.words
                )
            });
        // Half a thousandth of an em of rounding, at most, on a 10-point em; and the em is the
        // line's size on this page.
        let em = SIZE * SCALE;
        for (glyph, (ch, at)) in found.iter().zip(&expected_glyphs) {
            let off = (glyph.origin.0 - at.0).hypot(glyph.origin.1 - at.1);
            assert!(
                off <= em * 0.0005 + 1e-3,
                "{:?}: {ch} is {off} pt from its place",
                expected.words
            );
            assert!(
                (glyph.em_size() - em).abs() < 1e-3,
                "{:?}: an em of {} pt, not {em}",
                expected.words,
                glyph.em_size()
            );
        }
        // The run ends where the line's advance does.
        let end = turn.apply(vellum_export::pt(start + picture.advance, baseline));
        let end = page_point(end.x, end.y);
        let last = found.last().unwrap().end;
        assert!(
            (last.0 - end.0).hypot(last.1 - end.1) <= em * 0.001 + 1e-3,
            "{:?}: ends at {last:?}, not {end:?}",
            expected.words
        );
    }
}

/// The em of words the writer sets itself is the line's size on the page, as a pictured line's
/// is: the size times the page's scale, once.
#[test]
fn set_text_is_its_size_on_the_page_as_pictured_words_are() {
    let (items, _) = board();
    let document = Document::parse(&pdf_of(items));
    let page = document.pages()[0];
    let set: Vec<Glyph> = document
        .glyphs(page)
        .into_iter()
        .filter(|glyph| glyph.mode == 0)
        .collect();
    assert_eq!(
        set.iter()
            .map(|glyph| glyph.text.as_str())
            .collect::<String>(),
        "Plan for Q3Hello",
        "the two Latin lines are set as text"
    );
    for glyph in &set {
        assert!(
            (glyph.em_size() - SIZE * SCALE).abs() < 1e-3,
            "{:?} is set {} pt high, not {} (a 20-unit line on a page of half a point a unit)",
            glyph.text,
            glyph.em_size(),
            SIZE * SCALE
        );
    }
}

#[test]
fn taking_the_words_out_leaves_each_page_as_it_is_without_them() {
    let (items, said) = board();
    let with = Document::parse(&pdf_of(items.clone()));
    let before = Document::parse(&pdf_of(without_words(&items)));
    assert_eq!(with.pages().len(), before.pages().len());
    for (page, old) in with.pages().into_iter().zip(before.pages()) {
        let (stripped, taken) = without_invisible_words(&operations(&with.content(page)));
        assert_eq!(taken, said.len(), "one invisible block a pictured line");
        assert_eq!(
            stripped,
            operations(&before.content(old)),
            "the page's own operations changed"
        );
        // The page object: the same but for the invisible fonts in its resources.
        let mut page_value = with.object(page).value.clone();
        if let Value::Dict(entries) = &mut page_value
            && let Some(Value::Dict(resources)) = entries.get_mut("Resources")
            && let Some(Value::Dict(fonts)) = resources.get_mut("Font")
        {
            let invisible: Vec<String> = fonts
                .keys()
                .filter(|name| name.starts_with('H'))
                .cloned()
                .collect();
            assert!(!invisible.is_empty());
            for name in invisible {
                fonts.remove(&name);
            }
        }
        assert_eq!(page_value, before.object(old).value);
    }
    // Every other object is the one written without the words, under the same number: the
    // invisible fonts come after all of them.
    assert_eq!(with.pages(), before.pages());
    let pages: Vec<u32> = before
        .pages()
        .into_iter()
        .flat_map(|page| {
            [
                page,
                before
                    .object(page)
                    .value
                    .get("Contents")
                    .unwrap()
                    .reference(),
            ]
        })
        .collect();
    for (id, object) in &before.objects {
        if !pages.contains(id) {
            assert_eq!(with.object(*id).raw, object.raw, "object {id} changed");
        }
    }
    assert!(with.objects.len() > before.objects.len());
}

#[test]
fn the_invisible_fonts_paint_nothing_and_name_every_character() {
    let (items, _) = board();
    let document = Document::parse(&pdf_of(items));
    let page = document.pages()[0];
    let fonts: Vec<(String, u32)> = document
        .fonts(page)
        .into_iter()
        .filter(|(name, _)| name.starts_with('H'))
        .collect();
    assert_eq!(fonts.len(), 1, "fewer than 254 characters: one font");
    for (_, id) in fonts {
        let font = document.font(id);
        assert_eq!(
            font.dictionary.get("Subtype"),
            Some(&Value::Name("Type3".into()))
        );
        assert!(
            !font.to_unicode.contains_key(&0) && !font.to_unicode.contains_key(&32),
            "codes 0 and 32 are never used"
        );
        let descriptor =
            document.resolve(font.dictionary.get("FontDescriptor").expect("a descriptor"));
        let (ascent, descent) = (
            descriptor.get("Ascent").unwrap().number(),
            descriptor.get("Descent").unwrap().number(),
        );
        for (code, name) in &font.names {
            // A glyph procedure that sets its width and its box — that width by the font's
            // ascent and descent, which PDFium measures a line and a selection by — and draws
            // nothing.
            let procedure = operations(&font.procs[name]);
            assert_eq!(procedure.len(), 1, "{name}: {procedure:?}");
            assert_eq!(procedure[0].operator, "d1");
            let width = font.widths[code];
            let numbers: Vec<f64> = procedure[0].operands.iter().map(Value::number).collect();
            assert_eq!(numbers, [width, 0.0, 0.0, descent, width, ascent], "{name}");
            // Its name is the Adobe Glyph List's for the character it maps to.
            let text = &font.to_unicode[code];
            let ch = text.chars().next().unwrap();
            assert_eq!(text.chars().count(), 1, "one character a code");
            let listed = if u32::from(ch) <= 0xFFFF {
                format!("uni{:04X}", u32::from(ch))
            } else {
                format!("u{:X}", u32::from(ch))
            };
            assert_eq!(name.split('.').next().unwrap(), listed, "code {code}");
        }
        assert!(ascent > 0.0 && descent < 0.0);
    }
}

#[test]
fn a_document_with_more_characters_than_a_font_holds_gets_more_fonts() {
    // 300 ideographs, each its own code: two fonts, one line, read back whole.
    let words: String = (0..300)
        .map(|i| char::from_u32(0x4E00 + i).unwrap())
        .collect();
    let clusters: Vec<String> = words.chars().map(String::from).collect();
    let order: Vec<&str> = clusters.iter().map(String::as_str).collect();
    let mut frame = Item::new(
        1,
        Kind::frame(0),
        Geometry::rect(Rect::new(0.0, 0.0, 8000.0, 400.0)),
    );
    frame.name = Some("Long".into());
    let mut text = Item::new(
        2,
        Kind::Text,
        Geometry::rect(Rect::new(10.0, 10.0, 7000.0, 100.0)),
    );
    text.frame = Some(ItemId(1));
    text.z = ZOrder::from_index(1);
    text.text = Some(TextBlock::new(vec![pictured_line(
        30.0,
        &words,
        laid(&order, 20.0, false),
    )]));
    let document = Document::parse(&pdf_of(vec![frame, text]));
    let page = document.pages()[0];
    let invisible: Vec<String> = document
        .fonts(page)
        .into_keys()
        .filter(|name| name.starts_with('H'))
        .collect();
    assert_eq!(invisible, vec!["H0".to_owned(), "H1".to_owned()]);
    let glyphs: Vec<Glyph> = document
        .glyphs(page)
        .into_iter()
        .filter(|glyph| glyph.mode == 3)
        .collect();
    let read = lines(&glyphs);
    assert_eq!(read.len(), 1, "one line across both fonts");
    assert_eq!(read[0].text(), words);
}

#[test]
fn rounding_never_carries_a_character_off_its_place() {
    // Five hundred clusters of a width no whole number of thousandths of an em is.
    let order: Vec<&str> = std::iter::repeat_n("ก", 500).collect();
    let mut frame = Item::new(
        1,
        Kind::frame(0),
        Geometry::rect(Rect::new(0.0, 0.0, 842.0, 842.0)),
    );
    frame.name = Some("Rounding".into());
    let mut text = Item::new(
        2,
        Kind::Text,
        Geometry::rect(Rect::new(0.0, 0.0, 800.0, 100.0)),
    );
    text.frame = Some(ItemId(1));
    text.z = ZOrder::from_index(1);
    let width = 1.337;
    text.text = Some(TextBlock::new(vec![pictured_line(
        30.0,
        &order.concat(),
        laid(&order, width, false),
    )]));
    let scene = Scene::collect(&Snapshot::new(vec![frame, text]), &Scope::Board).unwrap();
    let options = PdfOptions {
        page: PageSize::Fixed {
            points_per_unit: 1.0,
        },
        ..PdfOptions::new()
    };
    let document = Document::parse(&vellum_export::pdf::write(&scene, &options).unwrap());
    let glyphs: Vec<Glyph> = document
        .glyphs(document.pages()[0])
        .into_iter()
        .filter(|glyph| glyph.mode == 3)
        .collect();
    assert_eq!(glyphs.len(), 500);
    let worst = glyphs
        .iter()
        .enumerate()
        .map(|(index, glyph)| (glyph.origin.0 - width * index as f64).abs())
        .fold(0.0, f64::max);
    // Half a thousandth of the 20-point em is 0.01 points.
    assert!(
        worst <= SIZE * 0.0005 + 1e-4,
        "a character {worst} pt off its place"
    );
}

#[test]
fn a_line_with_no_pictured_words_is_written_as_before() {
    // No pictured line: no invisible font and no invisible text — the file is the one this
    // writer wrote before it could keep words.
    let (items, _) = board();
    let plain = pdf_of(without_words(&items));
    let document = Document::parse(&plain);
    let page = document.pages()[0];
    assert!(
        document
            .fonts(page)
            .keys()
            .all(|name| !name.starts_with('H'))
    );
    assert!(document.glyphs(page).iter().all(|glyph| glyph.mode == 0));
    assert!(!String::from_utf8_lossy(&plain).contains("/Type3"));
}
