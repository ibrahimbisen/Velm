//! Where a structured widget's fields are on the canvas, and the two drags that edit one.
//!
//! # Laid out on demand, never read from the painter's cache
//!
//! `vellum_app::actions::widget_part_under` states the rule and it transfers whole: the
//! painter's layout caches (`crate::widgets::WidgetLayer`) are filled *during paint* and keyed
//! on the projection generation, so resolving a press against them would make a click depend
//! on whether a frame had been drawn since the last edit. One shaping pass per press, per Tab
//! or per drag step is nothing; per frame it would not be, which is why the painter caches.
//!
//! # ⚠ The same layout the painter draws, or the caret types into the wrong cell
//!
//! A field's **slot** is the painter's text-cache key (`crate::widgets::text_slots`): a
//! table's slot is the cell's index in `TableLayout::cells`, a mind map's the node's index in
//! `Layout::placements`, and a kanban's a running counter over the title, then each column's
//! header followed by that column's cards. [`Laid`] walks exactly those lists in exactly that
//! order, and each rectangle is the one `widgets.rs` hands the text pass — so the slot a
//! session holds is the block its caret is measured against.
//!
//! There is **one** measurement and one layout: `widgets.rs`'s `lay_table`, `lay_mindmap`,
//! `lay_kanban` and `kanban_runs`, which the painter's `ensure_*` call too. Padding, font
//! sizes and the measuring rules are the numbers every card height and node box depends on,
//! and a second copy that drifted would be a click that lands on the card above.
//!
//! # The two drags
//!
//! - **A kanban card between columns**, native's `card_under` / `drag_card_to` /
//!   `finish_card_drag`: only on a kanban that is the lone selection, the drop measured by
//!   `vellum-flow` with the card already lifted out, the outline of where it will land drawn
//!   while the button is down, and one write and one undo step on release.
//! - **A table's rule**, which the desktop does not have: the column or row before the rule is
//!   pinned to the dragged size with `Table::resize_column_to` / `resize_row_to` — the
//!   functions `vellum-table` wrote for exactly this gesture. A guide shows where the rule
//!   will be; nothing is written until release.
//!
//! `input.rs` offers them the pointer after `caret::press` and before `edit.rs`
//! ([`super::gesture_down`] and its siblings); Escape, ⌘Z, a second finger, `pointercancel`
//! and editing being switched off all cancel one ([`super::gesture_cancel`]).

use vellum_flow::{CardId, KanbanDrop, KanbanTarget, Point as FlowPoint};
use vellum_mindmap::{Layout as MindMapLayout, NodeStyle, Point as MapPoint};
use vellum_project::edit::EditPart;
use vellum_project::project::Projection;
use vellum_scene::{Camera, ItemId as SceneId, WorldPoint};
use vellum_table::{Orientation, Point as TablePoint, TableLayout};

use super::model::{Widget, WidgetEdit};
use crate::widgets::{Shaper, fit_scale, kanban_runs, lay_kanban, lay_mindmap, lay_table, slot_of};

/// How close to a table's rule a press grabs it, in **device** pixels.
///
/// Screen-sized rather than world-sized, so the rule is as easy to catch on a fitted board as
/// on a zoomed one — `vellum_table::hit`'s own advice for its `tolerance`.
const RULE_GRAB: f64 = 5.0;

/// A rule moved less than this (world px) was a click on the rule, not a drag of it, and
/// writes nothing.
const MIN_RULE_MOVE: f64 = 0.5;

/// The weight of the drop outline and the rule guide, in device pixels — the gesture
/// chrome's weight, constant at any zoom (native `push_card_drop`).
const GUIDE_WIDTH: f32 = 2.0;

/// One field's place on the canvas.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Spot {
    /// The painter's text-cache key for this field's label.
    pub(crate) slot: u16,
    /// The text box, in **world** units from the item's **unrotated** top-left — the
    /// convention `widgets.rs` positions every label in.
    pub(crate) rect: [f64; 4],
    /// The label's size in world px, exactly what the painter queues it at.
    pub(crate) font_size: f32,
    pub(crate) anchor: crate::layout::Anchor,
}

