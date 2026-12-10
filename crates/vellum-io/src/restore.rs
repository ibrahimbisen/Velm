//! Restore points: putting a board back the way one has it, and saying what that changes.
//!
//! # Forward, never a rewrite
//!
//! The desktop store's `BoardDb::restore` replaces the board's whole chunk chain with the
//! point's snapshot, and its own doc comment names the cost: *"a peer that still holds the
//! newer operations will merge them back in"*. A board open in a browser tab, on a phone
//! and on the Mac at once is exactly that peer, three times over.
//!
//! So [`restore`] writes the restore as **new operations** — Loro's `revert_to`, which diffs
//! the board as it is against the point's version and applies the difference as local edits.
//! Three things follow, and they are the reason for doing it this way:
//!
//! - **Every edit since the point is still in the history.** Nothing is discarded, so the
//!   version being replaced can itself be restored later — from the board's own history,
//!   not only from a "before restore" snapshot somebody remembered to take.
//! - **It is one undo step.** It runs inside one undo group, so `⌘Z` straight after a restore
//!   puts the board back as it was a moment ago.
//! - **It syncs like any other edit.** The new operations go out through the ordinary push,
//!   and a peer that never saw them converges on the restored board instead of merging the
//!   newer state back over it.
//!
//! # A point whose history this board does not hold
//!
//! Normally every operation behind a point is already in the board: the server took the
//! point from this board's own document. Two things break that, and both are handled by
//! importing the point's history before reverting to it:
//!
//! - **The tab is behind the server.** A point taken a moment ago can hold a collaborator's
//!   edit the tab has not polled yet. Importing it is exactly what the next poll would do.
//! - **The desktop rewrote the chain.** After `BoardDb::restore`, points taken between the
//!   restored one and the restore hold operations the rewritten document dropped. Importing
//!   them merges that branch back in as history and the revert then lands on the point. The
//!   one visible cost: an undo of *that* restore returns to the merged state, not the exact
//!   pre-restore one — the server's "before restore" point still holds that.
//!
//! The import is a remote change, like a poll, and so is not itself undoable — only the
//! revert is. A point from a **different board** shares no history at all and is refused:
//! importing it would merge two unrelated boards into one.

use std::collections::HashMap;

use loro::{Frontiers, LoroDoc, LoroValue, VersionVector};
use vellum_doc::{Board, Item, ItemId, ItemKind, SCHEMA_VERSION};

/// The root map a board keeps its own fields in, and the key of its schema marker.
///
/// `vellum-doc` keeps both private. They are file format — every board ever written uses
/// them — so they cannot change without a migration, and a test below proves this reads the
/// marker `Board::from_bytes` itself reads.
const META: &str = "board";
const SCHEMA: &str = "schema";

/// Why a restore did not happen. Nothing was written when any of these is returned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestoreError {
    /// The bytes are not a Loro snapshot of a Velm board.
    NotABoard(String),
    /// Written by a newer Velm than this one.
    TooNew { found: i64, supported: i64 },
    /// A snapshot of some other board: no operation in common with this one.
    OtherBoard,
    /// An undo group was already open — something upstream leaked one. It has been closed,
    /// so the next attempt succeeds.
    Busy,
    /// Loro refused the write.
    Write(String),
}

impl std::fmt::Display for RestoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotABoard(why) => write!(f, "that restore point is not a readable board ({why})"),
            Self::TooNew { found, supported } => write!(
                f,
                "that restore point was saved by a newer Velm (format {found}, this one reads {supported})"
            ),
            Self::OtherBoard => f.write_str("that restore point belongs to a different board"),
            Self::Busy => f.write_str("another edit was still open; try again"),
            Self::Write(why) => write!(f, "the board refused the restore ({why})"),
        }
    }
}

impl std::error::Error for RestoreError {}

