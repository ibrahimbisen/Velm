//! *Edit ▸ Arrange*, *View ▸ Zoom to selection*, and the clipboard between board tabs: the
//! page's half of `vellum_project::arrange` (VP-ARRANGE).
//!
//! # What lives where
//!
//! The verbs themselves — bring forward and back, group, ungroup, the six alignments, the two
//! distributions, the selection's box — are `vellum_project::arrange`, the desktop's
//! `ActiveState` bodies moved into a crate both clients reach and tested there against
//! `vellum_ui`'s own command table. This module is only what a tab adds around them, in the
//! order the desktop's `run` does it:
//!
//! 1. **Availability first.** `Command::availability` — the desktop's own rule, the one that
//!    greys the row — decides whether the command runs at all. A chord for a greyed command is
//!    taken and does nothing, exactly as `vellum_ui::Command::shortcut` handling does.
//! 2. **Settle.** A caret mid-word and an eraser sweep each hold the board's one undo group
//!    open across calls; both are ended by their owners before anything else writes (trap 11),
//!    and a drag still in flight is cancelled so its preview is not written under.
//! 3. **One undo step.** Each command runs inside `crate::edit::grouped`, the crate's only
//!    begin/end pairing. Align and distribute are planned before the group is opened, so a
//!    command that would move nothing leaves no empty step behind.
//! 4. **Reproject, select, push.** Group selects the new group, ungroup the freed children —
//!    the desktop's `editor.select` — and `after_edit` sends the edit at once.
//!
//! # Answers
//!
//! Every export answers a JSON object and never panics: these are called from DOM listeners,
//! and `panic = "abort"` turns a panic into a dead tab with the board still on screen.

use wasm_bindgen::prelude::*;

use vellum_doc::ItemId as DocId;
use vellum_project::arrange::{self, ARRANGE_MENU, Command, Refusal};
use vellum_scene::ItemId as SceneId;

mod carry;

/// The one error word the page retries on rather than shows: a frame was holding the board.
const BUSY: &str = "busy";

fn refused(error: &str) -> String {
    serde_json::json!({ "ok": false, "error": error }).to_string()
}

fn busy() -> String {
    refused(BUSY)
}

/// *Edit ▸ Arrange*'s rows, in the desktop's order, with the desktop's labels and chords:
/// `[{"id","label","chord"} | null]`, `null` a separator. Plus `zoom`, the *Zoom to selection*
/// row, which the desktop keeps in the selection's own menu and under View.
///
/// From the table rather than from literals in the page, so the browser's submenu cannot come
/// to disagree with the desktop's about a word or a key: `vellum_project::arrange`'s tests
/// compare the table with `vellum_ui::command` itself.
#[wasm_bindgen]
pub fn velm_arrange_menu() -> String {
    let row = |command: Command| {
        serde_json::json!({
            "id": command.id(),
            "label": command.label(),
            "chord": command.chord(),
        })
    };
    let rows: Vec<serde_json::Value> = ARRANGE_MENU
        .iter()
        .map(|entry| entry.map_or(serde_json::Value::Null, row))
        .collect();
    serde_json::json!({ "rows": rows, "zoom": row(Command::ZoomToSelection) }).to_string()
}

/// What the selection is, and every command's availability for it:
/// `{"ok":true,"editable","selected","any_locked","all_locked","any_group","available":{id: null | reason}}`.
///
/// `available[id]` is `null` when the command can run and the desktop's sentence when its row
/// is greyed — the tooltip the desktop shows on hover.
#[wasm_bindgen]
pub fn velm_arrange_context() -> String {
    crate::with_viewer(busy(), |viewer| {
        let ctx = arrange::context(&viewer.projection, viewer.edit.selection());
        let available: serde_json::Map<String, serde_json::Value> = Command::ALL
            .iter()
            .map(|command| {
                let why = command.availability(&ctx).err();
                (command.id().to_owned(), why.map_or(serde_json::Value::Null, Into::into))
            })
            .collect();
        serde_json::json!({
            "ok": true,
            "editable": viewer.edit.enabled(),
            "selected": ctx.selected,
            "any_locked": ctx.any_locked,
            "all_locked": ctx.all_locked,
            "any_group": ctx.any_group,
            "available": available,
        })
        .to_string()
    })
}

/// Runs one *Arrange* command on the selection, by its id (`"group"`, `"align_left"`, …).
///
/// Answers `{"ok":true,"changed":n}` when it ran (`changed` 0 is a command that had nothing to
/// move — the top item brought forward), `{"ok":false,"disabled":reason}` when the desktop
/// would have greyed it, `{"ok":false,"say":sentence}` for the desktop's toast (everything
/// selected is locked, or a write that failed), and `{"ok":false,"error"}` otherwise —
/// `"busy"` meaning a frame held the board, to be asked again.
///
/// *Lock* and *Unlock* are not here: they are a style change (`style_selection`, the padlock),
/// which is the route every other door to them in the page takes. *Zoom to selection* is
/// [`velm_zoom_to_selection`], which moves the camera and not the board.
#[wasm_bindgen]
pub fn velm_arrange(verb: String) -> String {
    let Some(command) = Command::from_id(&verb) else {
        return refused(&format!("there is no arrange command called {verb:?}"));
    };
    if !command.mutates() || matches!(command, Command::Lock | Command::Unlock) {
        return refused(&format!("{} is not run here", command.label()));
    }
    crate::with_viewer(busy(), |viewer| {
        if !viewer.edit.enabled() {
            return refused("This board is not being edited here.");
        }
        let ctx = arrange::context(&viewer.projection, viewer.edit.selection());
        if let Err(why) = command.availability(&ctx) {
            return serde_json::json!({ "ok": false, "disabled": why }).to_string();
        }
        run(viewer, command)
    })
}

