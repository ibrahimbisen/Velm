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
/// metadata, and no id in it. Written straight to Loro, so nothing of `Board`'s runs.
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
    board.revert_to(&point).unwrap();

    assert_eq!(board.item_ids(), vec![from, note, line]);
    assert_eq!(ends(&board, line), (Some(from), Some(note)));
}

// ----- boards written before items carried their id ---------------------------------------

/// Opening writes nothing; the first edit stamps every older item, in a commit of its own
/// that is not an undo step, and the edit stays exactly one.
#[test]
fn the_first_edit_stamps_older_items_outside_the_undo_stack() {
    let mut seed = Board::new();
    let a = legacy(&mut seed, sticky("a", 0.0, 0.0));
    let b = legacy(&mut seed, frame(500.0, 0.0));
    let c = legacy(&mut seed, sticky("c", 10.0, 10.0).with_parent(b));
    let mut board = Board::from_bytes(&seed.to_bytes().unwrap()).unwrap();
    let stamps = |board: &Board| -> Vec<Option<TreeID>> {
        [a, b, c].iter().map(|id| identity::stored(&board.items, node_of(board, *id))).collect()
    };
    assert_eq!(stamps(&board), vec![None; 3], "opening wrote ids");
    let _ = board.items().unwrap();
    assert_eq!(stamps(&board), vec![None; 3], "reading wrote ids");

    board.set_position(a, 5.0, 5.0).unwrap();
    assert_eq!(stamps(&board), vec![Some(a.tree_id()), Some(b.tree_id()), Some(c.tree_id())]);
    assert!(board.undo().unwrap());
    assert_eq!(board.item(a).unwrap().placement.x, 0.0);
    assert!(!board.can_undo(), "the stamping became an undo step");
    assert_eq!(stamps(&board), vec![Some(a.tree_id()), Some(b.tree_id()), Some(c.tree_id())]);
    assert!(board.redo().unwrap());
    assert_eq!(board.item(a).unwrap().placement.x, 5.0);
}

/// Two devices opening the same older board stamp it each, at once. They wrote the same
/// values, so they agree, and an undo on one is seen under the same ids on the other.
#[test]
fn two_peers_stamping_the_same_older_board_agree() {
    let mut seed = Board::new();
    let left = legacy(&mut seed, sticky("left", 0.0, 0.0));
    let right = legacy(&mut seed, sticky("right", 400.0, 0.0));
    let line = legacy(&mut seed, wire(left, right));
    let bytes = seed.to_bytes().unwrap();
    let (mut a, mut b) = (Board::from_bytes(&bytes).unwrap(), Board::from_bytes(&bytes).unwrap());

    a.set_position(left, 1.0, 0.0).unwrap();
    b.set_position(right, 401.0, 0.0).unwrap();
    let (a_at, b_at) = (a.version(), b.version());
    let (to_b, to_a) = (a.export_since(&b_at).unwrap(), b.export_since(&a_at).unwrap());
    a.apply(&to_a).unwrap();
    b.apply(&to_b).unwrap();

    for id in [left, right, line] {
        assert_eq!(identity::stored(&a.items, id.tree_id()), Some(id.tree_id()));
        assert_eq!(identity::stored(&b.items, id.tree_id()), Some(id.tree_id()));
    }
    assert_eq!(a.items().unwrap(), b.items().unwrap());
    a.remove(right).unwrap();
    a.undo().unwrap();
    sync(&a, &mut b);
    assert_eq!(b.item_ids(), vec![left, right, line]);
    assert_eq!(ends(&b, line), (Some(left), Some(right)));
}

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

/// The stamping is done before the group opens: inside it, its commit — kept out of the undo
/// stack — would split the group into two steps.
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
    let items_before = tree.get_value_with_meta();

    let mut board = Board::from_bytes(&bytes).unwrap();
    let [left, right] = [nodes[0], nodes[1]].map(ItemId::from_tree_id);
    let line = ItemId::from_tree_id(line);
    assert_eq!(board.item_ids(), vec![left, right, line], "ids are the tree ids, as before");
    assert_eq!(board.item(right).unwrap().kind.text().unwrap().to_plain(), "right");
    assert_eq!(ends(&board, line), (Some(left), Some(right)));
    // Opening wrote nothing but what every older board gets: the schema stamp. Not an id.
    let reopened = LoroDoc::from_snapshot(&board.to_bytes().unwrap()).unwrap();
    let items_after = reopened.get_tree("items").get_value_with_meta();
    assert_eq!(items_after, items_before, "loading wrote items");
    assert_eq!(reopened.get_map("board").get("title").unwrap().into_value().unwrap(), "Old".into());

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
        board.revert_to(&point).unwrap();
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

// ----- an undo across an import -------------------------------------------------------------

