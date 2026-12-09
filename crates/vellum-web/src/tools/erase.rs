//! The eraser's geometry: cutting ink under a dab, and the pieces a cut leaves.
//!
//! `vellum_app::actions`' `ink_stroke`, `ink_item` and the per-item half of `erase_at`,
//! unchanged — that crate does not build for this target, and these three are the part of
//! the desktop's eraser that decides what a dab does to a stroke. The sweep around them (the
//! undo group held open from the first cut to the release, the object mode, the count) is
//! `tools.rs`'s, because it needs the board.
//!
//! **A partial erase splits the stroke rather than deleting it**, which is what
//! `vellum_ink::Stroke::erase` returns — zero, one or two pieces normally, more when the
//! stroke crosses the circle several times. Each piece becomes its own ink item, centred on
//! its own bounds, in the stroke's own colour.
//!
//! Pure — a stroke's fields in, items out — so it is tested natively, in
//! `crates/vellum-web/tests/tools_logic.rs`.

use vellum_doc::{Color, ItemKind, Placement, Point};
use vellum_ink::Stroke;

/// A document stroke as `vellum_ink` geometry in **world** space. `actions::ink_stroke`.
///
/// Rotation and scale are applied to the points, and the width is scaled with them, since
/// the transform is no longer there to scale it at draw time.
#[must_use]
pub fn ink_stroke(points: &[Point], thickness: f64, placement: &Placement) -> Stroke {
    let radians = placement.rotation.to_radians();
    let (sin, cos) = radians.sin_cos();
    let scale = placement.scale;
    let absolute: Vec<(f64, f64)> = points
        .iter()
        .map(|p| {
            let (x, y) = (p.x * scale, p.y * scale);
            (placement.x + x * cos - y * sin, placement.y + x * sin + y * cos)
        })
        .collect();
    Stroke::from_miro(&absolute, Some(thickness * scale))
}

/// A cut piece back into a document item, centred on its own bounds. `actions::ink_item`.
///
/// `None` for a piece too short to be a mark — the floor a committed stroke has. Scale and
/// rotation are identity: [`ink_stroke`] baked them into the points. Pressure is lost, as on
/// the desktop: `vellum_doc` stores bare coordinates.
#[must_use]
pub fn ink_item(stroke: &Stroke, color: Option<Color>) -> Option<(ItemKind, Placement)> {
    let points = stroke.points();
    if points.len() < 2 {
        return None;
    }
    let (mut min_x, mut min_y) = (f64::MAX, f64::MAX);
    let (mut max_x, mut max_y) = (f64::MIN, f64::MIN);
    for p in points {
        min_x = min_x.min(p.x);
        min_y = min_y.min(p.y);
        max_x = max_x.max(p.x);
        max_y = max_y.max(p.y);
    }
    if !(min_x.is_finite() && min_y.is_finite() && max_x.is_finite() && max_y.is_finite()) {
        return None;
    }
    let (cx, cy) = ((min_x + max_x) / 2.0, (min_y + max_y) / 2.0);
    let relative = points.iter().map(|p| Point { x: p.x - cx, y: p.y - cy }).collect();
    Some((
        ItemKind::Ink { points: relative, color, thickness: stroke.width() },
        Placement {
            x: cx,
            y: cy,
            width: (max_x - min_x).max(1.0),
            height: (max_y - min_y).max(1.0),
            ..Placement::default()
        },
    ))
}

/// One dab against one stroke: `None` when the dab missed it, otherwise the pieces that
/// replace it (possibly none, when the dab took the whole of it). `erase_at`'s loop body.
///
/// Surface semantics rather than centreline: `erase` measures to the path, so the reach is
/// widened by the stroke's own half width — a fat stroke would otherwise survive an eraser
/// laid over its visible edge.
#[must_use]
pub fn cut(
    points: &[Point],
    color: Option<Color>,
    thickness: f64,
    placement: &Placement,
    at: (f64, f64),
    radius: f64,
) -> Option<Vec<(ItemKind, Placement)>> {
    let stroke = ink_stroke(points, thickness, placement);
    let pieces = stroke.erase(at, radius + stroke.max_half_width());
    // Nothing overlapped: `erase` hands the stroke back untouched.
    if pieces.len() == 1
        && pieces.first().is_some_and(|only| only.points().len() == stroke.points().len())
    {
        return None;
    }
    Some(pieces.iter().filter_map(|piece| ink_item(piece, color)).collect())
}

