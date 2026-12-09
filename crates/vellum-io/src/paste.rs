//! Copying one board's items into another.
//!
//! The four pure decisions of a paste, from `vellum-web`'s `clip.rs` — which asks in its own
//! header for them to move somewhere their tests can run, because that crate cannot hold a
//! runnable test. Their behaviour is that file's, line for line; the doc comments say why
//! each rule exists. A Miro paste into an open board uses them through [`paste_board`].
//!
//! # The two traps
//!
//! **An `ItemId` is a Loro `TreeID`** — a peer and a counter — so an id read out of one
//! document can collide with an unrelated item in another. Every structural reference is
//! stripped on the way in ([`cut_loose`]; `NewItem` has no id to carry) and put back through
//! an old-to-new map on a second pass ([`rebound`]). Nothing intermediate ever names an id
//! the document does not hold.
//!
//! **A container's descendants come along.** A frame's children are separate items that only
//! name it as their parent. [`vellum_doc::Board::items`] answers parents before children,
//! which is what lets [`place`] create and reparent in one forward pass.

use std::collections::HashMap;

use vellum_doc::{Board, Item, ItemId, ItemKind, NewItem, Placement};
use vellum_scene::WorldPoint;

/// The offset that centres `items` on `at`, in world units.
///
/// **The whole group moves by one offset**, or a copied diagram would collapse into a stack.
/// **Sizes are deliberately not considered**: `Placement`'s `x`/`y` are the item's *centre*,
/// and folding in widths lets one 38,000-unit frame drag the computed centre far from where
/// the items are, so the paste lands off screen — the symptom this exists to prevent.
pub fn shift_onto(items: &[Item], at: WorldPoint) -> (f64, f64) {
    let Some(first) = items.first() else {
        return (0.0, 0.0);
    };
    let (mut min_x, mut min_y) = (first.placement.x, first.placement.y);
    let (mut max_x, mut max_y) = (min_x, min_y);
    for item in items {
        min_x = min_x.min(item.placement.x);
        min_y = min_y.min(item.placement.y);
        max_x = max_x.max(item.placement.x);
        max_y = max_y.max(item.placement.y);
    }
    (at.x - (min_x + max_x) / 2.0, at.y - (min_y + max_y) / 2.0)
}

/// Strips a connector's endpoint targets, leaving its anchors and arrowheads alone.
///
/// Matched with `..`, so a connector growing another field does not silently drop it here.
pub fn cut_loose(mut kind: ItemKind) -> ItemKind {
    if let ItemKind::Connector { start, end, .. } = &mut kind {
        start.target = None;
        end.target = None;
    }
    kind
}

/// Re-points a connector's endpoints at the copies of what they were attached to.
///
/// An endpoint whose target was **not** copied is left free rather than bound back to the
/// original: across documents that id belongs to a stranger, and on the same board it would
/// tie the copy to the original's geometry. An item whose creation failed is absent from
/// `remap` and degrades to exactly the same case, which is why a failed add never aborts.
pub fn rebound(mut kind: ItemKind, remap: &HashMap<ItemId, ItemId>) -> ItemKind {
    if let ItemKind::Connector { start, end, .. } = &mut kind {
        for endpoint in [start, end] {
            endpoint.target = endpoint.target.and_then(|old| remap.get(&old).copied());
        }
    }
    kind
}

