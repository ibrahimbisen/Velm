//! An item keeps its id across undo, redo, restore, a reload and another peer: the tests for
//! [`crate::identity`]. A child of `board` so they can write a board the way a build from
//! before [`identity::KEY`] wrote one.

use super::*;
use crate::geometry::Color;
use loro::{Frontiers, LoroDoc};

fn sticky(text: &str, x: f64, y: f64) -> NewItem {
    NewItem::new(
        ItemKind::Sticky { text: StyledText::plain(text), background: Some(Color::rgb(1, 2, 3)) },
        Placement::new(x, y, 199.0, 228.0),
    )
}

fn frame(x: f64, y: f64) -> NewItem {
    NewItem::new(
        ItemKind::Frame { title: StyledText::plain("bay"), order: None, speaker_notes: None },
        Placement::new(x, y, 800.0, 600.0),
    )
}

fn group() -> NewItem {
    NewItem::new(ItemKind::Group, Placement::new(0.0, 0.0, 400.0, 300.0))
}

fn wire(from: ItemId, to: ItemId) -> NewItem {
    NewItem::new(
        ItemKind::Connector {
            start: ConnectorEnd::bound(from, ConnectorEnd::RIGHT),
            end: ConnectorEnd::bound(to, ConnectorEnd::LEFT),
            routing: Routing::Straight,
            dash: Dash::Solid,
            thickness: 2.0,
            color: None,
            captions: Vec::new(),
        },
        Placement::default(),
    )
}

/// An item exactly as a build from before [`identity::KEY`] wrote it: the same node, the same
/// metadata, and no id in it.
fn legacy(board: &mut Board, item: NewItem) -> ItemId {
    let parent = item.parent.map(|parent| board.node(parent));
    let node = board.items.create(parent).unwrap();
    let meta = board.items.get_meta(node).unwrap();
    write_placement(&meta, &item.placement).unwrap();
    write_style(&meta, &item.style).unwrap();
    write_kind(&meta, &item.kind).unwrap();
    board.doc.commit();
    ItemId::from_tree_id(node)
}

/// The tree node an item is held by now, to prove a test really went through a re-creation.
fn node_of(board: &Board, id: ItemId) -> TreeID {
    board.node(id)
}

fn ends(board: &Board, connector: ItemId) -> (Option<ItemId>, Option<ItemId>) {
    let ItemKind::Connector { start, end, .. } = board.item(connector).unwrap().kind else {
        panic!("{connector} is not a connector")
    };
    (start.target, end.target)
}

/// Brings `to` up to date with `from`.
fn sync(from: &Board, to: &mut Board) {
    to.apply(&from.export_since(&to.version()).unwrap()).unwrap();
}

fn undo_steps(board: &mut Board) -> usize {
    let mut steps = 0;
    while board.undo().unwrap() {
        steps += 1;
    }
    steps
}

// ----- the round trips the clients make ---------------------------------------------------

#[test]
fn a_deleted_item_comes_back_under_its_own_id_through_every_undo_and_redo() {
    let mut board = Board::new();
    let keep = board.add(sticky("keep", 0.0, 0.0)).unwrap();
    let note = board.add(sticky("note", 300.0, 0.0)).unwrap();
    let first = node_of(&board, note);

    for round in 0..3 {
        board.remove(note).unwrap();
        assert!(!board.contains(note), "round {round}: still there after the delete");
        assert_eq!(board.item_ids(), vec![keep]);

        assert!(board.undo().unwrap());
        assert!(board.contains(note), "round {round}: the undo lost the id");
        assert_eq!(board.item_ids(), vec![keep, note], "round {round}: order or id changed");
        let item = board.item(note).unwrap();
        assert_eq!(item.id, note);
        assert_eq!(item.kind.text().map(|t| t.to_plain()), Some("note".into()));
        assert_eq!(item.placement.x, 300.0);

        assert!(board.redo().unwrap());
        assert!(!board.contains(note), "round {round}: the redo did not delete it again");
        assert!(board.undo().unwrap());
        assert!(board.contains(note));
    }
    assert_ne!(node_of(&board, note), first, "Loro did not re-create the node: test is vacuous");
}

