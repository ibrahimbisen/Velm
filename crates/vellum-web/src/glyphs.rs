//! An export's words before it is written (QA-12): the faces they need, the characters that
//! would still come out as NO GLYPH boxes, and — for a PDF — the lines its writer cannot set,
//! drawn as pictures by this tab's own text engine.
//!
//! # Why an export waits for faces
//!
//! A tab's engine holds Inter and nothing else. The machine's faces for every other script and
//! for emoji come from velmd as the board's words ask for them (`vellum_text::fallback`,
//! `web/fonts.js`), and on screen a block drawn before its face arrived heals on the next frame.
//! A file is written once. So the first PNG of words not yet on screen drew them as boxes and
//! measured the widgets around the boxes, and an SVG or a PDF broke and auto-fitted its lines
//! to the boxes' widths. Now an export first asks for every face its words need — the walk in
//! `download/raster.rs`, which notes through [`Needs`] — then `web/export.js` waits for
//! `web/fonts.js` to have them, with a time limit, and looks again ([`Needs::add`] with
//! `check`): characters that would still be boxes are named to the person rather than drawn
//! in silence.
//!
//! # Why a PDF gets pictures of some lines
//!
//! `vellum-export`'s PDF writer sets each line in one font, character by character: Helvetica
//! with WinAnsi bytes (`?` past Latin-1), or the embedded face mapped through its `cmap` with
//! no shaping and no bidi. That cannot write Arabic (joined, right to left), Thai or Devanagari
//! (marks the shaper places), a CFF face (Hiragino, the Mac's Japanese), or colour emoji (a tab
//! holds their metrics only and the browser draws them) — and the faces a tab holds are not the
//! writer's to embed in any case. So a line whose glyphs are not all in the font the writer
//! would set it in is drawn here instead, by the same shaper and glyph rasteriser the canvas
//! uses, at [`PICTURE_DPI`], and put exactly where the writer would have set it
//! ([`line_origin`]); its own text is left off the page so it is not drawn twice
//! ([`Pictured`]). A line the writer can set stays text: selectable, searchable, sharp at any
//! zoom. The cost, stated in `docs/embed/va.md`: a pictured line cannot be selected.
//!
//! Pure — no `crate::` paths — so `tests/export_glyphs.rs` builds it natively by `#[path]`.

use std::collections::{BTreeSet, HashMap, HashSet};

use vellum_export::{
    Affine, Align, BoardSource, FontSpec, Geometry, ImageData, ImageRef, Item, ItemId, Kind,
    Point, Rect, Style, TextBlock, TextLine, VAlign, ZOrder,
};
use vellum_text::{
    BUNDLED_FAMILY, FallbackRequests, FontId, GlyphContent, GlyphImage, Layout, LayoutParams,
    StyledText, TextEngine, needs_no_glyph,
};

/// What an export's words need, gathered over its scope.
#[derive(Debug, Default)]
pub struct Needs {
    /// Blocks and labels looked at.
    pub texts: usize,
    /// Characters no face here draws as the desktop does, with the weight they were wanted in.
    pub wanted: BTreeSet<(char, bool)>,
    /// Characters that come out as NO GLYPH in their own words: no face here maps them.
    pub boxes: BTreeSet<char>,
    /// Whether looking queued a request for a face that had not been asked for before.
    pub asked: bool,
}

impl Needs {
    /// Looks at one block's words. With `fonts`, asks for what they need, exactly as a block the
    /// canvas shapes does (each character once per weight, ever: `FallbackRequests`). With
    /// `check`, lays out the words a face is missing for and records which characters come out
    /// as boxes. A block of characters every face here covers costs one pass over them.
    pub fn add(
        &mut self,
        engine: &mut TextEngine,
        fonts: Option<&mut FallbackRequests>,
        text: &StyledText,
        check: bool,
    ) {
        if text.is_empty() {
            return;
        }
        self.texts += 1;
        let uncovered = engine.uncovered(text);
        if uncovered.is_empty() {
            return;
        }
        if let Some(fonts) = fonts {
            self.asked |= fonts.note(engine, text);
        }
        self.wanted.extend(uncovered.iter().map(|wanted| (wanted.ch, wanted.bold)));
        if check {
            self.boxes.extend(boxes_in(engine, text));
        }
    }

