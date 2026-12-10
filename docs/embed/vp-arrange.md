# VP-ARRANGE: Arrange, Zoom to selection, Save as… and the clipboard between board tabs

VP-ARRANGE closed these rows of the parity matrix (`qa-velm.md`) in the browser client, the one shown in OBC's board tabs:

- Bring forward and Send backward.
- Group and Ungroup.
- Align left, centre, right, top, middle and bottom.
- Distribute horizontally and vertically.
- Zoom to selection.
- Save as….
- Cut, Copy and Paste between two board tabs.

Bring to front and Send to back were already there. They now also sit in the desktop's *Arrange ▸* submenu.

Every command:

- has the desktop's label, menu position, chord and greyed-row reason;
- is one undo step;
- writes only ordinary document operations (tree moves, placements, adds), so it merges with a concurrent edit from another peer.

## Files

All of these files are new and belong to VP-ARRANGE.

| File | What it is |
|---|---|
| `crates/vellum-project/src/arrange.rs` | The desktop's verbs, moved into a GPU-free crate that both clients can use. It holds `reorder`, `group`, `ungroup`, `align`/`align_plan`, `distribute`/`distribute_plan` and `selection_bounds`, ported line for line from `vellum-app/src/actions.rs`. It also holds the desktop's command table for these 17 commands: ids, labels, chords, `availability` with the desktop's reasons, and the *Arrange ▸* order. 24 tests, which check the table against `vellum_ui::Command` itself. |
| `crates/vellum-web/src/arrange.rs` | The tab's half. It exports `velm_arrange_menu`, `velm_arrange_context`, `velm_arrange(id)` (settle, one `crate::edit::grouped` step, reproject, select, `after_edit`), `velm_zoom_to_selection`, and the reports `velm_arrange_items` and `velm_arrange_select`. For the clipboard it exports `velm_clip_generation`, `velm_clip_payload` and `velm_clip_hold`. |
| `crates/vellum-web/src/arrange/carry.rs` | The payload a copy travels in: the copied items placed on a scratch `Board` titled `velm clipboard v1`, as Loro bytes. `unpack` treats the bytes as untrusted. It refuses empty, oversized (32 MiB) or malformed bytes, a different title, no items, more than 5000 items, and any placement that is not finite. |
| `crates/vellum-web/tests/arrange_carry.rs` | `carry.rs`'s 5 tests, run natively. |
| `web/arrange.js` | The page: the menu rows, the chords, *Save as…*, the clipboard between tabs, and the palette registrations. |
| `web/tests/arrange.test.mjs` | `node --test`, 14 tests: chords, the envelope, the submenu rows, and Save as against a fake server. |
| `web/tests/arrange.e2e.mjs` | A real browser against two temporary velmd servers, three tabs. It covers every row (below). |

Hooks that other owners added on request (coordination.md, 18:30):

- VNATIVE: `pub mod arrange;` in `vellum-project`.
- VA:
  - `mod arrange;` in `vellum-web`;
  - the `arrange.js` mount in `viewer.js`;
  - `arrange.js` added to the optional list in `build-web.sh`.
- VWEB:
  - `data-row` on the rows of the tools menu;
  - `window.velmMenuExtras(menu, target, model, { close })` at the end of `buildMenu`;
  - `addZoomAction` in `chrome.js`;
  - `clip::{held, hold, generation}`.

VWEB asked for the three `#[allow(dead_code)]` lines on `held`, `hold` and `generation` to be removed once arrange used them. They are now removed.

## Behaviour (the desktop's, rule for rule)

**Reordering**
- Locked items are skipped.
- *Bring forward* and *Send backward* move an item past exactly one sibling, ordered by `(z, id)`, and skip a neighbour that is itself selected.
- *Send to back* runs the selection in reverse, so the selection keeps its order.

**Group**
- Needs two or more items. Locked items count.
- The group's box is the union of the selection's bounds.
- Members are reparented in selection order, and the new group is selected.
- A press on a member selects the member. A press on the group's empty box selects the group.

**Moving and resizing a group**
- A move carries the group's descendants, through the existing gesture code.
- A resize changes only the group's box: its members keep their size and position, exactly as on the desktop. `begin_drag` widens to contents for a move only ("a frame is a viewport").

**Ungroup**
- The members move to the group's parent, the group is removed, and the freed members are selected.

**Align**
- The anchor is the whole selection's box, locked items included. Only unlocked items are written.
- An alignment that is already true writes nothing and leaves no empty undo step.

**Distribute**
- Needs three or more items. Items are ordered by centre and the gaps made equal.
- A locked item keeps its place.

