//! Item ids that survive undo, redo, restore and sync.
//!
//! # The problem
//!
//! An [`ItemId`](crate::ItemId) is a Loro `TreeID`. Loro never revives a deleted tree node:
//! whatever brings one back applies a diff, and the diff of a delete is a *create*, so the
//! node returns with its box, its words and its place under a **new** `TreeID`
//! (`loro-internal` 1.13.7, `handler.rs` `apply_diff`, the `TreeExternalDiff::Create` arm).
//! That happens on:
//!
//! - the undo of a delete, and the redo of a creation;
//! - a restore, `LoroDoc::revert_to`, of anything deleted since the point;
//! - **any undo of the first edit made after an import.** Loro computes that undo by
//!   checking the document out between two versions on different peers, and its tree diff
//!   for such a checkout deletes and re-creates *every* node, the other peer's too — for a
//!   one-field edit, a move, anything (`identity_tests`
//!   `loro_rebuilds_the_whole_tree_when_undoing_the_first_edit_after_an_import`). A tab
//!   that polls its sidecar is in that state after every poll that brought a change.
//!
//! Everything that held an old id then pointed at nothing: a connector's binding, a
//! selection, an agent tool's handle on a node, a link to an item, the restore's own
//! bookkeeping. Undoing an Ungroup gave the group a new id; undoing a Delete left the
//! connectors drawn to the restored item dangling; one ⌘Z after a sync could unbind them all.
//!
//! # The fix: the id travels in the item
//!
//! [`crate::Board::add`] writes the node's own id into its metadata, under [`KEY`]. Loro
//! re-creates a node *with* its metadata, so whatever re-created it — any of the above, on
//! this peer or another — the new node still says which item it is. The table here maps both
//! ways — item id → the node that holds it now, node → the item id it holds — and
//! [`crate::Board`] translates at its edges, so no caller ever sees a re-created node's
//! `TreeID`. The table learns about every node that appears, by any path, from a Loro
//! subscription on the item tree, and reads the stamps once when a board opens.
//!
//! The cost is the key itself, a fixed amount per item: measured on 1000-item boards
//! (`identity_tests` `carrying_the_id_costs_little_in_the_file`), 18 bytes an item (+13 %) on
//! a board of short stickies, the worst case, and 44 (+8 %) on a mixed one. Nothing
//! accumulates: no trash, no tombstones beyond Loro's own, nothing to collect.
//!
//! # Boards written before the key existed
//!
//! Opening one writes nothing. Its items are their own `TreeID`s, as they always were, and
//! read as such. Before the first edit, undo, redo or restore that the board makes,
//! [`crate::Board`] stamps every item still without a key, in one commit kept out of the undo
//! stack: from then on every item is covered. Two devices doing it at once write the same
//! values, so they agree. It is not done while an undo group is open (an excluded commit
//! there would split the group in two), and an edit outside a group is always the first.
//!
//! An item deleted *before* that, under an older build, has no key in any version. A
//! restore can bring it back, so [`crate::Board::revert_to`] pairs each node Loro re-creates
//! with the one it replaces by parent and stacking key — exactly where Loro puts it — and
//! stamps it in the restore's own commit.
//!
//! # Two nodes claiming one id
//!
//! Only concurrency can do this: two peers restoring the same point, or undoing across the
//! same import, both re-create the item. The original node wins while it is alive; otherwise
//! the smallest live holder, so every peer picks the same one. The other holders are shown
//! under their own `TreeID`s, which is what the board would have shown without this table.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use loro::event::{Diff, DiffEvent};
use loro::{
    ContainerID, ContainerTrait, ContainerType, LoroDoc, LoroTree, LoroValue, Subscription,
    TreeExternalDiff, TreeID, TreeParentId, ValueOrContainer,
};

/// The metadata key an item keeps the id it was created under in, as `counter@peer` — the
/// form a connector's binding writes too.
///
/// File format. Absent on items written before it existed until the board's first edit
/// stamps them; such an item is its own `TreeID`.
pub(crate) const KEY: &str = "id";

