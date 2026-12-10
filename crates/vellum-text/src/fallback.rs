//! Faces for the scripts and emoji a tab has no glyphs for, from the machine it runs on.
//!
//! A tab's engine holds Inter and nothing else (`fontdb` cannot scan a browser's fonts), so
//! Arabic, Hebrew, CJK and emoji drew as NO GLYPH boxes (QA-4). The desktop draws them with
//! the machine's own fonts, and velmd, the local sidecar every tab talks to, runs on that same
//! machine. So the fonts come from there, on demand, and nothing comes from the internet:
//!
//! ```text
//!  tab (vellum-web)                              velmd (this crate's TextEngine::new)
//!  ───────────────                              ────────────────────────────────────
//!  layout → FallbackRequests::note
//!         → FallbackRequests::take ─── GET /api/v1/fonts?chars=…&bold=0|1 ──▶ fallback_faces
//!  claim_face(id) for each new face ── GET /api/v1/fonts/{id} ─────────────▶ fallback_face_file
//!  add_fallback_face(bytes, drawn) ◀─ the face's own file ──────────────────┘
//!  lay the board's words out again
//! ```
//!
//! **Which faces.** The ones the desktop draws those characters with: velmd shapes them with
//! the desktop's engine and lists the faces the glyphs came from, and the tab tries the same
//! families in the same order (`crate::families`), so it draws each character in the face the
//! desktop does. One exception, for memory: a face the desktop reached only as a last resort
//! (Arial Unicode MS, 23 MB) is listed only for characters no face already listed maps.
//! [`TextEngine::uncovered`] asks for a character the tab maps only in another script's face
//! (Chinese in the Korean face), so that one comes back in the desktop's face too.
//!
//! **How much of each.** One face, never the collection it came in, and for a colour face its
//! metrics only, because the browser draws those glyphs itself (see [`crate::sfnt`] and
//! [`crate::drawn`]). Measured on this Mac: Arabic 0.30 MB (Geeza Pro), Hebrew 0.76 MB
//! (Arial), Chinese 11.62 MB (Hiragino Sans GB W3; bold W6 12.15 MB), Japanese 7.23 MB
//! (Hiragino Sans W4, for its kana and kanji alike), Korean 3.2 MB (one face of the 55 MB Apple
//! SD Gothic Neo), Thai 0.30 MB, Devanagari 0.52 MB, emoji 0.62 MB (from 192 MB).
//!
//! **CJK by language.** A Han character is asked for with the language of its line (see
//! [`crate::cjk`]), because a kanji and the same hanzi are drawn in different faces. The
//! request says it with a kana or Hangul cue (see [`FontWant`]), so the route needs no
//! parameter for it.
//!
//! **When.** Only when a board's words need it: [`FallbackRequests`] asks once per character
//! and weight, and a face is fetched once. A board in Latin script costs nothing.
//!
//! **Windows.** Nothing here is platform-specific: `fontdb` reads `C:\Windows\Fonts`, a
//! `.ttc` there (Yu Gothic, Microsoft YaHei for Chinese) is cut to one face the same way, and
//! Segoe UI Emoji is a `COLR` face, so it travels as metrics and the browser (WebView2) draws
//! it.
//!
//! **Bundled fonts: none added.** Every script the stock systems lack would need one, and
//! there is none: stock macOS covers all the scripts above plus 102 Noto faces for minority
//! scripts, and stock Windows 10 and 11 cover Arabic and Hebrew (Segoe UI, Tahoma), CJK (Yu
//! Gothic, Microsoft YaHei and JhengHei, Malgun Gothic), Thai, Lao and Khmer (Leelawadee UI),
//! the Indic scripts (Nirmala UI), Ethiopic (Ebrima), Syriac (Segoe UI Historic) and emoji
//! (Segoe UI Emoji), in the base install, not in an optional font package. A bundled face
//! would sit in every tab's memory for a script no stock machine is missing.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::Path;

use cosmic_text::fontdb::{self, Source};

use unicode_script::UnicodeScript;

use crate::cjk::CjkLang;
use crate::drawn::GlyphDrawer;
use crate::error::{Result, TextError};
use crate::layout::{BUNDLED_FAMILY, FontId, Layout, LayoutParams, TextEngine};
use crate::sfnt;
use crate::span::{SpanStyle, StyledText, TextSpan};

/// The most characters one request names. A board's worth of CJK is a few hundred distinct
/// characters, so this is a handful of requests at worst, and it bounds the work velmd does
/// for one.
pub const MAX_WANTED_CHARS: usize = 256;

/// Characters that never need a glyph of their own: white space, controls, and Unicode's
/// default-ignorable code points (joiners, variation selectors, tags, bidi marks), which a
/// face that draws the characters around them handles.
#[must_use]
pub fn needs_no_glyph(c: char) -> bool {
    c.is_whitespace()
        || c.is_control()
        || matches!(
            c as u32,
            0x00AD
                | 0x034F
                | 0x061C
                | 0x115F..=0x1160
                | 0x17B4..=0x17B5
                | 0x180B..=0x180F
                | 0x200B..=0x200F
                | 0x202A..=0x202E
                | 0x2060..=0x206F
                | 0x3164
                | 0xFE00..=0xFE0F
                | 0xFEFF
                | 0xFFA0
                | 0xFFF0..=0xFFF8
                | 0x1BCA0..=0x1BCA3
                | 0x1D173..=0x1D17A
                | 0xE0000..=0xE0FFF
        )
}

/// A character a tab cannot draw, whether a bold run asked for it, and for a CJK character the
/// language of its paragraph.
///
/// Weight is part of it because the browser has no synthetic bold: bold Korean drawn with the
/// only Korean face the tab has would come out regular, where the desktop draws it bold. Slant
/// is not: an italic the face has not got is leant by the shaper (see `span_attrs`). The
/// language is, because 直 in a Japanese line and 直 in a Chinese one are drawn in different
/// faces (see [`crate::cjk`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Wanted {
    pub ch: char,
    pub bold: bool,
    /// `Some` exactly for a character [`crate::cjk::is_cjk`] accepts.
    pub lang: Option<CjkLang>,
}

