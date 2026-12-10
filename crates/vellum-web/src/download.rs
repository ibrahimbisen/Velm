//! Taking a board out of the tab, bringing one in, and going back in time.
//!
//! Every format the desktop writes, and the two ways a board arrives, with the desktop's code as
//! the specification. The decisions both front ends must make identically — the spreadsheet's
//! rows, a restore, the remapping a paste needs, how a large picture is cut up, what kind of
//! picture a blob is — live in `vellum-io`, where they are tested natively; this crate compiles
//! only for wasm32 and runs no test at all, so what is left here is the wiring.
//!
//! | Module | What the page gets | Desktop counterpart |
//! |---|---|---|
//! | [`vector`] | SVG, PDF, CSV and the `.velm` backup, with a scope and pictures | `export_vector`, `export_csv`, `export_backup` |
//! | [`raster`] | PNG, drawn by the board's own renderer in tiles | `export_png` → `render_board` |
//! | [`points`] | restore points: open, preview, restore | `BoardDb::restore` (the desktop has no browser for them) |
//! | [`miro`] | ⌘V of a Miro board into the open board | `paste_aimed(PasteAim::Pointer)` |
//! | [`reveal`] | a search result from another board, and selecting a match | `show_match` |
//!
//! [`paint`] is the one module with no export of its own: the screen painter's item loop,
//! pointed at an export camera and stripped of everything that is not the board.
//!
//! # The two exports below are the old door, kept
//!
//! `tools.js` and `selftest.js` call [`export_board`] and [`export_placeholders`] by name, so both
//! stay with their signatures. `export_board("csv")` now writes the desktop's columns — it used to
//! write `vellum-export`'s Miro-shaped CSV under a comment saying the desktop did the same, which
//! it never has (`actions.rs`, `export_csv`). The export dialog (`web/export.js`) uses
//! [`vector`], which carries the pictures this door cannot.

use wasm_bindgen::prelude::*;

use vellum_project::export::BoardExport;

mod miro;
mod paint;
mod points;
mod raster;
mod reveal;
mod vector;

pub(crate) use raster::holds_pictures;

/// One board, in one format, or an empty string.
///
/// `format` is `"svg"` or `"csv"`. The answer is the file's own text. An SVG from here has a
/// placeholder where each picture is — `velm_export_file` is the door with pictures.
///
/// ⚠ **Empty means "nothing came out", and the page must not offer a download for it.** Every
/// failure lands here: no viewer yet, a board with nothing on it, an emitter that refused. The
/// alternative — a zero-byte file with the right name — is the shape this application refuses
/// everywhere else, because it looks exactly like success until it is opened.
#[wasm_bindgen]
pub fn export_board(format: &str) -> String {
    let Some(held) = crate::edit::viewer() else {
        return String::new();
    };
    let Ok(mut viewer) = held.try_borrow_mut() else {
        return String::new();
    };
    let crate::Viewer {
        projection, text, ..
    } = &mut *viewer;

    if format == "csv" {
        // The desktop's own rows. Empty for an empty board, which is what the SVG arm answers
        // for one too — a header with nothing under it is not a file anybody asked for.
        if projection.is_empty() {
            return String::new();
        }
        return vellum_io::sheet::spreadsheet(projection);
    }
    if format != "svg" {
        log::error!("velm export: no such format {format}");
        return String::new();
    }

    let mut source = BoardExport::plain(projection, None);
    // ⚠ `shape_text_with` and never `shape_text`. The desktop resolves the family a board
    // asked for against the machine's fonts; a tab's font database **is** the bundle, so it
    // must force the bundled family — `runs::params_for`'s whole reason for existing.
    source.shape_text_with(text.engine_mut(), vellum_project::runs::params_for);

    let scene = match vellum_export::Scene::collect(&source, &vellum_export::Scope::Board) {
        Ok(scene) => scene,
        // `collect`'s one failure is "nothing to export", which is a statement about the
        // board rather than a fault, so it is logged at info and not as an error.
        Err(error) => {
            log::info!("velm export: nothing to export: {error}");
            return String::new();
        }
    };
    match vellum_export::svg::write(&scene, &vellum_export::svg::SvgOptions::default()) {
        // With a generic fallback after the face, as every SVG this crate writes.
        Ok(text) => vellum_io::fonts::with_font_fallback(&text),
        Err(error) => {
            log::error!("velm export: {error}");
            String::new()
        }
    }
}

/// How many pictures this board would export as placeholders through [`export_board`].
///
/// Its own verb rather than a field on the answer above, so the page can say it **before** the
/// download rather than after.
#[wasm_bindgen]
pub fn export_placeholders() -> u32 {
    let Some(held) = crate::edit::viewer() else {
        return 0;
    };
    let Ok(viewer) = held.try_borrow() else {
        return 0;
    };
    let images = viewer
        .projection
        .iter()
        .filter(|(_, projected)| matches!(projected.item.kind, vellum_doc::ItemKind::Image { .. }))
        .count();
    u32::try_from(images).unwrap_or(u32::MAX)
}

/// The answer every JSON export in this module gives when it could not do what was asked.
///
/// `{"ok":false,"error":"…"}` with a sentence a person can read, never a Rust `Debug`.
fn refusal(error: &str) -> String {
    serde_json::json!({ "ok": false, "error": error }).to_string()
}

/// The one error word the page retries on rather than shows: a frame was holding the board.
///
/// The frame loop holds the viewer for most of every 16 ms, so a call that lands inside one is
/// not a failure — `can_edit`'s `"wait"` is the same answer for the same reason.
const BUSY: &str = "busy";
