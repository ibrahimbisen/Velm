// Finding a word on the board, from a browser tab.
//
// `crates/vellum-web/src/find.rs` is a finished feature — an inverted index over every label
// on the board, two matching passes, a ranked total order, and a `focus_match` that puts a
// result on screen — and **nothing on the page called it.** Its own module note warns about
// exactly this: *"uncalled code is this repository's signature defect ... treat a search finds
// nothing report as a wiring problem in this file before suspecting the index."* This file is
// the wiring, and it is the first caller either of those exports has ever had.
//
// Read `chrome.js` first. This one deliberately repeats its shape — the `mountX(mod, options)`
// signature, the idempotent unmount, the container that is `pointer-events: none` with the
// interactive parts taking it back, the 44px touch targets, `:hover` behind `@media (hover:
// hover)`, icons drawn as geometry rather than typed as characters, and `textContent` in every
// place a string somebody else wrote reaches the DOM.
//
// # ⚠ `partial` is not decoration
//
// `find()` answers `{matches, indexed, partial}`. `partial` is `true` when the board is past
// `MAX_INDEXED_ITEMS` and only the first `indexed` items were indexed at all — so a caller
// that drops the flag is showing an incomplete answer as though it were complete, which is
// precisely what the cap exists to make *visible* rather than to hide. It is surfaced here as
// a **sentence naming the number**, not as a colour: `docs/05` §6 forbids colour as the only
// carrier of meaning, and "some of your board was not searched" is not a thing a tint can say.
//
// # ⚠ Nothing here is a gesture the viewer cannot answer
//
// Every control gates on the module actually exporting the function behind it, and the two
// exports are gated **separately** even though they land in the same crate — `chrome.js` does
// the same for `zoom_by` and `fit_board`, and for the same reason: a build with `find` and no
// `focus_match` can still list what is on the board, which is worth having, and its rows say
// in a tooltip which function is missing rather than doing nothing when pressed.
//
// The **keys** are gated by the same test. A build that cannot search must leave `⌘F` to the
// browser's own find bar: swallowing it and offering nothing is strictly worse than not
// binding it, because it takes away a working feature to replace it with a promise.
//
// # ⚠ Two collisions with the modules already on the page, both handled here
//
//   - **Escape.** `chrome.js` binds it to *leave the board*. An Escape meant to close this
//     panel must not navigate the reader off the page, so this listens in the **capture**
//     phase and calls `stopPropagation` **only while the panel is open** — `tools.js` reached
//     the same arrangement for its menus. It also stands down when `defaultPrevented` is
//     already set, which is what makes the two of them a ladder rather than a race: whichever
//     surface claimed the key first keeps it.
//   - **Placement.** `chrome.js` owns the top-left, `inspect.js`'s toggle the top-right, its
//     panel the right side, and `tools.js`'s palette the left. This **joins the top-right
//     row**, immediately left of `inspect.js`'s toggle, and the panel drops from that corner.
//     Every edge is measured from those surfaces' live `getBoundingClientRect()` and never
//     from a constant. A panel underneath another panel is a field you can type into and
//     cannot see, and the desktop shipped that once — a selection bar behind the tool column.
//
// # ⚠ Debounced, and the number is stated
//
// A search per character is fine on the reference board's 1,306 items and is not fine at the
// 20,000 the index is bounded at, where it is 20,000 documents scored per keystroke on the
// frame thread. `SEARCH_DEBOUNCE_MS` is 180: past a fast typist's ~120-160ms between
// characters, so a burst of typing collapses into one search, and under the ~200ms at which a
// response stops reading as immediate. Enter **flushes** it rather than waiting, so typing a
// word and pressing Enter straight away searches for the word that was typed and not for its
// first six letters.
//
// # As the desktop's find bar behaves
//
// A settled query shows its first match and Enter steps on from it (`actions.rs` `find`), and
// showing a match **selects** it (`show_match`), so the next key acts on what was found. A
// board opened from a search across boards (`?find=<query>&item=<document id>`, which
// `search.js` builds) opens this bar on that query with the item's row marked; `viewer.js` has
// already put the item itself on screen.
//
// # Colours are the page's, not the theme's
//
// `#22282C`, `#656D73`, `#E2E7EA`, `#00A38C` are `index.html`'s and `chrome.js`'s own tokens,
// for the reason `chrome.js` gives: this design draws its structure with hairlines, and two
// nearly-identical hairlines on one screen read as a mistake rather than as a system. Light
// only, no `prefers-color-scheme` block — the page it lives in has none.

import { ICONS, svg } from './icons.js';

const STYLE_ID = 'velm-find-style';
const CONTAINER_CLASS = 'velm-find';

/// The gap between a floating surface and whatever it is keeping clear of. `tools.js`'s
/// number, because the two are measured against the same three surfaces and a find panel
/// eight pixels off a palette that a selection bar clears by six reads as a mistake.
const GAP = 8;

/// How long the field rests before a query is sent. See the header: 180ms is past the
/// interval between two characters of fast typing and under the point where a response stops
/// feeling immediate.
const SEARCH_DEBOUNCE_MS = 180;

/// The panel's preferred width, and the width below which it stops being usable.
///
/// The row is a field plus a count plus three 44px controls, so `MIN_PANEL_WIDTH` is the
/// point at which the field itself has nothing left. `place()` narrows the panel to whatever
/// span is free between the surfaces beside it and refuses to go under this — below it the
/// panel overlaps rather than shrinking, because a field two characters wide is not a
/// smaller version of this feature, it is a broken one.
const PANEL_WIDTH = 360;
const MIN_PANEL_WIDTH = 244;

/// The shortest the panel is ever squeezed vertically. Under this the list holds no rows and
/// the panel is a header with a scrollbar.
const MIN_PANEL_HEIGHT = 160;

/// A defensive ceiling on one excerpt.
///
/// `find.rs` windows an excerpt with `vellum_search::Snippet` and caps a label at
/// `MAX_LABEL_CHARS` (1,024 **characters**, its own note is emphatic about that), so this
/// should never bind. It is here because the string has crossed a JSON boundary from a
/// document somebody else wrote, and a row is cheaper to clip than a layout is to recover.
///
/// ⚠ Clipped by **code point**, via `Array.from`, never by `String.slice`. A JS string is
/// UTF-16 and `slice` will cut a surrogate pair in half — the same class of mistake as the
/// byte-slicing that aborted the desktop app on an Alibaba title written in Chinese.
const MAX_EXCERPT_CHARS = 300;

/// How long the field rests before **All boards** asks the server. Longer than the board's own
/// 180ms: each settled query is a request that reads every board's index on the server, and a
/// word typed at speed should be one request, not four.
const ALL_DEBOUNCE_MS = 300;

/// The surfaces currently on the page, so a second `mountFind` can take the first down.
///
/// ⚠ Idempotent for `chrome.js`'s reason and with its stakes: this file installs a window
/// keydown listener, a resize listener and a rAF poll, so a second mount without this leaves
/// the first one's `⌘F` opening a panel that has left the document.
let mounted = null;

