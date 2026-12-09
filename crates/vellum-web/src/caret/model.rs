//! The four structured widgets as values: decode a token, change one thing, encode it again.
//!
//! # Why this file is pure
//!
//! A table, a kanban board, a mind map and a chart each live in the document as **one opaque
//! JSON token** on their item (`ItemKind::{Table, Kanban, MindMap, Chart}`), so every edit to
//! one of them — a keystroke in a cell, a card added by Tab, a row inserted from the panel —
//! is *decode the token, change one field, re-encode, `Board::set_kind`*. Everything in that
//! sentence except the last step is arithmetic over values, and this file is that
//! arithmetic with **no `crate::` path in it at all**.
//!
//! That is the whole reason it exists apart from `caret.rs` and `caret/panel.rs`:
//! `vellum-web` is `#![cfg(target_arch = "wasm32")]`, so no test inside the crate is ever
//! compiled. `crates/vellum-web/tests/structured.rs` includes this file by path and runs on
//! the host, which makes it the one part of the browser's widget editing with real tests
//! behind it — every rule below that decides what a key or a button *does* is pinned there.
//!
//! # The native app is the specification
//!
//! `vellum-app/src/actions.rs` is the spec for the caret half, function by function:
//! [`field`] and [`write_field`] are `write_widget_part`, [`next_part`] is `next_part`,
//! [`remove_part`] is `remove_part`, [`toggle_branch`] is `toggle_branch`, including every
//! refusal sentence. Where this file goes further it says so at the function:
//!
//! - **A table cell keeps its formatting across an edit.** Native writes
//!   `StyledText::plain(text)`, which flattens a cell imported from Miro with a bold word in
//!   it the first time it is typed into — the very failure `splice_styling` was written to end
//!   for stickies. [`splice_cell_text`] is that splice for a table's own span type.
//! - **The panel's verbs** ([`WidgetEdit`]) have no native counterpart: the desktop's
//!   properties panel has no table, kanban, mind-map or chart section at all. Every one of
//!   them is a call into the widget crate's own tested API (`insert_row`, `move_card`,
//!   `reparent`, …) rather than new geometry, so what they can do is exactly what the
//!   document model already allows.
//!
//! # ⚠ An unreadable token is refused, never replaced
//!
//! Native's `decode` falls back to the *default* widget when a token does not parse, which is
//! right for drawing and wrong for writing: an edit that started from the default would
//! re-encode the default and **overwrite** a table this build could not read — a board
//! written by a newer Velm loses its table to the first keystroke. RULE ZERO outranks parity,
//! so [`Widget::decode`] answers a sentence instead, and nothing is written.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use vellum_chart::{
    ChartData, ChartKind, ChartSpec, Dataset, Grouping, Orientation, PointSeries, PointSet, Series,
};
use vellum_doc::ItemKind;
use vellum_flow::{CardId, ColumnId, Kanban, Slot};
use vellum_mindmap::{Axis, ConnectorShape, Direction, LayoutKind, MindMap, Node, NodeId};
use vellum_project::edit::EditPart;
use vellum_table::{CellRef, Rgb, Rgba, Sizing, Table, TextAlign};

/// A mind map as the document stores it: the tree, plus the two choices that decide what
/// shape it is drawn in.
///
/// ⚠ **`vellum_app::mindmap::MindMapModel`, field for field, and the names are the format.**
/// `map`, `kind` and `connectors`, with `#[serde(default)]` on the last two so a token written
/// before they existed — every map the web's own template places, `{"map": …}` — still opens.
/// A rename on either side silently degrades every map on every board to the default layout.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MindMapModel {
    pub map: MindMap,
    #[serde(default)]
    pub kind: LayoutKind,
    #[serde(default)]
    pub connectors: ConnectorShape,
}

/// One of the four widgets, decoded out of its item.
///
/// The variants differ a lot in size — a `Table` is several hundred bytes inline — and that is
/// left alone on purpose: a `Widget` lives for one edit, one at a time, and is never stored in
/// a collection, so boxing the table would cost an allocation per keystroke to save stack
/// space nobody is short of.
#[derive(Debug, Clone, PartialEq)]
#[allow(clippy::large_enum_variant)]
pub enum Widget {
    Table(Table),
    Kanban(Kanban),
    MindMap(MindMapModel),
    Chart(ChartSpec),
}

impl Widget {
    /// The widget an item holds, or why it cannot be edited.
    ///
    /// `Err` for a kind that is not one of the four, and — see the module header — for a
    /// token this build cannot read. Both are sentences meant for a person.
    pub fn decode(kind: &ItemKind) -> Result<Self, String> {
        fn read<T: serde::de::DeserializeOwned>(token: &str, noun: &str) -> Result<T, String> {
            serde_json::from_str(token).map_err(|_| {
                format!(
                    "this {noun} was saved in a form this build cannot read, so it is left \
                     exactly as it is rather than replaced"
                )
            })
        }
        match kind {
            ItemKind::Table { model } => read(model, "table").map(Self::Table),
            ItemKind::Kanban { board } => read(board, "kanban board").map(Self::Kanban),
            ItemKind::MindMap { model } => read(model, "mind map").map(Self::MindMap),
            ItemKind::Chart { spec } => read(spec, "chart").map(Self::Chart),
            _ => Err("that is not a table, a kanban board, a mind map or a chart".to_owned()),
        }
    }

    /// The item kind that stores this widget.
    ///
    /// `Err` only if serialising fails, which none of these types can do for a value that
    /// came out of `decode` — but the answer is a sentence rather than an empty token, because
    /// writing `""` would replace a table with a placeholder.
    pub fn encode(&self) -> Result<ItemKind, String> {
        let failed =
            |error: serde_json::Error| format!("the {} would not save: {error}", self.noun());
        Ok(match self {
            Self::Table(table) => {
                ItemKind::Table { model: serde_json::to_string(table).map_err(failed)? }
            }
            Self::Kanban(board) => {
                ItemKind::Kanban { board: serde_json::to_string(board).map_err(failed)? }
            }
            Self::MindMap(model) => {
                ItemKind::MindMap { model: serde_json::to_string(model).map_err(failed)? }
            }
            Self::Chart(spec) => {
                ItemKind::Chart { spec: serde_json::to_string(spec).map_err(failed)? }
            }
        })
    }

    /// What to call it in a sentence.
    pub const fn noun(&self) -> &'static str {
        match self {
            Self::Table(_) => "table",
            Self::Kanban(_) => "kanban board",
            Self::MindMap(_) => "mind map",
            Self::Chart(_) => "chart",
        }
    }
}

// ---------------------------------------------------------------------------------------
// Ids across the wasm boundary.
//
// `vellum-flow` and `vellum-mindmap` deliberately expose no constructor for their ids — an id
// is a handle the container hands out and never reuses, which is what makes a stale one safe.
// So an id that went out to the page comes back by being *found*, never by being built: a
// card the panel names that has since been deleted matches nothing, rather than whatever took
// its number.
// ---------------------------------------------------------------------------------------

/// A mind-map node as the page names it: `"index:generation"`.
///
/// A string rather than a number because a `NodeId` is two counters, and the generation is
/// exactly the half that makes a stale handle detectable.
pub fn node_key(id: NodeId) -> String {
    let value = serde_json::to_value(id).unwrap_or(Value::Null);
    format!(
        "{}:{}",
        value.get("index").and_then(Value::as_u64).unwrap_or(0),
        value.get("generation").and_then(Value::as_u64).unwrap_or(0)
    )
}

/// The node a key names, **if it is still in this map**.
pub fn node_of(map: &MindMap, key: &str) -> Option<NodeId> {
    let (index, generation) = key.split_once(':')?;
    let (index, generation): (u32, u32) =
        (index.trim().parse().ok()?, generation.trim().parse().ok()?);
    let id: NodeId =
        serde_json::from_value(json!({ "index": index, "generation": generation })).ok()?;
    map.get(id).is_some().then_some(id)
}

/// The column with this raw id, if the board still has it.
pub fn column_of(board: &Kanban, raw: u64) -> Option<ColumnId> {
    board.columns().iter().map(vellum_flow::kanban::Column::id).find(|id| id.raw() == raw)
}

/// The card with this raw id, if the board still has it.
pub fn card_of(board: &Kanban, raw: u64) -> Option<CardId> {
    board
        .columns()
        .iter()
        .flat_map(vellum_flow::kanban::Column::cards)
        .map(vellum_flow::kanban::Card::id)
        .find(|id| id.raw() == raw)
}

/// A part as the page names it, for the panel's `focus` and for the fixture report.
pub fn part_json(part: EditPart) -> Value {
    match part {
        EditPart::Item => Value::Null,
        EditPart::TableCell(at) => json!({ "cell": [at.row, at.col] }),
        EditPart::KanbanTitle => json!({ "title": true }),
        EditPart::KanbanColumn(column) => json!({ "column": column.raw() }),
        EditPart::KanbanCard(card) => json!({ "card": card.raw() }),
        EditPart::MindMapNode(node) => json!({ "node": node_key(node) }),
    }
}

