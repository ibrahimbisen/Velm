//! What a board tab hands the other tabs when it copies: the items, packed as a small board.
//!
//! # Why a board
//!
//! The desktop's clipboard is the application's, so a copy in one board pastes in another. A
//! tab's clipboard is its own (`clip.rs`), and each tab is its own page and its own wasm
//! instance, so what one tab copied has to travel to the others as bytes. The bytes are a
//! **board snapshot** holding exactly the copied items: the document format every client
//! already reads and writes, so nothing about an item — its words, its style, its lock, a
//! frame's contents, a connector's two ends — needs a second encoding that could disagree with
//! the first.
//!
//! Packing goes through `vellum_io::paste::place`, the remapping both clients' paste uses (new
//! ids, a frame's children still inside it, a connector still bound to what it was bound to
//! when both ends were copied), so what arrives in the other tab is what a paste in this tab
//! would have made — and the other tab's own `paste` does the rest exactly as it pastes its own
//! copies: at the paste aim, selected, one undo step.
//!
//! # Untrusted on the way in
//!
//! The bytes reach a tab from the system clipboard as well as from its own siblings, and any
//! page can put anything on a clipboard. [`unpack`] therefore refuses, before a single item
//! can reach a board: a payload over [`MAX_PAYLOAD_BYTES`], a snapshot that is not a board, a
//! board that is not one of these (its title is [`MARK`]), more than [`MAX_ITEMS`] items (the
//! clipboard's own cap), and any placement that is not a finite, non-negative size at a finite
//! position — the one value a paste would carry straight into the camera arithmetic.
//!
//! Pure — a `Board` and nothing else — so it is tested natively, in
//! `crates/vellum-web/tests/arrange_carry.rs`.

use vellum_doc::{Board, Item, Placement};

/// The most bytes a payload may have, either way. Far above any real copy — a 5,000-item copy
/// of stickies is around a megabyte — and far below what would stall a tab to parse.
pub const MAX_PAYLOAD_BYTES: usize = 32 * 1024 * 1024;

/// The most items a payload may carry: `clip.rs`'s `MAX_CLIPBOARD_ITEMS`, the cap a copy in
/// the tab itself is held to, so a paste from another tab is never larger than one from here.
pub const MAX_ITEMS: usize = 5_000;

/// The packed board's title, which is how a payload is told from any other board's bytes.
pub const MARK: &str = "velm clipboard v1";

/// The copied items as a board snapshot, or why not.
pub fn pack(items: &[Item]) -> Result<Vec<u8>, String> {
    if items.is_empty() {
        return Err("nothing has been copied".to_owned());
    }
    if items.len() > MAX_ITEMS {
        return Err(format!(
            "{} items is more than the {MAX_ITEMS} a copy can carry",
            items.len()
        ));
    }
    let mut scratch = Board::new();
    scratch
        .set_title(MARK)
        .map_err(|error| format!("the copy could not be packed: {error}"))?;
    let placed = vellum_io::paste::place(&mut scratch, items, 0.0, 0.0);
    // Refused rather than sent short. A paste that brings back part of what was copied, and
    // says nothing, is the worst kind of failure: a partial result reported as a whole one.
    if placed.len() != items.len() {
        return Err(format!(
            "only {} of the {} copied items could be packed",
            placed.len(),
            items.len()
        ));
    }
    let bytes = scratch
        .to_bytes()
        .map_err(|error| format!("the copy could not be packed: {error}"))?;
    if bytes.len() > MAX_PAYLOAD_BYTES {
        return Err("that copy is too large to hand to another board".to_owned());
    }
    Ok(bytes)
}

/// The items a payload carries, parents before children, or why it is refused.
pub fn unpack(bytes: &[u8]) -> Result<Vec<Item>, String> {
    if bytes.is_empty() {
        return Err("the clipboard holds no items".to_owned());
    }
    if bytes.len() > MAX_PAYLOAD_BYTES {
        return Err("those items are too large to paste".to_owned());
    }
    let board =
        Board::from_bytes(bytes).map_err(|_| "those are not items from a Velm board".to_owned())?;
    if board.title() != MARK {
        return Err("those are not items from a Velm board".to_owned());
    }
    let items = board
        .items()
        .map_err(|error| format!("those items could not be read: {error}"))?;
    if items.is_empty() {
        return Err("the clipboard holds no items".to_owned());
    }
    if items.len() > MAX_ITEMS {
        return Err(format!(
            "{} items is more than the {MAX_ITEMS} a paste can carry",
            items.len()
        ));
    }
    if let Some(bad) = items.iter().find(|item| !sound(&item.placement)) {
        return Err(format!("an item ({}) has a position or size that is not a number", bad.id));
    }
    Ok(items)
}

