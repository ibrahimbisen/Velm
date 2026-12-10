//! SVG, PDF, CSV and the `.velm` backup — with a scope, and with the pictures.
//!
//! # The desktop's four, and what they do there
//!
//! - **SVG and PDF** (`export_vector`): `vellum_project::export::BoardExport` over the projection,
//!   text shaped as it is drawn, pictures from the blob store, `SvgOptions::default()` and
//!   `PdfOptions::new()`. **Scope follows the selection**: something selected exports that, which
//!   is what Miro does. A PDF is one page per frame and refuses a board without frames.
//! - **CSV** (`export_csv`): one row per item, `kind,x,y,width,height,rotation,text`.
//! - **Backup** (`export_backup`): the document's own bytes, `Board::to_bytes`, restorable with no
//!   database.
//!
//! All four come out of here the same way. What the browser adds is a dialog to say it in: the
//! scope is chosen rather than implied (the default is still the desktop's — the selection when
//! there is one), a background can be asked for, and a PDF can embed the bundled font.
//!
//! # Pictures, which a tab does not hold as bytes
//!
//! `ImageLayer` holds GPU textures, not files, so the page fetches the blobs an export needs —
//! [`velm_export_info`] names them, by running the very collection the export runs — and hands
//! each one in ([`velm_export_put_image`]). The bytes go into the file as they are, as on the
//! desktop: an SVG embeds the blob verbatim and a PDF passes a JPEG straight through. A picture a
//! PDF cannot carry (anything but JPEG and PNG) is decoded by the page and handed in as pixels
//! ([`velm_export_put_pixels`]); the desktop's PDF simply leaves those out.
//!
//! # The font, which the desktop does not embed
//!
//! The desktop's PDF sets its words in Helvetica, and Helvetica in a PDF is WinAnsi: every
//! character past U+00FF is written as `?`. A Turkish or Greek board comes out as question marks.
//! [`velm_export_info`] says when a scope holds such text (`wide_text`), and the dialog then
//! embeds Inter — the bundle, `BundledFonts` — which the writer already supports.
//!
//! # Words no PDF font here can set, and words whose face has not come yet (QA-12)
//!
//! Inter has no Arabic, Hebrew, CJK, Thai, Devanagari or emoji, and the writer sets a line
//! character by character, unshaped. So a PDF line the writer cannot set in its font is drawn
//! as a picture by the tab's own engine, where the writer would have set it
//! (`crate::glyphs::Pictured`): no box and no `?` in the file. And the faces those words need
//! come from velmd only when asked for: `web/export.js` asks first (`velm_export_glyphs`, in
//! `raster.rs`) and waits for them before calling [`velm_export_file`], so an SVG's and a
//! PDF's lines break and fit with the faces they will be read in.

use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::rc::Rc;

use serde::Deserialize;
use wasm_bindgen::prelude::*;

use vellum_doc::ItemKind;
use vellum_export::{FontSpec, ImageData, Scope};
use vellum_project::export::{BoardExport, BundledFonts, ExportAssets};
use vellum_scene::ItemId as SceneId;

use super::{BUSY, refusal};

thread_local! {
    /// Pictures handed in for the next export, by blob hash. Emptied by [`velm_export_clear`].
    static PICTURES: RefCell<HashMap<String, ImageData>> = RefCell::new(HashMap::new());
    /// Why the last [`velm_export_file`] produced nothing.
    static LAST_ERROR: RefCell<String> = const { RefCell::new(String::new()) };
    /// What the last PDF drew as pictures: `(lines, NO GLYPHs among them)`.
    static LAST_PICTURED: RefCell<(usize, usize)> = const { RefCell::new((0, 0)) };
}

/// What the last [`velm_export_file`] of a PDF drew itself (QA-12): `{"lines","boxes"}`, the
/// lines its writer could not set and the tab's engine drew as pictures, and the NO GLYPH boxes
/// among them (characters no face here maps). Zeros before any PDF. For a test harness and a
/// bug report: what a person is told comes from `velm_export_glyphs`, before the file is written.
#[wasm_bindgen]
pub fn velm_export_report() -> String {
    let (lines, boxes) = LAST_PICTURED.with(|last| *last.borrow());
    serde_json::json!({ "lines": lines, "boxes": boxes }).to_string()
}

