//! Finding your way round a board in a tab: the minimap, the start view, presentation mode,
//! and the few facts the command palette and *About* need from the module.
//!
//! Each export is the last hop of a desktop feature, ported from `vellum-app`:
//!
//! | Desktop | Here | Page |
//! |---|---|---|
//! | `draw.rs` `push_minimap`, `app.rs` `minimap_rect` | [`velm_minimap_pixels`], [`velm_minimap_view`], [`velm_minimap_go`] | `web/minimap.js` |
//! | `actions.rs` `set_start_view` / `go_to_start_view` | `camera_report` (lib.rs) to read, [`velm_camera_set`] to go | `web/startview.js` |
//! | `actions.rs` `frame_deck` / `show_slide` / `advance_slide` | [`velm_present_deck`], [`velm_present_show`] | `web/present.js` |
//! | `actions.rs` `about` | [`velm_version`] | `web/palette.js` |
//! | `actions.rs` `fetch_link_previews` (*Fill in link cards*) | [`velm_link_targets`] | `web/board-extras.js` |
//!
//! The arithmetic lives in two pure modules, [`minimap`] and [`deck`], that `tests/navigate.rs`
//! runs natively; what is here only reads the viewer and moves its camera.
//!
//! # The rules every export here keeps
//!
//! - **The viewer through `try_borrow`/`try_borrow_mut`, never a panic.** These run from DOM
//!   listeners and a `requestAnimationFrame` poll; `panic = "abort"` makes a panic the tab
//!   dying. A frame holding the viewer answers `"busy"` (or an empty picture) and the page asks
//!   again on its next frame.
//! - **Nothing here writes the document.** A camera move is not an edit — the desktop keeps the
//!   start view beside the boards for exactly that reason (`vellum-app` library.rs) — so there
//!   is no `after_edit` and nothing is pushed.

use wasm_bindgen::prelude::*;

use vellum_doc::ItemKind;
use vellum_project::project::swatch;
use vellum_scene::{ScreenPoint, WorldPoint, WorldRect};

use crate::{VIEWER, device_ratio, theme_mode, view};

mod deck;
mod minimap;

/// The camera's visible rectangle stays at least this big on the map, in CSS pixels — the
/// desktop's `.max(2.0)` in points.
const MIN_VIEWPORT_ON_MAP: f64 = 2.0;

/// The largest map picture this will paint, per side, in device pixels. The panel is 200 × 132
/// CSS pixels; this leaves room for a 4x screen and refuses a page asking for something absurd.
const MAX_MAP_SIDE: u32 = 1024;

fn content_of(rect: WorldRect) -> [f64; 4] {
    [rect.min.x, rect.min.y, rect.max.x, rect.max.y]
}

/// A stamp that changes whenever the map's picture would: the projection's generation (bumped
/// by every rebuild — an edit, an undo, a sync from elsewhere), its size, the content bounds
/// (a drag widens them without a rebuild), the theme and the accent. `"none"` before boot,
/// `"busy"` while a frame holds the viewer. The page repaints the picture only when this moves,
/// and while a gesture is in flight (a drag moves items without a rebuild).
#[wasm_bindgen]
pub fn velm_minimap_stamp() -> String {
    VIEWER.with(|slot| match slot.borrow().as_ref() {
        Some(held) => match held.try_borrow() {
            Ok(viewer) => {
                let content = viewer
                    .projection
                    .content_bounds()
                    .map_or([0.0; 4], content_of)
                    .map(|v| format!("{v:.1}"))
                    .join(",");
                format!(
                    "{}:{}:{content}:{}:{}",
                    viewer.projection.generation(),
                    viewer.projection.len(),
                    theme_mode::mode().name(),
                    theme_mode::to_hex(theme_mode::theme().accent),
                )
            }
            Err(_) => "busy".to_owned(),
        },
        None => "none".to_owned(),
    })
}