const CSS = `
/* Every colour, size and radius here is a var(--velm-*) from tokens.css, the one file in
   web/ that spells a colour: the same island as chrome.js, tools.js and inspect.js, in light
   and dark, in the host app's accent. */
.velm-find {
  position: fixed;
  /* Overwritten by place() on the first pass, which runs synchronously at mount. These are
     what is drawn if it is ever skipped: the top-right row, one island and one gap clear of
     inspect.js's toggle.
     ⚠ A right anchor here and a left one from place(), never both at once — a fixed box
     given both stretches between them instead of sitting at its own width, so place()
     writes right:auto before the first left it writes. */
  top: max(var(--velm-inset), env(safe-area-inset-top));
  right: calc(max(var(--velm-inset), env(safe-area-inset-right)) + var(--velm-control) + 2 * var(--velm-island-pad) + 8px);
  display: flex;
  /* ⚠ The whole reason this can sit over the board at all. Taken back by the toggle, the
     panel and — explicitly, see below — the results list. */
  pointer-events: none;
  color: var(--velm-text);
  font: var(--velm-weight-regular) var(--velm-size-body)/var(--velm-leading) var(--velm-font-sans);
  -webkit-font-smoothing: antialiased;
  -webkit-user-select: none;
  user-select: none;
}

/* The toggle: an island holding one control — inspect.js's toggle, rule for rule. The inset
   shadows repaint the island's padding over the wash, so hover tints only the inner square,
   at the inner radius. Without this control there is no find on a tablet at all: ⌘F needs a
   keyboard. */
.velm-find-toggle {
  pointer-events: auto;
  appearance: none;
  -webkit-appearance: none;
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: calc(var(--velm-control) + 2 * var(--velm-island-pad));
  height: calc(var(--velm-control) + 2 * var(--velm-island-pad));
  padding: 0;
  margin: 0;
  border: 0;
  border-radius: var(--velm-radius-lg);
  background: var(--velm-float);
  --velm-find-wash: transparent;
  box-shadow:
    inset 0 1px 0 var(--velm-highlight),
    inset 0 0 0 var(--velm-island-pad) var(--velm-float),
    inset 0 0 0 999px var(--velm-find-wash),
    0 0 0 1px var(--velm-edge),
    var(--velm-shadow-float);
  color: var(--velm-text-secondary);
  cursor: default;
  transition-property: box-shadow, color;
  transition-duration: var(--velm-duration-fast);
  transition-timing-function: var(--velm-ease-out);
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
}
@media (hover: hover) {
  .velm-find-toggle:hover:not([disabled]) { --velm-find-wash: var(--velm-hover); color: var(--velm-text); }
}
.velm-find-toggle:active:not([disabled]) { --velm-find-wash: var(--velm-pressed); }
.velm-find-toggle:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: 2px; }
.velm-find-toggle[disabled] { color: var(--velm-text-dim); }
.velm-find-toggle svg { display: block; width: var(--velm-icon); height: var(--velm-icon); }

.velm-find-panel {
  pointer-events: auto;
  box-sizing: border-box;
  width: min(${PANEL_WIDTH}px, calc(100vw - 2 * var(--velm-inset)));
  /* place() writes the exact figures; this is the fallback if it never runs. */
  max-height: calc(100vh - 96px);
  /* ⚠ A column, so the list scrolls and the field does not. Scrolling the *panel* puts the
     field off the top of the screen on a long result list — which is the one control the
     reader needs while they are reading the list. */
  display: flex;
  flex-direction: column;
  border-radius: var(--velm-radius-lg);
  background: var(--velm-float);
  box-shadow: 0 0 0 1px var(--velm-edge), inset 0 1px 0 var(--velm-highlight),
    var(--velm-shadow-menu);
  animation: velm-find-in var(--velm-duration) var(--velm-ease-out);
}
@keyframes velm-find-in { from { opacity: 0; translate: 0 -4px; } }
.velm-find-panel[hidden], .velm-find-toggle[hidden] { display: none; }

.velm-find-row {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--velm-island-gap);
  padding: var(--velm-island-pad);
}

.velm-find-input {
  flex: 1 1 auto;
  min-width: 0;
  box-sizing: border-box;
  height: var(--velm-control);
  margin-right: var(--velm-space-1);
  padding: 0 var(--velm-space-2);
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: var(--velm-field);
  color: var(--velm-text);
  font: var(--velm-size-body)/1.4 var(--velm-font-sans);
  /* The container turns selection off for the chrome around it; a field is text. */
  -webkit-user-select: text;
  user-select: text;
}
/* ⚠ **16px under a finger, and it is not a taste decision.** iOS zooms the whole page in
   when a field with a font under 16px takes focus: a find bar that magnifies the board every
   time it is used has taken the board away to show you a text box. A mouse gets the 13px the
   rest of the interface uses. */
@media (pointer: coarse) {
  .velm-find-input { font-size: 16px; }
}
@supports (-webkit-touch-callout: none) {
  .velm-find-input { font-size: 16px; }
}
.velm-find-input:focus { outline: 2px solid var(--velm-focus); outline-offset: -2px; }
.velm-find-input::placeholder { color: var(--velm-text-dim); }

.velm-find-count {
  flex: none;
  padding: 0 var(--velm-space-1);
  /* §3: monospace and tabular figures for anything numeric, so "9 of 12" and "10 of 12" do
     not shuffle the buttons beside them. */
  font: var(--velm-size-meta)/1.4 var(--velm-font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--velm-text-muted);
  white-space: nowrap;
}

.velm-find-btn {
  pointer-events: auto;
  appearance: none;
  -webkit-appearance: none;
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: var(--velm-control);
  height: var(--velm-control);
  /* ⚠ The controls never give. A narrow window has to take the difference out of something,
     and min-width 0 on the field makes the field the only candidate. */
  flex: none;
  padding: 0;
  margin: 0;
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: transparent;
  color: var(--velm-text-secondary);
  font: inherit;
  cursor: default;
  transition: background-color var(--velm-duration-fast) var(--velm-ease-out),
    color var(--velm-duration-fast) var(--velm-ease-out);
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
}
@media (hover: hover) {
  .velm-find-btn:hover:not([disabled]) { background: var(--velm-hover); color: var(--velm-text); }
}
.velm-find-btn:active:not([disabled]) { background: var(--velm-pressed); }
.velm-find-btn:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: -2px; }
.velm-find-btn[disabled] { color: var(--velm-text-dim); }
.velm-find-btn svg { display: block; width: var(--velm-icon); height: var(--velm-icon); }

/* ⚠ **The board was searched in part, and this is the sentence that says so.** Amber
   reinforces it; the words carry it. §6 is explicit that colour is never the only carrier of
   a meaning. */
.velm-find-partial {
  flex: none;
  margin: 0 var(--velm-space-2) var(--velm-space-2);
  padding: 6px var(--velm-space-2);
  border-radius: var(--velm-radius-sm);
  background: var(--velm-warning-soft);
  font-size: var(--velm-size-meta);
  line-height: 1.45;
  color: var(--velm-warning-text);
}
/* A transient sentence: a refusal, or a module that stopped answering. Separate from the
   partial notice on purpose — one is a standing property of the board and the other is a
   thing that just happened. */
.velm-find-note {
  flex: none;
  margin: 0;
  padding: 0 var(--velm-space-3) var(--velm-space-2);
  font-size: var(--velm-size-meta);
  line-height: 1.45;
  color: var(--velm-text-muted);
}
.velm-find-partial[hidden], .velm-find-note[hidden] { display: none; }

.velm-find-list {
  /* ⚠ Explicitly, and this is the line the container's own pointer-events: none is written
     against: a list that cannot be touched cannot be scrolled. */
  pointer-events: auto;
  /* min-height: 0 is what lets a flex child shrink below its content and scroll. */
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  /* Stops a flick that reaches the end of the list carrying on into the page. */
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  scrollbar-width: thin;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: var(--velm-island-pad);
  border-top: 1px solid var(--velm-border);
}
.velm-find-list[hidden] { display: none; }

.velm-find-item {
  appearance: none;
  -webkit-appearance: none;
  display: block;
  flex: none;
  box-sizing: border-box;
  width: 100%;
  /* A row is two lines of text and a finger has to land on it. */
  min-height: var(--velm-control);
  padding: 6px var(--velm-space-2);
  border: 0;
  border-radius: var(--velm-radius-sm);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: default;
  transition: background-color var(--velm-duration-fast) var(--velm-ease-out);
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
}
@media (hover: hover) {
  .velm-find-item:hover:not([disabled]) { background: var(--velm-hover); }
}
.velm-find-item:active:not([disabled]) { background: var(--velm-pressed); }
.velm-find-item:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: -2px; }
/* The current match. The accent is what "you are here" means everywhere else in Velm — and
   the row is *also* the only one carrying aria-current, so a reader who cannot see the tint
   is told the same thing. */
.velm-find-item[aria-current='true'] { background: var(--velm-selected); }
@media (hover: hover) {
  .velm-find-item[aria-current='true']:hover { background: var(--velm-accent-strong); }
}

.velm-find-where {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--velm-size-meta);
  color: var(--velm-text-muted);
}
.velm-find-item[aria-current='true'] .velm-find-where { color: var(--velm-accent-text); }
.velm-find-excerpt {
  display: block;
  /* Two lines, then ellipsed. A four-line excerpt makes one row taller than the three rows
     under it and the list stops reading as a list. */
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: var(--velm-size-body);
  color: var(--velm-text);
}
.velm-find-empty {
  padding: var(--velm-space-3);
  font-size: var(--velm-size-meta);
  color: var(--velm-text-muted);
  text-align: center;
}
`;

/* The scope switch, *This board* / *All boards*, shown only where a server can search every
   board. Its own sheet (VG's logic, VH's to restyle freely): tokens only. The rows of an All
   boards answer are search.js's, styled by its own sheet. */
