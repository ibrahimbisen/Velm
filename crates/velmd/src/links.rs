//! Link cards, filled in the way the desktop fills them.
//!
//! ```text
//! GET /api/v1/link-preview?url=<percent-encoded http(s) URL>[&image=1]
//!   -> {"url","title","description","provider","thumbnail","favicon"}
//! ```
//!
//! A browser cannot read another site's page (CORS), so a link pasted in a tab stayed named by
//! its host. The desktop fetches the page's head — OpenGraph, then oEmbed — the preview image
//! when the card will draw one, and the site's icon always (`vellum-app/src/links.rs`). This is
//! that, run here: the same `vellum_link::fetch_with` and `get_bytes` with the same limits, and
//! the image and icon put into the blob store, so `thumbnail` and `favicon` are **blob hashes**
//! — the card's own fields, for the tab to fill exactly as `apply_link_fetches` does: only
//! where the card has nothing yet.
//!
//! `image=1` is the desktop's `want_image`: the preview image is the big request (a 1200×630
//! `og:image` is a few hundred kilobytes), so a card whose mode will not draw it does not ask.
//!
//! Never fails on the far side, as the desktop never does: a page that cannot be fetched
//! answers the offline card — its provider, from the host — with nulls, and a picture that
//! cannot be fetched is a null. 400 only for a missing or non-http(s) `url`.
//!
//! # "Fetch link previews"
//!
//! The desktop's switch, kept as the desktop keeps it: `link_previews` in this server's
//! `library.json`, on unless it is `false`, set from a tab by `POST /api/v1/preferences`
//! (`prefs.rs`). Off, this route makes **no network request at all**, for the page or for a
//! picture, and answers the offline card: what the desktop's card stays as when its own switch
//! is off (`poll_visible_link_previews` returns before fetching anything).
//!
//! # Only in sidecar mode
//!
//! A server that fetches any address it is handed can be pointed at the network it sits in —
//! a router's admin page, a cloud metadata address — and asked to read it back. In sidecar
//! mode velmd runs on the person's own machine, for their own app, behind its own token, and
//! fetches exactly what the desktop app on that machine fetches; there is no one to reach
//! anything through it they could not reach already. A shared server answers 404.
//!
//! Each request can take several seconds (four fetches of up to eight each, at worst), on the
//! connection's own thread; the tab asks for one card at a time.
//!
//! The URL is not logged — a pasted link can carry a token in its query — only its host.

use std::net::TcpStream;

use vellum_link::{FetchOptions, LinkCard};
use vellum_store::BlobStore;

use crate::serve::{Server, json_string, percent_decode, printable, respond};

pub(crate) const PATH: &str = "/api/v1/link-preview";

/// Longer than any link a person pastes; a guard against a query that is not one.
const MAX_URL: usize = 8 * 1024;

/// `GET /api/v1/link-preview`.
pub(crate) fn handle(server: &Server, query: &str, stream: &TcpStream) -> anyhow::Result<()> {
    let origin = server.origin();
    if !server.sidecar() {
        let why = b"link previews are fetched only by a velmd running as an app's sidecar\n";
        return respond(stream, 404, "text/plain", why, origin);
    }
    let Some(url) = param(query, "url").map(percent_decode) else {
        return respond(stream, 400, "text/plain", b"a link preview needs ?url=\n", origin);
    };
    let url = url.trim();
    if url.len() > MAX_URL || !is_web_address(url) {
        let why = b"a link preview needs an http or https address\n";
        return respond(stream, 400, "text/plain", why, origin);
    }
    let want_image = param(query, "image").is_some_and(|value| value == "1" || value == "true");

    // The switch is read on every request, so turning it off holds from the next card on.
    if !crate::prefs::link_previews_on(server)? {
        let card = card_json(&LinkCard::offline(url), None, None);
        return respond(stream, 200, "application/json", card.as_bytes(), origin);
    }
    let found = fetch(url, want_image, &BlobStore::open(&server.config.blobs)?);
    respond(stream, 200, "application/json", found.as_bytes(), origin)
}

