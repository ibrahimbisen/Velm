//! The drawing tools' presets: the pen, the marker, the highlighter and the eraser.
//!
//! `vellum_ui::tool`'s `PenKind`, `PenPreset` and `EraserMode`, and the numbers in them, are
//! the specification. That crate is the desktop's `egui` chrome and does not build for this
//! target, so the types are restated here — values, labels, hints and rules unchanged — with
//! the source named on each, and the tests below hold every number to it.
//!
//! What the flyouts choose is a property of the **next** stroke, never of an existing one:
//! recolouring a drawn stroke is the selection bar's job (`style.rs`). So a preset lives on
//! the tool state and is read at the press, exactly as the desktop reads `Shell::pen()` when
//! it commits a stroke.
//!
//! The eraser has no width of its own. Its radius is the pen's width, floored at
//! [`ERASER_MIN_RADIUS`] — `vellum_app`'s rule, *one number, one control* — so the eraser's
//! *Size* row and the pen's *Width* row are the same five tiles setting the same value.

use vellum_doc::Color;

/// The board's default ink, `#1A1D1F`: `vellum_ui::color::INK`, the colour a stroke takes
/// before anyone picks one. It is also the last swatch of the neutral row, so the default is a
/// choice the flyout can show as chosen.
pub const INK: Color = Color::rgb(0x1A, 0x1D, 0x1F);

/// The smallest eraser reach, in world units: `vellum_app::actions::ERASER_MIN_RADIUS`.
pub const ERASER_MIN_RADIUS: f64 = 6.0;

/// How a freehand stroke is laid down. `vellum_ui::PenKind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PenKind {
    /// Opaque.
    #[default]
    Pen,
    /// Opaque and thick.
    Marker,
    /// Translucent.
    Highlighter,
}

impl PenKind {
    pub const ALL: [Self; 3] = [Self::Pen, Self::Marker, Self::Highlighter];

    /// The id the page uses for it.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Pen => "pen",
            Self::Marker => "marker",
            Self::Highlighter => "highlighter",
        }
    }

    #[must_use]
    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.name() == name)
    }

    /// The flyout's label. `PenKind::label`.
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Pen => "Pen",
            Self::Marker => "Marker",
            Self::Highlighter => "Highlighter",
        }
    }

    /// Stroke alpha. A highlighter that is not translucent is a marker.
    #[must_use]
    pub const fn default_alpha(self) -> u8 {
        match self {
            Self::Pen | Self::Marker => 0xFF,
            Self::Highlighter => 0x66,
        }
    }

    /// The width a kind starts at, in world units.
    #[must_use]
    pub const fn default_width(self) -> f32 {
        match self {
            Self::Pen => 4.0,
            Self::Marker => 10.0,
            Self::Highlighter => 24.0,
        }
    }
}

/// The pen's current settings, as its flyout shows them. `vellum_ui::PenPreset`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PenPreset {
    pub kind: PenKind,
    /// Stroke width in world units.
    pub width: f32,
    /// The colour as chosen, opaque. The kind's translucency is folded in by
    /// [`PenPreset::stroke_color`], not stored here.
    pub color: Color,
}

impl PenPreset {
    /// The five widths the flyout offers — the pen's *Width* and the eraser's *Size*.
    pub const WIDTHS: [f32; 5] = [2.0, 4.0, 8.0, 16.0, 28.0];

    #[must_use]
    pub const fn new(kind: PenKind, color: Color) -> Self {
        Self { kind, width: kind.default_width(), color }
    }

    /// The colour a stroke is actually written in, with the kind's alpha folded in.
    #[must_use]
    pub const fn stroke_color(self) -> Color {
        Color { a: self.kind.default_alpha(), ..self.color }
    }

    /// Switching kind re-derives the width, because the widths that suit a pen and a
    /// highlighter do not overlap.
    #[must_use]
    pub const fn with_kind(self, kind: PenKind) -> Self {
        Self { kind, width: kind.default_width(), color: self.color }
    }

