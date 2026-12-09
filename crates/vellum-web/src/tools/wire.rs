//! Drawing a connector and re-attaching one: what each end binds to.
//!
//! `vellum_app::actions`' `draw_connector_from`, `connector_grip_under` and
//! `rebind_connector`, reduced to their decisions — which end a press is on, what a drawn
//! connector's two ends are, and what a dragged end becomes. The board lookups (what is
//! under a point, where an item is) stay with the caller, which hands the answers in, so
//! every rule here is testable without a board.
//!
//! The geometry is `vellum_project::connector`'s — `facing_anchor`, `free_anchor`,
//! `placement_for`, `anchor_point` — the same functions the desktop and the router use, so a
//! connector drawn in a tab binds exactly where one drawn on the Mac does.
//!
//! Pure; tested natively in `crates/vellum-web/tests/tools_logic.rs`.

use vellum_doc::{ArrowKind, ConnectorEnd, Dash, ItemId as DocId, ItemKind, Placement, Routing};
use vellum_project::connector::{facing_anchor, free_anchor, placement_for};
use vellum_scene::WorldPoint;

/// A connector's stroke width, in world units. `vellum_app`'s `CONNECTOR_THICKNESS`.
pub const CONNECTOR_THICKNESS: f64 = 2.0;

/// The sentence a too-short connector gets — `draw_connector_from`'s, word for word.
pub const TOO_SHORT: &str = "a connector needs two ends: drag from one item to another";

/// Which of a selected connector's two grips a press is on: `Some(false)` the start,
/// `Some(true)` the end. `connector_grip_under`.
///
/// The start wins an exact tie, which only happens on a zero-length connector.
#[must_use]
pub fn grip_under(from: (f64, f64), to: (f64, f64), at: WorldPoint, radius: f64) -> Option<bool> {
    let reach = |p: (f64, f64)| (p.0 - at.x).hypot(p.1 - at.y);
    let (near, far) = (reach(from), reach(to));
    if near <= radius && near <= far {
        Some(false)
    } else if far <= radius {
        Some(true)
    } else {
        None
    }
}

/// A connector drawn from `from` to `to`, and how many of its ends bound to an item.
/// `draw_connector_from`, after its lookups.
///
/// - `start_item` is the item under the start — or the item a **port** belongs to, which
///   the caller passes along with `pinned`, because a port sits outside its item and the hit
///   test there finds bare board.
/// - `end_item` is the item under the release. It is dropped when it is the start item: a
///   connector from a box to itself is drawn straight through the box.
/// - A **pinned** start uses the anchor the user grabbed, exactly; every other bound end
///   faces the *other* end — its item's centre when there is one, the raw point when not.
/// - A free end is pinned to the connector's own box, built from where the pointer went.
/// - The arrowhead is on the far end only: the direction is the direction of the drag.
#[must_use]
pub fn drawn(
    from: WorldPoint,
    to: WorldPoint,
    start_item: Option<(DocId, Placement)>,
    end_item: Option<(DocId, Placement)>,
    pinned: Option<(DocId, (f64, f64))>,
) -> (ItemKind, Placement, usize) {
    let end_item = end_item.filter(|(doc, _)| start_item.is_none_or(|(held, _)| held != *doc));
    let toward = |item: Option<&(DocId, Placement)>, fallback: WorldPoint| {
        item.map_or((fallback.x, fallback.y), |(_, p)| (p.x, p.y))
    };
    let own = placement_for((from.x, from.y), (to.x, to.y));
    let start = match &start_item {
        Some((doc, _)) if pinned.is_some_and(|(id, _)| id == *doc) => {
            ConnectorEnd::bound(*doc, pinned.map_or(ConnectorEnd::CENTER, |(_, anchor)| anchor))
        }
        Some((doc, placement)) => {
            ConnectorEnd::bound(*doc, facing_anchor(placement, toward(end_item.as_ref(), to)))
        }
        None => ConnectorEnd::free(free_anchor(&own, (from.x, from.y))),
    };
    let end = match &end_item {
        Some((doc, placement)) => {
            ConnectorEnd::bound(*doc, facing_anchor(placement, toward(start_item.as_ref(), from)))
        }
        None => ConnectorEnd::free(free_anchor(&own, (to.x, to.y))),
    }
    .with_arrowhead(ArrowKind::FilledTriangle);
    let bound = usize::from(start_item.is_some()) + usize::from(end_item.is_some());
    (
        ItemKind::Connector {
            start,
            end,
            routing: Routing::default(),
            dash: Dash::default(),
            thickness: CONNECTOR_THICKNESS,
            color: None,
            captions: Vec::new(),
        },
        own,
        bound,
    )
}

/// What [`drawn`] reports when it lands — `draw_connector_from`'s three sentences.
#[must_use]
pub const fn drawn_notice(bound: usize) -> &'static str {
    match bound {
        2 => "Connected two items",
        1 => "Connector bound at one end",
        _ => "Connector placed, both ends free",
    }
}

