//! A reader for the PDFs `vellum-export` writes: enough of one to read their words back as a
//! PDF reader does. It parses the objects, follows the page tree, interprets each page's content
//! stream (graphics state, text state, `Tj`/`TJ`), takes each font's widths and `/ToUnicode`, and
//! puts the glyphs it finds into lines in reading order, right-to-left runs reversed as poppler's
//! `TextPage::reorderText` does.
//!
//! It reads what this writer writes — uncompressed content streams and CMaps, a classic
//! cross-reference table — and says so rather than guessing when it meets anything else.
//! Shared by path with `vellum-project`'s and `vellum-web`'s tests.

#![allow(dead_code)]

use std::collections::BTreeMap;

// ---------------------------------------------------------------------------------------
// Tokens and values
// ---------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum Token {
    Number(f64),
    Name(String),
    Str(Vec<u8>),
    Open,
    Close,
    DictOpen,
    DictClose,
    Word(String),
}

fn is_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\n' | b'\r' | b'\t' | b'\x0c' | b'\0')
}

fn is_delimiter(byte: u8) -> bool {
    matches!(
        byte,
        b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%'
    )
}

/// The tokens of a content stream, a dictionary or a CMap.
pub fn tokens(data: &[u8]) -> Vec<Token> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < data.len() {
        let byte = data[i];
        if is_space(byte) {
            i += 1;
            continue;
        }
        match byte {
            b'%' => {
                while i < data.len() && data[i] != b'\n' && data[i] != b'\r' {
                    i += 1;
                }
            }
            b'/' => {
                i += 1;
                let start = i;
                while i < data.len() && !is_space(data[i]) && !is_delimiter(data[i]) {
                    i += 1;
                }
                out.push(Token::Name(name(&data[start..i])));
            }
            b'(' => {
                let (string, next) = literal(data, i + 1);
                out.push(Token::Str(string));
                i = next;
            }
            b'<' if data.get(i + 1) == Some(&b'<') => {
                out.push(Token::DictOpen);
                i += 2;
            }
            b'<' => {
                let end = data[i..]
                    .iter()
                    .position(|b| *b == b'>')
                    .map_or(data.len(), |at| i + at);
                out.push(Token::Str(hex(&data[i + 1..end])));
                i = end + 1;
            }
            b'>' if data.get(i + 1) == Some(&b'>') => {
                out.push(Token::DictClose);
                i += 2;
            }
            b'[' => {
                out.push(Token::Open);
                i += 1;
            }
            b']' => {
                out.push(Token::Close);
                i += 1;
            }
            b'{' | b'}' | b'>' | b')' => panic!("a stray `{}` at byte {i}", byte as char),
            _ => {
                let start = i;
                while i < data.len() && !is_space(data[i]) && !is_delimiter(data[i]) {
                    i += 1;
                }
                let word = String::from_utf8_lossy(&data[start..i]).into_owned();
                let numeric =
                    word.starts_with(|c: char| c.is_ascii_digit() || matches!(c, '+' | '-' | '.'));
                match word.parse::<f64>() {
                    Ok(number) if numeric => out.push(Token::Number(number)),
                    _ => out.push(Token::Word(word)),
                }
            }
        }
    }
    out
}

