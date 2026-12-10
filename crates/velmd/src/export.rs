//! `GET /api/v1/boards/{id}/export?format=svg|png|pdf[&frame=<item id>][&scale=<0.25..4>]`:
//! a board as a file — for Open Bot Code's agents, which hold a board as a document and have
//! nothing to draw it with.
//!
//! # The desktop's export, made the same way
//!
//! SVG and PDF are the desktop's `export_vector`, step for step. The projection becomes a
//! `vellum_project::export::BoardExport`; its pictures come out of the blob store, named by
//! `image::guess_format` exactly as the desktop's `BlobAssets` names them; its words are shaped
//! by `TextEngine::new()` — the machine's fonts plus the bundled Inter, as the desktop's
//! painter has them — so lines break where they break on the canvas; `Scene::collect` resolves
//! the scope; `SvgOptions::default()` writes the SVG; and the PDF is written through
//! `vellum_project::pictured::pdf` with `PdfOptions::new()`, the door the desktop and the tab
//! write theirs through. Two derivations of "what does this board look like on paper" would
//! drift, so there is none here: `tests/sidecar.rs` holds this route to the desktop's own
//! `BlobAssets`, text engine and PDF door, byte for byte.
//!
//! # Words the PDF writer cannot set
//!
//! The PDF writer sets a line in one font, character by character and unshaped: Helvetica,
//! which is WinAnsi and so ends at U+00FF, unless a face is embedded. A line it cannot set —
//! Arabic, Hebrew, Thai, Devanagari, Japanese, Chinese, Korean, emoji, and in Helvetica anything
//! past Latin-1 — is drawn by this server's shaper as a picture where the line goes (400 dpi on
//! paper), with its words set invisibly over the picture, so the file can still be searched,
//! selected and copied. The faces are the machine's (`TextEngine::new()`), so a server with no
//! face for a script draws its characters as empty boxes, and says how many on stderr.
//!
//! **One deliberate difference, the tab's:** a PDF whose words hold a character past U+00FF
//! embeds the bundled Inter, so the lines Inter can set (Turkish, Polish, Greek, Cyrillic) stay
//! text, sharp at any zoom, and only the rest are pictures. The desktop embeds no face, so it
//! draws every such line as a picture. The tab's export dialog embeds Inter for exactly this
//! case (`wide_text` in `vellum-web`'s `download/vector.rs`), and so does this. A board in
//! Latin-1 gets the desktop's bytes.
//!
//! # PNG, with no GPU
//!
//! The desktop and the tab draw their PNG with the canvas renderer, through wgpu, and this
//! server must never link one (`Cargo.toml`). So its PNG is **the SVG above, rasterised on the
//! CPU** by resvg, over the board's own ground: the board's chosen colour where it has one —
//! as the desktop's — and otherwise the light palette's canvas. (The desktop clears to the
//! canvas of whichever palette its window is showing; a server has no window, so it takes the
//! light one.) What that does not draw, said rather than left to be found: the board's dot or
//! line pattern (the canvas painter's, sized for a screen), and a picture in a format resvg
//! cannot decode — PNG, JPEG, GIF and WebP are drawn, which is every picture the desktop's own
//! paste produces.
//!
//! The scale is board units to pixels, 0.25 to 4, default 2. The size is then held to the
//! desktop's own caps (`vellum-app`'s `capture.rs`, which the tab keeps too): no side past
//! [`MAX_EDGE`] pixels and no picture past [`MAX_PIXELS`], both axes shrunk together so the
//! picture never changes shape.
//!
//! # What the rasteriser may read
//!
//! ⚠ **Only the bytes in the SVG.** usvg's default `<image href>` resolver opens any file an
//! `href` names, relative or absolute, and a picture on a board is somebody's upload. Nothing
//! this writer emits names a file — every picture is a `data:` URI — so [`pictures_only`]
//! refuses every other `href` outright, and takes a `data:` URI only as one of the four raster
//! formats. A board cannot use an export to read the server's disk.
//!
//! # Read-only
//!
//! An export never saves the board and never takes a restore point. (Loading a board an
//! older build wrote can write its schema stamp, as every read of one does — see
//! `vellum-store`'s `keep_stamp`.)