/// What a command left to do once it had written.
enum Outcome {
    /// So many moves or placements written.
    Changed(usize),
    /// Items to select — the new group, or a group's freed children.
    Select(Vec<DocId>),
}

/// Steps 2 to 4 of the module header, for a command that is available.
fn run(viewer: &mut crate::Viewer, command: Command) -> String {
    crate::caret::settle(viewer);
    crate::tools::settle_sweep(viewer);
    let selection: Vec<SceneId> = {
        let crate::Viewer { edit, projection, .. } = &mut *viewer;
        edit.cancel(projection);
        edit.selection().to_vec()
    };
    let outcome = {
        let crate::Viewer { board, projection, .. } = &mut *viewer;
        let outcome = write(board, projection, &selection, command);
        let wrote = !matches!(
            outcome,
            Ok(Outcome::Changed(0)) | Err(Refusal::Nothing | Refusal::AllLocked)
        );
        if wrote {
            crate::edit::resettle(board, projection);
        }
        outcome
    };
    finish(viewer, outcome)
}

/// The command's writes, inside one undo group, or nothing when it has nothing to write.
fn write(
    board: &mut vellum_doc::Board,
    projection: &vellum_project::project::Projection,
    selection: &[SceneId],
    command: Command,
) -> Result<Outcome, Refusal> {
    if let Some(order) = command.order() {
        return grouped(board, |b| {
            arrange::reorder(b, projection, selection, order).map(Outcome::Changed)
        });
    }
    let (writes, what) = match command {
        Command::Group => {
            return grouped(board, |b| {
                arrange::group(b, projection, selection).map(|g| Outcome::Select(vec![g]))
            });
        }
        Command::Ungroup => {
            return grouped(board, |b| {
                arrange::ungroup(b, projection, selection).map(Outcome::Select)
            });
        }
        Command::DistributeHorizontally => {
            (arrange::distribute_plan(board, projection, selection, true)?, "distributing")
        }
        Command::DistributeVertically => {
            (arrange::distribute_plan(board, projection, selection, false)?, "distributing")
        }
        _ => match command.align() {
            Some(edge) => (arrange::align_plan(board, projection, selection, edge)?, "aligning"),
            None => return Err(Refusal::Nothing),
        },
    };
    // Planned outside the group: a plan with nothing in it opens none, so an alignment that is
    // already true leaves no step to undo.
    if writes.is_empty() {
        return Ok(Outcome::Changed(0));
    }
    grouped(board, |b| arrange::place_all(b, &writes, what).map(Outcome::Changed))
}

/// `crate::edit::grouped` — the crate's one begin/end pairing — around a command that may
/// refuse. The closure is infallible as `grouped` requires: a refusal is its value.
fn grouped(
    board: &mut vellum_doc::Board,
    f: impl FnOnce(&mut vellum_doc::Board) -> Result<Outcome, Refusal>,
) -> Result<Outcome, Refusal> {
    match crate::edit::grouped(board, f) {
        Ok(outcome) => outcome,
        Err(why) => Err(Refusal::Failed(format!("the edit did not run: {why}"))),
    }
}

/// Selects what the desktop selects, pushes, and answers the page.
fn finish(viewer: &mut crate::Viewer, outcome: Result<Outcome, Refusal>) -> String {
    match outcome {
        Ok(Outcome::Changed(0)) | Err(Refusal::Nothing) => {
            serde_json::json!({ "ok": true, "changed": 0 }).to_string()
        }
        Ok(Outcome::Changed(changed)) => {
            crate::after_edit(viewer);
            serde_json::json!({ "ok": true, "changed": changed }).to_string()
        }
        Ok(Outcome::Select(ids)) => {
            // Scene ids exist only after the reprojection `run` did — `clip.rs`'s order.
            let picked: Vec<SceneId> =
                ids.iter().filter_map(|doc| viewer.projection.scene_id(*doc)).collect();
            {
                let crate::Viewer { edit, projection, .. } = &mut *viewer;
                edit.select(picked, projection);
            }
            crate::after_edit(viewer);
            serde_json::json!({ "ok": true, "changed": ids.len() }).to_string()
        }
        Err(refusal @ Refusal::AllLocked) => {
            serde_json::json!({ "ok": false, "say": refusal.sentence() }).to_string()
        }
        Err(refusal @ Refusal::Failed(_)) => {
            // Whatever was written before the failure is in the group and on the board; it is
            // sent like any edit, and one undo takes it back.
            crate::after_edit(viewer);
            serde_json::json!({ "ok": false, "say": refusal.sentence(), "tone": "error" })
                .to_string()
        }
    }
}

