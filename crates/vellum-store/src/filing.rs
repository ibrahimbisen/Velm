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
//! - for each **board**: its folder (or none), whether it is starred, and when it went into
//!   Recently deleted (or not);
//! - for each **folder**, by name: whether it exists, and whether it is pinned.
//!
//! A board that only one side knows (a board the tab made, which the desktop has no path for)
//! is in neither the base nor the side that does not know it. So it is never "changed" there,
//! and the side that knows it keeps it. That is why a caller must build the base over the same
//! boards as its own side: see the callers in `vellum-app`'s `push.rs` and velmd's
//! `library_api.rs`.
//!
//! # Conflicts
//!
//! Where both sides changed one field to different values, **`ours` wins**. Each caller passes
//! the side whose change is the later write:
//! - On the server, `ours` is the push being received.
//! - On the desktop, `ours` is the Mac's own unsent change, which its next push will make anyway.
//!
//! A board filed into a folder that the other side deleted keeps its folder, which comes back
//! (unpinned unless a side says otherwise). The alternative, quietly unfiling it, loses the move
//! and the person sees no reason why.
//!
//! # Order
//!
//! `theirs`' order first, then what only `ours` added, in `ours`' order. The desktop sorts its
//! folders anyway (pinned first, then by name). The tab draws what the server lists. Only the
//! order within a folder or a star list is otherwise visible, and keeping the side that was
//! already there first means a merge never reshuffles a list nobody touched.

use std::collections::{BTreeMap, BTreeSet};

