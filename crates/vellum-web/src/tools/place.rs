//! The palette's fourteen tools, and the geometry of a create gesture.
//!
//! `vellum_ui::Tool` and `vellum_app::ActiveState::default_size`, with the three decisions a
//! placing gesture makes before anything touches a board: the box a sweep or a click gives
//! ([`swept_placement`]), the box and relative points a pen stroke gives
//! ([`stroke_placement`]), and which pen samples are worth keeping ([`decimate`]).
//!
//! Pure — no `Board`, no camera, no `web_sys` — so it is tested natively, in
//! `crates/vellum-web/tests/tools_logic.rs`. `tools.rs` re-exports all of it.

use vellum_doc::Placement;
use vellum_scene::WorldPoint;

// ---------------------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------------------

/// What the palette can arm.
///
/// The names are `web/tools.js`'s ids, and they are the wire: `mindmap` rather than
/// `mind_map`, `kanban` rather than `kanban_board`. A name this build does not know is
/// refused rather than silently mapped to Select — arming the wrong tool is worse than
/// arming none, because the next click makes something nobody asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Tool {
    #[default]
    Select,
    Hand,
    Sticky,
    Text,
    Shape,
    Frame,
    Pen,
    Eraser,
    Connector,
    Table,
    Chart,
    Kanban,
    MindMap,
    Image,
}

impl Tool {
    /// Every tool the palette draws, in the order `web/tools.js` draws them.
    pub const ALL: [Self; 14] = [
        Self::Select,
        Self::Hand,
        Self::Sticky,
        Self::Text,
        Self::Shape,
        Self::Frame,
        Self::Pen,
        Self::Eraser,
        Self::Connector,
        Self::Table,
        Self::Chart,
        Self::Kanban,
        Self::MindMap,
        Self::Image,
    ];

    /// The id `web/tools.js` uses, which is also what `tools::current_tool` answers.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Select => "select",
            Self::Hand => "hand",
            Self::Sticky => "sticky",
            Self::Text => "text",
            Self::Shape => "shape",
            Self::Frame => "frame",
            Self::Pen => "pen",
            Self::Eraser => "eraser",
            Self::Connector => "connector",
            Self::Table => "table",
            Self::Chart => "chart",
            Self::Kanban => "kanban",
            Self::MindMap => "mindmap",
            Self::Image => "image",
        }
    }

    /// The tool a name asks for, or `None`.
    ///
    /// Exact match on the palette's own id. Not case-folded and not trimmed: this is a
    /// wire format between two files in one repository, and being lenient here would let a
    /// typo in the page look like a working button for as long as nobody pressed it.
    #[must_use]
    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|tool| tool.name() == name)
    }

    /// Why this build refuses to arm the tool, or `None` when it can.
    ///
    /// A sentence, because it is what the page shows. See `tools.rs`'s header for the rule
    /// that produces this list.
    ///
    /// Text used to be on it — a wordless text item draws nothing, and there was no caret to
    /// fill one in. `caret.rs` is that caret, and `tools::pointer_up` drops it
    /// into every Text, Sticky, Shape and Frame the moment it is placed, as the desktop's
    /// `place` does.
    #[must_use]
    pub const fn refusal(self) -> Option<&'static str> {
        match self {
            Self::Image => Some("placing an image needs a file picker this build has not got"),
            _ => None,
        }
    }

    /// Whether the tool stays armed after it has been used.
    ///
    /// `vellum_ui::Tool::is_continuous`, and the reasoning is the desktop's: every create
    /// tool disarms so that a stray click cannot make an item nobody wanted, and the two
    /// drawing tools are the exception because for them the risk does not exist. A stray
    /// click with the pen makes **nothing** — [`stroke_placement`] wants two points before
    /// it keeps anything — and one with the eraser erases nothing. Nobody draws exactly
    /// one stroke.
    ///
    /// Select and Hand are continuous because they create nothing to disarm from.
    #[must_use]
    pub const fn is_continuous(self) -> bool {
        matches!(self, Self::Select | Self::Hand | Self::Pen | Self::Eraser)
    }

    /// The size this tool gives an item placed with a **click** rather than a drag.
    ///
    /// `vellum_app::ActiveState::default_size`, numbers included, so a sticky made in a tab
    /// is the same 199 × 228 as one made on the Mac and the two front ends do not draw
    /// subtly different boards.
    ///
    /// `None` for everything that makes nothing rectangular: Select and Hand, the pen and
    /// the eraser, which act on the board directly, the connector, which is a line between
    /// two things rather than a box, and Image, which this build refuses.
    #[must_use]
    pub const fn default_size(self) -> Option<(f64, f64)> {
        match self {
            // Miro's default sticky, and the size of every note on the reference board.
            Self::Sticky => Some((199.0, 228.0)),
            Self::Text => Some((240.0, 48.0)),
            // A square, so a first click with the shape tool gives a circle rather than an
            // ellipse — the desktop's own note. Every catalogue shape takes the same box.
            Self::Shape => Some((200.0, 200.0)),
            // 16:9, because a frame is a slide.
            Self::Frame => Some((1_600.0, 900.0)),
            // Miro's own insert: a 3 × 3 with a header row, in a box whose columns are
            // comfortably wider than a word.
            Self::Table => Some((480.0, 220.0)),
            Self::Chart => Some((480.0, 320.0)),
            // `vellum_app::kanban::DEFAULT_SIZE` and `mindmap::DEFAULT_SIZE`. Both are held
            // to their own content by a test **there** — a kanban that overflowed would
            // draw outside its own item, since `vellum-flow` lays overflow out past the
            // edge on purpose and nothing scrolls. Copied rather than derived because those
            // modules are in `vellum-app`, which does not compile for this target at all.
            Self::Kanban => Some((720.0, 420.0)),
            Self::MindMap => Some((520.0, 260.0)),
            Self::Select
            | Self::Hand
            | Self::Pen
            | Self::Eraser
            | Self::Connector
            | Self::Image => None,
        }
    }

    /// Whether a press with this tool armed belongs to the tool layer rather than to
    /// `edit.rs`.
    ///
    /// **Hand is in the list and creates nothing**, which is the point of it: claiming the
    /// press is how the tool stops `edit.rs` picking an item up, and with nothing picked up
    /// the one-finger drag in `input.rs` falls through to the camera pan. Without this the
    /// Hand tool would be indistinguishable from Select.
    #[must_use]
    pub const fn claims_the_press(self) -> bool {
        !matches!(self, Self::Select)
    }
}

