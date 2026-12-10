//! Glyphs the browser draws: colour emoji in a tab.
//!
//! The machine's emoji face is the one face the tab cannot be sent. Apple Color Emoji is
//! 192 MB of pictures; Segoe UI Emoji is colour layers swash draws without colour on Windows'
//! newer builds; and a tab's memory never returns to the OS. The browser, though, draws emoji
//! with that very face already, as part of drawing any web page. So the tab is sent the
//! face's **metrics** only (see [`crate::sfnt`]: 0.62 MB for Apple's), shapes with them as the
//! desktop shapes with the whole face (same glyphs, same advances, the same sequences joined
//! into one glyph), and hands each glyph's *words* to a [`GlyphDrawer`] the client supplies.
//! In `vellum-web` that is a 2D canvas: `fillText` with the face's family, read back as RGBA,
//! packed into the same colour atlas swash's emoji go into on the desktop.
//!
//! # Why a glyph's words and not its id
//!
//! A canvas draws text, not glyph ids. Every glyph of a drawn face is therefore tied to the
//! text it was shaped from when [`TextEngine::layout`] produces it:
//!
//! - a cluster that shaped to **one** glyph gives that glyph the whole cluster: a family
//!   (`👨‍👩‍👧`), a flag, a keycap or a skin tone is one glyph from several characters, and the
//!   browser joins the same characters into the same picture;
//! - a cluster of **several** glyphs (a sequence the face does not join) gives each glyph the
//!   one character the face maps to it, so the browser draws each part once, where the shaper
//!   put it, instead of the whole sequence at every part.
//!
//! The browser draws with the same face, so the picture fits the advance the shaper gave it.
//!
//! # The contract a drawer meets
//!
//! [`GlyphDrawer::draw`] returns a [`GlyphImage`] exactly as swash's would be: a tight bitmap,
//! `left` from the pen to its left edge, `top` from the baseline *up* to its top row, straight
//! (not premultiplied) RGBA for [`GlyphContent::Color`]. `size` is the font size in device
//! pixels, as the glyph will occupy the screen. `None` means "cannot draw" and is not cached,
//! so a drawer that comes up late still gets asked.

use std::collections::HashMap;

use cosmic_text::{CacheKeyFlags, FontSystem, LayoutGlyph, Style, fontdb};

use crate::layout::{FontId, GlyphKey};
use crate::raster::{GlyphContent, GlyphImage};

/// What [`TextEngine`](crate::TextEngine) needs to be shareable across threads on a server
/// (velmd keeps its engine behind a lock), and nothing in a tab, where a drawer holds
/// JavaScript objects that cannot leave the thread they belong to.
#[cfg(not(target_arch = "wasm32"))]
pub trait DrawerBound: Send {}
#[cfg(not(target_arch = "wasm32"))]
impl<T: Send> DrawerBound for T {}
/// See the native definition.
#[cfg(target_arch = "wasm32")]
pub trait DrawerBound {}
#[cfg(target_arch = "wasm32")]
impl<T> DrawerBound for T {}

/// Draws a glyph of a face loaded with `drawn: true` (see
/// [`TextEngine::add_fallback_face`](crate::TextEngine::add_fallback_face)).
pub trait GlyphDrawer: DrawerBound {
    /// The picture of `glyph`, as swash would return it. See the module's contract.
    fn draw(&mut self, glyph: &DrawnGlyph<'_>) -> Option<GlyphImage>;
}

/// One glyph to draw: its words, the face to draw them in, and the size.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DrawnGlyph<'a> {
    /// The characters this glyph stands for (see the module docs). Never empty.
    pub text: &'a str,
    /// The face's family, as a CSS `font-family` names it: `Apple Color Emoji`,
    /// `Segoe UI Emoji`.
    pub family: &'a str,
    /// The face's weight, 100–900.
    pub weight: u16,
    /// The face is an italic or oblique face.
    pub italic: bool,
    /// The run asked for an italic the face has not got: lean the picture as the shaper's
    /// synthetic italic leans an outline (14°), or leave it upright. Emoji are upright in
    /// every browser, so a drawer may ignore it.
    pub slanted: bool,
    /// Font size in device pixels.
    pub size: f32,
}

/// A face whose glyphs a [`GlyphDrawer`] draws.
#[derive(Debug, Clone)]
struct DrawnFace {
    family: String,
    weight: u16,
    italic: bool,
}

