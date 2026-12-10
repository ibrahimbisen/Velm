//! A page's card metadata, read out of its HTML.
//!
//! Pure and offline: HTML in, [`LinkMeta`] out. That split is deliberate and it is where the
//! logic lives — every rule about which tag wins, which fallback applies and how a relative
//! image URL resolves is testable against a string literal, with no network and no fixtures
//! to keep fresh. [`crate::fetch`](mod@crate::fetch) is the thin part that goes and gets the
//! string.
//!
//! # Which tags, and in what order
//!
//! OpenGraph is what Miro reads (`docs/02-miro-formats.md` records the reference board's
//! `preview` widgets carrying an `openGraph` block), and it is what nearly every site serves.
//! Twitter's cards are the common second, and the plain `<title>` is the floor — a page with
//! no card markup at all still has a name. So per field:
//!
//! - **title** — `og:title`, then `twitter:title`, then `<title>`.
//! - **description** — `og:description`, then `twitter:description`, then
//!   `<meta name="description">`.
//! - **image** — `og:image`, then `og:image:url`, then `twitter:image`. No `<img>` scraping:
//!   the first image in a page's body is a logo or a tracking pixel far more often than it is
//!   the thing the page is about, and a wrong picture is worse than none.
//! - **site name** — `og:site_name`. Absent, the caller keeps the name
//!   [`crate::provider`] derived from the host, which is why that is not done here.
//! - **icon** — `<link rel="icon">` and its variants, largest declared size first;
//!   `/favicon.ico` is the caller's fallback.
//!
//! A page may also *point* at richer data with an oEmbed discovery link, which is how the
//! provider's own title and poster frame are reached for a video. [`LinkMeta::oembed`] carries
//! it when there is one.

/// Everything a card can learn about a page from its markup.
///
/// Every field is optional in the same way `ItemKind::LinkPreview`'s are, and for the same
/// reason: an absent description is a card with no blurb, which is different from a card with
/// an empty one.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LinkMeta {
    pub title: Option<String>,
    pub description: Option<String>,
    /// Absolute URL of the preview image.
    pub image: Option<String>,
    /// The page's own name for its site, which beats a name guessed from the host.
    pub site_name: Option<String>,
    /// Absolute URL of the site's icon, from a `<link rel="icon">`.
    pub icon: Option<String>,
    /// Absolute URL of an oEmbed endpoint the page advertises.
    pub oembed: Option<String>,
}

impl LinkMeta {
    /// Whether anything at all was found. A page that yields nothing is still a card — it
    /// just shows its URL — but the caller may want to know not to write an empty record.
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// Reads a page's card metadata. `base` is the URL it was fetched from, after any redirects,
/// for resolving relative image and icon paths. A `<base href>` in the page overrides it, as
/// it does in a browser.
pub fn parse(html: &str, base: &str) -> LinkMeta {
    let dom = match tl::parse(html, tl::ParserOptions::default()) {
        Ok(dom) => dom,
        // Malformed markup is a page with no metadata, not an error worth propagating: the
        // card still has the URL the user pasted.
        Err(error) => {
            log::debug!("link metadata: {base} would not parse ({error})");
            return LinkMeta::default();
        }
    };
    let parser = dom.parser();

    // One pass over the meta tags, collecting by property/name. Later duplicates lose, which
    // matches how browsers read OpenGraph: the first declaration wins.
    let mut props: Vec<(String, String)> = Vec::new();
    let mut icons: Vec<(Option<u32>, String)> = Vec::new();
    let mut oembed: Option<String> = None;
    let mut doc_title: Option<String> = None;
    let mut base_href: Option<String> = None;

    for handle in dom.nodes() {
        let Some(tag) = handle.as_tag() else { continue };
        let name = tag.name().as_utf8_str();
        let attr = |key: &str| {
            tag.attributes()
                .get(key)
                .flatten()
                .map(|v| v.as_utf8_str().trim().to_string())
                .filter(|v| !v.is_empty())
        };
        match name.as_ref() {
            "meta" => {
                // `property` is OpenGraph's spelling, `name` is Twitter's and the plain
                // description's. Sites use both, sometimes for the same key.
                let key = attr("property").or_else(|| attr("name"));
                if let (Some(key), Some(content)) = (key, attr("content")) {
                    props.push((key.to_ascii_lowercase(), content));
                }
            }
            "link" => {
                let rel = attr("rel").unwrap_or_default().to_ascii_lowercase();
                let Some(href) = attr("href") else { continue };
                if rel.split_whitespace().any(|r| r == "icon" || r == "shortcut" || r == "apple-touch-icon") {
                    // `sizes="32x32"`; a missing one sorts last, which is right — a declared
                    // size is evidence and no size is not.
                    let size = attr("sizes")
                        .and_then(|s| s.split(['x', 'X']).next().and_then(|n| n.parse::<u32>().ok()));
                    icons.push((size, href));
                } else if rel.contains("alternate")
                    && attr("type").is_some_and(|t| t.contains("oembed"))
                {
                    oembed = oembed.or(Some(href));
                }
            }
            // The first `<base>` that has an `href` is the one a browser uses.
            "base" if base_href.is_none() => base_href = attr("href"),
            // Guarded rather than an `if` inside the arm: the first non-empty <title> wins,
            // and a page with two of them should not re-shape the second one's text.
            "title" if doc_title.is_none() => {
                let text = handle.inner_text(parser).trim().to_string();
                if !text.is_empty() {
                    doc_title = Some(text);
                }
            }
            _ => {}
        }
    }

    let first = |keys: &[&str]| -> Option<String> {
        keys.iter()
            .find_map(|key| props.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone()))
    };