/// The card for `url` as JSON, its pictures stored. Never fails: what could not be fetched is
/// null.
fn fetch(url: &str, want_image: bool, store: &BlobStore) -> String {
    let host = vellum_link::host_of(url).unwrap_or_default();
    let options = FetchOptions::default();
    let card = vellum_link::fetch_with(url, options).unwrap_or_else(|error| {
        elog!("velmd: link preview: {} ({})", printable(&host), short_error(&error));
        LinkCard::offline(url)
    });
    let keep = |source: Option<&str>, what: &str| -> Option<String> {
        let bytes = match vellum_link::get_bytes(source?, options) {
            Ok(bytes) if !bytes.is_empty() => bytes,
            Ok(_) => return None,
            Err(error) => {
                elog!(
                    "velmd: link preview: the {what} for {} ({})",
                    printable(&host),
                    short_error(&error)
                );
                return None;
            }
        };
        match store.put(&bytes) {
            Ok(hash) => Some(hash.to_hex()),
            Err(error) => {
                elog!("velmd: link preview: storing a {what} failed: {error}");
                None
            }
        }
    };
    // In the desktop's order: the image only when asked for and offered, the icon always.
    let thumbnail = if want_image { keep(card.image.as_deref(), "preview image") } else { None };
    let favicon = keep(card.icon.as_deref(), "icon");
    card_json(&card, thumbnail.as_deref(), favicon.as_deref())
}

/// A card as this route answers it: its words, and its two pictures as blob hashes or null.
/// The card's own picture addresses are not sent: a tab draws what is in the blob store.
fn card_json(card: &LinkCard, thumbnail: Option<&str>, favicon: Option<&str>) -> String {
    let or_null = |text: Option<&str>| text.map_or_else(|| "null".to_owned(), json_string);
    format!(
        "{{\"url\":{},\"title\":{},\"description\":{},\"provider\":{},\"thumbnail\":{},\
         \"favicon\":{}}}",
        json_string(&card.url),
        or_null(card.title.as_deref()),
        or_null(card.description.as_deref()),
        or_null(card.provider.as_deref()),
        or_null(thumbnail),
        or_null(favicon),
    )
}

/// Only web pages: the desktop refuses `mailto:`, `file:`, `javascript:` before a thread is
/// woken, and `vellum_link::get_bytes` refuses them again.
fn is_web_address(url: &str) -> bool {
    let lower = url.get(..8).unwrap_or(url).to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://"))
        && !url.chars().any(|c| c.is_control() || c.is_whitespace())
}

/// The error's first line, without the URL `vellum_link` puts in it: a pasted link can carry
/// a secret in its query.
fn short_error(error: &vellum_link::LinkError) -> String {
    use vellum_link::LinkError;
    match error {
        LinkError::Status { status, .. } => format!("answered {status}"),
        LinkError::NotHttp(_) => "not a web address".to_owned(),
        LinkError::Transport { .. } => "could not be reached".to_owned(),
        LinkError::Body { .. } => "its page could not be read".to_owned(),
    }
}

/// The raw value of `name` in a query string. `fonts.rs` reads its query with it too.
pub(crate) fn param<'a>(query: &'a str, name: &str) -> Option<&'a str> {
    query.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=')?;
        (key == name).then_some(value)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_web_address_is_fetched() {
        assert!(is_web_address("https://example.com/x?y=1"));
        assert!(is_web_address("HTTP://example.com"));
        for refused in [
            "mailto:a@b.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "",
            "x",
            "https://exa mple.com",
            "https://example.com/\n",
        ] {
            assert!(!is_web_address(refused), "{refused:?} would be fetched");
        }
    }

    /// Nothing on the far side can fail the answer: an address nothing listens on comes back
    /// as the offline card, with the provider the host gives and no pictures.
    #[test]
    fn a_page_that_cannot_be_fetched_is_the_offline_card() {
        // A port nothing is bound to on loopback: refused at once, no network involved.
        let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        let url = format!("http://127.0.0.1:{}/page", free.port());
        let dir = std::env::temp_dir().join(format!(
            "velmd-links-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let store = BlobStore::open(&dir).unwrap();
        let json: serde_json::Value = serde_json::from_str(&fetch(&url, true, &store)).unwrap();
        assert_eq!(json["url"], url.as_str());
        assert!(json["title"].is_null());
        assert!(json["thumbnail"].is_null());
        assert!(json["favicon"].is_null());
    }
}
