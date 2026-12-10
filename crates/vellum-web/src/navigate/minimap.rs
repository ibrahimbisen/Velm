//! The minimap's arithmetic: where the board sits in the panel, where a point in the panel is
//! on the board, and the panel's picture.
//!
//! Pure — no `web_sys`, no viewer — so `tests/navigate.rs` runs it natively; `navigate.rs`
//! feeds it the projection and hands the page what it answers.
//!
//! # The desktop's map, plus a hand
//!
//! `vellum-app` `draw.rs` `push_minimap` draws the whole board fitted into a panel, every item
//! a filled rectangle in its own colour (`vellum_project::project::swatch`, at 85% of its
//! alpha), and the camera's visible rectangle as an outline in the accent. [`layout`] is that
//! fit, number for number: the content keeps its shape, is inset by [`INSET`] on every side
//! and is centred on the axis it does not fill. The desktop's map is display-only; the tab's
//! also takes a press or a drag, which moves the camera to the board point under the pointer
//! ([`to_world`]).
//!
//! # Drawn once per change, not per frame
//!
//! The desktop rebuilds its map every frame and caps it at 2,000 items, the cost being one quad
//! per item on a GPU. A tab paints the map into a picture instead ([`rasterise`]): one pass over
//! the items whenever the board changes, then the picture is reused for every frame while only
//! the viewport outline moves. That pass is `O(items + covered pixels)` at the map's own size,
//! so there is no item cap: a 100,000-item board is a few milliseconds of work once, not a cut.

/// Space between the panel's edge and the board inside it, in panel pixels — the desktop's
/// `MINIMAP_INSET`.
pub const INSET: f64 = 6.0;

/// How much of an item's own alpha the map keeps — the desktop's `colour.a * 0.85`, so the
/// panel's grid of stickies reads as a field rather than as solid blocks.
pub const ITEM_ALPHA: f32 = 0.85;

/// Where the board's content sits inside a `width` × `height` panel.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Layout {
    /// Panel pixels per world unit.
    pub scale: f64,
    /// The panel point the content's top-left corner lands on.
    pub offset: [f64; 2],
    /// The content's top-left corner in world units.
    pub origin: [f64; 2],
}

/// The fit the desktop's `push_minimap` draws: the content `[min x, min y, max x, max y]` kept
/// in shape, inset by [`INSET`], centred. `None` for an empty board, a degenerate rectangle or
/// a panel too small to hold anything — nothing to draw, and nothing a press could mean.
pub fn layout(content: [f64; 4], width: f64, height: f64) -> Option<Layout> {
    let [min_x, min_y, max_x, max_y] = content;
    let (content_w, content_h) = (max_x - min_x, max_y - min_y);
    let finite = [min_x, min_y, max_x, max_y, width, height].iter().all(|v| v.is_finite());
    if !finite || content_w <= 0.0 || content_h <= 0.0 {
        return None;
    }
    let (inner_w, inner_h) = (width - INSET * 2.0, height - INSET * 2.0);
    if inner_w <= 0.0 || inner_h <= 0.0 {
        return None;
    }
    let scale = (inner_w / content_w).min(inner_h / content_h);
    Some(Layout {
        scale,
        offset: [(width - content_w * scale) * 0.5, (height - content_h * scale) * 0.5],
        origin: [min_x, min_y],
    })
}

/// A world point, in panel pixels.
pub fn to_map(layout: &Layout, x: f64, y: f64) -> [f64; 2] {
    [
        layout.offset[0] + (x - layout.origin[0]) * layout.scale,
        layout.offset[1] + (y - layout.origin[1]) * layout.scale,
    ]
}

/// The world point under a panel point — where a press on the map sends the camera's centre.
///
/// A press in the inset, or past the content on the axis it does not fill, still answers: it
/// is clamped to the content, so pressing the panel's empty margin goes to the board's nearest
/// edge rather than to empty space no item is near.
pub fn to_world(layout: &Layout, content: [f64; 4], map_x: f64, map_y: f64) -> [f64; 2] {
    let x = layout.origin[0] + (map_x - layout.offset[0]) / layout.scale;
    let y = layout.origin[1] + (map_y - layout.offset[1]) / layout.scale;
    [x.clamp(content[0], content[2]), y.clamp(content[1], content[3])]
}