/// A placement a paste can carry: finite everywhere, a size that is not negative, a scale
/// above zero.
fn sound(p: &Placement) -> bool {
    [p.x, p.y, p.width, p.height, p.scale, p.rotation].iter().all(|v| v.is_finite())
        && p.width >= 0.0
        && p.height >= 0.0
        && p.scale > 0.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use vellum_doc::{ConnectorEnd, Dash, ItemId, ItemKind, NewItem, Routing, StyledText};

    fn add(board: &mut Board, item: NewItem) -> ItemId {
        match board.add(item) {
            Ok(id) => id,
            Err(error) => panic!("adding: {error}"),
        }
    }

    fn items_of(board: &Board, ids: &[ItemId]) -> Vec<Item> {
        // What `clip.rs` copies: each root, then its descendants, parents first.
        let mut out = Vec::new();
        for id in ids {
            for each in std::iter::once(*id).chain(board.descendants(*id)) {
                match board.item(each) {
                    Ok(item) => out.push(item),
                    Err(error) => panic!("reading {each}: {error}"),
                }
            }
        }
        out
    }

    fn sticky(words: &str, x: f64) -> NewItem {
        NewItem::new(
            ItemKind::Sticky { text: StyledText::plain(words), background: None },
            Placement::new(x, 0.0, 100.0, 100.0),
        )
    }

    /// Everything about an item but its id and parent, which are remapped on the way.
    fn essence(item: &Item) -> (String, Placement, vellum_doc::Style) {
        (format!("{:?}", item.kind), item.placement, item.style.clone())
    }

    fn unpacked(bytes: &[u8]) -> Vec<Item> {
        match unpack(bytes) {
            Ok(items) => items,
            Err(why) => panic!("unpacking: {why}"),
        }
    }

    fn packed(items: &[Item]) -> Vec<u8> {
        match pack(items) {
            Ok(bytes) => bytes,
            Err(why) => panic!("packing: {why}"),
        }
    }

    #[test]
    fn a_copy_travels_whole_with_its_style_order_and_nesting() {
        let mut source = Board::new();
        let frame = add(
            &mut source,
            NewItem::new(
                ItemKind::Frame { title: StyledText::plain("Plan"), order: Some(0), speaker_notes: None },
                Placement::new(0.0, 0.0, 1000.0, 800.0),
            ),
        );
        let inner = add(&mut source, sticky("inside", 10.0).with_parent(frame));
        let mut locked = sticky("pinned", 500.0);
        locked.style.locked = true;
        locked.style.opacity = Some(0.5);
        let pinned = add(&mut source, locked);
        let copied = items_of(&source, &[pinned, frame]);
        assert_eq!(copied.len(), 3);

        let arrived = unpacked(&packed(&copied));
        assert_eq!(arrived.len(), 3);
        let theirs: Vec<_> = copied.iter().map(essence).collect();
        let ours: Vec<_> = arrived.iter().map(essence).collect();
        assert_eq!(ours, theirs, "an item changed on the way, or the order did");

        // The sticky inside the frame is still inside the frame's copy.
        let frame_copy = arrived.iter().find(|i| matches!(i.kind, ItemKind::Frame { .. }));
        let inner_copy = arrived.iter().find(|i| i.placement.x == 10.0);
        let (Some(frame_copy), Some(inner_copy)) = (frame_copy, inner_copy) else {
            panic!("the frame or its sticky did not arrive");
        };
        assert_eq!(inner_copy.parent, Some(frame_copy.id));
        assert_ne!(inner_copy.id, inner, "ids are remapped, never carried");
        assert!(arrived.iter().find(|i| i.placement.x == 500.0).is_some_and(|i| i.style.locked));
    }

    #[test]
    fn a_connector_keeps_the_ends_that_were_copied_and_drops_the_rest() {
        let mut source = Board::new();
        let a = add(&mut source, sticky("a", 0.0));
        let b = add(&mut source, sticky("b", 400.0));
        let outside = add(&mut source, sticky("outside", 900.0));
        let line = |from: ItemId, to: ItemId| ItemKind::Connector {
            start: ConnectorEnd::bound(from, ConnectorEnd::RIGHT),
            end: ConnectorEnd::bound(to, ConnectorEnd::LEFT),
            routing: Routing::Straight,
            dash: Dash::Solid,
            thickness: 2.0,
            color: None,
            captions: Vec::new(),
        };
        let both = add(&mut source, NewItem::new(line(a, b), Placement::new(200.0, 0.0, 400.0, 1.0)));
        let half =
            add(&mut source, NewItem::new(line(a, outside), Placement::new(450.0, 0.0, 900.0, 1.0)));
        let arrived = unpacked(&packed(&items_of(&source, &[a, b, both, half])));
        let by_x = |x: f64| arrived.iter().find(|i| i.placement.x == x).map(|i| i.id);
        let (Some(a2), Some(b2)) = (by_x(0.0), by_x(400.0)) else { panic!("ends missing") };
        let ends = |x: f64| match arrived.iter().find(|i| i.placement.x == x).map(|i| &i.kind) {
            Some(ItemKind::Connector { start, end, .. }) => (start.target, end.target),
            other => panic!("not a connector: {other:?}"),
        };
        assert_eq!(ends(200.0), (Some(a2), Some(b2)), "both ends rebound to the copies");
        assert_eq!(ends(450.0), (Some(a2), None), "the end that was not copied is free");
    }

    #[test]
    fn refuses_what_is_not_a_payload() {
        assert!(unpack(&[]).is_err());
        assert!(unpack(b"not a board at all").is_err());
        // A real board, but not a payload: any board's bytes are not items to paste.
        let mut other = Board::new();
        add(&mut other, sticky("stranger", 0.0));
        let bytes = match other.to_bytes() {
            Ok(bytes) => bytes,
            Err(error) => panic!("{error}"),
        };
        assert_eq!(unpack(&bytes).err().as_deref(), Some("those are not items from a Velm board"));
        // An empty payload.
        let mut empty = Board::new();
        if let Err(error) = empty.set_title(MARK) {
            panic!("{error}");
        }
        let bytes = match empty.to_bytes() {
            Ok(bytes) => bytes,
            Err(error) => panic!("{error}"),
        };
        assert_eq!(unpack(&bytes).err().as_deref(), Some("the clipboard holds no items"));
        assert!(unpack(&vec![0; MAX_PAYLOAD_BYTES + 1]).is_err());
        assert!(pack(&[]).is_err());
    }

    #[test]
    fn refuses_a_position_that_is_not_a_number() {
        let mut board = Board::new();
        if let Err(error) = board.set_title(MARK) {
            panic!("{error}");
        }
        let mut item = sticky("nan", 0.0);
        item.placement.x = f64::NAN;
        // The document may or may not accept it; if it does, the payload must not.
        if board.add(item).is_ok() {
            let bytes = match board.to_bytes() {
                Ok(bytes) => bytes,
                Err(error) => panic!("{error}"),
            };
            let refused = unpack(&bytes);
            assert!(refused.is_err(), "a NaN position was accepted: {refused:?}");
        }
        let mut p = Placement::new(0.0, 0.0, 10.0, 10.0);
        assert!(sound(&p));
        p.scale = 0.0;
        assert!(!sound(&p));
        p.scale = 1.0;
        p.width = -1.0;
        assert!(!sound(&p));
        p.width = 1.0;
        p.rotation = f64::INFINITY;
        assert!(!sound(&p));
    }

    #[test]
    fn the_item_cap_is_the_clipboards() {
        let one = {
            let mut board = Board::new();
            let id = add(&mut board, sticky("x", 0.0));
            items_of(&board, &[id])
        };
        let too_many: Vec<Item> = std::iter::repeat_n(one[0].clone(), MAX_ITEMS + 1).collect();
        assert!(pack(&too_many).is_err());
    }
}