/// The map's picture at `width` × `height` **device** pixels, for a panel `css_width` CSS
/// pixels wide (so the inset is the desktop's 6 points at any density): RGBA8, straight alpha,
/// transparent where the board is empty — the page draws the panel under it. Empty when there
/// is no board yet, nothing on it, or a frame holds the viewer (the page asks again).
#[wasm_bindgen]
pub fn velm_minimap_pixels(width: u32, height: u32, css_width: f64) -> Vec<u8> {
    if width == 0 || height == 0 || width > MAX_MAP_SIDE || height > MAX_MAP_SIDE {
        return Vec::new();
    }
    let Some(held) = VIEWER.with(|slot| slot.borrow().clone()) else { return Vec::new() };
    let Ok(viewer) = held.try_borrow() else { return Vec::new() };
    let Some(content) = viewer.projection.content_bounds().map(content_of) else {
        return Vec::new();
    };
    let ratio = if css_width > 0.0 && css_width.is_finite() {
        f64::from(width) / css_width
    } else {
        1.0
    };
    // The layout in CSS pixels (the desktop's inset is in points), then scaled to the picture.
    let Some(css) = minimap::layout(content, f64::from(width) / ratio, f64::from(height) / ratio)
    else {
        return Vec::new();
    };
    let layout = minimap::Layout {
        scale: css.scale * ratio,
        offset: [css.offset[0] * ratio, css.offset[1] * ratio],
        origin: css.origin,
    };
    let theme = theme_mode::theme();
    let mut items: Vec<minimap::MapItem> = viewer
        .projection
        .iter()
        .map(|(_, projected)| {
            let mut colour = swatch(projected, theme);
            // An explicit ink on a dark board is drawn legibly on the canvas (QA-3); the map says
            // the same thing the canvas does.
            if matches!(projected.item.kind, ItemKind::Ink { .. } | ItemKind::Connector { .. }) {
                colour = theme_mode::on_canvas(colour);
            }
            minimap::MapItem {
                bounds: content_of(projected.bounds),
                rgba: [colour.r, colour.g, colour.b, colour.a],
                z: projected.z,
            }
        })
        .collect();
    drop(viewer);
    minimap::rasterise(&mut items, &layout, width as usize, height as usize)
}

/// Where things are on a `width` × `height` CSS-pixel map, as JSON: `{"content": [x0, y0, x1,
/// y1], "view": [x, y, w, h]}` — the board's content in world units and the camera's visible
/// rectangle in map pixels. `"none"` for no board or nothing on it, `"busy"` while a frame holds
/// the viewer. Cheap: the page asks once a frame while the map is open.
#[wasm_bindgen]
pub fn velm_minimap_view(width: f64, height: f64) -> String {
    VIEWER.with(|slot| match slot.borrow().as_ref() {
        Some(held) => match held.try_borrow() {
            Ok(viewer) => {
                let Some(content) = viewer.projection.content_bounds().map(content_of) else {
                    return "none".to_owned();
                };
                let Some(layout) = minimap::layout(content, width, height) else {
                    return "none".to_owned();
                };
                let visible = content_of(viewer.camera.visible_world_rect());
                let rect = minimap::viewport_rect(&layout, visible, MIN_VIEWPORT_ON_MAP);
                serde_json::json!({ "content": content, "view": rect }).to_string()
            }
            Err(_) => "busy".to_owned(),
        },
        None => "none".to_owned(),
    })
}

/// Centre the camera on the board point under `(map_x, map_y)` of a `width` × `height`
/// CSS-pixel map, keeping the zoom. `"ok"`, `"busy"` (ask again next frame) or `"none"`.
#[wasm_bindgen]
pub fn velm_minimap_go(map_x: f64, map_y: f64, width: f64, height: f64) -> String {
    if !(map_x.is_finite() && map_y.is_finite()) {
        return "none".to_owned();
    }
    let Some(held) = VIEWER.with(|slot| slot.borrow().clone()) else { return "none".to_owned() };
    let Ok(mut viewer) = held.try_borrow_mut() else { return "busy".to_owned() };
    let Some(content) = viewer.projection.content_bounds().map(content_of) else {
        return "none".to_owned();
    };
    let Some(layout) = minimap::layout(content, width, height) else { return "none".to_owned() };
    let [x, y] = minimap::to_world(&layout, content, map_x, map_y);
    viewer.camera.set_center(WorldPoint::new(x, y));
    "ok".to_owned()
}