/// The part a page-side name points at, **if this widget still has it**.
pub fn part_from_json(widget: &Widget, value: &Value) -> Option<EditPart> {
    match widget {
        Widget::Table(table) => {
            let cell = value.get("cell")?.as_array()?;
            let row = usize::try_from(cell.first()?.as_u64()?).ok()?;
            let col = usize::try_from(cell.get(1)?.as_u64()?).ok()?;
            // A position inside a merge is answered with the merge's anchor, which is the
            // coordinate every `vellum-table` call expects back.
            table.anchor_at(CellRef::new(row, col)).map(EditPart::TableCell)
        }
        Widget::Kanban(board) => {
            if value.get("title").is_some() {
                return Some(EditPart::KanbanTitle);
            }
            if let Some(raw) = value.get("column").and_then(Value::as_u64) {
                return column_of(board, raw).map(EditPart::KanbanColumn);
            }
            card_of(board, value.get("card")?.as_u64()?).map(EditPart::KanbanCard)
        }
        Widget::MindMap(model) => {
            node_of(&model.map, value.get("node")?.as_str()?).map(EditPart::MindMapNode)
        }
        Widget::Chart(_) => None,
    }
}

/// Whether `part` still names something in `widget`.
pub fn has_part(widget: &Widget, part: EditPart) -> bool {
    field(widget, part).is_some()
}

// ---------------------------------------------------------------------------------------
// The caret's half: one field's words.
// ---------------------------------------------------------------------------------------

/// What a field says now, or `None` when the widget no longer has it.
///
/// The reverse half of `vellum_app::actions::write_widget_part`: what seeds a session's
/// buffer, and what a session moved onto a new field starts from.
pub fn field(widget: &Widget, part: EditPart) -> Option<String> {
    match (widget, part) {
        (Widget::Table(table), EditPart::TableCell(at)) => {
            Some(table.cell(at)?.content().to_plain())
        }
        (Widget::Kanban(board), EditPart::KanbanTitle) => Some(board.title().to_owned()),
        (Widget::Kanban(board), EditPart::KanbanColumn(column)) => {
            Some(board.column(column)?.title().to_owned())
        }
        (Widget::Kanban(board), EditPart::KanbanCard(card)) => {
            Some(board.card(card)?.label().to_owned())
        }
        (Widget::MindMap(model), EditPart::MindMapNode(node)) => {
            Some(model.map.get(node)?.text.clone())
        }
        _ => None,
    }
}

/// Writes one field. Answers whether the field was there to write.
///
/// `vellum_app::actions::write_widget_part`, except for a table cell, which is spliced
/// rather than flattened — see [`splice_cell_text`].
///
/// `false` for a part whose owner has gone — a card deleted while its caret was open, an
/// undo that replaced the whole model — which is what the never-reused ids are for: a stale
/// handle matches nothing instead of whichever card took its place.
pub fn write_field(widget: &mut Widget, part: EditPart, text: &str) -> bool {
    match (widget, part) {
        (Widget::Table(table), EditPart::TableCell(at)) => {
            let Ok(cell) = table.cell_mut(at) else { return false };
            let next = splice_cell_text(cell.content(), text);
            cell.set_content(next);
            true
        }
        (Widget::Kanban(board), EditPart::KanbanTitle) => {
            board.set_title(text);
            true
        }
        (Widget::Kanban(board), EditPart::KanbanColumn(column)) => {
            board.rename_column(column, text).is_ok()
        }
        (Widget::Kanban(board), EditPart::KanbanCard(card)) => {
            board.set_card_label(card, text).is_ok()
        }
        (Widget::MindMap(model), EditPart::MindMapNode(node)) => match model.map.get_mut(node) {
            Some(target) => {
                text.clone_into(&mut target.text);
                true
            }
            None => false,
        },
        _ => false,
    }
}

/// Carries a table cell's runs across one plain-text edit.
///
/// `vellum_project::edit::splice_styling`, for `vellum-table`'s own span type — the same
/// algorithm, the same reasons, and the same answer to *which style new text takes*: the run
/// holding the character before the insertion point, or the first run at the very start.
/// See that function for why a common-prefix/common-suffix splice is exact here rather than
/// an approximation of a diff: a caret flushes after every single splice it makes.
///
/// Characters rather than bytes throughout, so a splice can never land inside a UTF-8
/// sequence — under `panic = "abort"` that is a dead tab, not a wrong answer.
pub fn splice_cell_text(
    current: &vellum_table::StyledText,
    next: &str,
) -> vellum_table::StyledText {
    use vellum_table::{SpanStyle, StyledText, TextSpan};

    let previous = current.to_plain();
    if previous == next {
        return current.clone();
    }
    // A cell with no runs at all has no style to carry, and an all-plain cell gains nothing
    // from the walk below.
    if current.spans().iter().all(|span| span.style.is_plain()) {
        return StyledText::plain(next);
    }

    let prev: Vec<char> = previous.chars().collect();
    let now: Vec<char> = next.chars().collect();
    let head = prev.iter().zip(&now).take_while(|(a, b)| a == b).count();
    let tail = prev
        .iter()
        .rev()
        .zip(now.iter().rev())
        .take_while(|(a, b)| a == b)
        .count()
        .min(prev.len() - head)
        .min(now.len() - head);

    let style_at = |index: usize| -> SpanStyle {
        let mut seen = 0usize;
        for span in current.spans() {
            let len = span.text.chars().count();
            if index < seen + len {
                return span.style.clone();
            }
            seen += len;
        }
        current.spans().last().map(|span| span.style.clone()).unwrap_or_default()
    };
    let inherited = if head == 0 { style_at(0) } else { style_at(head - 1) };

    let mut chars: Vec<(char, SpanStyle)> = Vec::with_capacity(now.len().max(prev.len()));
    for span in current.spans() {
        for c in span.text.chars() {
            chars.push((c, span.style.clone()));
        }
    }
    chars.drain(head..prev.len() - tail);
    for (offset, c) in now[head..now.len() - tail].iter().enumerate() {
        chars.insert(head + offset, (*c, inherited.clone()));
    }

    let mut spans: Vec<TextSpan> = Vec::new();
    for (c, style) in chars {
        match spans.last_mut() {
            Some(last) if last.style == style => last.text.push(c),
            _ => spans.push(TextSpan::new(c.to_string(), style)),
        }
    }
    StyledText::from_spans(spans)
}

/// Where Tab or ⇧Tab lands, and whether getting there changed the widget.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Step {
    pub part: EditPart,
    /// The widget grew a field to land on — a card, a column, a child node — so the caller
    /// has to write it back before moving the caret.
    pub grew: bool,
}

/// Which field Tab should land on, creating one if the widget's convention says to.
///
/// `vellum_app::actions::next_part`, rule for rule:
///
/// - A **table** moves to the next cell in reading order and stops at the last; a grid's
///   size is a property of the table, not a stream to append to.
/// - A **kanban** card moves down its column, and Tab on the last card *adds* one. A column
///   header steps to the next header, adding a column at the end. The board's title steps
///   into the first column header.
/// - A **mind map** adds a **child**, always — Tab means "one level in" in every mind-map
///   tool there is. The child takes its parent's style, and the parent is unfolded, because
///   adding a node you cannot see is a keystroke that appears to do nothing.
///
/// ⇧Tab only ever moves backwards and never creates: a key that adds something when
/// pressed by mistake leaves litter on the board. On a mind map it goes *out* one level.
pub fn next_part(widget: &mut Widget, part: EditPart, backwards: bool) -> Option<Step> {
    let moved = |part| Some(Step { part, grew: false });
    match (widget, part) {
        (Widget::Table(table), EditPart::TableCell(at)) => {
            let anchors: Vec<CellRef> = table.grid().anchors().map(|(at, _)| at).collect();
            let index = anchors.iter().position(|other| *other == at)?;
            let step = if backwards { index.checked_sub(1)? } else { index + 1 };
            moved(EditPart::TableCell(*anchors.get(step)?))
        }
        (Widget::MindMap(model), EditPart::MindMapNode(node)) => {
            if backwards {
                return moved(EditPart::MindMapNode(model.map.parent(node)?));
            }
            let style = model.map.get(node)?.style;
            if let Some(parent) = model.map.get_mut(node) {
                parent.collapsed = false;
            }
            let child = model.map.add_child(node, Node::new("").with_style(style)).ok()?;
            Some(Step { part: EditPart::MindMapNode(child), grew: true })
        }
        (Widget::Kanban(board), EditPart::KanbanCard(card)) => {
            let (column, index) = board.locate(card)?;
            let cards = board.column(column)?.card_ids();
            if backwards {
                return moved(EditPart::KanbanCard(*cards.get(index.checked_sub(1)?)?));
            }
            if let Some(next) = cards.get(index + 1) {
                return moved(EditPart::KanbanCard(*next));
            }
            let added = board.add_card(column, "").ok()?;
            Some(Step { part: EditPart::KanbanCard(added), grew: true })
        }
        (Widget::Kanban(board), EditPart::KanbanColumn(column)) => {
            let index = board.column_index(column)?;
            let columns: Vec<ColumnId> =
                board.columns().iter().map(vellum_flow::kanban::Column::id).collect();
            if backwards {
                return moved(EditPart::KanbanColumn(*columns.get(index.checked_sub(1)?)?));
            }
            if let Some(next) = columns.get(index + 1) {
                return moved(EditPart::KanbanColumn(*next));
            }
            let added = board.add_column("");
            Some(Step { part: EditPart::KanbanColumn(added), grew: true })
        }
        (Widget::Kanban(board), EditPart::KanbanTitle) if !backwards => {
            moved(EditPart::KanbanColumn(board.columns().first()?.id()))
        }
        _ => None,
    }
}

