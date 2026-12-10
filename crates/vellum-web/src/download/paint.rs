//! The board, painted for an export rather than for the screen.
//!
//! The desktop's PNG export is `render_board`: the screen's own `Painter`, pointed at a capture
//! camera, with every piece of interaction state switched off — no selection, no marquee, no
//! ports, no grips, no gesture in flight, no caret (`actions.rs`, the `DrawContext` it builds).
//! This is that, for the browser: the item loop and the text loop of `Viewer::frame`, against a
//! camera that is not the canvas's.
//!
//! # ⚠ A mirror of `Viewer::frame`, and the one place in this module that can drift
//!
//! `frame` builds its list inline, and it holds the decorations in the same loop as the board, so
//! there is no function to call that draws the board alone. The two loops below are `frame`'s,
//! arm for arm and in the same order, with four deliberate differences:
//!
//! 1. **No decorations.** Rings, marquee, grips, previews and the caret are the screen's, and
//!    the desktop's capture turns every one of them off.
//! 2. **Pictures come from the export.** The screen's textures are sized for the screen and may
//!    be demoted to a few hundred texels or not loaded at all; an export picture is uploaded by
//!    the page at the size this export draws it ([`super::raster`]).
//! 3. **Nothing is pruned.** `retain_visible` and the texture budget are the screen's caches;
//!    pruning them against a tile would throw away what the next screen frame needs.
//! 4. **The grid is sized for the whole picture**, not for one tile — see [`push_grid`].
//!
//! Anything else that changes in `frame`'s two loops must change here too. The proposal to make
//! this impossible to forget — `frame` calling one shared `paint_content` — is in
//! `docs/embed/coordination.md`; until it lands, this header is the reminder.

use std::collections::{HashMap, HashSet};

use vellum_doc::{Background, ItemKind, Pattern};
use vellum_project::look::{GRID_DOT, MAX_GRID_DOTS, grid_step};
use vellum_render::{DrawList, QuadInstance, Rgba, TextureId, View};
use vellum_scene::{Camera, ItemId as SceneId, SceneItem, WorldPoint};

use crate::theme_mode;

/// Everything an export painter knows that a screen frame does not.
pub(super) struct Sheet<'a> {
    pub camera: &'a Camera,
    /// Only these items are drawn, or every item when `None`.
    pub members: Option<&'a HashSet<SceneId>>,
    /// The pictures uploaded for this export, by blob hash, with the size they were decoded at.
    pub pictures: &'a HashMap<String, (TextureId, (u32, u32))>,
    /// The ground under the board: its colour, and whether the board's own grid goes on it.
    pub canvas: Rgba,
    pub grid: bool,
    /// The whole picture's size in pixels, which a tile is one part of.
    pub picture: (u32, u32),
}

/// The items a camera sees that an export draws, in paint order.
///
/// `frame`'s own query — the R-tree's `collect_visible`, sorted by `z` — narrowed to the export's
/// members. Frame clipping is *not* applied here: the item loop applies it per item, exactly as
/// `frame` does, so a clipped item still counts as seen.
pub(super) fn visible<'p>(
    projection: &'p vellum_project::project::Projection,
    camera: &Camera,
    members: Option<&HashSet<SceneId>>,
) -> Vec<&'p SceneItem> {
    let mut visible: Vec<&SceneItem> = Vec::new();
    projection.scene().collect_visible(camera, &mut visible);
    if let Some(members) = members {
        visible.retain(|item| members.contains(&item.id));
    }
    visible.sort_by_key(|item| item.z);
    visible
}