/// The Loro behaviour behind the worst case, pinned so that an upgrade that changes it is
/// noticed: undoing the first edit made after an import deletes and re-creates **every** node
/// in the tree, the other peer's included, under new ids — here for a one-field edit.
#[test]
fn loro_rebuilds_the_whole_tree_when_undoing_the_first_edit_after_an_import() {
    let a = LoroDoc::new();
    let tree = a.get_tree("items");
    tree.enable_fractional_index(0);
    let mut undo = loro::UndoManager::new(&a);
    let note = tree.create(None).unwrap();
    tree.get_meta(note).unwrap().insert("kind", "sticky").unwrap();
    a.commit();
    let b = LoroDoc::from_snapshot(&a.export(ExportMode::Snapshot).unwrap()).unwrap();
    let theirs = b.get_tree("items").create(None).unwrap();
    b.commit();
    a.import(&b.export(ExportMode::updates(&a.oplog_vv())).unwrap()).unwrap();

    tree.get_meta(note).unwrap().insert("x", 5.0).unwrap();
    a.commit();
    assert!(undo.undo().unwrap());
    a.commit();

    let alive = |node: TreeID| matches!(tree.is_node_deleted(&node), Ok(false));
    assert!(
        !alive(note) && !alive(theirs),
        "Loro 1.13.7 re-creates both; if this fails, Loro changed, and crate::identity's notes \
         on the rebuild want revisiting"
    );
    assert_eq!(tree.children(None::<TreeID>).unwrap().len(), 2);
}

/// What that does to a board — and that it no longer matters: every item, this peer's and
/// the other's, keeps its id and its bindings through the undo, on both peers.
#[test]
fn an_undo_across_an_import_keeps_every_id() {
    let mut a = Board::new();
    let note = a.add(sticky("note", 0.0, 0.0)).unwrap();
    let mut b = Board::from_bytes(&a.to_bytes().unwrap()).unwrap();
    let anchor = b.add(sticky("anchor", 500.0, 0.0)).unwrap();
    let line = b.add(wire(anchor, note)).unwrap();
    sync(&b, &mut a);
    let before = a.item_ids();

    a.set_position(note, 40.0, 0.0).unwrap();
    assert!(a.undo().unwrap());

    assert_eq!(a.item_ids(), before);
    assert!(
        before.iter().all(|id| node_of(&a, *id) != id.tree_id()),
        "Loro did not rebuild the tree: test is vacuous"
    );
    assert_eq!(a.item(note).unwrap().placement.x, 0.0);
    assert_eq!(ends(&a, line), (Some(anchor), Some(note)));
    assert_eq!(a.connectors_bound_to(note), vec![line]);

    sync(&a, &mut b);
    assert_eq!(b.item_ids(), before);
    assert_eq!(ends(&b, line), (Some(anchor), Some(note)));
    // An edit B makes afterwards by the old id reaches the node A sees.
    b.set_position(anchor, 1.0, 2.0).unwrap();
    sync(&b, &mut a);
    assert_eq!(a.item(anchor).unwrap().placement.x, 1.0);
}

/// The same for a board from before ids: once stamped, its items ride through the rebuild.
#[test]
fn an_undo_across_an_import_keeps_older_items_ids_too() {
    let mut seed = Board::new();
    let left = legacy(&mut seed, sticky("left", 0.0, 0.0));
    let right = legacy(&mut seed, frame(400.0, 0.0));
    let inside = legacy(&mut seed, sticky("inside", 410.0, 10.0).with_parent(right));
    let line = legacy(&mut seed, wire(left, inside));
    let bytes = seed.to_bytes().unwrap();
    let (mut a, mut b) = (Board::from_bytes(&bytes).unwrap(), Board::from_bytes(&bytes).unwrap());
    // A stamps the older items with its first edit, B takes that in and adds one of its own,
    // and A takes that in: A's next edit is its first after an import.
    a.set_title("stamped here").unwrap();
    sync(&a, &mut b);
    b.add(sticky("from b", 0.0, 900.0)).unwrap();
    sync(&b, &mut a);
    let before = a.item_ids();

    a.set_position(left, 9.0, 9.0).unwrap();
    assert!(a.undo().unwrap());

    assert_eq!(a.item_ids(), before);
    assert!(node_of(&a, left) != left.tree_id(), "Loro did not rebuild the tree: test is vacuous");
    assert_eq!(a.parent_of(inside), Some(right));
    assert_eq!(ends(&a, line), (Some(left), Some(inside)));
    sync(&a, &mut b);
    assert_eq!(b.item_ids(), before);
}

