//! One undo step per user action: this crate's **only** begin/end pairing.
//!
//! # Why there is exactly one
//!
//! Trap 11, re-found three times on the desktop: Loro's `group_start` answers
//! `UndoGroupAlreadyStarted` when a group is open, `group_end` merely clears the slot, there is
//! no depth count, and nothing else ever closes a group. So a group that is left open — a `?`
//! escaping between begin and end, a gesture that ends without its release — makes **every**
//! later grouped operation fail for the life of the tab.
//!
//! This crate grew three copies of the pairing (`edit.rs`, `tools.rs`, `style.rs`) and a fourth
//! rescue inside `caret.rs`, and they disagreed about the one case that matters: what to do
//! when a group is *already* open. `edit.rs`'s and `tools.rs`'s closed it and then refused the
//! edit, so the user's action was dropped once per leak; `style.rs`'s refuses without closing,
//! which leaves a leaked group open until some other edit happens to close it; `caret.rs`'s
//! closed it and carried on. [`grouped`] is the single answer — the caret's — re-exported as
//! `crate::edit::grouped`, and `edit.rs`, `tools.rs`, `handles.rs` and `caret.rs` use it.
//! `style.rs` belongs to another stream and still has its own copy (`clip.rs` and
//! `download/miro.rs` call it); making it a wrapper over this one is an open request in
//! `docs/embed/coordination.md`.
//!
//! # The answer, and why it is the desktop's
//!
//! `vellum_app`'s `ActiveState::busy_with_a_group` names the two correct responses to an open
//! group: **close it** (for something the user just asked for) or **wait** (for something
//! arriving in the background). Every caller of this function is the first kind — a release, a
//! key, a button — so it closes the stale group (which commits whatever it held as its *own*
//! undo step, never as part of this one) and opens a fresh group for this edit.
//!
//! Exactly two things in the browser hold a group open across calls, both on purpose: the
//! caret (`caret.rs`, so a typed word is one `⌘Z`) and the eraser's sweep (`tools.rs`, so a
//! sweep is one `⌘Z`). Both are settled by their owners before anything else writes, so the
//! rescue below is for a **leak**, not for them — but if it ever does meet one of them, the
//! result is a correct board with one extra undo boundary, rather than a board on which
//! nothing can be grouped again.
//!
//! # The contract
//!
//! `f` runs inside **exactly one** undo group, or it does not run at all. It is an
//! **infallible** closure: there is nothing to `?` on between begin and end, so trap 11's
//! failure is unrepresentable rather than recovered. A caller with fallible steps folds them
//! into its `T` — usually a count, which is also the honest shape, since a frame takes its
//! subtree and a later id in the same batch being gone already is success.
//!
//! Pure — a `Board` and nothing else — so it is tested natively, with a real board, in
//! `crates/vellum-web/tests/tools_logic.rs`.

use vellum_doc::Board;

/// Runs `f` as one undo step and answers its value.
///
/// `Err` only when the board will not open a group even after the stale one was closed, which
/// Loro has no path to today; `f` has then **not** run, so nothing was written outside a group.
pub fn grouped<T>(board: &mut Board, f: impl FnOnce(&mut Board) -> T) -> Result<T, String> {
    open(board)?;
    let value = f(&mut *board);
    board.end_undo_group();
    Ok(value)
}