/// One request to the fonts route: characters, and the weight they are wanted in.
///
/// The language CJK characters are wanted in travels in the characters themselves: a request
/// for Japanese holds a kana, and one for Korean a Hangul syllable, adding one (の, 한) when its
/// characters have none. velmd lays the request out as one line, so it reads the same cue
/// the tab did and answers with that language's face, which draws the cue too. A request with
/// no cue is answered in Chinese.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FontWant {
    /// Distinct characters, at most [`MAX_WANTED_CHARS`].
    pub chars: String,
    pub bold: bool,
}

/// A face the route lists: what the tab needs to decide whether to fetch it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FallbackFace {
    /// Sixteen hex digits naming this face of this file. Stable while the file is unchanged,
    /// across velmd restarts, so the face's own URL can be cached as immutable.
    pub id: String,
    /// The face's family, in English where the face names one.
    pub family: String,
    /// 100–900.
    pub weight: u16,
    pub italic: bool,
    /// A colour face, sent as metrics only: the tab must load it with `drawn: true` and draw
    /// its glyphs with a [`GlyphDrawer`].
    pub drawn: bool,
    /// The size of the file [`TextEngine::fallback_face_file`] returns for it.
    pub bytes: usize,
}

/// A face's file, as the route sends it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FaceFile {
    pub bytes: Vec<u8>,
    pub drawn: bool,
}

/// The tab's side of the exchange: what to ask for, asked once.
///
/// Call [`Self::note`] whenever a block is shaped, [`Self::take`] once a frame to get the
/// requests to send, and [`Self::claim_face`] before fetching a listed face. Every character is
/// asked for once per weight, whatever the answer: a character the machine has no face for
/// (an emoji newer than the OS) is asked about once, not every frame.
#[derive(Debug, Default)]
pub struct FallbackRequests {
    asked: HashSet<Wanted>,
    queued: BTreeSet<Wanted>,
    claimed: HashSet<String>,
}

impl FallbackRequests {
    /// Queues what `text` needs and the engine has no face for. `true` when something new was
    /// queued.
    pub fn note(&mut self, engine: &mut TextEngine, text: &StyledText) -> bool {
        let mut fresh = false;
        for wanted in engine.uncovered(text) {
            if self.asked.insert(wanted) {
                self.queued.insert(wanted);
                fresh = true;
            }
        }
        fresh
    }

    /// The requests to send now, each at most [`MAX_WANTED_CHARS`] characters, regular first:
    /// Chinese and everything not CJK, then Japanese, then Korean, each carrying its cue (see
    /// [`FontWant`]).
    pub fn take(&mut self) -> Vec<FontWant> {
        let mut wants = Vec::new();
        for bold in [false, true] {
            for lang in [CjkLang::Chinese, CjkLang::Japanese, CjkLang::Korean] {
                let chars: Vec<char> = self
                    .queued
                    .iter()
                    .filter(|w| w.bold == bold && w.lang.unwrap_or(CjkLang::Chinese) == lang)
                    .map(|w| w.ch)
                    .collect();
                let marker = lang.marker();
                let room = MAX_WANTED_CHARS - usize::from(marker.is_some());
                for chunk in chars.chunks(room) {
                    let mut chars: String = chunk.iter().collect();
                    if let Some(marker) = marker
                        && crate::cjk::cue_of(&chars) != Some(lang)
                    {
                        chars.push(marker);
                    }
                    wants.push(FontWant { chars, bold });
                }
            }
        }
        self.queued.clear();
        wants
    }

    /// A request that failed (velmd restarting, a network error): its characters may be
    /// noted and asked for again, in whichever language they were asked.
    pub fn retry(&mut self, want: &FontWant) {
        let chars: HashSet<char> = want.chars.chars().collect();
        self.asked.retain(|w| w.bold != want.bold || !chars.contains(&w.ch));
    }

    /// `true` the first time `id` is seen: fetch it. `false` after: it is loaded or on its way.
    pub fn claim_face(&mut self, id: &str) -> bool {
        self.claimed.insert(id.to_owned())
    }

    /// A face whose download failed may be claimed again.
    pub fn release_face(&mut self, id: &str) {
        self.claimed.remove(id);
    }
}

impl Layout {
    /// Whether any glyph is NO GLYPH (glyph 0): a character no face in the engine maps.
    pub fn misses_glyphs(&self) -> bool {
        self.glyphs().any(|glyph| glyph.glyph_id == 0)
    }
}

/// FNV-1a, 64-bit: a face's identity, not a secret. The route is behind the token anyway.
fn fnv1a(hash: u64, bytes: &[u8]) -> u64 {
    bytes.iter().fold(hash, |hash, &byte| (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3))
}

/// The id of face `index` of the file at `path`: its path, index, length and modification
/// time, so an updated file is a new face and an old cached copy is never served for it.
fn face_id(path: &Path, index: u32) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |since| since.as_secs());
    let mut hash = 0xcbf2_9ce4_8422_2325;
    hash = fnv1a(hash, path.as_os_str().as_encoded_bytes());
    hash = fnv1a(hash, &index.to_be_bytes());
    hash = fnv1a(hash, &meta.len().to_be_bytes());
    hash = fnv1a(hash, &modified.to_be_bytes());
    Some(format!("{hash:016x}"))
}

