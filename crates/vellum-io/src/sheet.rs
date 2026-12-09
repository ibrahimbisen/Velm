//! The spreadsheet export: one row per item, the desktop's columns.
//!
//! `vellum_app::actions::export_csv` is the specification — header, column order, number
//! formatting and quoting — and this is that function over a [`Projection`], so a board
//! exported from a tab opens in a spreadsheet exactly as one exported from the Mac does.
//! The browser used to write `vellum-export`'s Miro-shaped CSV here instead, under a comment
//! claiming the desktop did too; it never has.
//!
//! Rows are in paint order, back to front. The desktop sorts by `z` with a stable sort over a
//! hash map, so two items at the same `z` land in hash order there; here the scene id breaks
//! the tie, so the same board always writes the same file.

use vellum_project::project::{Projected, Projection};

/// The header row, exactly as the desktop writes it.
pub const HEADER: &str = "kind,x,y,width,height,rotation,text\n";

/// The whole board as CSV text.
pub fn spreadsheet(projection: &Projection) -> String {
    spreadsheet_where(projection, |_| true)
}

/// The items `keep` answers `true` for, as CSV text — an export of a selection.
///
/// The desktop has no selection scope for a spreadsheet (its export is always the whole
/// board); the browser's export dialog offers one scope for every format, and a CSV of
/// "the selection" that quietly held the whole board would be the surprise. The rows that
/// are written are the desktop's rows exactly; only which items is the caller's.
pub fn spreadsheet_where(
    projection: &Projection,
    keep: impl Fn(vellum_scene::ItemId) -> bool,
) -> String {
    let mut ordered: Vec<(i32, vellum_scene::ItemId, &Projected)> = projection
        .iter()
        .filter(|(id, _)| keep(**id))
        .map(|(id, projected)| (projected.z, *id, projected))
        .collect();
    ordered.sort_by_key(|(z, id, _)| (*z, *id));

    let mut out = String::from(HEADER);
    for (_, _, projected) in ordered {
        out.push_str(&row(projected));
    }
    out
}

/// One item's row, newline included.
fn row(projected: &Projected) -> String {
    let placement = projected.item.placement;
    let (width, height) = placement.scaled_size();
    let text = projected
        .item
        .kind
        .text()
        .map(vellum_doc::StyledText::to_plain)
        .unwrap_or_default();
    format!(
        "{},{:.2},{:.2},{:.2},{:.2},{:.2},{}\n",
        projected.item.kind.tag(),
        placement.x,
        placement.y,
        width,
        height,
        placement.rotation,
        field(&text)
    )
}

/// One text cell: line breaks flattened to spaces, quoted when it holds a comma or a quote.
///
/// The desktop's `csv_field`, character for character. Flattening rather than quoting a
/// newline is its choice — a row per item survives `grep` and a naive line reader.
pub fn field(value: &str) -> String {
    let flattened = value.replace(['\n', '\r'], " ");
    if flattened.contains([',', '"']) {
        format!("\"{}\"", flattened.replace('"', "\"\""))
    } else {
        flattened
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vellum_doc::{Board, ItemKind, NewItem, Placement, StyledText};

    fn projection_of(board: &Board) -> Projection {
        let mut projection = Projection::new();
        projection.rebuild(board).expect("projecting");
        projection
    }

    #[test]
    fn fields_are_flattened_and_quoted_like_the_desktop() {
        assert_eq!(field("plain"), "plain");
        assert_eq!(field("two\nlines\r\nhere"), "two lines  here");
        assert_eq!(field("a, b"), "\"a, b\"");
        assert_eq!(field("say \"hi\""), "\"say \"\"hi\"\"\"");
        assert_eq!(field(""), "");
    }

    #[test]
    fn a_board_is_one_row_per_item_in_paint_order() {
        let mut board = Board::new();
        let frame = board
            .add(NewItem::new(
                ItemKind::Frame {
                    title: StyledText::from("Bay"),
                    order: None,
                    speaker_notes: None,
                },
                Placement::new(0.0, 0.0, 800.0, 600.0),
            ))
            .expect("frame");
        let mut placement = Placement::new(10.5, -20.25, 100.0, 50.0);
        placement.scale = 2.0;
        placement.rotation = 15.0;
        board
            .add(
                NewItem::new(
                    ItemKind::Sticky {
                        text: StyledText::from("Hello, \"world\"\nagain"),
                        background: None,
                    },
                    placement,
                )
                .with_parent(frame),
            )
            .expect("sticky");

        let csv = spreadsheet(&projection_of(&board));
        let lines: Vec<&str> = csv.lines().collect();
        assert_eq!(lines[0], HEADER.trim_end());
        assert_eq!(lines.len(), 3, "{csv}");
        assert_eq!(lines[1], "frame,0.00,0.00,800.00,600.00,0.00,Bay");
        assert_eq!(
            lines[2],
            "sticky,10.50,-20.25,200.00,100.00,15.00,\"Hello, \"\"world\"\" again\""
        );
    }

    #[test]
    fn an_empty_board_is_just_the_header() {
        assert_eq!(spreadsheet(&projection_of(&Board::new())), HEADER);
    }

    #[test]
    fn a_selection_writes_only_its_own_rows_in_the_same_format() {
        let mut board = Board::new();
        board
            .add(NewItem::new(
                ItemKind::Text {
                    text: StyledText::from("kept"),
                },
                Placement::new(10.0, 20.0, 100.0, 40.0),
            ))
            .expect("kept");
        board
            .add(NewItem::new(
                ItemKind::Text {
                    text: StyledText::from("left out"),
                },
                Placement::new(500.0, 20.0, 100.0, 40.0),
            ))
            .expect("left out");
        let projection = projection_of(&board);
        let kept: Vec<vellum_scene::ItemId> = projection
            .iter()
            .filter(|(_, p)| {
                p.item.kind.text().map(StyledText::to_plain).as_deref() == Some("kept")
            })
            .map(|(id, _)| *id)
            .collect();
        let csv = spreadsheet_where(&projection, |id| kept.contains(&id));
        assert_eq!(
            csv,
            format!("{HEADER}text,10.00,20.00,100.00,40.00,0.00,kept\n")
        );
        assert_eq!(
            spreadsheet(&projection).lines().count(),
            3,
            "the whole board is still whole"
        );
    }
}