**Greyed rows**
- A greyed command does nothing, from a row or a chord, as on the desktop.
- Reasons come from the table: "Select at least two items", "Select at least three items", "The selection is locked", "Select something first".

**Zoom to selection**
- The selection's box is fitted the way every fit in the tab is.
- It is greyed with nothing selected, as on the desktop.
- It moves the camera only, so it does not end a text session.

**Mutating commands**
- These first settle the caret and the eraser sweep, and cancel a gesture in flight (trap 11).
- They then run inside `crate::edit::grouped`, the crate's one begin/end pair, so each is exactly one undo step. The e2e test checks one ⌘Z and one ⇧⌘Z after every command.

### Menus and keys

**The selection's right-click menu (`tools.js`)**
- It becomes the desktop's `context_menu::rows`:
  - *Arrange ▸* replaces the inline Bring to front / Send to back rows, after Delete's separator;
  - *Zoom to selection* follows the padlock.
- *Arrange ▸* has the desktop's 20 rows: four orders | Group, Ungroup | Lock, Unlock | six aligns | two distributes. Lock and Unlock run through `style_selection`, as the padlock does.
- Greyed rows carry the reason as their tooltip. The table supplies the labels; `arrange.js` writes none of its own.
- The submenu opens on hover, click, → or Enter. ← returns, ↑/↓/Home/End move, and Esc closes everything. It flips left when there is no room on the right.

**The Board menu**
- *Save as…* (⇧⌘S) opens the group after Import from Miro… (order 20, with a separator).

**The zoom menu**
- *Zoom to selection* (⇧⌘2), greyed with its reason.