/// What ⌘⌫ did to the field the caret is in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Removal {
    /// The field is gone; the caret goes to `next`, or the session ends when there is none.
    Removed { next: Option<EditPart> },
    /// Removal has no meaning here, and this is the sentence that says so.
    Refused(&'static str),
}

/// ⌘⌫ while a caret is in a structured widget: removes the field it is in.
///
/// `vellum_app::actions::remove_part`, refusals and sentences included: a **table cell** (a
/// grid's shape is edited, not its cells), a mind map's **root**, a kanban's **title** and
/// its **last column**. The caret moves to the neighbour the removal leaves behind, so a run
/// of deletions is a run rather than a click between each.
///
/// `None` for a part this widget does not have — a stale session, which the caller ends.
pub fn remove_part(widget: &mut Widget, part: EditPart) -> Option<Removal> {
    match (widget, part) {
        (Widget::MindMap(model), EditPart::MindMapNode(node)) => {
            if model.map.root() == node {
                return Some(Removal::Refused("a mind map's central idea cannot be removed"));
            }
            let parent = model.map.parent(node);
            model.map.remove_subtree(node).ok()?;
            Some(Removal::Removed { next: parent.map(EditPart::MindMapNode) })
        }
        (Widget::Kanban(board), EditPart::KanbanCard(card)) => {
            let neighbour = card_neighbour(board, card);
            board.remove_card(card).ok()?;
            Some(Removal::Removed { next: neighbour })
        }
        (Widget::Kanban(board), EditPart::KanbanColumn(column)) => {
            if board.columns().len() <= 1 {
                return Some(Removal::Refused("a kanban board keeps its last column"));
            }
            let index = board.column_index(column)?;
            board.remove_column(column).ok()?;
            let neighbour = board
                .columns()
                .get(index.saturating_sub(1))
                .map(|c| EditPart::KanbanColumn(c.id()));
            Some(Removal::Removed { next: neighbour })
        }
        (Widget::Table(_), EditPart::TableCell(_)) => Some(Removal::Refused(
            "a table's cells are cleared, not removed — its rows and columns are its shape",
        )),
        (Widget::Kanban(_), EditPart::KanbanTitle) => {
            Some(Removal::Refused("a kanban board keeps its title; clear it instead"))
        }
        _ => None,
    }
}

/// Where attention goes when a card is removed: the card above it, else the one below,
/// else its column's header. Native `remove_part`'s order, so a run of ⌘⌫ walks up a
/// column rather than jumping about.
fn card_neighbour(board: &Kanban, card: CardId) -> Option<EditPart> {
    let (column, index) = board.locate(card)?;
    let cards = board.column(column)?.card_ids();
    index
        .checked_sub(1)
        .and_then(|i| cards.get(i).copied())
        .or_else(|| cards.get(index + 1).copied())
        .map(EditPart::KanbanCard)
        .or(Some(EditPart::KanbanColumn(column)))
}

/// What ⌥⏎ did to a mind-map node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fold {
    /// The branch is now folded (`true`) or unfolded (`false`).
    Folded(bool),
    /// A leaf: there is nothing to fold, and saying so beats a key that does nothing.
    Leaf,
}

/// ⌥⏎ while a caret is in a mind-map node. `vellum_app::actions::toggle_branch`.
pub fn toggle_branch(widget: &mut Widget, node: NodeId) -> Option<Fold> {
    let Widget::MindMap(model) = widget else { return None };
    model.map.get(node)?;
    if model.map.children(node).is_empty() {
        return Some(Fold::Leaf);
    }
    let target = model.map.get_mut(node)?;
    target.collapsed = !target.collapsed;
    Some(Fold::Folded(target.collapsed))
}

// ---------------------------------------------------------------------------------------
// The panel's half: structure.
// ---------------------------------------------------------------------------------------

/// One change the properties panel asks for.
///
/// Internally tagged on `op`, so the page writes `{"op":"insert_row","at":2}`. Fields an edit
/// does not name are ignored — the panel adds `"scene"`, its stamp, to every one. Every id is
/// in the page's own naming — see [`part_json`] — and is *found* in the widget rather than
/// built, so a panel acting on a card that a collaborator deleted a moment ago is refused
/// with a sentence rather than applied to a stranger.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum WidgetEdit {
    // --- table ---------------------------------------------------------------------------
    InsertRow {
        at: usize,
    },
    RemoveRow {
        at: usize,
    },
    InsertColumn {
        at: usize,
    },
    RemoveColumn {
        at: usize,
    },
    /// `None` puts the column back to fitting its content.
    ColumnWidth {
        col: usize,
        width: Option<f64>,
    },
    RowHeight {
        row: usize,
        height: Option<f64>,
    },
    HeaderRows {
        count: usize,
    },
    HeaderColumns {
        count: usize,
    },
    /// One property of one cell; `value: null` clears it back to what the row, column and
    /// table say. `key` is `bold`, `italic`, `align`, `fill`, `text_color` or `font_size`.
    CellStyle {
        row: usize,
        col: usize,
        key: String,
        value: Value,
    },
    /// Empties a cell's words, keeping its formatting.
    ClearCell {
        row: usize,
        col: usize,
    },
    /// A cell's words, from the panel's field. Spliced like a keystroke, so the runs survive.
    CellText {
        row: usize,
        col: usize,
        text: String,
    },
    /// Clears every property the cell sets itself, so it shows what its row, column and the
    /// table say again. Its words are kept.
    ResetCellStyle {
        row: usize,
        col: usize,
    },

    // --- kanban --------------------------------------------------------------------------
    BoardTitle {
        text: String,
    },
    AddColumn {
        title: String,
        at: Option<usize>,
    },
    RenameColumn {
        column: u64,
        title: String,
    },
    RemoveKanbanColumn {
        column: u64,
    },
    MoveKanbanColumn {
        column: u64,
        to: usize,
    },
    /// `None` lifts the limit. **`Some(0)` is a limit**, not a way of saying none:
    /// `vellum-flow` keeps a zero limit as "nothing belongs here", a holding column that
    /// should stay empty, and the panel must not quietly turn one into no limit at all.
    WipLimit {
        column: u64,
        limit: Option<usize>,
    },
    AddCard {
        column: u64,
        label: String,
        at: Option<usize>,
    },
    RenameCard {
        card: u64,
        label: String,
    },
    RemoveCard {
        card: u64,
    },
    /// `index` is a position in the destination column **after** the card has been lifted
    /// out of wherever it was — `vellum_flow::Kanban::move_card`'s reading, and the one a
    /// drop preview reports.
    MoveCard {
        card: u64,
        column: u64,
        index: usize,
    },

    // --- mind map ------------------------------------------------------------------------
    AddChild {
        node: String,
        text: String,
    },
    AddSibling {
        node: String,
        text: String,
    },
    RenameNode {
        node: String,
        text: String,
    },
    RemoveNode {
        node: String,
    },
    ToggleFold {
        node: String,
    },
    /// One place up (`-1`) or down (`+1`) among its siblings.
    ShiftNode {
        node: String,
        by: i32,
    },
    /// Under the sibling before it, as its last child.
    Indent {
        node: String,
    },
    /// Out to its grandparent, directly after its old parent.
    Outdent {
        node: String,
    },
    Layout {
        kind: String,
    },
    Connectors {
        shape: String,
    },

    // --- chart ---------------------------------------------------------------------------
    ChartKind {
        kind: String,
    },
    Gridlines {
        on: bool,
    },
    CategoryName {
        index: usize,
        name: String,
    },
    SeriesName {
        index: usize,
        name: String,
    },
    /// `None` is a gap — no bar, a break in the line — which is not the same as zero.
    Value {
        series: usize,
        category: usize,
        value: Option<f64>,
    },
    AddCategory {
        name: String,
    },
    RemoveCategory {
        index: usize,
    },
    AddSeries {
        name: String,
    },
    RemoveSeries {
        index: usize,
    },
    /// A scatter's point `[x, y]`.
    Point {
        series: usize,
        index: usize,
        x: f64,
        y: f64,
    },
    AddPoint {
        series: usize,
    },
    RemovePoint {
        series: usize,
        index: usize,
    },
}