/// What a restore did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Restored {
    /// Whether the document changed. Restoring the version a board is already at writes
    /// nothing, and the caller should not push or announce anything.
    pub changed: bool,
    /// Whether the point's history had to be imported first — see the module header.
    pub imported_history: bool,
    /// Items on the board afterwards.
    pub items: usize,
}

/// Makes `board` look exactly as `point` — the bytes of a restore point — has it, as new,
/// undoable edits. See the module header.
///
/// On every error path nothing has been written, with one deliberate exception: once the
/// point's history has been imported it stays imported, because it is real history of this
/// board and the next sync would bring it anyway.
pub fn restore(board: &mut Board, point: &[u8]) -> Result<Restored, RestoreError> {
    let doc = LoroDoc::from_snapshot(point)
        .map_err(|error| RestoreError::NotABoard(error.to_string()))?;
    let found =
        schema_of(&doc).ok_or_else(|| RestoreError::NotABoard("no schema marker".into()))?;
    if found > SCHEMA_VERSION {
        return Err(RestoreError::TooNew {
            found,
            supported: SCHEMA_VERSION,
        });
    }
    if !shares_history(&board.crdt().oplog_vv(), &doc.oplog_vv()) {
        return Err(RestoreError::OtherBoard);
    }

    // The point's own version, read from its document *as stored*. `Board::from_bytes` would
    // stamp an old schema as it loads, which is a commit — a version this board has never
    // seen and could never revert to.
    let target: Frontiers = doc.oplog_frontiers();
    drop(doc);

    let imported_history = !holds(&board.crdt().oplog_vv(), &target);
    if imported_history {
        board
            .apply(point)
            .map_err(|error| RestoreError::Write(error.to_string()))?;
    }
    if board.crdt().state_frontiers() == target {
        return Ok(Restored {
            changed: false,
            imported_history,
            items: board.item_count(),
        });
    }

    let before = board.crdt().oplog_vv();
    if board.begin_undo_group().is_err() {
        // `edit::grouped`'s rescue: a leaked group is closed rather than left to refuse every
        // grouped operation after it.
        board.end_undo_group();
        return Err(RestoreError::Busy);
    }
    let written = revert(board, &target).and_then(|()| rebind_recreated(board, point));
    board.end_undo_group();
    written?;

    Ok(Restored {
        changed: board.crdt().oplog_vv() != before,
        imported_history,
        items: board.item_count(),
    })
}

/// The revert and the schema re-stamp, inside the caller's undo group.
///
/// `Board::revert_to` is Loro's `revert_to` with every item it brings back kept under the id
/// it had, so selections, links and agent handles on a restored item still name it.
fn revert(board: &mut Board, target: &Frontiers) -> Result<(), RestoreError> {
    board
        .revert_to(target)
        .map_err(|error| RestoreError::Write(error.to_string()))?;
    let doc = board.crdt();
    // A point older than the current format brings its old schema marker back with it. The
    // content is old too, so the marker is not *wrong* — but the next edit in this build can
    // write what that format cannot hold, and an older build would then open the board and
    // drop it on save. `Board::from_bytes` stamps on load for the same reason.
    let meta = doc.get_map(META);
    if schema_of(doc).is_some_and(|found| found < SCHEMA_VERSION) {
        meta.insert(SCHEMA, SCHEMA_VERSION)
            .map_err(|error| RestoreError::Write(error.to_string()))?;
    }
    doc.commit();
    Ok(())
}