    // Largest declared icon first. A card draws a favicon at about 16pt, so any of them will
    // do — but a 16px source scaled up looks worse than a 180px one scaled down.
    icons.sort_by_key(|icon| std::cmp::Reverse(icon.0.unwrap_or(0)));

    // What the page's relative addresses are relative to: its `<base href>`, itself resolved
    // against the page, when that names an http(s) address. Otherwise it is ignored, as a
    // browser ignores a `data:` or `javascript:` base.
    let declared = base_href
        .and_then(|href| absolute(&decode_entities(&href), base))
        .filter(|href| href.starts_with("http://") || href.starts_with("https://"));
    let base = declared.as_deref().unwrap_or(base);

    LinkMeta {
        title: first(&["og:title", "twitter:title"]).or(doc_title).map(|t| decode_entities(&t)),
        description: first(&["og:description", "twitter:description", "description"])
            .map(|d| decode_entities(&d)),
        image: first(&["og:image", "og:image:url", "og:image:secure_url", "twitter:image"])
            .and_then(|url| absolute(&decode_entities(&url), base)),
        site_name: first(&["og:site_name", "application-name"]).map(|s| decode_entities(&s)),
        icon: icons.first().and_then(|(_, href)| absolute(&decode_entities(href), base)),
        oembed: oembed.and_then(|href| absolute(&decode_entities(&href), base)),
    }
}

/// Resolves the HTML entities `tl` leaves in an attribute value.
///
/// `pub` because the **canvas** needs it too, not only the fetch. Decoding here and in the
/// importer fixes what arrives *next*; it does nothing for the text already written into the
/// hundreds of cards on boards that are on disk — the user photographed a YouTube card
/// reading `wouldn&#39;t` on a build that had both fixes in it. `vellum_app::draw::card_text`
/// therefore decodes again at paint time, which repairs every existing board with no
/// migration and no write. Idempotent by construction: a decoded string contains no entity
/// for a second pass to find.
///
/// # Why this is here at all
///
/// `tl` is a *parser*, not a decoder: it hands back attribute values byte for byte, so a page
/// whose `og:description` is `Conversions &amp; Swaps` yields those five characters and the
/// card draws them. Caught in a screenshot of `--demo links` against a live page, on a card
/// that had just been given a properly sized title to be read at — the fix that made the text
/// legible is what made the defect legible with it.
///
/// The URLs are decoded too, and there the stakes are higher than tidiness: an `og:image` or
/// an oembed endpoint carrying `&amp;` in its query string is a *different* address, so the
/// request either 400s or fetches the wrong resource.
///
/// **A deliberate near-duplicate.** `vellum_import::pipeline::richtext::decode_entities` does
/// the same job for the clipboard path, and the two are not shared: `vellum-link` is the
/// network crate and must not depend on the importer, and the alternative — a fifth crate for
/// eleven entities, or pulling in a full HTML-entity table — costs more than the repetition.
/// Both cover what the boards in hand actually contain, and both resolve `&amp;` **last** so
/// that `&amp;lt;` does not collapse to `<`.
pub fn decode_entities(text: &str) -> String {
    if !text.contains('&') {
        return text.to_owned();
    }
    /// The entities the boards in hand actually contain.
    const TABLE: &[(&str, char)] = &[
        ("&quot;", '"'),
        ("&#34;", '"'),
        ("&apos;", '\''),
        ("&#39;", '\''),
        ("&lt;", '<'),
        ("&#60;", '<'),
        ("&gt;", '>'),
        ("&#62;", '>'),
        ("&#43;", '+'),
        ("&#61;", '='),
        ("&nbsp;", ' '),
        ("&#160;", ' '),
        ("&amp;", '&'),
        ("&#38;", '&'),
    ];

    // **One left-to-right pass, never a sequence of `replace`s.**
    //
    // The table used to be applied in order with `str::replace`, guarded by a comment saying
    // `&amp;` must come *last* so that `&amp;lt;` — which is the text `&lt;` — does not
    // collapse to a literal `<`. The comment was right and the code did not honour it:
    // `&#38;` sat *after* `&amp;`, so `&amp;#38;` decoded to `&` in two hops when it should
    // have stopped at `&#38;`. Reordering the pair would have fixed that one case and left
    // the hazard, because *any* entity resolving to `&` reopens it.
    //
    // A single pass cannot have the bug at all: output is appended and never re-examined, so
    // an `&` this function produces is not a candidate for the next match. That is a property
    // of the shape rather than of the order, which is what the comment was reaching for.
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        match TABLE.iter().find(|(entity, _)| rest.starts_with(entity)) {
            Some((entity, resolved)) => {
                out.push(*resolved);
                rest = &rest[entity.len()..];
            }
            // Not an entity this table knows. Keep the `&` verbatim and carry on past it —
            // `&` is one byte, so this is always a char boundary.
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Resolves a possibly-relative URL against the page it came from, as a browser does.
///
/// RFC 3986 §5.2's algorithm, with the WHATWG URL standard's allowances for what pages really
/// write. Absolute (`https://cdn/x.png`), protocol-relative (`//cdn/x.png`), root-relative
/// (`/x.png`), relative (`../x.png`, `x.png?v=2`) and query-only (`?v=2`) references all
/// resolve the way a browser resolves them:
///
/// - **The page's own scheme, host and port carry over.** A relative picture on an `http://`
///   page is fetched over `http://`, and one on a page served from port 8080 is fetched from
///   port 8080. `www.` stays where it was. (This used to rebuild every relative address as
///   `https://` + [`host_of`](crate::host_of), which strips the port and `www.`, so a picture on
///   such a page was asked for at an address that was never its own.) A protocol-relative
///   address takes the page's scheme.
/// - `.` and `..` segments are resolved, and never climb above the root.
/// - A backslash is read as a slash. Tabs and newlines inside the value are dropped. A space, a
///   quote, an angle bracket or a character past ASCII is percent-encoded as UTF-8. Each set is
///   the WHATWG one for its part (path, query or fragment), so the result is an address the
///   fetcher can send.
/// - The scheme and the host are lowercased, and a port that is the scheme's default is left
///   out, as a browser writes them.
///
/// **Credentials are never carried**, neither the page's (`https://user:pw@host/…`) nor any in
/// the reference. A card is built from what a public GET returns (`fetch.rs`), and a picture's
/// address is written into the board, which is a shared document. A browser refuses to load a
/// sub-resource whose address carries credentials anyway.
///
/// `None` for anything that cannot be made into an http(s) address: another scheme
/// (`javascript:`, `ftp:`), a host no URL can have, a port that is not one, or a page address
/// that is not http(s) itself. That way a card never stores a URL nothing can fetch. Also
/// `None` for a host past ASCII: that needs IDNA's mapping tables, and the page fetch could not
/// have reached such a host either. A `data:` URL is returned as it is: it is already
/// self-contained.
pub fn absolute(url: &str, base: &str) -> Option<String> {
    let reference = clean(url);
    if reference.is_empty() {
        return None;
    }
    if reference.get(..5).is_some_and(|scheme| scheme.eq_ignore_ascii_case("data:")) {
        return Some(reference);
    }
    let page = page_address(base)?;
    Some(resolve(&reference, &page)?.written())
}

/// The host and port of an http(s) address, as [`absolute`] writes them: the host lowercased,
/// an IPv6 literal kept in its brackets, credentials gone, and the port `None` when it is the
/// scheme's own. `None` for an address [`absolute`] would refuse as a page.
pub(crate) fn host_and_port_of(page: &str) -> Option<(String, Option<u16>)> {
    let address = page_address(page)?;
    Some((address.host, address.port))
}

/// The two schemes a card fetches. They are also the only two the WHATWG rules used here are
/// written for: both are what the standard calls "special".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Scheme {
    Http,
    Https,
}

impl Scheme {
    fn named(name: &str) -> Option<Self> {
        if name.eq_ignore_ascii_case("http") {
            Some(Self::Http)
        } else if name.eq_ignore_ascii_case("https") {
            Some(Self::Https)
        } else {
            None
        }
    }

    const fn name(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Https => "https",
        }
    }

    const fn default_port(self) -> u16 {
        match self {
            Self::Http => 80,
            Self::Https => 443,
        }
    }
}

