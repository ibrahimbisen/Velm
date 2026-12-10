//! The pointer's shape over the board: `vellum_app::input::cursor_icon`'s rules, as CSS
//! cursor names.
//!
//! # The rule, which is the desktop's
//!
//! **The cursor reports what is happening, never what could.** Hovering an item keeps the
//! arrow — the desktop once answered `Move` for anything under the pointer and the user
//! asked why everything showed the move cursor — and the shape changes once a drag is under
//! way. The one exception is a **grip**: a resize or rotate grip names its direction on
//! hover, because a grip has no other way to say what a press on it will do. A table's
//! interior rule is a grip in this sense (the browser's own addition; the desktop has no
//! rule drag), so it says `col-resize` or `row-resize` on hover too.
//!
//! In order, as native's `cursor_icon` ranks them:
//!
//! 1. A grip, held or under the pointer — even over a gesture, since a resize is a move
//!    underneath and would otherwise read `move` all the way through.
//! 2. A pan — `grabbing`. Also a pressed Hand, which is a pan about to happen.
//! 3. The gesture in flight: a marquee, a placement, a pen stroke, an eraser sweep, a
//!    connector being drawn — `crosshair`; a move — `move`; a kanban card carried —
//!    `grabbing`; a table rule held — its resize.
//! 4. The armed tool: Hand `grab`, every tool that makes something `crosshair` (honest about
//!    the click landing at the intersection, `docs/06-mouse-controls.md` §4), Select the
//!    arrow.
//!
//! # One difference from the desktop
//!
//! **A resize grip's arrow turns with its item.** The desktop names a grip by its place on
//! an unrotated box, so on an item turned a quarter the "top" grip shows `↕` while it resizes
//! sideways. Here the grip's direction is turned by the item's rotation and read in eighths of
//! a turn, so the arrow points the way the edge will move. A group's box is never turned.
//!
//! Pure — no `wasm_bindgen`, no viewer — and tested natively in
//! `crates/vellum-web/tests/tools_logic.rs`. `input.rs`'s `velm_cursor` gathers the facts.

use vellum_project::handle::Handle;

use super::place::Tool;

/// Everything the shape depends on, read from the viewer once per frame by `input.rs`.
#[derive(Debug, Clone, Copy, Default)]
pub struct Facts {
    /// The grip held, or the one a mouse press would take, and the radians **clockwise** its
    /// box is turned by (`handles::Handles::cursor_grip`).
    pub grip: Option<(Handle, f32)>,
    /// Whether that grip is being dragged rather than hovered.
    pub grip_held: bool,
    /// What a widget drag says (`caret::gesture_cursor`): a card carried, a rule held or
    /// under the pointer.
    pub widget: Option<&'static str>,
    /// The board is being panned by a press, or a pinch.
    pub panning: bool,
    /// A button is down on the board.
    pub pressed: bool,
    /// A marquee is being swept.
    pub marquee: bool,
    /// The selection is being moved.
    pub moving: bool,
    /// A tool's gesture is in flight: a placement box, a pen stroke, an eraser sweep, or a
    /// connector being drawn from a port or re-attached.
    pub drawing: bool,
    /// The armed tool.
    pub tool: Tool,
}

/// The CSS `cursor` for the board's canvas.
#[must_use]
pub fn shape(facts: &Facts) -> &'static str {
    if let Some((grip, rotation)) = facts.grip {
        return grip_shape(grip, rotation, facts.grip_held);
    }
    if facts.panning || (facts.pressed && facts.tool == Tool::Hand) {
        return "grabbing";
    }
    if let Some(widget) = facts.widget {
        return widget;
    }
    if facts.marquee || facts.drawing {
        return "crosshair";
    }
    if facts.moving {
        return "move";
    }
    match facts.tool {
        Tool::Select => "default",
        Tool::Hand => "grab",
        _ => "crosshair",
    }
}

/// A grip's cursor. Rotate is a hand — `grab`, and `grabbing` while turning — as on the
/// desktop; a resize grip names its direction, turned by the item's rotation.
#[must_use]
pub fn grip_shape(grip: Handle, rotation: f32, held: bool) -> &'static str {
    let Some(degrees) = direction(grip) else {
        return if held { "grabbing" } else { "grab" };
    };
    // Clockwise radians to degrees, then the line through the grip and the box's centre, read
    // modulo a half turn: a grip and its opposite resize along the same axis.
    let turned = if rotation.is_finite() { f64::from(rotation).to_degrees() } else { 0.0 };
    let axis = (degrees + turned).rem_euclid(180.0);
    // Eighths of a turn: 0° is across, 45° the down-right diagonal, 90° up and down, 135°
    // the down-left diagonal. `round` puts the boundaries at 22.5° either side.
    match ((axis / 45.0).round() as i64).rem_euclid(4) {
        0 => "ew-resize",
        1 => "nwse-resize",
        2 => "ns-resize",
        _ => "nesw-resize",
    }
}