/// A name's characters, its `#xx` escapes undone.
fn name(bytes: &[u8]) -> String {
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'#'
            && i + 3 <= bytes.len()
            && let Some(value) = std::str::from_utf8(&bytes[i + 1..i + 3])
                .ok()
                .and_then(|hex| u8::from_str_radix(hex, 16).ok())
        {
            out.push(value);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A hex string's bytes; an odd last digit is followed by 0, as the specification says.
fn hex(digits: &[u8]) -> Vec<u8> {
    let digits: Vec<u8> = digits.iter().copied().filter(|b| !is_space(*b)).collect();
    digits
        .chunks(2)
        .map(|pair| {
            let text = if pair.len() == 2 {
                String::from_utf8_lossy(pair).into_owned()
            } else {
                format!("{}0", pair[0] as char)
            };
            u8::from_str_radix(&text, 16).expect("a hex digit")
        })
        .collect()
}

/// A literal string from just after its `(`: its bytes and where it ends.
fn literal(data: &[u8], mut i: usize) -> (Vec<u8>, usize) {
    let mut out = Vec::new();
    let mut depth = 1;
    while i < data.len() {
        let byte = data[i];
        match byte {
            b'\\' => {
                i += 1;
                let Some(&escaped) = data.get(i) else { break };
                match escaped {
                    b'n' => out.push(b'\n'),
                    b'r' => out.push(b'\r'),
                    b't' => out.push(b'\t'),
                    b'b' => out.push(8),
                    b'f' => out.push(12),
                    b'0'..=b'7' => {
                        let mut value = 0_u32;
                        let mut digits = 0;
                        while digits < 3 && i < data.len() && (b'0'..=b'7').contains(&data[i]) {
                            value = value * 8 + u32::from(data[i] - b'0');
                            i += 1;
                            digits += 1;
                        }
                        out.push(value as u8);
                        continue;
                    }
                    b'\r' => {
                        if data.get(i + 1) == Some(&b'\n') {
                            i += 1;
                        }
                    }
                    b'\n' => {}
                    other => out.push(other),
                }
                i += 1;
            }
            b'(' => {
                depth += 1;
                out.push(byte);
                i += 1;
            }
            b')' => {
                depth -= 1;
                i += 1;
                if depth == 0 {
                    break;
                }
                out.push(byte);
            }
            _ => {
                out.push(byte);
                i += 1;
            }
        }
    }
    (out, i)
}

#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Number(f64),
    Name(String),
    Str(Vec<u8>),
    Array(Vec<Value>),
    Dict(BTreeMap<String, Value>),
    Ref(u32),
    Word(String),
}

impl Value {
    pub fn number(&self) -> f64 {
        match self {
            Self::Number(number) => *number,
            other => panic!("not a number: {other:?}"),
        }
    }

    pub fn name(&self) -> &str {
        match self {
            Self::Name(name) => name,
            other => panic!("not a name: {other:?}"),
        }
    }

    pub fn array(&self) -> &[Value] {
        match self {
            Self::Array(items) => items,
            other => panic!("not an array: {other:?}"),
        }
    }

    pub fn dict(&self) -> &BTreeMap<String, Value> {
        match self {
            Self::Dict(entries) => entries,
            other => panic!("not a dictionary: {other:?}"),
        }
    }

    pub fn get(&self, key: &str) -> Option<&Value> {
        self.dict().get(key)
    }

    pub fn reference(&self) -> u32 {
        match self {
            Self::Ref(id) => *id,
            other => panic!("not a reference: {other:?}"),
        }
    }
}

/// One value from `tokens[*at..]`; `N 0 R` is a reference.
fn value(tokens: &[Token], at: &mut usize) -> Value {
    let token = tokens[*at].clone();
    *at += 1;
    match token {
        Token::Number(number) => {
            if let (Some(Token::Number(_)), Some(Token::Word(word))) =
                (tokens.get(*at), tokens.get(*at + 1))
                && word == "R"
            {
                *at += 2;
                return Value::Ref(number as u32);
            }
            Value::Number(number)
        }
        Token::Name(name) => Value::Name(name),
        Token::Str(bytes) => Value::Str(bytes),
        Token::Word(word) => Value::Word(word),
        Token::Open => {
            let mut items = Vec::new();
            while tokens.get(*at) != Some(&Token::Close) {
                items.push(value(tokens, at));
            }
            *at += 1;
            Value::Array(items)
        }
        Token::DictOpen => {
            let mut entries = BTreeMap::new();
            while tokens.get(*at) != Some(&Token::DictClose) {
                let Token::Name(key) = tokens[*at].clone() else {
                    panic!("a dictionary key that is not a name: {:?}", tokens[*at]);
                };
                *at += 1;
                entries.insert(key, value(tokens, at));
            }
            *at += 1;
            Value::Dict(entries)
        }
        other => panic!("a value cannot start with {other:?}"),
    }
}

// ---------------------------------------------------------------------------------------
// The document
// ---------------------------------------------------------------------------------------

pub struct Object {
    pub value: Value,
    pub stream: Option<Vec<u8>>,
    /// From `N 0 obj` to `endobj`, as written.
    pub raw: Vec<u8>,
}

pub struct Document {
    pub objects: BTreeMap<u32, Object>,
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

impl Document {
    pub fn parse(pdf: &[u8]) -> Self {
        assert!(pdf.starts_with(b"%PDF-"), "not a PDF");
        assert!(
            find(pdf, b"/ObjStm").is_none(),
            "object streams: not what this writer writes"
        );
        let mut objects = BTreeMap::new();
        let mut at = 0;
        while let Some(found) = find(&pdf[at..], b" 0 obj") {
            let keyword = at + found;
            let line = pdf[..keyword]
                .iter()
                .rposition(|b| *b == b'\n' || *b == b'\r')
                .map_or(0, |p| p + 1);
            let Ok(number) = String::from_utf8_lossy(&pdf[line..keyword])
                .trim()
                .parse::<u32>()
            else {
                at = keyword + 6;
                continue;
            };
            let body = keyword + b" 0 obj".len();
            let rest = &pdf[body..];
            let end = find(rest, b"endobj").expect("an object ends");
            match find(rest, b"stream").filter(|stream| *stream < end) {
                Some(stream) => {
                    let head = tokens(&rest[..stream]);
                    let dictionary = value(&head, &mut 0);
                    let length = dictionary
                        .get("Length")
                        .expect("a stream's length")
                        .number() as usize;
                    let mut start = stream + b"stream".len();
                    if rest[start] == b'\r' {
                        start += 1;
                    }
                    assert_eq!(rest[start], b'\n', "a stream's data starts on its own line");
                    start += 1;
                    let data = rest[start..start + length].to_vec();
                    let close =
                        start + length + find(&rest[start + length..], b"endobj").expect("endobj");
                    objects.insert(
                        number,
                        Object {
                            value: dictionary,
                            stream: Some(data),
                            raw: pdf[line..body + close + 6].to_vec(),
                        },
                    );
                    at = body + close + 6;
                }
                None => {
                    let parsed = tokens(&rest[..end]);
                    let object = if parsed.is_empty() {
                        Value::Word("null".into())
                    } else {
                        value(&parsed, &mut 0)
                    };
                    objects.insert(
                        number,
                        Object {
                            value: object,
                            stream: None,
                            raw: pdf[line..body + end + 6].to_vec(),
                        },
                    );
                    at = body + end + 6;
                }
            }
        }
        Self { objects }
    }

    pub fn object(&self, id: u32) -> &Object {
        self.objects
            .get(&id)
            .unwrap_or_else(|| panic!("no object {id}"))
    }

    /// `value`, or what it refers to.
    pub fn resolve<'a>(&'a self, value: &'a Value) -> &'a Value {
        match value {
            Value::Ref(id) => &self.object(*id).value,
            other => other,
        }
    }

    /// The page objects, in order.
    pub fn pages(&self) -> Vec<u32> {
        let catalog = self
            .objects
            .values()
            .find(|object| {
                matches!(&object.value, Value::Dict(entries) if entries.get("Type") == Some(&Value::Name("Catalog".into())))
            })
            .expect("a catalog");
        let mut pages = Vec::new();
        self.collect_pages(
            catalog.value.get("Pages").expect("a page tree").reference(),
            &mut pages,
        );
        pages
    }

    fn collect_pages(&self, node: u32, pages: &mut Vec<u32>) {
        let object = &self.object(node).value;
        match object.get("Type").map(Value::name) {
            Some("Pages") => {
                for kid in object.get("Kids").expect("kids").array() {
                    self.collect_pages(kid.reference(), pages);
                }
            }
            Some("Page") => pages.push(node),
            other => panic!("a page tree node of type {other:?}"),
        }
    }

    /// A page's content stream, as written.
    pub fn content(&self, page: u32) -> Vec<u8> {
        let contents = self.object(page).value.get("Contents").expect("contents");
        self.object(contents.reference())
            .stream
            .clone()
            .expect("a content stream")
    }

    /// A page's fonts by resource name, each its object.
    pub fn fonts(&self, page: u32) -> BTreeMap<String, u32> {
        let resources = self.resolve(self.object(page).value.get("Resources").expect("resources"));
        let Some(fonts) = resources.get("Font") else {
            return BTreeMap::new();
        };
        self.resolve(fonts)
            .dict()
            .iter()
            .map(|(name, font)| (name.clone(), font.reference()))
            .collect()
    }

    pub fn font(&self, id: u32) -> Font {
        Font::read(self, id)
    }

    /// The glyphs a page shows, in content order.
    pub fn glyphs(&self, page: u32) -> Vec<Glyph> {
        let fonts: BTreeMap<String, Font> = self
            .fonts(page)
            .into_iter()
            .map(|(name, id)| (name, self.font(id)))
            .collect();
        interpret(&self.content(page), &fonts)
    }
}

// ---------------------------------------------------------------------------------------
// Fonts
// ---------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum FontKind {
    Type1,
    Type3,
    Type0,
}

#[derive(Debug, Clone)]
pub struct Font {
    pub kind: FontKind,
    /// Glyph space to text space: 0.001 but for a Type 3 font's own matrix.
    pub scale: f64,
    pub widths: BTreeMap<u32, f64>,
    pub default_width: f64,
    pub to_unicode: BTreeMap<u32, String>,
    /// For a Type 3 font: each code's glyph name, and the procedure it runs.
    pub names: BTreeMap<u32, String>,
    pub procs: BTreeMap<String, Vec<u8>>,
    pub dictionary: Value,
}

impl Font {
    fn read(document: &Document, id: u32) -> Self {
        let dictionary = document.object(id).value.clone();
        let kind = match dictionary.get("Subtype").map(Value::name) {
            Some("Type1") => FontKind::Type1,
            Some("Type3") => FontKind::Type3,
            Some("Type0") => FontKind::Type0,
            other => panic!("a font of subtype {other:?}"),
        };
        let mut font = Self {
            kind: kind.clone(),
            scale: 0.001,
            widths: BTreeMap::new(),
            default_width: 0.0,
            to_unicode: BTreeMap::new(),
            names: BTreeMap::new(),
            procs: BTreeMap::new(),
            dictionary: dictionary.clone(),
        };
        if let Some(cmap) = dictionary.get("ToUnicode") {
            let data = document
                .object(cmap.reference())
                .stream
                .clone()
                .expect("a CMap stream");
            font.to_unicode = to_unicode(&data);
        }
        match kind {
            FontKind::Type3 => {
                font.scale =
                    dictionary.get("FontMatrix").expect("a font matrix").array()[0].number();
                let first = dictionary.get("FirstChar").expect("FirstChar").number() as u32;
                for (index, width) in dictionary
                    .get("Widths")
                    .expect("widths")
                    .array()
                    .iter()
                    .enumerate()
                {
                    font.widths.insert(first + index as u32, width.number());
                }
                let encoding = document.resolve(dictionary.get("Encoding").expect("an encoding"));
                let mut code = 0;
                for entry in encoding.get("Differences").expect("differences").array() {
                    match entry {
                        Value::Number(number) => code = *number as u32,
                        Value::Name(name) => {
                            font.names.insert(code, name.clone());
                            code += 1;
                        }
                        other => panic!("a difference of {other:?}"),
                    }
                }
                for (name, proc) in document
                    .resolve(dictionary.get("CharProcs").expect("glyph procedures"))
                    .dict()
                {
                    let stream = document
                        .object(proc.reference())
                        .stream
                        .clone()
                        .expect("a glyph procedure");
                    font.procs.insert(name.clone(), stream);
                }
            }
            FontKind::Type1 => {
                // The standard 14 have no widths in the file. Readers know Helvetica's; a test
                // here never measures a Type 1 line, so one average width stands in.
                font.default_width = 556.0;
            }
            FontKind::Type0 => {
                let descendant = document.resolve(
                    &dictionary
                        .get("DescendantFonts")
                        .expect("a descendant")
                        .array()[0],
                );
                font.default_width = descendant.get("DW").map_or(1000.0, Value::number);
                if let Some(widths) = descendant.get("W") {
                    let widths = widths.array();
                    let mut i = 0;
                    while i < widths.len() {
                        let first = widths[i].number() as u32;
                        match &widths[i + 1] {
                            Value::Array(list) => {
                                for (index, width) in list.iter().enumerate() {
                                    font.widths.insert(first + index as u32, width.number());
                                }
                                i += 2;
                            }
                            Value::Number(last) => {
                                for code in first..=*last as u32 {
                                    font.widths.insert(code, widths[i + 2].number());
                                }
                                i += 3;
                            }
                            other => panic!("a width entry of {other:?}"),
                        }
                    }
                }
            }
        }
        font
    }

    fn two_byte(&self) -> bool {
        self.kind == FontKind::Type0
    }

    /// A shown string's codes.
    fn codes(&self, bytes: &[u8]) -> Vec<u32> {
        if self.two_byte() {
            bytes
                .chunks(2)
                .map(|pair| u32::from(pair[0]) << 8 | u32::from(*pair.get(1).unwrap_or(&0)))
                .collect()
        } else {
            bytes.iter().map(|byte| u32::from(*byte)).collect()
        }
    }

    /// What a code reads as: its `/ToUnicode` entry; Latin-1 for the WinAnsi Helvetica.
    fn text(&self, code: u32) -> String {
        if let Some(text) = self.to_unicode.get(&code) {
            return text.clone();
        }
        match self.kind {
            FontKind::Type1 => char::from_u32(code).map(String::from).unwrap_or_default(),
            _ => String::new(),
        }
    }

    /// A code's advance, in text space units per unit of font size.
    fn advance(&self, code: u32) -> f64 {
        self.widths
            .get(&code)
            .copied()
            .unwrap_or(self.default_width)
            * self.scale
    }
}

/// A `/ToUnicode` CMap's `bfchar` and `bfrange` entries: code to text.
pub fn to_unicode(data: &[u8]) -> BTreeMap<u32, String> {
    let parsed = tokens(data);
    let code = |bytes: &[u8]| {
        bytes
            .iter()
            .fold(0_u32, |code, byte| code << 8 | u32::from(*byte))
    };
    let text = |bytes: &[u8]| {
        let units: Vec<u16> = bytes
            .chunks(2)
            .map(|pair| u16::from(pair[0]) << 8 | u16::from(pair[1]))
            .collect();
        String::from_utf16(&units).expect("UTF-16BE")
    };
    let mut map = BTreeMap::new();
    let mut i = 0;
    while i < parsed.len() {
        match &parsed[i] {
            Token::Word(word) if word == "beginbfchar" => {
                i += 1;
                while parsed[i] != Token::Word("endbfchar".into()) {
                    let (Token::Str(from), Token::Str(to)) = (&parsed[i], &parsed[i + 1]) else {
                        panic!("a bfchar entry of {:?}", &parsed[i..i + 2]);
                    };
                    map.insert(code(from), text(to));
                    i += 2;
                }
            }
            Token::Word(word) if word == "beginbfrange" => {
                i += 1;
                while parsed[i] != Token::Word("endbfrange".into()) {
                    let (Token::Str(low), Token::Str(high), Token::Str(to)) =
                        (&parsed[i], &parsed[i + 1], &parsed[i + 2])
                    else {
                        panic!(
                            "a bfrange entry this reader does not take: {:?}",
                            &parsed[i..i + 3]
                        );
                    };
                    let mut units: Vec<u16> = to
                        .chunks(2)
                        .map(|pair| u16::from(pair[0]) << 8 | u16::from(pair[1]))
                        .collect();
                    for value in code(low)..=code(high) {
                        map.insert(value, String::from_utf16(&units).expect("UTF-16BE"));
                        *units.last_mut().expect("a destination") += 1;
                    }
                    i += 3;
                }
            }
            _ => {}
        }
        i += 1;
    }
    map
}

// ---------------------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------------------

/// One operation: its operands and its operator.
#[derive(Debug, Clone, PartialEq)]
pub struct Operation {
    pub operands: Vec<Value>,
    pub operator: String,
}

/// A content stream's operations, in order.
pub fn operations(content: &[u8]) -> Vec<Operation> {
    let parsed = tokens(content);
    let mut out = Vec::new();
    let mut operands = Vec::new();
    let mut at = 0;
    while at < parsed.len() {
        if let Token::Word(word) = &parsed[at] {
            out.push(Operation {
                operands: std::mem::take(&mut operands),
                operator: word.clone(),
            });
            at += 1;
        } else {
            operands.push(value(&parsed, &mut at));
        }
    }
    assert!(
        operands.is_empty(),
        "operands left over at the end: {operands:?}"
    );
    out
}

/// `operations` without the invisible words the writer sets over a pictured line — each
/// `/Span BMC q BT 3 Tr … ET Q EMC` that paints nothing — and how many it took out. Panics on
/// such a block that does anything but set text state and show text, or is not closed.
pub fn without_invisible_words(operations: &[Operation]) -> (Vec<Operation>, usize) {
    let is = |op: &Operation, operator: &str| op.operator == operator;
    let mut out = Vec::new();
    let mut taken = 0;
    let mut i = 0;
    while i < operations.len() {
        let opens = i + 3 < operations.len()
            && is(&operations[i], "BMC")
            && operations[i].operands == [Value::Name("Span".into())]
            && is(&operations[i + 1], "q")
            && is(&operations[i + 2], "BT")
            && is(&operations[i + 3], "Tr")
            && operations[i + 3].operands == [Value::Number(3.0)];
        if opens {
            let mut j = i + 4;
            while !(is(&operations[j], "ET") && is(&operations[j + 1], "Q")) {
                assert!(
                    matches!(operations[j].operator.as_str(), "Tf" | "Tm" | "TJ" | "Tj"),
                    "an invisible block does {:?}",
                    operations[j]
                );
                j += 1;
            }
            assert!(
                is(&operations[j + 2], "EMC"),
                "an invisible block is not closed: {:?}",
                operations[j + 2]
            );
            taken += 1;
            i = j + 3;
            continue;
        }
        out.push(operations[i].clone());
        i += 1;
    }
    (out, taken)
}

type Matrix = [f64; 6];

const IDENTITY: Matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

/// `a` then `b`, as PDF composes them (row vectors).
pub fn multiply(a: Matrix, b: Matrix) -> Matrix {
    [
        a[0] * b[0] + a[1] * b[2],
        a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2],
        a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4],
        a[4] * b[1] + a[5] * b[3] + b[5],
    ]
}

