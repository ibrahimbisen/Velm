//! Auto-fit: the largest font size at which text still fits a box.
//!
//! Miro writes `"fs": 0, "fsa": 1` on a widget whose text is auto-sized —
//! `docs/02-miro-formats.md` §2.2 — and the importer turns that into
//! `TextStyle::font_size == None`. **Every sticky on the reference board is in that
//! state**, so this is not an edge case: without it, 44 of 44 stickies import at
//! whatever default the renderer picks and none of them match the SVG oracle.
//!
//! There is no closed form. Wrapping makes height a step function of font size —
//! one extra point can push a word onto a new line and add a whole line of height —
//! so the size is *searched* for, not solved.
//!
//! ## Why a binary search is sound here
//!
//! The search assumes "fits" is monotone: if the text fits at size *s*, it fits at
//! every smaller size. That is not a theorem — a pathological wrap can leave a
//! narrow box slightly happier at a larger size — but it holds for every input a
//! board contains, and the alternative (a linear scan at 0.25px granularity over a
//! 400px range) costs 1,600 shaping passes per sticky against about a dozen.
//!
//! The result is a *lower* bound: [`TextEngine::fit_font_size`] returns a size that
//! is known to fit, never one that is merely close. A sticky that overflows its own
//! border is the visible failure; one that is a quarter-point small is not.
//!
//! ## Words stay whole: [`TextEngine::fit_whole_words`]
//!
//! The search wraps the way cosmic-text's `Wrap::WordOrGlyph` does: at word boundaries,
//! and inside a word only when the word is wider than the line by itself. Height is usually
//! what binds, so the largest size that fits can be one at which a long word no longer fits
//! its line, and the search takes it because the cut word still fits the box: a sticky
//! reading "reconnec / t edge" or "onboard / ing". Miro shrinks the type instead, until
//! every word fits its line, and cuts a word only when no legible size would hold it.
//! [`TextEngine::whole_word_size`] is that rule, applied to the size the search found, and
//! [`TextEngine::fit_whole_words`] is the two together, which is what every auto-fitted
//! block on the canvas, in the browser and in an export is set at.
//!
//! The rule is VA's, written for the browser (`vellum-web/src/words.rs`) and moved here so
//! the Mac, the tab and the exporter run one derivation. `fit_font_size` itself is left as
//! it was, because it is the part checked against Miro's SVG oracle.

use crate::layout::{Layout, LayoutParams, MAX_FONT_SIZE, MIN_FONT_SIZE, TextEngine, paragraph_starts};
use crate::span::StyledText;

/// The area auto-fitted text must fit inside, in layout px.
///
/// This is the widget's *inner* box: Miro insets sticky text from the note's edge,
/// and resolving that padding is the caller's job, not the text engine's.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FitBox {
    pub width: f32,
    pub height: f32,
}

impl FitBox {
    pub const fn new(width: f32, height: f32) -> Self {
        Self { width, height }
    }
}

/// Bounds and precision for the search.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AutoFit {
    /// Floor. Returned unchanged when even this overflows, so text is always laid
    /// out at a legible size and simply overflows — which is what Miro does too.
    pub min_font_size: f32,
    /// Ceiling, before the box's own height narrows it further.
    pub max_font_size: f32,
    /// The search stops once the bracket is this narrow. A quarter of a pixel is
    /// below what any renderer can show and costs about eleven shaping passes over
    /// the default range.
    pub tolerance: f32,
}

impl Default for AutoFit {
    fn default() -> Self {
        // 8px is Miro's own smallest selectable size; 400px is past the largest a
        // sticky can reach, and the box height usually binds long before it.
        Self { min_font_size: 8.0, max_font_size: 400.0, tolerance: 0.25 }
    }
}

/// Slack allowed when comparing a measured extent against the box.
///
/// Shaping accumulates advances in `f32`, so a line that exactly fills its box can
/// measure a few ten-thousandths over. Without this the search rejects the correct
/// answer and returns the size below it.
const FIT_EPSILON: f32 = 0.01;

