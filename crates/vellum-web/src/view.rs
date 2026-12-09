//! What a person means by a zoom and by "fit", in a page's units.
//!
//! Pure — no `web_sys` — so `tests/view.rs` runs it natively; `lib.rs` applies it to the
//! camera.
//!
//! # A person's 100% is one world unit per CSS pixel
//!
//! [`Camera`] counts **device** pixels per world unit, which is right for drawing: a glyph is
//! rasterised at the size it lands at, and a selection ring is one device pixel wide. It is
//! wrong for a person. At `zoom() == 1.0` a Retina screen draws a board at half the size
//! Miro's 100% does, and the readout said "100%" over it. What a person reads, and what
//! "100%" sets, is [`css_zoom`]: the camera's zoom divided by the canvas's device-pixel ratio.
//! The camera itself keeps counting device pixels; only the number a person sees, and the
//! caps a person would recognise as zoom levels, are converted.
//!
//! # A fit leaves the islands clear
//!
//! The board's chrome floats over the canvas — the tool column on the left, the board island
//! and the find and inspector toggles along the top, the view island bottom right — so a fit
//! against the whole canvas put the board's edges under them: `FIT_MARGIN` is 2% *of the
//! content*, a few pixels on a typical board. [`fit`] fits into the canvas less the islands'
//! reach on every side — the page measures the reach from `tokens.css` and hands it over in
//! CSS pixels (`set_fit_inset`) — and keeps the 2% on top, so a board is framed the way the
//! desktop frames it, inside the space that is actually visible. The desktop does the same
//! thing for its docked panels (`vellum_app::fit_rect_in_canvas`); the islands are on every
//! side here, so the inset is too, and the board stays centred in the window.

use vellum_scene::{Camera, ScreenPoint, WorldRect};

/// How far the islands reach in from each edge of the canvas, in CSS pixels, until the page
/// says otherwise: `--velm-inset` 16 + `--velm-control` 32 + two `--velm-island-pad` of 4,
/// plus 8 of air between an island and the board.
pub const DEFAULT_FIT_INSET: f64 = 64.0;

/// The largest fit inset a page may set, in CSS pixels. A page that measured something absurd
/// must not be able to fit every board into a postage stamp.
pub const MAX_FIT_INSET: f64 = 160.0;

/// The least share of the canvas a fit uses on either axis, however large the inset: on a
/// small window the islands overlap the board a little rather than squeezing it to nothing.
pub const MIN_USABLE_SHARE: f64 = 0.5;

/// Device pixels per CSS pixel, by the rule the canvas is sized with: the browser's
/// `devicePixelRatio`, never below 1 (a page zoomed out does not get a canvas smaller than its
/// box), and 1 for anything that is not a usable number.
pub fn device_ratio(ratio: f64) -> f64 {
    if ratio.is_finite() && ratio >= 1.0 { ratio } else { 1.0 }
}

/// The zoom a person reads: world units per CSS pixel, from the camera's device-pixel zoom.
pub fn css_zoom(device_zoom: f64, ratio: f64) -> f64 {
    device_zoom / device_ratio(ratio)
}

/// The camera zoom that shows a person `css` — the inverse of [`css_zoom`].
pub fn device_zoom(css: f64, ratio: f64) -> f64 {
    css * device_ratio(ratio)
}

/// A fit inset as the page asked for it, in CSS pixels, or `None` when it is not a number a
/// fit can use. Capped at [`MAX_FIT_INSET`].
pub fn clean_inset(css_pixels: f64) -> Option<f64> {
    (css_pixels.is_finite() && css_pixels >= 0.0).then(|| css_pixels.min(MAX_FIT_INSET))
}

/// The part of a `width` × `height` viewport a fit may use with `inset` taken off every side,
/// all in device pixels. Never less than [`MIN_USABLE_SHARE`] of either side, nor below 1.
pub fn usable(width: f64, height: f64, inset: f64) -> (f64, f64) {
    let inset = if inset.is_finite() { inset.max(0.0) } else { 0.0 };
    let side = |length: f64| (length - 2.0 * inset).max(length * MIN_USABLE_SHARE).max(1.0);
    (side(width), side(height))
}

/// Frame `rect` in `camera`'s viewport, clear of `inset` device pixels on every side and
/// padded by `margin` — a fraction of the rect, as the desktop's `FIT_MARGIN` is. Centred on
/// the viewport; the camera clamps the zoom to its own range.
pub fn fit(camera: &mut Camera, rect: WorldRect, inset: f64, margin: f64) {
    let viewport = camera.viewport();
    let (width, height) = usable(viewport.width, viewport.height, inset);
    let padded_w = rect.width().max(f64::EPSILON) * (1.0 + margin * 2.0);
    let padded_h = rect.height().max(f64::EPSILON) * (1.0 + margin * 2.0);
    let zoom = (width / padded_w).min(height / padded_h);
    camera.set_center(rect.center());
    camera.set_zoom_about(zoom, ScreenPoint::new(viewport.width / 2.0, viewport.height / 2.0));
}