const SCOPE_STYLE_ID = 'velm-find-scope-style';
const SCOPE_CSS = `
.velm-find-scope {
  pointer-events: auto;
  flex: none;
  display: flex;
  gap: 2px;
  margin: 0 var(--velm-space-2) var(--velm-space-2);
  padding: 2px;
  border-radius: var(--velm-radius-sm);
  background: var(--velm-field);
}
.velm-find-scope[hidden] { display: none; }
.velm-find-scope-btn {
  appearance: none;
  -webkit-appearance: none;
  flex: 1 1 0;
  min-height: 28px;
  margin: 0;
  padding: 0 var(--velm-space-2);
  border: 0;
  border-radius: var(--velm-radius-xs);
  background: transparent;
  color: var(--velm-text-secondary);
  font: inherit;
  font-size: var(--velm-size-meta);
  cursor: default;
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
}
@media (hover: hover) {
  .velm-find-scope-btn:hover:not([aria-checked='true']) { color: var(--velm-text); }
}
.velm-find-scope-btn[aria-checked='true'] {
  background: var(--velm-surface-raised);
  color: var(--velm-text);
  box-shadow: 0 0 0 1px var(--velm-border);
}
.velm-find-scope-btn:focus-visible { outline: 2px solid var(--velm-focus); outline-offset: -2px; }
`;

// Icons: line drawings on a 20 grid, 1.5px stroke, square caps — drawn as a set, exactly as
// `chrome.js` and `tools.js` draw theirs.
//
// ⚠ Geometry, never a character. `CLAUDE.md` trap 10: a glyph outside the bundled face draws
// tofu, and the desktop app has paid for this three times — `↗`, `▶` and `ⓘ` are all drawn
// there for the same reason. There is no `🔍` and no `×` in this file.

/// The name each verb is exported under, in the order they are tried.
///
/// ⚠ One table rather than a spelling scattered through the file, which is `tools.js`'s own
/// arrangement and its reason: the editing exports landed as `velm_undo` where the contract
/// said `undo`, and guessing either way produces a build where every control is disabled and
/// the function behind it exists. `find` and `focus_match` are unprefixed in `lib.rs` today;
/// the prefixed spellings cost two array entries and remove the guess.
///
/// The **first** name is canonical — it is what a tooltip names when nothing matches, so a
/// reader is told which function to write rather than which of two spellings was tried.
const EXPORTS = {
  find: ['find', 'velm_find'],
  focus_match: ['focus_match', 'velm_focus_match'],
  select_match: ['velm_select_match'],
  scene_of: ['velm_scene_of'],
};

/** A document id as `search.js` and the URL carry it: `42@7`. */
const ITEM_ID = /^\d+@\d+$/;

/** The server's bound on a query (`velmd` `search.rs`), and so the longest one a link carries. */
const MAX_ARRIVAL_CHARS = 256;

/** The name this module actually exports for a verb, or `null`. */
/**
 * Whether a dialog owns the keyboard: the key comes from inside a `<dialog>` (Export…,
 * History…, Import from Miro…), or one is open modally. `chrome.js` and `tools.js` ask the
 * same question with the same words.
 */
function dialogOwnsKeys(event) {
  const target = event && event.target;
  if (target && typeof target.closest === 'function' && target.closest('dialog')) return true;
  const doc = (target && target.ownerDocument) || (typeof document !== 'undefined' ? document : null);
  if (!doc) return false;
  try {
    return Boolean(doc.querySelector('dialog:modal'));
  } catch {
    return Boolean(doc.querySelector('dialog[open]'));
  }
}

function bound(mod, name) {
  for (const candidate of EXPORTS[name] || [name]) {
    if (mod && typeof mod[candidate] === 'function') return candidate;
  }
  return null;
}

// ⚠ The icons are `vellum_ui::icon`'s, through the generated `icons.js`, and not this
// file's own. Three modules on this page each hand-wrote the same set and the three
// disagreed; `crates/vellum-ui/examples/web-icons.rs` says what that cost and how to
// regenerate. Nothing here draws an icon of its own.

function ensureStyle(doc) {
  for (const [id, css] of [[STYLE_ID, CSS], [SCOPE_STYLE_ID, SCOPE_CSS]]) {
    if (doc.getElementById(id)) continue;
    const style = doc.createElement('style');
    style.id = id;
    style.textContent = css;
    doc.head.append(style);
  }
}

function el(doc, tag, className) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  return node;
}

/**
 * Clip a string to `MAX_EXCERPT_CHARS` **code points**.
 *
 * See the constant. `String.prototype.slice` counts UTF-16 code units and will cut a
 * surrogate pair in half, which is the JS spelling of the byte-slicing that aborted the
 * desktop app on a real board.
 */
function clip(text) {
  const points = Array.from(text);
  if (points.length <= MAX_EXCERPT_CHARS) return text;
  return points.slice(0, MAX_EXCERPT_CHARS).join('') + '…';
}

/**
 * The answer from `find()`, validated.
 *
 * Exported because it is the whole of this file that is pure, and because every field here
 * has crossed a JSON boundary: a match whose `item` is not a number is a `focus_match` call
 * that cannot work, and a `where` that is not a string is a `textContent` write of the word
 * `undefined` onto a row.
 *
 * ⚠ **`item` is a scene id and scene ids are safe as JSON numbers**, which is worth stating
 * because `ItemId` is a `u64` and a `u64` in general is not. `Projection::add` assigns them
 * from a monotonic counter (`next_id += 1`), so a board would need 2^53 items before one
 * lost precision — and `focus_match(item: f64)` takes a `f64` on the Rust side, so the
 * round trip through a JS number is the contract rather than an accident of this file.
 *
 * Answers `null` for anything that is not a search result at all, which the caller reports
 * rather than showing as an empty board.
 */
export function parseAnswer(text) {
  if (typeof text !== 'string' || !text) return null;
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.matches)) return null;
  const matches = [];
  for (const hit of raw.matches) {
    if (!hit || typeof hit !== 'object') continue;
    const item = Number(hit.item);
    // Non-negative and integral: `focus_match` refuses a negative or a non-finite one, and a
    // fractional id is not an id at all. Dropping the row is better than drawing one whose
    // press cannot do anything.
    if (!Number.isFinite(item) || item < 0 || !Number.isInteger(item)) continue;
    matches.push({
      item,
      where: typeof hit.where === 'string' ? hit.where : '',
      excerpt: typeof hit.excerpt === 'string' ? clip(hit.excerpt) : '',
    });
  }
  const indexed = Number(raw.indexed);
  return {
    matches,
    indexed: Number.isFinite(indexed) && indexed >= 0 ? Math.floor(indexed) : 0,
    // ⚠ Strictly `true`, never truthy. A missing key means an older wasm that does not report
    // the cap at all, and reading that as "partial" would put a permanent warning under every
    // search on every board — an alarm that is always on is one nobody reads.
    partial: raw.partial === true,
  };
}

/**
 * The sentence shown when the index did not cover the whole board.
 *
 * Pure, and exported, so the words can be asserted without a DOM. They are words rather than
 * a colour on purpose — see the header.
 */
export function partialSentence(indexed) {
  const items = Number.isFinite(indexed) && indexed > 0 ? indexed.toLocaleString() : 'some';
  return `This board is larger than the search index: only ${items} items were searched, `
    + 'so there may be more matches than are listed here.';
}

/** `"3 of 12"` while stepping, `"12 matches"` before, `"No matches"` for nothing. */
export function countLabel(total, current) {
  if (total === 0) return 'No matches';
  if (current >= 0 && current < total) return `${current + 1} of ${total}`;
  return total === 1 ? '1 match' : `${total} matches`;
}

/**
 * What a board was opened to show: `?find=<query>&item=<document id>`, which a search across
 * boards (`search.js`, in the library) puts on the board's address — `{ find, item }`, either
 * one `null`, or `null` for neither.
 *
 * The item is kept only when it is a document id, and the query is cut to the server's own
 * bound by code point — both have come in through a URL anybody can type.
 */
export function arrivalFrom(location) {
  if (!location || typeof location.href !== 'string') return null;
  let params;
  try {
    params = new URL(location.href).searchParams;
  } catch {
    return null;
  }
  return arrivalOf({ find: params.get('find'), item: params.get('item') });
}

/**
 * The same, from a message rather than an address: `velm:reveal {item, find}`, which the shell
 * sends a board tab that is already open when a search hit names it (VA). The rules are the
 * address's, because a message is no more trusted than a URL: a document id or no item, and
 * the words cut to the server's bound. Anything that is not a string counts as missing.
 */
export function arrivalOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = typeof raw.find === 'string' ? raw.find : '';
  const find = Array.from(text.trim()).slice(0, MAX_ARRIVAL_CHARS).join('').trim();
  const id = typeof raw.item === 'string' ? raw.item.trim() : '';
  const item = ITEM_ID.test(id) ? id : null;
  if (!find && !item) return null;
  return { find: find || null, item };
}