    /// The eraser's reach for this width, in world units.
    #[must_use]
    pub fn eraser_radius(self) -> f64 {
        f64::from(self.width).max(ERASER_MIN_RADIUS)
    }
}

impl Default for PenPreset {
    fn default() -> Self {
        Self::new(PenKind::Pen, INK)
    }
}

/// Whether `width` is one of the offered steps. The page can send anything; a width the
/// flyout does not offer would be a state the flyout could not show.
#[must_use]
pub fn is_offered_width(width: f32) -> bool {
    PenPreset::WIDTHS.iter().any(|offered| (offered - width).abs() < f32::EPSILON)
}

/// The radius of the dot a width tile draws, in CSS pixels: `toolbar::width_tile`'s
/// `(width * 0.4).clamp(1.5, 10.0)`, so the widest still fits its tile.
#[must_use]
pub fn dot_radius(width: f32) -> f32 {
    (width * 0.4).clamp(1.5, 10.0)
}

/// What the eraser takes. `vellum_ui::EraserMode`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum EraserMode {
    /// Cuts the parts of ink strokes it passes over, splitting rather than deleting.
    #[default]
    Stroke,
    /// Removes whole items. Locked items survive it.
    Object,
}

impl EraserMode {
    pub const ALL: [Self; 2] = [Self::Stroke, Self::Object];

    /// The id the page uses for it.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Stroke => "strokes",
            Self::Object => "objects",
        }
    }

    #[must_use]
    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|mode| mode.name() == name)
    }

    /// The segmented control's label.
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Stroke => "Strokes",
            Self::Object => "Objects",
        }
    }

    /// What the flyout says under the toggle, so the mode explains itself in place.
    #[must_use]
    pub const fn hint(self) -> &'static str {
        match self {
            Self::Stroke => "Cuts through drawings. Hold ⇧ to take whole objects.",
            Self::Object => "Removes whole items; locked ones survive. Hold ⇧ to cut strokes.",
        }
    }

    /// The mode a dab actually runs in, given whether ⇧ is held.
    #[must_use]
    pub const fn with_shift(self, shift: bool) -> Self {
        match (self, shift) {
            (Self::Stroke, false) | (Self::Object, true) => Self::Stroke,
            (Self::Object, false) | (Self::Stroke, true) => Self::Object,
        }
    }
}

/// A six-digit hex colour from the page — `#rrggbb` or `rrggbb`, either case — opaque.
///
/// Six digits and nothing else, the rule `style.rs`'s wire follows: alpha belongs to the
/// pen kind here, so an eight-digit value would be a second place to say it.
#[must_use]
pub fn parse_hex(text: &str) -> Option<Color> {
    let digits = text.trim();
    let digits = digits.strip_prefix('#').unwrap_or(digits);
    if digits.len() != 6 || !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let channel =
        |at: usize| digits.get(at..at + 2).and_then(|pair| u8::from_str_radix(pair, 16).ok());
    Some(Color::rgb(channel(0)?, channel(2)?, channel(4)?))
}

/// A colour as the page's `#rrggbb`, lower case, alpha dropped.
#[must_use]
pub fn hex(color: Color) -> String {
    format!("#{:02x}{:02x}{:02x}", color.r, color.g, color.b)
}