/// One end of a connector moved to `at`: its new two ends and its own box.
/// `rebind_connector`, after its lookups.
///
/// `endpoints` are where the two ends are drawn now; the end that is **not** moving keeps
/// its binding and its position, and it is what the moving end's anchor faces. Released
/// over an item (`target`), the end binds there; over bare board it comes free and is
/// pinned to the rewritten box — which is why the box is rewritten at all: a free end is a
/// *fraction* of it. The arrowhead travels with the end it is on.
///
/// ⚠ **A free end that stays is re-pinned to the rewritten box — a fix the desktop does
/// not have.** Its anchor is a fraction of the *old* box, and the old fraction names a
/// different corner of the new one whenever the moved end crosses it: a connector from
/// (0, 0) to (100, 100) whose end is dragged to (−100, 50) keeps its start at fraction
/// (0, 0), which in the new box is (−100, 0) — the start jumps, which is exactly what the
/// desktop's own comment says must not happen. Re-pinning to where the end is drawn now
/// keeps it still. A bound end is a fraction of its *target's* box and is kept as it is.
#[must_use]
pub fn rebound(
    start: ConnectorEnd,
    end: ConnectorEnd,
    endpoints: ((f64, f64), (f64, f64)),
    is_end: bool,
    at: WorldPoint,
    target: Option<(DocId, Placement)>,
) -> (ConnectorEnd, ConnectorEnd, Placement) {
    let (from_at, to_at) = endpoints;
    let anchored = if is_end { from_at } else { to_at };
    let own = placement_for(
        if is_end { from_at } else { (at.x, at.y) },
        if is_end { (at.x, at.y) } else { to_at },
    );
    let moved = match target {
        Some((id, placement)) => ConnectorEnd::bound(id, facing_anchor(&placement, anchored)),
        None => ConnectorEnd::free(free_anchor(&own, (at.x, at.y))),
    }
    .with_arrowhead(if is_end { end.arrowhead } else { start.arrowhead });
    let stays = |kept: ConnectorEnd| match kept.target {
        Some(_) => kept,
        None => ConnectorEnd { anchor: free_anchor(&own, anchored), ..kept },
    };
    if is_end { (stays(start), moved, own) } else { (moved, stays(end), own) }
}