/// Points connectors at the items a revert had to re-create, if any came back under a new id.
///
/// Loro re-creates a deleted tree node as a new node, and an item whose id changed would
/// leave a connector the point bound to it naming the old one: a line drawn from the right
/// place to nowhere. **`Board::revert_to` keeps every item's id**, so on a board this build
/// wrote this finds nothing to do; it stays as the net for an item `Board::revert_to` could
/// not pair (one Loro placed somewhere other than its own diff says), repaired inside the
/// same undo group, exactly as `Board::rebind_connectors` would.
///
/// Which new id belongs to which old one is read off **paint order**: the revert re-creates
/// every node at the position it had, so the point's items and the restored board's items
/// line up one for one, and a pair whose ids differ is a re-created item. Anything that does
/// not line up — a different count, a different kind or position at the same place — means
/// the alignment cannot be trusted, and nothing is rebound rather than something wrongly.
fn rebind_recreated(board: &mut Board, point: &[u8]) -> Result<(), RestoreError> {
    let Ok(then) = Board::from_bytes(point) else {
        return Ok(());
    };
    let (Ok(was), Ok(is)) = (then.items(), board.items()) else {
        return Ok(());
    };
    if was.len() != is.len() {
        log::warn!(
            "restore: {} items at the point, {} after it; connectors left as written",
            was.len(),
            is.len()
        );
        return Ok(());
    }
    let mut moved: HashMap<ItemId, ItemId> = HashMap::new();
    for (then_item, now_item) in was.iter().zip(&is) {
        if then_item.id == now_item.id {
            continue;
        }
        if then_item.kind.tag() != now_item.kind.tag() || then_item.placement != now_item.placement
        {
            log::warn!(
                "restore: the restored board does not line up with the point; connectors left as written"
            );
            return Ok(());
        }
        moved.insert(then_item.id, now_item.id);
    }
    if moved.is_empty() {
        return Ok(());
    }
    for item in &is {
        let mut kind = item.kind.clone();
        let ItemKind::Connector { start, end, .. } = &mut kind else {
            continue;
        };
        for endpoint in [start, end] {
            if let Some(fresh) = endpoint.target.and_then(|old| moved.get(&old)) {
                endpoint.target = Some(*fresh);
            }
        }
        if kind != item.kind {
            board
                .set_kind(item.id, kind)
                .map_err(|error| RestoreError::Write(error.to_string()))?;
        }
    }
    Ok(())
}

/// Reads a restore point as a board of its own, for a preview. Changes nothing anywhere.
pub fn read_point(point: &[u8]) -> Result<Board, RestoreError> {
    let doc = LoroDoc::from_snapshot(point)
        .map_err(|error| RestoreError::NotABoard(error.to_string()))?;
    if let Some(found) = schema_of(&doc)
        && found > SCHEMA_VERSION
    {
        return Err(RestoreError::TooNew {
            found,
            supported: SCHEMA_VERSION,
        });
    }
    drop(doc);
    Board::from_bytes(point).map_err(|error| RestoreError::NotABoard(error.to_string()))
}

/// How a restore point differs from the board as it is, by item.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Changes {
    /// On the point and not on the board: a restore brings these back.
    pub brought_back: usize,
    /// On the board and not on the point: a restore takes these away.
    pub removed: usize,
    /// On both, and different in any field — where, how it looks, what it says, what it is in,
    /// what it connects.
    pub changed: usize,
    /// On both and identical — counting an item that is back under a new id.
    pub same: usize,
    /// Whether the board's name differs.
    pub retitled: bool,
}

impl Changes {
    /// Whether a restore would change anything at all.
    pub fn is_empty(&self) -> bool {
        self.brought_back == 0 && self.removed == 0 && self.changed == 0 && !self.retitled
    }
}

