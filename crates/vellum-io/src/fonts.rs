//! A generic fallback for the text in an exported SVG.
//!
//! `vellum-export`'s SVG writer used to name one family per run — `font-family="Inter"` — and
//! nothing after it. Where that face is missing, a browser draws the text in its default
//! **serif** (Times), which is how every history preview looked: a preview is an SVG shown
//! through `<img>`, and an image can use the fonts installed on the machine but never the
//! page's own web fonts. An exported file opened on a machine without Inter did the same.
//!
//! [`with_font_fallback`] appends the interface's own stack (`web/tokens.css`
//! `--velm-font-sans`) after each family, ending in the generic `sans-serif`, so the text is
//! drawn in Inter where Inter is installed and in the system's interface face everywhere else.
//! A family that already names a fallback (it holds a comma) is left as it is, so this is a
//! no-op on an SVG whose writer already does it.
//!
//! The writer now does (VNATIVE, for the desktop's and velmd's exports too), with this same
//! stack, so on `vellum-export` output this returns its input unchanged. It stays as the guard
//! for an SVG written any other way.

/// The stack after the face itself: `tokens.css`'s `--velm-font-sans`, in single quotes so
/// it sits inside a double-quoted attribute as it is. One constant, the writer's, so the two
/// cannot drift.
pub use vellum_export::svg::FONT_FALLBACK;

const KEY: &str = "font-family=\"";

/// `svg` with [`FONT_FALLBACK`] after every `font-family` attribute that names one family.
///
/// ⚠ **Only inside tags.** A run's own words are XML text, where the writer escapes `<` and
/// `>` but not `"` — so a sticky note that says `font-family="x"` is text this must not touch.
/// Every `<` in the writer's output opens a tag (no comments, no CDATA, no `<style>`), and an
/// attribute value cannot hold a raw `"` (`escape_attr`), so a tag's `font-family="` is always
/// the attribute and its next `"` always ends it.
pub fn with_font_fallback(svg: &str) -> String {
    if !svg.contains(KEY) {
        return svg.to_owned();
    }
    let mut out = String::with_capacity(svg.len() + 1024);
    let mut rest = svg;
    while let Some((text, after)) = rest.split_once('<') {
        out.push_str(text);
        out.push('<');
        match after.split_once('>') {
            Some((tag, tail)) => {
                push_tag(&mut out, tag);
                out.push('>');
                rest = tail;
            }
            None => {
                // An unterminated tag is not the writer's; copied as it is.
                out.push_str(after);
                return out;
            }
        }
    }
    out.push_str(rest);
    out
}

/// One tag's inside, with the fallback after each single-family `font-family`.
fn push_tag(out: &mut String, tag: &str) {
    let mut rest = tag;
    while let Some((before, after)) = rest.split_once(KEY) {
        out.push_str(before);
        out.push_str(KEY);
        let Some((family, tail)) = after.split_once('"') else {
            out.push_str(after);
            return;
        };
        out.push_str(family);
        if !family.contains(',') {
            out.push_str(FONT_FALLBACK);
        }
        out.push('"');
        rest = tail;
    }
    out.push_str(rest);
}

#[cfg(test)]
mod tests {
    use super::*;

    use vellum_export::svg::{SvgOptions, write};
    use vellum_export::{
        Color, FontSpec, Geometry, Item, Kind, Rect, Scene, Scope, Snapshot, TextBlock,
    };

    #[test]
    fn every_family_gets_the_interface_stack_ending_in_sans_serif() {
        let svg = r#"<svg><text x="1" font-family="Inter" font-size="14">hi</text><text font-family="Noto Sans">yo</text></svg>"#;
        let out = with_font_fallback(svg);
        assert_eq!(
            out,
            format!(
                r#"<svg><text x="1" font-family="Inter{FONT_FALLBACK}" font-size="14">hi</text><text font-family="Noto Sans{FONT_FALLBACK}">yo</text></svg>"#
            )
        );
        assert!(FONT_FALLBACK.ends_with(", sans-serif"));
    }

    #[test]
    fn a_family_that_already_falls_back_is_left_alone() {
        let svg = r#"<text font-family="Inter, sans-serif">hi</text>"#;
        assert_eq!(with_font_fallback(svg), svg);
        assert_eq!(
            with_font_fallback(&with_font_fallback(r#"<text font-family="Inter">a</text>"#))
                .matches("sans-serif")
                .count(),
            1,
            "idempotent"
        );
    }

    #[test]
    fn the_words_on_the_board_are_never_rewritten() {
        // The writer escapes `<` and `>` in text, never `"`: this is a sticky note's words.
        let svg = r#"<text font-family="Inter">font-family="Comic Sans" &lt;b&gt;</text>"#;
        let out = with_font_fallback(svg);
        assert!(
            out.contains(r#">font-family="Comic Sans" &lt;b&gt;</text>"#),
            "{out}"
        );
        assert_eq!(out.matches(FONT_FALLBACK).count(), 1, "{out}");
    }

    #[test]
    fn an_svg_without_text_is_unchanged_and_odd_input_does_not_panic() {
        let svg = r#"<svg><rect width="1" height="1"/></svg>"#;
        assert_eq!(with_font_fallback(svg), svg);
        for odd in [
            "",
            "<",
            ">",
            "<text font-family=\"Inter",
            "a<b font-family=\">c",
            "é<ü font-family=\"ß\">",
        ] {
            let _ = with_font_fallback(odd);
        }
        assert_eq!(
            with_font_fallback("<t font-family=\"Inter"),
            "<t font-family=\"Inter"
        );
    }

    #[test]
    fn the_writers_own_output_falls_back_and_stays_well_formed() {
        // A frame caption and a text run, with words that look like markup.
        let block = TextBlock::plain(
            "oil \"pump\" <torque> font-family=\"x\"",
            FontSpec::new("Inter", 14.0),
            Color::BLACK,
        );
        let items = vec![
            Item::new(
                1,
                Kind::Text,
                Geometry::rect(Rect::new(0.0, 0.0, 400.0, 100.0)),
            )
            .with_text(block),
        ];
        let scene = Scene::collect(&Snapshot::new(items), &Scope::Board).expect("content");
        let svg = write(
            &scene,
            &SvgOptions {
                background: Some(Color::WHITE),
                ..Default::default()
            },
        )
        .expect("an svg");
        // Two matches in the raw text — the attribute, and the words — and one attribute,
        // which the writer has already given the stack.
        assert_eq!(svg.matches("font-family=\"").count(), 2, "{svg}");
        assert!(
            svg.contains(&format!("font-family=\"Inter{FONT_FALLBACK}\"")),
            "{svg}"
        );
        assert_eq!(svg.matches(FONT_FALLBACK).count(), 1, "{svg}");
        // So the guard finds nothing to add: same bytes, no second stack, the words as written.
        let out = with_font_fallback(&svg);
        assert_eq!(out, svg);
        assert!(
            out.contains("font-family=\"x\""),
            "the words keep their quotes untouched: {out}"
        );
        // And on the bare attribute the writer used to emit, it still adds exactly one stack.
        let bare = svg.replacen(FONT_FALLBACK, "", 1);
        let restored = with_font_fallback(&bare);
        assert_eq!(restored, svg);
        assert_eq!(restored.len(), bare.len() + FONT_FALLBACK.len());
    }
}