use std::cell::Cell;
use std::net::TcpStream;
use std::sync::Mutex;

use resvg::{tiny_skia, usvg};
use vellum_doc::{Board, ItemId as DocId, ItemKind};
use vellum_export::pdf::PdfOptions;
use vellum_export::svg::SvgOptions;
use vellum_export::{ExportError, FontSpec, ImageData, Rect, Scene, Scope};
use vellum_project::export::{BoardExport, BundledFonts, ExportAssets, raster_scale};
use vellum_project::project::Projection;
use vellum_project::theme::Theme;
use vellum_store::{BlobStore, BoardDb};
use vellum_text::{BUNDLED_FAMILY, BUNDLED_FONTS, TextEngine};

use crate::serve::{Server, board_by_id, respond, respond_with};

/// `scale` when none is given.
pub(crate) const DEFAULT_SCALE: f64 = 2.0;
/// The smallest `scale` taken: a quarter of a board unit a pixel.
pub(crate) const MIN_SCALE: f64 = 0.25;
/// The largest `scale` taken.
pub(crate) const MAX_SCALE: f64 = 4.0;

/// No side of a PNG past this many pixels — the desktop's `capture::MAX_EDGE`.
pub(crate) const MAX_EDGE: u32 = 8192;
/// No PNG past this many pixels — the desktop's `capture::MAX_PIXELS`. 80 MB of RGBA, which a
/// server allocates once per export and gives back.
pub(crate) const MAX_PIXELS: u64 = 20_000_000;

/// The answer to a query that names no format, or one this route does not write.
const FORMAT: &str = "say format=svg, format=png or format=pdf\n";
const SCALE: &str = "scale is a number from 0.25 to 4\n";
const SCALE_PNG_ONLY: &str = "scale is for format=png only\n";
const NOT_AN_ITEM: &str = "that is not an item id\n";
/// `Scene::collect` has nothing: an empty board, or only hidden items.
const NOTHING: &str = "there is nothing on this board to export\n";
/// `ExportError::NoFrames`, in the route's own voice.
const NO_FRAMES: &str = "this board has no frames, and a PDF is one page per frame\n";

/// The board id in `/api/v1/boards/{id}/export`, still percent-encoded.
pub(crate) fn target(path: &str) -> Option<&str> {
    path.strip_prefix("/api/v1/boards/")?.strip_suffix("/export")
}

/// The three files this route writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Format {
    Svg,
    Png,
    Pdf,
}

impl Format {
    pub(crate) const fn content_type(self) -> &'static str {
        match self {
            Self::Svg => "image/svg+xml",
            Self::Png => "image/png",
            Self::Pdf => "application/pdf",
        }
    }

    const fn extension(self) -> &'static str {
        match self {
            Self::Svg => "svg",
            Self::Png => "png",
            Self::Pdf => "pdf",
        }
    }
}

/// What a request asks for.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Ask {
    pub(crate) format: Format,
    /// One frame and what is in it, instead of the whole board.
    pub(crate) frame: Option<DocId>,
    /// Board units to pixels. Only a PNG has pixels; [`DEFAULT_SCALE`] otherwise.
    pub(crate) scale: f64,
}

/// The query string, or the one line that says what is wrong with it.
///
/// A parameter this route does not know is ignored rather than refused, so a client can add a
/// cache-busting one without breaking. A known one named twice takes its last value, as a
/// browser's `URLSearchParams.set` would have left it.
pub(crate) fn ask(query: &str) -> Result<Ask, &'static str> {
    let mut format = None;
    let mut frame = None;
    let mut scale = None;
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let value = crate::serve::percent_decode(value);
        let value = value.trim();
        match key {
            "format" => {
                format = Some(match value {
                    "svg" => Format::Svg,
                    "png" => Format::Png,
                    "pdf" => Format::Pdf,
                    _ => return Err(FORMAT),
                });
            }
            "frame" => frame = Some(value.parse::<DocId>().map_err(|_| NOT_AN_ITEM)?),
            "scale" => {
                let parsed = value
                    .parse::<f64>()
                    .ok()
                    .filter(|scale| (MIN_SCALE..=MAX_SCALE).contains(scale))
                    .ok_or(SCALE)?;
                scale = Some(parsed);
            }
            _ => {}
        }
    }
    let format = format.ok_or(FORMAT)?;
    if scale.is_some() && format != Format::Png {
        return Err(SCALE_PNG_ONLY);
    }
    Ok(Ask { format, frame, scale: scale.unwrap_or(DEFAULT_SCALE) })
}