pub fn apply(m: Matrix, (x, y): (f64, f64)) -> (f64, f64) {
    (x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5])
}

fn matrix(operands: &[Value]) -> Matrix {
    let n: Vec<f64> = operands.iter().map(Value::number).collect();
    [n[0], n[1], n[2], n[3], n[4], n[5]]
}

/// One glyph a page shows, in user space (points, origin bottom-left).
#[derive(Debug, Clone, PartialEq)]
pub struct Glyph {
    /// What it reads as.
    pub text: String,
    pub code: u32,
    /// The text rendering mode it was shown in: 3 is invisible.
    pub mode: i64,
    /// The font's resource name.
    pub font: String,
    /// Its origin on the baseline, and where the next glyph starts.
    pub origin: (f64, f64),
    pub end: (f64, f64),
    /// One em along the baseline, and one em up from it, in user space.
    pub em: (f64, f64),
    pub up: (f64, f64),
    /// Which text object (`BT` … `ET`) of the page it is in.
    pub object: usize,
}

impl Glyph {
    /// The em's length, in points: the size a reader draws the glyph at.
    pub fn em_size(&self) -> f64 {
        self.em.0.hypot(self.em.1)
    }
}

#[derive(Clone)]
struct GraphicsState {
    ctm: Matrix,
    font: Option<String>,
    size: f64,
    mode: i64,
    char_spacing: f64,
    word_spacing: f64,
    scaling: f64,
    leading: f64,
    rise: f64,
}

