//! The theme bridge's colour rules, run natively.
//!
//! `vellum-web` only compiles for wasm32, so a `#[cfg(test)]` module inside it never runs.
//! `theme_mode.rs` is pure on purpose — no `wasm_bindgen`, no `web_sys` — and is included here
//! by path, so `cargo test -p vellum-web` (and CI's `cargo test --workspace`) exercises the
//! exact source the browser runs.

#[allow(dead_code)]
#[path = "../src/theme_mode.rs"]
mod theme_mode;

use theme_mode::{
    DARK_BOARD_MAX_LUMINANCE, MIN_INK_CONTRAST, MIN_TEXT_CONTRAST, Mode, backdrop, canvas_for,
    contrast, dark_text, default_ink, default_muted, legible, luminance, on_canvas, over,
    parse_hex, text_ground, to_hex,
};
use vellum_doc::{Board, Color, ItemKind, NewItem, Placement, Style, StyledText};
use vellum_project::project::Projection;
use vellum_project::theme::Theme;
use vellum_render::Rgba;

fn hex(text: &str) -> Rgba {
    parse_hex(text).unwrap_or_else(|| panic!("{text} is not a colour"))
}

/// Hue in degrees, for asserting a lift kept the colour's identity.
fn hue_degrees(colour: Rgba) -> f32 {
    let (r, g, b) = (colour.r, colour.g, colour.b);
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let delta = max - min;
    let hue = if delta == 0.0 {
        0.0
    } else if max == r {
        ((g - b) / delta).rem_euclid(6.0)
    } else if max == g {
        (b - r) / delta + 2.0
    } else {
        (r - g) / delta + 4.0
    };
    hue * 60.0
}

#[test]
fn a_mode_is_one_of_two_words() {
    assert_eq!(Mode::parse("dark"), Some(Mode::Dark));
    assert_eq!(Mode::parse(" Light "), Some(Mode::Light));
    assert_eq!(Mode::parse("DARK"), Some(Mode::Dark));
    assert_eq!(Mode::parse("blue"), None);
    assert_eq!(Mode::parse(""), None);
    assert_eq!(Mode::default(), Mode::Light);
    assert_eq!(Mode::Dark.name(), "dark");
    assert_eq!(Mode::Light.palette(), Theme::LIGHT);
    assert_eq!(Mode::Dark.palette(), Theme::DARK);
}

#[test]
fn the_current_theme_follows_the_page_and_wears_the_host_accent() {
    assert_eq!(theme_mode::mode(), Mode::Light, "light until the page says otherwise");
    assert_eq!(theme_mode::theme(), Theme::LIGHT);

    theme_mode::set_mode(Mode::Dark);
    assert_eq!(theme_mode::theme(), Theme::DARK);

    let blue = hex("#007cf7");
    theme_mode::set_accent(Some(blue));
    let theme = theme_mode::theme();
    assert_eq!(theme.accent, blue, "the host's accent is the selection colour");
    assert_eq!(theme.canvas, Theme::DARK.canvas, "and nothing else moved");

    theme_mode::set_accent(None);
    assert_eq!(theme_mode::theme(), Theme::DARK);
    theme_mode::set_mode(Mode::Light);
    assert_eq!(theme_mode::theme(), Theme::LIGHT);
}

#[test]
fn hex_colours_parse_in_every_short_and_long_form() {
    assert_eq!(to_hex(hex("#1A1D1F")), "#1a1d1f");
    assert_eq!(to_hex(hex("1a1d1f")), "#1a1d1f");
    assert_eq!(to_hex(hex("#fff")), "#ffffff");
    let translucent = hex("#00000080");
    assert!((translucent.a - 128.0 / 255.0).abs() < 1e-6);
    for bad in ["", "#", "#12", "#12345", "#1234567", "#gggggg", "red", "#12 456"] {
        assert!(parse_hex(bad).is_none(), "{bad:?} parsed");
    }
}

#[test]
fn contrast_matches_the_wcag_reference_values() {
    let black = Rgba::new(0.0, 0.0, 0.0, 1.0);
    let white = Rgba::new(1.0, 1.0, 1.0, 1.0);
    assert!((contrast(black, white) - 21.0).abs() < 0.01);
    assert!((contrast(white, white) - 1.0).abs() < 1e-6);
    // #767676 on white is the classic 4.54:1.
    assert!((contrast(hex("#767676"), white) - 4.54).abs() < 0.02);
    assert!(luminance(hex("#767676")) <= DARK_BOARD_MAX_LUMINANCE + 0.01);
}