/// An http(s) address in the parts it will be written from. The host is lowercased and has no
/// credentials. `port` is `None` for the scheme's default. The path starts with `/`.
#[derive(Debug)]
struct Address {
    scheme: Scheme,
    host: String,
    port: Option<u16>,
    path: String,
    query: Option<String>,
    fragment: Option<String>,
}

impl Address {
    /// The address as text, each part percent-encoded with its own WHATWG set.
    fn written(&self) -> String {
        let mut out = format!("{}://{}", self.scheme.name(), self.host);
        if let Some(port) = self.port {
            out.push(':');
            out.push_str(&port.to_string());
        }
        encode_into(&mut out, &self.path, PATH_SET);
        if let Some(query) = &self.query {
            out.push('?');
            encode_into(&mut out, query, QUERY_SET);
        }
        if let Some(fragment) = &self.fragment {
            out.push('#');
            encode_into(&mut out, fragment, FRAGMENT_SET);
        }
        out
    }
}

/// A reference split the way RFC 3986's appendix B splits one, with one WHATWG change for the
/// special schemes: any number of slashes may open an authority (`///cdn/x.png` is `cdn`).
struct Pieces<'a> {
    scheme: Option<&'a str>,
    authority: Option<&'a str>,
    path: &'a str,
    query: Option<&'a str>,
    fragment: Option<&'a str>,
}

fn pieces(reference: &str) -> Pieces<'_> {
    let (rest, fragment) = reference.split_once('#').map_or((reference, None), |(r, f)| (r, Some(f)));
    let (rest, query) = rest.split_once('?').map_or((rest, None), |(r, q)| (r, Some(q)));
    let (scheme, rest) = match rest.split_once(':') {
        Some((scheme, after)) if is_scheme(scheme) => (Some(scheme), after),
        _ => (None, rest),
    };
    let (authority, path) = if rest.starts_with("//") {
        let (authority, path) = authority_and_path(rest);
        (Some(authority), path)
    } else {
        (None, rest)
    };
    Pieces { scheme, authority, path, query, fragment }
}

/// `text` after any leading slashes, cut at the next slash into an authority and a path.
fn authority_and_path(text: &str) -> (&str, &str) {
    let after = text.trim_start_matches('/');
    let end = after.find('/').unwrap_or(after.len());
    after.split_at(end)
}