impl TextEngine {
    /// The largest font size at which `text` fits `area`, to within
    /// [`AutoFit::tolerance`].
    ///
    /// `params.font_size` and `params.max_width` are ignored: the size is what is
    /// being searched for, and the wrap width is `area.width` by definition.
    /// Everything else — family, line height, alignment — is honoured, because all
    /// of them change where the text wraps.
    pub fn fit_font_size(
        &mut self,
        text: &StyledText,
        params: &LayoutParams,
        area: FitBox,
        options: &AutoFit,
    ) -> f32 {
        let floor = options.min_font_size.clamp(MIN_FONT_SIZE, MAX_FONT_SIZE);

        // One line at size s is `s × line_height` tall, so nothing above
        // `height / line_height` can ever fit. Deriving the ceiling from the box
        // rather than the options is what keeps the search to ~11 passes on a
        // sticky instead of ~11 on a range that is mostly hopeless.
        let line_height_factor = params.effective_line_height() / params.effective_font_size();
        let from_box = if area.height.is_finite() && area.height > 0.0 {
            area.height / line_height_factor
        } else {
            floor
        };
        let ceiling = options.max_font_size.min(from_box).clamp(floor, MAX_FONT_SIZE);

        if !self.fits(text, params, area, floor) {
            // Overflowing at the floor is a real outcome, not a failure: the text
            // is simply too long for the widget and the caller clips it.
            return floor;
        }
        if self.fits(text, params, area, ceiling) {
            return ceiling;
        }

        let tolerance = options.tolerance.max(f32::EPSILON);
        let (mut fits, mut overflows) = (floor, ceiling);
        while overflows - fits > tolerance {
            let midpoint = fits + (overflows - fits) / 2.0;
            // Guard against the bracket stalling on a midpoint that rounds to an
            // endpoint, which f32 can do once the interval is tiny.
            if midpoint <= fits || midpoint >= overflows {
                break;
            }
            if self.fits(text, params, area, midpoint) {
                fits = midpoint;
            } else {
                overflows = midpoint;
            }
        }
        fits
    }

    /// Whether `text` at `font_size` stays inside `area` when wrapped to its width.
    ///
    /// The width test is not redundant with wrapping: `Wrap::WordOrGlyph` breaks
    /// inside a word only as a last resort, and a single glyph wider than the box
    /// still overflows it.
    fn fits(
        &mut self,
        text: &StyledText,
        params: &LayoutParams,
        area: FitBox,
        font_size: f32,
    ) -> bool {
        let probe = params.with_font_size(font_size).with_max_width(Some(area.width));
        let extent = self.measure(text, &probe);
        extent.width <= area.width + FIT_EPSILON && extent.height <= area.height + FIT_EPSILON
    }

    /// The size an auto-fitted block is set at: [`Self::fit_font_size`], then
    /// [`Self::whole_word_size`] at the box's width. See the module docs.
    pub fn fit_whole_words(
        &mut self,
        text: &StyledText,
        params: &LayoutParams,
        area: FitBox,
        options: &AutoFit,
    ) -> f32 {
        let fitted = self.fit_font_size(text, params, area, options);
        self.whole_word_size(text, params, area.width, fitted, options)
    }

    /// The size auto-fitted `text` is set at in a box `width` wide: `fitted` (what
    /// [`Self::fit_font_size`] found) or, when that cuts a word, the largest smaller size
    /// that keeps every word whole, to within `options.tolerance`.
    ///
    /// When even `options.min_font_size` cuts a word, no size keeps every word whole and
    /// `fitted` is kept: the word is too long for the box at any legible size, and cutting it
    /// at the largest size that fits beats cutting it at the smallest. A smaller size still
    /// fits the box wherever `fitted` did — the same monotonicity the search rests on.
    pub fn whole_word_size(
        &mut self,
        text: &StyledText,
        params: &LayoutParams,
        width: f32,
        fitted: f32,
        options: &AutoFit,
    ) -> f32 {
        let plain = text.to_plain();
        let mut cuts = |size: f32| {
            let probe = params.with_font_size(size).with_max_width(Some(width));
            cuts_a_word(&self.layout(text, &probe), &plain)
        };
        if !cuts(fitted) {
            return fitted;
        }
        let floor = options.min_font_size;
        if floor >= fitted || cuts(floor) {
            return fitted;
        }
        let tolerance = options.tolerance.max(f32::EPSILON);
        let (mut whole, mut cut) = (floor, fitted);
        while cut - whole > tolerance {
            let midpoint = whole + (cut - whole) / 2.0;
            // The bracket can stall on a midpoint that rounds to an end once it is tiny.
            if midpoint <= whole || midpoint >= cut {
                break;
            }
            if cuts(midpoint) {
                cut = midpoint;
            } else {
                whole = midpoint;
            }
        }
        whole
    }
}

