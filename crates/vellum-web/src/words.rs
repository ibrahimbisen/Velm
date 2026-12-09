//! Auto-fitted text keeps its words whole.
//!
//! [`TextEngine::fit_font_size`] searches for the largest size at which a block fits its box,
//! wrapping the way cosmic-text's `Wrap::WordOrGlyph` does: at word boundaries, and inside a
//! word only when the word is wider than the line by itself. Height is usually what binds, so
//! the largest size that fits can be one at which a long word no longer fits its line — and
//! the search takes it, because the cut word still fits the box: a sticky reading
//! "reconnec / t edge" or "onboard / ing". Miro shrinks the type instead, until every word
//! fits its line, and cuts a word only when no legible size would hold it.
//! [`whole_word_size`] is that rule, applied to the size the search found.
//!
//! The desktop behaves the way the tab did — `vellum_app::actions`' README fixture widens its
//! stickies to dodge it ("a narrow note makes it pick a size at which a single long word no
//! longer fits the line — so it breaks mid-word") — and `vellum-text` is shared with it and
//! checked against Miro's SVG oracle, which is why the rule sits here, on the tab's side.
//!
//! # What counts as a cut
//!
//! A visual line that starts where the line breaker allows no break. The break opportunities
//! are `unicode_linebreak`'s — the crate cosmic-text forms its words with (`shape.rs`,
//! `linebreaks`) — so a break after a space or a hyphen, between two ideographs, or at a soft
//! hyphen is a word boundary here exactly as it is to the wrapper, and only the glyph-level
//! fallback counts as a cut. A line boundary beside whitespace is never a cut either:
//! cosmic-text may hang a wrapped space on either side of the break.

use vellum_text::{AutoFit, Layout, LayoutParams, StyledText, TextEngine};

/// Byte offset where each paragraph of `text` begins: after every `\n`, which is what
/// cosmic-text splits paragraphs on and what [`vellum_text::LaidOutLine::paragraph`] counts.
fn paragraph_starts(text: &str) -> Vec<usize> {
    let mut starts = vec![0];
    starts.extend(text.match_indices('\n').map(|(at, _)| at + 1));
    starts
}

/// Whether some visual line of `layout` begins inside a word of `text`, the plain string the
/// layout was made from (`StyledText::to_plain`).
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

/// The size auto-fitted `text` is set at in a box `width` wide: `fitted` — what
/// [`TextEngine::fit_font_size`] found — or, when that cuts a word, the largest smaller size
/// that keeps every word whole, to within `options.tolerance`.
///
/// When even `options.min_font_size` cuts a word, no size keeps every word whole and `fitted`
/// is kept: the word is too long for the box at any legible size, and cutting it at the
/// largest size that fits beats cutting it at the smallest. A smaller size still fits the box
/// wherever `fitted` did — the same monotonicity the search itself rests on.
pub fn whole_word_size(
    engine: &mut TextEngine,
    text: &StyledText,
    params: &LayoutParams,
    width: f32,
    fitted: f32,
    options: &AutoFit,
) -> f32 {
    let plain = text.to_plain();
    let mut cuts = |size: f32| {
        let probe = params.with_font_size(size).with_max_width(Some(width));
        cuts_a_word(&engine.layout(text, &probe), &plain)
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
