//! Vector PDF — one page per frame, in presentation order.
//!
//! # One page per frame
//!
//! `docs/features/README.md` §2 sequences frames as a deck and §5 gives them a
//! presentation mode; a PDF is that deck, printed. So the unit of a page is a
//! frame's rect, ordered by the frame's presentation index, and a board with no
//! frames has no pages — [`ExportError::NoFrames`] says so rather than inventing a
//! single enormous page nobody can print.
//!
//! # Coordinates are converted, not mirrored
//!
//! PDF's y axis points up and its origin is the bottom-left; board space is the
//! opposite. The tempting shortcut is a mirroring CTM (`s 0 0 -s tx ty cm`), which
//! then renders every glyph backwards unless each text object counter-mirrors
//! itself. Instead each coordinate is mapped in Rust by [`PageMap`]. Text then needs
//! no special case at all: the y flip turns "up is −y" into "up is +y", which is
//! exactly what PDF text expects, so ascenders land above the baseline for free.
//!
//! # Fonts
//!
//! When the caller supplies font bytes, the file is embedded as a `/FontFile2`
//! behind a `/Type0` composite font with `Identity-H` encoding, glyphs addressed by
//! id, a `/W` array of the advances actually used, and a `/ToUnicode` CMap so the
//! text stays selectable and searchable. When it does not, the text is written in
//! Helvetica — one of PDF's fourteen standard fonts, which every viewer has — and
//! measured with the published Helvetica metrics from [`crate::font`].
//!
//! **The embedded font is the whole file, not a subset.** Subsetting means
//! rewriting `glyf`, `loca`, `cmap` and `hmtx` and renumbering every reference, and
//! getting it slightly wrong produces a PDF that opens fine on one machine and shows
//! tofu on another. A whole Inter Regular is about 300KB, which is smaller than one
//! image on the reference board. This is a deliberate size-for-certainty trade and
//! is the crate's largest known inefficiency.
//!
//! # Words drawn as pictures
//!
//! A line is set in one font, character by character, with no shaping and no bidi,
//! so a caller draws what that cannot write — Arabic, Thai, Japanese in a face it
//! cannot embed, colour emoji — as a picture where the line goes, and marks the
//! line [`PicturedLine`]. The writer then sets the
//! line's words over the picture as **invisible text** (rendering mode 3, which
//! fills and strokes nothing), so the page can still be searched, selected and
//! copied, as a scanned page with an OCR layer can.
//!
//! - **The font is Type 3, and its glyphs draw nothing.** Each code is one
//!   character at one width: its `/Widths` entry is the width the picture gives that
//!   character, and its glyph's box (`d1`) that width by the font's ascent and
//!   descent, so a selection covers what the picture shows; its `/ToUnicode` entry is
//!   the character. A font holds [`HIDDEN_CODES`] codes; a document with
//!   more pairs than that gets more fonts. Nothing is embedded or looked up: a
//!   reader never substitutes a face for it or warns that one is missing.
//! - **The glyphs go in the order they are drawn, left to right**, one character
//!   each: a cluster's width is shared equally between its characters. That is what
//!   a PDF made from a shaped page is, and what every reader reverses back into
//!   reading order for right-to-left words. A cluster that reads right to left (the
//!   caller's [`Cluster::right_to_left`](crate::text::Cluster::right_to_left): a
//!   right-to-left letter and its marks, a lam-alef ligature, and a space or an
//!   emoji among such letters) is written with its characters in reverse, so
//!   reversing the run brings them out in the order they were typed — `❤️`'s
//!   variation selector after its heart, `👋🏽`'s skin tone after its hand.
//! - **A line whose letters do not settle its direction says it**, in a document
//!   with right-to-left words: a line with no letter (emoji, symbols, a number) or
//!   with letters of both directions starts, at its left edge and with no width,
//!   with U+200E LEFT-TO-RIGHT MARK or U+200F RIGHT-TO-LEFT MARK, for the direction
//!   it was laid out in ([`PicturedLine::right_to_left`]). PDFKit reads a line with
//!   no letter the way most of its page reads, so a line of emoji among Arabic ones
//!   came out backwards; PDFium reads a line with as many left-to-right runs as
//!   right-to-left ones left to right, so `مرحبا abc` came out as `abc مرحبا`. Both
//!   copy the mark with the words (pdf.js leaves it out). A document with no
//!   right-to-left words has no mark, and nor has a line in one direction.
//! - **Each line is one run**, in the line's own text matrix (the item's rotation
//!   included), its widths in whole thousandths of an em and the rounding taken back
//!   with `TJ` adjustments before it reaches half of one, so no glyph lands more
//!   than half a thousandth of an em from where the picture shows its character.
//! - **Each line is a marked-content sequence of its own** (`/Span BMC … EMC`).
//!   pdf.js ends a text item there and puts each item's characters into reading
//!   order by themselves, so no line's words are reordered with another's — two
//!   stickies side by side included. Readers that read by position ignore it.
//! - **The picture is not changed.** The words are text objects of their own,
//!   inside `q`/`Q`, with nothing painted: taking them out leaves the page stream
//!   exactly as it is without them (`tests/pdf_words.rs` checks so).
//!
//! What a reader then makes of a line that mixes directions is its own bidi rule's
//! doing, as with any PDF of a shaped page; measured with PDFKit (macOS), PDFium
//! (Chrome, Edge) and pdf.js (Firefox). A line in one direction, digits included,
//! reads back as typed in all three, and so does `Hi مرحبا there` in PDFKit and
//! PDFium; pdf.js reads a whole line as right to left once a third of it is, and
//! poppler decides a direction for the whole page. Two readers break emoji among
//! right-to-left words, and nothing in the file can stop them: PDFium turns a
//! right-to-left run round by UTF-16 unit, so an emoji past the BMP there loses its
//! surrogate pair, and pdf.js takes an emoji for a left-to-right letter, so one of
//! several characters there comes out with its characters reversed. pdf.js also
//! leaves out the zero-width joiners of emoji sequences (it skips format characters
//! in every PDF), and when a right-to-left line's leftmost letter carries a vowel
//! mark, it reads that mark as a text item of its own (it does not measure a text
//! item from a mark). `/ActualText` would not help: PDFKit and pdf.js ignore it, and
//! PDFium garbles the words it gives.

use crate::error::ExportError;
use crate::font::{Descriptor, Face};
use crate::geom::{Affine, Path, Point, Rect};
use crate::item::Kind;
use crate::scene::{Frame, Placed, Scene};
use crate::source::ImageData;
use crate::style::{Color, Style};
use crate::text::{FaceKey, FontSpec, PicturedLine, TextBlock};
use pdf_writer::types::{
    CidFontType, FontFlags, LineCapStyle, LineJoinStyle, SystemInfo, TextRenderingMode,
};
use pdf_writer::{Content, Filter, Finish, Name, Pdf, Rect as PdfRect, Ref, Str, TextStr};
use std::collections::{BTreeMap, BTreeSet};

/// How each frame becomes a page.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum PageSize {
    /// The page has the frame's aspect ratio, scaled so its longer side is this many
    /// points. 842pt is A4's long edge, so a landscape frame prints to A4 landscape
    /// with no scaling in the print dialog.
    FitLongestSide(f64),
    /// A fixed scale: one board unit becomes this many points, and the page is
    /// whatever size that gives. Use it when a diagram must come out at a known
    /// physical size.
    Fixed { points_per_unit: f64 },
}

impl PageSize {
    /// Points per board unit on the page `frame` (its rect) becomes.
    pub fn points_per_unit(self, frame: Rect) -> f64 {
        match self {
            Self::Fixed { points_per_unit } => points_per_unit.max(f64::EPSILON),
            Self::FitLongestSide(points) => {
                let longest = frame.width.max(frame.height);
                if longest > 0.0 { points / longest } else { 1.0 }
            }
        }
    }
}

impl Default for PageSize {
    fn default() -> Self {
        Self::FitLongestSide(842.0)
    }
}

#[derive(Debug, Clone, Default)]
pub struct PdfOptions {
    pub page: PageSize,
    /// Painted behind each page. `None` leaves the page transparent, which prints
    /// as white but composites correctly if the PDF is placed in another document.
    pub background: Option<Color>,
    /// Embed image bytes. Off writes the geometry and leaves images out, which is
    /// the difference between a 40MB file and a 400KB one on an image-heavy board.
    pub embed_images: bool,
    /// Document title. Falls back to the scene's title.
    pub title: Option<String>,
}

impl PdfOptions {
    pub fn new() -> Self {
        Self { embed_images: true, ..Self::default() }
    }
}

/// Writes `scene` as a PDF.
///
/// Fails when the scene has no frames: see the module docs.
pub fn write(scene: &Scene, options: &PdfOptions) -> Result<Vec<u8>, ExportError> {
    if scene.frames.is_empty() {
        return Err(ExportError::NoFrames);
    }
    Builder::new(scene, options)?.build()
}

/// Writes a PDF to a file.
pub fn write_file(
    scene: &Scene,
    options: &PdfOptions,
    path: impl AsRef<std::path::Path>,
) -> Result<(), ExportError> {
    let path = path.as_ref();
    let pdf = write(scene, options)?;
    std::fs::write(path, pdf).map_err(|e| ExportError::io(path.display(), e))
}

// ---------------------------------------------------------------------------
// Page mapping
// ---------------------------------------------------------------------------