/// What [`rebound`] reports — `rebind_connector`'s two sentences.
#[must_use]
pub const fn rebound_notice(attached: bool) -> &'static str {
    if attached { "Connector re-attached" } else { "Connector end detached" }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vellum_doc::Board;

    /// Two real document ids, so the bindings are the ones a board would hold.
    fn two_ids() -> (DocId, DocId) {
        let mut board = Board::new();
        let mut add = |x: f64| {
            board
                .add(vellum_doc::NewItem::new(
                    ItemKind::Sticky { text: vellum_doc::StyledText::plain("n"), background: None },
                    Placement::new(x, 0.0, 100.0, 100.0),
                ))
                .unwrap_or_else(|error| panic!("setting up: {error}"))
        };
        (add(0.0), add(400.0))
    }

    fn ends(kind: &ItemKind) -> (ConnectorEnd, ConnectorEnd) {
        let ItemKind::Connector { start, end, .. } = kind else { panic!("not a connector") };
        (*start, *end)
    }

    #[test]
    fn the_start_wins_a_tie_and_each_grip_has_its_reach() {
        let (from, to) = ((0.0, 0.0), (100.0, 0.0));
        assert_eq!(grip_under(from, to, WorldPoint::new(3.0, 0.0), 10.0), Some(false));
        assert_eq!(grip_under(from, to, WorldPoint::new(97.0, 0.0), 10.0), Some(true));
        assert_eq!(grip_under(from, to, WorldPoint::new(50.0, 0.0), 10.0), None);
        assert_eq!(grip_under(from, from, WorldPoint::new(0.0, 0.0), 10.0), Some(false));
    }

    /// Box to box: both ends bind, on the edges that face each other, arrow on the end.
    #[test]
    fn a_drag_between_two_items_joins_their_facing_edges() {
        let (a, b) = two_ids();
        let left = Placement::new(0.0, 0.0, 100.0, 100.0);
        let right = Placement::new(400.0, 0.0, 100.0, 100.0);
        let (kind, _, bound) = drawn(
            WorldPoint::new(10.0, 5.0),
            WorldPoint::new(390.0, -5.0),
            Some((a, left)),
            Some((b, right)),
            None,
        );
        assert_eq!(bound, 2);
        assert_eq!(drawn_notice(bound), "Connected two items");
        let (start, end) = ends(&kind);
        assert_eq!(start.target, Some(a));
        assert_eq!(end.target, Some(b));
        assert_eq!(start.anchor, ConnectorEnd::RIGHT, "the start must leave the facing edge");
        assert_eq!(end.anchor, ConnectorEnd::LEFT);
        assert_eq!(start.arrowhead, ArrowKind::None);
        assert_eq!(end.arrowhead, ArrowKind::FilledTriangle);
    }

    /// A port drag keeps the edge the user grabbed even when another faces better.
    #[test]
    fn a_pinned_port_is_used_exactly_as_given() {
        let (a, b) = two_ids();
        let left = Placement::new(0.0, 0.0, 100.0, 100.0);
        let right = Placement::new(400.0, 0.0, 100.0, 100.0);
        let (kind, _, _) = drawn(
            WorldPoint::new(0.0, -90.0),
            WorldPoint::new(400.0, 0.0),
            Some((a, left)),
            Some((b, right)),
            Some((a, ConnectorEnd::TOP)),
        );
        let (start, _) = ends(&kind);
        assert_eq!(start.anchor, ConnectorEnd::TOP);
    }

    /// The far end never binds to the item the drag started on.
    #[test]
    fn a_drag_that_curls_back_does_not_bind_to_itself() {
        let (a, _) = two_ids();
        let left = Placement::new(0.0, 0.0, 100.0, 100.0);
        let (kind, _, bound) = drawn(
            WorldPoint::new(0.0, -90.0),
            WorldPoint::new(10.0, 10.0),
            Some((a, left)),
            Some((a, left)),
            None,
        );
        assert_eq!(bound, 1);
        assert_eq!(drawn_notice(bound), "Connector bound at one end");
        let (_, end) = ends(&kind);
        assert_eq!(end.target, None);
    }

    /// Bare board at both ends: free ends, pinned to the connector's own box.
    #[test]
    fn a_drag_over_bare_board_makes_two_free_ends() {
        let (kind, own, bound) =
            drawn(WorldPoint::new(0.0, 0.0), WorldPoint::new(100.0, 50.0), None, None, None);
        assert_eq!(bound, 0);
        assert_eq!(drawn_notice(bound), "Connector placed, both ends free");
        let (start, end) = ends(&kind);
        assert_eq!((start.anchor, end.anchor), ((0.0, 0.0), (1.0, 1.0)));
        assert_eq!((own.x, own.y, own.width, own.height), (50.0, 25.0, 100.0, 50.0));
        let ItemKind::Connector { thickness, .. } = kind else { panic!("not a connector") };
        assert_eq!(thickness, CONNECTOR_THICKNESS);
    }

    /// Dragging the end onto another item rebinds it there and keeps its arrowhead; dragging
    /// it to bare board frees it against the rewritten box.
    #[test]
    fn an_end_rebinds_or_comes_free() {
        let (a, b) = two_ids();
        let start = ConnectorEnd::bound(a, ConnectorEnd::RIGHT);
        let end = ConnectorEnd::free((1.0, 0.5)).with_arrowhead(ArrowKind::FilledTriangle);
        let endpoints = ((50.0, 0.0), (200.0, 0.0));
        let right = Placement::new(400.0, 0.0, 100.0, 100.0);

        let (kept, moved, _) =
            rebound(start, end, endpoints, true, WorldPoint::new(400.0, 0.0), Some((b, right)));
        assert_eq!(kept, start, "the fixed end must not change");
        assert_eq!(moved.target, Some(b));
        assert_eq!(moved.anchor, ConnectorEnd::LEFT, "it must face the end that stayed");
        assert_eq!(moved.arrowhead, ArrowKind::FilledTriangle, "the arrow turned round");
        assert_eq!(rebound_notice(true), "Connector re-attached");

        let (kept, freed, own) =
            rebound(start, end, endpoints, true, WorldPoint::new(300.0, 100.0), None);
        assert_eq!(kept, start);
        assert_eq!(freed.target, None);
        assert_eq!(freed.anchor, (1.0, 1.0), "free against the box from (50,0) to (300,100)");
        assert_eq!((own.width, own.height), (250.0, 100.0));
        assert_eq!(rebound_notice(false), "Connector end detached");

        // The start moving: the end is the one kept.
        let (moved, kept, _) =
            rebound(start, end, endpoints, false, WorldPoint::new(0.0, 0.0), None);
        assert_eq!(kept, end);
        assert_eq!(moved.target, None);
        assert_eq!(moved.arrowhead, ArrowKind::None);
    }

    /// The desktop's jump, fixed: a free end that stays where it is must still be drawn
    /// there after the box is rewritten round the moved end.
    #[test]
    fn a_free_end_that_stays_does_not_jump_when_the_other_crosses_it() {
        let start = ConnectorEnd::free((0.0, 0.0));
        let end = ConnectorEnd::free((1.0, 1.0)).with_arrowhead(ArrowKind::FilledTriangle);
        let endpoints = ((0.0, 0.0), (100.0, 100.0));
        let (kept, moved, own) =
            rebound(start, end, endpoints, true, WorldPoint::new(-100.0, 50.0), None);
        let at = |e: ConnectorEnd| vellum_project::connector::anchor_point(&own, e.anchor);
        assert_eq!(at(kept), (0.0, 0.0), "the start jumped");
        assert_eq!(at(moved), (-100.0, 50.0));
        assert_eq!(kept.arrowhead, ArrowKind::None);
        assert_eq!(moved.arrowhead, ArrowKind::FilledTriangle);
    }
}