// ---------------------------------------------------------------------------------------
// The geometry of a create gesture.
// ---------------------------------------------------------------------------------------

/// The box a create tool would give the item it is about to make.
///
/// A sweep of at least `click_floor` **world** units on both axes fills the box it swept;
/// anything smaller is a click that wobbled, and a click makes [`Tool::default_size`]
/// centred on the press.
///
/// ⚠ **A [`Placement`] is a centre plus an extent, not a top-left.** Reading `x`/`y` as a
/// corner draws a frame half its own size up and to the left, which at 1600 × 900 is most
/// of a screen. `vellum_project::project::placement_bounds` is the function that converts
/// one to a rectangle, and the painter in `tools.rs` goes through the same arithmetic the selection
/// rings do.
///
/// `click_floor` is passed in rather than read from a camera so that the preview and the
/// commit are handed the *same* number — see `tools.rs`'s header on the click floor.
#[must_use]
pub fn swept_placement(
    tool: Tool,
    from: WorldPoint,
    to: WorldPoint,
    click_floor: f64,
) -> Option<Placement> {
    let (width, height) = tool.default_size()?;
    let (swept_w, swept_h) = ((to.x - from.x).abs(), (to.y - from.y).abs());
    Some(if swept_w >= click_floor && swept_h >= click_floor {
        Placement::new((from.x + to.x) / 2.0, (from.y + to.y) / 2.0, swept_w, swept_h)
    } else {
        Placement::new(from.x, from.y, width, height)
    })
}

