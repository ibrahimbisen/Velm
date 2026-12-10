//! Which installed family draws each script, the same on the desktop and in a tab.
//!
//! A character the run's own family lacks is drawn by cosmic-text's fallback: first the
//! families named for the character's script, then a common list, then any face at all. Those
//! names come from a [`Fallback`]. Velm's differs from cosmic-text's own in three ways, all so
//! that a board looks the same wherever it is drawn:
//!
//! 1. **Chinese is drawn with Hiragino Sans GB on macOS and Microsoft YaHei on Windows.**
//!    cosmic-text names PingFang SC, which is not where `fontdb` looks (it ships inside a
//!    private framework), so Han fell through to the common list and was drawn with the 23.3 MB
//!    Arial Unicode MS, and bold Han with the Korean Apple SD Gothic Neo. Measured on this Mac,
//!    one face each: PingFang SC is 59.43 MB (its `.ttc` shares one glyph set across 32 faces),
//!    Hiragino Sans GB W3 11.62 MB and W6 12.15 MB, and Hiragino Sans GB maps all 6,763 hanzi
//!    of GB 2312. The smaller one that covers common Chinese is Hiragino Sans GB. On Windows,
//!    Microsoft YaHei (the document face of `msyh.ttc`), with its UI face after it.
//! 2. **The lists do not depend on the locale.** cosmic-text picks its Han family by the
//!    machine's locale, out of sight of a tab. Here the locale only says what language a CJK
//!    block that has no kana or Hangul is in (see `crate::cjk`), and a tab is told the same
//!    one, so both draw it alike.
//! 3. **A tab uses the macOS and the Windows lists together** ([`Families::Tab`]). Its faces
//!    are only the ones velmd sent, from the one machine it runs on, so the other platform's
//!    names match nothing, and the tab then picks among its faces in the order the desktop
//!    does. Without that order a tab holding Geeza Pro and Arial Unicode MS would draw Arabic
//!    in whichever it loaded first.
//!
//! These lists decide a character's face only where nothing else has. CJK is first set in the
//! face of its line's language ([`Families::for_lang`], see `crate::cjk`); the Han list is
//! what a Chinese line falls back to, and what any line uses for a Han character its own face
//! lacks.
//!
//! Hiragino Sans GB comes in W3 and W6 only (OS/2 weights 300 and 600), and cosmic-text's
//! script fallback takes a face only at exactly the weight asked for, so neither would ever be
//! chosen for regular (400) or bold (700) text. The files mark W3 as the regular face and W6 as
//! the bold one (OS/2 `fsSelection`), and a browser's font matching pairs them the same way, so
//! [`settle_weights`] registers them at 400 and 700 in both engines.

use std::collections::HashMap;
use std::sync::OnceLock;

use cosmic_text::fontdb::{Database, FaceInfo, Weight};
use cosmic_text::{Fallback, PlatformFallback};
use unicode_script::{Script, UnicodeScript};

use crate::cjk::CjkLang;

/// The Han families on macOS, smallest first. PingFang SC is cosmic-text's own choice, kept
/// for a macOS where it is visible and Hiragino Sans GB is not.
pub(crate) const MAC_HAN: &[&str] = &["Hiragino Sans GB", "PingFang SC"];

/// The Han families on Windows: the document face of `msyh.ttc`, then its UI face (cosmic-text's
/// own choice).
pub(crate) const WINDOWS_HAN: &[&str] = &["Microsoft YaHei", "Microsoft YaHei UI"];

/// Whose lists an engine draws with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Families {
    /// The desktop's: cosmic-text's lists for the platform it runs on, with Han from
    /// [`MAC_HAN`] or [`WINDOWS_HAN`].
    Desktop,
    /// A tab's: the macOS lists, then the Windows ones, for every script.
    Tab,
}

