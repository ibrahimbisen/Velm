//! *Align objects* and *Snap to grid* — the desktop's glue around `snap.rs`, for a tab.
//!
//! The geometry is not here. `vellum_app::snap` is pure — rectangles in, a correction and
//! some guides out — and this crate compiles that very file (see `tools.rs`, and the
//! coordination request to move it into `vellum-project` beside `handle` and `connector`).
//! What is here is what `vellum_app::actions` wraps around it, which lives in a crate that
//! cannot build for this target:
//!
//! - [`drag`] is `ActiveState::drag_to`'s two corrections, in its order: alignment on the
//!   **offset**, before anything is previewed, then the grid on each axis alignment left
//!   alone.
//! - [`placement`] is `ActiveState::snapped_placement`, which a create gesture goes through
//!   so a new sticky does not land one unit off the frame it was dropped on.
//! - [`grid_step`] is `ActiveState::grid_snap_step`'s four refusals.
//! - [`guide_quads`] is `draw::push_guides` and `draw::push_dashed`: the dashes and the end
//!   ticks, in device pixels, with the desktop's dash, gap, tick, clip and backstop.
//!
//! # ⚠ Two desktop quirks, reproduced rather than fixed
//!
//! Both clients must snap identically, so these are carried as they are and recorded for a
//! fix in `vellum-app` first:
//!
//! - **The grid's "did alignment find something on this axis" test reads the guides' own
//!   axes.** An equal-spacing hint on x draws a *horizontal* guide (it measures across the
//!   gap), so with both switches on a spacing match on x lets the grid correct x as well and
//!   stops it correcting y. Rare — it needs both switches on and a spacing match — and the
//!   result is still on a grid line.
//! - **A create gesture measures the grid against the box before alignment moved it**, where
//!   a drag measures after. Identical whenever alignment found nothing on an axis, which is
//!   the only case the grid acts on, except through the quirk above.
//!
//! Pure — no `Board`, no camera, no `web_sys` — so it is tested natively, in
//! `crates/vellum-web/tests/tools_logic.rs`.

use vellum_doc::Placement;
use vellum_scene::{WorldPoint, WorldRect};

use super::snap::{
    Axis, Guide, MOVES_WHOLE_BOX, SNAP_PIXELS, Snap, snap_move, snap_resize, snap_to_grid,
};

/// The two switches. The desktop keeps them in its library sidecar; a tab keeps them on the
/// tool state and the page persists them (`web/tools.js`).
///
/// **Align objects on, Snap to grid off** — the desktop's defaults (`Library::align_objects`
/// answers `true` until it is turned off; `snap_to_grid` answers `false` until it is turned
/// on), and Miro's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Settings {
    pub align: bool,
    pub grid: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self { align: true, grid: false }
    }
}

/// The confirmation the desktop shows when *Align objects* is switched — word for word.
#[must_use]
pub const fn align_notice(on: bool) -> &'static str {
    if on {
        "Align objects on — hold ⌘ while dragging to place something freely"
    } else {
        "Align objects off — nothing will snap to anything"
    }
}

/// Everything one snapping decision needs, gathered once per pointer move.
///
/// Built by the caller from the camera and the projection — the visible boxes less what is
/// being dragged, the tolerance at this zoom, and the two switches with ⌘ already applied —
/// so the decision itself can be tested without either.
#[derive(Debug, Clone, Default)]
pub struct Context {
    /// What a gesture may snap to: **on screen only**, and never the dragged items
    /// themselves, which would match themselves at a distance of zero and stop moving.
    pub candidates: Vec<WorldRect>,
    /// [`SNAP_PIXELS`] as world units at this zoom.
    pub tolerance: f64,
    /// *Align objects*, and ⌘ not held.
    pub align: bool,
    /// The grid's world spacing, when *Snap to grid* is on and a grid is drawn. See
    /// [`grid_step`].
    pub grid: Option<f64>,
}

impl Context {
    /// Nothing snaps: both switches off, or ⌘ held.
    #[must_use]
    pub fn off() -> Self {
        Self::default()
    }

    /// Whether this context can change anything at all — the caller skips gathering
    /// candidates when it cannot.
    #[must_use]
    pub const fn is_off(&self) -> bool {
        !self.align && self.grid.is_none()
    }
}

/// [`SNAP_PIXELS`] as world units. A non-finite or non-positive zoom answers the unscaled
/// value rather than an infinite reach.
#[must_use]
pub fn tolerance(zoom: f64) -> f64 {
    if zoom.is_finite() && zoom > 0.0 { SNAP_PIXELS / zoom } else { SNAP_PIXELS }
}