/// The engine's state for drawn faces. Empty, and free, until one is loaded.
#[derive(Default)]
pub(crate) struct Drawn {
    faces: HashMap<FontId, DrawnFace>,
    /// Each drawn glyph's words, recorded as [`TextEngine::layout`] shapes it. Bounded by the
    /// faces' glyph counts (about 4 000 for an emoji face), not by the boards.
    words: HashMap<(FontId, u16), String>,
    /// Pictures, keyed as swash's are: they go when the zoom moves
    /// ([`TextEngine::forget_glyph_bitmaps`](crate::TextEngine::forget_glyph_bitmaps)).
    images: HashMap<GlyphKey, Option<GlyphImage>>,
    drawer: Option<Box<dyn GlyphDrawer>>,
}

impl Drawn {
    pub(crate) fn is_empty(&self) -> bool {
        self.faces.is_empty()
    }

    pub(crate) fn is_drawn(&self, face: FontId) -> bool {
        self.faces.contains_key(&face)
    }

    /// Registers `face` as drawn, from its database entry.
    pub(crate) fn add_face(&mut self, info: &fontdb::FaceInfo) {
        let family = info.families.first().map(|(name, _)| name.clone()).unwrap_or_default();
        self.faces.insert(
            info.id,
            DrawnFace { family, weight: info.weight.0, italic: info.style != Style::Normal },
        );
    }

    pub(crate) fn set_drawer(&mut self, drawer: Box<dyn GlyphDrawer>) {
        self.drawer = Some(drawer);
        // A picture refused before there was a drawer is not cached (see `image`), but a blank
        // drawn for a glyph with no words is; neither depends on the drawer, so nothing else
        // to drop. Pictures from a previous drawer are, though.
        self.images.clear();
    }

    pub(crate) fn forget_images(&mut self) {
        self.images.clear();
    }

    pub(crate) fn images(&self) -> usize {
        self.images.len()
    }

    /// Ties every glyph of a drawn face in one laid-out line to its words.
    pub(crate) fn note_line(&mut self, fonts: &mut FontSystem, text: &str, glyphs: &[LayoutGlyph]) {
        let mut per_cluster: HashMap<(usize, usize), usize> = HashMap::new();
        for glyph in glyphs {
            if self.faces.contains_key(&glyph.font_id) {
                *per_cluster.entry((glyph.start, glyph.end)).or_default() += 1;
            }
        }
        for glyph in glyphs {
            let Some(&count) = per_cluster.get(&(glyph.start, glyph.end)) else { continue };
            let key = (glyph.font_id, glyph.glyph_id);
            if self.words.get(&key).is_some_and(|words| !words.is_empty()) {
                continue;
            }
            let Some(cluster) = text.get(glyph.start..glyph.end) else { continue };
            let words = if count == 1 {
                cluster.to_owned()
            } else {
                // Several glyphs in one cluster: each draws the character the face maps to it.
                fonts
                    .get_font(glyph.font_id)
                    .and_then(|font| {
                        cluster.chars().find(|&c| {
                            font.rustybuzz().glyph_index(c).map(|id| id.0) == Some(glyph.glyph_id)
                        })
                    })
                    .map(String::from)
                    .unwrap_or_default()
            };
            if words.is_empty() && self.words.contains_key(&key) {
                continue;
            }
            if !words.is_empty() {
                // A blank cached before these words were known would hide the glyph.
                self.images.retain(|image, _| {
                    (image.font(), image.glyph_id()) != (glyph.font_id, glyph.glyph_id)
                });
            }
            self.words.insert(key, words);
        }
    }

