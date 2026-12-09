//! The browser's structured-widget editing, tested on the host.
//!
//! `vellum-web` is `#![cfg(target_arch = "wasm32")]`, so nothing inside it is ever compiled
//! for a test. `caret/model.rs` is written with no `crate::` path in it precisely so this file
//! can include it by path and run every rule that decides what a keystroke, a Tab, a ⌘⌫ or a
//! panel button does — against the real widget crates and, for undo, a real `Board`.
//!
//! Where a test pins a native behaviour it names the `vellum_app::actions` function it is
//! the spec of; where it pins something the desktop has no counterpart for, it says so.

#[path = "../src/caret/model.rs"]
#[allow(dead_code)]
mod model;

#[path = "../src/caret/links.rs"]
mod links;

use model::{
    Applied, Fold, MindMapModel, Removal, Step, Widget, WidgetEdit, apply, apply_all_on_board,
    apply_on_board, card_of, column_of, describe, field, fold_on_board, has_part, node_key,
    node_of, part_from_json, part_json, read, remove_on_board, remove_part, splice_cell_text,
    step_part, toggle_branch, write_field, write_part,
};
use serde_json::{Value, json};
use vellum_chart::{ChartData, ChartKind, ChartSpec, Dataset, PointSeries, PointSet, Series};
use vellum_doc::{Board, ItemKind, NewItem, Placement};
use vellum_flow::Kanban;
use vellum_mindmap::{ConnectorShape, LayoutKind, MindMap, Node, NodeStyle};
use vellum_project::edit::EditPart;
use vellum_table::{CellRange, CellRef, MergeContent, SpanStyle, StyledText, Table, TextSpan};

// ---------------------------------------------------------------------------------------
// Fixtures: the web's own templates (`tools.rs`), rebuilt here.
// ---------------------------------------------------------------------------------------

fn table() -> Table {
    let mut table = Table::new(3, 3);
    table.set_header_rows(1);
    for (row, words) in
        [["Item", "Owner", "Status"], ["Atlas", "Ada", "Doing"], ["Cull", "", "To do"]]
            .iter()
            .enumerate()
    {
        for (col, word) in words.iter().enumerate() {
            table.set_content(CellRef::new(row, col), StyledText::plain(*word)).unwrap();
        }
    }
    table
}

fn kanban() -> Kanban {
    let mut board = Kanban::new("Sprint");
    let todo = board.add_column("To do");
    let doing = board.add_column("Doing");
    let _done = board.add_column("Done");
    board.set_wip_limit(doing, Some(2)).unwrap();
    for label in ["Measure the atlas", "Cull by band", "Fold the branches"] {
        board.add_card(todo, label).unwrap();
    }
    for label in ["Shape the labels", "Route the connectors"] {
        board.add_card(doing, label).unwrap();
    }
    board
}

/// The web template's token **as it is written**: `{"map": …}` with neither `kind` nor
/// `connectors`, which is the case the `#[serde(default)]`s exist for.
fn mindmap_token() -> String {
    let mut map = MindMap::with_root(Node::new("Central idea"));
    let centre = map.root();
    for (title, leaves) in
        [("Branch one", vec!["Detail", "Another detail"]), ("Branch two", vec!["Detail"])]
    {
        let parent = map.add_child(centre, Node::new(title)).unwrap();
        for leaf in leaves {
            map.add_child(parent, Node::new(leaf)).unwrap();
        }
    }
    serde_json::to_string(&json!({ "map": map })).unwrap()
}

fn mindmap() -> MindMapModel {
    match Widget::decode(&ItemKind::MindMap { model: mindmap_token() }).unwrap() {
        Widget::MindMap(model) => model,
        other => panic!("decoded as {other:?}"),
    }
}

fn chart() -> ChartSpec {
    let data = Dataset::new(
        ["Q1", "Q2", "Q3", "Q4"],
        vec![
            Series::new("Actual", vec![12.0, 19.0, 15.0, 24.0]),
            Series::new("Target", vec![15.0, 15.0, 20.0, 20.0]),
        ],
    );
    ChartSpec::categorical(ChartKind::bar(), data)
}

fn scatter() -> ChartSpec {
    ChartSpec::scatter(PointSet::new([
        PointSeries::new("A", [[1.0, 2.0], [2.0, 3.0]]),
        PointSeries::new("B", [[5.0, 1.0]]),
    ]))
}

/// Every cell's words, row by row.
fn words(table: &Table) -> Vec<Vec<String>> {
    (0..table.row_count())
        .map(|row| {
            (0..table.column_count())
                .map(|col| {
                    table
                        .cell(CellRef::new(row, col))
                        .map(|c| c.content().to_plain())
                        .unwrap_or_default()
                })
                .collect()
        })
        .collect()
}

fn cell(at: (usize, usize)) -> EditPart {
    EditPart::TableCell(CellRef::new(at.0, at.1))
}

fn table_of(widget: &Widget) -> &Table {
    match widget {
        Widget::Table(table) => table,
        other => panic!("not a table: {other:?}"),
    }
}

fn kanban_of(widget: &Widget) -> &Kanban {
    match widget {
        Widget::Kanban(board) => board,
        other => panic!("not a kanban: {other:?}"),
    }
}

fn map_of(widget: &Widget) -> &MindMapModel {
    match widget {
        Widget::MindMap(model) => model,
        other => panic!("not a mind map: {other:?}"),
    }
}

fn chart_of(widget: &Widget) -> &ChartSpec {
    match widget {
        Widget::Chart(spec) => spec,
        other => panic!("not a chart: {other:?}"),
    }
}

fn edit(json: Value) -> WidgetEdit {
    serde_json::from_value(json).expect("a well-formed panel edit")
}

/// Applies an edit that must be refused, and checks that the refusal **changed nothing**.
fn refused(widget: &mut Widget, json: Value) -> String {
    let before = widget.clone();
    let why = apply(widget, &edit(json)).expect_err("this edit should have been refused");
    assert_eq!(*widget, before, "a refused edit must leave the widget exactly as it was");
    assert!(!why.is_empty(), "a refusal is a sentence");
    why
}

// ---------------------------------------------------------------------------------------
// Tokens.
// ---------------------------------------------------------------------------------------

#[test]
fn each_widget_survives_decode_and_encode() {
    for widget in [
        Widget::Table(table()),
        Widget::Kanban(kanban()),
        Widget::MindMap(mindmap()),
        Widget::Chart(chart()),
    ] {
        let kind = widget.encode().unwrap();
        assert_eq!(Widget::decode(&kind).unwrap(), widget, "{} did not round-trip", widget.noun());
    }
}

#[test]
fn the_web_templates_mind_map_token_opens_with_the_default_layout() {
    let model = mindmap();
    assert_eq!(model.kind, LayoutKind::default());
    assert_eq!(model.connectors, ConnectorShape::default());
    assert_eq!(model.map.node_count(), 6);
}

/// RULE ZERO over parity: native draws an unreadable token as the default widget, and an
/// edit that started from that default would overwrite a table this build cannot read.
#[test]
fn an_unreadable_token_is_refused_rather_than_replaced() {
    for kind in [
        ItemKind::Table { model: "{\"future\":true}".into() },
        ItemKind::Kanban { board: "not json".into() },
        ItemKind::MindMap { model: String::new() },
        ItemKind::Chart { spec: "[]".into() },
    ] {
        let why = Widget::decode(&kind).unwrap_err();
        assert!(why.contains("cannot read"), "{why}");
    }
    let mut board = Board::new();
    let id = board
        .add(NewItem::new(
            ItemKind::Table { model: "{\"future\":true}".into() },
            Placement::new(0.0, 0.0, 300.0, 200.0),
        ))
        .unwrap();
    assert!(apply_on_board(&mut board, id, &edit(json!({"op": "insert_row", "at": 0}))).is_err());
    assert_eq!(
        board.item(id).unwrap().kind,
        ItemKind::Table { model: "{\"future\":true}".into() },
        "the token this build could not read is still exactly what it was"
    );
}

#[test]
fn a_sticky_is_not_a_widget() {
    let kind = ItemKind::Sticky { text: vellum_doc::StyledText::plain("hi"), background: None };
    assert!(Widget::decode(&kind).is_err());
}

// ---------------------------------------------------------------------------------------
// Ids across the boundary.
// ---------------------------------------------------------------------------------------