/// The camera's visible rectangle `[min x, min y, max x, max y]` (world) as a panel rectangle
/// `[x, y, width, height]`, at least `min_size` on each side so it stays visible when the camera
/// is zoomed far in — the desktop's `.max(2.0)`.
pub fn viewport_rect(layout: &Layout, visible: [f64; 4], min_size: f64) -> [f64; 4] {
    let top_left = to_map(layout, visible[0], visible[1]);
    let bottom_right = to_map(layout, visible[2], visible[3]);
    [
        top_left[0],
        top_left[1],
        (bottom_right[0] - top_left[0]).max(min_size),
        (bottom_right[1] - top_left[1]).max(min_size),
    ]
}

/// One item as the map sees it: its world bounds `[min x, min y, max x, max y]`, its colour
/// (straight, not premultiplied, `0..=1`) and its paint order.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MapItem {
    pub bounds: [f64; 4],
    pub rgba: [f32; 4],
    pub z: i32,
}

/// The map's picture: `width` × `height` RGBA8 pixels, straight alpha (what `ImageData`
/// takes), transparent where no item is — the panel's own surface is the page's to draw, in
/// the tokens' colour, so the picture never has to know the theme's panel colour.
///
/// `layout` is in **panel pixels of this picture** (the caller scales a CSS-pixel layout by
/// the device ratio before asking). Items are painted in `z` order, back to front, each at
/// least one pixel on each side as the desktop's `.max(1.0)` does, at [`ITEM_ALPHA`] of their
/// own alpha. A fully transparent item — free text, a group — paints nothing, as on the
/// desktop.
pub fn rasterise(items: &mut [MapItem], layout: &Layout, width: usize, height: usize) -> Vec<u8> {
    let mut pixels = vec![0u8; width.saturating_mul(height).saturating_mul(4)];
    if width == 0 || height == 0 {
        return pixels;
    }
    items.sort_by_key(|item| item.z);
    for item in items.iter() {
        let alpha = (item.rgba[3] * ITEM_ALPHA).clamp(0.0, 1.0);
        if alpha <= 0.0 {
            continue;
        }
        let [x0, y0] = to_map(layout, item.bounds[0], item.bounds[1]);
        let [x1, y1] = to_map(layout, item.bounds[2], item.bounds[3]);
        if !(x0.is_finite() && y0.is_finite() && x1.is_finite() && y1.is_finite()) {
            continue;
        }
        let Some((left, right)) = span(x0, x1, width) else { continue };
        let Some((top, bottom)) = span(y0, y1, height) else { continue };
        let colour = [item.rgba[0], item.rgba[1], item.rgba[2]];
        for row in top..bottom {
            let start = (row * width + left) * 4;
            let end = (row * width + right) * 4;
            for pixel in pixels[start..end].chunks_exact_mut(4) {
                blend(pixel, colour, alpha);
            }
        }
    }
    pixels
}

/// The pixel columns (or rows) `[from, to)` a world span covers: at least one pixel, clipped to
/// the picture. `None` when it lies wholly outside.
fn span(a: f64, b: f64, limit: usize) -> Option<(usize, usize)> {
    let (low, high) = if a <= b { (a, b) } else { (b, a) };
    let limit_f = limit as f64;
    if high < 0.0 || low >= limit_f {
        return None;
    }
    let from = low.floor().max(0.0);
    let to = high.ceil().max(from + 1.0).min(limit_f);
    let from = from.min(limit_f - 1.0);
    // Both are whole numbers in `0..=limit` by now, so the casts are exact.
    Some((from as usize, (to as usize).max(from as usize + 1)))
}

/// Source-over in straight alpha, into one RGBA8 pixel.
fn blend(pixel: &mut [u8], colour: [f32; 3], alpha: f32) {
    let under_a = f32::from(pixel[3]) / 255.0;
    let out_a = alpha + under_a * (1.0 - alpha);
    if out_a <= 0.0 {
        return;
    }
    for channel in 0..3 {
        let under = f32::from(pixel[channel]) / 255.0;
        let value = (colour[channel] * alpha + under * under_a * (1.0 - alpha)) / out_a;
        pixel[channel] = to_byte(value);
    }
    pixel[3] = to_byte(out_a);
}

fn to_byte(value: f32) -> u8 {
    // Clamped first, so the cast cannot saturate on anything but a value already in range.
    (value.clamp(0.0, 1.0) * 255.0).round() as u8
}
