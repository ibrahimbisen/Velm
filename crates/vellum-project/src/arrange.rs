//! *Edit ▸ Arrange* and *View ▸ Zoom to selection*, as free functions over a board and its
//! projection.
//!
//! # Why this module exists
//!
//! The desktop runs these verbs as methods on `vellum_app::actions::ActiveState` — `reorder`,
//! `group`, `ungroup`, `align`, `distribute`, `selection_bounds`, `fit_selection` — and the
//! browser had none of them but the two edges of the paint order. Writing a second copy inside
//! `vellum-web` would have been an untested reimplementation (that crate is
//! `cfg(target_arch = "wasm32")` and runs no test), so the desktop's bodies are moved here line
//! for line, as functions that take the document and the projection instead of `self`. The
//! desktop can call them too; until it does, the tests below pin them to what it does.
//!
//! # The contract every writer here keeps
//!
//! - **No undo group is opened.** The caller wraps the call in its one begin/end pairing
//!   (`vellum-web`'s `crate::edit::grouped`, the desktop's `Editor::edit`), so one command is
//!   one `⌘Z` and trap 11's leak is the caller's chokepoint's to prevent, not a second copy's.
//! - **The first failed write stops the command**, exactly as the desktop's `?` does, and is
//!   answered as [`Refusal::Failed`]. What was written before it stays written, inside the
//!   caller's group, so one undo takes it back.
//! - **Locks are the desktop's.** Reordering skips a locked member; align and distribute keep
//!   a locked member in the arithmetic and never write it; group and ungroup take a locked
//!   member along (a lock is about position, and grouping moves nothing).
//! - **Nothing reads a hover, a camera or a clock.** The camera half of *Zoom to selection* is
//!   [`selection_bounds`]; the caller frames it with its own fit.
//!
//! # The menu is data
//!
//! [`ARRANGE_MENU`] is `vellum_ui::Submenu::Arrange`'s rows in its order, and every
//! [`Command`] carries the desktop's label, chord and availability rule. The browser builds its
//! *Arrange ▸* submenu from this table, and a test compares the table with `vellum-ui`'s own,
//! so the two menus cannot come to disagree about a word, a key or a greyed row.

use vellum_doc::{Board, ItemId as DocId, ItemKind, NewItem, Placement};
use vellum_scene::{ItemId as SceneId, WorldPoint, WorldRect};

use crate::project::Projection;

/// Why a command did nothing, or failed part way.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// Nothing to do, and nothing to say: the desktop returns silently (too few items, no
    /// group in the selection, nothing selected).
    Nothing,
    /// Every selected item is locked. The desktop says so with a toast.
    AllLocked,
    /// A write failed. `.0` is the desktop's toast, `"<what>: <error>"`.
    Failed(String),
}

impl Refusal {
    /// The sentence to show, or `None` for a silent refusal.
    ///
    /// `AllLocked` is `ActiveState::gap`'s text, word for word.
    pub fn sentence(&self) -> Option<String> {
        match self {
            Self::Nothing => None,
            Self::AllLocked => Some(ALL_LOCKED.to_owned()),
            Self::Failed(why) => Some(why.clone()),
        }
    }
}

/// The desktop's toast when a command finds only locked items.
pub const ALL_LOCKED: &str = "everything selected is locked";

/// `vellum_ui::command::reason`, the five a greyed *Arrange* row can carry.
pub mod reason {
    pub const NO_SELECTION: &str = "Select something first";
    pub const NEEDS_TWO: &str = "Select at least two items";
    pub const NEEDS_THREE: &str = "Select at least three items";
    pub const LOCKED: &str = "The selection is locked";
    pub const NOTHING_LOCKED: &str = "Nothing in the selection is locked";
    pub const NO_GROUP: &str = "Select a group";
}

/// What the selection is, for the menu's greying: `vellum_ui::CommandContext`'s four
/// selection fields, computed as `Chrome::command_context` computes them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Context {
    pub selected: usize,
    pub any_locked: bool,
    /// True only when something is selected and every selected item is locked.
    pub all_locked: bool,
    pub any_group: bool,
}

/// Which way [`reorder`] moves the selection through the paint order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Order {
    Front,
    Forward,
    Backward,
    Back,
}

/// Which edge, or which centre line, [`align`] lines the selection up on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Align {
    Left,
    CentreX,
    Right,
    Top,
    CentreY,
    Bottom,
}

/// One verb of *Edit ▸ Arrange*, plus *Zoom to selection*.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Command {
    BringToFront,
    BringForward,
    SendBackward,
    SendToBack,
    Group,
    Ungroup,
    Lock,
    Unlock,
    AlignLeft,
    AlignCentre,
    AlignRight,
    AlignTop,
    AlignMiddle,
    AlignBottom,
    DistributeHorizontally,
    DistributeVertically,
    ZoomToSelection,
}

/// *Edit ▸ Arrange*, in `vellum_ui::Submenu::Arrange`'s order. `None` is a separator.
pub const ARRANGE_MENU: [Option<Command>; 20] = [
    Some(Command::BringToFront),
    Some(Command::BringForward),
    Some(Command::SendBackward),
    Some(Command::SendToBack),
    None,
    Some(Command::Group),
    Some(Command::Ungroup),
    None,
    Some(Command::Lock),
    Some(Command::Unlock),
    None,
    Some(Command::AlignLeft),
    Some(Command::AlignCentre),
    Some(Command::AlignRight),
    Some(Command::AlignTop),
    Some(Command::AlignMiddle),
    Some(Command::AlignBottom),
    None,
    Some(Command::DistributeHorizontally),
    Some(Command::DistributeVertically),
];

impl Command {
    pub const ALL: [Self; 17] = [
        Self::BringToFront,
        Self::BringForward,
        Self::SendBackward,
        Self::SendToBack,
        Self::Group,
        Self::Ungroup,
        Self::Lock,
        Self::Unlock,
        Self::AlignLeft,
        Self::AlignCentre,
        Self::AlignRight,
        Self::AlignTop,
        Self::AlignMiddle,
        Self::AlignBottom,
        Self::DistributeHorizontally,
        Self::DistributeVertically,
        Self::ZoomToSelection,
    ];

