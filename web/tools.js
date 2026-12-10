// The editing chrome for the browser client: a tool palette, a right-click menu, and the
// small toolbar that floats above a selection.
//
// `web/chrome.js` is the model for everything in here — the CSS tokens, the 44px targets,
// the `pointer-events: none` container with one rule taking it back, the `mountX(mod, …)`
// shape and the idempotent unmount. Read that file first; this one deliberately repeats its
// idioms rather than inventing a second house style two files into a port.
//
// # ⚠ Why this is HTML and not `vellum-ui`
//
// The desktop's chrome is 27,000 lines of `egui`, and `egui-winit` does not build for
// wasm32 — `docs/08-web.md` §2 and `CLAUDE.md`'s web entries both record it. So the *shape*
// of the interface is ported and none of the code is: `crate::toolbar`'s groups,
// `crate::context_menu::rows` and `crate::context_bar::controls` are three pure functions
// answering "what is on this surface", and their three equivalents here — `TOOL_GROUPS`,
// `menuRows` and `barControls` — are pure in exactly the same way, for exactly the same
// reason. Which rows a selection gets is decided in one place and can be driven by a DOM
// shim with no browser, no GPU and no wasm.
//
// # ⚠ Derived from what the selection *has*, never from its kind
//
// `context_bar.rs`'s own header is the rule and it is worth restating because it is the part
// that is easy to lose in a port: *an ink stroke gets a width, a colour, a lock and a `⋮` —
// not because a `match` on the kind says so, but because ink has a stroke and no fill and no
// words.* `barControls` reads `selection_summary()`'s fields and nothing else, so an item
// kind nobody has thought of yet arrives with a correct bar instead of a blank one.
//
// # ⚠ Nothing here is inert, and nothing here is silently absent
//
// Every control tests `typeof mod.fn === 'function'` before it is wired. A control whose
// export the build has not got is drawn **disabled with a tooltip naming the missing
// function**, which is `CLAUDE.md`'s house rule and the opposite of what `chrome.js` does
// with its zoom cluster: that file omits a *viewer* control with nothing behind it, because
// a reader who never sees a zoom button is not owed an explanation. This is an *editor*, the
// user asked for it, and "where is Delete" deserves an answer. So the honest split is:
//
//   - a control missing its **verb**  → drawn, disabled, tooltip names the export;
//   - a surface missing its **input** → not drawn at all, because there is nothing to
//     derive from and nowhere to put it. That is only the context bar, which cannot know
//     what to show or where to float without `selection_summary()`.
//
// A build with none of the editing exports draws a full palette and a full menu with every
// row disabled. That is the intended state while the Rust half is being written, not a
// broken one.
//
// # ⚠ The wire, measured rather than assumed
//
// `crates/vellum-web/src/style.rs` is the authority for everything this file sends and reads,
// and it was read rather than guessed — which mattered, because two of the shapes this file
// was originally specified with would have been **rejected**. A colour is `{hex, alpha}` with
// six digits and a separate byte, and an eight-digit `#rrggbbaa` is refused on the way in by
// design. A field is `{state}` with three states — `uniform`, `unset`, `mixed` — and *absent*
// is the key being missing altogether, so a two-state reader silently turns "this shape has no
// fill" into "nothing here has a fill". The padlock is `{"locked":true}` through
// `style_selection`, and the reordering verbs are bare JSON strings through
// `transform_selection`. `bounds` is a **world-space** box and has to be put through the camera
// and the device pixel ratio before it can place anything.
//
// # ⚠ The names are resolved, not assumed
//
// The Rust half of this feature is being written in parallel, and its exports landed as
// `velm_undo` / `velm_delete_selection` / `velm_selection_count` where the contract this file
// was written to said `undo` and `delete_selection`. `EXPORTS` is the one table that knows
// both spellings, so neither half had to wait for the other and neither guessed. Anything
// unmatched is still named in a tooltip by its **canonical** name, so the reader is told which
// function to write rather than which of two spellings was tried.
//
// # ⚠ Icons are drawn, never typed
//
// Line drawings on a 20 grid with square caps, as `chrome.js` draws its own. `CLAUDE.md`
// trap 10: a character outside the bundled face draws tofu, and the desktop app has already
// paid for this three times — `↗`, `▶` and `ⓘ` are all geometry there for the same reason.
// No emoji, no `⋮`, no `✎`.
//
// # ⚠ The two collisions with `chrome.js`, both handled here
//
//   - **Escape.** `chrome.js` binds it to *leave the board*. Closing a menu with Escape must
//     not navigate the reader off the page, so this file listens in the **capture** phase and
//     calls `stopPropagation` **only while a menu or a popover is open**. Every other Escape
//     still reaches `chrome.js` untouched. The board's own Escape — the desktop's ladder,
//     `velm_escape` — runs in the **bubble** phase after `chrome.js`'s handler, which leaves
//     the board only when its capture pass found nothing selected, armed or being typed.
//   - **The bar and the bar.** `chrome.js` sits top-left and the palette sits left-centre.
//     The floating selection bar is clamped clear of both, measured from their live
//     `getBoundingClientRect()` rather than from constants — a floating toolbar underneath
//     the tool palette is a row of controls that cannot be clicked, and that shipped once on
//     the desktop.

import { ICONS, svg } from './icons.js';
import { shortcutLabel } from './chrome.js';

const STYLE_ID = 'velm-tools-style';

/// The gap between a floating surface and whatever it is keeping clear of.
const GAP = 8;
/// How far a floating surface keeps from a grip's centre, in CSS pixels: the grip's drawn
/// half-size and its press reach (`handle::HANDLE_SIZE / 2 + GRAB_SLOP`, nine device pixels)
/// at any density of one or more, with a pixel to spare.
const GRIP_CLEARANCE = 12;
/// How far a finger may travel before a long press stops being a long press.
const PRESS_SLOP = 8;
/// How long a finger has to rest before it means "right-click". Matches the platform
/// convention on both mobile browsers; shorter reads as an accidental menu on every tap
/// that lingers, longer and nobody discovers it exists.
const PRESS_MS = 500;

/// The surfaces currently on the page, so a second `mountTools` can take the first down.
///
/// ⚠ Idempotent for the same reason `chrome.js` is, and the stakes are higher here: this
/// file installs three window-level listeners and a rAF poll, so a second mount without
/// this leaves the first one's keydown handler arming a tool nobody asked for and the first
/// one's poll writing into elements that have left the document.
let mounted = null;

// ---------------------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------------------

/// The palette, grouped as the desktop's `toolbar::GROUPS` groups it: navigate · create ·
/// draw · connect · more.
///
/// ⚠ **Connector is on the palette here and is behind *More* on the desktop.** That is a
/// deliberate divergence and not a mistake to tidy up: the desktop folded six tools away on
/// the user's own *"i just dont use those enough"*, about a palette they use with a mouse
/// every day. Nothing here has heard that about the browser build, and a connector is the
/// one tool of the six that draws a relationship rather than an object. The desktop's
/// grouping is otherwise reproduced exactly, including *Frame* belonging with **create**
/// rather than with the imports.
///
/// The `key` is the desktop's own single-letter binding (`vellum_ui::Tool::shortcut`) and it
/// is bound below — the tooltip's hint is derived from this field rather than written twice,
/// which is the rule `Tool::shortcut_hint` exists to enforce there. A tool with no key shows
/// no hint: a hint for a key nobody bound is a described gesture the user cannot perform.
const TOOL_GROUPS = [
  [
    { id: 'select', label: 'Select', key: 'v' },
    { id: 'hand', label: 'Hand', key: 'h' },
  ],
  [
    { id: 'sticky', label: 'Sticky note', key: 'n' },
    { id: 'text', label: 'Text', key: 't' },
    { id: 'shape', label: 'Shape', key: 's' },
    { id: 'frame', label: 'Frame', key: 'f' },
  ],
  [
    { id: 'pen', label: 'Pen', key: 'p' },
    { id: 'eraser', label: 'Eraser', key: 'e' },
  ],
  [
    { id: 'connector', label: 'Connector', key: 'c' },
  ],
];

/// What **More** folds away — the desktop's `Tool::OCCASIONAL`, less the connector.
///
/// None of these has a single-key binding on the desktop either, which is the same
/// judgement said twice: a tool nobody places daily does not earn a scarce letter.
const MORE_TOOLS = [
  { id: 'table', label: 'Table' },
  { id: 'chart', label: 'Chart' },
  { id: 'kanban', label: 'Kanban board' },
  { id: 'mindmap', label: 'Mind map' },
  { id: 'image', label: 'Image' },
];

// ---------------------------------------------------------------------------------------
// The menu
// ---------------------------------------------------------------------------------------

/// Every row, once.
///
/// ⚠ **One table, two lists.** `context_menu.rs` builds both of its lists from one `Row`
/// enum so a verb's label and its reason for being disabled cannot differ between the
/// canvas menu and the selection menu — *"a context menu built from its own literals is a
/// second copy of the command table, and the copy is what goes stale."* The lists below
/// name keys of this object and never spell a label of their own.
///
/// `fn` is the wasm export the row runs and `arg` is what it is called with. A row whose
/// `fn` the module has not got is drawn disabled with `fn` in its tooltip, which is how a
/// half-built wasm side stays honest without this file needing to know which half.
const ROWS = {
  cut: { label: 'Cut', via: [['cut_selection']] },
  copy: { label: 'Copy', via: [['copy_selection']] },
  paste: { label: 'Paste', via: [['paste']] },
  // ⚠ The only two rows whose **answer** is the point. Every other verb here acts on the
  // board and returns nothing worth keeping; these two return the file. `download` is what
  // tells `runRow` to hand it over rather than drop it on the floor — which is what a row
  // written in the ordinary shape would silently have done.
  exportSvg: {
    label: 'Download as SVG',
    via: [['export_board', () => 'svg']],
    download: { name: 'board.svg', media: 'image/svg+xml', warnsAboutPictures: true },
  },
  exportCsv: {
    label: 'Download as spreadsheet',
    via: [['export_board', () => 'csv']],
    download: { name: 'board.csv', media: 'text/csv;charset=utf-8' },
  },
  duplicate: { label: 'Duplicate', icon: 'duplicate', via: [['duplicate_selection']] },
  delete: { label: 'Delete', icon: 'trash', via: [['delete_selection']], danger: true },
  // ⚠ Two routes, in the order the crate on disk actually answers. `style.rs` takes the four
  // reordering verbs as externally-tagged `Transform` — a bare JSON string — and only falls
  // back to the flat export the original contract named. Neither is guessed: the first is
  // measured off `crates/vellum-web/src/style.rs`, the second is what this file was asked to
  // assume, and a build with either one works.
  front: {
    label: 'Bring to front',
    via: [['transform_selection', () => JSON.stringify('bring_to_front')], ['bring_to_front']],
  },
  back: {
    label: 'Send to back',
    via: [['transform_selection', () => JSON.stringify('send_to_back')], ['send_to_back']],
  },
  // The padlock is a `StyleEdit` on the wire — `{"locked":true}` — and it is the one style
  // edit `apply_style` lets reach a locked item, because otherwise locking is a one-way door.
  lock: {
    label: 'Lock',
    icon: 'lock',
    via: [['style_selection', () => JSON.stringify({ locked: true })], ['lock_selection', () => true]],
  },
  unlock: {
    label: 'Unlock',
    icon: 'unlock',
    via: [['style_selection', () => JSON.stringify({ locked: false })], ['lock_selection', () => false]],
  },
  selectAll: { label: 'Select all', via: [['select_all']] },
  // ⚠ The three rows below run no wasm verb of the ordinary shape, so they carry no `via`
  // and `buildMenu` answers them itself. *Export…* opens `web/export.js`'s dialog, which can
  // say whether it exports the board or the selection; the two switches are the desktop's
  // View ▸ *Align objects* and *Snap to grid*, ticked rows rather than verbs.
  export: { label: 'Export…', door: 'export' },
  alignObjects: { label: 'Align objects', toggle: 'align' },
  snapToGrid: { label: 'Snap to grid', toggle: 'grid' },
};

/// Which rows a target gets. Pure, and the single definition — the DOM equivalent of
/// `context_menu::rows`.
///
/// `summary` is `selection_summary()`'s answer, or `null` when the build cannot report one.
/// The order is Miro's, transcribed in `docs/04-ui-reference.md` §6a: the clipboard verbs
/// first because that is what a right-click is usually for, then structure, then the rest.
///
/// ⚠ **Lock and Unlock are one row when the answer is one word.** `context_menu.rs` shows
/// *Lock* on an unlocked selection and *Unlock* on a locked one, because offering the pair
/// means one of them is always greyed out — noise, on a menu this short. A **mixed**
/// selection is the exception it names: neither label is the whole truth there, so both
/// rows are offered.
///
/// `options` says what the page has beyond the wasm verbs: `exporter` — `web/export.js`'s
/// dialog is mounted — and `snapping` — the build has the two snapping switches.
export function menuRows(target, summary, { exporter = false, snapping = false } = {}) {
  if (target === 'canvas') {
    // ⚠ The two download rows are a **canvas** verb, not a selection one: both formats emit
    // `Scope::Board`, so offering them over a selection would promise a partial export they
    // do not make. The export dialog can say which it is doing, so when it is on the page
    // one *Export…* row replaces both, here and on the selection menu.
    const out = ['paste', 'sep'];
    out.push(...(exporter ? ['export'] : ['exportSvg', 'exportCsv']));
    out.push('sep', 'selectAll');
    // The desktop keeps these two under View; this page has no View menu, and the canvas
    // menu is where the board's own settings already live on the desktop (its grid).
    if (snapping) out.push('sep', 'alignObjects', 'snapToGrid');
    return out;
  }
  const out = ['cut', 'copy', 'duplicate', 'delete', 'sep', 'front', 'back', 'sep'];
  const locked = summary && summary.locked ? summary.locked : { state: 'absent' };
  if (locked.state === 'mixed') {
    out.push('lock', 'unlock');
  } else if (locked.state === 'uniform' && locked.value === true) {
    out.push('unlock');
  } else {
    out.push('lock');
  }
  if (exporter) out.push('sep', 'export');
  out.push('sep', 'selectAll');
  return out;
}

// ---------------------------------------------------------------------------------------
// The context bar
// ---------------------------------------------------------------------------------------

/// Which controls float above the selection.
///
/// ⚠ This is `context_bar::controls` ported rule for rule, and the rules are the whole
/// value of it. Read `crates/vellum-ui/src/context_bar.rs` before changing anything here.
///
///   - **Derived from the properties the selection has**, never from its kind. Each field
///     is `absent` for everything that has not got it, which is what makes `!absent` the
///     honest test.
///   - **Opacity is offered when the fill is not the whole item.** A sticky *is* its colour,
///     so its swatch's alpha says everything and a second control beside it would be two
///     ways to say one thing. A shape paints an interior *and* an outline *and* its words,
///     and no single swatch fades all three — the user went looking for exactly this
///     (*"where is the rtransparencuy slider"*), so it is derived from what the selection
///     paints rather than from the kind.
///   - **Lock and `⋮` are pinned to the right end**, so their position never moves. A lock
///     button that slides horizontally with the selection's kind is one you have to look
///     for every time.
///
/// `summary` is `selection_summary()`'s answer. Returns `[]` for an empty selection, which
/// is what takes the bar off the screen.
export function barControls(summary) {
  const out = [];
  if (!summary || !summary.count) return out;
  const has = (name) => Boolean(summary[name]) && summary[name].state !== 'absent';

  if (has('fill')) out.push('fill');
  if (has('stroke')) {
    out.push('stroke');
    out.push('strokeWidth');
  }
  // The clause that carries the argument above: a fill suppresses opacity **only when the
  // fill is the whole item**.
  //
  // ⚠ **`style.rs`'s summary already applies this rule**, and omits the field entirely for a
  // sticky — its own comment quotes the same sentence. So this is deliberately the *same*
  // predicate said twice rather than a second opinion: both are literally "has a fill and no
  // stroke", and there is no input on which they can answer differently. It is kept because a
  // build whose summary reports opacity unconditionally — an older wasm, or the flatter shape
  // this file was first specified against — would otherwise put two alphas on a sticky's bar,
  // which is the exact defect a review removed from the desktop once. **If the two are ever
  // collapsed, `style.rs` is the one to keep**: it is upstream, and it is where the desktop's
  // own derivation was ported.
  const fillIsTheWholeItem = has('fill') && !has('stroke');
  if (has('opacity') && !fillIsTheWholeItem) out.push('opacity');

  if (out.length) out.push('sep');
  out.push('lock');
  out.push('more');
  return out;
}

/// The board's swatch grid — `vellum_ui::color::SWATCHES`, byte for byte.
///
/// Copied rather than derived, because the wasm module does not export it and a second
/// palette invented here would be a third place the product's colours live. Row 1 is Miro's
/// sticky colours, row 2 the neutrals including `paper` — the board's own colour, so "the
/// same as the background" really is — and row 3 the accents. No violet: `docs/05` §2 rules
/// purple out, and row 1's is Miro's rather than a choice.
const SWATCHES = [
  ['#FFF79E', '#FFCE8A', '#FF9E9E', '#F5A3D8', '#D1A8F5', '#A6C6FF', '#9EE5F5', '#A8E6B8'],
  ['#FFFFFF', '#FCFDFE', '#F2F2F2', '#E5EAED', '#B4BDC2', '#8B959B', '#5C656B', '#1A1D1F'],
  ['#E65B58', '#E87B1F', '#E3B50B', '#1F7A55', '#00A38C', '#6FD6E6', '#376FF5', '#C23A8E'],
];