/// The scene ids an export covers: `None` for the whole board, or the selection and everything
/// inside it.
///
/// Inside means **any depth**: a frame's contents, and the contents of a frame inside it.
/// `vellum_export::Scope::Selection` brings a selected frame's direct members only, so a nested
/// frame would arrive empty; the vector export is therefore handed this whole set, which makes
/// one definition of "the selection" for every format — a PNG, a PDF and a CSV of one selection
/// hold the same items.
pub(super) fn members(
    viewer: &crate::Viewer,
    scope: &str,
) -> Result<Option<HashSet<SceneId>>, String> {
    match scope {
        "" | "board" => Ok(None),
        "selection" => {
            let projection = &viewer.projection;
            let chosen: HashSet<SceneId> = viewer
                .edit
                .selection()
                .iter()
                .copied()
                .filter(|id| projection.get(*id).is_some())
                .collect();
            if chosen.is_empty() {
                return Err("Nothing is selected, so there is no selection to export.".to_owned());
            }
            let mut members = chosen.clone();
            for (id, projected) in projection.iter() {
                // Bounded, so a cycle in a damaged document cannot hang the tab.
                let mut parent = projected.parent;
                for _ in 0..256 {
                    let Some(up) = parent else { break };
                    if chosen.contains(&up) {
                        members.insert(*id);
                        break;
                    }
                    parent = projection.get(up).and_then(|above| above.parent);
                }
            }
            Ok(Some(members))
        }
        other => Err(format!("“{other}” is not a scope this export knows.")),
    }
}

/// What an export's scope holds, for the dialog to describe before anything is written.
///
/// `scope` is `"board"` or `"selection"`. Answers
/// `{"ok":true,"title","items","selected","frames","pictures":[hash…],"wide_text"}`:
///
/// - `selected` is the size of the current selection, whatever the scope — the dialog offers
///   "Selection" only when it is not zero.
/// - `frames` is how many pages a PDF of this scope would have.
/// - `pictures` is exactly the blobs an SVG or PDF of this scope will ask for, found by running
///   the export's own collection with a recorder in place of the pictures.
/// - `wide_text` is whether any words in scope have a character Helvetica cannot write.
#[wasm_bindgen]
pub fn velm_export_info(scope: &str) -> String {
    let Some(held) = crate::edit::viewer() else {
        return refusal("The board is not open yet.");
    };
    let Ok(viewer) = held.try_borrow() else {
        return refusal(BUSY);
    };
    let members = match members(&viewer, scope) {
        Ok(members) => members,
        Err(error) => return refusal(&error),
    };
    let projection = &viewer.projection;
    let in_scope = |id: &SceneId| members.as_ref().is_none_or(|members| members.contains(id));

    let mut items = 0usize;
    let mut frames = 0usize;
    let mut wide_text = false;
    for (id, projected) in projection.iter() {
        if !in_scope(id) {
            continue;
        }
        items += 1;
        if matches!(projected.item.kind, ItemKind::Frame { .. }) {
            frames += 1;
        }
        if !wide_text {
            wide_text = vellum_project::words::of(&projected.item.kind)
                .iter()
                .any(|words| words.chars().any(|c| u32::from(c) > 0xFF));
        }
    }

    let asked = Rc::new(RefCell::new(BTreeSet::new()));
    let empty = HashMap::new();
    let recorder = Assets {
        pictures: &empty,
        fonts: false,
        bundled: BundledFonts,
        asked: Some(Rc::clone(&asked)),
    };
    let source = BoardExport::<Assets<'_>>::new(projection, recorder, None);
    // Unshaped: which pictures a scope holds does not depend on where its lines break, and
    // shaping every block twice per export to find out would be the expensive half twice.
    let _ = vellum_export::Scene::collect(&source, &export_scope(members.as_ref()));
    let pictures: Vec<String> = asked.borrow().iter().cloned().collect();

    serde_json::json!({
        "ok": true,
        "title": viewer.board.title(),
        "items": items,
        "selected": viewer.edit.selection().len(),
        "frames": frames,
        "pictures": pictures,
        "wide_text": wide_text,
    })
    .to_string()
}

/// Hands in one picture's file, as the blob store holds it. Answers the media type it was read
/// as (`"image/png"`, …), or `""` when the bytes are not a picture this export can name.
///
/// The type is read from the bytes with the desktop's names (`vellum_io::media`), because a
/// blob store is content-addressed and keeps no type of its own.
#[wasm_bindgen]
pub fn velm_export_put_image(hash: &str, bytes: &[u8]) -> String {
    let media = vellum_io::media::sniff(bytes);
    if media == vellum_io::media::UNKNOWN {
        return String::new();
    }
    PICTURES.with(|held| {
        if let Ok(mut pictures) = held.try_borrow_mut() {
            pictures.insert(hash.to_owned(), ImageData::encoded(media, bytes));
        }
    });
    media.to_owned()
}

/// Hands in one picture as straight RGBA pixels — for a PDF, which carries only JPEG and PNG
/// files and pixels. Replaces whatever was handed in for `hash`. Answers `false` for pixels of
/// the wrong length.
#[wasm_bindgen]
pub fn velm_export_put_pixels(hash: &str, width: u32, height: u32, rgba: &[u8]) -> bool {
    let expected = u64::from(width) * u64::from(height) * 4;
    if width == 0 || height == 0 || rgba.len() as u64 != expected {
        return false;
    }
    PICTURES.with(|held| {
        held.try_borrow_mut().is_ok_and(|mut pictures| {
            pictures.insert(
                hash.to_owned(),
                ImageData::Rgba8 {
                    width,
                    height,
                    pixels: rgba.to_vec(),
                },
            );
            true
        })
    })
}

