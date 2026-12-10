//! The minimap's fit and picture, and presentation mode's running order (`src/navigate/*.rs`),
//! natively. The crate itself only builds for wasm32, so the pure modules are included by path,
//! the way `tests/view.rs` includes its own.

#[path = "../src/navigate/deck.rs"]
mod deck;
#[path = "../src/navigate/minimap.rs"]
mod minimap;

use deck::{Slide, order};
use minimap::{INSET, Layout, MapItem, layout, rasterise, to_map, to_world, viewport_rect};

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

// ----- minimap: the fit ------------------------------------------------------------------

#[test]
fn a_wide_board_fills_the_width_and_is_centred_on_the_height() {
    // 1000 × 100 world units into the desktop's 200 × 132 panel.
    let fit = layout([0.0, 0.0, 1000.0, 100.0], 200.0, 132.0).expect("a board");
    assert!(close(fit.scale, (200.0 - 2.0 * INSET) / 1000.0));
    assert!(close(fit.offset[0], INSET), "the inset on the filled axis");
    let drawn_h = 100.0 * fit.scale;
    assert!(close(fit.offset[1], (132.0 - drawn_h) / 2.0), "centred on the other");
}

#[test]
fn a_tall_board_fills_the_height() {
    let fit = layout([-50.0, -500.0, 50.0, 500.0], 200.0, 132.0).expect("a board");
    assert!(close(fit.scale, (132.0 - 2.0 * INSET) / 1000.0));
    assert!(close(fit.offset[1], INSET));
    let [x, y] = to_map(&fit, 0.0, 0.0);
    assert!(close(x, 100.0) && close(y, 66.0), "the content's centre is the panel's");
}

#[test]
fn nothing_to_fit_is_no_layout() {
    assert!(layout([0.0, 0.0, 0.0, 10.0], 200.0, 132.0).is_none(), "zero width");
    assert!(layout([5.0, 5.0, 1.0, 10.0], 200.0, 132.0).is_none(), "inverted");
    assert!(layout([0.0, 0.0, 10.0, 10.0], 12.0, 132.0).is_none(), "no room inside the inset");
    assert!(layout([0.0, f64::NAN, 10.0, 10.0], 200.0, 132.0).is_none(), "not a number");
}

#[test]
fn a_press_goes_back_to_the_board_point_it_was_drawn_at() {
    let content = [-300.0, 40.0, 900.0, 640.0];
    let fit = layout(content, 200.0, 132.0).expect("a board");
    for (x, y) in [(-300.0, 40.0), (900.0, 640.0), (12.5, 333.3), (300.0, 340.0)] {
        let [mx, my] = to_map(&fit, x, y);
        let [wx, wy] = to_world(&fit, content, mx, my);
        assert!(close(wx, x) && close(wy, y), "({x}, {y}) came back as ({wx}, {wy})");
    }
}

#[test]
fn a_press_in_the_margin_goes_to_the_nearest_edge_of_the_board() {
    let content = [0.0, 0.0, 1000.0, 100.0];
    let fit = layout(content, 200.0, 132.0).expect("a board");
    // Above the drawn strip, and in the left inset.
    let [x, y] = to_world(&fit, content, 1.0, 1.0);
    assert!(close(x, 0.0) && close(y, 0.0), "clamped to the top-left corner, got ({x}, {y})");
    let [x, y] = to_world(&fit, content, 199.0, 131.0);
    assert!(close(x, 1000.0) && close(y, 100.0), "clamped to the bottom-right corner");
}

#[test]
fn the_viewport_outline_never_vanishes() {
    let fit = Layout { scale: 0.01, offset: [10.0, 10.0], origin: [0.0, 0.0] };
    // A camera zoomed far in sees 50 × 30 world units: half a panel pixel by a third.
    let rect = viewport_rect(&fit, [100.0, 100.0, 150.0, 130.0], 2.0);
    assert!(close(rect[0], 11.0) && close(rect[1], 11.0));
    assert!(close(rect[2], 2.0) && close(rect[3], 2.0), "held at the minimum: {rect:?}");
    // And a camera seeing more than the board is drawn past the panel, as on the desktop.
    let wide = viewport_rect(&fit, [-1000.0, -1000.0, 3000.0, 3000.0], 2.0);
    assert!(close(wide[2], 40.0) && close(wide[3], 40.0));
}

// ----- minimap: the picture --------------------------------------------------------------

fn pixel(picture: &[u8], width: usize, x: usize, y: usize) -> [u8; 4] {
    let at = (y * width + x) * 4;
    [picture[at], picture[at + 1], picture[at + 2], picture[at + 3]]
}

#[test]
fn an_item_is_painted_in_its_colour_at_the_desktops_alpha() {
    let content = [0.0, 0.0, 100.0, 100.0];
    let fit = layout(content, 112.0, 112.0).expect("a board");
    assert!(close(fit.scale, 1.0));
    let mut items = vec![MapItem { bounds: [10.0, 10.0, 30.0, 20.0], rgba: [1.0, 0.0, 0.0, 1.0], z: 0 }];
    let picture = rasterise(&mut items, &fit, 112, 112);
    assert_eq!(picture.len(), 112 * 112 * 4);
    // Inside: red at 85%. The item's map rectangle is (16..36, 16..26).
    assert_eq!(pixel(&picture, 112, 20, 20), [255, 0, 0, 217]);
    // Outside: transparent — the panel is the page's to draw.
    assert_eq!(pixel(&picture, 112, 5, 5), [0, 0, 0, 0]);
    assert_eq!(pixel(&picture, 112, 36, 20), [0, 0, 0, 0], "the right edge is exclusive");
    assert_eq!(pixel(&picture, 112, 35, 25), [255, 0, 0, 217], "the last covered pixel");
}