impl Families {
    /// The families named for `script`, in the order they are tried.
    pub(crate) fn for_script(self, script: Script) -> &'static [&'static str] {
        match self {
            Self::Desktop => desktop_script(script),
            Self::Tab => tab_script(script),
        }
    }

    /// Whether `face` is one of the families named for `script`: the face the desktop draws
    /// that script with, where it has it.
    pub(crate) fn names(self, script: Script, face: &FaceInfo) -> bool {
        has_family(face, self.for_script(script))
    }

    /// The families a run in `lang` draws its CJK with (see `crate::cjk`): Japanese's are
    /// kana's, Korean's are Hangul's, Chinese's are Han's.
    pub(crate) fn for_lang(self, lang: CjkLang) -> &'static [&'static str] {
        self.for_script(match lang {
            CjkLang::Chinese => Script::Han,
            CjkLang::Japanese => Script::Hiragana,
            CjkLang::Korean => Script::Hangul,
        })
    }

    /// Whether `face` draws `c` the way the desktop does, in a run whose CJK is in `lang`
    /// (`None` for a character that is not CJK): one of `lang`'s families for Han and CJK
    /// punctuation, which every language shares, and for kana or Hangul also one of their
    /// script's (Hangul in a Japanese line is the Korean face's); otherwise one of the
    /// families named for its script.
    pub(crate) fn draws(self, c: char, lang: Option<CjkLang>, face: &FaceInfo) -> bool {
        let script = c.script();
        let own = || self.names(script, face);
        match lang {
            Some(lang) => {
                has_family(face, self.for_lang(lang))
                    || (!matches!(script, Script::Han | Script::Common | Script::Inherited) && own())
            }
            None => own(),
        }
    }
}

fn has_family(face: &FaceInfo, named: &[&str]) -> bool {
    face.families.iter().any(|(family, _)| named.contains(&family.as_str()))
}

/// cosmic-text's lists for the platform this was built for. A `static` so the lists it lends
/// out live as long as the program.
static PLATFORM: PlatformFallback = PlatformFallback;

impl Fallback for Families {
    fn common_fallback(&self) -> &[&'static str] {
        match self {
            Self::Desktop => PLATFORM.common_fallback(),
            Self::Tab => TAB_COMMON,
        }
    }

    fn forbidden_fallback(&self) -> &[&'static str] {
        match self {
            Self::Desktop => PLATFORM.forbidden_fallback(),
            Self::Tab => MAC_FORBIDDEN,
        }
    }

    fn script_fallback(&self, script: Script, _locale: &str) -> &[&'static str] {
        self.for_script(script)
    }
}

fn desktop_script(script: Script) -> &'static [&'static str] {
    match script {
        Script::Han if cfg!(target_os = "macos") => MAC_HAN,
        Script::Han if cfg!(target_os = "windows") => WINDOWS_HAN,
        // The locale is cosmic-text's only input besides the script, and only Han reads it.
        _ => PLATFORM.script_fallback(script, ""),
    }
}

fn tab_script(script: Script) -> &'static [&'static str] {
    static TAB: OnceLock<HashMap<Script, Vec<&'static str>>> = OnceLock::new();
    TAB.get_or_init(|| {
        let mut tab: HashMap<Script, Vec<&'static str>> = HashMap::new();
        for &(script, families) in MAC_SCRIPTS.iter().chain(WINDOWS_SCRIPTS) {
            tab.entry(script).or_default().extend_from_slice(families);
        }
        tab
    })
    .get(&script)
    .map_or(&[], Vec::as_slice)
}

/// cosmic-text 0.14's macOS common list (`font/fallback/macos.rs`).
#[cfg(test)]
const MAC_COMMON: &[&str] = &[".SF NS", "Menlo", "Apple Color Emoji", "Geneva", "Arial Unicode MS"];
/// cosmic-text 0.14's Windows common list (`font/fallback/windows.rs`).
#[cfg(test)]
const WINDOWS_COMMON: &[&str] = &["Segoe UI", "Segoe UI Emoji", "Segoe UI Symbol", "Segoe UI Historic"];
/// [`MAC_COMMON`], then [`WINDOWS_COMMON`].
const TAB_COMMON: &[&str] = &[
    ".SF NS",
    "Menlo",
    "Apple Color Emoji",
    "Geneva",
    "Arial Unicode MS",
    "Segoe UI",
    "Segoe UI Emoji",
    "Segoe UI Symbol",
    "Segoe UI Historic",
];
/// cosmic-text 0.14's macOS forbidden list; Windows has none.
const MAC_FORBIDDEN: &[&str] = &[".LastResort"];

