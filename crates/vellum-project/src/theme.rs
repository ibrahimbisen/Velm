//! The canvas palette, as tokens.
//!
//! `docs/05-design-language.md` supplies the colourway and one rule that matters
//! more than the values: *no widget may contain a hex literal*. Every colour the
//! board draws with resolves through this module, so the day dark mode lands it is
//! one table that changes rather than every call site.
//!
//! These are the **canvas** tokens only — what an item falls back to when the
//! document says nothing. Panel and chrome colours belong to `vellum-ui`, which owns
//! the egui side; duplicating them here would give the two a way to disagree.

use vellum_paint::Rgba;

/// One resolved set of canvas colours.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Theme {
    /// `pearl` — the field objects sit on.
    pub canvas: Rgba,
    /// `ink` — primary text.
    pub text: Rgba,
    /// `ink-muted` — secondary text: a card's URL, a document's page count.
    pub text_muted: Rgba,
    /// `frost` — hairline borders and dividers.
    pub border: Rgba,
    /// `bone` — a surface that floats above the canvas: a card, a frame's fill.
    pub surface: Rgba,
    /// `signal-teal` — selection.
    ///
    /// Was `xr-red`. The coral kept the destructive role and gave up this one, so a
    /// selection ring and a delete no longer look alike. `vellum_ui::Palette` carries
    /// the same split for the chrome, and the two are pinned to each other by a test
    /// in that crate's `theme.rs` rather than being kept in step by memory.
    pub accent: Rgba,
    /// Miro's canonical sticky yellow, used when a note carries no colour of its own.
    pub sticky: Rgba,
    /// Default ink and connector colour.
    pub stroke: Rgba,
    /// The grid: dots, crosses or graph lines on the canvas.
    ///
    /// Its own token because the obvious reuse does not work. The grid was drawn in
    /// `border` — `frost` — which is right for a hairline on a `bone` panel and
    /// useless on the canvas: against `pearl` it is a **1.7% luminance difference**,
    /// so the grid rendered correctly and could not be seen at all.
    ///
    /// Quietly darker than the canvas: present when looked for, invisible when not.
    ///
    /// # The delta was deliberately reduced, and that reverses an earlier tuning
    ///
    /// Feedback 11 raised this to **27/24/22** per channel because the dots were then
    /// invisible at 6/255 — a real fix, and it is not being undone by accident. The user
    /// then put Miro's board beside Velm's and said *"the background color on Miro looks a
    /// lot better"*, choosing a near-white board with dots that are barely there. Miro's
    /// grid at a working zoom is a whisper; ours was a texture.
    ///
    /// # It is Miro's dot, measured - and the token is exactly what lands
    ///
    /// # Black, at the user's word
    ///
    /// *"make the dots and crosses completely black."* Asked for directly after a run of
    /// values tuned by eye — 6/255 (invisible), 27 (too loud), 13, 20, 7, 18 — every one of
    /// them an attempt to guess a middle the user could not see. Black is not a guess, and it
    /// is trivially reversible: this is the one line.
    ///
    /// It works because the *dot* is one device pixel (`GRID_DOT`, reduced to 1.0 in the same
    /// round). Ink is size times contrast, and a single black pixel every twenty-four is a
    /// texture you can navigate by rather than a wash — which is what a grid is for. If it
    /// reads as too heavy at a fitted zoom, the lever is `GRID_MIN_PIXELS`, which decides how
    /// close together the dots are allowed to get, **not** this colour.
    ///
    /// **A correction worth keeping, because it nearly became a third round of guessing.** A
    /// sample of a Velm frame appeared to show a `#E5E5E5` token compositing to `#ECECEC`, and
    /// the conclusion drawn was that a round dot one to three pixels across loses half its
    /// contrast to partial coverage - so the token was raised to 20 to compensate. It was
    /// wrong: the sampled region was over a card's artwork rather than bare board. Re-sampled
    /// on empty canvas, the dots render at **exactly** the token, to the byte.
    ///
    /// Tuning this by eye produced 6/255 (invisible), then 27 (too loud), then 13, then
    /// briefly 20. **Sample a frame over bare board and compare against Miro's 7.**
    pub grid: Rgba,
    /// A frame's fill: **opaque white**, not `surface`.
    ///
    /// Its own token because a frame has a job the other surfaces do not — marking a
    /// region off as separate from the board. With a grid now drawn by default, a
    /// frame tinted like every other panel let the grid read straight through it and
    /// stopped doing that job. White is the contrast, and the user asked for it
    /// directly: *"all frames should [have] white background so there is contrast"*.
    pub frame_fill: Rgba,
}