#[test]
fn a_creation_undone_and_redone_is_the_same_item() {
    let mut board = Board::new();
    let note = board.add(sticky("note", 0.0, 0.0)).unwrap();
    let first = node_of(&board, note);

    board.undo().unwrap();
    assert!(!board.contains(note));
    assert!(board.item_ids().is_empty());
    board.redo().unwrap();

    assert_eq!(board.item_ids(), vec![note]);
    assert_ne!(node_of(&board, note), first, "not a re-creation: test is vacuous");
    // And it is a whole item under that id: editable, a parent, removable.
    board.set_position(note, 40.0, 50.0).unwrap();
    let child = board.add(sticky("child", 0.0, 0.0).with_parent(note)).unwrap();
    assert_eq!(board.parent_of(child), Some(note));
    assert_eq!(board.children(Some(note)), vec![child]);
    board.remove(note).unwrap();
    assert!(board.item_ids().is_empty());
}

#[test]
fn a_frame_deleted_and_undone_brings_its_contents_back_under_their_ids() {
    let mut board = Board::new();
    let bay = board.add(frame(0.0, 0.0)).unwrap();
    let inner = board.add(group().with_parent(bay)).unwrap();
    let a = board.add(sticky("a", 10.0, 10.0).with_parent(inner)).unwrap();
    let b = board.add(sticky("b", 20.0, 20.0).with_parent(bay)).unwrap();
    let before = board.item_ids();

    board.remove(bay).unwrap();
    assert!(board.is_empty());
    board.undo().unwrap();

    assert_eq!(board.item_ids(), before);
    assert_eq!(board.parent_of(a), Some(inner));
    assert_eq!(board.parent_of(inner), Some(bay));
    assert_eq!(board.parent_of(b), Some(bay));
    assert_eq!(board.descendants(bay), vec![inner, a, b]);
    assert_eq!(board.item(a).unwrap().parent, Some(inner));
}

/// "Delete with connectors": the item and the lines drawn to it go in one step, and one undo
/// brings back lines that are still drawn to it — nobody has to repair a binding.
#[test]
fn a_delete_with_its_connectors_undoes_into_live_bindings() {
    let mut board = Board::new();
    let hub = board.add(sticky("hub", 0.0, 0.0)).unwrap();
    let spoke = board.add(sticky("spoke", 600.0, 0.0)).unwrap();
    let line = board.add(wire(hub, spoke)).unwrap();
    let back = board.add(wire(spoke, hub)).unwrap();

    board.begin_undo_group().unwrap();
    for id in [line, back, spoke] {
        board.remove(id).unwrap();
    }
    board.end_undo_group();
    assert_eq!(board.item_ids(), vec![hub]);

    assert!(board.undo().unwrap());
    assert!(!board.can_undo() || board.item_ids().len() == 4);
    assert_eq!(board.item_ids(), vec![hub, spoke, line, back]);
    assert_eq!(ends(&board, line), (Some(hub), Some(spoke)));
    assert_eq!(ends(&board, back), (Some(spoke), Some(hub)));
    assert!(board.contains(spoke), "the binding resolves");
    assert_eq!(board.connectors_bound_to(spoke), vec![line, back]);
    assert_eq!(board.connectors_bound_to(hub), vec![line, back]);
}

/// Deleting the target alone leaves the line dangling, and the undo makes it bind again —
/// the case `Board::rebind_connectors` used to be needed for.
#[test]
fn a_connector_whose_target_is_deleted_and_undone_binds_again_by_itself() {
    let mut board = Board::new();
    let from = board.add(sticky("from", 0.0, 0.0)).unwrap();
    let to = board.add(sticky("to", 800.0, 0.0)).unwrap();
    let line = board.add(wire(from, to)).unwrap();

    board.remove(to).unwrap();
    assert!(!board.contains(ends(&board, line).1.unwrap()));
    board.undo().unwrap();

    assert_eq!(ends(&board, line), (Some(from), Some(to)));
    assert!(board.contains(to));
    assert_eq!(board.connectors_bound_to(to), vec![line]);
}

