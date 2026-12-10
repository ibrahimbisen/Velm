// Chrome for the board view: the board island and the view island.
//
// The page this mounts into is a canvas and a status line, so until this existed **there was
// no way back to the board list once a board was open** — you edited the URL by hand, which on
// the tablet this port was first built for meant summoning a keyboard to delete a query
// parameter. The zoom controls came with it because the same person on the same tablet has
// neither a wheel nor a `0` key, and `input.rs` offers zoom through those two and a pinch alone.
//
// # Two islands, placed where a Miro hand already reaches
//
//   top-left       ← back · board name ▾ (the Board menu) · connection
//   bottom-right   [other modules' toggles │] − · 100% ▾ · + │ fit
//
// Other modules add to both without touching this file: Board menu rows (`addBoardAction`),
// view-island buttons such as the minimap toggle (`addViewAction`) and zoom-menu rows after
// *Zoom to fit* such as *Zoom to selection* (`addZoomAction`).
//
// `docs/04-ui-reference.md` §1 is the authority for *where*: the board's identity and its
// menu top-left, the zoom cluster one pill in the bottom-right corner — and the native app
// draws exactly that (`crates/vellum-ui/src/status.rs` anchors its cluster `RIGHT_BOTTOM`).
// Velm's people arrive with years of that muscle memory, and a tab that moved the zoom to a
// different corner from the Mac app would be two products pretending to be one.
//
// `web/tokens.css` is the authority for *what they look like*, and it is Open Bot Code's: the
// same island every Velm surface wears — 32px controls (44 under a finger) in a 4px-padded,
// 10px-radius island, ringed and lightly shadowed — in light and dark. The tool palette, the
// undo pair, the find and properties toggles, the selection bar and every menu are dressed
// from the same tokens, so the four pieces that used to float here in four styles read as one
// toolbar that happens to live in several corners.
//
// # Opaque, not glass
//
// `docs/05-design-language.md` §3a allows glass for a floating zoom cluster. This is
// deliberately not that, for the reason the same section gives when it moves menus out of
// that column: **legibility wins over the material.** A `backdrop-filter` over a WebGPU canvas
// is a second composite of whatever is under it on every frame the board draws, in a tab
// whose frame budget is the thing this port is already worst at. §3a's own clause — *a blur
// that costs frame time is not worth having* — decides it before taste does.
//
// # ⚠ Nothing here is a gesture the viewer cannot answer
//
// Every control is drawn only if the wasm module actually exports the function behind it. A
// build without `zoom_by` and `fit_board` draws no view island rather than buttons that throw.
// The same test gates the **keys**: a `+` that silently does nothing is the same broken
// promise as a button that does. And the Board menu exists only while something has put a row
// in it (`addBoardAction`) — with nothing to offer, the name is a label, not a dead button.
//
// # ⚠ Touch: the islands must not eat the board
//
// The islands are `pointer-events: none` and only the controls take it back. A touch pointer
// gets implicit capture on whatever it pressed, so one finger of a pinch landing on chrome
// sends that finger's whole stream to the chrome, `input.rs` sees a single contact, and the
// board **pans when the user meant to zoom**. So the padding, the dividers and the status
// word stay transparent to a pointer, and a wheel over an island still zooms the board.

import { ICONS, svg } from './icons.js';

const STYLE_ID = 'velm-chrome-style';
// ⚠ `velm-chrome` is the board island's class **and an interface**: `tools.js` and `find.js`
// measure `.velm-chrome` to keep their own surfaces out of the top band. Renaming it moves
// their placement silently.
const BAR_CLASS = 'velm-chrome';
const VIEW_CLASS = 'velm-chrome-view';

/// One press of the zoom buttons, and its exact inverse for the other direction.
///
/// In and out are `k` and `1/k` rather than two tuned numbers, so pressing in and then out
/// returns to the zoom you started at — the same property `input.rs` argues for when it
/// makes the wheel exponential in its delta rather than linear.
const ZOOM_STEP = 1.25;

/// The zooms the readout's menu offers, as fractions — a subset of the native readout's
/// `ZOOM_STEPS` (`crates/vellum-ui/src/status.rs`), the ones a person actually asks for.
const ZOOM_PRESETS = [0.5, 1, 2];

/// The bar currently on the page, so a second `mountChrome` can take the first one down.
let mounted = null;

/// Rows other modules have put in the Board menu. Module-level so a module can register
/// before `mountChrome` runs — mount order across `index.html`'s imports is not promised.
const boardActions = [];
let actionSerial = 0;
/// Buttons other modules have put at the start of the view island (`addViewAction`), and rows
/// they have put in the zoom menu after *Zoom to fit* (`addZoomAction`). Module-level for the
/// same reason.
const viewActions = [];
const zoomActions = [];

const isMac = typeof navigator !== 'undefined'
  && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '');