/// cosmic-text 0.14's macOS script lists, its default locale's, with Han from [`MAC_HAN`].
/// The test `the_copied_lists_are_cosmic_texts_own` holds them to the original on a Mac.
const MAC_SCRIPTS: &[(Script, &[&str])] = &[
    (Script::Adlam, &["Noto Sans Adlam"]),
    (Script::Arabic, &["Geeza Pro"]),
    (Script::Armenian, &["Noto Sans Armenian"]),
    (Script::Bengali, &["Bangla Sangam MN"]),
    (Script::Buhid, &["Noto Sans Buhid"]),
    (Script::Canadian_Aboriginal, &["Euphemia UCAS"]),
    (Script::Chakma, &["Noto Sans Chakma"]),
    (Script::Devanagari, &["Devanagari Sangam MN"]),
    (Script::Ethiopic, &["Kefa"]),
    (Script::Gothic, &["Noto Sans Gothic"]),
    (Script::Grantha, &["Grantha Sangam MN"]),
    (Script::Gujarati, &["Gujarati Sangam MN"]),
    (Script::Gurmukhi, &["Gurmukhi Sangam MN"]),
    (Script::Han, MAC_HAN),
    (Script::Hangul, &["Apple SD Gothic Neo"]),
    (Script::Hanunoo, &["Noto Sans Hanunoo"]),
    (Script::Hebrew, &["Arial"]),
    (Script::Hiragana, &["Hiragino Sans"]),
    (Script::Javanese, &["Noto Sans Javanese"]),
    (Script::Kannada, &["Noto Sans Kannada"]),
    (Script::Katakana, &["Hiragino Sans"]),
    (Script::Khmer, &["Khmer Sangam MN"]),
    (Script::Lao, &["Lao Sangam MN"]),
    (Script::Malayalam, &["Malayalam Sangam MN"]),
    (Script::Mongolian, &["Noto Sans Mongolian"]),
    (Script::Myanmar, &["Noto Sans Myanmar"]),
    (Script::Oriya, &["Noto Sans Oriya"]),
    (Script::Sinhala, &["Sinhala Sangam MN"]),
    (Script::Syriac, &["Noto Sans Syriac"]),
    (Script::Tagalog, &["Noto Sans Tagalog"]),
    (Script::Tagbanwa, &["Noto Sans Tagbanwa"]),
    (Script::Tai_Le, &["Noto Sans Tai Le"]),
    (Script::Tai_Tham, &["Noto Sans Tai Tham"]),
    (Script::Tai_Viet, &["Noto Sans Tai Viet"]),
    (Script::Tamil, &["InaiMathi"]),
    (Script::Telugu, &["Telugu Sangam MN"]),
    (Script::Thaana, &["Noto Sans Thaana"]),
    (Script::Thai, &["Ayuthaya"]),
    (Script::Tibetan, &["Kailasa"]),
    (Script::Tifinagh, &["Noto Sans Tifinagh"]),
    (Script::Vai, &["Noto Sans Vai"]),
    (Script::Yi, &["Noto Sans Yi", "PingFang SC"]),
];