    /// The picture of a drawn glyph: cached, or from the drawer.
    pub(crate) fn image(&mut self, key: GlyphKey) -> Option<GlyphImage> {
        if let Some(cached) = self.images.get(&key) {
            return cached.clone();
        }
        let face = self.faces.get(&key.font())?;
        let words = self.words.get(&(key.font(), key.glyph_id())).map_or("", String::as_str);
        let image = if words.is_empty() {
            // A glyph with nothing to draw (a joiner the face kept as its own glyph): no ink,
            // which is not a failure.
            Some(GlyphImage {
                content: GlyphContent::Color,
                width: 0,
                height: 0,
                left: 0,
                top: 0,
                data: Vec::new(),
            })
        } else {
            let drawer = self.drawer.as_mut()?;
            let glyph = DrawnGlyph {
                text: words,
                family: &face.family,
                weight: face.weight,
                italic: face.italic,
                slanted: key.0.flags.contains(CacheKeyFlags::FAKE_ITALIC),
                size: key.font_size(),
            };
            drawer.draw(&glyph).filter(|image| {
                image.data.len()
                    == image.width as usize
                        * image.height as usize
                        * image.content.bytes_per_pixel()
            })
        };
        self.images.insert(key, image.clone());
        image
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::layout::{BUNDLED_FONTS, Layout, LayoutParams, TextEngine};
    use crate::span::StyledText;
    use std::sync::{Arc, Mutex};

    /// A drawer that records what it was asked to draw and paints a solid square.
    #[derive(Clone, Default)]
    pub(crate) struct Recorder {
        pub(crate) asked: Arc<Mutex<Vec<String>>>,
    }

    impl Recorder {
        pub(crate) fn asked(&self) -> Vec<String> {
            self.asked.lock().unwrap().clone()
        }
    }

    impl GlyphDrawer for Recorder {
        fn draw(&mut self, glyph: &DrawnGlyph<'_>) -> Option<GlyphImage> {
            assert!(!glyph.text.is_empty(), "a drawer is never asked to draw nothing");
            self.asked.lock().unwrap().push(glyph.text.to_owned());
            let side = glyph.size.ceil().max(1.0) as u32;
            Some(GlyphImage {
                content: GlyphContent::Color,
                width: side,
                height: side,
                left: 0,
                top: side as i32,
                data: vec![255; (side * side * 4) as usize],
            })
        }
    }

    /// Inter Bold to shape with, and Inter Regular as a drawn face: plain text shapes in the
    /// drawn face (the exact weight), so every glyph goes to the drawer.
    fn drawn_inter() -> (TextEngine, Recorder) {
        let mut engine = TextEngine::with_fonts([BUNDLED_FONTS[1].to_vec()]).unwrap();
        let metrics = crate::sfnt::single_face(BUNDLED_FONTS[0], 0, true).unwrap();
        assert_eq!(engine.add_fallback_face(metrics, true), Ok(1));
        let recorder = Recorder::default();
        engine.set_glyph_drawer(Box::new(recorder.clone()));
        (engine, recorder)
    }

    fn draw_all(engine: &mut TextEngine, layout: &Layout) -> Vec<Option<GlyphImage>> {
        let keys: Vec<GlyphKey> =
            layout.glyphs().map(|glyph| glyph.physical((0.0, 0.0), 2.0).key).collect();
        keys.into_iter().map(|key| engine.rasterise(key)).collect()
    }

    fn sorted(mut words: Vec<String>) -> Vec<String> {
        words.sort();
        words
    }

    /// One glyph from a cluster draws the cluster; several glyphs from one cluster each draw
    /// their own character, so `q́` is a `q` and an accent, not `q́` twice.
    #[test]
    fn a_drawn_face_hands_each_glyph_its_own_words() {
        let (mut engine, recorder) = drawn_inter();
        let layout = engine.layout(&StyledText::plain("aq\u{301}"), &LayoutParams::default());
        assert_eq!(layout.glyphs().count(), 3, "a, q and the combining acute");
        assert!(layout.glyphs().all(|glyph| engine.drawn.is_drawn(glyph.font)));
        let images = draw_all(&mut engine, &layout);
        assert!(images.iter().all(|image| image.as_ref().is_some_and(|i| !i.is_blank())));
        assert_eq!(sorted(recorder.asked()), sorted(vec!["a".into(), "q".into(), "\u{301}".into()]));

        // Cached at its key, as swash's bitmaps are, and dropped with them when the zoom moves.
        draw_all(&mut engine, &layout);
        assert_eq!(recorder.asked().len(), 3, "a drawn glyph is drawn once per key");
        assert_eq!(engine.glyph_bitmaps(), 3);
        engine.forget_glyph_bitmaps();
        assert_eq!(engine.glyph_bitmaps(), 0);
        draw_all(&mut engine, &layout);
        assert_eq!(recorder.asked().len(), 6);
    }

    /// The size handed over is the device size the glyph occupies, and a synthetic italic is
    /// passed on rather than lost.
    #[test]
    fn the_drawer_is_told_the_device_size_and_the_slant() {
        let (mut engine, _) = drawn_inter();
        let seen: Arc<Mutex<Vec<(f32, bool)>>> = Arc::default();
        struct Sizes(Arc<Mutex<Vec<(f32, bool)>>>);
        impl GlyphDrawer for Sizes {
            fn draw(&mut self, glyph: &DrawnGlyph<'_>) -> Option<GlyphImage> {
                assert_eq!((glyph.family, glyph.weight, glyph.italic), ("Inter", 400, false));
                self.0.lock().unwrap().push((glyph.size, glyph.slanted));
                None
            }
        }
        engine.set_glyph_drawer(Box::new(Sizes(seen.clone())));
        let italic = StyledText::from_spans([crate::span::TextSpan::new(
            "a",
            crate::span::SpanStyle { italic: true, ..Default::default() },
        )]);
        let params = LayoutParams { font_size: 20.0, ..LayoutParams::default() };
        let layout = engine.layout(&italic, &params);
        draw_all(&mut engine, &layout);
        assert_eq!(seen.lock().unwrap().as_slice(), &[(40.0, true)]);
    }

    /// No drawer yet: nothing is drawn (no NO GLYPH box either), and nothing is cached, so the
    /// glyph is drawn once a drawer arrives. A picture whose bytes do not match its size is
    /// refused rather than uploaded.
    #[test]
    fn without_a_drawer_nothing_is_drawn_and_a_malformed_picture_is_refused() {
        let mut engine = TextEngine::with_fonts([BUNDLED_FONTS[1].to_vec()]).unwrap();
        let metrics = crate::sfnt::single_face(BUNDLED_FONTS[0], 0, true).unwrap();
        engine.add_fallback_face(metrics, true).unwrap();
        let layout = engine.layout(&StyledText::plain("a"), &LayoutParams::default());
        assert_eq!(draw_all(&mut engine, &layout), vec![None]);

        struct Short;
        impl GlyphDrawer for Short {
            fn draw(&mut self, _: &DrawnGlyph<'_>) -> Option<GlyphImage> {
                Some(GlyphImage {
                    content: GlyphContent::Color,
                    width: 4,
                    height: 4,
                    left: 0,
                    top: 4,
                    data: vec![0; 15],
                })
            }
        }
        engine.set_glyph_drawer(Box::new(Short));
        assert_eq!(draw_all(&mut engine, &layout), vec![None]);

        let recorder = Recorder::default();
        engine.set_glyph_drawer(Box::new(recorder.clone()));
        assert!(draw_all(&mut engine, &layout)[0].is_some(), "a later drawer is asked");
        assert_eq!(recorder.asked(), vec!["a".to_owned()]);
    }

    /// The emoji case on this Mac: Apple Color Emoji's metrics, loaded as the route sends
    /// them. A family, a skin tone and a flag each shape to one glyph and are drawn from the
    /// whole sequence, as the browser joins it; every advance is an emoji's width.
    #[test]
    fn emoji_sequences_are_one_glyph_drawn_from_the_whole_sequence() {
        let Some(source) =
            crate::sfnt::tests::system_font("/System/Library/Fonts/Apple Color Emoji.ttc")
        else {
            eprintln!("skipped: no Apple Color Emoji on this machine");
            return;
        };
        let mut engine = crate::layout::tests::bundle_only();
        let metrics = crate::sfnt::single_face(&source, 0, true).unwrap();
        engine.add_fallback_face(metrics, true).unwrap();
        let recorder = Recorder::default();
        engine.set_glyph_drawer(Box::new(recorder.clone()));

        let words = ["👨‍👩‍👧", "👍🏽", "🇹🇷", "😬", "1️⃣"];
        let params = LayoutParams { font_size: 32.0, ..LayoutParams::default() };
        let layout = engine.layout(&StyledText::plain(words.join(" ")), &params);
        assert!(!layout.misses_glyphs());
        let emoji: Vec<_> =
            layout.glyphs().filter(|glyph| engine.drawn.is_drawn(glyph.font)).collect();
        assert_eq!(emoji.len(), words.len(), "one glyph per sequence");
        for glyph in &emoji {
            assert!(glyph.advance > 0.8 * params.font_size, "{glyph:?}");
        }
        draw_all(&mut engine, &layout);
        let mut expected: Vec<String> = words.iter().map(|w| (*w).to_owned()).collect();
        expected.sort();
        assert_eq!(sorted(recorder.asked()), expected);
    }

    /// velmd keeps its engine behind a lock shared by request threads, so the engine must stay
    /// `Send` with a drawer slot in it.
    #[test]
    fn the_engine_stays_shareable_across_threads() {
        fn send<T: Send>() {}
        send::<TextEngine>();
    }
}
