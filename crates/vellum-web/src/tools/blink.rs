//! The caret's blink, at the desktop's numbers.
//!
//! `vellum_app::draw`'s `caret_is_visible`, `CARET_SOLID_FOR` and `CARET_BLINK_PERIOD`,
//! unchanged — `f32` included, so the phase boundaries fall on the same instants. They are
//! private to that module and that crate does not build for this target, so they are
//! restated here with that function as their source; a test below holds them to it.
//!
//! **Solid while typing, then blinking.** A caret that blinked *while* you typed would flicker
//! under your own hands, so it stays on for half a second after the last key and only then
//! starts its cycle — the behaviour of every native text field. The browser already draws
//! every animation frame (`lib.rs`'s `schedule_frame`), so blinking wakes nothing up.
//!
//! Re-exported as `crate::edit::caret_is_visible` for `caret.rs`, which owns the session and
//! the clock.

/// How long the caret stays solid after the last key, in seconds.
pub const CARET_SOLID_FOR: f32 = 0.5;

/// One full on-then-off cycle, in seconds. macOS's own rate.
pub const CARET_BLINK_PERIOD: f32 = 1.06;

/// Whether the caret is drawn this frame, `idle_for` seconds after the last key.
///
/// One addition to the desktop's function, on the safe side: a clock that answers something
/// that is not a number shows the caret rather than hiding it.
#[must_use]
pub fn caret_is_visible(idle_for: f32) -> bool {
    if !idle_for.is_finite() || idle_for < CARET_SOLID_FOR {
        return true;
    }
    (idle_for - CARET_SOLID_FOR) % CARET_BLINK_PERIOD < CARET_BLINK_PERIOD / 2.0
}

#[cfg(test)]
mod tests {
    use super::{CARET_BLINK_PERIOD, CARET_SOLID_FOR, caret_is_visible};

    /// The desktop's own test, verbatim: solid while typing, then blinking.
    #[test]
    fn the_caret_is_solid_while_typing_and_blinks_once_idle() {
        assert!(caret_is_visible(0.0), "invisible the instant a key lands");
        assert!(caret_is_visible(CARET_SOLID_FOR - 0.01), "blinked before the grace ended");

        let half = CARET_BLINK_PERIOD / 2.0;
        assert!(caret_is_visible(CARET_SOLID_FOR + 0.01));
        assert!(!caret_is_visible(CARET_SOLID_FOR + half + 0.01), "never went dark");
        assert!(caret_is_visible(CARET_SOLID_FOR + CARET_BLINK_PERIOD + 0.01), "never came back");
    }

    /// The desktop's second test: it keeps blinking rather than settling after one cycle.
    #[test]
    fn it_keeps_blinking_a_minute_in() {
        let mut seen_on = false;
        let mut seen_off = false;
        let mut t = 60.0f32;
        while t < 60.0 + CARET_BLINK_PERIOD * 2.0 {
            if caret_is_visible(t) {
                seen_on = true;
            } else {
                seen_off = true;
            }
            t += CARET_BLINK_PERIOD / 16.0;
        }
        assert!(seen_on && seen_off, "the blink stopped: on={seen_on} off={seen_off}");
    }

    /// The numbers are the desktop's (`vellum-app/src/draw.rs`).
    #[test]
    fn the_numbers_are_the_desktops() {
        assert!((CARET_SOLID_FOR - 0.5).abs() < f32::EPSILON);
        assert!((CARET_BLINK_PERIOD - 1.06).abs() < f32::EPSILON);
    }

    /// A broken clock shows the caret: a negative or non-finite idle time is "just typed".
    #[test]
    fn a_nonsense_clock_shows_the_caret() {
        assert!(caret_is_visible(-3.0));
        assert!(caret_is_visible(f32::NAN));
        assert!(caret_is_visible(f32::INFINITY));
    }
}