/// How a laid-out widget answers "what is under this point".
enum Hit {
    /// `TableLayout::hit_test`, with no tolerance — a click in a cell means that cell.
    Table(TableLayout),
    /// Each field's own text box: native's kanban rule, which counts a click in a card's
    /// padding as nobody's rather than guessing.
    Boxes,
    /// `Layout::hit_test`, in map space — the item-local point divided by the fit scale.
    MindMap { layout: MindMapLayout, scale: f64 },
}

/// A widget laid out once, with every field it draws in the painter's slot order.
pub(crate) struct Laid {
    fields: Vec<(EditPart, Spot)>,
    hit: Hit,
}

impl Laid {
    /// Lays a widget out in a box of `size` (world units). `None` for a chart, which has no
    /// field a click can address: `widget_part_under`'s note says why.
    pub(crate) fn of(widget: &Widget, size: (f64, f64), shaper: &mut Shaper<'_>) -> Option<Self> {
        match widget {
            Widget::Table(table) => {
                let layout = lay_table(table, size, shaper);
                let fields = layout
                    .cells
                    .iter()
                    .enumerate()
                    .map(|(index, cell)| {
                        let rect = cell.content_rect;
                        (
                            EditPart::TableCell(cell.anchor),
                            Spot {
                                slot: slot_of(index),
                                rect: boxed(
                                    rect.origin.x,
                                    rect.origin.y,
                                    rect.size.width,
                                    rect.size.height,
                                ),
                                font_size: cell.style.text.font_size as f32,
                                anchor: crate::layout::Anchor::TopLeft,
                            },
                        )
                    })
                    .collect();
                Some(Self { fields, hit: Hit::Table(layout) })
            }
            Widget::Kanban(board) => {
                // `widgets.rs`'s runs, in its slot order: a run's index is its slot.
                let (_, laid) = lay_kanban(board, size, shaper);
                let fields = kanban_runs(&laid)
                    .into_iter()
                    .enumerate()
                    .map(|(index, run)| {
                        let rect = run.rect;
                        (
                            run.part,
                            Spot {
                                slot: slot_of(index),
                                rect: boxed(rect.left(), rect.top(), rect.width(), rect.height()),
                                font_size: run.font_size as f32,
                                anchor: crate::layout::Anchor::TopLeft,
                            },
                        )
                    })
                    .collect();
                Some(Self { fields, hit: Hit::Boxes })
            }
            Widget::MindMap(model) => {
                let (layout, map, natural) = lay_mindmap(model, shaper);
                let scale = fit_scale(natural, size);
                let fields = layout
                    .placements()
                    .iter()
                    .enumerate()
                    .map(|(index, placement)| {
                        let rect = placement.rect;
                        let font = map
                            .get(placement.node)
                            .map_or(NodeStyle::default().font_size, |n| n.style.font_size);
                        (
                            EditPart::MindMapNode(placement.node),
                            Spot {
                                slot: slot_of(index),
                                rect: boxed(
                                    rect.min.x * scale,
                                    rect.min.y * scale,
                                    rect.width() * scale,
                                    rect.height() * scale,
                                ),
                                font_size: (font * scale) as f32,
                                anchor: crate::layout::Anchor::Centred,
                            },
                        )
                    })
                    .collect();
                Some(Self { fields, hit: Hit::MindMap { layout, scale } })
            }
            Widget::Chart(_) => None,
        }
    }

    /// The field under an item-local point, if the point is on one.
    pub(crate) fn under(&self, local: (f64, f64)) -> Option<(EditPart, Spot)> {
        let part = match &self.hit {
            Hit::Table(layout) => {
                EditPart::TableCell(layout.hit_test(TablePoint::new(local.0, local.1), 0.0).cell()?)
            }
            Hit::MindMap { layout, scale } => EditPart::MindMapNode(
                layout.hit_test(MapPoint::new(local.0 / scale, local.1 / scale))?,
            ),
            Hit::Boxes => {
                return self.fields.iter().copied().find(|(_, spot)| {
                    let [x, y, w, h] = spot.rect;
                    local.0 >= x && local.0 <= x + w && local.1 >= y && local.1 <= y + h
                });
            }
        };
        self.spot(part).map(|spot| (part, spot))
    }

