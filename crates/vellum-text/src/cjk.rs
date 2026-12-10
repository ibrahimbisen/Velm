//! Which face draws a run of CJK text: the language the run is written in.
//!
//! Han characters are shared by Chinese, Japanese and Korean, but many are drawn differently
//! in each: 直, 骨 and 次 are three of them. A Simplified Chinese face draws a Japanese
//! sentence's kanji in Chinese forms, which a Japanese reader sees as wrong. cosmic-text cannot
//! tell: it picks a face per word, and every CJK character is a word of its own, so its only
//! input for Han is the character's script.
//!
//! So Velm decides per paragraph, before shaping, and names the face for the paragraph's CJK
//! characters itself (see `TextEngine::shape`):
//!
//! 1. A paragraph with kana is Japanese, and one with Hangul (and no kana) is Korean.
//! 2. A paragraph with neither takes the block's language: the first of those cues anywhere
//!    in the block. So a kanji-only heading over a Japanese sentence stays Japanese, and a
//!    mixed line is drawn in one face.
//! 3. A block with no cue takes the engine's language: the machine's locale on the desktop,
//!    the one the tab is given (`TextEngine::set_locale`).
//! 4. Anything else is Chinese.
//!
//! Each language's face is the first of its families (`crate::families`) the engine has:
//! Hiragino Sans, Apple SD Gothic Neo and Hiragino Sans GB on a Mac; Yu Gothic, Malgun Gothic
//! and Microsoft YaHei on Windows. It is asked for at the span's own weight, so bold is the
//! face's bold. A character that face lacks still falls back by its script, as before.

use std::ops::Range;

use unicode_script::{Script, UnicodeScript};

/// The language a run of CJK text is read in, which decides how its Han is drawn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum CjkLang {
    Chinese,
    Japanese,
    Korean,
}

impl CjkLang {
    /// The language of a locale or `lang` tag: `ja-JP` is Japanese, `ko` Korean, and anything
    /// else (`zh-Hans-CN`, `en-US`, nothing) Chinese.
    #[must_use]
    pub fn from_locale(locale: &str) -> Self {
        let primary = locale.trim().split(['-', '_', '.', '@']).next().unwrap_or_default();
        if primary.eq_ignore_ascii_case("ja") {
            Self::Japanese
        } else if primary.eq_ignore_ascii_case("ko") {
            Self::Korean
        } else {
            Self::Chinese
        }
    }

    /// The language a character marks its paragraph as: kana Japanese, Hangul Korean.
    #[must_use]
    pub fn cue(c: char) -> Option<Self> {
        match c.script() {
            Script::Hiragana | Script::Katakana => Some(Self::Japanese),
            Script::Hangul => Some(Self::Korean),
            _ => None,
        }
    }

    /// The cue that marks a request to velmd as this language (see `FallbackRequests::take`).
    pub(crate) const fn marker(self) -> Option<char> {
        match self {
            Self::Japanese => Some('の'),
            Self::Korean => Some('한'),
            Self::Chinese => None,
        }
    }
}

/// The language `text` marks itself as: Japanese if it has kana, else Korean if it has
/// Hangul, else none.
#[must_use]
pub fn cue_of(text: &str) -> Option<CjkLang> {
    let mut korean = false;
    for c in text.chars() {
        match CjkLang::cue(c) {
            Some(CjkLang::Japanese) => return Some(CjkLang::Japanese),
            Some(CjkLang::Korean) => korean = true,
            _ => {}
        }
    }
    korean.then_some(CjkLang::Korean)
}

/// Whether `c` is drawn in its paragraph's CJK face: Han, kana, Hangul and Bopomofo, and the
/// CJK punctuation, symbols and full-width forms written with them. Those last would
/// otherwise fall to the common fallback list (Arial Unicode MS) once they no longer share a
/// run with the Han beside them.
///
/// The few CJK symbols that are also emoji (〰 〽 ㊗ ㊙) and the enclosed ideographs 🈁–🉥 are not:
/// they stay on the emoji path.
#[must_use]
pub fn is_cjk(c: char) -> bool {
    if matches!(c.script(), Script::Han | Script::Hiragana | Script::Katakana | Script::Hangul | Script::Bopomofo) {
        return true;
    }
    matches!(
        c as u32,
        0x2E80..=0x2FFF
            | 0x3000..=0x302F
            | 0x3031..=0x303C
            | 0x303E..=0x30FF
            | 0x3190..=0x31FF
            | 0x3200..=0x3296
            | 0x3298
            | 0x329A..=0x33FF
            | 0xFE10..=0xFE1F
            | 0xFE30..=0xFE4F
            | 0xFF00..=0xFFEF
    )
}