impl TextEngine {
    /// What `text` needs that this engine has not got the desktop's face for: each character
    /// once per weight, in order.
    ///
    /// The tab's half of QA-4. A character is covered when a face here maps it and that face is
    /// the one the desktop would draw it with: the bundle (the default family, tried first
    /// everywhere), or a face of a family named for the character's script (see
    /// `crate::families`), or any face at all for a script that names none. So Chinese is
    /// still asked for in a tab whose Korean face happens to map it, and comes back in the
    /// desktop's Chinese face. ASCII counts as covered (every engine Velm builds holds Inter),
    /// so a Latin board costs one pass over its characters. A character counts as covered for
    /// a weight only by a face of that weight (bold is 600 and over), because the browser has
    /// no synthetic bold, except in a face the browser draws, whose pictures have no weight.
    ///
    /// Asks every face for every character: meant for a tab's engine, which holds a few.
    pub fn uncovered(&mut self, text: &StyledText) -> Vec<Wanted> {
        let whole: String = text.spans().iter().map(|span| span.text.as_str()).collect();
        if whole.is_ascii() {
            return Vec::new();
        }
        let langs = crate::cjk::paragraph_langs(&whole, self.lang);
        let mut next = 0;
        let mut offset = 0;
        let mut wanted: BTreeSet<Wanted> = BTreeSet::new();
        for span in text.spans() {
            for (at, ch) in span.text.char_indices() {
                if ch.is_ascii() || needs_no_glyph(ch) {
                    continue;
                }
                let lang = crate::cjk::is_cjk(ch)
                    .then(|| crate::cjk::lang_at(&langs, &mut next, offset + at));
                wanted.insert(Wanted { ch, bold: span.style.bold, lang });
            }
            offset += span.text.len();
        }
        if wanted.is_empty() {
            return Vec::new();
        }
        let infos: Vec<fontdb::FaceInfo> = self.fonts.db().faces().cloned().collect();
        let faces: Vec<_> = infos
            .into_iter()
            .filter_map(|info| {
                let font = self.fonts.get_font(info.id)?;
                let drawn = self.drawn.is_drawn(info.id);
                Some((font, info, drawn))
            })
            .collect();
        let families = self.families;
        wanted
            .into_iter()
            .filter(|w| {
                // A script that names no family is drawn by whatever maps it.
                let anyone = w.lang.is_none() && families.for_script(w.ch.script()).is_empty();
                let drawn_as_the_desktop_does = faces.iter().any(|(font, info, drawn)| {
                    (*drawn || (info.weight.0 >= 600) == w.bold)
                        && font.rustybuzz().glyph_index(w.ch).is_some()
                        && (anyone
                            || families.draws(w.ch, w.lang, info)
                            || info.families.iter().any(|(name, _)| name == BUNDLED_FAMILY))
                });
                !drawn_as_the_desktop_does
            })
            .collect()
    }

    /// Loads a face the route sent. `drawn` is the route's flag for it: its glyphs are drawn
    /// by the [`GlyphDrawer`] (see [`Self::set_glyph_drawer`]), not rasterised here.
    ///
    /// ⚠ Every block shaped before this call was shaped without the face: the caller lays its
    /// words out again (and refits auto-fitted ones, whose size depends on the widths).
    ///
    /// # Errors
    /// [`TextError::UnreadableFont`] when `bytes` holds no face.
    pub fn add_fallback_face(&mut self, bytes: Vec<u8>, drawn: bool) -> Result<usize> {
        let before: HashSet<FontId> = self.fonts.db().faces().map(|face| face.id).collect();
        self.fonts.db_mut().load_font_data(bytes);
        // At the weight the desktop registered it at, which the route listed.
        self.faces_changed();
        let added: Vec<FontId> = self
            .fonts
            .db()
            .faces()
            .map(|face| face.id)
            .filter(|id| !before.contains(id))
            .collect();
        if added.is_empty() {
            return Err(TextError::UnreadableFont);
        }
        if drawn {
            for id in &added {
                if let Some(info) = self.fonts.db().face(*id) {
                    self.drawn.add_face(info);
                }
            }
        }
        Ok(added.len())
    }

    /// Who draws the glyphs of faces loaded with `drawn: true`. Without one they draw nothing
    /// (rather than a NO GLYPH box).
    pub fn set_glyph_drawer(&mut self, drawer: Box<dyn GlyphDrawer>) {
        self.drawn.set_drawer(drawer);
    }

    /// velmd's half: the faces this engine (the desktop's) draws `wanted` with, apart from the
    /// bundled family the tab already has.
    ///
    /// Every face the desktop draws a script with is listed, so the tab, which tries the same
    /// families in the same order, draws each character in the face the desktop does. CJK is
    /// in the face of the request's language, read from its cue as the tab's line was (see
    /// [`FontWant`]): a Japanese request lists the Japanese face alone. A face the desktop reached
    /// only as a last resort (its common list, or any face at all, as Arial Unicode MS can be)
    /// is listed only for characters no face already listed maps: there the tab draws in a
    /// listed face rather than hold 23 MB for a symbol.
    ///
    /// Characters that need no glyph are ignored, and at most [`MAX_WANTED_CHARS`] distinct
    /// ones are read. A character the machine has no face for is simply not covered: the list
    /// may be empty.
    pub fn fallback_faces(&mut self, wanted: &str, bold: bool) -> Vec<FallbackFace> {
        let chars: Vec<char> = wanted
            .chars()
            .filter(|&c| !needs_no_glyph(c))
            .collect::<BTreeSet<char>>()
            .into_iter()
            .take(MAX_WANTED_CHARS)
            .collect();
        if chars.is_empty() {
            return Vec::new();
        }
        let line: String = chars.iter().collect();
        let style = SpanStyle { bold, ..SpanStyle::default() };
        let text = StyledText::from_spans([TextSpan::new(line.clone(), style)]);
        // The request says its language with a cue (see `FontWant`); without one it is
        // Chinese, whatever this machine's locale, because the tab has already applied its own.
        let lang = crate::cjk::cue_of(&line).unwrap_or(CjkLang::Chinese);
        let locale = std::mem::replace(&mut self.lang, lang);
        let layout = self.layout(&text, &LayoutParams::default());
        self.lang = locale;

        // Which characters each face drew, and whether it drew any of them as the face the
        // desktop names for it. One paragraph (no character here breaks a line), so a cluster
        // indexes `line` directly.
        let mut drew: BTreeMap<FontId, (BTreeSet<char>, bool)> = BTreeMap::new();
        for glyph in layout.glyphs() {
            if glyph.glyph_id == 0 {
                continue;
            }
            let Some(cluster) = line.get(glyph.cluster.clone()) else { continue };
            let Some(info) = self.fonts.db().face(glyph.font) else { continue };
            let named = cluster.chars().any(|c| {
                self.families.draws(c, crate::cjk::is_cjk(c).then_some(lang), info)
            });
            let entry = drew.entry(glyph.font).or_default();
            entry.0.extend(cluster.chars().filter(|&c| !needs_no_glyph(c)));
            entry.1 |= named;
        }
        drew.retain(|&face, (chars, _)| !chars.is_empty() && self.servable(face));

        // The script faces first, all of them; then the face that drew most first, each only
        // if it drew a character the faces before it do not map. A colour face covers only
        // what it drew, so a text symbol the desktop drew in a text face stays a text symbol.
        let mut order: Vec<(FontId, (BTreeSet<char>, bool))> = drew.into_iter().collect();
        order.sort_by(|a, b| {
            b.1.1.cmp(&a.1.1).then(b.1.0.len().cmp(&a.1.0.len())).then(a.0.cmp(&b.0))
        });
        let mut covered: BTreeSet<char> = BTreeSet::new();
        let mut kept = Vec::new();
        for (face, (its, named)) in order {
            if !named && its.is_subset(&covered) {
                continue;
            }
            let colour = self.is_colour_face(face);
            match self.fonts.get_font(face) {
                Some(font) if !colour => covered.extend(
                    chars.iter().copied().filter(|&c| font.rustybuzz().glyph_index(c).is_some()),
                ),
                _ => covered.extend(its.iter().copied()),
            }
            kept.push(face);
        }
        kept.into_iter().filter_map(|face| self.describe(face)).collect()
    }