    /// The characters wanted, each once, in code point order.
    pub fn wanted_chars(&self) -> String {
        let mut seen = BTreeSet::new();
        self.wanted.iter().filter(|(ch, _)| seen.insert(*ch)).map(|(ch, _)| *ch).collect()
    }

    /// The characters that would be boxes, each once, in code point order.
    pub fn box_chars(&self) -> String {
        self.boxes.iter().collect()
    }
}

/// The characters of `text` that come out as NO GLYPH (glyph 0) when it is laid out — no face
/// here maps them — read in their own words, so a sequence a face joins into one picture (a
/// flag, a family, a keycap) is not counted in pieces.
pub fn boxes_in(engine: &mut TextEngine, text: &StyledText) -> BTreeSet<char> {
    let plain = text.to_plain();
    let layout = engine.layout(text, &LayoutParams::default());
    // A glyph's cluster is a byte range within its paragraph, as `vellum-project`'s
    // `shaped_block` reads it too.
    let starts: Vec<usize> = std::iter::once(0)
        .chain(plain.match_indices('\n').map(|(at, _)| at + 1))
        .collect();
    let mut boxes = BTreeSet::new();
    for line in &layout.lines {
        let start = starts.get(line.paragraph).copied().unwrap_or(0);
        for glyph in line.glyphs.iter().filter(|glyph| glyph.glyph_id == 0) {
            let range = start + glyph.cluster.start..start + glyph.cluster.end;
            if let Some(cluster) = plain.get(range) {
                boxes.extend(cluster.chars().filter(|ch| !needs_no_glyph(*ch)));
            }
        }
    }
    boxes
}

// ---------------------------------------------------------------------------------------
// A PDF's pictured lines.
// ---------------------------------------------------------------------------------------

/// How sharp a pictured line is on the printed page, in pixels per inch.
pub const PICTURE_DPI: f64 = 400.0;

/// A glyph is never drawn taller than this many pixels: a 200-unit heading on a small frame
/// would otherwise be a picture of megapixels no printer can show.
const MAX_GLYPH_PIXELS: f64 = 256.0;

/// Nor a line's picture larger than this, turned or not. Raw, it is 16 MB while it is drawn;
/// it is kept as a PNG afterwards.
const MAX_PICTURE_PIXELS: f64 = 4_000_000.0;

/// Room around a line's advance for what hangs outside it — accents and Thai marks above,
/// tails below, an emoji's bleed — as a fraction of the font size.
const OVERHANG: f64 = 0.6;

/// The first id a picture item takes. A board's own items are interned densely from zero.
const PICTURE_IDS: u64 = 1 << 62;

/// The parameters a pictured line is laid out with: the PDF writer's (the bundled family, the
/// span's size, regular, one line — `vellum-project`'s `shaped_block` writes each line as one
/// such span).
fn line_params(size: f64) -> LayoutParams {
    LayoutParams {
        font_family: Some(BUNDLED_FAMILY.to_owned()),
        font_size: size as f32,
        max_width: None,
        ..LayoutParams::default()
    }
}

/// The faces a line of the bundled family is set in when the bundle maps all of it: what the
/// PDF writer can embed and set as text.
pub fn bundled_faces(engine: &mut TextEngine) -> HashSet<FontId> {
    let probe = StyledText::plain("Hamburgefonstiv 0123456789");
    engine.layout(&probe, &line_params(14.0)).glyphs().map(|glyph| glyph.font).collect()
}

/// One line of an export's words, laid out as a pictured line is drawn.
pub fn lay_line(engine: &mut TextEngine, words: &str, size: f64) -> Layout {
    engine.layout(&StyledText::plain(words), &line_params(size))
}