/// What an export is made with: a shaper and a font database, each built on the first export
/// and kept. Both scan the machine's fonts, which takes a noticeable fraction of a second, so
/// a server that never exports never pays for it.
///
/// The shaper is also the one `fonts.rs` lists and cuts the machine's faces with, so the faces
/// a tab is sent are the ones the desktop would draw in.
pub(crate) struct Kit {
    /// The desktop's shaper (`TextEngine::new()`). Behind a lock because shaping needs it
    /// mutably; an export holds it for the shaping, and a PDF also while it draws the lines its
    /// writer cannot set, but not while an SVG or a PNG is written. Reached through
    /// [`Kit::with_text`].
    text: Mutex<Option<TextEngine>>,
    /// The PNG rasteriser's fonts. Lazy inside: usvg loads the database the first time a
    /// `<text>` needs a face.
    fonts: usvg::FontdbResolver,
}

impl Kit {
    pub(crate) fn new() -> Self {
        Self { text: Mutex::new(None), fonts: usvg::FontdbResolver::new(font_database) }
    }

    /// Runs `work` with the shaper, building it the first time. The lock is held for `work`
    /// and no longer.
    pub(crate) fn with_text<T>(&self, work: impl FnOnce(&mut TextEngine) -> T) -> anyhow::Result<T> {
        let mut text =
            self.text.lock().map_err(|_| anyhow::anyhow!("the text engine lock is poisoned"))?;
        if text.is_none() {
            *text = Some(TextEngine::new()?);
        }
        let engine = text.as_mut().ok_or_else(|| anyhow::anyhow!("no text engine"))?;
        Ok(work(engine))
    }
}

/// The machine's fonts and the bundled Inter, with both generic families pointed at Inter.
///
/// The system fonts because a board names real families (`Arial`, `Times New Roman`) and the
/// desktop draws those in the face asked for. The bundle because a server may have no fonts
/// at all, and Inter is what every item that names no family is drawn in. And the generics
/// because usvg ends every lookup with `serif`: a family this machine lacks would otherwise
/// come out in Times, where the canvas falls back to Inter.
fn font_database() -> usvg::fontdb::Database {
    let mut fonts = usvg::fontdb::Database::new();
    fonts.load_system_fonts();
    for face in BUNDLED_FONTS {
        fonts.load_font_data(face.to_vec());
    }
    fonts.set_sans_serif_family(BUNDLED_FAMILY);
    fonts.set_serif_family(BUNDLED_FAMILY);
    fonts
}

/// What [`render`] made.
#[derive(Debug)]
pub(crate) enum Outcome {
    /// The file.
    File(Vec<u8>),
    /// `frame=` named an item that is not a frame on this board, or is hidden.
    NoSuchFrame,
    /// The board holds nothing this format can show; one line, said to the caller.
    Nothing(&'static str),
}

/// Pictures out of the blob store, named the way the desktop names them, and the bundled font
/// when a PDF needs one.
struct Pictures<'a> {
    blobs: &'a BlobStore,
    /// Whether [`ExportAssets::font`] answers. Read by `Scene::collect`, which is where a
    /// scene gathers its faces, so it is set before the second collect of a wide PDF.
    embed: &'a Cell<bool>,
}

/// [`BundledFonts`] answers with slices of a `static`, and a `static` to call it on is what
/// lets [`Pictures::font`] hand them on.
static BUNDLED: BundledFonts = BundledFonts;

