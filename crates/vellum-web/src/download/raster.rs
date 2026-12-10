//! PNG: the board drawn by its own renderer, one tile at a time, read back for the page to encode.
//!
//! # The desktop's export, and what is added to it
//!
//! `export_png` renders the whole board at one board unit per pixel through the screen's own
//! painter (`render_board`), capped at 8,192 a side and 20 megapixels, onto the canvas colour
//! with the board's grid. That is the default here, field for field. Three things are added,
//! because a person exporting from a browser asks for them and the desktop simply has no dialog
//! to ask in: a **scale** (a sharper picture of a small board), a **selection** scope, and a
//! **ground** — the board's own, white, or transparent. The caps apply to every one of them, in
//! `vellum_io::tiles`, which also keeps the picture's shape where the desktop letterboxes it.
//!
//! # Why tiles, and why the page drives them
//!
//! A tab's WebGPU allows textures of 8,192 a side and the board draws into a 4× multisampled
//! attachment — 20 bytes a pixel, 400 MB for the largest export in one piece. So the picture is
//! drawn [`TILE`] pixels at a time, each through its own camera, and **the page stitches the
//! rows** as it encodes them (`web/png.js`). Each tile is one synchronous draw followed by one
//! asynchronous read; the page sequences them, so no `RefCell` borrow is ever held across an
//! `await` (a frame borrowing the viewer during one would abort the tab).
//!
//! # Pictures
//!
//! The screen's picture textures are sized for the screen — demoted to a few hundred texels
//! when a picture is small on screen, or not loaded at all when it is off it. So for each tile
//! the page asks which pictures it draws and how large ([`velm_raster_tile_pictures`]), decodes
//! each at that size, and hands the pixels in ([`velm_raster_put_picture`]), which uploads them
//! at once. The draw ([`velm_raster_render`]) uses only those and removes them as soon as the
//! tile is submitted. ⚠ **Hand the pictures in and draw in the same task**: a screen frame in
//! between could evict an upload it did not mark. The draw checks, and answers `busy` — put the
//! pictures again and draw again — rather than drawing a card without its picture.
//!
//! The ceiling on one picture is [`PICTURE_CEILING`], the screen's own texture ceiling — the
//! desktop's export draws from the screen's textures, so it is never sharper than that either.
//!
//! # Memory
//!
//! Wasm memory never shrinks, so the peak of one export is the tab's footprint afterwards. A
//! [`TILE`] of 1,024 keeps the read-back to 4 MB, and the pictures to the ones one tile draws.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use wasm_bindgen::prelude::*;

use vellum_doc::ItemKind;
use vellum_io::tiles::{self, Limit, Plan};
use vellum_render::{DrawList, ImageSource, Rgba, TextureId, View};
use vellum_scene::{ItemId as SceneId, WorldRect};
use vellum_text::StyledText;

use super::paint::{self, Sheet};
use super::{BUSY, refusal};
use crate::glyphs::Needs;
use crate::theme_mode;

/// A tile's side, in pixels.
const TILE: u32 = 1024;

/// The largest a picture is uploaded at: `TextureBudget::default().max_dimension`, the ceiling
/// every texture on the screen — and therefore in the desktop's own export — lives under.
const PICTURE_CEILING: u32 = 2048;

/// What the board is drawn on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ground {
    /// The board's own colour and grid, in the current theme — the desktop's export.
    Board,
    /// White, no grid, the light palette: a picture for a document or a slide.
    White,
    /// Nothing, no grid, the light palette: a picture to place over something else.
    Transparent,
}

impl Ground {
    fn parse(word: &str) -> Option<Self> {
        match word {
            "" | "board" => Some(Self::Board),
            "white" => Some(Self::White),
            "transparent" => Some(Self::Transparent),
            _ => None,
        }
    }
}

/// One export in progress.
struct Job {
    plan: Plan,
    members: Option<HashSet<SceneId>>,
    ground: Ground,
    /// Pictures uploaded for the next tile, by blob hash.
    uploaded: HashMap<String, (TextureId, (u32, u32))>,
    /// The tile drawn last, waiting to be read.
    reading: Option<Reading>,
}

