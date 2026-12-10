//! Cutting one face out of a font file, so the browser is sent only what it will use.
//!
//! The machine's fonts reach a tab through velmd (see [`crate::fallback`]), and a tab keeps
//! every byte it is sent in wasm memory that never returns to the OS. Two cuts make that
//! affordable, and both are lossless for what the tab does with the face:
//!
//! - **One face of a collection.** `AppleSDGothicNeo.ttc` is 55 MB because it holds eighteen
//!   weights; the one a board's Korean is drawn in is 3.2 MB. A `.ttc` is a list of table
//!   directories over shared table data, so one face is its own directory with its tables
//!   copied out: a whole font, byte for byte the tables the collection gave that face.
//! - **The metrics of a face the browser draws.** `Apple Color Emoji.ttc` is 192 MB, and
//!   191 MB of it is `sbix`, the emoji pictures. A face whose glyphs the browser draws itself
//!   (see [`crate::drawn`]) needs to *shape*: its character map, its advances and the
//!   substitutions that make a family or a flag one glyph. Without its pictures, outlines and
//!   hinting it is 0.62 MB.
//!
//! Glyph subsetting (keeping only the characters a board uses) is not done. The cut would have
//! to be redone and reloaded with each new character, and fontdb has no way to swap a face
//! in place, so the old cut would stay resident beside the new one; and a correct subset of an
//! Arabic or Indic face has to follow every substitution its characters can reach, which is a
//! shaper's worth of code. The two cuts above leave nothing that size on the table except CJK
//! outlines, which are the characters themselves.
//!
//! Everything here reads untrusted bytes (a font file is whatever the machine has), so every
//! read is bounds-checked and a malformed file is `None`, never a panic.

/// Tables that hold a face's glyphs as colour pictures. A face with any of them is drawn by the
/// browser (see [`crate::drawn`]): `sbix` (Apple Color Emoji), `CBDT` (Noto Color Emoji on
/// Linux), `COLR` (Segoe UI Emoji on Windows) and `SVG ` (colour fonts in OpenType-SVG).
pub(crate) const COLOUR_TABLES: [[u8; 4]; 4] = [*b"sbix", *b"CBDT", *b"COLR", *b"SVG "];

/// What a face drawn by the browser does not need: every picture of a glyph (outlines,
/// bitmaps, colour layers and their palettes), variation data for outlines that are gone, and
/// the hinting and device metrics that only serve outlines.
const DRAWING_TABLES: [[u8; 4]; 21] = [
    *b"sbix", *b"CBDT", *b"CBLC", *b"EBDT", *b"EBLC", *b"EBSC", *b"COLR", *b"CPAL", *b"SVG ",
    *b"glyf", *b"loca", *b"CFF ", *b"CFF2", *b"gvar", *b"fpgm", *b"prep", *b"cvt ", *b"hdmx",
    *b"LTSH", *b"VDMX", *b"gasp",
];

/// A digital signature covers the file it came in. Any rewrite voids it, so it never travels.
const SIGNATURE: [u8; 4] = *b"DSIG";

/// The constant `head.checkSumAdjustment` is computed against (OpenType, `head` table).
const CHECKSUM_MAGIC: u32 = 0xB1B0_AFBA;

fn u16_at(data: &[u8], at: usize) -> Option<u16> {
    let bytes = data.get(at..at.checked_add(2)?)?;
    Some(u16::from_be_bytes([bytes[0], bytes[1]]))
}