/// What an edit did, beyond changing the widget.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Applied {
    /// Whether the widget is different now. A choice that was already the case is not an
    /// undo step that undoes nothing.
    pub changed: bool,
    /// Where the panel's attention goes next — the row just inserted, the card just added.
    pub focus: Option<EditPart>,
}

/// The range a cell's own font size may be set to, in world px. Wide on purpose — a
/// table on an infinite canvas is read at every zoom — and bounded only so a typo of
/// `1300` for `13` does not push every other row off the item.
const MIN_FONT_SIZE: f64 = 4.0;
const MAX_FONT_SIZE: f64 = 400.0;

/// The sentence for an id the widget no longer has.
const GONE: &str =
    "that part of the widget is no longer there — it may have just been changed elsewhere";

/// Applies one panel edit. `Err` is a sentence for the panel to show; nothing was changed.
///
/// Every refusal is checked **before** anything is written, so an `Err` leaves the widget
/// byte-identical — the same contract `vellum-mindmap` keeps for its own rejections.
pub fn apply(widget: &mut Widget, edit: &WidgetEdit) -> Result<Applied, String> {
    let before = widget.clone();
    let focus = match (&mut *widget, edit) {
        (Widget::Table(table), edit) => apply_table(table, edit)?,
        (Widget::Kanban(board), edit) => apply_kanban(board, edit)?,
        (Widget::MindMap(model), edit) => apply_mindmap(model, edit)?,
        (Widget::Chart(spec), edit) => apply_chart(spec, edit)?,
    };
    Ok(Applied { changed: *widget != before, focus })
}

fn wrong_widget(noun: &str) -> String {
    format!("that change does not apply to a {noun}")
}

/// A finite, positive number, or the sentence that says it is not one.
///
/// ⚠ **Every number from the page is checked here**, because a `NaN` that reaches a layout
/// is not a wrong size — it poisons every rectangle downstream of it.
fn positive(value: f64, what: &str) -> Result<f64, String> {
    if value.is_finite() && value > 0.0 {
        Ok(value)
    } else {
        Err(format!("{what} has to be a number above zero"))
    }
}

fn apply_table(table: &mut Table, edit: &WidgetEdit) -> Result<Option<EditPart>, String> {
    let rows = table.row_count();
    let cols = table.column_count();
    match edit {
        WidgetEdit::InsertRow { at } => {
            let at = (*at).min(rows);
            table.insert_row(at).map_err(|e| e.to_string())?;
            Ok(Some(EditPart::TableCell(CellRef::new(at, 0))))
        }
        WidgetEdit::RemoveRow { at } => {
            if rows <= 1 {
                return Err("a table keeps at least one row".to_owned());
            }
            if *at >= rows {
                return Err(GONE.to_owned());
            }
            table.remove_row(*at).map_err(|e| e.to_string())?;
            let row = (*at).min(table.row_count().saturating_sub(1));
            Ok(table.anchor_at(CellRef::new(row, 0)).map(EditPart::TableCell))
        }
        WidgetEdit::InsertColumn { at } => {
            let at = (*at).min(cols);
            table.insert_column(at).map_err(|e| e.to_string())?;
            Ok(Some(EditPart::TableCell(CellRef::new(0, at))))
        }
        WidgetEdit::RemoveColumn { at } => {
            if cols <= 1 {
                return Err("a table keeps at least one column".to_owned());
            }
            if *at >= cols {
                return Err(GONE.to_owned());
            }
            table.remove_column(*at).map_err(|e| e.to_string())?;
            let col = (*at).min(table.column_count().saturating_sub(1));
            Ok(table.anchor_at(CellRef::new(0, col)).map(EditPart::TableCell))
        }
        WidgetEdit::ColumnWidth { col, width } => {
            if *col >= cols {
                return Err(GONE.to_owned());
            }
            match width {
                Some(width) => {
                    let width = positive(*width, "a column's width")?;
                    table.resize_column_to(*col, width).map_err(|e| e.to_string())?;
                }
                None => table
                    .set_column_sizing(*col, Sizing::auto_column())
                    .map_err(|e| e.to_string())?,
            }
            Ok(None)
        }
        WidgetEdit::RowHeight { row, height } => {
            if *row >= rows {
                return Err(GONE.to_owned());
            }
            match height {
                Some(height) => {
                    let height = positive(*height, "a row's height")?;
                    table.resize_row_to(*row, height).map_err(|e| e.to_string())?;
                }
                None => {
                    table.set_row_sizing(*row, Sizing::auto_row()).map_err(|e| e.to_string())?
                }
            }
            Ok(None)
        }
        WidgetEdit::HeaderRows { count } => {
            table.set_header_rows(*count);
            Ok(None)
        }
        WidgetEdit::HeaderColumns { count } => {
            table.set_header_columns(*count);
            Ok(None)
        }
        WidgetEdit::CellStyle { row, col, key, value } => {
            let at = table.anchor_at(CellRef::new(*row, *col)).ok_or_else(|| GONE.to_owned())?;
            // Parsed in full before the cell is borrowed, so a bad value leaves it untouched.
            let patch = CellPatch::parse(key, value)?;
            let cell = table.cell_mut(at).map_err(|e| e.to_string())?;
            patch.apply(cell.style_mut());
            Ok(Some(EditPart::TableCell(at)))
        }
        WidgetEdit::CellText { row, col, text } => {
            let at = table.anchor_at(CellRef::new(*row, *col)).ok_or_else(|| GONE.to_owned())?;
            let cell = table.cell_mut(at).map_err(|e| e.to_string())?;
            let next = splice_cell_text(cell.content(), text);
            cell.set_content(next);
            Ok(Some(EditPart::TableCell(at)))
        }
        WidgetEdit::ResetCellStyle { row, col } => {
            let at = table.anchor_at(CellRef::new(*row, *col)).ok_or_else(|| GONE.to_owned())?;
            table.cell_mut(at).map_err(|e| e.to_string())?.clear_style();
            Ok(Some(EditPart::TableCell(at)))
        }
        WidgetEdit::ClearCell { row, col } => {
            let at = table.anchor_at(CellRef::new(*row, *col)).ok_or_else(|| GONE.to_owned())?;
            table
                .cell_mut(at)
                .map_err(|e| e.to_string())?
                .set_content(vellum_table::StyledText::default());
            Ok(Some(EditPart::TableCell(at)))
        }
        _ => Err(wrong_widget("table")),
    }
}

/// One cell property, parsed and checked before anything is written.
enum CellPatch {
    Bold(Option<bool>),
    Italic(Option<bool>),
    Align(Option<TextAlign>),
    Fill(Option<Rgba>),
    TextColor(Option<Rgb>),
    FontSize(Option<f64>),
}

impl CellPatch {
    fn parse(key: &str, value: &Value) -> Result<Self, String> {
        let clear = value.is_null();
        Ok(match key {
            "bold" | "italic" => {
                let flag = if clear {
                    None
                } else {
                    Some(value.as_bool().ok_or_else(|| format!("{key} is on or off"))?)
                };
                if key == "bold" { Self::Bold(flag) } else { Self::Italic(flag) }
            }
            "align" => Self::Align(if clear {
                None
            } else {
                Some(match value.as_str() {
                    Some("left") => TextAlign::Left,
                    Some("center") => TextAlign::Center,
                    Some("right") => TextAlign::Right,
                    _ => return Err("alignment is left, center or right".to_owned()),
                })
            }),
            "fill" => Self::Fill(if clear { None } else { Some(colour(value)?) }),
            "text_color" => Self::TextColor(if clear {
                None
            } else {
                let c = colour(value)?;
                Some(Rgb { r: c.r, g: c.g, b: c.b })
            }),
            "font_size" => Self::FontSize(if clear {
                None
            } else {
                let size = value.as_f64().ok_or_else(|| "a font size is a number".to_owned())?;
                if !size.is_finite() || !(MIN_FONT_SIZE..=MAX_FONT_SIZE).contains(&size) {
                    return Err(format!(
                        "a font size is between {MIN_FONT_SIZE} and {MAX_FONT_SIZE}"
                    ));
                }
                Some(size)
            }),
            other => return Err(format!("a cell has no property called {other}")),
        })
    }

    fn apply(self, style: &mut vellum_table::CellStyle) {
        match self {
            Self::Bold(v) => style.bold = v,
            Self::Italic(v) => style.italic = v,
            Self::Align(v) => style.align = v,
            Self::Fill(v) => style.fill = v,
            Self::TextColor(v) => style.text_color = v,
            Self::FontSize(v) => style.font_size = v,
        }
    }
}