/// The pickers' fixed contents, as JSON — what `velm_tool_catalogue` hands the page so it can
/// build the flyouts without spelling a word of them:
/// `{"pen":[{"name","label"}],"widths":[{"width","dot"}],"eraser":[{"name","label","hint"}],
/// "groups":[{"id","title"}]}`. The kinds, widths and modes are the tables above; the shape
/// groups are `super::catalogue::Group`'s.
#[must_use]
pub fn pickers_json() -> String {
    use super::catalogue::Group;
    let pen: Vec<serde_json::Value> = PenKind::ALL
        .iter()
        .map(|kind| serde_json::json!({ "name": kind.name(), "label": kind.label() }))
        .collect();
    let widths: Vec<serde_json::Value> = PenPreset::WIDTHS
        .iter()
        .map(|width| serde_json::json!({ "width": width, "dot": dot_radius(*width) }))
        .collect();
    let eraser: Vec<serde_json::Value> = EraserMode::ALL
        .iter()
        .map(|mode| {
            serde_json::json!({ "name": mode.name(), "label": mode.label(), "hint": mode.hint() })
        })
        .collect();
    let groups: Vec<serde_json::Value> = Group::ALL
        .iter()
        .map(|group| serde_json::json!({ "id": group.id(), "title": group.title() }))
        .collect();
    serde_json::json!({ "pen": pen, "widths": widths, "eraser": eraser, "groups": groups })
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `vellum_ui::PenKind`'s numbers.
    #[test]
    fn the_kinds_carry_the_desktops_widths_and_alphas() {
        assert_eq!(PenKind::Pen.default_width(), 4.0);
        assert_eq!(PenKind::Marker.default_width(), 10.0);
        assert_eq!(PenKind::Highlighter.default_width(), 24.0);
        assert_eq!(PenKind::Pen.default_alpha(), 0xFF);
        assert_eq!(PenKind::Marker.default_alpha(), 0xFF);
        assert_eq!(PenKind::Highlighter.default_alpha(), 0x66);
        assert_eq!(
            PenKind::ALL.map(PenKind::label),
            ["Pen", "Marker", "Highlighter"],
            "the segmented control's labels"
        );
    }

    #[test]
    fn the_default_pen_is_a_four_unit_ink_pen() {
        let pen = PenPreset::default();
        assert_eq!(pen.kind, PenKind::Pen);
        assert_eq!(pen.width, 4.0);
        assert_eq!(pen.color, Color::rgb(0x1A, 0x1D, 0x1F));
        assert_eq!(pen.stroke_color(), Color::rgba(0x1A, 0x1D, 0x1F, 0xFF));
    }

    /// A highlighter's colour is the chosen one made translucent, and choosing a kind resets
    /// the width but keeps the colour — `PenPreset::with_kind`.
    #[test]
    fn a_kind_change_resets_the_width_and_folds_its_alpha_into_the_stroke() {
        let red = Color::rgb(0xE6, 0x5B, 0x58);
        let pen = PenPreset { kind: PenKind::Pen, width: 28.0, color: red };
        let highlighter = pen.with_kind(PenKind::Highlighter);
        assert_eq!(highlighter.width, 24.0);
        assert_eq!(highlighter.color, red);
        assert_eq!(highlighter.stroke_color(), Color::rgba(0xE6, 0x5B, 0x58, 0x66));
        assert_eq!(highlighter.with_kind(PenKind::Marker).stroke_color().a, 0xFF);
    }

    #[test]
    fn the_offered_widths_and_their_dots() {
        assert_eq!(PenPreset::WIDTHS, [2.0, 4.0, 8.0, 16.0, 28.0]);
        assert!(is_offered_width(16.0));
        assert!(!is_offered_width(5.0));
        // `(w * 0.4).clamp(1.5, 10.0)`: the thinnest is floored, the widest capped.
        assert_eq!(dot_radius(2.0), 1.5);
        assert!((dot_radius(8.0) - 3.2).abs() < 1e-6);
        assert_eq!(dot_radius(28.0), 10.0);
    }

    /// The eraser's reach is the pen's width with the desktop's floor under it.
    #[test]
    fn the_eraser_radius_is_the_pen_width_floored_at_six() {
        let pen = PenPreset::default();
        assert_eq!(pen.eraser_radius(), 6.0);
        assert_eq!(PenPreset { width: 16.0, ..pen }.eraser_radius(), 16.0);
        assert_eq!(PenPreset { width: 2.0, ..pen }.eraser_radius(), 6.0);
    }

    /// ⇧ inverts the mode, in both directions — `EraserMode::with_shift`.
    #[test]
    fn shift_inverts_the_eraser() {
        assert_eq!(EraserMode::default(), EraserMode::Stroke);
        assert_eq!(EraserMode::Stroke.with_shift(false), EraserMode::Stroke);
        assert_eq!(EraserMode::Stroke.with_shift(true), EraserMode::Object);
        assert_eq!(EraserMode::Object.with_shift(false), EraserMode::Object);
        assert_eq!(EraserMode::Object.with_shift(true), EraserMode::Stroke);
        assert_eq!(EraserMode::ALL.map(EraserMode::label), ["Strokes", "Objects"]);
        assert!(EraserMode::Stroke.hint().contains("Hold ⇧ to take whole objects"));
        assert!(EraserMode::Object.hint().contains("locked ones survive"));
    }

    #[test]
    fn names_round_trip() {
        for kind in PenKind::ALL {
            assert_eq!(PenKind::from_name(kind.name()), Some(kind));
        }
        for mode in EraserMode::ALL {
            assert_eq!(EraserMode::from_name(mode.name()), Some(mode));
        }
        assert_eq!(PenKind::from_name("Pen"), None, "the wire is exact");
    }

    #[test]
    fn hex_parses_six_digits_only() {
        assert_eq!(parse_hex("#1A1D1F"), Some(INK));
        assert_eq!(parse_hex("1a1d1f"), Some(INK));
        assert_eq!(parse_hex(" #e65b58 "), Some(Color::rgb(0xE6, 0x5B, 0x58)));
        assert_eq!(parse_hex("#fff"), None);
        assert_eq!(parse_hex("#1a1d1f66"), None, "alpha belongs to the pen kind");
        assert_eq!(parse_hex("#gggggg"), None);
        assert_eq!(parse_hex("#é1d1f0"), None, "a multi-byte character must not panic");
        assert_eq!(hex(INK), "#1a1d1f");
    }

    /// The page builds the four flyouts from this and spells none of it, so what it carries is
    /// what the desktop's flyouts say.
    #[test]
    fn the_pickers_carry_the_desktops_words() {
        let parsed: Result<serde_json::Value, _> = serde_json::from_str(&pickers_json());
        let Ok(json) = parsed else { panic!("not JSON") };
        let field = |list: &str, key: &str| -> Vec<String> {
            json[list]
                .as_array()
                .map(|entries| {
                    entries.iter().filter_map(|e| e[key].as_str().map(str::to_owned)).collect()
                })
                .unwrap_or_default()
        };
        assert_eq!(field("pen", "name"), ["pen", "marker", "highlighter"]);
        assert_eq!(field("pen", "label"), ["Pen", "Marker", "Highlighter"]);
        assert_eq!(field("eraser", "name"), ["strokes", "objects"]);
        assert_eq!(field("eraser", "label"), ["Strokes", "Objects"]);
        assert!(field("eraser", "hint").iter().all(|hint| hint.contains('⇧')), "⇧ is named");
        assert_eq!(field("groups", "id"), ["basic", "flowchart"]);
        assert_eq!(field("groups", "title"), ["Basic", "Flowchart"]);

        let widths: Vec<(f64, f64)> = json["widths"]
            .as_array()
            .map(|entries| {
                entries
                    .iter()
                    .filter_map(|e| Some((e["width"].as_f64()?, e["dot"].as_f64()?)))
                    .collect()
            })
            .unwrap_or_default();
        let expected = [(2.0, 1.5), (4.0, 1.6), (8.0, 3.2), (16.0, 6.4), (28.0, 10.0)];
        assert_eq!(widths.len(), expected.len());
        for ((width, dot), (want_width, want_dot)) in widths.iter().zip(expected) {
            assert!((width - want_width).abs() < 1e-6, "{width} != {want_width}");
            assert!((dot - want_dot).abs() < 1e-6, "the {width} tile's dot: {dot} != {want_dot}");
        }
    }
}