/// Board coordinates to one page's coordinates.
#[derive(Debug, Clone, Copy)]
struct PageMap {
    transform: Affine,
    width: f64,
    height: f64,
}

impl PageMap {
    fn new(frame: Rect, size: PageSize) -> Self {
        let scale = size.points_per_unit(frame);
        // Shift the frame's top-left to the origin, scale, then flip y about the
        // page height so the frame's bottom edge lands on y = 0.
        let transform = Affine::translation(-frame.x, -frame.y)
            .then(Affine::scaling(scale, -scale))
            .then(Affine::translation(0.0, frame.height * scale));
        Self { transform, width: frame.width * scale, height: frame.height * scale }
    }

    fn point(&self, p: Point) -> (f32, f32) {
        let mapped = self.transform.apply(p);
        (mapped.x as f32, mapped.y as f32)
    }

    /// The uniform scale factor, for stroke widths and font sizes.
    fn scale(&self) -> f64 {
        self.transform.a
    }

    fn media_box(&self) -> PdfRect {
        PdfRect::new(0.0, 0.0, self.width as f32, self.height as f32)
    }

    /// The text matrix for a run whose baseline starts at `origin` under `extra`
    /// (an item rotation, typically identity).
    ///
    /// PDF text runs along the matrix's x axis and rises along its y axis, so the
    /// y column is negated: board "up" is −y, and negating it once here is what
    /// keeps glyphs upright without a second flip.
    fn text_matrix(&self, extra: Affine, origin: Point) -> [f32; 6] {
        let full = extra.then(self.transform);
        let o = full.apply(origin);
        [full.a as f32, full.b as f32, -full.c as f32, -full.d as f32, o.x as f32, o.y as f32]
    }
}

// ---------------------------------------------------------------------------
// Document assembly
// ---------------------------------------------------------------------------

/// A font as it will appear in the PDF.
struct PdfFont {
    /// `/F0`, `/F1`, …
    name: Vec<u8>,
    /// `None` for the Helvetica fallback.
    embedded: Option<EmbeddedFont>,
}

struct EmbeddedFont {
    bytes: Vec<u8>,
    descriptor: Descriptor,
    type0: Ref,
    cid: Ref,
    descriptor_ref: Ref,
    file: Ref,
    to_unicode: Ref,
    /// Glyphs actually used, so `/W` and `/ToUnicode` stay proportional to the
    /// document rather than to the font.
    used: BTreeMap<u16, (f64, char)>,
}

/// The codes one invisible font holds: every single byte but 0 and 32. Zero is the
/// code some readers take for "no glyph", and 32 the one `Tw` word spacing applies
/// to and some readers take for a space whatever it maps to.
pub const HIDDEN_CODES: usize = 254;

/// How far above and below the baseline an invisible glyph reaches, and its capital
/// height, in thousandths of an em: what a reader draws a selection of the words
/// with. A typical sans's (Inter's are 969 and −242), so a selection over a picture
/// is as tall as one over set text beside it.
const HIDDEN_ASCENT: f32 = 950.0;
const HIDDEN_DESCENT: f32 = -250.0;
const HIDDEN_CAP_HEIGHT: f32 = 700.0;

/// The `index`th code of an invisible font.
fn hidden_code(index: usize) -> u8 {
    debug_assert!(index < HIDDEN_CODES);
    let code = index + 1;
    (if code >= 32 { code + 1 } else { code }) as u8
}

/// A pictured line's words, as the invisible fonts set them (module docs, *Words
/// drawn as pictures*).
#[derive(Default)]
struct Hidden {
    /// Each (character, width in thousandths of an em) the document sets, and where:
    /// which font, which code.
    codes: BTreeMap<(char, i32), (usize, u8)>,
    fonts: Vec<HiddenFont>,
    /// Whether the document has right-to-left words, so its lines whose letters do
    /// not settle their direction say it with a mark (module docs).
    marks: bool,
}

struct HiddenFont {
    /// `/H0`, `/H1`, …
    name: Vec<u8>,
    /// Each code's character and width, in code order.
    glyphs: Vec<(u8, char, i32)>,
    /// The font, its descriptor and its `/ToUnicode`, allocated after every other
    /// object so a document's other objects keep the numbers they have without it.
    refs: Option<(Ref, Ref, Ref)>,
    /// One glyph procedure per code, likewise.
    procs: Vec<Ref>,
}

/// One invisible glyph: a character, its width and where it starts — both in
/// thousandths of the line's em, from the start of the line's advance.
#[derive(Debug, Clone, Copy, PartialEq)]
struct HiddenGlyph {
    ch: char,
    width: i32,
    at: f64,
}

/// A pictured line's invisible glyphs, left to right: each cluster's characters in
/// reading order, reversed for a cluster that reads right to left, its width shared
/// equally between them; and, with `marks`, a direction mark first for a line whose
/// letters do not settle its direction (module docs).
fn hidden_glyphs(line: &PicturedLine, marks: bool) -> Vec<HiddenGlyph> {
    let size = line.size;
    if !(size.is_finite() && size > 0.0) {
        return Vec::new();
    }
    let em = |units: f64| units / size * 1000.0;
    let mut glyphs = Vec::new();
    for cluster in &line.clusters {
        if !(cluster.x.is_finite() && cluster.width.is_finite()) {
            continue;
        }
        // NUL is the one character a `/ToUnicode` entry must not name.
        let mut chars: Vec<char> = cluster.text.chars().filter(|ch| *ch != '\0').collect();
        if chars.is_empty() {
            continue;
        }
        if cluster.right_to_left {
            chars.reverse();
        }
        let each = cluster.width.max(0.0) / chars.len() as f64;
        let width = em(each).round().min(f64::from(i32::MAX)) as i32;
        for (index, ch) in chars.into_iter().enumerate() {
            glyphs.push(HiddenGlyph { ch, width, at: em(cluster.x + each * index as f64) });
        }
    }
    if marks
        && unsettled(line)
        && let Some(first) = glyphs.first()
    {
        let ch = if line.right_to_left { RIGHT_TO_LEFT_MARK } else { LEFT_TO_RIGHT_MARK };
        glyphs.insert(0, HiddenGlyph { ch, width: 0, at: first.at });
    }
    glyphs
}

const LEFT_TO_RIGHT_MARK: char = '\u{200E}';
const RIGHT_TO_LEFT_MARK: char = '\u{200F}';

/// Whether `line`'s letters (of any script; not digits, symbols or emoji) leave its
/// direction open to a reader: it has none, or some read right to left and some left
/// to right.
fn unsettled(line: &PicturedLine) -> bool {
    let lettered = |right_to_left: bool| {
        line.clusters.iter().any(|cluster| {
            cluster.right_to_left == right_to_left && cluster.text.chars().any(char::is_alphabetic)
        })
    };
    lettered(true) == lettered(false)
}

struct Builder<'a> {
    scene: &'a Scene,
    options: &'a PdfOptions,
    pdf: Pdf,
    next: i32,
    fonts: BTreeMap<FaceKey, PdfFont>,
    fallback: Vec<u8>,
    fallback_ref: Ref,
    images: BTreeMap<String, (Vec<u8>, Ref)>,
    /// Distinct alpha values, each an `/ExtGState`.
    alphas: Vec<(u16, Vec<u8>, Ref)>,
    hidden: Hidden,
}

impl<'a> Builder<'a> {
    fn new(scene: &'a Scene, options: &'a PdfOptions) -> Result<Self, ExportError> {
        let mut builder = Self {
            scene,
            options,
            pdf: Pdf::new(),
            next: 1,
            fonts: BTreeMap::new(),
            fallback: b"F0".to_vec(),
            fallback_ref: Ref::new(1),
            images: BTreeMap::new(),
            alphas: Vec::new(),
            hidden: Hidden::default(),
        };
        builder.fallback_ref = builder.alloc();
        builder.prepare_fonts()?;
        builder.prepare_images();
        builder.prepare_alphas();
        builder.prepare_hidden();
        Ok(builder)
    }

    fn alloc(&mut self) -> Ref {
        let id = Ref::new(self.next);
        self.next += 1;
        id
    }

    fn prepare_fonts(&mut self) -> Result<(), ExportError> {
        for (index, (key, bytes)) in self.scene.faces().enumerate() {
            let face = Face::parse(bytes).ok_or_else(|| {
                ExportError::font(key.family.clone(), "not a readable TrueType or OpenType file")
            })?;
            let descriptor = face.descriptor();
            let refs = (self.alloc(), self.alloc(), self.alloc(), self.alloc(), self.alloc());
            self.fonts.insert(
                key.clone(),
                PdfFont {
                    name: format!("F{}", index + 1).into_bytes(),
                    embedded: Some(EmbeddedFont {
                        bytes: bytes.to_vec(),
                        descriptor,
                        type0: refs.0,
                        cid: refs.1,
                        descriptor_ref: refs.2,
                        file: refs.3,
                        to_unicode: refs.4,
                        used: BTreeMap::new(),
                    }),
                },
            );
        }

        // Record every glyph the document will actually use, once, so the widths
        // array and the ToUnicode map are written from fact rather than from the
        // whole font.
        let mut used: BTreeMap<FaceKey, BTreeSet<char>> = BTreeMap::new();
        for placed in &self.scene.items {
            let Some(block) = &placed.item.text else { continue };
            // A pictured line's spans are not set: its words go in the invisible fonts.
            for line in block.lines.iter().filter(|line| line.pictured.is_none()) {
                for span in &line.spans {
                    used.entry(span.font.face_key()).or_default().extend(span.text.chars());
                }
            }
        }
        for (key, chars) in used {
            let Some(font) = self.fonts.get_mut(&key) else { continue };
            let Some(embedded) = font.embedded.as_mut() else { continue };
            let Some(face) = Face::parse(&embedded.bytes) else { continue };
            for ch in chars {
                for glyph in face.glyphs(&ch.to_string()) {
                    embedded.used.insert(glyph.id, (face.advance(glyph.id), glyph.ch));
                }
            }
        }
        Ok(())
    }

