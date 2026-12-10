//! The board library, with the desktop app's own filing on it.
//!
//! ```text
//! GET  /api/v1/library  ->  {"revision":"…","boards":[…],"spaces":[…]}   ETag: "<revision>"
//! POST /api/v1/library     content-type: application/json, optional If-Match: <revision>
//!                          body: {"spaces":[…],"starred":[…],"trashed":[…]} -> 204 | 409
//! POST /api/v1/boards/{id}/purge        -> the library, 200 | 404 | 409 (not in the trash)
//! POST /api/v1/library/empty-trash      -> the library, 200
//! ```
//!
//! `/api/v1/boards` answers which boards exist and nothing about how they are filed. This
//! route adds the three things the desktop's start screen is built from — which boards are
//! starred, which folder each is in, and which are in Recently deleted — so a browser can
//! draw the same page.
//!
//! **A second route rather than four more keys on the first one.** `/api/v1/boards` returns a
//! bare array and this returns an object; a tab somebody already has open is parsing the
//! array, and widening a shape in place breaks it the moment the server is updated under it.
//! Two routes cost one `match` arm. Older clients keep the route they were written against,
//! and it is not deprecated — it is the cheaper answer when all a caller wants is the list.
//!
//! Boards come back in [`list_boards`] order, which is most recently modified first. The
//! banding into Recently opened / Pinned / All boards is the client's; this is the data.
//!
//! # 🛑 No path ever crosses the wire
//!
//! This is the one rule in this module and everything else follows from it.
//!
//! `library.json` records the user's filing as **absolute paths on the machine that wrote
//! it** — every star, every folder membership and every trash record is a full path under
//! their home directory. Sending one would put their account name and their directory layout
//! into a browser, into a URL bar, and quite possibly into a screenshot of a board they meant
//! to share. So a path is turned into a **file stem** by [`stem_of`] the moment it is read,
//! and the path is dropped there.
//!
//! A stem is not a compromise, it is already this API's name for a board: `/api/v1/boards`
//! hands out stems, `serve::board_by_id` matches against stems, and the rename route
//! addresses a board by its stem. There is nothing new on the wire here.
//!
//! # ⚠ The filing is matched by stem, never by directory
//!
//! `--data` is a *copy*, somewhere else, quite possibly on another machine. Every path in the
//! sidecar names the desktop's own directory — so "is this filed board in my data
//! directory?", answered by comparing an entry's parent against `--data`, is **false for
//! every entry on every server**. The route would come back with no stars and no folders
//! while looking perfectly healthy, which is the worst way for this to fail: nothing to
//! notice, nothing logged, and a start screen that quietly says the user has filed nothing.
//!
//! What is compared instead is the stem, against the stems [`list_boards`] just produced.
//! That is also what drops a stale entry — a board deleted on the Mac, or filing carried
//! across from another machine — with no separate liveness check to keep in step. The
//! desktop's `Library::rescan` prunes the same way and for the reason it states: a folder
//! listing a board that is not there shows a count that never matches its contents.
//!
//! The honest cost, stated rather than hidden: a stale entry whose stem happens to equal a
//! *different* board here will lend that board its star or its folder. Accepted, because a
//! board's identity in this API **is** its file stem everywhere else too, and because the
//! filing is decoration on a list nobody can edit through this route.
//!
//! # 🛑 RULE ZERO — one file is written, and one kind of file is removed
//!
//! ⚠ **This module used to write nothing at all, and then to remove nothing.** [`receive`]
//! changed the first and [`purge`] the second. The header each replaced said so in the
//! strongest terms, so the differences are spelled out here rather than left for a reader
//! who remembers the old sentences.
//!
//! What [`receive`], [`file_beside`] and [`purge`] write is `library.json` in the data
//! directory, with a `RULE ZERO:` acknowledgement on each `fs::write` that does it. Every
//! destination is `--data` joined to a constant, so no part of it comes from a request and a
//! board can never be the target.
//!
//! [`purge`] and [`empty_trash`] are "Delete permanently" and "Empty" in Recently deleted. They
//! remove the board's `.vellum` and the `-wal`/`-shm` SQLite keeps beside it, which is what the
//! desktop's `Library::purge` does, step for step (the manager's decision: the tab's Delete
//! permanently behaves as the app's). That happens in [`remove_board`] and nowhere else in
//! velmd, and `tests/rule_zero.rs` holds the crate to that address. A board can only be
//! removed there if a person asked for exactly that, from Recently deleted, and it is in
//! Recently deleted. No blob is ever removed: the desktop keeps a deleted board's pictures too.
//!
//! `purged.log` is what an older velmd wrote instead: a list of boards hidden for good with
//! their files kept. It is still read, and still hides what it names (see [`purged`]). Nothing
//! appends to it any more.
//!
//! The filing has two writers: the desktop's push and the tab. Neither undoes the other. The
//! tab and a desktop that reads first write with `If-Match` and merge their change into what
//! they read; a push without it is merged here, field by field (see [`pushed`]). A filing lost
//! here is one the desktop sends again, and [`read_filing`] degrades a damaged one to "no
//! folders" rather than refusing to serve the boards.
//!
//! ⚠ [`list_boards`] does open every board with SQLite, which is not a passive act — see
//! `serve.rs`'s own header. That is why this takes the same board lock `/api/v1/boards` does.

use std::collections::{BTreeMap, BTreeSet};
use std::net::TcpStream;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use vellum_store::{BoardIndex, list_boards};

use crate::serve::{Server, json_string, printable, respond, respond_with};

// ----- the sidecar, reduced to the three keys a board list cares about ---------------------

/// The desktop's `library.json`, as much of it as this route reads.
///
/// ⚠ **`#[serde(default)]` on the container and no `deny_unknown_fields`, and both halves are
/// load-bearing.** The real file carries about twenty other keys — the theme, the accent, the
/// grid colour, the agent layer's settings, the attached archives — and it gains more with
/// every release of the desktop app. Unknown keys being ignored is what lets a sidecar
/// written by a *newer* build parse here; the container default is what lets one written by
/// an *older* build parse, from before `trashed` existed at all. Either one alone turns a
/// version skew between the Mac and the server into a start screen with no folders on it.
///
/// ⚠ **The key is `spaces` and it must stay `spaces`.** The user calls them Folders and every
/// visible string in the desktop says Folder, but the serialised name deliberately did not
/// move — the desktop's own `Filing` spells out why at length, and the short version is that
/// serde reads a renamed field as *absent*. Here that would silently answer "no folders" on a
/// machine that has four; on the desktop, which writes the file back, it erased the filing.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Filing {
    spaces: Vec<SpaceRecord>,
    starred: Vec<PathBuf>,
    trashed: Vec<TrashedBoard>,
}

/// One folder: its name, the boards filed under it, and whether it is pinned.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct SpaceRecord {
    name: String,
    boards: Vec<PathBuf>,
    pinned: bool,
}

/// One board in Recently deleted.
///
/// The desktop's trash moves nothing: deleting records a path and a time here and the
/// `.vellum` stays byte for byte where it is. That is why a trashed board is still in
/// [`list_boards`]' answer and still gets a row below — it is a board this server holds,
/// carrying a timestamp that says which band the client should draw it in.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct TrashedBoard {
    path: PathBuf,
    /// ⚠ **Seconds since the epoch, not milliseconds.**
    ///
    /// That is what the desktop writes, and it is sent on **as seconds** so the wire agrees
    /// with the file rather than converting quietly in one direction only. `modified` on the
    /// same row is **milliseconds**, because that is what `/api/v1/boards` has always sent
    /// and what the client already parses.
    ///
    /// Two units in one object is a thing to say loudly rather than leave for a reader to
    /// discover. A seconds value read as milliseconds lands in 1970; a milliseconds value
    /// read as seconds lands fifty thousand years out. CLAUDE.md records the same shape
    /// costing a message pulse its whole animation — `unix_now() * 1_000` is a clock that
    /// ticks once a second, and nothing in a type system says so.
    at: u64,
}

/// A filed path reduced to the id this API uses, or nothing.
///
/// The path is dropped here and nowhere else, which is what makes *"no path crosses the
/// wire"* checkable by reading one function instead of the whole module.
pub(crate) fn stem_of(path: &Path) -> Option<&str> {
    path.file_stem().and_then(|s| s.to_str())
}

/// The filing's file name, inside the boards folder.
pub(crate) const FILING_FILE: &str = "library.json";

/// The list of boards deleted for good, inside the boards folder. See [`purged`].
pub(crate) const PURGED_FILE: &str = "purged.log";

/// The boards in Recently deleted, by id. Read without the records lock, so a filing met
/// half written reads as an empty trash for that one caller — for search, which leaves trashed
/// boards out, the worst case is one query that shows them.
pub(crate) fn trashed(data: &Path) -> BTreeSet<String> {
    read_filing(data)
        .trashed
        .iter()
        .filter_map(|entry| stem_of(&entry.path).map(str::to_owned))
        .collect()
}

/// The filing's bytes as they are on disk now, or `None` when there is no filing.
fn filing_bytes(data: &Path) -> Option<Vec<u8>> {
    std::fs::read(data.join(FILING_FILE)).ok()
}

/// The library's revision: a name for exactly these filing bytes.
///
/// BLAKE3 of the file, so it changes when anything in the filing changes and only then —
/// including a write that came from the desktop's push, which is the case the lost-update
/// guard exists for. No file at all has a revision too (the hash of nothing), so a client can
/// make the very first write conditional.
pub(crate) fn revision_of(bytes: Option<&[u8]>) -> String {
    blake3::hash(bytes.unwrap_or_default()).to_hex()[..32].to_owned()
}