/// Whether some visual line of `layout` begins inside a word of `text`, the plain string the
/// layout was made from (`StyledText::to_plain`).
///
/// A cut is a visual line that starts where the line breaker allows no break. The break
/// opportunities are `unicode_linebreak`'s — the crate cosmic-text forms its words with
/// (`shape.rs`, `linebreaks`) — so a break after a space or a hyphen, between two
/// ideographs, or at a soft hyphen is a word boundary here exactly as it is to the wrapper,
/// and only the glyph-level fallback counts as a cut. A line boundary beside whitespace is
/// never a cut either: cosmic-text may hang a wrapped space on either side of the break.
pub fn cuts_a_word(layout: &Layout, text: &str) -> bool {
    let starts = paragraph_starts(text);
    for pair in layout.lines.windows(2) {
        let (before, after) = (&pair[0], &pair[1]);
        // A new paragraph starts on a new line by definition.
        if before.paragraph != after.paragraph {
            continue;
        }
        // Clusters are byte ranges within the paragraph; the lowest on a line is where the
        // line starts in reading order, whichever way it is drawn.
        let Some(local) = after.glyphs.iter().map(|glyph| glyph.cluster.start).min() else {
            continue;
        };
        let Some(&start) = starts.get(after.paragraph) else { continue };
        let end = starts.get(after.paragraph + 1).map_or(text.len(), |next| next - 1);
        let Some(paragraph) = text.get(start..end) else { continue };
        if local == 0 || local >= paragraph.len() || !paragraph.is_char_boundary(local) {
            continue;
        }
        let previous = paragraph[..local].chars().next_back();
        let next = paragraph[local..].chars().next();
        if previous.is_some_and(char::is_whitespace) || next.is_some_and(char::is_whitespace) {
            continue;
        }
        if !unicode_linebreak::linebreaks(paragraph).any(|(at, _)| at == local) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::tests::engine;
    use crate::span::{SpanStyle, TextSpan};

    fn sticky_params() -> LayoutParams {
        // The reference board's stickies: `ffn: "Noto Sans"`, `ta: "c"`, `lh: 1.36`.
        LayoutParams { line_height: 1.36, ..LayoutParams::default() }
    }

    /// The contract: the size returned fits, and the next quantum up does not.
    /// Everything else about auto-fit is a detail; this is the whole promise.
    #[test]
    fn the_result_fits_and_is_maximal_to_within_the_tolerance() {
        let text = StyledText::plain("The quick brown fox jumps over the lazy dog");
        let area = FitBox::new(200.0, 120.0);
        let options = AutoFit::default();
        let params = sticky_params();
        let mut engine = engine();

        let size = engine.fit_font_size(&text, &params, area, &options);
        assert!(size > options.min_font_size, "the box is roomy enough to grow into");

        let fitted = engine.measure(&text, &params.with_font_size(size).with_max_width(Some(area.width)));
        assert!(fitted.width <= area.width + 0.01, "{fitted:?}");
        assert!(fitted.height <= area.height + 0.01, "{fitted:?}");

        let over = size + options.tolerance * 2.0;
        let overflowed =
            engine.measure(&text, &params.with_font_size(over).with_max_width(Some(area.width)));
        assert!(
            overflowed.width > area.width + 0.01 || overflowed.height > area.height + 0.01,
            "size {size} was not maximal: {over} still fits as {overflowed:?}"
        );
    }

    /// A bigger box must never fit a smaller size — the property that makes the
    /// search meaningful at all.
    #[test]
    fn a_larger_box_never_yields_a_smaller_size() {
        let text = StyledText::plain("Sensors and actuators");
        let params = sticky_params();
        let options = AutoFit::default();
        let mut engine = engine();
        let mut previous = 0.0;
        for scale in [1.0, 1.5, 2.0, 4.0, 8.0] {
            let size = engine.fit_font_size(
                &text,
                &params,
                FitBox::new(100.0 * scale, 60.0 * scale),
                &options,
            );
            assert!(size >= previous, "shrank from {previous} to {size} at scale {scale}");
            previous = size;
        }
    }

    /// More text in the same box must not be set larger.
    #[test]
    fn more_text_never_yields_a_larger_size() {
        let params = sticky_params();
        let options = AutoFit::default();
        let area = FitBox::new(180.0, 180.0);
        let mut engine = engine();
        let short = engine.fit_font_size(&StyledText::plain("fan"), &params, area, &options);
        let long = engine.fit_font_size(
            &StyledText::plain("fan control module, rear left, harness side"),
            &params,
            area,
            &options,
        );
        assert!(long < short, "short {short} long {long}");
    }

    #[test]
    fn text_that_cannot_fit_returns_the_floor_rather_than_failing() {
        let text = StyledText::plain("overflowing ".repeat(200));
        let options = AutoFit::default();
        let size =
            engine().fit_font_size(&text, &sticky_params(), FitBox::new(40.0, 20.0), &options);
        assert_eq!(size, options.min_font_size);
    }

    /// A single line cannot be taller than the box, which is where the ceiling
    /// comes from. Without it the search would spend its budget above any size
    /// that could possibly fit.
    #[test]
    fn the_ceiling_comes_from_the_box_height() {
        let params = LayoutParams { line_height: 1.0, ..LayoutParams::default() };
        let options = AutoFit { max_font_size: 10_000.0, ..AutoFit::default() };
        // One short word in a wide, 50px-tall box: height binds, not width.
        let size =
            engine().fit_font_size(&StyledText::plain("a"), &params, FitBox::new(5000.0, 50.0), &options);
        assert!(size <= 50.0 + options.tolerance, "{size}");
        assert!(size > 40.0, "{size} should be close to the 50px ceiling");
    }

    /// Empty text has no glyphs to bound it, so it fills the box up to the ceiling.
    /// The caret in an empty sticky is then the size the first typed character
    /// will be, which is what Miro shows.
    #[test]
    fn empty_text_takes_the_ceiling() {
        let params = LayoutParams { line_height: 1.0, ..LayoutParams::default() };
        let options = AutoFit { max_font_size: 60.0, ..AutoFit::default() };
        let size =
            engine().fit_font_size(&StyledText::default(), &params, FitBox::new(200.0, 200.0), &options);
        assert_eq!(size, 60.0);
    }

    /// A degenerate box must return a legible floor rather than zero or NaN.
    #[test]
    fn degenerate_boxes_degrade_to_the_floor() {
        let text = StyledText::plain("fan");
        let params = sticky_params();
        let options = AutoFit::default();
        let mut engine = engine();
        for area in [
            FitBox::new(0.0, 0.0),
            FitBox::new(-10.0, -10.0),
            FitBox::new(f32::NAN, f32::NAN),
            FitBox::new(200.0, 0.0),
        ] {
            let size = engine.fit_font_size(&text, &params, area, &options);
            assert_eq!(size, options.min_font_size, "{area:?}");
        }
    }

    /// Hard line breaks bind the height, so the verified sticky body — which ends
    /// in one — must be set smaller than the same word without it.
    #[test]
    fn the_blank_line_in_the_verified_sticky_costs_font_size() {
        let params = sticky_params();
        let options = AutoFit::default();
        let area = FitBox::new(199.0, 228.0); // the real sticky's size
        let mut engine = engine();
        let with_blank = engine.fit_font_size(
            &crate::from_miro_html("<p>fan</p><p><br /></p>"),
            &params,
            area,
            &options,
        );
        let without = engine.fit_font_size(&crate::from_miro_html("<p>fan</p>"), &params, area, &options);
        assert!(with_blank < without, "with {with_blank} without {without}");
    }

    /// Bold text is wider, so it must not be auto-fitted as if it were regular.
    #[test]
    fn span_formatting_participates_in_the_fit() {
        let params = sticky_params();
        let options = AutoFit::default();
        let area = FitBox::new(150.0, 60.0);
        let mut engine = engine();
        let regular = engine.fit_font_size(&StyledText::plain("nnnnnnnnnn"), &params, area, &options);
        let bold = engine.fit_font_size(
            &StyledText::from_spans([TextSpan::new("nnnnnnnnnn", SpanStyle::bold())]),
            &params,
            area,
            &options,
        );
        assert!(bold <= regular, "regular {regular} bold {bold}");
    }

    /// Options that make no sense must not produce a NaN or an infinite loop.
    #[test]
    fn inverted_and_zero_bounds_terminate() {
        let text = StyledText::plain("fan");
        let params = sticky_params();
        let mut engine = engine();
        let inverted = AutoFit { min_font_size: 100.0, max_font_size: 10.0, tolerance: 0.25 };
        let size = engine.fit_font_size(&text, &params, FitBox::new(300.0, 300.0), &inverted);
        assert!(size.is_finite() && size > 0.0, "{size}");

        let zero_tolerance = AutoFit { tolerance: 0.0, ..AutoFit::default() };
        let size = engine.fit_font_size(&text, &params, FitBox::new(300.0, 300.0), &zero_tolerance);
        assert!(size.is_finite() && size > 0.0, "{size}");
    }

    /// The tab's own engine and parameters (`vellum-web`'s `resolve_size`), so these are the
    /// numbers a browser and a Mac both set.
    fn whole_engine() -> TextEngine {
        crate::layout::tests::bundle_only()
    }

    fn wrap(width: f32) -> LayoutParams {
        LayoutParams { max_width: Some(width), ..LayoutParams::default() }
    }

    fn cuts_at(engine: &mut TextEngine, text: &str, size: f32, width: f32) -> bool {
        let styled = StyledText::plain(text);
        let layout = engine.layout(&styled, &wrap(width).with_font_size(size));
        cuts_a_word(&layout, text)
    }

    fn lines_at(engine: &mut TextEngine, text: &str, size: f32, width: f32) -> usize {
        engine.layout(&StyledText::plain(text), &wrap(width).with_font_size(size)).lines.len()
    }

    /// The search's size and the size the block is set at.
    fn both(engine: &mut TextEngine, text: &str, width: f32, height: f32) -> (f32, f32) {
        let styled = StyledText::plain(text);
        let (options, params, area) = (AutoFit::default(), wrap(width), FitBox::new(width, height));
        let found = engine.fit_font_size(&styled, &params, area, &options);
        let kept = engine.fit_whole_words(&styled, &params, area, &options);
        assert_eq!(kept, engine.whole_word_size(&styled, &params, width, found, &options));
        (found, kept)
    }

    /// VA's defect, on both clients: wherever the search cuts a word, the size comes down
    /// until none is cut — over every sticky shape from narrow and tall to wide and short,
    /// rather than one box picked to show it. A/B: with `fit_font_size` alone, every
    /// `reproduced` box reads "reconnec / t" or "onboard / ing".
    #[test]
    fn wherever_the_search_cuts_a_word_the_size_comes_down_until_none_is_cut() {
        let mut engine = whole_engine();
        let options = AutoFit::default();
        for text in ["reconnect edge", "onboarding", "Weekly reconnect with the onboarding team"] {
            let mut reproduced = 0;
            for width in (80..=320).step_by(20).map(|w| w as f32) {
                for height in [120.0, 228.0, 360.0] {
                    let (found, kept) = both(&mut engine, text, width, height);
                    let shape = format!("{text:?} in {width}x{height}");
                    if !cuts_at(&mut engine, text, found, width) {
                        assert_eq!(kept, found, "{shape}: nothing was cut, so nothing may change");
                        continue;
                    }
                    if cuts_at(&mut engine, text, options.min_font_size, width) {
                        assert_eq!(kept, found, "{shape}: too long at any size keeps the search's");
                        continue;
                    }
                    reproduced += 1;
                    assert!(kept < found, "{shape}: {kept} vs {found}");
                    assert!(!cuts_at(&mut engine, text, kept, width), "{shape}: still cut at {kept}");
                    let step = kept + options.tolerance * 2.0;
                    assert!(
                        cuts_at(&mut engine, text, step, width),
                        "{shape}: {step} keeps every word whole too, so {kept} is not the largest"
                    );
                    let extent =
                        engine.measure(&StyledText::plain(text), &wrap(width).with_font_size(kept));
                    assert!(
                        extent.width <= width + 0.01 && extent.height <= height + 0.01,
                        "{shape}: {extent:?}"
                    );
                }
            }
            assert!(reproduced > 0, "{text:?}: no box made the search cut a word");
        }
    }

    #[test]
    fn text_whose_words_are_already_whole_keeps_the_size_the_search_found() {
        let mut engine = whole_engine();
        for (text, width, height) in [
            ("The quick brown fox", 300.0, 200.0),
            ("Ship it", 199.0, 228.0),
            ("a b c d e f g h i j k l m n o p", 120.0, 300.0),
        ] {
            let (found, kept) = both(&mut engine, text, width, height);
            assert!(!cuts_at(&mut engine, text, found, width), "{text:?}");
            assert_eq!(kept, found, "{text:?}");
        }
    }

    #[test]
    fn a_word_too_long_for_the_box_at_any_size_keeps_the_largest_size_that_fits() {
        let mut engine = whole_engine();
        let text = "Kraftfahrzeughaftpflichtversicherung";
        let (found, kept) = both(&mut engine, text, 40.0, 400.0);
        assert!(cuts_at(&mut engine, text, AutoFit::default().min_font_size, 40.0));
        assert_eq!(kept, found, "cutting it at the smallest size would only make it harder to read");
    }

    #[test]
    fn breaks_the_line_breaker_allows_are_not_cuts() {
        let mut engine = whole_engine();
        let word = "Kraftfahrzeughaftpflichtversicherung";
        assert!(lines_at(&mut engine, word, 24.0, 60.0) > 1);
        assert!(cuts_at(&mut engine, word, 24.0, 60.0), "a glyph-level break is a cut");
        assert!(!cuts_at(&mut engine, word, 24.0, 2000.0), "one line, nothing to cut");
        assert_eq!(lines_at(&mut engine, "hello world", 40.0, 150.0), 2);
        assert!(!cuts_at(&mut engine, "hello world", 40.0, 150.0), "after a space");
        assert!(lines_at(&mut engine, "well-known", 40.0, 150.0) > 1);
        assert!(!cuts_at(&mut engine, "well-known", 40.0, 150.0), "after a hyphen");
        let ideographs = "日本語のテキストです";
        assert!(lines_at(&mut engine, ideographs, 40.0, 90.0) > 1);
        assert!(!cuts_at(&mut engine, ideographs, 40.0, 90.0), "between ideographs");
        assert_eq!(lines_at(&mut engine, "alpha\nbeta", 20.0, 1000.0), 2);
        assert!(!cuts_at(&mut engine, "alpha\nbeta", 20.0, 1000.0), "a new paragraph");
    }

    /// A bold run inside a word is still one word: the cut is found through the real layout,
    /// spans and all.
    #[test]
    fn a_styled_word_is_measured_as_it_is_drawn() {
        let mut engine = whole_engine();
        let text = StyledText::from_spans([
            TextSpan::plain("re"),
            TextSpan::new("connect", SpanStyle::bold()),
            TextSpan::plain(" edge"),
        ]);
        let (options, params) = (AutoFit::default(), wrap(200.0));
        let found = engine.fit_font_size(&text, &params, FitBox::new(200.0, 228.0), &options);
        let kept = engine.fit_whole_words(&text, &params, FitBox::new(200.0, 228.0), &options);
        let layout = engine.layout(&text, &params.with_font_size(kept).with_max_width(Some(200.0)));
        assert!(!cuts_a_word(&layout, &text.to_plain()), "{kept}");
        assert!(kept <= found);
    }
}