/// The grid spacing a gesture snaps to, or `None`. `ActiveState::grid_snap_step`.
///
/// Four refusals that all mean the same thing: the switch is off; **⌘ is held** (one
/// modifier suspends all snapping); the board draws no grid (`Pattern::Plain`, or an ink
/// whose alpha is zero — a grid nobody can see must not move things in jumps); or the zoom
/// is outside the band where a step is drawn at all. The spacing is
/// `vellum_project::look::grid_step`, the function the painter draws the grid with, so the
/// line a gesture lands on is a line that is on screen.
#[must_use]
pub fn grid_step(
    enabled: bool,
    command: bool,
    drawn: bool,
    ink_alpha: f32,
    zoom: f64,
) -> Option<f64> {
    if !enabled || command || !drawn || ink_alpha <= 0.0 {
        return None;
    }
    vellum_project::look::grid_step(zoom)
}

/// What a drag is doing, for the snap. `vellum_app::actions::DragMode`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// The whole box moves.
    Move,
    /// A grip: which edges it moves, `[(min, max) on x, (min, max) on y]` —
    /// `Handle::moving_edges`.
    Resize([(bool, bool); 2]),
    /// Never snapped: ⇧ already steps an angle, and an angle has no edges.
    Rotate,
}

/// Whether any guide runs on `axis` — the desktop's per-axis "alignment found something".
fn aligned(guides: &[Guide], axis: Axis) -> bool {
    guides.iter().any(|guide| guide.axis == axis)
}

/// The corrected offset for a drag, and the guides that explain it. `ActiveState::drag_to`.
///
/// `bounds_at(offset)` answers where the dragged items would be, as one box, at a given
/// offset — the caller's single derivation of the drag's result (`placement_of`), so the
/// preview, the commit and the snap all read one function. `None` for a drag holding
/// nothing.
///
/// Alignment is applied to the offset first; the grid then corrects each axis alignment
/// left alone, measured **after** the alignment correction. Rotation is never snapped.
#[must_use]
pub fn drag(
    kind: Kind,
    raw: (f64, f64),
    bounds_at: impl Fn((f64, f64)) -> Option<WorldRect>,
    context: &Context,
) -> ((f64, f64), Vec<Guide>) {
    let mut offset = raw;
    let mut guides = Vec::new();
    if context.align
        && let Some(moving) = bounds_at(offset)
    {
        let correction = match kind {
            Kind::Move => snap_move(moving, &context.candidates, context.tolerance),
            Kind::Resize(moves) => {
                snap_resize(moving, &context.candidates, context.tolerance, moves)
            }
            Kind::Rotate => Snap::default(),
        };
        offset.0 += correction.dx;
        offset.1 += correction.dy;
        guides = correction.guides;
    }
    if let Some(step) = context.grid {
        let moves = match kind {
            Kind::Move => MOVES_WHOLE_BOX,
            Kind::Resize(moves) => moves,
            Kind::Rotate => [(false, false), (false, false)],
        };
        if let Some(moving) = bounds_at(offset) {
            let correction = snap_to_grid(moving, step, moves);
            if !aligned(&guides, Axis::Vertical) {
                offset.0 += correction.dx;
            }
            if !aligned(&guides, Axis::Horizontal) {
                offset.1 += correction.dy;
            }
        }
    }
    (offset, guides)
}

/// A create gesture's box, snapped, and its guides. `ActiveState::snapped_placement`.
///
/// Nothing to exclude from the candidates — the item does not exist yet — which is the one
/// way this differs from a drag. The grid corrects each axis alignment left alone.
#[must_use]
pub fn placement(swept: Placement, context: &Context) -> (Placement, Vec<Guide>) {
    if context.is_off() {
        return (swept, Vec::new());
    }
    let bounds = vellum_project::project::placement_bounds(&swept);
    let mut snap = if context.align {
        snap_move(bounds, &context.candidates, context.tolerance)
    } else {
        Snap::default()
    };
    if let Some(step) = context.grid {
        let on_grid = snap_to_grid(bounds, step, MOVES_WHOLE_BOX);
        if !aligned(&snap.guides, Axis::Vertical) {
            snap.dx += on_grid.dx;
        }
        if !aligned(&snap.guides, Axis::Horizontal) {
            snap.dy += on_grid.dy;
        }
    }
    (Placement { x: swept.x + snap.dx, y: swept.y + snap.dy, ..swept }, snap.guides)
}

