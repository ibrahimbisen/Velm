//! Content search across boards.
//!
//! ```text
//! GET /api/v1/search?q=<text>&limit=<1..200, default 50>
//!   -> {"results":[{"board","title","item","kind","where","excerpt","frame","x","y","w","h"}],
//!       "searched":<boards searched>,"partial":<bool>}
//! ```
//!
//! The browser's find bar searches the one board it has open (`vellum-web`'s `find.rs`). This
//! is the same search over every board the caller may open, for the library's "inside boards"
//! results and the tab's "All boards" find — and it is **the same search**, not a second one:
//!
//! - one index document per label from `vellum_words::of` (the crate `vellum-project`
//!   re-exports as `words`, so the tab reads the same function), so a word in a table cell, a
//!   kanban card or a mind-map node is found, and a phrase cannot match across the seam between
//!   two labels;
//! - `Matching::interactive()` first, and `Matching::forgiving()` only when that finds nothing
//!   at all, across every board at once;
//! - one hit per item, best first by `vellum_search`'s total order, with board order (most
//!   recently changed first) breaking ties between boards;
//! - `where` is the kind's name and the frame the item sits on, "Sticky note in Engine bay".
//!
//! `item` is the document's `ItemId` (`42@7`), which is stable across loads, so the tab can
//! open `?board=<id>&item=<ItemId>&find=<q>` and land on it. `x`, `y`, `w`, `h` are the item's
//! world rectangle as the projection computes it from its placement (`null` for a connector,
//! whose extent is its route), so a caller can frame a hit without loading the board.
//!
//! # The cache
//!
//! Each board's index is kept in memory between queries and rebuilt only when the board's
//! library entry changes — its modified time (milliseconds, rewritten by every save that
//! writes), item count or title. So a query loads only the boards that changed since the last
//! one. Building is bounded by [`BUILD_BUDGET`] per request; past it the answer says
//! `"partial":true` and the next query carries on warming. Trashed boards, boards deleted for
//! good and boards the caller may not open are left out.
//!
//! The board lock is taken once per board loaded, never across the whole search, so a search
//! that warms fifty boards does not hold up a tab's sync for its whole length.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::net::TcpStream;
use std::time::{Duration, Instant, SystemTime};

use vellum_doc::{Board, Item as DocItem, ItemId, ItemKind, Placement};
use vellum_search::{Colour, Index, Item, Matching, Query};
use vellum_store::{BoardDb, BoardIndex, list_boards};

use crate::serve::{Server, json_string, percent_decode, respond};

pub(crate) const PATH: &str = "/api/v1/search";

const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 200;
/// A query longer than this is not something a person typed.
const MAX_QUERY_CHARS: usize = 256;

// The find bar's own bounds (`vellum-web/src/find.rs`), so a board is indexed the same way in
// both places.
const MAX_INDEXED_ITEMS: usize = 20_000;
const MAX_LABELS_PER_ITEM: usize = 512;
const MAX_LABEL_CHARS: usize = 1_024;
const OVERSAMPLE: usize = 4;
const MAX_RAW_HITS: usize = 2_000;
const MAX_ANCESTOR_HOPS: usize = 16;
const FRAME_NAME_CHARS: usize = 40;

/// How long one request may spend loading boards into the cache before it answers with what
/// it has.
const BUILD_BUDGET: Duration = Duration::from_secs(5);

/// The board id given to each per-board index; the index is per board, so it is a constant.
const BOARD: &str = "board";

/// Every board's index, kept between queries. Lives in `Server::search`.
#[derive(Default)]
pub(crate) struct Cache {
    boards: HashMap<String, Indexed>,
}

/// What decides whether a cached index is still the board's: its library entry.
type Version = (SystemTime, u64, String);

struct Indexed {
    version: Version,
    index: Index,
    /// Index document position → which entry of `items` it belongs to.
    docs: Vec<usize>,
    items: Vec<Found>,
    truncated: bool,
}

/// One item, as a result row describes it.
struct Found {
    item: String,
    kind: &'static str,
    where_: String,
    frame: Option<String>,
    rect: Option<[f64; 4]>,
}

/// One hit, before the boards' answers are merged.
struct Candidate<'a> {
    score: vellum_search::Score,
    board_rank: usize,
    rank: usize,
    board: &'a BoardIndex,
    id: &'a str,
    slot: usize,
    excerpt: String,
}

