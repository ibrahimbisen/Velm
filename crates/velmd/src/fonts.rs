//! The machine's own fonts, one face at a time, for a tab that has no face for a script (QA-4).
//!
//! ```text
//! GET /api/v1/fonts?chars=<percent-encoded UTF-8>[&bold=0|1]
//!   -> {"faces":[{"id":"<16 hex>","family":"Hiragino Sans","weight":400,"italic":false,
//!                 "drawn":false,"bytes":7230000}]}
//! GET /api/v1/fonts/{id}
//!   -> the face as a font file
//!      Content-Type: font/sfnt
//!      Cache-Control: private, max-age=31536000, immutable
//! ```
//!
//! A tab shapes with the fonts bundled into it, which draw Latin and little else, so Arabic,
//! Hebrew, Japanese, Korean, Thai, Devanagari and emoji came out as missing glyphs. The desktop
//! draws them in the machine's own faces. So the tab asks which faces the desktop would draw
//! the characters it lacks in (the list), and fetches each face it does not hold yet (the
//! file). Both answers come from velmd's desktop shaper, `TextEngine::new()`, the one
//! `export.rs` keeps ([`crate::export::Kit::with_text`]), through `vellum_text`'s
//! `fallback_faces` and `fallback_face_file`. Those hold the rules: every face the desktop
//! draws one of the characters' scripts with, a last-resort face (Arial Unicode MS on a Mac)
//! only for characters none of those maps, one face of a collection and never the whole file,
//! and only the metrics of a colour face, whose glyphs the tab draws itself. Apple Color Emoji is 0.62 MB that way, of
//! 192 MB.
//!
//! The list ignores spaces and joiners, reads at most `vellum_text::MAX_WANTED_CHARS` (256)
//! distinct characters, and may be empty: `Hello` needs nothing the tab lacks, and a
//! character no face here maps is in no face's list.
//!
//! # Never a path
//!
//! An id is sixteen lowercase hex digits naming one face of one installed font file (a hash of
//! its path, index, length and modified time), and it is only ever matched against the faces
//! the shaper's own font database found on this machine. No part of a request becomes a path,
//! a face that did not come from a system font file (the bundled Inter) is never sent, and an
//! id that names nothing is 404, whatever it spells. An id this velmd has not listed (a tab
//! that kept it across a restart) is found again by a scan of the same faces.
//!
//! # Only in sidecar mode
//!
//! The faces are the ones installed on the machine velmd runs on, licensed to its owner. A
//! sidecar serves them to that owner's own app, on loopback, behind its token: the desktop
//! drawing with them by another road. A shared server would be handing them to whoever holds
//! an account, so it answers 404, as it does for link previews. Read-only, and token-gated as
//! every `/api/v1/` route of a sidecar is (401 without it).
//!
//! # Cost
//!
//! The list shapes at most 256 characters; the file is cut from the font file the system
//! already maps. Both hold the shaper's lock while they work, so they wait for an export's
//! shaping and it for them. A face's file never changes under its id, because the id changes
//! with the file, so the file is cached as immutable.

use std::net::TcpStream;

use crate::links::param;
use crate::serve::{Server, json_string, percent_decode, respond, respond_with};

/// The list route.
pub(crate) const PATH: &str = "/api/v1/fonts";

/// The file route, before the id.
const FACE_PREFIX: &str = "/api/v1/fonts/";

/// The most `chars` read, in bytes after decoding: 4 KiB, far past the 256 characters the list
/// looks at, and a refusal for a query that is not a board's characters.
const MAX_CHARS_BYTES: usize = 4 * 1024;

const ONLY_SIDECAR: &[u8] = b"fonts are served only by a velmd running as an app's sidecar\n";

/// `/api/v1/fonts/{id}` → the id, as sent. `vellum_text` decides whether it names a face.
pub(crate) fn face_target(path: &str) -> Option<&str> {
    path.strip_prefix(FACE_PREFIX)
}

/// `GET /api/v1/fonts?chars=…&bold=…`: the faces that draw `chars`, as the desktop draws them.
pub(crate) fn list(server: &Server, query: &str, stream: &TcpStream) -> anyhow::Result<()> {
    let origin = server.origin();
    if !server.sidecar() {
        return respond(stream, 404, "text/plain", ONLY_SIDECAR, origin);
    }
    let Some(chars) = param(query, "chars").map(percent_decode) else {
        return respond(stream, 400, "text/plain", b"say which characters: ?chars=\n", origin);
    };
    if chars.len() > MAX_CHARS_BYTES {
        let why = b"ask for at most 4 KiB of characters at a time\n";
        return respond(stream, 400, "text/plain", why, origin);
    }
    let bold = match param(query, "bold") {
        None | Some("0" | "false") => false,
        Some("1" | "true") => true,
        Some(_) => return respond(stream, 400, "text/plain", b"bold is 0 or 1\n", origin),
    };
    let faces = server.export.with_text(|engine| engine.fallback_faces(&chars, bold))?;
    let rows: Vec<String> = faces
        .iter()
        .map(|face| {
            format!(
                "{{\"id\":{},\"family\":{},\"weight\":{},\"italic\":{},\"drawn\":{},\
                 \"bytes\":{}}}",
                json_string(&face.id),
                json_string(&face.family),
                face.weight,
                face.italic,
                face.drawn,
                face.bytes
            )
        })
        .collect();
    let body = format!("{{\"faces\":[{}]}}", rows.join(","));
    respond(stream, 200, "application/json", body.as_bytes(), origin)
}

/// `GET /api/v1/fonts/{id}`: one face, as a font file.
pub(crate) fn face(server: &Server, id: &str, stream: &TcpStream) -> anyhow::Result<()> {
    let origin = server.origin();
    if !server.sidecar() {
        return respond(stream, 404, "text/plain", ONLY_SIDECAR, origin);
    }
    let Some(file) = server.export.with_text(|engine| engine.fallback_face_file(id))? else {
        return respond(stream, 404, "text/plain", b"no such font\n", origin);
    };
    // `X-Content-Type-Options: nosniff` goes on every answer with a body (`respond_with`).
    let cache = ["Cache-Control: private, max-age=31536000, immutable".to_owned()];
    respond_with(stream, 200, "font/sfnt", &file.bytes, origin, &cache)
}