/// Whether the PDF writer can set this line itself: when it embeds a face for the line's font,
/// whether every glyph is the bundled face's (which is the face it embeds); when it does not,
/// whether every character is one WinAnsi byte for Helvetica.
pub fn settable(layout: &Layout, words: &str, embedded: bool, bundled: &HashSet<FontId>) -> bool {
    if embedded {
        layout.glyphs().all(|glyph| bundled.contains(&glyph.font))
    } else {
        words.chars().all(|ch| u32::from(ch) < 256 || needs_no_glyph(ch))
    }
}

/// Pixels per board unit for a line set at `size` and `extent` (board units) on a page of
/// `points_per_unit`: [`PICTURE_DPI`] on paper, within the glyph and picture ceilings — so a
/// line on a huge frame is drawn as finely as it prints, and an enormous one more coarsely
/// rather than not at all. `None` only for a page or a line with no size.
pub fn picture_scale(points_per_unit: f64, size: f64, extent: (f64, f64)) -> Option<f64> {
    let wanted = points_per_unit * PICTURE_DPI / 72.0;
    let glyphs = MAX_GLYPH_PIXELS / size.max(1.0);
    let pad = 2.0 * size * OVERHANG;
    let area = (extent.0 + pad).max(1.0) * (extent.1 + pad).max(1.0);
    // Half the ceiling's area: a turned line's bounds are up to twice its own.
    let room = (MAX_PICTURE_PIXELS / 2.0 / area).sqrt();
    let scale = wanted.min(glyphs).min(room);
    (scale.is_finite() && scale > 0.0).then_some(scale)
}

/// A line drawn on the CPU: premultiplied RGBA until it is encoded.
pub struct Picture {
    pixels: Vec<u8>,
    pub width: u32,
    pub height: u32,
    /// Pixels per board unit.
    pub scale: f64,
    /// Where the line's advance starts on its baseline, in the picture's pixels.
    pub pen: (f64, f64),
    /// The line's advance, in board units: what alignment centres or right-aligns.
    pub advance: f64,
    /// NO GLYPHs among the glyphs drawn.
    pub boxes: usize,
}

/// Draws `layout` (one line) at `scale` pixels per unit in `colour` (straight RGBA), with the
/// engine's own glyph pictures: swash's for outlines, the page's canvas for colour emoji.
pub fn draw_line(
    engine: &mut TextEngine,
    layout: &Layout,
    size: f64,
    scale: f64,
    colour: [u8; 4],
) -> Option<Picture> {
    let line = layout.lines.first()?;
    // The ink's own left edge: zero for a line laid out from the left, which every line here
    // is, but read rather than assumed — a right-to-left line is reordered, not mirrored.
    let left = layout.glyphs().map(|glyph| f64::from(glyph.x)).fold(f64::INFINITY, f64::min);
    let left = if left.is_finite() { left.min(0.0) } else { 0.0 };
    let pad = (size * OVERHANG * scale).ceil();
    let width = ((f64::from(layout.extent.width) - left) * scale).ceil() + 2.0 * pad;
    let height = (f64::from(layout.extent.height) * scale).ceil() + 2.0 * pad;
    if !(width.is_finite() && height.is_finite())
        || width < 1.0
        || height < 1.0
        || width * height > MAX_PICTURE_PIXELS
    {
        return None;
    }
    let (w, h) = (width as u32, height as u32);
    let mut pixels = vec![0_u8; w as usize * h as usize * 4];
    let origin = ((pad - left * scale) as f32, pad as f32);
    let mut boxes = 0;
    for glyph in layout.glyphs() {
        if glyph.glyph_id == 0 {
            boxes += 1;
        }
        let physical = glyph.physical(origin, scale as f32);
        let Some(image) = engine.rasterise(physical.key) else { continue };
        if image.is_blank() {
            continue;
        }
        blit(&mut pixels, (w, h), &image, (physical.x + image.left, physical.y - image.top), colour);
    }
    // `PlacedGlyph::physical` truncates a baseline onto the pixel grid; so is the pen's.
    let pen = (f64::from(origin.0), (f64::from(line.baseline) * scale + pad).trunc());
    Some(Picture { pixels, width: w, height: h, scale, pen, advance: f64::from(line.width), boxes })
}