    /// The name a page sends for it.
    pub const fn id(self) -> &'static str {
        match self {
            Self::BringToFront => "bring_to_front",
            Self::BringForward => "bring_forward",
            Self::SendBackward => "send_backward",
            Self::SendToBack => "send_to_back",
            Self::Group => "group",
            Self::Ungroup => "ungroup",
            Self::Lock => "lock",
            Self::Unlock => "unlock",
            Self::AlignLeft => "align_left",
            Self::AlignCentre => "align_centre",
            Self::AlignRight => "align_right",
            Self::AlignTop => "align_top",
            Self::AlignMiddle => "align_middle",
            Self::AlignBottom => "align_bottom",
            Self::DistributeHorizontally => "distribute_horizontally",
            Self::DistributeVertically => "distribute_vertically",
            Self::ZoomToSelection => "zoom_to_selection",
        }
    }

    pub fn from_id(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|command| command.id() == id)
    }

    /// `vellum_ui::Command::label`, word for word.
    pub const fn label(self) -> &'static str {
        match self {
            Self::BringToFront => "Bring to front",
            Self::BringForward => "Bring forward",
            Self::SendBackward => "Send backward",
            Self::SendToBack => "Send to back",
            Self::Group => "Group",
            Self::Ungroup => "Ungroup",
            Self::Lock => "Lock",
            Self::Unlock => "Unlock",
            Self::AlignLeft => "Align left",
            Self::AlignCentre => "Align centre",
            Self::AlignRight => "Align right",
            Self::AlignTop => "Align top",
            Self::AlignMiddle => "Align middle",
            Self::AlignBottom => "Align bottom",
            Self::DistributeHorizontally => "Distribute horizontally",
            Self::DistributeVertically => "Distribute vertically",
            Self::ZoomToSelection => "Zoom to selection",
        }
    }

    /// `vellum_ui::Command::shortcut`, in the page's spelling: `Mod` is ⌘ on a Mac and Ctrl
    /// elsewhere, as `Modifiers::COMMAND` is. `None` for a command reached only by a menu.
    pub const fn chord(self) -> Option<&'static str> {
        Some(match self {
            Self::BringToFront => "Mod+Shift+]",
            Self::BringForward => "Mod+]",
            Self::SendBackward => "Mod+[",
            Self::SendToBack => "Mod+Shift+[",
            Self::Group => "Mod+G",
            Self::Ungroup => "Mod+Shift+U",
            Self::Lock => "Mod+Shift+L",
            Self::Unlock => "Mod+Alt+L",
            Self::ZoomToSelection => "Mod+Shift+2",
            _ => return None,
        })
    }

    /// Whether the command writes to the board. Everything but the zoom, which is
    /// `Command::mutates_board`'s answer for each of these.
    pub const fn mutates(self) -> bool {
        !matches!(self, Self::ZoomToSelection)
    }

    /// `vellum_ui::Command::availability` for these commands, on an open board: `Ok` or the
    /// reason the row is greyed.
    pub const fn availability(self, ctx: &Context) -> Result<(), &'static str> {
        const fn gate(ok: bool, why: &'static str) -> Result<(), &'static str> {
            if ok { Ok(()) } else { Err(why) }
        }
        match self {
            Self::ZoomToSelection => gate(ctx.selected > 0, reason::NO_SELECTION),
            Self::BringToFront
            | Self::BringForward
            | Self::SendBackward
            | Self::SendToBack
            | Self::Lock => {
                if ctx.selected == 0 {
                    Err(reason::NO_SELECTION)
                } else {
                    gate(!ctx.all_locked, reason::LOCKED)
                }
            }
            Self::Unlock => gate(ctx.any_locked, reason::NOTHING_LOCKED),
            Self::Group => gate(ctx.selected > 1, reason::NEEDS_TWO),
            Self::Ungroup => gate(ctx.any_group, reason::NO_GROUP),
            Self::AlignLeft
            | Self::AlignCentre
            | Self::AlignRight
            | Self::AlignTop
            | Self::AlignMiddle
            | Self::AlignBottom => {
                if ctx.selected < 2 {
                    Err(reason::NEEDS_TWO)
                } else {
                    gate(!ctx.all_locked, reason::LOCKED)
                }
            }
            Self::DistributeHorizontally | Self::DistributeVertically => {
                if ctx.selected < 3 {
                    Err(reason::NEEDS_THREE)
                } else {
                    gate(!ctx.all_locked, reason::LOCKED)
                }
            }
        }
    }

    /// The paint-order move this command is, if it is one.
    pub const fn order(self) -> Option<Order> {
        match self {
            Self::BringToFront => Some(Order::Front),
            Self::BringForward => Some(Order::Forward),
            Self::SendBackward => Some(Order::Backward),
            Self::SendToBack => Some(Order::Back),
            _ => None,
        }
    }

    /// The edge this command aligns to, if it is an alignment.
    pub const fn align(self) -> Option<Align> {
        match self {
            Self::AlignLeft => Some(Align::Left),
            Self::AlignCentre => Some(Align::CentreX),
            Self::AlignRight => Some(Align::Right),
            Self::AlignTop => Some(Align::Top),
            Self::AlignMiddle => Some(Align::CentreY),
            Self::AlignBottom => Some(Align::Bottom),
            _ => None,
        }
    }
}

// ---------------------------------------------------------------------------------------
// Reading the selection
// ---------------------------------------------------------------------------------------

/// The selection as document ids, in selection order: `Editor::selected_ids`.
pub fn selected_ids(projection: &Projection, selection: &[SceneId]) -> Vec<DocId> {
    selection
        .iter()
        .filter_map(|id| projection.get(*id).map(|p| p.doc_id))
        .collect()
}

/// The selection minus anything locked: `Editor::unlocked_selected_ids`.
pub fn unlocked_selected_ids(projection: &Projection, selection: &[SceneId]) -> Vec<DocId> {
    selection
        .iter()
        .filter_map(|id| projection.get(*id))
        .filter(|projected| !projected.item.style.locked)
        .map(|projected| projected.doc_id)
        .collect()
}

/// How many selected items are locked: `Editor::locked_selected_count`.
pub fn locked_selected_count(projection: &Projection, selection: &[SceneId]) -> usize {
    selection
        .iter()
        .filter_map(|id| projection.get(*id))
        .filter(|projected| projected.item.style.locked)
        .count()
}

/// The menu's view of the selection. Ids the projection no longer holds do not count, so a
/// selection that outlived its items for a frame greys the rows rather than enabling them.
pub fn context(projection: &Projection, selection: &[SceneId]) -> Context {
    let held: Vec<_> = selection.iter().filter_map(|id| projection.get(*id)).collect();
    let locked = held.iter().filter(|p| p.item.style.locked).count();
    Context {
        selected: held.len(),
        any_locked: locked > 0,
        all_locked: locked > 0 && locked == held.len(),
        any_group: held.iter().any(|p| matches!(p.item.kind, ItemKind::Group)),
    }
}

/// The box around the selection, from the projection's bounds — rotation already applied —
/// or `None` with nothing selected. `ActiveState::selection_bounds`.
pub fn selection_bounds(projection: &Projection, selection: &[SceneId]) -> Option<WorldRect> {
    selection
        .iter()
        .filter_map(|id| projection.get(*id))
        .map(|item| item.bounds)
        .reduce(|a, b| {
            WorldRect::from_corners(
                WorldPoint::new(a.min.x.min(b.min.x), a.min.y.min(b.min.y)),
                WorldPoint::new(a.max.x.max(b.max.x), a.max.y.max(b.max.y)),
            )
        })
}

fn failed(what: &str, error: &vellum_doc::DocError) -> Refusal {
    Refusal::Failed(format!("{what}: {error}"))
}

// ---------------------------------------------------------------------------------------
// The verbs
// ---------------------------------------------------------------------------------------