#[test]
fn light_mode_clears_exactly_as_before() {
    assert_eq!(canvas_for(Mode::Light, None), Theme::LIGHT.canvas);
    let white = hex("#ffffff");
    assert_eq!(canvas_for(Mode::Light, Some(white)), white, "a chosen colour always wins in light");
}

#[test]
fn dark_mode_keeps_a_dark_board_colour_and_replaces_a_light_one() {
    assert_eq!(canvas_for(Mode::Dark, None), Theme::DARK.canvas);
    let navy = hex("#14213d");
    assert_eq!(canvas_for(Mode::Dark, Some(navy)), navy, "a dark choice is kept");
    for light in ["#ffffff", "#f2f2f2", "#fff79e", "#a0c4ff"] {
        assert_eq!(
            canvas_for(Mode::Dark, Some(hex(light))),
            Theme::DARK.canvas,
            "{light} would be a white page in a dark app"
        );
    }
}

#[test]
fn an_ink_that_already_reads_is_untouched() {
    let ground = Theme::DARK.canvas;
    for ink in ["#f5f5f6", "#ffd60a", "#00a38c", "#e65b58"] {
        let ink = hex(ink);
        assert_eq!(legible(ink, ground, MIN_INK_CONTRAST), ink);
    }
    // And on a light ground, a dark ink is left alone too.
    let dark = hex("#1a1d1f");
    assert_eq!(legible(dark, Theme::LIGHT.canvas, MIN_TEXT_CONTRAST), dark);
}

#[test]
fn black_ink_on_the_dark_canvas_becomes_a_near_white() {
    let ground = Theme::DARK.canvas;
    let ink = hex("#1a1d1f"); // the desktop's INK, which the pen writes explicitly
    let lifted = legible(ink, ground, MIN_INK_CONTRAST);
    assert!(contrast(lifted, ground) >= MIN_INK_CONTRAST);
    // The mirror of a near-black is a near-white, not a grey that merely passes.
    assert!(luminance(lifted) > 0.6, "lifted to {} only", to_hex(lifted));
}

#[test]
fn a_saturated_ink_keeps_its_hue_when_lifted() {
    let ground = Theme::DARK.canvas;
    let navy = hex("#1b2a6b");
    let lifted = legible(navy, ground, MIN_TEXT_CONTRAST);
    assert!(contrast(lifted, ground) >= MIN_TEXT_CONTRAST, "{}", to_hex(lifted));
    assert!(
        (hue_degrees(lifted) - hue_degrees(navy)).abs() < 2.0,
        "navy {} became {}",
        to_hex(navy),
        to_hex(lifted)
    );
}

#[test]
fn a_mid_tone_that_the_mirror_cannot_fix_is_pushed_until_it_reads() {
    // A mid blue mirrors to itself (HSL lightness ~0.5), so step 3 has to do the work.
    let ground = Theme::DARK.canvas;
    let blue = hex("#1b62e8");
    let lifted = legible(blue, ground, MIN_TEXT_CONTRAST);
    assert!(contrast(lifted, ground) >= MIN_TEXT_CONTRAST);
    // The smallest change that works: not pushed all the way to white.
    assert!(luminance(lifted) < 0.9, "pushed to {}", to_hex(lifted));
}

#[test]
fn a_translucent_ink_that_can_never_read_falls_back_to_the_palette_ink() {
    let ground = Theme::DARK.canvas;
    let faint = Rgba::new(0.1, 0.1, 0.1, 0.05);
    let answer = legible(faint, ground, MIN_TEXT_CONTRAST);
    assert!((answer.a - 0.05).abs() < 1e-6, "the ink's own alpha is kept");
    assert_eq!(answer.with_alpha(1.0), Theme::DARK.text);
}

#[test]
fn default_words_follow_the_paper_they_are_on() {
    // A yellow sticky keeps dark words in dark mode.
    let sticky = Theme::DARK.sticky;
    assert_eq!(default_ink(sticky), Theme::LIGHT.text);
    assert!(contrast(default_ink(sticky), sticky) >= MIN_TEXT_CONTRAST);
    // The dark canvas gets light words.
    assert_eq!(default_ink(Theme::DARK.canvas), Theme::DARK.text);
    assert_eq!(default_muted(Theme::DARK.canvas), Theme::DARK.text_muted);
    assert_eq!(default_muted(hex("#ffffff")), Theme::LIGHT.text_muted);
}

#[test]
fn dark_text_keeps_explicit_colours_that_read_and_fixes_the_rest() {
    let ground = Theme::DARK.canvas;
    let gold = hex("#ffd60a");
    assert_eq!(dark_text(Some(gold), false, ground), gold);
    let black = hex("#000000");
    let fixed = dark_text(Some(black), false, ground);
    assert!(contrast(fixed, ground) >= MIN_TEXT_CONTRAST);
    assert_eq!(dark_text(None, false, ground), Theme::DARK.text);
    assert_eq!(dark_text(None, true, ground), Theme::DARK.text_muted);
}

