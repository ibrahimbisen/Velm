//! Light or dark, as the host application says — and the arithmetic that keeps a board legible
//! in both.
//!
//! # Why this exists
//!
//! Velm's canvas was light-only (`docs/05`: dark "retained but unreachable"). Inside Open Bot
//! Code it follows the host: the page calls the wasm export `set_theme("dark")` when the host
//! says so, and every frame after that is drawn from [`theme`] instead of `Theme::LIGHT`. The
//! palette values are `vellum_project::theme::Theme::{LIGHT, DARK}` — one table, shared with the
//! desktop — and an optional accent the host can supply so the selection ring matches its chrome.
//!
//! # ⚠ A board is not a theme
//!
//! A document carries **explicit** colours: Miro's ink is `#1A1D1F`, the desktop's pen writes
//! the same, a frame imported from Miro is white. Switching the palette moves only what the
//! document left to the palette. So dark mode needs one more thing than a second table: a rule
//! for an explicit colour that would vanish on the dark ground — [`legible`]. It keeps the hue
//! and moves the lightness away from whatever is behind it, just far enough to read. A colour
//! that already reads is returned **unchanged**, and in light mode nothing here touches a colour
//! at all, so a light board draws byte-for-byte as it did before this module existed.
//!
//! # ⚠ Pure, and tested natively
//!
//! Nothing here touches `wasm_bindgen` or `web_sys`: the exports live in `lib.rs`. That is what
//! lets `crates/vellum-web/tests/theme_mode.rs` include this file with `#[path]` and run it under
//! `cargo test` on the host — the rest of this crate only compiles for wasm32, so a test written
//! anywhere else in it never runs.

use std::cell::Cell;

use vellum_doc::ItemKind;
use vellum_project::project::{Projected, Projection, swatch};
use vellum_project::theme::Theme;
use vellum_render::Rgba;
use vellum_scene::ItemId as SceneId;

/// WCAG AA for body text. A label the reader has to read.
pub const MIN_TEXT_CONTRAST: f32 = 4.5;

/// WCAG's non-text contrast: a stroke, an outline, a connector.
pub const MIN_INK_CONTRAST: f32 = 3.0;

/// How dark a board's own background must be for dark mode to keep it.
///
/// A board that chose a colour keeps it in light mode, always. In dark mode a **light** chosen
/// colour would put a white page in the middle of a dark app, with every default ink (which is
/// light in dark mode) drawn on it invisibly — so a chosen colour is kept only when it is already
/// dark. 0.18 relative luminance is a mid grey (`#767676`): darker than that reads as a dark board.
pub const DARK_BOARD_MAX_LUMINANCE: f32 = 0.18;

/// The luminance where black and white ink have equal contrast. Below it, light ink reads better.
const INK_FLIP_LUMINANCE: f32 = 0.179;

/// How far up the parent chain [`backdrop`] looks. Frames nest a few deep; a cycle cannot exist
/// in a projection, and this makes a corrupt one terminate rather than spin.
const MAX_DEPTH: usize = 32;

/// The page's choice. Light until the page says otherwise, which is the desktop's own default.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Mode {
    #[default]
    Light,
    Dark,
}

impl Mode {
    /// `"light"` or `"dark"`, any case, surrounding space ignored. Anything else is `None`:
    /// a host that sends `"blue"` is wrong, and guessing would hide it.
    pub fn parse(name: &str) -> Option<Self> {
        let name = name.trim();
        if name.eq_ignore_ascii_case("light") {
            Some(Self::Light)
        } else if name.eq_ignore_ascii_case("dark") {
            Some(Self::Dark)
        } else {
            None
        }
    }

    pub const fn name(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Dark => "dark",
        }
    }

    /// The canvas palette for this mode, exactly as `vellum-project` defines it.
    pub const fn palette(self) -> Theme {
        match self {
            Self::Light => Theme::LIGHT,
            Self::Dark => Theme::DARK,
        }
    }
}

