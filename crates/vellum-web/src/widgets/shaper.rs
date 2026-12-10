//! What the four widgets measure their words with: the one text engine, and the font requests
//! every label they measure adds to (QA-4).
//!
//! A widget's words are shaped twice. Here, to size what holds them — a table's columns and
//! rows, a mind map's nodes, a kanban card's height, a chart's axis band — and in
//! `crate::text`, which draws them into those boxes. A tab starts with Inter alone, and the
//! faces for Arabic, Japanese, emoji and the rest come from velmd once a block has asked for
//! them (`vellum_text::fallback`, `web/fonts.js`). `crate::text` asks for every block it
//! shapes; this asks for every label a widget measures, so:
//!
//! - **a chart's words ask too.** No front end draws them (`widgets.rs`' module docs), but the
//!   axis band is sized from their widths, and the desktop measures those against the faces
//!   that map them. Without this a chart whose only Thai is its categories never asks for Thai,
//!   and its bars stay placed around NO GLYPH boxes;
//! - **a widget asks on the frame it is first laid out**, and a word measured but not drawn —
//!   greeked at a low zoom, scrolled under another — asks as well.
//!
//! When a face arrives `lib.rs` (`velm_font_add`) drops every widget's cached layout, so each
//! is measured again with it on the next frame, and `crate::text` drops its shaped blocks.
//!
//! Noting is cheap and idempotent: `FallbackRequests` asks for each character once per weight,
//! ever, so a widget laid out on every press (`crate::caret::widget`) asks nothing twice. A
//! Latin label costs one pass over its characters, as in `crate::text`.
//!
//! It also counts, per layout, the labels it was asked about and how many of them held a
//! character no face here maps ([`Glyphs`]): `velm_widget_font_report` sums them for a test
//! harness, which is how a chart's words, which nothing draws, can be seen to have their faces.

use vellum_text::{FallbackRequests, LayoutParams, StyledText, TextEngine, TextExtent};

/// The engine, with the requests beside it (`TextLayer::shaper`).
pub(crate) struct Shaper<'a> {
    engine: &'a mut TextEngine,
    fonts: Option<&'a mut FallbackRequests>,
    /// Every label noted so far, and the ones among them no face here fully maps.
    tally: Glyphs,
}

/// Labels a layout measured, and how many of them held a character no face here maps (a NO
/// GLYPH in the measurement, until its face arrives and the layout is measured again).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Glyphs {
    pub(crate) labels: usize,
    pub(crate) missing: usize,
}

impl Glyphs {
    /// What was counted after `before`.
    pub(crate) const fn since(self, before: Self) -> Self {
        Self {
            labels: self.labels.saturating_sub(before.labels),
            missing: self.missing.saturating_sub(before.missing),
        }
    }
}

impl<'a> From<(&'a mut TextEngine, &'a mut FallbackRequests)> for Shaper<'a> {
    /// `TextLayer::shaper()`: measures, and asks for what the words need.
    fn from((engine, fonts): (&'a mut TextEngine, &'a mut FallbackRequests)) -> Self {
        Self { engine, fonts: Some(fonts), tally: Glyphs::default() }
    }
}

/// ⚠ An engine alone measures and asks for nothing. Kept only for `download/paint.rs`'s
/// `text.engine_mut()` until it passes `text.shaper()` as `lib.rs` does (VWEB -> VG 19:40);
/// then this goes, so no caller can measure a widget without asking for its faces.
impl<'a> From<&'a mut TextEngine> for Shaper<'a> {
    fn from(engine: &'a mut TextEngine) -> Self {
        Self { engine, fonts: None, tally: Glyphs::default() }
    }
}

impl Shaper<'_> {
    /// Asks for what `text` needs and no face here maps. `true` when something new was asked.
    pub(crate) fn note(&mut self, text: &StyledText) -> bool {
        self.tally.labels += 1;
        // The common case — every character mapped — costs this one pass and no more.
        if self.engine.uncovered(text).is_empty() {
            return false;
        }
        self.tally.missing += 1;
        match self.fonts.as_deref_mut() {
            Some(fonts) => fonts.note(self.engine, text),
            None => false,
        }
    }

    /// Everything counted so far; [`Glyphs::since`] turns two readings into one layout's.
    pub(crate) const fn tally(&self) -> Glyphs {
        self.tally
    }

    /// The extent of `text`, after asking for what it needs.
    pub(crate) fn measure(&mut self, text: &StyledText, params: &LayoutParams) -> TextExtent {
        self.note(text);
        self.engine.measure(text, params)
    }

    /// Another question about words already passed to [`Self::measure`] (a narrower width, the
    /// longest word): measured without asking again.
    pub(crate) fn measure_again(&mut self, text: &StyledText, params: &LayoutParams) -> TextExtent {
        self.engine.measure(text, params)
    }
}