/// Compares `point` with `current`, item by item, as a person looking at both would.
///
/// First by [`ItemId`]. Then, for what is left on each side, by **what the item is** — kind,
/// place, look and content — because an item can be the same and not under the same id: one
/// deleted and drawn again exactly, or one a restore by an older build brought back under a
/// new id (see [`rebind_recreated`]). Matched by id alone, such a board read as *"brings back
/// 4 items and removes 4 items added since"* against that same point, when nothing on it
/// would change. A match by
/// content then has its references — the frame it is in, what its ends attach to — read
/// through the ids the matching found, so an item inside a re-created frame, or a line to a
/// re-created sticky, is "the same" exactly when it is.
///
/// An item that cannot be read on either side is skipped rather than failing the comparison.
pub fn compare(current: &Board, point: &Board) -> Changes {
    let now: Vec<Item> = current.items().unwrap_or_default();
    let then: Vec<Item> = point.items().unwrap_or_default();
    let mut changes = Changes {
        retitled: current.title() != point.title(),
        ..Changes::default()
    };

    // By id.
    let by_id: HashMap<ItemId, usize> = now
        .iter()
        .enumerate()
        .map(|(at, item)| (item.id, at))
        .collect();
    let mut taken = vec![false; now.len()];
    let mut pairs: Vec<(usize, usize)> = Vec::with_capacity(then.len());
    let mut unmatched: Vec<usize> = Vec::new();
    for (at, item) in then.iter().enumerate() {
        match by_id.get(&item.id) {
            Some(&here) if !taken[here] => {
                taken[here] = true;
                pairs.push((at, here));
            }
            _ => unmatched.push(at),
        }
    }

    // By what it is, in paint order — the order a revert re-creates in — preferring the
    // candidate already in the right frame.
    let mut moved: HashMap<ItemId, ItemId> = HashMap::new();
    if !unmatched.is_empty() {
        let mut left: HashMap<Key, Vec<usize>> = HashMap::new();
        for (here, item) in now.iter().enumerate() {
            if !taken[here] {
                left.entry(key(item)).or_default().push(here);
            }
        }
        for at in unmatched {
            let item = &then[at];
            let found = left.get_mut(&key(item)).and_then(|candidates| {
                let parent = item
                    .parent
                    .map(|old| moved.get(&old).copied().unwrap_or(old));
                let alike = |here: &usize| same_body(item, &now[*here]);
                let pick = candidates
                    .iter()
                    .position(|here| alike(here) && now[*here].parent == parent)
                    .or_else(|| candidates.iter().position(alike))?;
                Some(candidates.remove(pick))
            });
            match found {
                Some(here) => {
                    taken[here] = true;
                    moved.insert(item.id, now[here].id);
                    pairs.push((at, here));
                }
                None => changes.brought_back += 1,
            }
        }
    }
    changes.removed = taken.iter().filter(|taken| !**taken).count();

    for (at, here) in pairs {
        let same = if moved.is_empty() {
            then[at] == now[here]
        } else {
            as_now(&then[at], now[here].id, &moved) == now[here]
        };
        if same {
            changes.same += 1;
        } else {
            changes.changed += 1;
        }
    }
    changes
}

