//! Errors this crate can return.
//!
//! It is deliberate that HTML conversion is not part of it: `from_miro_html` is total.
//! Everything that *can* fail here is about the environment — whether the fonts there
//! are can shape anything — not about the content.

/// Something in the text pipeline could not be set up.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum TextError {
    /// No font could be found at all, so nothing can be shaped, measured or drawn.
    ///
    /// Reported rather than tolerated: with an empty font database `cosmic-text`
    /// silently lays out zero glyphs, so every sticky would auto-fit to the maximum
    /// size and render blank — a failure that looks like a renderer bug and would
    /// be debugged as one.
    #[error("no fonts are available: install a system font or supply one with TextEngine::with_fonts")]
    NoFontsAvailable,
    /// Fonts were found, but none is an upright face of normal width.
    ///
    /// Every plain run asks the shaper for one, and cosmic-text panics (`no default font
    /// found`) when no face at all matches a request's style and width; under `panic =
    /// "abort"` that ends the process on the first frame with words in it. An engine that
    /// would do that is refused when it is built instead.
    #[error("none of the fonts is an upright face of normal width, so plain text cannot be shaped")]
    NoUprightFont,
    /// A font file sent to [`TextEngine::add_fallback_face`](crate::TextEngine::add_fallback_face)
    /// holds no face this engine can read.
    #[error("the font file holds no readable face")]
    UnreadableFont,
}

/// Convenience alias for fallible setup in this crate.
pub type Result<T> = std::result::Result<T, TextError>;
