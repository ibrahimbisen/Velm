//! The zoom a person reads and where a fit puts the board (`src/view.rs`), natively.
//!
//! The crate itself only builds for wasm32, so the pure module is included by path, the way
//! `tests/theme_mode.rs` includes its own.

#[path = "../src/view.rs"]
mod view;

use vellum_scene::{Camera, ScreenPoint, ScreenSize, WorldPoint, WorldRect};
use view::{
    DEFAULT_FIT_INSET, MAX_FIT_INSET, MIN_USABLE_SHARE, clean_inset, css_zoom, device_ratio,
    device_zoom, fit, usable,
};

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

#[test]
fn a_person_reads_world_units_per_css_pixel() {
    // A Retina canvas: a camera at device zoom 2 shows Miro's 100%.
    assert!(close(css_zoom(2.0, 2.0), 1.0));
    assert!(close(css_zoom(1.0, 2.0), 0.5), "device 100% on Retina is half of Miro's 100%");
    assert!(close(css_zoom(0.75, 1.0), 0.75), "a 1x screen is unchanged");
    assert!(close(device_zoom(1.0, 2.0), 2.0));
    for ratio in [1.0, 1.25, 1.5, 2.0, 3.0] {
        for zoom in [0.01, 0.37, 1.0, 4.0, 64.0] {
            assert!(close(device_zoom(css_zoom(zoom, ratio), ratio), zoom), "{zoom} at {ratio}");
        }
    }
}

#[test]
fn the_device_ratio_follows_the_rule_the_canvas_is_sized_by() {
    // `size_of` sizes the canvas at max(devicePixelRatio, 1): a page zoomed out to 80% does not
    // get a canvas smaller than its box, so its zoom is not converted either.
    assert_eq!(device_ratio(2.0), 2.0);
    assert_eq!(device_ratio(1.5), 1.5);
    assert_eq!(device_ratio(0.8), 1.0);
    assert_eq!(device_ratio(0.0), 1.0);
    assert_eq!(device_ratio(-2.0), 1.0);
    assert_eq!(device_ratio(f64::NAN), 1.0);
    assert_eq!(device_ratio(f64::INFINITY), 1.0);
    assert!(close(css_zoom(1.0, f64::NAN), 1.0));
}

#[test]
fn a_fit_inset_is_a_number_a_fit_can_use_or_nothing() {
    assert_eq!(clean_inset(64.0), Some(64.0));
    assert_eq!(clean_inset(0.0), Some(0.0));
    assert_eq!(
        clean_inset(1e6),
        Some(MAX_FIT_INSET),
        "capped, so no page fits a board into a stamp"
    );
    assert_eq!(clean_inset(-1.0), None);
    assert_eq!(clean_inset(f64::NAN), None);
    assert_eq!(clean_inset(f64::INFINITY), None);
    // The default is an inset a page could have set itself, and not zero.
    assert_eq!(clean_inset(DEFAULT_FIT_INSET), Some(DEFAULT_FIT_INSET));
    assert_ne!(clean_inset(DEFAULT_FIT_INSET), Some(0.0));
}

#[test]
fn the_usable_area_loses_the_inset_on_every_side_but_never_more_than_half() {
    assert_eq!(usable(1200.0, 800.0, 64.0), (1072.0, 672.0));
    assert_eq!(usable(1200.0, 800.0, 0.0), (1200.0, 800.0));
    // A small window: the islands would take more than half, so they overlap a little instead.
    let (w, h) = usable(200.0, 150.0, 64.0);
    assert!(close(w, 200.0 * MIN_USABLE_SHARE) && close(h, 150.0 * MIN_USABLE_SHARE), "{w} {h}");
    assert_eq!(usable(1200.0, 800.0, f64::NAN), (1200.0, 800.0));
    assert_eq!(usable(1200.0, 800.0, -5.0), (1200.0, 800.0));
    assert_eq!(usable(0.0, 0.0, 64.0), (1.0, 1.0));
}

/// Where a world point lands, in device pixels.
fn on_screen(camera: &Camera, x: f64, y: f64) -> ScreenPoint {
    camera.world_to_screen(WorldPoint::new(x, y))
}

#[test]
fn a_fitted_board_stays_inside_the_inset_and_centred() {
    // A Retina canvas of 1440 x 900 CSS pixels.
    let (width, height) = (2880.0, 1800.0);
    let inset = DEFAULT_FIT_INSET * 2.0;
    for rect in [
        WorldRect::from_origin_size(WorldPoint::new(-500.0, 300.0), 4000.0, 900.0), // wide
        WorldRect::from_origin_size(WorldPoint::new(10.0, 20.0), 300.0, 2400.0),    // tall
        WorldRect::from_origin_size(WorldPoint::new(0.0, 0.0), 1600.0, 1000.0), // like the canvas
    ] {
        let mut camera = Camera::new(ScreenSize::new(width, height));
        fit(&mut camera, rect, inset, 0.02);
        let top_left = on_screen(&camera, rect.min.x, rect.min.y);
        let bottom_right = on_screen(&camera, rect.max.x, rect.max.y);
        let slack = 1e-6;
        assert!(
            top_left.x >= inset - slack && top_left.y >= inset - slack,
            "{rect:?}: {top_left:?}"
        );
        assert!(
            bottom_right.x <= width - inset + slack && bottom_right.y <= height - inset + slack,
            "{rect:?}: {bottom_right:?}"
        );
        // Centred: the same room on the left as on the right, above as below.
        assert!(close(top_left.x, width - bottom_right.x), "{rect:?}");
        assert!(close(top_left.y, height - bottom_right.y), "{rect:?}");
        // And it fills the usable area on the axis that binds, less the 2% margin.
        let (usable_w, usable_h) = usable(width, height, inset);
        let drawn_w = bottom_right.x - top_left.x;
        let drawn_h = bottom_right.y - top_left.y;
        let binding = (drawn_w / usable_w).max(drawn_h / usable_h);
        assert!((binding - 1.0 / 1.04).abs() < 1e-9, "{rect:?}: {binding}");
    }
}

#[test]
fn a_fit_with_no_inset_is_the_cameras_own_fit() {
    let rect = WorldRect::from_origin_size(WorldPoint::new(-120.0, 40.0), 900.0, 500.0);
    let mut ours = Camera::new(ScreenSize::new(1280.0, 720.0));
    let mut theirs = ours;
    fit(&mut ours, rect, 0.0, 0.02);
    theirs.fit_to_rect(rect, 0.02);
    assert!(close(ours.zoom(), theirs.zoom()), "{} vs {}", ours.zoom(), theirs.zoom());
    assert!(close(ours.center().x, theirs.center().x) && close(ours.center().y, theirs.center().y));
}

#[test]
fn a_fit_is_clamped_by_the_camera() {
    // One point: a degenerate rect asks for an enormous zoom; the camera's own clamp holds it.
    let rect = WorldRect::from_origin_size(WorldPoint::new(5.0, 5.0), 0.0, 0.0);
    let mut camera = Camera::new(ScreenSize::new(800.0, 600.0));
    fit(&mut camera, rect, 64.0, 0.02);
    assert!(close(camera.zoom(), vellum_scene::MAX_ZOOM), "{}", camera.zoom());
    assert!(close(camera.center().x, 5.0) && close(camera.center().y, 5.0));
}
