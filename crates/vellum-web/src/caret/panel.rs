//! The properties panel's half of structured-widget editing, and of link cards.
//!
//! # What this is
//!
//! Four exports `web/inspect.js` calls beside `selection_summary`:
//!
//! - [`velm_widget_describe`] — the lone-selected table, kanban board, mind map or chart as
//!   the panel reads it ([`model::describe`]), or the selected link cards.
//! - [`velm_widget_edit`] — one [`model::WidgetEdit`], as one undo step.
//! - [`velm_widget_focus`] — which cell, card or node the panel's per-field controls act on.
//! - [`velm_link_mode`] — how much of the selected link cards to draw.
//!
//! And two that `web/links.js` calls to fill link cards in from velmd's preview route
//! (`super::links`): [`velm_link_wants`] and [`velm_link_fill`].
//!
//! # ⚠ The desktop's panel has none of the widget sections
//!
//! `vellum_app::inspect` describes a widget by its frame alone: position, size, rotation.
//! Every structural edit native has is a *key* inside a caret (Tab grows a card, ⌘⌫ removes
//! one, ⌥⏎ folds a branch), and those are in `caret.rs`. The rows, columns, formats, card
//! moves, branch moves and chart data the panel edits here have no native control at all —
//! so each verb is a call into the widget crate's own tested API, not geometry invented
//! here, and `docs/embed/vf2.md` lists them as beyond-native. The **link** section is
//! native's: `inspect.rs`'s `link_of` and `StyleEdit::CardMode`, line for line.
//!
//! # Every answer is a primitive
//!
//! A `String` of JSON in, a `String` out — `""` for done, otherwise the sentence to show —
//! which is `style_selection`'s contract, so `inspect.js` reads both with one `readReply`.

use serde_json::{Value, json};
use vellum_doc::{CardMode, ItemKind};
use vellum_project::edit::EditPart;
use vellum_scene::ItemId as SceneId;
use wasm_bindgen::prelude::*;

use super::model::{self, Widget, WidgetEdit};

/// What a busy viewer answers: a frame or another export holds it. Not "nothing selected" —
/// the panel keeps its last reading, as it does for `selection_summary`'s `busy`.
const BUSY: &str = "busy";

/// The field the panel is about on `scene`: the caret's while it is in this widget, else the
/// last one the caret or the panel was in.
fn focus_on(viewer: &crate::Viewer, scene: SceneId) -> Option<EditPart> {
    let caret = &viewer.caret;
    if let Some(session) = caret.session.as_ref()
        && session.scene == scene
        && session.part != EditPart::Item
    {
        return Some(session.part);
    }
    caret.focus.filter(|(on, _)| *on == scene).map(|(_, part)| part)
}

/// The lone selection, if there is exactly one item selected.
fn lone(viewer: &crate::Viewer) -> Option<SceneId> {
    match viewer.edit.selection() {
        &[scene] => Some(scene),
        _ => None,
    }
}

/// The selection as the panel's widget and link sections read it.
fn describe(viewer: &crate::Viewer) -> Value {
    let editable = viewer.edit.enabled();
    if let Some(scene) = lone(viewer)
        && let Some(projected) = viewer.projection.get(scene)
        && super::is_widget(&projected.item.kind)
    {
        let mut out = match Widget::decode(&projected.item.kind) {
            Ok(widget) => model::describe(&widget, focus_on(viewer, scene)),
            // Said rather than hidden: a table this build cannot read is drawn as a
            // placeholder, and the panel is where the reason is worth reading.
            Err(reason) => json!({ "kind": "unreadable", "reason": reason }),
        };
        if let Some(object) = out.as_object_mut() {
            object.insert("scene".to_owned(), json!(scene));
            object.insert("editable".to_owned(), json!(editable));
            // Said beside `editable` rather than folded into it, because the two refusals
            // read differently: a read-only board is nothing the reader can change here, a
            // lock is one press away in the panel's own header.
            object.insert("locked".to_owned(), json!(projected.item.style.locked));
            let typing =
                viewer.caret.session.as_ref().is_some_and(|session| session.scene == scene);
            object.insert("editing".to_owned(), json!(typing));
        }
        return out;
    }
    links(viewer, editable).unwrap_or(Value::Null)
}