    /// Where `part` is drawn, if this widget still draws it — a node inside a folded branch
    /// is not laid out, and has no spot.
    pub(crate) fn spot(&self, part: EditPart) -> Option<Spot> {
        self.fields.iter().find(|(other, _)| *other == part).map(|(_, spot)| *spot)
    }
}

/// `[x, y, w, h]`, never thinner than one world px — `widgets.rs`'s `world_rect` floor.
fn boxed(x: f64, y: f64, w: f64, h: f64) -> [f64; 4] {
    [x, y, w.max(1.0), h.max(1.0)]
}

/// The item-local point under a world point: from the item's **unrotated** top-left, the
/// convention the painter positions a widget's labels in (native `widget_part_under`).
pub(crate) fn local_of(origin: WorldPoint, at: WorldPoint) -> (f64, f64) {
    (at.x - origin.x, at.y - origin.y)
}

/// A world point in a widget's own space, **rotation undone**: `vellum_app::kanban::board_local`.
///
/// Used by the two drags and nowhere else. A drag has to land where the *drawn* grid and
/// columns are, and those turn with the item (`widgets.rs` draws them through the item's
/// rotation); a widget's words do not turn, which is why [`local_of`] — native
/// `widget_part_under`'s convention — stays unrotated for the caret.
fn board_local(placement: &vellum_doc::Placement, world: WorldPoint) -> (f64, f64) {
    let (width, height) = placement.scaled_size();
    let (dx, dy) = (world.x - placement.x, world.y - placement.y);
    let (sin, cos) = (-placement.rotation).to_radians().sin_cos();
    (dx * cos - dy * sin + width / 2.0, dx * sin + dy * cos + height / 2.0)
}

/// A point in a widget's own space as a world point: the inverse of [`board_local`], and
/// `vellum_app::kanban::board_world`'s corner transform.
fn board_point(placement: &vellum_doc::Placement, x: f64, y: f64) -> WorldPoint {
    let (width, height) = placement.scaled_size();
    let (sin, cos) = placement.rotation.to_radians().sin_cos();
    let (lx, ly) = (x - width / 2.0, y - height / 2.0);
    WorldPoint::new(placement.x + lx * cos - ly * sin, placement.y + lx * sin + ly * cos)
}

// ---------------------------------------------------------------------------------------
// The two drags.
// ---------------------------------------------------------------------------------------

/// A drag inside a widget, while the button is down.
#[derive(Debug, Clone)]
pub(crate) enum Gesture {
    /// A kanban card in flight. `drop` is where it would land if the button came up now —
    /// `None` while the pointer is off the board, which makes releasing there a no-op rather
    /// than a move to the nearest column (native `CardDrag`).
    Card { scene: SceneId, doc: vellum_doc::ItemId, card: CardId, drop: Option<KanbanDrop> },
    /// A table rule. Every length is in the table's own world units.
    Rule {
        scene: SceneId,
        doc: vellum_doc::ItemId,
        orientation: Orientation,
        /// The column (or row) before the rule — the one that changes size.
        track: usize,
        /// Where the rule is, along the drag axis.
        at: f64,
        /// The track's size when the drag began.
        start: f64,
        /// For a **column** rule, the width of the column after it, which gives up what the
        /// first one takes. `None` for a row rule, which pushes the rows below it down.
        after: Option<f64>,
        /// Where the press was, along the drag axis.
        from: f64,
        /// How far the pointer has moved since, before clamping.
        delta: f64,
        /// How long the guide is: the table's extent across the drag axis.
        span: f64,
    },
}

/// How far a rule may really move: neither track it borders may go below the floor
/// `vellum-table` clamps an interactive resize to.
///
/// ⚠ `max`/`min` rather than `f64::clamp`, which **panics** when its bounds cross — two
/// columns that are both at the floor already — and under `panic = "abort"` a panic is a
/// dead tab.
fn clamped(start: f64, after: Option<f64>, delta: f64) -> f64 {
    let low = vellum_table::MIN_TRACK_SIZE - start;
    let high = after.map_or(f64::INFINITY, |after| after - vellum_table::MIN_TRACK_SIZE);
    // `is_le` rather than `low <= high` negated: a NaN bound — a corrupt width — answers
    // "no room" here instead of slipping through a negated comparison.
    if !delta.is_finite() || !low.partial_cmp(&high).is_some_and(std::cmp::Ordering::is_le) {
        return 0.0;
    }
    delta.max(low).min(high)
}

