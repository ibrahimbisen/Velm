//! Cutting a picture export into tiles a GPU can allocate.
//!
//! # The size of the picture
//!
//! The desktop renders a PNG at one board unit per pixel and clamps it with two caps from
//! `vellum_app::capture`: no edge past [`MAX_EDGE`], no area past [`MAX_PIXELS`]. Both are
//! kept here, with the same values, and one thing is done differently: the desktop clamps
//! each edge on its own and fits the board into the result, so a board wider than 8,192
//! units comes out as a square with the board letterboxed across its middle. Here one factor
//! shrinks both axes, so an export is smaller than asked but never a different shape.
//!
//! A `scale` above 1 is the browser's addition — a sharper picture of a small board, for a
//! slide or a print — and is clamped by the same caps.
//!
//! # Tiles
//!
//! A browser gives WebGPU textures of at most 8,192 a side, and the board draws into a 4×
//! multisampled attachment: 20 bytes a pixel, 400 MB for a 20-megapixel export in one piece.
//! So a large export is drawn in square tiles of one size, each through its own camera, and
//! stitched. **Every tile has the same viewport**, even the ones at the right and bottom edge
//! that are mostly outside the picture: the board grid sizes its dots from the viewport's
//! height, so a shorter last row would draw different dots from the rows above it. The part
//! of a tile outside the picture is simply not copied out.

use vellum_scene::{Camera, MIN_ZOOM, ScreenPoint, ScreenSize, WorldPoint, WorldRect};

/// No edge longer than this, the desktop's `capture::MAX_EDGE`.
pub const MAX_EDGE: u32 = 8192;

/// No picture larger than this many pixels, the desktop's `capture::MAX_PIXELS`.
pub const MAX_PIXELS: u64 = 20_000_000;

/// The largest scale a caller may ask for. Past this a board unit is a block of pixels and
/// nothing gets sharper.
pub const MAX_SCALE: f64 = 8.0;

/// Why a plan could not be made.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum PlanError {
    /// No area, or not a finite rectangle.
    Empty,
    /// So large that fitting it under the caps would need a zoom below the camera's minimum.
    TooLarge,
}

impl std::fmt::Display for PlanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Empty => f.write_str("there is nothing to export"),
            Self::TooLarge => f.write_str(
                "this is too large to export as one picture; select part of it, or export a PDF or SVG",
            ),
        }
    }
}

impl std::error::Error for PlanError {}

/// Why the picture is smaller than the scale asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limit {
    /// An edge would have passed [`MAX_EDGE`].
    Edge,
    /// The area would have passed [`MAX_PIXELS`].
    Area,
}

/// A picture of `region`, at `zoom` pixels per board unit, in `columns × rows` tiles.
#[derive(Debug, Clone, PartialEq)]
pub struct Plan {
    pub width: u32,
    pub height: u32,
    /// Pixels per board unit, after the caps.
    pub zoom: f64,
    /// The scale that was asked for.
    pub asked: f64,
    /// Set when `zoom < asked`.
    pub limited: Option<Limit>,
    /// The board point at the picture's top-left corner.
    pub origin: WorldPoint,
    /// Every tile's viewport is `tile × tile`, except for a picture that fits in one tile,
    /// whose single tile is the picture exactly — the desktop's own capture.
    pub tile: (u32, u32),
    pub columns: u32,
    pub rows: u32,
}

/// One tile: where it sits in the picture, and how much of it is picture.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tile {
    pub index: u32,
    /// Top-left, in picture pixels.
    pub x: u32,
    pub y: u32,
    /// How much of the tile lies inside the picture. The rest is drawn and not copied.
    pub width: u32,
    pub height: u32,
}