/// The tools whose palette button also opens a picker beside the palette —
/// `vellum_ui::Tool::flyout`. A click on one arms the tool **and** toggles its picker, which
/// is Miro's behaviour and the desktop's: a separate hit target for a chevron would be a
/// 6px one. A shortcut letter arms the tool and opens nothing, as there.
const FLYOUT_TOOLS = new Set(['sticky', 'shape', 'pen', 'eraser']);

/// The shape picker's icon box in CSS pixels — `toolbar::shape_tile`'s 30px tile less its
/// 7px inset — and the stroke the desktop draws it with (`widgets::ICON_STROKE`).
const SHAPE_ICON = 16;
const ICON_STROKE = 1.5;
const SVG_NS = 'http://www.w3.org/2000/svg';

/// The arrow keys' steps, in board units: `app.rs`'s `NUDGE`, and `COARSE_NUDGE` under ⇧.
const NUDGE = 1;
const COARSE_NUDGE = 10;
const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

/// The chords the board answers — `vellum_ui::Command::shortcut`, chord for chord — keyed by
/// the menu row each one runs, so a row prints a key only when that key really runs it. This
/// file binds all but three: Cut, Copy and Paste arrive as the browser's `cut`, `copy` and
/// `paste` events, which `pictures.js` answers (`onBoardKey` says why they are not keys here).
const ROW_KEYS = {
  cut: 'Mod+X',
  copy: 'Mod+C',
  paste: 'Mod+V',
  duplicate: 'Mod+D',
  delete: 'Delete',
  front: 'Mod+Shift+]',
  back: 'Mod+Shift+[',
  lock: 'Mod+Shift+L',
  unlock: 'Mod+Alt+L',
  selectAll: 'Mod+A',
};

/// Where *Align objects* and *Snap to grid* are remembered between visits. A preference, as
/// on the desktop — set before any board is open — and not a property of a board.
const SNAP_KEY = 'velm.snapping';

/// ⌘ on a Mac and Ctrl elsewhere: the modifier that suspends snapping for the length of a
/// drag. The desktop reads the platform's *super* key, which off a Mac is the Windows key —
/// one a browser page cannot hold down, because the system takes it — so Ctrl stands in.
/**
 * Whether a dialog owns the keyboard: the key comes from inside a `<dialog>` (Export…,
 * History…, Import from Miro…), or one is open modally with the focus anywhere. Its keys are
 * its own — Escape closes **it** — and nothing behind it may act on the board: before this,
 * Escape on an Export dialog's button also left the board for the library, and Delete there
 * deleted the selection under the dialog.
 */
function dialogOwnsKeys(event) {
  const target = event && event.target;
  if (target && typeof target.closest === 'function' && target.closest('dialog')) return true;
  const doc = (target && target.ownerDocument) || (typeof document !== 'undefined' ? document : null);
  if (!doc) return false;
  try {
    return Boolean(doc.querySelector('dialog:modal'));
  } catch {
    // An engine without `:modal`: an open dialog is the nearest honest answer.
    return Boolean(doc.querySelector('dialog[open]'));
  }
}

const IS_MAC = typeof navigator !== 'undefined'
  && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '');

// ---------------------------------------------------------------------------------------
// Icons — line drawings on a 20 grid, 1.5px stroke, square caps.
// ---------------------------------------------------------------------------------------
//
// The same construction `chrome.js` uses and the same construction `assets/logo/mark.svg`
// uses, so the two bars on screen at once are drawn by one hand. None is accented: in Velm
// the accent means *selection* or *the active tool*, and the palette says which tool is
// active with a tinted background rather than by recolouring a glyph.


/// One 20-grid icon as inline SVG.
///
/// `aria-hidden`, because every button carries an `aria-label` — a screen reader announcing
/// both would say the name twice.
// ⚠ The icons are `vellum_ui::icon`'s, through the generated `icons.js`, and not this
// file's own. Three modules on this page each hand-wrote the same set and the three
// disagreed; `crates/vellum-ui/examples/web-icons.rs` says what that cost and how to
// regenerate. Nothing here draws an icon of its own.

// ---------------------------------------------------------------------------------------
// Style
// ---------------------------------------------------------------------------------------
//
// Every colour, size, radius and duration is a `var(--velm-*)` from `web/tokens.css` — the
// one file in web/ that spells a colour — so the palette, the undo pair, the selection bar
// and the menus wear the same island as `chrome.js`'s, in light and in dark, and follow the
// host app's accent. Add a token there rather than a literal here.

const CSS = `
/* ── The island: one material for every surface this file floats over the board ── */
.velm-tools,
.velm-tools-bar,
.velm-tools-menu,
.velm-tools-pop {
  box-sizing: border-box;
  border-radius: var(--velm-radius-lg);
  background: var(--velm-float);
  /* A ring rather than a border, so an island is exactly its controls plus padding and lines
     up with chrome.js's to the pixel. */
  box-shadow: 0 0 0 1px var(--velm-edge), inset 0 1px 0 var(--velm-highlight),
    var(--velm-shadow-float);
  color: var(--velm-text);
  font: var(--velm-weight-regular) var(--velm-size-body)/var(--velm-leading) var(--velm-font-sans);
  -webkit-font-smoothing: antialiased;
  -webkit-user-select: none;
  user-select: none;
}

/* ⚠ The palette floats over the board and the board runs underneath it, which is only
   affordable because the container itself is transparent to a pointer. A touch pointer gets
   implicit capture on whatever it pressed, so one finger of a pinch landing on dead chrome
   sends that finger's whole stream here, the canvas sees one contact, and the board pans
   when the user meant to zoom. Every rule below that takes it back names a control. */
.velm-tools {
  position: fixed;
  left: max(var(--velm-inset), env(safe-area-inset-left));
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--velm-island-gap);
  padding: var(--velm-island-pad);
  pointer-events: none;
  /* ⚠ A short window must not put the last tool under the bottom edge, and the obvious fix —
     making the column scroll — does not work on the surface it is needed for: this container
     is pointer-events: none so a finger cannot grab it to scroll. So it **wraps into a second
     column** instead, which keeps every target full size and every tool reachable with no
     gesture at all. The selection bar measures the palette's live rectangle, which is what
     makes the wrapped column something it already knows how to avoid. Undo and redo are the
     column's last group now, so the only room kept is a band above and below as tall as the
     board island, which the centred column must clear. */
  flex-wrap: wrap;
  max-height: calc(100vh - 2 * (var(--velm-inset) + var(--velm-control)
    + 2 * var(--velm-island-pad) + var(--velm-island-gap)));
}

/* ── A control ── */
.velm-tools-btn {
  pointer-events: auto;
  appearance: none;
  -webkit-appearance: none;
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--velm-space-1);
  /* 32px for a mouse, 44 — Apple's minimum — under a finger: tokens.css switches
     --velm-control on (pointer: coarse), so no rule here has to. */
  min-width: var(--velm-control);
  height: var(--velm-control);
  flex: none;
  padding: 0;
  margin: 0;
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: transparent;
  color: var(--velm-text-secondary);
  font: inherit;
  cursor: default;
  transition-property: background-color, color, scale;
  transition-duration: var(--velm-duration-fast);
  transition-timing-function: var(--velm-ease-out);
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
}

/* ⚠ Guarded, because :hover on a touchscreen latches — a tapped button keeps the wash until
   something else is tapped, so the palette shows a tool as pointed-at that nothing is
   pointing at, next to the one that is genuinely active. */
@media (hover: hover) {
  .velm-tools-btn:hover:not([disabled]) { background: var(--velm-hover); color: var(--velm-text); }
}
.velm-tools-btn:active:not([disabled]) { background: var(--velm-pressed); scale: 0.96; }
/* The accent ring, measured in tokens.css: >= 3.4:1 against every surface it can land on. */
.velm-tools-btn:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 1px; }
.velm-tools-btn[disabled] { color: var(--velm-text-dim); }

/* The active tool, tinted rather than recoloured — §1's own description of Miro's palette,
   and the one place the accent is allowed on this surface: it means *the active tool*.
   Accent text on the accent tint measures 4.99:1 light, 4.70:1 dark. */
.velm-tools-btn[aria-pressed='true'] { background: var(--velm-selected); color: var(--velm-accent-text); }
@media (hover: hover) {
  .velm-tools-btn[aria-pressed='true']:hover { background: var(--velm-accent-strong); color: var(--velm-accent-text); }
}

.velm-tools-btn svg { display: block; width: var(--velm-icon); height: var(--velm-icon); flex: none; }

.velm-tools-rule {
  flex: none;
  width: 16px;
  height: 1px;
  margin: var(--velm-space-1) 0;
  background: var(--velm-border-strong);
  pointer-events: none;
}

/* ── The floating selection bar. Opaque, like every island here: §3a's *legibility wins
   over the material*, plus the performance clause — a backdrop-filter is a second
   composite of the board on every frame, in the tab this port is already worst at. ── */
.velm-tools-bar {
  position: fixed;
  left: 0;
  top: 0;
  display: flex;
  align-items: center;
  /* 6, the desktop's own number since the user asked for "more whitespace". */
  gap: 6px;
  padding: var(--velm-island-pad);
  pointer-events: none;
}
.velm-tools-bar[hidden] { display: none; }

.velm-tools-bar-rule {
  flex: none;
  width: 1px;
  height: 16px;
  background: var(--velm-border-strong);
}

/* A colour control shows the colour. A swatch is the whole content of the choice — the
   argument CLAUDE.md feedback 24 makes about the accent picker, one level down. */
.velm-tools-swatch {
  pointer-events: none;
  position: relative;
  width: 18px;
  height: 18px;
  border-radius: var(--velm-radius-pill);
  /* The chequer behind a translucent colour, so alpha is visible rather than merely stored.
     Two gradients rather than an image, so nothing is fetched. */
  background-color: var(--velm-surface);
  background-image:
    linear-gradient(45deg, var(--velm-border-strong) 25%, transparent 25%, transparent 75%, var(--velm-border-strong) 75%),
    linear-gradient(45deg, var(--velm-border-strong) 25%, transparent 25%, transparent 75%, var(--velm-border-strong) 75%);
  background-size: 8px 8px;
  background-position: 0 0, 4px 4px;
  box-sizing: border-box;
}
/* The ring sits *over* the colour, so a white swatch on a white island and a black one on a
   dark island both keep an edge. */
.velm-tools-swatch::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  box-shadow: inset 0 0 0 1px var(--velm-border-strong);
}
.velm-tools-swatch i {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: inherit;
}
/* "Mixed", and "nothing here has one". Drawn as a diagonal rather than left blank, because a
   blank swatch and a white one are the same picture. */
.velm-tools-swatch[data-state='mixed'] i {
  background-image: linear-gradient(135deg, var(--velm-surface) 0 45%, var(--velm-text-dim) 45% 55%, var(--velm-text) 55%);
}

/* ── Menus and popovers: chrome.js's menu, row for row. Above everything else this file
   draws, so a menu opened over the bar is not covered by the bar it was opened from. ── */
.velm-tools-menu,
.velm-tools-pop {
  position: fixed;
  left: 0;
  top: 0;
  z-index: var(--velm-layer-menu);
  padding: var(--velm-island-pad);
  min-width: 200px;
  max-width: min(300px, calc(100vw - 16px));
  box-shadow: 0 0 0 1px var(--velm-edge), inset 0 1px 0 var(--velm-highlight),
    var(--velm-shadow-menu);
  animation: velm-tools-in var(--velm-duration) var(--velm-ease-out);
}
.velm-tools-pop { min-width: 0; }
.velm-tools-menu[hidden],
.velm-tools-pop[hidden] { display: none; }
@keyframes velm-tools-in { from { opacity: 0; scale: 0.97; } }

.velm-tools-row {
  appearance: none;
  -webkit-appearance: none;
  display: flex;
  align-items: center;
  gap: var(--velm-space-2);
  width: 100%;
  /* 32 for a mouse, 44 under a finger: a menu row is the control a finger is most likely to
     miss, because the rows are stacked and the neighbour does something else. */
  min-height: var(--velm-row);
  box-sizing: border-box;
  padding: 0 var(--velm-space-2);
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  white-space: nowrap;
  cursor: default;
  transition: background-color var(--velm-duration-fast) var(--velm-ease-out);
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
}
@media (hover: hover) {
  .velm-tools-row:hover:not([disabled]) { background: var(--velm-hover); }
}
.velm-tools-row:active:not([disabled]) { background: var(--velm-pressed); }
/* A menu row shows keyboard focus the way Open Bot Code's menus do: as a filled row, one step
   deeper than hover, not as a ring around a field. */
.velm-tools-row:focus-visible { outline: none; background: var(--velm-pressed); }
.velm-tools-row[disabled] { color: var(--velm-text-dim); }
/* Destructive, and only destructive — feedback 22 split red from the accent on purpose,
   because delete used to look like selected. */
.velm-tools-row[data-danger='true']:not([disabled]) { color: var(--velm-danger-text); }
@media (hover: hover) {
  .velm-tools-row[data-danger='true']:hover:not([disabled]) { background: var(--velm-danger-soft); }
}

.velm-tools-row-icon { flex: none; display: inline-flex; color: var(--velm-text-muted); }
.velm-tools-row-icon svg { display: block; width: var(--velm-icon-sm); height: var(--velm-icon-sm); }
.velm-tools-row:hover .velm-tools-row-icon { color: var(--velm-text); }
.velm-tools-row[data-danger='true'] .velm-tools-row-icon { color: inherit; }
.velm-tools-row-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
/* The shortcut, for a chord that is really bound: muted, never accented, in the interface
   face so ⌘ and ⇧ share the label's baseline. */
.velm-tools-row-key {
  flex: none;
  margin-left: auto;
  padding-left: var(--velm-space-4);
  color: var(--velm-text-muted);
  font: inherit;
  font-size: var(--velm-size-meta);
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.02em;
}

.velm-tools-sep {
  /* A span in the DOM: without this its height is ignored and it renders as a blank line. */
  display: block;
  flex: none;
  height: 1px;
  margin: var(--velm-space-1) calc(var(--velm-island-pad) * -1);
  background: var(--velm-border);
}

.velm-tools-pop-body { display: flex; flex-direction: column; gap: 1px; padding: var(--velm-space-1); }
.velm-tools-grid { display: grid; grid-template-columns: repeat(8, 28px); gap: var(--velm-space-1); }
.velm-tools-chip {
  appearance: none;
  -webkit-appearance: none;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--velm-radius-xs);
  /* Inset, over the colour: the chip's own colour is board content and arrives inline. */
  box-shadow: inset 0 0 0 1px var(--velm-border-strong);
  cursor: default;
  transition: scale var(--velm-duration-fast) var(--velm-ease-out);
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
}
@media (hover: hover) {
  .velm-tools-chip:hover { scale: 1.08; }
}
.velm-tools-chip:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 2px; }
.velm-tools-grid + .velm-tools-row { margin-top: var(--velm-space-2); }

.velm-tools-field {
  display: flex;
  align-items: center;
  gap: var(--velm-space-2);
  padding: var(--velm-space-2) var(--velm-space-1) var(--velm-space-1);
  color: var(--velm-text-muted);
  font-size: var(--velm-size-meta);
}
.velm-tools-field input[type='range'] { flex: 1 1 auto; min-width: 120px; accent-color: var(--velm-accent); }
.velm-tools-field input[type='range']:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 2px; border-radius: var(--velm-radius-xs); }
.velm-tools-field output {
  flex: none;
  min-width: 4.5ch;
  text-align: right;
  color: var(--velm-text);
  /* §3: monospace for anything numeric, tabular figures so the digits do not jitter while
     a slider is being dragged. */
  font: var(--velm-size-meta)/1.4 var(--velm-font-mono);
  font-variant-numeric: tabular-nums;
}

@media (pointer: coarse) {
  .velm-tools-grid { grid-template-columns: repeat(8, 36px); }
  .velm-tools-chip { width: 36px; height: 36px; }
}
@media (prefers-reduced-motion: reduce) {
  .velm-tools-btn:active:not([disabled]) { scale: none; }
  .velm-tools-chip:hover { scale: none; }
}
`;