/// Creates `items` on `board`, offset by `(dx, dy)`, in two passes, and answers
/// `(index into items, new id)` for everything the document accepted.
///
/// Pass one creates every item with its references stripped; pass two reparents and rebinds
/// through the old-to-new map. Every write logs and continues rather than aborting: an item
/// the document refused is absent from the map, so its children lose their parent and its
/// connectors come loose — [`rebound`]'s "was not part of the copy" case by a second road.
///
/// **Opens no undo group.** The caller supplies one, which keeps the begin/end pairing in one
/// place per front end.
pub fn place(board: &mut Board, items: &[Item], dx: f64, dy: f64) -> Vec<(usize, ItemId)> {
    let mut created: Vec<(usize, ItemId)> = Vec::with_capacity(items.len());
    let mut remap: HashMap<ItemId, ItemId> = HashMap::with_capacity(items.len());

    for (index, item) in items.iter().enumerate() {
        let placement = Placement {
            x: item.placement.x + dx,
            y: item.placement.y + dy,
            ..item.placement
        };
        let fresh =
            NewItem::new(cut_loose(item.kind.clone()), placement).with_style(item.style.clone());
        match board.add(fresh) {
            Ok(id) => {
                remap.insert(item.id, id);
                created.push((index, id));
            }
            Err(error) => log::warn!("paste: creating a copy of {}: {error}", item.id),
        }
    }

    for (index, new_id) in &created {
        let Some(item) = items.get(*index) else {
            continue;
        };
        // A parent that was not itself copied stays dropped: on another board it does not
        // exist, and on this one it would file the copy somewhere the user did not put it.
        if let Some(parent) = item.parent.and_then(|old| remap.get(&old))
            && let Err(error) = board.reparent(*new_id, Some(*parent))
        {
            log::debug!("paste: refiling {new_id}: {error}");
        }
        if matches!(item.kind, ItemKind::Connector { .. })
            && let Err(error) = board.set_kind(*new_id, rebound(item.kind.clone(), &remap))
        {
            log::debug!("paste: rebinding {new_id}: {error}");
        }
    }

    created
}