/// Plans a picture of `region` at `scale` pixels per board unit, in tiles of at most
/// `max_tile` a side.
pub fn plan(region: WorldRect, scale: f64, max_tile: u32) -> Result<Plan, PlanError> {
    let (w, h) = (region.width(), region.height());
    if !(w.is_finite() && h.is_finite() && region.min.x.is_finite() && region.min.y.is_finite())
        || w <= 0.0
        || h <= 0.0
    {
        return Err(PlanError::Empty);
    }
    let asked = if scale.is_finite() && scale > 0.0 {
        scale.min(MAX_SCALE)
    } else {
        1.0
    };

    let mut zoom = asked;
    let mut limited = None;
    let edge = f64::from(MAX_EDGE) / w.max(h);
    if edge < zoom {
        zoom = edge;
        limited = Some(Limit::Edge);
    }
    let area = (MAX_PIXELS as f64 / (w * h)).sqrt();
    if area < zoom {
        zoom = area;
        limited = Some(Limit::Area);
    }
    if zoom < MIN_ZOOM {
        return Err(PlanError::TooLarge);
    }

    // Rounded up, so the last column of content is never cut off by half a pixel. When that
    // rounding carries the picture past a cap, it is rounded down instead — which keeps every
    // cap by construction — and the zoom is refitted so the whole region still lands inside.
    let (mut width, mut height) = size_at(w, h, zoom, f64::ceil);
    if width > MAX_EDGE || height > MAX_EDGE || u64::from(width) * u64::from(height) > MAX_PIXELS {
        (width, height) = size_at(w, h, zoom, f64::floor);
        zoom = (f64::from(width) / w).min(f64::from(height) / h);
        limited.get_or_insert(Limit::Area);
    }
    if zoom < MIN_ZOOM || width > MAX_EDGE || height > MAX_EDGE {
        return Err(PlanError::TooLarge);
    }

    let max_tile = max_tile.max(256);
    let (tile, columns, rows) = if width <= max_tile && height <= max_tile {
        ((width, height), 1, 1)
    } else {
        (
            (max_tile, max_tile),
            width.div_ceil(max_tile),
            height.div_ceil(max_tile),
        )
    };

    Ok(Plan {
        width,
        height,
        zoom,
        asked,
        limited,
        origin: region.min,
        tile,
        columns,
        rows,
    })
}

/// Pixel size of `w × h` units at `zoom`, rounded by `round`, never below one pixel.
fn size_at(w: f64, h: f64, zoom: f64, round: fn(f64) -> f64) -> (u32, u32) {
    // `∓ 1e-9` so a board exactly 800 units wide at 1:1 is 800 pixels either way, rather than
    // 801 or 799 from the last bit of a product that should have been whole.
    let nudge = if round(0.5) > 0.5 { -1e-9 } else { 1e-9 };
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "clamped to u32 first"
    )]
    let px = |units: f64| round(units * zoom + nudge).clamp(1.0, f64::from(u32::MAX)) as u32;
    (px(w), px(h))
}

impl Plan {
    /// How many tiles there are.
    pub fn len(&self) -> u32 {
        self.columns * self.rows
    }

    /// Whether the plan has no tiles. Never true for a plan [`plan`] made.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Tile `index`, row by row from the top-left, or `None` past the end.
    pub fn tile(&self, index: u32) -> Option<Tile> {
        if index >= self.len() {
            return None;
        }
        let (column, row) = (index % self.columns, index / self.columns);
        let (x, y) = (column * self.tile.0, row * self.tile.1);
        Some(Tile {
            index,
            x,
            y,
            width: self.tile.0.min(self.width - x),
            height: self.tile.1.min(self.height - y),
        })
    }