impl Theme {
    /// The light colourway of `docs/05-design-language.md` §1.
    pub const LIGHT: Self = Self {
        canvas: Rgba::new(0.949, 0.949, 0.949, 1.0), // #F2F2F2 — Miro's, measured
        text: Rgba::new(0.102, 0.114, 0.122, 1.0),   // #1A1D1F
        text_muted: Rgba::new(0.361, 0.396, 0.420, 1.0), // #5C656B
        border: Rgba::new(0.898, 0.918, 0.929, 1.0), // #E5EAED
        surface: Rgba::new(0.988, 0.992, 0.996, 1.0), // #FCFDFE
        accent: Rgba::new(0.0, 0.639, 0.549, 1.0),   // #00A38C
        sticky: Rgba::new(1.0, 0.969, 0.620, 1.0),   // #FFF79E
        stroke: Rgba::new(0.102, 0.114, 0.122, 1.0), // #1A1D1F
        grid: Rgba::new(0.0, 0.0, 0.0, 1.0),         // #000000
        frame_fill: Rgba::new(1.0, 1.0, 1.0, 1.0),   // #FFFFFF
    };

    /// The dark colourway: **Open Bot Code's dark**, because that is where dark ships.
    ///
    /// Inside Open Bot Code the host decides the theme (`set_theme` in `vellum-web`), and
    /// the board then sits in OBC's own `#1A1A1A` window under chrome drawn from
    /// `web/tokens.css`'s dark block — so the canvas, surface, hairline and muted ink here
    /// are OBC's, to the byte, and any other ground is a seam at the edge of the tab. The
    /// ink is the user's `#F5F5F6`, a hair under OBC's white. The
    /// chrome's own dark cut (`vellum_ui::Palette::DARK`) carries the same neutrals, pinned
    /// by a test below. The user's original dark card is recorded in `docs/05` §1.
    ///
    /// `pearl` is still the canvas and panels still sit *above* it, so the surface token
    /// is lighter here rather than darker — §1 is explicit that the ramp must not be
    /// mirrored mechanically.
    pub const DARK: Self = Self {
        canvas: Rgba::new(0.102, 0.102, 0.102, 1.0), // #1A1A1A — OBC's canvas
        // The user's own ink, a hair under OBC's white: the chrome keeps it so Increase
        // Contrast can still lift it, and the board's words match the chrome's.
        text: Rgba::new(0.961, 0.961, 0.965, 1.0),   // #F5F5F6
        text_muted: Rgba::new(0.592, 0.592, 0.592, 1.0), // #979797 — 6.0:1 on the canvas
        border: Rgba::new(0.227, 0.227, 0.227, 1.0), // #3A3A3A
        surface: Rgba::new(0.141, 0.141, 0.141, 1.0), // #242424 — OBC's raised surface
        // OBC's accent: what the selection ring wears when no host accent was sent. A host
        // accent (`set_accent`) and the native accent preference both replace it.
        accent: Rgba::new(0.0, 0.486, 0.969, 1.0), // #007CF7 — 4.3:1 on the canvas
        sticky: Rgba::new(1.0, 0.969, 0.620, 1.0),
        stroke: Rgba::new(0.961, 0.961, 0.965, 1.0),
        // **White, the light grid's own rule mirrored.** Light's dots are black at the
        // user's word, after six rounds of guessing a middle the user could not see; every
        // value from 6/255 to 27/255 was rejected as invisible or wrong. Dark has no such
        // history, so it takes the same answer rather than reopening it: the ground's
        // extreme ink, one device pixel. If it reads heavy the levers are the same ones —
        // `GRID_DOT` and `GRID_MIN_PIXELS` — and this one line.
        grid: Rgba::new(1.0, 1.0, 1.0, 1.0),
        // A frame still needs to read as a distinct region, so it lifts off the canvas
        // rather than going white: OBC's surface, one step under a card's `surface`.
        frame_fill: Rgba::new(0.129, 0.129, 0.129, 1.0), // #212121
    };