/// `x × y / 255`, rounded.
pub(crate) fn mul(x: u8, y: u8) -> u8 {
    ((u16::from(x) * u16::from(y) + 127) / 255) as u8
}

/// `colour` (straight) at `coverage`, premultiplied.
pub(crate) fn tint(colour: [u8; 4], coverage: u8) -> [u8; 4] {
    let alpha = mul(colour[3], coverage);
    [mul(colour[0], alpha), mul(colour[1], alpha), mul(colour[2], alpha), alpha]
}

/// Premultiplied `source` over premultiplied `target`.
pub(crate) fn over(target: &mut [u8], source: [u8; 4]) {
    let keep = 255 - source[3];
    for (channel, value) in target.iter_mut().zip(source) {
        *channel = value.saturating_add(mul(*channel, keep));
    }
}

/// One glyph's picture onto the line's, its top-left at `at`.
fn blit(pixels: &mut [u8], size: (u32, u32), image: &GlyphImage, at: (i32, i32), colour: [u8; 4]) {
    let (width, height) = (size.0 as i32, size.1 as i32);
    let step = image.content.bytes_per_pixel();
    for row in 0..image.height as i32 {
        let y = at.1 + row;
        if !(0..height).contains(&y) {
            continue;
        }
        for column in 0..image.width as i32 {
            let x = at.0 + column;
            if !(0..width).contains(&x) {
                continue;
            }
            let from = (row as usize * image.width as usize + column as usize) * step;
            let Some(source) = image.data.get(from..from + step) else { continue };
            let ink = match image.content {
                GlyphContent::Coverage => tint(colour, source[0]),
                // Never asked for (cosmic-text asks swash for alpha masks), but a face may
                // answer with it: its three coverages, averaged.
                GlyphContent::SubpixelCoverage => {
                    let sum = u16::from(source[0]) + u16::from(source[1]) + u16::from(source[2]);
                    tint(colour, (sum / 3) as u8)
                }
                // A colour glyph is drawn as it is, whatever the run's colour: straight RGBA.
                GlyphContent::Color => {
                    let alpha = source[3];
                    [mul(source[0], alpha), mul(source[1], alpha), mul(source[2], alpha), alpha]
                }
            };
            let to = (y as usize * size.0 as usize + x as usize) * 4;
            over(&mut pixels[to..to + 4], ink);
        }
    }
}

impl Picture {
    /// The picture turned `degrees` clockwise about `centre` (as `Item::transform` turns an
    /// item's paint), given that unturned it fills `rect`. Answers the turned picture and the
    /// rect it fills: the turned rect's bounds. Sampled bilinearly from the premultiplied
    /// pixels. `None` past the picture ceiling.
    ///
    /// Needed because the PDF writer places a picture by its item's bounds alone and does not
    /// turn it, where it turns the text it sets.
    pub fn turned(&self, rect: Rect, degrees: f64, centre: Point) -> Option<(Self, Rect)> {
        let turn = Affine::rotation_about(degrees, centre);
        let bounds = Rect::of_points(rect.corners().iter().map(|corner| turn.apply(*corner)))?;
        let width = (bounds.width * self.scale).ceil().max(1.0);
        let height = (bounds.height * self.scale).ceil().max(1.0);
        if !(width.is_finite() && height.is_finite()) || width * height > MAX_PICTURE_PIXELS {
            return None;
        }
        let (w, h) = (width as u32, height as u32);
        // Each pixel of the turned picture, back to where it came from.
        let back = Affine::rotation_about(-degrees, centre);
        let mut pixels = vec![0_u8; w as usize * h as usize * 4];
        for y in 0..h {
            for x in 0..w {
                let point = Point::new(
                    bounds.x + (f64::from(x) + 0.5) / self.scale,
                    bounds.y + (f64::from(y) + 0.5) / self.scale,
                );
                let from = back.apply(point);
                let u = (from.x - rect.x) * self.scale - 0.5;
                let v = (from.y - rect.y) * self.scale - 0.5;
                let to = (y as usize * w as usize + x as usize) * 4;
                pixels[to..to + 4].copy_from_slice(&self.sample(u, v));
            }
        }
        let rect = Rect::new(bounds.x, bounds.y, f64::from(w) / self.scale, f64::from(h) / self.scale);
        Some((Self { pixels, width: w, height: h, ..*self }, rect))
    }