    fn prepare_images(&mut self) {
        if !self.options.embed_images {
            return;
        }
        for placed in &self.scene.items {
            let Some(reference) = &placed.item.image else { continue };
            if self.images.contains_key(&reference.0) {
                continue;
            }
            if self.scene.image(reference).is_some() {
                let id = Ref::new(self.next);
                self.next += 1;
                let name = format!("Im{}", self.images.len()).into_bytes();
                self.images.insert(reference.0.clone(), (name, id));
            }
        }
    }

    fn prepare_alphas(&mut self) {
        let mut seen: BTreeSet<u16> = BTreeSet::new();
        for placed in &self.scene.items {
            let alpha = quantised_alpha(placed.item.style.opacity);
            if alpha < 1000 {
                seen.insert(alpha);
            }
        }
        for alpha in seen {
            let id = Ref::new(self.next);
            self.next += 1;
            let name = format!("GS{alpha}").into_bytes();
            self.alphas.push((alpha, name, id));
        }
    }

    /// Gives every (character, width) a pictured line sets a code, in the order the
    /// document first sets it: [`HIDDEN_CODES`] to a font, as many fonts as it takes.
    fn prepare_hidden(&mut self) {
        let lines = self
            .scene
            .items
            .iter()
            .filter_map(|placed| placed.item.text.as_ref())
            .flat_map(|block| &block.lines)
            .filter_map(|line| line.pictured.as_ref());
        self.hidden.marks = lines
            .clone()
            .any(|line| line.clusters.iter().any(|cluster| cluster.right_to_left));
        for line in lines {
            for glyph in hidden_glyphs(line, self.hidden.marks) {
                let key = (glyph.ch, glyph.width);
                if self.hidden.codes.contains_key(&key) {
                    continue;
                }
                let full = self.hidden.fonts.last().is_none_or(|font| font.glyphs.len() == HIDDEN_CODES);
                if full {
                    let name = format!("H{}", self.hidden.fonts.len()).into_bytes();
                    self.hidden.fonts.push(HiddenFont { name, glyphs: Vec::new(), refs: None, procs: Vec::new() });
                }
                let index = self.hidden.fonts.len() - 1;
                let font = &mut self.hidden.fonts[index];
                let code = hidden_code(font.glyphs.len());
                font.glyphs.push((code, glyph.ch, glyph.width));
                self.hidden.codes.insert(key, (index, code));
            }
        }
    }

    fn alpha_name(&self, opacity: f32) -> Option<&[u8]> {
        let alpha = quantised_alpha(opacity);
        self.alphas.iter().find(|(a, _, _)| *a == alpha).map(|(_, name, _)| name.as_slice())
    }

    fn font_for(&self, spec: &FontSpec) -> (&[u8], bool) {
        match self.fonts.get(&spec.face_key()) {
            Some(font) => (&font.name, font.embedded.is_some()),
            None => (&self.fallback, false),
        }
    }

    fn build(mut self) -> Result<Vec<u8>, ExportError> {
        let catalog = self.alloc();
        let page_tree = self.alloc();
        let info = self.alloc();

        let pages: Vec<(Ref, Ref, Frame)> = self
            .scene
            .frames
            .iter()
            .map(|frame| (self.alloc(), self.alloc(), frame.clone()))
            .collect();
        // Last, so a document's other objects are numbered as they are without them.
        for index in 0..self.hidden.fonts.len() {
            let refs = (self.alloc(), self.alloc(), self.alloc());
            let procs = (0..self.hidden.fonts[index].glyphs.len()).map(|_| self.alloc()).collect();
            let font = &mut self.hidden.fonts[index];
            font.refs = Some(refs);
            font.procs = procs;
        }

        self.pdf.catalog(catalog).pages(page_tree);
        self.pdf.document_info(info).title(TextStr(
            self.options
                .title
                .as_deref()
                .or(self.scene.title.as_deref())
                .unwrap_or("Velm board"),
        ));
        self.pdf
            .pages(page_tree)
            .kids(pages.iter().map(|(id, _, _)| *id))
            .count(pages.len() as i32);

        for (page_id, content_id, frame) in &pages {
            let map = PageMap::new(frame.rect, self.options.page);
            let content = self.page_content(frame, &map);
            self.pdf.stream(*content_id, &content);

            let mut page = self.pdf.page(*page_id);
            page.parent(page_tree).media_box(map.media_box()).contents(*content_id);
            {
                let mut resources = page.resources();
                {
                    let mut fonts = resources.fonts();
                    fonts.pair(Name(&self.fallback), self.fallback_ref);
                    for font in self.fonts.values() {
                        if let Some(embedded) = &font.embedded {
                            fonts.pair(Name(&font.name), embedded.type0);
                        }
                    }
                    for font in &self.hidden.fonts {
                        if let Some((id, _, _)) = font.refs {
                            fonts.pair(Name(&font.name), id);
                        }
                    }
                    fonts.finish();
                }
                if !self.images.is_empty() {
                    let mut xobjects = resources.x_objects();
                    for (name, id) in self.images.values() {
                        xobjects.pair(Name(name), *id);
                    }
                    xobjects.finish();
                }
                if !self.alphas.is_empty() {
                    let mut states = resources.ext_g_states();
                    for (_, name, id) in &self.alphas {
                        states.pair(Name(name), *id);
                    }
                    states.finish();
                }
                resources.finish();
            }
            page.finish();
        }

        self.write_fallback_font();
        self.write_embedded_fonts();
        self.write_images();
        self.write_alphas();
        self.write_hidden_fonts();
        Ok(self.pdf.finish())
    }

    // -- resources ----------------------------------------------------------

    fn write_fallback_font(&mut self) {
        self.pdf
            .type1_font(self.fallback_ref)
            .base_font(Name(b"Helvetica"))
            .encoding_predefined(Name(b"WinAnsiEncoding"));
    }

    fn write_embedded_fonts(&mut self) {
        // Collected first because writing borrows `self.pdf` mutably.
        let fonts: Vec<(FaceKey, &EmbeddedFont)> = self
            .fonts
            .iter()
            .filter_map(|(k, v)| v.embedded.as_ref().map(|e| (k.clone(), e)))
            .collect();
        let plan: Vec<_> = fonts
            .into_iter()
            .map(|(key, e)| {
                (
                    key,
                    e.type0,
                    e.cid,
                    e.descriptor_ref,
                    e.file,
                    e.to_unicode,
                    e.descriptor.clone(),
                    e.bytes.clone(),
                    e.used.clone(),
                )
            })
            .collect();

        for (key, type0, cid, descriptor_ref, file, to_unicode, descriptor, bytes, used) in plan {
            let base = descriptor.postscript_name.clone().into_bytes();
            self.pdf
                .type0_font(type0)
                .base_font(Name(&base))
                // Identity-H addresses glyphs directly: no encoding table, no
                // reordering, and exactly what a shaped run already is.
                .encoding_predefined(Name(b"Identity-H"))
                .descendant_font(cid)
                .to_unicode(to_unicode);

            {
                let mut cid_font = self.pdf.cid_font(cid);
                cid_font
                    .subtype(CidFontType::Type2)
                    .base_font(Name(&base))
                    .system_info(SystemInfo {
                        registry: Str(b"Adobe"),
                        ordering: Str(b"Identity"),
                        supplement: 0,
                    })
                    .font_descriptor(descriptor_ref)
                    .default_width(0.0)
                    .cid_to_gid_map_predefined(Name(b"Identity"));
                {
                    let mut widths = cid_font.widths();
                    for (glyph, (advance, _)) in &used {
                        widths.consecutive(*glyph, [(advance * 1000.0) as f32]);
                    }
                    widths.finish();
                }
                cid_font.finish();
            }

            let mut flags = FontFlags::empty();
            // Symbolic vs non-symbolic is not cosmetic: a font marked non-symbolic
            // with no `/Encoding` makes some viewers substitute their own.
            flags.insert(FontFlags::SYMBOLIC);
            if descriptor.is_italic {
                flags.insert(FontFlags::ITALIC);
            }
            let em = |v: f64| (v * 1000.0) as f32;
            self.pdf
                .font_descriptor(descriptor_ref)
                .name(Name(&base))
                .flags(flags)
                .bbox(PdfRect::new(
                    em(descriptor.bbox[0]),
                    em(descriptor.bbox[1]),
                    em(descriptor.bbox[2]),
                    em(descriptor.bbox[3]),
                ))
                .italic_angle(descriptor.italic_angle as f32)
                .ascent(em(descriptor.ascent))
                .descent(em(descriptor.descent))
                .cap_height(em(descriptor.cap_height))
                // No stem-width table is exposed by `ttf-parser`, and the value is
                // only a hinting hint. 80 is the conventional stand-in for a
                // regular weight, 160 for bold.
                .stem_v(if key.weight >= 600 { 160.0 } else { 80.0 })
                .font_file2(file);

            self.pdf.stream(file, &bytes).pair(Name(b"Length1"), bytes.len() as i32);
            let cmap = to_unicode_cmap(&used);
            self.pdf.stream(to_unicode, &cmap);
        }
    }