/// The selected link cards, when every selected item is one: native's Link section.
///
/// `mode` is `"mixed"` when they disagree — an edit then assigns to all, Miro's rule and the
/// panel's everywhere else. The address and the picture are only described for one card,
/// because "open the page" on three cards is three pages and nobody means that.
fn links(viewer: &crate::Viewer, editable: bool) -> Option<Value> {
    let selection = viewer.edit.selection();
    if selection.is_empty() {
        return None;
    }
    let mut modes = Vec::with_capacity(selection.len());
    let mut single = None;
    let mut locked = 0usize;
    for scene in selection {
        let projected = viewer.projection.get(*scene)?;
        match &projected.item.kind {
            ItemKind::LinkPreview { url, provider, thumbnail, mode, .. }
            | ItemKind::Embed { url, provider, thumbnail, mode, .. } => {
                modes.push(*mode);
                single = Some((url.clone(), provider.clone(), thumbnail.is_some()));
            }
            _ => return None,
        }
        locked += usize::from(projected.item.style.locked);
    }
    let first = *modes.first()?;
    let mode = if modes.iter().all(|mode| *mode == first) { first.tag() } else { "mixed" };
    let (url, provider, has_image) = match (selection.len(), single) {
        (1, Some(one)) => (one.0, one.1, Some(one.2)),
        _ => (None, None, None),
    };
    Some(json!({
        "kind": "link",
        "count": selection.len(),
        "mode": mode,
        "url": url,
        "provider": provider,
        "has_image": has_image,
        "scene": lone(viewer),
        "editable": editable,
        // Every one of them: then the Show control has nothing it may change.
        "locked": locked == selection.len(),
    }))
}

/// The lone-selected widget or the selected link cards, as JSON for the properties panel.
///
/// - A widget: [`model::describe`]'s object plus `scene` (to tell a new selection from an old
///   one), `editable`, `locked`, and `editing` (a caret is in it).
/// - `{"kind":"unreadable","reason":…}` for a widget whose token this build cannot read.
/// - `{"kind":"link","count","mode","url","provider","has_image","scene","editable","locked"}`
///   when every selected item is a link card; `locked` means all of them are.
/// - `null` for anything else, and `busy` when the viewer is held — keep the last reading.
#[wasm_bindgen]
pub fn velm_widget_describe() -> String {
    super::with(BUSY.to_owned(), |viewer| describe(viewer).to_string())
}

/// One panel edit, read from JSON and applied to the lone-selected widget as one undo step.
///
/// The JSON is a [`WidgetEdit`] — `{"op":"insert_row","at":2}` — and may carry `"scene"`: the
/// item the panel was showing when the control was pressed. When it no longer matches the
/// selection the edit is refused, for `inspect.js`'s stamp rule: a number typed for one table
/// must not land in another because a tap moved the selection before the field committed.
fn edit(viewer: &mut crate::Viewer, json: &str) -> Result<(), String> {
    let value: Value = serde_json::from_str(json)
        .map_err(|error| format!("the panel sent something this build cannot read ({error})"))?;
    let aimed = value.get("scene").and_then(Value::as_u64);
    let edit: WidgetEdit = serde_json::from_value(value)
        .map_err(|error| format!("that is not an edit this build knows ({error})"))?;
    let Some(scene) = lone(viewer) else {
        return Err("select one table, kanban board, mind map or chart first".to_owned());
    };
    if aimed.is_some_and(|aimed| aimed != scene) {
        return Err("the selection changed before that edit was applied, so it was not".to_owned());
    }
    let Some(doc) = viewer.projection.get(scene).map(|projected| projected.doc_id) else {
        return Err("that item is no longer on the board".to_owned());
    };
    super::commit_widget(viewer, scene, doc, std::slice::from_ref(&edit)).map(|_| ())
}

/// Applies one panel edit. Answers `""` when it landed — or was already the case — and
/// otherwise the sentence to show.
#[wasm_bindgen]
pub fn velm_widget_edit(json: &str) -> String {
    super::with("the board is busy; try again".to_owned(), |viewer| {
        edit(viewer, json).err().unwrap_or_default()
    })
}

