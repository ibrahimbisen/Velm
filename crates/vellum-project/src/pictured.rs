//! A PDF's pictured lines: each line the PDF writer cannot set, drawn by the text engine
//! where the line goes, with its words set invisibly over the picture so the file can still
//! be searched, selected and copied.
//!
//! # Why some lines are pictures
//!
//! `vellum-export`'s PDF writer sets each line in one font, character by character:
//! Helvetica with WinAnsi bytes (`?` past Latin-1), or the embedded face mapped through its
//! `cmap` with no shaping and no bidi. That cannot write Arabic (joined, right to left), Thai
//! or Devanagari (marks the shaper places), a CFF face (Hiragino, the Mac's Japanese), or
//! colour emoji. So a line whose glyphs are not all in the font the writer would set it in is
//! drawn here instead, by the same shaper and glyph rasteriser the canvas uses, at
//! [`PICTURE_DPI`], and put exactly where the writer would have set it
//! ([`TextBlock::line_origin`]). A line the writer can set stays text: sharp at any zoom.
//!
//! # Why its words are still in the file
//!
//! A picture of words is not words: nobody could find, select or copy them. So a pictured
//! line keeps them, as a [`PicturedLine`]: each cluster the shaper made, where the picture
//! shows it, the characters it shows and which way it reads ([`words`]). The writer sets them over the picture
//! as invisible text (`vellum_export::pdf`, *Words drawn as pictures*) and leaves the line's
//! spans unset, so the block's other lines keep their places.
//!
//! # One door for every front end
//!
//! [`pdf`] is the whole sequence — which items the scope holds, their pictured lines, the
//! scene, the file — so the desktop and the browser write the same PDF of the same board. The
//! desktop's engine holds the machine's faces; a tab's holds those it has fetched, and
//! `vellum-web` waits for them before it calls this.

use std::collections::{HashMap, HashSet};

use vellum_export::pdf::PdfOptions;
use vellum_export::{
    Affine, BoardSource, Cluster, ExportError, FontSpec, Geometry, ImageData, ImageRef, Item,
    ItemId, Kind, PicturedLine, Point, Rect, Scene, Scope, Style, TextBlock, TextLine, ZOrder,
};
use vellum_text::{
    BUNDLED_FAMILY, FontId, GlyphContent, GlyphImage, Layout, LayoutParams, StyledText, TextEngine,
    needs_no_glyph,
};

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
/// span's size, regular, one line — `export`'s `shaped_block` writes each line as one such
/// span).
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
    engine
        .layout(&probe, &line_params(14.0))
        .glyphs()
        .map(|glyph| glyph.font)
        .collect()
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
        words
            .chars()
            .all(|ch| u32::from(ch) < 256 || needs_no_glyph(ch))
    }
}

/// The words a pictured line shows, as the PDF writer sets them over its picture: `layout`'s
/// line (of `words`, laid out at `size` by [`lay_line`]) cluster by cluster, left to right as
/// drawn, each with its place on the line, the characters it stands for and whether it reads
/// right to left (its bidi level, as the shaper resolved it); and the line's own direction.
///
/// Every character of `words` is in exactly one cluster, in reading order: one the shaper drew
/// with no glyph of its own goes with the cluster before it, so what a reader copies is what
/// the board says.
pub fn words(layout: &Layout, words: &str, size: f64) -> PicturedLine {
    let Some(line) = layout.lines.first() else {
        return PicturedLine {
            advance: 0.0,
            size,
            right_to_left: false,
            clusters: Vec::new(),
        };
    };
    // The glyphs are in the paragraph's direction: left to right, or right to left in a
    // right-to-left paragraph (`cosmic-text` lays one out from the right). A cluster's glyphs
    // are next to one another either way, and share a level.
    let mut drawn: Vec<(usize, f64, f64, bool)> = Vec::new();
    let mut last: Option<std::ops::Range<usize>> = None;
    for glyph in &line.glyphs {
        let (left, right) = (
            f64::from(glyph.x),
            f64::from(glyph.x) + f64::from(glyph.advance),
        );
        match drawn.last_mut() {
            Some((_, from, to, _)) if last.as_ref() == Some(&glyph.cluster) => {
                *from = from.min(left);
                *to = to.max(right);
            }
            _ => drawn.push((glyph.cluster.start, left, right, glyph.level % 2 == 1)),
        }
        last = Some(glyph.cluster.clone());
    }
    // Left to right as drawn, the order a reader expects a page's glyphs in: a right-to-left
    // paragraph's turned round, then by centre, so a cluster with no width sits between the
    // two it was drawn between.
    if line.right_to_left {
        drawn.reverse();
    }
    drawn.sort_by(|a, b| (a.1 + a.2).total_cmp(&(b.1 + b.2)));
    // Where each cluster's characters end: where the next one in reading order starts.
    let mut starts: Vec<usize> = drawn.iter().map(|(start, ..)| *start).collect();
    starts.sort_unstable();
    starts.dedup();
    let mut taken = HashSet::new();
    let clusters = drawn
        .into_iter()
        .filter_map(|(start, left, right, right_to_left)| {
            // A start two clusters claim (which a shaper does not make) is read once.
            if !taken.insert(start) {
                return None;
            }
            let at = starts.partition_point(|other| *other <= start);
            let end = starts.get(at).copied().unwrap_or(words.len());
            let from = if start == starts[0] { 0 } else { start };
            let text = words.get(from..end)?.to_owned();
            Some(Cluster {
                text,
                x: left,
                width: right - left,
                right_to_left,
            })
        })
        .collect();
    PicturedLine {
        advance: f64::from(line.width),
        size,
        right_to_left: line.right_to_left,
        clusters,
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
/// engine's own glyph pictures: swash's for outlines and colour faces, or whatever the engine
/// was given for colour emoji (a tab's canvas).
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
    let left = layout
        .glyphs()
        .map(|glyph| f64::from(glyph.x))
        .fold(f64::INFINITY, f64::min);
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
        let Some(image) = engine.rasterise(physical.key) else {
            continue;
        };
        if image.is_blank() {
            continue;
        }
        blit(
            &mut pixels,
            (w, h),
            &image,
            (physical.x + image.left, physical.y - image.top),
            colour,
        );
    }
    // `PlacedGlyph::physical` truncates a baseline onto the pixel grid; so is the pen's.
    let pen = (
        f64::from(origin.0),
        (f64::from(line.baseline) * scale + pad).trunc(),
    );
    Some(Picture {
        pixels,
        width: w,
        height: h,
        scale,
        pen,
        advance: f64::from(line.width),
        boxes,
    })
}