// ⚠ **Structural, and VH's to take over.** The tool flyouts, the menu's tick and the More
// list's active row, written so they are usable before the visual pass reaches them: every
// value is a `var(--velm-*)` or a size, none is a colour. Fold it into `CSS` whenever — the
// class list is in `docs/embed/coordination.md` (VF1 15:52) and `docs/embed/vf1.md`.
const FLYOUT_CSS = `
.velm-tools-pop[data-flyout] { max-width: min(340px, calc(100vw - 16px)); }
.velm-tools-pop[data-flyout] .velm-tools-pop-body { gap: var(--velm-space-1); }
.velm-tools-section {
  margin: var(--velm-space-3) 0 var(--velm-space-1);
  color: var(--velm-text-muted);
  font-size: var(--velm-size-caption);
  font-weight: var(--velm-weight-semibold);
  letter-spacing: var(--velm-tracking-caps);
  text-transform: uppercase;
}
.velm-tools-section:first-child { margin-top: 0; }
.velm-tools-seg {
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--velm-radius-sm);
  background: var(--velm-field);
}
.velm-tools-seg-btn {
  pointer-events: auto;
  appearance: none;
  -webkit-appearance: none;
  flex: 1 1 0;
  min-height: var(--velm-control-sm);
  padding: 0 var(--velm-space-2);
  border: 0;
  border-radius: var(--velm-radius-xs);
  background: transparent;
  color: var(--velm-text-secondary);
  font: inherit;
  cursor: default;
  touch-action: manipulation;
}
.velm-tools-seg-btn[aria-pressed='true'] {
  /* The chosen segment, raised out of the well: one look with the inspector's and export's. */
  background: var(--velm-surface-raised);
  color: var(--velm-text);
  box-shadow: 0 0 0 1px var(--velm-border), var(--velm-shadow-card);
}
.velm-tools-seg-btn:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 1px; }
.velm-tools-hint {
  max-width: 34ch;
  margin-top: var(--velm-space-1);
  color: var(--velm-text-muted);
  font-size: var(--velm-size-meta);
  line-height: var(--velm-leading);
  white-space: normal;
}
.velm-tools-widths { display: flex; gap: var(--velm-space-1); }
.velm-tools-width,
.velm-tools-shape {
  pointer-events: auto;
  appearance: none;
  -webkit-appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  /* On the control scale: 28px under a mouse, 44px under a finger. */
  width: var(--velm-control-sm);
  height: var(--velm-control-sm);
  padding: 0;
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: transparent;
  color: var(--velm-text);
  cursor: default;
  touch-action: manipulation;
}
.velm-tools-width i { display: block; flex: none; border-radius: var(--velm-radius-pill); background: currentColor; }
@media (hover: hover) {
  .velm-tools-width:hover,
  .velm-tools-shape:hover { background: var(--velm-hover); }
}
/* Chosen reads the way the palette's armed tool does: the accent tint and an accent glyph. */
.velm-tools-width[aria-pressed='true'],
.velm-tools-shape[aria-pressed='true'] {
  background: var(--velm-selected);
  color: var(--velm-accent-text);
}
.velm-tools-width:focus-visible,
.velm-tools-shape:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 1px; }
.velm-tools-shapes { display: grid; grid-template-columns: repeat(8, var(--velm-control-sm)); gap: 2px; }
.velm-tools-shape svg { display: block; overflow: visible; }
.velm-tools-search {
  pointer-events: auto;
  box-sizing: border-box;
  width: 100%;
  height: var(--velm-control);
  padding: 0 var(--velm-space-2);
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: var(--velm-field);
  color: var(--velm-text);
  font: inherit;
}
.velm-tools-searchbox {
  display: flex;
  align-items: center;
  gap: var(--velm-space-1);
  box-sizing: border-box;
  height: var(--velm-control);
  padding: 0 var(--velm-space-2);
  border-radius: var(--velm-radius-sm);
  background: var(--velm-field);
  color: var(--velm-text-dim);
}
.velm-tools-searchbox svg { display: block; flex: none; width: var(--velm-icon-sm); height: var(--velm-icon-sm); }
.velm-tools-searchbox:focus-within { outline: 2px solid var(--velm-focus); outline-offset: 1px; }
.velm-tools-searchbox .velm-tools-search { flex: 1 1 auto; min-width: 0; height: 100%; padding: 0; background: transparent; outline: none; }
.velm-tools-search::placeholder { color: var(--velm-text-dim); }
/* The clear button as the library's: a thin cross in the muted ink, not the platform's bold
   white one. A mask, so the colour is the token's. */
.velm-tools-search::-webkit-search-cancel-button {
  -webkit-appearance: none;
  appearance: none;
  width: 14px;
  height: 14px;
  margin-left: var(--velm-space-1);
  background: var(--velm-text-muted);
  -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2.6' stroke-linecap='round'%3E%3Cpath d='M7 7l10 10M17 7L7 17'/%3E%3C/svg%3E") center/contain no-repeat;
  mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='2.6' stroke-linecap='round'%3E%3Cpath d='M7 7l10 10M17 7L7 17'/%3E%3C/svg%3E") center/contain no-repeat;
  cursor: default;
}
@media (hover: hover) {
  .velm-tools-search::-webkit-search-cancel-button:hover { background: var(--velm-text); }
}
.velm-tools-empty { padding: var(--velm-space-3) 0; color: var(--velm-text-dim); }
.velm-tools-grid[data-columns='2'] { grid-template-columns: repeat(2, 44px); }
.velm-tools-grid[data-columns='2'] .velm-tools-chip { width: 44px; height: 44px; }
.velm-tools-pop[data-flyout='pen'] .velm-tools-grid { grid-template-columns: repeat(8, 24px); }
.velm-tools-pop[data-flyout='pen'] .velm-tools-chip { width: 24px; height: 24px; }
@media (pointer: coarse) {
  /* Six 44px cells fit the flyout's width; eight do not. Pen chips grow to the palette's
     touch size rather than staying 24px under a finger. */
  .velm-tools-shapes { grid-template-columns: repeat(6, var(--velm-control-sm)); }
  .velm-tools-pop[data-flyout='pen'] .velm-tools-grid { grid-template-columns: repeat(8, 36px); }
  .velm-tools-pop[data-flyout='pen'] .velm-tools-chip { width: 36px; height: 36px; }
}
.velm-tools-chip[aria-pressed='true'] {
  box-shadow: inset 0 0 0 1px var(--velm-border-strong), 0 0 0 2px var(--velm-accent);
}
.velm-tools-shape[hidden],
.velm-tools-shapes[hidden],
.velm-tools-section[hidden],
.velm-tools-empty[hidden] { display: none; }
/* A menu row's leading column is reserved on every row, so the labels share one edge — the
   desktop's tick column. A ticked switch draws its tick there, as geometry. */
.velm-tools-row-icon { min-width: var(--velm-icon-sm); min-height: var(--velm-icon-sm); justify-content: center; }
.velm-tools-row[aria-checked='true'] .velm-tools-row-icon::before {
  content: '';
  width: 4px;
  height: 8px;
  margin-top: -2px;
  border: solid currentColor;
  border-width: 0 1.5px 1.5px 0;
  transform: rotate(45deg);
}
.velm-tools-row[aria-current='true'] { background: var(--velm-selected); color: var(--velm-accent-text); }
.velm-tools-row[aria-current='true'] .velm-tools-row-icon { color: inherit; }
`;

function ensureStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS + FLYOUT_CSS;
  doc.head.append(style);
}

// ---------------------------------------------------------------------------------------
// Small builders
// ---------------------------------------------------------------------------------------

function el(doc, tag, className) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  return node;
}

/// The name each verb is exported under, in the order they are tried.
///
/// ⚠ **This is the reconciliation point between two halves written in parallel, and it is
/// deliberately one table rather than a rename scattered through the file.** The contract
/// this file was written to says `undo`; the wasm crate on disk today says `velm_undo`, and
/// `velm_selection_count` and `velm_history_state` are exports that contract never mentioned.
/// Guessing either way would have produced a build where every control is disabled and the
/// functions behind them exist — which is this repository's signature defect wearing a new
/// hat, and the reason `CLAUDE.md` says to grep for the caller.
///
/// The **first** name is canonical: it is what a tooltip names when nothing matches, so a
/// reader is told which function to write rather than which of two spellings was tried.
const EXPORTS = {
  set_tool: ['set_tool', 'velm_set_tool'],
  selection_summary: ['selection_summary', 'velm_selection_summary'],
  style_selection: ['style_selection', 'velm_style_selection'],
  context_target: ['context_target', 'velm_context_target'],
  select_all: ['select_all', 'velm_select_all'],
  /// Taking the board out of the tab. Both optional: a build without them draws the rows
  /// disabled with a tooltip, which is how a reader finds out what this build cannot do.
  export_board: ['export_board', 'velm_export_board'],
  export_placeholders: ['export_placeholders', 'velm_export_placeholders'],
  delete_selection: ['delete_selection', 'velm_delete_selection'],
  cut_selection: ['cut_selection', 'velm_cut_selection'],
  copy_selection: ['copy_selection', 'velm_copy_selection'],
  duplicate_selection: ['duplicate_selection', 'velm_duplicate_selection'],
  paste: ['paste', 'velm_paste'],
  bring_to_front: ['bring_to_front', 'velm_bring_to_front'],
  send_to_back: ['send_to_back', 'velm_send_to_back'],
  lock_selection: ['lock_selection', 'velm_lock_selection'],
  undo: ['undo', 'velm_undo'],
  redo: ['redo', 'velm_redo'],
  /// The board's own editing switch — see the `editing` option on [`mountTools`].
  set_editing: ['set_editing', 'velm_set_editing'],
  /// Optional, both of them, and both already on disk. `selection_count` is the degraded
  /// answer to "is anything selected" when there is no summary to fold; `history_state` is
  /// `"<can_undo> <can_redo>"`, written by the Rust side with the comment *"for a page that
  /// greys its own buttons"* — which is this page.
  selection_count: ['selection_count', 'velm_selection_count'],
  history_state: ['history_state', 'velm_history_state'],
  /// The camera, for turning the summary's world-space box into a place on the screen.
  camera_report: ['camera_report', 'velm_camera_report'],
};

/** The name this module actually exports for a verb, or `null`. */
function bound(mod, name) {
  for (const candidate of EXPORTS[name] || [name]) {
    if (typeof mod[candidate] === 'function') return candidate;
  }
  return null;
}

/**
 * A button, wired only if the module can answer it.
 *
 * ⚠ The whole of the "nothing is inert" rule lives here. `fn` names the wasm export; when
 * the module has not got it the button is drawn, **disabled**, and its tooltip names the
 * function that is missing. A control that is simply absent leaves the reader wondering
 * whether they mis-remembered, and one that is present and silent is worse than both.
 */
function control(doc, { className, label, hint, icon, fn, mod, run, pressed }) {
  const node = el(doc, 'button', className);
  node.type = 'button';
  node.setAttribute('aria-label', label);
  if (icon) node.innerHTML = svg(icon);
  if (pressed !== undefined) node.setAttribute('aria-pressed', String(pressed));

  const available = !fn || Boolean(bound(mod, fn));
  if (available) {
    node.title = hint || label;
    node.addEventListener('click', run);
  } else {
    node.disabled = true;
    // Names the export rather than apologising vaguely. Somebody reading this tooltip is
    // either the user, who learns that the feature is not in this build, or the person
    // building the wasm half, who learns exactly which function to write.
    node.title = `${label}: this build has no ${fn}()`;
  }
  return node;
}

function divider(doc, className) {
  const rule = el(doc, 'span', className);
  rule.setAttribute('aria-hidden', 'true');
  return rule;
}

/**
 * A colour off the wire, as `{ hex, alpha }`.
 *
 * ⚠ **Six digits and a separate byte, and an eight-digit `#rrggbbaa` is refused.**
 * `style.rs`'s `Colour` says why in as many words: *"two places to say alpha is two places
 * that can disagree about it, and silently picking a winner is how a picker ends up
 * reporting a colour nobody chose."* This file agreed with itself about `#rrggbbaa` for one
 * afternoon and the crate on disk would have rejected every edit it sent — which is the
 * whole argument for reading the wire type rather than inventing one.
 *
 * Anything that is not a colour answers `null` rather than a guess: this is JSON off the
 * wasm boundary, and a malformed value painting a black swatch says "this item is black"
 * about an item that is not.
 */
function asColor(value) {
  if (!value || typeof value !== 'object') return null;
  const hex = typeof value.hex === 'string' ? value.hex.trim() : '';
  if (!/^#?(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) return null;
  const six = hex.startsWith('#') ? hex.slice(1) : hex;
  const full = six.length === 3 ? six.split('').map(c => c + c).join('') : six;
  const alpha = Number.isFinite(Number(value.alpha)) ? Math.min(255, Math.max(0, Math.round(Number(value.alpha)))) : 255;
  return { hex: `#${full.toLowerCase()}`, alpha };
}

/** A wire colour as a CSS colour, for painting the swatch. */
function asCss(color) {
  if (!color) return null;
  return color.hex + color.alpha.toString(16).padStart(2, '0');
}

/** A number from the summary, clamped, or `fallback` when the field is not one. */
function asNumber(value, fallback, low, high) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(high, Math.max(low, n));
}

// ---------------------------------------------------------------------------------------
// mountTools
// ---------------------------------------------------------------------------------------

/**
 * Mount the editing chrome and wire it to the wasm module.
 *
 * `mod` is the module namespace object — the same one `index.html` holds as `velm`, and the
 * same one `mountChrome` is handed. Which controls are live is decided entirely by which
 * functions it exports; see the header for the disabled-versus-absent split.
 *
 * Options:
 *   - `canvas`   the board's `<canvas>`. Required: the surfaces are inserted after it and
 *                the right button and the long press are listened for on it.
 *   - `document` the document to build in. Defaults to `canvas.ownerDocument`, and exists
 *                so a DOM shim can drive this file with no browser.
 *   - `editing`  whether mounting this chrome also throws the viewer's own editing switch.
 *                Defaults to `true`, and see below.
 *
 * ⚠ **`editing`, and why it is an option rather than a decision made here.** `velm_set_editing`
 * changes what a one-finger drag does — with it on, a drag moves an item or sweeps a marquee
 * instead of panning — and the export's own documentation calls it *"a switch a person throws
 * rather than a default"*. It is right about that and this file is not the person. What it is,
 * is the only surface in the browser client from which that intent can be expressed: a palette
 * that arms a tool the viewer then ignores is a described gesture the user cannot perform,
 * which is the failure `CLAUDE.md` ranks worst. So the resolution is that **mounting the
 * editing chrome is the gesture**, and the caller — which is the page, and is not this file —
 * can decline it with `editing: false` and put the switch wherever it prefers. Unmounting puts
 * it back, so a page that takes the chrome away does not leave the board in a mode with no
 * controls for it.
 *
 * Returns `{ palette, bar, menu, pop, unmount }`, or `null` when there is no canvas. The
 * handle is an object rather than `mountChrome`'s single element because this mounts four
 * surfaces and a handful of window listeners, and a caller that wants them gone should not
 * have to know that.
 */
