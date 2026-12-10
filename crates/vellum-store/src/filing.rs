//! How two copies of a library's filing merge: the desktop's, and a server's that a browser tab
//! edits too.
//!
//! The filing is the three things `library.json` holds about boards: which folder each one is
//! in, which are starred, and which are in Recently deleted (and since when). The desktop keeps
//! it keyed by path; a velmd server keeps it keyed by board id. Both can change it: the person
//! stars a board on the Mac, and a tab served by velmd moves another board into a folder.
//!
//! # Why a three-way merge, field by field
//!
//! The desktop used to send its whole filing and the server took it whole, so every push undid
//! whatever the tab had done since the last one. Last writer wins **for the whole file** is the
//! bug. The fix is last writer wins **per field**: what one side changed since the two last
//! agreed is kept, unless the other side changed the same field too. "Since the two last agreed"
//! is the `base`. A change is a field whose value on one side differs from the base.
//!
//! The fields are:
//! - for each **folder**, by name: whether it exists, and whether it is pinned (one field);
//! - for each **board**: its folder (or none), whether it is starred, and when it went into
//!   Recently deleted (or not).
//!
//! A board that only one side knows (one the tab made, which the desktop has no path for) must
//! be in neither the base nor the side that does not know it. Then it is never "changed" there,
//! and the side that knows it keeps it. That is why a caller narrows the base to the boards both
//! sides hold: see the callers in `vellum-app`'s `push.rs` and velmd's `library_api.rs`.
//!
//! # Conflicts
//!
//! Where both sides changed one field to different values, **`ours` wins**. Each caller passes
//! the side whose change is the later write: on the server, the push being received; on the
//! desktop, its own change, which its push is about to make.
//!
//! # A folder and the boards in it
//!
//! A board ends up in a folder only if the folder is still there afterwards. One side deleting a
//! folder while the other moved a board into it leaves that board in no folder: the outcome of
//! the move and then the delete, which is an order the two could have happened in. The other
//! outcome, the folder coming back to hold the board, matches no order and brings back a folder
//! the person deleted. Worse, it would bring it back for every board the deleting side has never
//! heard of, since such a board is in no base and so always looks moved.
//!
//! Deleting a folder takes every board out of it, on the side that deleted it. When that delete
//! loses (the other side pinned the folder in the meantime, and that side is `ours`, so the
//! folder stays) its boards stay in it too, unless the side that deleted it had moved them
//! somewhere else first.
//!
//! # A renamed folder
//!
//! Renaming is not a field of its own: a side that renamed `Work` to `Job` simply has no `Work`
//! and a new `Job` holding `Work`'s boards. The boards that side knows move with it, as any
//! change of theirs does. The boards it does **not** know (the tab's own, for the desktop; the
//! Mac's unsent ones, for the server) would be left in a folder that no longer exists, and so in
//! none. So a rename is recognised: a folder gone from one side, and a folder new on that side
//! holding every board the base had in the old one, each the other's only such partner. A board
//! that would end up in the old name follows it to the new one.
//!
//! # Order
//!
//! `theirs`' order first, then what only `ours` added, in `ours`' order. The desktop sorts its
//! folders anyway (pinned first, then by name), and so does the tab. Keeping the side that was
//! already there first means a merge never reshuffles a list nobody touched.

use std::collections::{BTreeMap, BTreeSet};

/// A library's filing, keyed by `K`: a board's path on the desktop, its id on a server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Filing<K> {
    /// In the order they are listed. A board is in at most one folder: when an input names it
    /// in two, the first one counts, and of two folders with one name, the first.
    pub folders: Vec<Folder<K>>,
    pub starred: Vec<K>,
    /// Each board in Recently deleted, with when it went in, in **seconds** since the epoch.
    pub trashed: Vec<(K, u64)>,
}

impl<K> Default for Filing<K> {
    fn default() -> Self {
        Self { folders: Vec::new(), starred: Vec::new(), trashed: Vec::new() }
    }
}

/// One folder: its name, whether it is pinned, and the boards filed in it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Folder<K> {
    pub name: String,
    pub pinned: bool,
    pub boards: Vec<K>,
}