thread_local! {
    /// The mode the page asked for. A `Cell`, not a field on `Viewer`: it is asked for before
    /// boot (so the first frame is right) and read by code that has no viewer in hand.
    static MODE: Cell<Mode> = const { Cell::new(Mode::Light) };
    /// The host's accent, when it sent one. `None` is the palette's own.
    static ACCENT: Cell<Option<Rgba>> = const { Cell::new(None) };
    /// The colour the canvas was last cleared to — the ground [`on_canvas`] measures against.
    static CANVAS: Cell<Rgba> = const { Cell::new(Theme::LIGHT.canvas) };
}

pub fn mode() -> Mode {
    MODE.with(Cell::get)
}

pub fn set_mode(mode: Mode) {
    MODE.with(|cell| cell.set(mode));
}

pub fn accent() -> Option<Rgba> {
    ACCENT.with(Cell::get)
}

pub fn set_accent(accent: Option<Rgba>) {
    ACCENT.with(|cell| cell.set(accent));
}

/// The palette every frame is drawn from: the mode's, wearing the host's accent if it sent one.
pub fn theme() -> Theme {
    let mut theme = mode().palette();
    if let Some(accent) = accent() {
        theme.accent = accent;
    }
    theme
}

/// Records what the canvas is cleared to this frame. `lib.rs` calls it once per frame.
pub fn note_canvas(colour: Rgba) {
    CANVAS.with(|cell| cell.set(colour));
}

/// What the canvas was last cleared to.
pub fn canvas() -> Rgba {
    CANVAS.with(Cell::get)
}

/// `#rgb`, `#rrggbb` or `#rrggbbaa` (the `#` optional) as an opaque-or-not colour.
pub fn parse_hex(text: &str) -> Option<Rgba> {
    let hex = text.trim();
    let hex = hex.strip_prefix('#').unwrap_or(hex);
    if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let byte = |at: usize| u8::from_str_radix(&hex[at..at + 2], 16).ok();
    let nibble = |at: usize| u8::from_str_radix(&hex[at..=at], 16).ok().map(|n| n * 17);
    let (r, g, b, a) = match hex.len() {
        3 => (nibble(0)?, nibble(1)?, nibble(2)?, 255),
        6 => (byte(0)?, byte(2)?, byte(4)?, 255),
        8 => (byte(0)?, byte(2)?, byte(4)?, byte(6)?),
        _ => return None,
    };
    Some(Rgba::from_rgb8(r, g, b).with_alpha(f32::from(a) / 255.0))
}

/// `#rrggbb`, for a report a fixture reads. Alpha is not part of it.
pub fn to_hex(colour: Rgba) -> String {
    let byte = |c: f32| (c.clamp(0.0, 1.0) * 255.0).round() as u8;
    format!("#{:02x}{:02x}{:02x}", byte(colour.r), byte(colour.g), byte(colour.b))
}

/// WCAG relative luminance of the colour's own channels (alpha ignored).
pub fn luminance(colour: Rgba) -> f32 {
    fn linear(channel: f32) -> f32 {
        let c = channel.clamp(0.0, 1.0);
        if c <= 0.040_45 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
    }
    0.2126 * linear(colour.r) + 0.7152 * linear(colour.g) + 0.0722 * linear(colour.b)
}

/// WCAG contrast ratio, 1.0 to 21.0.
pub fn contrast(a: Rgba, b: Rgba) -> f32 {
    let (la, lb) = (luminance(a), luminance(b));
    let (hi, lo) = if la >= lb { (la, lb) } else { (lb, la) };
    (hi + 0.05) / (lo + 0.05)
}

/// `top` painted over `under`, in the same straight-alpha space the renderer blends in.
/// The answer is opaque.
pub fn over(top: Rgba, under: Rgba) -> Rgba {
    let a = top.a.clamp(0.0, 1.0);
    let mix = |t: f32, u: f32| t * a + u * (1.0 - a);
    Rgba::new(mix(top.r, under.r), mix(top.g, under.g), mix(top.b, under.b), 1.0)
}