    /// The same canvas palette wearing the user's chosen accent.
    ///
    /// The chrome's [`vellum_ui::Palette::with_accent`] derives four tokens; this one moves
    /// a single field, because the board has only one use for the accent — the selection
    /// ring — and nothing is drawn *on* it that needs a matching ink.
    ///
    /// The two are kept in step by `crate::app::theme_for`, which is the one place the
    /// chrome palette and the canvas palette are chosen together.
    #[cfg(feature = "gpu")]
    pub const fn with_accent(self, accent: vellum_ui::Accent) -> Self {
        // Spelled out rather than converted from `Accent::swatch`, which answers a
        // `Color32` and cannot be unpacked in a `const fn`. A test asserts the two agree,
        // which is the same join `the_canvas_tokens_agree_with_the_chrome` makes for the
        // rest of the palette — this file has been bitten once by a hand-copied constant
        // going stale in another crate.
        let accent = match accent {
            vellum_ui::Accent::Teal => Rgba::new(0.0, 0.639, 0.549, 1.0), // #00A38C
            vellum_ui::Accent::Red => Rgba::new(0.902, 0.357, 0.345, 1.0), // #E65B58
            vellum_ui::Accent::Blue => Rgba::new(0.0, 0.420, 0.831, 1.0), // #006BD4
        };
        Self { accent, ..self }
    }
    /// The clear colour for the swapchain.
    #[cfg(feature = "gpu")]
    pub fn clear_color(&self) -> wgpu::Color {
        clear_color(self.canvas)
    }


    /// The colour the canvas is actually cleared to, given the board's own choice.
    ///
    /// `None` — a board that never picked one — follows the palette, so a board made
    /// today does not freeze today's `pearl` into its document.
    pub fn canvas_color(&self, chosen: Option<vellum_doc::Color>) -> Rgba {
        chosen.map_or(self.canvas, crate::theme::convert)
    }
}

/// A canvas colour as wgpu wants it for the clear value.
#[cfg(feature = "gpu")]
pub fn clear_color(color: Rgba) -> wgpu::Color {
    wgpu::Color {
        r: f64::from(color.r),
        g: f64::from(color.g),
        b: f64::from(color.b),
        a: 1.0,
    }
}

impl Default for Theme {
    fn default() -> Self {
        Self::LIGHT
    }
}