    fn write_images(&mut self) {
        let plan: Vec<(String, Ref)> =
            self.images.iter().map(|(k, (_, id))| (k.clone(), *id)).collect();
        for (key, id) in plan {
            let Some(data) = self.scene.image(&crate::item::ImageRef(key.clone())).cloned() else {
                continue;
            };
            match encode_image(&data) {
                Some(EncodedImage::Jpeg { bytes, width, height }) => {
                    // JPEG goes in untouched: PDF decodes DCT natively, so there is
                    // no decode, no recompression and no generation loss.
                    self.pdf
                        .image_xobject(id, &bytes)
                        .width(width as i32)
                        .height(height as i32)
                        .color_space_name(Name(b"DeviceRGB"))
                        .bits_per_component(8)
                        .filter(Filter::DctDecode);
                }
                Some(EncodedImage::Raw { rgb, alpha, width, height }) => {
                    let mask = alpha.as_ref().map(|_| {
                        let mask_id = Ref::new(self.next);
                        self.next += 1;
                        mask_id
                    });
                    let compressed = deflate(&rgb);
                    {
                        let mut image = self.pdf.image_xobject(id, &compressed);
                        image
                            .width(width as i32)
                            .height(height as i32)
                            .color_space_name(Name(b"DeviceRGB"))
                            .bits_per_component(8)
                            .filter(Filter::FlateDecode);
                        if let Some(mask_id) = mask {
                            image.s_mask(mask_id);
                        }
                        image.finish();
                    }
                    if let (Some(mask_id), Some(alpha)) = (mask, alpha) {
                        let compressed = deflate(&alpha);
                        self.pdf
                            .image_xobject(mask_id, &compressed)
                            .width(width as i32)
                            .height(height as i32)
                            .color_space_name(Name(b"DeviceGray"))
                            .bits_per_component(8)
                            .filter(Filter::FlateDecode);
                    }
                }
                None => {}
            }
        }
    }

    fn write_alphas(&mut self) {
        let plan: Vec<(u16, Ref)> = self.alphas.iter().map(|(a, _, id)| (*a, *id)).collect();
        for (alpha, id) in plan {
            let value = f32::from(alpha) / 1000.0;
            self.pdf.ext_graphics(id).non_stroking_alpha(value).stroking_alpha(value);
        }
    }

    /// The invisible fonts (module docs, *Words drawn as pictures*): Type 3, a glyph
    /// procedure per code that paints nothing, each code's `/Widths` entry the width
    /// its character has in the picture, and a `/ToUnicode` entry for every code.
    fn write_hidden_fonts(&mut self) {
        let fonts = std::mem::take(&mut self.hidden.fonts);
        for (index, font) in fonts.iter().enumerate() {
            let (Some((id, descriptor, to_unicode)), Some(last)) =
                (font.refs, font.glyphs.last().map(|(code, _, _)| *code))
            else {
                continue;
            };
            let names: Vec<Vec<u8>> =
                font.glyphs.iter().map(|(code, ch, _)| hidden_glyph_name(*ch, *code)).collect();
            let mut widths = vec![0.0_f32; usize::from(last)];
            for (code, _, width) in &font.glyphs {
                widths[usize::from(*code) - 1] = *width as f32;
            }
            let widest = font.glyphs.iter().map(|(_, _, width)| *width).max().unwrap_or(0).max(1);
            let bbox = PdfRect::new(0.0, HIDDEN_DESCENT, widest as f32, HIDDEN_ASCENT);
            let font_name = format!("VelmWords{index}").into_bytes();
            {
                let mut type3 = self.pdf.type3_font(id);
                type3
                    .name(Name(&font_name))
                    .bbox(bbox)
                    .matrix([0.001, 0.0, 0.0, 0.001, 0.0, 0.0])
                    .first_char(1)
                    .last_char(last)
                    .widths(widths)
                    .font_descriptor(descriptor)
                    .to_unicode(to_unicode);
                {
                    let mut procs = type3.char_procs();
                    for (name, proc_id) in names.iter().zip(&font.procs) {
                        procs.pair(Name(name), *proc_id);
                    }
                }
                {
                    let mut encoding = type3.encoding_custom();
                    let mut differences = encoding.differences();
                    // One run per stretch of consecutive codes: 1 to 31, then 33 on.
                    let mut start = 0;
                    while start < font.glyphs.len() {
                        let mut end = start + 1;
                        while end < font.glyphs.len() && font.glyphs[end].0 == font.glyphs[end - 1].0 + 1 {
                            end += 1;
                        }
                        differences
                            .consecutive(font.glyphs[start].0, names[start..end].iter().map(|name| Name(name)));
                        start = end;
                    }
                }
                // No glyph names a resource; an empty dictionary says so.
                type3.resources().finish();
            }
            self.pdf
                .font_descriptor(descriptor)
                .name(Name(&font_name))
                .flags(FontFlags::SYMBOLIC)
                .bbox(bbox)
                .italic_angle(0.0)
                .ascent(HIDDEN_ASCENT)
                .descent(HIDDEN_DESCENT)
                .cap_height(HIDDEN_CAP_HEIGHT);
            self.pdf.stream(to_unicode, &hidden_to_unicode(&font.glyphs));
            for ((_, _, width), proc_id) in font.glyphs.iter().zip(&font.procs) {
                // `d1`, with the box the character covers, and nothing drawn in it: PDFium
                // measures a text object by its glyphs' boxes, and with none (`d0`) it took a
                // line of one character for nothing and left it out of the page's text, and
                // gave every other character a selection with no height.
                let width = *width as f32;
                let mut glyph = Content::new();
                glyph.start_shape_glyph(width, 0.0, HIDDEN_DESCENT, width, HIDDEN_ASCENT);
                self.pdf.stream(*proc_id, &glyph.finish());
            }
        }
        self.hidden.fonts = fonts;
    }

    // -- content ------------------------------------------------------------

    fn page_content(&self, frame: &Frame, map: &PageMap) -> Vec<u8> {
        let mut content = Content::new();
        if let Some(background) = self.options.background {
            let rgb = rgb(background);
            content
                .set_fill_rgb(rgb[0], rgb[1], rgb[2])
                .rect(0.0, 0.0, map.width as f32, map.height as f32)
                .fill_nonzero();
        }
        // The frame is the page, so its rect is also the page's clip. An item
        // straddling the edge is cut here rather than relying on viewers to honour
        // the media box.
        content
            .save_state()
            .rect(0.0, 0.0, map.width as f32, map.height as f32)
            .clip_nonzero()
            .end_path();

        for placed in self.scene.items.iter().filter(|p| {
            p.item.id == frame.id || p.item.frame == Some(frame.id)
        }) {
            self.draw_item(&mut content, placed, map);
        }

        content.restore_state();
        content.finish().to_vec()
    }

    fn draw_item(&self, content: &mut Content, placed: &Placed, map: &PageMap) {
        let item = &placed.item;
        if item.style.opacity <= 0.0 {
            return;
        }
        content.save_state();
        if let Some(name) = self.alpha_name(item.style.opacity) {
            content.set_parameters(Name(name));
        }

        let transform = item.transform();
        let geometry = item.silhouette().to_path().transformed(&transform);

        match &item.kind {
            Kind::Ink | Kind::Connector { .. } => {
                stroke(content, &geometry, &item.style, map);
                if let Kind::Connector { start, end } = item.kind {
                    self.draw_end_caps(content, &geometry, start, end, &item.style, map);
                }
            }
            _ => paint(content, &geometry, &item.style, map),
        }

        if let Some(reference) = &item.image
            && let Some((name, _)) = self.images.get(&reference.0)
        {
            // A PDF image occupies the unit square with its first row at the top, so
            // the CTM alone places it: no flip, and no per-image transform beyond the
            // item's own box.
            let bounds = item.geometry.bounds();
            let (x, y) = map.point(crate::geom::pt(bounds.x, bounds.bottom()));
            let (w, h) =
                ((bounds.width * map.scale()) as f32, (bounds.height * map.scale()) as f32);
            content
                .save_state()
                .transform([w, 0.0, 0.0, h, x, y])
                .x_object(Name(name))
                .restore_state();
        }

        if let Some(block) = &item.text {
            self.draw_text(content, placed, block, transform, map);
        }
        content.restore_state();
    }

    fn draw_end_caps(
        &self,
        content: &mut Content,
        path: &Path,
        start: crate::item::EndCap,
        end: crate::item::EndCap,
        style: &Style,
        map: &PageMap,
    ) {
        use crate::item::EndCap;
        let Some((head, tail)) = path.terminals() else { return };
        let Some(line) = style.effective_stroke() else { return };
        let size = line.width * 5.0;
        let filled = Style::filled(line.color);
        for (terminal, cap) in [(head, start), (tail, end)] {
            if cap == EndCap::None {
                continue;
            }
            let shape = cap.path(terminal, size);
            paint(content, &shape, &filled, map);
        }
    }