/// `GET /api/v1/search`.
pub(crate) fn handle(
    server: &Server,
    query: &str,
    caller: Option<&crate::accounts::Caller>,
    stream: &TcpStream,
) -> anyhow::Result<()> {
    let origin = server.origin();
    // ⚠ `+` is a space **here**, unlike everywhere else `serve::percent_decode` reads: this is
    // free text, and a browser's `URLSearchParams` — the obvious way to build this query —
    // writes a space as `+` and a plus as `%2B`. `encodeURIComponent` never writes a bare `+`,
    // so both encoders decode right; only a hand-typed `+` meaning plus does not.
    let text =
        param(query, "q").map(|raw| percent_decode(&raw.replace('+', " "))).unwrap_or_default();
    let limit = match param(query, "limit") {
        None => DEFAULT_LIMIT,
        Some(raw) => match raw.parse::<usize>() {
            Ok(n) if n >= 1 => n.min(MAX_LIMIT),
            _ => {
                let why = b"limit must be a number from 1 to 200\n";
                return respond(stream, 400, "text/plain", why, origin);
            }
        },
    };
    if text.chars().count() > MAX_QUERY_CHARS {
        return respond(stream, 400, "text/plain", b"that search is too long\n", origin);
    }
    if text.trim().is_empty() {
        let body = b"{\"results\":[],\"searched\":0,\"partial\":false}";
        return respond(stream, 200, "application/json", body, origin);
    }

    let data = &server.config.data;
    let hidden: BTreeSet<String> = {
        let mut hidden = crate::library_api::purged(data);
        hidden.extend(crate::library_api::trashed(data));
        hidden
    };
    let listed = {
        let _guard = server.boards.lock().map_err(|_| anyhow::anyhow!("board lock poisoned"))?;
        list_boards(data).unwrap_or_default()
    };
    let on_disk: HashSet<String> = listed
        .iter()
        .filter_map(|index| crate::library_api::stem_of(&index.path).map(str::to_owned))
        .collect();
    let visible: Vec<(String, BoardIndex)> = listed
        .into_iter()
        .filter_map(|index| {
            let id = crate::library_api::stem_of(&index.path)?.to_owned();
            let shown = !hidden.contains(&id) && crate::accounts::may_see(server, &id, caller);
            shown.then_some((id, index))
        })
        .collect();

    let mut cache = server.search.lock().map_err(|_| anyhow::anyhow!("search lock poisoned"))?;
    let mut partial = false;
    let began = Instant::now();
    for (id, index) in &visible {
        let version: Version = (index.modified, index.item_count, index.title.clone());
        if cache.boards.get(id).is_some_and(|entry| entry.version == version) {
            continue;
        }
        if began.elapsed() > BUILD_BUDGET {
            partial = true;
            continue;
        }
        let loaded = {
            let _guard =
                server.boards.lock().map_err(|_| anyhow::anyhow!("board lock poisoned"))?;
            BoardDb::open_existing(&index.path).and_then(|mut db| db.load())
        };
        match loaded {
            Ok(Some(board)) => match build(&board) {
                Ok(entry) => {
                    cache.boards.insert(id.clone(), Indexed { version, ..entry });
                }
                Err(error) => {
                    elog!("velmd: search: {} could not be indexed: {error:#}", short(id));
                    partial = true;
                }
            },
            Ok(None) => {
                cache.boards.remove(id);
            }
            Err(error) => {
                elog!("velmd: search: {} could not be loaded: {error:#}", short(id));
                partial = true;
            }
        }
    }
    // A board that is no longer on disk, or was deleted for good, leaves the cache. A trashed
    // one, or one this caller may not open, stays: it is somebody's board still, and restoring
    // one from Recently deleted is a click away.
    let purged = crate::library_api::purged(data);
    cache.boards.retain(|id, _| on_disk.contains(id) && !purged.contains(id));

    let searched = visible.iter().filter(|(id, _)| cache.boards.contains_key(id)).count();
    partial |=
        visible.iter().any(|(id, _)| cache.boards.get(id).is_some_and(|entry| entry.truncated));

    let ask = limit.saturating_mul(OVERSAMPLE).min(MAX_RAW_HITS);
    let parsed = Query::parse(&text).with_limit(ask);
    let mut found = candidates(&cache, &visible, &parsed);
    if found.is_empty() {
        found = candidates(&cache, &visible, &parsed.with_matching(Matching::forgiving()));
    }
    found.sort_by(|a, b| {
        a.score.cmp(&b.score).then(a.board_rank.cmp(&b.board_rank)).then(a.rank.cmp(&b.rank))
    });

    let mut rows = Vec::new();
    let mut seen: HashSet<(&str, usize)> = HashSet::new();
    for hit in found {
        if rows.len() >= limit {
            break;
        }
        if !seen.insert((hit.id, hit.slot)) {
            continue;
        }
        let Some(entry) = cache.boards.get(hit.id) else { continue };
        let Some(item) = entry.items.get(hit.slot) else { continue };
        rows.push(row(hit.id, hit.board, item, &hit.excerpt));
    }
    let body = format!(
        "{{\"results\":[{}],\"searched\":{searched},\"partial\":{partial}}}",
        rows.join(",")
    );
    respond(stream, 200, "application/json", body.as_bytes(), origin)
}