impl<K: Ord + Clone> Filing<K> {
    /// The same filing with every key passed through `map`; a key it answers `None` for is
    /// left out, from every list. Folders are all kept, empty or not.
    ///
    /// This is how a caller narrows a filing to the boards it knows, and translates between a
    /// path and an id, in one step.
    pub fn map_keys<J: Ord + Clone>(&self, mut map: impl FnMut(&K) -> Option<J>) -> Filing<J> {
        Filing {
            folders: self
                .folders
                .iter()
                .map(|folder| Folder {
                    name: folder.name.clone(),
                    pinned: folder.pinned,
                    boards: folder.boards.iter().filter_map(&mut map).collect(),
                })
                .collect(),
            starred: self.starred.iter().filter_map(&mut map).collect(),
            trashed: self.trashed.iter().filter_map(|(key, at)| Some((map(key)?, *at))).collect(),
        }
    }

    /// Whether the two say the same thing: the same folders with the same pins, every board in
    /// the same folder, the same stars and the same Recently deleted. Order is not compared,
    /// and neither is a second listing that the first one hides.
    pub fn agrees_with(&self, other: &Self) -> bool {
        self.pinned_of() == other.pinned_of()
            && self.folder_of() == other.folder_of()
            && self.star_set() == other.star_set()
            && self.trashed_at() == other.trashed_at()
    }

    /// Each board's folder. The first folder that lists a board counts.
    fn folder_of(&self) -> BTreeMap<&K, &str> {
        let mut out = BTreeMap::new();
        for folder in &self.folders {
            for board in &folder.boards {
                out.entry(board).or_insert(folder.name.as_str());
            }
        }
        out
    }

    /// Each folder by name, and whether it is pinned. The first of two with one name counts.
    fn pinned_of(&self) -> BTreeMap<&str, bool> {
        let mut out = BTreeMap::new();
        for folder in &self.folders {
            out.entry(folder.name.as_str()).or_insert(folder.pinned);
        }
        out
    }

    fn star_set(&self) -> BTreeSet<&K> {
        self.starred.iter().collect()
    }

    fn trashed_at(&self) -> BTreeMap<&K, u64> {
        let mut out = BTreeMap::new();
        for (board, at) in &self.trashed {
            out.entry(board).or_insert(*at);
        }
        out
    }
}

/// The boards `of` files under `name`.
fn boards_in<'a, K: Ord>(of: &BTreeMap<&'a K, &str>, name: &str) -> BTreeSet<&'a K> {
    of.iter().filter(|&(_, folder)| *folder == name).map(|(board, _)| *board).collect()
}

/// The folders `side` renamed since `base`, old name to new. See the module header.
///
/// A folder gone from `side` and a folder new on it pair up when every board `base` filed under
/// the old one is filed under the new one on `side`. Only a pair in which each folder has no
/// other partner counts: an empty folder deleted while another was made is a rename only when
/// it is the one folder that went and the other the one that came.
fn renames<'a, K: Ord + Clone>(base: &'a Filing<K>, side: &'a Filing<K>) -> BTreeMap<&'a str, &'a str> {
    let (base_pins, side_pins) = (base.pinned_of(), side.pinned_of());
    let (base_in, side_in) = (base.folder_of(), side.folder_of());
    let mut pairs = Vec::new();
    for &from in base_pins.keys().filter(|name| !side_pins.contains_key(*name)) {
        let had = boards_in(&base_in, from);
        for &to in side_pins.keys().filter(|name| !base_pins.contains_key(*name)) {
            if had.iter().all(|board| side_in.get(board) == Some(&to)) {
                pairs.push((from, to));
            }
        }
    }
    let alone = |pair: &(&str, &str)| {
        pairs.iter().filter(|other| other.0 == pair.0 || other.1 == pair.1).count() == 1
    };
    pairs.iter().filter(|pair| alone(pair)).copied().collect()
}

/// The value a field takes: `ours` if it changed since `base`, otherwise `theirs`.
fn pick<T: PartialEq + Copy>(base: T, ours: T, theirs: T) -> T {
    if ours != base { ours } else { theirs }
}