/// A press that may start a widget drag. Answers whether it did, and so owns the gesture.
///
/// Only on the **lone selection**, which is native's condition for a card drag and the only
/// reading that leaves the press's other meaning intact: on an unselected widget a press
/// selects it, and a drag moves it, exactly as it does every other item.
pub(crate) fn down(viewer: &mut crate::Viewer, at: WorldPoint) -> bool {
    if viewer.caret.gesture.is_some() {
        return false;
    }
    let Some(gesture) = probe(viewer, at) else { return false };
    viewer.caret.gesture = Some(gesture);
    true
}

/// What a press at `at` would grab, if anything: a card of the lone-selected kanban or an
/// interior rule of the lone-selected table. Starts nothing — [`down`] stores the answer, and
/// the cursor asks the same question on hover ([`super::gesture_under`]), so the pointer
/// changes shape exactly where a press would be taken and nowhere else.
fn probe(viewer: &mut crate::Viewer, at: WorldPoint) -> Option<Gesture> {
    if !viewer.edit.enabled() {
        return None;
    }
    let &[scene] = viewer.edit.selection() else { return None };
    let hit = {
        let view: &Projection = &viewer.projection;
        view.scene().hit_test_where(at, |id| crate::edit::pickable(id, view))
    };
    if hit != Some(scene) {
        return None;
    }
    let projected = viewer.projection.get(scene)?;
    let doc = projected.doc_id;
    let placement = projected.item.placement;
    let size = placement.scaled_size();
    let widget = Widget::decode(&projected.item.kind).ok()?;
    let zoom = viewer.camera.zoom();
    let shaper = &mut Shaper::from(viewer.text.shaper());
    let local = board_local(&placement, at);

    let gesture = match &widget {
        Widget::Kanban(board) => {
            let (_, laid) = lay_kanban(board, size, shaper);
            match laid.hit_test(FlowPoint::new(local.0, local.1)) {
                KanbanTarget::Card { card, .. } => Gesture::Card { scene, doc, card, drop: None },
                _ => return None,
            }
        }
        Widget::Table(table) => {
            let layout = lay_table(table, size, shaper);
            let tolerance = if zoom.is_finite() && zoom > 0.0 { RULE_GRAB / zoom } else { 0.0 };
            let (orientation, index) =
                layout.hit_test(TablePoint::new(local.0, local.1), tolerance).boundary()?;
            // Boundary `i` has track `i - 1` before it. The leading edges resize nothing, and
            // a press there stays the table's own — a move — as anywhere else on its frame.
            let track = index.checked_sub(1)?;
            match orientation {
                // ⚠ **A column rule takes from one neighbour and gives to the other.** The
                // table is pinned to its item's width (`Fit::Width`), and pinning only the
                // column before the rule would make every *other* flexible column rescale to
                // keep the total — so the rule would land somewhere the guide did not show.
                // Giving the difference to the column after it keeps the total and every
                // other column exactly as it was: `vellum_table::hit`'s own advice for "a
                // table pinned to a width". Its right edge is the item's, and the item's own
                // resize grip is what moves it, so that boundary is not grabbed here.
                Orientation::Vertical => {
                    let (Some(start), Some(after), Some(rule)) = (
                        layout.column_widths.get(track).copied(),
                        layout.column_widths.get(index).copied(),
                        layout.column_offsets.get(index).copied(),
                    ) else {
                        return None;
                    };
                    Gesture::Rule {
                        scene,
                        doc,
                        orientation,
                        track,
                        at: rule,
                        start,
                        after: Some(after),
                        from: local.0,
                        delta: 0.0,
                        span: layout.size.height,
                    }
                }
                // A row is not pinned — a table's height is its content's — so the row before
                // the rule grows and pushes the rest down, its bottom edge included.
                Orientation::Horizontal => {
                    let (Some(start), Some(rule)) = (
                        layout.row_heights.get(track).copied(),
                        layout.row_offsets.get(index).copied(),
                    ) else {
                        return None;
                    };
                    Gesture::Rule {
                        scene,
                        doc,
                        orientation,
                        track,
                        at: rule,
                        start,
                        after: None,
                        from: local.1,
                        delta: 0.0,
                        span: layout.size.width,
                    }
                }
            }
        }
        _ => return None,
    };
    Some(gesture)
}

