//! ⌘V of a Miro board into the open board.
//!
//! The desktop's `paste_aimed(PasteAim::Pointer)`: a Miro payload on the clipboard is imported
//! **into the board in front of you**, centred on the pointer, selected, one undo step, and the
//! toast says how many items came across and how many arrived without their pictures. (Board ▸
//! Import from Miro is the other verb — a *new* board — and the page does that through
//! `POST /api/v1/import`.)
//!
//! A browser cannot run the importer: it needs SQLite for the blob store. So the page posts the
//! payload to `POST /api/v1/import/convert`, which runs the desktop's importer into a board that
//! is never saved — writing the pictures into the blob store as it goes — and answers that
//! board's bytes. This module copies its items into the open board with `vellum_io::paste`, the
//! same remapping the board's own paste uses: new ids, a frame's contents still inside it, a
//! connector still bound to what it was bound to. No route changes an existing board; the paste
//! reaches the server through `/sync` like any other edit.

use wasm_bindgen::prelude::*;

use vellum_doc::Board;
use vellum_scene::ItemId as SceneId;

use super::{BUSY, refusal};

/// Pastes every item of `bytes` — a board snapshot from `/api/v1/import/convert` — at the paste
/// aim. Answers `{"ok":true,"items":n}` or `{"ok":false,"error"}` (`"busy"`: try again).
#[wasm_bindgen]
pub fn velm_paste_board(bytes: &[u8]) -> String {
    // Read before the viewer is borrowed: a 600-widget board takes a moment to parse, and the
    // frame loop should not be locked out for it.
    let source = match Board::from_bytes(bytes) {
        Ok(board) => board,
        Err(error) => return refusal(&format!("The converted board could not be read: {error}.")),
    };
    let items = match source.items() {
        Ok(items) => items,
        Err(error) => return refusal(&format!("The converted board could not be read: {error}.")),
    };
    if items.is_empty() {
        return refusal("That Miro board had nothing in it to paste.");
    }

    let Some(held) = crate::edit::viewer() else {
        return refusal("The board is not open yet.");
    };
    let Ok(mut viewer) = held.try_borrow_mut() else {
        return refusal(BUSY);
    };
    if !viewer.edit.enabled() {
        return refusal("This board is not being edited here, so nothing was pasted.");
    }
    // A text session's or an eraser sweep's open group would otherwise swallow the paste
    // (trap 11): settled first, as the desktop's `settle()` and `clip.rs` do.
    crate::caret::settle(&mut viewer);
    crate::tools::settle_sweep(&mut viewer);
    {
        let crate::Viewer {
            edit, projection, ..
        } = &mut *viewer;
        edit.cancel(projection);
    }
    let at = crate::clip::aim_world(&viewer.camera);
    let (dx, dy) = vellum_io::paste::shift_onto(&items, at);
    if !(dx.is_finite() && dy.is_finite()) {
        return refusal(
            "Those items have a position that is not a number, so they were not pasted.",
        );
    }
    let created = {
        let crate::Viewer {
            board, projection, ..
        } = &mut *viewer;
        // `style::grouped`: the crate's one undo pairing (`crate::edit::grouped`) plus the
        // reprojection, so the new items have scene ids below.
        match crate::style::grouped(board, projection, |board| {
            Ok(vellum_io::paste::place(board, &items, dx, dy))
        }) {
            Ok(created) => created,
            Err(why) => return refusal(&format!("The paste did not run: {why}.")),
        }
    };
    if created.is_empty() {
        return refusal("None of those items could be added to this board.");
    }
    // Scene ids exist only after the reprojection `grouped` ran — `clip.rs`'s own order.
    let picked: Vec<SceneId> = created
        .iter()
        .filter_map(|(_, doc)| viewer.projection.scene_id(*doc))
        .collect();
    {
        let crate::Viewer {
            edit, projection, ..
        } = &mut *viewer;
        edit.select(picked, projection);
    }
    crate::after_edit(&mut viewer);
    serde_json::json!({ "ok": true, "items": created.len() }).to_string()
}