/**
 * Where **All boards** searches — `{ base, board, token }` — or `null` when no server can search
 * every board from this page. `apiBase` is `viewer.js`'s: the API root with no trailing slash,
 * `''` when the API is this page's own origin, which only means a server when the page has a
 * `?board=` (a static development board has neither). The board and the token are read from the
 * page's address when not given: a standalone page's `?token=` is its sign-in, and in a host the
 * address carries none, because `embed.js` authorises every request itself.
 */
export function allBoardsTarget({ apiBase, boardId = null, token = null, location = null } = {}) {
  if (typeof apiBase !== 'string' || !location || typeof location.href !== 'string') return null;
  let params;
  try {
    params = new URL(location.href).searchParams;
  } catch {
    return null;
  }
  const board = boardId || params.get('board') || null;
  let base;
  try {
    if (apiBase.trim()) {
      const url = new URL(apiBase.trim(), location.href);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      url.search = '';
      url.hash = '';
      if (!url.pathname.endsWith('/')) url.pathname += '/';
      base = url.href;
    } else if (board) {
      base = new URL('/', location.href).href;
    } else {
      return null;
    }
  } catch {
    return null;
  }
  return { base, board, token: token || params.get('token') || null };
}

/** Take down whatever `mountFind` last put on the page. Safe to call twice. */
export function unmountFind() {
  if (mounted) mounted.unmount();
}

/**
 * Mount the find bar and wire it to the wasm module.
 *
 * `mod` is the module namespace object — the same one `index.html` holds as `velm`.
 *
 * Options:
 *   - `canvas`    the board's canvas, for insertion order. Required.
 *   - `document`  the document to build in. Defaults to the canvas's own, and exists so a
 *                 fixture can drive this file without a browser — `tools.js`'s arrangement,
 *                 and the reason its own A/B could be written at all.
 *   - `open`      whether to open the panel at mount. Defaults to `false`.
 *   - `apiBase`   `viewer.js`'s API root (`''` for this page's origin). With it, and a server
 *                 behind it, the panel offers **All boards** (`GET /api/v1/search`).
 *   - `boardId`, `token`  this board and the standalone sign-in; read from the address when
 *                 not given. In a host the token is `null` and `embed.js` adds it.
 *
 * Returns a handle — `{ container, toggle, panel, input, list, open, close, isOpen, search,
 * step, results, current, place, unmount }` — or `null` when there is no canvas. An object
 * rather than `mountChrome`'s single element because this mounts two surfaces and three
 * window listeners, and a caller that wants them gone should not have to know that.
 */