/// RFC 3986's `scheme`: a letter, then letters, digits, `+`, `-` and `.`.
fn is_scheme(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

/// What the WHATWG parser does to a value before anything else. Leading and trailing controls
/// and spaces go, tabs and newlines anywhere go, and before the query a backslash is a slash
/// (http and https only, which is all this resolves to).
fn clean(text: &str) -> String {
    let text: String =
        text.trim_matches(|c: char| c <= ' ').chars().filter(|c| !matches!(c, '\t' | '\n' | '\r')).collect();
    let cut = text.find(['?', '#']).unwrap_or(text.len());
    let (before, after) = text.split_at(cut);
    if before.contains('\\') { format!("{}{after}", before.replace('\\', "/")) } else { text }
}

/// The page's address as the base to resolve against: http(s), with a host.
fn page_address(base: &str) -> Option<Address> {
    let base = clean(base);
    let mut found = pieces(&base);
    let scheme = Scheme::named(found.scheme?)?;
    if found.authority.is_none() {
        // `https:example.com/x`: a special scheme with its slashes missing still names a host.
        let (authority, path) = authority_and_path(found.path);
        found.authority = Some(authority);
        found.path = path;
    }
    let (host, port) = host_and_port(found.authority?, scheme)?;
    Some(Address {
        scheme,
        host,
        port,
        path: remove_dot_segments(found.path),
        query: found.query.map(str::to_owned),
        fragment: None,
    })
}

/// RFC 3986 §5.2.2, the "transform references" algorithm, over an http(s) base.
fn resolve(reference: &str, base: &Address) -> Option<Address> {
    let mut found = pieces(reference);
    let mut scheme = base.scheme;
    if let Some(name) = found.scheme {
        scheme = Scheme::named(name)?;
        if found.authority.is_none() {
            if scheme == base.scheme {
                // WHATWG: `http:x.png` on an http page is the relative `x.png`.
                found.scheme = None;
            } else {
                // And `https:cdn.example.com/x.png` on an http page names the host anyway.
                let (authority, path) = authority_and_path(found.path);
                found.authority = Some(authority);
                found.path = path;
            }
        }
    }
    let fragment = found.fragment.map(str::to_owned);
    if let Some(authority) = found.authority {
        let (host, port) = host_and_port(authority, scheme)?;
        return Some(Address {
            scheme,
            host,
            port,
            path: remove_dot_segments(found.path),
            query: found.query.map(str::to_owned),
            fragment,
        });
    }
    let (path, query) = if found.path.is_empty() {
        (base.path.clone(), found.query.or(base.query.as_deref()))
    } else if found.path.starts_with('/') {
        (remove_dot_segments(found.path), found.query)
    } else {
        // §5.2.3's merge: the base's path up to its last slash, then the reference.
        let directory = &base.path[..=base.path.rfind('/')?];
        (remove_dot_segments(&format!("{directory}{}", found.path)), found.query)
    };
    Some(Address {
        scheme,
        host: base.host.clone(),
        port: base.port,
        path,
        query: query.map(str::to_owned),
        fragment,
    })
}

/// An authority's host and port, credentials dropped (see [`absolute`]). `None` for a host a
/// URL cannot have or a port that is not one.
fn host_and_port(authority: &str, scheme: Scheme) -> Option<(String, Option<u16>)> {
    let authority = authority.rsplit_once('@').map_or(authority, |(_, host)| host);
    let (host, port) = if let Some(rest) = authority.strip_prefix('[') {
        // An IPv6 literal, `[::1]:8080`: its colons are not the port's.
        let (inside, after) = rest.split_once(']')?;
        if inside.is_empty() || !inside.chars().all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.') {
            return None;
        }
        let port = if after.is_empty() { None } else { Some(after.strip_prefix(':')?) };
        (format!("[{}]", inside.to_ascii_lowercase()), port)
    } else {
        let (host, port) = authority.split_once(':').map_or((authority, None), |(h, p)| (h, Some(p)));
        // The WHATWG forbidden domain code points, and anything past ASCII (see `absolute`).
        let forbidden = |c: char| {
            !c.is_ascii() || c.is_ascii_control() || " #%/:<>?@[\\]^|".contains(c)
        };
        if host.is_empty() || host.chars().any(forbidden) {
            return None;
        }
        (host.to_ascii_lowercase(), port)
    };
    let port = match port {
        None | Some("") => None,
        Some(digits) => {
            if !digits.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let port: u16 = digits.parse().ok()?;
            (port != scheme.default_port()).then_some(port)
        }
    };
    Some((host, port))
}

/// RFC 3986 §5.2.4: `.` segments go, and `..` takes the segment before it, never past the root.
/// The WHATWG spellings `%2e` and `.%2E` count as dots too. The result starts with `/`: an empty
/// path is the root.
fn remove_dot_segments(path: &str) -> String {
    let dots = |segment: &str| match segment.to_ascii_lowercase().as_str() {
        "." | "%2e" => 1,
        ".." | ".%2e" | "%2e." | "%2e%2e" => 2,
        _ => 0,
    };
    let mut kept: Vec<&str> = Vec::new();
    let mut segments = path.strip_prefix('/').unwrap_or(path).split('/').peekable();
    while let Some(segment) = segments.next() {
        let last = segments.peek().is_none();
        match dots(segment) {
            0 => kept.push(segment),
            count => {
                if count == 2 {
                    kept.pop();
                }
                // `a/b/..` is the directory `a/`, so a trailing dot segment leaves its slash.
                if last {
                    kept.push("");
                }
            }
        }
    }
    format!("/{}", kept.join("/"))
}