/// Moves the selection through the paint order: `ActiveState::reorder`.
///
/// Forward and backward step past exactly **one** neighbour in the paint order the projection
/// computed before anything moved, and skip a neighbour that is itself selected. Front and
/// back take every member to its sibling stack's edge, the back pass in reverse so the
/// selection keeps its own order. Locked members are skipped; a selection of only locked
/// items is [`Refusal::AllLocked`].
///
/// Answers how many moves were written. `Board::bring_to_front` is a no-op on an item already
/// there and is still counted, as the desktop counts it; the caller learns whether anything
/// changed from the document, not from this number.
pub fn reorder(
    board: &mut Board,
    projection: &Projection,
    selection: &[SceneId],
    order: Order,
) -> Result<usize, Refusal> {
    let ids = unlocked_selected_ids(projection, selection);
    if ids.is_empty() {
        return Err(if locked_selected_count(projection, selection) > 0 {
            Refusal::AllLocked
        } else {
            Refusal::Nothing
        });
    }
    let mut ordered: Vec<(i32, DocId)> = projection.iter().map(|(_, p)| (p.z, p.doc_id)).collect();
    ordered.sort_unstable();

    let mut written = 0;
    match order {
        Order::Front => {
            for id in &ids {
                board.bring_to_front(*id).map_err(|e| failed("reordering", &e))?;
                written += 1;
            }
        }
        Order::Back => {
            for id in ids.iter().rev() {
                board.send_to_back(*id).map_err(|e| failed("reordering", &e))?;
                written += 1;
            }
        }
        Order::Forward | Order::Backward => {
            for id in &ids {
                let Some(index) = ordered.iter().position(|(_, other)| other == id) else {
                    continue;
                };
                let neighbour = if matches!(order, Order::Forward) {
                    ordered.get(index + 1)
                } else {
                    index.checked_sub(1).and_then(|i| ordered.get(i))
                };
                let Some((_, neighbour)) = neighbour else { continue };
                if ids.contains(neighbour) {
                    continue;
                }
                let moved = if matches!(order, Order::Forward) {
                    board.raise_above(*id, *neighbour)
                } else {
                    board.lower_below(*id, *neighbour)
                };
                moved.map_err(|e| failed("reordering", &e))?;
                written += 1;
            }
        }
    }
    Ok(written)
}

/// Wraps the selection in a group: `ActiveState::group`.
///
/// A new `ItemKind::Group` — a container that draws nothing and does not clip — placed on the
/// selection's box, and every selected item reparented into it, in selection order. Locked
/// members come along. Answers the group's id; the caller selects it, as the desktop does.
pub fn group(
    board: &mut Board,
    projection: &Projection,
    selection: &[SceneId],
) -> Result<DocId, Refusal> {
    let ids = selected_ids(projection, selection);
    if ids.len() < 2 {
        return Err(Refusal::Nothing);
    }
    let Some(bounds) = selection_bounds(projection, selection) else {
        return Err(Refusal::Nothing);
    };
    let placement = Placement::new(
        (bounds.min.x + bounds.max.x) / 2.0,
        (bounds.min.y + bounds.max.y) / 2.0,
        bounds.max.x - bounds.min.x,
        bounds.max.y - bounds.min.y,
    );
    let group = board
        .add(NewItem::new(ItemKind::Group, placement))
        .map_err(|e| failed("grouping", &e))?;
    for id in &ids {
        board.reparent(*id, Some(group)).map_err(|e| failed("grouping", &e))?;
    }
    Ok(group)
}

/// Takes every selected group apart: `ActiveState::ungroup`.
///
/// Each group's children move to the group's own parent, back to front, and the empty group is
/// removed. A selected item that is not a group is left alone. Answers the freed children; the
/// caller selects them, as the desktop does.
pub fn ungroup(
    board: &mut Board,
    projection: &Projection,
    selection: &[SceneId],
) -> Result<Vec<DocId>, Refusal> {
    let groups: Vec<DocId> = selected_ids(projection, selection)
        .into_iter()
        .filter(|id| board.item(*id).is_ok_and(|item| matches!(item.kind, ItemKind::Group)))
        .collect();
    if groups.is_empty() {
        return Err(Refusal::Nothing);
    }
    let mut freed = Vec::new();
    for group in &groups {
        let parent = board.parent_of(*group);
        for child in board.children(Some(*group)) {
            board.reparent(child, parent).map_err(|e| failed("ungrouping", &e))?;
            freed.push(child);
        }
        board.remove(*group).map_err(|e| failed("ungrouping", &e))?;
    }
    Ok(freed)
}

/// Where each unlocked member goes to line up on `edge` of the selection's box:
/// `ActiveState::align`'s arithmetic, without writing. Only members that move are listed.
///
/// The **whole** selection decides the box — a locked member is an anchor — and only the
/// unlocked part is moved. `Placement::x`/`y` are centres, so the item's scaled half-size is
/// the bridge between an edge and a centre.
pub fn align_plan(
    board: &Board,
    projection: &Projection,
    selection: &[SceneId],
    edge: Align,
) -> Result<Vec<(DocId, Placement)>, Refusal> {
    if selected_ids(projection, selection).len() < 2 {
        return Err(Refusal::Nothing);
    }
    let ids = unlocked_selected_ids(projection, selection);
    if ids.is_empty() {
        return Err(Refusal::AllLocked);
    }
    let Some(bounds) = selection_bounds(projection, selection) else {
        return Err(Refusal::Nothing);
    };
    let mut writes = Vec::new();
    for id in &ids {
        let Ok(item) = board.item(*id) else { continue };
        let placement = item.placement;
        let (w, h) = placement.scaled_size();
        let mut next = placement;
        match edge {
            Align::Left => next.x = bounds.min.x + w / 2.0,
            Align::Right => next.x = bounds.max.x - w / 2.0,
            Align::CentreX => next.x = (bounds.min.x + bounds.max.x) / 2.0,
            Align::Top => next.y = bounds.min.y + h / 2.0,
            Align::Bottom => next.y = bounds.max.y - h / 2.0,
            Align::CentreY => next.y = (bounds.min.y + bounds.max.y) / 2.0,
        }
        if next != placement {
            writes.push((*id, next));
        }
    }
    Ok(writes)
}

