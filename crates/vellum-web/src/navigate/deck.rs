//! Presentation mode's running order and its stepping, as the desktop has them.
//!
//! Pure, so `tests/navigate.rs` runs it natively. The desktop's rules (`vellum-app`
//! `actions.rs` `frame_deck` and `advance_slide`):
//!
//! - **The deck is the board's frames.** Ordered by the frame's place in the running order
//!   (`ItemKind::Frame::order`, Miro's `prevFrameIndex`), and a frame with no place comes after
//!   every frame that has one — `i64::MAX` rather than zero, so it cannot collide with the
//!   first slide. Ties fall back to paint order and then to the scene id, which is the
//!   desktop's tuple sort exactly, so a board where nobody set a sequence presents in the order
//!   its frames were made.
//!
//! Stepping (no wrap at either end, the desktop's `advance_slide`) is `web/present.js`'s, since
//! the page owns the keys; `web/tests/vp_view.test.mjs` holds it to the same rule.

/// One frame as the deck sorts it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Slide {
    /// The frame's place in the running order, if it has one.
    pub order: Option<i64>,
    /// Paint order.
    pub z: i32,
    /// The scene id — what the page names the slide by.
    pub scene: u64,
}

/// The frames, in the order they are presented.
pub fn order(mut frames: Vec<Slide>) -> Vec<Slide> {
    frames.sort_unstable_by_key(|slide| (slide.order.unwrap_or(i64::MAX), slide.z, slide.scene));
    frames
}
