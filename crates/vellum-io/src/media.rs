//! What kind of picture a blob holds, from its first bytes.
//!
//! The blob store is content-addressed and keeps no metadata beside the bytes, so an export
//! that must name a picture's type — the prefix of an SVG `data:` URI, the filter a PDF picks
//! — has to read it off the bytes. The desktop asks `image::guess_format` and maps the answer
//! with `to_mime_type`; this answers the same strings for the same signatures, without
//! pulling an image decoder into a browser bundle that only needs the first sixteen bytes.

/// The fallback when nothing matches, and the desktop's own fallback word for word.
pub const UNKNOWN: &str = "application/octet-stream";

/// The media type of `bytes`, or [`UNKNOWN`].
///
/// Order matters only where two signatures could share a prefix, and none of these do. The
/// SVG check is last because it is the only textual one and the only one that has to skip
/// leading whitespace and a byte-order mark.
pub fn sniff(bytes: &[u8]) -> &'static str {
    let starts = |signature: &[u8]| bytes.starts_with(signature);
    if starts(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if starts(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if starts(b"GIF87a") || starts(b"GIF89a") {
        "image/gif"
    } else if bytes.get(0..4) == Some(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else if bytes.get(4..8) == Some(b"ftyp")
        && matches!(bytes.get(8..12), Some(b"avif" | b"avis"))
    {
        "image/avif"
    } else if starts(b"II*\0") || starts(b"MM\0*") {
        "image/tiff"
    } else if starts(b"BM") {
        "image/bmp"
    } else if starts(&[0, 0, 1, 0]) {
        "image/x-icon"
    } else if looks_like_svg(bytes) {
        "image/svg+xml"
    } else {
        UNKNOWN
    }
}

/// Whether a picture of this type can go into a PDF as it is.
///
/// `vellum-export`'s PDF writer passes a JPEG through and decodes a PNG; anything else it
/// silently leaves out. A caller that knows this can convert first instead.
pub fn pdf_ready(media_type: &str) -> bool {
    matches!(media_type, "image/jpeg" | "image/png")
}

/// An `<svg` root within the first kilobyte, after an optional BOM, XML declaration,
/// comments and a doctype. Checked on bytes, not a decoded string, so a blob that is not
/// UTF-8 at all answers `false` rather than failing.
fn looks_like_svg(bytes: &[u8]) -> bool {
    let head = bytes.get(..bytes.len().min(1024)).unwrap_or(&[]);
    let head = head.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(head);
    let text = String::from_utf8_lossy(head);
    let trimmed = text.trim_start();
    (trimmed.starts_with('<')) && trimmed.contains("<svg")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_common_signatures_are_named_as_the_desktop_names_them() {
        assert_eq!(sniff(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR"), "image/png");
        assert_eq!(
            sniff(&[0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, b'J', b'F']),
            "image/jpeg"
        );
        assert_eq!(sniff(b"GIF89a\x01\0\x01\0"), "image/gif");
        assert_eq!(sniff(b"RIFF\x24\0\0\0WEBPVP8 "), "image/webp");
        assert_eq!(sniff(b"\0\0\0\x1cftypavif\0\0\0\0"), "image/avif");
        assert_eq!(sniff(b"II*\0\x08\0\0\0"), "image/tiff");
        assert_eq!(sniff(b"BM\x3a\0\0\0"), "image/bmp");
        assert_eq!(sniff(&[0, 0, 1, 0, 1, 0]), "image/x-icon");
    }

    #[test]
    fn an_svg_is_found_past_its_preamble() {
        let svg = "\u{FEFF}  <?xml version=\"1.0\"?>\n<!-- made by hand -->\n<svg xmlns=\"http://www.w3.org/2000/svg\"/>";
        assert_eq!(sniff(svg.as_bytes()), "image/svg+xml");
        assert_eq!(sniff(b"<html><body>not a picture</body></html>"), UNKNOWN);
    }

    #[test]
    fn anything_else_is_unknown_and_short_input_is_safe() {
        assert_eq!(sniff(b""), UNKNOWN);
        assert_eq!(sniff(b"R"), UNKNOWN);
        assert_eq!(sniff(b"RIFF\0\0\0\0WAVE"), UNKNOWN);
        assert_eq!(sniff(&[0xFF, 0xFE, 0x00]), UNKNOWN);
    }

    #[test]
    fn only_jpeg_and_png_go_into_a_pdf_untouched() {
        assert!(pdf_ready("image/jpeg"));
        assert!(pdf_ready("image/png"));
        assert!(!pdf_ready("image/webp"));
        assert!(!pdf_ready("image/gif"));
        assert!(!pdf_ready(UNKNOWN));
    }
}