#[test]
fn node_keys_round_trip_and_a_stale_one_matches_nothing() {
    let mut model = mindmap();
    let root = model.map.root();
    let child = model.map.children(root)[0];
    let key = node_key(child);
    assert_eq!(node_of(&model.map, &key), Some(child));
    assert_eq!(node_of(&model.map, "nonsense"), None);
    assert_eq!(node_of(&model.map, "1:x"), None);
    assert_eq!(node_of(&model.map, "999:0"), None);

    // Removed, then a new node takes the slot: same index, new generation. The old key must
    // not find the newcomer — that is what the generation is for.
    model.map.remove_subtree(child).unwrap();
    let newcomer = model.map.add_child(root, Node::new("new")).unwrap();
    assert_eq!(
        node_of(&model.map, &key),
        None,
        "a stale key found {:?}",
        node_of(&model.map, &key)
    );
    assert_eq!(node_of(&model.map, &node_key(newcomer)), Some(newcomer));
}

#[test]
fn parts_round_trip_through_the_page() {
    let table = Widget::Table(table());
    let board = Widget::Kanban(kanban());
    let map = Widget::MindMap(mindmap());
    let card = kanban_of(&board).columns()[0].cards()[1].id();
    let column = kanban_of(&board).columns()[2].id();
    let node = map_of(&map).map.children(map_of(&map).map.root())[1];
    for (widget, part) in [
        (&table, cell((1, 2))),
        (&board, EditPart::KanbanTitle),
        (&board, EditPart::KanbanColumn(column)),
        (&board, EditPart::KanbanCard(card)),
        (&map, EditPart::MindMapNode(node)),
    ] {
        let page = part_json(part);
        assert_eq!(part_from_json(widget, &page), Some(part), "{page}");
        assert!(has_part(widget, part));
    }
    assert_eq!(part_from_json(&table, &json!({"cell": [9, 9]})), None);
    assert_eq!(part_from_json(&board, &json!({"card": 424_242})), None);
    assert_eq!(card_of(kanban_of(&board), card.raw()), Some(card));
    assert_eq!(column_of(kanban_of(&board), column.raw()), Some(column));
}

#[test]
fn a_position_inside_a_merge_is_answered_with_its_anchor() {
    let mut merged = table();
    merged.merge(CellRange::new(1, 0, 1, 2), MergeContent::Concatenate).unwrap();
    let widget = Widget::Table(merged);
    assert_eq!(part_from_json(&widget, &json!({"cell": [1, 1]})), Some(cell((1, 0))));
}

// ---------------------------------------------------------------------------------------
// The caret: fields. `write_widget_part` and its reverse.
// ---------------------------------------------------------------------------------------

#[test]
fn every_field_reads_and_writes() {
    let mut board = Widget::Kanban(kanban());
    let column = kanban_of(&board).columns()[1].id();
    let card = kanban_of(&board).columns()[1].cards()[0].id();
    for (part, words) in [
        (EditPart::KanbanTitle, "Release"),
        (EditPart::KanbanColumn(column), "In progress"),
        (EditPart::KanbanCard(card), "Shape every label"),
    ] {
        assert!(write_field(&mut board, part, words));
        assert_eq!(field(&board, part).as_deref(), Some(words));
    }

    let mut grid = Widget::Table(table());
    assert!(write_field(&mut grid, cell((2, 1)), "Grace"));
    assert_eq!(field(&grid, cell((2, 1))).as_deref(), Some("Grace"));

    let mut map = Widget::MindMap(mindmap());
    let root = map_of(&map).map.root();
    assert!(write_field(&mut map, EditPart::MindMapNode(root), "Plan"));
    assert_eq!(field(&map, EditPart::MindMapNode(root)).as_deref(), Some("Plan"));
}

#[test]
fn a_field_that_has_gone_is_not_written() {
    let mut board = Widget::Kanban(kanban());
    let card = kanban_of(&board).columns()[0].cards()[0].id();
    if let Widget::Kanban(model) = &mut board {
        model.remove_card(card).unwrap();
    }
    let before = board.clone();
    assert!(!write_field(&mut board, EditPart::KanbanCard(card), "ghost"));
    assert_eq!(board, before);

    // A part of the wrong widget — a stale session after an undo changed the item.
    let mut grid = Widget::Table(table());
    assert!(!write_field(&mut grid, EditPart::KanbanTitle, "nope"));

    // A covered position inside a merge is refused rather than redirected.
    let mut merged = table();
    merged.merge(CellRange::new(1, 0, 1, 2), MergeContent::Concatenate).unwrap();
    let mut merged = Widget::Table(merged);
    assert!(!write_field(&mut merged, cell((1, 1)), "x"));
}

/// The deliberate improvement on native's `StyledText::plain(text)`: a bold word in a cell
/// stays bold through an edit beside it.
#[test]
fn a_cell_keeps_its_runs_across_an_edit() {
    let bold = SpanStyle { bold: true, ..SpanStyle::default() };
    let styled =
        StyledText::from_spans([TextSpan::plain("Ship "), TextSpan::new("today", bold.clone())]);

    // Typing at the end continues the run the caret is in.
    let typed = splice_cell_text(&styled, "Ship today!");
    assert_eq!(typed.spans(), &[TextSpan::plain("Ship "), TextSpan::new("today!", bold.clone())]);

    // Typing at the very start takes the first run's style.
    let front = splice_cell_text(&styled, "We Ship today");
    assert_eq!(front.spans(), &[TextSpan::plain("We Ship "), TextSpan::new("today", bold.clone())]);

    // Deleting inside the bold word keeps the rest of it bold.
    let cut = splice_cell_text(&styled, "Ship tody");
    assert_eq!(cut.spans(), &[TextSpan::plain("Ship "), TextSpan::new("tody", bold.clone())]);

    // Multi-byte characters are counted as characters, never sliced. One splice per step,
    // as a caret makes them: an `s` after the `é`, then a second 👍 at the end.
    let accents =
        StyledText::from_spans([TextSpan::new("café ", bold.clone()), TextSpan::plain("👍")]);
    let edited = splice_cell_text(&accents, "cafés 👍");
    assert_eq!(edited.spans(), &[TextSpan::new("cafés ", bold.clone()), TextSpan::plain("👍")]);
    let edited = splice_cell_text(&edited, "cafés 👍👍");
    assert_eq!(edited.spans(), &[TextSpan::new("cafés ", bold), TextSpan::plain("👍👍")]);

    // A plain cell stays plain, and an unchanged one is untouched.
    assert_eq!(splice_cell_text(&StyledText::plain("a"), "ab"), StyledText::plain("ab"));
    assert_eq!(splice_cell_text(&styled, "Ship today"), styled);
    assert_eq!(splice_cell_text(&styled, ""), StyledText::default());
}

// ---------------------------------------------------------------------------------------
// Tab and ⇧Tab. `next_part`.
// ---------------------------------------------------------------------------------------

#[test]
fn tab_walks_a_table_in_reading_order_and_stops_at_the_last_cell() {
    let mut grid = Widget::Table(table());
    let mut at = cell((0, 0));
    let mut seen = vec![at];
    while let Some(Step { part, grew }) = model::next_part(&mut grid, at, false) {
        assert!(!grew, "Tab must never grow a table");
        seen.push(part);
        at = part;
    }
    assert_eq!(seen.len(), 9);
    assert_eq!(at, cell((2, 2)));
    assert_eq!(model::next_part(&mut grid, cell((1, 0)), true).map(|s| s.part), Some(cell((0, 2))));
    assert_eq!(model::next_part(&mut grid, cell((0, 0)), true), None);
    assert_eq!(*table_of(&grid), table(), "walking changed the table");
}

#[test]
fn tab_skips_the_covered_half_of_a_merge() {
    let mut merged = table();
    merged.merge(CellRange::new(1, 0, 1, 2), MergeContent::Concatenate).unwrap();
    let mut grid = Widget::Table(merged);
    assert_eq!(
        model::next_part(&mut grid, cell((1, 0)), false).map(|s| s.part),
        Some(cell((1, 2)))
    );
}