fn u32_at(data: &[u8], at: usize) -> Option<u32> {
    let bytes = data.get(at..at.checked_add(4)?)?;
    Some(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

/// One table of a face: its tag and its bytes in the source file.
struct Table<'a> {
    tag: [u8; 4],
    data: &'a [u8],
}

/// Face `index`'s `sfntVersion` and tables, read from a font file or a collection.
fn face_tables(data: &[u8], index: u32) -> Option<(u32, Vec<Table<'_>>)> {
    let directory = if data.get(..4)? == b"ttcf" {
        let faces = u32_at(data, 8)?;
        if index >= faces {
            return None;
        }
        u32_at(data, (index as usize).checked_mul(4)?.checked_add(12)?)? as usize
    } else if index == 0 {
        0
    } else {
        return None;
    };
    // Saturating, so an offset near the top of a 32-bit `usize` (wasm) reads as out of range
    // rather than wrapping or panicking.
    let version = u32_at(data, directory)?;
    let count = u16_at(data, directory.saturating_add(4))? as usize;
    let mut tables = Vec::with_capacity(count);
    for record in 0..count {
        let at = directory.saturating_add(12).saturating_add(record * 16);
        let tag: [u8; 4] = data.get(at..at.saturating_add(4))?.try_into().ok()?;
        let offset = u32_at(data, at.saturating_add(8))? as usize;
        let length = u32_at(data, at.saturating_add(12))? as usize;
        let bytes = data.get(offset..offset.checked_add(length)?)?;
        if tables.iter().any(|table: &Table<'_>| table.tag == tag) {
            return None;
        }
        tables.push(Table { tag, data: bytes });
    }
    Some((version, tables))
}

/// Whether face `index` of `data` carries table `tag`.
#[cfg(test)]
pub(crate) fn has_table(data: &[u8], index: u32, tag: [u8; 4]) -> bool {
    face_tables(data, index).is_some_and(|(_, tables)| tables.iter().any(|t| t.tag == tag))
}

/// Whether face `index` of `data` draws its glyphs as colour pictures (see [`COLOUR_TABLES`]).
pub(crate) fn is_colour(data: &[u8], index: u32) -> bool {
    face_tables(data, index)
        .is_some_and(|(_, tables)| tables.iter().any(|t| COLOUR_TABLES.contains(&t.tag)))
}

/// The tables a cut keeps, sorted by tag as a table directory must be.
fn kept<'a>(tables: Vec<Table<'a>>, metrics_only: bool) -> Vec<Table<'a>> {
    let mut kept: Vec<Table<'a>> = tables
        .into_iter()
        .filter(|t| t.tag != SIGNATURE && !(metrics_only && DRAWING_TABLES.contains(&t.tag)))
        .collect();
    kept.sort_by_key(|t| t.tag);
    kept
}

const fn padded(length: usize) -> usize {
    (length + 3) & !3
}

/// The size of the file [`single_face`] would write, without writing it: what the fonts route
/// lists before the tab decides to ask for the bytes.
pub(crate) fn single_face_len(data: &[u8], index: u32, metrics_only: bool) -> Option<usize> {
    let (_, tables) = face_tables(data, index)?;
    let tables = kept(tables, metrics_only);
    Some(12 + 16 * tables.len() + tables.iter().map(|t| padded(t.data.len())).sum::<usize>())
}

/// The OpenType checksum: the sum of the big-endian `u32`s of `data`, zero-padded to four
/// bytes.
fn checksum(data: &[u8]) -> u32 {
    data.chunks(4).fold(0u32, |sum, chunk| {
        let mut word = [0u8; 4];
        word[..chunk.len()].copy_from_slice(chunk);
        sum.wrapping_add(u32::from_be_bytes(word))
    })
}