/// The colour the canvas is cleared to, given the board's own choice.
///
/// Light mode is exactly `Theme::canvas_color`: the board's colour if it chose one, the palette's
/// otherwise. Dark mode keeps a chosen colour only when it is already dark — see
/// [`DARK_BOARD_MAX_LUMINANCE`].
pub fn canvas_for(mode: Mode, chosen: Option<Rgba>) -> Rgba {
    match (mode, chosen) {
        (Mode::Light, Some(colour)) => colour,
        (Mode::Light, None) => Theme::LIGHT.canvas,
        (Mode::Dark, Some(colour)) if luminance(colour) <= DARK_BOARD_MAX_LUMINANCE => colour,
        (Mode::Dark, _) => Theme::DARK.canvas,
    }
}

/// [`canvas_for`] in the current mode, from the board's background.
pub fn clear_colour(background: &vellum_doc::Background) -> Rgba {
    canvas_for(mode(), background.color.map(vellum_project::theme::convert))
}

/// Of two inks, the one that reads better on `ground`.
fn better_of(first: Rgba, second: Rgba, ground: Rgba) -> Rgba {
    if contrast(first, ground) >= contrast(second, ground) { first } else { second }
}

/// The default ink for words on `ground`: the dark palette's text or the light palette's,
/// whichever reads.
///
/// Dark mode only (the caller decides). A yellow sticky stays yellow on a dark board, and white
/// words on it would be the one thing dark mode made worse — so the ink follows the paper it is
/// written on, not the theme.
pub fn default_ink(ground: Rgba) -> Rgba {
    better_of(Theme::DARK.text, Theme::LIGHT.text, over(ground, Theme::DARK.canvas))
}

/// [`default_ink`] for secondary words (a frame's name).
pub fn default_muted(ground: Rgba) -> Rgba {
    better_of(Theme::DARK.text_muted, Theme::LIGHT.text_muted, over(ground, Theme::DARK.canvas))
}

/// `(hue 0..6, saturation, lightness)` of an sRGB colour.
fn to_hsl(colour: Rgba) -> (f32, f32, f32) {
    let (r, g, b) = (colour.r.clamp(0.0, 1.0), colour.g.clamp(0.0, 1.0), colour.b.clamp(0.0, 1.0));
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let lightness = (max + min) / 2.0;
    let delta = max - min;
    if delta <= f32::EPSILON {
        return (0.0, 0.0, lightness);
    }
    let saturation = delta / (1.0 - (2.0 * lightness - 1.0).abs()).max(f32::EPSILON);
    let hue = if (max - r).abs() <= f32::EPSILON {
        ((g - b) / delta).rem_euclid(6.0)
    } else if (max - g).abs() <= f32::EPSILON {
        (b - r) / delta + 2.0
    } else {
        (r - g) / delta + 4.0
    };
    (hue, saturation.clamp(0.0, 1.0), lightness)
}

fn from_hsl(hue: f32, saturation: f32, lightness: f32, alpha: f32) -> Rgba {
    let lightness = lightness.clamp(0.0, 1.0);
    let chroma = (1.0 - (2.0 * lightness - 1.0).abs()) * saturation;
    let x = chroma * (1.0 - (hue.rem_euclid(2.0) - 1.0).abs());
    let (r, g, b) = match hue as u32 {
        0 => (chroma, x, 0.0),
        1 => (x, chroma, 0.0),
        2 => (0.0, chroma, x),
        3 => (0.0, x, chroma),
        4 => (x, 0.0, chroma),
        _ => (chroma, 0.0, x),
    };
    let m = lightness - chroma / 2.0;
    Rgba::new(r + m, g + m, b + m, alpha)
}