#[test]
fn tab_on_a_kanban_moves_down_a_column_and_adds_a_card_at_the_end() {
    let mut board = Widget::Kanban(kanban());
    let todo = kanban_of(&board).columns()[0].id();
    let cards = kanban_of(&board).columns()[0].card_ids();

    let step = model::next_part(&mut board, EditPart::KanbanCard(cards[0]), false).unwrap();
    assert_eq!(step, Step { part: EditPart::KanbanCard(cards[1]), grew: false });

    let step = model::next_part(&mut board, EditPart::KanbanCard(cards[2]), false).unwrap();
    assert!(step.grew);
    let EditPart::KanbanCard(added) = step.part else { panic!("{step:?}") };
    assert_eq!(kanban_of(&board).locate(added), Some((todo, 3)));
    assert_eq!(field(&board, step.part).as_deref(), Some(""));

    // ⇧Tab only ever moves back, and never creates.
    assert_eq!(model::next_part(&mut board, EditPart::KanbanCard(cards[0]), true), None);
    let step = model::next_part(&mut board, EditPart::KanbanCard(cards[1]), true).unwrap();
    assert_eq!(step.part, EditPart::KanbanCard(cards[0]));
}

#[test]
fn tab_on_a_header_steps_across_and_adds_a_column_at_the_end() {
    let mut board = Widget::Kanban(kanban());
    let ids: Vec<_> = kanban_of(&board).columns().iter().map(|c| c.id()).collect();
    assert_eq!(
        model::next_part(&mut board, EditPart::KanbanTitle, false).map(|s| s.part),
        Some(EditPart::KanbanColumn(ids[0])),
        "the title steps into the first header"
    );
    assert_eq!(model::next_part(&mut board, EditPart::KanbanTitle, true), None);
    assert_eq!(
        model::next_part(&mut board, EditPart::KanbanColumn(ids[0]), false).map(|s| s.part),
        Some(EditPart::KanbanColumn(ids[1]))
    );
    let step = model::next_part(&mut board, EditPart::KanbanColumn(ids[2]), false).unwrap();
    assert!(step.grew);
    assert_eq!(kanban_of(&board).columns().len(), 4);
    assert_eq!(
        model::next_part(&mut board, EditPart::KanbanColumn(ids[1]), true).map(|s| s.part),
        Some(EditPart::KanbanColumn(ids[0]))
    );
}

#[test]
fn tab_on_a_mind_map_adds_a_child_in_its_parents_style_and_unfolds_it() {
    let mut map = Widget::MindMap(mindmap());
    let root = map_of(&map).map.root();
    let branch = map_of(&map).map.children(root)[0];
    let style = NodeStyle { bold: true, font_size: 19.0, ..NodeStyle::default() };
    if let Widget::MindMap(model) = &mut map {
        let node = model.map.get_mut(branch).unwrap();
        node.style = style;
        node.collapsed = true;
    }

    let step = model::next_part(&mut map, EditPart::MindMapNode(branch), false).unwrap();
    assert!(step.grew);
    let EditPart::MindMapNode(child) = step.part else { panic!() };
    let model = map_of(&map);
    assert_eq!(model.map.parent(child), Some(branch));
    assert_eq!(model.map.get(child).unwrap().style, style);
    assert_eq!(model.map.get(child).unwrap().text, "");
    assert!(
        !model.map.get(branch).unwrap().collapsed,
        "the parent was left folded over its new child"
    );

    // ⇧Tab goes out one level, and the root has nowhere to go.
    assert_eq!(
        model::next_part(&mut map, EditPart::MindMapNode(child), true).map(|s| s.part),
        Some(EditPart::MindMapNode(branch))
    );
    assert_eq!(model::next_part(&mut map, EditPart::MindMapNode(root), true), None);
}

// ---------------------------------------------------------------------------------------
// ⌘⌫ and ⌥⏎. `remove_part` and `toggle_branch`, sentences included.
// ---------------------------------------------------------------------------------------

#[test]
fn removal_refuses_what_has_no_meaning_with_natives_sentences() {
    let mut grid = Widget::Table(table());
    assert_eq!(
        remove_part(&mut grid, cell((0, 0))),
        Some(Removal::Refused(
            "a table's cells are cleared, not removed — its rows and columns are its shape"
        ))
    );
    let mut board = Widget::Kanban(kanban());
    assert_eq!(
        remove_part(&mut board, EditPart::KanbanTitle),
        Some(Removal::Refused("a kanban board keeps its title; clear it instead"))
    );
    let mut map = Widget::MindMap(mindmap());
    let root = map_of(&map).map.root();
    assert_eq!(
        remove_part(&mut map, EditPart::MindMapNode(root)),
        Some(Removal::Refused("a mind map's central idea cannot be removed"))
    );

    let mut lone = Kanban::new("Solo");
    let only = lone.add_column("Only");
    let mut lone = Widget::Kanban(lone);
    assert_eq!(
        remove_part(&mut lone, EditPart::KanbanColumn(only)),
        Some(Removal::Refused("a kanban board keeps its last column"))
    );
}

#[test]
fn removing_a_card_moves_to_the_card_above_then_below_then_the_header() {
    let mut board = Widget::Kanban(kanban());
    let todo = kanban_of(&board).columns()[0].id();
    let cards = kanban_of(&board).columns()[0].card_ids();
    assert_eq!(
        remove_part(&mut board, EditPart::KanbanCard(cards[1])),
        Some(Removal::Removed { next: Some(EditPart::KanbanCard(cards[0])) })
    );
    assert_eq!(
        remove_part(&mut board, EditPart::KanbanCard(cards[0])),
        Some(Removal::Removed { next: Some(EditPart::KanbanCard(cards[2])) })
    );
    assert_eq!(
        remove_part(&mut board, EditPart::KanbanCard(cards[2])),
        Some(Removal::Removed { next: Some(EditPart::KanbanColumn(todo)) })
    );
    assert!(kanban_of(&board).columns()[0].cards().is_empty());
}

#[test]
fn removing_a_column_or_a_branch_lands_on_its_neighbour() {
    let mut board = Widget::Kanban(kanban());
    let ids: Vec<_> = kanban_of(&board).columns().iter().map(|c| c.id()).collect();
    assert_eq!(
        remove_part(&mut board, EditPart::KanbanColumn(ids[1])),
        Some(Removal::Removed { next: Some(EditPart::KanbanColumn(ids[0])) })
    );
    assert_eq!(
        remove_part(&mut board, EditPart::KanbanColumn(ids[0])),
        Some(Removal::Removed { next: Some(EditPart::KanbanColumn(ids[2])) }),
        "the first column's neighbour is the one that slid into its place"
    );

    let mut map = Widget::MindMap(mindmap());
    let root = map_of(&map).map.root();
    let branch = map_of(&map).map.children(root)[0];
    let before = map_of(&map).map.node_count();
    assert_eq!(
        remove_part(&mut map, EditPart::MindMapNode(branch)),
        Some(Removal::Removed { next: Some(EditPart::MindMapNode(root)) })
    );
    assert_eq!(map_of(&map).map.node_count(), before - 3, "the branch went with its subtree");
}

#[test]
fn option_return_folds_a_branch_and_reports_a_leaf() {
    let mut map = Widget::MindMap(mindmap());
    let root = map_of(&map).map.root();
    let branch = map_of(&map).map.children(root)[0];
    let leaf = map_of(&map).map.children(branch)[0];
    assert_eq!(toggle_branch(&mut map, branch), Some(Fold::Folded(true)));
    assert!(map_of(&map).map.is_collapsed(branch));
    assert_eq!(toggle_branch(&mut map, branch), Some(Fold::Folded(false)));
    assert_eq!(toggle_branch(&mut map, leaf), Some(Fold::Leaf));
    let mut grid = Widget::Table(table());
    assert_eq!(toggle_branch(&mut grid, leaf), None);
}

// ---------------------------------------------------------------------------------------
// The panel: tables. No native counterpart — the desktop's panel has no table section.
// ---------------------------------------------------------------------------------------