/// The pointer's shape for a widget drag (`velm_cursor` in `input.rs`): `grabbing` while a
/// kanban card is carried, and `col-resize` / `row-resize` while a table's rule is held **or
/// under the pointer** — a rule is a grip, and a grip says so on hover as the item's own
/// resize grips do. A card under the pointer keeps the arrow, as every item does (native
/// `cursor_icon`: the cursor reports what is happening, never what could).
///
/// The hover half lays the table out, so it runs only for a lone-selected **table** — once per
/// frame at most, and only while the pointer moves.
pub(crate) fn cursor(viewer: &mut crate::Viewer, at: Option<WorldPoint>) -> Option<&'static str> {
    let rule = |orientation: &Orientation| match orientation {
        Orientation::Vertical => "col-resize",
        Orientation::Horizontal => "row-resize",
    };
    if let Some(gesture) = viewer.caret.gesture.as_ref() {
        return Some(match gesture {
            Gesture::Card { .. } => "grabbing",
            Gesture::Rule { orientation, .. } => rule(orientation),
        });
    }
    let &[scene] = viewer.edit.selection() else { return None };
    let table = viewer
        .projection
        .get(scene)
        .is_some_and(|projected| matches!(projected.item.kind, vellum_doc::ItemKind::Table { .. }));
    if !table {
        return None;
    }
    match probe(viewer, at?)? {
        Gesture::Rule { orientation, .. } => Some(rule(&orientation)),
        Gesture::Card { .. } => None,
    }
}

/// One pointer move of a widget drag. Answers whether a drag is in progress, so the caller
/// does not also pan.
pub(crate) fn drag(viewer: &mut crate::Viewer, at: WorldPoint) -> bool {
    let Some(gesture) = viewer.caret.gesture.as_mut() else { return false };
    let scene = match gesture {
        Gesture::Card { scene, .. } | Gesture::Rule { scene, .. } => *scene,
    };
    let Some(projected) = viewer.projection.get(scene) else {
        // The item went from under the drag — an undo in another tab, a delete. Abandoned
        // rather than guessed at; the button coming up then does nothing.
        viewer.caret.gesture = None;
        return true;
    };
    let placement = projected.item.placement;
    let local = board_local(&placement, at);
    match gesture {
        Gesture::Card { card, drop, .. } => {
            let size = placement.scaled_size();
            let Ok(Widget::Kanban(board)) = Widget::decode(&projected.item.kind) else {
                viewer.caret.gesture = None;
                return true;
            };
            let (_, laid) = lay_kanban(&board, size, &mut Shaper::from(viewer.text.shaper()));
            // Asked with the card named as in flight, which is what makes the preview exact:
            // the gap drawn is the gap the card will occupy (native `drag_card_to`).
            *drop = laid.drop_target(FlowPoint::new(local.0, local.1), Some(*card));
        }
        Gesture::Rule { orientation, from, delta, .. } => {
            let along = match orientation {
                Orientation::Vertical => local.0,
                Orientation::Horizontal => local.1,
            };
            if along.is_finite() {
                *delta = along - *from;
            }
        }
    }
    true
}