/// `x × y / 255`, rounded.
pub fn mul(x: u8, y: u8) -> u8 {
    ((u16::from(x) * u16::from(y) + 127) / 255) as u8
}

/// `colour` (straight) at `coverage`, premultiplied.
pub fn tint(colour: [u8; 4], coverage: u8) -> [u8; 4] {
    let alpha = mul(colour[3], coverage);
    [
        mul(colour[0], alpha),
        mul(colour[1], alpha),
        mul(colour[2], alpha),
        alpha,
    ]
}

/// Premultiplied `source` over premultiplied `target`.
pub fn over(target: &mut [u8], source: [u8; 4]) {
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
            let Some(source) = image.data.get(from..from + step) else {
                continue;
            };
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
                    [
                        mul(source[0], alpha),
                        mul(source[1], alpha),
                        mul(source[2], alpha),
                        alpha,
                    ]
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
        let rect = Rect::new(
            bounds.x,
            bounds.y,
            f64::from(w) / self.scale,
            f64::from(h) / self.scale,
        );
        Some((
            Self {
                pixels,
                width: w,
                height: h,
                ..*self
            },
            rect,
        ))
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
            [
                f64::from(p[0]),
                f64::from(p[1]),
                f64::from(p[2]),
                f64::from(p[3]),
            ]
        };
        let (a, b, c, d) = (
            at(x0, y0),
            at(x0 + 1.0, y0),
            at(x0, y0 + 1.0),
            at(x0 + 1.0, y0 + 1.0),
        );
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
                    let value =
                        (u32::from(*channel) * 255 + u32::from(alpha) / 2) / u32::from(alpha);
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

/// A z-order just above `z`, and below anything above `z`: `index` keeps an item's pictured
/// lines in order among themselves. Every key `project` writes is four bytes
/// (`ZOrder::from_index`), so a longer key that starts with this one sorts between them.
fn above(z: &ZOrder, index: usize) -> ZOrder {
    let mut bytes = z.0.clone();
    bytes.push(0);
    bytes.extend_from_slice(&u32::try_from(index).unwrap_or(u32::MAX).to_be_bytes());
    ZOrder(bytes)
}

/// A PDF's board, with each line its writer cannot set drawn as a picture where the line goes,
/// and marked with the words the picture shows. See the module docs.
pub struct Pictured<'s, S> {
    inner: &'s S,
    /// Each item's pictured lines: the line's index in its block, and its words.
    words: HashMap<ItemId, Vec<(usize, PicturedLine)>>,
    /// The pictures, as image items, with the item each stands for.
    pictures: Vec<(ItemId, Item)>,
    images: HashMap<String, ImageData>,
    /// Lines drawn as pictures.
    pub lines: usize,
    /// NO GLYPHs among them: characters no face here maps.
    pub boxes: usize,
    /// Lines that could not be drawn at all (past every ceiling), left to the writer.
    pub left: usize,
}

