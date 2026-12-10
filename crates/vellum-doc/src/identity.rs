//! Item ids that survive undo, redo and restore.
//!
//! # The problem
//!
//! An [`ItemId`](crate::ItemId) is a Loro `TreeID`. Loro's undo does not revive a deleted
//! tree node: it applies an inverse diff, and the inverse of a delete is a *create*, so the
//! node comes back with its box, its words and its place — under a **new** `TreeID`
//! (`loro-internal` 1.13.7, `handler.rs` `apply_diff`, the `TreeExternalDiff::Create` arm).
//! The same happens when a creation is undone and then redone, and when a restore
//! (`LoroDoc::revert_to`) brings back something deleted since the point.
//!
//! Everything that held the old id then pointed at nothing: a connector's binding, a
//! selection, an agent tool's handle on a node, a link to an item, the restore's own
//! bookkeeping. Undoing an Ungroup gave the group a new id; undoing a Delete left the
//! connectors drawn to the restored item dangling.
//!
//! # The fix: the id an item was created under travels in the item
//!
//! - [`Board::add`](crate::Board::add) writes the node's own id into its metadata, under
//!   [`KEY`]. Loro re-creates a node *with* its metadata, so a node re-created by an undo, a
//!   redo or a restore still says which item it is.
//! - This table maps the two ways round: an item's id → the node that holds it now, and a
//!   node → the item id it holds. [`crate::Board`] translates at its edges, so no caller ever
//!   sees a re-created node's `TreeID`: the item keeps its id.
//! - It learns about new nodes from a Loro subscription on the item tree, so every path that
//!   creates one — an undo, a redo, an import from another peer, a restore through
//!   [`Board::crdt`](crate::Board::crdt) — is seen, not only the ones `Board` drives.
//!
//! # Boards written before the key existed
//!
//! Their items carry no [`KEY`], and nothing is written to them on load: an item without the
//! key is simply its own `TreeID`, which is what it always was. The one moment such an item
//! could lose its id is the undo of its deletion, so [`crate::Board::remove`] leaves a
//! *probe* in the undo step — a Loro cursor on the node's metadata container, with no
//! position. When the step is undone, Loro rewrites the probe through its own container remap
//! (`undo.rs` `transform_cursor`), the `on_pop` hook hands it here, and the board stamps the
//! re-created node with the id it replaced. From then on the key carries it.
//!
//! Why a probe and not a stamp written just before the delete: a stamp has to be outside the
//! undo step (or the undo removes it again), and an excluded commit in the middle of a group
//! splits the group into two undo steps (`undo.rs` `push_with_merge` only extends a span that
//! is contiguous). An Ungroup would have become two presses of ⌘Z.
//!
//! # Two nodes claiming one id
//!
//! Only concurrency can do this — two peers restoring the same point both re-create the
//! deleted item. The original node wins while it is alive; otherwise the smallest live
//! holder, so every peer picks the same one. The other holders are shown under their own
//! `TreeID`s, which is what the board would have shown without this table.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use loro::event::{Diff, DiffEvent};
use loro::undo::{OnPop, UndoItemMeta};
use loro::{
    ContainerID, ContainerTrait, ContainerType, LoroDoc, LoroTree, LoroValue, Subscription,
    TreeExternalDiff, TreeID, TreeParentId, ValueOrContainer,
};

/// The metadata key holding the id an item was created under, as `counter@peer`.
///
/// File format. Absent on items written before it existed, and on items an older build
/// creates; such an item is its own `TreeID`.
pub(crate) const KEY: &str = "id";

