//! The desktop's own preferences, for the tab: "Fetch link previews", the two snapping
//! switches, the minimap, and each board's start view.
//!
//! ```text
//! GET  /api/v1/preferences
//!   -> {"link_previews":true,"align_objects":true,"snap_to_grid":false,"minimap":false,
//!       "revision":"…"}                                   ETag: "<revision>"
//! POST /api/v1/preferences      content-type: application/json, optional If-Match
//!   body: {"link_previews":false}   (any of the four; null puts one back to its default)
//!   -> the preferences, as GET answers them, 200 | 400 | 403 | 409
//! GET  /api/v1/boards/{id}/start-view  -> {"camera":[x,y,zoom]} or {"camera":null}
//! POST /api/v1/boards/{id}/start-view  body: {"camera":[x,y,zoom]} or {"camera":null}
//!   -> the same shape, 200 | 400 | 403 | 404 | 409
//! ```
//!
//! # Where they live, and why there
//!
//! The desktop keeps every one of them in `library.json`, beside the filing, under these keys
//! and with these defaults (`vellum-app`'s `Library`): `link_previews` on, `align_objects` on,
//! `snap_to_grid` off, `minimap` off, each `None` or absent meaning its default; and
//! `start_views`, a list of `{"board","camera":[x,y,zoom]}`, zoom in device pixels per world
//! unit. A server keeps its own copy of that file (`library_api.rs`), so a tab's preferences
//! are the same keys in the same place: a `library.json` carried between the two reads the same
//! on both. The desktop's filing push never sends them, so each machine keeps its own.
//!
//! Every write is `library_api`'s: a read-modify-write of the file as JSON under the records
//! lock, every key this server does not model carried through, `If-Match` honoured with 409
//! on a stale revision, and nothing written when nothing changes. The revision is the
//! library's own, so a preference written moves the filing's revision too (a tab holding one
//! reads again, as for any other write).
//!
//! Reading needs what listing boards needs. Writing needs `accounts::may_file`, the filing's
//! rule: the file is one for the whole server.
//!
//! # "Fetch link previews" is a promise, not a hint
//!
//! Off, `GET /api/v1/link-preview` makes no network request at all, for the page or for a
//! picture, and answers the card the desktop keeps when its own switch is off: the address and
//! the site's name from the host (`links.rs`). [`link_previews_on`] is read under the records
//! lock on every request: every writer of the file holds that lock, so it is never read half
//! written — a torn file would parse as nothing, and nothing means on.

use std::collections::BTreeMap;
use std::net::TcpStream;

use serde_json::{Map, Value};

use crate::library_api::{self, FILING_FILE};
use crate::serve::{Server, json_string, printable, respond, respond_with};

/// The list route.
pub(crate) const PATH: &str = "/api/v1/preferences";

/// The four switches: each key as the desktop spells it in `library.json`, and what it means
/// when the file does not say.
const SWITCHES: [(&str, bool); 4] = [
    ("link_previews", true),
    ("align_objects", true),
    ("snap_to_grid", false),
    ("minimap", false),
];

const START_PREFIX: &str = "/api/v1/boards/";
const START_SUFFIX: &str = "/start-view";

/// `/api/v1/boards/{id}/start-view` → the id, still percent-encoded.
pub(crate) fn start_view_target(path: &str) -> Option<&str> {
    let id = path.strip_prefix(START_PREFIX)?.strip_suffix(START_SUFFIX)?;
    (!id.is_empty() && !id.contains('/')).then_some(id)
}