/// The items of `wanted`: those `theirs` lists, in its order, then those only `ours` lists, in
/// its order, then any neither lists, in key order. Each item once.
fn ordered<K: Ord + Clone>(theirs: &[K], ours: &[K], wanted: &BTreeSet<K>) -> Vec<K> {
    let mut out = Vec::new();
    let mut placed = BTreeSet::new();
    for key in theirs.iter().chain(ours) {
        if wanted.contains(key) && placed.insert(key.clone()) {
            out.push(key.clone());
        }
    }
    out.extend(wanted.iter().filter(|key| !placed.contains(*key)).cloned());
    out
}

/// Merges the filing two sides arrived at from `base`, keeping each side's changes field by
/// field. Where both changed one field, `ours` wins. See the module header.
pub fn merge<K: Ord + Clone>(base: &Filing<K>, ours: &Filing<K>, theirs: &Filing<K>) -> Filing<K> {
    // Folders: whether each exists, and whether it is pinned, as one field.
    let (base_pins, our_pins, their_pins) = (base.pinned_of(), ours.pinned_of(), theirs.pinned_of());
    let names: BTreeSet<&str> =
        base_pins.keys().chain(our_pins.keys()).chain(their_pins.keys()).copied().collect();
    let mut folders: BTreeMap<&str, bool> = BTreeMap::new();
    for name in names {
        let field = |pins: &BTreeMap<&str, bool>| pins.get(name).copied();
        if let Some(pinned) = pick(field(&base_pins), field(&our_pins), field(&their_pins)) {
            folders.insert(name, pinned);
        }
    }

    // Boards: folder, star and trash, each its own field.
    let (base_in, our_in, their_in) = (base.folder_of(), ours.folder_of(), theirs.folder_of());
    let (base_bin, our_bin, their_bin) = (base.trashed_at(), ours.trashed_at(), theirs.trashed_at());
    let (base_stars, our_stars, their_stars) = (base.star_set(), ours.star_set(), theirs.star_set());
    let boards: BTreeSet<&K> = [&base_in, &our_in, &their_in]
        .into_iter()
        .flat_map(BTreeMap::keys)
        .chain([&base_bin, &our_bin, &their_bin].into_iter().flat_map(BTreeMap::keys))
        .chain(base_stars.iter().chain(&our_stars).chain(&their_stars))
        .copied()
        .collect();

    // A folder one side renamed, followed by the boards that side does not know.
    let (our_renames, their_renames) = (renames(base, ours), renames(base, theirs));

    let mut filed: BTreeMap<&str, BTreeSet<K>> = BTreeMap::new();
    let mut stars = BTreeSet::new();
    let mut bin: BTreeMap<K, u64> = BTreeMap::new();
    for board in boards {
        let (was, mine, other) =
            (base_in.get(board).copied(), our_in.get(board).copied(), their_in.get(board).copied());
        let mut folder = pick(was, mine, other);
        // Out of its folder only because the side that took it out deleted the folder, and
        // that delete lost: it stays where it was. See the header.
        if folder.is_none()
            && let Some(was) = was
            && folders.contains_key(was)
        {
            let (side, side_pins) = if mine != Some(was) { (mine, &our_pins) } else { (other, &their_pins) };
            if side.is_none() && !side_pins.contains_key(was) {
                folder = Some(was);
            }
        }
        // Only into a folder that is still there, under its new name if it was renamed. See
        // the header.
        if let Some(name) = folder
            && !folders.contains_key(name)
        {
            folder = [&our_renames, &their_renames]
                .into_iter()
                .find_map(|renamed| renamed.get(name).copied())
                .filter(|to| folders.contains_key(to));
        }
        if let Some(name) = folder {
            filed.entry(name).or_default().insert(board.clone());
        }
        let star = |set: &BTreeSet<&K>| set.contains(board);
        if pick(star(&base_stars), star(&our_stars), star(&their_stars)) {
            stars.insert(board.clone());
        }
        let at = |of: &BTreeMap<&K, u64>| of.get(board).copied();
        if let Some(at) = pick(at(&base_bin), at(&our_bin), at(&their_bin)) {
            bin.insert(board.clone(), at);
        }
    }

    // In `theirs`' order, then what only `ours` has.
    let names_of = |filing: &Filing<K>| filing.folders.iter().map(|f| f.name.clone()).collect::<Vec<_>>();
    let wanted: BTreeSet<String> = folders.keys().map(|name| (*name).to_owned()).collect();
    let listed = |filing: &Filing<K>, name: &str| -> Vec<K> {
        filing.folders.iter().filter(|f| f.name == name).flat_map(|f| f.boards.iter().cloned()).collect()
    };
    let merged_folders = ordered(&names_of(theirs), &names_of(ours), &wanted)
        .into_iter()
        .map(|name| {
            let wanted = filed.remove(name.as_str()).unwrap_or_default();
            let boards = ordered(&listed(theirs, &name), &listed(ours, &name), &wanted);
            Folder { pinned: folders[name.as_str()], name, boards }
        })
        .collect();
    let trashed_keys: BTreeSet<K> = bin.keys().cloned().collect();
    let keys = |filing: &Filing<K>| filing.trashed.iter().map(|(key, _)| key.clone()).collect::<Vec<_>>();
    Filing {
        folders: merged_folders,
        starred: ordered(&theirs.starred, &ours.starred, &stars),
        trashed: ordered(&keys(theirs), &keys(ours), &trashed_keys)
            .into_iter()
            .map(|key| {
                let at = bin[&key];
                (key, at)
            })
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str, pinned: bool, boards: &[&str]) -> Folder<String> {
        Folder { name: name.to_owned(), pinned, boards: boards.iter().map(|b| (*b).to_owned()).collect() }
    }

    fn filing(folders: Vec<Folder<String>>, starred: &[&str], trashed: &[(&str, u64)]) -> Filing<String> {
        Filing {
            folders,
            starred: starred.iter().map(|b| (*b).to_owned()).collect(),
            trashed: trashed.iter().map(|(b, at)| ((*b).to_owned(), *at)).collect(),
        }
    }

    fn folder_of<'a>(filing: &'a Filing<String>, board: &str) -> Option<&'a str> {
        filing.folder_of().get(&board.to_owned()).copied()
    }

    /// The library both sides start from in most of these.
    fn agreed() -> Filing<String> {
        filing(
            vec![folder("Cars", true, &["bmw", "audi"]), folder("Books", false, &["dune"])],
            &["bmw"],
            &[("old", 100)],
        )
    }

    /// The bug, stated as a test: each side changed something different, and both changes are
    /// in the result, whichever side is `ours`.
    #[test]
    fn changes_made_on_both_sides_are_both_kept() {
        let base = agreed();
        // The Mac stars `dune` and pins Books.
        let mac = filing(
            vec![folder("Cars", true, &["bmw", "audi"]), folder("Books", true, &["dune"])],
            &["bmw", "dune"],
            &[("old", 100)],
        );
        // The tab moves `audi` into Books, deletes `bmw` and restores `old`.
        let tab = filing(
            vec![folder("Cars", true, &["bmw"]), folder("Books", false, &["dune", "audi"])],
            &["bmw"],
            &[("bmw", 200)],
        );
        let expected = filing(
            vec![folder("Cars", true, &["bmw"]), folder("Books", true, &["dune", "audi"])],
            &["bmw", "dune"],
            &[("bmw", 200)],
        );
        assert_eq!(merge(&base, &mac, &tab), expected);
        // The same result with the sides swapped: nothing here is a conflict.
        assert!(merge(&base, &tab, &mac).agrees_with(&expected));
    }

    /// Nothing changed on one side: the result is the other side, exactly.
    #[test]
    fn a_side_that_changed_nothing_takes_the_other_whole() {
        let base = agreed();
        let changed = filing(
            vec![folder("Books", false, &["dune", "bmw"]), folder("Work", false, &[])],
            &[],
            &[("old", 100), ("audi", 300)],
        );
        assert_eq!(merge(&base, &base, &changed), changed);
        assert!(merge(&base, &changed, &base).agrees_with(&changed));
    }

    /// Both changed one field, differently: `ours` wins that field and only that field.
    #[test]
    fn a_true_conflict_goes_to_ours() {
        let base = agreed();
        let ours = filing(vec![folder("Cars", false, &["audi"]), folder("Books", false, &["dune", "bmw"])], &["bmw"], &[("old", 100)]);
        let theirs = filing(vec![folder("Cars", true, &["bmw", "audi"]), folder("Books", false, &["dune"]), folder("Bin", false, &[])], &["bmw", "audi"], &[]);
        let merged = merge(&base, &ours, &theirs);
        // `bmw`'s folder and Cars' pin were changed by ours alone, so they are ours.
        assert_eq!(folder_of(&merged, "bmw"), Some("Books"));
        assert_eq!(merged.pinned_of().get("Cars"), Some(&false));
        // `audi`'s star, `old`'s restore and the new folder were theirs alone.
        assert!(merged.starred.contains(&"audi".to_owned()));
        assert!(merged.trashed.is_empty());
        assert!(merged.pinned_of().contains_key("Bin"));

        // A real conflict: both moved `audi`, to different folders. Ours wins.
        let ours = filing(vec![folder("Cars", true, &["bmw"]), folder("Books", false, &["dune", "audi"])], &["bmw"], &[("old", 100)]);
        let theirs = filing(vec![folder("Cars", true, &["bmw"]), folder("Books", false, &["dune"]), folder("Bin", false, &["audi"])], &["bmw"], &[("old", 100)]);
        assert_eq!(folder_of(&merge(&base, &ours, &theirs), "audi"), Some("Books"));
        assert_eq!(folder_of(&merge(&base, &theirs, &ours), "audi"), Some("Bin"));
        // Trashed at two different times: ours' time.
        let ours = filing(agreed().folders, &["bmw"], &[("old", 100), ("dune", 5)]);
        let theirs = filing(agreed().folders, &["bmw"], &[("old", 100), ("dune", 9)]);
        assert_eq!(merge(&base, &ours, &theirs).trashed_at().get(&"dune".to_owned()), Some(&5));
    }

    /// A board one side has never heard of is that side's to leave alone: the tab's own boards
    /// survive a push from a desktop that knows nothing about them, and the other way round.
    #[test]
    fn a_board_only_one_side_knows_is_kept() {
        let base = agreed();
        let mut tab = agreed();
        tab.folders[1].boards.push("made-in-the-tab".to_owned());
        tab.starred.push("made-in-the-tab".to_owned());
        tab.trashed.push(("made-in-the-tab".to_owned(), 7));
        assert_eq!(merge(&base, &agreed(), &tab), tab);
        assert!(merge(&base, &tab, &agreed()).agrees_with(&tab));
    }

    /// One side deleted a folder while the other moved a board into it: the folder stays
    /// deleted and the board is in no folder, as if the move had come first.
    #[test]
    fn a_board_moved_into_a_deleted_folder_is_in_no_folder() {
        let base = agreed();
        let deleted = filing(vec![folder("Cars", true, &["bmw", "audi"])], &["bmw"], &[("old", 100)]);
        let moved = filing(vec![folder("Cars", true, &["bmw"]), folder("Books", false, &["dune", "audi"])], &["bmw"], &[("old", 100)]);
        for merged in [merge(&base, &deleted, &moved), merge(&base, &moved, &deleted)] {
            assert!(!merged.pinned_of().contains_key("Books"), "the deleted folder came back");
            assert_eq!(folder_of(&merged, "audi"), None);
            assert_eq!(folder_of(&merged, "dune"), None);
            assert_eq!(folder_of(&merged, "bmw"), Some("Cars"));
        }
        // The same for a board only the other side knows: a folder the desktop deleted stays
        // deleted although the tab had filed one of its own boards there.
        let mut tab = agreed();
        tab.folders[1].boards.push("tab-only".to_owned());
        let merged = merge(&base, &deleted, &tab);
        assert!(!merged.pinned_of().contains_key("Books"));
        assert_eq!(folder_of(&merged, "tab-only"), None);
    }

    /// One side deleted a folder, the other pinned it: the pin wins when it is ours, and the
    /// boards the delete took out go back in, since the folder stayed.
    #[test]
    fn a_delete_that_loses_leaves_the_boards_in_their_folder() {
        let base = agreed();
        let pinned = filing(vec![folder("Cars", true, &["bmw", "audi"]), folder("Books", true, &["dune"])], &["bmw"], &[("old", 100)]);
        let deleted = filing(vec![folder("Cars", true, &["bmw", "audi"])], &["bmw"], &[("old", 100)]);
        let merged = merge(&base, &pinned, &deleted);
        assert_eq!(merged.pinned_of().get("Books"), Some(&true));
        assert_eq!(folder_of(&merged, "dune"), Some("Books"));
        // A board the deleting side had moved out itself stays where that side put it.
        let moved_then_deleted = filing(vec![folder("Cars", true, &["bmw", "audi", "dune"])], &["bmw"], &[("old", 100)]);
        let merged = merge(&base, &pinned, &moved_then_deleted);
        assert_eq!(folder_of(&merged, "dune"), Some("Cars"));
        // And a board taken out of a folder that still exists on that side stays out.
        let unfiled = filing(vec![folder("Cars", true, &["bmw", "audi"]), folder("Books", false, &[])], &["bmw"], &[("old", 100)]);
        let merged = merge(&base, &pinned, &unfiled);
        assert_eq!(folder_of(&merged, "dune"), None);
        // Swapped, the delete is ours and wins: the folder goes, and its board with it.
        let merged = merge(&base, &deleted, &pinned);
        assert!(!merged.pinned_of().contains_key("Books"));
        assert_eq!(folder_of(&merged, "dune"), None);
    }

    /// A folder renamed on one side is a delete and a create: its boards go with the side that
    /// moved them.
    #[test]
    fn a_rename_on_one_side_carries_its_boards() {
        let base = agreed();
        let renamed = filing(vec![folder("Autos", true, &["bmw", "audi"]), folder("Books", false, &["dune"])], &["bmw"], &[("old", 100)]);
        for merged in [merge(&base, &renamed, &base), merge(&base, &base, &renamed)] {
            assert_eq!(folder_of(&merged, "bmw"), Some("Autos"));
            assert_eq!(folder_of(&merged, "audi"), Some("Autos"));
            assert!(!merged.pinned_of().contains_key("Cars"));
            assert_eq!(merged.pinned_of().get("Autos"), Some(&true));
        }
    }

    /// A folder renamed on one side takes the boards only the other side knows with it, and a
    /// board the other side filed under the old name meanwhile.
    #[test]
    fn a_rename_takes_the_boards_the_renaming_side_does_not_know() {
        let base = agreed();
        let renamed = filing(vec![folder("Autos", true, &["bmw", "audi"]), folder("Books", false, &["dune"])], &["bmw"], &[("old", 100)]);
        // The other side has a board of its own in Cars, and filed `dune` there as well.
        let other = filing(vec![folder("Cars", true, &["bmw", "audi", "tab-only", "dune"]), folder("Books", false, &[])], &["bmw"], &[("old", 100)]);
        for merged in [merge(&base, &renamed, &other), merge(&base, &other, &renamed)] {
            assert!(!merged.pinned_of().contains_key("Cars"));
            for board in ["bmw", "audi", "tab-only", "dune"] {
                assert_eq!(folder_of(&merged, board), Some("Autos"), "{board}");
            }
        }
        // An empty folder renamed is still a rename, when it is the only folder that went and
        // the other the only one that came.
        let base = filing(vec![folder("Empty", false, &[]), folder("Cars", true, &["bmw"])], &[], &[]);
        let renamed = filing(vec![folder("Blank", false, &[]), folder("Cars", true, &["bmw"])], &[], &[]);
        let other = filing(vec![folder("Empty", false, &["local"]), folder("Cars", true, &["bmw"])], &[], &[]);
        assert_eq!(folder_of(&merge(&base, &renamed, &other), "local"), Some("Blank"));
        // Two folders made where one went: no telling which, so no rename, and the board is in
        // no folder, as for a delete.
        let two = filing(vec![folder("Blank", false, &[]), folder("Other", false, &[]), folder("Cars", true, &["bmw"])], &[], &[]);
        assert_eq!(folder_of(&merge(&base, &two, &other), "local"), None);
        // Boards that went to two different folders: a delete and two new folders, not a rename.
        let base = agreed();
        let split = filing(vec![folder("A", true, &["bmw"]), folder("B", true, &["audi"]), folder("Books", false, &["dune"])], &["bmw"], &[("old", 100)]);
        let other = filing(vec![folder("Cars", true, &["bmw", "audi", "tab-only"]), folder("Books", false, &["dune"])], &["bmw"], &[("old", 100)]);
        assert_eq!(folder_of(&merge(&base, &split, &other), "tab-only"), None);
    }

    /// Order is `theirs`', with what only `ours` added after it, so a merge reshuffles nothing.
    #[test]
    fn order_is_theirs_then_what_ours_added() {
        let base = filing(vec![], &["a", "b"], &[]);
        let ours = filing(vec![folder("Z", false, &[])], &["a", "b", "c"], &[]);
        let theirs = filing(vec![folder("Y", false, &[])], &["b", "a", "d"], &[]);
        let merged = merge(&base, &ours, &theirs);
        assert_eq!(merged.starred, vec!["b", "a", "d", "c"]);
        let names: Vec<&str> = merged.folders.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["Y", "Z"]);
    }

    /// A board named in two folders, or a folder named twice, is read the way the desktop reads
    /// it: the first counts. The result names each once.
    #[test]
    fn a_doubled_entry_is_read_once() {
        let doubled = filing(vec![folder("A", true, &["x"]), folder("B", false, &["x"]), folder("A", false, &["y"])], &["x", "x"], &[("x", 5), ("x", 9)]);
        let merged = merge(&Filing::default(), &doubled, &Filing::default());
        assert_eq!(folder_of(&merged, "x"), Some("A"));
        assert_eq!(merged.pinned_of().get("A"), Some(&true));
        assert_eq!(merged.starred, vec!["x"]);
        assert_eq!(merged.trashed, vec![("x".to_owned(), 5)]);
        let names: Vec<&str> = merged.folders.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["A", "B"], "a folder listed twice came out twice");
    }

    /// With no base at all, the first time two copies meet, nothing either side holds is
    /// dropped, and where they differ `ours` wins.
    #[test]
    fn with_no_base_both_sides_are_kept() {
        let ours = filing(vec![folder("Cars", true, &["bmw"])], &["bmw"], &[]);
        let theirs = filing(vec![folder("Books", false, &["dune", "bmw"])], &["dune"], &[("old", 4)]);
        let merged = merge(&Filing::default(), &ours, &theirs);
        assert_eq!(folder_of(&merged, "bmw"), Some("Cars"));
        assert_eq!(folder_of(&merged, "dune"), Some("Books"));
        assert_eq!(merged.star_set().len(), 2);
        assert_eq!(merged.trashed, vec![("old".to_owned(), 4)]);
    }

    /// `map_keys` narrows and translates in one step, and keeps every folder.
    #[test]
    fn keys_map_and_narrow_together() {
        let paths = agreed();
        let ids = paths.map_keys(|board| (board != "audi").then(|| format!("{board}-id")));
        assert_eq!(ids.folders[0].boards, vec!["bmw-id"]);
        assert_eq!(ids.folders.len(), 2);
        assert_eq!(ids.starred, vec!["bmw-id"]);
        assert_eq!(ids.trashed, vec![("old-id".to_owned(), 100)]);
    }

    /// Agreement ignores order and nothing else.
    #[test]
    fn agreement_is_about_what_is_said_not_its_order() {
        let a = filing(vec![folder("A", false, &["x", "y"]), folder("B", true, &[])], &["x", "y"], &[("z", 1)]);
        let b = filing(vec![folder("B", true, &[]), folder("A", false, &["y", "x"])], &["y", "x"], &[("z", 1)]);
        assert!(a.agrees_with(&b));
        let mut c = b.clone();
        c.folders[0].pinned = false;
        assert!(!a.agrees_with(&c));
        let mut d = b.clone();
        d.trashed[0].1 = 2;
        assert!(!a.agrees_with(&d));
        let mut e = b;
        e.folders[1].boards.pop();
        assert!(!a.agrees_with(&e));
    }
}