    fn draw_text(
        &self,
        content: &mut Content,
        placed: &Placed,
        block: &TextBlock,
        transform: Affine,
        map: &PageMap,
    ) {
        if block.lines.iter().all(|line| line.pictured.is_none() && line.is_blank()) {
            return;
        }
        let box_ = placed.item.text_box();

        for line in &block.lines {
            if let Some(pictured) = &line.pictured {
                let origin = block.line_origin(box_, line, pictured.advance);
                self.draw_hidden(content, pictured, origin, transform, map);
                continue;
            }
            if line.is_blank() {
                continue;
            }
            let widths: Vec<f64> = line
                .spans
                .iter()
                .map(|s| crate::font::measure(self.scene.font(&s.font), &s.text, &s.font))
                .collect();
            let total: f64 = widths.iter().sum();
            let start = block.line_origin(box_, line, total);
            let (mut x, baseline) = (start.x, start.y);

            for (span, width) in line.spans.iter().zip(&widths) {
                if !span.text.trim().is_empty() {
                    let (name, embedded) = self.font_for(&span.font);
                    let rgb = rgb(span.color);
                    content.begin_text();
                    // The size in board units: the text matrix below carries the page's
                    // scale, so scaling here as well set every word at its size times the
                    // scale squared — half size on a frame twice A4's long side.
                    content.set_font(Name(name), span.font.size as f32);
                    content.set_fill_rgb(rgb[0], rgb[1], rgb[2]);
                    content.set_text_matrix(
                        map.text_matrix(transform, crate::geom::pt(x, baseline)),
                    );
                    content.show(Str(&self.encode_show(span, embedded)));
                    content.end_text();
                }
                x += width;
            }
        }
    }

    /// A pictured line's words, invisible, over its picture: one run from `origin`
    /// in the line's text matrix, in the invisible fonts (module docs, *Words drawn
    /// as pictures*).
    fn draw_hidden(
        &self,
        content: &mut Content,
        line: &PicturedLine,
        origin: Point,
        transform: Affine,
        map: &PageMap,
    ) {
        let glyphs = hidden_glyphs(line, self.hidden.marks);
        if glyphs.is_empty() {
            return;
        }
        // A marked-content sequence of its own: pdf.js ends a text item at one and puts
        // each item into reading order by itself, so no other line's words are reordered
        // with these. Readers that read by position ignore it.
        content.begin_marked_content(Name(b"Span"));
        // Inside `q`/`Q`: the rendering mode is graphics state, and the item's next
        // line may be set text.
        content.save_state();
        content.begin_text();
        content.set_text_rendering_mode(TextRenderingMode::Invisible);
        // The text matrix carries the page's scale, so the em is the line's size in
        // board units.
        content.set_text_matrix(map.text_matrix(transform, origin));
        // Where the next glyph would start, in thousandths of an em.
        let mut pen = 0_i64;
        let mut font = None;
        let mut run: Vec<Piece> = Vec::new();
        for glyph in &glyphs {
            let Some(&(index, code)) = self.hidden.codes.get(&(glyph.ch, glyph.width)) else {
                continue;
            };
            if font != Some(index) {
                show(content, &mut run);
                content.set_font(Name(&self.hidden.fonts[index].name), line.size as f32);
                font = Some(index);
            }
            // The rounding of the widths so far, taken back before it reaches half a
            // thousandth.
            let gap = (glyph.at - pen as f64).round() as i64;
            if gap != 0 {
                run.push(Piece::Move(gap));
                pen += gap;
            }
            match run.last_mut() {
                Some(Piece::Codes(codes)) => codes.push(code),
                _ => run.push(Piece::Codes(vec![code])),
            }
            pen += i64::from(glyph.width);
        }
        show(content, &mut run);
        content.end_text();
        content.restore_state();
        content.end_marked_content();
    }

    /// The bytes of one run: two-byte glyph ids for an embedded font, WinAnsi bytes
    /// for the Helvetica fallback.
    fn encode_show(&self, span: &crate::text::Span, embedded: bool) -> Vec<u8> {
        if embedded
            && let Some(bytes) = self.scene.font(&span.font)
            && let Some(face) = Face::parse(bytes)
        {
            return face.glyphs(&span.text).iter().flat_map(|g| g.id.to_be_bytes()).collect();
        }
        // WinAnsi is Latin-1 for the range that matters here; anything outside it
        // becomes `?` rather than a byte that would decode as some other letter.
        span.text
            .chars()
            .map(|c| if (c as u32) < 256 { c as u8 } else { b'?' })
            .collect()
    }
}

// ---------------------------------------------------------------------------
// Content-stream helpers
// ---------------------------------------------------------------------------

/// A piece of an invisible run: codes shown, or the pen moved right by thousandths
/// of an em.
enum Piece {
    Codes(Vec<u8>),
    Move(i64),
}

/// Shows `run` as one `TJ`, and empties it.
fn show(content: &mut Content, run: &mut Vec<Piece>) {
    if run.is_empty() {
        return;
    }
    let mut operation = content.show_positioned();
    let mut items = operation.items();
    for piece in run.drain(..) {
        match piece {
            Piece::Codes(codes) => {
                items.show(Str(&codes));
            }
            // A `TJ` number moves the pen left by that many thousandths.
            Piece::Move(by) => {
                items.adjust(-(by as f32));
            }
        }
    }
}

fn paint(content: &mut Content, path: &Path, style: &Style, map: &PageMap) {
    let fill = style.effective_fill();
    let line = style.effective_stroke();
    if fill.is_none() && line.is_none() {
        return;
    }
    if let Some(color) = fill {
        let rgb = rgb(color);
        content.set_fill_rgb(rgb[0], rgb[1], rgb[2]);
    }
    if let Some(stroke) = line {
        apply_stroke_state(content, stroke, map);
    }
    if !emit_path(content, path, map) {
        return;
    }
    match (fill.is_some(), line.is_some()) {
        (true, true) => content.fill_nonzero_and_stroke(),
        (true, false) => content.fill_nonzero(),
        (false, true) => content.stroke(),
        (false, false) => content.end_path(),
    };
}

fn stroke(content: &mut Content, path: &Path, style: &Style, map: &PageMap) {
    let Some(line) = style.effective_stroke() else { return };
    apply_stroke_state(content, line, map);
    if emit_path(content, path, map) {
        content.stroke();
    }
}

fn apply_stroke_state(content: &mut Content, stroke: &crate::style::Stroke, map: &PageMap) {
    let rgb = rgb(stroke.color);
    content.set_stroke_rgb(rgb[0], rgb[1], rgb[2]);
    content.set_line_width((stroke.width * map.scale()) as f32);
    content.set_line_cap(match stroke.cap.pdf() {
        1 => LineCapStyle::RoundCap,
        2 => LineCapStyle::ProjectingSquareCap,
        _ => LineCapStyle::ButtCap,
    });
    content.set_line_join(match stroke.join.pdf() {
        1 => LineJoinStyle::RoundJoin,
        2 => LineJoinStyle::BevelJoin,
        _ => LineJoinStyle::MiterJoin,
    });
    match stroke.dash.pattern(stroke.width) {
        Some(pattern) => {
            let scaled: Vec<f32> = pattern.iter().map(|v| (v * map.scale()) as f32).collect();
            content.set_dash_pattern(scaled, 0.0);
        }
        None => {
            content.set_dash_pattern([], 0.0);
        }
    };
}

/// Writes the path operators. Returns false when there was nothing to write, so the
/// caller does not emit a paint operator with no current path.
fn emit_path(content: &mut Content, path: &Path, map: &PageMap) -> bool {
    let mut wrote = false;
    for sub in &path.subpaths {
        if sub.segments.is_empty() {
            continue;
        }
        let (x, y) = map.point(sub.start);
        content.move_to(x, y);
        let mut cursor = sub.start;
        for segment in &sub.segments {
            match *segment {
                crate::geom::Segment::Line { to } => {
                    let (x, y) = map.point(to);
                    content.line_to(x, y);
                }
                other => {
                    // PDF has no quadratic operator, so quadratics are raised to
                    // cubics exactly rather than flattened.
                    let (c1, c2, to) = other.to_cubic(cursor);
                    let (x1, y1) = map.point(c1);
                    let (x2, y2) = map.point(c2);
                    let (x3, y3) = map.point(to);
                    content.cubic_to(x1, y1, x2, y2, x3, y3);
                }
            }
            cursor = segment.end();
        }
        if sub.closed {
            content.close_path();
        }
        wrote = true;
    }
    wrote
}

fn rgb(color: Color) -> [f32; 3] {
    [
        f32::from(color.r) / 255.0,
        f32::from(color.g) / 255.0,
        f32::from(color.b) / 255.0,
    ]
}