/// Each paragraph of `text` (split at `\n`, as the layout's paragraphs are) with the
/// language its CJK is drawn in: see the module documentation.
#[must_use]
pub fn paragraph_langs(text: &str, default: CjkLang) -> Vec<(Range<usize>, CjkLang)> {
    let block = cue_of(text).unwrap_or(default);
    let mut paragraphs = Vec::new();
    let mut start = 0;
    for paragraph in text.split('\n') {
        let end = start + paragraph.len();
        paragraphs.push((start..end, cue_of(paragraph).unwrap_or(block)));
        start = end + 1;
    }
    paragraphs
}

/// The language at byte `at` of a text whose paragraphs are `langs`, walking forward: `next`
/// is where the last call stopped, so a pass over the text in order is linear.
pub(crate) fn lang_at(langs: &[(Range<usize>, CjkLang)], next: &mut usize, at: usize) -> CjkLang {
    while *next + 1 < langs.len() && at > langs[*next].0.end {
        *next += 1;
    }
    langs.get(*next).map_or(CjkLang::Chinese, |(_, lang)| *lang)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_locale_names_its_language_by_its_primary_subtag() {
        for (locale, lang) in [
            ("ja-JP", CjkLang::Japanese),
            ("ja", CjkLang::Japanese),
            ("JA_jp.UTF-8", CjkLang::Japanese),
            ("ko-KR", CjkLang::Korean),
            ("zh-Hans-CN", CjkLang::Chinese),
            ("zh-TW", CjkLang::Chinese),
            ("en-US", CjkLang::Chinese),
            ("jav", CjkLang::Chinese),
            ("", CjkLang::Chinese),
        ] {
            assert_eq!(CjkLang::from_locale(locale), lang, "{locale:?}");
        }
    }

    #[test]
    fn kana_marks_japanese_hangul_korean_and_han_nothing() {
        assert_eq!(cue_of("直骨次"), None);
        assert_eq!(cue_of("骨の髄"), Some(CjkLang::Japanese));
        assert_eq!(cue_of("ｱｲｳ"), Some(CjkLang::Japanese), "half-width katakana");
        assert_eq!(cue_of("한국 直"), Some(CjkLang::Korean));
        assert_eq!(cue_of("한국 の"), Some(CjkLang::Japanese), "kana wins");
        assert_eq!(cue_of("ー"), None, "the prolonged sound mark is common to both kana");
        for lang in [CjkLang::Japanese, CjkLang::Korean] {
            let marker = lang.marker().unwrap();
            assert_eq!(cue_of(&marker.to_string()), Some(lang));
            assert!(is_cjk(marker));
        }
        assert_eq!(CjkLang::Chinese.marker(), None);
    }

    #[test]
    fn cjk_punctuation_and_full_width_forms_go_with_the_han_but_emoji_and_latin_do_not() {
        for c in ['直', 'の', 'ア', '한', 'ㄅ', '。', '、', '「', 'ー', '・', '！', 'Ａ', '㈱', '\u{3000}'] {
            assert!(is_cjk(c), "{c} U+{:04X}", c as u32);
        }
        for c in ['a', 'é', 'ש', '😀', '〰', '〽', '㊗', '㊙', '🈁', '→', '①'] {
            assert!(!is_cjk(c), "{c} U+{:04X}", c as u32);
        }
    }

    /// Per paragraph: its own cue, else the block's, else the default.
    #[test]
    fn a_paragraph_without_a_cue_takes_the_blocks_then_the_default() {
        let text = "会議室\n直骨次の説明\n直骨次";
        let langs = paragraph_langs(text, CjkLang::Chinese);
        assert_eq!(langs.iter().map(|(_, lang)| *lang).collect::<Vec<_>>(), [CjkLang::Japanese; 3]);
        assert_eq!(&text[langs[1].0.clone()], "直骨次の説明");

        let mixed = paragraph_langs("한국어 直\n骨の\n次", CjkLang::Chinese);
        assert_eq!(
            mixed.iter().map(|(_, lang)| *lang).collect::<Vec<_>>(),
            [CjkLang::Korean, CjkLang::Japanese, CjkLang::Japanese]
        );
        assert_eq!(paragraph_langs("直骨次\n", CjkLang::Korean).len(), 2);
        assert!(paragraph_langs("直骨次", CjkLang::Japanese).iter().all(|(_, l)| *l == CjkLang::Japanese));
        assert!(paragraph_langs("直骨次", CjkLang::Chinese).iter().all(|(_, l)| *l == CjkLang::Chinese));

        let mut next = 0;
        let at: Vec<CjkLang> = [0, 4, 5, 6].iter().map(|&b| lang_at(&mixed, &mut next, b)).collect();
        assert_eq!(at, [CjkLang::Korean, CjkLang::Korean, CjkLang::Korean, CjkLang::Korean]);
        let second = mixed[1].0.start;
        assert_eq!(lang_at(&mixed, &mut next, second), CjkLang::Japanese);
    }
}