/// Pastes every item of `source` into `target`, centred on `at`, and answers the new ids in
/// paint order.
///
/// What a Miro paste into an open board is once the server has turned the clipboard into a
/// board: the desktop's `shift_imported_onto` centres the whole import on the pointer with
/// [`shift_onto`] over **every** imported item, children included, and this does the same.
/// The desktop writes the import and then moves it as a second undo step; this writes the
/// items where they belong in one pass, so the caller's one undo group really is the whole
/// paste.
///
/// Opens no undo group, like [`place`].
pub fn paste_board(
    target: &mut Board,
    source: &Board,
    at: WorldPoint,
) -> Result<Vec<ItemId>, String> {
    let items = source
        .items()
        .map_err(|error| format!("reading the pasted board: {error}"))?;
    let (dx, dy) = shift_onto(&items, at);
    if !(dx.is_finite() && dy.is_finite()) {
        // A non-finite offset would reach a `Placement` and poison every later fit.
        return Err("the pasted items have no usable position".to_owned());
    }
    Ok(place(target, &items, dx, dy)
        .into_iter()
        .map(|(_, id)| id)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use vellum_doc::{ConnectorEnd, StyledText};

    fn sticky(text: &str, x: f64, y: f64) -> NewItem {
        NewItem::new(
            ItemKind::Sticky {
                text: StyledText::from(text),
                background: None,
            },
            Placement::new(x, y, 100.0, 100.0),
        )
    }

    fn frame(title: &str, x: f64, y: f64) -> NewItem {
        NewItem::new(
            ItemKind::Frame {
                title: StyledText::from(title),
                order: Some(0),
                speaker_notes: None,
            },
            Placement::new(x, y, 1000.0, 800.0),
        )
    }

    fn connector(from: Option<ItemId>, to: Option<ItemId>) -> NewItem {
        let end = |target| ConnectorEnd {
            target,
            ..ConnectorEnd::default()
        };
        NewItem::new(
            ItemKind::Connector {
                start: end(from),
                end: end(to),
                routing: Default::default(),
                dash: Default::default(),
                thickness: 2.0,
                color: None,
                captions: Vec::new(),
            },
            Placement::new(0.0, 0.0, 10.0, 10.0),
        )
    }

    fn text_of(item: &Item) -> String {
        item.kind
            .text()
            .map(StyledText::to_plain)
            .unwrap_or_default()
    }

    fn targets(item: &Item) -> (Option<ItemId>, Option<ItemId>) {
        match &item.kind {
            ItemKind::Connector { start, end, .. } => (start.target, end.target),
            _ => panic!("not a connector"),
        }
    }

    /// A frame holding two stickies joined by a connector, plus a connector from inside the
    /// frame to a sticky that is not copied.
    fn source() -> (Board, ItemId, ItemId, ItemId) {
        let mut board = Board::new();
        let frame = board.add(frame("Engine bay", 0.0, 0.0)).expect("frame");
        let a = board
            .add(sticky("alpha", -100.0, 0.0).with_parent(frame))
            .expect("a");
        let b = board
            .add(sticky("beta", 100.0, 0.0).with_parent(frame))
            .expect("b");
        board
            .add(connector(Some(a), Some(b)).with_parent(frame))
            .expect("a-b");
        (board, frame, a, b)
    }

    #[test]
    fn the_group_is_centred_on_the_aim_by_its_centres() {
        let (board, ..) = source();
        let items = board.items().expect("items");
        // Centres span x -100..100 and y 0..0, so the middle is the origin.
        assert_eq!(
            shift_onto(&items, WorldPoint::new(500.0, 250.0)),
            (500.0, 250.0)
        );
        assert_eq!(shift_onto(&[], WorldPoint::new(5.0, 5.0)), (0.0, 0.0));
    }

    #[test]
    fn a_board_pasted_into_another_keeps_its_structure_under_new_ids() {
        let (from, old_frame, old_a, old_b) = source();
        let mut into = Board::new();
        let resident = into
            .add(sticky("already here", 0.0, 0.0))
            .expect("resident");

        let created =
            paste_board(&mut into, &from, WorldPoint::new(1000.0, 2000.0)).expect("paste");
        assert_eq!(
            created.len(),
            4,
            "the frame, two stickies and the connector"
        );
        assert_eq!(into.item_count(), 5);
        // New ids, minted by the receiving document: every one of them is in `into`, and none
        // is an id the source used.
        for id in &created {
            assert!(into.contains(*id));
            assert!(
                ![old_frame, old_a, old_b].contains(id),
                "{id} was carried across verbatim"
            );
        }

        let items: Vec<Item> = created
            .iter()
            .map(|id| into.item(*id).expect("item"))
            .collect();
        let frame = &items[0];
        assert!(matches!(frame.kind, ItemKind::Frame { .. }));
        assert_eq!(frame.parent, None);
        assert_eq!((frame.placement.x, frame.placement.y), (1000.0, 2000.0));

        let alpha = items.iter().find(|i| text_of(i) == "alpha").expect("alpha");
        let beta = items.iter().find(|i| text_of(i) == "beta").expect("beta");
        assert_eq!(
            alpha.parent,
            Some(frame.id),
            "children follow their copied frame"
        );
        assert_eq!(beta.parent, Some(frame.id));
        assert_eq!((alpha.placement.x, alpha.placement.y), (900.0, 2000.0));

        let line = items
            .iter()
            .find(|i| matches!(i.kind, ItemKind::Connector { .. }))
            .expect("line");
        assert_eq!(
            targets(line),
            (Some(alpha.id), Some(beta.id)),
            "bound to the copies"
        );
        assert_eq!(line.parent, Some(frame.id));

        // The board that was already open is untouched.
        assert_eq!(
            text_of(&into.item(resident).expect("resident")),
            "already here"
        );
    }

    #[test]
    fn an_endpoint_whose_target_was_not_copied_comes_loose() {
        let mut from = Board::new();
        let kept = from.add(sticky("kept", 0.0, 0.0)).expect("kept");
        let elsewhere = from
            .add(sticky("elsewhere", 500.0, 0.0))
            .expect("elsewhere");
        from.add(connector(Some(kept), Some(elsewhere)))
            .expect("line");
        let items: Vec<Item> = from
            .items()
            .expect("items")
            .into_iter()
            .filter(|item| item.id != elsewhere)
            .collect();

        let mut into = Board::new();
        let created = place(&mut into, &items, 0.0, 0.0);
        let line = created
            .iter()
            .map(|(_, id)| into.item(*id).expect("item"))
            .find(|item| matches!(item.kind, ItemKind::Connector { .. }))
            .expect("line");
        let copy_of_kept = created[0].1;
        assert_eq!(targets(&line), (Some(copy_of_kept), None));
    }

    #[test]
    fn a_paste_inside_one_undo_group_is_one_undo_step() {
        let (from, ..) = source();
        let mut into = Board::new();
        into.add(sticky("before", 0.0, 0.0)).expect("before");
        into.begin_undo_group().expect("group");
        paste_board(&mut into, &from, WorldPoint::new(0.0, 0.0)).expect("paste");
        into.end_undo_group();
        assert_eq!(into.item_count(), 5);
        assert!(into.undo().expect("undo"));
        assert_eq!(into.item_count(), 1, "one undo takes the whole paste away");
    }

    #[test]
    fn an_empty_board_pastes_nothing() {
        let mut into = Board::new();
        let created =
            paste_board(&mut into, &Board::new(), WorldPoint::new(0.0, 0.0)).expect("paste");
        assert!(created.is_empty());
        assert_eq!(into.item_count(), 0);
    }
}