/// Points the panel's per-field controls at a cell, card, column or node.
///
/// `{"part":{"cell":[1,2]}}` and the rest of [`model::part_json`]'s names, optionally with
/// `"scene"`. Answers whether the part exists on the lone-selected widget; a stale one —
/// a card a collaborator just deleted — is refused rather than pointed at.
#[wasm_bindgen]
pub fn velm_widget_focus(json: &str) -> bool {
    super::with(false, |viewer| {
        let Ok(value) = serde_json::from_str::<Value>(json) else { return false };
        let Some(scene) = lone(viewer) else { return false };
        if value.get("scene").and_then(Value::as_u64).is_some_and(|aimed| aimed != scene) {
            return false;
        }
        let Some(widget) =
            viewer.projection.get(scene).and_then(|p| Widget::decode(&p.item.kind).ok())
        else {
            return false;
        };
        let Some(part) = value.get("part").and_then(|part| model::part_from_json(&widget, part))
        else {
            return false;
        };
        viewer.caret.focus = Some((scene, part));
        true
    })
}

/// How much of every selected link card to draw: `link` (one line), `card` or `large`.
///
/// Native `StyleEdit::CardMode`: on the *kind*, so it is a `set_kind`, and every card whose
/// mode actually changes is written inside **one** undo group, so one press is one ⌘Z however
/// many cards were selected. A card already showing that mode is not rewritten.
///
/// ⚠ **A locked card is skipped**, which native's `apply_style` does not do: this is the
/// browser's lock rule (`crate::style`'s header — *a locked item is an anchor, not a
/// participant*), and the panel's other style controls already follow it, so a card mode
/// that wrote through a lock would be the one control in the panel that did.
fn link_mode(viewer: &mut crate::Viewer, tag: &str) -> Result<(), String> {
    if !viewer.edit.enabled() {
        return Err("this board cannot be edited here".to_owned());
    }
    let Some(mode) = CardMode::from_tag(tag) else {
        return Err(format!("“{tag}” is not a way to show a link: it is link, card or large"));
    };
    let selected: Vec<(vellum_doc::ItemId, bool)> = viewer
        .edit
        .selection()
        .iter()
        .filter_map(|scene| viewer.projection.get(*scene))
        .map(|projected| (projected.doc_id, projected.item.style.locked))
        .collect();
    if selected.is_empty() {
        return Err("select a link card first".to_owned());
    }
    let docs: Vec<vellum_doc::ItemId> =
        selected.iter().filter(|(_, locked)| !locked).map(|(doc, _)| *doc).collect();
    if docs.is_empty() {
        return Err("Everything selected is locked.".to_owned());
    }
    super::settle(viewer);
    let written = crate::edit::grouped(&mut viewer.board, |board| {
        let mut written = 0usize;
        for doc in &docs {
            // Read from the document, which is the authority at write time — the projection
            // is what was drawn.
            let Ok(item) = board.item(*doc) else { continue };
            let mut kind = item.kind;
            let changed = match &mut kind {
                ItemKind::LinkPreview { mode: now, .. } | ItemKind::Embed { mode: now, .. } => {
                    let changed = *now != mode;
                    *now = mode;
                    changed
                }
                _ => false,
            };
            if changed {
                match board.set_kind(*doc, kind) {
                    Ok(()) => written += 1,
                    Err(error) => log::warn!("velm panel: showing {doc} as {tag}: {error}"),
                }
            }
        }
        written
    })?;
    if written > 0 {
        let crate::Viewer { board, projection, .. } = &mut *viewer;
        crate::edit::resettle(board, projection);
        crate::after_edit(viewer);
    }
    Ok(())
}

/// Sets how much of the selected link cards to draw. `""` when done, else the sentence.
#[wasm_bindgen]
pub fn velm_link_mode(mode: &str) -> String {
    super::with("the board is busy; try again".to_owned(), |viewer| {
        link_mode(viewer, mode).err().unwrap_or_default()
    })
}

// --- Link cards filling themselves in ----------------------------------------------------

/// The most cards one `velm_link_wants` answer names. Native asks for three a frame from
/// whatever is on screen; the page applies the same three a tick, and this bounds the answer
/// on a board zoomed out over a wall of links.
const WANTS_CAP: usize = 200;