impl ExportAssets for Pictures<'_> {
    /// The desktop's `BlobAssets::image`, line for line: the same media type for the same
    /// bytes is the same `data:` URI, so an SVG of a board with pictures in it is the same file.
    fn image(&self, asset_id: &str) -> Option<ImageData> {
        let hash = asset_id.parse().ok()?;
        match self.blobs.get(&hash) {
            Ok(Some(bytes)) => {
                let media = image::guess_format(&bytes)
                    .map_or("application/octet-stream", |format| format.to_mime_type());
                Some(ImageData::encoded(media, bytes))
            }
            // A hash is hex, so naming it in the log is safe.
            Ok(None) => {
                elog!("export: picture {asset_id} is not in the blob store");
                None
            }
            Err(error) => {
                elog!("export: reading picture {asset_id}: {error}");
                None
            }
        }
    }

    fn font(&self, font: &FontSpec) -> Option<&[u8]> {
        if self.embed.get() { BUNDLED.font(font) } else { None }
    }
}

/// `board` as `ask` asks for it, with pictures from `blobs`. Pure but for the reads from the
/// blob store, so a test reaches it without a socket.
pub(crate) fn render(
    board: &Board,
    blobs: &BlobStore,
    ask: &Ask,
    kit: &Kit,
) -> anyhow::Result<Outcome> {
    let mut projection = Projection::new();
    projection.rebuild(board)?;

    let scope = match ask.frame {
        None => Scope::Board,
        Some(frame) => {
            let is_frame = |id: &u64| {
                projection
                    .get(*id)
                    .is_some_and(|projected| matches!(projected.item.kind, ItemKind::Frame { .. }))
            };
            match projection.scene_id(frame).filter(is_frame) {
                Some(id) => Scope::Frame(vellum_export::ItemId(id)),
                None => return Ok(Outcome::NoSuchFrame),
            }
        }
    };

    // `export_vector`'s own sequence from here to `collect`.
    let title = {
        let name = board.title();
        (!name.trim().is_empty()).then(|| name.trim().to_owned())
    };
    let embed = Cell::new(false);
    let mut source =
        BoardExport::<Pictures<'_>>::new(&projection, Pictures { blobs, embed: &embed }, title);
    source.load_images();
    kit.with_text(|engine| source.shape_text(engine))?;
    let collect = |source: &BoardExport<'_, Pictures<'_>>| match Scene::collect(source, &scope) {
        Ok(scene) => Ok(Some(scene)),
        // A hidden frame is not in the scene, so it is not there to export.
        Err(ExportError::NothingToExport | ExportError::UnknownFrame(_)) => Ok(None),
        Err(error) => Err(anyhow::Error::new(error)),
    };
    let Some(scene) = collect(&source)? else {
        return Ok(match ask.frame {
            Some(_) => Outcome::NoSuchFrame,
            None => Outcome::Nothing(NOTHING),
        });
    };

    match ask.format {
        Format::Svg => Ok(Outcome::File(svg(&scene)?.into_bytes())),
        Format::Png => {
            let ground = Theme::LIGHT.canvas_color(board.background().color);
            let ground = [ground.r, ground.g, ground.b];
            Ok(Outcome::File(rasterise(&svg(&scene)?, ground, ask.scale, kit)?))
        }
        Format::Pdf => {
            if scene.frames.is_empty() {
                return Ok(Outcome::Nothing(NO_FRAMES));
            }
            // The tab's rule (module header): words past Latin-1 open the font seam, so the
            // lines Inter can set stay text. The door collects the scene again, and `collect`
            // is where a scene gathers its faces. The pictures are not read twice:
            // `load_images` holds them.
            embed.set(wide(&scene, &projection));
            let written = kit.with_text(|engine| {
                vellum_project::pictured::pdf(&source, engine, &scope, &PdfOptions::new())
            })?;
            let written = match written {
                Ok(written) => written,
                // As the first collect: a hidden frame is not there to export.
                Err(ExportError::NothingToExport | ExportError::UnknownFrame(_)) => {
                    return Ok(Outcome::Nothing(NOTHING));
                }
                Err(error) => return Err(anyhow::Error::new(error)),
            };
            // Counts only: a board's words are not the log's business.
            if written.lines > 0 {
                elog!(
                    "export: a PDF with {} lines drawn as pictures, {} characters in them no face has",
                    written.lines,
                    written.boxes
                );
            }
            if written.left > 0 {
                elog!("export: {} lines of a PDF too large to draw, set as text", written.left);
            }
            Ok(Outcome::File(written.bytes))
        }
    }
}