    /// velmd's other half: the file for a face [`Self::fallback_faces`] listed. `None` for an
    /// id that names no face this engine may send.
    pub fn fallback_face_file(&mut self, id: &str) -> Option<FaceFile> {
        if id.len() != 16 || !id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return None;
        }
        let face = match self.served.get(id) {
            Some(&face) => face,
            // Listed by an earlier velmd (the tab kept the id): find it again.
            None => {
                let candidates: Vec<FontId> = self.fonts.db().faces().map(|f| f.id).collect();
                let face = candidates.into_iter().find(|&face| {
                    self.servable(face)
                        && self.source_of(face).and_then(|(path, index)| face_id(&path, index))
                            .as_deref()
                            == Some(id)
                })?;
                self.served.insert(id.to_owned(), face);
                face
            }
        };
        if !self.servable(face) {
            return None;
        }
        self.fonts.db().with_face_data(face, |data, index| {
            let drawn = sfnt::is_colour(data, index);
            sfnt::single_face(data, index, drawn).map(|bytes| FaceFile { bytes, drawn })
        })?
    }

    /// A face from a file on this machine that is not the bundle: the only kind the route sends.
    fn servable(&self, face: FontId) -> bool {
        self.fonts.db().face(face).is_some_and(|info| {
            matches!(info.source, Source::File(_) | Source::SharedFile(..))
                && !info.families.iter().any(|(name, _)| name == BUNDLED_FAMILY)
        })
    }

    fn source_of(&self, face: FontId) -> Option<(std::path::PathBuf, u32)> {
        let info = self.fonts.db().face(face)?;
        match &info.source {
            Source::File(path) | Source::SharedFile(path, _) => Some((path.clone(), info.index)),
            Source::Binary(_) => None,
        }
    }

    fn is_colour_face(&self, face: FontId) -> bool {
        self.fonts.db().with_face_data(face, sfnt::is_colour).unwrap_or(false)
    }

    fn describe(&mut self, face: FontId) -> Option<FallbackFace> {
        let (path, index) = self.source_of(face)?;
        let id = face_id(&path, index)?;
        let (drawn, bytes) = self.fonts.db().with_face_data(face, |data, index| {
            let drawn = sfnt::is_colour(data, index);
            (drawn, sfnt::single_face_len(data, index, drawn))
        })?;
        let info: &fontdb::FaceInfo = self.fonts.db().face(face)?;
        let described = FallbackFace {
            id: id.clone(),
            family: info.families.first().map(|(name, _)| name.clone()).unwrap_or_default(),
            weight: info.weight.0,
            italic: info.style != cosmic_text::Style::Normal,
            drawn,
            bytes: bytes?,
        };
        self.served.insert(id, face);
        Some(described)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drawn::tests::Recorder;
    use crate::layout::tests::{bundle_only, engine};
    use crate::sfnt::tests::system_font;

    /// The scripts QA-4 found missing in the tab, and two more the same route serves.
    const SAMPLES: [(&str, &str); 8] = [
        ("Arabic", "طلبات الدمج"),
        ("Hebrew", "שלום עולם"),
        ("Japanese", "日本語のテキスト"),
        ("Chinese", "中文文本"),
        ("Korean", "한국어 텍스트"),
        ("emoji", "😬👍"),
        ("Thai", "ภาษาไทย"),
        ("Devanagari", "हिन्दी"),
    ];

    fn wanted(ch: char, bold: bool) -> Wanted {
        Wanted { ch, bold, lang: None }
    }

    #[test]
    fn spacing_controls_and_default_ignorables_need_no_glyph() {
        for c in [' ', '\n', '\t', '\u{A0}', '\u{200D}', '\u{200B}', '\u{FE0F}', '\u{E0067}', '\u{AD}'] {
            assert!(needs_no_glyph(c), "{:04X}", c as u32);
        }
        for c in ['a', 'ש', '日', '😬', '\u{301}', '\u{1F3FD}'] {
            assert!(!needs_no_glyph(c), "{:04X}", c as u32);
        }
    }

    /// The tab's engine asks for exactly what it cannot draw: each character once, per weight,
    /// never a joiner or a space, never what Inter has.
    #[test]
    fn the_tab_asks_for_what_no_face_maps_once_per_weight() {
        let mut tab = bundle_only();
        let text = StyledText::from_spans([
            TextSpan::plain("Größe 😬 שלום\u{200D}\u{FE0F}\n\tשלום"),
            TextSpan::new("ש", SpanStyle { bold: true, ..SpanStyle::default() }),
        ]);
        let expected = vec![
            wanted('ו', false),
            wanted('ל', false),
            wanted('ם', false),
            wanted('ש', false),
            wanted('ש', true),
            wanted('😬', false),
        ];
        assert_eq!(tab.uncovered(&text), expected);
        assert!(tab.uncovered(&StyledText::plain("Größe, “café” — naïve")).is_empty());
    }

    /// A regular face covers regular words only: bold Hebrew is still asked for, because the
    /// browser cannot embolden the regular face and the desktop draws it bold.
    #[test]
    fn a_regular_face_does_not_cover_a_bold_run() {
        let Some(arial) = system_font("/System/Library/Fonts/Supplemental/Arial.ttf") else {
            eprintln!("skipped: no Arial on this machine");
            return;
        };
        let mut tab = bundle_only();
        tab.add_fallback_face(arial, false).unwrap();
        let text = StyledText::from_spans([
            TextSpan::plain("ש"),
            TextSpan::new("ל", SpanStyle { bold: true, ..SpanStyle::default() }),
        ]);
        assert_eq!(tab.uncovered(&text), vec![wanted('ל', true)]);
    }

    /// Asked once, in chunks the route accepts; asked again only after a failure; a face
    /// fetched once.
    #[test]
    fn requests_are_asked_once_chunked_and_retried_after_a_failure() {
        let mut tab = bundle_only();
        let mut requests = FallbackRequests::default();
        let han: String = (0x4E00u32..0x4E00 + 300).filter_map(char::from_u32).collect();
        assert!(requests.note(&mut tab, &StyledText::plain(han.clone())));
        let wants = requests.take();
        assert_eq!(wants.len(), 2);
        assert_eq!(wants[0].chars.chars().count(), MAX_WANTED_CHARS);
        assert_eq!(wants[1].chars.chars().count(), 300 - MAX_WANTED_CHARS);
        assert!(wants.iter().all(|want| !want.bold));

        assert!(!requests.note(&mut tab, &StyledText::plain(han.clone())), "asked once");
        assert!(requests.take().is_empty());
        requests.retry(&wants[0]);
        assert!(requests.note(&mut tab, &StyledText::plain(han)));
        assert_eq!(requests.take(), vec![wants[0].clone()]);

        assert!(requests.claim_face("00000000000000ab"));
        assert!(!requests.claim_face("00000000000000ab"));
        requests.release_face("00000000000000ab");
        assert!(requests.claim_face("00000000000000ab"));
    }

    /// The faces velmd lists for each script: the machine's own, never the bundle, the emoji
    /// face as the only drawn one, and between them every character the desktop can draw.
    #[test]
    fn the_machine_lists_the_faces_the_desktop_draws_each_script_with() {
        let mut desktop = engine();
        assert!(desktop.fallback_faces("Hello, world", false).is_empty(), "Inter is the tab's");
        assert!(desktop.fallback_faces(" \n\u{200D}", false).is_empty());
        for (script, sample) in SAMPLES {
            let text = StyledText::plain(sample);
            let layout = desktop.layout(&text, &LayoutParams::default());
            if layout.misses_glyphs() {
                eprintln!("skipped {script}: this machine cannot draw it either");
                continue;
            }
            let used: BTreeSet<FontId> = layout.glyphs().map(|glyph| glyph.font).collect();
            let faces = desktop.fallback_faces(sample, false);
            assert!(!faces.is_empty(), "{script}");
            assert!(faces.len() <= used.len(), "{script}: never more faces than the desktop used");
            for face in &faces {
                assert_eq!(face.id.len(), 16, "{face:?}");
                assert_ne!(face.family, BUNDLED_FAMILY);
                assert_eq!(face.drawn, script == "emoji", "{script}: {face:?}");
            }
            // Every character the desktop draws is mapped by a listed face.
            let ids: Vec<FontId> = faces.iter().map(|face| desktop.served[&face.id]).collect();
            let listed: Vec<_> =
                ids.into_iter().filter_map(|id| desktop.fonts.get_font(id)).collect();
            for c in sample.chars().filter(|&c| !needs_no_glyph(c)) {
                assert!(
                    listed.iter().any(|font| font.rustybuzz().glyph_index(c).is_some()),
                    "{script}: {c} is in no listed face"
                );
            }
            eprintln!(
                "{script}: {}",
                faces
                    .iter()
                    .map(|f| format!("{} {:.2} MB{}", f.family, f.bytes as f64 / 1e6, if f.drawn { " (metrics)" } else { "" }))
                    .collect::<Vec<_>>()
                    .join(", ")
            );
        }
    }

    /// A listed face is served as the file the listing sized, a fresh engine (velmd after a
    /// restart) finds it by the same id, and an id that names nothing is refused.
    #[test]
    fn a_listed_face_is_served_by_its_id_and_nothing_else_is() {
        let mut desktop = engine();
        let Some(face) = desktop.fallback_faces("שלום", false).into_iter().next() else {
            eprintln!("skipped: no Hebrew face on this machine");
            return;
        };
        let file = desktop.fallback_face_file(&face.id).expect("a listed face is served");
        assert_eq!(file.bytes.len(), face.bytes);
        assert!(!file.drawn);
        let parsed = cosmic_text::ttf_parser::Face::parse(&file.bytes, 0).expect("a font");
        assert!(parsed.glyph_index('ש').is_some());

        let mut restarted = TextEngine::new().unwrap();
        assert_eq!(restarted.fallback_face_file(&face.id), Some(file), "the id survives a restart");
        for nonsense in ["0123456789abcdef", "0123456789ABCDEF", "", "../../etc/passwd", "zz"] {
            assert_eq!(desktop.fallback_face_file(nonsense), None, "{nonsense:?}");
        }
    }

    /// The family and weight of the face each glyph of `text` is drawn with, by cluster.
    fn drawn_with(engine: &mut TextEngine, text: &str, bold: bool) -> Vec<(String, String, u16)> {
        let styled = StyledText::from_spans([TextSpan::new(text, SpanStyle { bold, ..SpanStyle::default() })]);
        let layout = engine.layout(&styled, &LayoutParams::default());
        // A cluster indexes its own paragraph.
        let starts = crate::layout::paragraph_starts(text);
        let mut drawn = Vec::new();
        for line in &layout.lines {
            for glyph in &line.glyphs {
                let start = starts[line.paragraph];
                let range = start + glyph.cluster.start..start + glyph.cluster.end;
                let Some(cluster) = text.get(range).filter(|c| !c.trim().is_empty()) else { continue };
                let face = engine.fonts.db().face(glyph.font);
                let family = face.map_or_else(String::new, |face| face.families[0].0.clone());
                drawn.push((cluster.to_owned(), family, face.map_or(0, |face| face.weight.0)));
            }
        }
        drawn
    }

    /// One round of the exchange: what the tab has noted goes to velmd's engine, and every face
    /// listed that the tab has not claimed is fetched and loaded. The faces fetched.
    fn answer(desktop: &mut TextEngine, tab: &mut TextEngine, requests: &mut FallbackRequests) -> Vec<FallbackFace> {
        let mut fetched = Vec::new();
        for want in requests.take() {
            for face in desktop.fallback_faces(&want.chars, want.bold) {
                if !requests.claim_face(&face.id) {
                    continue;
                }
                let file = desktop.fallback_face_file(&face.id).unwrap();
                assert_eq!((file.bytes.len(), file.drawn), (face.bytes, face.drawn));
                tab.add_fallback_face(file.bytes, file.drawn).unwrap();
                fetched.push(face);
            }
        }
        fetched
    }

    /// The first family named for Han that this machine has: Hiragino Sans GB on a Mac,
    /// Microsoft YaHei on Windows.
    fn han_family(desktop: &TextEngine) -> Option<&'static str> {
        crate::families::Families::Desktop
            .for_script(unicode_script::Script::Han)
            .iter()
            .copied()
            .find(|family| desktop.fonts.db().faces().any(|face| face.families.iter().any(|(name, _)| name == family)))
    }

    /// The Chinese decision: Chinese is drawn in the smallest face that covers it (Hiragino
    /// Sans GB on a Mac, not the 23.3 MB Arial Unicode MS), regular and bold, on the desktop
    /// and, from velmd's one face of it, in the tab. Japanese kana and Korean keep their faces.
    #[test]
    fn chinese_is_drawn_in_one_small_face_on_the_desktop_and_in_the_tab() {
        let mut desktop = engine();
        // A Japanese or Korean locale would make this kanji-only text Japanese or Korean.
        let locale = std::mem::replace(&mut desktop.lang, CjkLang::Chinese);
        let Some(han) = han_family(&desktop) else {
            eprintln!("skipped: no face named for Han on this machine");
            return;
        };
        if cfg!(target_os = "macos") {
            assert_eq!(han, "Hiragino Sans GB");
        }
        if cfg!(target_os = "windows") {
            assert_eq!(han, "Microsoft YaHei");
        }
        let chinese = "中文文本，这是语言";
        for bold in [false, true] {
            for (cluster, family, _) in drawn_with(&mut desktop, chinese, bold) {
                assert_eq!(family, han, "{cluster} (bold {bold})");
            }
            // velmd lists that one face, at the weight asked for.
            let faces = desktop.fallback_faces(chinese, bold);
            assert_eq!(faces.len(), 1, "{faces:?}");
            assert_eq!(faces[0].family, han);
            assert!(!faces[0].drawn);
            assert_eq!(faces[0].weight >= 600, bold, "{faces:?}");
            if cfg!(target_os = "macos") {
                assert_eq!(faces[0].weight, if bold { 700 } else { 400 });
                assert!(faces[0].bytes < 12_500_000, "one face, not the collection: {faces:?}");
            }
            eprintln!("Chinese (bold {bold}): {} {:.2} MB", faces[0].family, faces[0].bytes as f64 / 1e6);
        }
        if cfg!(target_os = "macos") {
            for (cluster, family, _) in drawn_with(&mut desktop, "のテキスト", false) {
                assert_eq!(family, "Hiragino Sans", "{cluster}");
            }
            for (cluster, family, _) in drawn_with(&mut desktop, "한국어", false) {
                assert_eq!(family, "Apple SD Gothic Neo", "{cluster}");
            }
        }

        // The tab: the bundle alone, then velmd's answer.
        let mut tab = bundle_only();
        let mut requests = FallbackRequests::default();
        for bold in [false, true] {
            let text = StyledText::from_spans([TextSpan::new(chinese, SpanStyle { bold, ..SpanStyle::default() })]);
            requests.note(&mut tab, &text);
        }
        let fetched = answer(&mut desktop, &mut tab, &mut requests);
        assert_eq!(fetched.len(), 2, "regular and bold: {fetched:?}");
        for bold in [false, true] {
            assert_eq!(drawn_with(&mut tab, chinese, bold), drawn_with(&mut desktop, chinese, bold), "bold {bold}");
            let text = StyledText::from_spans([TextSpan::new(chinese, SpanStyle { bold, ..SpanStyle::default() })]);
            assert!(tab.uncovered(&text).is_empty());
        }
        desktop.lang = locale;
    }

    /// A face the tab holds for one script can map another's characters: Korean's Apple SD
    /// Gothic Neo maps Chinese. The tab still asks, because the desktop draws Chinese in its
    /// Chinese face, and then draws it in that face too.
    #[test]
    fn a_face_fetched_for_another_script_does_not_stand_in_for_chinese() {
        let mut desktop = engine();
        let locale = std::mem::replace(&mut desktop.lang, CjkLang::Chinese);
        let Some(han) = han_family(&desktop) else {
            eprintln!("skipped: no face named for Han on this machine");
            return;
        };
        let mut tab = bundle_only();
        let mut requests = FallbackRequests::default();
        requests.note(&mut tab, &StyledText::plain("한국어"));
        let korean = answer(&mut desktop, &mut tab, &mut requests);
        assert!(!korean.is_empty());
        let chinese = StyledText::plain("中文");
        let korean_maps_it = !tab.layout(&chinese, &LayoutParams::default()).misses_glyphs();
        assert!(requests.note(&mut tab, &chinese), "asked for, whether or not the Korean face maps it");
        let fetched = answer(&mut desktop, &mut tab, &mut requests);
        assert_eq!(fetched.iter().map(|face| face.family.as_str()).collect::<Vec<_>>(), [han]);
        assert_eq!(drawn_with(&mut tab, "中文", false), drawn_with(&mut desktop, "中文", false));
        assert!(!requests.note(&mut tab, &chinese), "asked once");
        eprintln!("the Korean face maps Chinese too: {korean_maps_it}");
        desktop.lang = locale;
    }

    /// 直, 骨 and 次 are drawn differently in Japanese and Chinese, so the face is chosen by
    /// the line's language, never per character: a line with kana sets them in the Japanese
    /// face, a line with Hangul in the Korean one, a kanji-only line takes its block's
    /// language, then the locale, and only then Chinese. Regular and bold each come at the
    /// face's own weight. The tab, given the same locale, draws each the same once velmd
    /// answers, and a Japanese board costs it the Japanese face alone.
    #[test]
    fn han_is_drawn_in_the_face_of_its_lines_language() {
        let mut desktop = engine();
        let locale = std::mem::replace(&mut desktop.lang, CjkLang::Chinese);
        let faces: Vec<Option<&str>> = [CjkLang::Chinese, CjkLang::Japanese, CjkLang::Korean]
            .into_iter()
            .map(|lang| desktop.cjk_family(lang))
            .collect();
        let [Some(chinese), Some(japanese), Some(korean)] = faces[..] else {
            eprintln!("skipped: this machine lacks a Chinese, Japanese or Korean face: {faces:?}");
            desktop.lang = locale;
            return;
        };
        if cfg!(target_os = "macos") {
            assert_eq!([chinese, japanese, korean], ["Hiragino Sans GB", "Hiragino Sans", "Apple SD Gothic Neo"]);
        }
        if cfg!(target_os = "windows") {
            assert_eq!([chinese, japanese, korean], ["Microsoft YaHei", "Yu Gothic", "Malgun Gothic"]);
        }
        let forms = ['直', '骨', '次'];
        let cases = [
            ("直骨次の説明", japanese),
            ("会議室\n直骨次の説明", japanese),
            ("骨の髄。直次！", japanese),
            ("直骨次，说明", chinese),
            ("한국 直骨次", korean),
            ("Bone 骨 and 次", chinese),
        ];
        for bold in [false, true] {
            for (text, face) in cases {
                let drawn = drawn_with(&mut desktop, text, bold);
                for (cluster, family, weight) in &drawn {
                    let c = cluster.chars().next().unwrap();
                    if forms.contains(&c) || crate::cjk::is_cjk(c) && crate::cjk::CjkLang::cue(c).is_none() {
                        assert_eq!(family, face, "{cluster} in {text:?} (bold {bold})");
                        if cfg!(target_os = "macos") {
                            assert_eq!(*weight, if bold { 700 } else { 400 }, "{cluster} in {text:?}");
                        }
                        assert_eq!(*weight >= 600, bold, "{cluster} in {text:?}");
                    }
                }
                assert!(drawn.iter().any(|(cluster, ..)| cluster.contains('骨') || cluster.contains('直')), "{text:?}");
            }
        }
        // A kanji-only block follows the locale.
        for (lang, face) in [(CjkLang::Japanese, japanese), (CjkLang::Korean, korean), (CjkLang::Chinese, chinese)] {
            desktop.lang = lang;
            for (cluster, family, _) in drawn_with(&mut desktop, "直骨次", false) {
                assert_eq!(family, face, "{cluster} with a {lang:?} locale");
            }
        }

        // The tab, Chinese locale: a Japanese line is asked for with its kana and comes back
        // in the Japanese face alone; a Chinese line then brings the Chinese face.
        desktop.lang = CjkLang::Chinese;
        let mut tab = bundle_only();
        let mut requests = FallbackRequests::default();
        let japanese_line = StyledText::plain("直骨次の説明");
        requests.note(&mut tab, &japanese_line);
        let fetched = answer(&mut desktop, &mut tab, &mut requests);
        assert_eq!(fetched.iter().map(|face| face.family.as_str()).collect::<Vec<_>>(), [japanese]);
        if cfg!(target_os = "macos") {
            assert!(fetched[0].bytes < 8_000_000, "a Japanese board is about 7 MB: {fetched:?}");
            eprintln!("Japanese: {} {:.2} MB", fetched[0].family, fetched[0].bytes as f64 / 1e6);
        }
        assert_eq!(drawn_with(&mut tab, "直骨次の説明", false), drawn_with(&mut desktop, "直骨次の説明", false));
        // The Japanese face maps 直, 骨 and 次, and still does not stand in for a Chinese line.
        let chinese_line = StyledText::plain("直骨次，说明");
        assert!(!tab.layout(&StyledText::plain("直骨次"), &LayoutParams::default()).misses_glyphs());
        assert!(requests.note(&mut tab, &chinese_line));
        let fetched = answer(&mut desktop, &mut tab, &mut requests);
        assert_eq!(fetched.iter().map(|face| face.family.as_str()).collect::<Vec<_>>(), [chinese]);
        for text in ["直骨次の説明", "直骨次，说明", "会議室\n直骨次の説明", "直骨次"] {
            assert_eq!(drawn_with(&mut tab, text, false), drawn_with(&mut desktop, text, false), "{text:?}");
        }
        // Given a Japanese locale, the tab draws a kanji-only note as the desktop then does.
        tab.set_locale("ja-JP");
        desktop.lang = CjkLang::Japanese;
        assert!(tab.uncovered(&StyledText::plain("直骨次")).is_empty());
        assert_eq!(drawn_with(&mut tab, "直骨次", false), drawn_with(&mut desktop, "直骨次", false));
        desktop.lang = locale;
    }

    /// A request carries its language: a Japanese one holds a kana and a Korean one a Hangul
    /// syllable, one added when the characters have none, within the route's limit.
    #[test]
    fn a_request_says_its_language_with_a_cue() {
        let mut tab = bundle_only();
        let mut requests = FallbackRequests::default();
        // Three blocks: one block's kana would make all three of its lines Japanese.
        for block in ["直の", "한 直", "直 ש"] {
            requests.note(&mut tab, &StyledText::plain(block));
        }
        let wants = requests.take();
        assert_eq!(
            wants.iter().map(|want| want.chars.as_str()).collect::<Vec<_>>(),
            ["ש直", "の直", "直한"],
            "Chinese (no cue) and Hebrew, then Japanese, then Korean"
        );
        assert_eq!(
            wants.iter().map(|want| crate::cjk::cue_of(&want.chars)).collect::<Vec<_>>(),
            [None, Some(CjkLang::Japanese), Some(CjkLang::Korean)]
        );
        // One block, two lines: the line without kana is Japanese too.
        requests.note(&mut tab, &StyledText::plain("骨の\n次"));
        assert_eq!(requests.take(), [FontWant { chars: "次骨の".to_owned(), bold: false }], "the cue added: の was asked already");

        tab.set_locale("ja");
        let han: String = (0x4E00u32..0x4E00 + 300).filter_map(char::from_u32).collect();
        requests.note(&mut tab, &StyledText::plain(han));
        let wants = requests.take();
        assert_eq!(wants.len(), 2);
        for want in &wants {
            assert!(want.chars.chars().count() <= MAX_WANTED_CHARS);
            assert_eq!(crate::cjk::cue_of(&want.chars), Some(CjkLang::Japanese), "{want:?}");
            assert_eq!(want.chars.chars().filter(|&c| c == 'の').count(), 1);
        }
        assert_eq!(wants[0].chars.chars().count(), MAX_WANTED_CHARS);
        // A retry frees the characters, whatever their language, and not the cue's own.
        requests.retry(&wants[0]);
        assert!(requests.note(&mut tab, &StyledText::plain("丁")));
    }

    /// QA-4, end to end at the engine level: the tab's engine draws NO GLYPH boxes for every
    /// sample; it notes, asks velmd's engine, fetches the faces, loads them, and then every
    /// glyph has a face and draws ink. The emoji's pictures come from the drawer. Prints what
    /// the tab holds afterwards.
    #[test]
    fn every_script_qa_found_missing_draws_in_the_tab_once_velmd_answers() {
        let mut desktop = engine();
        let mut tab = bundle_only();
        // The tab is given the machine's locale, as the browser's glue does.
        tab.lang = desktop.lang;
        let recorder = Recorder::default();
        tab.set_glyph_drawer(Box::new(recorder.clone()));
        let mut requests = FallbackRequests::default();
        let mut held = Vec::new();
        for (script, sample) in SAMPLES {
            let text = StyledText::plain(sample);
            if desktop.layout(&text, &LayoutParams::default()).misses_glyphs() {
                eprintln!("skipped {script}: this machine cannot draw it either");
                continue;
            }
            if tab.uncovered(&text).is_empty() {
                // A face fetched for an earlier sample is the one the desktop draws this one
                // with too, so nothing more is fetched.
                assert!(!held.is_empty(), "{script}: the bundle alone cannot draw it");
                assert!(!requests.note(&mut tab, &text), "{script}");
                eprintln!("{script}: drawn by a face already fetched");
                continue;
            }
            requests.note(&mut tab, &text);
            held.extend(answer(&mut desktop, &mut tab, &mut requests));
            let layout = tab.layout(&text, &LayoutParams::default());
            assert!(!layout.misses_glyphs(), "{script} still draws NO GLYPH boxes");
            assert!(tab.uncovered(&text).is_empty(), "{script}");
            // Every glyph rasterises, and every one that advances the pen over a word draws ink.
            let glyphs: Vec<_> = layout
                .glyphs()
                .map(|glyph| {
                    let word = sample
                        .get(glyph.cluster.clone())
                        .is_some_and(|cluster| cluster.chars().any(|c| !c.is_whitespace()));
                    (glyph.physical((0.0, 0.0), 2.0).key, word && glyph.advance > 0.0)
                })
                .collect();
            for (key, inks) in glyphs {
                let image = tab.rasterise(key);
                assert!(image.is_some(), "{script}: a glyph that cannot be drawn");
                if inks {
                    assert!(!image.unwrap().is_blank(), "{script}: a blank glyph");
                }
            }
            assert!(
                !requests.note(&mut tab, &text),
                "{script}: nothing is asked for twice once its face is in"
            );
        }
        // And the tab draws every sample in the faces the desktop does, glyph by glyph.
        for (script, sample) in SAMPLES {
            assert_eq!(drawn_with(&mut tab, sample, false), drawn_with(&mut desktop, sample, false), "{script}");
        }
        if held.iter().any(|face| face.drawn) {
            let asked = recorder.asked();
            assert!(asked.contains(&"😬".to_owned()) && asked.contains(&"👍".to_owned()), "{asked:?}");
        }
        let total: usize = held.iter().map(|face| face.bytes).sum();
        eprintln!(
            "the tab now holds {:.2} MB of fallback faces: {}",
            total as f64 / 1e6,
            held.iter()
                .map(|f| format!("{} {:.2} MB", f.family, f.bytes as f64 / 1e6))
                .collect::<Vec<_>>()
                .join(", ")
        );
        for face in held.iter().filter(|face| face.drawn) {
            assert!(face.bytes < 2_000_000, "an emoji face travels as metrics: {face:?}");
        }
    }
}