/// cosmic-text 0.14's Windows script lists, its default locale's, with Han from
/// [`WINDOWS_HAN`]. Held to the original by the same test on Windows.
const WINDOWS_SCRIPTS: &[(Script, &[&str])] = &[
    (Script::Adlam, &["Ebrima"]),
    (Script::Bengali, &["Nirmala UI"]),
    (Script::Canadian_Aboriginal, &["Gadugi"]),
    (Script::Chakma, &["Nirmala UI"]),
    (Script::Cherokee, &["Gadugi"]),
    (Script::Devanagari, &["Nirmala UI"]),
    (Script::Ethiopic, &["Ebrima"]),
    (Script::Gujarati, &["Nirmala UI"]),
    (Script::Gurmukhi, &["Nirmala UI"]),
    (Script::Han, WINDOWS_HAN),
    (Script::Hangul, &["Malgun Gothic"]),
    (Script::Hiragana, &["Yu Gothic"]),
    (Script::Javanese, &["Javanese Text"]),
    (Script::Kannada, &["Nirmala UI"]),
    (Script::Katakana, &["Yu Gothic"]),
    (Script::Khmer, &["Leelawadee UI"]),
    (Script::Lao, &["Leelawadee UI"]),
    (Script::Malayalam, &["Nirmala UI"]),
    (Script::Mongolian, &["Mongolian Baiti"]),
    (Script::Myanmar, &["Myanmar Text"]),
    (Script::Oriya, &["Nirmala UI"]),
    (Script::Sinhala, &["Nirmala UI"]),
    (Script::Tamil, &["Nirmala UI"]),
    (Script::Telugu, &["Nirmala UI"]),
    (Script::Thaana, &["MV Boli"]),
    (Script::Thai, &["Leelawadee UI"]),
    (Script::Tibetan, &["Microsoft Himalaya"]),
    (Script::Tifinagh, &["Ebrima"]),
    (Script::Vai, &["Ebrima"]),
    (Script::Yi, &["Microsoft Yi Baiti"]),
];

/// Faces registered at another weight than their file states: (family, the file's weight,
/// Velm's). See the module documentation.
const SETTLED_WEIGHTS: &[(&str, u16, u16)] =
    &[("Hiragino Sans GB", 300, 400), ("Hiragino Sans GB", 600, 700)];

fn settled_weight(face: &FaceInfo) -> Option<u16> {
    SETTLED_WEIGHTS
        .iter()
        .find(|&&(family, from, _)| {
            face.weight.0 == from && face.families.iter().any(|(name, _)| name == family)
        })
        .map(|&(_, _, to)| to)
}