/// Every undo across an import re-creates every node, so a table that kept every node it ever
/// filed would grow by the whole board each time. It keeps the live ones.
#[test]
fn undo_after_undo_across_imports_keeps_the_table_to_the_live_items() {
    let mut a = Board::new();
    let ids: Vec<ItemId> =
        (0..20).map(|i| a.add(sticky("n", f64::from(i) * 250.0, 0.0)).unwrap()).collect();
    let mut b = Board::from_bytes(&a.to_bytes().unwrap()).unwrap();
    let mut theirs = Vec::new();
    for round in 0..6 {
        theirs.push(b.add(sticky("theirs", 0.0, 300.0 * theirs.len() as f64)).unwrap());
        sync(&b, &mut a);
        a.set_position(ids[round % ids.len()], 1.0, 1.0).unwrap();
        assert!(a.undo().unwrap());
        sync(&a, &mut b);
        let live = a.item_ids();
        assert!(ids.iter().chain(&theirs).all(|id| live.contains(id)), "round {round}");
        assert!(a.identity.filed() <= live.len(), "round {round}: {} filed", a.identity.filed());
    }
    assert_eq!(a.item_ids(), b.item_ids());
}

/// An item an older build deleted has no id in any version, and a restore can still bring it
/// back: it is paired with the node Loro re-creates for it by where that node stands.
#[test]
fn a_restore_brings_back_an_item_deleted_before_ids_were_kept() {
    let mut board = Board::new();
    let from = legacy(&mut board, sticky("from", 0.0, 0.0));
    let bay = legacy(&mut board, frame(300.0, 0.0));
    let old = legacy(&mut board, sticky("old", 310.0, 10.0).with_parent(bay));
    let line = legacy(&mut board, wire(from, old));
    let point = board.crdt().oplog_frontiers();
    // The older build deletes the frame, and the sticky in it, before any of this existed.
    board.items.delete(bay.tree_id()).unwrap();
    board.doc.commit();
    // This build then edits: everything alive is stamped, the deleted two are not.
    board.set_position(from, 1.0, 1.0).unwrap();
    assert!(!board.contains(bay) && !board.contains(old));

    board.revert_to(&point).unwrap();

    assert_eq!(board.item_ids(), vec![from, bay, old, line]);
    assert_ne!(node_of(&board, bay), bay.tree_id(), "not a re-creation: test is vacuous");
    assert_eq!(board.parent_of(old), Some(bay));
    assert_eq!(ends(&board, line), (Some(from), Some(old)));
    assert_eq!(board.item(from).unwrap().placement.x, 0.0);
    // And the restore is one undo step, its redo another.
    assert!(board.undo().unwrap());
    assert!(!board.contains(bay));
    assert_eq!(board.item(from).unwrap().placement.x, 1.0);
    assert!(board.redo().unwrap());
    assert_eq!(board.item_ids(), vec![from, bay, old, line]);
}

// ----- what it costs ----------------------------------------------------------------------

/// The id in every item's metadata is the one thing this adds to a file. Measured, not guessed,
/// on two boards: plain stickies, where an item is small and the id weighs most, and a mix of
/// stickies, ink, pictures and shapes.
#[test]
fn carrying_the_id_costs_little_in_the_file() {
    let mixed = |i: u32| -> NewItem {
        let at = Placement::new(f64::from(i) * 7.0, f64::from(i % 31) * 9.0, 200.0, 120.0);
        match i % 4 {
            0 => sticky(&format!("Check the coolant line near bracket {i} first"), at.x, at.y),
            1 => NewItem::new(
                ItemKind::Ink {
                    points: (0..200)
                        .map(|p| Point::new(f64::from(p) * 1.5, f64::from(p % 17) * 2.25))
                        .collect(),
                    color: None,
                    thickness: 2.0,
                },
                at,
            ),
            2 => NewItem::new(
                ItemKind::Image {
                    asset_id: format!("{:064x}", u64::from(i).wrapping_mul(0x9E37_79B9_7F4A_7C15)),
                    crop: None,
                },
                at,
            ),
            _ => NewItem::new(
                ItemKind::Shape { form: "rect".into(), text: StyledText::plain("Pump") },
                at,
            ),
        }
    };
    let stickies = |i: u32| sticky(&format!("note number {i}"), f64::from(i), 0.0);
    type Make<'a> = &'a dyn Fn(u32) -> NewItem;
    let boards: [(&str, Make<'_>, f64); 2] = [("stickies", &stickies, 0.16), ("mixed", &mixed, 0.10)];
    for (name, make, most) in boards {
        let (mut with, mut without) = (Board::new(), Board::new());
        for i in 0..1000 {
            with.add(make(i)).unwrap();
            legacy(&mut without, make(i));
        }
        let (with, without) = (with.to_bytes().unwrap().len(), without.to_bytes().unwrap().len());
        let extra = with as f64 / without as f64 - 1.0;
        let each = (with - without) as f64 / 1000.0;
        eprintln!(
            "1000 {name}: {without} bytes without ids, {with} with (+{:.1}%, {each:.1} bytes an item)",
            extra * 100.0
        );
        assert!(extra < most, "{name}: ids cost {:.1}% of the file", extra * 100.0);
        assert!(each < 64.0, "{name}: {each:.1} bytes an item");
    }
}