/// Face `index` of `data` as a standalone font file, with only its own tables.
///
/// `metrics_only` also drops every table that draws a glyph ([`DRAWING_TABLES`]): what is left
/// shapes exactly as the whole face does (character map, advances, substitutions and
/// positioning are untouched) and draws nothing, for a face the browser draws itself.
///
/// The file is a valid sfnt: tables sorted by tag, each on a four-byte boundary, every table
/// checksum recomputed and `head.checkSumAdjustment` set for the new file. `None` when `data`
/// is not a readable font, or has no face `index`.
pub(crate) fn single_face(data: &[u8], index: u32, metrics_only: bool) -> Option<Vec<u8>> {
    let (version, tables) = face_tables(data, index)?;
    let tables = kept(tables, metrics_only);
    let count = u16::try_from(tables.len()).ok()?;
    // `searchRange` and friends: the binary-search hints a table directory carries.
    let power = if count == 0 { 0 } else { 1u16 << (15 - count.leading_zeros()) };
    let search_range = power.checked_mul(16)?;
    let entry_selector = power.trailing_zeros() as u16;
    let range_shift = count.checked_mul(16)?.wrapping_sub(search_range);

    let mut out = Vec::with_capacity(single_face_len(data, index, metrics_only)?);
    out.extend_from_slice(&version.to_be_bytes());
    for field in [count, search_range, entry_selector, range_shift] {
        out.extend_from_slice(&field.to_be_bytes());
    }
    let mut offset = 12 + 16 * tables.len();
    let mut head_at = None;
    for table in &tables {
        let mut sum_source = std::borrow::Cow::Borrowed(table.data);
        if &table.tag == b"head" {
            // `head`'s own checksum is taken with `checkSumAdjustment` (bytes 8..12) zeroed.
            let mut zeroed = table.data.to_vec();
            if let Some(adjustment) = zeroed.get_mut(8..12) {
                adjustment.fill(0);
            }
            sum_source = std::borrow::Cow::Owned(zeroed);
            head_at = Some(offset);
        }
        out.extend_from_slice(&table.tag);
        out.extend_from_slice(&checksum(&sum_source).to_be_bytes());
        out.extend_from_slice(&u32::try_from(offset).ok()?.to_be_bytes());
        out.extend_from_slice(&u32::try_from(table.data.len()).ok()?.to_be_bytes());
        offset += padded(table.data.len());
    }
    for table in &tables {
        out.extend_from_slice(table.data);
        out.resize(padded(out.len()), 0);
    }
    if let Some(head) = head_at
        && out.len() >= head + 12
    {
        out[head + 8..head + 12].fill(0);
        let adjustment = CHECKSUM_MAGIC.wrapping_sub(checksum(&out));
        out[head + 8..head + 12].copy_from_slice(&adjustment.to_be_bytes());
    }
    Some(out)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::layout::BUNDLED_FONTS;
    use cosmic_text::ttf_parser;

    /// A font file from this machine, or `None` where the platform does not have it (the
    /// tests that need one say so and pass, rather than fail on a Linux CI box).
    pub(crate) fn system_font(path: &str) -> Option<Vec<u8>> {
        std::fs::read(path).ok()
    }

    /// Every table's checksum, and the whole file's, as OpenType defines them.
    fn assert_checksums_hold(file: &[u8]) {
        let (_, tables) = face_tables(file, 0).expect("the cut parses as a font");
        let count = u16_at(file, 4).unwrap() as usize;
        for record in 0..count {
            let at = 12 + record * 16;
            let tag = &file[at..at + 4];
            let stored = u32_at(file, at + 4).unwrap();
            let table = tables.iter().find(|t| t.tag == tag).unwrap();
            let mut bytes = table.data.to_vec();
            if tag == b"head" {
                bytes[8..12].fill(0);
            }
            assert_eq!(checksum(&bytes), stored, "{}", String::from_utf8_lossy(tag));
            assert_eq!(u32_at(file, at + 8).unwrap() % 4, 0, "tables start on four bytes");
        }
        assert_eq!(checksum(file), CHECKSUM_MAGIC, "the whole-file checksum");
    }

    /// Same characters to the same glyphs, with the same advances: what shaping reads.
    fn assert_shapes_alike(a: &ttf_parser::Face<'_>, b: &ttf_parser::Face<'_>, sample: &str) {
        assert_eq!(a.number_of_glyphs(), b.number_of_glyphs());
        assert_eq!(a.units_per_em(), b.units_per_em());
        assert_eq!(a.ascender(), b.ascender());
        let mut mapped = 0;
        for c in sample.chars() {
            let glyph = a.glyph_index(c);
            assert_eq!(glyph, b.glyph_index(c), "{c:?}");
            if let Some(glyph) = glyph {
                mapped += 1;
                assert_eq!(a.glyph_hor_advance(glyph), b.glyph_hor_advance(glyph), "{c:?}");
            }
        }
        assert!(mapped > 0, "the sample is in the face: {sample}");
    }

    /// A single-face file comes back as itself, table for table, minus nothing it needs.
    #[test]
    fn a_font_file_cut_whole_keeps_every_table_byte_for_byte() {
        let source = BUNDLED_FONTS[0];
        let cut = single_face(source, 0, false).expect("Inter cuts");
        assert_eq!(Some(cut.len()), single_face_len(source, 0, false));
        assert_checksums_hold(&cut);
        let (_, before) = face_tables(source, 0).unwrap();
        let (_, after) = face_tables(&cut, 0).unwrap();
        assert_eq!(after.len(), before.iter().filter(|t| t.tag != SIGNATURE).count());
        for table in &after {
            let original = before.iter().find(|t| t.tag == table.tag).unwrap();
            let (mut now, mut was) = (table.data.to_vec(), original.data.to_vec());
            if &table.tag == b"head" {
                // `checkSumAdjustment` is the one field that belongs to the file, not the face.
                now[8..12].fill(0);
                was[8..12].fill(0);
            }
            assert_eq!(now, was, "{}", String::from_utf8_lossy(&table.tag));
        }
        let a = ttf_parser::Face::parse(source, 0).unwrap();
        let b = ttf_parser::Face::parse(&cut, 0).expect("the cut parses");
        assert_shapes_alike(&a, &b, "Größe, café");
    }

    /// One face of a collection is a whole font on its own, and only that face's size.
    #[test]
    fn one_face_cut_from_a_collection_is_a_whole_font_on_its_own() {
        let Some(source) = system_font("/System/Library/Fonts/GeezaPro.ttc") else {
            eprintln!("skipped: no Geeza Pro on this machine");
            return;
        };
        let faces = ttf_parser::fonts_in_collection(&source).expect("a collection");
        assert!(faces > 1);
        for index in 0..faces {
            let cut = single_face(&source, index, false).expect("each face cuts");
            assert_eq!(Some(cut.len()), single_face_len(&source, index, false));
            assert!(cut.len() * 2 < source.len(), "one face, not the collection");
            assert_checksums_hold(&cut);
            let a = ttf_parser::Face::parse(&source, index).unwrap();
            let b = ttf_parser::Face::parse(&cut, 0).expect("the cut parses");
            assert_shapes_alike(&a, &b, "طلبات الدمج");
            let name = |face: &ttf_parser::Face<'_>| {
                face.names().into_iter().find(|n| n.name_id == 4).and_then(|n| n.to_string())
            };
            assert_eq!(name(&a), name(&b));
        }
        assert!(single_face(&source, faces, false).is_none(), "no face past the last");
    }

    /// A metrics-only cut shapes exactly as the face does and has no picture of any glyph.
    /// Measured on Apple Color Emoji, the case it exists for: 192 MB to well under 1 MB.
    #[test]
    fn a_metrics_only_cut_shapes_alike_and_draws_nothing() {
        let Some(source) = system_font("/System/Library/Fonts/Apple Color Emoji.ttc") else {
            eprintln!("skipped: no Apple Color Emoji on this machine");
            return;
        };
        assert!(is_colour(&source, 0));
        let cut = single_face(&source, 0, true).expect("the emoji face cuts");
        assert_checksums_hold(&cut);
        assert!(cut.len() < 1_000_000, "{} bytes", cut.len());
        assert!(!is_colour(&cut, 0), "no colour table travels");
        for tag in DRAWING_TABLES {
            assert!(!has_table(&cut, 0, tag), "{}", String::from_utf8_lossy(&tag));
        }
        assert!(has_table(&cut, 0, *b"morx"), "the substitutions that join a sequence stay");
        let a = ttf_parser::Face::parse(&source, 0).unwrap();
        let b = ttf_parser::Face::parse(&cut, 0).expect("the cut parses");
        assert_shapes_alike(&a, &b, "😬👍🏽🇹🇷");
        eprintln!("Apple Color Emoji: {} bytes whole, {} metrics only", source.len(), cut.len());
    }

    /// The Windows case, on any machine: a `COLR` face (Segoe UI Emoji's format) is a colour
    /// face, and its metrics-only cut drops the layers, the palette and the outlines.
    #[test]
    fn a_colr_face_is_colour_and_its_cut_keeps_only_metrics() {
        let colr = with_tables(BUNDLED_FONTS[0], &[(*b"COLR", &[0; 14]), (*b"CPAL", &[0; 12])]);
        assert!(is_colour(&colr, 0));
        assert!(!is_colour(BUNDLED_FONTS[0], 0));
        let cut = single_face(&colr, 0, true).expect("cuts");
        assert_checksums_hold(&cut);
        for tag in [*b"COLR", *b"CPAL", *b"glyf", *b"loca"] {
            assert!(!has_table(&cut, 0, tag), "{}", String::from_utf8_lossy(&tag));
        }
        let a = ttf_parser::Face::parse(BUNDLED_FONTS[0], 0).unwrap();
        let b = ttf_parser::Face::parse(&cut, 0).expect("a font without outlines still parses");
        assert_shapes_alike(&a, &b, "Größe");
        assert!(b.outline_glyph(b.glyph_index('G').unwrap(), &mut NoPen).is_none());
    }

    /// Malformed input is `None`, never a panic: truncations, a bad face index, offsets past
    /// the end, a collection that lies about its size.
    #[test]
    fn malformed_files_are_refused_without_panicking() {
        let source = BUNDLED_FONTS[0];
        for end in [0, 3, 4, 11, 12, 40, 200, source.len() / 2] {
            assert!(single_face(&source[..end], 0, false).is_none(), "cut at {end}");
            assert!(single_face_len(&source[..end], 0, true).is_none(), "cut at {end}");
        }
        assert!(single_face(source, 1, false).is_none());
        let mut lying = b"ttcf\0\x01\0\0\xff\xff\xff\xff".to_vec();
        lying.extend_from_slice(&[0xff; 64]);
        for index in [0, 1, 7, u32::MAX] {
            assert!(single_face(&lying, index, false).is_none());
        }
        let mut offsets = source.to_vec();
        offsets[12 + 8..12 + 12].copy_from_slice(&u32::MAX.to_be_bytes());
        assert!(single_face(&offsets, 0, false).is_none());
        assert!(!is_colour(&offsets, 0) && !has_table(b"", 0, *b"head"));
    }

    struct NoPen;
    impl ttf_parser::OutlineBuilder for NoPen {
        fn move_to(&mut self, _: f32, _: f32) {}
        fn line_to(&mut self, _: f32, _: f32) {}
        fn quad_to(&mut self, _: f32, _: f32, _: f32, _: f32) {}
        fn curve_to(&mut self, _: f32, _: f32, _: f32, _: f32, _: f32, _: f32) {}
        fn close(&mut self) {}
    }

    /// `font` with `extra` tables added, written through [`single_face`]'s own writer: a
    /// colour face for tests on a machine that has none.
    pub(crate) fn with_tables(font: &[u8], extra: &[([u8; 4], &[u8])]) -> Vec<u8> {
        let (version, mut tables) = face_tables(font, 0).expect("a font");
        for (tag, data) in extra {
            tables.push(Table { tag: *tag, data });
        }
        // The writer works from a parsed directory, so build one around the joined tables.
        let mut directory = Vec::new();
        directory.extend_from_slice(&version.to_be_bytes());
        directory.extend_from_slice(&u16::try_from(tables.len()).unwrap().to_be_bytes());
        directory.extend_from_slice(&[0; 6]);
        let mut body = Vec::new();
        let start = 12 + 16 * tables.len();
        for table in &tables {
            directory.extend_from_slice(&table.tag);
            directory.extend_from_slice(&0u32.to_be_bytes());
            directory.extend_from_slice(&u32::try_from(start + body.len()).unwrap().to_be_bytes());
            directory.extend_from_slice(&u32::try_from(table.data.len()).unwrap().to_be_bytes());
            body.extend_from_slice(table.data);
            body.resize(padded(body.len()), 0);
        }
        directory.extend_from_slice(&body);
        single_face(&directory, 0, false).expect("the joined font is readable")
    }
}