    /// Every tile, row by row — the order a top-to-bottom encoder wants them in.
    pub fn tiles(&self) -> impl Iterator<Item = Tile> + '_ {
        (0..self.len()).filter_map(|index| self.tile(index))
    }

    /// The camera that draws `tile`: the plan's zoom, a `tile`-sized viewport, and its
    /// top-left pixel on exactly the board point the picture puts there.
    pub fn camera(&self, tile: &Tile) -> Camera {
        let (tw, th) = (f64::from(self.tile.0), f64::from(self.tile.1));
        let mut camera = Camera::new(ScreenSize::new(tw, th));
        camera.set_zoom_about(self.zoom, ScreenPoint::new(0.0, 0.0));
        camera.set_center(WorldPoint::new(
            self.origin.x + (f64::from(tile.x) + tw / 2.0) / self.zoom,
            self.origin.y + (f64::from(tile.y) + th / 2.0) / self.zoom,
        ));
        camera
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: f64, y: f64, w: f64, h: f64) -> WorldRect {
        WorldRect::from_corners(WorldPoint::new(x, y), WorldPoint::new(x + w, y + h))
    }

    #[test]
    fn a_small_board_is_one_tile_at_one_to_one_like_the_desktop() {
        let plan = plan(rect(-400.0, -300.0, 800.0, 600.0), 1.0, 2048).expect("plan");
        assert_eq!((plan.width, plan.height), (800, 600));
        assert_eq!((plan.columns, plan.rows, plan.tile), (1, 1, (800, 600)));
        assert_eq!(plan.limited, None);
        assert_eq!(plan.zoom, 1.0);
    }

    #[test]
    fn a_scale_multiplies_the_size() {
        let plan = plan(rect(0.0, 0.0, 800.0, 600.0), 2.0, 2048).expect("plan");
        assert_eq!((plan.width, plan.height), (1600, 1200));
    }

    #[test]
    fn a_wide_board_is_shrunk_by_one_factor_and_keeps_its_shape() {
        // The reference board's width: the desktop would letterbox this into a square.
        let plan = plan(rect(0.0, 0.0, 41282.0, 10000.0), 1.0, 2048).expect("plan");
        assert_eq!(plan.width, MAX_EDGE);
        assert_eq!(plan.limited, Some(Limit::Edge));
        let aspect = f64::from(plan.width) / f64::from(plan.height);
        assert!((aspect - 4.1282).abs() < 0.01, "aspect {aspect}");
    }

    #[test]
    fn a_large_square_board_is_held_under_the_area_cap() {
        let plan = plan(rect(0.0, 0.0, 6000.0, 6000.0), 1.0, 2048).expect("plan");
        assert!(u64::from(plan.width) * u64::from(plan.height) <= MAX_PIXELS);
        assert_eq!(plan.limited, Some(Limit::Area));
        assert_eq!(plan.width, plan.height);
        assert!(plan.width >= 4470, "{}", plan.width);
    }

    #[test]
    fn tiles_cover_the_picture_exactly_once() {
        let plan = plan(rect(10.0, 20.0, 5000.0, 3000.0), 1.0, 2048).expect("plan");
        assert_eq!((plan.columns, plan.rows), (3, 2));
        let mut covered = 0u64;
        for tile in plan.tiles() {
            assert!(tile.x + tile.width <= plan.width && tile.y + tile.height <= plan.height);
            covered += u64::from(tile.width) * u64::from(tile.height);
        }
        assert_eq!(covered, u64::from(plan.width) * u64::from(plan.height));
        let last = plan.tile(plan.len() - 1).expect("last");
        assert_eq!(
            (last.x, last.y, last.width, last.height),
            (4096, 2048, 904, 952)
        );
        assert_eq!(plan.tile(plan.len()), None);
    }

    #[test]
    fn each_tile_camera_puts_its_top_left_pixel_on_the_right_board_point() {
        let plan = plan(rect(-1000.0, 500.0, 5000.0, 3000.0), 1.5, 2048).expect("plan");
        for tile in plan.tiles() {
            let camera = plan.camera(&tile);
            let corner = camera.screen_to_world(ScreenPoint::new(0.0, 0.0));
            let expected_x = -1000.0 + f64::from(tile.x) / plan.zoom;
            let expected_y = 500.0 + f64::from(tile.y) / plan.zoom;
            assert!((corner.x - expected_x).abs() < 1e-6, "{corner:?}");
            assert!((corner.y - expected_y).abs() < 1e-6, "{corner:?}");
            assert_eq!(
                camera.viewport().width,
                2048.0,
                "every tile has one viewport"
            );
        }
    }

    #[test]
    fn nothing_to_draw_and_too_much_to_draw_are_refused() {
        assert_eq!(
            plan(rect(0.0, 0.0, 0.0, 100.0), 1.0, 2048),
            Err(PlanError::Empty)
        );
        assert_eq!(
            plan(rect(0.0, 0.0, f64::NAN, 1.0), 1.0, 2048),
            Err(PlanError::Empty)
        );
        assert_eq!(
            plan(rect(0.0, 0.0, 2_000_000.0, 10.0), 1.0, 2048),
            Err(PlanError::TooLarge)
        );
    }

    #[test]
    fn a_silly_scale_is_clamped_rather_than_obeyed() {
        let plan = plan(rect(0.0, 0.0, 100.0, 100.0), 1000.0, 2048).expect("plan");
        assert_eq!(plan.asked, MAX_SCALE);
        assert_eq!(plan.width, 800);
        let fallback = super::plan(rect(0.0, 0.0, 100.0, 100.0), f64::NAN, 2048).expect("plan");
        assert_eq!(fallback.width, 100);
    }
}