/// One box around several placements — `drag_bounds`' reduce. `None` for none.
#[must_use]
pub fn union<'a>(placements: impl IntoIterator<Item = &'a Placement>) -> Option<WorldRect> {
    placements.into_iter().map(vellum_project::project::placement_bounds).reduce(|a, b| {
        WorldRect::from_corners(
            WorldPoint::new(a.min.x.min(b.min.x), a.min.y.min(b.min.y)),
            WorldPoint::new(a.max.x.max(b.max.x), a.max.y.max(b.max.y)),
        )
    })
}

// ---------------------------------------------------------------------------------------
// Drawing: `draw::push_guides` and `draw::push_dashed`, as rectangles in device pixels.
// ---------------------------------------------------------------------------------------

/// How opaque a guide is: `draw::GUIDE_ALPHA`.
pub const GUIDE_ALPHA: f32 = 0.45;
/// A dash and the gap after it, in device pixels: `GUIDE_DASH`, `GUIDE_GAP`.
pub const GUIDE_DASH: f64 = 5.0;
pub const GUIDE_GAP: f64 = 4.0;
/// Half a spacing hint's end tick, in device pixels: `GUIDE_TICK`.
pub const GUIDE_TICK: f64 = 4.0;
/// The backstop on one guide's dashes: `GUIDE_MAX_DASHES`.
pub const GUIDE_MAX_DASHES: usize = 512;
/// A guide's weight: `HAIRLINE.max(1.0)`, one device pixel.
pub const GUIDE_WEIGHT: f64 = 1.0;

/// One guide as rectangles `[x, y, width, height]` in **device** pixels.
///
/// `a` and `b` are the guide's two ends already on screen; `viewport` is the canvas in
/// device pixels. Dashed and clipped to the viewport (a little past each edge, so a dash is
/// never cut where it reads as the line stopping short), capped at [`GUIDE_MAX_DASHES`]; a
/// spacing hint (`gap`) gets a solid tick across each end, because it is measuring rather
/// than aligning.
#[must_use]
pub fn guide_quads(
    axis: Axis,
    a: (f64, f64),
    b: (f64, f64),
    gap: bool,
    viewport: (f64, f64),
) -> Vec<[f64; 4]> {
    let mut quads = Vec::new();
    let weight = GUIDE_WEIGHT;
    let (limit_min, limit_max) = match axis {
        Axis::Vertical => (-GUIDE_DASH, viewport.1 + GUIDE_DASH),
        Axis::Horizontal => (-GUIDE_DASH, viewport.0 + GUIDE_DASH),
    };
    let (along_a, along_b, across) = match axis {
        Axis::Vertical => (a.1, b.1, a.0),
        Axis::Horizontal => (a.0, b.0, a.1),
    };
    let start = along_a.min(along_b).max(limit_min);
    let end = along_a.max(along_b).min(limit_max);
    if start.is_finite() && end.is_finite() && end > start {
        let step = GUIDE_DASH + GUIDE_GAP;
        // `ceil` of a finite, positive ratio; the cap is the backstop for whatever the clip
        // misses. `as` saturates on the way to `usize`, so nothing here can wrap.
        let dashes = (((end - start) / step).ceil().max(0.0) as usize).min(GUIDE_MAX_DASHES);
        for index in 0..dashes {
            let from = start + index as f64 * step;
            let to = (from + GUIDE_DASH).min(end);
            if to <= from {
                break;
            }
            quads.push(match axis {
                Axis::Vertical => [across, from, weight, to - from],
                Axis::Horizontal => [from, across, to - from, weight],
            });
        }
    }
    if gap {
        for end in [a, b] {
            quads.push(match axis {
                Axis::Vertical => [end.0 - GUIDE_TICK, end.1, GUIDE_TICK * 2.0, weight],
                Axis::Horizontal => [end.0, end.1 - GUIDE_TICK, weight, GUIDE_TICK * 2.0],
            });
        }
    }
    quads
}