/// Opacity in thousandths, so near-identical values share one `/ExtGState`.
fn quantised_alpha(opacity: f32) -> u16 {
    (opacity.clamp(0.0, 1.0) * 1000.0).round() as u16
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

enum EncodedImage {
    Jpeg { bytes: Vec<u8>, width: u32, height: u32 },
    Raw { rgb: Vec<u8>, alpha: Option<Vec<u8>>, width: u32, height: u32 },
}

fn encode_image(data: &ImageData) -> Option<EncodedImage> {
    match data {
        ImageData::Encoded { media_type, bytes } if media_type == "image/jpeg" => {
            let (width, height) = jpeg_size(bytes)?;
            Some(EncodedImage::Jpeg { bytes: bytes.clone(), width, height })
        }
        ImageData::Encoded { bytes, .. } => {
            let pixmap = tiny_skia::Pixmap::decode_png(bytes).ok()?;
            let (width, height) = (pixmap.width(), pixmap.height());
            let straight: Vec<u8> = pixmap
                .pixels()
                .iter()
                .flat_map(|p| {
                    let c = p.demultiply();
                    [c.red(), c.green(), c.blue(), c.alpha()]
                })
                .collect();
            Some(split_rgba(&straight, width, height))
        }
        ImageData::Rgba8 { width, height, pixels } => {
            Some(split_rgba(pixels, *width, *height))
        }
    }
}

/// Splits straight RGBA into a colour stream and, if any pixel is translucent, an
/// alpha stream for `/SMask`. PDF has no RGBA image; transparency is a separate
/// grayscale image.
fn split_rgba(pixels: &[u8], width: u32, height: u32) -> EncodedImage {
    let mut rgb = Vec::with_capacity(pixels.len() / 4 * 3);
    let mut alpha = Vec::with_capacity(pixels.len() / 4);
    let mut translucent = false;
    for chunk in pixels.chunks_exact(4) {
        rgb.extend_from_slice(&chunk[..3]);
        alpha.push(chunk[3]);
        translucent |= chunk[3] != 255;
    }
    EncodedImage::Raw { rgb, alpha: translucent.then_some(alpha), width, height }
}

/// Pixel dimensions from a JPEG's start-of-frame marker.
///
/// Needed because a PDF image XObject must declare `/Width` and `/Height` even when
/// the bytes go in untouched — the only field the container cannot infer.
fn jpeg_size(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2; // skip SOI
    while i + 9 < bytes.len() {
        if bytes[i] != 0xFF {
            i += 1;
            continue;
        }
        let marker = bytes[i + 1];
        // SOF0..SOF15, excluding the four that are not frame headers.
        if (0xC0..=0xCF).contains(&marker)
            && !matches!(marker, 0xC4 | 0xC8 | 0xCC)
        {
            let height = u32::from(u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]));
            let width = u32::from(u16::from_be_bytes([bytes[i + 7], bytes[i + 8]]));
            return (width > 0 && height > 0).then_some((width, height));
        }
        let length = u16::from_be_bytes([bytes[i + 2], bytes[i + 3]]) as usize;
        if length < 2 {
            return None;
        }
        i += 2 + length;
    }
    None
}

fn deflate(bytes: &[u8]) -> Vec<u8> {
    miniz_oxide::deflate::compress_to_vec_zlib(bytes, 6)
}

// ---------------------------------------------------------------------------
// ToUnicode
// ---------------------------------------------------------------------------

/// A `/ToUnicode` CMap: glyph id back to the characters it came from.
///
/// Without it a PDF's text is a picture — not selectable, not searchable, not
/// copyable — which for a board of written notes would lose most of the point of
/// exporting it as PDF rather than PNG.
fn to_unicode_cmap(used: &BTreeMap<u16, (f64, char)>) -> Vec<u8> {
    let mut out = String::from(
        "/CIDInit /ProcSet findresource begin\n\
         12 dict begin\nbegincmap\n\
         /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
         /CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n\
         1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n",
    );
    // `bfchar` sections are capped at 100 entries by the specification, so the
    // list is chunked rather than written as one run.
    let list: Vec<(u16, char)> = used.iter().map(|(g, (_, ch))| (*g, *ch)).collect();
    for chunk in list.chunks(100) {
        out.push_str(&format!("{} beginbfchar\n", chunk.len()));
        for (glyph, ch) in chunk {
            let mut utf16 = [0u16; 2];
            let encoded = ch.encode_utf16(&mut utf16);
            let hex: String = encoded.iter().map(|u| format!("{u:04X}")).collect();
            out.push_str(&format!("<{glyph:04X}> <{hex}>\n"));
        }
        out.push_str("endbfchar\n");
    }
    out.push_str("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n");
    out.into_bytes()
}

/// An invisible glyph's name: the Adobe Glyph List's name for its character
/// (`uni0627`, `u1F34E`), then the code — the list's readers drop a suffix after a
/// period, so a reader that goes by names rather than `/ToUnicode` still finds the
/// character, and two widths of one character are still two glyphs.
fn hidden_glyph_name(ch: char, code: u8) -> Vec<u8> {
    let value = u32::from(ch);
    let name = if value <= 0xFFFF { format!("uni{value:04X}.{code}") } else { format!("u{value:X}.{code}") };
    name.into_bytes()
}