/// The desktop's SVG.
fn svg(scene: &Scene) -> Result<String, ExportError> {
    vellum_export::svg::write(scene, &SvgOptions::default())
}

/// Whether any words a PDF of `scene` would set have a character Helvetica cannot write.
///
/// The tab's rule — `vellum_project::words::of` over the items in scope, any character past
/// U+00FF — and, beside it, the words the scene will actually set, which also holds text the
/// tab's rule does not look at (a link card's title). Either is a word that would otherwise
/// come out as `?`.
fn wide(scene: &Scene, projection: &Projection) -> bool {
    let past_latin1 = |words: &str| words.chars().any(|c| u32::from(c) > 0xFF);
    scene.items.iter().any(|placed| {
        let item = &placed.item;
        let set = item
            .text
            .iter()
            .flat_map(|block| &block.lines)
            .flat_map(|line| &line.spans)
            .any(|span| past_latin1(&span.text));
        set || projection.get(item.id.0).is_some_and(|projected| {
            vellum_words::of(&projected.item.kind).iter().any(|words| past_latin1(words))
        })
    })
}

/// `svg` as a PNG at `wanted` scale — or smaller, within the caps — over `ground`, an opaque
/// straight RGB colour.
fn rasterise(svg: &str, ground: [f32; 3], wanted: f64, kit: &Kit) -> anyhow::Result<Vec<u8>> {
    let options = usvg::Options { font_family: BUNDLED_FAMILY.to_owned(), ..Default::default() };
    let resolvers =
        usvg::Resolvers { image_href: pictures_only(), font: &kit.fonts };
    let tree = usvg::Tree::from_str(svg, &options, &resolvers)?;
    let size = tree.size();
    let (width, height) = (f64::from(size.width()), f64::from(size.height()));
    let scale = png_scale(width, height, wanted);
    let (pixels_w, pixels_h) = pixel_size(width, height, scale);
    let mut pixmap = tiny_skia::Pixmap::new(pixels_w, pixels_h)
        .ok_or_else(|| anyhow::anyhow!("a {pixels_w} × {pixels_h} picture is not one to draw"))?;
    // The ground is opaque, as the desktop's export is: the board's own colour, alpha ignored.
    let [r, g, b] = ground;
    if let Some(ground) = tiny_skia::Color::from_rgba(r, g, b, 1.0) {
        pixmap.fill(ground);
    }
    let transform = tiny_skia::Transform::from_scale(scale as f32, scale as f32);
    resvg::render(&tree, transform, &mut pixmap.as_mut());
    Ok(pixmap.encode_png()?)
}

/// usvg's `<image>` resolver with everything but four raster formats in a `data:` URI refused.
/// See the module header: the default reads files.
fn pictures_only() -> usvg::ImageHrefResolver<'static> {
    usvg::ImageHrefResolver {
        resolve_data: Box::new(|mime, data, _, _| match mime {
            "image/jpeg" | "image/jpg" => Some(usvg::ImageKind::JPEG(data)),
            "image/png" => Some(usvg::ImageKind::PNG(data)),
            "image/gif" => Some(usvg::ImageKind::GIF(data)),
            "image/webp" => Some(usvg::ImageKind::WEBP(data)),
            _ => None,
        }),
        resolve_string: Box::new(|_, _, _| None),
    }
}

/// The scale a `width` × `height` SVG is drawn at: `wanted`, or the largest below it that
/// keeps inside both caps.
pub(crate) fn png_scale(width: f64, height: f64, wanted: f64) -> f64 {
    let edge = f64::from(MAX_EDGE);
    let edge_fit = wanted.min(edge / width).min(edge / height);
    // The area through `vellum-project`'s own helper, so the budget is the one the desktop's
    // exporter measures with rather than a second spelling of it.
    let mut scale = raster_scale(Rect::new(0.0, 0.0, width, height), edge_fit, MAX_PIXELS);
    // `pixel_size` rounds up, so a side sized to land exactly on the cap can come out one
    // pixel over it. A few hair-widths down settles it.
    for _ in 0..16 {
        let (w, h) = pixel_size(width, height, scale);
        if w <= MAX_EDGE && h <= MAX_EDGE {
            break;
        }
        scale *= 1.0 - 1e-9;
    }
    scale
}