/// Interprets a content stream: every glyph it shows.
pub fn interpret(content: &[u8], fonts: &BTreeMap<String, Font>) -> Vec<Glyph> {
    let mut glyphs = Vec::new();
    let mut state = GraphicsState {
        ctm: IDENTITY,
        font: None,
        size: 0.0,
        mode: 0,
        char_spacing: 0.0,
        word_spacing: 0.0,
        scaling: 1.0,
        leading: 0.0,
        rise: 0.0,
    };
    let mut saved = Vec::new();
    let (mut tm, mut tlm) = (IDENTITY, IDENTITY);
    let mut object = 0;
    let mut in_text = false;
    for operation in operations(content) {
        let operands = &operation.operands;
        match operation.operator.as_str() {
            "q" => saved.push(state.clone()),
            "Q" => state = saved.pop().expect("a Q with no q"),
            "cm" => state.ctm = multiply(matrix(operands), state.ctm),
            "BT" => {
                assert!(!in_text, "BT inside a text object");
                in_text = true;
                tm = IDENTITY;
                tlm = IDENTITY;
            }
            "ET" => {
                in_text = false;
                object += 1;
            }
            "Tf" => {
                state.font = Some(operands[0].name().to_owned());
                state.size = operands[1].number();
            }
            "Tr" => state.mode = operands[0].number() as i64,
            "Tc" => state.char_spacing = operands[0].number(),
            "Tw" => state.word_spacing = operands[0].number(),
            "Tz" => state.scaling = operands[0].number() / 100.0,
            "TL" => state.leading = operands[0].number(),
            "Ts" => state.rise = operands[0].number(),
            "Tm" => {
                tm = matrix(operands);
                tlm = tm;
            }
            "Td" | "TD" => {
                if operation.operator == "TD" {
                    state.leading = -operands[1].number();
                }
                tlm = multiply(
                    [
                        1.0,
                        0.0,
                        0.0,
                        1.0,
                        operands[0].number(),
                        operands[1].number(),
                    ],
                    tlm,
                );
                tm = tlm;
            }
            "T*" => {
                tlm = multiply([1.0, 0.0, 0.0, 1.0, 0.0, -state.leading], tlm);
                tm = tlm;
            }
            "Tj" | "TJ" => {
                assert!(in_text, "text shown outside a text object");
                let name = state.font.clone().expect("a font set before text is shown");
                let font = fonts
                    .get(&name)
                    .unwrap_or_else(|| panic!("no font {name} on the page"));
                let pieces: Vec<Value> = match operation.operator.as_str() {
                    "Tj" => vec![operands[0].clone()],
                    _ => operands[0].array().to_vec(),
                };
                for piece in pieces {
                    match piece {
                        Value::Number(adjust) => {
                            let tx = -adjust / 1000.0 * state.size * state.scaling;
                            tm = multiply([1.0, 0.0, 0.0, 1.0, tx, 0.0], tm);
                        }
                        Value::Str(bytes) => {
                            for code in font.codes(&bytes) {
                                let full = multiply(tm, state.ctm);
                                let origin = apply(full, (0.0, state.rise));
                                let em = apply(
                                    [full[0], full[1], full[2], full[3], 0.0, 0.0],
                                    (state.size * state.scaling, 0.0),
                                );
                                let up = apply(
                                    [full[0], full[1], full[2], full[3], 0.0, 0.0],
                                    (0.0, state.size),
                                );
                                let spacing = if !font.two_byte() && code == 32 {
                                    state.word_spacing
                                } else {
                                    0.0
                                };
                                let tx = (font.advance(code) * state.size
                                    + state.char_spacing
                                    + spacing)
                                    * state.scaling;
                                tm = multiply([1.0, 0.0, 0.0, 1.0, tx, 0.0], tm);
                                let end = apply(multiply(tm, state.ctm), (0.0, state.rise));
                                glyphs.push(Glyph {
                                    text: font.text(code),
                                    code,
                                    mode: state.mode,
                                    font: name.clone(),
                                    origin,
                                    end,
                                    em,
                                    up,
                                    object,
                                });
                            }
                        }
                        other => panic!("a {} piece of {other:?}", operation.operator),
                    }
                }
            }
            "'" | "\"" => panic!("`{}`: not what this writer writes", operation.operator),
            _ => {}
        }
    }
    glyphs
}