/// Where a resize grip sits, seen from the box's centre, in degrees **clockwise from the
/// right** (the screen's y runs down). `None` for the rotate grip, which resizes nothing.
const fn direction(grip: Handle) -> Option<f64> {
    Some(match grip {
        Handle::Right => 0.0,
        Handle::BottomRight => 45.0,
        Handle::Bottom => 90.0,
        Handle::BottomLeft => 135.0,
        Handle::Left => 180.0,
        Handle::TopLeft => 225.0,
        Handle::Top => 270.0,
        Handle::TopRight => 315.0,
        Handle::Rotate => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::{Facts, grip_shape, shape};
    use super::super::place::Tool;
    use vellum_project::handle::Handle;

    const QUARTER: f32 = std::f32::consts::FRAC_PI_2;

    /// The desktop's own table (`handle_cursor`): each grip names its direction, the two
    /// diagonals are opposites, and rotate is a hand.
    #[test]
    fn an_upright_grip_names_its_direction_as_on_the_desktop() {
        assert_eq!(grip_shape(Handle::TopLeft, 0.0, false), "nwse-resize");
        assert_eq!(grip_shape(Handle::BottomRight, 0.0, false), "nwse-resize");
        assert_eq!(grip_shape(Handle::TopRight, 0.0, false), "nesw-resize");
        assert_eq!(grip_shape(Handle::BottomLeft, 0.0, false), "nesw-resize");
        assert_eq!(grip_shape(Handle::Top, 0.0, false), "ns-resize");
        assert_eq!(grip_shape(Handle::Bottom, 0.0, false), "ns-resize");
        assert_eq!(grip_shape(Handle::Left, 0.0, false), "ew-resize");
        assert_eq!(grip_shape(Handle::Right, 0.0, false), "ew-resize");
        assert_eq!(grip_shape(Handle::Rotate, 0.0, false), "grab");
        assert_eq!(grip_shape(Handle::Rotate, 0.0, true), "grabbing");
    }

    /// A turned item's grips point the way their edges move: a quarter turn swaps the axes,
    /// an eighth turns an edge into a diagonal, and a half turn changes nothing.
    #[test]
    fn a_turned_item_turns_its_arrows() {
        assert_eq!(grip_shape(Handle::Top, QUARTER, false), "ew-resize");
        assert_eq!(grip_shape(Handle::Right, QUARTER, false), "ns-resize");
        assert_eq!(grip_shape(Handle::TopLeft, QUARTER, false), "nesw-resize");
        assert_eq!(grip_shape(Handle::Right, QUARTER / 2.0, false), "nwse-resize");
        assert_eq!(grip_shape(Handle::Right, -QUARTER / 2.0, false), "nesw-resize");
        assert_eq!(grip_shape(Handle::Top, 2.0 * QUARTER, false), "ns-resize");
        // Just short of an eighth still reads as the edge it nearly is.
        assert_eq!(grip_shape(Handle::Right, 0.3, false), "ew-resize");
        // A corrupt angle is the upright answer, not a panic.
        assert_eq!(grip_shape(Handle::Top, f32::NAN, false), "ns-resize");
    }

    /// The arrow on hover, whatever is under the pointer, and the tool's own shape.
    #[test]
    fn idle_shapes_are_the_tools() {
        let at = |tool| shape(&Facts { tool, ..Facts::default() });
        assert_eq!(at(Tool::Select), "default");
        assert_eq!(at(Tool::Hand), "grab");
        for tool in [Tool::Sticky, Tool::Text, Tool::Shape, Tool::Frame, Tool::Pen, Tool::Eraser, Tool::Connector, Tool::Table] {
            assert_eq!(at(tool), "crosshair", "{tool:?}");
        }
    }

    /// Mid-gesture the shape says what is happening, and a grip outranks the move a resize
    /// is made of.
    #[test]
    fn a_gesture_says_what_is_happening() {
        let base = Facts { tool: Tool::Select, pressed: true, ..Facts::default() };
        assert_eq!(shape(&Facts { moving: true, ..base }), "move");
        assert_eq!(shape(&Facts { marquee: true, ..base }), "crosshair");
        assert_eq!(shape(&Facts { panning: true, ..base }), "grabbing");
        assert_eq!(shape(&Facts { drawing: true, tool: Tool::Pen, ..base }), "crosshair");
        assert_eq!(shape(&Facts { widget: Some("grabbing"), ..base }), "grabbing");
        assert_eq!(shape(&Facts { widget: Some("col-resize"), pressed: false, ..base }), "col-resize");
        assert_eq!(
            shape(&Facts { grip: Some((Handle::Left, 0.0)), grip_held: true, moving: true, ..base }),
            "ew-resize",
        );
        assert_eq!(shape(&Facts { tool: Tool::Hand, ..base }), "grabbing");
        assert_eq!(shape(&Facts { tool: Tool::Hand, pressed: false, ..base }), "grab");
    }
}