/// The button came up on a widget drag: the edit it describes, if any. Answers whether a
/// drag was in progress.
///
/// The edit goes through the same chokepoint as the properties panel, so it is one undo step,
/// it writes nothing when nothing changed — a card dropped back into its own gap — and its
/// refusals are the panel's.
pub(crate) fn up(viewer: &mut crate::Viewer) -> bool {
    let Some(gesture) = viewer.caret.gesture.take() else { return false };
    let (doc, scene, edits) = match gesture {
        Gesture::Card { scene, doc, card, drop: Some(drop) } => (
            doc,
            scene,
            vec![WidgetEdit::MoveCard {
                card: card.raw(),
                column: drop.column.raw(),
                index: drop.index,
            }],
        ),
        Gesture::Rule { scene, doc, orientation, track, start, after, delta, .. } => {
            let moved = clamped(start, after, delta);
            if moved.abs() < MIN_RULE_MOVE {
                return true;
            }
            let edits = match (orientation, after) {
                (Orientation::Vertical, Some(after)) => vec![
                    WidgetEdit::ColumnWidth { col: track, width: Some(start + moved) },
                    WidgetEdit::ColumnWidth { col: track + 1, width: Some(after - moved) },
                ],
                (Orientation::Vertical, None) => return true,
                (Orientation::Horizontal, _) => {
                    vec![WidgetEdit::RowHeight { row: track, height: Some(start + moved) }]
                }
            };
            (doc, scene, edits)
        }
        Gesture::Card { drop: None, .. } => return true,
    };
    if let Err(why) = super::commit_widget(viewer, scene, doc, &edits) {
        super::notice(viewer, why);
    }
    true
}

/// Abandons a widget drag without writing anything — a cancelled pointer, a second finger.
pub(crate) fn cancel(viewer: &mut crate::Viewer) -> bool {
    viewer.caret.gesture.take().is_some()
}

/// One mark a drag draws: a rectangle in device pixels, turned with its widget.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Mark {
    pub(crate) origin: [f32; 2],
    pub(crate) size: [f32; 2],
    /// Radians, clockwise about the rectangle's centre — the item's own rotation.
    pub(crate) rotation: f32,
    /// An outline of [`GUIDE_WIDTH`] rather than a fill.
    pub(crate) outline: bool,
}

/// The weight of the marks, for the painter.
pub(crate) const MARK_WIDTH: f32 = GUIDE_WIDTH;

/// A rectangle in the widget's own space as a [`Mark`]: its centre through the item's
/// transform, its size through the zoom, and the item's rotation.
fn mark(placement: &vellum_doc::Placement, camera: &Camera, rect: [f64; 4], outline: bool) -> Mark {
    let zoom = camera.zoom() as f32;
    let centre = camera.world_to_screen(board_point(
        placement,
        rect[0] + rect[2] / 2.0,
        rect[1] + rect[3] / 2.0,
    ));
    let size = [(rect[2] as f32 * zoom).max(GUIDE_WIDTH), (rect[3] as f32 * zoom).max(GUIDE_WIDTH)];
    Mark {
        origin: [centre.x as f32 - size[0] / 2.0, centre.y as f32 - size[1] / 2.0],
        size,
        rotation: placement.rotation.to_radians() as f32,
        outline,
    }
}

/// What a drag in progress draws.
///
/// Rebuilt each frame from the gesture and the camera, so a drag that outlives a zoom still
/// draws where its answer is. A card draws the outline of the gap it will land in (native
/// `push_card_drop`); a rule draws a guide where the rule will be, stopped at the floor
/// `resize_*_to` clamps to so the guide never promises a size the release will not give.
pub(crate) fn preview(gesture: &Gesture, projection: &Projection, camera: &Camera) -> Vec<Mark> {
    match gesture {
        Gesture::Card { scene, drop: Some(drop), .. } => {
            let Some(projected) = projection.get(*scene) else { return Vec::new() };
            let gap = drop.preview;
            vec![mark(
                &projected.item.placement,
                camera,
                [gap.left(), gap.top(), gap.width(), gap.height()],
                true,
            )]
        }
        Gesture::Rule { scene, orientation, at, start, after, delta, span, .. } => {
            let Some(projected) = projection.get(*scene) else { return Vec::new() };
            let moved = at + clamped(*start, *after, *delta);
            let zoom = camera.zoom();
            // A line one mark wide, in the widget's own units at this zoom.
            let thick =
                if zoom.is_finite() && zoom > 0.0 { f64::from(GUIDE_WIDTH) / zoom } else { 1.0 };
            let rect = match orientation {
                Orientation::Vertical => [moved - thick / 2.0, 0.0, thick, *span],
                Orientation::Horizontal => [0.0, moved - thick / 2.0, *span, thick],
            };
            vec![mark(&projected.item.placement, camera, rect, false)]
        }
        Gesture::Card { drop: None, .. } => Vec::new(),
    }
}