/// Registers the faces of [`SETTLED_WEIGHTS`] at Velm's weight. Call after loading faces, before
/// shaping with them: a face is re-registered under a new id. Settled faces stay settled.
pub(crate) fn settle_weights(db: &mut Database) {
    let unsettled: Vec<FaceInfo> = db.faces().filter(|face| settled_weight(face).is_some()).cloned().collect();
    for mut face in unsettled {
        let Some(weight) = settled_weight(&face) else { continue };
        db.remove_face(face.id);
        face.weight = Weight(weight);
        db.push_face_info(face);
    }
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeSet, HashSet};

    use unicode_script::UnicodeScript;

    use super::*;

    /// Every script some character has.
    fn every_script() -> Vec<Script> {
        let seen: HashSet<Script> =
            (0..=0x10FFFFu32).filter_map(char::from_u32).map(|c| c.script()).collect();
        seen.into_iter().collect()
    }

    fn copied(table: &[(Script, &'static [&'static str])], script: Script) -> &'static [&'static str] {
        table.iter().find(|(named, _)| *named == script).map_or(&[], |&(_, families)| families)
    }

    /// The tab's lists are copies of cosmic-text's, which a tab cannot reach (a browser build
    /// compiles neither platform's): on the platform a copy came from, it must match the
    /// original exactly, Han apart, so an upgrade that changes cosmic-text's lists fails here.
    #[test]
    fn the_copied_lists_are_cosmic_texts_own() {
        type Lists = (&'static [(Script, &'static [&'static str])], &'static [&'static str]);
        let own: Option<(Lists, &[&str], &[&str])> = if cfg!(target_os = "macos") {
            Some(((MAC_SCRIPTS, MAC_HAN), MAC_COMMON, MAC_FORBIDDEN))
        } else if cfg!(target_os = "windows") {
            Some(((WINDOWS_SCRIPTS, WINDOWS_HAN), WINDOWS_COMMON, &[]))
        } else {
            None
        };
        let Some(((scripts, han), common, forbidden)) = own else {
            eprintln!("skipped: cosmic-text's lists here are neither macOS's nor Windows's");
            return;
        };
        assert_eq!(PLATFORM.common_fallback(), common);
        assert_eq!(PLATFORM.forbidden_fallback(), forbidden);
        let all = every_script();
        assert!(all.len() > 150, "{}", all.len());
        for script in all {
            let theirs = PLATFORM.script_fallback(script, "");
            if script == Script::Han {
                assert_eq!(theirs, &han[1..], "cosmic-text's own pick follows the smaller face");
                continue;
            }
            assert_eq!(copied(scripts, script), theirs, "{script:?}");
            assert_eq!(Families::Desktop.for_script(script), theirs, "{script:?}");
        }
        assert_eq!(Families::Desktop.for_script(Script::Han), han);
    }

    /// A tab tries the macOS families, then the Windows ones, so whichever machine velmd runs
    /// on, the tab's order among the faces it sent is that machine's.
    #[test]
    fn a_tab_names_both_platforms_families_in_order() {
        assert_eq!(
            Families::Tab.for_script(Script::Han),
            &["Hiragino Sans GB", "PingFang SC", "Microsoft YaHei", "Microsoft YaHei UI"]
        );
        assert_eq!(Families::Tab.for_script(Script::Hiragana), &["Hiragino Sans", "Yu Gothic"]);
        assert_eq!(Families::Tab.for_script(Script::Hebrew), &["Arial"]);
        assert_eq!(Families::Tab.for_script(Script::Cherokee), &["Gadugi"]);
        assert!(Families::Tab.for_script(Script::Latin).is_empty());
        let common: Vec<&str> = MAC_COMMON.iter().chain(WINDOWS_COMMON).copied().collect();
        assert_eq!(Families::Tab.common_fallback(), common.as_slice());
        assert_eq!(Families::Tab.forbidden_fallback(), MAC_FORBIDDEN);
        for script in every_script() {
            let both: Vec<&str> =
                copied(MAC_SCRIPTS, script).iter().chain(copied(WINDOWS_SCRIPTS, script)).copied().collect();
            assert_eq!(Families::Tab.for_script(script), both.as_slice(), "{script:?}");
            let distinct: BTreeSet<&str> = both.iter().copied().collect();
            assert_eq!(distinct.len(), both.len(), "{script:?}: a family named twice");
        }
    }

    /// W3 and W6 are registered as 400 and 700, once, and nothing else moves.
    #[test]
    fn hiragino_sans_gb_is_registered_as_regular_and_bold() {
        let Ok(data) = std::fs::read("/System/Library/Fonts/Hiragino Sans GB.ttc") else {
            eprintln!("skipped: no Hiragino Sans GB on this machine");
            return;
        };
        let mut db = Database::new();
        db.load_font_data(data);
        db.load_font_data(crate::layout::BUNDLED_FONTS[0].to_vec());
        let weights = |db: &Database| {
            let mut weights: Vec<(String, u16)> =
                db.faces().map(|face| (face.families[0].0.clone(), face.weight.0)).collect();
            weights.sort();
            weights
        };
        let before = weights(&db);
        assert!(before.contains(&("Hiragino Sans GB".to_owned(), 300)), "{before:?}");
        settle_weights(&mut db);
        let after = weights(&db);
        settle_weights(&mut db);
        assert_eq!(weights(&db), after, "settled once");
        assert_eq!(
            after,
            vec![
                (".Hiragino Sans GB Interface".to_owned(), 300),
                (".Hiragino Sans GB Interface".to_owned(), 600),
                ("Hiragino Sans GB".to_owned(), 400),
                ("Hiragino Sans GB".to_owned(), 700),
                ("Inter".to_owned(), 400),
            ]
        );
    }
}