/// `{"hex":"#rrggbb","alpha":0-255}` — the colour shape `style.rs`'s wire already uses, so
/// the panel speaks one colour dialect — or a bare `"#rrggbb"`.
fn colour(value: &Value) -> Result<Rgba, String> {
    let (hex, alpha) = match value {
        Value::String(hex) => (hex.as_str(), 255u8),
        Value::Object(fields) => (
            fields.get("hex").and_then(Value::as_str).unwrap_or(""),
            fields
                .get("alpha")
                .and_then(Value::as_u64)
                .map_or(255, |a| u8::try_from(a.min(255)).unwrap_or(255)),
        ),
        _ => ("", 255),
    };
    let digits = hex.trim().trim_start_matches('#');
    let byte =
        |at: usize| digits.get(at..at + 2).and_then(|pair| u8::from_str_radix(pair, 16).ok());
    match (digits.len(), byte(0), byte(2), byte(4)) {
        (6, Some(r), Some(g), Some(b)) => Ok(Rgba { r, g, b, a: alpha }),
        _ => Err("a colour is written #rrggbb".to_owned()),
    }
}

fn hex(r: u8, g: u8, b: u8) -> String {
    format!("#{r:02x}{g:02x}{b:02x}")
}

fn apply_kanban(board: &mut Kanban, edit: &WidgetEdit) -> Result<Option<EditPart>, String> {
    let column = |raw: u64| column_of(board, raw).ok_or_else(|| GONE.to_owned());
    let card = |raw: u64| card_of(board, raw).ok_or_else(|| GONE.to_owned());
    match edit {
        WidgetEdit::BoardTitle { text } => {
            board.set_title(text.as_str());
            Ok(Some(EditPart::KanbanTitle))
        }
        WidgetEdit::AddColumn { title, at } => {
            let at = at.unwrap_or(usize::MAX).min(board.columns().len());
            let id = board.insert_column(at, title.as_str());
            Ok(Some(EditPart::KanbanColumn(id)))
        }
        WidgetEdit::RenameColumn { column: raw, title } => {
            let id = column(*raw)?;
            board.rename_column(id, title.as_str()).map_err(|e| e.to_string())?;
            Ok(Some(EditPart::KanbanColumn(id)))
        }
        WidgetEdit::RemoveKanbanColumn { column: raw } => {
            let id = column(*raw)?;
            if board.columns().len() <= 1 {
                return Err("a kanban board keeps its last column".to_owned());
            }
            let index = board.column_index(id).unwrap_or(0);
            board.remove_column(id).map_err(|e| e.to_string())?;
            Ok(board.columns().get(index.saturating_sub(1)).map(|c| EditPart::KanbanColumn(c.id())))
        }
        WidgetEdit::MoveKanbanColumn { column: raw, to } => {
            let id = column(*raw)?;
            let to = (*to).min(board.columns().len().saturating_sub(1));
            board.move_column(id, to).map_err(|e| e.to_string())?;
            Ok(Some(EditPart::KanbanColumn(id)))
        }
        WidgetEdit::WipLimit { column: raw, limit } => {
            let id = column(*raw)?;
            board.set_wip_limit(id, *limit).map_err(|e| e.to_string())?;
            Ok(Some(EditPart::KanbanColumn(id)))
        }
        WidgetEdit::AddCard { column: raw, label, at } => {
            let id = column(*raw)?;
            let slot = at.map_or(Slot::Bottom, Slot::Index);
            let added = board.insert_card(id, label.as_str(), slot).map_err(|e| e.to_string())?;
            Ok(Some(EditPart::KanbanCard(added)))
        }
        WidgetEdit::RenameCard { card: raw, label } => {
            let id = card(*raw)?;
            board.set_card_label(id, label.as_str()).map_err(|e| e.to_string())?;
            Ok(Some(EditPart::KanbanCard(id)))
        }
        WidgetEdit::RemoveCard { card: raw } => {
            let id = card(*raw)?;
            // The same neighbour ⌘⌫ moves to, so the panel's attention follows the gap.
            let next = card_neighbour(board, id);
            board.remove_card(id).map_err(|e| e.to_string())?;
            Ok(next)
        }
        WidgetEdit::MoveCard { card: raw, column: to, index } => {
            let id = card(*raw)?;
            let to = column(*to)?;
            let (from, _) = board.locate(id).ok_or_else(|| GONE.to_owned())?;
            // Clamped to the list the card lands in — one shorter when it stays in its own
            // column, because `move_card` counts with the card already lifted out.
            let room = board
                .column(to)
                .map_or(0, |c| c.cards().len())
                .saturating_sub(usize::from(from == to));
            let index = (*index).min(room);
            // Already there: not a write, so not an undo step that undoes nothing — the
            // check `finish_card_drag` makes before it writes. Without the clamp above, a
            // drop past the end of the card's own column would miss this and re-rank it
            // where it already is.
            if board.locate(id) == Some((to, index)) {
                return Ok(Some(EditPart::KanbanCard(id)));
            }
            board.move_card(id, to, Slot::Index(index)).map_err(|e| e.to_string())?;
            Ok(Some(EditPart::KanbanCard(id)))
        }
        _ => Err(wrong_widget("kanban board")),
    }
}

fn apply_mindmap(model: &mut MindMapModel, edit: &WidgetEdit) -> Result<Option<EditPart>, String> {
    let node = |key: &str| node_of(&model.map, key).ok_or_else(|| GONE.to_owned());
    let root = model.map.root();
    match edit {
        WidgetEdit::AddChild { node: key, text } => {
            let parent = node(key)?;
            // Native's Tab rule: the child wears its parent's style, and the parent unfolds so
            // the new node is not born hidden.
            let style = model.map.get(parent).map(|n| n.style).unwrap_or_default();
            if let Some(target) = model.map.get_mut(parent) {
                target.collapsed = false;
            }
            let child = model
                .map
                .add_child(parent, Node::new(text.as_str()).with_style(style))
                .map_err(|e| e.to_string())?;
            Ok(Some(EditPart::MindMapNode(child)))
        }
        WidgetEdit::AddSibling { node: key, text } => {
            let at = node(key)?;
            let parent = model.map.parent(at).ok_or_else(|| {
                "the central idea has no siblings; add a child instead".to_owned()
            })?;
            let index =
                model.map.children(parent).iter().position(|c| *c == at).map_or(0, |i| i + 1);
            let style = model.map.get(at).map(|n| n.style).unwrap_or_default();
            let sibling = model
                .map
                .insert_child(parent, index, Node::new(text.as_str()).with_style(style))
                .map_err(|e| e.to_string())?;
            Ok(Some(EditPart::MindMapNode(sibling)))
        }
        WidgetEdit::RenameNode { node: key, text } => {
            let at = node(key)?;
            if let Some(target) = model.map.get_mut(at) {
                text.clone_into(&mut target.text);
            }
            Ok(Some(EditPart::MindMapNode(at)))
        }
        WidgetEdit::RemoveNode { node: key } => {
            let at = node(key)?;
            if at == root {
                return Err("a mind map's central idea cannot be removed".to_owned());
            }
            let parent = model.map.parent(at);
            model.map.remove_subtree(at).map_err(|e| e.to_string())?;
            Ok(parent.map(EditPart::MindMapNode))
        }
        WidgetEdit::ToggleFold { node: key } => {
            let at = node(key)?;
            if model.map.children(at).is_empty() {
                return Err("this node has no branch to fold".to_owned());
            }
            model.map.toggle_collapsed(at).map_err(|e| e.to_string())?;
            Ok(Some(EditPart::MindMapNode(at)))
        }
        WidgetEdit::ShiftNode { node: key, by } => {
            let at = node(key)?;
            let parent = model
                .map
                .parent(at)
                .ok_or_else(|| "the central idea has no siblings to move past".to_owned())?;
            let siblings = model.map.children(parent);
            let index = siblings.iter().position(|c| *c == at).ok_or_else(|| GONE.to_owned())?;
            let target = i64::try_from(index).unwrap_or(0) + i64::from(*by);
            let last = i64::try_from(siblings.len()).unwrap_or(1) - 1;
            if target < 0 || target > last {
                return Err(
                    if *by < 0 { "it is already first" } else { "it is already last" }.to_owned()
                );
            }
            let target = usize::try_from(target).unwrap_or(0);
            // `reparent`'s index counts the list *after* the node is lifted out, which for a
            // move inside one parent is exactly the position it should end up at.
            model.map.reparent(at, parent, Some(target)).map_err(|e| e.to_string())?;
            Ok(Some(EditPart::MindMapNode(at)))
        }
        WidgetEdit::Indent { node: key } => {
            let at = node(key)?;
            let parent =
                model.map.parent(at).ok_or_else(|| "the central idea cannot move".to_owned())?;
            let siblings = model.map.children(parent);
            let index = siblings.iter().position(|c| *c == at).ok_or_else(|| GONE.to_owned())?;
            let previous = index
                .checked_sub(1)
                .and_then(|i| siblings.get(i).copied())
                .ok_or_else(|| "there is no node above it to go under".to_owned())?;
            if let Some(target) = model.map.get_mut(previous) {
                target.collapsed = false;
            }
            model.map.reparent(at, previous, None).map_err(|e| e.to_string())?;
            Ok(Some(EditPart::MindMapNode(at)))
        }
        WidgetEdit::Outdent { node: key } => {
            let at = node(key)?;
            let parent =
                model.map.parent(at).ok_or_else(|| "the central idea cannot move".to_owned())?;
            let grandparent = model
                .map
                .parent(parent)
                .ok_or_else(|| "it is already one level from the centre".to_owned())?;
            let index = model
                .map
                .children(grandparent)
                .iter()
                .position(|c| *c == parent)
                .map_or(0, |i| i + 1);
            model.map.reparent(at, grandparent, Some(index)).map_err(|e| e.to_string())?;
            Ok(Some(EditPart::MindMapNode(at)))
        }
        WidgetEdit::Layout { kind } => {
            model.kind = layout_from_tag(kind, model.kind)
                .ok_or_else(|| format!("there is no mind-map layout called {kind}"))?;
            Ok(None)
        }
        WidgetEdit::Connectors { shape } => {
            model.connectors = match shape.as_str() {
                "curve" => ConnectorShape::Curve,
                "elbow" => ConnectorShape::Elbow,
                "straight" => ConnectorShape::Straight,
                other => return Err(format!("there is no branch shape called {other}")),
            };
            Ok(None)
        }
        _ => Err(wrong_widget("mind map")),
    }
}