/// Every board's hits for `query`, unmerged.
fn candidates<'a>(
    cache: &Cache,
    visible: &'a [(String, BoardIndex)],
    query: &Query,
) -> Vec<Candidate<'a>> {
    let mut out = Vec::new();
    for (board_rank, (id, index)) in visible.iter().enumerate() {
        let Some(entry) = cache.boards.get(id) else { continue };
        for (rank, hit) in entry.index.search(query).into_iter().enumerate() {
            let Ok(doc) = hit.item.parse::<usize>() else { continue };
            let Some(&slot) = entry.docs.get(doc) else { continue };
            out.push(Candidate {
                score: hit.score,
                board_rank,
                rank,
                board: index,
                id,
                slot,
                excerpt: hit.snippet.render("", ""),
            });
        }
    }
    out
}

/// One result, as JSON.
fn row(id: &str, board: &BoardIndex, item: &Found, excerpt: &str) -> String {
    let excerpt = if excerpt.trim().is_empty() { item.where_.as_str() } else { excerpt };
    let frame = item.frame.as_deref().map_or_else(|| "null".to_owned(), json_string);
    let number = |n: f64| if n.is_finite() { format!("{n}") } else { "null".to_owned() };
    let [x, y, w, h] = match item.rect {
        Some([x, y, w, h]) => [number(x), number(y), number(w), number(h)],
        None => std::array::from_fn(|_| "null".to_owned()),
    };
    format!(
        "{{\"board\":{},\"title\":{},\"item\":{},\"kind\":{},\"where\":{},\"excerpt\":{},\
         \"frame\":{frame},\"x\":{x},\"y\":{y},\"w\":{w},\"h\":{h}}}",
        json_string(id),
        json_string(&board.title),
        json_string(&item.item),
        json_string(item.kind),
        json_string(&item.where_),
        json_string(excerpt),
    )
}

/// One board's index, built the way the find bar builds it.
fn build(board: &Board) -> anyhow::Result<Indexed> {
    let all = board.items()?;
    let by_id: HashMap<ItemId, &DocItem> = all.iter().map(|item| (item.id, item)).collect();

    let mut documents = Vec::new();
    let mut docs = Vec::new();
    let mut items = Vec::new();
    let mut truncated = false;
    for item in &all {
        if items.len() >= MAX_INDEXED_ITEMS {
            truncated = true;
            break;
        }
        let slot = items.len();
        let (where_, frame) = describe(item, &by_id);
        items.push(Found {
            item: item.id.to_string(),
            kind: item.kind.tag(),
            where_,
            frame,
            rect: bounds(item),
        });

        let facet = kind_tag(&item.kind);
        let colour = colour_of(&item.kind, &item.style);
        let mut wrote = false;
        for label in vellum_words::of(&item.kind).into_iter().take(MAX_LABELS_PER_ITEM) {
            let text = clip(&label, MAX_LABEL_CHARS);
            if text.trim().is_empty() {
                continue;
            }
            documents.push(document(&mut docs, slot, facet, text, colour));
            wrote = true;
        }
        if !wrote {
            // A wordless item is still findable by its kind and colour: "all yellow stickies".
            documents.push(document(&mut docs, slot, facet, String::new(), colour));
        }
    }
    Ok(Indexed {
        version: (SystemTime::UNIX_EPOCH, 0, String::new()),
        index: Index::build(documents),
        docs,
        items,
        truncated,
    })
}