/// *View ▸ Zoom to selection* (⇧⌘2): the desktop's `fit_selection` — the selection's box,
/// framed the way every fit in the tab is — or the whole board when nothing is selected.
/// Answers whether the camera moved.
#[wasm_bindgen]
pub fn velm_zoom_to_selection() -> bool {
    crate::with_viewer(false, |viewer| {
        let bounds = arrange::selection_bounds(&viewer.projection, viewer.edit.selection())
            .or_else(|| viewer.projection.content_bounds());
        let Some(bounds) = bounds else { return false };
        crate::fit_view(&mut viewer.camera, bounds);
        true
    })
}

/// Every item on the board in paint order, back to front, as the arrange commands see them:
/// `[{"id","scene","kind","parent","x","y","w","h","locked","selected"}]` — `id` and `parent`
/// are document ids (`"42@7"`), `x`/`y` the centre and `w`/`h` the scaled size, in world units.
///
/// A report, read by `web/tests/arrange.e2e.mjs` to check what a command did to the document
/// rather than to the pixels, and by nothing on the page itself.
#[wasm_bindgen]
pub fn velm_arrange_items() -> String {
    crate::with_viewer(busy(), |viewer| {
        let selection = viewer.edit.selection();
        let mut ordered: Vec<(i32, SceneId)> =
            viewer.projection.iter().map(|(scene, p)| (p.z, *scene)).collect();
        ordered.sort_unstable();
        let items: Vec<serde_json::Value> = ordered
            .iter()
            .filter_map(|(_, scene)| viewer.projection.get(*scene).map(|p| (*scene, p)))
            .map(|(scene, p)| {
                let (w, h) = p.item.placement.scaled_size();
                serde_json::json!({
                    "id": p.doc_id.to_string(),
                    "scene": scene,
                    "kind": p.item.kind.tag(),
                    "parent": p.item.parent.map(|parent| parent.to_string()),
                    "x": p.item.placement.x,
                    "y": p.item.placement.y,
                    "w": w,
                    "h": h,
                    "locked": p.item.style.locked,
                    "selected": selection.contains(&scene),
                })
            })
            .collect();
        serde_json::json!({ "ok": true, "items": items }).to_string()
    })
}

/// Selects the items with these document ids (a JSON array of `"42@7"`), in that order —
/// the selection's order is what group and front/back keep. Answers how many were selected.
/// For the page's tests and a host's automation; a person selects with the pointer.
#[wasm_bindgen]
pub fn velm_arrange_select(ids: &str) -> u32 {
    let Ok(wanted) = serde_json::from_str::<Vec<String>>(ids) else { return 0 };
    crate::with_viewer(0, |viewer| {
        let picked: Vec<SceneId> = wanted
            .iter()
            .filter_map(|id| id.trim().parse::<DocId>().ok())
            .filter_map(|doc| viewer.projection.scene_id(doc))
            .collect();
        let count = picked.len();
        let crate::Viewer { edit, projection, .. } = &mut *viewer;
        edit.select(picked, projection);
        u32::try_from(edit.selection().len().min(count)).unwrap_or(0)
    })
}

// ---------------------------------------------------------------------------------------
// The clipboard between board tabs. See `carry.rs` for the payload and `web/arrange.js` for
// how it travels: the system clipboard beside `pictures.js`'s marker, and a `BroadcastChannel`
// to every other tab of this server.
// ---------------------------------------------------------------------------------------

/// How many copies this tab has made (wrapping). The page compares it with the last one it
/// shared, so a copy made from a menu row as well as from ⌘C reaches the other tabs once.
#[wasm_bindgen]
pub fn velm_clip_generation() -> u32 {
    crate::clip::generation()
}

/// This tab's clipboard, packed for another tab (`carry::pack`): a board snapshot holding the
/// copied items, or an empty array when nothing has been copied or the copy cannot be packed.
#[wasm_bindgen]
pub fn velm_clip_payload() -> Vec<u8> {
    match carry::pack(&crate::clip::held()) {
        Ok(bytes) => bytes,
        Err(why) => {
            log::info!("velm arrange: not sharing the copy with other tabs: {why}");
            Vec::new()
        }
    }
}

/// Makes what another tab copied this tab's clipboard, so *Paste* — the menu's, ⌘V's — puts
/// it here: the desktop's app-wide clipboard, across tabs. Does not count as a copy made here.
///
/// Answers `{"ok":true,"items":n}` or `{"ok":false,"error"}`. Every refusal of
/// [`carry::unpack`] happens before anything is held, so a payload that is refused leaves the
/// clipboard as it was.
#[wasm_bindgen]
pub fn velm_clip_hold(bytes: &[u8]) -> String {
    let items = match carry::unpack(bytes) {
        Ok(items) => items,
        Err(why) => return refused(&why),
    };
    let count = items.len();
    if crate::clip::hold(items) {
        serde_json::json!({ "ok": true, "items": count }).to_string()
    } else {
        refused("the clipboard is in use; try again")
    }
}