// ---------------------------------------------------------------------------------------
// Reading order
// ---------------------------------------------------------------------------------------

/// What poppler's `unicodeTypeR` takes for right to left: Hebrew to Arabic Extended-A and both
/// presentation-form blocks, and the right-to-left blocks past the BMP; not the Arabic-Indic
/// digits, which are numbers. And U+200F RIGHT-TO-LEFT MARK, whose bidi class is R (poppler's
/// table is Unicode's classes; poppler itself is not run here).
pub fn right_to_left(ch: char) -> bool {
    let value = u32::from(ch);
    let digit = matches!(value, 0x0660..=0x0669 | 0x06F0..=0x06F9);
    value == 0x200F
        || !digit
            && matches!(value, 0x0590..=0x08FF | 0xFB1D..=0xFDFF | 0xFE70..=0xFEFF | 0x1_0800..=0x1_0FFF | 0x1_E800..=0x1_EFFF)
}

/// A number, for reordering: the ASCII and the Arabic-Indic digits.
fn number(ch: char) -> bool {
    ch.is_ascii_digit() || matches!(u32::from(ch), 0x0660..=0x0669 | 0x06F0..=0x06F9)
}

/// A left-to-right letter: any other alphabetic character; and U+200E LEFT-TO-RIGHT MARK,
/// whose bidi class is L.
fn left_to_right(ch: char) -> bool {
    ch == '\u{200E}' || ch.is_alphabetic() && !right_to_left(ch)
}

