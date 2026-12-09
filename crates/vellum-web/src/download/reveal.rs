//! Showing a search result: the camera on it, and the item selected.
//!
//! The desktop's `show_match` does both — `editor.select([id])`, fit the selection, back the zoom
//! off to 1.5 — and the tab's `focus_match` did only the camera, so a found item was on screen but
//! not *picked out*, and the next key press acted on whatever had been selected before.
//!
//! Two doors. [`velm_select_match`] is for `find.js`, which already has a scene id from `find()`
//! and has just called `focus_match`. [`velm_reveal_item`] is for a result from **another board**
//! (`GET /api/v1/search`), which arrives in the page's URL as a document id — `42@7` — because a
//! scene id means nothing outside the tab that minted it; [`velm_scene_of`] turns that document
//! id into the scene id `find()` uses, so the find bar can mark the same row.

use wasm_bindgen::prelude::*;

use vellum_doc::ItemId as DocId;

/// Selects the scene item `item` — after `focus_match` put it on screen. Answers whether it was
/// selected; `false` when editing is off (a selection is an editing state), or the item is gone.
#[wasm_bindgen]
pub fn velm_select_match(item: f64) -> bool {
    if !item.is_finite() || item < 0.0 || item.fract() != 0.0 {
        return false;
    }
    select(item as u64)
}

/// Puts the item with document id `item` (`"42@7"`) on screen and selects it.
///
/// Answers `"ok"`, or why not: `"busy"` (a frame held the board; ask again), `"missing"` (not on
/// this board — deleted since the search) or `"bad"` (not a document id). Plain words, because
/// `viewer.js` asks again on exactly `"busy"` and stops on anything else.
#[wasm_bindgen]
pub fn velm_reveal_item(item: &str) -> String {
    match scene_of(item) {
        Found::Scene(scene) => {
            // `focus_match` borrows the viewer itself, so no borrow is held across the call. It
            // answers `false` for a busy board and for an item that has no rectangle to fit; the
            // page asks again on `busy`, a few frames at most, so the second case ends as a
            // refusal rather than a loop.
            if !crate::focus_match(scene as f64) {
                return "busy".to_owned();
            }
            select(scene);
            "ok".to_owned()
        }
        Found::Missing => "missing".to_owned(),
        Found::Bad => "bad".to_owned(),
        Found::Busy => "busy".to_owned(),
    }
}

/// The scene id of the item with document id `item` (`"42@7"`), without moving anything: what
/// `find()` names that item's match by, so the find bar can mark the row of an item the page
/// was opened on. Answers `-1` when it is not on this board (or `item` is not a document id)
/// and `-2` while a frame holds the board.
#[wasm_bindgen]
pub fn velm_scene_of(item: &str) -> f64 {
    match scene_of(item) {
        Found::Scene(scene) => scene as f64,
        Found::Missing | Found::Bad => -1.0,
        Found::Busy => -2.0,
    }
}

enum Found {
    Scene(u64),
    Missing,
    Bad,
    Busy,
}

fn scene_of(item: &str) -> Found {
    let Ok(doc) = item.trim().parse::<DocId>() else {
        return Found::Bad;
    };
    let Some(held) = crate::edit::viewer() else {
        return Found::Busy;
    };
    let Ok(viewer) = held.try_borrow() else {
        return Found::Busy;
    };
    match viewer.projection.scene_id(doc) {
        Some(scene) => Found::Scene(scene),
        None => Found::Missing,
    }
}

fn select(scene: u64) -> bool {
    crate::with_viewer(false, |viewer| {
        if !viewer.edit.enabled() || viewer.projection.get(scene).is_none() {
            return false;
        }
        let crate::Viewer {
            edit, projection, ..
        } = &mut *viewer;
        edit.select(vec![scene], projection);
        edit.selection().contains(&scene)
    })
}