/// The page's name for a layout. Seven forms, which is every shape `vellum-mindmap` draws.
pub fn layout_tag(kind: LayoutKind) -> &'static str {
    match kind {
        LayoutKind::Tree { direction: Direction::Right } => "tree-right",
        LayoutKind::Tree { direction: Direction::Left } => "tree-left",
        LayoutKind::Tree { direction: Direction::Down } => "tree-down",
        LayoutKind::Tree { direction: Direction::Up } => "tree-up",
        LayoutKind::Balanced { axis: Axis::Horizontal } => "balanced-horizontal",
        LayoutKind::Balanced { axis: Axis::Vertical } => "balanced-vertical",
        LayoutKind::Radial { .. } => "radial",
    }
}

/// The layout a page name means. A radial map that is already radial keeps its own angles —
/// choosing "Radial" again must not reset a fan somebody tuned.
fn layout_from_tag(tag: &str, current: LayoutKind) -> Option<LayoutKind> {
    Some(match tag {
        "tree-right" => LayoutKind::Tree { direction: Direction::Right },
        "tree-left" => LayoutKind::Tree { direction: Direction::Left },
        "tree-down" => LayoutKind::Tree { direction: Direction::Down },
        "tree-up" => LayoutKind::Tree { direction: Direction::Up },
        "balanced-horizontal" => LayoutKind::Balanced { axis: Axis::Horizontal },
        "balanced-vertical" => LayoutKind::Balanced { axis: Axis::Vertical },
        "radial" => match current {
            LayoutKind::Radial { .. } => current,
            _ => LayoutKind::Radial { start_angle: 0.0, sweep: std::f64::consts::TAU },
        },
        _ => return None,
    })
}

fn connector_tag(shape: ConnectorShape) -> &'static str {
    match shape {
        ConnectorShape::Curve => "curve",
        ConnectorShape::Elbow => "elbow",
        ConnectorShape::Straight => "straight",
    }
}

/// The page's name for a chart form.
pub fn chart_tag(kind: ChartKind) -> &'static str {
    match kind {
        ChartKind::Bar { orientation: Orientation::Vertical, grouping: Grouping::Grouped } => "bar",
        ChartKind::Bar { orientation: Orientation::Vertical, grouping: Grouping::Stacked } => {
            "stacked-bar"
        }
        ChartKind::Bar { orientation: Orientation::Horizontal, grouping: Grouping::Grouped } => {
            "horizontal-bar"
        }
        ChartKind::Bar { orientation: Orientation::Horizontal, grouping: Grouping::Stacked } => {
            "stacked-horizontal-bar"
        }
        ChartKind::Line { markers: true } => "line",
        ChartKind::Line { markers: false } => "line-plain",
        ChartKind::Area { stacked: false } => "area",
        ChartKind::Area { stacked: true } => "stacked-area",
        ChartKind::Pie { donut_ratio } if donut_ratio > 0.0 => "donut",
        ChartKind::Pie { .. } => "pie",
        ChartKind::Scatter => "scatter",
    }
}

/// A donut's hole, as a fraction of the radius — `ChartKind`'s own "~0.6 for a donut".
const DONUT_RATIO: f32 = 0.6;

fn chart_from_tag(tag: &str) -> Option<ChartKind> {
    Some(match tag {
        "bar" => ChartKind::bar(),
        "stacked-bar" => ChartKind::stacked_bar(),
        "horizontal-bar" => ChartKind::horizontal_bar(),
        "stacked-horizontal-bar" => {
            ChartKind::Bar { orientation: Orientation::Horizontal, grouping: Grouping::Stacked }
        }
        "line" => ChartKind::Line { markers: true },
        "line-plain" => ChartKind::Line { markers: false },
        "area" => ChartKind::Area { stacked: false },
        "stacked-area" => ChartKind::Area { stacked: true },
        "pie" => ChartKind::Pie { donut_ratio: 0.0 },
        "donut" => ChartKind::Pie { donut_ratio: DONUT_RATIO },
        "scatter" => ChartKind::Scatter,
        _ => return None,
    })
}

/// A dataset's columns, owned, so one can be changed and the set rebuilt.
///
/// `Dataset` is immutable by design — its constructor is where categories and series are
/// reconciled — so an edit takes it apart and builds it again, carrying each series' pinned
/// palette slot across. See [`pin_after_removal`] and [`slot_for_new`] for why the slots
/// are the part that needs care.
struct Columns {
    categories: Vec<String>,
    /// Name, one value per category (`None` is a gap), pinned palette slot.
    series: Vec<(String, Vec<Option<f64>>, Option<usize>)>,
}

impl Columns {
    fn of(data: &Dataset) -> Self {
        let width = data.categories().len();
        Self {
            categories: data.categories().to_vec(),
            series: data
                .series()
                .iter()
                .map(|s| {
                    let mut values = s.values().to_vec();
                    values.resize(width.max(values.len()), None);
                    (s.name.clone(), values, s.slot())
                })
                .collect(),
        }
    }

    fn build(self) -> Dataset {
        let series = self.series.into_iter().map(|(name, values, slot)| {
            let series = Series::with_gaps(name, values);
            match slot {
                Some(slot) => series.with_slot(slot),
                None => series,
            }
        });
        Dataset::new(self.categories, series)
    }
}

/// The fewest categories and series a chart keeps, so it never becomes an empty frame with
/// no row left to type into.
const MIN_CATEGORIES: usize = 1;
const MIN_SERIES: usize = 1;

/// The palette slots every remaining series must be pinned to once series `removed` goes.
///
/// ⚠ **A series' colour is its position unless pinned** (`Dataset::colour_slot`), so
/// removing the first of three unpinned series would hand its colour to the second and the
/// second's to the third — every line on the chart changing colour because one went away.
/// Pinning each survivor to the slot it was drawing in *before* the removal is what keeps
/// "the blue one" blue. Only a removal shifts positions, so only a removal pins.
fn pin_after_removal(slots: &[usize], removed: usize) -> Vec<usize> {
    slots.iter().enumerate().filter(|(index, _)| *index != removed).map(|(_, slot)| *slot).collect()
}

/// The pin, if any, a series appended at `index` needs so it does not share a colour.
///
/// Unpinned — its position — when that slot is free, which keeps a chart that never had a
/// removal free of pins entirely. Otherwise the lowest slot nobody is drawing in.
fn slot_for_new(slots: &[usize], index: usize) -> Option<usize> {
    if !slots.contains(&index) {
        return None;
    }
    (0..).find(|slot| !slots.contains(slot))
}