/// One line's characters in the order they are drawn (left to right), put in reading order
/// as poppler's `TextPage::reorderText` does: the line reads left to right unless it has more
/// right-to-left letters than left-to-right ones, and a right-to-left run — from a
/// right-to-left letter on, through anything that is not a left-to-right letter or a number —
/// is reversed.
pub fn reading_order(visual: &[char]) -> String {
    let lr = visual.iter().filter(|ch| left_to_right(**ch)).count();
    let rl = visual.iter().filter(|ch| right_to_left(**ch)).count();
    let mut out = String::new();
    let len = visual.len();
    if lr >= rl {
        let mut i = 0;
        while i < len {
            // A left-to-right section as it is…
            let mut end = i;
            while end < len && !right_to_left(visual[end]) {
                end += 1;
            }
            out.extend(&visual[i..end]);
            // …then a right-to-left one, reversed.
            let mut stop = end;
            while stop < len && !(left_to_right(visual[stop]) || number(visual[stop])) {
                stop += 1;
            }
            out.extend(visual[end..stop].iter().rev());
            i = stop;
        }
    } else {
        // From the right: a right-to-left section, reversed, then a left-to-right one as it is.
        let mut i = len as isize - 1;
        while i >= 0 {
            let mut end = i;
            while end >= 0 && !(left_to_right(visual[end as usize]) || number(visual[end as usize]))
            {
                end -= 1;
            }
            out.extend(visual[(end + 1) as usize..=i as usize].iter().rev());
            let mut stop = end;
            while stop >= 0 && !right_to_left(visual[stop as usize]) {
                stop -= 1;
            }
            out.extend(&visual[(stop + 1) as usize..(end + 1) as usize]);
            i = stop;
        }
    }
    out
}