pub fn convert(color: vellum_doc::Color) -> Rgba {
    Rgba::from_rgb8(color.r, color.g, color.b).with_alpha(f32::from(color.a) / 255.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use vellum_doc::Color;

    #[test]
    fn a_document_colour_survives_the_trip_to_the_renderer() {
        let sticky = convert(Color::rgb(0xFF, 0xF7, 0x9E));
        assert_eq!(sticky.pack(), [0xFF, 0xF7, 0x9E, 0xFF]);
        // The token and the converted colour have to agree to the bit a display can
        // show; they are written by different routes and only meet here.
        assert_eq!(sticky.pack(), Theme::LIGHT.sticky.pack());

        let half = convert(Color::rgba(0x1A, 0x1D, 0x1F, 0x80));
        assert_eq!(half.pack(), [0x1A, 0x1D, 0x1F, 0x80]);
    }

    /// The tokens are transcribed from `docs/05-design-language.md`; a typo in one
    /// channel is invisible on screen and permanent in the file.
    #[test]
    fn the_tokens_round_trip_to_their_documented_hex() {
        assert_eq!(Theme::LIGHT.canvas.pack(), [0xF2, 0xF2, 0xF2, 0xFF]);
        assert_eq!(Theme::LIGHT.text.pack(), [0x1A, 0x1D, 0x1F, 0xFF]);
        assert_eq!(Theme::LIGHT.text_muted.pack(), [0x5C, 0x65, 0x6B, 0xFF]);
        assert_eq!(Theme::LIGHT.border.pack(), [0xE5, 0xEA, 0xED, 0xFF]);
        assert_eq!(Theme::LIGHT.surface.pack(), [0xFC, 0xFD, 0xFE, 0xFF]);
        assert_eq!(Theme::LIGHT.accent.pack(), [0x00, 0xA3, 0x8C, 0xFF]);
        assert_eq!(Theme::LIGHT.grid.pack(), [0x00, 0x00, 0x00, 0xFF]);
        assert_eq!(Theme::DARK.canvas.pack(), [0x1A, 0x1A, 0x1A, 0xFF]);
        assert_eq!(Theme::DARK.text.pack(), [0xF5, 0xF5, 0xF6, 0xFF]);
        assert_eq!(Theme::DARK.text_muted.pack(), [0x97, 0x97, 0x97, 0xFF]);
        assert_eq!(Theme::DARK.border.pack(), [0x3A, 0x3A, 0x3A, 0xFF]);
        assert_eq!(Theme::DARK.surface.pack(), [0x24, 0x24, 0x24, 0xFF]);
        assert_eq!(Theme::DARK.accent.pack(), [0x00, 0x7C, 0xF7, 0xFF]);
        assert_eq!(Theme::DARK.grid.pack(), [0xFF, 0xFF, 0xFF, 0xFF]);
        assert_eq!(Theme::DARK.frame_fill.pack(), [0x21, 0x21, 0x21, 0xFF]);
    }

    /// The dark board and the dark chrome are the same neutrals, as the light ones are.
    ///
    /// The board's dark cut is what an Open Bot Code tab draws; the chrome's is the native
    /// app's, unreachable today. Pinned so that offering it later cannot put a `#1C1F23`
    /// panel over a `#1A1A1A` board.
    #[test]
    #[cfg(feature = "gpu")]
    fn the_dark_canvas_tokens_agree_with_the_dark_chrome() {
        use vellum_ui::theme::Palette;
        let ui = Palette::DARK;
        for (name, canvas, chrome) in [
            ("canvas", Theme::DARK.canvas, ui.canvas),
            ("surface", Theme::DARK.surface, ui.surface),
            ("border", Theme::DARK.border, ui.border),
            ("text", Theme::DARK.text, ui.text),
            ("text_muted", Theme::DARK.text_muted, ui.muted),
        ] {
            assert_eq!(
                canvas.pack(),
                [chrome.r(), chrome.g(), chrome.b(), chrome.a()],
                "`{name}` disagrees between the dark board and the dark chrome"
            );
        }
    }

    /// The canvas tokens live in this crate and the chrome tokens live in
    /// `vellum-ui`, and the two are separate on purpose — but `canvas`, `surface`,
    /// `border` and `accent` are the *same four colours* seen from either side.
    ///
    /// They have drifted before: this is the join that the `locked: false` constant
    /// in `inspect.rs` did not have, and whitening the ramp touched every one of
    /// them in two files at once. Nothing on screen would show the drift — the board
    /// is drawn by wgpu and the panel over it by egui, so a one-byte disagreement
    /// reads as a seam only if you go looking for it.
    #[test]
    #[cfg(feature = "gpu")]
    fn the_canvas_tokens_agree_with_the_chrome_they_sit_under() {
        use vellum_ui::theme::Palette;
        let ui = Palette::LIGHT;
        for (name, canvas, chrome) in [
            ("canvas", Theme::LIGHT.canvas, ui.canvas),
            ("surface", Theme::LIGHT.surface, ui.surface),
            ("border", Theme::LIGHT.border, ui.border),
            ("accent", Theme::LIGHT.accent, ui.accent),
        ] {
            assert_eq!(
                canvas.pack(),
                [chrome.r(), chrome.g(), chrome.b(), chrome.a()],
                "`{name}` disagrees between the board and the chrome"
            );
        }
    }

    /// Every accent Preferences offers means the same colour on the board as in the chrome.
    ///
    /// The canvas values are spelled out as floats in `with_accent` because a `Color32`
    /// cannot be unpacked in a `const fn`, so this is a hand-copied constant in another
    /// crate — the exact shape of the `locked: false` bug this file's neighbours record.
    /// The join is a test or it is nothing.
    #[test]
    #[cfg(feature = "gpu")]
    fn each_accent_is_the_same_colour_on_the_board_as_in_the_chrome() {
        for accent in vellum_ui::Accent::ALL {
            let chrome = accent.swatch();
            let canvas = Theme::LIGHT.with_accent(accent).accent;
            assert_eq!(
                canvas.pack(),
                [chrome.r(), chrome.g(), chrome.b(), chrome.a()],
                "`{}` differs between the board and the chrome",
                accent.label()
            );
        }
        // …and the default really is what the palette ships with, or the loop above could
        // be comparing two copies of the same mistake.
        assert_eq!(
            Theme::LIGHT.with_accent(vellum_ui::Accent::default()).accent.pack(),
            Theme::LIGHT.accent.pack()
        );
    }

    /// The grid is **black**, and the assertion is on the relationship rather than the value.
    ///
    /// # This value has moved six times; only the last was a decision rather than a guess
    ///
    /// 6/255 (invisible, feedback 11's original fault), then 27 (too loud), then 14/12/11,
    /// then 13, briefly 20 on a mis-sampled frame, then 7 taken from Miro zoomed out, then 18.
    /// Every one of those was an attempt to guess a middle the user could not see, and each was
    /// reported back as wrong in a different direction.
    ///
    /// *"make the dots and crosses completely black"* ends that: it is unambiguous, it is the
    /// user's own call, and it is one line to reverse. **Do not split the difference again** on
    /// the strength of an older entry in the list above — if it is too heavy, the lever is
    /// `GRID_DOT`'s size or `GRID_MIN_PIXELS`' spacing, not a compromise colour.
    ///
    /// The floor is kept because it still says something: a grid that cannot be seen is the
    /// state feedback 11 rejected, and black is as far from it as the value can go.
    #[test]
    fn the_grid_is_black_against_the_board() {
        let (grid, canvas) = (Theme::LIGHT.grid.pack(), Theme::LIGHT.canvas.pack());
        let deltas: Vec<i32> = (0..3)
            .map(|i| i32::from(canvas[i]) - i32::from(grid[i]))
            .collect();
        assert_eq!(deltas, [242, 242, 242], "the grid is no longer black");
        assert!(
            deltas.iter().all(|d| *d >= 6),
            "below 6/255 the dots stop being visible at all — feedback 11's original fault"
        );
    }

    /// Panels float above the canvas in *both* modes. Mirroring the ramp would put
    /// them behind it in dark, which §1 calls out by name.
    #[test]
    fn surfaces_are_lighter_than_the_canvas_in_both_modes() {
        for theme in [Theme::LIGHT, Theme::DARK] {
            assert!(theme.surface.r > theme.canvas.r, "{theme:?}");
        }
    }

    #[test]
    #[cfg(feature = "gpu")]
    fn the_clear_colour_is_the_canvas_token() {
        let clear = Theme::LIGHT.clear_color();
        assert!((clear.r - f64::from(Theme::LIGHT.canvas.r)).abs() < 1e-9);
        assert_eq!(clear.a, 1.0);
    }
}