/// Pixels for a `width` × `height` region at `scale`, rounded up, never below one —
/// `vellum_export::RasterRequest::pixel_size`'s rule.
pub(crate) fn pixel_size(width: f64, height: f64, scale: f64) -> (u32, u32) {
    let side = |v: f64| {
        let px = (v * scale).ceil();
        if px.is_finite() && px >= 1.0 { px.min(f64::from(u32::MAX)) as u32 } else { 1 }
    };
    (side(width), side(height))
}

/// A file name for the export: the board's title, or its id, in letters a header can carry.
///
/// ASCII letters, digits, space, `-`, `_` and `.` survive; anything else becomes `_`, so the
/// value can never close the quoted string or start a new header line. The full title goes in
/// `filename*` (RFC 6266), percent-encoded, for a client that reads it.
fn disposition(title: &str, id: &str, format: Format) -> String {
    let name = if title.trim().is_empty() { id.trim() } else { title.trim() };
    let name = if name.is_empty() { "board" } else { name };
    let plain: String = name
        .chars()
        .take(120)
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.') { c } else { '_' })
        .collect();
    let mut encoded = String::new();
    for byte in name.chars().take(120).collect::<String>().bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    let extension = format.extension();
    format!(
        "Content-Disposition: attachment; filename=\"{plain}.{extension}\"; \
         filename*=UTF-8''{encoded}.{extension}"
    )
}