/// A guide's two ends in world space, in the order [`guide_quads`] wants them after the
/// caller has put them on screen.
#[must_use]
pub fn guide_ends(guide: &Guide) -> (WorldPoint, WorldPoint) {
    match guide.axis {
        Axis::Vertical => {
            (WorldPoint::new(guide.at, guide.from), WorldPoint::new(guide.at, guide.to))
        }
        Axis::Horizontal => {
            (WorldPoint::new(guide.from, guide.at), WorldPoint::new(guide.to, guide.at))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: f64, y: f64, w: f64, h: f64) -> WorldRect {
        WorldRect::from_origin_size(WorldPoint::new(x, y), w, h)
    }

    fn context(candidates: Vec<WorldRect>, align: bool, grid: Option<f64>) -> Context {
        Context { candidates, tolerance: 4.0, align, grid }
    }

    #[test]
    fn the_defaults_are_the_desktops() {
        assert_eq!(Settings::default(), Settings { align: true, grid: false });
        assert!(Context::off().is_off());
        assert_eq!(tolerance(2.0), 2.0);
        assert_eq!(tolerance(0.0), SNAP_PIXELS);
        assert!(align_notice(true).starts_with("Align objects on"));
        assert!(align_notice(false).starts_with("Align objects off"));
    }

    /// A move three units off a neighbour's left edge lands on it, with a guide.
    #[test]
    fn a_move_lands_on_a_near_edge_and_explains_it() {
        let target = rect(0.0, 0.0, 100.0, 100.0);
        let at = |offset: (f64, f64)| Some(rect(3.0 + offset.0, 400.0 + offset.1, 50.0, 50.0));
        let (offset, guides) = drag(Kind::Move, (0.0, 0.0), at, &context(vec![target], true, None));
        assert!((offset.0 + 3.0).abs() < 1e-9, "x was not pulled onto the edge: {offset:?}");
        assert_eq!(offset.1, 0.0, "y had nothing in reach and must not move");
        assert_eq!(guides.len(), 1);
        assert_eq!(guides[0].axis, Axis::Vertical);
    }

    /// ⌘ (or the switch) off: nothing moves and nothing is drawn.
    #[test]
    fn nothing_snaps_when_suspended() {
        let target = rect(0.0, 0.0, 100.0, 100.0);
        let at = |offset: (f64, f64)| Some(rect(3.0 + offset.0, 400.0 + offset.1, 50.0, 50.0));
        // The switch off, with an edge in reach: nothing moves.
        let (offset, guides) =
            drag(Kind::Move, (0.5, 0.25), at, &context(vec![target], false, None));
        assert_eq!(offset, (0.5, 0.25));
        assert!(guides.is_empty());
        // ⌘ held: the caller hands over `Context::off()`, and nothing moves either.
        let (offset, guides) = drag(Kind::Move, (0.5, 0.25), at, &Context::off());
        assert_eq!(offset, (0.5, 0.25));
        assert!(guides.is_empty());
    }

    /// The grid takes the axis alignment left alone, and only that one.
    #[test]
    fn the_grid_corrects_only_the_axis_alignment_did_not() {
        let target = rect(0.0, 0.0, 100.0, 100.0);
        // x is 3 off the target's left edge; y is 7 off a 50-unit grid line and far from
        // anything to align with.
        let at = |offset: (f64, f64)| Some(rect(3.0 + offset.0, 407.0 + offset.1, 50.0, 50.0));
        let (offset, guides) =
            drag(Kind::Move, (0.0, 0.0), at, &context(vec![target], true, Some(50.0)));
        assert!((offset.0 + 3.0).abs() < 1e-9, "alignment must win on x: {offset:?}");
        assert!((offset.1 + 7.0).abs() < 1e-9, "the grid must take y: {offset:?}");
        assert_eq!(guides.len(), 1, "the grid draws no guides");
    }

    /// A resize corrects the edge its grip moves, and never the fixed one.
    #[test]
    fn a_resize_moves_only_the_dragged_edge() {
        let target = rect(200.0, 0.0, 100.0, 100.0);
        // The right edge is at 197 + dx; the left edge is fixed at 0.
        let at = |offset: (f64, f64)| Some(rect(0.0, 400.0, 197.0 + offset.0, 50.0));
        let right = [(false, true), (false, false)];
        let (offset, guides) =
            drag(Kind::Resize(right), (0.0, 0.0), at, &context(vec![target], true, None));
        assert!((offset.0 - 3.0).abs() < 1e-9, "{offset:?}");
        assert_eq!(offset.1, 0.0);
        assert_eq!(guides.len(), 1);
    }

    /// A rotation is never snapped, by either switch.
    #[test]
    fn a_rotation_is_left_alone() {
        let target = rect(0.0, 0.0, 100.0, 100.0);
        let at = |offset: (f64, f64)| Some(rect(3.0 + offset.0, 7.0 + offset.1, 50.0, 50.0));
        let (offset, guides) =
            drag(Kind::Rotate, (0.0, 0.0), at, &context(vec![target], true, Some(50.0)));
        assert_eq!(offset, (0.0, 0.0));
        assert!(guides.is_empty());
    }

    /// A placement snaps by its whole box, and the snapped box is what is returned.
    #[test]
    fn a_new_item_snaps_like_a_move() {
        let target = rect(0.0, 0.0, 100.0, 100.0);
        // A 50 × 50 sweep centred so its left edge is at 2.
        let swept = Placement::new(27.0, 400.0, 50.0, 50.0);
        let (placed, guides) = placement(swept, &context(vec![target], true, None));
        assert!((placed.x - 25.0).abs() < 1e-9, "{placed:?}");
        assert_eq!(placed.y, 400.0);
        assert_eq!(guides.len(), 1);
        // And with everything off it is returned untouched.
        let (same, none) = placement(swept, &Context::off());
        assert_eq!(same, swept);
        assert!(none.is_empty());
    }

    #[test]
    fn the_grid_step_refuses_for_the_desktops_four_reasons() {
        assert!(grid_step(true, false, true, 1.0, 1.0).is_some());
        assert_eq!(grid_step(false, false, true, 1.0, 1.0), None, "switch off");
        assert_eq!(grid_step(true, true, true, 1.0, 1.0), None, "⌘ held");
        assert_eq!(grid_step(true, false, false, 1.0, 1.0), None, "no grid drawn");
        assert_eq!(grid_step(true, false, true, 0.0, 1.0), None, "an invisible grid");
        assert_eq!(grid_step(true, false, true, 1.0, f64::NAN), None, "no step at this zoom");
    }

    #[test]
    fn union_spans_every_box() {
        let a = Placement::new(0.0, 0.0, 10.0, 10.0);
        let b = Placement::new(100.0, 50.0, 20.0, 20.0);
        let Some(both) = union([&a, &b]) else { panic!("two boxes made no union") };
        assert_eq!((both.min.x, both.min.y, both.max.x, both.max.y), (-5.0, -5.0, 110.0, 60.0));
        assert!(union(std::iter::empty()).is_none());
    }

    /// The desktop's dash pattern: 5 on, 4 off, one pixel wide, clipped to the viewport.
    #[test]
    fn a_guide_is_dashed_and_clipped() {
        let quads = guide_quads(Axis::Vertical, (10.0, 0.0), (10.0, 18.0), false, (100.0, 100.0));
        assert_eq!(quads, vec![[10.0, 0.0, 1.0, 5.0], [10.0, 9.0, 1.0, 5.0]]);
        // A line far longer than the screen is clipped rather than dashed end to end.
        let long =
            guide_quads(Axis::Horizontal, (-1.0e7, 5.0), (1.0e7, 5.0), false, (900.0, 600.0));
        assert!(long.len() < 120, "{} dashes for a 900-pixel window", long.len());
        assert!(long.iter().all(|q| q[0] >= -GUIDE_DASH && q[0] <= 905.0));
        // Entirely off screen: nothing.
        assert!(
            guide_quads(Axis::Vertical, (5.0, 2000.0), (5.0, 3000.0), false, (100.0, 100.0))
                .is_empty()
        );
        // Non-finite ends cannot hang or panic.
        assert!(
            guide_quads(Axis::Vertical, (5.0, f64::NAN), (5.0, 3.0), false, (100.0, 100.0))
                .is_empty()
        );
    }

    /// A spacing hint gets a solid tick across each end.
    #[test]
    fn a_spacing_hint_has_ticks() {
        let quads = guide_quads(Axis::Horizontal, (0.0, 50.0), (9.0, 50.0), true, (100.0, 100.0));
        let ticks: Vec<&[f64; 4]> = quads.iter().filter(|q| q[3] > 1.0).collect();
        assert_eq!(ticks.len(), 2);
        assert_eq!(*ticks[0], [0.0, 46.0, 1.0, 8.0]);
        assert_eq!(*ticks[1], [9.0, 46.0, 1.0, 8.0]);
    }

    #[test]
    fn guide_ends_follow_the_axis() {
        let vertical = Guide { axis: Axis::Vertical, at: 3.0, from: 1.0, to: 9.0, gap: None };
        let (a, b) = guide_ends(&vertical);
        assert_eq!((a.x, a.y, b.x, b.y), (3.0, 1.0, 3.0, 9.0));
        let horizontal =
            Guide { axis: Axis::Horizontal, at: 3.0, from: 1.0, to: 9.0, gap: Some(4.0) };
        let (a, b) = guide_ends(&horizontal);
        assert_eq!((a.x, a.y, b.x, b.y), (1.0, 3.0, 9.0, 3.0));
    }
}
