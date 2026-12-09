//! The shape picker's contents: every catalogue shape, its name, its group and its icon.
//!
//! `vellum_ui::tool`'s `shape_label`, `ShapeGroup` and `SHAPE_SHORTCUTS`, and
//! `vellum_ui::toolbar`'s search rule, restated for a crate that cannot depend on the
//! desktop's `egui` chrome. The **shapes themselves** are not restated: the list is
//! [`vellum_shapes::CATALOGUE`] and each icon is drawn from [`Shape::outline`], the same
//! geometry the board fills, so the picker cannot offer a shape the board draws differently.
//!
//! # Two deliberate quirks, both the desktop's
//!
//! - The flowchart *merge* symbol is `RegularPolygon { sides: 3, rotation_deg: 90 }`, which
//!   `ShapeGroup::contains` does not list as a flowchart variant and `shape_label` names
//!   "Triangle". So on the desktop it sits in **Basic**, as a second, downward "Triangle".
//!   Reproduced as-is: the two clients should offer the same picker, and the fix belongs in
//!   `vellum_ui` (and then here), not in one of them.
//! - The desktop's *Apply colours* control and *My shapes* section are left out. The first
//!   is read by nothing — `ActiveState::place` never applies `ShapeColors` — and the second
//!   answers every press with "Custom SVG shapes need an SVG parser the app does not carry
//!   yet". Both would be controls that describe a gesture nobody can perform.

use vellum_shapes::{ArrowForm, Direction, Segment, Shape};

/// The bare keys that pick a shape and arm the shape tool: `vellum_ui::tool::SHAPE_SHORTCUTS`.
pub const SHORTCUTS: [(char, Shape); 2] = [('r', Shape::Rectangle), ('o', Shape::Ellipse)];

/// Where a shape belongs in the picker. `vellum_ui::ShapeGroup`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Group {
    Basic,
    Flowchart,
}

impl Group {
    pub const ALL: [Self; 2] = [Self::Basic, Self::Flowchart];

    /// The id the page groups the tiles by.
    #[must_use]
    pub const fn id(self) -> &'static str {
        match self {
            Self::Basic => "basic",
            Self::Flowchart => "flowchart",
        }
    }

    #[must_use]
    pub const fn title(self) -> &'static str {
        match self {
            Self::Basic => "Basic",
            Self::Flowchart => "Flowchart",
        }
    }

    /// `ShapeGroup::contains`, arm for arm.
    #[must_use]
    pub const fn contains(self, shape: Shape) -> bool {
        let flowchart = matches!(
            shape,
            Shape::Terminator
                | Shape::Document { .. }
                | Shape::MultiDocument { .. }
                | Shape::ManualInput { .. }
                | Shape::ManualOperation { .. }
                | Shape::PredefinedProcess { .. }
                | Shape::InternalStorage { .. }
                | Shape::DirectData { .. }
                | Shape::StoredData { .. }
                | Shape::Delay
                | Shape::Display { .. }
                | Shape::Or
                | Shape::SummingJunction
                | Shape::OffPageConnector { .. }
                | Shape::Database { .. }
        );
        matches!(self, Self::Flowchart) == flowchart
    }

    /// The group a shape is shown under.
    #[must_use]
    pub const fn of(shape: Shape) -> Self {
        if Self::Flowchart.contains(shape) { Self::Flowchart } else { Self::Basic }
    }
}

/// A shape's display name. `vellum_ui::tool::shape_label`, arm for arm.
#[must_use]
pub const fn label(shape: Shape) -> &'static str {
    match shape {
        Shape::Rectangle => "Rectangle",
        Shape::RoundedRectangle { .. } => "Rounded rectangle",
        Shape::Ellipse => "Ellipse",
        Shape::RegularPolygon { sides: 3, .. } => "Triangle",
        Shape::RegularPolygon { sides: 5, .. } => "Pentagon",
        Shape::RegularPolygon { sides: 6, .. } => "Hexagon",
        Shape::RegularPolygon { sides: 8, .. } => "Octagon",
        Shape::RegularPolygon { .. } => "Polygon",
        Shape::RightTriangle => "Right triangle",
        Shape::Diamond => "Diamond",
        Shape::Parallelogram { .. } => "Parallelogram",
        Shape::Trapezoid { .. } => "Trapezoid",
        Shape::Star { .. } => "Star",
        Shape::Cross { .. } => "Cross",
        Shape::Arrow { form: ArrowForm::Simple, direction: Direction::Up, .. } => "Arrow up",
        Shape::Arrow { form: ArrowForm::Simple, .. } => "Arrow",
        Shape::Arrow { form: ArrowForm::Double, .. } => "Double arrow",
        Shape::Arrow { form: ArrowForm::Chevron, .. } => "Chevron",
        Shape::Arrow { form: ArrowForm::Notched, .. } => "Notched arrow",
        Shape::Arrow { form: ArrowForm::Bent, .. } => "Bent arrow",
        Shape::SpeechBubble { .. } => "Speech bubble",
        Shape::Cylinder { .. } => "Cylinder",
        Shape::Cloud => "Cloud",
        Shape::Heart => "Heart",
        Shape::Arc { .. } => "Arc",
        Shape::Wedge { .. } => "Wedge",
        Shape::Terminator => "Terminator",
        Shape::Document { .. } => "Document",
        Shape::MultiDocument { .. } => "Multi-document",
        Shape::ManualInput { .. } => "Manual input",
        Shape::ManualOperation { .. } => "Manual operation",
        Shape::PredefinedProcess { .. } => "Predefined process",
        Shape::InternalStorage { .. } => "Internal storage",
        Shape::DirectData { .. } => "Direct data",
        Shape::StoredData { .. } => "Stored data",
        Shape::Delay => "Delay",
        Shape::Display { .. } => "Display",
        Shape::Or => "Or",
        Shape::SummingJunction => "Summing junction",
        Shape::OffPageConnector { .. } => "Off-page connector",
        Shape::Database { .. } => "Database",
    }
}