/// Put the camera at `(x, y)` (world units, its centre) and `zoom` (**device** pixels per world
/// unit, what `camera_report`'s first field reads and the desktop's start view stores),
/// clamped to the camera's own range: *Go to start view*. `"ok"`, `"busy"`, `"none"` before
/// boot, or `"bad"` for a value that is not a camera.
#[wasm_bindgen]
pub fn velm_camera_set(x: f64, y: f64, zoom: f64) -> String {
    if !(x.is_finite() && y.is_finite() && zoom.is_finite() && zoom > 0.0) {
        return "bad".to_owned();
    }
    let Some(held) = VIEWER.with(|slot| slot.borrow().clone()) else { return "none".to_owned() };
    let Ok(mut viewer) = held.try_borrow_mut() else { return "busy".to_owned() };
    // The desktop's `go_to_start_view`: the centre first, then the zoom about the viewport's
    // middle — which is where the centre now is, so the centre stays put.
    viewer.camera.set_center(WorldPoint::new(x, y));
    let size = viewer.camera.viewport();
    viewer
        .camera
        .set_zoom_about(zoom, ScreenPoint::new(size.width / 2.0, size.height / 2.0));
    "ok".to_owned()
}

/// The board's frames in presentation order, as JSON: `[{"scene": n, "item": "42@7",
/// "title": "…", "rect": [x, y, w, h]}, …]` (`rect` in world units, before rotation). `[]` for a
/// board with no frames, `"busy"` while a frame holds the viewer, `"none"` before boot.
#[wasm_bindgen]
pub fn velm_present_deck() -> String {
    VIEWER.with(|slot| match slot.borrow().as_ref() {
        Some(held) => match held.try_borrow() {
            Ok(viewer) => {
                let slides = deck::order(
                    viewer
                        .projection
                        .iter()
                        .filter_map(|(scene, projected)| match &projected.item.kind {
                            ItemKind::Frame { order, .. } => Some(deck::Slide {
                                order: *order,
                                z: projected.z,
                                scene: *scene,
                            }),
                            _ => None,
                        })
                        .collect(),
                );
                let rows: Vec<serde_json::Value> = slides
                    .iter()
                    .filter_map(|slide| {
                        let projected = viewer.projection.get(slide.scene)?;
                        let (origin, (w, h)) = projected.rect();
                        let title = match &projected.item.kind {
                            ItemKind::Frame { title, .. } => title.to_plain(),
                            _ => String::new(),
                        };
                        Some(serde_json::json!({
                            "scene": slide.scene,
                            "item": projected.doc_id.to_string(),
                            "title": title,
                            "rect": [origin.x, origin.y, w, h],
                        }))
                    })
                    .collect();
                serde_json::Value::Array(rows).to_string()
            }
            Err(_) => "busy".to_owned(),
        },
        None => "none".to_owned(),
    })
}