/// Builds the draw list for one export camera. The caller prepares, draws and reads it back.
///
/// Reads the palette from `theme_mode`, as `frame` does, so a caller that wants the light
/// palette sets the mode around this call ([`super::raster`] does, for a white or transparent
/// ground).
pub(super) fn paint(viewer: &mut crate::Viewer, sheet: &Sheet<'_>) -> DrawList {
    let palette = theme_mode::theme();
    let camera = sheet.camera;
    let crate::Viewer {
        device,
        queue,
        renderer,
        projection,
        background,
        text,
        shapes,
        strokes,
        widgets,
        badges,
        ..
    } = viewer;

    // Every distinct zoom mints its own glyph bitmaps; `frame` calls this once per frame for
    // the same reason, and the next screen frame calls it again with the screen's zoom.
    text.note_scale(camera.zoom() as f32);

    let mut list = DrawList::new();
    let board = list.view(View::board(camera));
    let screen = list.view(View::screen(camera.viewport()));
    if sheet.grid {
        list.use_view(screen);
        push_grid(&mut list, camera, background, palette.grid, sheet.picture);
    }
    list.use_view(board);

    let visible = visible(projection, camera, sheet.members);
    let zoom = camera.zoom() as f32;
    let theme = &palette;
    let stroke_colour = theme.stroke;

    // `frame`'s geometry loop. See its comments for why each arm is what it is; the arms are
    // kept in its order so the two can be read side by side.
    for item in &visible {
        let Some(projected) = projection.get(item.id) else {
            list.push_scene_item(item, camera);
            continue;
        };
        if vellum_project::frame::clipped_by_frame(projected, projection) {
            continue;
        }
        match &projected.item.kind {
            ItemKind::Ink { .. } => {
                strokes.push_ink(&mut list, camera, item.id, projection, stroke_colour);
            }
            ItemKind::Shape { .. } => {
                shapes.push(&mut list, camera, item.id, projection, theme);
            }
            ItemKind::Connector { .. } => {
                strokes.push_connector(&mut list, camera, item.id, projection, stroke_colour);
            }
            ItemKind::Table { .. }
            | ItemKind::Chart { .. }
            | ItemKind::MindMap { .. }
            | ItemKind::Kanban { .. } => {
                // The shaper, as `frame` passes it: what a widget measures here asks for its
                // faces (QA-4). A widget no screen frame has laid out — off screen, or never
                // shown in this tab — is first measured by its export, and a chart's words,
                // which nothing draws, can ask for their faces nowhere else.
                widgets.push(&mut list, camera, item.id, projection, theme, text.shaper());
            }
            _ => {
                let fill = vellum_project::project::swatch(projected, *theme);
                list.push_quad(QuadInstance::solid(
                    camera.to_camera_relative(item.bounds.min),
                    [item.bounds.width() as f32, item.bounds.height() as f32],
                    fill,
                ));
                // Difference 2: the export's own upload, never the screen's texture.
                if let Some(slot) = crate::layout::picture(projected)
                    && let Some(&(texture, source)) = sheet.pictures.get(&slot.hash)
                {
                    let origin = camera.to_camera_relative(slot.rect.min);
                    let size = [slot.rect.width() as f32, slot.rect.height() as f32];
                    let uv = if slot.cover {
                        crate::layout::cover_uv(source, (slot.rect.width(), slot.rect.height()))
                    } else {
                        vellum_render::UvRect::FULL
                    };
                    renderer.textures_mut().mark(texture, 0.0);
                    list.push_image(texture, vellum_render::ImageInstance::new(origin, size, uv));
                }
                badges.push(&mut list, camera, item.id, projection, theme);
            }
        }
    }

    // `frame`'s text loop: widget labels, card blocks, then the item's own words.
    let text_colour = palette.text;
    let muted = palette.text_muted;
    let dark = theme_mode::mode() == theme_mode::Mode::Dark;
    for item in &visible {
        let Some(projected) = projection.get(item.id) else {
            continue;
        };
        if vellum_project::frame::clipped_by_frame(projected, projection) {
            continue;
        }
        for label in widgets.text_slots(item.id, projection, theme) {
            let top_left = camera.world_to_screen(label.rect.min);
            text.queue(
                item.id,
                label.slot,
                projected.generation,
                &label.text,
                [top_left.x as f32, top_left.y as f32],
                [label.rect.width() as f32, label.rect.height() as f32],
                Some(label.font_size),
                zoom,
                label.color,
                label.anchor,
            );
        }
        for block in crate::card::blocks(projected, text_colour, muted) {
            let top_left = camera.world_to_screen(block.rect.min);
            text.queue(
                item.id,
                block.slot,
                projected.generation,
                &block.text,
                [top_left.x as f32, top_left.y as f32],
                [block.rect.width() as f32, block.rect.height() as f32],
                Some(block.font_size),
                zoom,
                block.color,
                block.anchor,
            );
        }
        let Some(styled) = projected.item.kind.text() else {
            continue;
        };
        let Some(mut slot) = crate::layout::text_slot(projected, text_colour, muted) else {
            continue;
        };
        if dark {
            let is_frame = matches!(projected.item.kind, ItemKind::Frame { .. });
            let explicit = if is_frame {
                None
            } else {
                projected
                    .item
                    .style
                    .text_color
                    .map(vellum_project::theme::convert)
            };
            let ground = theme_mode::text_ground(projected, projection, *theme, sheet.canvas);
            slot.color = theme_mode::dark_text(explicit, is_frame, ground);
        }
        let top_left = camera.world_to_screen(slot.rect.min);
        let size = [slot.rect.width() as f32, slot.rect.height() as f32];
        let converted = vellum_project::runs::convert(styled);
        text.queue(
            item.id,
            0,
            projected.generation,
            &converted,
            [top_left.x as f32, top_left.y as f32],
            size,
            slot.font_size,
            zoom,
            slot.color,
            slot.anchor,
        );
    }

    list.use_view(screen);
    text.flush(device, queue, renderer.atlas_mut(), &mut list);
    text.flush_greeked(&mut list);
    list
}

/// One picture an export camera draws: which blob, and how many pixels it covers.
pub(super) struct Wanted {
    pub hash: String,
    /// The slot's size on the picture, in pixels.
    pub width: f64,
    pub height: f64,
    /// Cropped to the slot rather than stretched to it.
    pub cover: bool,
}