/// The box a pen stroke's points sit in, and the points made relative to its centre.
///
/// `None` for fewer than two points: a single sample is a click that happened to land
/// while the pen was held, not a mark. That is what makes a stray click with the pen make
/// nothing at all, which is [`Tool::is_continuous`]'s whole argument.
///
/// The points come back **relative to the placement**, which is what the document model
/// and the Miro importer both expect — so a stroke drawn in a tab and one imported from a
/// `.rtb` are indistinguishable afterwards, and moving the item moves the whole stroke.
///
/// ⚠ **Both the preview and the commit call this.** The live tessellation is drawn from
/// exactly the geometry that will be written, so a stroke cannot shift or rescale at the
/// moment the button comes up.
///
/// A sample that is not a finite number is dropped rather than kept: `f64::min` and `max`
/// *ignore* a `NaN`, so the bounds would look fine while the stored point poisoned every
/// later tessellation of the stroke. (Found by this module's own test.)
#[must_use]
pub fn stroke_placement(points: &[WorldPoint]) -> Option<(Placement, Vec<vellum_doc::Point>)> {
    let finite: Vec<WorldPoint> =
        points.iter().copied().filter(|p| p.x.is_finite() && p.y.is_finite()).collect();
    if finite.len() < 2 {
        return None;
    }
    let (mut min_x, mut min_y) = (f64::MAX, f64::MAX);
    let (mut max_x, mut max_y) = (f64::MIN, f64::MIN);
    for p in &finite {
        min_x = min_x.min(p.x);
        min_y = min_y.min(p.y);
        max_x = max_x.max(p.x);
        max_y = max_y.max(p.y);
    }
    let (cx, cy) = ((min_x + max_x) / 2.0, (min_y + max_y) / 2.0);
    let relative = finite.iter().map(|p| vellum_doc::Point { x: p.x - cx, y: p.y - cy }).collect();
    let placement = Placement {
        x: cx,
        y: cy,
        // A perfectly straight stroke has zero extent on one axis, and a zero-sized
        // placement is an item the R-tree cannot index and the hit-test can never find.
        width: (max_x - min_x).max(1.0),
        height: (max_y - min_y).max(1.0),
        ..Placement::default()
    };
    Some((placement, relative))
}

/// Whether a new pen sample is far enough from the last one to be worth keeping.
///
/// ⚠ **Half a *device* pixel, never half a world unit.** A slow hand emits hundreds of
/// sub-pixel moves and they add vertices without adding shape — but a flat world-unit floor
/// is the same filter only at 100% zoom. At 8× it is a four-device-pixel floor, so drawing
/// zoomed in, which is exactly what anyone does for detail, throws away most of the hand's
/// movement. And it is **destructive**: these are the points that get stored, so the
/// coarseness is baked into the document and no later re-render can recover it. That was a
/// real defect on the desktop (feedback 27) and the fix is this division.
///
/// Guarded against a nonsense zoom the same way `Lod`'s tolerance and the selection ring's
/// width are: a non-finite or non-positive zoom falls back to the unscaled floor rather
/// than producing an infinite threshold that would keep no points at all.
#[must_use]
pub fn decimate(last: Option<WorldPoint>, at: WorldPoint, zoom: f64) -> bool {
    let least = if zoom.is_finite() && zoom > 0.0 { 0.5 / zoom } else { 0.5 };
    last.is_none_or(|last| (at.x - last.x).hypot(at.y - last.y) > least)
}