/// Spaces the selection evenly between its outermost two members, by the gaps between them:
/// `ActiveState::distribute`'s arithmetic, without writing. Only members that move are listed.
///
/// Sorted by centre on the axis. A locked member keeps its slot in the run — it still
/// occupies its width and the cursor still passes it — and is never written, so the items
/// around it land where they would have and the pinned one does not move.
pub fn distribute_plan(
    board: &Board,
    projection: &Projection,
    selection: &[SceneId],
    horizontal: bool,
) -> Result<Vec<(DocId, Placement)>, Refusal> {
    let ids = selected_ids(projection, selection);
    if ids.len() < 3 {
        return Err(Refusal::Nothing);
    }
    if unlocked_selected_ids(projection, selection).is_empty() {
        return Err(Refusal::AllLocked);
    }
    let mut placements: Vec<(DocId, Placement, bool)> = ids
        .iter()
        .filter_map(|id| board.item(*id).ok().map(|i| (*id, i.placement, !i.style.locked)))
        .collect();
    // On the resolved placements, not `ids`: the arithmetic below divides by `len - 1`.
    if placements.len() < 3 {
        return Err(Refusal::Nothing);
    }
    placements.sort_by(|a, b| {
        let (a, b) = if horizontal { (a.1.x, b.1.x) } else { (a.1.y, b.1.y) };
        a.partial_cmp(&b).unwrap_or(std::cmp::Ordering::Equal)
    });
    let extent = |p: &Placement| {
        let (w, h) = p.scaled_size();
        if horizontal { (p.x - w / 2.0, w) } else { (p.y - h / 2.0, h) }
    };
    let (first_start, _) = extent(&placements[0].1);
    let (last_start, last_size) = extent(&placements[placements.len() - 1].1);
    let span = last_start + last_size - first_start;
    let occupied: f64 = placements.iter().map(|(_, p, _)| extent(p).1).sum();
    let gap = (span - occupied) / (placements.len() - 1) as f64;

    let mut writes = Vec::new();
    let mut cursor = first_start;
    for (id, placement, movable) in &placements {
        let (_, size) = extent(placement);
        let mut next = *placement;
        if horizontal {
            next.x = cursor + size / 2.0;
        } else {
            next.y = cursor + size / 2.0;
        }
        if *movable && next != *placement {
            writes.push((*id, next));
        }
        cursor += size + gap;
    }
    Ok(writes)
}

/// Writes a plan from [`align_plan`] or [`distribute_plan`], stopping at the first failure as
/// the desktop's `?` does. `what` names the verb in the failure ("aligning", "distributing").
pub fn place_all(
    board: &mut Board,
    writes: &[(DocId, Placement)],
    what: &str,
) -> Result<usize, Refusal> {
    for (id, placement) in writes {
        board.set_placement(*id, *placement).map_err(|e| failed(what, &e))?;
    }
    Ok(writes.len())
}

/// [`align_plan`] then [`place_all`]: `ActiveState::align`.
pub fn align(
    board: &mut Board,
    projection: &Projection,
    selection: &[SceneId],
    edge: Align,
) -> Result<usize, Refusal> {
    let writes = align_plan(board, projection, selection, edge)?;
    place_all(board, &writes, "aligning")
}

/// [`distribute_plan`] then [`place_all`]: `ActiveState::distribute`.
pub fn distribute(
    board: &mut Board,
    projection: &Projection,
    selection: &[SceneId],
    horizontal: bool,
) -> Result<usize, Refusal> {
    let writes = distribute_plan(board, projection, selection, horizontal)?;
    place_all(board, &writes, "distributing")
}

#[cfg(test)]
mod tests {
    use super::*;
    use vellum_doc::{Item, StyledText};

    fn sticky(x: f64, y: f64, w: f64, h: f64) -> NewItem {
        NewItem::new(
            ItemKind::Sticky { text: StyledText::plain("note"), background: None },
            Placement::new(x, y, w, h),
        )
    }

    fn add(board: &mut Board, item: NewItem) -> DocId {
        match board.add(item) {
            Ok(id) => id,
            Err(error) => panic!("adding an item: {error}"),
        }
    }

    fn projection_of(board: &Board) -> Projection {
        let mut projection = Projection::new();
        if let Err(error) = projection.rebuild(board) {
            panic!("projecting: {error}");
        }
        projection
    }

    fn scene(projection: &Projection, ids: &[DocId]) -> Vec<SceneId> {
        ids.iter()
            .map(|id| match projection.scene_id(*id) {
                Some(scene) => scene,
                None => panic!("{id} is not projected"),
            })
            .collect()
    }

    fn item(board: &Board, id: DocId) -> Item {
        match board.item(id) {
            Ok(item) => item,
            Err(error) => panic!("reading {id}: {error}"),
        }
    }

    fn lock(board: &mut Board, id: DocId) {
        let mut style = item(board, id).style;
        style.locked = true;
        if let Err(error) = board.set_style(id, style) {
            panic!("locking: {error}");
        }
    }

    /// The command runs inside one undo group, as every caller runs it.
    fn grouped<T>(board: &mut Board, f: impl FnOnce(&mut Board) -> T) -> T {
        if let Err(error) = board.begin_undo_group() {
            panic!("opening a group: {error}");
        }
        let value = f(board);
        board.end_undo_group();
        value
    }

    /// The same board with no undo history, so a test can ask whether a command left a step.
    fn settled(board: &Board) -> Board {
        let bytes = match board.to_bytes() {
            Ok(bytes) => bytes,
            Err(error) => panic!("saving: {error}"),
        };
        match Board::from_bytes(&bytes) {
            Ok(board) => board,
            Err(error) => panic!("loading: {error}"),
        }
    }

    /// Paint order of the board's items, back to front.
    fn paint_order(board: &Board) -> Vec<DocId> {
        let projection = projection_of(board);
        let mut ordered: Vec<(i32, DocId)> = projection.iter().map(|(_, p)| (p.z, p.doc_id)).collect();
        ordered.sort_unstable();
        ordered.into_iter().map(|(_, id)| id).collect()
    }

    // ----- the menu ------------------------------------------------------------------------