    /// The premultiplied pixel at `(u, v)`, between pixel centres; transparent outside.
    fn sample(&self, u: f64, v: f64) -> [u8; 4] {
        let (x0, y0) = (u.floor(), v.floor());
        let (fx, fy) = (u - x0, v - y0);
        let at = |x: f64, y: f64| -> [f64; 4] {
            if x < 0.0 || y < 0.0 || x >= f64::from(self.width) || y >= f64::from(self.height) {
                return [0.0; 4];
            }
            let index = (y as usize * self.width as usize + x as usize) * 4;
            let p = &self.pixels[index..index + 4];
            [f64::from(p[0]), f64::from(p[1]), f64::from(p[2]), f64::from(p[3])]
        };
        let (a, b, c, d) = (at(x0, y0), at(x0 + 1.0, y0), at(x0, y0 + 1.0), at(x0 + 1.0, y0 + 1.0));
        let mut out = [0_u8; 4];
        for (channel, value) in out.iter_mut().enumerate() {
            let top = a[channel] + (b[channel] - a[channel]) * fx;
            let bottom = c[channel] + (d[channel] - c[channel]) * fx;
            *value = (top + (bottom - top) * fy).round().clamp(0.0, 255.0) as u8;
        }
        out
    }

    /// Straight RGBA, encoded as a PNG: the form it is kept in until the writer embeds it.
    pub fn encode(mut self) -> Option<Vec<u8>> {
        for pixel in self.pixels.chunks_exact_mut(4) {
            let alpha = pixel[3];
            if alpha == 0 {
                pixel.copy_from_slice(&[0, 0, 0, 0]);
            } else if alpha < 255 {
                for channel in &mut pixel[..3] {
                    let value = (u32::from(*channel) * 255 + u32::from(alpha) / 2) / u32::from(alpha);
                    *channel = value.min(255) as u8;
                }
            }
        }
        vellum_export::raster::encode_rgba_png(self.width, self.height, &self.pixels).ok()
    }

    /// Whether any pixel has ink.
    pub fn has_ink(&self) -> bool {
        self.pixels.chunks_exact(4).any(|pixel| pixel[3] > 0)
    }
}

/// `TextBlock::valign_offset`, which `vellum-export` keeps to itself: how far every baseline of
/// `block` moves for its vertical alignment in a box `height` tall.
///
/// ⚠ A copy, and the one thing here that can drift: `tests/export_glyphs.rs` pins it — and
/// [`line_origin`] with it — to where `vellum-export`'s SVG writer sets the same lines.
fn valign_offset(block: &TextBlock, height: f64) -> f64 {
    /// `vellum-export`'s `NOMINAL_DESCENT`.
    const NOMINAL_DESCENT: f64 = 0.22;
    let (Some(first), Some(last)) = (block.lines.first(), block.lines.last()) else { return 0.0 };
    let ascent = first.baseline;
    let descent = first
        .spans
        .iter()
        .map(|span| span.font.size)
        .max_by(f64::total_cmp)
        .map_or(0.0, |size| size * NOMINAL_DESCENT);
    let extent = ascent + (last.baseline - first.baseline) + descent;
    match block.valign {
        VAlign::Top => 0.0,
        VAlign::Middle => (height - extent) / 2.0,
        VAlign::Bottom => height - extent,
    }
}