**Chords bound by `arrange.js`**
- ⌘] and ⌘[: forward and backward. The browser's Back and Forward never get them.
- ⌘G and ⇧⌘U: group and ungroup.
- ⇧⌘2: zoom to selection.
- ⇧⌘S: save as.

`tools.js` already binds ⇧⌘] ⇧⌘[ ⇧⌘L ⌥⌘L.

**When a chord is skipped**
- A chord is not taken:
  - inside a dialog;
  - while a menu is open;
  - in a text field.
- The caret's own field is the exception. With a word half typed, ⌘] settles the word (keeping it) and brings the item forward, as `settle()` does on the desktop before every command that changes the board. The caret claims only Select all, Cut, Copy, Paste and motion keys.

**The palette (⌘K, VP-VIEW's `commands.js`)**
- `arrange.js` registers all 16 commands with `available()` from `velm_arrange_context` and with the chords it binds.
- Lock and Unlock are left to the padlock.

### Save as…

**The dialog**
- It is the desktop's dialog: "Save as", the board's name selected in the field (placeholder "Board name"), and *Cancel* / *Save a copy*.
- An empty name says "A board needs a name." and makes nothing.

**On submit**
1. Every edit is flushed to the server (`history.js` `flushEdits`).
2. `POST /api/v1/boards/{id}/duplicate`.
3. `POST /api/v1/boards/{copy}/rename` with the name.
4. The copy is opened: `velm:open-board`, which the shell answers with a tab. Standalone, the page navigates to the copy.

The board keeps its name.

**When something goes wrong**
- If the rename is refused, the copy is still opened, and the toast gives its name and the server's reason.
- A board with no server behind it gets the desktop's sentence: "This board has no file yet, so there is nothing to copy".

On the desktop, *Save as…* used to rename the open board. VNATIVE has fixed that (`Ask::SaveAs`, `save_copy_as`, 18:56), and both clients now copy.

### The clipboard between board tabs

On the desktop the clipboard belongs to the application. Each browser tab is its own page with its own wasm, so a copy has to travel. It is packed by `carry::pack`, and is recognised by `velm_clip_generation` changing around a `copy`/`cut` event. That covers ⌘C, ⌘X and the menu's Copy and Cut, which raise one through `execCommand`. A 400 ms poll catches a copy made without an event.

**Two routes**
- **The system clipboard**: `application/x-velm-items` (a versioned JSON envelope of `{source, at, base64}`), next to `pictures.js`'s text and marker. ⌘V in another tab, or in another window or on another server, takes it in the capture phase before `pictures.js`. The items are held whole, then pasted at the pointer, selected, as one undo step. A payload refused by `unpack` is left to `pictures.js`, which pastes its words.
- **A `BroadcastChannel`** (`velm-clipboard`) to every tab of the same origin, each of which calls `velm_clip_hold`. This means the menu's *Paste*, which reads the tab's own clipboard, pastes the latest copy made in any tab. A tab opened later asks for it.

The latest copy wins.

**What a copy carries**
- Item data is kept whole: words, styles, sizes and layout.
- A group's or a frame's descendants come too (`clip.rs`).

## CRDT notes

- **Concurrent edits merge.** The commands write tree moves and placements and nothing else. So, for example, a group made while another peer moves a member merges cleanly, and undo takes back only this peer's group. This is tested in `vellum_project::arrange`.
- **A delete can be revived.** Suppose a member is deleted on one peer while another peer groups it. Loro's movable tree resolves the concurrent delete and move by operation order, so the later move can bring the deleted member back inside the group. That is document-layer behaviour (`vellum_doc`) and is the same on the desktop. The test asserts that both peers converge on the same tree, not which of the two wins.

- **An undone Ungroup brings the group back under its own id** (since VP-ARRANGE2, below). Loro's undo still re-creates a deleted tree node instead of reviving it, but the board keeps calling it by the id it had. `vellum_project::arrange`'s ungroup test asserts the ids through undo, redo and undo again, and the e2e test compares every row, ids included.
- **A locked item cannot be picked by a press**, so a right-click on one opens the canvas's menu. This is the desktop's rule (`pickable`, `begin_drag`). A selection made entirely of locked items reaches *Arrange* through the palette, as it does through the menu bar on the desktop, where the rows are greyed with the desktop's reason.

## Checks

The heavy commands were run through `velm-lock.sh`.

- `cargo test -p vellum-project arrange`: 24 passed.
- `cargo test -p vellum-web --test arrange_carry`: 5 passed.
- `cargo clippy --target wasm32-unknown-unknown -p vellum-web --no-deps -- -D warnings`: clean, in the real tree, with `mod arrange;`.
- `cargo clippy -p vellum-project --all-targets --no-deps -- -D warnings`: clean.
- `scripts/build-web.sh`: `arrange.js` is in `web/dist`.
- `node --test web/tests/arrange.test.mjs`: 14 passed.
- `node web/tests/arrange.e2e.mjs`: all 30 steps passed. Headless Chrome 158, two temporary velmd servers, three tabs, no page exceptions.

### What the e2e test covers

Every row is driven by real input: right-clicks, hovers, clicks, drags and keys sent over the DevTools protocol.

| Row | Step |
|---|---|
| Menus | The selection menu's order (Arrange ▸ after Delete, Zoom to selection after the padlock). The submenu's 20 rows against `commands-table.js` (generated from `vellum_ui`). The printed chords. Greyed rows and their reasons against the desktop's gates. The submenu's placement (right of the menu, level with Arrange, held on screen at the window's edge), ← → Esc. |
| Bring forward / Send backward | Bring forward from the menu. ⌘[ (and the page does not go Back). ⌘]. Front and back from the submenu. A locked item refused. One undo and one redo each. |
| Group / Ungroup | ⌘G: parents, union box, selection. A real drag on the group's empty box moves the members. A real corner-grip drag resizes the box and leaves the members. ⇧⌘U and the menu's Ungroup free and select the members. One undo and one redo each. |
| Align ×6 | Each from the submenu: every edge lands on the selection's box, the other axis does not move, one undo and one redo. A locked item holds the box. All locked is greyed in the palette with the desktop's reason ("The selection is locked"), and a run is refused with nothing moved. |
| Distribute ×2 | From the submenu: equal gaps, the outer two items stay, the other axis does not move, one undo and one redo. |
| Zoom to selection | ⇧⌘2, the selection menu's row and the zoom menu all frame the item. With nothing selected it is greyed ("Select something first") and ⇧⌘2 does nothing. |
| Palette | All 16 are registered. ⌘K, "align right", Enter. |
| Keys | ⌘G inside the Save as dialog does nothing. With a word half typed into a sticky, ⌘] still reaches the board: the word is kept, the caret closes and its field gives up the keyboard, and the item moves forward. |
| Cut / Copy / Paste between tabs | Menu Copy in tab A, then the menu's Paste in tab B (over the channel): words, sizes, layout, selected, one undo. ⌘C in A and ⌘V in B (system clipboard) lands under the pointer. A group pastes as a group with its members. Cut in A pastes in B, and the latest copy in any tab wins. Across two servers (two origins, no channel), the system clipboard works alone. A forged payload is refused whole and its words are pasted instead. |
| Save as… | The Board menu row, chord and separator. The dialog's title, field, placeholder and buttons. An empty name is refused and nothing is made. ⇧⌘S, a name, Enter: the copy holds an edit made just before, it opens, the copy is named, and the original keeps its name (checked through `GET /api/v1/boards`). |

The test never writes the computer's pasteboard. In each page, `execCommand('copy'|'cut')` raises the same event at the same element with a `DataTransfer` of its own, and ⌘C and ⌘V are raised the same way. This is stated in the file's header.

## Notes for others

- **VP-VIEW:** `board-extras.js` also offers BringToFront, BringForward, SendBackward and SendToBack through `transform_selection`. `registerCommand` keeps the last registration. `arrange.js` registers the desktop's rules for these (locked items skipped, the wasm's reasons) once `commands.js` loads, and its import usually resolves after your mount. To make this deterministic, drop those four `offer`s.
- **A scratch copy of the tree must use its own `CARGO_TARGET_DIR`.** Cargo's path hashing gives a copy and the real tree the same artifact names in a shared target folder, so the two overwrite each other. That produced a false "unresolved import `vellum_project::arrange`".
- **The desktop does not call `vellum_project::arrange` yet** (VNATIVE, 18:56). That is a separate refactor of working code. The 24 tests keep the two sides in step.

# VP-ARRANGE2: items keep their ids through undo, redo, restore and sync

VP-ARRANGE2 took over VP-ARRANGE's files (coordination.md, 21:00 and 21:40) and claimed `crates/vellum-doc/src/board.rs`, the new `identity.rs` and `board/identity_tests.rs`, and VG's `crates/vellum-io/src/restore.rs` (VG had finished).

## 1. VP-ARRANGE's checks, re-run

All passed with no change needed: `node --test web/tests/arrange.test.mjs` 14/14, `arrange.e2e.mjs` 30/30, `cargo test -p vellum-project arrange` 24/24, native clippy (`vellum-project`, `--all-targets`) and wasm clippy (`vellum-web`) with `-D warnings` clean.

## 2. The problem

An `ItemId` is a Loro `TreeID`, and Loro never revives a deleted tree node: whatever brings one back applies a diff, and a delete's inverse is a *create*, so the node returns under a **new** `TreeID`. That happened on:

- the undo of any delete (Delete, Cut, Ungroup, delete with connectors) and the redo of any creation;
- a restore (`revert_to`) of anything deleted since the point;
- **any undo of the first edit made after an import**. Found on the way and pinned by `identity_tests::loro_rebuilds_the_whole_tree_when_undoing_the_first_edit_after_an_import`: Loro 1.13.7 computes that undo by a checkout between versions on two peers, and its tree diff for it deletes and re-creates **every node**, the other peer's included, even for a one-field edit. A tab polling velmd is in that state after every poll that brought a change, so before the fix one ⌘Z there gave every item a new id and left every connector unbound.

Everything that held an old id then pointed at nothing: connector bindings, selections, agent-tool handles, links, the restore's own bookkeeping.

## 3. The fix (`crates/vellum-doc/src/identity.rs`)

**The id travels in the item.** `Board::add` writes the node's own id into its metadata under `"id"` (`counter@peer`, the form a connector binding uses). Loro re-creates a node *with* its metadata, so whatever re-created it, on any peer, the new node still says which item it is. A table (item id → the node holding it now, node → the item id it holds) is fed by a Loro subscription on the item tree, so every path that makes a node is seen: undo, redo, import, restore. `Board` translates at its edges (`item`, `item_ids`, `children`, `parent_of`, `descendants`, `contains`, every edit, connector targets in `item`, `connectors_bound_to`, `rebind_connectors`), so no caller ever sees a re-created node's `TreeID`. No public signature changed.

- **Older boards.** Opening one writes nothing. Before the first edit, undo, redo or restore the board makes, it stamps every item still without an id (one commit, kept out of the undo stack, never inside an open undo group, so a grouped command stays one undo step). Two devices doing it at once write the same values and agree. An item an older build deleted has an id in no version; `Board::revert_to` pairs each node a restore re-creates with the one it replaces by parent and stacking key (exactly where Loro puts it) and stamps it in the restore's own commit.
- **Two nodes claiming one id** (two peers restoring the same point): the original node wins while it is alive, otherwise the smallest live holder, so every peer agrees; the others show under their own `TreeID`s. Dead holders are dropped from the table as new ones arrive, so it stays one entry per live item however many undos cross imports.
- **Format.** No schema bump: an older build ignores the key (it only clears its own kind keys), and older boards load unchanged. No migration file; the stamping above is the migration, done lazily.
- **Cost.** A fixed key per item, nothing that accumulates (no trash, nothing to collect): +18 bytes an item (+13%) on 1000 short stickies, the worst case; +44 bytes (+8%) on a mixed board. Load: the scan reads one key per item; load plus first full read of 10 000 items measured the same with and without it (40–71 ms, noise), the scan itself 1.6 ms once the state is decoded.
- **Alternatives rejected.** A trash parent (soft delete): Loro's undo of the delete would still create a new node, every reader would have to skip the trash, and it needs garbage collection. An id-remap table in the document: a second structure to merge, and it cannot see the rebuild above. Loro's own hooks: `container_remap` is private; `on_pop` cursors reach it but only for nodes named in that step, so not for the rebuild. (A first version used those cursors for older items; the stamping replaced it, simpler and complete.)
- **Restore** (`vellum_io::restore`): `revert` calls `Board::revert_to`, so a restored item is back under its own id. `rebind_recreated` stays as the net and finds nothing on a board this build wrote.

## 4. Tests

- `crates/vellum-doc/src/board/identity_tests.rs`, 26 tests: delete / undo / redo cycles; a creation undone and redone; a frame and its contents; **delete with connectors** (bindings live again, `connectors_bound_to` finds them); **cut** (grouped delete); **ungroup**; save and reload; restore; older items through undo, redo, reload, frames, a grouped ungroup that stays one step, and their first-edit stamping outside the undo stack; a raw-Loro board as Velm 1.1.0 wrote it (back-compat: opens unchanged, keeps its ids); an older build's binding to a re-created node's raw id; **concurrent peers** (an undo seen under the same id on the other peer, concurrent edits converging, two peers stamping the same old board, two peers restoring the same point and agreeing); the Loro rebuild pinned, and undo across an import keeping every id for new and older items; the table not growing; the file cost. Three old tests in `board.rs` that pinned "a new id" now pin the opposite.
- A/B, each mechanism switched off in turn: no stamp at insert → 4 fail; no stamping of older items → 8 fail; no restore pairing → 1 fails.
- `vellum_project::arrange`'s ungroup test asserts the same group id through redo, ungroup, undo, redo, undo. `vellum_io::restore`'s two "new id" assertions now assert the id is kept.
- `web/tests/arrange.e2e.mjs`: `comparable()` compares every row with ids (no positional renaming), and a new step, "⌘Z after another tab's edit", opens one board in two tabs, lets the other tab's sticky arrive, moves an item and presses ⌘Z (the rebuild case), then deletes one and presses ⌘Z: every id, the selection and the other tab's board stay the same. Against a bundle built with the fix switched off, that step and the Ungroup step fail.

## 5. Checks (VP-ARRANGE2)

Through `velm-lock.sh`:

- `cargo test`: `vellum-doc` 133, `vellum-io` 42, `vellum-project` 189, `vellum-store` 97 + integration, `velmd` 198 + 37 + 4, `vellum-web` integration all, `vellum-app` 442 + 8 + 7. Two timing tests (`autosave` restore points, `sidecar` token) failed once each under load and passed on rerun; neither touches ids.
- `cargo clippy -p vellum-doc -p vellum-io -p vellum-project --all-targets -- -D warnings` and `cargo clippy -p vellum-web --target wasm32-unknown-unknown -- -D warnings`: clean.
- `scripts/build-web.sh`, then `node --test web/tests/arrange.test.mjs` 14/14 and `node web/tests/arrange.e2e.mjs` **31/31** (headless Chrome, temporary velmd servers, everything closed after).

## 6. Task 3: remaining parity rows

Re-checked qa-velm.md (QA-VELM2's, 21:15): 70 yes, 5 partial, 0 no, 1 n/a. The five partial rows are the exports in OBC's Tauri app (QA-2). Velm's half is in (`files: "host"`, `velm:file-saved` with `error`, in shell.js, viewer.js and protocol.md); what is left is the Tauri shell's save panel and raw-bytes IPC (CORE3) and QA's WKWebView re-run (REV-VOBC / QA-VELM2). Nothing unowned and open remained, so VP-ARRANGE2 took no row.

## 7. Notes for others

- **Both clients keep the selection across undo and redo** (manager's decision, 22:30). The desktop's `Editor::undo` / `redo` no longer clear it; `reproject` drops what the undo took away, the web's `EditState::sync` rule. Tests in `vellum-app` `editor.rs`: `undo_and_redo_keep_the_selection_as_the_web_does`, `undo_keeps_what_is_still_there_and_drops_what_it_took_away`, `undo_after_a_remote_change_keeps_the_selection` (all three fail with the old clearing). `vellum-app` 444 tests pass; web unchanged, `arrange.e2e.mjs` 31/31.
- **Loro upgrade:** if `loro_rebuilds_the_whole_tree_when_undoing_the_first_edit_after_an_import` starts failing, Loro changed that behaviour; the fix does not depend on it either way.