/// The file as a JSON object, or an empty one for no file, a file that will not parse, or one
/// that is not an object — the desktop's own rule: a preference file that will not read is
/// the defaults.
fn object_of(bytes: Option<&[u8]>) -> Map<String, Value> {
    bytes
        .and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

/// A switch's value in the file: its bool, or the default for anything else.
fn switch(object: &Map<String, Value>, key: &str, default: bool) -> bool {
    object.get(key).and_then(Value::as_bool).unwrap_or(default)
}

/// The file's bytes as they are now, read under the records lock.
fn read_locked(server: &Server) -> anyhow::Result<Option<Vec<u8>>> {
    let _records = server.records.lock().map_err(|_| anyhow::anyhow!("records lock poisoned"))?;
    Ok(std::fs::read(server.config.data.join(FILING_FILE)).ok())
}

/// Whether this server may fetch a link's page and pictures. See the module header.
pub(crate) fn link_previews_on(server: &Server) -> anyhow::Result<bool> {
    let bytes = read_locked(server)?;
    Ok(switch(&object_of(bytes.as_deref()), "link_previews", true))
}

/// The preferences as both routes answer them.
fn preferences_json(bytes: Option<&[u8]>) -> String {
    let object = object_of(bytes);
    let switches: Vec<String> = SWITCHES
        .iter()
        .map(|&(key, default)| format!("\"{key}\":{}", switch(&object, key, default)))
        .collect();
    format!(
        "{{{},\"revision\":{}}}",
        switches.join(","),
        json_string(&library_api::revision_of(bytes))
    )
}

fn etag(bytes: Option<&[u8]>) -> [String; 1] {
    [format!("ETag: \"{}\"", library_api::revision_of(bytes))]
}

/// `GET /api/v1/preferences`.
pub(crate) fn get(server: &Server, stream: &TcpStream) -> anyhow::Result<()> {
    let bytes = read_locked(server)?;
    let body = preferences_json(bytes.as_deref());
    respond_with(stream, 200, "application/json", body.as_bytes(), server.origin(), &etag(bytes.as_deref()))
}

/// The switches a body changes: `Some` to set one, `None` (`null`) to put it back to its
/// default. `None` for a body that is anything else.
fn switch_changes(body: &[u8]) -> Option<Vec<(&'static str, Option<bool>)>> {
    let value: Value = serde_json::from_slice(body).ok()?;
    let mut changes = Vec::new();
    for (key, value) in value.as_object()? {
        let &(key, _) = SWITCHES.iter().find(|(name, _)| name == key)?;
        let value = match value {
            Value::Bool(on) => Some(*on),
            Value::Null => None,
            _ => return None,
        };
        changes.push((key, value));
    }
    Some(changes)
}

/// The shared write: under the records lock, `If-Match` checked, `change` applied to the file
/// as a JSON object, and the file written only when it changed. Answers the bytes the file now
/// holds, or the response already sent (`Err` of `Ok(())`).
fn write(
    server: &Server,
    headers: &BTreeMap<String, String>,
    stream: &TcpStream,
    change: impl FnOnce(&mut Map<String, Value>),
) -> anyhow::Result<Result<Option<Vec<u8>>, ()>> {
    let origin = server.origin();
    // Held from the read to the write, so the revision checked is the revision replaced.
    let _records = server.records.lock().map_err(|_| anyhow::anyhow!("records lock poisoned"))?;
    let file = server.config.data.join(FILING_FILE);
    let existing = std::fs::read(&file).ok();
    if let Some(expected) = headers.get("if-match")
        && !library_api::matches_revision(expected, &library_api::revision_of(existing.as_deref()))
    {
        let why = b"the library changed since you read it\n";
        respond_with(stream, 409, "text/plain", why, origin, &etag(existing.as_deref()))?;
        return Ok(Err(()));
    }
    let before = object_of(existing.as_deref());
    let mut object = before.clone();
    change(&mut object);
    if object == before && existing.is_some() {
        return Ok(Ok(existing));
    }
    let bytes = serde_json::to_vec_pretty(&Value::Object(object))?;
    // RULE ZERO: `--data` joined to the constant `library.json`, the preference sidecar
    // `library_api::receive` writes — never a board, and no part of the path comes from the
    // request. Every key this change does not name was carried through above; the same single
    // write, with the same recoverable failure, as `receive` explains.
    if let Err(error) = std::fs::write(&file, &bytes) {
        elog!(
            "velmd: could not store {}: {}",
            printable(&file.display().to_string()),
            printable(&error.to_string())
        );
        respond(stream, 500, "text/plain", b"could not store that preference\n", origin)?;
        return Ok(Err(()));
    }
    Ok(Ok(Some(bytes)))
}

/// `POST /api/v1/preferences`.
pub(crate) fn post(
    server: &Server,
    headers: &BTreeMap<String, String>,
    body: &[u8],
    caller: Option<&crate::accounts::Caller>,
    stream: &TcpStream,
) -> anyhow::Result<()> {
    let origin = server.origin();
    if !crate::accounts::may_file(server, caller) {
        let why = b"only an admin may change this library's preferences\n";
        return respond(stream, 403, "text/plain", why, origin);
    }
    let Some(changes) = switch_changes(body) else {
        let why = b"send an object of link_previews, align_objects, snap_to_grid or minimap, \
                    each true, false or null\n";
        return respond(stream, 400, "text/plain", why, origin);
    };
    let written = write(server, headers, stream, |object| {
        for (key, value) in changes {
            match value {
                Some(on) => object.insert(key.to_owned(), Value::Bool(on)),
                None => object.remove(key),
            };
        }
    })?;
    let Ok(bytes) = written else { return Ok(()) };
    let body = preferences_json(bytes.as_deref());
    respond_with(stream, 200, "application/json", body.as_bytes(), origin, &etag(bytes.as_deref()))
}

// ----- start views --------------------------------------------------------------------------

/// The start view of board `id` in the file: the first entry whose board's stem is `id`, as
/// every filed path is matched here (`library_api`'s header). `None` without one, or for one
/// whose camera is not three finite numbers.
fn start_view_in(object: &Map<String, Value>, id: &str) -> Option<[f64; 3]> {
    let views = object.get("start_views")?.as_array()?;
    let view = views.iter().find(|view| names_board(view, id))?;
    camera_of(view.get("camera")?)
}

/// Whether a `start_views` entry is board `id`'s.
fn names_board(view: &Value, id: &str) -> bool {
    view.get("board")
        .and_then(Value::as_str)
        .and_then(|board| library_api::stem_of(std::path::Path::new(board)))
        == Some(id)
}

/// `[x, y, zoom]`: three finite numbers, the zoom above zero.
fn camera_of(value: &Value) -> Option<[f64; 3]> {
    let parts = value.as_array()?;
    let [x, y, zoom] = parts.as_slice() else { return None };
    let camera = [x.as_f64()?, y.as_f64()?, zoom.as_f64()?];
    (camera.iter().all(|n| n.is_finite()) && camera[2] > 0.0).then_some(camera)
}

fn camera_json(camera: Option<[f64; 3]>) -> String {
    match camera {
        Some([x, y, zoom]) => format!("{{\"camera\":[{x},{y},{zoom}]}}"),
        None => "{\"camera\":null}".to_owned(),
    }
}

/// Whether board `id` is one this server holds, under the board lock (listing opens boards).
fn holds(server: &Server, id: &str) -> anyhow::Result<bool> {
    let _guard = server.boards.lock().map_err(|_| anyhow::anyhow!("board lock poisoned"))?;
    Ok(crate::serve::board_by_id(&server.config.data, id).is_some())
}

/// `GET /api/v1/boards/{id}/start-view`. The caller's visibility is checked by the router.
pub(crate) fn start_view(server: &Server, id: &str, stream: &TcpStream) -> anyhow::Result<()> {
    let origin = server.origin();
    if !holds(server, id)? {
        return respond(stream, 404, "text/plain", b"no such board\n", origin);
    }
    let bytes = read_locked(server)?;
    let body = camera_json(start_view_in(&object_of(bytes.as_deref()), id));
    respond_with(stream, 200, "application/json", body.as_bytes(), origin, &etag(bytes.as_deref()))
}

/// `POST /api/v1/boards/{id}/start-view`. The caller's visibility is checked by the router.
pub(crate) fn set_start_view(
    server: &Server,
    id: &str,
    headers: &BTreeMap<String, String>,
    body: &[u8],
    caller: Option<&crate::accounts::Caller>,
    stream: &TcpStream,
) -> anyhow::Result<()> {
    let origin = server.origin();
    if !crate::accounts::may_file(server, caller) {
        let why = b"only an admin may change this library's preferences\n";
        return respond(stream, 403, "text/plain", why, origin);
    }
    let camera = serde_json::from_slice::<Value>(body).ok().and_then(|value| {
        let object = value.as_object()?;
        if object.len() != 1 {
            return None;
        }
        match object.get("camera")? {
            Value::Null => Some(None),
            camera => camera_of(camera).map(Some),
        }
    });
    let Some(camera) = camera else {
        let why = b"send {\"camera\":[x,y,zoom]} with a zoom above zero, or {\"camera\":null}\n";
        return respond(stream, 400, "text/plain", why, origin);
    };
    if !holds(server, id)? {
        return respond(stream, 404, "text/plain", b"no such board\n", origin);
    }
    let written = write(server, headers, stream, |object| {
        let mut views = match object.remove("start_views") {
            Some(Value::Array(views)) => views,
            _ => Vec::new(),
        };
        // The desktop's `set_start_view`: any entry for this board goes, and the new one is
        // added in the desktop's own shape, the board named the way a pushed filing names it.
        views.retain(|view| !names_board(view, id));
        if let Some([x, y, zoom]) = camera {
            views.push(serde_json::json!({
                "board": format!("{id}.{}", vellum_store::BOARD_EXTENSION),
                "camera": [x, y, zoom],
            }));
        }
        object.insert("start_views".to_owned(), Value::Array(views));
    })?;
    let Ok(bytes) = written else { return Ok(()) };
    let body = camera_json(start_view_in(&object_of(bytes.as_deref()), id));
    respond_with(stream, 200, "application/json", body.as_bytes(), origin, &etag(bytes.as_deref()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The desktop's defaults, and what a file says over them.
    #[test]
    fn a_switch_is_its_bool_or_the_desktops_default() {
        let none = preferences_json(None);
        let value: Value = serde_json::from_str(&none).unwrap();
        assert_eq!(value["link_previews"], true);
        assert_eq!(value["align_objects"], true);
        assert_eq!(value["snap_to_grid"], false);
        assert_eq!(value["minimap"], false);
        assert_eq!(value["revision"], library_api::revision_of(None));

        let file = br#"{"link_previews":false,"align_objects":null,"snap_to_grid":"yes","minimap":true,"spaces":[]}"#;
        let value: Value = serde_json::from_str(&preferences_json(Some(file))).unwrap();
        assert_eq!(value["link_previews"], false);
        assert_eq!(value["align_objects"], true, "null is the default");
        assert_eq!(value["snap_to_grid"], false, "a value that is not a bool is the default");
        assert_eq!(value["minimap"], true);

        let broken: Value = serde_json::from_str(&preferences_json(Some(b"{\"link_previews\":fal"))).unwrap();
        assert_eq!(broken["link_previews"], true, "a file that will not parse is the defaults");
    }

    #[test]
    fn only_the_four_switches_are_changed_and_only_to_a_bool_or_null() {
        assert_eq!(
            switch_changes(br#"{"minimap":true,"link_previews":null}"#),
            Some(vec![("link_previews", None), ("minimap", Some(true))])
        );
        assert_eq!(switch_changes(b"{}"), Some(Vec::new()));
        for body in [&br#"{"theme":"dark"}"#[..], br#"{"minimap":1}"#, b"[]", b"no"] {
            assert_eq!(switch_changes(body), None, "{}", String::from_utf8_lossy(body));
        }
    }

    /// A start view is found by the board's stem, whichever machine's path names it, and only a
    /// usable camera is one.
    #[test]
    fn a_start_view_is_matched_by_stem_and_checked() {
        let file: Value = serde_json::json!({ "start_views": [
            { "board": "/Users/somebody/Library/Application Support/Vellum/boards/trip.vellum", "camera": [1.5, -2.0, 0.5] },
            { "board": "zero.vellum", "camera": [0.0, 0.0, 0.0] },
            { "board": "short.vellum", "camera": [1.0, 2.0] },
        ]});
        let object = file.as_object().unwrap();
        assert_eq!(start_view_in(object, "trip"), Some([1.5, -2.0, 0.5]));
        assert_eq!(start_view_in(object, "zero"), None, "a zoom of zero is no camera");
        assert_eq!(start_view_in(object, "short"), None);
        assert_eq!(start_view_in(object, "missing"), None);
        assert_eq!(camera_json(Some([1.5, -2.0, 0.5])), r#"{"camera":[1.5,-2,0.5]}"#);
        assert_eq!(camera_json(None), r#"{"camera":null}"#);
        assert_eq!(start_view_target("/api/v1/boards/My%20trip/start-view"), Some("My%20trip"));
        assert_eq!(start_view_target("/api/v1/boards//start-view"), None);
        assert_eq!(start_view_target("/api/v1/boards/a/b/start-view"), None);
    }
}