#[test]
fn rows_and_columns_insert_and_remove() {
    let mut grid = Widget::Table(table());
    let done = apply(&mut grid, &edit(json!({"op": "insert_row", "at": 1}))).unwrap();
    assert_eq!(done, Applied { changed: true, focus: Some(cell((1, 0))) });
    assert_eq!(table_of(&grid).row_count(), 4);
    assert_eq!(field(&grid, cell((2, 0))).as_deref(), Some("Atlas"), "the rows below moved down");

    apply(&mut grid, &edit(json!({"op": "insert_column", "at": 99}))).unwrap();
    assert_eq!(table_of(&grid).column_count(), 4, "an index past the end appends");

    apply(&mut grid, &edit(json!({"op": "remove_column", "at": 3}))).unwrap();
    let done = apply(&mut grid, &edit(json!({"op": "remove_row", "at": 1}))).unwrap();
    assert_eq!(done.focus, Some(cell((1, 0))));
    // The same words in the same places. Not `==` on the table: a cell inserted and removed
    // again spends cell ids, and `vellum-table` never reuses one.
    assert_eq!(words(table_of(&grid)), words(&table()), "insert then remove is the identity");

    refused(&mut grid, json!({"op": "remove_row", "at": 7}));
    let mut thin = Widget::Table(Table::new(1, 1));
    refused(&mut thin, json!({"op": "remove_row", "at": 0}));
    refused(&mut thin, json!({"op": "remove_column", "at": 0}));
}

#[test]
fn a_header_row_inserted_inside_the_header_extends_it() {
    let mut grid = Widget::Table(table());
    apply(&mut grid, &edit(json!({"op": "insert_row", "at": 0}))).unwrap();
    assert_eq!(table_of(&grid).header_rows(), 2);
    apply(&mut grid, &edit(json!({"op": "header_rows", "count": 0}))).unwrap();
    assert_eq!(table_of(&grid).header_rows(), 0);
    apply(&mut grid, &edit(json!({"op": "header_columns", "count": 9}))).unwrap();
    assert_eq!(table_of(&grid).header_columns(), 3, "clamped to the table");
}

#[test]
fn columns_and_rows_resize_and_go_back_to_fitting() {
    use vellum_table::Sizing;
    let mut grid = Widget::Table(table());
    apply(&mut grid, &edit(json!({"op": "column_width", "col": 1, "width": 180.0}))).unwrap();
    assert_eq!(table_of(&grid).columns()[1].sizing, Sizing::Fixed(180.0));
    apply(&mut grid, &edit(json!({"op": "column_width", "col": 1, "width": 1.0}))).unwrap();
    assert_eq!(
        table_of(&grid).columns()[1].sizing,
        Sizing::Fixed(vellum_table::MIN_TRACK_SIZE),
        "clamped so a boundary is always left to grab"
    );
    apply(&mut grid, &edit(json!({"op": "column_width", "col": 1, "width": null}))).unwrap();
    assert_eq!(table_of(&grid).columns()[1].sizing, Sizing::auto_column());
    apply(&mut grid, &edit(json!({"op": "row_height", "row": 2, "height": 64.0}))).unwrap();
    assert_eq!(table_of(&grid).rows()[2].sizing, Sizing::Fixed(64.0));

    for bad in [json!(-4.0), json!(0.0)] {
        refused(&mut grid, json!({"op": "column_width", "col": 0, "width": bad}));
    }
    refused(&mut grid, json!({"op": "row_height", "row": 9, "height": 30.0}));
}

#[test]
fn a_cell_takes_every_format_and_gives_it_back() {
    use vellum_table::{Rgb, Rgba, TextAlign};
    let mut grid = Widget::Table(table());
    let at = CellRef::new(1, 1);
    for (key, value) in [
        ("bold", json!(true)),
        ("italic", json!(true)),
        ("align", json!("center")),
        ("fill", json!({"hex": "#ffeeaa", "alpha": 200})),
        ("text_color", json!("#112233")),
        ("font_size", json!(18.0)),
    ] {
        let done = apply(
            &mut grid,
            &edit(json!({"op": "cell_style", "row": 1, "col": 1, "key": key, "value": value})),
        )
        .unwrap();
        assert!(done.changed, "{key}");
    }
    let style = table_of(&grid).cell(at).unwrap().style().clone();
    assert_eq!(style.bold, Some(true));
    assert_eq!(style.italic, Some(true));
    assert_eq!(style.align, Some(TextAlign::Center));
    assert_eq!(style.fill, Some(Rgba { r: 0xff, g: 0xee, b: 0xaa, a: 200 }));
    assert_eq!(style.text_color, Some(Rgb { r: 0x11, g: 0x22, b: 0x33 }));
    assert_eq!(style.font_size, Some(18.0));

    // The same value again is not a change, so it is not an undo step.
    let again = apply(
        &mut grid,
        &edit(json!({"op": "cell_style", "row": 1, "col": 1, "key": "bold", "value": true})),
    )
    .unwrap();
    assert!(!again.changed);

    // `null` hands one property back to the row, the column and the table.
    apply(
        &mut grid,
        &edit(json!({"op": "cell_style", "row": 1, "col": 1, "key": "bold", "value": null})),
    )
    .unwrap();
    assert_eq!(table_of(&grid).cell(at).unwrap().style().bold, None);

    for (key, value) in [
        ("align", json!("justify")),
        ("fill", json!("#12")),
        ("font_size", json!(0.5)),
        ("font_size", json!(9000)),
        ("bold", json!("yes")),
        ("glow", json!(true)),
    ] {
        refused(
            &mut grid,
            json!({"op": "cell_style", "row": 1, "col": 1, "key": key, "value": value}),
        );
    }

    apply(&mut grid, &edit(json!({"op": "reset_cell_style", "row": 1, "col": 1}))).unwrap();
    assert!(table_of(&grid).cell(at).unwrap().style().is_empty());
    assert_eq!(
        field(&grid, cell((1, 1))).as_deref(),
        Some("Ada"),
        "resetting the style kept the words"
    );
}

#[test]
fn clearing_a_cell_keeps_its_format_and_typing_into_one_keeps_its_runs() {
    let mut grid = Widget::Table(table());
    apply(
        &mut grid,
        &edit(json!({"op": "cell_style", "row": 1, "col": 0, "key": "bold", "value": true})),
    )
    .unwrap();
    apply(&mut grid, &edit(json!({"op": "clear_cell", "row": 1, "col": 0}))).unwrap();
    assert_eq!(field(&grid, cell((1, 0))).as_deref(), Some(""));
    assert_eq!(table_of(&grid).cell(CellRef::new(1, 0)).unwrap().style().bold, Some(true));

    apply(&mut grid, &edit(json!({"op": "cell_text", "row": 2, "col": 1, "text": "Grace"})))
        .unwrap();
    assert_eq!(field(&grid, cell((2, 1))).as_deref(), Some("Grace"));
}

#[test]
fn the_table_description_says_what_a_cell_sets_and_what_it_shows() {
    let grid = Widget::Table(table());
    let described = describe(&grid, Some(cell((0, 1))));
    assert_eq!(described["kind"], "table");
    assert_eq!(described["rows"], 3);
    assert_eq!(described["header_rows"], 1);
    assert_eq!(described["focus"], json!({"cell": [0, 1]}));
    assert_eq!(described["cell"]["text"], "Owner");
    assert_eq!(described["cell"]["own"]["bold"], Value::Null, "the cell sets nothing itself");
    // A part the widget no longer has is dropped rather than described.
    assert_eq!(describe(&grid, Some(cell((7, 7))))["focus"], Value::Null);
    assert_eq!(describe(&grid, Some(EditPart::KanbanTitle))["cell"], Value::Null);
}

// ---------------------------------------------------------------------------------------
// The panel: kanban.
// ---------------------------------------------------------------------------------------

#[test]
fn columns_are_added_renamed_moved_limited_and_removed() {
    let mut board = Widget::Kanban(kanban());
    let done =
        apply(&mut board, &edit(json!({"op": "add_column", "title": "Review", "at": 2}))).unwrap();
    let Some(EditPart::KanbanColumn(review)) = done.focus else { panic!("{done:?}") };
    assert_eq!(kanban_of(&board).column_index(review), Some(2));

    apply(&mut board, &edit(json!({"op": "rename_column", "column": review.raw(), "title": "QA"})))
        .unwrap();
    assert_eq!(kanban_of(&board).column(review).unwrap().title(), "QA");

    apply(&mut board, &edit(json!({"op": "move_kanban_column", "column": review.raw(), "to": 0})))
        .unwrap();
    assert_eq!(kanban_of(&board).column_index(review), Some(0));

    // Zero is a limit — a holding column — and only `null` lifts one.
    apply(&mut board, &edit(json!({"op": "wip_limit", "column": review.raw(), "limit": 0})))
        .unwrap();
    assert_eq!(kanban_of(&board).column(review).unwrap().wip_limit(), Some(0));
    apply(&mut board, &edit(json!({"op": "wip_limit", "column": review.raw(), "limit": null})))
        .unwrap();
    assert_eq!(kanban_of(&board).column(review).unwrap().wip_limit(), None);

    let done =
        apply(&mut board, &edit(json!({"op": "remove_kanban_column", "column": review.raw()})))
            .unwrap();
    assert_eq!(kanban_of(&board).columns()[0].title(), "To do");
    assert_eq!(done.focus, Some(EditPart::KanbanColumn(kanban_of(&board).columns()[0].id())));

    refused(&mut board, json!({"op": "rename_column", "column": review.raw(), "title": "ghost"}));
}