/// Whether a shape's name matches the picker's search: `toolbar::matches` — trimmed,
/// case-insensitive substring on the label, and an empty query matches everything.
#[must_use]
pub fn matches(shape: Shape, query: &str) -> bool {
    let query = query.trim();
    query.is_empty() || label(shape).to_lowercase().contains(&query.to_lowercase())
}

/// The shape at a catalogue index, or `None`.
#[must_use]
pub fn at(index: usize) -> Option<Shape> {
    vellum_shapes::CATALOGUE.get(index).copied()
}

/// A shape's catalogue index. The first match, so the downward merge triangle and the
/// upward one — different values — each find their own entry.
#[must_use]
pub fn index_of(shape: Shape) -> Option<usize> {
    vellum_shapes::CATALOGUE.iter().position(|entry| *entry == shape)
}

/// The key that picks a shape, upper-cased for a tooltip, if it has one.
#[must_use]
pub fn key_of(shape: Shape) -> Option<char> {
    SHORTCUTS.iter().find(|(_, s)| *s == shape).map(|(key, _)| key.to_ascii_uppercase())
}

/// The shape a bare key picks.
#[must_use]
pub fn for_key(key: char) -> Option<Shape> {
    let key = key.to_ascii_lowercase();
    SHORTCUTS.iter().find(|(k, _)| *k == key).map(|(_, shape)| *shape)
}

/// The document's token for a shape: `vellum_app::shapes::encode`, which is
/// `serde_json::to_string`. A plain data enum cannot fail to encode; if it ever did, the
/// rectangle's token is stored rather than nothing, as there.
#[must_use]
pub fn token(shape: Shape) -> String {
    serde_json::to_string(&shape).unwrap_or_else(|error| {
        log::warn!("velm tools: a shape would not encode ({error}); storing a rectangle");
        "\"Rectangle\"".to_owned()
    })
}

/// The icon: the shape's outline as SVG path data in a `size`-square box.
///
/// Straight from [`Shape::outline`] at a square aspect — the silhouette as closed sub-paths,
/// then the interior details (a predefined process's bars, a cylinder's rim) as open ones,
/// which is the order and the split `toolbar::paint_shape` draws them in. Curves stay curves.
#[must_use]
pub fn svg_path(shape: Shape, size: f32) -> String {
    let outline = shape.outline(1.0);
    let mut out = String::new();
    let at = |point: vellum_shapes::Point| (point.x * size, point.y * size);
    let mut push = |text: String| {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(&text);
    };
    for contour in outline.contours.iter().chain(outline.details.iter()) {
        let (x, y) = at(contour.start);
        push(format!("M{x:.2} {y:.2}"));
        for segment in &contour.segments {
            push(match *segment {
                Segment::Line { to } => {
                    let (x, y) = at(to);
                    format!("L{x:.2} {y:.2}")
                }
                Segment::Quadratic { ctrl, to } => {
                    let ((cx, cy), (x, y)) = (at(ctrl), at(to));
                    format!("Q{cx:.2} {cy:.2} {x:.2} {y:.2}")
                }
                Segment::Cubic { ctrl1, ctrl2, to } => {
                    let ((ax, ay), (bx, by), (x, y)) = (at(ctrl1), at(ctrl2), at(to));
                    format!("C{ax:.2} {ay:.2} {bx:.2} {by:.2} {x:.2} {y:.2}")
                }
            });
        }
        if contour.closed {
            push("Z".to_owned());
        }
    }
    out
}