/// The route. `id` is decoded, and the caller has already checked the caller may see it.
pub(crate) fn handle(server: &Server, id: &str, query: &str, stream: &TcpStream) -> anyhow::Result<()> {
    let origin = server.origin();
    let ask = match ask(query) {
        Ok(ask) => ask,
        Err(why) => return respond(stream, 400, "text/plain", why.as_bytes(), origin),
    };
    // The lock for the database work only, as `/snapshot` takes it: an export can take a
    // second, and every other board request would wait behind it.
    let board = {
        let _guard = server.boards.lock().map_err(|_| anyhow::anyhow!("board lock poisoned"))?;
        let Some(path) = board_by_id(&server.config.data, id) else {
            return respond(stream, 404, "text/plain", b"no such board\n", origin);
        };
        let Some(board) = BoardDb::open_existing(&path)?.load()? else {
            return respond(stream, 404, "text/plain", b"that board holds no snapshot\n", origin);
        };
        board
    };
    let blobs = BlobStore::open(&server.config.blobs)?;
    match render(&board, &blobs, &ask, &server.export)? {
        Outcome::File(bytes) => {
            let headers = [
                // ⚠ **An SVG from this origin is a document, and a document can run script**:
                // a link in a sticky's text is an `<a href>` in the file, and its address is
                // whatever was typed. `sandbox` with nothing allowed gives the file an opaque
                // origin and no scripts, so opening an export can never act as the person
                // who opened it. Harmless on a PNG or a PDF, so it is on all three.
                "Content-Security-Policy: sandbox; default-src 'none'; img-src data:; \
                 style-src 'unsafe-inline'"
                    .to_owned(),
                disposition(&board.title(), id, ask.format),
            ];
            respond_with(stream, 200, ask.format.content_type(), &bytes, origin, &headers)
        }
        Outcome::NoSuchFrame => respond(stream, 404, "text/plain", b"no such frame\n", origin),
        Outcome::Nothing(why) => respond(stream, 409, "text/plain", why.as_bytes(), origin),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_query_names_a_format_and_optionally_a_frame_and_a_scale() {
        let svg = ask("format=svg").unwrap();
        assert_eq!((svg.format, svg.frame, svg.scale), (Format::Svg, None, DEFAULT_SCALE));
        assert_eq!(ask("format=pdf").unwrap().format, Format::Pdf);
        let png = ask("format=png&scale=0.5&frame=42%407").unwrap();
        assert_eq!(png.format, Format::Png);
        assert_eq!(png.scale, 0.5);
        assert_eq!(png.frame, Some("42@7".parse().unwrap()));
        // The bounds are inclusive, an unknown parameter is ignored and the last value wins.
        assert_eq!(ask("format=png&scale=4").unwrap().scale, 4.0);
        assert_eq!(ask("format=png&scale=0.25&v=3").unwrap().scale, 0.25);
        assert_eq!(ask("format=svg&format=png").unwrap().format, Format::Png);
        assert_eq!(ask("frame=1@2&format=svg").unwrap().frame, Some("1@2".parse().unwrap()));
    }

    #[test]
    fn a_bad_query_is_refused_with_the_reason() {
        for query in ["", "format=", "format=jpg", "format=SVG", "scale=2", "frame=1@2"] {
            assert_eq!(ask(query), Err(FORMAT), "{query:?}");
        }
        for query in ["format=png&scale=5", "format=png&scale=0.2", "format=png&scale=x"] {
            assert_eq!(ask(query), Err(SCALE), "{query:?}");
        }
        for query in ["format=png&scale=NaN", "format=png&scale=inf", "format=png&scale="] {
            assert_eq!(ask(query), Err(SCALE), "{query:?}");
        }
        assert_eq!(ask("format=svg&scale=2"), Err(SCALE_PNG_ONLY));
        assert_eq!(ask("format=pdf&scale=1"), Err(SCALE_PNG_ONLY));
        for query in ["format=svg&frame=", "format=svg&frame=42", "format=svg&frame=x@y"] {
            assert_eq!(ask(query), Err(NOT_AN_ITEM), "{query:?}");
        }
    }

    #[test]
    fn the_route_is_the_export_suffix_under_a_board() {
        assert_eq!(target("/api/v1/boards/Plans/export"), Some("Plans"));
        assert_eq!(target("/api/v1/boards/BMW%202020/export"), Some("BMW%202020"));
        assert_eq!(target("/api/v1/boards/Plans/snapshot"), None);
        assert_eq!(target("/api/v1/boards/Plans/exports"), None);
    }

    #[test]
    fn a_png_keeps_inside_both_caps_and_its_shape() {
        // A small board at the default scale is drawn at that scale.
        assert_eq!(png_scale(400.0, 300.0, 2.0), 2.0);
        assert_eq!(pixel_size(400.0, 300.0, 2.0), (800, 600));
        // A wide board meets the edge cap first; a square one the area cap.
        for (width, height) in [(20_000.0, 400.0), (5_000.0, 5_000.0), (41_282.0, 17_515.0)] {
            let scale = png_scale(width, height, 4.0);
            assert!(scale < 4.0 && scale > 0.0, "{width} × {height}: {scale}");
            let (w, h) = pixel_size(width, height, scale);
            assert!(w <= MAX_EDGE && h <= MAX_EDGE, "{width} × {height}: {w} × {h}");
            assert!(u64::from(w) * u64::from(h) <= MAX_PIXELS, "{width} × {height}: {w} × {h}");
            // Both axes shrank together: the aspect is kept to within a pixel's rounding.
            let kept = f64::from(w) / f64::from(h);
            assert!((kept - width / height).abs() / (width / height) < 0.01, "{kept}");
        }
        // A side that lands exactly on the cap is not rounded one pixel past it.
        let scale = png_scale(8192.0 / 3.0, 10.0, 4.0);
        assert!(pixel_size(8192.0 / 3.0, 10.0, scale).0 <= MAX_EDGE);
    }

    #[test]
    fn the_file_name_is_safe_in_a_header_and_keeps_the_title_in_full() {
        let header = disposition("Plans", "plans", Format::Svg);
        assert_eq!(
            header,
            "Content-Disposition: attachment; filename=\"Plans.svg\"; filename*=UTF-8''Plans.svg"
        );
        let header = disposition("Çalışma \"planı\"\r\nX-Evil: 1", "id", Format::Pdf);
        assert!(!header.contains('\r') && !header.contains('\n'), "{header}");
        assert!(header.contains("filename=\"_al__ma _plan____X-Evil_ 1.pdf\""), "{header}");
        assert!(header.contains("filename*=UTF-8''%C3%87al%C4%B1%C5%9Fma%20%22plan"), "{header}");
        // No title: the id; neither: a word.
        assert!(disposition("  ", "BMW 2020", Format::Png).contains("filename=\"BMW 2020.png\""));
        assert!(disposition("", "", Format::Png).contains("filename=\"board.png\""));
    }
}