/// Pushes one document and records which item it belongs to; its id is its position.
fn document(
    docs: &mut Vec<usize>,
    slot: usize,
    kind: &str,
    text: String,
    colour: Option<Colour>,
) -> Item {
    let doc = docs.len();
    docs.push(slot);
    let item = Item::new(BOARD, doc.to_string(), kind, text);
    match colour {
        Some(colour) => item.with_colour(colour),
        None => item,
    }
}

/// The kind word a query can ask for ("stickies", "frames"): the find bar's own tags.
///
/// ⚠ Exhaustive on purpose, as in `find.rs`: a new `ItemKind` must stop the build here rather
/// than be filed under something it is not.
fn kind_tag(kind: &ItemKind) -> &'static str {
    match kind {
        ItemKind::Sticky { .. } => "sticky",
        ItemKind::Text { .. } => "text",
        ItemKind::Ink { .. } => "ink",
        ItemKind::Image { .. } => "image",
        ItemKind::LinkPreview { .. } => "link",
        ItemKind::Embed { .. } => "embed",
        ItemKind::Connector { .. } => "connector",
        ItemKind::Frame { .. } => "frame",
        ItemKind::Shape { .. } => "shape",
        ItemKind::Table { .. } => "table",
        ItemKind::Chart { .. } => "chart",
        ItemKind::MindMap { .. } => "mindmap",
        ItemKind::Kanban { .. } => "kanban",
        ItemKind::Group => "group",
        ItemKind::Agent { .. } => "agent",
        ItemKind::FileTree { .. } => "filetree",
        ItemKind::AgentNote { .. } => "note",
        ItemKind::Browser { .. } => "browser",
        ItemKind::Document { .. } => "document",
    }
}

/// What a result row calls the kind, in the words the find bar uses.
fn kind_name(kind: &ItemKind) -> &'static str {
    match kind {
        ItemKind::Sticky { .. } => "Sticky note",
        ItemKind::Text { .. } => "Text",
        ItemKind::Ink { .. } => "Pen stroke",
        ItemKind::Image { .. } => "Image",
        ItemKind::LinkPreview { .. } => "Link card",
        ItemKind::Embed { .. } => "Embed",
        ItemKind::Connector { .. } => "Connector",
        ItemKind::Frame { .. } => "Frame",
        ItemKind::Shape { .. } => "Shape",
        ItemKind::Table { .. } => "Table",
        ItemKind::Chart { .. } => "Chart",
        ItemKind::MindMap { .. } => "Mind map",
        ItemKind::Kanban { .. } => "Kanban board",
        ItemKind::Group => "Group",
        ItemKind::Agent { .. } => "Agent",
        ItemKind::FileTree { .. } => "File tree",
        ItemKind::AgentNote { .. } => "Note",
        ItemKind::Browser { .. } => "Browser",
        ItemKind::Document { .. } => "Document",
    }
}

/// The colour an item is filed under: a sticky's own, else its fill. Alpha is dropped.
fn colour_of(kind: &ItemKind, style: &vellum_doc::Style) -> Option<Colour> {
    let colour = match kind {
        ItemKind::Sticky { background, .. } => background.or(style.fill),
        _ => style.fill,
    }?;
    Some(Colour::from_rgb(colour.r, colour.g, colour.b))
}

/// `text`, cut to at most `limit` characters — never bytes.
fn clip(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    text.chars().take(limit).collect()
}

/// The kind's name and the frame the item sits on, if it sits on one.
fn describe(item: &DocItem, by_id: &HashMap<ItemId, &DocItem>) -> (String, Option<String>) {
    let name = kind_name(&item.kind);
    let mut parent = item.parent;
    for _ in 0..MAX_ANCESTOR_HOPS {
        let Some(at) = parent else { break };
        let Some(ancestor) = by_id.get(&at) else { break };
        if let ItemKind::Frame { title, .. } = &ancestor.kind {
            let title = clip(title.to_plain().trim(), FRAME_NAME_CHARS);
            if !title.is_empty() {
                return (format!("{name} in {title}"), Some(title));
            }
            break;
        }
        parent = ancestor.parent;
    }
    (name.to_owned(), None)
}