#[test]
fn cards_are_added_renamed_moved_and_removed() {
    let mut board = Widget::Kanban(kanban());
    let todo = kanban_of(&board).columns()[0].id();
    let doing = kanban_of(&board).columns()[1].id();
    let first = kanban_of(&board).columns()[0].cards()[0].id();

    let done = apply(
        &mut board,
        &edit(json!({"op": "add_card", "column": todo.raw(), "label": "New", "at": 0})),
    )
    .unwrap();
    let Some(EditPart::KanbanCard(added)) = done.focus else { panic!() };
    assert_eq!(kanban_of(&board).locate(added), Some((todo, 0)));

    apply(&mut board, &edit(json!({"op": "rename_card", "card": added.raw(), "label": "Newer"})))
        .unwrap();
    assert_eq!(kanban_of(&board).card(added).unwrap().label(), "Newer");

    apply(
        &mut board,
        &edit(json!({"op": "move_card", "card": added.raw(), "column": doing.raw(), "index": 1})),
    )
    .unwrap();
    assert_eq!(kanban_of(&board).locate(added), Some((doing, 1)));

    let done = apply(&mut board, &edit(json!({"op": "remove_card", "card": first.raw()}))).unwrap();
    assert_eq!(kanban_of(&board).card(first), None);
    assert_eq!(
        done.focus,
        Some(EditPart::KanbanCard(kanban_of(&board).columns()[0].cards()[0].id()))
    );

    refused(&mut board, json!({"op": "remove_card", "card": first.raw()}));
    refused(
        &mut board,
        json!({"op": "move_card", "card": added.raw(), "column": 999_999, "index": 0}),
    );
}

/// `finish_card_drag`'s rule: a card dropped where it already is writes nothing. Past the end
/// of its own column is still "where it is" — the clamp is what makes that true.
#[test]
fn a_card_moved_to_where_it_already_is_is_not_a_change() {
    let mut board = Widget::Kanban(kanban());
    let todo = kanban_of(&board).columns()[0].id();
    let last = kanban_of(&board).columns()[0].cards()[2].id();
    for index in [2, 3, 50] {
        let done = apply(&mut board, &edit(json!({"op": "move_card", "card": last.raw(), "column": todo.raw(), "index": index}))).unwrap();
        assert!(!done.changed, "index {index} re-ranked a card that did not move");
    }
    let done = apply(
        &mut board,
        &edit(json!({"op": "move_card", "card": last.raw(), "column": todo.raw(), "index": 0})),
    )
    .unwrap();
    assert!(done.changed);
    assert_eq!(kanban_of(&board).locate(last), Some((todo, 0)));
}

#[test]
fn the_kanban_description_lists_columns_cards_and_limits() {
    let board = Widget::Kanban(kanban());
    let described = describe(&board, Some(EditPart::KanbanTitle));
    assert_eq!(described["title"], "Sprint");
    assert_eq!(described["columns"].as_array().unwrap().len(), 3);
    assert_eq!(described["columns"][1]["limit"], 2);
    assert_eq!(described["columns"][0]["cards"][1]["label"], "Cull by band");
    assert_eq!(described["focus"], json!({"title": true}));
}

// ---------------------------------------------------------------------------------------
// The panel: mind maps.
// ---------------------------------------------------------------------------------------

#[test]
fn siblings_go_directly_after_and_the_root_has_none() {
    let mut map = Widget::MindMap(mindmap());
    let root = map_of(&map).map.root();
    let first = map_of(&map).map.children(root)[0];
    let done = apply(
        &mut map,
        &edit(json!({"op": "add_sibling", "node": node_key(first), "text": "Between"})),
    )
    .unwrap();
    let Some(EditPart::MindMapNode(sibling)) = done.focus else { panic!() };
    assert_eq!(map_of(&map).map.children(root)[1], sibling);
    assert_eq!(map_of(&map).map.get(sibling).unwrap().text, "Between");
    refused(&mut map, json!({"op": "add_sibling", "node": node_key(root), "text": "x"}));

    let done = apply(
        &mut map,
        &edit(json!({"op": "add_child", "node": node_key(sibling), "text": "Leaf"})),
    )
    .unwrap();
    let Some(EditPart::MindMapNode(leaf)) = done.focus else { panic!() };
    assert_eq!(map_of(&map).map.parent(leaf), Some(sibling));
}

#[test]
fn a_node_moves_up_down_in_and_out() {
    let mut map = Widget::MindMap(mindmap());
    let root = map_of(&map).map.root();
    let kids = map_of(&map).map.children(root).to_vec();
    let (one, two) = (kids[0], kids[1]);

    apply(&mut map, &edit(json!({"op": "shift_node", "node": node_key(two), "by": -1}))).unwrap();
    assert_eq!(map_of(&map).map.children(root), &[two, one]);
    refused(&mut map, json!({"op": "shift_node", "node": node_key(two), "by": -1}));
    apply(&mut map, &edit(json!({"op": "shift_node", "node": node_key(two), "by": 1}))).unwrap();
    assert_eq!(map_of(&map).map.children(root), &[one, two]);
    refused(&mut map, json!({"op": "shift_node", "node": node_key(two), "by": 1}));

    // In: under the sibling before it, as its last child, and that sibling unfolds.
    if let Widget::MindMap(model) = &mut map {
        model.map.set_collapsed(one, true).unwrap();
    }
    apply(&mut map, &edit(json!({"op": "indent", "node": node_key(two)}))).unwrap();
    assert_eq!(map_of(&map).map.parent(two), Some(one));
    assert_eq!(map_of(&map).map.children(one).last(), Some(&two));
    assert!(!map_of(&map).map.is_collapsed(one));
    refused(&mut map, json!({"op": "indent", "node": node_key(one)}));

    // Out: to the grandparent, directly after the old parent.
    apply(&mut map, &edit(json!({"op": "outdent", "node": node_key(two)}))).unwrap();
    assert_eq!(map_of(&map).map.children(root), &[one, two]);
    refused(&mut map, json!({"op": "outdent", "node": node_key(two)}));
    refused(&mut map, json!({"op": "remove_node", "node": node_key(root)}));
    refused(&mut map, json!({"op": "shift_node", "node": node_key(root), "by": 1}));
}

#[test]
fn folding_renaming_and_removing_from_the_panel() {
    let mut map = Widget::MindMap(mindmap());
    let root = map_of(&map).map.root();
    let branch = map_of(&map).map.children(root)[0];
    let leaf = map_of(&map).map.children(branch)[0];
    apply(&mut map, &edit(json!({"op": "toggle_fold", "node": node_key(branch)}))).unwrap();
    assert!(map_of(&map).map.is_collapsed(branch));
    let why = refused(&mut map, json!({"op": "toggle_fold", "node": node_key(leaf)}));
    assert_eq!(why, "this node has no branch to fold");
    apply(&mut map, &edit(json!({"op": "rename_node", "node": node_key(leaf), "text": "Renamed"})))
        .unwrap();
    assert_eq!(map_of(&map).map.get(leaf).unwrap().text, "Renamed");
    let done =
        apply(&mut map, &edit(json!({"op": "remove_node", "node": node_key(branch)}))).unwrap();
    assert_eq!(done.focus, Some(EditPart::MindMapNode(root)));
    refused(&mut map, json!({"op": "rename_node", "node": node_key(leaf), "text": "gone"}));
}