/// A tile the GPU has been asked to hand back.
struct Reading {
    buffer: wgpu::Buffer,
    done: futures_channel::oneshot::Receiver<Result<(), wgpu::BufferAsyncError>>,
    width: u32,
    height: u32,
    /// Bytes per row in `buffer`, padded to `COPY_BYTES_PER_ROW_ALIGNMENT`.
    stride: u32,
    /// The surface format is BGRA, so red and blue trade places on the way out.
    bgra: bool,
    /// Premultiplied pixels to straighten; otherwise every pixel is opaque.
    transparent: bool,
}

thread_local! {
    static JOB: RefCell<Option<Job>> = const { RefCell::new(None) };
}

/// Whether an export is under way with pictures it uploaded for its tiles: a hidden board
/// keeps its pictures while one is (`rest.rs`), or the tiles still to draw would lose them.
pub(crate) fn holds_pictures() -> bool {
    JOB.with(|slot| {
        slot.try_borrow().map_or(true, |held| held.as_ref().is_some_and(|job| !job.uploaded.is_empty()))
    })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Options {
    scope: String,
    scale: Option<f64>,
    background: String,
}

/// Plans a PNG: `{"scope":"board"|"selection","scale":1,"background":"board"|"white"|"transparent"}`.
///
/// Answers `{"ok":true,"width","height","tiles","columns","rows","tile":[w,h],"scale","asked",
/// "limited":"edge"|"area"|null}` — the picture this will make, before any of it is drawn, so
/// the dialog can show the size — or `{"ok":false,"error"}`. Replaces any export in progress.
#[wasm_bindgen]
pub fn velm_raster_plan(options: &str) -> String {
    let options: Options = match serde_json::from_str(options) {
        Ok(options) => options,
        Err(error) => return refusal(&format!("The export options could not be read: {error}")),
    };
    let Some(ground) = Ground::parse(&options.background) else {
        return refusal("That background is not one this export knows.");
    };
    velm_raster_end();

    let Some(held) = crate::edit::viewer() else {
        return refusal("The board is not open yet.");
    };
    let Ok(viewer) = held.try_borrow() else {
        return refusal(BUSY);
    };
    let members = match super::vector::members(&viewer, &options.scope) {
        Ok(members) => members,
        Err(error) => return refusal(&error),
    };
    let region = match &members {
        None => viewer.projection.content_bounds(),
        Some(members) => bounds_of(&viewer.projection, members),
    };
    drop(viewer);
    let Some(region) = region else {
        // The desktop's own sentence for the same moment.
        return refusal("There is nothing on this board to export.");
    };
    let plan = match tiles::plan(region, options.scale.unwrap_or(1.0), TILE) {
        Ok(plan) => plan,
        Err(error) => return refusal(&capitalised(&error.to_string())),
    };
    let answer = serde_json::json!({
        "ok": true,
        "width": plan.width,
        "height": plan.height,
        "tiles": plan.len(),
        "columns": plan.columns,
        "rows": plan.rows,
        "tile": [plan.tile.0, plan.tile.1],
        "scale": plan.zoom,
        "asked": plan.asked,
        "limited": match plan.limited {
            Some(Limit::Edge) => Some("edge"),
            Some(Limit::Area) => Some("area"),
            None => None,
        },
    })
    .to_string();
    JOB.with(|slot| {
        if let Ok(mut held) = slot.try_borrow_mut() {
            *held = Some(Job {
                plan,
                members,
                ground,
                uploaded: HashMap::new(),
                reading: None,
            });
        }
    });
    answer
}

/// The pictures tile `index` draws: `[{"hash","width","height","cover"}]`, sizes in pixels.
///
/// `width`/`height` are the picture's **box** on the export. The page decodes each blob so that
/// it covers that box — the smallest size that loses nothing — and never larger than the blob
/// itself or [`PICTURE_CEILING`]. `[]` when there is no export or the board is busy; the page
/// then draws the tile without pictures only if [`velm_raster_render`] also succeeds.
#[wasm_bindgen]
pub fn velm_raster_tile_pictures(index: u32) -> String {
    const NONE: &str = "[]";
    JOB.with(|slot| {
        let Ok(held) = slot.try_borrow() else {
            return NONE.to_owned();
        };
        let Some(job) = held.as_ref() else {
            return NONE.to_owned();
        };
        let Some(tile) = job.plan.tile(index) else {
            return NONE.to_owned();
        };
        let camera = job.plan.camera(&tile);
        let Some(viewer) = crate::edit::viewer() else {
            return NONE.to_owned();
        };
        let Ok(viewer) = viewer.try_borrow() else {
            return NONE.to_owned();
        };
        let wanted: Vec<serde_json::Value> =
            paint::pictures(&viewer, &camera, job.members.as_ref())
                .into_iter()
                .map(|picture| {
                    serde_json::json!({
                        "hash": picture.hash,
                        "width": picture.width.ceil(),
                        "height": picture.height.ceil(),
                        "cover": picture.cover,
                    })
                })
                .collect();
        serde_json::Value::Array(wanted).to_string()
    })
}

/// Uploads one picture for the next tile: straight (not premultiplied) RGBA, `width × height`.
///
/// Answers `false` for pixels of the wrong length, no export in progress, or a busy board — and
/// the page then leaves that picture out of the tile rather than drawing a stale one.
#[wasm_bindgen]
pub fn velm_raster_put_picture(hash: &str, width: u32, height: u32, rgba: &[u8]) -> bool {
    let expected = u64::from(width) * u64::from(height) * 4;
    if width == 0 || height == 0 || rgba.len() as u64 != expected {
        log::warn!(
            "velm png: picture {hash} is {} bytes, not {width}x{height}",
            rgba.len()
        );
        return false;
    }
    JOB.with(|slot| {
        let Ok(mut held) = slot.try_borrow_mut() else {
            return false;
        };
        let Some(job) = held.as_mut() else {
            return false;
        };
        let Some(viewer) = crate::edit::viewer() else {
            return false;
        };
        let Ok(mut viewer) = viewer.try_borrow_mut() else {
            return false;
        };
        let crate::Viewer {
            device,
            queue,
            renderer,
            ..
        } = &mut *viewer;
        let textures = renderer.textures_mut();
        let image = ImageSource::new(width, height, rgba);
        match textures.upload_within(device, queue, &image, PICTURE_CEILING) {
            Ok(id) => {
                if let Some((old, _)) = job.uploaded.insert(hash.to_owned(), (id, (width, height)))
                {
                    textures.remove(old);
                }
                true
            }
            Err(error) => {
                log::warn!("velm png: picture {hash} could not be uploaded: {error}");
                false
            }
        }
    })
}

/// Draws tile `index` and asks the GPU for it. Answers `""` when the read is under way, or a
/// sentence. `"busy"` means try again next frame, handing the pictures in again first: a frame
/// held the board, or a picture handed in for this tile was evicted before it could be drawn.
///
/// Removes the tile's pictures once the draw is submitted, whatever happened.
#[wasm_bindgen]
pub fn velm_raster_render(index: u32) -> String {
    JOB.with(|slot| {
        let Ok(mut held) = slot.try_borrow_mut() else {
            return BUSY.to_owned();
        };
        let Some(job) = held.as_mut() else {
            return "No export is being drawn.".to_owned();
        };
        let Some(tile) = job.plan.tile(index) else {
            return format!("There is no tile {index}.");
        };
        let Some(viewer) = crate::edit::viewer() else {
            return "The board is not open.".to_owned();
        };
        let Ok(mut viewer) = viewer.try_borrow_mut() else {
            return BUSY.to_owned();
        };

        let lost: Vec<String> = job
            .uploaded
            .iter()
            .filter(|(_, (id, _))| !viewer.renderer.textures().contains(*id))
            .map(|(hash, _)| hash.clone())
            .collect();
        let outcome = if lost.is_empty() {
            draw(&mut viewer, job, &tile).map(|reading| job.reading = Some(reading))
        } else {
            // Answered as `busy`, the page's one word for "hand the pictures in again and draw
            // again": it puts every picture again on each attempt, so nothing else is needed.
            log::warn!(
                "velm png: {} picture(s) left the GPU before tile {index} was drawn",
                lost.len()
            );
            Err(BUSY.to_owned())
        };
        for (_, (id, _)) in job.uploaded.drain() {
            viewer.renderer.textures_mut().remove(id);
        }
        match outcome {
            Ok(()) => String::new(),
            Err(error) => error,
        }
    })
}

/// The tile [`velm_raster_render`] drew, as straight RGBA, `width × height × 4` bytes.
///
/// Rejects when nothing was drawn or the GPU declined to hand the pixels back.
#[wasm_bindgen]
pub async fn velm_raster_read() -> Result<js_sys::Uint8Array, JsValue> {
    let reading = JOB
        .with(|slot| {
            slot.try_borrow_mut()
                .ok()
                .and_then(|mut held| held.as_mut()?.reading.take())
        })
        .ok_or_else(|| JsValue::from_str("No tile is waiting to be read."))?;
    let pixels = reading
        .finish()
        .await
        .map_err(|error| JsValue::from_str(&error))?;
    Ok(js_sys::Uint8Array::from(pixels.as_slice()))
}

/// Ends the export: forgets the plan and takes back any picture still uploaded. Safe to repeat.
#[wasm_bindgen]
pub fn velm_raster_end() {
    let job = JOB.with(|slot| slot.try_borrow_mut().ok().and_then(|mut held| held.take()));
    let Some(mut job) = job else { return };
    // A tile drawn and never read (a cancelled export): its buffer goes back to the GPU now,
    // not when the garbage collector reaches it.
    if let Some(reading) = job.reading.take() {
        reading.buffer.destroy();
    }
    if job.uploaded.is_empty() {
        return;
    }
    let Some(viewer) = crate::edit::viewer() else {
        return;
    };
    let Ok(mut viewer) = viewer.try_borrow_mut() else {
        // Not leaked for good: an unmarked texture is the first thing the screen's budget takes.
        log::warn!(
            "velm png: a frame held the board; {} picture(s) left to the budget",
            job.uploaded.len()
        );
        return;
    };
    for (_, (id, _)) in job.uploaded.drain() {
        viewer.renderer.textures_mut().remove(id);
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct GlyphOptions {
    /// `"board"` or `"selection"`, as the export's own.
    scope: String,
    /// `"png"`, `"svg"` or `"pdf"`: which words the export sets, and how.
    format: String,
    /// Ask for the faces the words need (`true`), or look at what is here (`false`).
    ask: bool,
}

/// What an export's words need from the machine's fonts, before it is written (QA-12).
///
/// `options` is `{"scope","format","ask"}`. The walk is the export's own, over its **whole**
/// scope, not over what is on screen: for a PNG, `paint`'s — every widget laid out afresh
/// through `text.shaper()` (a table's cells, a mind map's nodes, a kanban's cards, a chart's
/// categories and series, which it measures and nothing draws), each widget label, card block
/// and item's words; for an SVG or a PDF, `BoardExport::shape_text_with`'s — every item's words
/// but a frame's title, as runs and, for a PDF's pictured lines (`crate::glyphs`), plain.
///
/// - With `ask`, every face those words need and no face here has is asked for, as the canvas
///   asks (`web/fonts.js` takes the requests). `web/export.js` then waits for the font loop to
///   settle before it draws.
/// - Without, nothing is asked: the answer's `boxes` are the characters that would still come
///   out as NO GLYPH boxes — no face here maps them — read in their own words.
///
/// Answers `{"ok":true,"texts","wanted","asked","boxes"}`: `wanted` the characters some block
/// lacks the desktop's face for (`""` for a board of Latin words: nothing to wait for), `asked`
/// whether a request went out that had not before. Or `{"ok":false,"error"}`, `"busy"` while a
/// frame holds the board.
#[wasm_bindgen]
pub fn velm_export_glyphs(options: &str) -> String {
    let options: GlyphOptions = match serde_json::from_str(options) {
        Ok(options) => options,
        Err(error) => return refusal(&format!("The export options could not be read: {error}")),
    };
    let vector = match options.format.as_str() {
        "" | "png" => false,
        "svg" | "pdf" => true,
        other => return refusal(&format!("“{other}” is not a format this export knows.")),
    };
    let Some(held) = crate::edit::viewer() else {
        return refusal("The board is not open yet.");
    };
    let Ok(mut viewer) = held.try_borrow_mut() else {
        return refusal(BUSY);
    };
    let members = match super::vector::members(&viewer, &options.scope) {
        Ok(members) => members,
        Err(error) => return refusal(&error),
    };
    let needs = if vector {
        vector_needs(&mut viewer, members.as_ref(), options.format == "pdf", options.ask)
    } else {
        picture_needs(&mut viewer, members.as_ref(), options.ask)
    };
    serde_json::json!({
        "ok": true,
        "texts": needs.texts,
        "wanted": needs.wanted_chars(),
        "asked": needs.asked,
        "boxes": needs.box_chars(),
    })
    .to_string()
}

/// The words a PNG of `members` draws or measures: [`paint`]'s two loops, over every member
/// rather than one tile's. ⚠ The same arms as `paint`'s, which mirrors `Viewer::frame`: a new
/// source of words there is a new line here.
fn picture_needs(
    viewer: &mut crate::Viewer,
    members: Option<&HashSet<SceneId>>,
    ask: bool,
) -> Needs {
    let palette = theme_mode::theme();
    let crate::Viewer { projection, text, widgets, camera, .. } = viewer;
    // Layout does not depend on it (`WidgetLayer::push` draws with it, and that is discarded).
    let camera = &*camera;
    let mut ids: Vec<SceneId> = projection
        .iter()
        .map(|(id, _)| *id)
        .filter(|id| members.is_none_or(|members| members.contains(id)))
        .collect();
    ids.sort_unstable();
    if ask {
        // Every widget measured afresh, so each label asks — a cached layout measured while a
        // request for its face failed would never ask again. The screen lays its own out again
        // on the next frame, as it does when a face arrives.
        widgets.retain_visible(&[]);
    }
    // `push` draws as it lays out; what it draws here is thrown away.
    let mut scratch = DrawList::new();
    let board = scratch.view(View::board(camera));
    scratch.use_view(board);
    let check = !ask;
    let mut needs = Needs::default();
    for id in ids {
        let Some(projected) = projection.get(id) else { continue };
        if vellum_project::frame::clipped_by_frame(projected, projection) {
            continue;
        }
        let kind = &projected.item.kind;
        if matches!(
            kind,
            ItemKind::Table { .. } | ItemKind::Chart { .. } | ItemKind::MindMap { .. } | ItemKind::Kanban { .. }
        ) {
            // Measures every label with `text.shaper()`, which asks for its faces.
            widgets.push(&mut scratch, camera, id, projection, &palette, text.shaper());
            for label in widgets.text_slots(id, projection, &palette) {
                text.export_needs(&mut needs, &label.text, ask, check);
            }
            if matches!(kind, ItemKind::Chart { .. }) {
                // Measured and never drawn (`WidgetLayer::text_slots`): a chart's marks are
                // placed around its words' widths, so their faces are asked for and waited on,
                // but no box of theirs is in any picture, so none is counted.
                for word in vellum_project::words::of(kind) {
                    text.export_needs(&mut needs, &StyledText::plain(word), ask, false);
                }
            }
        }
        for block in crate::card::blocks(projected, palette.text, palette.text_muted) {
            text.export_needs(&mut needs, &block.text, ask, check);
        }
        if let Some(styled) = kind.text()
            && crate::layout::text_slot(projected, palette.text, palette.text_muted).is_some()
        {
            text.export_needs(&mut needs, &vellum_project::runs::convert(styled), ask, check);
        }
    }
    needs
}

/// The words an SVG or a PDF of `members` sets: `BoardExport::shape_text_with`'s, every item's
/// but a frame's title (the SVG names its family and the viewer sets it), as runs; and for a
/// `pdf`, plain too, as its pictured lines are drawn (`vellum_project::pictured::lay_line`: one
/// regular span a line, `vellum-project`'s `shaped_block`).
fn vector_needs(
    viewer: &mut crate::Viewer,
    members: Option<&HashSet<SceneId>>,
    pdf: bool,
    ask: bool,
) -> Needs {
    let crate::Viewer { projection, text, .. } = viewer;
    let mut items: Vec<(SceneId, &vellum_doc::StyledText)> = projection
        .iter()
        .filter(|(id, _)| members.is_none_or(|members| members.contains(*id)))
        .filter(|(_, projected)| !matches!(projected.item.kind, ItemKind::Frame { .. }))
        .filter_map(|(id, projected)| Some((*id, projected.item.kind.text()?)))
        .filter(|(_, words)| !words.is_empty())
        .collect();
    items.sort_unstable_by_key(|(id, _)| *id);
    let check = !ask;
    let mut needs = Needs::default();
    for (_, words) in items {
        text.export_needs(&mut needs, &vellum_project::runs::convert(words), ask, check);
        if pdf {
            text.export_needs(&mut needs, &StyledText::plain(words.to_plain()), ask, check);
        }
    }
    needs
}

/// The union of the members' bounds — a selection's extent.
fn bounds_of(
    projection: &vellum_project::project::Projection,
    members: &HashSet<SceneId>,
) -> Option<WorldRect> {
    let mut extent: Option<WorldRect> = None;
    for id in members {
        let Some(projected) = projection.get(*id) else {
            continue;
        };
        let bounds = projected.bounds;
        extent = Some(match extent {
            None => bounds,
            Some(so_far) => WorldRect {
                min: vellum_scene::WorldPoint::new(
                    so_far.min.x.min(bounds.min.x),
                    so_far.min.y.min(bounds.min.y),
                ),
                max: vellum_scene::WorldPoint::new(
                    so_far.max.x.max(bounds.max.x),
                    so_far.max.y.max(bounds.max.y),
                ),
            },
        });
    }
    extent
}

/// `PlanError`'s sentences start in lower case so they read inside another sentence; the dialog
/// shows them on their own.
fn capitalised(sentence: &str) -> String {
    let mut chars = sentence.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect::<String>() + ".",
        None => String::new(),
    }
}

/// Draws one tile into an offscreen target and starts the read. The viewer is borrowed for the
/// duration and released before anything is awaited.
fn draw(viewer: &mut crate::Viewer, job: &Job, tile: &tiles::Tile) -> Result<Reading, String> {
    let format = viewer.config.format;
    let bgra = match format {
        wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb => true,
        wgpu::TextureFormat::Rgba8Unorm | wgpu::TextureFormat::Rgba8UnormSrgb => false,
        other => {
            return Err(format!(
                "This browser draws the board as {other:?}, which a PNG export cannot read back yet."
            ));
        }
    };
    let camera = job.plan.camera(tile);
    let (tile_width, tile_height) = job.plan.tile;

    // The ground, and the palette that goes with it. A white or transparent picture is for a
    // document, so it is drawn in the light palette whatever the screen is showing; the board's
    // own ground is the desktop's export, in the theme the board is being looked at in.
    let saved_mode = theme_mode::mode();
    let saved_canvas = theme_mode::canvas();
    if job.ground != Ground::Board {
        theme_mode::set_mode(theme_mode::Mode::Light);
    }
    let canvas = match job.ground {
        Ground::Board => crate::clear_for(&viewer.background),
        Ground::White => Rgba::WHITE,
        Ground::Transparent => Rgba::TRANSPARENT,
    };
    theme_mode::note_canvas(canvas);

    // Only the glyph atlas starts a new frame. `TextureManager::begin_frame` is left to the
    // screen: advancing it would let this draw decide the detail of textures it never drew.
    viewer.renderer.atlas_mut().begin_frame();
    let list = paint::paint(
        viewer,
        &Sheet {
            camera: &camera,
            members: job.members.as_ref(),
            pictures: &job.uploaded,
            canvas,
            grid: job.ground == Ground::Board,
            picture: (job.plan.width, job.plan.height),
        },
    );
    theme_mode::set_mode(saved_mode);
    theme_mode::note_canvas(saved_canvas);

    let crate::Viewer {
        device,
        queue,
        renderer,
        ..
    } = viewer;
    renderer.prepare(device, queue, &list);

    let target = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("velm-export-tile"),
        size: wgpu::Extent3d {
            width: tile_width,
            height: tile_height,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        // ⚠ The surface's format, because the renderer's pipelines were built for it and WebGPU
        // rejects a pass whose attachment does not match — `begin_self_check` learnt this.
        format,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let view = target.create_view(&wgpu::TextureViewDescriptor::default());
    let msaa = crate::Msaa::new(device, format, tile_width, tile_height);
    let clear = if job.ground == Ground::Transparent {
        wgpu::Color::TRANSPARENT
    } else {
        vellum_project::theme::clear_color(canvas)
    };

    let stride = (tile.width * 4).div_ceil(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT)
        * wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
    let buffer = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("velm-export-read"),
        size: u64::from(stride) * u64::from(tile.height),
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
        label: Some("velm-export"),
    });
    {
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("velm-export-tile"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &msaa.view,
                resolve_target: Some(&view),
                depth_slice: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(clear),
                    store: wgpu::StoreOp::Discard,
                },
            })],
            depth_stencil_attachment: None,
            timestamp_writes: None,
            occlusion_query_set: None,
            ..Default::default()
        });
        renderer.draw(&mut pass);
    }
    // Only the part of the tile inside the picture; the rest was drawn and is not wanted.
    encoder.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo {
            texture: &target,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        wgpu::TexelCopyBufferInfo {
            buffer: &buffer,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(stride),
                rows_per_image: Some(tile.height),
            },
        },
        wgpu::Extent3d {
            width: tile.width,
            height: tile.height,
            depth_or_array_layers: 1,
        },
    );
    queue.submit(Some(encoder.finish()));
    // Destroyed once submitted (`destroy` waits for the GPU): dropped, each tile's 4 MB target
    // and 16 MB of samples stayed on the GPU until the page's garbage collector reached them.
    target.destroy();
    msaa.destroy();

    let (send, done) = futures_channel::oneshot::channel();
    buffer
        .slice(..)
        .map_async(wgpu::MapMode::Read, move |result| {
            let _ = send.send(result);
        });
    Ok(Reading {
        buffer,
        done,
        width: tile.width,
        height: tile.height,
        stride,
        bgra,
        transparent: job.ground == Ground::Transparent,
    })
}