/// The boards an older velmd deleted "for good" by hiding them, by id.
///
/// Those builds kept the file of a board deleted permanently and listed it here instead.
/// This one removes the file as the desktop does (see [`purge`]) and appends nothing. The
/// list is still read, so a board hidden that way stays hidden: its file is still there, and
/// a person deleted it.
///
/// ⚠ **Its own append-only file, not a key in `library.json`, and the reason is torn reads.**
/// The filing is rewritten whole on every change — RULE ZERO forbids the rename that would make
/// that atomic — so a reader can meet it half written. That is survivable for a filing, which
/// degrades to "no folders" for one request; it is not survivable for this list, because a
/// half-read list is a deleted board that reappears. A file that only ever grows by whole lines
/// is read consistently without a lock: a reader sees some prefix of complete lines, and a last
/// line with no newline yet is ignored.
///
/// Read on every board lookup, which is why it is one small file and nothing else.
pub(crate) fn purged(data: &Path) -> BTreeSet<String> {
    let Ok(text) = std::fs::read_to_string(data.join(PURGED_FILE)) else {
        return BTreeSet::new();
    };
    let complete = match text.rfind('\n') {
        Some(end) => &text[..end],
        None => "",
    };
    complete.lines().map(str::trim).filter(|id| !id.is_empty()).map(str::to_owned).collect()
}

/// The desktop's filing, or none of it — never an error.
///
/// ⚠ **Three failures, one answer, and it is always 200.** `--data` may be a bare folder of
/// `.vellum` files with no sidecar in it at all — that is what `velmd snapshot`, a
/// hand-assembled directory and a migration rooted somewhere else all produce. The file may
/// be half-written. It may be JSON this build cannot make sense of. In every one of those
/// cases the boards are still there and still readable, and a board list that refuses because
/// a *preference file* would not parse is this program failing at the one job it has.
///
/// The desktop's `Library::open` takes exactly this line and says why: the filing is a
/// convenience and the boards are the data. A sidecar that will not parse is logged and
/// replaced by the defaults, which is recoverable; refusing to start is not.
fn read_filing(data: &Path) -> Filing {
    parse_filing(data, filing_bytes(data).as_deref())
}

/// [`read_filing`], from bytes already read — so the revision and the filing it names come
/// from one read of the file rather than two that a write could fall between.
fn parse_filing(data: &Path, bytes: Option<&[u8]>) -> Filing {
    let sidecar = data.join(FILING_FILE);
    let Some(bytes) = bytes else {
        // Not logged. A directory with no sidecar is the ordinary case for every `--data`
        // that was not a whole-directory migration, and a warning printed on every request
        // for a state that is completely normal is a warning people stop reading.
        return Filing::default();
    };
    serde_json::from_slice(bytes).unwrap_or_else(|error| {
        // Said out loud rather than swallowed: an operator whose folders are mysteriously
        // missing has no other way to learn that the sidecar did not parse.
        //
        // Through `printable`, like every other line this server logs. The reasoning that
        // this particular string cannot carry a control character is exactly the reasoning
        // that shipped a log injection once — a doc comment argued a terminal escape could
        // not reach a logger, and it was true about the upstream parser and false about the
        // function two hops later. Sanitising costs one call and needs no argument.
        elog!(
            "velmd: {} could not be read: {}",
            printable(&sidecar.display().to_string()),
            printable(&error.to_string())
        );
        Filing::default()
    })
}

// ----- rendering --------------------------------------------------------------------------

/// The whole answer, as JSON, from a board list and a filing.
///
/// Pure and separate from [`handle`] so it can be tested without a socket, a data directory
/// or SQLite — every field of [`BoardIndex`] is public, so a fixture is a struct literal.
/// That matters more than usual here: the two things most worth asserting are that a stale
/// entry is dropped and that no path appears anywhere in the output, and neither of those
/// needs a real board to be true.
fn render(indexes: &[BoardIndex], filing: &Filing, revision: Option<&str>) -> String {
    // Every id this server can actually serve. Intersecting against it is the liveness check,
    // the staleness check and the traversal defence at once — a stem that came out of a
    // directory listing cannot name anything outside that directory.
    let live: BTreeSet<&str> = indexes.iter().filter_map(|index| stem_of(&index.path)).collect();

    let starred: BTreeSet<&str> = filing
        .starred
        .iter()
        .filter_map(|path| stem_of(path))
        .filter(|id| live.contains(id))
        .collect();

    let trashed: BTreeMap<&str, u64> = filing
        .trashed
        .iter()
        .filter_map(|entry| stem_of(&entry.path).map(|id| (id, entry.at)))
        .filter(|(id, _)| live.contains(id))
        .collect();

    // A board is in at most one folder — the desktop's `move_to_space` takes it out of every
    // other one first, because the user's real folders are a filing scheme and not tags. A
    // hand-edited sidecar could still list one twice, so **the first record wins** rather than
    // the last: one answer, arrived at the same way every time. The folder counts below are
    // taken from this map rather than from `record.boards`, which is what stops a row's count
    // disagreeing with the rows that name it.
    let mut space_of: BTreeMap<&str, &str> = BTreeMap::new();
    for record in &filing.spaces {
        let name = record.name.trim();
        // An unnamed folder is skipped. `create_space` refuses an empty name, so this only
        // ever fires on a hand-edited file — and a nameless row in a sidebar is something the
        // user cannot click, cannot identify and cannot get rid of from the browser.
        if name.is_empty() {
            continue;
        }
        for path in &record.boards {
            let Some(id) = stem_of(path) else { continue };
            if !live.contains(id) {
                continue;
            }
            space_of.entry(id).or_insert(name);
        }
    }

    let mut rows = Vec::new();
    for index in indexes {
        let Some(id) = stem_of(&index.path) else { continue };
        // Milliseconds — see the note on `TrashedBoard::at` for why the two clocks on this
        // row differ. Copied from `serve::boards_json` so the two routes cannot come to
        // disagree about a board's date. `0` for a clock the file predates, which the picker
        // renders as no date at all rather than as 1970.
        let modified = index
            .modified
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |since| since.as_millis());
        let space = match space_of.get(id) {
            Some(name) => json_string(name),
            None => "null".to_owned(),
        };
        let trashed_at = match trashed.get(id) {
            Some(at) => at.to_string(),
            None => "null".to_owned(),
        };
        // Every string goes through `json_string`. A title is arbitrary text off a board file
        // — this user has boards with quotes in the name — and a hand-rolled quote is how one
        // becomes a parse error in a browser that then shows an empty library. The folder name
        // is the user's typing too, and the id is a file stem, which on macOS may hold very
        // nearly anything.
        // ⚠ **The board's own picture, as a blob hash — and it was very nearly left out.** A
        // reviewer found the consumer already written on the client and unreachable, because
        // nothing here emitted the key: `thumbnailUrl`, the `thumbnail` field and the whole
        // `<img>` branch of a card's picture well were tested code with no data, so every card
        // drew the placeholder for ever. This repository's signature defect, arrived at by two
        // agents who were each individually right.
        //
        // A hash, not a URL: `/api/v1/blobs/{hash}` already exists and is already behind the
        // same token, so building the address on the client keeps one definition of where a
        // blob lives. `None` for a board that has never been open long enough to be captured,
        // which the card draws as the placeholder it drew before.
        let thumbnail = index
            .thumbnail
            .as_ref()
            .map_or_else(|| "null".to_owned(), |hash| json_string(&hash.to_string()));
        rows.push(format!(
            "{{\"id\":{},\"title\":{},\"items\":{},\"modified\":{modified},\
             \"starred\":{},\"space\":{space},\"trashed\":{trashed_at},\
             \"thumbnail\":{thumbnail}}}",
            json_string(id),
            json_string(&index.title),
            index.item_count,
            starred.contains(id),
        ));
    }

    // ⚠ **A folder's count is of boards this server holds, that are filed here, and that are
    // *not* in Recently deleted.** All three, and the third is the one easy to miss: the
    // desktop hides a deleted board from every scope but the trash, so a count including one
    // would name a number the client cannot show — the exact "a count that never matches its
    // contents" the desktop's own prune exists to prevent.
    //
    // An empty folder is still listed. It is a folder the user made, and omitting it would
    // make the browser's sidebar disagree with the desktop's for no reason a user could work
    // out — and it is where they would drag a board, if this route were ever writable.
    let mut folders = Vec::new();
    let mut already: BTreeSet<&str> = BTreeSet::new();
    for record in &filing.spaces {
        let name = record.name.trim();
        // Same skip as above, plus a duplicate-name guard. `create_space` refuses a name that
        // is already taken, so two records sharing one is another hand-edited file — and
        // because the count below matches by *name*, an ungated duplicate would draw the
        // folder twice with the same total in both, which reads as the boards existing twice.
        if name.is_empty() || !already.insert(name) {
            continue;
        }
        let count = space_of
            .iter()
            .filter(|&(id, folder)| *folder == name && !trashed.contains_key(id))
            .count();
        folders.push(format!(
            "{{\"name\":{},\"pinned\":{},\"boards\":{count}}}",
            json_string(name),
            record.pinned,
        ));
    }

    let revision =
        revision.map(|r| format!("\"revision\":{},", json_string(r))).unwrap_or_default();
    format!("{{{revision}\"boards\":[{}],\"spaces\":[{}]}}", rows.join(","), folders.join(","))
}

/// The one place this route's address is spelled.
///
/// `paste::PATH`'s precedent: a path written once in the dispatch and once in a doc comment is
/// a path that drifts, and the failure is a 404 nobody can explain because both copies look
/// right on their own.
pub(crate) const PATH: &str = "/api/v1/library";