/// Which node holds which item id. See the module header.
#[derive(Default)]
struct Table {
    /// Item id → the nodes whose [`KEY`] names it and which are not that node themselves,
    /// sorted, so every peer resolves a tie the same way.
    holders: HashMap<TreeID, Vec<TreeID>>,
    /// Node → the item id its [`KEY`] names, for the same nodes.
    held: HashMap<TreeID, TreeID>,
}

pub(crate) struct Identity {
    /// Nodes that appeared — created, re-created, revived — or had [`KEY`] written, in any
    /// commit or import, and that the table has not yet read.
    inbox: Arc<Mutex<Vec<TreeID>>>,
    /// Set with the inbox, so the common path — nothing new — is one atomic load.
    dirty: Arc<AtomicBool>,
    /// Whether a live node may lack [`KEY`]. Set by the scan on open and by any unstamped
    /// node the table reads; cleared by [`Identity::take_unstamped`].
    unstamped: AtomicBool,
    table: Mutex<Table>,
    _subscription: Subscription,
}

/// Every lock here guards plain data that a panic cannot leave half-written in a way that
/// matters more than losing the board, so a poisoned lock is used as it stands.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn alive(items: &LoroTree, node: TreeID) -> bool {
    matches!(items.is_node_deleted(&node), Ok(false))
}

/// The id a node's metadata says it was created under, if it says.
pub(crate) fn stored(items: &LoroTree, node: TreeID) -> Option<TreeID> {
    let meta = items.get_meta(node).ok()?;
    match meta.get(KEY)? {
        ValueOrContainer::Value(LoroValue::String(text)) => TreeID::try_from(text.as_str()).ok(),
        _ => None,
    }
}

/// The node a metadata container belongs to, when it is a tree node's metadata.
fn node_of(container: &ContainerID) -> Option<TreeID> {
    match container {
        ContainerID::Normal { peer, counter, container_type: ContainerType::Map } => {
            Some(TreeID::new(*peer, *counter))
        }
        _ => None,
    }
}

impl Identity {
    /// Watches `items` from now on, and reads every live node already there.
    pub(crate) fn attach(doc: &LoroDoc, items: &LoroTree) -> Self {
        let inbox = Arc::new(Mutex::new(Vec::new()));
        let dirty = Arc::new(AtomicBool::new(false));
        let subscription = {
            let (inbox, dirty) = (Arc::clone(&inbox), Arc::clone(&dirty));
            doc.subscribe(
                &items.id(),
                Arc::new(move |event: DiffEvent<'_>| {
                    let mut seen = Vec::new();
                    for container in &event.events {
                        match &container.diff {
                            Diff::Tree(tree) => seen.extend(tree.diff.iter().filter_map(|change| {
                                // A move is taken too: a node moved out of a deleted subtree
                                // by a peer is a node that has come back.
                                matches!(
                                    change.action,
                                    TreeExternalDiff::Create { .. } | TreeExternalDiff::Move { .. }
                                )
                                .then_some(change.target)
                            })),
                            // A stamp that arrives after its node: another peer's adoption.
                            Diff::Map(map) if map.updated.contains_key(KEY) => {
                                seen.extend(node_of(container.target));
                            }
                            _ => {}
                        }
                    }
                    if !seen.is_empty() {
                        lock(&inbox).extend(seen);
                        dirty.store(true, Ordering::Release);
                    }
                }),
            )
        };