/// Opens a group that a gesture will hold **across** calls — the eraser's sweep — closing a
/// stale one first, exactly as [`grouped`] does.
///
/// ⚠ **The caller owns the close.** Everything that ends the gesture, with or without a
/// release, must call `board.end_undo_group()`; `tools::finish_erase` is that function for
/// the sweep, and its doc lists every route into it. This exists so the rescue rule lives in
/// one place rather than being written out again at the one other site that opens a group.
pub fn open(board: &mut Board) -> Result<(), String> {
    if let Err(error) = board.begin_undo_group() {
        // A group is already open. Close it — committing what it held as its own step — and
        // take a fresh one, so this edit happens and is still exactly one step.
        log::warn!("velm: an undo group was already open ({error}); closing it first");
        board.end_undo_group();
        if let Err(error) = board.begin_undo_group() {
            return Err(format!("could not start an undo step: {error}"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{grouped, open};
    use vellum_doc::{Board, ItemKind, NewItem, Placement, StyledText};

    fn sticky(x: f64) -> NewItem {
        NewItem::new(
            ItemKind::Sticky { text: StyledText::plain("note"), background: None },
            Placement::new(x, 0.0, 199.0, 228.0),
        )
    }

    /// Three adds inside one call are one `⌘Z`, and one `⌘⇧Z` brings all three back.
    #[test]
    fn a_grouped_edit_is_one_undo_step_and_one_redo_step() {
        let mut board = Board::new();
        let added = grouped(&mut board, |board| {
            (0..3).filter(|i| board.add(sticky(f64::from(*i) * 300.0)).is_ok()).count()
        });
        assert_eq!(added, Ok(3));
        assert_eq!(board.item_count(), 3);

        assert_eq!(board.undo().ok(), Some(true));
        assert_eq!(board.item_count(), 0, "one undo must take all three");
        assert!(!board.can_undo(), "the group was more than one step");

        assert_eq!(board.redo().ok(), Some(true));
        assert_eq!(board.item_count(), 3, "one redo must bring all three back");
        assert!(!board.can_redo());
    }

    /// Two calls are two steps: the group really closes at the end of each.
    #[test]
    fn consecutive_edits_stay_separate_steps() {
        let mut board = Board::new();
        assert!(grouped(&mut board, |board| board.add(sticky(0.0)).is_ok()).is_ok());
        assert!(grouped(&mut board, |board| board.add(sticky(300.0)).is_ok()).is_ok());
        assert_eq!(board.item_count(), 2);

        assert_eq!(board.undo().ok(), Some(true));
        assert_eq!(board.item_count(), 1, "the second edit swallowed the first");
        assert_eq!(board.undo().ok(), Some(true));
        assert_eq!(board.item_count(), 0);
    }

    /// Trap 11: a group somebody leaked must not break every later edit. The leaked work keeps
    /// its own undo step, the new edit gets its own, and grouping works afterwards.
    #[test]
    fn a_leaked_group_is_closed_and_the_edit_still_runs_as_its_own_step() {
        let mut board = Board::new();
        // The leak: a group opened and never closed, with one write inside it.
        assert!(board.begin_undo_group().is_ok());
        assert!(board.add(sticky(0.0)).is_ok());

        let ran = grouped(&mut board, |board| board.add(sticky(300.0)).is_ok());
        assert_eq!(ran, Ok(true), "the edit after a leak must run");
        assert_eq!(board.item_count(), 2);

        // Still grouping: a third edit with two writes is one step.
        assert!(
            grouped(&mut board, |board| {
                board.add(sticky(600.0)).is_ok() && board.add(sticky(900.0)).is_ok()
            })
            .is_ok()
        );
        assert_eq!(board.item_count(), 4);

        assert_eq!(board.undo().ok(), Some(true));
        assert_eq!(board.item_count(), 2, "the two-write edit was not one step");
        assert_eq!(board.undo().ok(), Some(true));
        assert_eq!(board.item_count(), 1, "the rescued edit was merged into the leak");
        assert_eq!(board.undo().ok(), Some(true));
        assert_eq!(board.item_count(), 0, "the leaked work lost its own step");
        // And nothing is left open: a fresh group opens cleanly.
        assert!(board.begin_undo_group().is_ok());
        board.end_undo_group();
    }

    /// The eraser's shape: a group opened once, written to by separate calls, closed at the
    /// end — one `⌘Z` for the whole sweep, and grouping works afterwards.
    #[test]
    fn a_group_held_across_calls_is_one_step() {
        let mut board = Board::new();
        assert!(grouped(&mut board, |board| board.add(sticky(0.0)).is_ok()).is_ok());
        assert_eq!(open(&mut board), Ok(()));
        assert!(board.add(sticky(300.0)).is_ok());
        assert!(board.add(sticky(600.0)).is_ok());
        board.end_undo_group();
        assert_eq!(board.item_count(), 3);

        assert_eq!(board.undo().ok(), Some(true));
        assert_eq!(board.item_count(), 1, "the held group was more than one step");
        assert_eq!(board.undo().ok(), Some(true));
        assert_eq!(board.item_count(), 0);
        assert!(board.begin_undo_group().is_ok(), "the held group leaked");
        board.end_undo_group();
    }

    /// A closure whose writes partly fail still closes its group — the next edit groups.
    #[test]
    fn a_failing_write_inside_the_closure_does_not_leak_the_group() {
        let mut board = Board::new();
        let ghost = match board.add(sticky(0.0)) {
            Ok(id) => id,
            Err(error) => panic!("setting up: {error}"),
        };
        assert!(board.remove(ghost).is_ok());
        let outcome = grouped(&mut board, |board| board.remove(ghost).is_ok());
        assert_eq!(outcome, Ok(false), "removing a removed item should fail inside");
        assert!(board.begin_undo_group().is_ok(), "the group leaked");
        board.end_undo_group();
    }
}
