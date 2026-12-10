//! A board's restore points, for the tab's History panel.
//!
//! ```text
//! GET  /api/v1/boards/{id}/history          -> {"points":[{"id","created","label","automatic",
//!                                                           "title","items","bytes"}]}
//! GET  /api/v1/boards/{id}/history/{point}  -> that point's Loro snapshot, octet-stream
//! POST /api/v1/boards/{id}/history          application/json {"label":"..."}
//!                                             -> {"id":n,"label":"..."}
//! ```
//!
//! Points come newest first, exactly as `BoardDb::restore_points` lists them. `created` is
//! **milliseconds** since the epoch, like `modified` everywhere else in this API.
//!
//! # No restore route, on purpose
//!
//! `BoardDb::restore` rewrites a board's chunk chain to hold the old snapshot alone. That is
//! right for one desktop and wrong for anything that syncs: every peer still holding the newer
//! operations merges them straight back in, and the history between the two is gone from the
//! file. So the tab restores the way a collaborative document must — it computes
//! `LoroDoc::revert_to(<the point's frontiers>)` on its own copy, which produces *forward*
//! operations, and sends them through `/sync` like any other edit. The restore is then undoable,
//! every peer converges on it, and `/sync` stays the one route that changes an existing board's
//! document. This module only lists points, hands one out, and takes a labelled one.
//!
//! # Automatic points
//!
//! [`automatic_point`] is called by `/sync` and by renaming, after a save that changed a board,
//! on the desktop's own schedule (`vellum_store::AutosaveConfig::default()`): at most one every
//! five minutes of a board changing, the newest twenty kept. Without it a board edited only in
//! a tab would never gain history. Labelled points — the tab's "Save this version", the point
//! taken before a restore, `sync.rs`'s "before the first change from the web" — are never
//! pruned.
//!
//! # 🛑 RULE ZERO
//!
//! A restore point is a row inside the board's own SQLite file. Taking one adds a row; pruning
//! deletes only automatic rows past the newest twenty, which is exactly what the desktop's
//! autosave does to the same table. No file is created, moved, truncated or removed here.

use std::net::TcpStream;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use vellum_doc::Board;
use vellum_store::{AutosaveConfig, BoardDb};

use crate::serve::{Server, board_by_id, json_string, respond};

const PATH_PREFIX: &str = "/api/v1/boards/";

/// The longest label a person can give a point. The desktop's own labels are a sentence.
pub const MAX_LABEL: usize = 120;

/// `/api/v1/boards/{id}/history` → `(id, None)`; `.../history/{point}` → `(id, Some(point))`.
///
/// Both still percent-encoded: the caller decodes the id, as every board route does.
pub(crate) fn target(path: &str) -> Option<(&str, Option<&str>)> {
    let rest = path.strip_prefix(PATH_PREFIX)?;
    let (id, tail) = rest.split_once('/')?;
    if id.is_empty() {
        return None;
    }
    if tail == "history" {
        return Some((id, None));
    }
    let point = tail.strip_prefix("history/")?;
    (!point.is_empty() && !point.contains('/')).then_some((id, Some(point)))
}

/// Milliseconds since the epoch, `0` for a clock the point predates.
fn millis(at: SystemTime) -> u128 {
    at.duration_since(UNIX_EPOCH).map_or(0, |since| since.as_millis())
}

/// `GET /api/v1/boards/{id}/history`.
pub(crate) fn list(server: &Server, id: &str, stream: &TcpStream) -> anyhow::Result<()> {
    let origin = server.origin();
    let points = {
        let _guard = server.boards.lock().map_err(|_| anyhow::anyhow!("board lock poisoned"))?;
        let Some(path) = board_by_id(&server.config.data, id) else {
            return respond(stream, 404, "text/plain", b"no such board\n", origin);
        };
        BoardDb::open_existing(&path)?.restore_points()?
    };
    let rows: Vec<String> = points
        .iter()
        .map(|point| {
            let label = point.label.as_deref().map_or_else(|| "null".to_owned(), json_string);
            format!(
                "{{\"id\":{},\"created\":{},\"label\":{label},\"automatic\":{},\"title\":{},\
                 \"items\":{},\"bytes\":{}}}",
                point.id,
                millis(point.created),
                point.automatic,
                json_string(&point.title),
                point.item_count,
                point.snapshot_bytes,
            )
        })
        .collect();
    let body = format!("{{\"points\":[{}]}}", rows.join(","));
    respond(stream, 200, "application/json", body.as_bytes(), origin)
}