    #[test]
    fn every_command_has_a_unique_id_that_reads_back() {
        for command in Command::ALL {
            assert_eq!(Command::from_id(command.id()), Some(command));
        }
        let mut ids: Vec<&str> = Command::ALL.iter().map(|c| c.id()).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), Command::ALL.len());
        assert_eq!(Command::from_id("align_center"), None);
    }

    #[test]
    fn the_menu_holds_every_arrange_command_once_and_no_zoom() {
        let rows: Vec<Command> = ARRANGE_MENU.iter().flatten().copied().collect();
        assert_eq!(rows.len(), 16);
        for command in Command::ALL {
            let count = rows.iter().filter(|r| **r == command).count();
            let expected = usize::from(command != Command::ZoomToSelection);
            assert_eq!(count, expected, "{command:?}");
        }
    }

    #[test]
    fn availability_greys_with_the_desktops_reasons() {
        let none = Context::default();
        let one = Context { selected: 1, ..none };
        let two = Context { selected: 2, ..none };
        let three = Context { selected: 3, ..none };
        let locked = Context { selected: 3, any_locked: true, all_locked: true, ..none };
        let mixed = Context { selected: 3, any_locked: true, ..none };
        let grouped = Context { selected: 1, any_group: true, ..none };

        assert_eq!(Command::Group.availability(&one), Err(reason::NEEDS_TWO));
        assert_eq!(Command::Group.availability(&two), Ok(()));
        assert_eq!(Command::Group.availability(&locked), Ok(()), "a lock does not stop grouping");
        assert_eq!(Command::Ungroup.availability(&two), Err(reason::NO_GROUP));
        assert_eq!(Command::Ungroup.availability(&grouped), Ok(()));
        assert_eq!(Command::AlignLeft.availability(&one), Err(reason::NEEDS_TWO));
        assert_eq!(Command::AlignLeft.availability(&two), Ok(()));
        assert_eq!(Command::AlignLeft.availability(&locked), Err(reason::LOCKED));
        assert_eq!(Command::AlignLeft.availability(&mixed), Ok(()));
        assert_eq!(Command::DistributeVertically.availability(&two), Err(reason::NEEDS_THREE));
        assert_eq!(Command::DistributeVertically.availability(&three), Ok(()));
        assert_eq!(Command::BringForward.availability(&none), Err(reason::NO_SELECTION));
        assert_eq!(Command::BringForward.availability(&locked), Err(reason::LOCKED));
        assert_eq!(Command::Unlock.availability(&one), Err(reason::NOTHING_LOCKED));
        assert_eq!(Command::Unlock.availability(&mixed), Ok(()));
        assert_eq!(Command::ZoomToSelection.availability(&none), Err(reason::NO_SELECTION));
        assert_eq!(Command::ZoomToSelection.availability(&locked), Ok(()));
    }

    /// The table is the desktop's own: labels, chords, the submenu's order and every gate,
    /// compared with `vellum-ui` itself rather than with a copy of it.
    #[cfg(feature = "gpu")]
    mod against_the_desktop {
        use super::super::*;
        use vellum_ui::command::{Entry, Submenu};
        use vellum_ui::{Command as Desktop, CommandContext};

        fn desktop(command: Command) -> Desktop {
            match command {
                Command::BringToFront => Desktop::BringToFront,
                Command::BringForward => Desktop::BringForward,
                Command::SendBackward => Desktop::SendBackward,
                Command::SendToBack => Desktop::SendToBack,
                Command::Group => Desktop::Group,
                Command::Ungroup => Desktop::Ungroup,
                Command::Lock => Desktop::Lock,
                Command::Unlock => Desktop::Unlock,
                Command::AlignLeft => Desktop::AlignLeft,
                Command::AlignCentre => Desktop::AlignCenterHorizontal,
                Command::AlignRight => Desktop::AlignRight,
                Command::AlignTop => Desktop::AlignTop,
                Command::AlignMiddle => Desktop::AlignMiddleVertical,
                Command::AlignBottom => Desktop::AlignBottom,
                Command::DistributeHorizontally => Desktop::DistributeHorizontally,
                Command::DistributeVertically => Desktop::DistributeVertically,
                Command::ZoomToSelection => Desktop::ZoomToSelection,
            }
        }

        #[test]
        fn the_arrange_submenu_is_the_desktops_row_for_row() {
            let theirs: Vec<Option<Desktop>> = Submenu::Arrange
                .entries()
                .iter()
                .map(|entry| match entry {
                    Entry::Item(command) => Some(*command),
                    _ => None,
                })
                .collect();
            let ours: Vec<Option<Desktop>> = ARRANGE_MENU.iter().map(|r| r.map(desktop)).collect();
            assert_eq!(ours, theirs);
        }

        #[test]
        fn labels_and_chords_are_the_desktops() {
            for command in Command::ALL {
                let theirs = desktop(command);
                assert_eq!(command.label(), theirs.label(), "{command:?}");
                let chord = theirs.shortcut().map(|s| {
                    let mut words = vec!["Mod"];
                    if s.modifiers.alt {
                        words.push("Alt");
                    }
                    if s.modifiers.shift {
                        words.push("Shift");
                    }
                    assert!(s.modifiers.command, "{command:?} is a command chord");
                    words.push(s.logical_key.symbol_or_name());
                    words.join("+")
                });
                assert_eq!(command.chord().map(str::to_owned), chord, "{command:?}");
                assert!(theirs.alternate_shortcut().is_none(), "{command:?} has a second key");
                assert_eq!(command.mutates(), theirs.mutates_board(), "{command:?}");
            }
        }

        #[test]
        fn every_gate_agrees_with_the_desktop_on_every_selection() {
            for selected in 0..5 {
                for any_locked in [false, true] {
                    for all_locked in [false, true] {
                        for any_group in [false, true] {
                            let ours =
                                Context { selected, any_locked, all_locked, any_group };
                            let theirs = CommandContext {
                                board_open: true,
                                board_saved: true,
                                selected,
                                any_locked,
                                all_locked,
                                any_group,
                                ..CommandContext::default()
                            };
                            for command in Command::ALL {
                                assert_eq!(
                                    command.availability(&ours).err(),
                                    desktop(command).availability(&theirs).reason(),
                                    "{command:?} with {ours:?}"
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    // ----- reading the selection -----------------------------------------------------------

    #[test]
    fn the_context_counts_only_what_is_still_there() {
        let mut board = Board::new();
        let a = add(&mut board, sticky(0.0, 0.0, 100.0, 100.0));
        let b = add(&mut board, sticky(300.0, 0.0, 100.0, 100.0));
        lock(&mut board, b);
        let g = add(&mut board, NewItem::new(ItemKind::Group, Placement::new(0.0, 0.0, 10.0, 10.0)));
        let projection = projection_of(&board);
        let mut selection = scene(&projection, &[a, b]);
        assert_eq!(
            context(&projection, &selection),
            Context { selected: 2, any_locked: true, all_locked: false, any_group: false }
        );
        selection = scene(&projection, &[b]);
        assert!(context(&projection, &selection).all_locked);
        selection = scene(&projection, &[g]);
        assert!(context(&projection, &selection).any_group);
        assert_eq!(context(&projection, &[]), Context::default());
    }

    #[test]
    fn the_selection_box_covers_every_member_and_is_none_for_nothing() {
        let mut board = Board::new();
        let a = add(&mut board, sticky(0.0, 0.0, 100.0, 100.0));
        let b = add(&mut board, sticky(400.0, 300.0, 200.0, 100.0));
        let projection = projection_of(&board);
        let Some(bounds) = selection_bounds(&projection, &scene(&projection, &[a, b])) else {
            panic!("no box");
        };
        assert_eq!((bounds.min.x, bounds.min.y), (-50.0, -50.0));
        assert_eq!((bounds.max.x, bounds.max.y), (500.0, 350.0));
        assert!(selection_bounds(&projection, &[]).is_none());
    }

    // ----- reorder -------------------------------------------------------------------------

    #[test]
    fn forward_and_backward_step_past_exactly_one_neighbour() {
        let mut board = Board::new();
        let a = add(&mut board, sticky(0.0, 0.0, 100.0, 100.0));
        let b = add(&mut board, sticky(10.0, 0.0, 100.0, 100.0));
        let c = add(&mut board, sticky(20.0, 0.0, 100.0, 100.0));
        let d = add(&mut board, sticky(30.0, 0.0, 100.0, 100.0));
        assert_eq!(paint_order(&board), vec![a, b, c, d]);

        let projection = projection_of(&board);
        let selection = scene(&projection, &[a]);
        let moved = grouped(&mut board, |board| reorder(board, &projection, &selection, Order::Forward));
        assert_eq!(moved, Ok(1));
        assert_eq!(paint_order(&board), vec![b, a, c, d], "past one, not to the front");

        let projection = projection_of(&board);
        let selection = scene(&projection, &[c]);
        let moved = grouped(&mut board, |board| reorder(board, &projection, &selection, Order::Backward));
        assert_eq!(moved, Ok(1));
        assert_eq!(paint_order(&board), vec![b, c, a, d]);

        // One undo step each.
        assert_eq!(board.undo().ok(), Some(true));
        assert_eq!(paint_order(&board), vec![b, a, c, d]);
        assert_eq!(board.undo().ok(), Some(true));
        assert_eq!(paint_order(&board), vec![a, b, c, d]);
    }

    #[test]
    fn a_selected_neighbour_is_not_stepped_past() {
        let mut board = Board::new();
        let a = add(&mut board, sticky(0.0, 0.0, 100.0, 100.0));
        let b = add(&mut board, sticky(10.0, 0.0, 100.0, 100.0));
        let c = add(&mut board, sticky(20.0, 0.0, 100.0, 100.0));
        let projection = projection_of(&board);
        // `a` would step past `b`, which is selected, so it stays; `b` steps past `c`.
        let selection = scene(&projection, &[a, b]);
        let moved = grouped(&mut board, |board| reorder(board, &projection, &selection, Order::Forward));
        assert_eq!(moved, Ok(1));
        assert_eq!(paint_order(&board), vec![a, c, b]);
    }

    #[test]
    fn the_top_item_brought_forward_and_the_bottom_sent_backward_do_nothing() {
        let mut board = Board::new();
        let a = add(&mut board, sticky(0.0, 0.0, 100.0, 100.0));
        let b = add(&mut board, sticky(10.0, 0.0, 100.0, 100.0));
        let mut board = settled(&board);
        let projection = projection_of(&board);
        let top = scene(&projection, &[b]);
        let bottom = scene(&projection, &[a]);
        assert_eq!(grouped(&mut board, |board| reorder(board, &projection, &top, Order::Forward)), Ok(0));
        assert_eq!(grouped(&mut board, |board| reorder(board, &projection, &bottom, Order::Backward)), Ok(0));
        assert_eq!(paint_order(&board), vec![a, b]);
        assert!(!board.can_undo(), "a reorder that moved nothing left an undo step");
    }

    #[test]
    fn front_and_back_keep_the_selections_own_order() {
        let mut board = Board::new();
        let a = add(&mut board, sticky(0.0, 0.0, 100.0, 100.0));
        let x = add(&mut board, sticky(10.0, 0.0, 100.0, 100.0));
        let b = add(&mut board, sticky(20.0, 0.0, 100.0, 100.0));
        let y = add(&mut board, sticky(30.0, 0.0, 100.0, 100.0));
        let projection = projection_of(&board);
        let selection = scene(&projection, &[a, b]);
        assert!(grouped(&mut board, |board| reorder(board, &projection, &selection, Order::Front)).is_ok());
        assert_eq!(paint_order(&board), vec![x, y, a, b]);
        let projection = projection_of(&board);
        let selection = scene(&projection, &[a, b]);
        assert!(grouped(&mut board, |board| reorder(board, &projection, &selection, Order::Back)).is_ok());
        assert_eq!(paint_order(&board), vec![a, b, x, y]);
    }

    #[test]
    fn a_locked_member_is_not_reordered_and_all_locked_says_so() {
        let mut board = Board::new();
        let a = add(&mut board, sticky(0.0, 0.0, 100.0, 100.0));
        let b = add(&mut board, sticky(10.0, 0.0, 100.0, 100.0));
        let c = add(&mut board, sticky(20.0, 0.0, 100.0, 100.0));
        lock(&mut board, a);
        let projection = projection_of(&board);
        let only_locked = scene(&projection, &[a]);
        assert_eq!(
            grouped(&mut board, |board| reorder(board, &projection, &only_locked, Order::Front)),
            Err(Refusal::AllLocked)
        );
        assert_eq!(Refusal::AllLocked.sentence().as_deref(), Some("everything selected is locked"));
        let mixed = scene(&projection, &[a, b]);
        assert!(grouped(&mut board, |board| reorder(board, &projection, &mixed, Order::Front)).is_ok());
        assert_eq!(paint_order(&board), vec![a, c, b], "the locked one stayed at the back");
        assert_eq!(grouped(&mut board, |board| reorder(board, &projection, &[], Order::Front)), Err(Refusal::Nothing));
    }

    // ----- group and ungroup ---------------------------------------------------------------

    #[test]
    fn grouping_wraps_the_selection_in_one_step_and_ungrouping_undoes_the_wrap() {
        let mut board = Board::new();
        let a = add(&mut board, sticky(0.0, 0.0, 100.0, 100.0));
        let b = add(&mut board, sticky(400.0, 300.0, 200.0, 100.0));
        let c = add(&mut board, sticky(900.0, 0.0, 100.0, 100.0));
        let projection = projection_of(&board);
        let selection = scene(&projection, &[a, b]);

        let made = grouped(&mut board, |board| group(board, &projection, &selection));
        let Ok(g) = made else { panic!("grouping failed: {made:?}") };
        let wrapper = item(&board, g);
        assert_eq!(wrapper.kind, ItemKind::Group);
        assert_eq!(wrapper.parent, None);
        // The selection's box: x -50..500, y -50..350.
        assert_eq!(wrapper.placement, Placement::new(225.0, 150.0, 550.0, 400.0));
        assert_eq!(board.children(Some(g)), vec![a, b]);
        assert_eq!(board.parent_of(c), None, "an unselected item stayed where it was");
        // Nothing moved: placements are absolute and reparenting never makes an item jump.
        assert_eq!(item(&board, a).placement, Placement::new(0.0, 0.0, 100.0, 100.0));

        // One undo takes the whole wrap back.
        assert_eq!(board.undo().ok(), Some(true));
        assert_eq!(board.parent_of(a), None);
        assert_eq!(board.parent_of(b), None);
        assert_eq!(board.item_count(), 3);
        assert_eq!(board.redo().ok(), Some(true));
        assert_eq!(board.item_count(), 4);
        // The redo brings back the same group: an item keeps its id through undo and redo.
        assert!(board.contains(g), "redo brought the group back under another id");
        assert_eq!(board.children(Some(g)), vec![a, b]);
        let wrapped = board.item_ids();

        // Ungroup: the children come back to the group's parent and the group goes.
        let projection = projection_of(&board);
        let selection = scene(&projection, &[g]);
        let freed = grouped(&mut board, |board| ungroup(board, &projection, &selection));
        let Ok(freed) = freed else { panic!("ungrouping failed: {freed:?}") };
        assert_eq!(freed, vec![a, b]);
        assert!(!board.contains(g));
        assert_eq!(board.item_count(), 3);
        for id in &freed {
            assert_eq!(board.parent_of(*id), None);
        }
        assert_eq!(board.undo().ok(), Some(true), "ungroup is one step");
        assert_eq!(board.item_count(), 4);
        // The wrap is back whole: the same group, where it was, around the same two. Loro's undo
        // re-creates a deleted tree node rather than reviving it, and the board still calls it
        // by its id (`vellum_doc` `identity`), so a selection or a line holding it holds on.
        assert!(board.contains(g), "undo brought the group back under another id");
        assert_eq!(item(&board, g).kind, ItemKind::Group);
        assert_eq!(board.children(Some(g)), freed);
        assert_eq!(item(&board, g).placement, Placement::new(225.0, 150.0, 550.0, 400.0));
        assert_eq!(board.parent_of(g), None);
        assert_eq!(board.item_ids(), wrapped);
        // And again: redo the ungroup, undo it, still the same ids.
        assert_eq!(board.redo().ok(), Some(true));
        assert!(!board.contains(g));
        assert_eq!(board.undo().ok(), Some(true));
        assert_eq!(board.item_ids(), wrapped);
    }

    #[test]
    fn grouping_takes_locked_members_and_refuses_one_item() {
        let mut board = Board::new();
        let a = add(&mut board, sticky(0.0, 0.0, 100.0, 100.0));
        let b = add(&mut board, sticky(300.0, 0.0, 100.0, 100.0));
        lock(&mut board, b);
        let projection = projection_of(&board);
        let one = scene(&projection, &[a]);
        assert_eq!(grouped(&mut board, |board| group(board, &projection, &one)), Err(Refusal::Nothing));
        let both = scene(&projection, &[a, b]);
        let made = grouped(&mut board, |board| group(board, &projection, &both));
        let Ok(g) = made else { panic!("grouping failed: {made:?}") };
        assert_eq!(board.children(Some(g)), vec![a, b]);
    }

    #[test]
    fn a_group_inside_a_frame_gives_its_children_to_the_frame() {
        let mut board = Board::new();
        let frame = add(
            &mut board,
            NewItem::new(
                ItemKind::Frame { title: StyledText::plain("F"), order: Some(0), speaker_notes: None },
                Placement::new(0.0, 0.0, 2000.0, 2000.0),
            ),
        );
        let g = add(&mut board, NewItem::new(ItemKind::Group, Placement::new(0.0, 0.0, 400.0, 400.0)).with_parent(frame));
        let a = add(&mut board, sticky(-100.0, 0.0, 100.0, 100.0).with_parent(g));
        let b = add(&mut board, sticky(100.0, 0.0, 100.0, 100.0).with_parent(g));
        let other = add(&mut board, sticky(900.0, 0.0, 100.0, 100.0));
        let projection = projection_of(&board);
        // A non-group in the selection is left alone.
        let selection = scene(&projection, &[g, other]);
        let freed = grouped(&mut board, |board| ungroup(board, &projection, &selection));
        assert_eq!(freed, Ok(vec![a, b]));
        assert_eq!(board.parent_of(a), Some(frame));
        assert_eq!(board.parent_of(b), Some(frame));
        assert_eq!(board.parent_of(other), None);
        let projection = projection_of(&board);
        let selection = scene(&projection, &[other]);
        assert_eq!(grouped(&mut board, |board| ungroup(board, &projection, &selection)), Err(Refusal::Nothing));
    }

    #[test]
    fn a_group_is_picked_on_its_empty_box_and_its_members_on_themselves() {
        // The desktop's hit test, unchanged: a group is a projected box that draws nothing,
        // painted before its children (depth-first order), so a press on a member picks the
        // member and a press on the empty part of the box picks the group.
        let mut board = Board::new();
        let a = add(&mut board, sticky(0.0, 0.0, 100.0, 100.0));
        let b = add(&mut board, sticky(400.0, 0.0, 100.0, 100.0));
        let projection = projection_of(&board);
        let selection = scene(&projection, &[a, b]);
        let made = grouped(&mut board, |board| group(board, &projection, &selection));
        let Ok(g) = made else { panic!("grouping failed: {made:?}") };
        let projection = projection_of(&board);
        let hit = |x: f64, y: f64| projection.scene().hit_test(WorldPoint::new(x, y)).and_then(|s| projection.get(s)).map(|p| p.doc_id);
        assert_eq!(hit(0.0, 0.0), Some(a));
        assert_eq!(hit(400.0, 0.0), Some(b));
        assert_eq!(hit(200.0, 0.0), Some(g), "the gap between members is the group's");
    }

    #[test]
    fn a_group_made_while_another_peer_moves_and_deletes_members_merges_cleanly() {
        // CRDT safety: the command writes ordinary tree moves and placements, so a peer's
        // concurrent edit to the same items merges, and undo takes back only this peer's group.
        let mut base = Board::new();
        let a = add(&mut base, sticky(0.0, 0.0, 100.0, 100.0));
        let b = add(&mut base, sticky(300.0, 0.0, 100.0, 100.0));
        let c = add(&mut base, sticky(600.0, 0.0, 100.0, 100.0));
        let mut here = settled(&base);
        let mut there = settled(&base);
        let since = here.version();

        let projection = projection_of(&here);
        let selection = scene(&projection, &[a, b, c]);
        let made = grouped(&mut here, |board| group(board, &projection, &selection));
        let Ok(g) = made else { panic!("grouping failed: {made:?}") };

        // Meanwhile, on the other peer: `a` moves and `c` is deleted.
        let mut moved = item(&there, a).placement;
        moved.x = 40.0;
        if let Err(error) = there.set_placement(a, moved) {
            panic!("moving: {error}");
        }
        if let Err(error) = there.remove(c) {
            panic!("deleting: {error}");
        }

        let ours = match here.export_since(&since) {
            Ok(bytes) => bytes,
            Err(error) => panic!("exporting: {error}"),
        };
        let theirs = match there.export_since(&since) {
            Ok(bytes) => bytes,
            Err(error) => panic!("exporting: {error}"),
        };
        if let Err(error) = here.apply(&theirs) {
            panic!("merging theirs: {error}");
        }
        if let Err(error) = there.apply(&ours) {
            panic!("merging ours: {error}");
        }

        // Both peers converge on one document. Whether `c` survives is the tree CRDT's rule
        // for a move racing a delete (the later of the two wins), decided in `vellum-doc` and
        // identical on the desktop; what this command owes is that both sides agree.
        assert_eq!(here.children(Some(g)), there.children(Some(g)), "the peers disagree");
        assert_eq!(here.contains(c), there.contains(c));
        assert_eq!(here.item_ids(), there.item_ids());
        for board in [&here, &there] {
            assert_eq!(board.children(Some(g))[..2], [a, b], "the group holds a and b");
            assert_eq!(item(board, a).placement.x, 40.0, "the other peer's move survived");
        }
        assert!(projection_of(&here).scene_id(g).is_some(), "the merged group projects");

        // Undo here takes back the group and nothing of the other peer's.
        assert_eq!(here.undo().ok(), Some(true));
        assert!(!here.contains(g));
        assert_eq!(here.parent_of(a), None);
        assert_eq!(here.parent_of(b), None);
        assert_eq!(item(&here, a).placement.x, 40.0, "undo took back the other peer's move");
    }

    // ----- align and distribute ------------------------------------------------------------

    fn three_in_a_row(board: &mut Board) -> (DocId, DocId, DocId) {
        let a = add(board, sticky(0.0, 0.0, 100.0, 100.0));
        let b = add(board, sticky(300.0, 50.0, 200.0, 60.0));
        let c = add(board, sticky(1000.0, 200.0, 100.0, 300.0));
        (a, b, c)
    }

    #[test]
    fn each_alignment_lines_the_members_up_on_the_selections_box() {
        // Box: x -50..1050, y -50..350.
        let cases = [
            (Align::Left, [(0.0, 0.0), (50.0, 50.0), (0.0, 200.0)]),
            (Align::CentreX, [(500.0, 0.0), (500.0, 50.0), (500.0, 200.0)]),
            (Align::Right, [(1000.0, 0.0), (950.0, 50.0), (1000.0, 200.0)]),
            (Align::Top, [(0.0, 0.0), (300.0, -20.0), (1000.0, 100.0)]),
            (Align::CentreY, [(0.0, 150.0), (300.0, 150.0), (1000.0, 150.0)]),
            (Align::Bottom, [(0.0, 300.0), (300.0, 320.0), (1000.0, 200.0)]),
        ];
        for (edge, expected) in cases {
            let mut board = Board::new();
            let (a, b, c) = three_in_a_row(&mut board);
            let mut board = settled(&board);
            let projection = projection_of(&board);
            let selection = scene(&projection, &[a, b, c]);
            let moved = grouped(&mut board, |board| align(board, &projection, &selection, edge));
            assert!(moved.is_ok(), "{edge:?}: {moved:?}");
            for (id, (x, y)) in [a, b, c].into_iter().zip(expected) {
                let p = item(&board, id).placement;
                assert_eq!((p.x, p.y), (x, y), "{edge:?} placed {id}");
            }
            // One step.
            assert_eq!(board.undo().ok(), Some(true));
            assert_eq!(item(&board, a).placement.x, 0.0);
            assert_eq!(item(&board, c).placement.y, 200.0);
            assert!(!board.can_undo(), "{edge:?} was more than one step");
        }
    }

    #[test]
    fn a_locked_member_anchors_the_alignment_and_does_not_move() {
        let mut board = Board::new();
        let (a, b, c) = three_in_a_row(&mut board);
        lock(&mut board, a);
        let projection = projection_of(&board);
        let selection = scene(&projection, &[a, b, c]);
        assert!(grouped(&mut board, |board| align(board, &projection, &selection, Align::Right)).is_ok());
        assert_eq!(item(&board, a).placement.x, 0.0, "the locked one was written");
        assert_eq!(item(&board, b).placement.x, 950.0);
        let projection = projection_of(&board);
        let only_locked = scene(&projection, &[a]);
        let both_locked = {
            lock(&mut board, b);
            let projection = projection_of(&board);
            scene(&projection, &[a, b])
        };
        let projection_after = projection_of(&board);
        assert_eq!(align_plan(&board, &projection, &only_locked, Align::Left), Err(Refusal::Nothing));
        assert_eq!(align_plan(&board, &projection_after, &both_locked, Align::Left), Err(Refusal::AllLocked));
    }

    #[test]
    fn aligning_what_is_already_aligned_writes_nothing() {
        let mut board = Board::new();
        let a = add(&mut board, sticky(0.0, 0.0, 100.0, 100.0));
        let b = add(&mut board, sticky(0.0, 300.0, 100.0, 100.0));
        let mut board = settled(&board);
        let projection = projection_of(&board);
        let selection = scene(&projection, &[a, b]);
        assert_eq!(align_plan(&board, &projection, &selection, Align::Left), Ok(Vec::new()));
        assert_eq!(grouped(&mut board, |board| align(board, &projection, &selection, Align::CentreX)), Ok(0));
        assert!(!board.can_undo(), "an alignment that moved nothing left an undo step");
    }

    #[test]
    fn distribution_makes_the_gaps_equal_between_the_outermost_two() {
        let mut board = Board::new();
        // Widths 100, 200, 100 — span -50..1050 = 1100, occupied 400, so two gaps of 350.
        let a = add(&mut board, sticky(0.0, 0.0, 100.0, 100.0));
        let b = add(&mut board, sticky(200.0, 0.0, 200.0, 100.0));
        let c = add(&mut board, sticky(1000.0, 0.0, 100.0, 100.0));
        let projection = projection_of(&board);
        let selection = scene(&projection, &[c, a, b]);
        let moved = grouped(&mut board, |board| distribute(board, &projection, &selection, true));
        assert_eq!(moved, Ok(1), "only the middle one moves");
        // a: -50..50, gap 350, b starts at 400 → centre 500.
        assert_eq!(item(&board, b).placement.x, 500.0);
        assert_eq!(item(&board, a).placement.x, 0.0);
        assert_eq!(item(&board, c).placement.x, 1000.0);
        assert_eq!(board.undo().ok(), Some(true));
        assert_eq!(item(&board, b).placement.x, 200.0);
    }

    #[test]
    fn vertical_distribution_and_a_locked_member_keeping_its_slot() {
        let mut board = Board::new();
        let a = add(&mut board, sticky(0.0, 0.0, 100.0, 100.0));
        let b = add(&mut board, sticky(0.0, 120.0, 100.0, 100.0));
        let c = add(&mut board, sticky(0.0, 500.0, 100.0, 100.0));
        let d = add(&mut board, sticky(0.0, 1200.0, 100.0, 100.0));
        lock(&mut board, b);
        let projection = projection_of(&board);
        let selection = scene(&projection, &[a, b, c, d]);
        // Span -50..1250 = 1300, occupied 400, three gaps of 300.
        let plan = distribute_plan(&board, &projection, &selection, false);
        let Ok(plan) = plan else { panic!("{plan:?}") };
        // b (locked) would go to 400 and is not written; c goes to 800.
        assert_eq!(plan.len(), 1);
        assert_eq!(plan[0].0, c);
        assert_eq!(plan[0].1.y, 800.0);
        let two = scene(&projection, &[a, c]);
        assert_eq!(distribute_plan(&board, &projection, &two, false), Err(Refusal::Nothing));
    }

    #[test]
    fn alignment_uses_the_rotated_box_for_the_edge_and_the_unrotated_size_for_the_item() {
        // The desktop's arithmetic, kept rather than corrected: the selection box is the
        // projected (rotated) bounds and the bridge to the centre is the scaled size.
        let mut board = Board::new();
        let a = add(&mut board, sticky(0.0, 0.0, 100.0, 100.0));
        let mut turned = sticky(500.0, 0.0, 200.0, 100.0);
        turned.placement.rotation = 90.0;
        let b = add(&mut board, turned);
        let projection = projection_of(&board);
        let selection = scene(&projection, &[a, b]);
        let Some(bounds) = selection_bounds(&projection, &selection) else { panic!("no box") };
        let plan = align_plan(&board, &projection, &selection, Align::Left);
        let Ok(plan) = plan else { panic!("{plan:?}") };
        let b_next = plan.iter().find(|(id, _)| *id == b).map(|(_, p)| p.x);
        assert_eq!(b_next, Some(bounds.min.x + 100.0));
    }
}