/// The item's world rectangle, `[x, y, w, h]`, as `vellum-project` derives it from the
/// placement: centred on `(x, y)`, scaled, and the enclosing box when rotated; a stroke is
/// half its thickness wider. A connector has no rectangle of its own — its extent is its
/// route, which needs the router — so it has none here.
fn bounds(item: &DocItem) -> Option<[f64; 4]> {
    let inflate = match &item.kind {
        ItemKind::Connector { .. } => return None,
        ItemKind::Ink { thickness, .. } => (thickness * item.placement.scale).max(0.0) / 2.0,
        _ => 0.0,
    };
    let (half_w, half_h) = half_extent(&item.placement);
    let (half_w, half_h) = (half_w + inflate, half_h + inflate);
    Some([item.placement.x - half_w, item.placement.y - half_h, half_w * 2.0, half_h * 2.0])
}

fn half_extent(placement: &Placement) -> (f64, f64) {
    let (width, height) = placement.scaled_size();
    if placement.rotation == 0.0 {
        return (width / 2.0, height / 2.0);
    }
    let (sin, cos) = placement.rotation.to_radians().sin_cos();
    ((width * cos.abs() + height * sin.abs()) / 2.0, (width * sin.abs() + height * cos.abs()) / 2.0)
}

/// The raw value of `name` in a query string.
fn param<'a>(query: &'a str, name: &str) -> Option<&'a str> {
    query.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=')?;
        (key == name).then_some(value)
    })
}

fn short(id: &str) -> String {
    crate::serve::printable(&id.chars().take(64).collect::<String>())
}

#[cfg(test)]
mod tests {
    use super::*;
    use vellum_doc::{NewItem, StyledText};

    fn sticky(text: &str, x: f64) -> NewItem {
        NewItem::new(
            ItemKind::Sticky { text: StyledText::plain(text), background: None },
            Placement::new(x, 0.0, 200.0, 100.0),
        )
    }

    fn hits(entry: &Indexed, query: &str) -> Vec<String> {
        let parsed = Query::parse(query).with_limit(50);
        let mut out = Vec::new();
        for hit in entry.index.search(&parsed) {
            let slot = entry.docs[hit.item.parse::<usize>().unwrap()];
            let item = &entry.items[slot];
            if !out.contains(&item.where_) {
                out.push(item.where_.clone());
            }
        }
        out
    }

    #[test]
    fn a_word_on_a_board_is_found_and_described_by_its_frame() {
        let mut board = Board::new();
        let frame = board
            .add(NewItem::new(
                ItemKind::Frame {
                    title: StyledText::plain("Engine bay"),
                    order: None,
                    speaker_notes: None,
                },
                Placement::new(0.0, 0.0, 1000.0, 1000.0),
            ))
            .unwrap();
        board.add(sticky("torque wrench", 10.0).with_parent(frame)).unwrap();
        board.add(sticky("coffee", 400.0)).unwrap();

        let entry = build(&board).unwrap();
        assert_eq!(hits(&entry, "torque"), ["Sticky note in Engine bay"]);
        assert_eq!(hits(&entry, "coffee"), ["Sticky note"]);
        assert!(hits(&entry, "nothing-like-this").is_empty());
        let found = entry.items.iter().find(|i| i.frame.is_some()).unwrap();
        assert_eq!(found.frame.as_deref(), Some("Engine bay"));
        assert_eq!(found.kind, "sticky");
    }

    /// The rectangle is the projection's: centred on the placement.
    #[test]
    fn a_rectangle_is_centred_on_the_placement() {
        let mut board = Board::new();
        board.add(sticky("x", 100.0)).unwrap();
        let entry = build(&board).unwrap();
        assert_eq!(entry.items[0].rect, Some([0.0, -50.0, 200.0, 100.0]));
    }

    #[test]
    fn a_query_string_parameter_is_read_by_its_exact_name() {
        assert_eq!(param("q=torque&limit=5", "q"), Some("torque"));
        assert_eq!(param("q=torque&limit=5", "limit"), Some("5"));
        assert_eq!(param("qq=x&q=y", "q"), Some("y"));
        assert_eq!(param("limit=5", "q"), None);
    }

    #[test]
    fn a_long_label_is_cut_by_characters_not_bytes() {
        assert_eq!(clip("éééé", 2), "éé");
        assert_eq!(clip("short", 100), "short");
    }
}