/// Put slide `scene` on screen: the frame's own rectangle (not its contents — a sticky hanging
/// over the edge does not change what the slide is), fitted to the **whole** canvas with the
/// desktop's 2% margin, since the chrome stands down while presenting. The rectangle is read
/// now, so a frame moved or resized by a sync mid-presentation is shown where it is.
/// `"ok"`, `"busy"`, `"missing"` (the frame has gone), or `"none"` before boot.
#[wasm_bindgen]
pub fn velm_present_show(scene: f64) -> String {
    if !(scene.is_finite() && scene >= 0.0) {
        return "missing".to_owned();
    }
    let Some(held) = VIEWER.with(|slot| slot.borrow().clone()) else { return "none".to_owned() };
    let Ok(mut viewer) = held.try_borrow_mut() else { return "busy".to_owned() };
    let Some(projected) = viewer.projection.get(scene as u64) else {
        return "missing".to_owned();
    };
    if !matches!(projected.item.kind, ItemKind::Frame { .. }) {
        return "missing".to_owned();
    }
    let (origin, (w, h)) = projected.rect();
    let rect = WorldRect::from_corners(origin, WorldPoint::new(origin.x + w, origin.y + h));
    view::fit(&mut viewer.camera, rect, 0.0, crate::FIT_MARGIN);
    "ok".to_owned()
}

/// *Fill in link cards*' scope, as JSON: `{"cards": n, "wants": [{"doc","url","image"}]}` —
/// the link cards in the selection, or on the whole board when nothing is selected (the
/// desktop's `fetch_link_previews`), `cards` counting every one with a web address and `wants`
/// the ones that still lack a name, an icon or a picture their mode draws (`caret::links::wants`,
/// the rule the on-screen fill uses). Unlike `velm_link_wants` it is not limited to what is on
/// screen: the command is how a person asks for the cards they cannot see. `"busy"` while a
/// frame holds the viewer, `"none"` before boot, and no wants on a board this tab cannot write
/// to (a fill is a write).
#[wasm_bindgen]
pub fn velm_link_targets() -> String {
    VIEWER.with(|slot| match slot.borrow().as_ref() {
        Some(held) => match held.try_borrow() {
            Ok(viewer) => {
                let selected = viewer.edit.selection();
                let scope: Vec<u64> = if selected.is_empty() {
                    viewer.projection.iter().map(|(scene, _)| *scene).collect()
                } else {
                    selected.to_vec()
                };
                let mut cards = 0usize;
                let mut wants = Vec::new();
                for scene in scope {
                    let Some(projected) = viewer.projection.get(scene) else { continue };
                    let url = match &projected.item.kind {
                        ItemKind::LinkPreview { url, .. } | ItemKind::Embed { url, .. } => {
                            url.as_deref()
                        }
                        _ => None,
                    };
                    if url.and_then(vellum_link::host_of).is_none() {
                        continue;
                    }
                    cards += 1;
                    if !viewer.edit.enabled() {
                        continue;
                    }
                    if let Some((url, image)) = crate::caret::links::wants(&projected.item.kind) {
                        wants.push(serde_json::json!({
                            "doc": projected.doc_id.to_string(),
                            "url": url,
                            "image": image,
                        }));
                    }
                }
                serde_json::json!({ "cards": cards, "wants": wants }).to_string()
            }
            Err(_) => "busy".to_owned(),
        },
        None => "none".to_owned(),
    })
}

/// This build's version — the workspace's, the number the desktop's *About Velm* prints.
#[wasm_bindgen]
pub fn velm_version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}

/// The camera as `"<device zoom> <cx> <cy> <css zoom> <ratio>"` for the start view: what
/// `camera_report` says plus the device ratio the zoom was read at, so a start view can be
/// stored in the desktop's unit (device pixels per world unit) and the page can tell the person
/// the zoom they will see. `"none"` / `"busy"` as `camera_report`.
#[wasm_bindgen]
pub fn velm_camera_now() -> String {
    VIEWER.with(|slot| match slot.borrow().as_ref() {
        Some(held) => match held.try_borrow() {
            Ok(viewer) => {
                let centre = viewer.camera.center();
                let zoom = viewer.camera.zoom();
                let ratio = device_ratio();
                format!(
                    "{zoom:.6} {:.3} {:.3} {:.6} {ratio:.4}",
                    centre.x,
                    centre.y,
                    view::css_zoom(zoom, ratio)
                )
            }
            Err(_) => "busy".to_owned(),
        },
        None => "none".to_owned(),
    })
}