const CSS = `
/* An author \`display\` beats the user agent's [hidden]; this file hides islands by attribute. */
.velm-chrome[hidden], .velm-chrome-view[hidden] { display: none; }

/* ── The island. One material for every floating surface: tokens.css says what it is. ── */
.velm-chrome,
.velm-chrome-view {
  position: fixed;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: var(--velm-island-gap);
  padding: var(--velm-island-pad);
  max-width: calc(100vw - 2 * var(--velm-inset));
  border-radius: var(--velm-radius-lg);
  background: var(--velm-float);
  /* A ring rather than a border, so the island is exactly control + 2 x padding tall and
     lines up with every other island to the pixel; then the top-edge catch (dark only) and
     the float shadow. */
  box-shadow: 0 0 0 1px var(--velm-edge), inset 0 1px 0 var(--velm-highlight),
    var(--velm-shadow-float);
  color: var(--velm-text);
  font: var(--velm-weight-regular) var(--velm-size-body)/var(--velm-leading) var(--velm-font-sans);
  -webkit-font-smoothing: antialiased;
  /* ⚠ The whole reason an island can sit over the board at all. Taken back by the
     controls below and by nothing else. */
  pointer-events: none;
  -webkit-user-select: none;
  user-select: none;
}

/* max(), not a bare number: the inset is 0 on a plain monitor and the notch's width on an
   iPad held in landscape, where the inset alone puts the island under the rounded corner. */
.velm-chrome {
  top: max(var(--velm-inset), env(safe-area-inset-top));
  left: max(var(--velm-inset), env(safe-area-inset-left));
}
.velm-chrome-view {
  right: max(var(--velm-inset), env(safe-area-inset-right));
  bottom: max(var(--velm-inset), env(safe-area-inset-bottom));
}

/* ── A control ── */
.velm-chrome-btn {
  pointer-events: auto;
  appearance: none;
  -webkit-appearance: none;
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--velm-space-1);
  min-width: var(--velm-control);
  height: var(--velm-control);
  /* ⚠ The controls never give. On a narrow window the island is wider than the space, and
     flexbox has to take the difference out of something: min-width 0 on the name makes it
     the only candidate, so a long title ellipsises and every button keeps its size. */
  flex: none;
  padding: 0;
  margin: 0;
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: transparent;
  color: var(--velm-text-secondary);
  font: inherit;
  text-decoration: none;
  /* The arrow, as in Open Bot Code and every desktop toolbar: a button is not a link. */
  cursor: default;
  transition-property: background-color, color, scale;
  transition-duration: var(--velm-duration-fast);
  transition-timing-function: var(--velm-ease-out);
  /* iOS otherwise paints its own grey flash over every state below. */
  -webkit-tap-highlight-color: transparent;
  /* Drops the 300ms a browser holds in case a tap is half of a double-tap-to-zoom. */
  touch-action: manipulation;
}
/* ⚠ Guarded, because :hover on a touchscreen latches: a tapped button keeps the wash until
   something else is tapped. */
@media (hover: hover) {
  .velm-chrome-btn:hover:not([disabled]) { background: var(--velm-hover); color: var(--velm-text); }
}
.velm-chrome-btn[aria-expanded='true'] { background: var(--velm-hover); color: var(--velm-text); }
.velm-chrome-btn:active:not([disabled]) { background: var(--velm-pressed); scale: 0.96; }
/* The ring is the accent, measured in tokens.css (>= 3.4:1 on every surface it can sit on,
   in both themes). Outside the control by a pixel so it does not cut into the glyph; the
   island's 4px padding keeps it clear of the island's own edge. */
.velm-chrome-btn:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 1px; }
.velm-chrome-btn[disabled] { color: var(--velm-text-dim); }
/* A toggle that is on (\`addViewAction\`'s \`pressed\`), drawn as the palette draws an armed tool. */
.velm-chrome-btn[aria-pressed='true'] { background: var(--velm-selected); color: var(--velm-accent-text); }
@media (hover: hover) {
  .velm-chrome-btn[aria-pressed='true']:hover:not([disabled]) {
    background: var(--velm-accent-strong);
    color: var(--velm-accent-text);
  }
}
.velm-chrome-view-extras { display: contents; }

.velm-chrome-btn svg {
  display: block;
  width: var(--velm-icon);
  height: var(--velm-icon);
  flex: none;
}

.velm-chrome-rule {
  flex: none;
  width: 1px;
  height: 16px;
  margin: 0 var(--velm-space-1);
  background: var(--velm-border-strong);
}

/* ── The board's name, and the Board menu behind it ── */
.velm-chrome-title {
  min-width: 0;
  flex: 0 1 auto;
  justify-content: flex-start;
  gap: var(--velm-space-1);
  padding: 0 var(--velm-space-2) 0 var(--velm-space-3);
  color: var(--velm-text);
}
.velm-chrome-name {
  min-width: 0;
  max-width: min(40ch, 36vw);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--velm-size-emphasis);
  font-weight: var(--velm-weight-medium);
  letter-spacing: var(--velm-tracking-tight);
}
/* No menu: the name is a label, with the button's inset so nothing moves when a menu
   arrives. */
span.velm-chrome-name { padding: 0 var(--velm-space-3) 0 var(--velm-space-2); }
.velm-chrome-chevron {
  display: inline-flex;
  flex: none;
  color: var(--velm-text-muted);
}
.velm-chrome-chevron svg { width: var(--velm-icon-sm); height: var(--velm-icon-sm); }

/* ── The connection: a dot and a word ──
   Quiet while it is keeping up — the normal state should not be the loudest thing on the
   bar. Green means live, amber means trying again, red means it has stopped. */
.velm-chrome-sync {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: var(--velm-control);
  padding: 0 var(--velm-space-3) 0 var(--velm-space-2);
  font-size: var(--velm-size-meta);
  color: var(--velm-text-muted);
  white-space: nowrap;
}
.velm-chrome-sync::before {
  content: '';
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: var(--velm-radius-pill);
  background: var(--velm-text-dim);
}
.velm-chrome-sync[data-state='live']::before { background: var(--velm-success); }
.velm-chrome-sync[data-state='connecting']::before {
  background: var(--velm-text-muted);
  animation: velm-chrome-pulse 1.4s var(--velm-ease-out) infinite;
}
.velm-chrome-sync[data-state='trouble'] { color: var(--velm-warning-text); }
.velm-chrome-sync[data-state='trouble']::before { background: var(--velm-warning); }
.velm-chrome-sync[data-state='offline'] { color: var(--velm-danger-text); }
.velm-chrome-sync[data-state='offline']::before { background: var(--velm-danger); }
@keyframes velm-chrome-pulse { 50% { opacity: 0.35; } }
/* Narrow windows: the word goes and the dot stays — the dot is what says "something is
   wrong" at a glance, and the island must not push the board off the screen. */
@media (max-width: 520px) {
  .velm-chrome-sync .velm-chrome-sync-word { display: none; }
  .velm-chrome-sync { padding: 0 var(--velm-space-3) 0 var(--velm-space-1); }
}

/* ── The zoom readout: a number, and the zoom menu behind it ── */
.velm-chrome-zoom {
  min-width: 56px;
  padding: 0 var(--velm-space-2);
  color: var(--velm-text);
  /* Monospace for anything numeric, tabular so the digits do not jitter while a pinch is
     in progress. */
  font-family: var(--velm-font-mono);
  font-size: var(--velm-size-meta);
  font-variant-numeric: tabular-nums;
  letter-spacing: 0;
}
/* Before the camera answers: a quiet bar where the number will be. A dash here read as a
   third zoom-out button between the two real ones. */
.velm-chrome-zoom:empty::before {
  content: "";
  width: 28px;
  height: 6px;
  border-radius: var(--velm-radius-pill);
  background: var(--velm-pressed);
}

/* ── The menu both islands open. Open Bot Code's action menu, on Velm's radius scale. ── */
.velm-chrome-menu {
  position: fixed;
  z-index: var(--velm-layer-menu);
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 200px;
  max-width: min(320px, calc(100vw - 16px));
  padding: var(--velm-island-pad);
  border-radius: var(--velm-radius-lg);
  background: var(--velm-float);
  box-shadow: 0 0 0 1px var(--velm-edge), inset 0 1px 0 var(--velm-highlight),
    var(--velm-shadow-menu);
  color: var(--velm-text);
  font: var(--velm-weight-regular) var(--velm-size-body)/var(--velm-leading) var(--velm-font-sans);
  -webkit-font-smoothing: antialiased;
  -webkit-user-select: none;
  user-select: none;
  transform-origin: top left;
  animation: velm-chrome-menu-in var(--velm-duration) var(--velm-ease-out);
}
.velm-chrome-menu[data-side='top'] { transform-origin: bottom right; }
@keyframes velm-chrome-menu-in {
  from { opacity: 0; scale: 0.97; }
}
.velm-chrome-menu[hidden] { display: none; }
.velm-chrome-menu-row {
  appearance: none;
  -webkit-appearance: none;
  display: flex;
  align-items: center;
  gap: var(--velm-space-2);
  width: 100%;
  min-height: var(--velm-row);
  margin: 0;
  padding: 0 var(--velm-space-2);
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: start;
  white-space: nowrap;
  cursor: default;
  transition: background-color var(--velm-duration-fast) var(--velm-ease-out);
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
}
@media (hover: hover) {
  .velm-chrome-menu-row:hover:not([disabled]) { background: var(--velm-hover); }
}
.velm-chrome-menu-row:focus-visible {
  /* Keyboard focus as a filled row, the way Open Bot Code's menus show it, a step deeper than
     hover so the two can be told apart while the pointer rests on another row. */
  outline: none;
  background: var(--velm-pressed);
}
.velm-chrome-menu-row:active:not([disabled]) { background: var(--velm-pressed); }
.velm-chrome-menu-row[disabled] { color: var(--velm-text-dim); }
.velm-chrome-menu-row[data-danger] { color: var(--velm-danger-text); }
@media (hover: hover) {
  .velm-chrome-menu-row[data-danger]:hover:not([disabled]) { background: var(--velm-danger-soft); }
}
.velm-chrome-menu-icon {
  display: inline-flex;
  flex: none;
  width: var(--velm-icon-sm);
  height: var(--velm-icon-sm);
  color: var(--velm-text-muted);
}
.velm-chrome-menu-row:hover .velm-chrome-menu-icon { color: var(--velm-text); }
.velm-chrome-menu-icon svg { width: 100%; height: 100%; }
.velm-chrome-menu-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* The key, as a hint and not a button: muted, never accented, set in the interface face so
   ⌘ and ⇧ sit on the same baseline as the label. */
.velm-chrome-menu-key {
  flex: none;
  margin-left: var(--velm-space-4);
  color: var(--velm-text-muted);
  font: inherit;
  font-size: var(--velm-size-meta);
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.02em;
}
.velm-chrome-menu-sep {
  height: 1px;
  margin: var(--velm-space-1) calc(var(--velm-island-pad) * -1);
  background: var(--velm-border);
}

@media (pointer: coarse) {
  .velm-chrome-zoom { min-width: 64px; }
}
@media (prefers-reduced-motion: reduce) {
  .velm-chrome-sync[data-state='connecting']::before { animation: none; }
  .velm-chrome-btn:active:not([disabled]) { scale: none; }
}
`;