/// The whole picker as JSON, for the page: one entry per catalogue shape, in catalogue order.
///
/// `[{"index":0,"label":"Rectangle","group":"basic","key":"R","path":"M0 0 …"}, …]`. The page
/// groups by `group` in [`Group::ALL`]'s order and filters with the same rule as
/// [`matches`] — a substring of `label`, case-folded.
#[must_use]
pub fn json(icon_size: f32) -> String {
    let entries: Vec<serde_json::Value> = vellum_shapes::CATALOGUE
        .iter()
        .enumerate()
        .map(|(index, shape)| {
            serde_json::json!({
                "index": index,
                "label": label(*shape),
                "group": Group::of(*shape).id(),
                "key": key_of(*shape).map(String::from),
                "path": svg_path(*shape, icon_size),
            })
        })
        .collect();
    serde_json::Value::Array(entries).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Forty-one shapes, every one reachable, every one named.
    #[test]
    fn every_catalogue_shape_has_a_label_a_group_and_an_icon() {
        assert_eq!(vellum_shapes::CATALOGUE.len(), 41);
        for (index, shape) in vellum_shapes::CATALOGUE.iter().enumerate() {
            assert!(!label(*shape).is_empty());
            assert_eq!(at(index), Some(*shape));
            let path = svg_path(*shape, 20.0);
            assert!(path.starts_with('M'), "{} has no icon: {path}", label(*shape));
            assert!(path.contains('Z'), "{} has no closed silhouette", label(*shape));
        }
        assert_eq!(at(41), None);
    }

    /// The desktop's split: fifteen flowchart symbols, and everything else — including the
    /// downward merge triangle, which `ShapeGroup::contains` does not list — under Basic.
    #[test]
    fn the_groups_are_the_desktops() {
        let flowchart = vellum_shapes::CATALOGUE
            .iter()
            .filter(|shape| Group::of(**shape) == Group::Flowchart)
            .count();
        assert_eq!(flowchart, 15);
        assert_eq!(Group::of(Shape::flowchart_merge()), Group::Basic);
        assert_eq!(label(Shape::flowchart_merge()), "Triangle");
        assert_eq!(Group::of(Shape::Terminator), Group::Flowchart);
        assert_eq!(Group::of(Shape::Rectangle), Group::Basic);
        assert_eq!(Group::ALL.map(Group::title), ["Basic", "Flowchart"]);
    }

    /// A plain substring, case-folded and trimmed — so "rect" also finds "Di*rect* data",
    /// exactly as the desktop's picker does.
    #[test]
    fn search_is_a_case_insensitive_substring_of_the_name() {
        let found = |query: &str| -> Vec<&str> {
            vellum_shapes::CATALOGUE
                .iter()
                .filter(|shape| matches(**shape, query))
                .map(|shape| label(*shape))
                .collect()
        };
        assert_eq!(found(" RECT "), ["Rectangle", "Rounded rectangle", "Direct data"]);
        assert_eq!(found("rectangle"), ["Rectangle", "Rounded rectangle"]);
        assert!(matches(Shape::Heart, ""));
        assert!(!vellum_shapes::CATALOGUE.iter().any(|shape| matches(*shape, "zebra")));
    }

    #[test]
    fn r_and_o_pick_the_rectangle_and_the_ellipse() {
        assert_eq!(for_key('r'), Some(Shape::Rectangle));
        assert_eq!(for_key('O'), Some(Shape::Ellipse));
        assert_eq!(for_key('s'), None, "S is the shape tool itself, not a shape");
        assert_eq!(key_of(Shape::Ellipse), Some('O'));
        assert_eq!(key_of(Shape::Heart), None);
    }

    /// The token is the desktop's `serde_json` form, and it decodes back to the same shape —
    /// which is what `shapes.rs` on this side and `vellum_app::shapes::decode` both read.
    #[test]
    fn tokens_round_trip_through_the_document_format() {
        assert_eq!(token(Shape::Rectangle), "\"Rectangle\"");
        for shape in vellum_shapes::CATALOGUE {
            let back: Result<Shape, _> = serde_json::from_str(&token(*shape));
            assert_eq!(back.ok(), Some(*shape));
            assert_eq!(index_of(*shape).and_then(at), Some(*shape));
        }
    }

    #[test]
    fn the_page_gets_one_entry_per_shape() {
        let parsed: Result<serde_json::Value, _> = serde_json::from_str(&json(20.0));
        let Ok(serde_json::Value::Array(entries)) = parsed else { panic!("not a JSON array") };
        assert_eq!(entries.len(), 41);
        assert_eq!(entries[0]["label"], "Rectangle");
        assert_eq!(entries[0]["key"], "R");
        assert_eq!(entries[25]["group"], "flowchart");
        assert!(entries[40]["path"].as_str().is_some_and(|path| path.starts_with('M')));
    }
}