/// Where `vellum-export` sets `line` of `block` on `item` (`pdf.rs` `draw_text`, `svg.rs`
/// `write_text`): the start of its advance and its baseline, in board units, before the item is
/// turned — for a line `advance` units wide.
pub fn line_origin(item: &Item, block: &TextBlock, line: &TextLine, advance: f64) -> (f64, f64) {
    let area = item.text_box();
    let offset = valign_offset(block, area.height);
    let x = match block.align {
        Align::Left => area.x,
        Align::Center => area.centre().x - advance / 2.0,
        Align::Right => area.right() - advance,
    };
    (x, area.y + offset + line.baseline)
}

/// A z-order just above `z`, and below anything above `z`: `index` keeps an item's pictured
/// lines in order among themselves. Every key `vellum-project` writes is four bytes
/// (`ZOrder::from_index`), so a longer key that starts with this one sorts between them.
fn above(z: &ZOrder, index: usize) -> ZOrder {
    let mut bytes = z.0.clone();
    bytes.push(0);
    bytes.extend_from_slice(&u32::try_from(index).unwrap_or(u32::MAX).to_be_bytes());
    ZOrder(bytes)
}

/// A PDF's board, with each line its writer cannot set drawn as a picture where the line goes,
/// and left out of its item's text. See the module docs.
pub struct Pictured<'s, S> {
    inner: &'s S,
    /// The lines of each item a picture stands in for.
    blank: HashMap<ItemId, Vec<usize>>,
    /// The pictures, as image items, with the item each stands for.
    pictures: Vec<(ItemId, Item)>,
    images: HashMap<String, ImageData>,
    /// Lines drawn as pictures.
    pub lines: usize,
    /// NO GLYPHs among them: characters no face here maps.
    pub boxes: usize,
}

impl<'s, S: BoardSource> Pictured<'s, S> {
    /// Draws every line its PDF cannot set of `inner`'s items — of those in `only`, when given:
    /// the export's scope. `points_per_unit` is the page scale of a frame (its rect):
    /// `pdf::PageSize`'s rule. An item on no frame is on no page, and is left.
    pub fn new(
        inner: &'s S,
        engine: &mut TextEngine,
        only: Option<&HashSet<ItemId>>,
        points_per_unit: impl Fn(Rect) -> f64,
    ) -> Self {
        let items: Vec<Item> = inner.items().filter(|item| !item.hidden).collect();
        let frames: HashMap<ItemId, Rect> = items
            .iter()
            .filter(|item| item.kind.is_frame())
            .map(|item| (item.id, item.geometry.bounds()))
            .collect();
        let bundled = bundled_faces(engine);
        let mut this = Self {
            inner,
            blank: HashMap::new(),
            pictures: Vec::new(),
            images: HashMap::new(),
            lines: 0,
            boxes: 0,
        };
        for item in items.iter().filter(|item| only.is_none_or(|only| only.contains(&item.id))) {
            let Some(block) = &item.text else { continue };
            let Some(frame) = item.frame.and_then(|id| frames.get(&id)) else { continue };
            let page = points_per_unit(*frame);
            for (index, line) in block.lines.iter().enumerate() {
                if line.is_blank() {
                    continue;
                }
                let Some(font) = line.spans.iter().map(|span| &span.font).max_by(|a, b| a.size.total_cmp(&b.size))
                else {
                    continue;
                };
                let words = line.plain_text();
                let embedded = line.spans.iter().all(|span| inner.font(&span.font).is_some());
                let layout = lay_line(engine, &words, font.size);
                if settable(&layout, &words, embedded, &bundled) {
                    continue;
                }
                let Some((rect, png, boxes)) = line_picture(engine, item, block, line, &layout, font, page)
                else {
                    log::warn!("velm pdf: a line of item {} could not be drawn and stays text", item.id.0);
                    continue;
                };
                this.blank.entry(item.id).or_default().push(index);
                this.boxes += boxes;
                // Nothing to draw (a line of marks that print nothing): left out, and that is all.
                let Some(png) = png else { continue };
                let id = ItemId(PICTURE_IDS + this.pictures.len() as u64);
                let key = format!("velm-words-{}-{index}", item.id.0);
                let mut picture = Item::new(id.0, Kind::Image, Geometry::rect(rect));
                picture.frame = item.frame;
                picture.z = above(&item.z, index);
                // The item's opacity covers its words, as it does on the page.
                picture.style = Style { opacity: item.style.opacity, ..Style::NONE };
                picture.image = Some(ImageRef::new(key.clone()));
                this.images.insert(key, ImageData::encoded("image/png", png));
                this.pictures.push((item.id, picture));
                this.lines += 1;
            }
        }
        this
    }