/// A run of glyphs on one baseline, in the order they are drawn.
#[derive(Debug, Clone)]
pub struct Line {
    pub glyphs: Vec<Glyph>,
}

impl Line {
    /// The characters in the order they are drawn.
    pub fn visual(&self) -> Vec<char> {
        self.glyphs
            .iter()
            .flat_map(|glyph| glyph.text.chars())
            .collect()
    }

    /// The line as a reader copies it.
    pub fn text(&self) -> String {
        reading_order(&self.visual())
    }
}

/// `glyphs` (of one page) as a reader groups them: one line per baseline and direction, its
/// glyphs in order along it, split where a gap of more than an em parts two columns; lines from
/// the top of the page down.
pub fn lines(glyphs: &[Glyph]) -> Vec<Line> {
    // (direction, offset across it) → glyphs.
    let mut groups: Vec<((f64, f64), f64, Vec<Glyph>)> = Vec::new();
    for glyph in glyphs {
        let size = glyph.em_size().max(1e-9);
        let direction = (glyph.em.0 / size, glyph.em.1 / size);
        let across = glyph.origin.0 * -direction.1 + glyph.origin.1 * direction.0;
        let found = groups.iter_mut().find(|(other, offset, _)| {
            (other.0 - direction.0).abs() < 1e-3
                && (other.1 - direction.1).abs() < 1e-3
                && (offset - across).abs() < 0.05 * size
        });
        match found {
            Some((_, _, members)) => members.push(glyph.clone()),
            None => groups.push((direction, across, vec![glyph.clone()])),
        }
    }
    let mut out: Vec<(f64, f64, Line)> = Vec::new();
    for (direction, across, mut members) in groups {
        let along = |glyph: &Glyph| glyph.origin.0 * direction.0 + glyph.origin.1 * direction.1;
        members.sort_by(|a, b| along(a).total_cmp(&along(b)));
        let mut current: Vec<Glyph> = Vec::new();
        for glyph in members {
            if let Some(last) = current.last() {
                let gap = along(&glyph) - (last.end.0 * direction.0 + last.end.1 * direction.1);
                if gap > last.em_size() {
                    let start = along(&current[0]);
                    out.push((
                        across,
                        start,
                        Line {
                            glyphs: std::mem::take(&mut current),
                        },
                    ));
                }
            }
            current.push(glyph);
        }
        if !current.is_empty() {
            let start = along(&current[0]);
            out.push((across, start, Line { glyphs: current }));
        }
    }
    // Top of the page first: a larger offset across an upright baseline is higher.
    out.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.total_cmp(&b.1)));
    out.into_iter().map(|(_, _, line)| line).collect()
}