/// `GET /api/v1/library`.
///
/// Behind the same token as every other `/api/v1/` route — `serve::needs_token` gates on the
/// prefix, and the check runs before `route` is reached at all, so there is nothing to
/// remember here. That is deliberate: a per-route allow-list is a list somebody forgets to
/// add to, and the one this route would be missing from serves the whole library.
pub(crate) fn handle(
    server: &Server,
    caller: Option<&crate::accounts::Caller>,
    stream: &TcpStream,
) -> anyhow::Result<()> {
    let origin = server.origin();
    let (body, revision) = answer(server, caller)?;
    let etag = [format!("ETag: \"{revision}\"")];
    respond_with(stream, 200, "application/json", body.as_bytes(), origin, &etag)
}

/// The library as `GET` answers it, and the revision it was rendered from.
///
/// The filing is read once, under the records lock, so the revision names exactly the filing
/// the answer shows; the boards are listed afterwards under the board lock. The two locks are
/// taken one after the other and never one inside the other, which is the order every route
/// here keeps (records before boards when both are needed at once).
fn answer(
    server: &Server,
    caller: Option<&crate::accounts::Caller>,
) -> anyhow::Result<(String, String)> {
    let data = &server.config.data;
    let bytes = {
        let _records =
            server.records.lock().map_err(|_| anyhow::anyhow!("records lock poisoned"))?;
        filing_bytes(data)
    };
    let revision = revision_of(bytes.as_deref());
    let filing = parse_filing(data, bytes.as_deref());
    let purged = purged(data);
    let body = {
        // The same lock `/api/v1/boards` takes, for the same reason and not for throughput:
        // `list_boards` opens every board with SQLite, and two `BoardDb`s over one file in WAL
        // mode is the arrangement this codebase has already been burned by once. Scoped to the
        // database work and dropped before `respond`, or one slow reader stalls every board
        // request for the length of the write timeout.
        let _guard = server.boards.lock().map_err(|_| anyhow::anyhow!("board lock poisoned"))?;
        let indexes = list_boards(&server.config.data).unwrap_or_default();
        // ⚠ Filtered **before** rendering, not after: a board this caller may not see must
        // not reach the JSON at all, and its folder must not count it either — a folder
        // reading "3 boards" that shows one is a leak of the other two's existence.
        let visible: Vec<BoardIndex> = indexes
            .into_iter()
            .filter(|index| {
                stem_of(&index.path).is_some_and(|id| {
                    !purged.contains(id) && crate::accounts::may_see(server, id, caller)
                })
            })
            .collect();
        render(&visible, &filing, Some(&revision))
    };
    Ok((body, revision))
}

// ----- receiving the desktop's filing -------------------------------------------------------

/// The largest filing this route will read.
///
/// ⚠ **Its own cap, not [`crate::manage::MAX_BODY`] and not [`crate::sync::MAX_BODY`].** A
/// board's name is a kilobyte, so a filing sent under that cap would be refused for a library
/// of six boards. A filing names every board once under its folder and again, for some, in
/// `starred` or `trashed`. Measured on the library this was written for — 44 boards, 4
/// folders — it is about 3 KB. A quarter of a megabyte is far past any library a person files
/// by hand, and far short of the eight megabytes sync reserves for a document.
const MAX_FILING: usize = 256 * 1024;

/// The one place the write route's address is spelled, and it is [`PATH`]'s.
///
/// The same path, a different method: `GET` reports the filing and `POST` replaces it. Two
/// verbs on one noun rather than a second URL, because they are the two halves of one thing
/// and a reader who finds either finds the other.
pub(crate) fn is_filing(path: &str) -> bool {
    path == PATH
}

/// The pre-body gate: the type, then the length.
///
/// ⚠ **415 on anything but `application/json`, and that is the cross-site forgery defence**
/// rather than pedantry — `blobs::upload_length` makes the same argument for its own type and
/// `accounts::sign_in` made it first. `application/json` is off the CORS safelist, so a plain
/// form on a page the owner merely visits cannot forge a write to this route.
///
/// Decided from the request head alone, so it is testable without a socket, and refused
/// before a byte of body is read.
pub(crate) fn content_length(
    headers: &BTreeMap<String, String>,
) -> Result<usize, crate::sync::Refusal> {
    json_length(headers, MAX_FILING, "that filing is too large\n")
}

/// The largest body the small JSON routes take: `{}`, or one restore-point label.
const MAX_SMALL_JSON: usize = 4 * 1024;

/// [`content_length`] for the routes whose body is `{}` or one short field — purge, empty
/// trash, duplicate and a restore point's label. JSON for the same forgery reason.
pub(crate) fn small_json_length(
    headers: &BTreeMap<String, String>,
) -> Result<usize, crate::sync::Refusal> {
    json_length(headers, MAX_SMALL_JSON, "that request body is too large\n")
}

fn json_length(
    headers: &BTreeMap<String, String>,
    cap: usize,
    too_large: &'static str,
) -> Result<usize, crate::sync::Refusal> {
    let json = headers.get("content-type").is_some_and(|value| {
        value
            .split(';')
            .next()
            .is_some_and(|media| media.trim().eq_ignore_ascii_case("application/json"))
    });
    if !json {
        return Err(crate::sync::Refusal { status: 415, message: "send application/json\n" });
    }
    if headers.contains_key("transfer-encoding") {
        return Err(crate::sync::Refusal {
            status: 400,
            message: "send a Content-Length; this server does not read chunked bodies\n",
        });
    }
    let Some(raw) = headers.get("content-length") else {
        return Err(crate::sync::Refusal { status: 400, message: "send a Content-Length\n" });
    };
    let Ok(length) = raw.trim().parse::<u64>() else {
        return Err(crate::sync::Refusal {
            status: 400,
            message: "that Content-Length is not a number\n",
        });
    };
    // Two checks and one sentence, for the reason `manage::content_length` gives: `usize` is
    // not guaranteed to be 64 bits, and a silent truncation here would read a short body and
    // call it a whole filing.
    match usize::try_from(length) {
        Ok(length) if length <= cap => Ok(length),
        _ => Err(crate::sync::Refusal { status: 413, message: too_large }),
    }
}

/// The filing the desktop sent, merged onto whatever is on disk, as bytes to write.
///
/// ⚠ **A merge and not a replacement, and that is the whole reason this function exists.**
/// [`Filing`] models three keys; the real sidecar carries about twenty — the theme, the
/// accent, the translucency switch, the archived layer's six answers. Deserialising into
/// `Filing` and serialising it back would write a file with seventeen keys missing, which is
/// the exact failure `Filing`'s own header warns about on the desktop. So the three keys this
/// server is being told about are copied across a `serde_json::Value` and every other key on
/// disk is carried through untouched.
///
/// `None` when the body is not a filing this server can make sense of. The caller answers 400
/// and writes nothing — a sidecar half replaced is worse than one not replaced at all.
///
/// Pure, so the merge can be tested without a socket or a directory.
fn merged(body: &[u8], existing: Option<&[u8]>) -> Option<Vec<u8>> {
    // Parsed as `Filing` first and used as `Value` second. The parse is the validation: a body
    // whose `spaces` is a number, or whose `trashed[0].at` is a string, is refused here rather
    // than written and then silently degraded to "no folders" by every later `GET`.
    let _checked: Filing = serde_json::from_slice(body).ok()?;
    let sent: serde_json::Value = serde_json::from_slice(body).ok()?;
    let sent = sent.as_object()?;

    let mut out = existing
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(bytes).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    // ⚠ **These three and no others.** A desktop that sends a `theme` must not change the
    // server's copy of one, and a future key on the wire must not arrive here by accident: an
    // allow-list is the difference between "this route replaces the filing" and "this route
    // replaces the file".
    for key in ["spaces", "starred", "trashed"] {
        match sent.get(key) {
            Some(value) => {
                out.insert(key.to_owned(), value.clone());
            }
            // Absent on the wire means absent afterwards. A desktop with nothing starred sends
            // `"starred":[]`; one that omits the key entirely is one that has no opinion, and
            // keeping a stale answer would leave stars on the web that the Mac has dropped.
            None => {
                out.remove(key);
            }
        }
    }
    serde_json::to_vec_pretty(&serde_json::Value::Object(out)).ok()
}

/// The key in `library.json` that keeps what the last push without `If-Match` sent: the base
/// the next such push is merged against. See [`pushed`].
///
/// A key in the filing's own file rather than a file of its own, so the filing and its base
/// are written by the one write and can never disagree. Every other writer here carries a key
/// it does not model through untouched, and a GET never shows it.
pub(crate) const LAST_PUSH: &str = "last_push";

/// A filing by board id: every path reduced by [`stem_of`], as every read here reduces them.
fn by_id(filing: &Filing) -> vellum_store::filing::Filing<String> {
    let id = |path: &PathBuf| stem_of(path).map(str::to_owned);
    vellum_store::filing::Filing {
        folders: filing
            .spaces
            .iter()
            .map(|space| vellum_store::filing::Folder {
                name: space.name.clone(),
                pinned: space.pinned,
                boards: space.boards.iter().filter_map(id).collect(),
            })
            .collect(),
        starred: filing.starred.iter().filter_map(id).collect(),
        trashed: filing
            .trashed
            .iter()
            .filter_map(|entry| Some((stem_of(&entry.path)?.to_owned(), entry.at)))
            .collect(),
    }
}