/// The pictures [`paint`] would draw for `camera`, one entry per blob at its largest size.
///
/// The same walk as the geometry loop — visible, a member, not clipped by its frame — so the
/// page is asked for exactly what will be drawn, and never for a picture outside the export.
pub(super) fn pictures(
    viewer: &crate::Viewer,
    camera: &Camera,
    members: Option<&HashSet<SceneId>>,
) -> Vec<Wanted> {
    let projection = &viewer.projection;
    let zoom = camera.zoom();
    let mut wanted: Vec<Wanted> = Vec::new();
    for item in visible(projection, camera, members) {
        let Some(projected) = projection.get(item.id) else {
            continue;
        };
        if vellum_project::frame::clipped_by_frame(projected, projection) {
            continue;
        }
        if matches!(
            projected.item.kind,
            ItemKind::Ink { .. }
                | ItemKind::Shape { .. }
                | ItemKind::Connector { .. }
                | ItemKind::Table { .. }
                | ItemKind::Chart { .. }
                | ItemKind::MindMap { .. }
                | ItemKind::Kanban { .. }
        ) {
            continue;
        }
        let Some(slot) = crate::layout::picture(projected) else {
            continue;
        };
        let (width, height) = (slot.rect.width() * zoom, slot.rect.height() * zoom);
        if !(width.is_finite() && height.is_finite()) || width <= 0.0 || height <= 0.0 {
            continue;
        }
        match wanted.iter_mut().find(|held| held.hash == slot.hash) {
            Some(held) => {
                held.width = held.width.max(width);
                held.height = held.height.max(height);
                held.cover |= slot.cover;
            }
            None => wanted.push(Wanted {
                hash: slot.hash,
                width,
                height,
                cover: slot.cover,
            }),
        }
    }
    wanted
}

/// The board's grid, for one tile of a picture `picture` pixels in size.
///
/// `crate::board::push_grid` line for line, with the two numbers that depend on the viewport
/// taken from the **whole picture** instead of the tile: the dot's size, and the ceiling that
/// draws no dots at all past `MAX_GRID_DOTS`. The desktop's capture has one viewport, the size
/// of the picture, so this is what it draws — and a tiled picture whose tiles each decided for
/// themselves would have bigger dots than the desktop's and a grid the desktop leaves out.
fn push_grid(
    list: &mut DrawList,
    camera: &Camera,
    background: &Background,
    grid: Rgba,
    picture: (u32, u32),
) {
    let pattern = background.pattern;
    if pattern == Pattern::Plain || grid.a <= 0.0 {
        return;
    }
    let Some(step) = grid_step(camera.zoom()) else {
        return;
    };
    let viewport = camera.viewport();

    let visible = camera.visible_world_rect();
    let first_x = (visible.min.x / step).floor() * step;
    let first_y = (visible.min.y / step).floor() * step;
    let columns = ((visible.max.x - first_x) / step).ceil() as i64 + 1;
    let rows = ((visible.max.y - first_y) / step).ceil() as i64 + 1;
    if columns <= 0 || rows <= 0 {
        return;
    }

    let dot = (GRID_DOT * f64::from(picture.1.max(1)) as f32 / 900.0)
        .clamp(1.0, 3.0)
        .round()
        .max(1.0);
    let (width, height) = (viewport.width as f32, viewport.height as f32);

    if pattern == Pattern::Lines {
        for column in 0..columns {
            let world = WorldPoint::new(first_x + column as f64 * step, first_y);
            let x = camera.world_to_screen(world).x as f32;
            if x >= 0.0 && x <= width {
                list.push_quad(QuadInstance::solid(
                    [x - dot * 0.5, 0.0],
                    [dot, height],
                    grid,
                ));
            }
        }
        for row in 0..rows {
            let world = WorldPoint::new(first_x, first_y + row as f64 * step);
            let y = camera.world_to_screen(world).y as f32;
            if y >= 0.0 && y <= height {
                list.push_quad(QuadInstance::solid(
                    [0.0, y - dot * 0.5],
                    [width, dot],
                    grid,
                ));
            }
        }
        return;
    }

    // The whole picture's dot count, as the desktop's one viewport would count it.
    let spacing = step * camera.zoom();
    let across = (f64::from(picture.0) / spacing).ceil() as i64 + 1;
    let down = (f64::from(picture.1) / spacing).ceil() as i64 + 1;
    if across.saturating_mul(down) > MAX_GRID_DOTS {
        return;
    }
    for row in 0..rows {
        for column in 0..columns {
            let world =
                WorldPoint::new(first_x + column as f64 * step, first_y + row as f64 * step);
            let point = camera.world_to_screen(world);
            let (x, y) = (point.x as f32, point.y as f32);
            if x < 0.0 || x > width || y < 0.0 || y > height {
                continue;
            }
            list.push_quad(QuadInstance::solid(
                [(x - dot * 0.5).round(), (y - dot * 0.5).round()],
                [dot, dot],
                grid,
            ));
        }
    }
}