/// Forgets every picture handed in. The dialog calls it after each export, written or not:
/// a board's pictures can be hundreds of megabytes, and wasm memory is never given back.
#[wasm_bindgen]
pub fn velm_export_clear() {
    PICTURES.with(|held| {
        if let Ok(mut pictures) = held.try_borrow_mut() {
            *pictures = HashMap::new();
        }
    });
}

/// Why the last [`velm_export_file`] produced nothing, or `""`. `"busy"` means try again.
#[wasm_bindgen]
pub fn velm_export_error() -> String {
    LAST_ERROR.with(|error| error.borrow().clone())
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct FileOptions {
    /// `"svg"`, `"pdf"`, `"csv"` or `"velm"`.
    format: String,
    /// `"board"` or `"selection"`. A backup is always the whole document.
    scope: String,
    /// `"none"`, `"white"` or `"board"`. SVG and PDF only; the desktop's default is none.
    background: String,
    /// Embed the bundled font in a PDF.
    fonts: bool,
}

/// Writes one file. Empty on failure — [`velm_export_error`] says why.
///
/// `options` is `{"format","scope","background","fonts"}`. The pictures are whatever was handed
/// in since the last [`velm_export_clear`]; one that was not is a placeholder, as it is in a
/// desktop export whose blob is missing.
#[wasm_bindgen]
pub fn velm_export_file(options: &str) -> Vec<u8> {
    let outcome = write_file(options);
    let (bytes, error) = match outcome {
        Ok(bytes) => (bytes, String::new()),
        Err(error) => (Vec::new(), error),
    };
    LAST_ERROR.with(|slot| {
        if let Ok(mut slot) = slot.try_borrow_mut() {
            *slot = error;
        }
    });
    bytes
}

fn write_file(options: &str) -> Result<Vec<u8>, String> {
    let options: FileOptions = serde_json::from_str(options)
        .map_err(|error| format!("The export options could not be read: {error}"))?;
    let held = crate::edit::viewer().ok_or("The board is not open yet.")?;
    let mut viewer = held.try_borrow_mut().map_err(|_| BUSY.to_owned())?;

    match options.format.as_str() {
        // The whole document, history and all, as the desktop's backup writes it. No scope: a
        // backup of part of a board is not a backup.
        "velm" => viewer
            .board
            .to_bytes()
            .map_err(|error| format!("The board could not be written: {error}")),
        "csv" => {
            let members = members(&viewer, &options.scope)?;
            let projection = &viewer.projection;
            if projection.is_empty() {
                return Err("There is nothing on this board to export.".to_owned());
            }
            let text = vellum_io::sheet::spreadsheet_where(projection, |id| {
                members.as_ref().is_none_or(|members| members.contains(&id))
            });
            Ok(text.into_bytes())
        }
        "svg" | "pdf" => {
            let members = members(&viewer, &options.scope)?;
            let background = match options.background.as_str() {
                "" | "none" => None,
                "white" => Some(vellum_export::Color::WHITE),
                // The board's own colour as the light palette draws it: a vector export's items
                // are written in their document colours, which are the light theme's.
                "board" => Some(to_export_colour(crate::board::clear_colour(
                    &viewer.background,
                    vellum_project::theme::Theme::LIGHT.canvas,
                ))),
                other => return Err(format!("“{other}” is not a background this export knows.")),
            };
            let title = {
                let name = viewer.board.title();
                (!name.trim().is_empty()).then(|| name.trim().to_owned())
            };
            let crate::Viewer {
                projection, text, ..
            } = &mut *viewer;
            PICTURES.with(|held| {
                let pictures = held.try_borrow().map_err(|_| BUSY.to_owned())?;
                let assets = Assets {
                    pictures: &pictures,
                    fonts: options.fonts,
                    bundled: BundledFonts,
                    asked: None,
                };
                let mut source = BoardExport::<Assets<'_>>::new(projection, assets, title);
                source.load_images();
                // ⚠ `shape_text_with(.., runs::params_for)`, never `shape_text`: a tab's font
                // database is the bundle, so the bundled family is forced — trap 10's guard.
                source.shape_text_with(text.engine_mut(), vellum_project::runs::params_for);
                if options.format == "svg" {
                    let scene =
                        vellum_export::Scene::collect(&source, &export_scope(members.as_ref()))
                            .map_err(|error| sentence(&error))?;
                    let svg = vellum_export::svg::SvgOptions {
                        background,
                        ..Default::default()
                    };
                    // The face, then a generic fallback: without one, an SVG opened where the
                    // face is missing draws its words in the browser's default serif.
                    vellum_export::svg::write(&scene, &svg)
                        .map(|written| vellum_io::fonts::with_font_fallback(&written).into_bytes())
                        .map_err(|error| sentence(&error))
                } else {
                    let pdf = vellum_export::pdf::PdfOptions {
                        background,
                        ..vellum_export::pdf::PdfOptions::new()
                    };
                    // The lines the writer cannot set in its font, drawn by this tab's engine
                    // where they go (QA-12): no NO GLYPH box and no `?` in the file.
                    let page = pdf.page;
                    let only: Option<HashSet<vellum_export::ItemId>> = members
                        .as_ref()
                        .map(|members| members.iter().map(|id| vellum_export::ItemId(*id)).collect());
                    let pictured = crate::glyphs::Pictured::new(
                        &source,
                        text.engine_mut(),
                        only.as_ref(),
                        |frame| points_per_unit(page, frame),
                    );
                    text.forget_export_bitmaps();
                    LAST_PICTURED.with(|last| *last.borrow_mut() = (pictured.lines, pictured.boxes));
                    if pictured.lines > 0 {
                        log::info!(
                            "velm pdf: {} line(s) drawn as pictures, {} NO GLYPH(s) among them",
                            pictured.lines,
                            pictured.boxes
                        );
                    }
                    // A selection names its items by id, so it names their pictures too.
                    let mut scope = export_scope(members.as_ref());
                    if let (Scope::Selection(ids), Some(only)) = (&mut scope, only.as_ref()) {
                        ids.extend(pictured.pictures_of(only));
                    }
                    let scene = vellum_export::Scene::collect(&pictured, &scope)
                        .map_err(|error| sentence(&error))?;
                    vellum_export::pdf::write(&scene, &pdf).map_err(|error| sentence(&error))
                }
            })
        }
        other => Err(format!("“{other}” is not a format this export knows.")),
    }
}

/// The vector writers' scope for a set of members. See [`members`] for why the whole set goes in
/// rather than the bare selection.
fn export_scope(members: Option<&HashSet<SceneId>>) -> Scope {
    match members {
        None => Scope::Board,
        Some(members) => {
            let mut ids: Vec<SceneId> = members.iter().copied().collect();
            ids.sort_unstable();
            Scope::selection(ids.into_iter().map(vellum_export::ItemId))
        }
    }
}

/// Points per board unit on the page a frame `frame` becomes: `vellum_export::pdf`'s `PageMap`
/// rule, which a pictured line is drawn sharp enough for (`crate::glyphs::picture_scale`).
fn points_per_unit(page: vellum_export::pdf::PageSize, frame: vellum_export::Rect) -> f64 {
    match page {
        vellum_export::pdf::PageSize::FitLongestSide(points) => {
            let longest = frame.width.max(frame.height);
            if longest > 0.0 { points / longest } else { 1.0 }
        }
        vellum_export::pdf::PageSize::Fixed { points_per_unit } => points_per_unit.max(f64::EPSILON),
    }
}

/// An exporter's error as a sentence for the dialog: capitalised, full stop.
fn sentence(error: &vellum_export::ExportError) -> String {
    let text = error.to_string();
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => {
            let mut out: String = first.to_uppercase().chain(chars).collect();
            if !out.ends_with('.') {
                out.push('.');
            }
            out
        }
        None => "The export failed.".to_owned(),
    }
}

/// A renderer colour as the exporters' 8-bit one.
fn to_export_colour(colour: vellum_render::Rgba) -> vellum_export::Color {
    let byte = |channel: f32| (channel.clamp(0.0, 1.0) * 255.0).round() as u8;
    vellum_export::Color::rgba(
        byte(colour.r),
        byte(colour.g),
        byte(colour.b),
        byte(colour.a),
    )
}

/// The pictures the page handed in, the bundled font when asked for, and — for
/// [`velm_export_info`] — a note of every picture the export asked about.
struct Assets<'a> {
    pictures: &'a HashMap<String, ImageData>,
    fonts: bool,
    /// Held rather than made on each call: `font` lends out bytes for as long as `self` lives.
    bundled: BundledFonts,
    asked: Option<Rc<RefCell<BTreeSet<String>>>>,
}

impl ExportAssets for Assets<'_> {
    fn image(&self, asset_id: &str) -> Option<ImageData> {
        if let Some(asked) = &self.asked {
            asked.borrow_mut().insert(asset_id.to_owned());
        }
        self.pictures.get(asset_id).cloned()
    }

    fn font(&self, font: &FontSpec) -> Option<&[u8]> {
        if self.fonts {
            self.bundled.font(font)
        } else {
            None
        }
    }
}