// Icons are `vellum_ui::icon`'s, through the generated `icons.js` — the same drawings the
// Mac paints. None is accented: in Velm the accent means *selection* or *the active tool*,
// and colour applied for emphasis alone is the "looks current" failure §2 rules out.

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.append(style);
}

function divider() {
  const rule = document.createElement('span');
  rule.className = 'velm-chrome-rule';
  rule.setAttribute('aria-hidden', 'true');
  return rule;
}

function button(label, hint, path, run) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'velm-chrome-btn';
  el.setAttribute('aria-label', label);
  // The hint names the key as well as the verb, and it only appears under a mouse pointer —
  // the only kind of reader that has the key to press.
  el.title = hint;
  el.innerHTML = svg(path);
  el.addEventListener('click', run);
  return el;
}

/**
 * A shortcut as this platform spells it: `shortcutLabel('Mod+Shift+E')` is `⇧⌘E` on a Mac
 * and `Ctrl+Shift+E` everywhere else. `Mod` is ⌘ on a Mac and Ctrl elsewhere.
 *
 * Exported for every module that prints a key beside a verb, so the whole page spells keys
 * one way — and only for keys that are really bound: a hint for a chord nothing listens to
 * describes a gesture the reader cannot perform.
 */
export function shortcutLabel(spec) {
  const parts = String(spec || '').split('+').map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return '';
  const key = parts.pop();
  const has = (name) => parts.some((part) => part.toLowerCase() === name);
  const mod = has('mod');
  const named = { Delete: isMac ? '⌫' : 'Del', Backspace: isMac ? '⌫' : 'Backspace',
    Escape: 'Esc', Enter: isMac ? '↩' : 'Enter', ArrowUp: '↑', ArrowDown: '↓',
    ArrowLeft: '←', ArrowRight: '→', '-': '−' };
  const glyph = named[key] || (key.length === 1 ? key.toUpperCase() : key);
  if (isMac) {
    // Apple's order: ⌃ ⌥ ⇧ ⌘, no separators.
    return (has('ctrl') ? '⌃' : '') + (has('alt') ? '⌥' : '') + (has('shift') ? '⇧' : '')
      + (mod || has('cmd') ? '⌘' : '') + glyph;
  }
  const words = [];
  if (mod || has('ctrl')) words.push('Ctrl');
  if (has('alt')) words.push('Alt');
  if (has('shift')) words.push('Shift');
  words.push(glyph);
  return words.join('+');
}