#[test]
fn compositing_is_straight_alpha_and_opaque() {
    let white = hex("#ffffff");
    let black = hex("#000000");
    let half = black.with_alpha(0.5);
    let mixed = over(half, white);
    assert!((mixed.r - 0.5).abs() < 1e-6 && (mixed.a - 1.0).abs() < 1e-6);
    assert_eq!(over(white, black), white);
}

#[test]
fn on_canvas_is_the_identity_in_light_and_a_lift_in_dark() {
    let ink = hex("#1a1d1f");
    theme_mode::set_mode(Mode::Light);
    theme_mode::note_canvas(Theme::LIGHT.canvas);
    assert_eq!(on_canvas(ink), ink);

    theme_mode::set_mode(Mode::Dark);
    theme_mode::note_canvas(Theme::DARK.canvas);
    assert_eq!(theme_mode::canvas(), Theme::DARK.canvas);
    let lifted = on_canvas(ink);
    assert!(contrast(lifted, Theme::DARK.canvas) >= MIN_INK_CONTRAST);
    theme_mode::set_mode(Mode::Light);
}

/// A board with a white Miro-style frame holding a black text, a free black text on the bare
/// canvas, and a default yellow sticky — the three grounds dark mode has to tell apart.
fn sample_board() -> (Board, [vellum_doc::ItemId; 4]) {
    let mut board = Board::new();
    let frame = board
        .add(
            NewItem::new(
                ItemKind::Frame {
                    title: StyledText::plain("Plan"),
                    order: None,
                    speaker_notes: None,
                },
                Placement::new(0.0, 0.0, 800.0, 600.0),
            )
            .with_style(Style { fill: Some(Color::rgb(255, 255, 255)), ..Style::default() }),
        )
        .unwrap();
    let black_words = Style { text_color: Some(Color::rgb(0, 0, 0)), ..Style::default() };
    let inside = board
        .add(
            NewItem::new(
                ItemKind::Text { text: StyledText::plain("inside") },
                Placement::new(10.0, 10.0, 200.0, 40.0),
            )
            .with_parent(frame)
            .with_style(black_words.clone()),
        )
        .unwrap();
    let outside = board
        .add(
            NewItem::new(
                ItemKind::Text { text: StyledText::plain("outside") },
                Placement::new(1000.0, 0.0, 200.0, 40.0),
            )
            .with_style(black_words),
        )
        .unwrap();
    let sticky = board
        .add(NewItem::new(
            ItemKind::Sticky { text: StyledText::plain("note"), background: None },
            Placement::new(1000.0, 200.0, 200.0, 200.0),
        ))
        .unwrap();
    (board, [frame, inside, outside, sticky])
}

#[test]
fn words_are_judged_against_what_is_actually_behind_them() {
    let (board, [frame, inside, outside, sticky]) = sample_board();
    let mut projection = Projection::new();
    projection.rebuild(&board).unwrap();
    let theme = Theme::DARK;
    let canvas = Theme::DARK.canvas;
    let get = |doc| projection.get(projection.scene_id(doc).unwrap()).unwrap();

    // Inside the white frame: the ground is white, so black words already read.
    let in_frame = get(inside);
    let ground = text_ground(in_frame, &projection, theme, canvas);
    assert_eq!(to_hex(ground), "#ffffff");
    let black = hex("#000000");
    assert_eq!(
        dark_text(Some(black), false, ground),
        black,
        "must not be lifted to white-on-white"
    );

    // On the bare canvas: the same black is lifted.
    let free = get(outside);
    let ground = text_ground(free, &projection, theme, canvas);
    assert_eq!(ground, canvas);
    assert!(contrast(dark_text(Some(black), false, ground), ground) >= MIN_TEXT_CONTRAST);

    // A sticky's words sit on the sticky.
    let note = get(sticky);
    let ground = text_ground(note, &projection, theme, canvas);
    assert_eq!(ground, Theme::DARK.sticky);
    assert_eq!(dark_text(None, false, ground), Theme::LIGHT.text);

    // A frame's own name sits above it, on the canvas.
    let plan = get(frame);
    assert_eq!(text_ground(plan, &projection, theme, canvas), canvas);
    // And the frame's backdrop for its children is its own white fill.
    let scene = projection.scene_id(frame).unwrap();
    assert_eq!(to_hex(backdrop(Some(scene), &projection, theme, canvas)), "#ffffff");
}