/// Cut is a copy (a read) and the delete of the selection, one group. Its undo restores the
/// whole selection under the ids it had.
#[test]
fn a_cut_undone_and_redone_keeps_every_id() {
    let mut board = Board::new();
    let ids: Vec<ItemId> =
        (0..4).map(|i| board.add(sticky("n", f64::from(i) * 250.0, 0.0)).unwrap()).collect();
    let copied: Vec<Item> = ids[1..3].iter().map(|id| board.item(*id).unwrap()).collect();

    board.begin_undo_group().unwrap();
    for item in &copied {
        board.remove(item.id).unwrap();
    }
    board.end_undo_group();
    assert_eq!(board.item_ids(), vec![ids[0], ids[3]]);

    board.undo().unwrap();
    assert_eq!(board.item_ids(), ids);
    for item in &copied {
        assert_eq!(&board.item(item.id).unwrap(), item, "came back different");
    }
    board.redo().unwrap();
    assert_eq!(board.item_ids(), vec![ids[0], ids[3]]);
    board.undo().unwrap();
    assert_eq!(board.item_ids(), ids);
}

/// Ungroup at the document level: the members move out, the group goes — one step. Undone, it
/// is the same group with the same members; redone and undone again, still the same.
#[test]
fn an_ungroup_undone_and_redone_keeps_the_group_and_its_members() {
    let mut board = Board::new();
    let outside = board.add(sticky("outside", -500.0, 0.0)).unwrap();
    let pack = board.add(group()).unwrap();
    let a = board.add(sticky("a", 0.0, 0.0).with_parent(pack)).unwrap();
    let b = board.add(sticky("b", 200.0, 0.0).with_parent(pack)).unwrap();
    let line = board.add(wire(outside, pack)).unwrap();
    let before = board.item_ids();

    for round in 0..2 {
        board.begin_undo_group().unwrap();
        board.reparent(a, None).unwrap();
        board.reparent(b, None).unwrap();
        board.remove(pack).unwrap();
        board.end_undo_group();
        assert!(!board.contains(pack));

        assert!(board.undo().unwrap(), "round {round}");
        assert_eq!(board.item_ids(), before, "round {round}: one undo did not restore it all");
        assert_eq!(board.children(Some(pack)), vec![a, b]);
        assert_eq!(ends(&board, line).1, Some(pack));

        assert!(board.redo().unwrap());
        assert!(!board.contains(pack));
        assert_eq!(board.parent_of(a), None);
        assert!(board.undo().unwrap());
        assert_eq!(board.item_ids(), before);
    }
}

#[test]
fn the_kept_id_survives_a_save_and_a_reload() {
    let mut board = Board::new();
    let from = board.add(sticky("from", 0.0, 0.0)).unwrap();
    let note = board.add(sticky("note", 0.0, 0.0)).unwrap();
    let line = board.add(wire(from, note)).unwrap();
    board.remove(note).unwrap();
    board.undo().unwrap();

    let reloaded = Board::from_bytes(&board.to_bytes().unwrap()).unwrap();
    assert_eq!(reloaded.item_ids(), vec![from, note, line]);
    assert!(reloaded.contains(note));
    assert_eq!(ends(&reloaded, line), (Some(from), Some(note)));

    // Incremental persistence takes the same path: a snapshot plus the updates since.
    let mut saved = Board::from_bytes(&board.to_bytes().unwrap()).unwrap();
    let at = saved.version();
    saved.remove(note).unwrap();
    saved.undo().unwrap();
    let mut replayed = Board::from_bytes(&board.to_bytes().unwrap()).unwrap();
    replayed.apply(&saved.export_since(&at).unwrap()).unwrap();
    assert_eq!(replayed.item_ids(), vec![from, note, line]);
}

/// Restore (`vellum_io::restore`, `LoroDoc::revert_to`) re-creates what was deleted since the
/// point the same way an undo does. It comes back under its id.
#[test]
fn a_restore_brings_a_deleted_item_back_under_its_id() {
    let mut board = Board::new();
    let from = board.add(sticky("from", 0.0, 0.0)).unwrap();
    let note = board.add(sticky("note", 0.0, 0.0)).unwrap();
    let line = board.add(wire(from, note)).unwrap();
    let point: Frontiers = board.crdt().oplog_frontiers();

    board.remove(note).unwrap();
    board.add(sticky("later", 0.0, 0.0)).unwrap();
    board.begin_undo_group().unwrap();
    board.crdt().revert_to(&point).unwrap();
    board.crdt().commit();
    board.end_undo_group();

    assert_eq!(board.item_ids(), vec![from, note, line]);
    assert_eq!(ends(&board, line), (Some(from), Some(note)));
}

// ----- boards written before items carried their id ---------------------------------------

