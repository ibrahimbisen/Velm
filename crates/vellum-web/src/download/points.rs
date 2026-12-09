//! Restore points: open one, show it, put the board back the way it was.
//!
//! # What the desktop has, and what this is instead
//!
//! The desktop keeps restore points in each board's own database — automatic ones on its autosave
//! schedule, labelled ones that are never pruned — and `BoardDb::restore` rewrites the board's
//! chunk chain to hold the old snapshot alone. Its History command lists them in a toast and says
//! a browser for them "is not built yet". `velmd` keeps the same points for a board edited from a
//! tab (`crates/velmd/src/history.rs`) and hands them out; this module is the browser for them.
//!
//! **A restore here is a set of new edits, not a rewrite.** `vellum_io::restore` reverts the
//! document to the point's version with `LoroDoc::revert_to`, which writes forward operations: the
//! history that led here is kept, the restore is one undo step, it is pushed through `/sync` like
//! any other edit, and every peer converges on it. A chain rewrite would be undone by the next
//! peer that still held the newer operations — which in a synced board is every one of them.
//!
//! # The order of a restore
//!
//! The page does three things and this module does the last: it waits for every edit to reach
//! the server (`push_now`, `push_state`), asks the server to keep a labelled point of the board as
//! it is *now* ("Before restoring …"), and only then calls [`velm_point_restore`]. So a restore can
//! always itself be undone two ways: `⌘Z` in this tab, and the point taken just before it.

use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap};
use std::rc::Rc;

use wasm_bindgen::prelude::*;

use vellum_doc::Board;
use vellum_export::{FontSpec, ImageData};
use vellum_project::export::{BoardExport, ExportAssets};
use vellum_project::project::Projection;

use super::{BUSY, refusal};

/// One point, opened for a preview and a restore.
struct Opened {
    /// The point's snapshot exactly as the server sent it — what a restore reverts to.
    bytes: Vec<u8>,
    /// The same, read as a board, for the preview and the comparison.
    board: Board,
    projection: Projection,
}

thread_local! {
    static OPEN: RefCell<Option<Opened>> = const { RefCell::new(None) };
    /// Pictures for the preview, by blob hash — usually shrunk by the page first.
    static PICTURES: RefCell<HashMap<String, ImageData>> = RefCell::new(HashMap::new());
}

/// Opens a point: `bytes` is the snapshot `GET /api/v1/boards/{id}/history/{point}` answered.
///
/// Answers `{"ok":true,"title","items","pictures":[hash…],"changes":{"brought_back","removed",
/// "changed","same","retitled"}}` — `changes` compares the point with the board as it is in this
/// tab now, so the dialog can say what a restore would do before it is done. Replaces whatever
/// point was open.
#[wasm_bindgen]
pub fn velm_point_open(bytes: &[u8]) -> String {
    velm_point_close();
    let board = match vellum_io::restore::read_point(bytes) {
        Ok(board) => board,
        Err(error) => return refusal(&sentence(&error.to_string())),
    };
    let mut projection = Projection::new();
    if let Err(error) = projection.rebuild(&board) {
        return refusal(&format!(
            "That version of the board could not be laid out: {error}."
        ));
    }
    let Some(held) = crate::edit::viewer() else {
        return refusal("The board is not open yet.");
    };
    let Ok(viewer) = held.try_borrow() else {
        return refusal(BUSY);
    };
    let changes = vellum_io::restore::compare(&viewer.board, &board);
    drop(viewer);

    // The pictures the preview will ask for: the export's own collection, recorded.
    let asked = Rc::new(RefCell::new(BTreeSet::new()));
    let empty = HashMap::new();
    let source = BoardExport::<Pictures<'_>>::new(
        &projection,
        Pictures {
            held: &empty,
            asked: Some(Rc::clone(&asked)),
        },
        None,
    );
    let _ = vellum_export::Scene::collect(&source, &vellum_export::Scope::Board);
    let pictures: Vec<String> = asked.borrow().iter().cloned().collect();

    let answer = serde_json::json!({
        "ok": true,
        "title": board.title(),
        "items": board.item_count(),
        "pictures": pictures,
        "changes": {
            "brought_back": changes.brought_back,
            "removed": changes.removed,
            "changed": changes.changed,
            "same": changes.same,
            "retitled": changes.retitled,
        },
    })
    .to_string();
    OPEN.with(|slot| {
        if let Ok(mut slot) = slot.try_borrow_mut() {
            *slot = Some(Opened {
                bytes: bytes.to_vec(),
                board,
                projection,
            });
        }
    });
    answer
}

/// Hands in one picture for the preview, as a file (PNG, JPEG, …). Answers whether it was kept.
#[wasm_bindgen]
pub fn velm_point_put_image(hash: &str, bytes: &[u8]) -> bool {
    let media = vellum_io::media::sniff(bytes);
    if media == vellum_io::media::UNKNOWN {
        return false;
    }
    PICTURES.with(|held| {
        held.try_borrow_mut().is_ok_and(|mut pictures| {
            pictures.insert(hash.to_owned(), ImageData::encoded(media, bytes));
            true
        })
    })
}