impl<'s, S: BoardSource> Pictured<'s, S> {
    /// Draws every line its PDF cannot set of `inner`'s items — of those in `only`, when given:
    /// the export's scope. `points_per_unit` is the page scale of a frame (its rect):
    /// `pdf::PageSize::points_per_unit`. An item on no frame is on no page, and is left.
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
            words: HashMap::new(),
            pictures: Vec::new(),
            images: HashMap::new(),
            lines: 0,
            boxes: 0,
            left: 0,
        };
        for item in items
            .iter()
            .filter(|item| only.is_none_or(|only| only.contains(&item.id)))
        {
            let Some(block) = &item.text else { continue };
            let Some(frame) = item.frame.and_then(|id| frames.get(&id)) else {
                continue;
            };
            let page = points_per_unit(*frame);
            for (index, line) in block.lines.iter().enumerate() {
                if line.is_blank() {
                    continue;
                }
                let Some(font) = line
                    .spans
                    .iter()
                    .map(|span| &span.font)
                    .max_by(|a, b| a.size.total_cmp(&b.size))
                else {
                    continue;
                };
                let plain = line.plain_text();
                let embedded = line
                    .spans
                    .iter()
                    .all(|span| inner.font(&span.font).is_some());
                let layout = lay_line(engine, &plain, font.size);
                if settable(&layout, &plain, embedded, &bundled) {
                    continue;
                }
                let said = words(&layout, &plain, font.size);
                let Some((rect, png, boxes)) =
                    line_picture(engine, item, block, line, &layout, font, page)
                else {
                    this.left += 1;
                    continue;
                };
                this.words.entry(item.id).or_default().push((index, said));
                this.boxes += boxes;
                // Nothing to draw (a line of marks that print nothing): its words, and that
                // is all.
                let Some(png) = png else { continue };
                let id = ItemId(PICTURE_IDS + this.pictures.len() as u64);
                let key = format!("velm-words-{}-{index}", item.id.0);
                let mut picture = Item::new(id.0, Kind::Image, Geometry::rect(rect));
                picture.frame = item.frame;
                picture.z = above(&item.z, index);
                // The item's opacity covers its words, as it does on the page.
                picture.style = Style {
                    opacity: item.style.opacity,
                    ..Style::NONE
                };
                picture.image = Some(ImageRef::new(key.clone()));
                this.images
                    .insert(key, ImageData::encoded("image/png", png));
                this.pictures.push((item.id, picture));
                this.lines += 1;
            }
        }
        this
    }

    /// The picture items standing in for lines of `items`: a selection's scope names items by
    /// id, and must name these too.
    pub fn pictures_of<'a>(
        &'a self,
        items: &'a HashSet<ItemId>,
    ) -> impl Iterator<Item = ItemId> + 'a {
        self.pictures
            .iter()
            .filter(|(of, _)| items.contains(of))
            .map(|(_, picture)| picture.id)
    }

    /// `scope` over this board: a selection names the pictures of its `members`' lines too. A
    /// board or a frame takes them by itself, since each is on its item's frame.
    pub fn scope(&self, scope: &Scope, members: &HashSet<ItemId>) -> Scope {
        match scope {
            Scope::Selection(ids) => {
                let mut ids = ids.clone();
                ids.extend(self.pictures_of(members));
                Scope::Selection(ids)
            }
            other => other.clone(),
        }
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
    let extent = (
        f64::from(layout.extent.width),
        f64::from(layout.extent.height),
    );
    let scale = picture_scale(page, font.size, extent)?;
    // Opaque, as the writer sets its text (`set_fill_rgb`): the item's opacity is the
    // picture's own, as it is the text's.
    let ink = line
        .spans
        .iter()
        .find(|span| !span.text.trim().is_empty())
        .map_or([0, 0, 0, 255], |span| {
            [span.color.r, span.color.g, span.color.b, 255]
        });
    let drawn = draw_line(engine, layout, font.size, scale, ink)?;
    let pen = block.line_origin(item.text_box(), line, drawn.advance);
    let rect = Rect::new(
        pen.x - drawn.pen.0 / scale,
        pen.y - drawn.pen.1 / scale,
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
                if let Some(lines) = self.words.get(&item.id)
                    && let Some(block) = item.text.as_mut()
                {
                    for (index, words) in lines {
                        if let Some(line) = block.lines.get_mut(*index) {
                            line.pictured = Some(words.clone());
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

/// What [`pdf`] wrote, and what it drew to write it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Written {
    /// The file.
    pub bytes: Vec<u8>,
    /// Lines drawn as pictures, their words set invisibly over them.
    pub lines: usize,
    /// NO GLYPHs among them: characters no face of the engine maps.
    pub boxes: usize,
    /// Lines that could not be drawn at all, set by the writer as it can (`?` past Latin-1).
    pub left: usize,
}

/// `source`'s `scope` as a PDF, every line its writer cannot set drawn by `engine` where the
/// line goes, with its words set invisibly over the picture. The desktop and the browser both
/// write their PDF through here.
///
/// # Errors
/// What `Scene::collect` and `pdf::write` refuse: nothing in scope, no frame to make a page of.
pub fn pdf<S: BoardSource>(
    source: &S,
    engine: &mut TextEngine,
    scope: &Scope,
    options: &PdfOptions,
) -> Result<Written, ExportError> {
    let members: HashSet<ItemId> = scope.members(source).into_iter().collect();
    let page = options.page;
    let pictured = Pictured::new(source, engine, Some(&members), |frame| {
        page.points_per_unit(frame)
    });
    let scene = Scene::collect(&pictured, &pictured.scope(scope, &members))?;
    let bytes = vellum_export::pdf::write(&scene, options)?;
    Ok(Written {
        bytes,
        lines: pictured.lines,
        boxes: pictured.boxes,
        left: pictured.left,
    })
}