export function mountFind(mod, {
  canvas,
  document: docOption,
  open: openAtMount = false,
  apiBase,
  boardId = null,
  token = null,
} = {}) {
  if (!mod || !canvas) return null;
  const doc = docOption || canvas.ownerDocument;
  if (!doc) return null;
  const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  if (!win) return null;

  // ⚠ Idempotent. Without it a second call stacks a second panel **and** a second window
  // keydown listener, so one `⌘F` opens two panels and one Escape closes neither cleanly.
  unmountFind();
  ensureStyle(doc);

  // Gated separately, and both by name. See the header: a build with `find` and no
  // `focus_match` still lists what is on the board, which is worth having.
  const findName = bound(mod, 'find');
  const focusName = bound(mod, 'focus_match');
  const canFind = Boolean(findName);
  const canFocus = Boolean(focusName);
  // Optional, and nothing is disabled without them: a build without `velm_select_match` shows
  // a match without selecting it, and one without `velm_scene_of` cannot mark the row of the
  // item a board was opened on — it still opens on it.
  const selectName = bound(mod, 'select_match');
  const sceneName = bound(mod, 'scene_of');
  // Where *All boards* searches, or `null`: no server behind this page, no switch at all.
  const everywhere = allBoardsTarget({ apiBase, boardId, token, location: win.location });

  const container = el(doc, 'div', CONTAINER_CLASS);

  // ------------------------------------------------------------------ the closed state

  const toggle = el(doc, 'button', 'velm-find-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-label', 'Find on this board');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.innerHTML = svg(ICONS.find);
  if (canFind) {
    // The hint names the key as well as the verb, and it only ever appears under a mouse
    // pointer — which is the only kind of reader that has the key to press.
    toggle.title = 'Find on this board (⌘F)';
  } else {
    // ⚠ Drawn, disabled, and naming the export. Absent leaves the reader wondering whether
    // they mis-remembered; present and silent is worse than both.
    toggle.disabled = true;
    toggle.title = 'Find: this build has no find()';
  }

  // ------------------------------------------------------------------ the panel

  const panel = el(doc, 'div', 'velm-find-panel');
  // The `search` landmark, which is exactly what this is. Not a dialog: it is not modal, the
  // board underneath stays live, and announcing it as one would trap a screen reader in it.
  panel.setAttribute('role', 'search');
  panel.setAttribute('aria-label', 'Find on this board');
  panel.hidden = true;

  const row = el(doc, 'div', 'velm-find-row');

  const input = el(doc, 'input', 'velm-find-input');
  input.type = 'text';
  input.setAttribute('aria-label', 'Find on this board');
  input.placeholder = 'Find on this board';
  // A search keyboard on a tablet, and an Enter key that says what Enter does here.
  input.setAttribute('inputmode', 'search');
  input.setAttribute('enterkeyhint', 'search');
  // ⚠ All four off. Autocapitalise makes every query on iOS start with a capital, autocorrect
  // rewrites a part number into a word, and a spellcheck underline under a board's own
  // vocabulary says the board is misspelled.
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('autocorrect', 'off');
  input.setAttribute('autocapitalize', 'off');
  input.setAttribute('spellcheck', 'false');

  const count = el(doc, 'span', 'velm-find-count');
  // Announced: it changes when the reader asks it to and each change is the answer to what
  // they just did. Unlike `chrome.js`'s zoom readout, which changes sixty times a second and
  // is deliberately `off`.
  count.setAttribute('aria-live', 'polite');
  count.textContent = '';

  const partialNote = el(doc, 'p', 'velm-find-partial');
  // Announced once, because the text is written only on a change — so a reader is told the
  // board was searched in part the first time it happens and not again on every keystroke.
  partialNote.setAttribute('aria-live', 'polite');
  partialNote.hidden = true;

  const note = el(doc, 'p', 'velm-find-note');
  note.setAttribute('aria-live', 'polite');
  note.hidden = true;

  const list = el(doc, 'div', 'velm-find-list');
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', 'Matches');
  list.hidden = true;

  /**
   * A control that hands the keyboard back to the field.
   *
   * ⚠ **Recorded before the click, restored after it**, and both halves matter. A click moves
   * focus to the button on `pointerdown`, so asking afterwards always answers "the button" —
   * and refocusing unconditionally would raise the on-screen keyboard on a tablet every time
   * somebody taps *Next*, covering the board they had just been taken to. So the field only
   * gets the keyboard back if it already had it, which is the keyboard user's case and never
   * the touch user's.
   *
   * The invariant this buys: **while the panel is open and the reader is typing, the field
   * keeps the keyboard.** ⇧Enter still steps backwards after five presses of Next, and no
   * bare letter is left sitting on a focused button where `tools.js`'s palette would arm a
   * tool with it.
   */
  let keyboardWasInField = false;
  const keepsKeyboard = (node) => {
    node.addEventListener('pointerdown', () => {
      keyboardWasInField = doc.activeElement === input;
    });
    return node;
  };
  const restoreKeyboard = () => {
    if (keyboardWasInField && typeof input.focus === 'function') input.focus();
  };

  const iconButton = (label, hint, path, run, available, missing) => {
    const node = el(doc, 'button', 'velm-find-btn');
    node.type = 'button';
    node.setAttribute('aria-label', label);
    node.innerHTML = svg(path);
    if (available) {
      node.title = hint;
      node.addEventListener('click', () => { run(); restoreKeyboard(); });
      keepsKeyboard(node);
    } else {
      node.disabled = true;
      node.title = `${label}: this build has no ${missing}()`;
    }
    return node;
  };

  // ------------------------------------------------------------------ where to look

  // *This board* or *All boards*: a radio pair rather than a checkbox, because the two are two
  // places, and a reader should be able to tell which one a list of results came from.
  const scopes = el(doc, 'div', 'velm-find-scope');
  scopes.setAttribute('role', 'radiogroup');
  scopes.setAttribute('aria-label', 'Where to find');
  scopes.hidden = !everywhere;
  const scopeButton = (label, value) => {
    const node = el(doc, 'button', 'velm-find-scope-btn');
    node.type = 'button';
    node.textContent = label;
    node.setAttribute('role', 'radio');
    node.setAttribute('aria-checked', String(value === 'board'));
    node.addEventListener('click', () => {
      setScope(value);
      restoreKeyboard();
    });
    return keepsKeyboard(node);
  };
  const thisBoard = scopeButton('This board', 'board');
  const allBoards = scopeButton('All boards', 'all');
  scopes.append(thisBoard, allBoards);

  // ------------------------------------------------------------------ state

  const state = {
    /// `'board'` or `'all'`. See `setScope`.
    scope: 'board',
    /// The All boards answer: `{ query, results, ordered, searched, partial, busy, error,
    /// current }`, or `null` while this board is the scope.
    all: null,
    allTimer: 0,
    allController: null,
    live: true,
    open: false,
    /// The last query actually sent to `find()`, so Enter can tell "step through what is
    /// already there" from "the field has moved on and has to be searched first".
    searched: null,
    matches: [],
    indexed: 0,
    partial: false,
    /// -1 until the reader asks to be taken somewhere. See `runSearch`: typing does **not**
    /// move the camera.
    current: -1,
    timer: 0,
    /// Whether the placement poll is already running, so opening a panel that is open does
    /// not start a second chain.
    polling: false,
    /// Written only on a change, the rule `chrome.js` states for its zoom readout — these
    /// are style writes inside a rAF poll, and one per frame is a layout per frame.
    placedLeft: '',
    placedTop: '',
    placedWidth: '',
    placedHeight: '',
    shownPartial: '',
    shownNote: '',
  };

  const rows = [];
  /// The All boards rows, in the order they are drawn (grouped by board) — `state.all.ordered`
  /// holds the hits in the same order.
  const allButtons = [];

  const setNote = (text) => {
    if (text === state.shownNote) return;
    state.shownNote = text;
    note.textContent = text;
    note.hidden = !text;
  };

  const setPartial = (text) => {
    if (text === state.shownPartial) return;
    state.shownPartial = text;
    partialNote.textContent = text;
    partialNote.hidden = !text;
  };

  // ------------------------------------------------------------------ placement

  /** A surface's rectangle, when it is on the page and drawn. */
  const surface = (selector) => {
    const node = doc.querySelector(selector);
    if (!node || node.hidden) return null;
    if (typeof node.getBoundingClientRect !== 'function') return null;
    const rect = node.getBoundingClientRect();
    return rect && rect.width > 0 && rect.height > 0 ? rect : null;
  };

  const boxOf = (node) => (typeof node.getBoundingClientRect === 'function'
    ? node.getBoundingClientRect()
    : { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 });

  /**
   * Put the toggle in the top-right corner, and the panel where nothing else is.
   *
   * ⚠ **This shares the top band rather than sitting under it.** The toggle is drawn on the
   * same row as `inspect.js`'s, immediately to its left, and the panel drops from that
   * corner. Only one of the two children is ever visible — `open` hides the toggle and
   * `close` hides the panel — so right-aligning the *container* puts the toggle in the
   * corner when it is closed and lands the open panel's right edge in the same place.
   *
   * ⚠ **Every rectangle is read live and none is a constant.** The palette's width follows
   * the icon size and wraps into a second column on a short window; the properties panel is
   * `min(264px, 100vw - 24px)` and is not always up. A constant for any of them goes stale
   * silently, and what it produces is a field you can type into and cannot see.
   *
   * ⚠ **The panel narrows before it overlaps.** When the free span between the palette and
   * the properties panel is under `PANEL_WIDTH` the panel is squeezed into it rather than
   * pushed on top of one of them — down to `MIN_PANEL_WIDTH`, below which overlapping is the
   * better failure, because a field two characters wide is not a smaller find bar.
   */
  const place = () => {
    if (!state.live) return;
    const vw = win.innerWidth || 0;
    const vh = win.innerHeight || 0;
    if (!vw || !vh) return;

    const inspectToggle = surface('.velm-inspect-toggle');
    const chrome = surface('.velm-chrome');
    // ⚠ Taken from a neighbour's live top and not from `GAP`. Both top-band surfaces open at
    // `max(12px, env(safe-area-inset-top))`, which GAP is not, so a constant here sits four
    // pixels proud of the row it is meant to join — and lands wrong by the whole inset on a
    // notched device.
    let top = GAP;
    for (const rect of [inspectToggle, chrome]) {
      if (rect) {
        top = Math.round(rect.top);
        break;
      }
    }

    const nextHeight = `${Math.round(Math.max(MIN_PANEL_HEIGHT, vh - top - GAP))}px`;
    if (nextHeight !== state.placedHeight) {
      state.placedHeight = nextHeight;
      panel.style.maxHeight = nextHeight;
    }

    // Measured after the height is written and before the width is, so `shares` is asked
    // about the height the panel will actually have. The width barely moves the height — the
    // list is capped by `max-height` either way — which is what makes one pass enough.
    const own = boxOf(container);
    const height = own.height || 0;
    const shares = (rect) => Boolean(rect) && top < rect.bottom && top + height > rect.top;

    // ⚠ The inspect toggle is subtracted unconditionally, not through `shares`. It is on this
    // exact row by construction, and asking `shares` about it reads the container's height
    // from the frame *before* this one — which on the first pass is zero, and a zero height
    // shares nothing, so the two toggles would stack on the first frame and separate on the
    // second.
    let rightEdge = vw - GAP;
    if (inspectToggle) rightEdge = Math.min(rightEdge, inspectToggle.left - GAP);
    const properties = surface('.velm-inspect');
    if (shares(properties)) rightEdge = Math.min(rightEdge, properties.left - GAP);

    // `chrome.js`'s bar now shares this row, so it is a horizontal limit where it used to be
    // a vertical one. The palette still only matters when an open panel hangs down to it.
    let leftEdge = GAP;
    for (const rect of [chrome, surface('.velm-tools')]) {
      if (shares(rect)) leftEdge = Math.max(leftEdge, rect.right + GAP);
    }

    const span = Math.max(MIN_PANEL_WIDTH, rightEdge - leftEdge);
    const nextWidth = `${Math.round(span)}px`;
    if (nextWidth !== state.placedWidth) {
      state.placedWidth = nextWidth;
      panel.style.maxWidth = nextWidth;
    }

    const width = boxOf(container).width || 0;
    // Right-aligned, so the toggle keeps the corner and the panel grows leftwards from it.
    // `Math.max(leftEdge, …)` and not the right limit alone: on a narrow window the two
    // limits cross, and the left one wins — `tools.js`'s rule, for its reason. A surface
    // pushed off the right edge is unreachable; one that overlaps is still usable.
    const x = Math.max(leftEdge, rightEdge - width);

    const nextLeft = `${Math.round(x)}px`;
    const nextTop = `${Math.round(top)}px`;
    // See the CSS: the fallback anchors by `right`, and a fixed box holding both edges
    // stretches between them. Cleared on the one pass that first writes a `left`.
    if (state.placedLeft === '') container.style.right = 'auto';
    if (nextLeft !== state.placedLeft) {
      state.placedLeft = nextLeft;
      container.style.left = nextLeft;
    }
    if (nextTop !== state.placedTop) {
      state.placedTop = nextTop;
      container.style.top = nextTop;
    }
  };

  // ------------------------------------------------------------------ searching

  /**
   * Run the query, now.
   *
   * ⚠ **Guarded whole.** `panic = "abort"` poisons a wasm module, so once one export throws
   * every export throws — and the case where the page is most broken is the case where this
   * is least able to say so. `chrome.js` records the same trap on its sync indicator.
   */
  const runSearch = (query, { jump = true } = {}) => {
    if (!canFind) return;
    win.clearTimeout(state.timer);
    state.timer = 0;
    const trimmed = query.trim();
    if (!trimmed) {
      // Not sent. `find("")` answers an empty result on the Rust side before it looks at
      // anything, so this is not a correctness guard — it is one fewer crossing of the wasm
      // boundary on the most common keystroke there is, the one that clears the field.
      state.searched = '';
      state.matches = [];
      state.indexed = 0;
      state.partial = false;
      state.current = -1;
      setPartial('');
      setNote('');
      draw();
      return;
    }
    let answer;
    try {
      answer = parseAnswer(mod[findName](trimmed));
    } catch (error) {
      state.searched = trimmed;
      state.matches = [];
      state.current = -1;
      setPartial('');
      setNote(`Search stopped answering: ${String(error)}`);
      draw();
      return;
    }
    if (!answer) {
      state.searched = trimmed;
      state.matches = [];
      state.current = -1;
      setPartial('');
      setNote('Search did not answer with a result this page understands.');
      draw();
      return;
    }
    state.searched = trimmed;
    state.matches = answer.matches;
    state.indexed = answer.indexed;
    state.partial = answer.partial;
    state.current = -1;
    setPartial(answer.partial ? partialSentence(answer.indexed) : '');
    setNote('');
    draw();
    // ⚠ **A new query shows its first match, as the desktop does** (`actions.rs` `find`:
    // `FindEvent::Query` resets to the first match and calls `show_match`), so the readout says
    // "1 of 12" and Enter goes on to the second. Once per settled query rather than per
    // keystroke — the debounce above is what keeps that from being a camera move per letter.
    // `jump: false` is for the two callers that must not move the camera: a re-run after a
    // match vanished (which would otherwise chase the board in a loop) and a board opened on
    // an item, which is already on screen.
    if (jump && canFocus && state.matches.length) go(0, { rerun: false });
  };

  /** Search after `SEARCH_DEBOUNCE_MS` of quiet. See the header for the number. */
  const searchSoon = () => {
    if (state.scope === 'all') {
      searchAllSoon();
      return;
    }
    win.clearTimeout(state.timer);
    const query = input.value;
    // An emptied field answers immediately: there is nothing to send and nothing to wait
    // for, and a list that lingers for a fifth of a second after the field is cleared reads
    // as the clear not having worked.
    if (!query.trim()) {
      runSearch(query);
      return;
    }
    state.timer = win.setTimeout(() => {
      state.timer = 0;
      runSearch(input.value);
    }, SEARCH_DEBOUNCE_MS);
  };

  /**
   * Bring the field's contents up to date before acting on the results.
   *
   * ⚠ Enter must not step through the answer to a query the reader has already typed past.
   * Typing `coolant` and pressing Enter before the debounce fires would otherwise step
   * through the matches for `coolan` — or, on the first Enter, through nothing at all.
   */
  const flush = () => {
    const query = input.value.trim();
    if (state.timer || state.searched !== query) runSearch(input.value);
  };

  // ------------------------------------------------------------------ stepping

  /** Take the camera to match `index`, select it, and mark the row. */
  const go = (index, { rerun = true } = {}) => {
    if (!canFocus || !state.matches.length) return;
    const total = state.matches.length;
    // Wrapped, both ways: `((i % n) + n) % n` rather than `i % n`, because JS's remainder
    // keeps the sign and ⇧Enter on the first match would otherwise ask for -1.
    const next = ((index % total) + total) % total;
    const hit = state.matches[next];
    state.current = next;
    let landed = false;
    try {
      landed = mod[focusName](hit.item) !== false;
    } catch (error) {
      setNote(`Could not show that match: ${String(error)}`);
      mark();
      return;
    }
    if (!landed) {
      // ⚠ `focus_match` answers `false` when the projection no longer holds that id — the
      // board has moved under the results. A row that silently does nothing is the inert
      // control this house style forbids, so the query is re-run against the board as it is
      // now and the reader is told why the list changed.
      //
      // ⚠ **The sentence is written after the re-run, not before it.** `runSearch` clears the
      // transient note on its way out — which is right, a new answer is a new situation — so
      // setting it first is setting it and then deleting it in the same call.
      //
      // ⚠ `rerun: false` from a search's own first jump, and `jump: false` on the re-run:
      // `focus_match` also answers `false` while a frame holds the board, and a re-run that
      // jumped again would chase that answer round in a loop.
      const query = state.searched;
      if (!rerun) {
        mark();
        return;
      }
      if (query) runSearch(query, { jump: false });
      setNote('That object is no longer on the board. These results are from a moment ago, '
        + 'so they have been searched again.');
      return;
    }
    // Selected as well as shown, as the desktop's `show_match` does (`editor.select([id])`): the
    // next key press acts on what was found, not on whatever was selected before. A board that
    // cannot be edited has no selection and answers `false`; shown is all it can be.
    if (selectName) {
      try {
        mod[selectName](hit.item);
      } catch {
        // Shown and not selected. The camera move above is the part the reader asked for.
      }
    }
    setNote('');
    mark();
  };

  const step = (delta) => {
    if (state.scope === 'all') {
      moveAll(delta);
      return;
    }
    if (!canFocus) return;
    flush();
    if (!state.matches.length) return;
    // From nothing, forwards lands on the first and backwards on the last, which is what
    // every find bar does and what "previous" means when you have not been anywhere yet.
    if (state.current < 0) go(delta >= 0 ? 0 : state.matches.length - 1);
    else go(state.current + (delta >= 0 ? 1 : -1));
  };

  // ------------------------------------------------------------------ drawing

  /** The current row's tint, its `aria-current`, and the counter. */
  const mark = () => {
    rows.forEach((node, index) => {
      node.setAttribute('aria-current', String(index === state.current));
    });
    count.textContent = countLabel(state.matches.length, state.current);
    const row = rows[state.current];
    // `nearest`, so a row already on screen does not scroll the list under the reader.
    if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' });
  };

  function draw() {
    // ⚠ Emptied by `textContent`, which detaches the old rows and their listeners with them.
    // Never `innerHTML = ''` — same effect, and it puts a string parse on a path that is
    // about to have document text written into it.
    list.textContent = '';
    rows.length = 0;
    allButtons.length = 0;
    list.setAttribute('aria-label', 'Matches');

    if (!state.matches.length) {
      list.hidden = !state.searched;
      if (state.searched) {
        const empty = el(doc, 'div', 'velm-find-empty');
        empty.textContent = 'Nothing on this board matches that.';
        list.append(empty);
      }
      count.textContent = state.searched ? countLabel(0, -1) : '';
      place();
      return;
    }

    for (let index = 0; index < state.matches.length; index += 1) {
      const hit = state.matches[index];
      const node = el(doc, 'button', 'velm-find-item');
      node.type = 'button';

      const where = el(doc, 'span', 'velm-find-where');
      // ⚠ **`textContent`, and this is the line it matters on.** Both strings are document
      // text: an item's own words and the name of the frame it sits on, written by whoever
      // made the board and carried here through a paste, an import or a sync. `innerHTML`
      // here is a script tag in a sticky note.
      where.textContent = hit.where;

      const excerpt = el(doc, 'span', 'velm-find-excerpt');
      excerpt.textContent = hit.excerpt;

      node.append(where, excerpt);
      // The row's own accessible name, so a screen reader is not read two spans with no
      // relationship between them.
      node.setAttribute('aria-label', hit.excerpt ? `${hit.excerpt}, ${hit.where}` : hit.where);
      node.setAttribute('aria-current', 'false');

      if (canFocus) {
        node.addEventListener('click', () => { go(index); restoreKeyboard(); });
        keepsKeyboard(node);
      } else {
        // Listed, so the reader still learns what is on the board, and disabled with the
        // export named — the row cannot take them there and says which function is missing.
        node.disabled = true;
        node.title = 'Showing a match needs focus_match(), which this build has not got';
      }
      rows.push(node);
      list.append(node);
    }

    list.hidden = false;
    mark();
    place();
  }

  // ------------------------------------------------------------------ all boards

  /** `search.js`, loaded on the first All boards search; `null` when this build has none. */
  let searchModule;
  const loadSearch = async () => {
    if (searchModule === undefined) {
      try {
        searchModule = await import('./search.js');
      } catch {
        searchModule = null;
      }
      if (searchModule && (typeof searchModule.searchBoards !== 'function'
        || typeof searchModule.renderMatches !== 'function')) searchModule = null;
    }
    return searchModule;
  };

  const emptyAll = (query = '') => ({
    query, results: [], ordered: [], searched: 0, partial: false, busy: false, error: null, current: -1,
  });

  const cancelAll = () => {
    win.clearTimeout(state.allTimer);
    state.allTimer = 0;
    if (state.allController) {
      state.allController.abort();
      state.allController = null;
    }
  };

  /**
   * Ask the server for `query` across every board, now. A newer query aborts this one, and the
   * rows of the last answer stay up until the new one arrives — a list that blanks on every
   * pause in the typing reads as flicker, not as progress.
   */
  const runAll = async (query) => {
    cancelAll();
    if (!everywhere || !state.live) return;
    const trimmed = query.trim();
    if (!trimmed) {
      state.all = emptyAll();
      drawAll();
      return;
    }
    const controller = new AbortController();
    state.allController = controller;
    state.all = { ...(state.all || emptyAll()), query: trimmed, busy: true };
    drawAll();
    const search = await loadSearch();
    if (controller.signal.aborted || !state.live) return;
    let next;
    if (!search) {
      next = { ...emptyAll(trimmed), error: 'Searching every board is not in this build.' };
    } else {
      try {
        const answer = await search.searchBoards({
          base: everywhere.base, token: everywhere.token, query: trimmed, signal: controller.signal,
        });
        next = { ...emptyAll(trimmed), results: answer.results, searched: answer.searched, partial: answer.partial };
      } catch (error) {
        if (controller.signal.aborted) return;
        next = { ...emptyAll(trimmed), error: (error && error.message) || 'The search did not answer.' };
      }
    }
    if (controller.signal.aborted || !state.live || state.scope !== 'all') return;
    state.allController = null;
    state.all = next;
    drawAll();
  };

  const searchAllSoon = () => {
    win.clearTimeout(state.allTimer);
    state.allTimer = 0;
    if (!input.value.trim()) {
      void runAll('');
      return;
    }
    state.allTimer = win.setTimeout(() => {
      state.allTimer = 0;
      void runAll(input.value);
    }, ALL_DEBOUNCE_MS);
  };

  /** The current All boards row: its tint, its `aria-current`, and the counter. */
  const markAll = () => {
    const all = state.all;
    if (!all) return;
    allButtons.forEach((node, index) => node.setAttribute('aria-current', String(index === all.current)));
    count.textContent = countLabel(all.ordered.length, all.current);
    const row = allButtons[all.current];
    if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' });
  };

  /** The All boards answer, in the list, with `search.js`'s rows: a heading per board. */
  const drawAll = () => {
    const all = state.all || emptyAll();
    if (all.busy) {
      count.textContent = 'Searching…';
      return;
    }
    list.textContent = '';
    rows.length = 0;
    allButtons.length = 0;
    setNote(all.error || '');
    setPartial(all.partial && searchModule && typeof searchModule.partialSearchSentence === 'function'
      ? searchModule.partialSearchSentence(all.searched) : '');
    if (!all.query || all.error) {
      list.hidden = true;
      count.textContent = '';
      place();
      return;
    }
    if (!all.results.length) {
      const empty = el(doc, 'div', 'velm-find-empty');
      empty.textContent = 'Nothing in any board matches that.';
      list.append(empty);
      list.hidden = false;
      count.textContent = countLabel(0, -1);
      place();
      return;
    }
    all.ordered = typeof searchModule.groupByBoard === 'function'
      ? searchModule.groupByBoard(all.results).flatMap((group) => group.matches)
      : all.results.slice();
    const buttons = searchModule.renderMatches(list, all.results, {
      doc,
      currentBoard: everywhere.board,
      onOpen: (hit) => {
        all.current = all.ordered.indexOf(hit);
        markAll();
        void openHit(hit);
        restoreKeyboard();
      },
    });
    for (const button of buttons) allButtons.push(keepsKeyboard(button));
    if (typeof searchModule.matchesSentence === 'function') {
      list.setAttribute('aria-label', searchModule.matchesSentence(all.results));
    }
    list.hidden = false;
    markAll();
    place();
  };

  /** Arrow keys and the stepper: move the current row, wrapping both ways. */
  const moveAll = (delta) => {
    const all = state.all;
    if (!all || all.busy || !all.ordered.length) return;
    const total = all.ordered.length;
    all.current = all.current < 0
      ? (delta >= 0 ? 0 : total - 1)
      : (((all.current + (delta >= 0 ? 1 : -1)) % total) + total) % total;
    markAll();
  };

  /**
   * Enter in All boards: a query still being typed is searched now; the first Enter on an
   * answer marks its best row, and the next opens the row that is marked — opening another
   * board is a bigger step than moving a camera, so it is never the first thing Enter does.
   */
  const enterAll = () => {
    const all = state.all;
    if (state.allTimer || !all || all.query !== input.value.trim()) {
      void runAll(input.value);
      return;
    }
    if (all.busy || !all.ordered.length) return;
    if (all.current < 0) {
      all.current = 0;
      markAll();
      return;
    }
    void openHit(all.ordered[all.current]);
  };

  /**
   * Take the reader to a hit: on this board it is shown and selected here (`velm_reveal_item`,
   * asked again while a frame holds the board); on another board, whoever holds this page opens
   * that board on the item (`search.js` `openBoardElsewhere`).
   */
  const openHit = async (hit) => {
    if (!hit || !everywhere) return;
    if (hit.board === everywhere.board) {
      if (typeof mod.velm_reveal_item !== 'function') {
        setNote('Showing a match needs velm_reveal_item(), which this build has not got.');
        return;
      }
      let answer = 'busy';
      for (let tries = 0; tries < 50 && answer === 'busy' && state.live; tries += 1) {
        try {
          answer = mod.velm_reveal_item(hit.item);
        } catch (error) {
          setNote(`Could not show that match: ${String(error)}`);
          return;
        }
        if (answer === 'busy') await new Promise((resolve) => win.setTimeout(resolve, 20));
      }
      if (answer === 'ok') setNote('');
      else if (answer === 'missing') setNote('That item is no longer on this board. Search again to see the board as it is now.');
      else setNote('That match could not be shown.');
      return;
    }
    const query = state.all ? state.all.query : '';
    const where = searchModule.openBoardElsewhere(win, {
      id: hit.board, title: hit.title, item: hit.item, find: query,
    }, { token: everywhere.token });
    if (where === 'unanswered') {
      setNote(`This tab cannot open another board by itself. Open “${hit.title}” from the library.`);
    }
  };

  /** Search this board or every board; the field keeps its words and is searched again. */
  const setScope = (value) => {
    if (value === state.scope || (value === 'all' && !everywhere)) return;
    state.scope = value;
    thisBoard.setAttribute('aria-checked', String(value === 'board'));
    allBoards.setAttribute('aria-checked', String(value === 'all'));
    const label = value === 'all' ? 'Find in all boards' : 'Find on this board';
    input.placeholder = label;
    input.setAttribute('aria-label', label);
    panel.setAttribute('aria-label', label);
    win.clearTimeout(state.timer);
    state.timer = 0;
    setNote('');
    setPartial('');
    if (value === 'all') {
      void runAll(input.value);
      return;
    }
    cancelAll();
    state.all = null;
    // Not moved: changing where to look is not asking to be taken anywhere.
    runSearch(input.value, { jump: false });
  };

  // ------------------------------------------------------------------ opening and closing

  const openPanel = ({ focus = true } = {}) => {
    if (!canFind || !state.live) return;
    state.open = true;
    toggle.hidden = true;
    toggle.setAttribute('aria-expanded', 'true');
    panel.hidden = false;
    place();
    if (focus && typeof input.focus === 'function') {
      input.focus();
      // Selected, not appended to: reopening the bar to search for something else is the
      // common case, and a reader who wants to add a word can press End. This is what every
      // find bar on the platform does.
      if (typeof input.select === 'function') input.select();
    }
    startPoll();
  };

  const closePanel = () => {
    if (!state.live) return;
    state.open = false;
    win.clearTimeout(state.timer);
    state.timer = 0;
    panel.hidden = true;
    toggle.hidden = false;
    toggle.setAttribute('aria-expanded', 'false');
    // ⚠ The results are kept, deliberately. Reopening with `⌘F` shows the same list, which
    // is what makes the bar something to close while you look at the board rather than
    // something to hold open — and there is no cost to keeping them, because the index is
    // rebuilt from the board's generation and not from this array.
    place();
  };

  // ------------------------------------------------------------------ keys

  const onFieldKeyDown = (event) => {
    if (state.scope === 'all') {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        moveAll(event.key === 'ArrowDown' ? 1 : -1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (event.shiftKey) moveAll(-1);
        else enterAll();
      }
      return;
    }
    if (event.key === 'Enter') {
      // Bound only when there is somewhere to be taken. A key that silently does nothing is
      // the same broken promise as a button that does — `chrome.js` states the rule and
      // leaves an unbound key to whatever else wants it.
      if (!canFocus) return;
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
      return;
    }
    // ⚠ **There is deliberately no Escape branch here.** The window handler below takes
    // Escape in the *capture* phase and calls `stopPropagation`, so the key never reaches
    // this field at all — a second handler for it would be dead code that reads like a
    // guard, which is the shape this repository keeps finding at review time.
  };

  /**
   * ⚠ **Capture, and `stopPropagation` only while the panel is open.**
   *
   * `chrome.js` binds Escape to *leave the board* and registered first, so an Escape meant
   * to close this panel would navigate the reader off the page they are reading. Taking the
   * key unconditionally is the other half of the same mistake: Escape with nothing open is
   * still the way out.
   *
   * ⚠ **`defaultPrevented` is what makes this a ladder rather than a race.** `tools.js` also
   * listens in capture and calls `preventDefault` when it closes a menu; a `stopPropagation`
   * does not stop other listeners on the *same* node, so without this check one Escape would
   * close its menu and this panel together. Whichever surface claimed the key first keeps it.
   */
  const onKeyDown = (event) => {
    if (event.defaultPrevented) return;
    // A dialog over the bar owns the keyboard: Escape closes the dialog, not the bar, and ⌘F
    // there is not a search of the board behind it.
    if (dialogOwnsKeys(event)) return;
    if (event.key === 'Escape') {
      if (!state.open) return;
      event.preventDefault();
      event.stopPropagation();
      closePanel();
      return;
    }
    // ⚠ **`preventDefault`, or the browser's own find bar opens on top of this one** — and
    // then the reader is typing into a field that searches the *rendered page*, which for a
    // board drawn on a canvas is a page containing no text at all.
    //
    // Only when this build can search. A build without `find()` must leave `⌘F` to the
    // browser: swallowing the key and offering nothing takes away a working feature.
    if (!canFind) return;
    if (event.altKey) return;
    // Exactly one of the two, so `⌃⌘F` — full screen on macOS — is not claimed here.
    const chord = Boolean(event.metaKey) !== Boolean(event.ctrlKey);
    if (!chord) return;
    // `code` as well as `key`: on a non-Latin layout `event.key` for the F key is not `f`,
    // and `⌘F` is muscle memory that does not change with the layout.
    const key = String(event.key || '').toLowerCase();
    if (key !== 'f' && event.code !== 'KeyF') return;
    event.preventDefault();
    event.stopPropagation();
    openPanel();
  };

  // ------------------------------------------------------------------ wiring

  input.addEventListener('input', searchSoon);
  input.addEventListener('keydown', onFieldKeyDown);

  const prev = iconButton('Previous match', 'Previous match (⇧Enter)', ICONS.prev,
    () => step(-1), canFocus, 'focus_match');
  const next = iconButton('Next match', 'Next match (Enter)', ICONS.next,
    () => step(1), canFocus, 'focus_match');
  const close = iconButton('Close find', 'Close find (Esc)', ICONS.close,
    closePanel, true, '');

  row.append(input, count, prev, next, close);
  panel.append(row, scopes, partialNote, note, list);
  container.append(toggle, panel);

  toggle.addEventListener('click', () => openPanel());

  // A right-click on a Velm control raising *Reload* and *View Source* is the tell that the
  // control is not really part of the application — `tools.js`'s line, for its reason. The
  // field is exempt: its menu is Cut, Copy, Paste, which is the one place that menu is right.
  for (const node of [toggle, row, list]) {
    node.addEventListener('contextmenu', (event) => {
      if (event.target !== input) event.preventDefault();
    });
  }

  win.addEventListener('keydown', onKeyDown, true);
  const onResize = () => place();
  win.addEventListener('resize', onResize);
  win.addEventListener('orientationchange', onResize);

  // After the canvas, like `chrome.js` and `tools.js`, and with no `z-index`: a positioned
  // element paints above the static canvas on DOM order alone, and the page's own fixed
  // panels — the status line, the board list — still paint above these.
  canvas.insertAdjacentElement('afterend', container);

  /**
   * ⚠ **A rAF poll, and only while the panel is open.**
   *
   * `schedule_frame` in `lib.rs` chains `requestAnimationFrame` unconditionally for the life
   * of the page, so this adds a callback to a frame the browser was already going to run —
   * `chrome.js`'s argument for its zoom readout. What it must not do is run while the panel
   * is closed: the reads are four `getBoundingClientRect()`s, which force a layout, and a
   * closed find bar has nothing to follow. It exists at all because the properties panel can
   * open and close underneath this one, and neither of them tells the other.
   */
  const startPoll = () => {
    if (typeof win.requestAnimationFrame !== 'function') return;
    if (state.polling) return;
    state.polling = true;
    const poll = () => {
      if (!state.live || !state.open) {
        state.polling = false;
        return;
      }
      place();
      win.requestAnimationFrame(poll);
    };
    win.requestAnimationFrame(poll);
  };

  /**
   * A board opened from a search across boards: the bar opens on the same query, and the row
   * of the item it was opened on is marked, so Enter carries on from there.
   *
   * ⚠ **The camera is not moved here.** `viewer.js` has already put the item on screen and
   * selected it (`velm_reveal_item`) before this file was mounted, and a search that jumped to
   * its own first match would take the reader off the very thing they came for. Only when the
   * item has gone since the search — or the link named none — is the first match shown instead,
   * which is what a new query does anyway.
   */
  function arrive(arrival) {
    if (!arrival) return;
    if (arrival.find && canFind) {
      input.value = arrival.find;
      openPanel({ focus: false });
      runSearch(arrival.find, { jump: !arrival.item });
    }
    if (!arrival.item || !sceneName) return;
    let tries = 0;
    const look = () => {
      if (!state.live) return;
      let scene;
      try {
        scene = Number(mod[sceneName](arrival.item));
      } catch {
        return;
      }
      // -2: a frame holds the board. Asked again a few frames later; a board that stays busy
      // for a second keeps its camera where `viewer.js` left it, which is the right failure.
      if (scene === -2) {
        if (++tries < 50) win.setTimeout(look, 20);
        return;
      }
      const searched = Boolean(arrival.find) && state.searched === arrival.find;
      if (scene >= 0) {
        // ⚠ **Selected here too.** `viewer.js` reveals the item as soon as the board has drawn,
        // which is before it can be edited — and a selection is an editing state, so that
        // half of its reveal does not take. This file is mounted after the board can be
        // edited, so it selects the item without moving the camera a second time.
        if (selectName) {
          try {
            mod[selectName](scene);
          } catch {
            // On screen and not selected: the part the reader came for still happened.
          }
        }
        const index = searched ? state.matches.findIndex((hit) => hit.item === scene) : -1;
        if (index >= 0) {
          state.current = index;
          mark();
        }
        return;
      }
      if (searched && state.matches.length) {
        // Gone since the search was run: the board shows the query's first match instead, and
        // says why it is not the one that was asked for.
        go(0, { rerun: false });
        setNote('The item that was found is no longer on this board. These are the matches as it is now.');
      }
    };
    look();
  }

  const session = {
    container,
    toggle,
    panel,
    input,
    list,
    open: (options) => openPanel(options),
    close: closePanel,
    isOpen: () => state.open,
    /** Search now, skipping the debounce. For a fixture, and for Enter. */
    search: (query) => {
      if (typeof query === 'string') input.value = query;
      runSearch(input.value);
    },
    /** Step to the next (`1`) or previous (`-1`) match. */
    step,
    /**
     * A search hit on this board that came after it opened (`velm:reveal {item, find}`, VA):
     * the hit's words in the bar and its row marked, as an address with `?find=&item=` does at
     * mount. Read with the address's rules (`arrivalOf`), and searched on this board, never on
     * all boards. Answers whether there was anything to show.
     */
    arrive: (raw) => {
      const arrival = arrivalOf(raw);
      if (!arrival || !state.live) return false;
      if (arrival.find && state.scope !== 'board') setScope('board');
      arrive(arrival);
      return true;
    },
    /** The matches as parsed, for a fixture. A copy: the caller must not edit the state. */
    results: () => state.matches.slice(),
    /** The index of the match the camera was last taken to, or -1. */
    current: () => state.current,
    /** `'board'` or `'all'`, and the way to change it — for a fixture. */
    scope: () => state.scope,
    setScope: (value) => setScope(value),
    /** The All boards answer as drawn, for a fixture. */
    everywhere: () => (state.all ? { ...state.all, results: state.all.results.slice() } : null),
    place,
    unmount() {
      if (!state.live) return;
      state.live = false;
      state.open = false;
      // ⚠ The flag first, then the timer. A debounced search may already be scheduled when
      // the timer is cleared, and `chrome.js` records the same trap: a second mount left the
      // first one's timer writing into an element that had left the document.
      win.clearTimeout(state.timer);
      state.timer = 0;
      cancelAll();
      win.removeEventListener('keydown', onKeyDown, true);
      win.removeEventListener('resize', onResize);
      win.removeEventListener('orientationchange', onResize);
      container.remove();
      if (mounted === session) mounted = null;
    },
  };
  mounted = session;

  place();
  if (openAtMount) openPanel({ focus: false });
  arrive(arrivalFrom(win.location));
  return session;

}