export function mountTools(
  mod,
  { canvas, document: docOption, editing = true, onPickPicture } = {},
) {
  if (!mod || !canvas) return null;
  const doc = docOption || canvas.ownerDocument;
  if (!doc) return null;
  const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  if (!win) return null;

  // ⚠ Idempotent, and it has to be. Without this a second call stacks a second palette, a
  // second `keydown` on the window — so one `n` arms the sticky tool twice — and a second
  // rAF poll writing into a bar that has left the document.
  if (mounted) mounted.unmount();

  ensureStyle(doc);

  // Truthy when the module exports the verb, and the *actual* name when it does — so
  // every call site below goes through one lookup and no site spells a name twice.
  const can = (name) => bound(mod, name);
  const invoke = (name, ...args) => {
    const fn = bound(mod, name);
    return fn ? mod[fn](...args) : undefined;
  };

  // ------------------------------------------------------------------ shared state

  const state = {
    live: true,
    /// The armed tool. Local, because there is no `current_tool()` to ask — see the report.
    /// Seeded to `select`, which is what a board opens in on the desktop.
    tool: 'select',
    /// The open menu, popover and their fresh guards.
    menuOpen: false,
    popOpen: null,
    /// Which tool's picker the popover is, when it is one — `ToolbarState::open_flyout`.
    flyout: null,
    /// ⚠ **The fresh guard, and it is the DOM's version of `context_menu.rs`'s `Opened::fresh`.**
    /// The gesture that opens a menu is not finished when the menu appears: the `pointerup`
    /// and the `click` that follow the opening `contextmenu` land *outside* a rectangle that
    /// did not exist when the press began, so the outside-click closer fires on the opener
    /// itself and the menu opens and closes without ever being seen. It cost a round of "the
    /// right button does nothing" on the desktop. Everything that closes a surface ignores
    /// the guard's window, which is cleared on the next turn of the event loop.
    guard: false,
    /// True between a long press firing and the `contextmenu` some platforms send after it,
    /// so Android does not open the menu twice from one gesture.
    pressedRecently: 0,
  };

  const openGuard = () => {
    state.guard = true;
    win.setTimeout(() => { state.guard = false; }, 0);
  };

  // ------------------------------------------------------------------ the palette

  const palette = el(doc, 'div', 'velm-tools');
  palette.setAttribute('role', 'toolbar');
  palette.setAttribute('aria-label', 'Tools');
  palette.setAttribute('aria-orientation', 'vertical');

  const toolButtons = new Map();
  /// **More** — assigned below, once it exists. While one of the tools folded behind it is
  /// armed it wears that tool's icon and reads as pressed (`toolbar::more_row`), so the
  /// palette never shows nothing armed while something is.
  let moreButton = null;
  const showArmed = (id) => {
    state.tool = id;
    for (const [key, node] of toolButtons) node.setAttribute('aria-pressed', String(key === id));
    if (moreButton && !moreButton.disabled) {
      const folded = MORE_TOOLS.find((tool) => tool.id === id) || null;
      moreButton.setAttribute('aria-pressed', String(Boolean(folded)));
      moreButton.innerHTML = svg(ICONS[folded ? folded.id : 'more']);
      moreButton.title = folded ? folded.label : 'More tools';
    }
    // A picker belongs to its tool. Arming another one by any route — a letter, Escape, a
    // placement that disarmed itself — puts it away rather than leaving a pen's colours
    // open over a board that is back on Select.
    if (state.flyout && state.flyout !== id) closePopover();
  };
  const armTool = (id) => {
    // ⚠ **Image is a door, not a mode.** Every other entry here arms a tool and waits for
    // a gesture on the canvas; a picture arrives from the system file dialog, which is a
    // browser gesture with nothing on the board to press. So this one runs the picker
    // `pictures.js` supplies and never reaches `set_tool` — which would refuse it anyway,
    // and say so, because `Tool::Image` is a tool this build has no gesture for.
    //
    // Falls through when the page did not supply a picker — a static board has nowhere to
    // upload to — and the refusal below is then the honest answer it always was.
    if (id === 'image' && typeof onPickPicture === 'function') {
      if (can('velm_caret_commit')) invoke('velm_caret_commit');
      onPickPicture();
      return false;
    }
    if (!can('set_tool')) return false;
    // ⚠ **The answer is the refusal.** Two of the fourteen tools are not in this build, and a
    // button that goes pressed for a tool that did not arm is this file's own prohibited
    // shape: an enabled-looking control for a gesture that will not happen.
    if (invoke('set_tool', id) === false) return false;
    // Arming a tool ends a text session. The caret holds an undo group open for its whole
    // life, so anything that starts a new gesture has to close it — feedback 27's rule, and
    // the third place in this application that has had to learn it.
    if (can('velm_caret_commit')) invoke('velm_caret_commit');
    showArmed(id);
    return true;
  };
  /// After a picker armed its tool on the Rust side (`velm_set_shape`, `velm_shape_key`,
  /// `velm_set_sticky_color` all do): the same text-session rule as above, and the button.
  const armedBy = (id) => {
    if (can('velm_caret_commit')) invoke('velm_caret_commit');
    showArmed(id);
  };
  /// A palette button: arms its tool and, for the four that have one, toggles its picker —
  /// `toolbar::tool_row`. The tool already armed is not armed again (`if tool != active`
  /// there): re-arming resets a gesture for nothing.
  const pressTool = (id) => {
    if (state.tool !== id && !armTool(id)) return;
    const node = toolButtons.get(id);
    if (node && FLYOUT_TOOLS.has(id)) openFlyout(id, node);
    else closePopover();
  };

  for (const group of TOOL_GROUPS) {
    if (palette.childElementCount) palette.append(divider(doc, 'velm-tools-rule'));
    for (const tool of group) {
      const hint = tool.key ? `${tool.label} (${tool.key.toUpperCase()})` : tool.label;
      const node = control(doc, {
        className: 'velm-tools-btn',
        label: tool.label,
        hint,
        icon: ICONS[tool.id],
        fn: 'set_tool',
        mod,
        pressed: tool.id === state.tool,
        run: () => pressTool(tool.id),
      });
      if (FLYOUT_TOOLS.has(tool.id) && !node.disabled) node.setAttribute('aria-haspopup', 'dialog');
      toolButtons.set(tool.id, node);
      palette.append(node);
    }
  }

  // **More**, and it opens a list rather than being one. The five behind it are the
  // desktop's `Tool::OCCASIONAL`; none has a key, there or here.
  palette.append(divider(doc, 'velm-tools-rule'));
  moreButton = control(doc, {
    className: 'velm-tools-btn',
    label: 'More tools',
    hint: 'More tools',
    icon: ICONS.more,
    fn: 'set_tool',
    mod,
    run: () => openMoreTools(),
  });
  if (!moreButton.disabled) moreButton.setAttribute('aria-haspopup', 'menu');
  palette.append(moreButton);

  // Undo and redo, as the palette's last group. The desktop draws them as a detached island
  // under the column (`toolbar::history`: "these are not tools"); in the browser they share
  // the palette's island — VH's layout, one island instead of two — and the rule above them
  // still says they are a different kind of control. `undo` and `redo` are exports, and an
  // export with no caller is this repository's signature defect.
  palette.append(divider(doc, 'velm-tools-rule'));
  const undoHint = `Undo (${shortcutLabel('Mod+Z')})`;
  const redoHint = `Redo (${shortcutLabel('Mod+Shift+Z')})`;
  const undoButton = control(doc, {
    className: 'velm-tools-btn',
    label: 'Undo',
    hint: undoHint,
    icon: ICONS.undo,
    fn: 'undo',
    mod,
    run: () => invoke('undo'),
  });
  const redoButton = control(doc, {
    className: 'velm-tools-btn',
    label: 'Redo',
    hint: redoHint,
    icon: ICONS.redo,
    fn: 'redo',
    mod,
    run: () => invoke('redo'),
  });
  palette.append(undoButton, redoButton);

  /**
   * Greys the pair when there is nothing to undo or redo.
   *
   * `docs/04-ui-reference.md` §6 lists it as one of Miro's conventions to match — *"Redo
   * greys out when unavailable"* — and the export exists for it: `velm_history_state`'s own
   * doc says it is *"for a page that greys its own buttons"*.
   *
   * ⚠ **A button whose export is missing is left alone.** It is already disabled with a
   * tooltip naming the function that is not there, and re-enabling it here — or overwriting
   * that tooltip with *"Nothing to undo"* — would replace a true sentence about the build
   * with a false one about the board.
   */
  function refreshHistory() {
    if (!can('history_state')) return;
    let line;
    try {
      line = String(invoke('history_state'));
    } catch (error) {
      return;
    }
    const [back, forward] = line.trim().split(/\s+/);
    const set = (node, verb, ok, hint, empty) => {
      if (!can(verb)) return;
      node.disabled = !ok;
      node.title = ok ? hint : empty;
    };
    set(undoButton, 'undo', back === '1', undoHint, 'Nothing to undo');
    set(redoButton, 'redo', forward === '1', redoHint, 'Nothing to redo');
  }

  // ------------------------------------------------------------------ the menu

  const menu = el(doc, 'div', 'velm-tools-menu');
  menu.setAttribute('role', 'menu');
  menu.hidden = true;

  /**
   * Reads the selection, defensively.
   *
   * ⚠ Guarded whole. `panic = "abort"` poisons a wasm module, so once one export throws
   * every later one does — and this is polled every frame. An unguarded read would put a
   * throw inside the rAF chain, which stops the chain, which freezes the bar wherever it
   * last was: a selection toolbar hovering over a board that has stopped answering. The
   * same argument `chrome.js` makes about its own status timer.
   */
  const summary = () => {
    if (!can('selection_summary')) return null;
    try {
      const answer = invoke('selection_summary');
      const parsed = typeof answer === 'string' ? JSON.parse(answer) : answer;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (error) {
      return null;
    }
  };

  function closeMenu() {
    if (!state.menuOpen) return;
    state.menuOpen = false;
    menu.hidden = true;
    menu.textContent = '';
  }

  /**
   * The route a row would take, or `null` when this build offers none of them.
   *
   * Answers `{ fn, arg }` — the *actual* exported name and the argument that route wants —
   * so the caller never has to know there were two candidates.
   */
  function route(row) {
    if (!row) return null;
    for (const [name, arg] of row.via) {
      const fn = can(name);
      if (fn) return { fn, arg: arg ? arg() : undefined };
    }
    return null;
  }

  /** The canonical export a row would like, for a tooltip that names what to write. */
  const wants = (row) => row.via[0][0];

  /// Menu *Copy* and *Cut* take the page's own clipboard path, as ⌘C and ⌘X do: a `copy`
  /// event raised from this click (`execCommand`) reaches `pictures.js`, which copies the items
  /// into the tab and puts their words and this page's marker on the system clipboard — so a
  /// ⌘V after a menu Copy pastes the items, not whatever the clipboard held before (the Mac's
  /// menu Copy writes the pasteboard too). Answers whether a listener took the copy.
  ///
  /// ⚠ The watcher is added now, so it runs after every listener already on the window and
  /// reads their verdict.
  const copyThroughPage = () => {
    let taken = false;
    const watch = (event) => {
      taken = event.defaultPrevented;
    };
    win.addEventListener('copy', watch);
    try {
      // ⚠ A script's copy goes to the element holding the page's selection, not to the
      // focused one, and the caret's off-screen field keeps its selection after it blurs: the
      // event would go to that field (which takes it, with no words) and never reach the
      // board's copy. Nothing on the board is a DOM selection, so it is cleared first.
      const selection = typeof doc.getSelection === 'function' ? doc.getSelection() : null;
      if (selection && selection.rangeCount) selection.removeAllRanges();
      doc.execCommand('copy');
    } catch (error) {
      // An engine without it: the row's own route still copies into the tab.
    } finally {
      win.removeEventListener('copy', watch);
    }
    return taken;
  };

  function runRow(key) {
    const row = ROWS[key];
    closeMenu();
    // Copy: the page's path did all of it. Cut: that path filled both clipboards, and the cut
    // itself — which leaves a locked item on the board — is still the row's own.
    if (key === 'copy' && copyThroughPage()) return;
    if (key === 'cut') copyThroughPage();
    const taken = route(row);
    if (!taken) return;
    const answer = taken.arg === undefined ? mod[taken.fn]() : mod[taken.fn](taken.arg);
    if (row.download) deliver(answer, row.download);
  }

  /// `web/export.js`'s dialog, when it is on the page: `window.velmExport.open({ scope })`.
  const exporter = () => {
    const door = win.velmExport;
    return door && typeof door.open === 'function' ? door : null;
  };

  function buildMenu(target, model) {
    menu.textContent = '';
    const door = exporter();
    const switches = snapSettings();
    const snapping = Boolean(switches) && Boolean(can('velm_set_snapping'));
    for (const key of menuRows(target, model, { exporter: Boolean(door), snapping })) {
      if (key === 'sep') {
        menu.append(divider(doc, 'velm-tools-sep'));
        continue;
      }
      const row = ROWS[key];
      const node = el(doc, 'button', 'velm-tools-row');
      node.type = 'button';
      node.setAttribute('role', row.toggle ? 'menuitemcheckbox' : 'menuitem');
      // The leading column is on every row, so every label starts on one edge — the
      // desktop's tick column. It holds the verb's icon where `icons.js` has one, and a
      // switch's tick.
      const icon = el(doc, 'span', 'velm-tools-row-icon');
      icon.setAttribute('aria-hidden', 'true');
      if (row.icon && ICONS[row.icon]) icon.innerHTML = svg(ICONS[row.icon]);
      // ⚠ `textContent`, always. Nothing on this menu comes off the wire today, and that is
      // exactly the state in which the habit is cheap to keep — the first row that names a
      // board or an item's own words is the one that would otherwise carry markup home.
      const label = el(doc, 'span', 'velm-tools-row-label');
      label.textContent = row.label;
      node.append(icon, label);
      // The chord, and only for a key `onBoardKey` really runs. Cut, Copy and Paste print
      // none: no chord here runs them (see `onBoardKey`), and a key printed beside a verb it
      // does not run is a described gesture the reader cannot perform.
      if (ROW_KEYS[key]) {
        const chord = el(doc, 'span', 'velm-tools-row-key');
        chord.textContent = shortcutLabel(ROW_KEYS[key]);
        node.append(chord);
      }
      if (row.danger) node.dataset.danger = 'true';
      if (row.toggle) {
        const on = Boolean(switches[row.toggle]);
        node.setAttribute('aria-checked', String(on));
        node.addEventListener('click', () => {
          closeMenu();
          setSnapping({ [row.toggle]: !on });
        });
      } else if (row.door === 'export') {
        node.addEventListener('click', () => {
          closeMenu();
          // VG's rule: the selection when the menu was opened over one, else the board.
          try {
            door.open({ scope: target === 'selection' ? 'selection' : 'board' });
          } catch (error) {
            say('The export dialog could not open.', 'error');
          }
        });
      } else if (route(row)) {
        node.addEventListener('click', () => runRow(key));
      } else {
        node.disabled = true;
        node.title = `${row.label}: this build has no ${wants(row)}()`;
      }
      // The row's key in `ROWS`, for a module that adds to this menu (below).
      node.dataset.row = key;
      menu.append(node);
    }
    // Other modules' rows — `arrange.js`'s *Arrange ▸* submenu and *Zoom to selection* — put
    // into this menu, in its row classes: `velmMenuExtras(menu, target, model, { close })`.
    // Before the menu is placed, so its size counts them; a throw there costs its rows only.
    if (typeof win.velmMenuExtras === 'function') {
      try {
        win.velmMenuExtras(menu, target, model, { close: closeMenu });
      } catch (error) {
        console.error(error);
      }
    }
  }

  /** Places a floating surface at a point, clamped so none of it is off screen. */
  function placeAt(node, x, y) {
    node.hidden = false;
    const box = node.getBoundingClientRect();
    const w = box.width || node.offsetWidth || 200;
    const h = box.height || node.offsetHeight || 200;
    const maxX = Math.max(GAP, (win.innerWidth || 0) - w - GAP);
    const maxY = Math.max(GAP, (win.innerHeight || 0) - h - GAP);
    node.style.left = `${Math.min(Math.max(GAP, x), maxX)}px`;
    node.style.top = `${Math.min(Math.max(GAP, y), maxY)}px`;
  }

  /// Say something to the person, through the page's own status line.
  ///
  /// ⚠ Deliberately not a `window.alert`, and not silence either. An alert is modal and steals
  /// the keyboard, which on a tablet also dismisses the caret; silence is how a person finds
  /// out an export was partial by opening the file. The status line is already the page's one
  /// channel for this — it is what says `Starting…` and what the render proof writes into —
  /// and it is looked at, because it is where the item count lives.
  ///
  /// `tone: 'error'` marks a failure (`status.js` gives that toast the danger mark). It is set
  /// or cleared before the words, because `status.js` reads both together and a plain message
  /// must not inherit the last failure's.
  const say = (message, tone = '') => {
    const line = doc.getElementById('velm-status');
    if (line) {
      if (tone) line.dataset.velmTone = tone;
      else delete line.dataset.velmTone;
      line.hidden = false;
      line.textContent = message;
    } else if (tone === 'error') {
      console.error(message);
    } else {
      console.log(message);
    }
  };

  /// Hand a file over to be saved, and answer what can honestly be said of it — the same
  /// protocol and answers as `export.js` `saveFile`, for the two rows this menu falls back to
  /// when `export.js` is not on the page: `'saved'` (the host's `velm:file-saved` said so),
  /// `'cancelled'` (the person closed the host's save panel) or `'handed'` (a download link was
  /// clicked: a browser never says whether the person kept it, so nothing is claimed);
  /// rejected with the host's reason when the save failed. A `velm:save-file` event goes out
  /// first, so a host that saves files itself (`files: "host"`, a web view that drops
  /// `<a download>`) gets these files too.
  ///
  /// ⚠ `URL.revokeObjectURL` is not optional housekeeping. A blob URL pins its bytes for the
  /// life of the *document*, and an SVG of a 1,300-item board is megabytes — so a session
  /// spent exporting would hold every export it ever made, in a tab whose linear memory never
  /// returns to the operating system anyway. The timeout is because revoking synchronously
  /// races the download the click just started.
  const handOver = async (text, name, media) => {
    const blob = new Blob([text], { type: media });
    const event = new win.CustomEvent('velm:save-file', {
      cancelable: true,
      detail: { name, type: blob.type, blob },
    });
    if (!win.dispatchEvent(event)) {
      const saving = event.detail && event.detail.saving;
      if (!saving || typeof saving.then !== 'function') return 'handed';
      return (await saving) === true ? 'saved' : 'cancelled';
    }
    const url = URL.createObjectURL(blob);
    const link = doc.createElement('a');
    link.href = url;
    link.download = name;
    link.style.display = 'none';
    doc.body.append(link);
    link.click();
    link.remove();
    win.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return 'handed';
  };

  /// Take what an export row answered and give it to the browser.
  ///
  /// Separate from the row's own invocation because the caveat depends on the file: a
  /// spreadsheet carries no pictures on any platform, so warning about them there would be
  /// a warning about nothing.
  const deliver = (text, spec) => {
    // ⚠ Empty means nothing came out — no viewer yet, an empty board, an emitter that
    // refused. Handing over a zero-byte file with the right name is the shape this
    // application refuses everywhere else: it looks exactly like success until it is opened.
    if (typeof text !== 'string' || text.length === 0) {
      say('Nothing came out. This board has nothing to export.');
      return;
    }
    // Read now: by the time a save panel answers, another export may have run.
    const missing = spec.warnsAboutPictures ? Number(invoke('export_placeholders') || 0) : 0;
    // Said after the file rather than as a dialog before it: the file is the honest thing to
    // hand over, and the caveat is about the pictures alone. "Exported" only once a host has
    // said the file was saved; nothing when the person cancelled.
    const note = missing > 0
      ? `${missing} picture${missing === 1 ? ' was' : 's were'} exported as placeholders, because ` +
        'a browser holds them as textures, not as bytes, so there are no pixels here to write.'
      : '';
    handOver(text, spec.name, spec.media).then(
      (outcome) => {
        if (outcome === 'saved') say(note ? `Exported ${spec.name}. ${note}` : `Exported ${spec.name}.`);
        else if (outcome === 'handed' && note) say(note);
      },
      (error) => {
        const reason = error && error.message ? String(error.message).replace(/\s+/g, ' ').trim() : '';
        say(reason ? `Could not save ${spec.name}: ${reason}` : `Could not save ${spec.name}.`, 'error');
      },
    );
  };

  function openMenu(x, y) {
    closePopover();
    // Where a paste lands. Defensive, like `bound()`: the page must keep working against a
    // wasm build that has not got this export. Without it a paste falls back to the viewport
    // centre — on screen and honest, but not where the user is pointing.
    if (typeof mod.velm_note_paste_aim === 'function') mod.velm_note_paste_aim(x, y);
    // ⚠ `context_target` does the selecting, because only wasm knows the scene. A
    // right-click on an **unselected** item selects it first; one **inside** an existing
    // selection leaves it alone, so right-clicking one of five picked items still offers all
    // five; and a right-click on bare board does **not** clear the selection — a request for
    // a menu is not a click. All three rules live on the far side of this call, which is why
    // it is one call and not a hit test up here.
    let target;
    if (can('context_target')) {
      try {
        target = invoke('context_target', x, y);
      } catch (error) {
        target = null;
      }
    }
    const model = summary();
    if (target !== 'selection' && target !== 'canvas') {
      // Degraded, and honestly: with no `context_target` the list is chosen from whether
      // anything is *already* selected, and the select-first rule above simply does not
      // happen — a right-click on an unselected item offers the canvas rows. Better than
      // refusing to open, and named in the report rather than left to be discovered.
      // `selection_count` is the fallback's fallback: a build with neither a summary nor a
      // target resolver still knows how many items are picked.
      const count = model && Number.isFinite(model.count)
        ? model.count
        : Number(invoke('selection_count')) || 0;
      target = count ? 'selection' : 'canvas';
    }
    buildMenu(target, model);
    state.menuOpen = true;
    placeAt(menu, x, y);
    openGuard();
  }

  // ------------------------------------------------------------------ popovers

  const pop = el(doc, 'div', 'velm-tools-pop');
  pop.hidden = true;

  function closePopover() {
    if (!state.popOpen) return;
    state.popOpen = null;
    state.flyout = null;
    pop.hidden = true;
    pop.textContent = '';
    delete pop.dataset.flyout;
    pop.removeAttribute('role');
    pop.removeAttribute('aria-label');
  }

  /// `beside`, when given, answers where the popover goes: a tool's picker and the More list
  /// open beside the palette (`toolbar::flyout_window`) rather than under the button that
  /// opened them — see [`besidePalette`].
  function openPopover(anchor, build, beside) {
    closeMenu();
    // Pressing the control a second time puts the popover away, which is what
    // `ContextBarState::open_picker` does on the desktop. Without it the outside-closer
    // skips the anchor (it is not "outside") and the handler re-opens, so the popover
    // could be opened and never dismissed from the control that opened it.
    if (state.popOpen === anchor) {
      closePopover();
      return;
    }
    // Another popover may be up — another tool's picker — and its marks go with it.
    closePopover();
    pop.textContent = '';
    build(pop);
    state.popOpen = anchor;
    pop.hidden = false;
    if (beside) {
      const at = beside();
      placeAt(pop, at.x, at.y);
      openGuard();
      return;
    }
    const from = anchor.getBoundingClientRect();
    const box = pop.getBoundingClientRect();
    const h = box.height || pop.offsetHeight || 120;
    // Below the control, unless the control is low enough that below would be off screen.
    const under = from.bottom + GAP;
    const y = under + h + GAP > (win.innerHeight || 0) ? from.top - GAP - h : under;
    placeAt(pop, from.left, y);
    openGuard();
  }

  function openMoreTools() {
    openPopover(moreButton, (host) => {
      const body = el(doc, 'div', 'velm-tools-pop-body');
      // `more_picker`'s rows: a heading, then each tool named beside its icon, the armed one
      // marked — an icon met rarely is one decoded every time, so the name is the point.
      section(body, 'More tools');
      for (const tool of MORE_TOOLS) {
        const node = el(doc, 'button', 'velm-tools-row');
        node.type = 'button';
        const icon = el(doc, 'span', 'velm-tools-row-icon');
        icon.setAttribute('aria-hidden', 'true');
        if (ICONS[tool.id]) icon.innerHTML = svg(ICONS[tool.id]);
        const label = el(doc, 'span', 'velm-tools-row-label');
        label.textContent = tool.label;
        node.append(icon, label);
        if (tool.id === state.tool) node.setAttribute('aria-current', 'true');
        // Image is reachable through the picker rather than through `set_tool`, so it stays
        // enabled on a build that has the picker even when the tool verb is missing.
        const picks = tool.id === 'image' && typeof onPickPicture === 'function';
        if (picks || can('set_tool')) {
          node.addEventListener('click', () => { closePopover(); armTool(tool.id); });
        } else {
          node.disabled = true;
          node.title = `${tool.label}: this build has no set_tool()`;
        }
        body.append(node);
      }
      host.append(body);
    }, besidePalette(moreButton));
  }

  // ------------------------------------------------------------------ the tool pickers

  /// The pickers' fixed contents — the pen's kinds, the eraser's modes and their hints, the
  /// five widths with their dots, the shape groups — from `velm_tool_catalogue`, and the
  /// forty-one shapes with their silhouettes from `velm_shape_catalogue`. Read once, at first
  /// use: none of it changes, and every word of it is the desktop's, restated under test in
  /// `tools/pen.rs` and `tools/catalogue.rs` rather than spelled here.
  let toolCatalogue = null;
  let shapeCatalogue = null;
  const readJson = (name, ...args) => {
    if (!can(name)) return null;
    try {
      const answer = invoke(name, ...args);
      return typeof answer === 'string' ? JSON.parse(answer) : null;
    } catch (error) {
      return null;
    }
  };
  /// What each picker has chosen, as the wasm holds it. Read fresh for every mark, so a
  /// picker cannot show a choice the next stroke will not use.
  const toolSettings = () => readJson('velm_tool_settings');
  const sameHex = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

  /// The exports each picker needs. One missing and the picker does not open: the button
  /// still arms its tool, which is the part of it that works, and the exports ship together
  /// with this file, so the case is an old wasm with a new page.
  const PICKER_NEEDS = {
    sticky: ['velm_set_sticky_color', 'velm_tool_settings'],
    shape: ['velm_set_shape', 'velm_shape_catalogue', 'velm_shape_search', 'velm_tool_catalogue',
      'velm_tool_settings'],
    pen: ['velm_set_pen_kind', 'velm_set_pen_width', 'velm_set_pen_color', 'velm_tool_catalogue',
      'velm_tool_settings'],
    eraser: ['velm_set_eraser_mode', 'velm_set_pen_width', 'velm_tool_catalogue',
      'velm_tool_settings'],
  };
  const PICKER_TITLES = { sticky: 'Sticky note colour', shape: 'Shapes', pen: 'Pen', eraser: 'Eraser' };

  /// Where a palette popover opens: right of the column, as on the desktop, and top-aligned
  /// with the button that opened it — VH's layout for the browser, where the desktop aligns
  /// every flyout with the palette's own top. `placeAt` keeps it on screen.
  const besidePalette = (anchor) => () => {
    const column = palette.getBoundingClientRect();
    const from = anchor.getBoundingClientRect();
    return { x: column.right + GAP, y: from.top };
  };

  function openFlyout(id, anchor) {
    const needs = PICKER_NEEDS[id] || [];
    if (!needs.every((name) => can(name))) {
      closePopover();
      return;
    }
    if (!toolCatalogue && id !== 'sticky') toolCatalogue = readJson('velm_tool_catalogue');
    if (!toolCatalogue && id !== 'sticky') {
      closePopover();
      return;
    }
    const pickers = { sticky: stickyPicker, shape: shapePicker, pen: penPicker, eraser: eraserPicker };
    openPopover(anchor, (host) => {
      state.flyout = id;
      host.dataset.flyout = id;
      host.setAttribute('role', 'dialog');
      host.setAttribute('aria-label', PICKER_TITLES[id]);
      pickers[id](host);
    }, besidePalette(anchor));
  }

  /// A flyout's caption — `widgets::section_header`, upper-cased by the style.
  function section(host, title) {
    const head = el(doc, 'div', 'velm-tools-section');
    head.textContent = title;
    host.append(head);
    return head;
  }

  /// One colour of the board palette. The colour is the content of the choice and its hex is
  /// its name, as in the desktop's tooltip.
  function colourChip(hex, onPick) {
    const node = el(doc, 'button', 'velm-tools-chip');
    node.type = 'button';
    // Board content, inline — the same exception `swatchPopover` makes: this is the user's
    // colour for the board, not a colour of the chrome.
    node.style.background = hex;
    node.title = hex;
    node.setAttribute('aria-label', hex);
    node.dataset.hex = hex.toLowerCase();
    node.addEventListener('click', () => onPick(hex.toLowerCase()));
    return node;
  }

  /// `widgets::segmented`: one button per option, the chosen one pressed.
  function segmented(label, options, onPick) {
    const wrap = el(doc, 'div', 'velm-tools-seg');
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', label);
    for (const option of options) {
      const node = el(doc, 'button', 'velm-tools-seg-btn');
      node.type = 'button';
      node.textContent = option.label;
      node.dataset.value = option.name;
      node.addEventListener('click', () => onPick(option.name));
      wrap.append(node);
    }
    return wrap;
  }

  /// The five widths, each drawn as a dot of that width — `toolbar::width_tile`, whose radius
  /// (`width × 0.4`, clamped to 1.5–10) arrives from the wasm as `dot`.
  function widthTiles(widths, onPick) {
    const wrap = el(doc, 'div', 'velm-tools-widths');
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', 'Width');
    for (const { width, dot } of widths) {
      const node = el(doc, 'button', 'velm-tools-width');
      node.type = 'button';
      node.title = `${width} px`;
      node.setAttribute('aria-label', `${width} px`);
      node.dataset.width = String(width);
      const mark = el(doc, 'i');
      const size = `${Math.max(1, Number(dot) * 2)}px`;
      mark.style.width = size;
      mark.style.height = size;
      node.append(mark);
      node.addEventListener('click', () => onPick(width));
      wrap.append(node);
    }
    return wrap;
  }

  /// Presses the controls a picker has chosen and releases the rest.
  const pressAll = (host, selector, chosen) => {
    for (const node of host.querySelectorAll(selector)) {
      node.setAttribute('aria-pressed', String(Boolean(chosen(node))));
    }
  };
  const sameWidth = (node, width) => Math.abs(Number(node.dataset.width) - Number(width)) < 1e-6;

  /// The sticky pack — the board palette's sticky row, `SWATCHES[0]`, Miro's own pack, in two
  /// columns. A pick sets the colour **and arms the tool**, then closes: `sticky_picker`.
  function stickyPicker(host) {
    const body = el(doc, 'div', 'velm-tools-pop-body');
    const grid = el(doc, 'div', 'velm-tools-grid');
    grid.dataset.columns = '2';
    for (const hex of SWATCHES[0]) {
      grid.append(colourChip(hex, (chosen) => {
        closePopover();
        if (invoke('velm_set_sticky_color', chosen) === true) armedBy('sticky');
      }));
    }
    body.append(grid);
    host.append(body);
    const now = toolSettings();
    pressAll(grid, '.velm-tools-chip', (node) => now && sameHex(now.sticky, node.dataset.hex));
  }

  /// Every catalogue shape under its group, a search over their names, and *No shape by that
  /// name* — `shape_picker`. A pick chooses the shape, arms the tool and closes.
  function shapePicker(host) {
    if (!shapeCatalogue) shapeCatalogue = readJson('velm_shape_catalogue', SHAPE_ICON);
    const shapes = Array.isArray(shapeCatalogue) ? shapeCatalogue : [];
    const now = toolSettings();
    const body = el(doc, 'div', 'velm-tools-pop-body');

    // The desktop's well with a magnifier in it. Not focused on opening, as there: a picker
    // that took the keyboard would also raise a tablet's, over the shapes it is showing.
    const box = el(doc, 'label', 'velm-tools-searchbox');
    if (ICONS.find) box.innerHTML = svg(ICONS.find);
    const search = doc.createElement('input');
    search.type = 'search';
    search.className = 'velm-tools-search';
    search.placeholder = 'Search shapes';
    search.setAttribute('aria-label', 'Search shapes');
    search.autocomplete = 'off';
    search.spellcheck = false;
    box.append(search);
    body.append(box);

    const groups = [];
    for (const group of toolCatalogue.groups || []) {
      const head = section(body, group.title);
      const grid = el(doc, 'div', 'velm-tools-shapes');
      grid.setAttribute('role', 'group');
      grid.setAttribute('aria-label', group.title);
      const tiles = [];
      for (const shape of shapes) {
        if (shape.group !== group.id) continue;
        const tile = el(doc, 'button', 'velm-tools-shape');
        tile.type = 'button';
        tile.setAttribute('aria-label', shape.label);
        // The name and its key, as `shape_tooltip` shows them.
        tile.title = shape.key ? `${shape.label} (${shape.key})` : shape.label;
        tile.dataset.index = String(shape.index);
        tile.setAttribute('aria-pressed', String(Boolean(now) && now.shape === shape.index));
        tile.append(silhouette(shape.path));
        tile.addEventListener('click', () => {
          closePopover();
          if (invoke('velm_set_shape', shape.index) === true) armedBy('shape');
        });
        grid.append(tile);
        tiles.push(tile);
      }
      body.append(grid);
      groups.push({ head, grid, tiles });
    }
    const empty = el(doc, 'div', 'velm-tools-empty');
    empty.textContent = 'No shape by that name';
    empty.hidden = true;
    body.append(empty);

    // `velm_shape_search` is `toolbar::matches` — trimmed, case-folded substring of the name —
    // so "rect" finds here exactly the two it finds on the desktop.
    search.addEventListener('input', () => {
      let answer = '';
      try {
        answer = String(invoke('velm_shape_search', search.value) || '');
      } catch (error) {
        answer = '';
      }
      const found = new Set(answer.split(/\s+/).filter(Boolean));
      let any = false;
      for (const { head, grid, tiles } of groups) {
        let shown = 0;
        for (const tile of tiles) {
          tile.hidden = !found.has(tile.dataset.index);
          if (!tile.hidden) shown += 1;
        }
        head.hidden = shown === 0;
        grid.hidden = shown === 0;
        any = any || shown > 0;
      }
      empty.hidden = any;
    });
    host.append(body);
  }

  /// A shape's icon: its outline as the board draws it, traced by the wasm into the 16px box.
  function silhouette(d) {
    const icon = doc.createElementNS(SVG_NS, 'svg');
    icon.setAttribute('viewBox', `0 0 ${SHAPE_ICON} ${SHAPE_ICON}`);
    icon.setAttribute('width', String(SHAPE_ICON));
    icon.setAttribute('height', String(SHAPE_ICON));
    icon.setAttribute('aria-hidden', 'true');
    icon.setAttribute('focusable', 'false');
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', String(d || ''));
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', String(ICON_STROKE));
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('stroke-linecap', 'round');
    icon.append(path);
    return icon;
  }

  /// The pen's tool, width and colour — `pen_picker`. It stays open while choosing, as
  /// there: a pen is tuned in several picks and then drawn with.
  function penPicker(host) {
    const body = el(doc, 'div', 'velm-tools-pop-body');
    // A kind brings its own width and translucency (`PenPreset::with_kind`), so every pick
    // re-reads the settings rather than pressing just the control that was clicked.
    const sync = () => {
      const now = toolSettings();
      if (!now || !now.pen) return;
      pressAll(body, '.velm-tools-seg-btn', (node) => node.dataset.value === now.pen.kind);
      pressAll(body, '.velm-tools-width', (node) => sameWidth(node, now.pen.width));
      pressAll(body, '.velm-tools-chip', (node) => sameHex(node.dataset.hex, now.pen.color));
    };
    section(body, 'Tool');
    body.append(segmented('Tool', toolCatalogue.pen || [], (name) => {
      invoke('velm_set_pen_kind', name);
      sync();
    }));
    section(body, 'Width');
    body.append(widthTiles(toolCatalogue.widths || [], (width) => {
      invoke('velm_set_pen_width', width);
      sync();
    }));
    section(body, 'Colour');
    const grid = el(doc, 'div', 'velm-tools-grid');
    for (const row of SWATCHES) {
      for (const hex of row) {
        grid.append(colourChip(hex, (chosen) => {
          invoke('velm_set_pen_color', chosen);
          sync();
        }));
      }
    }
    body.append(grid);
    host.append(body);
    sync();
  }

  /// What the eraser takes and how wide it is — `eraser_picker`. The hint under the toggle
  /// says what the next sweep will do and names ⇧, which inverts it for one sweep; the size is
  /// the pen's width, one number for both, as on the desktop.
  function eraserPicker(host) {
    const body = el(doc, 'div', 'velm-tools-pop-body');
    const hint = el(doc, 'div', 'velm-tools-hint');
    const sync = () => {
      const now = toolSettings();
      if (!now || !now.pen) return;
      pressAll(body, '.velm-tools-seg-btn', (node) => node.dataset.value === now.eraser);
      pressAll(body, '.velm-tools-width', (node) => sameWidth(node, now.pen.width));
      const mode = (toolCatalogue.eraser || []).find((entry) => entry.name === now.eraser);
      hint.textContent = mode ? mode.hint : '';
    };
    section(body, 'Erase');
    body.append(segmented('Erase', toolCatalogue.eraser || [], (name) => {
      invoke('velm_set_eraser_mode', name);
      sync();
    }));
    body.append(hint);
    section(body, 'Size');
    body.append(widthTiles(toolCatalogue.widths || [], (width) => {
      invoke('velm_set_pen_width', width);
      sync();
    }));
    host.append(body);
    sync();
  }

  // ------------------------------------------------------------------ snapping

  /// The two switches as the wasm holds them, `{ align, grid }`, or `null` for a build that
  /// has not got them.
  const snapSettings = () => {
    if (!can('velm_snap_settings')) return null;
    try {
      const [align, grid] = String(invoke('velm_snap_settings')).trim().split(/\s+/);
      return { align: align === '1', grid: grid === '1' };
    } catch (error) {
      return null;
    }
  };
  /// Flips one or both and remembers them. The desktop's sentence for *Align objects* comes
  /// back from the wasm through the notice poll, like every other thing a tool has to say.
  const setSnapping = (patch) => {
    const now = snapSettings();
    if (!now || !can('velm_set_snapping')) return;
    const next = { ...now, ...patch };
    try {
      invoke('velm_set_snapping', next.align, next.grid);
    } catch (error) {
      return;
    }
    try {
      win.localStorage.setItem(SNAP_KEY, JSON.stringify(next));
    } catch (error) {
      // Storage refused — a private window, a sandboxed frame. The switch still holds for
      // this visit, which is all the page can promise without it.
    }
    // For the settings store (`settings.js`: velmd's `library.json`, the desktop's keys) and
    // the host's settings page. `detail` is `{ align, grid }` as now set.
    win.dispatchEvent(new win.CustomEvent('velm:snapping', { detail: { ...next } }));
  };

  /**
   * Applies one style field.
   *
   * One key per call, so the Rust side maps one field to one edit and a change can never be
   * observed half-applied — `vellum_doc::Color` packs to a single integer for exactly this
   * reason. Guarded because the poll behind it is a rAF chain, as above.
   */
  function style(patch) {
    if (!can('style_selection')) return;
    try {
      invoke('style_selection', JSON.stringify(patch));
    } catch (error) {
      /* A failed edit is the wasm side's to report; a throw here would stop the bar. */
    }
  }

  /**
   * The board's swatches, plus the alpha that rides beside them, plus *no fill*.
   *
   * `apply` is handed a wire colour — `{hex, alpha}` — or `null` for the clear verb, which is
   * `StyleEdit::Fill(None)` on the far side. Clearing is a real choice a shape can make and a
   * sticky cannot, which is why it is a chip here rather than an absence.
   */
  function swatchPopover(anchor, current, apply, { clearable }) {
    openPopover(anchor, (host) => {
      const body = el(doc, 'div', 'velm-tools-pop-body');
      const grid = el(doc, 'div', 'velm-tools-grid');
      // The alpha of whatever is there now is carried across every swatch press, or picking a
      // colour would silently undo the slider next door — the rule CLAUDE.md feedback 31
      // states for the grid's own colour list, one level down.
      const alpha = current ? current.alpha : 255;
      for (const row of SWATCHES) {
        for (const hex of row) {
          const chip = el(doc, 'button', 'velm-tools-chip');
          chip.type = 'button';
          chip.style.background = hex;
          chip.title = hex;
          chip.setAttribute('aria-label', hex);
          chip.addEventListener('click', () => {
            closePopover();
            apply({ hex: hex.toLowerCase(), alpha });
          });
          grid.append(chip);
        }
      }
      body.append(grid);

      if (clearable) {
        const clear = el(doc, 'button', 'velm-tools-row');
        clear.type = 'button';
        clear.textContent = 'No fill';
        clear.addEventListener('click', () => { closePopover(); apply(null); });
        body.append(clear);
      }

      const field = el(doc, 'div', 'velm-tools-field');
      const name = el(doc, 'span');
      name.textContent = 'Alpha';
      const range = doc.createElement('input');
      range.type = 'range';
      range.min = '0';
      range.max = '100';
      range.step = '1';
      range.value = String(Math.round((alpha / 255) * 100));
      // ⚠ Nothing to be the alpha *of*. With no colour set — a shape whose fill is `unset`,
      // which is a real state and not a missing one — the slider's only possible answer is
      // black at some opacity, which is a colour nobody chose. Pick a swatch first; the
      // slider is live from the moment there is something to fade.
      if (!current) {
        range.disabled = true;
        range.title = 'Pick a colour first';
      }
      const out = doc.createElement('output');
      out.textContent = `${range.value}%`;
      range.addEventListener('input', () => { out.textContent = `${range.value}%`; });
      // On `change`, not on `input`: a slider dragged across its range would otherwise be a
      // hundred writes, which is a hundred undo steps for one gesture.
      range.addEventListener('change', () => {
        apply({
          hex: current ? current.hex : '#000000',
          alpha: Math.round((Number(range.value) / 100) * 255),
        });
      });
      field.append(name, range, out);
      body.append(field);
      host.append(body);
    });
  }

  function sliderPopover(anchor, { title, min, max, step, value, unit, apply }) {
    openPopover(anchor, (host) => {
      const body = el(doc, 'div', 'velm-tools-pop-body');
      const field = el(doc, 'div', 'velm-tools-field');
      const name = el(doc, 'span');
      name.textContent = title;
      const range = doc.createElement('input');
      range.type = 'range';
      range.min = String(min);
      range.max = String(max);
      range.step = String(step);
      range.value = String(value);
      const out = doc.createElement('output');
      out.textContent = `${range.value}${unit}`;
      range.addEventListener('input', () => { out.textContent = `${range.value}${unit}`; });
      range.addEventListener('change', () => apply(Number(range.value)));
      field.append(name, range, out);
      body.append(field);
      host.append(body);
    });
  }

  // ------------------------------------------------------------------ the selection bar

  const bar = el(doc, 'div', 'velm-tools-bar');
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Selection');
  bar.hidden = true;

  /** A swatch button: the colour is the content of the choice. */
  function swatchButton(label, field, apply, { clearable = false } = {}) {
    const node = el(doc, 'button', 'velm-tools-btn');
    node.type = 'button';
    node.setAttribute('aria-label', label);
    const chip = el(doc, 'span', 'velm-tools-swatch');
    const ink = el(doc, 'i');
    chip.append(ink);
    node.append(chip);
    // ⚠ Three states, not two, and `unset` is the one a two-state reader loses. `style.rs`
    // spells them `uniform` / `unset` / `mixed`: **`unset` is "they agree, and the document
    // says nothing"** — a shape with no fill — which is a real choice and not the same as
    // *nothing here has a fill at all*, which is the key being omitted entirely. A swatch
    // painted from `valueOr(field, black)` would report a colour nobody chose.
    const colour = field && field.state === 'uniform' ? asColor(field.value) : null;
    if (field && field.state === 'mixed') chip.dataset.state = 'mixed';
    else ink.style.background = asCss(colour) || 'transparent';
    if (can('style_selection')) {
      node.title = label;
      node.addEventListener('click', () => swatchPopover(node, colour, apply, { clearable }));
    } else {
      node.disabled = true;
      node.title = `${label}: this build has no style_selection()`;
    }
    return node;
  }

  /// The bar's own memory, so it is rebuilt only when what it should hold has changed.
  /// A pan moves the selection sixty times a second and changes none of this; without the
  /// key the bar would be torn down and rebuilt on every one of those frames, which also
  /// closes any popover open on it mid-drag.
  let barKey = '';

  function buildBar(model) {
    bar.textContent = '';
    for (const id of barControls(model)) {
      if (id === 'sep') {
        bar.append(divider(doc, 'velm-tools-bar-rule'));
        continue;
      }
      if (id === 'fill') {
        bar.append(swatchButton('Fill colour', model.fill, (c) => style({ fill: c }), { clearable: true }));
      } else if (id === 'stroke') {
        bar.append(swatchButton('Line colour', model.stroke, (c) => style({ stroke: c }), { clearable: true }));
      } else if (id === 'strokeWidth') {
        const width = asNumber(model.stroke_width && model.stroke_width.value, 2, 1, 24);
        bar.append(control(doc, {
          className: 'velm-tools-btn',
          label: 'Line width',
          hint: 'Line width',
          icon: ICONS.strokeWidth,
          fn: 'style_selection',
          mod,
          run: (event) => sliderPopover(event.currentTarget, {
            title: 'Width', min: 1, max: 24, step: 1, value: width, unit: 'px',
            apply: (v) => style({ stroke_width: v }),
          }),
        }));
      } else if (id === 'opacity') {
        const percent = Math.round(asNumber(model.opacity && model.opacity.value, 1, 0, 1) * 100);
        bar.append(control(doc, {
          className: 'velm-tools-btn',
          label: 'Opacity',
          hint: 'Opacity',
          icon: ICONS.opacity,
          fn: 'style_selection',
          mod,
          run: (event) => sliderPopover(event.currentTarget, {
            title: 'Opacity', min: 0, max: 100, step: 1, value: percent, unit: '%',
            apply: (v) => style({ opacity: v / 100 }),
          }),
        }));
      } else if (id === 'lock') {
        // One button showing the verb that applies, exactly as `context_menu.rs` argues: a
        // pair where one is always greyed out is noise on a bar this short. A **mixed**
        // selection locks, because that is the half of the choice that loses nothing.
        const locked = model.locked && model.locked.state === 'uniform' && model.locked.value === true;
        const key = locked ? 'unlock' : 'lock';
        const node = el(doc, 'button', 'velm-tools-btn');
        node.type = 'button';
        node.setAttribute('aria-label', ROWS[key].label);
        node.innerHTML = svg(locked ? ICONS.unlock : ICONS.lock);
        // ⚠ Through `runRow`, not through a call of its own. The padlock is a `StyleEdit` on
        // one build and a flat export on another, and a second copy of that choice here is
        // exactly the two-sources-of-truth failure this file's own comments keep citing —
        // with the specific consequence that the bar could lock through a route the menu
        // does not have, or refuse where the menu offers.
        if (route(ROWS[key])) {
          node.title = ROWS[key].label;
          node.addEventListener('click', () => runRow(key));
        } else {
          node.disabled = true;
          node.title = `${ROWS[key].label}: this build has no ${wants(ROWS[key])}()`;
        }
        bar.append(node);
      } else if (id === 'more') {
        // The `⋮`, opening the same list the right button gives. Never gated on an export:
        // the menu is always drawable — its own rows carry the honesty about what is
        // missing, and a `⋮` that refused to open would hide that from the one reader
        // trying to find out.
        const node = el(doc, 'button', 'velm-tools-btn');
        node.type = 'button';
        node.setAttribute('aria-label', 'More');
        node.title = 'More';
        node.innerHTML = svg(ICONS.moreVertical);
        node.addEventListener('click', () => {
          const from = node.getBoundingClientRect();
          openMenu(from.left, from.bottom + GAP);
        });
        bar.append(node);
      }
    }
  }

  /**
   * Puts the bar above the selection, and clear of every other surface on the page.
   *
   * There are three of those and none of them is this file's: `chrome.js`'s bar across the
   * top, this file's own tool palette down the left, and `inspect.js`'s toggle and panel down
   * the right. A floating toolbar underneath any of them is a row of controls that cannot be
   * clicked — which shipped on the desktop once, measured, with a selection at the board's
   * left edge putting the fill swatch behind the tool column.
   *
   * `bounds` is in **client CSS pixels** — see [`screenRect`], which is where a world-space
   * box from the summary is converted.
   */
  /** The rotate grip's centre in client CSS pixels, when the selection offers one. */
  function rotateGrip() {
    if (!can('velm_handle_points')) return null;
    let points = '';
    try {
      points = invoke('velm_handle_points');
    } catch (error) {
      return null;
    }
    const entry = String(points || '').split(' ').find((p) => p.startsWith('Rotate:'));
    if (!entry) return null;
    const [, x, y] = entry.split(':').map(Number);
    const ratio = win.devicePixelRatio || 1;
    return Number.isFinite(x) && Number.isFinite(y) ? { x: x / ratio, y: y / ratio } : null;
  }

  function placeBar(bounds) {
    // Measured live, every frame the bar is up, rather than cached at the rebuild. The
    // `getBoundingClientRect` reads cost microseconds and they all happen *before* any style
    // is written, so there is no read-write thrash; a cached rectangle would be one more
    // thing that can go stale, which is the class of bug this file's own comments keep
    // citing. The reads only happen while something is selected — an idle board pays none.
    const box = bar.getBoundingClientRect();
    const w = box.width || bar.offsetWidth || 0;
    const h = box.height || bar.offsetHeight || 0;
    const vw = win.innerWidth || 0;
    const vh = win.innerHeight || 0;

    /** A surface's rectangle, when it is on the page and drawn. */
    const surface = (selector) => {
      const node = doc.querySelector(selector);
      if (!node || node.hidden) return null;
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 ? rect : null;
    };

    // ⚠ **The top band, unconditionally.** `chrome.js`'s bar is one strip across the top and
    // `inspect.js`'s toggle keeps the top-right corner; keeping a floating toolbar out of
    // that band costs a few pixels in a rare case. Unlike the two horizontal clamps below it
    // is not conditional, which also removes a circular dependency — those depend on the
    // vertical placement, and making this depend on them would close the loop.
    let top = GAP;
    for (const rect of [surface('.velm-chrome'), surface('.velm-inspect-toggle')]) {
      if (rect) top = Math.max(top, rect.bottom + GAP);
    }

    // Above, unless above would be behind that band or off the top — then below, which is the
    // same two placements `context_bar::show` picks between.
    //
    // ⚠ **`top` floors the *below* branch as well**, and the fixture is what found that it did
    // not. A selection tucked under the top edge has no room above it, so the bar goes below —
    // and `bounds.bottom + GAP` for a short selection is still inside the band the lines above
    // just reserved. It landed 4px clear of `chrome.js`'s bar instead of 8, which is the
    // placement bug this whole function exists to prevent, arriving through the other branch.
    // Overlapping the selection a little is the right side of that trade: a bar that covers
    // part of what it belongs to can still be pressed, and one behind the chrome cannot.
    //
    // ⚠ **Clear of the rotate grip as well.** It stands above the middle of the box's top edge
    // — exactly where a bar centred above the selection lands — and a grip behind a bar can
    // be neither seen nor pressed: measured in Chrome 158, the pointer over the rotate grip of
    // a selected sticky was over the bar, so nothing on the board could be turned by hand.
    // The grip's place is asked of the module (`velm_handle_points`), never re-derived here.
    let ceiling = bounds.top - GAP;
    const rotate = rotateGrip();
    if (rotate && rotate.x > bounds.left - w && rotate.x < bounds.right + w) {
      ceiling = Math.min(ceiling, rotate.y - GRIP_CLEARANCE);
    }
    const wantY = ceiling - h;
    const below = Math.min(bounds.bottom + GAP, Math.max(top, vh - h - GAP));
    const y = wantY >= top ? wantY : Math.max(top, below);

    // ⚠ **Clear of the tool palette on the left and the properties panel on the right**, each
    // only when it would actually share a row with the bar at `y`. A selection well below the
    // palette has the whole width of the window, and pushing the bar aside regardless would
    // move it away from the thing it belongs to for no reason.
    //
    // Both are measured from a live `getBoundingClientRect()` rather than from a constant.
    // The palette's width follows the icon size and **wraps into a second column on a short
    // window**; the properties panel is `min(264px, 100vw - 24px)` and is not always up. A
    // constant for either goes stale silently, and the failure it produces is a row of
    // controls underneath another panel — measured on the desktop once, where a selection at
    // the board's left edge put the fill swatch behind the tool column.
    const shares = (rect) => rect && y < rect.bottom && y + h > rect.top;

    let left = GAP;
    const paletteBox = palette.getBoundingClientRect();
    if (paletteBox.width > 0 && shares(paletteBox)) left = paletteBox.right + GAP;

    let right = vw - w - GAP;
    const panelBox = surface('.velm-inspect');
    if (shares(panelBox)) right = Math.min(right, panelBox.left - GAP - w);

    const centred = bounds.left + (bounds.right - bounds.left) / 2 - w / 2;
    // `Math.max(left, right)` and not `right`: on a narrow window the two limits cross, and
    // the left one wins — a bar pushed off the right edge is still reachable by scrolling
    // nothing, whereas one under the tool palette cannot be pressed at all.
    const x = Math.min(Math.max(centred, left), Math.max(left, right));

    const nextLeft = `${Math.round(x)}px`;
    const nextTop = `${Math.round(y)}px`;
    // Written only on a change, the rule `chrome.js` states for its zoom readout: this runs
    // on every frame of every drag, and a style write per frame is a layout per frame.
    if (bar.style.left !== nextLeft) bar.style.left = nextLeft;
    if (bar.style.top !== nextTop) bar.style.top = nextTop;
  }

  /**
   * One pass of the bar.
   *
   * ⚠ Exported on the handle so a fixture can drive it without a frame loop: `refresh()` is
   * the whole of what the poll does, and a test that called the poll would be testing
   * `requestAnimationFrame`.
   */
  /**
   * The selection's box in **client CSS pixels**, which is the only space a fixed-position
   * element can be placed in.
   *
   * ⚠ **`selection_summary().bounds` is `{x, y, w, h}` in *world* units**, measured off
   * `style.rs`'s `Box4` — *"the selection's true world bounding box"* — and treating those
   * numbers as pixels puts the bar at the origin on a fitted board and hundreds of screens
   * away on a zoomed one. So it is converted here, from `camera_report()`, which answers
   * `"<zoom> <centre x> <centre y>"`.
   *
   * ⚠ **And the conversion has to divide by the device pixel ratio.** `Camera::world_to_screen`
   * works in the viewport's own units and the viewport is the canvas's *backing* size — 
   * physical pixels — while `getBoundingClientRect` and `style.left` are CSS pixels. On a
   * Retina display those differ by exactly 2, which is `CLAUDE.md` trap 4 restated for a
   * second target: *mixing logical and physical makes it drift by exactly the scale factor.*
   * Taking the centre from the canvas's own rect rather than from `viewport / 2` is what
   * removes the second place that could get it wrong.
   *
   * A build whose summary already reports `{left, top, right, bottom}` is taken at its word
   * and not converted — that is the shape this file was originally specified against, and the
   * two are told apart by their field names rather than by a flag.
   */
  function screenRect(bounds) {
    if (!bounds) return null;
    if (Number.isFinite(bounds.left) && Number.isFinite(bounds.top)) {
      return {
        left: bounds.left,
        top: bounds.top,
        right: Number.isFinite(bounds.right) ? bounds.right : bounds.left,
        bottom: Number.isFinite(bounds.bottom) ? bounds.bottom : bounds.top,
      };
    }
    if (!Number.isFinite(bounds.x) || !Number.isFinite(bounds.y)) return null;
    if (!can('camera_report')) return null;
    let report;
    try {
      report = String(invoke('camera_report'));
    } catch (error) {
      return null;
    }
    const [zoom, cx, cy] = report.split(/\s+/).map(Number);
    if (!Number.isFinite(zoom) || !Number.isFinite(cx) || !Number.isFinite(cy)) return null;
    const dpr = Math.max(1, Number(win.devicePixelRatio) || 1);
    const view = canvas.getBoundingClientRect();
    const scale = zoom / dpr;
    const left = view.left + view.width / 2 + (bounds.x - cx) * scale;
    const top = view.top + view.height / 2 + (bounds.y - cy) * scale;
    return {
      left,
      top,
      right: left + (Number(bounds.w) || 0) * scale,
      bottom: top + (Number(bounds.h) || 0) * scale,
    };
  }

  function refresh() {
    refreshHistory();
    const model = summary();
    const controls = barControls(model);
    const box = model ? screenRect(model.bounds) : null;
    if (!controls.length || !box) {
      if (!bar.hidden) {
        bar.hidden = true;
        bar.textContent = '';
        barKey = '';
        // A popover belonging to a bar that has gone is a control floating over nothing.
        if (state.popOpen && bar.contains(state.popOpen)) closePopover();
      }
      return;
    }
    // The key is what the bar *is*, not where it is: the controls it holds and the values
    // they display. Position is applied every pass regardless, which is what makes the bar
    // follow a drag without being rebuilt by one.
    const key = JSON.stringify([
      controls,
      model.fill, model.stroke, model.stroke_width, model.opacity, model.locked,
    ]);
    if (key !== barKey) {
      barKey = key;
      buildBar(model);
      // A rebuild replaces the button a popover was anchored to, so anything still open is
      // pointing at an element that has left the document.
      if (state.popOpen && !doc.contains(state.popOpen)) closePopover();
    }
    bar.hidden = false;
    placeBar(box);
  }

  // ------------------------------------------------------------------ listeners

  // ⚠ **The right button must not also pan the board.** `vellum_web::input`'s `pointerdown`
  // handler makes a contact for *any* button — only its `pointerup` filters on button 0 — so
  // without this a right-drag pans the board out from under the menu that the same gesture
  // just opened. Stopped in the **capture** phase at the window, which is the only place
  // that runs before a listener registered on the canvas itself: at the target, capture and
  // bubble listeners run in registration order, so a capture listener on the canvas would
  // not reliably win. `preventDefault` is deliberately not called — the `contextmenu` event
  // that follows is the one this file is waiting for.
  const onCapturePointerDown = (event) => {
    if (event.button === 2 && (event.target === canvas || canvas.contains(event.target))) {
      event.stopPropagation();
    }
  };

  const onContextMenu = (event) => {
    event.preventDefault();
    // Android fires `contextmenu` *after* the long press this file has already answered.
    // One gesture, one menu.
    if (Date.now() - state.pressedRecently < 700) return;
    openMenu(event.clientX, event.clientY);
  };

  // A long press is the right button on a touchscreen, where there is no right button.
  // ⚠ iOS fires no `contextmenu` on a canvas at all, so without this there is no way to
  // reach the menu on the device this port exists for.
  let press = null;
  const cancelPress = () => {
    if (!press) return;
    win.clearTimeout(press.timer);
    press = null;
  };

  /**
   * Takes the finger away from the viewer, without it counting as a tap.
   *
   * ⚠ **Without this, a long press on a link card opens the card's page over the menu it just
   * opened.** `input.rs` decides a tap at `pointerup`, from how far the contact travelled —
   * and a finger resting still for half a second has travelled nothing, so it passes the slop
   * test perfectly. The user's finger lifts, wasm sees a clean tap on a card, and the browser
   * navigates away. One gesture, two answers.
   *
   * A synthetic `pointercancel` is the right instrument rather than a hack: `input.rs` split
   * `pointerup` and `pointercancel` into two handlers *specifically* so that an interruption
   * drops the contact without being mistaken for a deliberate tap — its own comment says
   * *"a release can open a link card's page; a cancel must never do that."* This is exactly
   * the interruption it means, and the long press is what interrupted it.
   */
  const releaseToViewer = (pointerId) => {
    const Event = win.PointerEvent;
    if (typeof Event !== 'function') return;
    canvas.dispatchEvent(new Event('pointercancel', {
      pointerId,
      pointerType: 'touch',
      bubbles: true,
      cancelable: true,
    }));
  };

  const onPointerDown = (event) => {
    if (event.pointerType === 'mouse') return;
    // A second finger is a pinch, not a press.
    if (press) { cancelPress(); return; }
    const at = { x: event.clientX, y: event.clientY };
    const pointerId = event.pointerId;
    press = {
      at,
      timer: win.setTimeout(() => {
        press = null;
        state.pressedRecently = Date.now();
        // Before the menu, so the board is settled by the time it draws.
        releaseToViewer(pointerId);
        openMenu(at.x, at.y);
      }, PRESS_MS),
    };
  };
  const onPointerMove = (event) => {
    if (!press) return;
    if (Math.hypot(event.clientX - press.at.x, event.clientY - press.at.y) > PRESS_SLOP) {
      cancelPress();
    }
  };

  // Outside a surface closes it.
  //
  // **Both `pointerdown` and `click`, and neither is redundant.** `pointerdown` is what makes
  // a menu go away the moment the next gesture *begins* rather than when it ends — a menu
  // that survives the start of a pan is a menu the board is moving underneath. `click` is
  // the backstop for a press that never arrives here: this file itself stops a right-button
  // `pointerdown` at the window, and `input.rs` takes a pointer capture on the canvas, so a
  // closer with only the one listener has gestures it cannot see.
  //
  // ⚠ **And `click` is exactly what makes the fresh guard load-bearing.** The `⋮` on the
  // selection bar opens this menu from its own `click` handler, and that same click then
  // bubbles to the document in the same tick — where the closer finds a target outside a
  // rectangle that did not exist when the press began, and closes the menu it just opened.
  // The menu opens and closes in one event and is never seen. That is `Opened::fresh` in
  // `context_menu.rs`, arrived at by the same route: *"it cost a round of the right button
  // does nothing."*
  const onOutside = (event) => {
    if (state.guard) return;
    const target = event.target;
    if (state.menuOpen && !menu.contains(target)) closeMenu();
    if (state.popOpen && !pop.contains(target) && target !== state.popOpen
      && !(state.popOpen.contains && state.popOpen.contains(target))) {
      closePopover();
    }
  };

  // ⚠ **Capture, and `stopPropagation` only while something is open.** `chrome.js` binds
  // Escape to *leave the board*, and it registered first — so an Escape meant to close this
  // menu would navigate the reader off the page they are editing. Taking the key
  // unconditionally is the other half of the same mistake: Escape on a board with nothing
  // open is still the way out.
  const onKeyDown = (event) => {
    if (event.key === 'Escape' && (state.menuOpen || state.popOpen)) {
      event.stopPropagation();
      event.preventDefault();
      closeMenu();
      closePopover();
      return;
    }
    if (!can('set_tool')) return;
    if (dialogOwnsKeys(event)) return;
    // ⌘/⌃/⌥ chords belong to the browser and to whatever binds them later; a bare letter is
    // a different binding, exactly as the desktop's bare `V`, `N` and `T` are.
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    // ⚠ The line that stops a tool being armed by the letters of a word. `CLAUDE.md`
    // feedback 40 is this exact bug on the desktop: typing on a board ran the shortcut table,
    // so `n` armed the sticky tool mid-word and Backspace deleted the frame being renamed.
    // There is no on-canvas caret in the browser build yet; this is here so that the day
    // there is, the guard is already the one the desktop arrived at.
    const target = event.target;
    if (target && target.isContentEditable) return;
    if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName || '')) return;
    // And a session open with the focus elsewhere: its letters are words, never tools.
    if (caretIsOpen()) return;
    const key = String(event.key || '').toLowerCase();
    for (const group of TOOL_GROUPS) {
      for (const tool of group) {
        if (tool.key === key) {
          event.preventDefault();
          armTool(tool.id);
          return;
        }
      }
    }
    // `R` and `O`, the shape keys (`vellum_ui::tool::SHAPE_SHORTCUTS`): the shape chosen and
    // the tool armed in one press. The wasm owns the table, so the page asks it rather than
    // keeping a copy.
    if (key.length === 1 && can('velm_shape_key') && invoke('velm_shape_key', key) === true) {
      event.preventDefault();
      armedBy('shape');
    }
  };

  /// Whether a caret is up on the board, whatever has focus.
  const caretIsOpen = () => Boolean(can('velm_caret_open')) && invoke('velm_caret_open') === true;
  const selectionCount = () => {
    const model = summary();
    if (model && Number.isFinite(model.count)) return model.count;
    return Number(invoke('selection_count')) || 0;
  };

  /// The letter a chord names: the key's own character on a Latin layout, else the physical
  /// key — so ⌘Z is where the Z is printed, and still reachable from a Cyrillic layout or
  /// with ⌥ held, where `key` is some other character.
  const letterOf = (event) => {
    const key = String(event.key || '');
    if (/^[a-z]$/i.test(key)) return key.toLowerCase();
    const code = /^Key([A-Z])$/.exec(event.code || '');
    return code ? code[1].toLowerCase() : '';
  };

  /// The verb a ⌘/Ctrl chord runs — `vellum_ui::Command::shortcut` and `alternate_shortcut`,
  /// chord for chord — or `null`.
  const chordVerb = (event) => {
    const letter = letterOf(event);
    const shift = Boolean(event.shiftKey);
    if (event.altKey) return !shift && letter === 'l' ? 'unlock' : null;
    if (letter === 'z') return shift ? 'redo' : 'undo';
    if (letter === 'y' && !shift) return 'redo';
    if (letter === 'a' && !shift) return 'selectAll';
    if (letter === 'd' && !shift) return 'duplicate';
    if (letter === 'l' && shift) return 'lock';
    const key = String(event.key || '');
    if (shift && (event.code === 'BracketRight' || key === '}' || key === ']')) return 'front';
    if (shift && (event.code === 'BracketLeft' || key === '{' || key === '[')) return 'back';
    return null;
  };

  /// Runs a verb through the route its menu row takes (undo and redo through their own
  /// exports). Answers whether this build had one — a chord with nothing behind it is left to
  /// the browser rather than swallowed.
  const runVerb = (key) => {
    let fn = null;
    let arg;
    if (key === 'undo' || key === 'redo') {
      fn = can(key);
    } else {
      const taken = route(ROWS[key]);
      if (taken) ({ fn, arg } = taken);
    }
    if (!fn) return false;
    try {
      if (arg === undefined) mod[fn]();
      else mod[fn](arg);
    } catch (error) {
      // The wasm logs its own failures; a throw here would only lose the key.
    }
    return true;
  };

  /**
   * The board's own keys: the chords, Delete, the arrows and Escape's ladder.
   *
   * ⚠ **The bubble phase, after everything that may want the key first.** The caret's field
   * runs at the target and `preventDefault`s whatever it takes; `find.js` takes Escape in the
   * capture phase to close its panel and stops it there; `chrome.js`'s bubble handler,
   * registered earlier, leaves the board on Escape only when its capture pass found the board
   * idle. So a key arrives here exactly when nothing above it wanted it — and with a caret up,
   * only a chord does: `text_session_owns_keyboard`, the line the desktop draws at ⌘/⌃, so
   * `↑` mid-word cannot nudge the item being typed into.
   *
   * ⚠ **Cut, Copy and Paste are not bound here.** The browser delivers them as `cut`, `copy`
   * and `paste` events, and `pictures.js` owns all three — items when the board has a
   * selection, pictures and words otherwise. A keydown binding for ⌘V would either run beside
   * that handler or `preventDefault` the very event the system clipboard arrives in.
   */
  const onBoardKey = (event) => {
    if (event.defaultPrevented || state.menuOpen) return;
    if (dialogOwnsKeys(event)) return;
    const target = event.target;
    const typing = Boolean(target) && (target.isContentEditable
      || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName || ''));
    // Another field's keys are its own — the find box, the shape search, the inspector. The
    // caret's field is the exception: what reaches here from it is what the caret declined.
    if (typing && target !== field) return;
    const command = Boolean(event.metaKey) !== Boolean(event.ctrlKey);
    // The session, not the focus, is the test: a field still focused after its session ended
    // must not swallow the board's Escape, Delete and arrows.
    if (!command && caretIsOpen()) return;
    if (command) {
      const verb = chordVerb(event);
      if (verb && runVerb(verb)) event.preventDefault();
      // ⌘Z mid-word settles the session before it rewinds; the keyboard goes back with it,
      // or the next tool letter lands in an empty field.
      if (target === field && doc.activeElement === field && !caretIsOpen()) field.blur();
      return;
    }
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key === 'Escape') {
      if (can('velm_escape') && invoke('velm_escape') === true) event.preventDefault();
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (selectionCount() > 0 && runVerb('delete')) event.preventDefault();
      return;
    }
    // Miro's step and its coarse step, in board units — the unit every coordinate in the
    // properties panel is in.
    const arrow = ARROWS[event.key];
    if (arrow && can('velm_nudge')) {
      const step = event.shiftKey ? COARSE_NUDGE : NUDGE;
      if (invoke('velm_nudge', arrow[0] * step, arrow[1] * step) === true) event.preventDefault();
    }
  };

  // ⚠ **Hover and modifiers, which `input.rs` does not carry.** Its listeners see a press, its
  // drag and its release; the ports want the pointer while no button is down, and snapping
  // wants ⌘, which can go down mid-drag without the pointer moving. So the page reports both,
  // from the window in the capture phase — which runs before `input.rs`'s own listeners on the
  // canvas, so each drag step reads the modifiers of its own event.
  const pointerAt = { x: 0, y: 0, over: false };
  const modifiers = { shift: false, command: false, alt: false };
  const reportPointer = () => {
    if (!can('velm_pointer_state')) return;
    try {
      invoke('velm_pointer_state', pointerAt.x, pointerAt.y, pointerAt.over,
        modifiers.shift, modifiers.command, modifiers.alt);
    } catch (error) {
      // A poisoned module answers nothing, and the board has stopped with it.
    }
  };
  const readModifiers = (event) => {
    modifiers.shift = Boolean(event.shiftKey);
    modifiers.command = Boolean(IS_MAC ? event.metaKey : event.ctrlKey);
    modifiers.alt = Boolean(event.altKey);
  };
  // ⚠ **The pointer's shape, worn by the canvas** — `velm_cursor`, the desktop's
  // `cursor_icon`: a grip names its direction, a drag says what it is doing, the armed tool
  // says what a press will make, and hovering an item keeps the arrow. Asked in the frame
  // after anything that can change it (the pointer, a key, the armed tool), so the gesture the
  // canvas's own listeners started is already in the answer — and every quarter second
  // regardless, since an undo or a collaborator can put a grip under a pointer that never
  // moved. Written only when it changes: a style write is a style recalculation.
  const cursor = { dirty: true, shown: '', frames: 0 };
  const markCursor = () => {
    cursor.dirty = true;
  };
  const wearCursor = () => {
    if (!can('velm_cursor')) return;
    cursor.frames += 1;
    if (!cursor.dirty && cursor.frames < 15) return;
    cursor.dirty = false;
    cursor.frames = 0;
    let shape = '';
    try {
      shape = invoke('velm_cursor');
    } catch (error) {
      shape = '';
    }
    // `""` is the module saying a frame held the board: keep what is shown.
    if (typeof shape !== 'string' || !shape || shape === cursor.shown) return;
    cursor.shown = shape;
    canvas.style.cursor = shape;
  };
  const onPointerState = (event) => {
    pointerAt.x = event.clientX;
    pointerAt.y = event.clientY;
    // Over the board, with a pointer that hovers: a finger has no position between touches.
    // Over the chrome the wasm keeps the item whose dots were being reached for, as the
    // desktop does — crossing the selection bar on the way to a port must not blink it out.
    pointerAt.over = event.pointerType !== 'touch' && event.target === canvas;
    readModifiers(event);
    reportPointer();
    markCursor();
  };
  const onPointerOut = (event) => {
    if (event.relatedTarget) return;
    pointerAt.over = false;
    reportPointer();
    markCursor();
  };
  const onModifierKey = (event) => {
    if (!/^(Shift|Meta|Control|Alt)$/.test(event.key || '')) return;
    readModifiers(event);
    reportPointer();
  };
  // A modifier let go in another window never sends its `keyup` here: without this, ⌘-Tab
  // away and back leaves snapping suspended until ⌘ is pressed again.
  const onWindowBlur = () => {
    modifiers.shift = false;
    modifiers.command = false;
    modifiers.alt = false;
    reportPointer();
  };

  win.addEventListener('pointerdown', onCapturePointerDown, true);
  win.addEventListener('keydown', onKeyDown, true);
  win.addEventListener('keydown', onBoardKey);
  win.addEventListener('pointermove', onPointerState, true);
  win.addEventListener('pointerdown', onPointerState, true);
  win.addEventListener('pointerup', onPointerState, true);
  win.addEventListener('pointerout', onPointerOut, true);
  win.addEventListener('keydown', onModifierKey, true);
  win.addEventListener('keyup', onModifierKey, true);
  win.addEventListener('keydown', markCursor, true);
  win.addEventListener('keyup', markCursor, true);
  win.addEventListener('blur', onWindowBlur);
  doc.addEventListener('pointerdown', onOutside);
  doc.addEventListener('click', onOutside);
  canvas.addEventListener('contextmenu', onContextMenu);
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', cancelPress);
  canvas.addEventListener('pointercancel', cancelPress);
  // Our own surfaces get no browser menu either — a right-click on a Velm control raising
  // *Reload* and *View Source* is the tell that the control is not really part of the app.
  for (const surface of [palette, bar, menu, pop]) {
    surface.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  // ------------------------------------------------------------------ the caret's keyboard

  // ⚠ **A hidden focused `<textarea>`, not a bare `keydown` on the window.**
  //
  // A `<canvas>` cannot take text input, so on a tablet — which is why this client exists —
  // a keydown listener gives a board you cannot type into at all: **iOS raises the software
  // keyboard only for a focused editable element.** So one exists, offscreen, and the caret
  // reads its events.
  //
  // Offscreen rather than hidden, and the distinction is the whole trick: `display: none` and
  // `visibility: hidden` cannot take focus, so either of them puts the keyboard back where it
  // was. A 1×1 element at `left: -9999px` is focusable and invisible.
  //
  // What this costs, stated rather than discovered later: an IME composes into the field and
  // will double-insert, because nothing here listens for `compositionstart`. The desktop's
  // IME is itself listed as *wired and unverified*; this is a known gap, not a claim.
  const field = doc.createElement('textarea');
  field.setAttribute('aria-hidden', 'true');
  field.tabIndex = -1;
  field.autocapitalize = 'off';
  field.autocomplete = 'off';
  field.spellcheck = false;
  field.style.cssText =
    'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;padding:0;border:0';

  const caretOpen = () => Boolean(can('velm_caret_open_at'));
  const commitCaret = () => {
    if (can('velm_caret_commit')) invoke('velm_caret_commit');
  };

  const onDoubleClick = (event) => {
    if (!caretOpen()) return;
    if (invoke('velm_caret_open_at', event.clientX, event.clientY) === true) {
      // Cleared before focusing, or the field accumulates every character typed this session
      // and a paste into it would carry the lot.
      field.value = '';
      field.focus({ preventScroll: true });
    }
  };
  const onFieldKeyDown = (event) => {
    // An input method composing (and Android's soft keyboard, which reports every key as
    // 229): its words arrive through `compositionend` and `input` below, and emptying the
    // field here would wipe the composition it is building.
    if (event.isComposing || event.keyCode === 229) return;
    field.value = '';
    const answer = invoke('velm_caret_key', event.key, event.metaKey, event.ctrlKey,
      event.shiftKey, event.altKey);
    // 0 — not ours, let the board's bindings have it. 1 — handled, stop here. 2 — the
    // *browser* has to finish it: a clipboard chord, whose `copy`/`cut`/`paste` events are
    // only produced if the keydown is left alone. Preventing 2 is how a paste stops arriving,
    // which is trap 9 in the other direction and worth the three-valued answer.
    if (answer === 1) event.preventDefault();
    // A key that ended the session — Escape, or Enter on a title — hands the keyboard back,
    // so the next one reaches the board's bindings and its tool letters (which leave a
    // focused text field alone) rather than a field nobody is typing in.
    if (answer !== 2 && doc.activeElement === field && !caretIsOpen()) field.blur();
  };
  // ⚠ **Words that arrive without a readable keydown** (VF2): an input method's composed
  // text, dictation, the emoji picker, a tablet keyboard's suggestions. Every key the caret
  // claims is `preventDefault`ed above, so it never reaches the field as text, and what does
  // reach it is exactly what came by another road. `velm_caret_insert` is the paste path:
  // at the caret, replacing a selection, one step. A composition's own `input` events are
  // skipped; `compositionend` takes the result, and whichever of the two browsers fire last
  // finds the field already empty, so nothing is inserted twice.
  const takeFieldWords = () => {
    const text = field.value;
    field.value = '';
    if (text) invoke('velm_caret_insert', text);
  };
  const onFieldInput = (event) => {
    if (event.isComposing) return;
    takeFieldWords();
  };
  const onFieldCompositionEnd = () => takeFieldWords();
  const onFieldCopy = (event) => {
    if (!event.clipboardData) return;
    event.clipboardData.setData('text/plain', invoke('velm_caret_selection') || '');
    event.preventDefault();
  };
  const onFieldCut = (event) => {
    if (!event.clipboardData) return;
    event.clipboardData.setData('text/plain', invoke('velm_caret_cut') || '');
    event.preventDefault();
  };
  const onFieldPaste = (event) => {
    if (!event.clipboardData) return;
    invoke('velm_caret_insert', event.clipboardData.getData('text/plain'));
    event.preventDefault();
  };
  // ⚠ Both of these are the same rule as the desktop's tab switch and its quit path: **give
  // every way a gesture can end without a release a call to the thing that closes it.** A
  // session left open holds an undo group open, and the next grouped operation on the board
  // fails — for the rest of the session, on every later move, delete and restyle.
  const onFieldBlur = () => commitCaret();
  const onHidden = () => {
    if (doc.hidden) commitCaret();
  };

  // ⚠ **A finger's way in, and without it the caret is unreachable on the one device this
  // client exists for.** `dblclick` is a mouse event: iOS synthesises it only after its own
  // 300ms double-tap-to-zoom heuristic, and not at all on a canvas that has claimed the
  // pointer. So a double *tap* is detected here, from the pointer stream that is already
  // being listened to.
  //
  // The window is 320ms and the slop 24 physical pixels — both deliberately looser than a
  // mouse's, because a finger lands somewhere slightly different each time and a second tap
  // that misses is not a second tap, it is a deselect. `pointerType === 'touch'` gates it:
  // letting a mouse through would give one gesture two openings and the second would fight
  // the first.
  let lastTap = null;
  const onTapForCaret = (event) => {
    if (event.pointerType !== 'touch' || !caretOpen()) return;
    const now = event.timeStamp;
    const near = lastTap
      && now - lastTap.t < 320
      && Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) < 24;
    lastTap = near ? null : { t: now, x: event.clientX, y: event.clientY };
    if (!near) return;
    if (invoke('velm_caret_open_at', event.clientX, event.clientY) === true) {
      field.value = '';
      // ⚠ `preventScroll`, or iOS scrolls the whole page to bring an offscreen element into
      // view — which moves the canvas out from under the board the caret just opened in.
      field.focus({ preventScroll: true });
    }
  };
  canvas.addEventListener('pointerup', onTapForCaret);

  // ⚠ **A press that stays in the text session must not take the keyboard from it** (VF2).
  // A mouse press on the canvas moves focus to the body — a canvas cannot hold it — so the
  // field blurs and `onFieldBlur` commits the session, *after* `caret::press` has already
  // moved the caret to the next cell or card. `pointerdown` has run by the time `mousedown`
  // fires, so `velm_caret_open()` is true exactly when the press stayed in the session.
  const onCaretMouseDown = (event) => {
    if (doc.activeElement === field && caretIsOpen()) event.preventDefault();
  };
  // And the other half: **the keyboard follows the session.** A press that ended the session
  // hands it back to the board, or the board's keys stay dead behind a field nobody is typing
  // in. A press that *opened* one takes it: a sticky, text, shape or frame placed by a tool
  // gets its caret at the release, as the desktop's `place` does, and without the focus the
  // first word typed into a new note went nowhere. On a tablet the same focus raises the
  // software keyboard, which needs it inside the release's own handler — so not deferred.
  //
  // On the window, in the bubble phase, so it runs after the canvas's own `pointerup`
  // (`input.rs`, where the placement happens) whatever order the two were attached in; and
  // only for a press on the canvas, so a palette click does not pull the keyboard back into
  // a session its own click is about to commit.
  const onCaretRelease = (event) => {
    if (event.target !== canvas) return;
    const open = caretIsOpen();
    if (open && doc.activeElement !== field) {
      field.value = '';
      field.focus({ preventScroll: true });
    } else if (!open && doc.activeElement === field) {
      field.blur();
    }
  };
  canvas.addEventListener('mousedown', onCaretMouseDown);
  win.addEventListener('pointerup', onCaretRelease);

  canvas.addEventListener('dblclick', onDoubleClick);
  field.addEventListener('keydown', onFieldKeyDown);
  field.addEventListener('input', onFieldInput);
  field.addEventListener('compositionend', onFieldCompositionEnd);
  field.addEventListener('copy', onFieldCopy);
  field.addEventListener('cut', onFieldCut);
  field.addEventListener('paste', onFieldPaste);
  field.addEventListener('blur', onFieldBlur);
  doc.addEventListener('visibilitychange', onHidden);

  // ------------------------------------------------------------------ mounting

  // After the canvas, like `chrome.js`, so a positioned element paints above the static
  // canvas on DOM order alone and the page's own fixed panels — the status line, the board
  // list — still paint above these.
  canvas.insertAdjacentElement('afterend', field);
  field.insertAdjacentElement('afterend', palette);
  palette.insertAdjacentElement('afterend', bar);
  bar.insertAdjacentElement('afterend', menu);
  menu.insertAdjacentElement('afterend', pop);
  refreshHistory();

  // See the `editing` note above. Only when the build has the switch at all — an older wasm
  // simply has no such mode, and calling nothing is the honest thing to do about that.
  const throwsSwitch = editing && Boolean(can('set_editing'));
  if (throwsSwitch) invoke('set_editing', true);

  // *Align objects* and *Snap to grid* as this browser last left them, before anything is
  // dragged. The notice a restore raises is drained: it reports a change nobody just made.
  if (can('velm_set_snapping')) {
    let saved = null;
    try {
      saved = JSON.parse(win.localStorage.getItem(SNAP_KEY) || 'null');
    } catch (error) {
      saved = null;
    }
    if (saved && typeof saved.align === 'boolean' && typeof saved.grid === 'boolean') {
      try {
        invoke('velm_set_snapping', saved.align, saved.grid);
        if (can('velm_take_tool_notice')) invoke('velm_take_tool_notice');
      } catch (error) {
        // A module that cannot answer keeps the desktop's defaults.
      }
    }
  }

  const session = {
    palette,
    bar,
    menu,
    pop,
    refresh,
    /** The armed tool, for a fixture. */
    tool: () => state.tool,
    unmount() {
      if (!session.live) return;
      session.live = false;
      state.live = false;
      cancelPress();
      // Symmetric with the mount. A board left in editing mode with no palette, no menu and
      // no selection bar is a board whose one-finger drag has quietly stopped panning and
      // has nothing on screen to say why.
      if (throwsSwitch) invoke('set_editing', false);
      win.removeEventListener('pointerdown', onCapturePointerDown, true);
      win.removeEventListener('keydown', onBoardKey);
      win.removeEventListener('pointermove', onPointerState, true);
      win.removeEventListener('pointerdown', onPointerState, true);
      win.removeEventListener('pointerup', onPointerState, true);
      win.removeEventListener('pointerout', onPointerOut, true);
      win.removeEventListener('keydown', onModifierKey, true);
      win.removeEventListener('keyup', onModifierKey, true);
      win.removeEventListener('keydown', markCursor, true);
      win.removeEventListener('keyup', markCursor, true);
      win.removeEventListener('blur', onWindowBlur);
      canvas.style.cursor = '';
      canvas.removeEventListener('mousedown', onCaretMouseDown);
      win.removeEventListener('pointerup', onCaretRelease);
      win.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('pointerdown', onOutside);
      doc.removeEventListener('click', onOutside);
      canvas.removeEventListener('contextmenu', onContextMenu);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', cancelPress);
      canvas.removeEventListener('pointercancel', cancelPress);
      // The text session goes down before its keyboard does, or it holds an undo group open
      // on a board the palette has stopped being able to reach.
      commitCaret();
      canvas.removeEventListener('pointerup', onTapForCaret);
      canvas.removeEventListener('dblclick', onDoubleClick);
      field.removeEventListener('keydown', onFieldKeyDown);
      field.removeEventListener('input', onFieldInput);
      field.removeEventListener('compositionend', onFieldCompositionEnd);
      field.removeEventListener('copy', onFieldCopy);
      field.removeEventListener('cut', onFieldCut);
      field.removeEventListener('paste', onFieldPaste);
      field.removeEventListener('blur', onFieldBlur);
      doc.removeEventListener('visibilitychange', onHidden);
      field.remove();
      for (const surface of [palette, bar, menu, pop]) surface.remove();
      if (mounted === session) mounted = null;
    },
  };
  session.live = true;
  mounted = session;

  // ⚠ **A rAF poll, and it wakes nothing that was asleep.** `schedule_frame` in `lib.rs`
  // chains `requestAnimationFrame` unconditionally for the life of the page, so this adds a
  // callback to a frame the browser was already going to run — the same argument `chrome.js`
  // makes for its zoom readout, and the reason the desktop app can refuse a blinking caret
  // and still afford a live readout here. It also stops on its own when the tab is hidden,
  // which is right: a selection bar on a tab nobody is looking at has nothing to follow.
  if (typeof win.requestAnimationFrame === 'function'
    && (can('selection_summary') || can('history_state') || can('velm_take_tool_notice'))) {
    const poll = () => {
      if (!session.live) return;
      // ⚠ A create tool **disarms itself** after one placement — every tool but the pen and
      // the eraser does — so the palette has to read what is armed rather than remember what
      // it last asked for. Without this the sticky button stays lit over a board that is back
      // on Select, which is the interface lying about what the next click will do.
      const armed = invoke('current_tool');
      if (typeof armed === 'string' && armed !== state.tool) {
        showArmed(armed);
        markCursor();
      }
      refresh();
      wearCursor();
      // What a gesture had to say — a connector too short to keep, a switch flipped — once,
      // through the page's one channel for words.
      if (can('velm_take_tool_notice')) {
        let notice = '';
        try {
          notice = invoke('velm_take_tool_notice');
        } catch (error) {
          notice = '';
        }
        if (typeof notice === 'string' && notice) say(notice);
      }
      win.requestAnimationFrame(poll);
    };
    win.requestAnimationFrame(poll);
  }
  // With no `selection_summary` the bar is not drawn at all, and that is the one place this
  // file prefers absence to a disabled control: there is nothing to derive its contents from
  // and no rectangle to float it above. The palette and the menu still draw, disabled, which
  // is where a reader finds out what this build cannot do.

  return session;
}
