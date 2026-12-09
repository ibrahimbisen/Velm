//! Link cards filling themselves in: native `actions.rs`'s `poll_visible_link_previews` and
//! `apply_link_fetches`, for a browser.
//!
//! Native pastes a lone address as a card named by its host, then fetches the page and folds
//! its title, blurb, picture and site icon over the card a moment later. It also fills in any
//! card on screen that still lacks a name, an icon, or a picture its mode draws. A tab cannot
//! fetch somebody else's page (CORS), so the fetch is velmd's. In sidecar mode,
//! `GET /api/v1/link-preview?url=…[&image=1]` answers the card's words, stores the picture and
//! the icon in the blob store, and answers their hashes. `web/links.js` asks
//! `velm_link_wants` (in `panel.rs`) which cards on screen still lack something, fetches a few
//! per tick with native's dedup key, and hands what came back to `velm_link_fill`, which folds
//! it over the cards with the two functions here.
//!
//! No `crate::` path in this file, like `model.rs`, so that `tests/structured.rs` can include it
//! by path and test the rules natively.

use serde::Deserialize;
use vellum_doc::ItemKind;

/// What a card still lacks, as `(address, want_image)`. `None` when it has a name, a site icon
/// and, if its mode draws one, a picture, or when it is not a card for a web page.
///
/// Native's test exactly. **The icon counts.** Native once tested only the title, so every card
/// imported from Miro (which arrive *with* titles) stayed without an icon for good.
/// `want_image` is the *mode's*, as native passes it: a Card or Large card asks for the
/// picture with its words. It is part of the page's dedup key, so a card switched to Large asks
/// again.
#[must_use]
pub fn wants(kind: &ItemKind) -> Option<(&str, bool)> {
    let (title, thumbnail, favicon, url, mode) = match kind {
        ItemKind::LinkPreview { title, thumbnail, favicon, url, mode, .. }
        | ItemKind::Embed { title, thumbnail, favicon, url, mode, .. } => {
            (title, thumbnail, favicon, url.as_deref()?, *mode)
        }
        _ => return None,
    };
    // Native's `Fetcher::request` refuses every address that is not a web page here, so a board
    // full of `mailto:` links costs nothing at all.
    vellum_link::host_of(url)?;
    let wants_image = mode.shows_image() && thumbnail.is_none();
    if title.is_some() && favicon.is_some() && !wants_image {
        return None;
    }
    Some((url, mode.shows_image()))
}

/// One answer as `web/links.js` hands it on: the route's body, plus the card it was asked for.
///
/// Every field is optional because a fetch may half-succeed: a page that serves no `og:image`
/// still improves the card's title. `doc` is the card's `vellum_doc::ItemId` as text (`12@3`),
/// the identity that survives a reprojection, which a scene id does not.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct Fetched {
    pub doc: String,
    pub url: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub provider: Option<String>,
    /// Blob hashes (`GET /api/v1/blobs/{hash}`), as the route stores the picture and the icon.
    pub thumbnail: Option<String>,
    pub favicon: Option<String>,
}

/// The card with an answer folded in, or `None` when there is nothing to write.
///
/// **Field by field, never wholesale**, as native's `apply_link_fetches` does it. A page that
/// served a title and no picture must not erase the provider name the host already gave, and a
/// card changed since the request went out must not be overwritten by it. So every field is
/// written only where the card has none: a fetch fills gaps and takes nothing over.
///
/// Two guards native does not need. An answer for an address the card no longer holds is
/// dropped. A desktop card cannot change its address, but a tab hands answers across a network
/// hop, and a mismatch there is a bug to refuse, not a gap to fill. And text that is blank, or
/// a "hash" that is not 64 hex digits, is read as absent: a field that cannot be shown is not
/// worth writing into a shared document.
#[must_use]
pub fn filled(kind: &ItemKind, fetched: &Fetched) -> Option<ItemKind> {
    let words = |value: &Option<String>| -> Option<String> {
        value.as_deref().map(str::trim).filter(|text| !text.is_empty()).map(str::to_owned)
    };
    let hash = |value: &Option<String>| -> Option<String> {
        value.as_deref().filter(|text| is_blob_hash(text)).map(str::to_owned)
    };
    let mut next = kind.clone();
    match &mut next {
        ItemKind::LinkPreview { title, url, description, thumbnail, provider, favicon, .. }
        | ItemKind::Embed { title, url, description, thumbnail, provider, favicon, .. } => {
            if url.as_deref() != Some(fetched.url.as_str()) {
                return None;
            }
            fill(title, words(&fetched.title));
            fill(description, words(&fetched.description));
            fill(provider, words(&fetched.provider));
            fill(thumbnail, hash(&fetched.thumbnail));
            fill(favicon, hash(&fetched.favicon));
        }
        _ => return None,
    }
    (next != *kind).then_some(next)
}

/// `slot.or(found)`, in place.
fn fill(slot: &mut Option<String>, found: Option<String>) {
    if slot.is_none() {
        *slot = found;
    }
}

/// A blob store key: BLAKE3-256 as 64 hex digits, the shape `pictures.rs` and velmd both use.
#[must_use]
pub fn is_blob_hash(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| b.is_ascii_hexdigit())
}