/// The three keys of a filing by id, in the shape the desktop sends and [`Filing`] reads:
/// `"<id>.vellum"` for a board, seconds for a time.
fn wire_of(filing: &vellum_store::filing::Filing<String>) -> [(&'static str, serde_json::Value); 3] {
    let path = |id: &String| serde_json::Value::String(format!("{id}.{}", vellum_store::BOARD_EXTENSION));
    let spaces = filing
        .folders
        .iter()
        .map(|folder| {
            serde_json::json!({
                "name": folder.name,
                "boards": folder.boards.iter().map(path).collect::<Vec<_>>(),
                "pinned": folder.pinned,
            })
        })
        .collect();
    let trashed = filing
        .trashed
        .iter()
        .map(|(id, at)| serde_json::json!({ "path": path(id), "at": at }))
        .collect();
    [
        ("spaces", serde_json::Value::Array(spaces)),
        ("starred", serde_json::Value::Array(filing.starred.iter().map(path).collect())),
        ("trashed", serde_json::Value::Array(trashed)),
    ]
}

/// A push sent without `If-Match`, merged onto the filing on disk, as bytes to write.
///
/// ⚠ **The desktop's push used to replace the filing, and that undid every change a tab had
/// made since the push before.** A desktop that sends `If-Match` has read the filing and
/// merged its own change into it first (`vellum-app`'s `push.rs`), so [`merged`] writes what
/// it sends. One that sends none has read nothing: every build before that one. Its push is
/// merged here instead, field by field ([`vellum_store::filing::merge`]): what the desktop
/// changed since its last push (kept under [`LAST_PUSH`]) is taken, and everything else on
/// disk stays as the tab left it. Where both changed one field, the push wins: it is the
/// later write.
///
/// The first such push meets no base, and then nothing is dropped from either side: a folder
/// the Mac deleted since its previous push can come back once, which a person can delete
/// again, where the other choice would quietly undo what they did in the tab.
///
/// A filing on disk that will not parse is taken to say what the last push said, so the push
/// is written whole: there is nothing readable left to keep.
///
/// `None` when the body is not a filing, exactly as [`merged`]. Pure, so it is tested without a
/// socket.
fn pushed(body: &[u8], existing: Option<&[u8]>) -> Option<Vec<u8>> {
    let ours: Filing = serde_json::from_slice(body).ok()?;
    let sent: serde_json::Value = serde_json::from_slice(body).ok()?;
    let sent = sent.as_object()?;
    let mut out = existing
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(bytes).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    let base: Filing = out
        .get(LAST_PUSH)
        .and_then(|value| serde_json::from_value(value.clone()).ok())
        .unwrap_or_default();
    let (base, ours) = (by_id(&base), by_id(&ours));
    let theirs = match existing {
        None => vellum_store::filing::Filing::default(),
        Some(_) => serde_json::from_value::<Filing>(serde_json::Value::Object(out.clone()))
            .map_or_else(|_| base.clone(), |filing| by_id(&filing)),
    };
    for (key, value) in wire_of(&vellum_store::filing::merge(&base, &ours, &theirs)) {
        out.insert(key.to_owned(), value);
    }
    // The next push's base: what this one said, the three keys and nothing else.
    let said: serde_json::Map<String, serde_json::Value> = ["spaces", "starred", "trashed"]
        .into_iter()
        .filter_map(|key| Some((key.to_owned(), sent.get(key)?.clone())))
        .collect();
    out.insert(LAST_PUSH.to_owned(), serde_json::Value::Object(said));
    serde_json::to_vec_pretty(&serde_json::Value::Object(out)).ok()
}

/// `POST /api/v1/library` — the desktop replaces this server's copy of its filing.
///
/// # Why this route exists
///
/// *"i want the folders that are in the mac app to be transmitted to the web version as
/// well"*. Every board on this server arrived through `crate::push`, which sends documents
/// and pictures and says nothing about how they are filed — so the browser drew four scopes
/// with `Starred 0`, `Recently deleted 0` and *"No folders yet"* against a Mac with four
/// folders and three stars. [`handle`] was already reading `library.json`; nothing was
/// writing it.
///
/// # 🛑 RULE ZERO
///
/// This writes **one file**, `library.json`, in the data directory, and that file is not a
/// board. No `.vellum`, no `-wal`, no `-shm` and no blob is opened, moved, truncated or
/// removed here. The worst this route can do when it goes wrong is lose the filing — which
/// [`read_filing`] already degrades to "no folders" for, and which the desktop rebuilds by
/// sending again, because the Mac is the authority and this is a copy.
///
/// The write is one `fs::write` of the whole file, as the desktop's own `Library::persist`
/// makes (RULE ZERO forbids the rename that would make it atomic; see the note on the write).
///
/// # The board ids
///
/// The desktop sends **ids**, in the `"<id>.vellum"` shape [`stem_of`] reduces, and never a
/// path — the same rule this module's header states for the outbound direction, applied to
/// the inbound one. Nothing here trusts them: [`render`] intersects every id against the
/// boards this server actually holds, so an id naming nothing is dropped on the next `GET`
/// exactly as a stale one always was.
///
/// # The lost-update guard
///
/// Two writers file boards now — the desktop's push and the browser's library — and each
/// writes the whole filing it read. Without a guard the second write silently undoes the
/// first. So a write may carry `If-Match: <revision>` (quoted or bare, as `GET` handed it
/// out); when the filing on disk is no longer that revision nothing is written and the answer
/// is **409** with the current revision in `ETag`, and the client reads again, re-applies its
/// one change and resends. A write with no `If-Match` is a push from a desktop that reads
/// nothing first, and it is merged rather than written: see [`pushed`]. Every success answers
/// `ETag: "<new revision>"`.
pub(crate) fn receive(
    server: &Server,
    headers: &BTreeMap<String, String>,
    body: &[u8],
    caller: Option<&crate::accounts::Caller>,
    stream: &TcpStream,
) -> anyhow::Result<()> {
    let origin = server.origin();
    if !crate::accounts::may_file(server, caller) {
        return respond(stream, 403, "text/plain", b"only an admin may file boards here\n", origin);
    }
    // Held from the read to the write, so the revision checked is the revision replaced.
    let _records = server.records.lock().map_err(|_| anyhow::anyhow!("records lock poisoned"))?;
    let sidecar = server.config.data.join(FILING_FILE);
    let existing = std::fs::read(&sidecar).ok();
    let current = revision_of(existing.as_deref());
    if let Some(expected) = headers.get("if-match")
        && !matches_revision(expected, &current)
    {
        let etag = [format!("ETag: \"{current}\"")];
        let why = b"the filing changed since you read it\n";
        return respond_with(stream, 409, "text/plain", why, origin, &etag);
    }
    let bytes = if headers.contains_key("if-match") {
        merged(body, existing.as_deref())
    } else {
        pushed(body, existing.as_deref())
    };
    let Some(bytes) = bytes else {
        return respond(stream, 400, "text/plain", b"that is not a filing\n", origin);
    };
    // RULE ZERO: the target is `--data` joined to the constant `library.json`. It is a
    // preference sidecar and never a board — no part of the path comes from the request, so a
    // `.vellum`, a `-wal`, a `-shm` or a blob can never be what this truncates. `bytes` has
    // already been parsed as a `Filing` above, so a body that is not one has been refused
    // before this line is reached, and the desktop rewrites the whole filing whenever anything
    // moves, so the worst a torn write costs is a folder list that arrives on the next change.
    //
    // ⚠ **A scratch file and a rename would be atomic and is deliberately not used.**
    // `tests/rule_zero.rs` forbids `rename(` outright, with no acknowledgement escape, because
    // a move is a delete from wherever the file used to be. This is the same single `fs::write`
    // the desktop's own `Library::persist` makes onto the same file name, and it fails in the
    // same recoverable way [`read_filing`] already handles.
    //
    // RULE ZERO: `--data` joined to the constant `library.json`. Not a board, and no part of
    // the path comes from the request.
    if let Err(error) = std::fs::write(&sidecar, &bytes) {
        elog!(
            "velmd: could not store {}: {}",
            printable(&sidecar.display().to_string()),
            printable(&error.to_string())
        );
        return respond(stream, 500, "text/plain", b"could not store that filing\n", origin);
    }
    let etag = [format!("ETag: \"{}\"", revision_of(Some(&bytes)))];
    respond_with(stream, 204, "text/plain", b"", origin, &etag)
}

/// Whether an `If-Match` value names `current`. A list, a weak prefix and quotes are all
/// accepted; `*` matches any revision, which is what it means (RFC 9110 §13.1.1).
pub(crate) fn matches_revision(sent: &str, current: &str) -> bool {
    sent.split(',').map(str::trim).any(|candidate| {
        candidate == "*" || candidate.trim_start_matches("W/").trim_matches('"') == current
    })
}

// ----- deleting for good ----------------------------------------------------------------------

const PURGE_PREFIX: &str = "/api/v1/boards/";
const PURGE_SUFFIX: &str = "/purge";
const PATH_EMPTY_TRASH: &str = "/api/v1/library/empty-trash";

/// `/api/v1/boards/{id}/purge` → the id, still percent-encoded.
pub(crate) fn purge_target(path: &str) -> Option<&str> {
    let id = path.strip_prefix(PURGE_PREFIX)?.strip_suffix(PURGE_SUFFIX)?;
    (!id.is_empty() && !id.contains('/')).then_some(id)
}

pub(crate) fn is_empty_trash(path: &str) -> bool {
    path == PATH_EMPTY_TRASH
}

/// What a request to delete for good found.
#[derive(Debug, PartialEq, Eq)]
enum Purge {
    /// These boards are gone, file and all. Empty for an empty Recently deleted.
    Done(Vec<String>),
    NotInTrash,
    NoSuchBoard,
    /// The board's file could not be removed. It is still there, still in Recently deleted.
    Kept,
}

/// `POST /api/v1/boards/{id}/purge`: "Delete permanently", for a board in Recently deleted.
///
/// # 🛑 RULE ZERO: the desktop's purge, and only that
///
/// The board's `.vellum` is removed, then the `-wal` and `-shm` SQLite keeps beside it, and
/// then the board leaves the filing: starred, Recently deleted and every folder. That is
/// `Library::purge` in `vellum-app`, step for step. Its pictures stay in the blob store, as
/// the desktop's do: a picture can be on other boards, and nothing counts them.
///
/// Only a board already in Recently deleted can be purged (409 otherwise), the same rule the
/// desktop's purge has. The person asking is expected to have confirmed it (the desktop puts
/// up its own dialog). A file that will not go is 500, and then nothing else changes: the
/// board is still listed, still in Recently deleted, and can be asked for again. The answer
/// is the library as `GET` gives it now.
pub(crate) fn purge(
    server: &Server,
    id: &str,
    caller: Option<&crate::accounts::Caller>,
    stream: &TcpStream,
) -> anyhow::Result<()> {
    let origin = server.origin();
    if !crate::accounts::may_file(server, caller) {
        return respond(
            stream,
            403,
            "text/plain",
            b"only an admin may delete boards here\n",
            origin,
        );
    }
    match purge_these(server, Some(id))? {
        Purge::NoSuchBoard => respond(stream, 404, "text/plain", b"no such board\n", origin),
        Purge::NotInTrash => respond(
            stream,
            409,
            "text/plain",
            b"only a board in Recently deleted can be deleted permanently\n",
            origin,
        ),
        Purge::Kept => respond(
            stream,
            500,
            "text/plain",
            b"the board's file could not be deleted; it is still in Recently deleted\n",
            origin,
        ),
        Purge::Done(removed) => {
            crate::accounts::forget_boards(server, &removed);
            let (body, revision) = answer(server, caller)?;
            let etag = [format!("ETag: \"{revision}\"")];
            respond_with(stream, 200, "application/json", body.as_bytes(), origin, &etag)
        }
    }
}

/// `POST /api/v1/library/empty-trash`: [`purge`], for everything in Recently deleted.
///
/// As the desktop's Empty does, a board whose file will not go is logged and stays in
/// Recently deleted, and the rest are still removed. The answer is the library, so what is
/// left in Recently deleted is in it.
pub(crate) fn empty_trash(
    server: &Server,
    caller: Option<&crate::accounts::Caller>,
    stream: &TcpStream,
) -> anyhow::Result<()> {
    let origin = server.origin();
    if !crate::accounts::may_file(server, caller) {
        return respond(
            stream,
            403,
            "text/plain",
            b"only an admin may delete boards here\n",
            origin,
        );
    }
    if let Purge::Done(removed) = purge_these(server, None)? {
        crate::accounts::forget_boards(server, &removed);
    }
    let (body, revision) = answer(server, caller)?;
    let etag = [format!("ETag: \"{revision}\"")];
    respond_with(stream, 200, "application/json", body.as_bytes(), origin, &etag)
}

/// Removes `only`, or every board in Recently deleted when `only` is `None`, and unfiles
/// what was removed.
///
/// Under the records lock for the whole decision, so the trash it checks is the trash it
/// removes from. The board lock is taken inside it, in the one order both are ever nested in,
/// and held from the existence check through the removal: no request can open a board
/// between the two. A request that listed the board a moment earlier opens it with
/// `BoardDb::open_existing`, which cannot bring it back as an empty file.
fn purge_these(server: &Server, only: Option<&str>) -> anyhow::Result<Purge> {
    let data = &server.config.data;
    let _records = server.records.lock().map_err(|_| anyhow::anyhow!("records lock poisoned"))?;
    let filing = read_filing(data);
    let trashed: BTreeSet<&str> =
        filing.trashed.iter().filter_map(|entry| stem_of(&entry.path)).collect();
    // Hidden by an older velmd: not listed, so not here to remove either.
    let hidden = purged(data);
    let removed = {
        let _boards = server.boards.lock().map_err(|_| anyhow::anyhow!("board lock poisoned"))?;
        let live: BTreeMap<String, PathBuf> = list_boards(data)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|index| {
                let id = stem_of(&index.path)?.to_owned();
                (!hidden.contains(&id)).then_some((id, index.path))
            })
            .collect();
        let wanted: Vec<(&str, &Path)> = match only {
            Some(id) => {
                let Some(path) = live.get(id) else { return Ok(Purge::NoSuchBoard) };
                if !trashed.contains(id) {
                    return Ok(Purge::NotInTrash);
                }
                vec![(id, path.as_path())]
            }
            None => live
                .iter()
                .filter(|(id, _)| trashed.contains(id.as_str()))
                .map(|(id, path)| (id.as_str(), path.as_path()))
                .collect(),
        };
        let mut removed = Vec::new();
        for (id, path) in wanted {
            match remove_board(data, path) {
                Ok(()) => {
                    elog!("velmd: {} was deleted permanently", printable(id));
                    removed.push(id.to_owned());
                }
                Err(error) => {
                    elog!(
                        "velmd: deleting {} permanently failed, and it stays in Recently deleted: {error}",
                        printable(id)
                    );
                    if only.is_some() {
                        return Ok(Purge::Kept);
                    }
                }
            }
        }
        removed
    };
    if !removed.is_empty()
        && let Err(error) = unfile(data, &removed)
    {
        // The boards are gone either way. An entry left naming one is a stale entry, and every
        // read drops those by stem (this module's header), as the desktop's rescan does.
        elog!("velmd: the filing still names a board deleted permanently ({error})");
    }
    Ok(Purge::Done(removed))
}