#[test]
fn an_item_from_before_ids_keeps_its_id_through_undo_redo_and_a_reload() {
    let mut board = Board::new();
    let keep = legacy(&mut board, sticky("keep", 0.0, 0.0));
    let old = legacy(&mut board, sticky("old", 300.0, 0.0));
    let line = legacy(&mut board, wire(keep, old));
    assert!(identity::stored(&board.items, old.tree_id()).is_none(), "not a legacy item");

    board.remove(old).unwrap();
    assert!(board.undo().unwrap());
    assert!(board.contains(old), "a legacy item lost its id through the undo");
    assert_eq!(board.item_ids(), vec![keep, old, line]);
    assert_ne!(node_of(&board, old), old.tree_id(), "not a re-creation: test is vacuous");
    assert_eq!(ends(&board, line), (Some(keep), Some(old)));

    // The stamp is not an edit of the user's: nothing new to undo, the redo still there.
    assert!(board.can_redo());
    assert!(board.redo().unwrap());
    assert!(!board.contains(old));
    assert!(board.undo().unwrap());
    assert!(board.contains(old));

    let reloaded = Board::from_bytes(&board.to_bytes().unwrap()).unwrap();
    assert_eq!(reloaded.item_ids(), vec![keep, old, line]);
    assert!(reloaded.contains(old));
}

#[test]
fn a_legacy_frame_brings_its_legacy_contents_back_under_their_ids() {
    let mut board = Board::new();
    let bay = legacy(&mut board, frame(0.0, 0.0));
    let a = legacy(&mut board, sticky("a", 10.0, 10.0).with_parent(bay));
    let b = board.add(sticky("b (new)", 20.0, 20.0).with_parent(bay)).unwrap();
    let c = legacy(&mut board, sticky("c", 30.0, 30.0).with_parent(a));
    let before = board.item_ids();

    board.remove(bay).unwrap();
    board.undo().unwrap();
    assert_eq!(board.item_ids(), before);
    assert_eq!(board.parent_of(c), Some(a));
    for round in 0..2 {
        board.redo().unwrap();
        assert!(board.is_empty(), "round {round}");
        board.undo().unwrap();
        assert_eq!(board.item_ids(), before, "round {round}");
    }
    let _ = b;
}

/// The probe is why: a stamp written just before the delete would have to be its own commit
/// outside the step, and that splits a group into two undo steps.
#[test]
fn ungrouping_a_legacy_group_is_still_one_undo_step() {
    let mut board = Board::new();
    let pack = legacy(&mut board, group());
    let a = legacy(&mut board, sticky("a", 0.0, 0.0).with_parent(pack));
    let b = legacy(&mut board, sticky("b", 200.0, 0.0).with_parent(pack));
    let before = board.item_ids();
    // Start from an empty undo stack, as a freshly opened board does.
    let mut board = Board::from_bytes(&board.to_bytes().unwrap()).unwrap();

    board.begin_undo_group().unwrap();
    board.reparent(a, None).unwrap();
    board.reparent(b, None).unwrap();
    board.remove(pack).unwrap();
    board.end_undo_group();

    assert!(board.undo().unwrap());
    assert!(!board.can_undo(), "the Ungroup took more than one undo step");
    assert_eq!(board.item_ids(), before);
    assert_eq!(board.children(Some(pack)), vec![a, b]);
    assert!(board.redo().unwrap());
    assert!(!board.can_redo(), "the redo took more than one step");
    assert_eq!(undo_steps(&mut board), 1);
    assert_eq!(board.item_ids(), before);
}