/// The ASCII characters each part percent-encodes, beyond the C0 controls and everything past
/// `~` that every set encodes. These are the WHATWG path, special-query and fragment sets.
const PATH_SET: &str = " \"#<>?`{}";
const QUERY_SET: &str = " \"#<>'";
const FRAGMENT_SET: &str = " \"<>`";

/// Appends `text` with every byte in `set`, every C0 control and every byte past `~`
/// percent-encoded. A `%` is left alone, so an address that is already encoded is unchanged.
fn encode_into(out: &mut String, text: &str, set: &str) {
    let mut buffer = [0u8; 4];
    for c in text.chars() {
        if c.is_ascii() && !c.is_ascii_control() && !set.contains(c) {
            out.push(c);
            continue;
        }
        for byte in c.encode_utf8(&mut buffer).bytes() {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
}

/// The fields an oEmbed JSON response contributes.
///
/// Hand-parsed rather than through `serde_json`, which this crate does not depend on: the
/// response is a flat object and only three of its keys matter. `provider_name` and `title`
/// are what a video's card shows, and `thumbnail_url` is its poster frame — the one piece a
/// page's own `<head>` often does not carry.
pub fn parse_oembed(json: &str) -> LinkMeta {
    LinkMeta {
        title: json_string(json, "title"),
        site_name: json_string(json, "provider_name"),
        image: json_string(json, "thumbnail_url"),
        ..LinkMeta::default()
    }
}

/// Pulls one string value out of a flat JSON object.
///
/// Deliberately minimal, and it stops at the first match. Escapes are resolved for the two
/// sequences oEmbed responses actually contain — `\/` in URLs and `\"` in titles.
fn json_string(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let start = json.find(&needle)? + needle.len();
    let rest = json[start..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let mut out = String::new();
    let mut chars = rest.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => break,
            '\\' => match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some(escaped) => out.push(escaped),
                None => break,
            },
            other => out.push(other),
        }
    }
    Some(out).filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "https://example.com/products/switch.html";

    /// A fetched page's entities must not reach the canvas.
    ///
    /// Found in a screenshot rather than in a test: `--demo links` fetched a real forum page
    /// and the card drew *"Conversions &amp;amp; Swaps - 5.3 wiring harness"*. `tl` returns
    /// attribute values byte for byte, so every `&amp;`, `&#39;` and `&quot;` on the web was
    /// arriving intact. The importer had been taught this for the clipboard path and the
    /// network path had not — the same fix missing from one of two callers, which is a shape
    /// `CLAUDE.md` records more than once.
    #[test]
    fn a_fetched_pages_entities_are_resolved() {
        let html = r#"<head>
            <meta property="og:title" content="Conversions &amp; Swaps &#8212; LS1TECH">
            <meta property="og:description" content="Mark&#39;s &quot;5.3&quot; harness">
            <meta property="og:site_name" content="LS1TECH &amp; Friends">
        </head>"#;
        let meta = parse(html, BASE);
        assert_eq!(meta.title.as_deref(), Some("Conversions & Swaps &#8212; LS1TECH"));
        assert_eq!(meta.description.as_deref(), Some(r#"Mark's "5.3" harness"#));
        assert_eq!(meta.site_name.as_deref(), Some("LS1TECH & Friends"));
    }

    /// A doubly-escaped entity loses exactly one level, never two.
    ///
    /// `&amp;lt;` is the text `&lt;`, and a decoder that turns it into `<` has invented markup
    /// the page did not contain. The sequential-`replace` version got this right for `&amp;`
    /// and wrong for `&#38;`, which sat after it in the table — so `&amp;#38;` decoded twice.
    /// A single left-to-right pass cannot: what it appends is never re-examined.
    #[test]
    fn a_doubly_escaped_entity_loses_exactly_one_level() {
        let title = |content: &str| {
            let html = format!(r#"<head><meta property="og:title" content="{content}"></head>"#);
            parse(&html, BASE).title
        };
        assert_eq!(title("a &amp;lt; b").as_deref(), Some("a &lt; b"));
        assert_eq!(title("a &amp;#38; b").as_deref(), Some("a &#38; b"), "the pair that failed");
        assert_eq!(title("&amp;amp;").as_deref(), Some("&amp;"));
    }

    /// An `&` that begins nothing survives, and so does the text around it.
    #[test]
    fn a_bare_ampersand_is_left_alone() {
        let title = |content: &str| {
            let html = format!(r#"<head><meta property="og:title" content="{content}"></head>"#);
            parse(&html, BASE).title
        };
        assert_eq!(title("Tom &amp; Jerry &amp; Co").as_deref(), Some("Tom & Jerry & Co"));
        assert_eq!(title("R&D and Q&A").as_deref(), Some("R&D and Q&A"));
        assert_eq!(title("trailing &").as_deref(), Some("trailing &"));
        // Multibyte either side of the entity: the pass slices only at `&` and at a known
        // entity's own length, both of which are boundaries.
        assert_eq!(title("汽车 &amp; 排气管").as_deref(), Some("汽车 & 排气管"));
    }

    #[test]
    fn opengraph_is_read_in_full() {
        let html = r#"
            <html><head>
              <title>Ignored when og:title is present</title>
              <meta property="og:title" content="Widget Pro 2.0 Mechanical">
              <meta property="og:description" content="Tip: the Model 33 is for low-profile boards.">
              <meta property="og:image" content="https://cdn.example.com/ks33.jpg">
              <meta property="og:site_name" content="Widget Co">
              <link rel="icon" sizes="32x32" href="/static/favicon-32.png">
            </head><body></body></html>"#;
        let meta = parse(html, BASE);
        assert_eq!(meta.title.as_deref(), Some("Widget Pro 2.0 Mechanical"));
        assert_eq!(meta.description.as_deref(), Some("Tip: the Model 33 is for low-profile boards."));
        assert_eq!(meta.image.as_deref(), Some("https://cdn.example.com/ks33.jpg"));
        assert_eq!(meta.site_name.as_deref(), Some("Widget Co"));
        assert_eq!(meta.icon.as_deref(), Some("https://example.com/static/favicon-32.png"));
        assert!(!meta.is_empty());
    }

    /// The fallback chain, one rung at a time. A page with only a `<title>` is still a card.
    #[test]
    fn each_field_falls_back_in_order() {
        let twitter = parse(
            r#"<head><meta name="twitter:title" content="From Twitter">
               <meta name="twitter:description" content="Blurb">
               <meta name="twitter:image" content="https://cdn/x.png"></head>"#,
            BASE,
        );
        assert_eq!(twitter.title.as_deref(), Some("From Twitter"));
        assert_eq!(twitter.description.as_deref(), Some("Blurb"));
        assert_eq!(twitter.image.as_deref(), Some("https://cdn/x.png"));

        let plain = parse(
            r#"<head><title>  Just a title  </title>
               <meta name="description" content="Plain description"></head>"#,
            BASE,
        );
        assert_eq!(plain.title.as_deref(), Some("Just a title"), "and trimmed");
        assert_eq!(plain.description.as_deref(), Some("Plain description"));
        assert_eq!(plain.image, None, "no image is better than a guessed one");
    }

    /// OpenGraph wins over Twitter, which wins over the document title.
    #[test]
    fn the_richer_source_wins() {
        let html = r#"<head><title>Third</title>
            <meta name="twitter:title" content="Second">
            <meta property="og:title" content="First"></head>"#;
        assert_eq!(parse(html, BASE).title.as_deref(), Some("First"));
    }

    #[test]
    fn relative_image_urls_are_resolved_against_the_page() {
        let root = parse(r#"<head><meta property="og:image" content="/img/a.png"></head>"#, BASE);
        assert_eq!(root.image.as_deref(), Some("https://example.com/img/a.png"));

        let dir = parse(r#"<head><meta property="og:image" content="a.png"></head>"#, BASE);
        assert_eq!(dir.image.as_deref(), Some("https://example.com/products/a.png"));

        let scheme_less =
            parse(r#"<head><meta property="og:image" content="//cdn.example.com/a.png"></head>"#, BASE);
        assert_eq!(scheme_less.image.as_deref(), Some("https://cdn.example.com/a.png"));

        let inline = parse(r#"<head><meta property="og:image" content="data:image/gif;base64,R0lGOD"></head>"#, BASE);
        assert_eq!(inline.image.as_deref(), Some("data:image/gif;base64,R0lGOD"));
    }

    /// A relative picture is on the page's own origin. The old rule rebuilt every one as
    /// `https://` + the bare host, so a picture on an `http://` page, on a page with a port,
    /// or on a `www.`-only site was asked for somewhere it never was.
    #[test]
    fn a_relative_picture_is_on_the_pages_own_scheme_host_and_port() {
        let cases = [
            ("http://example.com/products/switch.html", "/img/a.png", "http://example.com/img/a.png"),
            ("http://example.com/products/switch.html", "a.png", "http://example.com/products/a.png"),
            ("http://example.com/products/switch.html", "//cdn.example.com/a.png", "http://cdn.example.com/a.png"),
            ("https://shop.example.com:8443/p/x.html", "/a.png", "https://shop.example.com:8443/a.png"),
            ("https://shop.example.com:8443/p/x.html", "a.png", "https://shop.example.com:8443/p/a.png"),
            // Another host does not inherit the page's port.
            ("https://shop.example.com:8443/p/x.html", "//cdn.example.com/a.png", "https://cdn.example.com/a.png"),
            ("http://192.168.1.20:8080/", "icon.png", "http://192.168.1.20:8080/icon.png"),
            ("http://[::1]:3000/a/b", "/c.png", "http://[::1]:3000/c.png"),
            ("http://localhost:5173/board", "pic.png", "http://localhost:5173/pic.png"),
            ("https://www.example.com/a", "/b.png", "https://www.example.com/b.png"),
            // Credentials are not carried; a default port is not written.
            ("https://user:pw@intranet.example.com/a", "/b.png", "https://intranet.example.com/b.png"),
            ("http://example.com:80/a", "/b.png", "http://example.com/b.png"),
            ("https://Example.COM:443/", "x.png", "https://example.com/x.png"),
        ];
        for (page, reference, expected) in cases {
            assert_eq!(absolute(reference, page).as_deref(), Some(expected), "{reference} on {page}");
        }
        let html = r#"<head><meta property="og:image" content="/cover.png">
            <link rel="icon" href="favicon.png"></head>"#;
        let meta = parse(html, "http://127.0.0.1:8080/blog/post");
        assert_eq!(meta.image.as_deref(), Some("http://127.0.0.1:8080/cover.png"));
        assert_eq!(meta.icon.as_deref(), Some("http://127.0.0.1:8080/blog/favicon.png"));
    }

    /// RFC 3986 §5.4's own examples, normal and abnormal, over its own base. Where they part
    /// from the RFC it is the browser's way and says so: `//g` is written with its root path,
    /// and `g:h` is not an address a card can fetch.
    #[test]
    fn references_resolve_as_rfc_3986_resolves_them() {
        const BASE: &str = "http://a/b/c/d;p?q";
        let cases = [
            ("g", "http://a/b/c/g"),
            ("./g", "http://a/b/c/g"),
            ("g/", "http://a/b/c/g/"),
            ("/g", "http://a/g"),
            ("//g", "http://g/"),
            ("?y", "http://a/b/c/d;p?y"),
            ("g?y", "http://a/b/c/g?y"),
            ("#s", "http://a/b/c/d;p?q#s"),
            ("g#s", "http://a/b/c/g#s"),
            ("g?y#s", "http://a/b/c/g?y#s"),
            (";x", "http://a/b/c/;x"),
            ("g;x", "http://a/b/c/g;x"),
            ("g;x?y#s", "http://a/b/c/g;x?y#s"),
            (".", "http://a/b/c/"),
            ("./", "http://a/b/c/"),
            ("..", "http://a/b/"),
            ("../", "http://a/b/"),
            ("../g", "http://a/b/g"),
            ("../..", "http://a/"),
            ("../../", "http://a/"),
            ("../../g", "http://a/g"),
            ("../../../g", "http://a/g"),
            ("../../../../g", "http://a/g"),
            ("/./g", "http://a/g"),
            ("/../g", "http://a/g"),
            ("g.", "http://a/b/c/g."),
            (".g", "http://a/b/c/.g"),
            ("g..", "http://a/b/c/g.."),
            ("..g", "http://a/b/c/..g"),
            ("./../g", "http://a/b/g"),
            ("./g/.", "http://a/b/c/g/"),
            ("g/./h", "http://a/b/c/g/h"),
            ("g/../h", "http://a/b/c/h"),
            ("g;x=1/./y", "http://a/b/c/g;x=1/y"),
            ("g;x=1/../y", "http://a/b/c/y"),
            ("g?y/./x", "http://a/b/c/g?y/./x"),
            ("g?y/../x", "http://a/b/c/g?y/../x"),
            ("g#s/./x", "http://a/b/c/g#s/./x"),
            ("g#s/../x", "http://a/b/c/g#s/../x"),
            // §5.4.2's "for backward compatibility" reading, which is the browsers'.
            ("http:g", "http://a/b/c/g"),
        ];
        for (reference, expected) in cases {
            assert_eq!(absolute(reference, BASE).as_deref(), Some(expected), "{reference}");
        }
        assert_eq!(absolute("g:h", BASE), None);
    }

    /// What pages really write, read as a browser reads it.
    #[test]
    fn what_a_browser_forgives_in_an_address_is_forgiven() {
        const PAGE: &str = "http://example.com/a/page.html";
        let cases = [
            ("\\img\\a.png", "http://example.com/img/a.png"),
            ("  /img/a.png\n", "http://example.com/img/a.png"),
            ("/im\tg/a\n.png", "http://example.com/img/a.png"),
            ("/images/my photo ü.png", "http://example.com/images/my%20photo%20%C3%BC.png"),
            ("çizim.png?v=1 2&t='x'", "http://example.com/a/%C3%A7izim.png?v=1%202&t=%27x%27"),
            ("/already%20encoded.png", "http://example.com/already%20encoded.png"),
            ("/a<b>`c`{d}.png", "http://example.com/a%3Cb%3E%60c%60%7Bd%7D.png"),
            ("/a.png#frag ment", "http://example.com/a.png#frag%20ment"),
            ("/x/%2e%2E/y.png", "http://example.com/y.png"),
            ("HTTPS://CDN.Example.com/A.png", "https://cdn.example.com/A.png"),
            ("///cdn.example.com/a.png", "http://cdn.example.com/a.png"),
            ("https:cdn.example.com/a.png", "https://cdn.example.com/a.png"),
            ("http://cdn.example.com", "http://cdn.example.com/"),
            ("http://cdn.example.com:/a.png", "http://cdn.example.com/a.png"),
            ("http://cdn.example.com:0080/a.png", "http://cdn.example.com/a.png"),
            // Backslashes are slashes before the query only.
            ("/a.png?path=c:\\x", "http://example.com/a.png?path=c:\\x"),
        ];
        for (reference, expected) in cases {
            assert_eq!(absolute(reference, PAGE).as_deref(), Some(expected), "{reference:?}");
        }
    }

    /// `None` rather than an address nothing can fetch.
    #[test]
    fn what_cannot_be_fetched_is_refused() {
        const PAGE: &str = "https://example.com/a/page.html";
        for reference in [
            "",
            "   ",
            "javascript:alert(1)",
            "JavaScript:alert(1)",
            "ftp://example.com/a.png",
            "mailto:someone@example.com",
            "file:///etc/passwd",
            "img:1.png",
            "http://exa mple.com/a.png",
            "http://bücher.example/a.png",
            "http://example.com:99999/a.png",
            "http://example.com:8o/a.png",
            "http:///",
            "http://[zz]/a.png",
            "http://[::1/a.png",
        ] {
            assert_eq!(absolute(reference, PAGE), None, "{reference:?}");
        }
        for page in ["file:///home/me/page.html", "not a url", "", "/relative/page.html", "ftp://example.com/x"] {
            assert_eq!(absolute("/a.png", page), None, "a page at {page:?}");
            assert_eq!(absolute("a.png", page), None, "a page at {page:?}");
        }
        // An absolute picture address needs no page to be resolved against, except a usable one.
        assert_eq!(absolute("data:image/png;base64,AAAA", "not a url").as_deref(), Some("data:image/png;base64,AAAA"));
    }

    /// A page's `<base href>` moves its relative addresses, as it does in a browser. Only the
    /// first one counts, and one that is not http(s) is ignored.
    #[test]
    fn a_pages_base_element_moves_its_relative_addresses() {
        let page = "http://example.com:8080/blog/post.html";
        let tags = r#"<meta property="og:image" content="img/a.png"><link rel="icon" href="/i.png">"#;
        let with = |base: &str| parse(&format!("<head>{base}{tags}</head>"), page);

        let elsewhere = with(r#"<base href="https://static.example.com/assets/"><base href="/ignored/">"#);
        assert_eq!(elsewhere.image.as_deref(), Some("https://static.example.com/assets/img/a.png"));
        assert_eq!(elsewhere.icon.as_deref(), Some("https://static.example.com/i.png"));

        let relative = with(r#"<base target="_blank"><base href="/v2/">"#);
        assert_eq!(relative.image.as_deref(), Some("http://example.com:8080/v2/img/a.png"));

        for ignored in [r#"<base href="javascript:void(0)">"#, r#"<base href="data:text/html,x">"#, "<base>"] {
            assert_eq!(with(ignored).image.as_deref(), Some("http://example.com:8080/blog/img/a.png"), "{ignored}");
        }
    }

    /// Every address this writes is one the fetcher's HTTP stack will send. `ureq` parses an
    /// address as an `http::Uri`, which refuses a raw space, quote or angle bracket.
    #[cfg(feature = "net")]
    #[test]
    fn every_resolved_address_is_one_the_fetcher_can_send() {
        let page = "http://example.com:8080/a/b.html?x=1";
        for reference in [
            "/images/my photo ü.png",
            "çizim.png?v=1 2&t='x'\"y\"<z>",
            "/a<b>`c`{d}|e^f.png#frag ment\"",
            "../../x.png",
            "?only=query",
            "#only-fragment",
            "//cdn.example.com/a b.png",
            "https://[::1]:9000/x.png",
        ] {
            let address = absolute(reference, page).unwrap_or_else(|| panic!("{reference:?} resolved to nothing"));
            let uri: ureq::http::Uri =
                address.parse().unwrap_or_else(|error| panic!("{address} will not parse: {error}"));
            assert!(matches!(uri.scheme_str(), Some("http" | "https")), "{address}");
        }
    }

    /// The largest declared icon, because a card scales one down and cannot scale one up.
    #[test]
    fn the_biggest_declared_icon_wins() {
        let html = r#"<head>
            <link rel="icon" sizes="16x16" href="/small.png">
            <link rel="apple-touch-icon" sizes="180x180" href="/big.png">
            <link rel="icon" href="/unsized.png"></head>"#;
        assert_eq!(parse(html, BASE).icon.as_deref(), Some("https://example.com/big.png"));
    }

    #[test]
    fn an_oembed_discovery_link_is_picked_up() {
        let html = r#"<head><link rel="alternate" type="application/json+oembed"
            href="https://www.youtube.com/oembed?url=x&amp;format=json"></head>"#;
        let found = parse(html, BASE).oembed.expect("a discovery link");
        assert!(found.starts_with("https://www.youtube.com/oembed?url=x"), "{found}");
    }

    #[test]
    fn a_page_with_no_metadata_yields_nothing_rather_than_blanks() {
        let meta = parse("<html><body><p>hello</p></body></html>", BASE);
        assert!(meta.is_empty());
        assert!(parse("", BASE).is_empty());
        // Malformed markup must not panic. Nothing is asserted about *what* it yields —
        // `tl` is lenient and may recover a tag or none — only that it returns.
        let _ = parse("<<< not html >>>", BASE);
        let _ = parse("<meta property=\"og:title\" content=", BASE);
    }

    /// oEmbed is where a video's poster frame comes from — a `<head>` often has no `og:image`
    /// for one.
    #[test]
    fn oembed_json_gives_the_title_provider_and_poster() {
        let json = r#"{"title":"I Built a Macropad With a Haptic Wheel!",
            "provider_name":"YouTube","provider_url":"https:\/\/www.youtube.com\/",
            "thumbnail_url":"https:\/\/i.ytimg.com\/vi\/abc\/hqdefault.jpg",
            "html":"<iframe ...>"}"#;
        let meta = parse_oembed(json);
        assert_eq!(meta.title.as_deref(), Some("I Built a Macropad With a Haptic Wheel!"));
        assert_eq!(meta.site_name.as_deref(), Some("YouTube"));
        assert_eq!(
            meta.image.as_deref(),
            Some("https://i.ytimg.com/vi/abc/hqdefault.jpg"),
            "the escaped slashes in a JSON URL are resolved"
        );
    }

    #[test]
    fn oembed_parsing_survives_a_response_missing_every_key() {
        assert!(parse_oembed("{}").is_empty());
        assert!(parse_oembed("not json at all").is_empty());
        assert!(parse_oembed(r#"{"title":""}"#).is_empty(), "an empty title is no title");
    }
}