impl Reading {
    /// Waits for the GPU, then repacks the rows as straight RGBA.
    async fn finish(self) -> Result<Vec<u8>, String> {
        let Self { buffer, done, width, height, stride, bgra, transparent } = self;
        let pixels = match done.await {
            Ok(Ok(())) => repack(&buffer, width, height, stride, bgra, transparent),
            Ok(Err(error)) => Err(format!("The GPU declined to hand the picture back: {error}")),
            Err(_) => Err("The GPU never handed the picture back.".to_owned()),
        };
        // ⚠ Destroyed, not dropped: on the web a dropped buffer stays on the GPU until the
        // page's garbage collector reaches its handle — 4 MB for every tile of an export.
        buffer.destroy();
        pixels
    }
}

/// The mapped rows of `buffer` as straight RGBA, `width` × `height`, `stride` bytes a row.
fn repack(
    buffer: &wgpu::Buffer,
    width: u32,
    height: u32,
    stride: u32,
    bgra: bool,
    transparent: bool,
) -> Result<Vec<u8>, String> {
    let mapped = buffer
        .slice(..)
        .get_mapped_range()
        .map_err(|error| format!("The picture could not be read: {error:?}"))?;
    let row = (width * 4) as usize;
    let mut pixels = Vec::with_capacity(row * height as usize);
    for y in 0..height as usize {
        let start = y * stride as usize;
        let Some(source) = mapped.get(start..start + row) else {
            return Err("The picture came back shorter than it was drawn.".to_owned());
        };
        for pixel in source.chunks_exact(4) {
            let (r, g, b, a) = if bgra {
                (pixel[2], pixel[1], pixel[0], pixel[3])
            } else {
                (pixel[0], pixel[1], pixel[2], pixel[3])
            };
            if transparent {
                pixels.extend_from_slice(&straighten(r, g, b, a));
            } else {
                // Opaque by construction — cleared opaque and blended over it — so the alpha
                // is written as exactly opaque rather than trusted to have stayed at 255.
                pixels.extend_from_slice(&[r, g, b, 255]);
            }
        }
    }
    Ok(pixels)
}

/// Premultiplied to straight alpha, rounding to nearest. PNG stores straight alpha; the board is
/// drawn premultiplied.
fn straighten(r: u8, g: u8, b: u8, a: u8) -> [u8; 4] {
    if a == 0 {
        return [0, 0, 0, 0];
    }
    if a == 255 {
        return [r, g, b, 255];
    }
    let up = |c: u8| -> u8 {
        let value = (u32::from(c) * 255 + u32::from(a) / 2) / u32::from(a);
        value.min(255) as u8
    };
    [up(r), up(g), up(b), a]
}