/// The link cards on screen that still lack a name, a site icon, or a picture their mode
/// draws, as `[{"doc":"12@3","url":"https://…","image":true}]` — native's
/// `poll_visible_link_previews`, without its three-a-frame cut and its dedup, which are the
/// page's (`web/links.js`), because the page is what knows which requests are out. `[]` on a
/// board this tab cannot write to: a fill is a write.
#[wasm_bindgen]
pub fn velm_link_wants() -> String {
    super::with("[]".to_owned(), |viewer| {
        if !viewer.edit.enabled() {
            return "[]".to_owned();
        }
        let visible = viewer.camera.visible_world_rect();
        let mut wanted = Vec::new();
        for scene in viewer.projection.scene().query_rect(visible) {
            let Some(projected) = viewer.projection.get(scene.id) else { continue };
            if let Some((url, image)) = super::links::wants(&projected.item.kind) {
                wanted.push(
                    json!({ "doc": projected.doc_id.to_string(), "url": url, "image": image }),
                );
                if wanted.len() >= WANTS_CAP {
                    break;
                }
            }
        }
        Value::Array(wanted).to_string()
    })
}

/// Folds fetched link answers over their cards — native's `apply_link_fetches`.
///
/// `json` is a list of [`super::links::Fetched`]. Each card takes only what it lacks
/// ([`super::links::filled`]), and the batch is **one undo step**: a fetch is not something the
/// reader did, so it should not cost them a ⌘Z each, and one ⌘Z puts the whole batch back.
/// Locked cards are filled too, as native fills them: an answer is the page's metadata, not
/// an edit somebody made.
///
/// ⚠ **`"busy"` while a caret is open or the eraser is armed — and nothing is closed to make
/// room.** Native's `busy_with_a_group` and its answer for background work: a command closes
/// a gesture's group to serve the user, a fetch landing waits for it, because it must not end
/// an edit somebody is in the middle of. The page keeps the batch and offers it again on its
/// next tick, and a batch offered twice is harmless: a field already filled is not filled
/// again. `""` when done or when there was nothing to do, otherwise the reason.
#[wasm_bindgen]
pub fn velm_link_fill(json: &str) -> String {
    let answers: Vec<super::links::Fetched> = match serde_json::from_str(json) {
        Ok(answers) => answers,
        Err(error) => return format!("that is not a list of link answers: {error}"),
    };
    super::with("busy".to_owned(), |viewer| fill_links(viewer, &answers))
}

fn fill_links(viewer: &mut crate::Viewer, answers: &[super::links::Fetched]) -> String {
    if !viewer.edit.enabled() {
        return "this board cannot be edited here".to_owned();
    }
    if holding_a_group(viewer) {
        return "busy".to_owned();
    }
    // Read from the document, which is the authority at write time.
    let changes: Vec<(vellum_doc::ItemId, ItemKind)> = answers
        .iter()
        .filter_map(|answer| {
            let doc: vellum_doc::ItemId = answer.doc.parse().ok()?;
            let item = viewer.board.item(doc).ok()?;
            super::links::filled(&item.kind, answer).map(|next| (doc, next))
        })
        .collect();
    if changes.is_empty() {
        return String::new();
    }
    // The crate's one undo-group pairing. Nothing legitimate is open here (`holding_a_group`
    // waited for both holders), so a group it finds open has leaked, and it closes that and
    // still runs this as its own step: native's `Editor::edit` once `busy_with_a_group` is
    // false.
    let written = crate::edit::grouped(&mut viewer.board, |board| {
        let mut written = 0usize;
        for (doc, kind) in changes {
            match board.set_kind(doc, kind) {
                Ok(()) => written += 1,
                Err(error) => log::warn!("velm links: filling in {doc}: {error}"),
            }
        }
        written
    });
    match written {
        Ok(0) => String::new(),
        Ok(_) => {
            let crate::Viewer { board, projection, .. } = &mut *viewer;
            crate::edit::resettle(board, projection);
            crate::after_edit(viewer);
            String::new()
        }
        Err(why) => why,
    }
}

/// Whether a gesture holds an undo group open across calls, so a background write must wait:
/// native's `ActiveState::busy_with_a_group`, `editing.is_some() || erasing`.
///
/// ⚠ **The eraser half is wider than native's.** The sweep's flag is private to `tools.rs`,
/// which is another stream's, so this waits while the eraser is *armed*, not only while it
/// sweeps. That is safe, never wrong: a card waits a little longer to fill in, and no sweep is
/// split in two. `docs/embed/coordination.md` asks `tools.rs` for the exact flag.
fn holding_a_group(viewer: &crate::Viewer) -> bool {
    viewer.caret.is_open() || viewer.tools.tool() == crate::tools::Tool::Eraser
}