#[test]
fn every_layout_and_branch_shape_is_reachable() {
    let mut map = Widget::MindMap(mindmap());
    for tag in [
        "tree-left",
        "tree-down",
        "tree-up",
        "balanced-horizontal",
        "balanced-vertical",
        "radial",
        "tree-right",
    ] {
        apply(&mut map, &edit(json!({"op": "layout", "kind": tag}))).unwrap();
        assert_eq!(model::layout_tag(map_of(&map).kind), tag);
    }
    refused(&mut map, json!({"op": "layout", "kind": "spiral"}));

    // A radial fan somebody tuned keeps its angles when "radial" is chosen again.
    if let Widget::MindMap(model) = &mut map {
        model.kind = LayoutKind::Radial { start_angle: 1.0, sweep: 2.0 };
    }
    let again = apply(&mut map, &edit(json!({"op": "layout", "kind": "radial"}))).unwrap();
    assert!(!again.changed);

    for shape in ["elbow", "straight", "curve"] {
        apply(&mut map, &edit(json!({"op": "connectors", "shape": shape}))).unwrap();
        assert_eq!(describe(&map, None)["connectors"], shape);
    }
}

#[test]
fn the_mind_map_description_lists_folded_nodes_too() {
    let mut model = mindmap();
    let root = model.map.root();
    let branch = model.map.children(root)[0];
    model.map.set_collapsed(branch, true).unwrap();
    let map = Widget::MindMap(model);
    let described = describe(&map, Some(EditPart::MindMapNode(branch)));
    let nodes = described["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 6, "folded nodes are hidden, not gone, and the picker must reach them");
    assert_eq!(nodes[0]["depth"], 0);
    assert_eq!(nodes[1]["id"], node_key(branch));
    assert_eq!(nodes[2]["depth"], 2);
    assert_eq!(described["node"]["collapsed"], true);
    assert_eq!(described["node"]["can_up"], false);
    assert_eq!(described["node"]["can_down"], true);
    assert_eq!(described["node"]["can_outdent"], false);
    assert_eq!(describe(&map, None)["node"]["root"], true, "no focus describes the root");
}

// ---------------------------------------------------------------------------------------
// The panel: charts. Native has no data editor at all (`vellum_app::chart::default_chart`
// says so); this is all new, over `vellum-chart`'s own constructors.
// ---------------------------------------------------------------------------------------

#[test]
fn a_chart_changes_form_but_never_between_categories_and_points() {
    let mut bars = Widget::Chart(chart());
    for tag in [
        "stacked-bar",
        "horizontal-bar",
        "stacked-horizontal-bar",
        "line",
        "line-plain",
        "area",
        "stacked-area",
        "pie",
        "donut",
        "bar",
    ] {
        apply(&mut bars, &edit(json!({"op": "chart_kind", "kind": tag}))).unwrap();
        assert_eq!(model::chart_tag(chart_of(&bars).kind), tag);
    }
    refused(&mut bars, json!({"op": "chart_kind", "kind": "scatter"}));
    refused(&mut bars, json!({"op": "chart_kind", "kind": "radar"}));
    let mut points = Widget::Chart(scatter());
    refused(&mut points, json!({"op": "chart_kind", "kind": "bar"}));

    apply(&mut bars, &edit(json!({"op": "gridlines", "on": false}))).unwrap();
    assert!(!chart_of(&bars).style.gridlines);
}

#[test]
fn values_names_categories_and_series_edit() {
    let mut bars = Widget::Chart(chart());
    apply(&mut bars, &edit(json!({"op": "value", "series": 1, "category": 2, "value": 42.5})))
        .unwrap();
    apply(&mut bars, &edit(json!({"op": "value", "series": 0, "category": 0, "value": null})))
        .unwrap();
    apply(&mut bars, &edit(json!({"op": "category_name", "index": 3, "name": "Q4 (est.)"})))
        .unwrap();
    apply(&mut bars, &edit(json!({"op": "series_name", "index": 0, "name": "Real"}))).unwrap();
    let ChartData::Categorical(data) = &chart_of(&bars).data else { panic!() };
    assert_eq!(data.series()[1].value(2), Some(42.5));
    assert_eq!(data.series()[0].value(0), None, "null is a gap, not zero");
    assert_eq!(data.categories()[3], "Q4 (est.)");
    assert_eq!(data.series()[0].name, "Real");

    apply(&mut bars, &edit(json!({"op": "add_category", "name": "Q5"}))).unwrap();
    let ChartData::Categorical(data) = &chart_of(&bars).data else { panic!() };
    assert_eq!(data.category_count(), 5);
    assert!(data.series().iter().all(|s| s.value(4).is_none()));

    apply(&mut bars, &edit(json!({"op": "remove_category", "index": 0}))).unwrap();
    let ChartData::Categorical(data) = &chart_of(&bars).data else { panic!() };
    assert_eq!(data.categories()[0], "Q2");
    assert_eq!(data.series()[0].value(0), Some(19.0), "the values went with their category");

    for bad in [
        json!({"op": "value", "series": 5, "category": 0, "value": 1.0}),
        json!({"op": "value", "series": 0, "category": 9, "value": 1.0}),
        json!({"op": "point", "series": 0, "index": 0, "x": 1.0, "y": 1.0}),
        json!({"op": "insert_row", "at": 0}),
    ] {
        refused(&mut bars, bad);
    }
}

/// Removing a series must not hand its colour to the next one: every survivor is pinned to
/// the slot it was drawing in, and a series added afterwards takes a free slot.
#[test]
fn removing_a_series_keeps_every_other_series_colour() {
    let mut bars = Widget::Chart(chart());
    apply(&mut bars, &edit(json!({"op": "add_series", "name": "Stretch"}))).unwrap();
    let ChartData::Categorical(data) = &chart_of(&bars).data else { panic!() };
    assert_eq!(data.colour_slots(), vec![0, 1, 2]);
    assert!(data.series().iter().all(|s| s.slot().is_none()), "no removal, no pins");

    apply(&mut bars, &edit(json!({"op": "remove_series", "index": 0}))).unwrap();
    let ChartData::Categorical(data) = &chart_of(&bars).data else { panic!() };
    assert_eq!(data.colour_slots(), vec![1, 2]);

    apply(&mut bars, &edit(json!({"op": "add_series", "name": "Again"}))).unwrap();
    let ChartData::Categorical(data) = &chart_of(&bars).data else { panic!() };
    assert_eq!(data.colour_slots(), vec![1, 2, 0], "the new series took the free slot, not a twin");

    let mut single =
        Widget::Chart(ChartSpec::categorical(ChartKind::pie(), Dataset::single(["a"], [1.0])));
    refused(&mut single, json!({"op": "remove_series", "index": 0}));
    refused(&mut single, json!({"op": "remove_category", "index": 0}));
}

#[test]
fn a_scatters_points_edit() {
    let mut points = Widget::Chart(scatter());
    apply(&mut points, &edit(json!({"op": "point", "series": 0, "index": 1, "x": 4.0, "y": -2.0})))
        .unwrap();
    apply(&mut points, &edit(json!({"op": "add_point", "series": 1}))).unwrap();
    apply(&mut points, &edit(json!({"op": "remove_point", "series": 0, "index": 0}))).unwrap();
    apply(&mut points, &edit(json!({"op": "series_name", "index": 1, "name": "Beta"}))).unwrap();
    let ChartData::Points(set) = &chart_of(&points).data else { panic!() };
    assert_eq!(set.series()[0].points(), &[[4.0, -2.0]]);
    assert_eq!(
        set.series()[1].points(),
        &[[5.0, 1.0], [6.0, 1.0]],
        "a new point steps past the last"
    );
    assert_eq!(set.series()[1].name, "Beta");

    apply(&mut points, &edit(json!({"op": "add_series", "name": "C"}))).unwrap();
    apply(&mut points, &edit(json!({"op": "remove_series", "index": 0}))).unwrap();
    let ChartData::Points(set) = &chart_of(&points).data else { panic!() };
    assert_eq!(set.colour_slots(), vec![1, 2]);

    refused(&mut points, json!({"op": "point", "series": 0, "index": 9, "x": 1.0, "y": 1.0}));
    refused(&mut points, json!({"op": "add_category", "name": "nope"}));
    refused(&mut points, json!({"op": "value", "series": 0, "category": 0, "value": 1.0}));
}

#[test]
fn the_chart_description_carries_the_data_and_its_gaps() {
    let mut bars = Widget::Chart(chart());
    apply(&mut bars, &edit(json!({"op": "value", "series": 0, "category": 1, "value": null})))
        .unwrap();
    let described = describe(&bars, None);
    assert_eq!(described["type"], "bar");
    assert_eq!(described["data"]["shape"], "categories");
    assert_eq!(described["data"]["categories"], json!(["Q1", "Q2", "Q3", "Q4"]));
    assert_eq!(described["data"]["series"][0]["values"], json!([12.0, null, 15.0, 24.0]));
    assert_eq!(
        describe(&Widget::Chart(scatter()), None)["data"]["series"][1]["points"],
        json!([[5.0, 1.0]])
    );
}

#[test]
fn an_edit_for_another_widget_is_refused_by_every_widget() {
    let mut grid = Widget::Table(table());
    refused(&mut grid, json!({"op": "add_card", "column": 1, "label": "x", "at": null}));
    let mut board = Widget::Kanban(kanban());
    refused(&mut board, json!({"op": "layout", "kind": "radial"}));
    let mut map = Widget::MindMap(mindmap());
    refused(&mut map, json!({"op": "gridlines", "on": true}));
    let mut bars = Widget::Chart(chart());
    refused(&mut bars, json!({"op": "board_title", "text": "x"}));
    assert!(serde_json::from_value::<WidgetEdit>(json!({"op": "explode"})).is_err());
}

// ---------------------------------------------------------------------------------------
// Through the document: every edit is a `set_kind`, so undo and redo are the board's own.
// ---------------------------------------------------------------------------------------

fn placed(board: &mut Board, widget: &Widget) -> vellum_doc::ItemId {
    board
        .add(NewItem::new(widget.encode().unwrap(), Placement::new(0.0, 0.0, 400.0, 240.0)))
        .unwrap()
}

#[test]
fn a_panel_edit_is_one_undo_step_and_a_no_op_is_none() {
    let mut board = Board::new();
    let original = Widget::Table(table());
    let id = placed(&mut board, &original);

    let done = apply_on_board(&mut board, id, &edit(json!({"op": "insert_row", "at": 3}))).unwrap();
    assert!(done.changed);
    assert_eq!(table_of(&read(&board, id).unwrap()).row_count(), 4);

    assert!(board.undo().unwrap());
    assert_eq!(read(&board, id).unwrap(), original, "one undo put the table back");
    assert!(board.redo().unwrap());
    assert_eq!(table_of(&read(&board, id).unwrap()).row_count(), 4);
    assert!(board.undo().unwrap());

    // A choice that was already the case writes nothing: the next undo removes the item
    // itself, which proves no empty step was recorded in between.
    let same =
        apply_on_board(&mut board, id, &edit(json!({"op": "header_rows", "count": 1}))).unwrap();
    assert!(!same.changed);
    assert!(board.undo().unwrap());
    assert!(board.item(id).is_err(), "the no-op left an undo step behind");
}

/// The caret's half: a session's keystrokes, its Tab growth and its ⌘⌫ all land inside the
/// one group the session holds, so ⌘Z after filling in a kanban column puts the whole column
/// back — native `move_caret_to_part`'s "walking a row with Tab is one undo step".
#[test]
fn a_caret_session_is_one_undo_step_however_much_it_changed() {
    let mut board = Board::new();
    let original = Widget::Kanban(kanban());
    let id = placed(&mut board, &original);
    let todo = kanban_of(&original).columns()[0].clone();
    let last = *todo.card_ids().last().unwrap();

    board.begin_undo_group().unwrap();
    for typed in ["Fold the branches!", "Fold the branches!!"] {
        assert!(write_part(&mut board, id, EditPart::KanbanCard(last), typed).unwrap());
    }
    let step = step_part(&mut board, id, EditPart::KanbanCard(last), false).unwrap().unwrap();
    assert!(step.grew);
    assert!(write_part(&mut board, id, step.part, "A new card").unwrap());
    let removed =
        remove_on_board(&mut board, id, EditPart::KanbanCard(todo.card_ids()[0])).unwrap();
    assert!(matches!(removed, Some(Removal::Removed { .. })));
    board.end_undo_group();

    let after = read(&board, id).unwrap();
    assert_eq!(kanban_of(&after).columns()[0].cards().len(), 3);
    assert_eq!(field(&after, step.part).as_deref(), Some("A new card"));

    assert!(board.undo().unwrap());
    assert_eq!(read(&board, id).unwrap(), original, "one ⌘Z undid the whole session");
}

#[test]
fn a_caret_write_into_a_part_that_has_gone_reports_it() {
    let mut board = Board::new();
    let map = Widget::MindMap(mindmap());
    let id = placed(&mut board, &map);
    let root = map_of(&map).map.root();
    let branch = map_of(&map).map.children(root)[0];
    let leaf = map_of(&map).map.children(branch)[0];

    assert_eq!(fold_on_board(&mut board, id, branch).unwrap(), Some(Fold::Folded(true)));
    assert_eq!(fold_on_board(&mut board, id, leaf).unwrap(), Some(Fold::Leaf));
    assert!(remove_on_board(&mut board, id, EditPart::MindMapNode(branch)).unwrap().is_some());
    assert!(!write_part(&mut board, id, EditPart::MindMapNode(leaf), "orphan").unwrap());
    // Writing what a field already says is not a commit.
    let before = board.item(id).unwrap().kind;
    assert!(write_part(&mut board, id, EditPart::MindMapNode(root), "Central idea").unwrap());
    assert_eq!(board.item(id).unwrap().kind, before);
}

/// The caret opens its session's group before a structural change it may then decline (a
/// refused ⌘⌫, a Tab with nowhere to go), and the panel wraps every edit — no-ops included —
/// in `crate::edit::grouped`. Both lean on this: a group that saw no commit records no undo
/// step, so the next ⌘Z still undoes the last real change.
#[test]
fn an_undo_group_that_wrote_nothing_records_no_step() {
    let mut board = Board::new();
    let original = Widget::Table(table());
    let id = placed(&mut board, &original);
    let done = apply_on_board(&mut board, id, &edit(json!({"op": "insert_row", "at": 3}))).unwrap();
    assert!(done.changed);

    board.begin_undo_group().unwrap();
    let same =
        apply_on_board(&mut board, id, &edit(json!({"op": "header_rows", "count": 1}))).unwrap();
    assert!(!same.changed);
    board.end_undo_group();

    assert!(board.undo().unwrap());
    assert_eq!(
        read(&board, id).unwrap(),
        original,
        "the empty group swallowed the undo of the row"
    );
    assert!(board.undo().unwrap());
    assert!(board.item(id).is_err());
}

/// A table rule dragged between two columns is two widths — the one before the rule takes
/// what the one after gives — written as one change: one commit, one ⌘Z, and nothing at all
/// when either half is refused.
#[test]
fn several_edits_land_together_or_not_at_all() {
    let mut board = Board::new();
    let original = Widget::Table(table());
    let id = placed(&mut board, &original);

    let both = [
        edit(json!({"op": "column_width", "col": 0, "width": 140.0})),
        edit(json!({"op": "column_width", "col": 1, "width": 60.0})),
    ];
    let done = apply_all_on_board(&mut board, id, &both).unwrap();
    assert!(done.changed);
    let widths: Vec<Option<f64>> = table_of(&read(&board, id).unwrap())
        .columns()
        .iter()
        .map(|column| match column.sizing {
            vellum_table::Sizing::Fixed(width) => Some(width),
            _ => None,
        })
        .collect();
    assert_eq!(widths, vec![Some(140.0), Some(60.0), None]);
    assert!(board.undo().unwrap());
    assert_eq!(read(&board, id).unwrap(), original, "one undo took both widths back");

    let half_bad = [
        edit(json!({"op": "column_width", "col": 0, "width": 140.0})),
        edit(json!({"op": "column_width", "col": 9, "width": 60.0})),
    ];
    assert!(apply_all_on_board(&mut board, id, &half_bad).is_err());
    assert_eq!(read(&board, id).unwrap(), original, "the first half was written anyway");
    assert!(board.undo().unwrap());
    assert!(board.item(id).is_err(), "a refused pair left an undo step behind");
}

/// The panel stamps every edit with the item it was aimed at, `"scene"`, and `panel.rs` reads
/// that stamp off the same JSON before parsing the edit. So an edit has to accept the extra
/// field — and a number where a count belongs has to be refused rather than rounded.
#[test]
fn an_edit_carries_the_panels_stamp_and_refuses_a_fraction() {
    assert_eq!(
        edit(json!({"op": "insert_row", "at": 2, "scene": 7})),
        WidgetEdit::InsertRow { at: 2 }
    );
    assert_eq!(
        edit(json!({"op": "wip_limit", "column": 3, "limit": null, "scene": 7})),
        WidgetEdit::WipLimit { column: 3, limit: None }
    );
    assert_eq!(
        edit(json!({"op": "value", "series": 0, "category": 1, "value": null})),
        WidgetEdit::Value { series: 0, category: 1, value: None }
    );
    assert!(serde_json::from_value::<WidgetEdit>(json!({"op": "insert_row", "at": 2.5})).is_err());
    assert!(serde_json::from_value::<WidgetEdit>(json!({"op": "no_such_edit"})).is_err());
}

/// Italic is a cell format like bold, in the browser too. The panel once refused it there:
/// the tab's engine had no italic face, and an italic run panicked cosmic-text and stopped the
/// board. `vellum-text` now draws a synthetic slant where a family has none
/// (`an_italic_run_in_the_browsers_engine_shapes_instead_of_crashing`), so the refusal is gone,
/// and this pins that on, off and clear all reach the cell, and that a choice already made is
/// not a second undo step.
#[test]
fn italic_is_a_cell_format_like_bold() {
    let mut board = Board::new();
    let id = placed(&mut board, &Widget::Table(table()));
    let set = |value: Value| {
        edit(json!({"op": "cell_style", "row": 0, "col": 0, "key": "italic", "value": value}))
    };
    let changed = |board: &mut Board, value: Value| {
        apply_on_board(board, id, &set(value)).map(|applied| applied.changed)
    };
    assert_eq!(changed(&mut board, json!(true)), Ok(true));
    assert_eq!(changed(&mut board, json!(true)), Ok(false), "already italic");
    assert_eq!(changed(&mut board, json!(false)), Ok(true));
    assert!(changed(&mut board, Value::Null).is_ok(), "clearing is allowed");
}

// --- Link cards filling themselves in (`caret/links.rs`) -------------------------------------

fn card(mode: vellum_doc::CardMode) -> ItemKind {
    ItemKind::LinkPreview {
        title: None,
        url: Some("https://example.com/a".to_owned()),
        description: None,
        thumbnail: None,
        provider: vellum_link::provider_for("https://example.com/a"),
        favicon: None,
        mode,
    }
}

const HASH: &str = "4f0c8b9a7e6d5c4b3a291807f6e5d4c3b2a19087f6e5d4c3b2a19087f6e5d4c3";

/// Native's `poll_visible_link_previews` test: a card wants filling while it lacks a title or
/// an icon, or a picture its mode draws, and the mode's image flag rides along.
#[test]
fn a_card_wants_what_it_lacks_and_nothing_else() {
    use vellum_doc::CardMode;
    assert_eq!(links::wants(&card(CardMode::Card)), Some(("https://example.com/a", true)));
    assert_eq!(links::wants(&card(CardMode::Link)), Some(("https://example.com/a", false)));

    let named = |mode, thumbnail: Option<&str>| match card(mode) {
        ItemKind::LinkPreview { url, description, provider, .. } => ItemKind::LinkPreview {
            title: Some("A".to_owned()),
            url,
            description,
            thumbnail: thumbnail.map(str::to_owned),
            provider,
            favicon: Some(HASH.to_owned()),
            mode,
        },
        _ => unreachable!(),
    };
    // A title and an icon are everything a row-mode card draws.
    assert_eq!(links::wants(&named(CardMode::Link, None)), None);
    // Large draws a picture, so a card without one still wants filling, picture and all.
    assert_eq!(links::wants(&named(CardMode::Large, None)), Some(("https://example.com/a", true)));
    assert_eq!(links::wants(&named(CardMode::Large, Some(HASH))), None);

    // Not a web page, or not a card: nothing to ask for.
    let mail = match card(CardMode::Card) {
        ItemKind::LinkPreview {
            title, description, thumbnail, provider, favicon, mode, ..
        } => ItemKind::LinkPreview {
            title,
            url: Some("mailto:someone@example.com".to_owned()),
            description,
            thumbnail,
            provider,
            favicon,
            mode,
        },
        _ => unreachable!(),
    };
    assert_eq!(links::wants(&mail), None);
    assert_eq!(
        links::wants(&ItemKind::Sticky {
            text: vellum_doc::StyledText::plain("x"),
            background: None
        }),
        None
    );
}

/// Native's `apply_link_fetches` fold: field by field, gaps only, and never a field that cannot
/// be shown.
#[test]
fn an_answer_fills_gaps_and_takes_nothing_over() {
    use vellum_doc::CardMode;
    let fetched = links::Fetched {
        doc: "1@1".to_owned(),
        url: "https://example.com/a".to_owned(),
        title: Some("  The page  ".to_owned()),
        description: Some("   ".to_owned()),
        provider: Some("Other".to_owned()),
        thumbnail: Some(HASH.to_owned()),
        favicon: Some("not a hash".to_owned()),
    };
    let Some(ItemKind::LinkPreview {
        title, description, thumbnail, provider, favicon, mode, ..
    }) = links::filled(&card(CardMode::Card), &fetched)
    else {
        panic!("the card was not filled");
    };
    assert_eq!(title.as_deref(), Some("The page"), "trimmed");
    assert_eq!(description, None, "blank words are no words");
    assert_eq!(provider.as_deref(), Some("Example"), "the host's name is kept, not replaced");
    assert_eq!(thumbnail.as_deref(), Some(HASH));
    assert_eq!(favicon, None, "a malformed hash is not written");
    assert_eq!(mode, CardMode::Card);

    // A second answer for a card that has everything it can take writes nothing.
    let full = links::filled(&card(CardMode::Card), &fetched).unwrap();
    assert_eq!(links::filled(&full, &fetched), None);

    // An answer for another address, or for something that is not a card, is dropped.
    let elsewhere = links::Fetched { url: "https://example.com/b".to_owned(), ..fetched.clone() };
    assert_eq!(links::filled(&card(CardMode::Card), &elsewhere), None);
    let sticky = ItemKind::Sticky { text: vellum_doc::StyledText::plain("x"), background: None };
    assert_eq!(links::filled(&sticky, &fetched), None);
}

/// The page hands answers on as JSON. Missing fields are absent, not errors, because the route
/// may half-succeed.
#[test]
fn an_answer_reads_with_fields_missing() {
    let answers: Vec<links::Fetched> = serde_json::from_str(
        r#"[{"doc":"3@9","url":"https://example.com/a","title":"T","favicon":null}]"#,
    )
    .unwrap();
    assert_eq!(answers.len(), 1);
    assert_eq!(answers[0].title.as_deref(), Some("T"));
    assert_eq!(answers[0].thumbnail, None);
    assert!(links::is_blob_hash(HASH));
    assert!(!links::is_blob_hash(&HASH[1..]));
    assert!(!links::is_blob_hash(&format!("{}g", &HASH[1..])));
}

/// The whole round trip on a real board: one fill is one undo step, and the doc id the page
/// carries finds the card.
#[test]
fn a_fill_on_a_board_is_one_undo_step() {
    use vellum_doc::CardMode;
    let mut board = Board::new();
    let id = board
        .add(NewItem::new(card(CardMode::Card), Placement::new(0.0, 0.0, 250.0, 190.0)))
        .unwrap();
    let fetched = links::Fetched {
        doc: id.to_string(),
        url: "https://example.com/a".to_owned(),
        title: Some("The page".to_owned()),
        ..links::Fetched::default()
    };
    let doc: vellum_doc::ItemId = fetched.doc.parse().unwrap();
    assert_eq!(doc, id, "the page's text names the card");
    let next = links::filled(&board.item(doc).unwrap().kind, &fetched).unwrap();
    board.begin_undo_group().unwrap();
    board.set_kind(doc, next).unwrap();
    board.end_undo_group();
    assert!(
        matches!(&board.item(id).unwrap().kind, ItemKind::LinkPreview { title: Some(t), .. } if t == "The page")
    );
    assert!(board.undo().unwrap());
    assert!(matches!(&board.item(id).unwrap().kind, ItemKind::LinkPreview { title: None, .. }));
}