/// The open point as an SVG document, for an `<img>`: the board as it was, on its own colour.
///
/// `""` when no point is open or a frame held the board (the page asks again next frame). An SVG
/// in an `<img>` runs no script and loads nothing, which is what makes showing a document's text
/// this way safe.
#[wasm_bindgen]
pub fn velm_point_preview() -> String {
    let Some(held) = crate::edit::viewer() else {
        return String::new();
    };
    let Ok(mut viewer) = held.try_borrow_mut() else {
        return String::new();
    };
    OPEN.with(|slot| {
        let Ok(open) = slot.try_borrow() else {
            return String::new();
        };
        let Some(open) = open.as_ref() else {
            return String::new();
        };
        PICTURES.with(|pictures| {
            let Ok(pictures) = pictures.try_borrow() else {
                return String::new();
            };
            let mut source = BoardExport::<Pictures<'_>>::new(
                &open.projection,
                Pictures {
                    held: &pictures,
                    asked: None,
                },
                None,
            );
            source.load_images();
            source.shape_text_with(viewer.text.engine_mut(), vellum_project::runs::params_for);
            let Ok(scene) = vellum_export::Scene::collect(&source, &vellum_export::Scope::Board)
            else {
                return String::new();
            };
            let ground = crate::board::clear_colour(
                &open.board.background(),
                vellum_project::theme::Theme::LIGHT.canvas,
            );
            let byte = |channel: f32| (channel.clamp(0.0, 1.0) * 255.0).round() as u8;
            let options = vellum_export::svg::SvgOptions {
                background: Some(vellum_export::Color::rgb(
                    byte(ground.r),
                    byte(ground.g),
                    byte(ground.b),
                )),
                // A little air around the board, so a preview does not end at an item's edge.
                margin: 40.0,
                indent: false,
                ..Default::default()
            };
            // ⚠ With the fallback stack: a preview is an `<img>`, which can use the machine's
            // fonts but never the page's Inter, so a bare `font-family="Inter"` drew it in Times.
            vellum_export::svg::write(&scene, &options)
                .map(|written| vellum_io::fonts::with_font_fallback(&written))
                .unwrap_or_default()
        })
    })
}

/// Puts the board back the way the open point has it, as one undo step, and sends it.
///
/// Answers `{"ok":true,"changed","items","title"}` or `{"ok":false,"error"}` (`"busy"`: try again).
/// `changed: false` means the board was already at that version and nothing was written.
#[wasm_bindgen]
pub fn velm_point_restore() -> String {
    let Some(bytes) = OPEN.with(|slot| {
        slot.try_borrow()
            .ok()
            .and_then(|open| open.as_ref().map(|open| open.bytes.clone()))
    }) else {
        return refusal("No version is open to restore.");
    };
    let Some(held) = crate::edit::viewer() else {
        return refusal("The board is not open yet.");
    };
    let Ok(mut viewer) = held.try_borrow_mut() else {
        return refusal(BUSY);
    };
    // The same gate `can_edit` answers from: a board with nowhere to push to cannot be restored,
    // because the restore would live and die in this tab.
    if viewer.push.is_none() {
        return refusal("This board has no server behind it, so it cannot be restored from here.");
    }
    // ⚠ A text session holds an open undo group (trap 11). Closed first, properly, so the
    // restore's group is its own and the words typed so far stay one step of their own.
    crate::caret::settle(&mut viewer);
    {
        let crate::Viewer {
            edit, projection, ..
        } = &mut *viewer;
        edit.cancel(projection);
    }
    let outcome = vellum_io::restore::restore(&mut viewer.board, &bytes);
    // On every path, including the failing one: a projection left stale draws and hit-tests the
    // old board — `edit::resettle`'s own rule.
    {
        let crate::Viewer {
            board, projection, ..
        } = &mut *viewer;
        crate::edit::resettle(board, projection);
    }
    viewer.background = viewer.board.background();
    viewer.edit.clear();
    match outcome {
        Ok(restored) => {
            if restored.changed {
                crate::after_edit(&mut viewer);
            }
            serde_json::json!({
                "ok": true,
                "changed": restored.changed,
                "items": restored.items,
                "title": viewer.board.title(),
            })
            .to_string()
        }
        Err(error) => refusal(&sentence(&error.to_string())),
    }
}

/// Forgets the open point and its preview pictures. Safe to repeat.
#[wasm_bindgen]
pub fn velm_point_close() {
    OPEN.with(|slot| {
        if let Ok(mut slot) = slot.try_borrow_mut() {
            *slot = None;
        }
    });
    PICTURES.with(|held| {
        if let Ok(mut pictures) = held.try_borrow_mut() {
            *pictures = HashMap::new();
        }
    });
}

/// `RestoreError`'s lower-case clause as a sentence on its own.
fn sentence(clause: &str) -> String {
    let mut chars = clause.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect::<String>() + ".",
        None => String::new(),
    }
}

/// The preview's pictures, and a note of the ones a collection asked for.
struct Pictures<'a> {
    held: &'a HashMap<String, ImageData>,
    asked: Option<Rc<RefCell<BTreeSet<String>>>>,
}

impl ExportAssets for Pictures<'_> {
    fn image(&self, asset_id: &str) -> Option<ImageData> {
        if let Some(asked) = &self.asked {
            asked.borrow_mut().insert(asset_id.to_owned());
        }
        self.held.get(asset_id).cloned()
    }

    fn font(&self, _font: &FontSpec) -> Option<&[u8]> {
        None
    }
}