fn apply_chart(spec: &mut ChartSpec, edit: &WidgetEdit) -> Result<Option<EditPart>, String> {
    match edit {
        WidgetEdit::ChartKind { kind } => {
            let next =
                chart_from_tag(kind).ok_or_else(|| format!("there is no chart called {kind}"))?;
            let points = matches!(spec.data, ChartData::Points(_));
            // ⚠ Refused rather than converted. A scatter plots x/y pairs and every other form
            // plots values against named categories; converting either way invents numbers or
            // throws the names away, and a chart type picker must not be a way to lose data.
            if points != matches!(next, ChartKind::Scatter) {
                return Err(if points {
                    "this chart's data is x/y points, which only a scatter can show".to_owned()
                } else {
                    "a scatter needs x/y points, and this chart's data is named categories"
                        .to_owned()
                });
            }
            spec.kind = next;
        }
        WidgetEdit::Gridlines { on } => spec.style.gridlines = *on,
        edit => match &mut spec.data {
            ChartData::Categorical(data) => edit_categories(data, edit)?,
            ChartData::Points(set) => edit_points(set, edit)?,
        },
    }
    Ok(None)
}

/// One change to a bar, line, area or pie chart's table of numbers.
fn edit_categories(data: &mut Dataset, edit: &WidgetEdit) -> Result<(), String> {
    let slots = data.colour_slots();
    let mut columns = Columns::of(data);
    match edit {
        WidgetEdit::CategoryName { index, name } => {
            columns.categories.get_mut(*index).ok_or_else(|| GONE.to_owned())?.clone_from(name);
        }
        WidgetEdit::SeriesName { index, name } => {
            columns.series.get_mut(*index).ok_or_else(|| GONE.to_owned())?.0.clone_from(name);
        }
        WidgetEdit::Value { series, category, value } => {
            if *category >= columns.categories.len() {
                return Err(GONE.to_owned());
            }
            if value.is_some_and(|v| !v.is_finite()) {
                return Err("a value has to be a number, or empty for a gap".to_owned());
            }
            let row = &mut columns.series.get_mut(*series).ok_or_else(|| GONE.to_owned())?.1;
            if row.len() <= *category {
                row.resize(*category + 1, None);
            }
            row[*category] = *value;
        }
        WidgetEdit::AddCategory { name } => {
            columns.categories.push(name.clone());
            let width = columns.categories.len();
            for (_, values, _) in &mut columns.series {
                values.resize(width, None);
            }
        }
        WidgetEdit::RemoveCategory { index } => {
            if *index >= columns.categories.len() {
                return Err(GONE.to_owned());
            }
            if columns.categories.len() <= MIN_CATEGORIES {
                return Err("a chart keeps at least one category".to_owned());
            }
            columns.categories.remove(*index);
            for (_, values, _) in &mut columns.series {
                if *index < values.len() {
                    values.remove(*index);
                }
            }
        }
        WidgetEdit::AddSeries { name } => {
            let width = columns.categories.len();
            let index = columns.series.len();
            columns.series.push((name.clone(), vec![None; width], slot_for_new(&slots, index)));
        }
        WidgetEdit::RemoveSeries { index } => {
            if *index >= columns.series.len() {
                return Err(GONE.to_owned());
            }
            if columns.series.len() <= MIN_SERIES {
                return Err("a chart keeps at least one series".to_owned());
            }
            columns.series.remove(*index);
            for (series, slot) in columns.series.iter_mut().zip(pin_after_removal(&slots, *index)) {
                series.2 = Some(slot);
            }
        }
        WidgetEdit::Point { .. } | WidgetEdit::AddPoint { .. } | WidgetEdit::RemovePoint { .. } => {
            return Err("only a scatter has x/y points".to_owned());
        }
        _ => return Err(wrong_widget("chart")),
    }
    *data = columns.build();
    Ok(())
}

/// One change to a scatter's points.
fn edit_points(set: &mut PointSet, edit: &WidgetEdit) -> Result<(), String> {
    let slots = set.colour_slots();
    let mut all: Vec<PointSeries> = set.series().to_vec();
    match edit {
        WidgetEdit::SeriesName { index, name } => {
            all.get_mut(*index).ok_or_else(|| GONE.to_owned())?.name.clone_from(name);
        }
        WidgetEdit::AddSeries { name } => {
            // One point at the origin rather than none: a series with no points draws
            // nothing, and a panel row with nothing under it reads as broken.
            let fresh = PointSeries::new(name.as_str(), [[0.0, 0.0]]);
            all.push(match slot_for_new(&slots, all.len()) {
                Some(slot) => fresh.with_slot(slot),
                None => fresh,
            });
        }
        WidgetEdit::RemoveSeries { index } => {
            if *index >= all.len() {
                return Err(GONE.to_owned());
            }
            if all.len() <= MIN_SERIES {
                return Err("a chart keeps at least one series".to_owned());
            }
            all.remove(*index);
            all = all
                .into_iter()
                .zip(pin_after_removal(&slots, *index))
                .map(|(series, slot)| series.with_slot(slot))
                .collect();
        }
        WidgetEdit::Point { series, index, x, y } => {
            if !x.is_finite() || !y.is_finite() {
                return Err("a point is two numbers".to_owned());
            }
            let target = all.get(*series).ok_or_else(|| GONE.to_owned())?;
            let mut points = target.points().to_vec();
            *points.get_mut(*index).ok_or_else(|| GONE.to_owned())? = [*x, *y];
            all[*series] = rebuilt_points(target, points);
        }
        WidgetEdit::AddPoint { series } => {
            let target = all.get(*series).ok_or_else(|| GONE.to_owned())?;
            let mut points = target.points().to_vec();
            // One step past the last point, so the new one is visible rather than stacked on
            // whatever is already at the origin.
            let next = points.last().map_or([0.0, 0.0], |[x, y]| [x + 1.0, *y]);
            points.push(next);
            all[*series] = rebuilt_points(target, points);
        }
        WidgetEdit::RemovePoint { series, index } => {
            let target = all.get(*series).ok_or_else(|| GONE.to_owned())?;
            let mut points = target.points().to_vec();
            if *index >= points.len() {
                return Err(GONE.to_owned());
            }
            points.remove(*index);
            all[*series] = rebuilt_points(target, points);
        }
        WidgetEdit::CategoryName { .. }
        | WidgetEdit::Value { .. }
        | WidgetEdit::AddCategory { .. }
        | WidgetEdit::RemoveCategory { .. } => {
            return Err("a scatter's data is x/y points, not named categories".to_owned());
        }
        _ => return Err(wrong_widget("chart")),
    }
    *set = PointSet::new(all);
    Ok(())
}

/// A point series with new points and everything else — name, pinned slot — kept.
fn rebuilt_points(old: &PointSeries, points: Vec<[f64; 2]>) -> PointSeries {
    let fresh = PointSeries::new(old.name.clone(), points);
    match old.slot() {
        Some(slot) => fresh.with_slot(slot),
        None => fresh,
    }
}

// ---------------------------------------------------------------------------------------
// What the panel draws from.
// ---------------------------------------------------------------------------------------

/// The widget, as the properties panel reads it.
///
/// `focus` is the part the panel's per-cell, per-card and per-node controls act on — the
/// field the caret was last in, or one the panel picked — and is answered back with its
/// current words so the panel never shows a stale label.
pub fn describe(widget: &Widget, focus: Option<EditPart>) -> Value {
    let focus = focus.filter(|part| has_part(widget, *part));
    match widget {
        Widget::Table(table) => describe_table(table, focus),
        Widget::Kanban(board) => describe_kanban(board, focus),
        Widget::MindMap(model) => describe_mindmap(model, focus),
        Widget::Chart(spec) => describe_chart(spec),
    }
}

fn describe_table(table: &Table, focus: Option<EditPart>) -> Value {
    let cell = match focus {
        Some(EditPart::TableCell(at)) => Some(at),
        _ => None,
    };
    let sizing = |s: &Sizing| match s {
        Sizing::Fixed(size) => json!({ "fixed": size }),
        _ => json!({ "fixed": null }),
    };
    let detail = cell.and_then(|at| {
        let own = table.cell(at)?.style();
        let resolved = table.resolved_style(at);
        let align = |a: TextAlign| match a {
            TextAlign::Left => "left",
            TextAlign::Center => "center",
            TextAlign::Right => "right",
        };
        let rgba = |c: Rgba| json!({ "hex": hex(c.r, c.g, c.b), "alpha": c.a });
        let rgb = |c: Rgb| json!({ "hex": hex(c.r, c.g, c.b), "alpha": 255 });
        Some(json!({
            "row": at.row,
            "col": at.col,
            "text": table.cell(at)?.content().to_plain(),
            // The cell's own setting, `null` where it inherits — and beside it what the cell
            // actually resolves to, so a toggle can show *on* for a header row's bold without
            // claiming the cell set it.
            "own": {
                "bold": own.bold,
                "italic": own.italic,
                "align": own.align.map(align),
                "fill": own.fill.map(rgba),
                "text_color": own.text_color.map(rgb),
                "font_size": own.font_size,
            },
            "resolved": {
                "bold": resolved.text.bold,
                "italic": resolved.text.italic,
                "align": align(resolved.text.align),
                "fill": resolved.fill.map(rgba),
                "text_color": resolved.text.color.map(rgb),
                "font_size": resolved.text.font_size,
            },
            "column": table.columns().get(at.col).map(|c| sizing(&c.sizing)),
            "row_size": table.rows().get(at.row).map(|r| sizing(&r.sizing)),
        }))
    });
    json!({
        "kind": "table",
        "rows": table.row_count(),
        "cols": table.column_count(),
        "header_rows": table.header_rows(),
        "header_cols": table.header_columns(),
        "focus": focus.map_or(Value::Null, part_json),
        "cell": detail,
    })
}