    /// The picture items standing in for lines of `items`: a selection's scope names items by
    /// id, and must name these too.
    pub fn pictures_of<'a>(&'a self, items: &'a HashSet<ItemId>) -> impl Iterator<Item = ItemId> + 'a {
        self.pictures.iter().filter(|(of, _)| items.contains(of)).map(|(_, picture)| picture.id)
    }
}

/// One line, drawn and placed: the rect its picture fills, the PNG (`None` for a line with no
/// ink, which needs no picture), and its NO GLYPHs. `None` when it cannot be drawn.
fn line_picture(
    engine: &mut TextEngine,
    item: &Item,
    block: &TextBlock,
    line: &TextLine,
    layout: &Layout,
    font: &FontSpec,
    page: f64,
) -> Option<(Rect, Option<Vec<u8>>, usize)> {
    let extent = (f64::from(layout.extent.width), f64::from(layout.extent.height));
    let scale = picture_scale(page, font.size, extent)?;
    // Opaque, as the writer sets its text (`set_fill_rgb`): the item's opacity is the
    // picture's own, as it is the text's.
    let ink = line
        .spans
        .iter()
        .find(|span| !span.text.trim().is_empty())
        .map_or([0, 0, 0, 255], |span| [span.color.r, span.color.g, span.color.b, 255]);
    let drawn = draw_line(engine, layout, font.size, scale, ink)?;
    let (x, baseline) = line_origin(item, block, line, drawn.advance);
    let rect = Rect::new(
        x - drawn.pen.0 / scale,
        baseline - drawn.pen.1 / scale,
        f64::from(drawn.width) / scale,
        f64::from(drawn.height) / scale,
    );
    let boxes = drawn.boxes;
    if !drawn.has_ink() {
        return Some((rect, None, boxes));
    }
    let (drawn, rect) = if item.rotation == 0.0 {
        (drawn, rect)
    } else {
        drawn.turned(rect, item.rotation, item.geometry.bounds().centre())?
    };
    Some((rect, Some(drawn.encode()?), boxes))
}

impl<S: BoardSource> BoardSource for Pictured<'_, S> {
    fn items(&self) -> impl Iterator<Item = Item> + '_ {
        self.inner
            .items()
            .map(move |mut item| {
                if let Some(lines) = self.blank.get(&item.id)
                    && let Some(block) = item.text.as_mut()
                {
                    // Emptied rather than removed: the block's other lines keep their places,
                    // which the first line's baseline and font decide.
                    for index in lines {
                        if let Some(line) = block.lines.get_mut(*index) {
                            for span in &mut line.spans {
                                span.text.clear();
                            }
                        }
                    }
                }
                item
            })
            .chain(self.pictures.iter().map(|(_, picture)| picture.clone()))
    }

    fn image(&self, image: &ImageRef) -> Option<ImageData> {
        match self.images.get(&image.0) {
            Some(data) => Some(data.clone()),
            None => self.inner.image(image),
        }
    }

    fn font(&self, font: &FontSpec) -> Option<&[u8]> {
        self.inner.font(font)
    }

    fn title(&self) -> Option<&str> {
        self.inner.title()
    }
}