/// `ink`, made to read on `ground` — or `ink` itself when it already does.
///
/// 1. If `ink` (composited over the ground, so a translucent highlighter is judged as it looks)
///    already reaches `minimum`, it is returned unchanged.
/// 2. Otherwise its lightness is **mirrored** (HSL `l → 1 − l`) toward the side of the scale
///    away from the ground, keeping hue and saturation: `#1A1D1F` ink becomes a near-white, a
///    navy becomes a light blue. That is what a reader expects "black" to become on a dark page.
/// 3. If the mirror still does not read, the lightness keeps moving the same way, by bisection,
///    to the first value that does.
/// 4. If even the end of the scale does not (a very translucent ink), the palette's own text
///    ink that reads better is used, at the ink's alpha.
///
/// Mode-independent. Callers apply it in dark mode only, so light boards are never restyled.
pub fn legible(ink: Rgba, ground: Rgba, minimum: f32) -> Rgba {
    let ground = over(ground, Theme::DARK.canvas);
    let reads = |colour: Rgba| contrast(over(colour, ground), ground) >= minimum;
    if reads(ink) {
        return ink;
    }
    let (hue, saturation, lightness) = to_hsl(ink);
    let lighter = luminance(ground) < INK_FLIP_LUMINANCE;
    let mirrored = 1.0 - lightness;
    let start = if lighter { mirrored.max(lightness) } else { mirrored.min(lightness) };
    let at = |l: f32| from_hsl(hue, saturation, l, ink.a);
    if reads(at(start)) {
        return at(start);
    }
    let end = if lighter { 1.0 } else { 0.0 };
    if !reads(at(end)) {
        let fallback = better_of(Theme::DARK.text, Theme::LIGHT.text, ground);
        return fallback.with_alpha(ink.a);
    }
    // The first lightness between `start` and `end` that reads: the smallest change that works.
    let (mut near, mut far) = (0.0_f32, 1.0_f32);
    for _ in 0..20 {
        let mid = (near + far) / 2.0;
        if reads(at(start + (end - start) * mid)) {
            far = mid;
        } else {
            near = mid;
        }
    }
    at(start + (end - start) * far)
}

/// An explicit ink drawn straight onto the canvas (a pen stroke, a connector, an outline),
/// made legible on it — identity in light mode.
///
/// Measured against the colour the canvas was cleared to last frame. An ink inside a frame sits
/// on the frame's fill instead; [`backdrop`] answers that ground for a caller that has the item.
pub fn on_canvas(ink: Rgba) -> Rgba {
    match mode() {
        Mode::Light => ink,
        Mode::Dark => legible(ink, canvas(), MIN_INK_CONTRAST),
    }
}

/// What is painted behind the children of `start`: the fills of `start` and its ancestors,
/// composited over `canvas` from the outside in. `None` is the bare canvas.
pub fn backdrop(
    start: Option<SceneId>,
    projection: &Projection,
    theme: Theme,
    canvas: Rgba,
) -> Rgba {
    let mut fills = Vec::new();
    let mut next = start;
    while let Some(id) = next {
        if fills.len() >= MAX_DEPTH {
            break;
        }
        let Some(projected) = projection.get(id) else { break };
        fills.push(swatch(projected, theme));
        next = projected.parent;
    }
    fills.iter().rev().fold(over(canvas, Theme::DARK.canvas), |ground, fill| over(*fill, ground))
}

/// What an item's words are drawn on.
///
/// A sticky's and a shape's words sit on the item's own fill; a frame's name sits **above** the
/// frame, on whatever holds the frame; free text sits on whatever holds it.
pub fn text_ground(
    projected: &Projected,
    projection: &Projection,
    theme: Theme,
    canvas: Rgba,
) -> Rgba {
    let behind = backdrop(projected.parent, projection, theme, canvas);
    match projected.item.kind {
        ItemKind::Sticky { .. } | ItemKind::Shape { .. } => over(swatch(projected, theme), behind),
        _ => behind,
    }
}

/// The colour an item's words are drawn in, in dark mode.
///
/// An explicit colour is kept if it reads on `ground` and made to read if not; with none, the
/// default ink is the one that reads on `ground` — muted for a frame's name.
pub fn dark_text(explicit: Option<Rgba>, muted: bool, ground: Rgba) -> Rgba {
    match explicit {
        Some(colour) => legible(colour, ground, MIN_TEXT_CONTRAST),
        None if muted => default_muted(ground),
        None => default_ink(ground),
    }
}