/// `GET /api/v1/boards/{id}/history/{point}`: the point's document, as snapshot bytes.
///
/// Decoded and re-encoded rather than handed out raw, which is also the check that the point
/// still loads: a point that cannot become a board is a 500 here, not a broken preview later.
pub(crate) fn read(
    server: &Server,
    id: &str,
    point: &str,
    stream: &TcpStream,
) -> anyhow::Result<()> {
    let origin = server.origin();
    let Ok(point) = point.parse::<i64>() else {
        return respond(stream, 400, "text/plain", b"that is not a restore point id\n", origin);
    };
    let bytes = {
        let _guard = server.boards.lock().map_err(|_| anyhow::anyhow!("board lock poisoned"))?;
        let Some(path) = board_by_id(&server.config.data, id) else {
            return respond(stream, 404, "text/plain", b"no such board\n", origin);
        };
        let Some(board) = BoardDb::open_existing(&path)?.read_restore_point(point)? else {
            return respond(stream, 404, "text/plain", b"no such restore point\n", origin);
        };
        board.to_bytes()?
    };
    respond(stream, 200, "application/octet-stream", &bytes, origin)
}

#[derive(Deserialize)]
struct LabelBody {
    label: String,
}

/// The label in a `POST` body, or why it is refused.
fn label_in(body: &[u8]) -> Result<String, &'static str> {
    let Ok(parsed) = serde_json::from_slice::<LabelBody>(body) else {
        return Err("send {\"label\":\"...\"}\n");
    };
    let label = parsed.label.trim();
    if label.is_empty() {
        return Err("a restore point needs a label\n");
    }
    if label.chars().count() > MAX_LABEL {
        return Err("that label is longer than 120 characters\n");
    }
    if label.chars().any(char::is_control) {
        return Err("a label cannot contain control characters\n");
    }
    Ok(label.to_owned())
}

/// `POST /api/v1/boards/{id}/history`: a labelled point of the board as it is now.
pub(crate) fn create(
    server: &Server,
    id: &str,
    body: &[u8],
    stream: &TcpStream,
) -> anyhow::Result<()> {
    let origin = server.origin();
    let label = match label_in(body) {
        Ok(label) => label,
        Err(reason) => return respond(stream, 400, "text/plain", reason.as_bytes(), origin),
    };
    let made = {
        let _guard = server.boards.lock().map_err(|_| anyhow::anyhow!("board lock poisoned"))?;
        let Some(path) = board_by_id(&server.config.data, id) else {
            return respond(stream, 404, "text/plain", b"no such board\n", origin);
        };
        let mut db = BoardDb::open_existing(&path)?;
        let Some(board) = db.load()? else {
            return respond(stream, 404, "text/plain", b"that board holds no snapshot\n", origin);
        };
        let made = labelled_point(&mut db, &board, &label)?;
        db.close()?;
        made
    };
    let body = format!("{{\"id\":{},\"label\":{}}}", made.0, json_string(&made.1));
    respond(stream, 200, "application/json", body.as_bytes(), origin)
}

/// A labelled, permanent restore point of `board`, and the label it ended up with.
///
/// ⚠ **The store does not repeat a point whose state is unchanged**: asking for one when the
/// newest point already holds exactly this state answers with that point. If that point is
/// automatic, it is given this label — otherwise the label would be lost and the state it was
/// meant to keep would be pruned with the next twenty automatic points. If it already has a
/// label, that label stays (it is permanent either way), and is what this answers.
pub(crate) fn labelled_point(
    db: &mut BoardDb,
    board: &Board,
    label: &str,
) -> anyhow::Result<(i64, String)> {
    let id = db.create_restore_point(board, label)?;
    let point = db.restore_points()?.into_iter().find(|point| point.id == id);
    match point {
        Some(point) if point.automatic => {
            db.label_restore_point(id, label)?;
            Ok((id, label.to_owned()))
        }
        Some(point) => Ok((id, point.label.unwrap_or_else(|| label.to_owned()))),
        None => Ok((id, label.to_owned())),
    }
}

/// Takes an automatic point of `board` if one is due, on the desktop's schedule.
///
/// Due when the board has no automatic point yet, or when the newest one — newest by **id**,
/// the order they were taken in, not by the clock — is at least one interval old. Ordering by
/// id is what keeps a clock that jumps backwards from producing a point on every save: the
/// comparison is always against the point taken last, whatever time it claims.
///
/// Called only after a save that wrote, so a point is never taken of a board that did not
/// change. Answers whether one was due — then taken, or found already there: the store does
/// not repeat a point whose state the newest point already holds.
pub(crate) fn automatic_point(db: &mut BoardDb, board: &Board) -> anyhow::Result<bool> {
    let config = AutosaveConfig::default();
    let Some(interval) = config.restore_point_interval else { return Ok(false) };
    let points = db.restore_points()?;
    let due = match points.iter().find(|point| point.automatic) {
        None => true,
        Some(latest) => match SystemTime::now().duration_since(latest.created) {
            Ok(age) => age >= interval,
            // The clock is behind the newest point. Due only if it is behind by more than an
            // interval — a real jump rather than two saves in the same instant.
            Err(behind) => behind.duration() >= interval,
        },
    };
    if due {
        db.create_automatic_restore_point(board)?;
        db.prune_restore_points(config.restore_points_kept)?;
    }
    Ok(due)
}