/// A library's filing, keyed by `K`: a board's path on the desktop, its id on a server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Filing<K> {
    /// In the order they are listed. A board is in at most one folder: when an input names it
    /// in two, the first one counts.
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
    let mut folders: BTreeMap<String, bool> = BTreeMap::new();
    for name in names {
        let field = |pins: &BTreeMap<&str, bool>| pins.get(name).copied();
        if let Some(pinned) = pick(field(&base_pins), field(&our_pins), field(&their_pins)) {
            folders.insert(name.to_owned(), pinned);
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

    let mut filed: BTreeMap<String, BTreeSet<K>> = BTreeMap::new();
    let mut stars = BTreeSet::new();
    let mut bin: BTreeMap<K, u64> = BTreeMap::new();
    for board in boards {
        let folder = pick(
            base_in.get(board).copied(),
            our_in.get(board).copied(),
            their_in.get(board).copied(),
        );
        if let Some(name) = folder {
            // Filed into a folder the other side deleted: the folder comes back. See the header.
            folders.entry(name.to_owned()).or_insert(false);
            filed.entry(name.to_owned()).or_default().insert(board.clone());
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
    let their_names: Vec<String> = theirs.folders.iter().map(|f| f.name.clone()).collect();
    let our_names: Vec<String> = ours.folders.iter().map(|f| f.name.clone()).collect();
    let wanted: BTreeSet<String> = folders.keys().cloned().collect();
    let listed = |filing: &Filing<K>, name: &str| -> Vec<K> {
        filing.folders.iter().filter(|f| f.name == name).flat_map(|f| f.boards.iter().cloned()).collect()
    };
    let merged_folders = ordered(&their_names, &our_names, &wanted)
        .into_iter()
        .map(|name| {
            let wanted = filed.remove(&name).unwrap_or_default();
            let boards = ordered(&listed(theirs, &name), &listed(ours, &name), &wanted);
            Folder { pinned: folders[&name], name, boards }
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
        let swapped = merge(&base, &tab, &mac);
        assert_eq!(swapped.starred, expected.starred);
        assert_eq!(swapped.trashed, expected.trashed);
        assert_eq!(swapped.folder_of(), expected.folder_of());
        assert_eq!(swapped.pinned_of(), expected.pinned_of());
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
        assert_eq!(merge(&base, &changed, &base).starred, changed.starred);
        assert_eq!(merge(&base, &changed, &base).trashed, changed.trashed);
        assert_eq!(merge(&base, &changed, &base).folder_of(), changed.folder_of());
    }

    /// Both changed one field, differently: `ours` wins that field and only that field.
    #[test]
    fn a_true_conflict_goes_to_ours() {
        let base = agreed();
        let ours = filing(vec![folder("Cars", false, &["audi"]), folder("Books", false, &["dune", "bmw"])], &["bmw"], &[("old", 100)]);
        let theirs = filing(vec![folder("Cars", true, &["bmw", "audi"]), folder("Books", false, &["dune"]), folder("Bin", false, &[])], &["bmw", "audi"], &[]);
        let merged = merge(&base, &ours, &theirs);
        // `bmw`'s folder and Cars' pin were changed by ours alone, so they are ours.
        assert_eq!(merged.folder_of().get(&"bmw".to_owned()), Some(&"Books"));
        assert_eq!(merged.pinned_of().get("Cars"), Some(&false));
        // `audi`'s star and `old`'s restore and the new folder were theirs alone.
        assert!(merged.starred.contains(&"audi".to_owned()));
        assert!(merged.trashed.is_empty());
        assert!(merged.pinned_of().contains_key("Bin"));

        // A real conflict: both moved `audi`, to different folders. Ours wins.
        let ours = filing(vec![folder("Cars", true, &["bmw"]), folder("Books", false, &["dune", "audi"])], &["bmw"], &[("old", 100)]);
        let theirs = filing(vec![folder("Cars", true, &["bmw"]), folder("Books", false, &["dune"]), folder("Bin", false, &["audi"])], &["bmw"], &[("old", 100)]);
        assert_eq!(merge(&base, &ours, &theirs).folder_of().get(&"audi".to_owned()), Some(&"Books"));
        assert_eq!(merge(&base, &theirs, &ours).folder_of().get(&"audi".to_owned()), Some(&"Bin"));
    }

    /// A board one side has never heard of is that side's to leave alone: the tab's own boards
    /// survive a push from a desktop that knows nothing about them.
    #[test]
    fn a_board_only_one_side_knows_is_kept() {
        let base = agreed();
        let mut tab = agreed();
        tab.folders[1].boards.push("made-in-the-tab".to_owned());
        tab.starred.push("made-in-the-tab".to_owned());
        let merged = merge(&base, &agreed(), &tab);
        assert_eq!(merged, tab);
    }

    /// A folder one side deleted while the other filed a board into it comes back, holding
    /// that board: a move is not lost to a delete.
    #[test]
    fn a_folder_deleted_under_a_move_comes_back_with_the_board() {
        let base = agreed();
        let deleted = filing(vec![folder("Cars", true, &["bmw", "audi"])], &["bmw"], &[("old", 100)]);
        let moved = filing(vec![folder("Cars", true, &["bmw"]), folder("Books", false, &["dune", "audi"])], &["bmw"], &[("old", 100)]);
        let merged = merge(&base, &deleted, &moved);
        assert_eq!(merged.folder_of().get(&"audi".to_owned()), Some(&"Books"));
        assert_eq!(merged.folder_of().get(&"dune".to_owned()), None, "an unmoved board stays out");
        assert_eq!(merged.pinned_of().get("Books"), Some(&false));
    }

    /// A folder renamed on one side is a delete and a create: its boards go with the side that
    /// moved them, and a board the other side filed under the old name keeps that name.
    #[test]
    fn a_rename_on_one_side_carries_its_boards() {
        let base = agreed();
        let renamed = filing(vec![folder("Autos", true, &["bmw", "audi"]), folder("Books", false, &["dune"])], &["bmw"], &[("old", 100)]);
        let merged = merge(&base, &renamed, &base);
        assert_eq!(merged.folder_of().get(&"bmw".to_owned()), Some(&"Autos"));
        assert!(!merged.pinned_of().contains_key("Cars"));
        assert_eq!(merged.pinned_of().get("Autos"), Some(&true));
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
        assert_eq!(merged.folder_of().get(&"x".to_owned()), Some(&"A"));
        assert_eq!(merged.pinned_of().get("A"), Some(&true));
        assert_eq!(merged.starred, vec!["x"]);
        assert_eq!(merged.trashed, vec![("x".to_owned(), 5)]);
        let names: Vec<&str> = merged.folders.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["A", "B"], "a folder listed twice came out twice");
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
}