/// "Erased 3 items" — `finish_erase`'s sentence, or `None` when nothing left the board.
#[must_use]
pub fn erased_notice(count: usize) -> Option<String> {
    (count > 0).then(|| format!("Erased {count} item{}", if count == 1 { "" } else { "s" }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A straight horizontal stroke from x = -100 to x = 100 through the origin.
    fn line() -> (Vec<Point>, Placement) {
        let points: Vec<Point> =
            (0..=40).map(|i| Point { x: f64::from(i) * 5.0 - 100.0, y: 0.0 }).collect();
        (points, Placement::new(0.0, 0.0, 200.0, 1.0))
    }

    #[test]
    fn a_dab_that_misses_leaves_the_stroke_alone() {
        let (points, placement) = line();
        assert!(cut(&points, None, 4.0, &placement, (0.0, 500.0), 6.0).is_none());
    }

    /// A dab through the middle leaves two pieces, each its own centred item, in the
    /// stroke's own colour and width.
    #[test]
    fn a_dab_through_the_middle_splits_the_stroke_in_two() {
        let (points, placement) = line();
        let red = Some(Color::rgb(0xE6, 0x5B, 0x58));
        let Some(pieces) = cut(&points, red, 4.0, &placement, (0.0, 0.0), 6.0) else {
            panic!("the dab missed a stroke it lay across");
        };
        assert_eq!(pieces.len(), 2, "{pieces:?}");
        for (kind, piece) in &pieces {
            let ItemKind::Ink { color, thickness, points } = kind else { panic!("not ink") };
            assert_eq!(*color, red);
            assert!((thickness - 4.0).abs() < 1e-9);
            assert!(points.len() >= 2);
            // Centred on its own bounds: the relative points straddle zero.
            let xs: Vec<f64> = points.iter().map(|p| p.x).collect();
            let (lo, hi) =
                xs.iter().fold((f64::MAX, f64::MIN), |(lo, hi), x| (lo.min(*x), hi.max(*x)));
            assert!((lo + hi).abs() < 1e-6, "piece not centred: {lo}..{hi}");
            assert!(piece.x.abs() > 5.0, "a piece kept the erased middle: centre {}", piece.x);
        }
    }

    /// A dab bigger than the stroke takes it all: a cut with no pieces.
    #[test]
    fn a_dab_over_the_whole_stroke_removes_it() {
        let (points, placement) = line();
        let pieces = cut(&points, None, 4.0, &placement, (0.0, 0.0), 500.0);
        assert_eq!(pieces.map(|p| p.len()), Some(0));
    }

    /// Scale and rotation are honoured: a stroke turned 90° lies along y.
    #[test]
    fn the_placement_transform_is_applied() {
        let (points, mut placement) = line();
        placement.rotation = 90.0;
        assert!(cut(&points, None, 4.0, &placement, (0.0, 80.0), 6.0).is_some());
        assert!(cut(&points, None, 4.0, &placement, (80.0, 0.0), 6.0).is_none());
        placement.rotation = 0.0;
        placement.scale = 2.0;
        assert!(cut(&points, None, 4.0, &placement, (180.0, 0.0), 6.0).is_some(), "scale ignored");
    }

    #[test]
    fn a_piece_shorter_than_two_points_is_dropped() {
        let single = Stroke::from_miro(&[(1.0, 1.0)], Some(4.0));
        assert!(ink_item(&single, None).is_none());
    }

    #[test]
    fn the_sentence_is_the_desktops() {
        assert_eq!(erased_notice(0), None);
        assert_eq!(erased_notice(1).as_deref(), Some("Erased 1 item"));
        assert_eq!(erased_notice(3).as_deref(), Some("Erased 3 items"));
    }
}