/// What the two Loro callbacks have seen and the table has not yet taken in.
#[derive(Default)]
struct Inbox {
    /// Nodes that appeared — created, re-created, or revived — in any commit or import.
    created: Vec<TreeID>,
    /// `(old node, the node Loro re-created it as)`, from undo probes.
    reborn: Vec<(TreeID, TreeID)>,
}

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
    inbox: Arc<Mutex<Inbox>>,
    /// Set by either callback, so the common path — nothing new — is one atomic load.
    dirty: Arc<AtomicBool>,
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
    /// Watches `items` from now on, and takes in every live node already there.
    pub(crate) fn attach(doc: &LoroDoc, items: &LoroTree) -> Self {
        let inbox = Arc::new(Mutex::new(Inbox::default()));
        let dirty = Arc::new(AtomicBool::new(false));
        let subscription = {
            let (inbox, dirty) = (Arc::clone(&inbox), Arc::clone(&dirty));
            doc.subscribe(
                &items.id(),
                Arc::new(move |event: DiffEvent<'_>| {
                    let mut seen = Vec::new();
                    for container in &event.events {
                        let Diff::Tree(tree) = &container.diff else { continue };
                        for change in &tree.diff {
                            // A move is taken too: a node moved out of a deleted subtree by a
                            // peer is a node that has come back.
                            if matches!(
                                change.action,
                                TreeExternalDiff::Create { .. } | TreeExternalDiff::Move { .. }
                            ) {
                                seen.push(change.target);
                            }
                        }
                    }
                    if !seen.is_empty() {
                        lock(&inbox).created.extend(seen);
                        dirty.store(true, Ordering::Release);
                    }
                }),
            )
        };

        let identity = Self {
            inbox,
            dirty,
            table: Mutex::new(Table::default()),
            _subscription: subscription,
        };
        {
            let mut table = lock(&identity.table);
            let mut stack: Vec<TreeID> = items.children(None::<TreeID>).unwrap_or_default();
            while let Some(node) = stack.pop() {
                table.learn(items, node);
                stack.extend(items.children(Some(node)).unwrap_or_default());
            }
        }
        identity
    }

    /// The hook the undo manager calls after each undo or redo step it applies.
    ///
    /// Each probe left by [`crate::Board::remove`] arrives with its container rewritten to
    /// the re-created node's metadata, when Loro re-created it. Nothing is done here but
    /// note the pair: the callback runs inside Loro's undo, where the document must not be
    /// written.
    pub(crate) fn on_pop(&self) -> OnPop {
        let (inbox, dirty) = (Arc::clone(&self.inbox), Arc::clone(&self.dirty));
        Box::new(move |_kind, _span, meta: UndoItemMeta| {
            // The probes' original nodes ride in the meta's value, index for index: Loro
            // rewrites a cursor's container, never the value. A step whose cursors were
            // swapped in by Loro's selection bookkeeping carries no such list and is skipped.
            let LoroValue::List(origins) = &meta.value else { return };
            if origins.len() != meta.cursors.len() {
                return;
            }
            let reborn: Vec<(TreeID, TreeID)> = meta
                .cursors
                .iter()
                .zip(origins.iter())
                .filter_map(|(probe, origin)| {
                    let LoroValue::String(origin) = origin else { return None };
                    let was = TreeID::try_from(origin.as_str()).ok()?;
                    let now = node_of(&probe.cursor.container)?;
                    (was != now).then_some((was, now))
                })
                .collect();
            if !reborn.is_empty() {
                lock(&inbox).reborn.extend(reborn);
                dirty.store(true, Ordering::Release);
            }
        })
    }

    /// Re-created nodes the undo manager reported since the last call. For
    /// [`crate::Board`] to stamp, outside the callback.
    pub(crate) fn take_reborn(&self) -> Vec<(TreeID, TreeID)> {
        std::mem::take(&mut lock(&self.inbox).reborn)
    }

    /// Records that `node` now holds `stable`, after the board stamped it.
    pub(crate) fn note(&self, node: TreeID, stable: TreeID) {
        lock(&self.table).hold(node, stable);
    }

    /// The table, brought up to date with every node created since it was last read.
    pub(crate) fn view<'a>(&'a self, items: &'a LoroTree) -> View<'a> {
        let mut table = lock(&self.table);
        if self.dirty.swap(false, Ordering::AcqRel) {
            let created = std::mem::take(&mut lock(&self.inbox).created);
            for node in created {
                table.learn(items, node);
            }
        }
        View { table, items }
    }
}

/// Adds a probe for each node in `nodes` to `meta`. See the module header.
pub(crate) fn add_probes(meta: &mut UndoItemMeta, nodes: &[TreeID]) {
    let mut origins: Vec<LoroValue> = match std::mem::take(&mut meta.value) {
        LoroValue::List(list) if list.len() == meta.cursors.len() => (*list).clone(),
        // A value that is not ours, or a list out of step with the cursors: start again, and
        // drop the cursors it described so the two stay index for index.
        _ => {
            meta.cursors.clear();
            Vec::new()
        }
    };
    for node in nodes {
        origins.push(LoroValue::from(node.to_string()));
        meta.add_cursor(&loro::cursor::Cursor::new(
            None,
            node.associated_meta_container(),
            loro::cursor::Side::Middle,
            0,
        ));
    }
    meta.value = LoroValue::from(origins);
}

impl Table {
    /// Reads `node`'s [`KEY`] and files it.
    fn learn(&mut self, items: &LoroTree, node: TreeID) {
        match stored(items, node) {
            Some(stable) if stable != node => self.hold(node, stable),
            _ => {}
        }
    }

    fn hold(&mut self, node: TreeID, stable: TreeID) {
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
