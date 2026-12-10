//! An export's words before it is written (QA-12): the faces they need, and the characters
//! that would still come out as NO GLYPH boxes.
//!
//! # Why an export waits for faces
//!
//! A tab's engine holds Inter and nothing else. The machine's faces for every other script and
//! for emoji come from velmd as the board's words ask for them (`vellum_text::fallback`,
//! `web/fonts.js`), and on screen a block drawn before its face arrived heals on the next frame.
//! A file is written once. So the first PNG of words not yet on screen drew them as boxes and
//! measured the widgets around the boxes, and an SVG or a PDF broke and auto-fitted its lines
//! to the boxes' widths. Now an export first asks for every face its words need — the walk in
//! `download/raster.rs`, which notes through [`Needs`] — then `web/export.js` waits for
//! `web/fonts.js` to have them, with a time limit, and looks again ([`Needs::add`] with
//! `check`): characters that would still be boxes are named to the person rather than drawn
//! in silence.
//!
//! A PDF's lines its writer cannot set (Arabic, Thai, Japanese, colour emoji) are then drawn
//! by this tab's engine where the line goes, with their words set invisibly over the picture:
//! `vellum_project::pictured`, which the desktop shares (`download/vector.rs` calls it).
//!
//! Pure — no `crate::` paths — so `tests/export_glyphs.rs` builds it natively by `#[path]`.

use std::collections::BTreeSet;

use vellum_text::{FallbackRequests, LayoutParams, StyledText, TextEngine, needs_no_glyph};

/// What an export's words need, gathered over its scope.
#[derive(Debug, Default)]
pub struct Needs {
    /// Blocks and labels looked at.
    pub texts: usize,
    /// Characters no face here draws as the desktop does, with the weight they were wanted in.
    pub wanted: BTreeSet<(char, bool)>,
    /// Characters that come out as NO GLYPH in their own words: no face here maps them.
    pub boxes: BTreeSet<char>,
    /// Whether looking queued a request for a face that had not been asked for before.
    pub asked: bool,
}

impl Needs {
    /// Looks at one block's words. With `fonts`, asks for what they need, exactly as a block the
    /// canvas shapes does (each character once per weight, ever: `FallbackRequests`). With
    /// `check`, lays out the words a face is missing for and records which characters come out
    /// as boxes. A block of characters every face here covers costs one pass over them.
    pub fn add(
        &mut self,
        engine: &mut TextEngine,
        fonts: Option<&mut FallbackRequests>,
        text: &StyledText,
        check: bool,
    ) {
        if text.is_empty() {
            return;
        }
        self.texts += 1;
        let uncovered = engine.uncovered(text);
        if uncovered.is_empty() {
            return;
        }
        if let Some(fonts) = fonts {
            self.asked |= fonts.note(engine, text);
        }
        self.wanted
            .extend(uncovered.iter().map(|wanted| (wanted.ch, wanted.bold)));
        if check {
            self.boxes.extend(boxes_in(engine, text));
        }
    }

    /// The characters wanted, each once, in code point order.
    pub fn wanted_chars(&self) -> String {
        let mut seen = BTreeSet::new();
        self.wanted
            .iter()
            .filter(|(ch, _)| seen.insert(*ch))
            .map(|(ch, _)| *ch)
            .collect()
    }

    /// The characters that would be boxes, each once, in code point order.
    pub fn box_chars(&self) -> String {
        self.boxes.iter().collect()
    }
}

/// The characters of `text` that come out as NO GLYPH (glyph 0) when it is laid out — no face
/// here maps them — read in their own words, so a sequence a face joins into one picture (a
/// flag, a family, a keycap) is not counted in pieces.
pub fn boxes_in(engine: &mut TextEngine, text: &StyledText) -> BTreeSet<char> {
    let plain = text.to_plain();
    let layout = engine.layout(text, &LayoutParams::default());
    // A glyph's cluster is a byte range within its paragraph, as `vellum-project`'s
    // `shaped_block` reads it too.
    let starts: Vec<usize> = std::iter::once(0)
        .chain(plain.match_indices('\n').map(|(at, _)| at + 1))
        .collect();
    let mut boxes = BTreeSet::new();
    for line in &layout.lines {
        let start = starts.get(line.paragraph).copied().unwrap_or(0);
        for glyph in line.glyphs.iter().filter(|glyph| glyph.glyph_id == 0) {
            let range = start + glyph.cluster.start..start + glyph.cluster.end;
            if let Some(cluster) = plain.get(range) {
                boxes.extend(cluster.chars().filter(|ch| !needs_no_glyph(*ch)));
            }
        }
    }
    boxes
}