/**
 * Put a row in the Board menu — the menu behind the board's name, top-left.
 *
 *     const remove = addBoardAction({ id: 'export', label: 'Export…', run: () => open(),
 *                                     hint: shortcutLabel('Mod+Shift+E'), order: 10 });
 *
 * `label` is set with `textContent`. `icon` is an `ICONS` entry and optional; `hint` is an
 * optional key, already spelled (see `shortcutLabel`) and only for a key that is bound;
 * `order` sorts the rows (lower first); `danger` colours the row; `separator: true` draws a
 * rule above it. Callable before or after `mountChrome`; registering the same `id` twice
 * replaces the first. Returns a function that takes the row back out.
 */
export function addBoardAction(action) {
  if (!action || typeof action.run !== 'function' || !action.label) return () => {};
  return register(boardActions, action, () => {
    if (mounted) mounted.renderTitle();
  });
}

/** Put `action` in `list` under its id (replacing one of the same id); answers the remover. */
function register(list, action, changed) {
  const id = action.id || `action-${++actionSerial}`;
  const existing = list.findIndex((entry) => entry.id === id);
  const entry = { order: 100, ...action, id, serial: ++actionSerial };
  if (existing >= 0) list.splice(existing, 1, entry);
  else list.push(entry);
  changed();
  return () => {
    const at = list.indexOf(entry);
    if (at >= 0) list.splice(at, 1);
    changed();
  };
}

const inOrder = (list) => list.slice().sort((a, b) => (a.order - b.order) || (a.serial - b.serial));

/** What a registered function answers, or `fallback` when it throws. */
function ask(fn, fallback) {
  try {
    return fn();
  } catch (error) {
    console.error(error);
    return fallback;
  }
}

/**
 * Put a button at the start of the view island — the zoom cluster, bottom-right — where the
 * Mac's cluster has its minimap toggle (`vellum-ui` `status.rs`), with a rule after it.
 *
 *     const remove = addViewAction({ id: 'minimap', label: 'Minimap', icon: ICONS.minimap,
 *                                    hint: shortcutLabel('Mod+Alt+M'), run: toggle,
 *                                    pressed: () => shown, order: 10 });
 *
 * `icon` is an `ICONS` entry (`icons.js`) and required: the island's buttons are icons, named
 * by `label` (`aria-label`) and by a tooltip of `label` and `hint`. `pressed`, optional, makes
 * the button a toggle (`aria-pressed`, drawn as the palette draws an armed tool); it is read
 * when the button is drawn, after every `run`, on every frame while the island is up, and on
 * `refreshViewActions()`, so a toggle flipped some other way (a key, the palette) shows at
 * once. The button waits for the board, as the zoom buttons do. `order` sorts (lower first);
 * the same `id` twice replaces the first. Callable before or after `mountChrome`. Returns a
 * function that takes the button back out.
 */
export function addViewAction(action) {
  if (!action || typeof action.run !== 'function' || !action.label || !action.icon) return () => {};
  return register(viewActions, action, () => {
    if (mounted) mounted.renderView();
  });
}

/** Read every view button's `pressed` again now (it is also read on every frame). */
export function refreshViewActions() {
  if (mounted) mounted.syncView();
}

/**
 * Put a row in the zoom menu (the percentage, bottom-right), after *Zoom to fit* — where the
 * Mac's zoom menu has *Zoom to selection*.
 *
 *     addZoomAction({ id: 'zoom-selection', label: 'Zoom to selection',
 *                     hint: shortcutLabel('Mod+Shift+2'), run: zoomToSelection,
 *                     available: () => (selected ? true : 'Select something first') });
 *
 * `available`, optional, is asked as the menu opens: `true` for a row that can run, `false`
 * or a sentence saying why not for a greyed one (the sentence is its tooltip, as the Mac
 * says why on hover). `icon` and `hint` as for `addBoardAction`. Callable before or after
 * `mountChrome`. Returns a function that takes the row back out.
 */
export function addZoomAction(action) {
  if (!action || typeof action.run !== 'function' || !action.label) return () => {};
  return register(zoomActions, action, () => {});
}

/**
 * Name the board on the bar, once the caller knows its title. `mountChrome` may be called
 * with only an id — the title arrives with the board list, which can be later — and a board
 * switched in place (board tabs) changes its name without remounting. Also answers the
 * `velm:boardtitle` window event, `detail: { title }`.
 */
export function setBoardTitle(title) {
  if (mounted && title) mounted.setTitle(String(title));
}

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

/**
 * Whether the board has something for Escape to undo first: an open text caret, a selection,
 * a gesture in flight (a drag, a marquee, a placement), or a tool other than Select. Escape
 * unwinds those one press at a time (the board's own listeners do it) and only an idle board
 * is left on Escape — without this, the press that closes a sticky note's text also walked
 * out of the board, and one pressed mid-marquee left instead of cancelling the marquee.
 *
 * Asked in the capture phase, before the board's listeners have answered the same key. A
 * module that cannot answer is treated as busy: staying is the recoverable mistake.
 */