/// What can be compared cheaply: the kind, and where the item is, to the bit (`-0` as `0`).
type Key = (&'static str, [u64; 6]);

fn key(item: &Item) -> Key {
    let at = &item.placement;
    let bits = |value: f64| if value == 0.0 { 0 } else { value.to_bits() };
    (
        item.kind.tag(),
        [
            bits(at.x),
            bits(at.y),
            bits(at.scale),
            bits(at.rotation),
            bits(at.width),
            bits(at.height),
        ],
    )
}

/// Equal in everything but identity and what it refers to by id.
fn same_body(a: &Item, b: &Item) -> bool {
    a.placement == b.placement
        && a.style == b.style
        && match (&a.kind, &b.kind) {
            (ItemKind::Connector { .. }, ItemKind::Connector { .. }) => {
                unbound(&a.kind) == unbound(&b.kind)
            }
            (a, b) => a == b,
        }
}

/// A connector with both ends let go of what they attach to.
fn unbound(kind: &ItemKind) -> ItemKind {
    let mut kind = kind.clone();
    if let ItemKind::Connector { start, end, .. } = &mut kind {
        start.target = None;
        end.target = None;
    }
    kind
}

/// The point's `item` as it would read on the board: under `id`, and naming every re-created
/// item by its new id.
fn as_now(item: &Item, id: ItemId, moved: &HashMap<ItemId, ItemId>) -> Item {
    let to_now = |old: ItemId| moved.get(&old).copied().unwrap_or(old);
    let mut item = item.clone();
    item.id = id;
    item.parent = item.parent.map(to_now);
    if let ItemKind::Connector { start, end, .. } = &mut item.kind {
        for endpoint in [start, end] {
            endpoint.target = endpoint.target.map(to_now);
        }
    }
    item
}

/// The schema marker, as `vellum-doc`'s own `int_at` reads it.
fn schema_of(doc: &LoroDoc) -> Option<i64> {
    match doc.get_map(META).get(SCHEMA)?.into_value().ok()? {
        LoroValue::I64(value) => Some(value),
        LoroValue::Double(value) => Some(value as i64),
        _ => None,
    }
}

/// Whether two documents hold at least one operation in common.
///
/// A peer id is a random 64-bit number per session, so two boards share a peer — and that
/// peer's first operation — only when one was made from the other. Every document of one
/// board, every copy and every restore point, holds its creator's operation zero.
fn shares_history(a: &VersionVector, b: &VersionVector) -> bool {
    a.iter()
        .any(|(peer, end)| *end > 0 && b.get(peer).is_some_and(|other| *other > 0))
}

/// Whether every operation named by `target` is in `vv`.
fn holds(vv: &VersionVector, target: &Frontiers) -> bool {
    target.iter().all(|id| vv.includes_id(id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use vellum_doc::{ConnectorEnd, NewItem, Placement, StyledText};

    fn sticky(text: &str, x: f64) -> NewItem {
        NewItem::new(
            ItemKind::Sticky {
                text: StyledText::from(text),
                background: None,
            },
            Placement::new(x, 0.0, 100.0, 100.0),
        )
    }

    fn texts(board: &Board) -> Vec<String> {
        let mut out: Vec<String> = board
            .items()
            .expect("items")
            .iter()
            .filter_map(|item| item.kind.text().map(StyledText::to_plain))
            .collect();
        out.sort();
        out
    }

    /// A board with history: two stickies at the point, then one edited, one deleted and one
    /// added after it, and renamed.
    fn board_with_history() -> (Board, Vec<u8>, ItemId, ItemId) {
        let mut board = Board::new();
        board.set_title("Plan").expect("title");
        let keep = board.add(sticky("keep", 0.0)).expect("keep");
        let doomed = board.add(sticky("doomed", 200.0)).expect("doomed");
        let point = board.to_bytes().expect("point");

        board
            .set_text(keep, StyledText::from("keep, edited"))
            .expect("edit");
        board.remove(doomed).expect("remove");
        board.add(sticky("added later", 400.0)).expect("added");
        board.set_title("Plan v2").expect("rename");
        (board, point, keep, doomed)
    }

    #[test]
    fn a_restore_puts_the_board_back_exactly() {
        let (mut board, point, keep, doomed) = board_with_history();
        let outcome = restore(&mut board, &point).expect("restore");
        assert!(outcome.changed);
        assert!(
            !outcome.imported_history,
            "the point's history was already here"
        );
        assert_eq!(outcome.items, 2);
        assert_eq!(texts(&board), vec!["doomed".to_owned(), "keep".to_owned()]);
        assert_eq!(board.title(), "Plan");
        assert!(
            board.contains(keep),
            "an item that was only edited keeps its id"
        );

        // Field for field the point's items, the deleted sticky included — back under its own
        // id, although Loro re-created it as a new node.
        assert!(
            board.contains(doomed),
            "a deleted item comes back under its own id"
        );
        let restored = read_point(&point).expect("point");
        let changes = compare(&board, &restored);
        assert_eq!(
            changes,
            Changes {
                same: 2,
                ..Changes::default()
            },
            "a board just restored from a point is that point"
        );
        assert!(changes.is_empty());
    }

    fn line(from: ItemId, to: ItemId) -> NewItem {
        let end = |target| ConnectorEnd {
            target: Some(target),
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

    fn find(board: &Board, text: &str) -> Item {
        board
            .items()
            .expect("items")
            .into_iter()
            .find(|item| item.kind.text().map(StyledText::to_plain).as_deref() == Some(text))
            .expect("the item")
    }

    #[test]
    fn a_connector_follows_an_item_the_restore_brings_back() {
        let mut board = Board::new();
        let a = board.add(sticky("a", 0.0)).expect("a");
        let b = board.add(sticky("b", 300.0)).expect("b");
        let wire = board.add(line(a, b)).expect("line");
        let point = board.to_bytes().expect("point");
        board.remove(b).expect("remove");

        restore(&mut board, &point).expect("restore");
        let b_now = find(&board, "b").id;
        assert_eq!(b_now, b, "back under its own id");
        match board.item(wire).expect("line").kind {
            ItemKind::Connector { start, end, .. } => {
                assert_eq!((start.target, end.target), (Some(a), Some(b_now)));
            }
            other => panic!("not a connector: {other:?}"),
        }
        assert!(board.contains(b_now));

        // Compared with the point, the line still runs between the same two stickies.
        let then = read_point(&point).expect("point");
        assert_eq!(
            compare(&board, &then),
            Changes {
                same: 3,
                ..Changes::default()
            }
        );

        // And the repair is part of the one undo step.
        assert!(board.undo().expect("undo"));
        assert_eq!(texts(&board), vec!["a".to_owned()]);
    }

    #[test]
    fn a_deleted_frame_comes_back_with_its_contents_inside_it() {
        let mut board = Board::new();
        let bay = board
            .add(NewItem::new(
                ItemKind::Frame {
                    title: StyledText::from("Bay"),
                    order: None,
                    speaker_notes: None,
                },
                Placement::new(0.0, 0.0, 1000.0, 1000.0),
            ))
            .expect("frame");
        board
            .add(sticky("inside", 0.0).with_parent(bay))
            .expect("child");
        let point = board.to_bytes().expect("point");
        board.remove(bay).expect("remove frame and contents");
        assert_eq!(board.item_count(), 0);

        restore(&mut board, &point).expect("restore");
        let frame = find(&board, "Bay");
        let child = find(&board, "inside");
        assert_eq!(child.parent, Some(frame.id));
        assert_eq!(frame.id, bay, "back under its own id");
        assert_eq!(
            compare(&board, &read_point(&point).expect("point")),
            Changes {
                same: 2,
                ..Changes::default()
            },
            "both back, and the child still inside the frame it was in"
        );
    }

    #[test]
    fn a_restore_keeps_every_edit_since_the_point_in_the_history() {
        let (mut board, point, ..) = board_with_history();
        let before = board.crdt().oplog_vv();
        restore(&mut board, &point).expect("restore");
        let after = board.crdt().oplog_vv();
        assert!(after.includes_vv(&before), "nothing was discarded");
        assert_ne!(after, before, "the restore was written as new operations");
    }

    #[test]
    fn one_undo_puts_back_what_the_restore_replaced_and_redo_restores_again() {
        let (mut board, point, ..) = board_with_history();
        let edited = texts(&board);
        restore(&mut board, &point).expect("restore");
        assert!(board.undo().expect("undo"));
        assert_eq!(texts(&board), edited);
        assert_eq!(board.title(), "Plan v2");
        assert!(board.redo().expect("redo"));
        assert_eq!(texts(&board), vec!["doomed".to_owned(), "keep".to_owned()]);
    }

    #[test]
    fn a_peer_that_never_saw_the_restore_converges_on_it() {
        let (mut board, point, ..) = board_with_history();
        // A second copy of the board, as another device holds it.
        let mut peer = Board::from_bytes(&board.to_bytes().expect("bytes")).expect("peer");
        let synced = board.version();
        restore(&mut board, &point).expect("restore");
        let updates = board.export_since(&synced).expect("updates");
        assert!(!updates.is_empty());
        peer.apply(&updates).expect("apply");
        assert_eq!(texts(&peer), texts(&board));
        assert_eq!(peer.title(), "Plan");
    }

    #[test]
    fn a_point_with_history_the_board_lacks_is_imported_first() {
        // The server's point holds a collaborator's edit the tab has not polled yet.
        let mut server = Board::new();
        server.add(sticky("mine", 0.0)).expect("mine");
        let mut tab = Board::from_bytes(&server.to_bytes().expect("bytes")).expect("tab");
        server.add(sticky("theirs", 300.0)).expect("theirs");
        let point = server.to_bytes().expect("point");
        tab.add(sticky("unsynced", 600.0)).expect("unsynced");

        let outcome = restore(&mut tab, &point).expect("restore");
        assert!(outcome.imported_history);
        assert_eq!(texts(&tab), vec!["mine".to_owned(), "theirs".to_owned()]);
    }

    #[test]
    fn a_point_from_a_rewritten_chain_still_restores() {
        // `BoardDb::restore` on the desktop: the board becomes an older snapshot, and a point
        // taken after that snapshot holds operations the rewritten document no longer has.
        let mut board = Board::new();
        board.add(sticky("one", 0.0)).expect("one");
        let early = board.to_bytes().expect("early");
        board.add(sticky("two", 200.0)).expect("two");
        let late = board.to_bytes().expect("late");

        let mut rewritten = Board::from_bytes(&early).expect("rewritten");
        rewritten
            .add(sticky("after the rewrite", 400.0))
            .expect("after");

        let outcome = restore(&mut rewritten, &late).expect("restore");
        assert!(outcome.imported_history);
        assert_eq!(texts(&rewritten), vec!["one".to_owned(), "two".to_owned()]);
    }

    #[test]
    fn restoring_the_version_the_board_is_at_writes_nothing() {
        let mut board = Board::new();
        board.add(sticky("only", 0.0)).expect("only");
        let point = board.to_bytes().expect("point");
        let before = board.crdt().oplog_vv();
        let outcome = restore(&mut board, &point).expect("restore");
        assert!(!outcome.changed);
        assert_eq!(board.crdt().oplog_vv(), before);
        // No empty undo step was pushed: the next undo is still the add.
        assert!(board.undo().expect("undo"));
        assert_eq!(board.item_count(), 0);
    }

    #[test]
    fn a_point_from_another_board_is_refused_and_nothing_is_written() {
        let mut board = Board::new();
        board.add(sticky("mine", 0.0)).expect("mine");
        let mut stranger = Board::new();
        stranger.add(sticky("not mine", 0.0)).expect("theirs");
        let before = board.crdt().oplog_vv();
        let error = restore(&mut board, &stranger.to_bytes().expect("bytes")).expect_err("refused");
        assert_eq!(error, RestoreError::OtherBoard);
        assert_eq!(board.crdt().oplog_vv(), before);
    }

    #[test]
    fn garbage_is_not_a_board() {
        let mut board = Board::new();
        assert!(matches!(
            restore(&mut board, b"not a snapshot"),
            Err(RestoreError::NotABoard(_))
        ));
        assert!(matches!(read_point(b""), Err(RestoreError::NotABoard(_))));
    }

    #[test]
    fn an_older_schema_point_restores_without_lowering_the_board_format() {
        let mut board = Board::new();
        board.add(sticky("old", 0.0)).expect("old");
        // What a board written before the current format looks like: same document, an
        // older marker.
        board
            .crdt()
            .get_map(META)
            .insert(SCHEMA, SCHEMA_VERSION - 1)
            .expect("downgrade");
        board.crdt().commit();
        let point = board.to_bytes().expect("point");
        board
            .crdt()
            .get_map(META)
            .insert(SCHEMA, SCHEMA_VERSION)
            .expect("upgrade");
        board.crdt().commit();
        board.add(sticky("new", 200.0)).expect("new");

        restore(&mut board, &point).expect("restore");
        assert_eq!(texts(&board), vec!["old".to_owned()]);
        assert_eq!(schema_of(board.crdt()), Some(SCHEMA_VERSION));
        // And the marker this reads is the one `Board` itself reads.
        let reopened = Board::from_bytes(&board.to_bytes().expect("bytes")).expect("reopen");
        assert_eq!(texts(&reopened), vec!["old".to_owned()]);
    }

    #[test]
    fn a_point_newer_than_this_build_is_refused() {
        let board = Board::new();
        board
            .crdt()
            .get_map(META)
            .insert(SCHEMA, SCHEMA_VERSION + 1)
            .expect("future");
        board.crdt().commit();
        let bytes = board.to_bytes().expect("bytes");
        let mut current = Board::new();
        // The format is checked before anything else, so this is the answer even for a
        // point that also belongs to another board.
        assert_eq!(
            restore(&mut current, &bytes),
            Err(RestoreError::TooNew {
                found: SCHEMA_VERSION + 1,
                supported: SCHEMA_VERSION
            })
        );
        assert!(matches!(
            read_point(&bytes),
            Err(RestoreError::TooNew { .. })
        ));
    }

    #[test]
    fn compare_counts_what_a_restore_would_do() {
        let (board, point, ..) = board_with_history();
        let then = read_point(&point).expect("point");
        let changes = compare(&board, &then);
        assert_eq!(
            changes,
            Changes {
                brought_back: 1,
                removed: 1,
                changed: 1,
                same: 0,
                retitled: true
            }
        );
        assert!(!changes.is_empty());
        assert!(compare(&then, &then).is_empty());
    }

    #[test]
    fn a_re_made_item_matches_only_when_it_is_the_same_in_everything_but_its_id() {
        let mut board = Board::new();
        let first = board.add(sticky("same", 0.0)).expect("first");
        let other = board.add(sticky("moves", 200.0)).expect("other");
        let point = Board::from_bytes(&board.to_bytes().expect("bytes")).expect("point");

        // Deleted and drawn again exactly: the board looks as the point does.
        board.remove(first).expect("remove");
        board.add(sticky("same", 0.0)).expect("again");
        assert_eq!(
            compare(&board, &point),
            Changes {
                same: 2,
                ..Changes::default()
            }
        );

        // Drawn again one unit to the right, or with other words: not the same item.
        board.remove(other).expect("remove");
        board.add(sticky("moves", 201.0)).expect("moved");
        let again = board.add(sticky("words", 0.0)).expect("other words");
        assert_eq!(
            compare(&board, &point),
            Changes {
                brought_back: 1,
                removed: 2,
                same: 1,
                ..Changes::default()
            }
        );
        board.remove(again).expect("remove");

        // Two of a kind on each side pair off one to one.
        board.add(sticky("same", 0.0)).expect("a twin");
        assert_eq!(
            compare(&board, &point),
            Changes {
                brought_back: 1,
                removed: 2,
                same: 1,
                ..Changes::default()
            }
        );
    }

    #[test]
    fn a_line_re_made_to_another_item_is_changed_not_the_same() {
        let mut board = Board::new();
        let a = board.add(sticky("a", 0.0)).expect("a");
        let b = board.add(sticky("b", 300.0)).expect("b");
        let c = board.add(sticky("c", 600.0)).expect("c");
        let wire = board.add(line(a, b)).expect("line");
        let point = Board::from_bytes(&board.to_bytes().expect("bytes")).expect("point");

        board.remove(wire).expect("remove");
        board.add(line(a, c)).expect("to c");
        assert_eq!(
            compare(&board, &point),
            Changes {
                changed: 1,
                same: 3,
                ..Changes::default()
            }
        );
    }
}