fn describe_kanban(board: &Kanban, focus: Option<EditPart>) -> Value {
    let columns: Vec<Value> = board
        .columns()
        .iter()
        .map(|column| {
            json!({
                "id": column.id().raw(),
                "title": column.title(),
                "limit": column.wip_limit(),
                "count": column.cards().len(),
                "cards": column
                    .cards()
                    .iter()
                    .map(|card| json!({ "id": card.id().raw(), "label": card.label() }))
                    .collect::<Vec<_>>(),
            })
        })
        .collect();
    json!({
        "kind": "kanban",
        "title": board.title(),
        "columns": columns,
        "focus": focus.map_or(Value::Null, part_json),
    })
}

fn describe_mindmap(model: &MindMapModel, focus: Option<EditPart>) -> Value {
    let map = &model.map;
    let root = map.root();
    // Every node, root first, in reading order, with its depth — the panel's node picker is
    // an indented list. **Folded branches included**: a folded node is hidden, not deleted,
    // and the picker is how somebody finds one to unfold.
    let mut nodes = Vec::new();
    let mut stack = vec![(root, 0usize)];
    let mut seen = std::collections::HashSet::new();
    while let Some((id, depth)) = stack.pop() {
        // A visited set, because a token is a file and a file can describe a cycle.
        if !seen.insert(id) {
            continue;
        }
        let Some(node) = map.get(id) else { continue };
        nodes.push(json!({
            "id": node_key(id),
            "text": node.text,
            "depth": depth,
            "children": map.children(id).len(),
            "collapsed": node.collapsed,
        }));
        stack.extend(map.children(id).iter().rev().map(|child| (*child, depth + 1)));
    }
    let node = match focus {
        Some(EditPart::MindMapNode(node)) => node,
        _ => root,
    };
    let parent = map.parent(node);
    let position = parent.and_then(|p| map.children(p).iter().position(|c| *c == node));
    let siblings = parent.map_or(0, |p| map.children(p).len());
    json!({
        "kind": "mindmap",
        "layout": layout_tag(model.kind),
        "connectors": connector_tag(model.connectors),
        "nodes": nodes,
        "focus": node_key(node),
        "node": {
            "id": node_key(node),
            "text": map.get(node).map(|n| n.text.clone()).unwrap_or_default(),
            "root": node == root,
            "children": map.children(node).len(),
            "collapsed": map.get(node).is_some_and(|n| n.collapsed),
            "can_up": position.is_some_and(|i| i > 0),
            "can_down": position.is_some_and(|i| i + 1 < siblings),
            "can_indent": position.is_some_and(|i| i > 0),
            "can_outdent": parent.is_some_and(|p| map.parent(p).is_some()),
        },
    })
}

fn describe_chart(spec: &ChartSpec) -> Value {
    let data = match &spec.data {
        ChartData::Categorical(data) => json!({
            "shape": "categories",
            "categories": data.categories(),
            "series": data
                .series()
                .iter()
                .map(|s| {
                    let values: Vec<Option<f64>> =
                        (0..data.categories().len()).map(|i| s.value(i)).collect();
                    json!({ "name": s.name, "values": values })
                })
                .collect::<Vec<_>>(),
        }),
        ChartData::Points(set) => json!({
            "shape": "points",
            "series": set
                .series()
                .iter()
                .map(|s| json!({ "name": s.name, "points": s.points() }))
                .collect::<Vec<_>>(),
        }),
    };
    json!({
        "kind": "chart",
        "type": chart_tag(spec.kind),
        "gridlines": spec.style.gridlines,
        "data": data,
    })
}

// ---------------------------------------------------------------------------------------
// The board: where a widget meets the document.
//
// ⚠ **None of these opens an undo group, and that is the contract.** A caret session holds
// one group open for its whole life (trap 11) and writes every keystroke inside it; the panel
// wraps each edit in `crate::edit::grouped`, the crate's one chokepoint. A helper here that
// opened its own group would either fail inside the session's (Loro has no depth count) or
// split a session into two undo steps. They take a `&mut Board` and nothing else, which is
// what lets `tests/structured.rs` drive them against a real document and check undo.
// ---------------------------------------------------------------------------------------

/// The widget an item on the board holds, or why it cannot be edited.
pub fn read(board: &vellum_doc::Board, doc: vellum_doc::ItemId) -> Result<Widget, String> {
    let item = board.item(doc).map_err(|_| "that item is no longer on the board".to_owned())?;
    Widget::decode(&item.kind)
}

/// Writes a widget back into its item: one `set_kind`, which is one commit.
pub fn store(
    board: &mut vellum_doc::Board,
    doc: vellum_doc::ItemId,
    widget: &Widget,
) -> Result<(), String> {
    let kind = widget.encode()?;
    board
        .set_kind(doc, kind)
        .map_err(|error| format!("the {} would not take the change: {error}", widget.noun()))
}

/// One keystroke into a field. `Ok(false)` when the field has gone — the caller ends the
/// session, as native's `write_widget_part` answer is used.
pub fn write_part(
    board: &mut vellum_doc::Board,
    doc: vellum_doc::ItemId,
    part: EditPart,
    text: &str,
) -> Result<bool, String> {
    let mut widget = read(board, doc)?;
    match field(&widget, part) {
        None => return Ok(false),
        // Already says this: not a write, so not a commit and not a stray undo entry.
        Some(now) if now == text => return Ok(true),
        Some(_) => {}
    }
    if !write_field(&mut widget, part, text) {
        return Ok(false);
    }
    store(board, doc, &widget)?;
    Ok(true)
}

/// Tab or ⇧Tab: where the caret goes, writing the widget first when it had to grow a field
/// to land on. `Ok(None)` when there is nowhere to go — the last cell of a table, ⇧Tab on
/// the first card — which native answers by leaving the key unconsumed.
pub fn step_part(
    board: &mut vellum_doc::Board,
    doc: vellum_doc::ItemId,
    part: EditPart,
    backwards: bool,
) -> Result<Option<Step>, String> {
    let mut widget = read(board, doc)?;
    let Some(step) = next_part(&mut widget, part, backwards) else { return Ok(None) };
    if step.grew {
        store(board, doc, &widget)?;
    }
    Ok(Some(step))
}

/// ⌘⌫: removes the field, writing the widget when something was removed.
pub fn remove_on_board(
    board: &mut vellum_doc::Board,
    doc: vellum_doc::ItemId,
    part: EditPart,
) -> Result<Option<Removal>, String> {
    let mut widget = read(board, doc)?;
    let removal = remove_part(&mut widget, part);
    if matches!(removal, Some(Removal::Removed { .. })) {
        store(board, doc, &widget)?;
    }
    Ok(removal)
}

/// ⌥⏎: folds or unfolds a mind-map branch, writing the map when it changed.
pub fn fold_on_board(
    board: &mut vellum_doc::Board,
    doc: vellum_doc::ItemId,
    node: NodeId,
) -> Result<Option<Fold>, String> {
    let mut widget = read(board, doc)?;
    let fold = toggle_branch(&mut widget, node);
    if matches!(fold, Some(Fold::Folded(_))) {
        store(board, doc, &widget)?;
    }
    Ok(fold)
}

/// One panel edit, read from and written back to the board. Writes nothing — and so adds no
/// undo step — when the edit changed nothing or was refused.
// The crate itself applies through `apply_all_on_board`; this one is the tests' door.
#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
pub fn apply_on_board(
    board: &mut vellum_doc::Board,
    doc: vellum_doc::ItemId,
    edit: &WidgetEdit,
) -> Result<Applied, String> {
    apply_all_on_board(board, doc, std::slice::from_ref(edit))
}

/// Several edits as **one** change — a table rule dragged between two columns is two widths.
///
/// Every edit is applied to one decoded copy before anything is written, so a refusal half-way
/// leaves the board exactly as it was rather than half-changed, and the widget is written once
/// — one commit — and only if it ended up different. `focus` is the last edit's that named one.
pub fn apply_all_on_board(
    board: &mut vellum_doc::Board,
    doc: vellum_doc::ItemId,
    edits: &[WidgetEdit],
) -> Result<Applied, String> {
    let mut widget = read(board, doc)?;
    let before = widget.clone();
    let mut focus = None;
    for edit in edits {
        focus = apply(&mut widget, edit)?.focus.or(focus);
    }
    let changed = widget != before;
    if changed {
        store(board, doc, &widget)?;
    }
    Ok(Applied { changed, focus })
}