function boardIsBusy(mod) {
  try {
    if (typeof mod.velm_caret_report === 'function'
      && String(mod.velm_caret_report()).split(' ')[0] === '1') return true;
    if (typeof mod.velm_selection_count === 'function' && Number(mod.velm_selection_count()) > 0) {
      return true;
    }
    // `editing selection dragging marquee items` and `tool placing …`: see edit.rs / tools.rs.
    if (typeof mod.velm_edit_report === 'function') {
      const edit = String(mod.velm_edit_report()).split(' ');
      if (edit[2] === '1' || edit[3] === '1') return true;
    }
    if (typeof mod.velm_tool_report === 'function'
      && String(mod.velm_tool_report()).split(' ')[1] === '1') return true;
    if (typeof mod.current_tool === 'function') {
      const tool = String(mod.current_tool()).toLowerCase();
      if (tool && tool !== 'select') return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * The camera's zoom as a percentage.
 *
 * One decimal below ten and none above it. A board opens fitted at about 4%, where 4% and 5%
 * are a quarter apart and a whole number is a coarse readout; at 100% the decimal is noise.
 * The width is held steady by `tabular-nums` and a `min-width` rather than by padding the
 * string.
 */
function percent(zoom) {
  const value = zoom * 100;
  return (value < 9.95 ? value.toFixed(1) : String(Math.round(value))) + '%';
}

/**
 * Mount the board's chrome and wire it to the wasm module.
 *
 * `mod` is the module namespace object — the one `index.html` holds as `velm`. Which controls
 * appear is decided by which functions it actually exports.
 *
 * Returns the board island, or `null` when there is no canvas to mount over.
 */
export function mountChrome(mod, { canvas, boardId, boardTitle, token } = {}) {
  if (!mod || !canvas) return null;

  // ⚠ Idempotent. A second call would otherwise stack a second set of islands **and** a
  // second `keydown` listener, and two listeners means one `+` zooms twice — which reads as
  // the zoom step being wrong rather than as the bar being mounted twice.
  if (mounted) mounted.unmount();

  ensureStyle();
  // The designed boot, error and no-WebGPU states. A separate file so `index.html` can load it
  // before the wasm does (a failure to *load* the wasm happens before this file ever runs);
  // asked for here as well so a page that does not is still covered from this point on.
  // Dynamic, and allowed to fail: a bundle that does not ship it must not lose its chrome.
  import('./status.js').then((status) => {
    status.mountStatus(document, { token });
    if (typeof status.watchBoard === 'function') status.watchBoard(mod);
  }).catch(() => {});

  const canZoom = typeof mod.zoom_by === 'function';
  const canFit = typeof mod.fit_board === 'function';
  const canRead = typeof mod.camera_report === 'function';
  // The connection, when the build has one. A static `./board.bin` page has no server, so
  // `sync_status` answers "off" and the dot is not drawn at all — an indicator that is
  // permanently grey says less than no indicator.
  const canSync = typeof mod.sync_status === 'function';
  // ⚠ Back is gated on there being a board list to go back *to*. On the static `./board.bin`
  // route there is no server, and the button would reload the page you are already on. A
  // board id is what says `/api/v1/boards` answered.
  const canGoBack = Boolean(boardId);

  const bar = document.createElement('div');
  bar.className = BAR_CLASS;
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Board');

  const view = document.createElement('div');
  view.className = VIEW_CLASS;
  view.setAttribute('role', 'toolbar');
  view.setAttribute('aria-label', 'View');

  const menu = document.createElement('div');
  menu.className = 'velm-chrome-menu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;

  const session = {
    live: true,
    bar,
    view,
    menu,
    syncTimer: 0,
    trigger: null,
    renderTitle: () => {},
    renderView: () => {},
    syncView: () => {},
    setTitle: () => {},
    unmount: () => {},
  };

  // ------------------------------------------------------------------ the menu

  const rowsOf = () => Array.from(menu.querySelectorAll('.velm-chrome-menu-row:not([disabled])'));

  const closeMenu = (restoreFocus) => {
    const trigger = session.trigger;
    if (!trigger) return;
    session.trigger = null;
    menu.hidden = true;
    menu.textContent = '';
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
  };

  /**
   * Open the menu from `trigger`. `items` are `{ label, run, hint?, icon?, danger?,
   * separator?, disabled? }`; `above` opens it upwards (the view island lives at the bottom
   * edge) and `end` aligns its right edge with the trigger's.
   */
  const openMenu = (trigger, items, { above = false, end = false } = {}) => {
    if (session.trigger === trigger) {
      closeMenu(true);
      return;
    }
    closeMenu(false);
    menu.textContent = '';
    const withIcons = items.some((item) => item.icon);
    items.forEach((item, index) => {
      if (item.separator && index > 0) {
        const rule = document.createElement('div');
        rule.className = 'velm-chrome-menu-sep';
        rule.setAttribute('role', 'separator');
        menu.append(rule);
      }
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'velm-chrome-menu-row';
      row.setAttribute('role', 'menuitem');
      row.tabIndex = -1;
      if (item.danger) row.dataset.danger = 'true';
      if (withIcons) {
        const icon = document.createElement('span');
        icon.className = 'velm-chrome-menu-icon';
        if (item.icon) icon.innerHTML = svg(item.icon);
        row.append(icon);
      }
      const label = document.createElement('span');
      label.className = 'velm-chrome-menu-label';
      // ⚠ `textContent`: a row's label can come from another module, and one day from a
      // board — never markup.
      label.textContent = item.label;
      row.append(label);
      if (item.hint) {
        const key = document.createElement('kbd');
        key.className = 'velm-chrome-menu-key';
        key.textContent = item.hint;
        row.append(key);
      }
      if (item.disabled) row.disabled = true;
      if (item.title) row.title = item.title;
      row.addEventListener('click', () => {
        closeMenu(true);
        try {
          item.run();
        } catch (error) {
          console.error(error);
        }
      });
      menu.append(row);
    });
    menu.hidden = false;
    menu.dataset.side = above ? 'top' : 'bottom';

    // Placed against the trigger and clamped into the window.
    const anchor = trigger.getBoundingClientRect();
    const box = menu.getBoundingClientRect();
    const edge = 8;
    const gap = 6;
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    let x = end ? anchor.right - box.width : anchor.left;
    let y = above ? anchor.top - gap - box.height : anchor.bottom + gap;
    x = Math.min(Math.max(edge, x), Math.max(edge, vw - box.width - edge));
    y = Math.min(Math.max(edge, y), Math.max(edge, vh - box.height - edge));
    menu.style.left = `${Math.round(x)}px`;
    menu.style.top = `${Math.round(y)}px`;

    trigger.setAttribute('aria-expanded', 'true');
    session.trigger = trigger;
    const first = rowsOf()[0];
    if (first) first.focus({ preventScroll: true });
  };

  menu.addEventListener('keydown', (event) => {
    const rows = rowsOf();
    const at = rows.indexOf(document.activeElement);
    const go = (index) => {
      if (!rows.length) return;
      rows[(index + rows.length) % rows.length].focus({ preventScroll: true });
    };
    switch (event.key) {
      case 'ArrowDown': go(at + 1); break;
      case 'ArrowUp': go(at < 0 ? rows.length - 1 : at - 1); break;
      case 'Home': go(0); break;
      case 'End': go(rows.length - 1); break;
      // ⚠ Escape closes the menu and goes no further — without `stopPropagation` the same
      // key would reach the window and leave the board.
      case 'Escape': closeMenu(true); break;
      case 'Tab': closeMenu(false); return;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  });
  menu.addEventListener('contextmenu', (event) => event.preventDefault());

  const onOutside = (event) => {
    if (!session.trigger) return;
    const target = event.target;
    if (menu.contains(target) || session.trigger.contains(target)) return;
    closeMenu(false);
  };
  const onResize = () => closeMenu(false);
  document.addEventListener('pointerdown', onOutside, true);
  window.addEventListener('resize', onResize);

  // ------------------------------------------------------------------ the board island

  // The board list, carrying the token and nothing else. `board`, `selftest`, `zoom`, `cx`
  // and `cy` all name *this* board or a fixture to run on it. `./boards.html`, not this
  // page's own path: back used to reload index.html with the board dropped.
  const listUrl = new URL('./boards.html', location.href);
  if (token) listUrl.searchParams.set('token', token);
  // Embedded in Open Bot Code, the list is the embedded list.
  const embedded = new URLSearchParams(location.search).get('embed');
  if (embedded) listUrl.searchParams.set('embed', embedded);

  let back = null;
  if (canGoBack) {
    // An `<a href>`, not a `<button>`, because this navigates: the browser's own Back then
    // returns to the board, ⌘-click opens the list in a new tab, and the destination is
    // visible on hover. None of that is reachable from a click handler.
    back = document.createElement('a');
    back.className = 'velm-chrome-btn velm-chrome-back';
    back.href = listUrl.href;
    back.title = 'All boards (Esc)';
    back.setAttribute('aria-label', 'All boards');
    back.innerHTML = svg(ICONS.back);
  }

  // The title when the caller has one, the id when it does not, and nothing at all when
  // neither exists — a chip reading "Board" over a board names nothing.
  let titleText = boardTitle || boardId || '';
  let titleNode = null;

  const boardMenuItems = () => inOrder(boardActions)
    .map((action) => ({
      label: action.label,
      hint: action.hint,
      icon: action.icon,
      danger: action.danger,
      separator: action.separator,
      run: action.run,
    }));

  /**
   * The name: a button that opens the Board menu while anything is in it, and a plain label
   * while nothing is. Rebuilt — not restyled — so a label is never a focusable button that
   * opens nothing.
   */
  const renderTitle = () => {
    if (!titleText) return;
    const wantsMenu = boardActions.length > 0;
    if (titleNode && (titleNode.tagName === 'BUTTON') === wantsMenu) {
      const name = titleNode.classList.contains('velm-chrome-name')
        ? titleNode
        : titleNode.querySelector('.velm-chrome-name');
      if (name) name.textContent = titleText;
      return;
    }
    let node;
    if (wantsMenu) {
      node = document.createElement('button');
      node.type = 'button';
      node.className = 'velm-chrome-btn velm-chrome-title';
      node.setAttribute('aria-haspopup', 'menu');
      node.setAttribute('aria-expanded', 'false');
      node.title = 'Board menu';
      const name = document.createElement('span');
      name.className = 'velm-chrome-name';
      // ⚠ `textContent`. The one string on the bar that somebody else wrote, and it arrives
      // over the wire — from a Miro import, possibly.
      name.textContent = titleText;
      const chevron = document.createElement('span');
      chevron.className = 'velm-chrome-chevron';
      chevron.innerHTML = svg(ICONS.next);
      node.append(name, chevron);
      const open = () => openMenu(node, boardMenuItems());
      node.addEventListener('click', open);
      node.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowDown' && session.trigger !== node) {
          event.preventDefault();
          open();
        }
      });
    } else {
      node = document.createElement('span');
      node.className = 'velm-chrome-name';
      node.textContent = titleText;
    }
    if (titleNode) {
      if (session.trigger === titleNode) closeMenu(false);
      titleNode.replaceWith(node);
    }
    titleNode = node;
  };
  session.renderTitle = renderTitle;
  session.setTitle = (title) => {
    titleText = title;
    renderTitle();
  };
  renderTitle();

  // Whether there is a camera to move yet. `camera_report()` answers `"none"` until `boot`
  // has finished its GPU handshake and its fetch, and a zoom pressed before then reaches a
  // viewer that does not exist.
  let ready = !canRead;
  let currentZoom = 0;

  // ⚠ **The wait belongs to the actions that touch the camera, not to the keyboard handler.**
  // The buttons also carry `disabled`, but that is the *appearance* of the rule and this is
  // the rule, because a keystroke has no disabled attribute to respect. Escape is outside it.
  const needsCamera = (run) => () => { if (ready) run(); };
  const zoomIn = needsCamera(() => mod.zoom_by(ZOOM_STEP));
  const zoomOut = needsCamera(() => mod.zoom_by(1 / ZOOM_STEP));
  const fitBoard = needsCamera(() => mod.fit_board());
  // A preset is a ratio from wherever the camera is now, about the window's centre — the
  // anchor `zoom_by` already uses for the buttons.
  const zoomTo = (target) => needsCamera(() => {
    if (currentZoom > 0) mod.zoom_by(target / currentZoom);
  });

  // ⚠ **The one thing that tells you a board has stopped keeping up.** Without it, a stopped
  // server, an expired token or an update that will not merge look exactly like a board
  // nobody is editing.
  let connection = null;
  if (canSync) {
    connection = document.createElement('span');
    connection.className = 'velm-chrome-sync';
    // Announced, unlike the zoom readout — this changes a handful of times an hour and each
    // change is something the reader would want to know.
    connection.setAttribute('aria-live', 'polite');
    connection.dataset.state = 'connecting';
  }

  if (back) bar.append(back);
  if (back && titleNode) bar.append(divider());
  if (titleNode) bar.append(titleNode);
  if (connection) bar.append(connection);

  // ------------------------------------------------------------------ the view island

  const controls = [];
  let readout = null;
  if (canZoom) controls.push(button('Zoom out', 'Zoom out (−)', ICONS.minus, zoomOut));
  if (canRead) {
    // A button when it can do something — the zoom menu needs `zoom_by` — and a figure
    // otherwise.
    readout = document.createElement(canZoom || canFit ? 'button' : 'span');
    readout.className = 'velm-chrome-btn velm-chrome-zoom';
    if (readout.tagName === 'BUTTON') {
      readout.type = 'button';
      readout.setAttribute('aria-haspopup', 'menu');
      readout.setAttribute('aria-expanded', 'false');
      readout.setAttribute('aria-label', 'Zoom');
      readout.title = 'Zoom';
      const zoomItems = () => {
        const items = [];
        if (canZoom) {
          items.push({ label: 'Zoom in', hint: '+', icon: ICONS.plus, run: zoomIn });
          items.push({ label: 'Zoom out', hint: '−', icon: ICONS.minus, run: zoomOut });
        }
        if (canFit) items.push({ label: 'Zoom to fit', hint: '0', icon: ICONS.fit, run: fitBoard });
        for (const action of inOrder(zoomActions)) {
          const available = typeof action.available === 'function' ? ask(action.available, false) : true;
          items.push({
            label: action.label,
            hint: action.hint,
            icon: action.icon,
            run: action.run,
            disabled: available !== true,
            title: typeof available === 'string' ? available : '',
          });
        }
        if (canZoom) {
          ZOOM_PRESETS.forEach((preset, index) => items.push({
            label: `Zoom to ${Math.round(preset * 100)}%`,
            run: zoomTo(preset),
            separator: index === 0,
          }));
        }
        return items;
      };
      readout.addEventListener('click', () => openMenu(readout, zoomItems(), { above: true, end: true }));
      controls.push(readout);
    } else {
      // ⚠ Not a live region. The camera changes on every frame of a pan, and a screen reader
      // asked to announce that would talk for the length of the gesture.
      readout.setAttribute('aria-live', 'off');
    }
    readout.textContent = '';
  }
  if (canZoom) controls.push(button('Zoom in', 'Zoom in (+)', ICONS.plus, zoomIn));
  for (const control of controls) control.disabled = !ready;

  let fit = null;
  if (canFit) {
    fit = button('Zoom to fit', 'Zoom to fit (0)', ICONS.fit, fitBoard);
    fit.disabled = !ready;
  }
  // Other modules' buttons (`addViewAction`) come first, as the Mac's minimap toggle does, in
  // a box that is no box (`display: contents`): each is one of the island's own controls.
  const extras = document.createElement('span');
  extras.className = 'velm-chrome-view-extras';
  view.append(extras);
  view.append(...controls);
  if (readout && readout.tagName === 'SPAN') view.prepend(readout);
  if (fit) {
    if (controls.length) view.append(divider());
    view.append(fit);
  }
  const allControls = fit ? controls.concat([fit]) : controls;

  const syncView = () => {
    for (const node of extras.querySelectorAll('.velm-chrome-btn')) {
      const action = viewActions.find((entry) => entry.id === node.dataset.action);
      if (!action || typeof action.pressed !== 'function') continue;
      const on = String(Boolean(ask(action.pressed, false)));
      if (node.getAttribute('aria-pressed') !== on) node.setAttribute('aria-pressed', on);
    }
  };
  const renderView = () => {
    extras.textContent = '';
    const list = inOrder(viewActions);
    for (const action of list) {
      const node = button(action.label, action.hint ? `${action.label} (${action.hint})` : action.label,
        action.icon, () => {
          if (!ready) return;
          ask(action.run, undefined);
          syncView();
        });
      node.dataset.action = action.id;
      node.disabled = !ready;
      extras.append(node);
    }
    if (list.length && (allControls.length || readout)) extras.append(divider());
    syncView();
  };
  session.renderView = renderView;
  session.syncView = syncView;

  renderView();
  if (!bar.childElementCount && !allControls.length && !readout && !viewActions.length) {
    menu.remove();
    document.removeEventListener('pointerdown', onOutside, true);
    window.removeEventListener('resize', onResize);
    return null;
  }

  // ------------------------------------------------------------------ keys

  const keys = new Map();
  if (canZoom) {
    // `+` needs Shift on most layouts, so `=` is the key actually under the finger; both are
    // bound, as every application offering this pair does.
    keys.set('+', zoomIn);
    keys.set('=', zoomIn);
    keys.set('-', zoomOut);
    keys.set('_', zoomOut);
  }
  if (canFit) keys.set('0', fitBoard);
  // ⚠ Escape is **not** behind `ready`, and Back is not disabled either. Leaving is
  // navigation: it needs no camera, no board and no GPU — and someone pressing Escape while
  // the board is still loading is exactly the person who most wants out.
  if (canGoBack) keys.set('Escape', () => location.assign(back.href));

  // Escape presses the board still had a use for, noted before its own listeners run.
  const unwinding = new WeakSet();
  const onKeyCapture = (event) => {
    if (event.key === 'Escape' && boardIsBusy(mod)) unwinding.add(event);
  };
  window.addEventListener('keydown', onKeyCapture, true);

  const onKeyDown = (event) => {
    // ⚠ ⌘/⌃ chords belong to the browser: ⌘+ and ⌘- are its own page zoom and ⌘0 resets
    // it. Shift is deliberately not in the list — `+` is a shifted key on a US layout.
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (unwinding.has(event)) return;
    if (dialogOwnsKeys(event)) return;
    // Another surface already took this key (`tools.js` closes its menu on Escape and marks
    // it), so it is not also ours.
    if (event.defaultPrevented) return;
    const target = event.target;
    if (target instanceof HTMLElement
      && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) {
      return;
    }
    if (session.trigger) {
      // A menu is open and focus has wandered out of it: Escape closes it, nothing more.
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu(true);
      }
      return;
    }
    const run = keys.get(event.key);
    if (!run) return;
    event.preventDefault();
    run();
  };
  window.addEventListener('keydown', onKeyDown);

  const onTitleEvent = (event) => {
    const title = event && event.detail && event.detail.title;
    if (title) session.setTitle(String(title));
  };
  window.addEventListener('velm:boardtitle', onTitleEvent);

  session.unmount = () => {
    if (!session.live) return;
    session.live = false;
    closeMenu(false);
    bar.remove();
    view.remove();
    menu.remove();
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keydown', onKeyCapture, true);
    if (session.offBoot) session.offBoot();
    window.removeEventListener('velm:boardtitle', onTitleEvent);
    window.removeEventListener('resize', onResize);
    document.removeEventListener('pointerdown', onOutside, true);
    // The rAF poll stops on its own through `session.live`; a `setTimeout` chain does not.
    if (session.syncTimer) window.clearTimeout(session.syncTimer);
    if (mounted === session) mounted = null;
  };
  mounted = session;

  if (canRead) {
    let shown = '';
    const poll = () => {
      if (!session.live) return;
      let report = 'none';
      try {
        report = mod.camera_report();
      } catch (error) {
        // A poisoned module throws from every export; the readout keeps its last figure.
        return;
      }
      // `"none"` before the board boots, `"busy"` while a frame holds the viewer borrowed.
      // Both keep the last reading: a percentage that flickers to a dash for one frame in the
      // middle of a pinch is worse than one that is a frame stale.
      if (report !== 'none' && report !== 'busy') {
        if (!ready) {
          ready = true;
          for (const control of allControls) control.disabled = false;
          for (const node of extras.querySelectorAll('.velm-chrome-btn')) node.disabled = false;
        }
        syncView();
        // `"<device zoom> <cx> <cy> <css zoom>"`. The fourth field is the zoom a person reads —
        // world units per CSS pixel, Miro's 100% = 1 — where the first counts device pixels and
        // reads 200% at Miro's 100% on a Retina screen. A build without it still shows the
        // first rather than nothing.
        const fields = report.split(' ');
        const zoom = Number.parseFloat(fields.length > 3 ? fields[3] : fields[0]);
        if (Number.isFinite(zoom)) {
          currentZoom = zoom;
          const text = percent(zoom);
          // Written only on a change: a pan moves the camera sixty times a second and leaves
          // the zoom alone.
          if (text !== shown) {
            shown = text;
            readout.textContent = text;
          }
        }
      }
      // ⚠ This adds a callback to a frame the page was already going to run: `schedule_frame`
      // in `lib.rs` chains `requestAnimationFrame` for the life of the page, so the poll wakes
      // nothing that was asleep — and rAF stops on its own when the tab is hidden.
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
  }

  // The board said it cannot open (`viewer.js`'s `velm:boot`; `status.js` shows why): nothing
  // will connect, and the zoom controls have no board to move, so they go rather than sit
  // there enabled over an error card.
  let bootFailed = false;
  const onBoot = (event) => {
    const detail = event && event.detail;
    if (!detail || detail.state !== 'failed' || !session.live) return;
    bootFailed = true;
    closeMenu(false);
    view.hidden = true;
  };
  window.addEventListener('velm:boot', onBoot);
  session.offBoot = () => window.removeEventListener('velm:boot', onBoot);

  if (connection) {
    // ⚠ **A timer, not `requestAnimationFrame`, and the difference is the whole point.** rAF
    // stops when the tab is hidden — which is exactly when a board falls behind and exactly
    // what this exists to report.
    let shownState = '';
    // ⚠ **`starting` has to time out, or a board that never loads says "Connecting" for
    // ever.** Forty-five seconds clears a cold start over a bad link (941ms measured on
    // loopback); being early would put a red word on a page that is about to work, and the
    // status card carries the real sentence the whole time. It recovers either way.
    const STARTING_PATIENCE_MS = 45000;
    let waitingSince = Date.now();
    const words = () => {
      if (bootFailed) return { state: 'offline', word: 'Did not load' };
      const line = mod.sync_status();
      // A static page with no server behind it. Nothing is wrong and nothing will ever be
      // reported, so the indicator removes itself rather than sitting there grey.
      if (line === 'off') return null;
      // ⚠ Not the same as `off`: this bar is built before `boot` finishes, so every board
      // reads as having no viewer for the first tick or two.
      if (line === 'starting') {
        return Date.now() - waitingSince > STARTING_PATIENCE_MS
          ? { state: 'offline', word: 'Did not load' }
          : { state: 'connecting', word: 'Connecting' };
      }
      waitingSince = Date.now();
      // `busy`: a frame holds the viewer borrowed. Keep the last reading.
      if (line === 'busy') return undefined;
      if (line.startsWith('live')) return { state: 'live', word: 'Live' };
      if (line.startsWith('connecting')) return { state: 'connecting', word: 'Connecting' };
      if (line.startsWith('offline')) return { state: 'offline', word: 'Not connected' };
      if (line.startsWith('retrying')) return { state: 'trouble', word: 'Reconnecting' };
      return { state: 'trouble', word: 'Unknown' };
    };
    const show = (state, word, title) => {
      connection.dataset.state = state;
      // `textContent` on a fresh span, never `innerHTML`: the sentence after the state comes
      // off the wire.
      connection.textContent = '';
      const span = document.createElement('span');
      span.className = 'velm-chrome-sync-word';
      span.textContent = word;
      connection.append(span);
      connection.title = title;
    };
    const tick = () => {
      if (!session.live) return;
      // ⚠ **Guarded whole.** A throw from `mod.sync_status()` used to propagate past the
      // reschedule, freezing the badge on its last state — "Live" on a dead connection for the
      // life of the tab. `panic = "abort"` poisons a wasm module, so every export throws after
      // the first: the case where the page is most broken is the one this must still say.
      let next;
      try {
        next = words();
      } catch (error) {
        show('offline', 'Stopped', String(error));
        shownState = 'stopped';
        return;
      }
      if (next === null) {
        connection.remove();
        // An island holding nothing is an empty pill over the board.
        if (!bar.childElementCount) bar.remove();
        return;
      }
      if (next && next.state + next.word !== shownState) {
        shownState = next.state + next.word;
        let detail = '';
        try {
          detail = mod.sync_status();
        } catch (error) {
          detail = String(error);
        }
        show(next.state, next.word, detail);
      }
      session.syncTimer = window.setTimeout(tick, 1000);
    };
    // ⚠ **Scheduled, not called**: a throw on a first tick run before the islands are in the
    // document meant no islands at all.
    session.syncTimer = window.setTimeout(tick, 0);
  }

  // After the canvas, with no `z-index`: a positioned element paints above the static canvas
  // on DOM order alone, and the page's own fixed panels declared later — the status card, the
  // board list — paint above these. The menu carries a layer of its own, because it must
  // cover every other surface while it is open.
  canvas.insertAdjacentElement('afterend', bar);
  bar.insertAdjacentElement('afterend', view);
  view.insertAdjacentElement('afterend', menu);
  if (!view.childElementCount) view.remove();
  if (!bar.childElementCount) bar.remove();
  return bar;
}