#[cfg(test)]
mod tests {
    use super::*;
    use vellum_doc::{ItemKind, NewItem, Placement, StyledText};

    fn scratch(name: &str) -> std::path::PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("velmd-history-{name}-{n}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn a_board(words: &str) -> Board {
        let mut board = Board::new();
        board.set_title("History").unwrap();
        board
            .add(NewItem::new(
                ItemKind::Sticky { text: StyledText::plain(words), background: None },
                Placement::new(0.0, 0.0, 199.0, 228.0),
            ))
            .unwrap();
        board
    }

    #[test]
    fn the_history_paths_name_a_board_and_perhaps_a_point() {
        assert_eq!(target("/api/v1/boards/notes/history"), Some(("notes", None)));
        assert_eq!(target("/api/v1/boards/notes/history/12"), Some(("notes", Some("12"))));
        assert_eq!(target("/api/v1/boards/BMW%202020/history"), Some(("BMW%202020", None)));
        for not in [
            "/api/v1/boards//history",
            "/api/v1/boards/notes/history/",
            "/api/v1/boards/notes/history/1/2",
            "/api/v1/boards/notes/historyx",
            "/api/v1/boards/notes/sync",
            "/api/v1/boards/notes",
        ] {
            assert_eq!(target(not), None, "{not} was taken for a history path");
        }
    }

    #[test]
    fn a_label_is_one_short_printable_line() {
        assert_eq!(
            label_in(br#"{"label":"  Before the review  "}"#),
            Ok("Before the review".into())
        );
        assert!(label_in(br#"{"label":""}"#).is_err());
        assert!(label_in(br#"{"label":"   "}"#).is_err());
        assert!(label_in(br#"{"label":"a\nb"}"#).is_err());
        assert!(label_in(format!(r#"{{"label":"{}"}}"#, "x".repeat(121)).as_bytes()).is_err());
        assert!(label_in(format!(r#"{{"label":"{}"}}"#, "é".repeat(120)).as_bytes()).is_ok());
        assert!(label_in(b"{}").is_err());
        assert!(label_in(b"not json").is_err());
    }

    /// The first save of a board with no automatic point takes one; the next save inside the
    /// interval does not. That is the desktop's schedule, and it is what keeps a tab that
    /// syncs every second from filling the table.
    #[test]
    fn an_automatic_point_is_taken_once_per_interval() {
        let dir = scratch("schedule");
        let path = dir.join("board.vellum");
        let mut db = BoardDb::open(&path).unwrap();
        let board = a_board("first");
        db.save(&board).unwrap();

        assert!(automatic_point(&mut db, &board).unwrap(), "no point on the first change");
        assert!(!automatic_point(&mut db, &board).unwrap(), "a second point inside 5 minutes");
        let points = db.restore_points().unwrap();
        assert_eq!(points.iter().filter(|p| p.automatic).count(), 1);
    }

    /// A labelled point is not an automatic one, so it neither satisfies the schedule nor is
    /// ever pruned by it.
    #[test]
    fn a_labelled_point_does_not_count_as_an_automatic_one() {
        let dir = scratch("labelled");
        let mut db = BoardDb::open(dir.join("board.vellum")).unwrap();
        let board = a_board("labelled");
        db.save(&board).unwrap();
        db.create_restore_point(&board, "kept by hand").unwrap();
        let changed = a_board("labelled, then changed");
        db.save(&changed).unwrap();
        assert!(automatic_point(&mut db, &changed).unwrap());
        let points = db.restore_points().unwrap();
        assert_eq!(points.len(), 2);
        assert!(points.iter().any(|p| p.label.as_deref() == Some("kept by hand")));
        assert!(points.iter().any(|p| p.automatic));
    }

    /// "Save this version" right after an automatic point of the same state must still leave a
    /// labelled, permanent point — the store's deduplication would otherwise hand back the
    /// automatic one, unlabelled and prunable.
    #[test]
    fn a_label_asked_for_over_an_automatic_point_of_the_same_state_keeps_it() {
        let dir = scratch("promote");
        let mut db = BoardDb::open(dir.join("board.vellum")).unwrap();
        let board = a_board("same");
        db.save(&board).unwrap();
        assert!(automatic_point(&mut db, &board).unwrap());
        let (id, label) = labelled_point(&mut db, &board, "Before the review").unwrap();
        assert_eq!(label, "Before the review");
        let points = db.restore_points().unwrap();
        assert_eq!(points.len(), 1, "a duplicate point was stored");
        assert_eq!(points[0].id, id);
        assert!(!points[0].automatic, "the kept state is still prunable");
        assert_eq!(points[0].label.as_deref(), Some("Before the review"));

        // A point that already has a label keeps it, and that is the label reported.
        let (again, kept) = labelled_point(&mut db, &board, "Another name").unwrap();
        assert_eq!((again, kept.as_str()), (id, "Before the review"));
    }
}