/// A board as Velm 1.1.0 wrote it, built with Loro alone — no `Board` code involved — opens,
/// reads, and keeps its ids through a delete and an undo.
#[test]
fn a_board_written_before_ids_opens_unchanged_and_keeps_its_ids() {
    let doc = LoroDoc::new();
    let meta = doc.get_map("board");
    meta.insert("schema", 2).unwrap();
    meta.insert("title", "Old").unwrap();
    let tree = doc.get_tree("items");
    tree.enable_fractional_index(0);
    let mut nodes = Vec::new();
    for (i, word) in ["left", "right"].into_iter().enumerate() {
        let node = tree.create(None).unwrap();
        let item = tree.get_meta(node).unwrap();
        item.insert("kind", "sticky").unwrap();
        for (key, value) in [("x", i as f64 * 400.0), ("y", 0.0), ("w", 199.0), ("h", 228.0)] {
            item.insert(key, value).unwrap();
        }
        let text = item.insert_container("text", loro::LoroText::new()).unwrap();
        text.insert(0, word).unwrap();
        nodes.push(node);
    }
    let line = tree.create(None).unwrap();
    let item = tree.get_meta(line).unwrap();
    item.insert("kind", "connector").unwrap();
    for (side, node) in [("start", nodes[0]), ("end", nodes[1])] {
        let end = item.insert_container(side, LoroMap::new()).unwrap();
        end.insert("target", node.to_string()).unwrap();
        end.insert("ax", 0.5).unwrap();
        end.insert("ay", 0.5).unwrap();
    }
    doc.commit();
    let bytes = doc.export(ExportMode::Snapshot).unwrap();
    let state_before = doc.get_deep_value();

    let mut board = Board::from_bytes(&bytes).unwrap();
    let [left, right] = [nodes[0], nodes[1]].map(ItemId::from_tree_id);
    let line = ItemId::from_tree_id(line);
    assert_eq!(board.item_ids(), vec![left, right, line], "ids are the tree ids, as before");
    assert_eq!(board.item(right).unwrap().kind.text().unwrap().to_plain(), "right");
    assert_eq!(ends(&board, line), (Some(left), Some(right)));
    // Opening wrote nothing but what every older board gets: the schema stamp.
    let reopened = LoroDoc::from_snapshot(&board.to_bytes().unwrap()).unwrap();
    let mut expected = state_before.into_map().unwrap();
    std::sync::Arc::make_mut(&mut expected)
        .get_mut("board")
        .and_then(|board| match board {
            LoroValue::Map(map) => {
                std::sync::Arc::make_mut(map).insert("schema".into(), SCHEMA_VERSION.into());
                Some(())
            }
            _ => None,
        })
        .unwrap();
    assert_eq!(reopened.get_deep_value(), LoroValue::Map(expected), "loading changed the board");

    board.remove(right).unwrap();
    board.undo().unwrap();
    assert_eq!(board.item_ids(), vec![left, right, line]);
    assert_eq!(ends(&board, line), (Some(left), Some(right)));
}

/// A connector an older build bound to a re-created node's own id — the only id that build
/// could see — still names the item.
#[test]
fn a_binding_to_a_re_created_nodes_raw_id_names_the_item() {
    let mut board = Board::new();
    let from = board.add(sticky("from", 0.0, 0.0)).unwrap();
    let note = board.add(sticky("note", 0.0, 0.0)).unwrap();
    board.remove(note).unwrap();
    board.undo().unwrap();
    let raw = ItemId::from_tree_id(node_of(&board, note));
    assert_ne!(raw, note);

    let line = legacy(&mut board, wire(from, raw));
    assert_eq!(ends(&board, line), (Some(from), Some(note)));
    assert_eq!(board.connectors_bound_to(note), vec![line]);
    assert_eq!(board.rebind_connectors(note, Some(from)).unwrap(), 1);
    assert_eq!(ends(&board, line), (Some(from), Some(from)));
}

// ----- other peers ------------------------------------------------------------------------

/// Peer A deletes and undoes; peer B, which only ever imports, sees the item under the same
/// id, and its own connector to that item binds again.
#[test]
fn another_peer_sees_the_undone_item_under_its_id() {
    let mut a = Board::new();
    let note = a.add(sticky("note", 0.0, 0.0)).unwrap();
    let mut b = Board::from_bytes(&a.to_bytes().unwrap()).unwrap();
    let anchor = b.add(sticky("anchor", 500.0, 0.0)).unwrap();
    let line = b.add(wire(anchor, note)).unwrap();
    sync(&b, &mut a);

    a.remove(note).unwrap();
    sync(&a, &mut b);
    assert!(!b.contains(note));
    a.undo().unwrap();
    sync(&a, &mut b);

    assert!(b.contains(note));
    assert_eq!(b.item_ids(), a.item_ids());
    assert_eq!(ends(&b, line), (Some(anchor), Some(note)));
    assert_eq!(b.connectors_bound_to(note), vec![line]);
    // And B can edit it by that id, which reaches A.
    b.set_position(note, 77.0, 0.0).unwrap();
    sync(&b, &mut a);
    assert_eq!(a.item(note).unwrap().placement.x, 77.0);
}