/// A screen-pixel threshold as world units at this zoom.
///
/// One function, so every device-pixel constant in this file is converted the same way and
/// guarded the same way. See [`decimate`] for what an unguarded division does.
#[must_use]
pub fn world_units(pixels: f64, zoom: f64) -> f64 {
    if zoom.is_finite() && zoom > 0.0 { pixels / zoom } else { pixels }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every id round-trips, and nothing near one is accepted.
    #[test]
    fn every_tool_answers_to_its_own_name_and_nothing_else() {
        for tool in Tool::ALL {
            assert_eq!(Tool::from_name(tool.name()), Some(tool));
        }
        assert_eq!(Tool::from_name("Sticky"), None, "the wire is case-sensitive");
        assert_eq!(Tool::from_name(" sticky"), None);
        assert_eq!(Tool::from_name("mind_map"), None);
    }

    /// Only Image is refused, and only the drawing tools (and the two that make nothing)
    /// stay armed after use.
    #[test]
    fn image_is_the_one_refusal_and_the_drawing_tools_stay_armed() {
        let refused: Vec<_> =
            Tool::ALL.into_iter().filter(|tool| tool.refusal().is_some()).collect();
        assert_eq!(refused, [Tool::Image]);
        let continuous: Vec<_> =
            Tool::ALL.into_iter().filter(|tool| tool.is_continuous()).collect();
        assert_eq!(continuous, [Tool::Select, Tool::Hand, Tool::Pen, Tool::Eraser]);
        assert!(!Tool::Select.claims_the_press());
        assert!(Tool::Hand.claims_the_press(), "Hand must take the press so nothing is picked up");
    }

    /// The desktop's default sizes, so both front ends draw the same board.
    #[test]
    fn a_click_places_the_desktop_default_size_centred_on_the_press() {
        let at = WorldPoint::new(100.0, 50.0);
        let sticky = swept_placement(Tool::Sticky, at, at, 8.0);
        assert_eq!(sticky, Some(Placement::new(100.0, 50.0, 199.0, 228.0)));
        let shape = swept_placement(Tool::Shape, at, WorldPoint::new(103.0, 52.0), 8.0);
        assert_eq!(shape, Some(Placement::new(100.0, 50.0, 200.0, 200.0)), "a wobble is a click");
        assert_eq!(
            swept_placement(Tool::Frame, at, at, 8.0).map(|p| (p.width, p.height)),
            Some((1_600.0, 900.0))
        );
        for tool in
            [Tool::Select, Tool::Hand, Tool::Pen, Tool::Eraser, Tool::Connector, Tool::Image]
        {
            assert_eq!(swept_placement(tool, at, at, 8.0), None, "{} makes no box", tool.name());
        }
    }

    /// A sweep fills the box it swept, in either direction — but only when it is past the
    /// floor on **both** axes; a long thin sweep is still a click.
    #[test]
    fn a_sweep_past_the_floor_on_both_axes_fills_its_box() {
        let swept = swept_placement(
            Tool::Sticky,
            WorldPoint::new(300.0, 200.0),
            WorldPoint::new(100.0, 0.0),
            8.0,
        );
        assert_eq!(swept, Some(Placement::new(200.0, 100.0, 200.0, 200.0)));
        let thin = swept_placement(
            Tool::Sticky,
            WorldPoint::new(0.0, 0.0),
            WorldPoint::new(300.0, 4.0),
            8.0,
        );
        assert_eq!(thin, Some(Placement::new(0.0, 0.0, 199.0, 228.0)));
    }

    /// The pen's box is the points' bounds, the points come back relative to its centre,
    /// a straight stroke still has an extent, and a single sample is no stroke.
    #[test]
    fn a_stroke_is_centred_on_its_bounds_with_relative_points() {
        assert!(stroke_placement(&[WorldPoint::new(5.0, 5.0)]).is_none());
        let points = [WorldPoint::new(0.0, 10.0), WorldPoint::new(100.0, 10.0)];
        let Some((placement, relative)) = stroke_placement(&points) else { panic!("no stroke") };
        assert_eq!(
            (placement.x, placement.y, placement.width, placement.height),
            (50.0, 10.0, 100.0, 1.0)
        );
        assert_eq!(
            relative,
            [vellum_doc::Point { x: -50.0, y: 0.0 }, vellum_doc::Point { x: 50.0, y: 0.0 }]
        );
        let broken = [WorldPoint::new(0.0, 0.0), WorldPoint::new(f64::NAN, 1.0)];
        assert!(stroke_placement(&broken).is_none(), "a non-finite sample must not make an item");
        let mended =
            [WorldPoint::new(0.0, 0.0), WorldPoint::new(f64::NAN, 1.0), WorldPoint::new(10.0, 0.0)];
        let Some((_, kept)) = stroke_placement(&mended) else {
            panic!("the finite samples are a stroke")
        };
        assert_eq!(kept.len(), 2, "the bad sample must be dropped, not stored");
    }

    /// Half a **device** pixel at every zoom, and a nonsense zoom cannot stop the pen.
    #[test]
    fn decimation_is_half_a_device_pixel_at_every_zoom() {
        let origin = WorldPoint::new(0.0, 0.0);
        assert!(decimate(None, origin, 1.0), "the first sample is always kept");
        assert!(!decimate(Some(origin), WorldPoint::new(0.4, 0.0), 1.0));
        assert!(decimate(Some(origin), WorldPoint::new(0.6, 0.0), 1.0));
        // At 8× half a device pixel is 1/16 of a world unit.
        assert!(decimate(Some(origin), WorldPoint::new(0.1, 0.0), 8.0));
        assert!(!decimate(Some(origin), WorldPoint::new(0.05, 0.0), 8.0));
        assert!(decimate(Some(origin), WorldPoint::new(0.6, 0.0), f64::NAN));
        assert_eq!(world_units(8.0, 0.0), 8.0);
        assert_eq!(world_units(8.0, 4.0), 2.0);
    }
}