#[test]
fn later_items_paint_over_earlier_ones_by_paint_order_not_by_list_order() {
    let fit = layout([0.0, 0.0, 100.0, 100.0], 112.0, 112.0).expect("a board");
    // Listed front first; `z` says the blue one is behind.
    let mut items = vec![
        MapItem { bounds: [0.0, 0.0, 50.0, 50.0], rgba: [1.0, 0.0, 0.0, 1.0], z: 2 },
        MapItem { bounds: [0.0, 0.0, 50.0, 50.0], rgba: [0.0, 0.0, 1.0, 1.0], z: 1 },
    ];
    let picture = rasterise(&mut items, &fit, 112, 112);
    let [r, g, b, a] = pixel(&picture, 112, 20, 20);
    assert!(r > 200 && b < 60 && g == 0, "red is in front: {r} {g} {b}");
    assert!(a > 240, "two layers at 85% are nearly opaque: {a}");
}

#[test]
fn a_tiny_item_is_still_one_pixel_and_a_transparent_one_is_nothing() {
    let fit = layout([0.0, 0.0, 10_000.0, 10_000.0], 112.0, 112.0).expect("a board");
    let mut items = vec![
        // One world unit at a scale of 0.01: far less than a pixel.
        MapItem { bounds: [5_000.0, 5_000.0, 5_001.0, 5_001.0], rgba: [0.0, 1.0, 0.0, 1.0], z: 0 },
        // Free text and groups have no fill on the desktop's map either.
        MapItem { bounds: [0.0, 0.0, 10_000.0, 10_000.0], rgba: [0.0, 0.0, 0.0, 0.0], z: 1 },
    ];
    let picture = rasterise(&mut items, &fit, 112, 112);
    let covered = picture.chunks_exact(4).filter(|p| p[3] > 0).count();
    assert_eq!(covered, 1, "exactly the one pixel");
}

#[test]
fn items_off_the_picture_are_clipped_not_wrapped() {
    let fit = Layout { scale: 1.0, offset: [0.0, 0.0], origin: [0.0, 0.0] };
    let mut items = vec![
        MapItem { bounds: [-50.0, -50.0, 5.0, 5.0], rgba: [1.0, 1.0, 1.0, 1.0], z: 0 },
        MapItem { bounds: [500.0, 0.0, 600.0, 10.0], rgba: [1.0, 1.0, 1.0, 1.0], z: 0 },
        MapItem { bounds: [f64::NAN, 0.0, 1.0, 1.0], rgba: [1.0, 1.0, 1.0, 1.0], z: 0 },
    ];
    let picture = rasterise(&mut items, &fit, 10, 10);
    let covered = picture.chunks_exact(4).filter(|p| p[3] > 0).count();
    assert_eq!(covered, 25, "only the 5 × 5 corner that is on the picture");
}

#[test]
fn a_hundred_thousand_items_paint_in_one_pass() {
    // The reason the map is a picture and not 2,000 quads: no cap. 100,000 small items on a
    // 400 × 264 picture (the panel at 2x).
    let mut items: Vec<MapItem> = (0..100_000)
        .map(|i| {
            let x = f64::from(i % 400) * 25.0;
            let y = f64::from(i / 400) * 40.0;
            MapItem { bounds: [x, y, x + 20.0, y + 30.0], rgba: [0.9, 0.8, 0.2, 1.0], z: i }
        })
        .collect();
    let fit = layout([0.0, 0.0, 10_000.0, 10_000.0], 400.0, 264.0).expect("a board");
    let began = std::time::Instant::now();
    let picture = rasterise(&mut items, &fit, 400, 264);
    let took = began.elapsed();
    assert_eq!(picture.len(), 400 * 264 * 4);
    assert!(picture.chunks_exact(4).filter(|p| p[3] > 0).count() > 10_000);
    // Generous for a debug build on a busy machine; a release wasm build is several times faster.
    assert!(took.as_millis() < 2_000, "{took:?}");
}

// ----- presentation ----------------------------------------------------------------------

#[test]
fn the_deck_runs_in_the_frames_own_order_then_the_unordered_ones() {
    let slides = order(vec![
        Slide { order: None, z: 1, scene: 10 },
        Slide { order: Some(2), z: 9, scene: 11 },
        Slide { order: Some(0), z: 5, scene: 12 },
        Slide { order: None, z: 0, scene: 13 },
        Slide { order: Some(1), z: 7, scene: 14 },
    ]);
    let scenes: Vec<u64> = slides.iter().map(|s| s.scene).collect();
    assert_eq!(scenes, vec![12, 14, 11, 13, 10], "ordered first; the rest in paint order");
}

#[test]
fn an_unordered_frame_never_jumps_ahead_of_an_ordered_one() {
    // `None` sorts as i64::MAX, not as zero: a frame with order i64::MAX - 1 still comes first.
    let slides = order(vec![
        Slide { order: None, z: -100, scene: 1 },
        Slide { order: Some(i64::MAX - 1), z: 100, scene: 2 },
        Slide { order: Some(-5), z: 0, scene: 3 },
    ]);
    let scenes: Vec<u64> = slides.iter().map(|s| s.scene).collect();
    assert_eq!(scenes, vec![3, 2, 1]);
}

#[test]
fn ties_fall_back_to_paint_order_then_scene_id() {
    let slides = order(vec![
        Slide { order: Some(1), z: 3, scene: 9 },
        Slide { order: Some(1), z: 3, scene: 4 },
        Slide { order: Some(1), z: 2, scene: 7 },
    ]);
    let scenes: Vec<u64> = slides.iter().map(|s| s.scene).collect();
    assert_eq!(scenes, vec![7, 4, 9]);
}