/// The same for a legacy item: A's stamp travels to B like any other change.
#[test]
fn another_peer_sees_a_legacy_item_under_its_id_after_an_undo() {
    let mut a = Board::new();
    let old = legacy(&mut a, sticky("old", 0.0, 0.0));
    let mut a = Board::from_bytes(&a.to_bytes().unwrap()).unwrap();
    let mut b = Board::from_bytes(&a.to_bytes().unwrap()).unwrap();

    a.remove(old).unwrap();
    a.undo().unwrap();
    sync(&a, &mut b);
    assert_eq!(b.item_ids(), vec![old]);
    assert!(b.contains(old));
}

/// A delete undone on one peer while the other moves the item into a frame: both converge on
/// the same board, the item under its own id.
#[test]
fn concurrent_edits_around_an_undone_delete_converge_on_one_id() {
    let mut a = Board::new();
    let bay = a.add(frame(0.0, 0.0)).unwrap();
    let note = a.add(sticky("note", 10.0, 10.0)).unwrap();
    let mut b = Board::from_bytes(&a.to_bytes().unwrap()).unwrap();

    a.remove(note).unwrap();
    a.undo().unwrap();
    b.reparent(note, Some(bay)).unwrap();
    b.set_position(note, 42.0, 42.0).unwrap();

    let (a_at, b_at) = (a.version(), b.version());
    let (to_b, to_a) = (a.export_since(&b_at).unwrap(), b.export_since(&a_at).unwrap());
    a.apply(&to_a).unwrap();
    b.apply(&to_b).unwrap();

    assert_eq!(a.item_ids(), b.item_ids(), "the peers disagree");
    let ids = a.item_ids();
    let unique: std::collections::HashSet<_> = ids.iter().collect();
    assert_eq!(unique.len(), ids.len(), "one id named two items");
    assert!(a.contains(note) && b.contains(note));
    assert_eq!(a.item(note).unwrap(), b.item(note).unwrap());
}

/// Two peers restoring the same point both re-create the deleted item. Both copies stay on the
/// board (as they would have before), the item's id names exactly one of them — the same one
/// on both peers — and no id is shared.
#[test]
fn two_peers_restoring_the_same_point_agree_on_which_copy_keeps_the_id() {
    let mut a = Board::new();
    let note = a.add(sticky("note", 0.0, 0.0)).unwrap();
    let point = a.crdt().oplog_frontiers();
    a.remove(note).unwrap();
    let mut b = Board::from_bytes(&a.to_bytes().unwrap()).unwrap();

    for board in [&mut a, &mut b] {
        board.crdt().revert_to(&point).unwrap();
        board.crdt().commit();
        assert_eq!(board.item_ids(), vec![note]);
    }
    let (a_at, b_at) = (a.version(), b.version());
    let (to_b, to_a) = (a.export_since(&b_at).unwrap(), b.export_since(&a_at).unwrap());
    a.apply(&to_a).unwrap();
    b.apply(&to_b).unwrap();

    let ids = a.item_ids();
    assert_eq!(ids.len(), 2, "both copies are on the board");
    assert_eq!(ids, b.item_ids(), "the peers named the copies differently");
    assert_eq!(ids.iter().filter(|id| **id == note).count(), 1);
    assert!(a.contains(note));
    assert_eq!(a.item(note).unwrap(), b.item(note).unwrap());
    let other = *ids.iter().find(|id| **id != note).unwrap();
    assert!(a.contains(other) && b.contains(other));
    // Each copy can be told apart and deleted on its own.
    a.remove(other).unwrap();
    assert_eq!(a.item_ids(), vec![note]);
}

// ----- what it costs ----------------------------------------------------------------------

/// The id in every item's metadata is the one thing this adds to a file. Measured, not guessed:
/// it has to stay a small fraction of a board.
#[test]
fn carrying_the_id_costs_little_in_the_file() {
    let mut with = Board::new();
    let mut without = Board::new();
    for i in 0..1000 {
        let item = sticky(&format!("note number {i}"), f64::from(i) * 7.0, f64::from(i % 31) * 9.0);
        with.add(item.clone()).unwrap();
        legacy(&mut without, item);
    }
    let (with, without) = (with.to_bytes().unwrap().len(), without.to_bytes().unwrap().len());
    let extra = with as f64 / without as f64 - 1.0;
    eprintln!("1000 stickies: {without} bytes without ids, {with} with (+{:.1}%)", extra * 100.0);
    assert!(extra < 0.15, "ids cost {:.1}% of the file", extra * 100.0);
}