/// Removes a board's file and the two SQLite keeps beside it: `Library::purge`'s removal, in
/// the same order.
///
/// # 🛑 RULE ZERO: the one function in velmd that removes a file
///
/// `tests/rule_zero.rs` allows a removal in this function and nowhere else in the crate, and
/// only as many as are here. Its caller has established that a person asked for this board to
/// be deleted permanently and that it is in Recently deleted. This checks again, here, that
/// `path` is a `.vellum` directly in the data directory, so a mistake upstream cannot point it
/// anywhere else. The `-wal` and `-shm` go for the desktop's reason: left behind, they would
/// make the next board created at this path inherit writes that belonged to this one. Their
/// failure is logged rather than returned, as the desktop ignores it, because the board itself
/// is already gone by then.
fn remove_board(data: &Path, path: &Path) -> std::io::Result<()> {
    let is_board = path.extension().is_some_and(|ext| ext == vellum_store::BOARD_EXTENSION);
    if !is_board || path.parent() != Some(data) {
        return Err(std::io::Error::other(format!(
            "{} is not a board in the data directory",
            path.display()
        )));
    }
    // RULE ZERO (purge): the board a person deleted permanently from Recently deleted, checked
    // above to be a `.vellum` in the data directory.
    std::fs::remove_file(path)?;
    for suffix in ["-wal", "-shm"] {
        let mut beside = path.as_os_str().to_owned();
        beside.push(suffix);
        // RULE ZERO (purge): that board's own SQLite log and shared memory, named from it.
        match std::fs::remove_file(PathBuf::from(beside)) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => elog!("velmd: a deleted board's {suffix} file stays ({error})"),
        }
    }
    Ok(())
}

/// Takes boards that are gone out of the filing: starred, Recently deleted and every folder,
/// as `Library::purge` does.
///
/// A read-modify-write of `library.json` through `serde_json::Value`, so every key this server
/// does not model survives, under the records lock its caller holds. Entries are matched by
/// stem, as every read here matches them. No filing, or one that will not parse, is left as it
/// is: its entries for these boards are stale ones every read already drops.
fn unfile(data: &Path, ids: &[String]) -> anyhow::Result<()> {
    let Some(existing) = filing_bytes(data) else { return Ok(()) };
    let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(&existing) else {
        return Ok(());
    };
    // From the filing, and from the last push's copy of one too: a board deleted here and sent
    // again later is then a board that push never named, and it takes the desktop's filing.
    let mut changed = unfile_in(&mut value, ids);
    if let Some(last) = value.get_mut(LAST_PUSH) {
        changed |= unfile_in(last, ids);
    }
    if !changed {
        return Ok(());
    }
    let bytes = serde_json::to_vec_pretty(&value)?;
    // RULE ZERO: `--data` joined to the constant `library.json` — the preference sidecar
    // `receive` writes, never a board, and no part of the path comes from the request. The
    // same single write, with the same recoverable failure, as `receive` explains.
    std::fs::write(data.join(FILING_FILE), bytes)?;
    Ok(())
}

/// Takes the boards `ids` out of one filing object's three lists. Whether anything went.
fn unfile_in(value: &mut serde_json::Value, ids: &[String]) -> bool {
    let gone = |entry: &serde_json::Value| {
        entry.as_str().and_then(|path| stem_of(Path::new(path))).is_some_and(|stem| {
            ids.iter().any(|id| id == stem)
        })
    };
    let mut changed = false;
    if let Some(starred) = value.get_mut("starred").and_then(serde_json::Value::as_array_mut) {
        let before = starred.len();
        starred.retain(|entry| !gone(entry));
        changed |= starred.len() != before;
    }
    if let Some(trashed) = value.get_mut("trashed").and_then(serde_json::Value::as_array_mut) {
        let before = trashed.len();
        trashed.retain(|entry| !entry.get("path").is_some_and(gone));
        changed |= trashed.len() != before;
    }
    if let Some(spaces) = value.get_mut("spaces").and_then(serde_json::Value::as_array_mut) {
        for space in spaces {
            if let Some(boards) = space.get_mut("boards").and_then(serde_json::Value::as_array_mut) {
                let before = boards.len();
                boards.retain(|entry| !gone(entry));
                changed |= boards.len() != before;
            }
        }
    }
    // Its start view too (`prefs.rs`), as the desktop's `Library::purge` drops it: a board made
    // later under the same name would otherwise open at the deleted one's camera.
    if let Some(views) = value.get_mut("start_views").and_then(serde_json::Value::as_array_mut) {
        let before = views.len();
        views.retain(|view| !view.get("board").is_some_and(gone));
        changed |= views.len() != before;
    }
    changed
}