/// An invisible font's `/ToUnicode`: one byte a code, each the one character its
/// glyph stands for.
fn hidden_to_unicode(glyphs: &[(u8, char, i32)]) -> Vec<u8> {
    let mut out = String::from(
        "/CIDInit /ProcSet findresource begin\n\
         12 dict begin\nbegincmap\n\
         /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
         /CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n\
         1 begincodespacerange\n<00> <FF>\nendcodespacerange\n",
    );
    for chunk in glyphs.chunks(100) {
        out.push_str(&format!("{} beginbfchar\n", chunk.len()));
        for (code, ch, _) in chunk {
            let mut utf16 = [0u16; 2];
            let hex: String = ch.encode_utf16(&mut utf16).iter().map(|unit| format!("{unit:04X}")).collect();
            out.push_str(&format!("<{code:02X}> <{hex}>\n"));
        }
        out.push_str("endbfchar\n");
    }
    out.push_str("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n");
    out.into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::geom::{SubPath, pt};
    use crate::item::{Geometry, Item, ItemId};
    use crate::source::{Scope, Snapshot};
    use crate::style::Stroke;
    use crate::text::TextBlock;

    fn frame(id: u64, order: u32, rect: Rect, name: &str) -> Item {
        Item::new(id, Kind::frame(order), Geometry::rect(rect)).with_name(name)
    }

    fn board() -> Scene {
        let items = vec![
            frame(1, 1, Rect::new(0.0, 0.0, 400.0, 200.0), "second"),
            frame(2, 0, Rect::new(500.0, 0.0, 200.0, 400.0), "first"),
            Item::new(3, Kind::Sticky, Geometry::rect(Rect::new(10.0, 10.0, 50.0, 50.0)))
                .in_frame(ItemId(1))
                .with_style(Style::filled(Color::from_hex("#fff79e").unwrap())),
        ];
        Scene::collect(&Snapshot::new(items), &Scope::Board).expect("content")
    }

    fn pdf_of(scene: &Scene) -> Vec<u8> {
        write(scene, &PdfOptions::new()).expect("a PDF")
    }

    fn text_of(pdf: &[u8]) -> String {
        String::from_utf8_lossy(pdf).into_owned()
    }

    #[test]
    fn a_board_with_no_frames_has_no_pages() {
        let items = vec![Item::new(
            1,
            Kind::Sticky,
            Geometry::rect(Rect::new(0.0, 0.0, 10.0, 10.0)),
        )];
        let scene = Scene::collect(&Snapshot::new(items), &Scope::Board).unwrap();
        assert!(matches!(write(&scene, &PdfOptions::new()), Err(ExportError::NoFrames)));
    }

    #[test]
    fn the_file_is_a_pdf_with_a_trailer() {
        let pdf = pdf_of(&board());
        assert_eq!(&pdf[..5], b"%PDF-");
        let tail = text_of(&pdf);
        assert!(tail.contains("trailer"), "no trailer");
        assert!(tail.trim_end().ends_with("%%EOF"), "no EOF marker");
    }

    #[test]
    fn there_is_one_page_per_frame_in_presentation_order() {
        let pdf = text_of(&pdf_of(&board()));
        assert!(pdf.contains("/Count 2"), "{pdf}");
        // The first page is the portrait frame (order 0, 200×400), the second the
        // landscape one — so the media boxes appear in that order.
        let first = pdf.find("/MediaBox [0 0 421 842]");
        let second = pdf.find("/MediaBox [0 0 842 421]");
        assert!(first.is_some() && second.is_some(), "{pdf}");
        assert!(first < second, "presentation order decides page order: {pdf}");
    }

    #[test]
    fn fit_longest_side_preserves_the_frames_aspect() {
        let scene = board();
        let map = PageMap::new(scene.frames[1].rect, PageSize::FitLongestSide(842.0));
        assert!((map.width - 842.0).abs() < 1e-6);
        assert!((map.height - 421.0).abs() < 1e-6, "{}", map.height);
    }

    #[test]
    fn a_fixed_scale_gives_a_known_physical_size() {
        let map = PageMap::new(
            Rect::new(0.0, 0.0, 100.0, 50.0),
            PageSize::Fixed { points_per_unit: 0.75 },
        );
        assert!((map.width - 75.0).abs() < 1e-9);
        assert!((map.height - 37.5).abs() < 1e-9);
    }

    /// The whole reason coordinates are converted rather than mirrored.
    #[test]
    fn the_y_axis_is_flipped_so_the_frames_top_is_the_pages_top() {
        let map = PageMap::new(Rect::new(0.0, 0.0, 100.0, 100.0), PageSize::Fixed { points_per_unit: 1.0 });
        assert_eq!(map.point(pt(0.0, 0.0)), (0.0, 100.0), "board top-left is page top-left");
        assert_eq!(map.point(pt(0.0, 100.0)), (0.0, 0.0), "board bottom-left is the origin");
        assert_eq!(map.point(pt(100.0, 100.0)), (100.0, 0.0));
    }

    #[test]
    fn text_is_upright_under_the_flip() {
        let map = PageMap::new(Rect::new(0.0, 0.0, 100.0, 100.0), PageSize::Fixed { points_per_unit: 1.0 });
        let m = map.text_matrix(Affine::IDENTITY, pt(10.0, 40.0));
        // A positive, unmirrored y scale is what keeps glyphs the right way up.
        assert_eq!([m[0], m[1], m[2], m[3]], [1.0, 0.0, 0.0, 1.0]);
        assert_eq!([m[4], m[5]], [10.0, 60.0]);
    }

    #[test]
    fn a_rotated_item_gets_a_rotated_text_matrix() {
        let map = PageMap::new(Rect::new(0.0, 0.0, 100.0, 100.0), PageSize::Fixed { points_per_unit: 1.0 });
        let rotation = Affine::rotation_about(90.0, pt(50.0, 50.0));
        let m = map.text_matrix(rotation, pt(50.0, 50.0));
        assert!((m[0]).abs() < 1e-6 && (m[1] + 1.0).abs() < 1e-6, "{m:?}");
    }

    #[test]
    fn only_a_frames_own_items_reach_its_page() {
        let scene = board();
        let map = PageMap::new(scene.frames[0].rect, PageSize::default());
        let content = Builder::new(&scene, &PdfOptions::new())
            .unwrap()
            .page_content(&scene.frames[0], &map);
        // Frame 2 has no children, so its page paints only the frame itself.
        let ops = String::from_utf8_lossy(&content);
        assert!(!ops.contains("1 0.968627 0.619608 rg"), "the sticky belongs to the other page");
    }

    #[test]
    fn a_sticky_is_filled_with_its_own_colour() {
        let scene = board();
        let map = PageMap::new(scene.frames[1].rect, PageSize::default());
        let content = Builder::new(&scene, &PdfOptions::new())
            .unwrap()
            .page_content(&scene.frames[1], &map);
        let ops = String::from_utf8_lossy(&content);
        assert!(ops.contains(" rg"), "a fill colour was set: {ops}");
        assert!(ops.contains("f\n") || ops.contains(" f"), "something was filled: {ops}");
    }

    #[test]
    fn dashes_and_caps_reach_the_content_stream() {
        let path = Path::new(vec![
            SubPath::polyline(&[pt(10.0, 10.0), pt(90.0, 90.0)], false).unwrap(),
        ]);
        let items = vec![
            frame(1, 0, Rect::new(0.0, 0.0, 100.0, 100.0), "f"),
            Item::new(2, Kind::Ink, Geometry::Path(path))
                .in_frame(ItemId(1))
                .with_style(Style::NONE.with_stroke(
                    Stroke::ink(Color::BLACK, 2.0).with_dash(crate::style::Dash::Dashed),
                )),
        ];
        let scene = Scene::collect(&Snapshot::new(items), &Scope::Board).unwrap();
        let map = PageMap::new(scene.frames[0].rect, PageSize::default());
        let ops = String::from_utf8_lossy(
            &Builder::new(&scene, &PdfOptions::new()).unwrap().page_content(&scene.frames[0], &map),
        )
        .into_owned();
        assert!(ops.contains(" d\n") || ops.contains("] 0 d"), "a dash array: {ops}");
        assert!(ops.contains("1 J"), "round caps: {ops}");
        assert!(ops.contains("S"), "a stroke: {ops}");
    }

    #[test]
    fn without_font_bytes_the_text_falls_back_to_helvetica() {
        let items = vec![
            frame(1, 0, Rect::new(0.0, 0.0, 200.0, 100.0), "f"),
            Item::new(2, Kind::Text, Geometry::rect(Rect::new(0.0, 0.0, 200.0, 100.0)))
                .in_frame(ItemId(1))
                .with_text(TextBlock::plain("Hello", FontSpec::new("Inter", 14.0), Color::BLACK)),
        ];
        let scene = Scene::collect(&Snapshot::new(items), &Scope::Board).unwrap();
        let pdf = text_of(&pdf_of(&scene));
        assert!(pdf.contains("/BaseFont /Helvetica"), "{pdf}");
        assert!(pdf.contains("(Hello)"), "the fallback writes literal text: {pdf}");
    }

    #[test]
    fn the_document_title_comes_from_the_board() {
        let scene = board();
        let pdf = text_of(&write(&scene, &PdfOptions::new()).unwrap());
        assert!(pdf.contains("/Title"), "{pdf}");
    }

    #[test]
    fn item_opacity_becomes_an_ext_graphics_state() {
        let items = vec![
            frame(1, 0, Rect::new(0.0, 0.0, 100.0, 100.0), "f"),
            Item::new(2, Kind::Sticky, Geometry::rect(Rect::new(10.0, 10.0, 20.0, 20.0)))
                .in_frame(ItemId(1))
                .with_style(Style::filled(Color::BLACK).with_opacity(0.5)),
        ];
        let scene = Scene::collect(&Snapshot::new(items), &Scope::Board).unwrap();
        let pdf = text_of(&pdf_of(&scene));
        assert!(pdf.contains("/CA 0.5") && pdf.contains("/ca 0.5"), "{pdf}");
    }

    #[test]
    fn a_jpeg_is_embedded_untouched_behind_a_dct_filter() {
        // A minimal JPEG header: SOI, then a SOF0 declaring 4×3.
        let jpeg = vec![
            0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x00, 0x03, 0x00, 0x04, 0x03, 0x01, 0x11,
            0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
        ];
        assert_eq!(jpeg_size(&jpeg), Some((4, 3)));

        let items = vec![
            frame(1, 0, Rect::new(0.0, 0.0, 100.0, 100.0), "f"),
            Item::new(2, Kind::Image, Geometry::rect(Rect::new(10.0, 10.0, 40.0, 30.0)))
                .in_frame(ItemId(1))
                .with_image(crate::item::ImageRef::new("k")),
        ];
        let source = Snapshot::new(items).with_image("k", ImageData::encoded("image/jpeg", jpeg));
        let scene = Scene::collect(&source, &Scope::Board).unwrap();
        let pdf = text_of(&pdf_of(&scene));
        assert!(pdf.contains("/DCTDecode"), "{pdf}");
        assert!(pdf.contains("/Width 4") && pdf.contains("/Height 3"), "{pdf}");
    }

    #[test]
    fn a_translucent_raw_image_gets_a_soft_mask() {
        let items = vec![
            frame(1, 0, Rect::new(0.0, 0.0, 100.0, 100.0), "f"),
            Item::new(2, Kind::Image, Geometry::rect(Rect::new(10.0, 10.0, 40.0, 30.0)))
                .in_frame(ItemId(1))
                .with_image(crate::item::ImageRef::new("k")),
        ];
        let source = Snapshot::new(items).with_image(
            "k",
            ImageData::Rgba8 { width: 2, height: 1, pixels: vec![255, 0, 0, 255, 0, 255, 0, 128] },
        );
        let scene = Scene::collect(&source, &Scope::Board).unwrap();
        let pdf = text_of(&pdf_of(&scene));
        assert!(pdf.contains("/SMask"), "{pdf}");
        assert!(pdf.contains("/DeviceGray"), "{pdf}");
    }

    #[test]
    fn an_opaque_image_gets_no_soft_mask() {
        let items = vec![
            frame(1, 0, Rect::new(0.0, 0.0, 100.0, 100.0), "f"),
            Item::new(2, Kind::Image, Geometry::rect(Rect::new(10.0, 10.0, 40.0, 30.0)))
                .in_frame(ItemId(1))
                .with_image(crate::item::ImageRef::new("k")),
        ];
        let source = Snapshot::new(items).with_image(
            "k",
            ImageData::Rgba8 { width: 1, height: 1, pixels: vec![9, 9, 9, 255] },
        );
        let scene = Scene::collect(&source, &Scope::Board).unwrap();
        assert!(!text_of(&pdf_of(&scene)).contains("/SMask"));
    }

    #[test]
    fn to_unicode_maps_every_glyph_back_to_its_character() {
        let used = BTreeMap::from([(36u16, (0.5, 'A')), (37, (0.5, 'B'))]);
        let cmap = String::from_utf8(to_unicode_cmap(&used)).unwrap();
        assert!(cmap.contains("2 beginbfchar"), "{cmap}");
        assert!(cmap.contains("<0024> <0041>"), "{cmap}");
        assert!(cmap.contains("<0025> <0042>"), "{cmap}");
    }

    #[test]
    fn to_unicode_splits_at_the_hundred_entry_limit() {
        let used: BTreeMap<u16, (f64, char)> =
            (0..250u16).map(|i| (i, (0.5, char::from(b'a' + (i % 26) as u8)))).collect();
        let cmap = String::from_utf8(to_unicode_cmap(&used)).unwrap();
        assert_eq!(cmap.matches("beginbfchar").count(), 3, "100 + 100 + 50");
        assert!(cmap.contains("50 beginbfchar"), "{cmap}");
    }

    #[test]
    fn a_malformed_jpeg_is_reported_as_unsized_rather_than_panicking() {
        assert_eq!(jpeg_size(&[0xFF, 0xD8]), None);
        assert_eq!(jpeg_size(&[]), None);
        assert_eq!(jpeg_size(&[0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x00]), None);
    }

    #[test]
    fn invisible_codes_are_every_byte_but_nul_and_the_space() {
        let codes: Vec<u8> = (0..HIDDEN_CODES).map(hidden_code).collect();
        // NUL no `/ToUnicode` may name; 32 is the byte `Tw` word spacing applies to.
        assert!(!codes.contains(&0) && !codes.contains(&32));
        assert_eq!(codes.iter().collect::<BTreeSet<_>>().len(), HIDDEN_CODES, "each once");
        assert_eq!((codes[0], codes[30], codes[31], codes[HIDDEN_CODES - 1]), (1, 31, 33, 255));
    }

    fn cluster(text: &str, x: f64, right_to_left: bool) -> crate::text::Cluster {
        crate::text::Cluster { text: text.into(), x, width: 10.0, right_to_left }
    }

    /// A pictured line on a 20-unit em, its clusters ten units wide.
    fn pictured(right_to_left: bool, clusters: Vec<crate::text::Cluster>) -> PicturedLine {
        PicturedLine { advance: 10.0 * clusters.len() as f64, size: 20.0, right_to_left, clusters }
    }

    #[test]
    fn a_clusters_characters_share_its_width_reversed_when_it_reads_right_to_left() {
        let line = pictured(
            true,
            vec![
                // A heart and its variation selector among Arabic words: reversed with them, so
                // reading the run backwards brings the selector after the heart.
                cluster("❤\u{fe0f}", 0.0, true),
                // Arabic-Indic digits are a number, which runs left to right.
                cluster("١٢", 10.0, false),
                // A letter and its accent, left to right: as typed.
                cluster("e\u{301}", 20.0, false),
                // A lam-alef, drawn as one glyph: reversed, so reading it backwards is لا.
                cluster("لا", 30.0, true),
                // A letter and its vowel mark: the mark first on the page.
                cluster("بَ", 40.0, true),
            ],
        );
        let glyphs = hidden_glyphs(&line, false);
        let chars: String = glyphs.iter().map(|glyph| glyph.ch).collect();
        assert_eq!(chars, "\u{fe0f}❤١٢\u{65}\u{301}ال\u{64e}ب");
        // Ten units over two characters on a 20-unit em: 250 thousandths each, edge to edge.
        assert!(glyphs.iter().all(|glyph| glyph.width == 250), "{glyphs:?}");
        let at: Vec<f64> = glyphs.iter().map(|glyph| glyph.at).collect();
        assert_eq!(at, [0.0, 250.0, 500.0, 750.0, 1000.0, 1250.0, 1500.0, 1750.0, 2000.0, 2250.0]);
    }

    /// A pictured line of `clusters` (each its characters and whether it reads right to
    /// left), ten units each from `x` on.
    fn row(right_to_left: bool, x: f64, clusters: &[(&str, bool)]) -> PicturedLine {
        let clusters = clusters
            .iter()
            .enumerate()
            .map(|(index, (text, reversed))| cluster(text, x + 10.0 * index as f64, *reversed))
            .collect();
        pictured(right_to_left, clusters)
    }

    #[test]
    fn a_line_whose_letters_leave_its_direction_open_starts_with_a_mark_for_it() {
        let chars = |line: &PicturedLine, marks: bool| -> String {
            hidden_glyphs(line, marks).iter().map(|glyph| glyph.ch).collect()
        };
        let marked = |text: &str| text.contains(['\u{200e}', '\u{200f}']);
        // No letter: emoji, laid out left to right from a quarter of an em along. The mark is
        // where the first character is, and no wider than nothing.
        let emoji = row(false, 5.0, &[("🍎", false), (" ", false), ("❤\u{fe0f}", false)]);
        assert_eq!(chars(&emoji, true), "\u{200e}🍎 ❤\u{fe0f}");
        let glyphs = hidden_glyphs(&emoji, true);
        assert_eq!((glyphs[0].at, glyphs[0].width), (250.0, 0));
        assert_eq!((glyphs[1].at, glyphs[1].width), (250.0, 500));
        // A number and a symbol, laid out right to left.
        let number = row(true, 0.0, &[("٣", false), (" ", true), ("★", true)]);
        assert_eq!(chars(&number, true), "\u{200f}٣ ★");
        // Letters of both directions: a right-to-left line ending in Latin, as it is drawn
        // (`abc ابحرم`), and a left-to-right line with Arabic in it.
        let latin = [("a", false), ("b", false), ("c", false)];
        let arabic = [(" ", true), ("ا", true), ("ب", true), ("ح", true), ("ر", true), ("م", true)];
        let ending = row(true, 0.0, &[&latin[..], &arabic[..]].concat());
        assert_eq!(chars(&ending, true), "\u{200f}abc ابحرم");
        let greeting = row(false, 0.0, &[("H", false), ("i", false), (" ", false), ("ب", true)]);
        assert_eq!(chars(&greeting, true), "\u{200e}Hi ب");
        // In a document with no right-to-left words, none of them is marked.
        for line in [&emoji, &number, &ending, &greeting] {
            assert!(!marked(&chars(line, false)), "{line:?}");
        }
        // Letters of one direction settle it, numbers and emoji among them or not.
        let year = row(true, 0.0, &[("2", false), ("0", false), (" ", true), ("م", true)]);
        let thai = row(false, 0.0, &[("ดี", false), (" ", false), ("🍎", false)]);
        let hebrew = row(true, 0.0, &[("❤\u{fe0f}", true), (" ", true), ("ש", true)]);
        for line in [&year, &thai, &hebrew] {
            assert!(!marked(&chars(line, true)), "{line:?}");
        }
    }

    #[test]
    fn a_document_marks_its_lines_only_when_it_has_right_to_left_words() {
        let sticky = |id: u64, line: PicturedLine| {
            let words: String = line.clusters.iter().map(|cluster| cluster.text.as_str()).collect();
            let font = FontSpec::new("Inter", 20.0);
            let span = crate::text::Span::new(words, font, Color::BLACK);
            let mut set = crate::text::TextLine::new(20.0, vec![span]);
            set.pictured = Some(line);
            let rect = Rect::new(10.0, 40.0 * id as f64, 200.0, 30.0);
            Item::new(id, Kind::Sticky, Geometry::rect(rect))
                .in_frame(ItemId(1))
                .with_text(TextBlock::new(vec![set]))
        };
        let file = |mut items: Vec<Item>| {
            items.insert(0, frame(1, 0, Rect::new(0.0, 0.0, 400.0, 400.0), "Words"));
            text_of(&pdf_of(&Scene::collect(&Snapshot::new(items), &Scope::Board).unwrap()))
        };
        let emoji = row(false, 0.0, &[("🍎", false), (" ", false), ("❤\u{fe0f}", false)]);
        let arabic = row(true, 0.0, &[("ب", true), ("ا", true)]);
        // The emoji alone: no mark, as in any document with no right-to-left words.
        let alone = file(vec![sticky(2, emoji.clone())]);
        assert!(alone.contains("<D83CDF4E>") && !alone.contains("<200E>"), "{alone}");
        // Beside Arabic: a left-to-right mark for the emoji, and none for the Arabic.
        let beside = file(vec![sticky(2, emoji), sticky(3, arabic)]);
        assert!(beside.contains("<200E>") && !beside.contains("<200F>"), "{beside}");
    }

    #[test]
    fn nothing_invisible_is_set_for_nul_a_bad_size_or_a_bad_place() {
        let line = |size: f64, x: f64, text: &str| PicturedLine {
            size,
            ..pictured(false, vec![cluster(text, x, false)])
        };
        let glyphs = hidden_glyphs(&line(20.0, 0.0, "a\0"), true);
        assert_eq!(glyphs.len(), 1, "NUL is no glyph");
        assert_eq!(glyphs[0].width, 500, "and takes no share of the width: {glyphs:?}");
        // Nor any mark, for a line with nothing to set.
        assert!(hidden_glyphs(&line(20.0, 0.0, "\0"), true).is_empty());
        assert!(hidden_glyphs(&line(0.0, 0.0, "a"), true).is_empty());
        assert!(hidden_glyphs(&line(f64::NAN, 0.0, "a"), true).is_empty());
        assert!(hidden_glyphs(&line(20.0, f64::INFINITY, "a"), true).is_empty());
    }

    #[test]
    fn an_invisible_glyph_is_named_as_the_glyph_list_names_its_character() {
        assert_eq!(hidden_glyph_name('A', 1), b"uni0041.1");
        assert_eq!(hidden_glyph_name('ا', 7), b"uni0627.7");
        assert_eq!(hidden_glyph_name('🍎', 200), b"u1F34E.200");
    }

    #[test]
    fn an_invisible_fonts_to_unicode_is_utf16_and_a_hundred_entries_a_block_at_most() {
        let glyphs: Vec<(u8, char, i32)> = (0..HIDDEN_CODES)
            .map(|index| (hidden_code(index), if index == 0 { '🍎' } else { 'ب' }, 250))
            .collect();
        let cmap = String::from_utf8(hidden_to_unicode(&glyphs)).unwrap();
        assert!(cmap.contains("<00> <FF>"), "one byte a code: {cmap}");
        // Past the BMP, a surrogate pair.
        assert!(cmap.contains("<01> <D83CDF4E>"), "{cmap}");
        assert!(cmap.contains("<21> <0628>"), "{cmap}");
        assert_eq!(cmap.matches("beginbfchar").count(), 3, "100 + 100 + 54");
        assert!(cmap.contains("54 beginbfchar"), "{cmap}");
    }
}