        let identity = Self {
            inbox,
            dirty,
            unstamped: AtomicBool::new(false),
            table: Mutex::new(Table::default()),
            _subscription: subscription,
        };
        {
            let mut table = lock(&identity.table);
            let mut any_unstamped = false;
            let mut stack: Vec<TreeID> = items.children(None::<TreeID>).unwrap_or_default();
            while let Some(node) = stack.pop() {
                any_unstamped |= !table.learn(items, node);
                stack.extend(items.children(Some(node)).unwrap_or_default());
            }
            identity.unstamped.store(any_unstamped, Ordering::Release);
        }
        identity
    }

    /// Whether a live node may lack [`KEY`], clearing the answer: the caller stamps them all,
    /// or calls [`Identity::still_unstamped`].
    pub(crate) fn take_unstamped(&self) -> bool {
        self.unstamped.swap(false, Ordering::AcqRel)
    }

    /// Puts back what [`Identity::take_unstamped`] took, when the stamping had to wait.
    pub(crate) fn still_unstamped(&self) {
        self.unstamped.store(true, Ordering::Release);
    }

    /// How many nodes the table files, for the tests that keep it from growing.
    #[cfg(test)]
    pub(crate) fn filed(&self) -> usize {
        let table = lock(&self.table);
        table.held.len().max(table.holders.values().map(Vec::len).sum())
    }

    /// The table, brought up to date with every node that appeared since it was last read.
    pub(crate) fn view<'a>(&'a self, items: &'a LoroTree) -> View<'a> {
        let mut table = lock(&self.table);
        if self.dirty.swap(false, Ordering::AcqRel) {
            let seen = std::mem::take(&mut *lock(&self.inbox));
            let mut any_unstamped = false;
            for node in seen {
                any_unstamped |= !table.learn(items, node) && alive(items, node);
            }
            if any_unstamped {
                self.still_unstamped();
            }
        }
        View { table, items }
    }
}

impl Table {
    /// Reads `node`'s [`KEY`] and files it. Whether it has one.
    fn learn(&mut self, items: &LoroTree, node: TreeID) -> bool {
        match stored(items, node) {
            Some(stable) => {
                self.hold(items, node, stable);
                true
            }
            None => false,
        }
    }

    fn hold(&mut self, items: &LoroTree, node: TreeID, stable: TreeID) {
        if node == stable {
            return;
        }
        if let Some(previous) = self.held.insert(node, stable)
            && previous != stable
            && let Some(list) = self.holders.get_mut(&previous)
        {
            list.retain(|holder| *holder != node);
        }
        let list = self.holders.entry(stable).or_default();
        // A holder that is gone costs a lookup on every read of this id, and every undo
        // across an import makes one per item, so the dead are dropped as a new one arrives.
        // One that comes back — moved out of a deleted subtree by a peer — arrives through
        // the subscription again and is filed again.
        let held = &mut self.held;
        list.retain(|holder| {
            let keep = *holder == node || alive(items, *holder);
            if !keep {
                held.remove(holder);
            }
            keep
        });
        if let Err(at) = list.binary_search(&node) {
            list.insert(at, node);
        }
    }
}

/// The table, locked and current, with the tree it describes.
pub(crate) struct View<'a> {
    table: MutexGuard<'a, Table>,
    items: &'a LoroTree,
}

impl View<'_> {
    /// The node that holds item `id` now.
    ///
    /// `id` itself while that node is alive or nothing else claims it, which is every item
    /// on a board nothing was ever re-created on — one lookup in an empty map.
    pub(crate) fn node(&self, id: TreeID) -> TreeID {
        let Some(holders) = self.table.holders.get(&id) else { return id };
        if alive(self.items, id) {
            return id;
        }
        holders.iter().copied().find(|holder| alive(self.items, *holder)).unwrap_or(id)
    }

    /// The item id `node` is shown under.
    pub(crate) fn public(&self, node: TreeID) -> TreeID {
        match self.table.held.get(&node) {
            Some(&stable) if self.node(stable) == node => stable,
            _ => node,
        }
    }

    /// `public(node(id))`: the one name of whatever `id` refers to now. A binding written
    /// with a re-created node's raw id, by an older build, reads back as the item's id.
    pub(crate) fn canonical(&self, id: TreeID) -> TreeID {
        if self.table.held.is_empty() {
            return id;
        }
        self.public(self.node(id))
    }

    /// Whether nothing on this board was ever re-created: every id is its node.
    pub(crate) fn is_plain(&self) -> bool {
        self.table.held.is_empty()
    }

    /// The parent, as an item id.
    pub(crate) fn parent(&self, node: TreeID) -> Option<TreeID> {
        match self.items.parent(node) {
            Some(TreeParentId::Node(parent)) => Some(self.public(parent)),
            _ => None,
        }
    }
}