/// Files the board `copy` in the folder `original` is in, if it is in one. For duplicate.
///
/// A read-modify-write of `library.json` through `serde_json::Value`, so every key this server
/// does not model survives, under the records lock like every other write of it. A board in no
/// folder, or no filing at all, leaves the file untouched.
pub(crate) fn file_beside(server: &Server, original: &str, copy: &str) -> anyhow::Result<()> {
    let data = &server.config.data;
    let _records = server.records.lock().map_err(|_| anyhow::anyhow!("records lock poisoned"))?;
    let Some(existing) = filing_bytes(data) else { return Ok(()) };
    let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(&existing) else {
        return Ok(());
    };
    let Some(spaces) = value.get_mut("spaces").and_then(serde_json::Value::as_array_mut) else {
        return Ok(());
    };
    let holds = |space: &serde_json::Value| {
        space.get("boards").and_then(serde_json::Value::as_array).is_some_and(|boards| {
            boards.iter().any(|entry| {
                entry.as_str().and_then(|path| stem_of(Path::new(path))) == Some(original)
            })
        })
    };
    let Some(space) = spaces.iter_mut().find(|space| holds(space)) else { return Ok(()) };
    let Some(boards) = space.get_mut("boards").and_then(serde_json::Value::as_array_mut) else {
        return Ok(());
    };
    boards.push(serde_json::Value::String(format!("{copy}.{}", vellum_store::BOARD_EXTENSION)));
    let bytes = serde_json::to_vec_pretty(&value)?;
    // RULE ZERO: `--data` joined to the constant `library.json` — the preference sidecar
    // `receive` writes, never a board, and no part of the path comes from the request. The
    // same single write, with the same recoverable failure, as `receive` explains.
    std::fs::write(data.join(FILING_FILE), bytes)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, UNIX_EPOCH};

    /// A fabricated home directory, deliberately unlike any real one.
    ///
    /// Distinctive on purpose: the leak test asserts this substring is absent from the
    /// output, and a generic fixture path like `/tmp/x` could plausibly be absent for
    /// reasons unrelated to the rule being checked.
    const FILING_ROOT: &str = "/home/nobody/filing-test/boards";

    fn board_at(stem: &str, title: &str, modified_ms: u64) -> BoardIndex {
        BoardIndex {
            path: PathBuf::from(FILING_ROOT).join(format!("{stem}.vellum")),
            title: title.to_owned(),
            item_count: 7,
            thumbnail: None,
            modified: UNIX_EPOCH + Duration::from_millis(modified_ms),
        }
    }

    /// A path as the sidecar would spell it — absolute, on the machine that wrote it.
    fn filed(stem: &str) -> String {
        format!("{FILING_ROOT}/{stem}.vellum")
    }

    fn filing_from(text: &str) -> Filing {
        serde_json::from_str(text).expect("the fixture sidecar is not valid JSON")
    }

    /// The response, parsed.
    ///
    /// ⚠ **Every test goes through this rather than asserting on substrings alone.** A
    /// substring check passes on output with a missing comma or an unescaped quote in it —
    /// which is precisely the bug a hand-built JSON string has — and the client would then
    /// show an empty library against a route whose tests are green. Parsing catches the whole
    /// family at once.
    fn parsed(body: &str) -> serde_json::Value {
        serde_json::from_str(body)
            .unwrap_or_else(|e| panic!("the route emitted JSON no client can parse: {e}\n{body}"))
    }

    fn scratch(name: &str) -> PathBuf {
        // Named from an atomic counter, not the clock. CLAUDE.md records a fixture that
        // derived its scratch directory from a clock in *seconds*, so two tests starting in
        // the same second shared a directory and the first to finish destroyed the other's
        // data — presenting as two sidecar failures that looked like a bug in the sidecar.
        // `cargo test` is a parallel runner; a clock-derived path is a collision waiting.
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        // Nothing is cleaned up, not even here. The counter makes each directory unique, so
        // there is no stale state to clear — which lets `tests/rule_zero.rs` grep this whole
        // crate for a removal and expect *zero* hits, test code included. A rule with an
        // exemption for tests is a rule with a hole in it.
        let dir = std::env::temp_dir()
            .join(format!("velmd-library-{name}-{n}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The one removal in velmd: a `.vellum` directly in the data directory, then the `-wal`
    /// and `-shm` beside it, as `Library::purge` removes them. Anything else is refused and left
    /// as it was.
    #[test]
    fn removing_a_board_takes_its_sqlite_files_and_nothing_else() {
        let data = scratch("remove-board");
        let board = data.join("plans.vellum");
        let wal = data.join("plans.vellum-wal");
        let shm = data.join("plans.vellum-shm");
        let nested = data.join("inner");
        std::fs::create_dir_all(&nested).unwrap();
        for path in [&board, &wal, &shm, &data.join("other.vellum"), &nested.join("deep.vellum")] {
            std::fs::write(path, b"bytes").unwrap();
        }
        std::fs::write(data.join(FILING_FILE), b"{}").unwrap();

        // Not a board, or not directly in the data directory: refused, and nothing is touched.
        for refused in [data.join(FILING_FILE), nested.join("deep.vellum"), wal.clone(), data.clone()] {
            assert!(remove_board(&data, &refused).is_err(), "{} was accepted", refused.display());
            assert!(refused.exists(), "{} was removed", refused.display());
        }
        remove_board(&data, &board).unwrap();
        for gone in [&board, &wal, &shm] {
            assert!(!gone.exists(), "{} is still there", gone.display());
        }
        assert!(data.join("other.vellum").exists(), "another board went with it");
        // Its sidecars already gone is fine, as on the desktop. The board itself gone is not.
        std::fs::write(&board, b"bytes").unwrap();
        remove_board(&data, &board).unwrap();
        assert!(remove_board(&data, &board).is_err(), "a board that is not there was 'removed'");
    }

    /// The filing loses every entry for a deleted board and keeps everything else, keys this
    /// server does not model included. A filing with nothing to take out is not rewritten, and
    /// no filing is not created.
    #[test]
    fn unfiling_takes_a_board_out_of_every_list_and_keeps_the_rest() {
        let data = scratch("unfile");
        let text = format!(
            r#"{{"theme":"dark","accent":"blue",
                "spaces":[{{"name":"Work","boards":["{gone}","{keep}"],"pinned":true}},
                          {{"name":"Empty","boards":[],"pinned":false}}],
                "starred":["{gone}","{keep}"],
                "trashed":[{{"path":"{gone}","at":5}},{{"path":"{old}","at":6}}],
                "start_views":[{{"board":"{gone}","camera":[1,2,0.5]}},{{"board":"{keep}","camera":[3,4,1]}}]}}"#,
            gone = filed("gone"),
            keep = filed("keep"),
            old = filed("old"),
        );
        std::fs::write(data.join(FILING_FILE), text).unwrap();
        unfile(&data, &["gone".to_owned()]).unwrap();
        let read = || -> serde_json::Value {
            serde_json::from_slice(&std::fs::read(data.join(FILING_FILE)).unwrap()).unwrap()
        };
        let value = read();
        assert_eq!((&value["theme"], &value["accent"]), (&serde_json::json!("dark"), &serde_json::json!("blue")));
        assert_eq!(value["spaces"][0]["boards"], serde_json::json!([filed("keep")]));
        assert_eq!(value["spaces"][0]["pinned"], true);
        assert_eq!(value["spaces"][1]["name"], "Empty");
        assert_eq!(value["starred"], serde_json::json!([filed("keep")]));
        assert_eq!(value["trashed"], serde_json::json!([{ "path": filed("old"), "at": 6 }]));
        assert_eq!(value["start_views"], serde_json::json!([{ "board": filed("keep"), "camera": [3, 4, 1] }]));

        let before = std::fs::read(data.join(FILING_FILE)).unwrap();
        unfile(&data, &["nowhere".to_owned()]).unwrap();
        assert_eq!(std::fs::read(data.join(FILING_FILE)).unwrap(), before, "rewritten for nothing");
        let bare = scratch("unfile-bare");
        unfile(&bare, &["gone".to_owned()]).unwrap();
        assert!(!bare.join(FILING_FILE).exists(), "a filing was created");
    }

    /// The rule this module exists to keep: the filing crosses the wire, the paths do not.
    #[test]
    fn a_filed_path_never_reaches_the_wire() {
        let boards = [board_at("alpha", "Alpha", 4_000), board_at("beta", "Beta", 3_000)];
        let filing = filing_from(&format!(
            r#"{{"spaces":[{{"name":"Reference","boards":["{}"],"pinned":true}}],
                 "starred":["{}"],
                 "trashed":[{{"path":"{}","at":1785544454}}]}}"#,
            filed("alpha"),
            filed("alpha"),
            filed("beta"),
        ));

        let body = render(&boards, &filing, None);
        let value = parsed(&body);

        // The filing itself did arrive — without this the assertions below pass on a route
        // that answers with nothing at all, which is the failure they exist to distinguish.
        assert_eq!(value["boards"][0]["starred"].as_bool(), Some(true));
        assert_eq!(value["boards"][0]["space"], "Reference");
        assert_eq!(value["boards"][1]["trashed"].as_u64(), Some(1_785_544_454));

        assert!(!body.contains(FILING_ROOT), "a server path reached the wire:\n{body}");
        assert!(!body.contains("/home/"), "a home directory reached the wire:\n{body}");
        // The extension is the other half of a path and is just as identifying in a URL bar.
        assert!(!body.contains(".vellum"), "a board's file name reached the wire:\n{body}");
    }

    /// Filing that names a board this data directory does not hold is dropped.
    ///
    /// This is the case a `parent == --data` check gets wrong for *every* entry, and it is
    /// also how a board deleted on the Mac stops being counted here.
    #[test]
    fn filing_that_names_a_board_this_server_does_not_hold_is_dropped() {
        let boards = [board_at("alpha", "Alpha", 4_000)];
        // A stem obviously unlike anything in the listing, so the assertion cannot pass by
        // colliding with a live board.
        let filing = filing_from(&format!(
            r#"{{"spaces":[{{"name":"Reference","boards":["{}","{}"],"pinned":false}}],
                 "starred":["{}"],
                 "trashed":[{{"path":"{}","at":1785544454}}]}}"#,
            filed("not-on-this-server"),
            filed("gone-long-ago"),
            filed("not-on-this-server"),
            filed("gone-long-ago"),
        ));

        let value = parsed(&render(&boards, &filing, None));

        assert_eq!(value["boards"].as_array().map(|a| a.len()), Some(1), "the live board vanished");
        assert_eq!(value["boards"][0]["starred"].as_bool(), Some(false));
        assert!(value["boards"][0]["space"].is_null());
        assert!(value["boards"][0]["trashed"].is_null());
        // The folder is still listed — the user made it — and it counts nothing.
        assert_eq!(value["spaces"][0]["name"], "Reference");
        assert_eq!(value["spaces"][0]["boards"].as_u64(), Some(0));
    }

    /// No sidecar at all is the ordinary case, not an error.
    #[test]
    fn a_sidecar_that_is_absent_reads_as_no_filing_at_all() {
        let dir = scratch("absent");
        let filing = read_filing(&dir);
        assert!(filing.spaces.is_empty() && filing.starred.is_empty() && filing.trashed.is_empty());

        let value = parsed(&render(&[board_at("alpha", "Alpha", 1)], &filing, None));
        assert_eq!(value["boards"].as_array().map(|a| a.len()), Some(1));
        assert_eq!(value["spaces"].as_array().map(|a| a.len()), Some(0));
    }

    /// A malformed sidecar loses the filing and never the boards.
    #[test]
    fn a_sidecar_that_will_not_parse_still_answers_with_every_board() {
        let dir = scratch("malformed");
        std::fs::write(dir.join("library.json"), b"{\"spaces\": [ truncated").unwrap();

        let filing = read_filing(&dir);
        assert!(filing.spaces.is_empty(), "a half-written sidecar must degrade, not carry junk");

        let boards = [board_at("alpha", "Alpha", 2), board_at("beta", "Beta", 1)];
        let value = parsed(&render(&boards, &filing, None));
        let count = value["boards"].as_array().map(|a| a.len());
        assert_eq!(count, Some(2), "boards were lost along with the filing");
        assert_eq!(value["spaces"].as_array().map(|a| a.len()), Some(0));
    }

    /// The twenty other keys in a real sidecar, and one no build has ever written.
    ///
    /// This is the test that fails the day somebody adds `deny_unknown_fields` for tidiness,
    /// which would make every future desktop release break this route.
    #[test]
    fn every_other_key_in_a_real_sidecar_is_ignored() {
        let filing = filing_from(&format!(
            r#"{{"theme":"light","accent":"Teal","glass_opacity":160,"minimap":true,
                 "speech":null,"link_previews":null,"attached_archives":[],"start_views":[],
                 "last_board":"{}","a_key_from_a_later_release":{{"nested":[1,2,3]}},
                 "spaces":[{{"name":"Reference","boards":["{}"],"pinned":true}}],
                 "starred":["{}"],
                 "trashed":[]}}"#,
            filed("alpha"),
            filed("alpha"),
            filed("alpha"),
        ));

        let value = parsed(&render(&[board_at("alpha", "Alpha", 1)], &filing, None));
        assert_eq!(value["boards"][0]["space"], "Reference");
        assert_eq!(value["boards"][0]["starred"].as_bool(), Some(true));
        assert_eq!(value["spaces"][0]["pinned"].as_bool(), Some(true));
    }

    /// A title is arbitrary user text and must survive as itself.
    #[test]
    fn a_title_with_a_quote_and_a_newline_stays_parseable() {
        let awkward = "He said \"go\"\nnow\\then\ttabbed";
        let boards = [board_at("alpha", awkward, 1)];
        // The folder name is user typing too, and it goes through the same escaper.
        let filing = filing_from(&format!(
            r#"{{"spaces":[{{"name":"Quote \" and \\ backslash",
                             "boards":["{}"],"pinned":false}}]}}"#,
            filed("alpha"),
        ));

        let value = parsed(&render(&boards, &filing, None));
        assert_eq!(value["boards"][0]["title"], awkward, "the title did not round-trip");
        assert_eq!(value["boards"][0]["space"], "Quote \" and \\ backslash");
    }

    /// A hand-edited sidecar can file one board twice; the answer must still be one answer.
    #[test]
    fn a_board_in_two_folders_is_reported_and_counted_once() {
        let boards = [board_at("alpha", "Alpha", 1)];
        let filing = filing_from(&format!(
            r#"{{"spaces":[{{"name":"First","boards":["{}"],"pinned":false}},
                           {{"name":"Second","boards":["{}"],"pinned":false}}]}}"#,
            filed("alpha"),
            filed("alpha"),
        ));

        let value = parsed(&render(&boards, &filing, None));
        assert_eq!(value["boards"][0]["space"], "First", "the first record must win");
        let counted: u64 = value["spaces"]
            .as_array()
            .unwrap()
            .iter()
            .map(|space| space["boards"].as_u64().unwrap())
            .sum();
        assert_eq!(counted, 1, "the board was counted in both folders");
    }

    /// Recently deleted hides a board from its folder's count and not from the list.
    #[test]
    fn a_deleted_board_is_not_counted_in_its_folder_but_is_still_listed() {
        let boards = [board_at("alpha", "Alpha", 2), board_at("beta", "Beta", 1)];
        let filing = filing_from(&format!(
            r#"{{"spaces":[{{"name":"Reference","boards":["{}","{}"],"pinned":false}}],
                 "trashed":[{{"path":"{}","at":1785544454}}]}}"#,
            filed("alpha"),
            filed("beta"),
            filed("beta"),
        ));

        let value = parsed(&render(&boards, &filing, None));
        // Still on the list, still filed, and carrying the time it was deleted — the client
        // needs all three to draw it in Recently deleted and to put it back.
        assert_eq!(value["boards"][1]["space"], "Reference");
        assert_eq!(value["boards"][1]["trashed"].as_u64(), Some(1_785_544_454));
        // But the folder says one, because one is what the client can show in it.
        assert_eq!(value["spaces"][0]["boards"].as_u64(), Some(1));
    }

    /// The client bands on the order, so the order is part of the answer.
    #[test]
    fn the_board_order_is_the_order_list_boards_gave() {
        let boards = [
            board_at("newest", "Newest", 9_000),
            board_at("middle", "Middle", 5_000),
            board_at("oldest", "Oldest", 1_000),
        ];
        let value = parsed(&render(&boards, &Filing::default(), None));
        let ids: Vec<&str> =
            value["boards"].as_array().unwrap().iter().map(|b| b["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["newest", "middle", "oldest"]);
        // And the clock is milliseconds, which is the half a client can silently get wrong.
        assert_eq!(value["boards"][0]["modified"].as_u64(), Some(9_000));
    }

    // ----- POST /api/v1/library -----------------------------------------------------------

    /// The keys this server does not model must survive a filing arriving.
    ///
    /// ⚠ **This is the test that matters most in this file.** The Mac's sidecar carries the
    /// theme, the accent, the translucency switch and the archived layer's six answers.
    /// Deserialising into [`Filing`] and writing it back would drop every one of them, and the
    /// boards would look perfectly fine while the user's settings quietly went.
    #[test]
    fn a_filing_merge_keeps_the_keys_this_server_does_not_model() {
        let existing = br#"{"theme":"dark","minimap":true,"spaces":[],"starred":["old.vellum"]}"#;
        let sent = br#"{"spaces":[{"name":"Cars","boards":["a.vellum"],"pinned":true}],
                        "starred":["a.vellum"],"trashed":[]}"#;
        let out = merged(sent, Some(existing)).expect("a good filing was refused");
        let value: serde_json::Value = serde_json::from_slice(&out).expect("the merge is not JSON");
        assert_eq!(value["theme"], "dark", "an unmodelled key was dropped");
        assert_eq!(value["minimap"], true, "an unmodelled key was dropped");
        assert_eq!(value["spaces"][0]["name"], "Cars");
        assert_eq!(value["starred"][0], "a.vellum", "the old star survived the replacement");
    }

    /// A key absent on the wire is absent afterwards, so unstarring on the Mac reaches here.
    #[test]
    fn a_key_the_desktop_omits_is_removed_rather_than_kept() {
        let existing = br#"{"theme":"light","starred":["a.vellum"]}"#;
        let out = merged(br#"{"spaces":[],"trashed":[]}"#, Some(existing)).expect("refused");
        let value: serde_json::Value = serde_json::from_slice(&out).unwrap();
        assert!(value.get("starred").is_none(), "a dropped star came back");
        assert_eq!(value["theme"], "light", "an unmodelled key went with it");
    }

    /// A body that is not a filing is refused before anything is written.
    #[test]
    fn a_body_that_is_not_a_filing_is_refused() {
        assert!(merged(b"{ not json", None).is_none());
        assert!(merged(b"[1,2,3]", None).is_none(), "an array is not a filing");
        assert!(
            merged(br#"{"spaces":7}"#, None).is_none(),
            "a filing whose spaces is a number was accepted"
        );
    }

    /// The round trip this whole route exists for: what the desktop sends, a `GET` reports.
    #[test]
    fn a_filing_that_was_merged_is_read_back_by_the_get() {
        let out = merged(
            br#"{"spaces":[{"name":"Cars","boards":["one.vellum"],"pinned":true}],
                 "starred":["one.vellum"],"trashed":[]}"#,
            None,
        )
        .expect("refused");
        let filing: Filing = serde_json::from_slice(&out).expect("the merge does not parse back");
        let body = render(&[board_at("one", "One", 10)], &filing, None);
        let value = parsed(&body);
        assert_eq!(value["boards"][0]["starred"].as_bool(), Some(true));
        assert_eq!(value["boards"][0]["space"], "Cars");
        assert_eq!(value["spaces"][0]["pinned"].as_bool(), Some(true));
        assert_eq!(value["spaces"][0]["boards"].as_u64(), Some(1));
    }

    /// The bug this merge exists for, with both writers: the desktop pushes without reading,
    /// the tab files a board in between, and the next push keeps what the tab did while it
    /// takes what the desktop changed.
    #[test]
    fn a_push_without_if_match_keeps_what_the_tab_did_since_the_last_one() {
        let first = br#"{"spaces":[{"name":"Cars","boards":["bmw.vellum"],"pinned":false}],
                         "starred":["bmw.vellum"],"trashed":[]}"#;
        let disk = pushed(first, Some(br#"{"theme":"dark"}"#)).expect("refused");
        // The tab: a folder of its own with its own board, a star, and `bmw` deleted.
        let tab = br#"{"spaces":[{"name":"Cars","boards":["bmw.vellum"],"pinned":false},
                                  {"name":"Tab","boards":["made-here.vellum"],"pinned":true}],
                       "starred":["bmw.vellum","made-here.vellum"],
                       "trashed":[{"path":"bmw.vellum","at":1700000000}]}"#;
        let disk = merged(tab, Some(&disk)).expect("refused");
        // The desktop, which has seen none of that, pins Cars and stars `audi`.
        let second = br#"{"spaces":[{"name":"Cars","boards":["bmw.vellum"],"pinned":true}],
                          "starred":["bmw.vellum","audi.vellum"],"trashed":[]}"#;
        let disk = pushed(second, Some(&disk)).expect("refused");
        let filing: Filing = serde_json::from_slice(&disk).unwrap();
        let got = by_id(&filing);
        let pinned: BTreeMap<&str, bool> = got.folders.iter().map(|f| (f.name.as_str(), f.pinned)).collect();
        assert_eq!(pinned, BTreeMap::from([("Cars", true), ("Tab", true)]));
        assert_eq!(got.folders.iter().find(|f| f.name == "Tab").unwrap().boards, vec!["made-here"]);
        let stars: BTreeSet<&str> = got.starred.iter().map(String::as_str).collect();
        assert_eq!(stars, BTreeSet::from(["bmw", "made-here", "audi"]));
        assert_eq!(got.trashed, vec![("bmw".to_owned(), 1_700_000_000)], "the tab's delete was undone");
        let value: serde_json::Value = serde_json::from_slice(&disk).unwrap();
        assert_eq!(value["theme"], "dark", "an unmodelled key was dropped");
        assert_eq!(value[LAST_PUSH]["starred"], serde_json::json!(["bmw.vellum", "audi.vellum"]));
        // What the GET draws: the push's pin and star, the tab's folder and delete.
        let body = render(
            &[board_at("bmw", "BMW", 30), board_at("audi", "Audi", 20), board_at("made-here", "Mine", 10)],
            &filing,
            None,
        );
        assert!(!body.contains(LAST_PUSH), "the base reached the wire");
        let value = parsed(&body);
        let row = |id: &str| value["boards"].as_array().unwrap().iter().find(|b| b["id"] == id).unwrap().clone();
        assert_eq!(row("made-here")["space"], "Tab");
        assert_eq!(row("bmw")["trashed"].as_u64(), Some(1_700_000_000));
        assert_eq!(row("audi")["starred"], true);
    }

    /// The desktop's own changes still arrive whole: an unstar, an unfile, a folder deleted and
    /// a board restored, each a change since its last push.
    #[test]
    fn a_push_without_if_match_takes_back_what_the_desktop_took_back() {
        let first = br#"{"spaces":[{"name":"Cars","boards":["bmw.vellum","audi.vellum"],"pinned":true},
                                   {"name":"Old","boards":["dune.vellum"],"pinned":false}],
                         "starred":["bmw.vellum"],"trashed":[{"path":"vw.vellum","at":5}]}"#;
        let disk = pushed(first, None).expect("refused");
        let second = br#"{"spaces":[{"name":"Cars","boards":["bmw.vellum"],"pinned":true}],
                          "starred":[],"trashed":[]}"#;
        let disk = pushed(second, Some(&disk)).expect("refused");
        let got = by_id(&serde_json::from_slice::<Filing>(&disk).unwrap());
        let expected = vellum_store::filing::Filing {
            folders: vec![vellum_store::filing::Folder { name: "Cars".to_owned(), pinned: true, boards: vec!["bmw".to_owned()] }],
            starred: Vec::new(),
            trashed: Vec::new(),
        };
        assert!(got.agrees_with(&expected), "{got:?}");
    }

    /// A desktop that renames a folder takes the tab's boards in it along, and the tab's
    /// folder a push has never heard of stays.
    #[test]
    fn a_folder_the_desktop_renamed_keeps_the_tabs_boards() {
        let first = br#"{"spaces":[{"name":"Work","boards":["a.vellum"],"pinned":false}],"starred":[],"trashed":[]}"#;
        let disk = pushed(first, None).expect("refused");
        let tab = br#"{"spaces":[{"name":"Work","boards":["a.vellum","tab.vellum"],"pinned":false}],"starred":[],"trashed":[]}"#;
        let disk = merged(tab, Some(&disk)).expect("refused");
        let renamed = br#"{"spaces":[{"name":"Job","boards":["a.vellum"],"pinned":false}],"starred":[],"trashed":[]}"#;
        let disk = pushed(renamed, Some(&disk)).expect("refused");
        let got = by_id(&serde_json::from_slice::<Filing>(&disk).unwrap());
        assert_eq!(got.folders.len(), 1, "{got:?}");
        assert_eq!(got.folders[0].name, "Job");
        let boards: BTreeSet<&str> = got.folders[0].boards.iter().map(String::as_str).collect();
        assert_eq!(boards, BTreeSet::from(["a", "tab"]));
    }

    /// The first push without a base, and one onto a filing that will not parse.
    #[test]
    fn a_first_push_drops_nothing_and_a_damaged_filing_takes_the_push() {
        // A filing written by the tab alone, before any push: kept beside the push.
        let tab = br#"{"spaces":[{"name":"Tab","boards":["t.vellum"],"pinned":false}],"starred":["t.vellum"],"trashed":[]}"#;
        let disk = merged(tab, None).expect("refused");
        let push = br#"{"spaces":[{"name":"Mac","boards":["m.vellum"],"pinned":true}],"starred":["m.vellum"],"trashed":[]}"#;
        let got = by_id(&serde_json::from_slice::<Filing>(&pushed(push, Some(&disk)).unwrap()).unwrap());
        let names: BTreeSet<&str> = got.folders.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, BTreeSet::from(["Mac", "Tab"]));
        assert_eq!(got.starred.len(), 2);
        // Damaged on disk: the push is the filing.
        let out = pushed(push, Some(br#"{"spaces":7,"theme":"dark"}"#)).expect("refused");
        let value: serde_json::Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(value["spaces"][0]["name"], "Mac");
        assert_eq!(value["theme"], "dark");
        // And the body is checked as [`merged`] checks it.
        assert!(pushed(br#"{"spaces":7}"#, None).is_none());
        assert!(pushed(b"[1]", None).is_none());
    }

    /// A board deleted for good leaves the last push's copy too, so the same id sent again
    /// later is a board that push never named.
    #[test]
    fn unfiling_takes_a_board_out_of_the_last_push_as_well() {
        let dir = scratch("unfile-last-push");
        let push = br#"{"spaces":[{"name":"Cars","boards":["gone.vellum","kept.vellum"],"pinned":false}],
                        "starred":["gone.vellum"],"trashed":[{"path":"gone.vellum","at":9}]}"#;
        std::fs::write(dir.join(FILING_FILE), pushed(push, None).unwrap()).unwrap();
        unfile(&dir, &["gone".to_owned()]).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&std::fs::read(dir.join(FILING_FILE)).unwrap()).unwrap();
        for filing in [&value, &value[LAST_PUSH]] {
            assert_eq!(filing["starred"], serde_json::json!([]));
            assert_eq!(filing["trashed"], serde_json::json!([]));
            assert_eq!(filing["spaces"][0]["boards"], serde_json::json!(["kept.vellum"]));
        }
    }

    /// The pre-body gate: the type first, then the length, then the cap.
    #[test]
    fn a_filing_is_gated_by_its_type_and_its_own_cap() {
        let headers = |pairs: &[(&str, &str)]| -> BTreeMap<String, String> {
            pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
        };
        // Off the CORS safelist, or it is not a defence.
        for forgeable in
            ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]
        {
            let head = headers(&[("content-type", forgeable), ("content-length", "3")]);
            assert_eq!(
                content_length(&head).expect_err("a form type was accepted").status,
                415,
                "{forgeable} was not refused"
            );
        }
        let head = headers(&[("content-length", "3")]);
        assert_eq!(content_length(&head).expect_err("no type was accepted").status, 415);

        let good = |len: usize| headers(&[("content-type", "application/json"), ("content-length", &len.to_string())]);
        assert_eq!(content_length(&good(MAX_FILING)).unwrap(), MAX_FILING);
        let over = content_length(&good(MAX_FILING + 1)).expect_err("over the cap passed");
        assert_eq!(over.status, 413);
        assert!(over.message.contains("filing"), "the refusal names the wrong route: {}", over.message);

        // ⚠ The cap must be past `manage`'s, or a filing of six boards is refused as if it
        // were a board's name. Asserted rather than assumed: the two constants are in
        // different files and nothing else would notice them crossing.
        const { assert!(MAX_FILING > crate::manage::MAX_BODY) };
    }

    /// One path, two verbs. A drift between them is a 404 nobody can explain.
    #[test]
    fn the_write_route_is_the_read_route() {
        assert!(is_filing(PATH));
        assert!(!is_filing("/api/v1/libraryy"));
        assert!(!is_filing("/api/v1/boards"));
    }

}
